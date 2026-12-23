# Architecture (`agy-auto-compact` v2.0.1)

## 1. Design Philosophy & Ecosystem Division of Labor

`agy-auto-compact` separates **truth collection**, **compaction orchestration**, **durable draft recovery**, **UI presentation**, and **post-compaction rehydration** into isolated, single-purpose layers with zero third-party npm dependencies (Node `>= 22.17.0` ESM):

| Plugin | Lifecycle Stage | Primary Responsibility | Boundary |
|---|---|---|---|
| **`agy-powertools`** | Always-on platform suite | Quota/account management, native UI enhancements, external subagent orchestration | Does **not** manage native Antigravity session `/compact` or resend queueing; `agy-auto-compact` works standalone with zero hard dependency on it |
| **`agy-auto-compact`** (this repo) | **Pre-Compact & Compaction Dispatch** | Tracks LS/SQLite SSOT usage, triggers Idle-Safepoint or Pre-Send `/compact`, guarantees zero-loss WAL resend across tab switches, hosts Aux Pane dashboard, and provides a thin `PreInvocation` delegate to `agy-context` (disabled by default via `hooks.json` `enabled: false`) | Reads/writes `~/.gemini/antigravity/plugin_data/agy-auto-compact/`; reads `conversations/*.db` strictly read-only |
| **`agy-context`** | **On-Demand Historical Retrieval & Post-Compact Guard** | Read-only SQLite FTS5, ReDoS-safe regex, optional local semantic hybrid search (`<= 4096` UTF-8 bytes/call), and `PreInvocation` rehydration | Referenced by the `PreInvocation` rehydration flow when deeper pre-compact details are needed |

---

## 2. Single-Source-of-Truth (SSOT) Telemetry & Dispatch Dataflow

```mermaid
flowchart LR
  LS["Antigravity Language Server (Connect-RPC 127.0.0.1)"] -->|GetAllCascadeTrajectories, GetCascadeTrajectoryGeneratorMetadata, GetCascadeTrajectorySteps| TEL["Telemetry Store (src/sidecar/telemetry-store.mjs)"]
  DB["conversations/cid.db (read-only node:sqlite + protobuf)"] -->|Fallback when LS busy/offline| TEL
  TEL -->|Normalized usage & status| FSM["Compaction FSM (src/sidecar/compaction-fsm.mjs)"]
  CDP["Antigravity Hub Page (CDP WebSocket + Bridge)"] -->|preSendSubmit / typingHeartbeat / actions| FSM
  CDP -->|Fallback paste & restore| DISP["Adaptive Dual-Transport (src/sidecar/dispatch-transport.mjs)"]
  FSM -->|Persist snapshot before /compact| WAL["Transactional Outbox WAL (src/sidecar/outbox-wal.mjs)"]
  FSM -->|Dispatch /compact & resend| DISP
  DISP -->|Primary: SendUserCascadeMessage WHEN_IDLE + userConfig| LS
  DISP -->|Verified landing -> shredAndUnlink| WAL
  FSM -->|Push lightweight state diff| CDP
  TEL -->|Read-only state & doctor metrics| AUX["Aux Pane HTTP Server (src/ui/aux-server.mjs)"]
  HOOK["PreInvocation Delegate (src/hook/pre-invocation.mjs, disabled by default)"] -->|When rehydrateEnabled !== false| CTX["Sibling agy-context/src/guard/cli.mjs"]
```

---

## 3. Compaction Finite State Machine (Per `cascadeId`)

Every conversation maintains an isolated FSM instance governed by the **5 Red-Team Safety Invariants**:
1. **`BOOT_EXEMPT`**: Conversations already `IDLE` when the sidecar boots stay exempt until they complete a real active turn.
2. **Transition-Only Trigger**: `idle-auto` fires **only** on `BUSY/RUNNING -> IDLE` transitions (ignoring `CANCELING`, subtrajectories, and stale conversations older than `idleRecentWindowMs`).
3. **Global Concurrency Cap (`= 1`) & Visible Grace (`15s`)**: At most one background compaction runs globally; typing (`snoozeByTyping`) resets the visible countdown and `cancelGrace` / `pauseSession` aborts cleanly.
4. **Multi-Compaction Ceiling (`maxAutoCompactions = 2`)**: Reaching `compactionCount >= 2` automatically demotes `idle-auto` to a Handoff recommendation instead of looping into a silent 3rd+ compaction.
5. **Monotonic `dispatchEpoch` + Dual-Axis Evaluation**: Every transition bumps `dispatchEpoch`; `evaluateCompactionResult()` checks both threshold clearance and meaningful gain (`minGainPercent` / `minGainTokens`) or `native-checkpoint-confirmed`, with hysteresis unlock (`hysteresisDropPct`).

```mermaid
stateDiagram-v2
  [*] --> IDLE : Boot (BOOT_EXEMPT if already idle)
  IDLE --> ARMED : Active turn crosses percentThreshold or tokenThreshold
  ARMED --> GRACE_WAIT : Transition RUNNING -> IDLE (idle-auto)
  GRACE_WAIT --> GRACE_WAIT : snoozeByTyping() resets countdown
  GRACE_WAIT --> IDLE : cancelGrace() / pauseSession() / concurrency busy
  GRACE_WAIT --> DISPATCHING : Grace timer expires (epoch++)
  ARMED --> DISPATCHING : pre-send-auto / confirm / manual compactNow
  DISPATCHING --> COMPACTING : /compact accepted (WAL persisted first)
  DISPATCHING --> IDLE : Pre-submit abort / tab switch conflict (WAL intact)
  COMPACTING --> SETTLING : Host returns IDLE (idleSettleMs + postIdleMetricWaitMs)
  SETTLING --> COOLDOWN : Dropped (drain WAL outbox via WHEN_IDLE / CDP)
  SETTLING --> CIRCUIT_OPEN : low-gain or still-high (WAL preserved for user)
  COOLDOWN --> IDLE : Cooldown elapsed & usage < hysteresis
  CIRCUIT_OPEN --> IDLE : Reset breaker or usage < threshold - hysteresisDropPct
```

---

## 4. Transactional WAL Outbox & 3-State Landing Proof

1. Before clearing the composer (`ack-before-clear`), `outbox-wal.mjs` atomically writes (`0o600` POSIX mode) the snapshot (`text`, `lexicalJSON`, `TextOrScopeItem[]`, `media`, `originCascadeId`, `clientMessageId`, `createdAt`) to `PLUGIN_DATA/outbox/<cid>.json`. Oversized pre-send drafts (`> 16 KiB` after stripping redundant `lexicalJSON`) or unreadable media fail open immediately inside `shouldInterceptSubmit` without intercepting or truncating.
2. After `CHECKPOINT` settlement confirms drop:
   - **Primary (`lsClient.sendUserCascadeMessage`)**: Sends directly to `originCascadeId` with `deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE"` and preserved `userConfig` (preserving per-session model and limits even when the user switched tabs). Ambiguous network timeouts/resets never blind-replay via CDP.
   - **3-State Verification & Crash Recovery**: Inspects trajectory tail steps for `clientMessageId` -> returns `sent`, `failed`, or `unknown` (startup maps crashed `sending -> unknown`; corrupt WALs rename to `.corrupt.<ts>`; unsent items past `outboxTtlMs` transition to `expired` rather than being shredded).
   - **Zero-Footprint Cleanup**: Only verified `sent` delivery or explicit `discard` invokes `shredAndUnlink()`, overwriting the WAL file with zeros before unlinking (`persistOutboxWal: false` keeps items strictly in sidecar RAM).
   - **Fallback (`cdp`)**: Only on deterministic pre-accept LS RPC failure in `auto` mode, falls back to `composer-adapter` `restoreAndSubmit` inside the exact target tab (zero `await` between final verification and `submit()`).

---

## 5. Module Layout (`<= 400` LOC per `.mjs` file)

- `src/shared/` — `constants.mjs`, `util.mjs`, `config.mjs`, `lock.mjs`
- `src/sidecar/` — `protobuf.mjs`, `sqlite-reader.mjs`, `ls-client.mjs`, `telemetry-store.mjs`, `outbox-wal.mjs`, `compaction-fsm.mjs`, `dispatch-transport.mjs`, `cdp-client.mjs`, `cdp-bridge.mjs`
- `src/renderer/` — `i18n.mjs`, `composer-adapter.mjs`, `pill-ui.mjs`, `bridge-client.mjs`, `bundle.mjs`
- `src/ui/` — `aux-server.mjs`, `assets/{index.html,app.css,app.js}`
- `src/hook/` — `pre-invocation.mjs` (thin fail-open delegate to sibling `agy-context`, disabled by default via `hooks.json` `enabled: false`)
- `sidecars/auto-compact/` — `sidecar.json`, `main.mjs`
- `scripts/` — `install-guard.mjs`, `install-fs.mjs`, `install.mjs`, `uninstall.mjs`, `privacy-rules.mjs`, `privacy-scan.mjs`, `check.mjs`, `doctor.mjs`

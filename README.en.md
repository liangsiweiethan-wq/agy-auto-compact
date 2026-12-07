# AGY Auto Compact (`agy-auto-compact`)

[简体中文](./README.md) | [Architecture](./docs/ARCHITECTURE.md) | [Security & Privacy](./SECURITY.md) | [Changelog](./CHANGELOG.md)

A zero-dependency, full-stack Antigravity v2 (`>= 2.38.0`) companion plugin that runs standalone (or alongside `agy-powertools` and `agy-context`), uniting **SSOT telemetry**, **idle-safepoint & pre-send auto `/compact`**, a **transactional WAL outbox for zero-loss cross-tab resend**, an **official Aux Pane dashboard**, and a **lightweight `PreInvocation` delegate (disabled by default in favor of `agy-context`)**.

---

## Core Capabilities

### 1. Four Operating Modes (`mode`)

| Mode | Behavior | Best For |
|---|---|---|
| **`idle-auto`** (default) | Triggers when an active conversation cleanly transitions `RUNNING -> IDLE` above `percentThreshold` or `tokenThreshold`, showing a visible `15s` (`idleGraceMs`) countdown before running `/compact` at a quiet safepoint. Typing automatically snoozes the timer, and reaching `maxAutoCompactions` (`2`) auto-demotes to a one-click Handoff prompt | Default daily workflow: compacts before hitting silent limits without interrupting your typing |
| **`pre-send-auto`** | Intercepts outgoing non-slash composer submissions when above threshold: writes the full draft, `@file`/`@folder` items, and attachments into the durable WAL outbox, runs native `/compact`, verifies usage drop, and auto-resends cleanly to the original conversation | Compacting right on submit with automatic resend |
| **`confirm`** | Keeps composer drafts and attachments untouched and displays an inline confirmation banner with an editable focus field plus `Compact & Send`, `Send Now`, `Pause Session`, and `Cancel` / `Esc` | Explicit per-send approval |
| **`off`** | Keeps only the lightweight settings entry accessible with zero background timers | Temporarily disabling automation |

### 2. The 5 Idle-Safepoint Safety Invariants

1. **`BOOT_EXEMPT`**: Conversations already `IDLE` at sidecar startup remain exempt until they complete a real active turn.
2. **Transition-Only Trigger**: Fires strictly on clean `RUNNING/BUSY -> IDLE` transitions — skipping `CANCELING`, subtrajectories, waiting orchestrator states, and stale conversations older than `idleRecentWindowMs` (`1800000` ms).
3. **Global Concurrency Cap (`= 1`) + Visible Countdown**: Only one background compaction runs globally at a time; user typing calls `snoozeByTyping` and `Cancel`/`Pause` aborts immediately.
4. **Auto-Demotion at `maxAutoCompactions: 2`**: On reaching `2` compactions in a conversation, `idle-auto` switches to a Handoff recommendation instead of running a silent 3rd+ compaction loop.
5. **Monotonic `dispatchEpoch` Fencing & Dual-Axis Evaluation**: Prevents stale async completions from committing across state changes; `evaluateCompactionResult()` checks both threshold drop and minimum gain (`minGainPercent: 8` / `minGainTokens: 20000`) or `native-checkpoint-confirmed`, with hysteresis unlock (`hysteresisDropPct: 8`).

### 3. Adaptive Dual-Transport & Transactional Outbox WAL

- **Single-Source-of-Truth Telemetry**: Queries Antigravity Language Server Connect-RPC (`GetAllCascadeTrajectories`, incremental `GetCascadeTrajectoryGeneratorMetadata` with `includeMessages: false`, `GetCascadeTrajectorySteps`) with per-key single-flight deduplication and falls back cleanly to read-only `node:sqlite` + protobuf decoding on `conversations/<id>.db`.
- **`transportMode: "auto"` (default)**:
  - Primary dispatch uses `lsClient.sendUserCascadeMessage` with native `[/compact](slashCommand;compact)`, preserved `userConfig` (retaining per-session model & context overrides), and `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE` so background resends hit the exact `originCascadeId` even after switching tabs.
  - Verifies delivery in 3 states (`sent | failed | unknown`) via trajectory `clientMessageId` — never guesses `sent` on timeout.
  - Cleanly falls back to CDP `ClipboardEvent('paste')` with strict `[data-lexical-decorator="true"]` verification and immediate rollback on leak (never sends literal plain text `"/compact"`).
- **Atomic `0o600` WAL Outbox, `ack-before-clear` & Explicit Bounds**:
  - Intercepted drafts (multiline `\n\n`, `autolink`, decimal/alpha/roman `list`s, `ghost-text`-stripped nodes, `@file`/`@folder` `ContextScopeItem`s, and attachments) are cleared from the composer **only after** the sidecar confirms durable WAL receipt (`ack-before-clear`).
  - **Oversized Pre-Send Pass-Through (`> 16 KiB`)**: Drafts that still exceed `16,384` bytes after stripping redundant `lexicalJSON` (or when media cannot be read reliably) are **not** intercepted or truncated — `shouldInterceptSubmit` yields `false` so native submission runs undisturbed without data loss.
  - Crash recovery transitions `sending -> unknown` for trajectory reconciliation, preserves corrupt WALs as `.corrupt.<ts>`, and marks unsent items past `outboxTtlMs` (`600000` ms) as `status: "expired"` on disk rather than silently shredding them; `shredAndUnlink()` runs strictly on confirmed `sent` delivery or explicit user `discard` (or `persistOutboxWal: false` RAM-only mode).
  - Ambiguous network errors/timeouts on `SendUserCascadeMessage` never blind-replay via CDP; periodic `tick()` reconciliation settles `'unknown'` entries once `clientMessageId` appears in trajectory steps.

### 4. Official Aux Pane Dashboard & `MutationObserver` Pill

- Registers `has_web_ui: true` (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) on a loopback `127.0.0.1` HTTP server authenticated with `crypto.timingSafeEqual` against `ANTIGRAVITY_SIDECAR_UI_TOKEN` (`SafeContentFrame blob:` compatible, built strictly with `document.createElement` / `textContent` / `replaceChildren`).
- Displays live sessions (`24.3% · 124k/512k`), countdowns, Outbox queue controls (`Retry` / `Copy` / `Discard`), unified auto-save settings with collapsible **Advanced** options, 1-click Handoff Brief generator, recent outcomes log, and live `doctor` telemetry.
- In-composer UI mounts via `MutationObserver` (zero 500ms idle polling) and pushes lightweight `applyState` JSON diffs instead of re-injecting bundles.

### 5. Lightweight `PreInvocation` Delegate (Disabled by Default)

- Root `hooks.json` registers `node ./src/hook/pre-invocation.mjs` with `"enabled": false` by default, eliminating redundant no-op hook process spawns when `agy-context` manages post-compaction rehydration.
- When enabled (`rehydrateEnabled !== false`), `pre-invocation.mjs` acts strictly as a fail-open delegate to sibling `agy-context/src/guard/cli.mjs` (eliminating duplicate `rehydrate.mjs` logic while returning `{}` exit `0` on any error).
- Preserves the zero-`metadata` `systemMessage` contract, `rehydrateEnabled: false` short-circuiting, and `AGY_AUTO_COMPACT_NO_NOTIFY=1` forwarding.

---

## Installation & Migration

### Prerequisites

- **Node.js `>= 22.17.0`** (zero external npm dependencies; uses built-in `node:sqlite`, `fetch`, `WebSocket`, `node:http`).
- Antigravity Desktop (`>= 2.38.0`; launch with `--remote-debugging-port` for CDP pill/fallback features).

### Option 1: Install from Source Clone (Recommended for Developers)

```bash
git clone https://github.com/liangsiweiethan-wq/agy-auto-compact.git
cd agy-auto-compact
node scripts/install.mjs   # or npm run install-plugin
```

`install.mjs` verifies Node `>= 22.17.0` and `node:sqlite`, validates `plugin.json`, `hooks.json`, and `sidecar.json`, and performs an atomic staging + backup swap into `~/.gemini/config/plugins/agy-auto-compact/` (pruning any legacy files and excluding `.git/`, `test/`, `scripts/`, and symlinks).

### Option 2: Install from Release Tarball / Zip

Release archives contain the clean runtime payload only (excluding `scripts/` and `test/`):

```bash
sha256sum -c SHA256SUMS.txt
mkdir -p ~/.gemini/config/plugins
tar -xzf agy-auto-compact-v2.0.0.tar.gz -C ~/.gemini/config/plugins/
agy plugin enable agy-auto-compact
```

Restart Antigravity after installing or extracting.

**Upgrading from v1 (`agy-powertools-mods-auto-compact` & `agy-context-guard`)**:
- First launch automatically imports `../agy-powertools-mods-auto-compact/config.json` (upgrading `postIdleMetricWaitMs <= 3000` to `6000`, translating legacy `mode: "auto"` to `"pre-send-auto"`, and setting `schemaVersion: 2`).
- Legacy `../agy-context-guard/state/<cid>.json` migration and `PreInvocation` post-compact rehydration are now handled by the sibling `agy-context` plugin (which also deduplicates `[AGY-AUTO-COMPACT REHYDRATE` markers); disable the legacy hook plugin cleanly with:
  ```bash
  agy plugin disable agy-context-guard && chmod 600 ~/.gemini/config/config.json
  ```

---

## Verification, Diagnostics & Uninstall

```bash
npm run check           # Syntax check, <=400 LOC gate, unsafe-sink lint, README/DEFAULT_CONFIG sync, bundle hash smoke check
npm test                # Run fast fake-clock unit, host 2.38.0 contract, and fault-injection suites (< 2.5s)
npm run privacy-check   # Scan for personal paths, real UUIDs, secrets, unsafe sinks, personal prompts, and manifests
npm run doctor          # Strictly read-only live diagnostic (reports toolOk/ready/ok; pass --strict for non-zero exit when not ready, --json for JSON)
npm run probe           # Read-only redacted CDP target probe (--verbose for unredacted local paths/URLs)
```

Uninstall:

```bash
# Remove plugin files only (preserves config & state under plugin_data)
node scripts/uninstall.mjs

# Remove plugin files and purge plugin-owned data (preserves unrelated user files)
node scripts/uninstall.mjs --purge-data
```

---

## Complete Configuration Reference (`config.json`)

Stored at `~/.gemini/antigravity/plugin_data/agy-auto-compact/config.json` (editable via Aux Pane, inline popover, or disk hot-reload; malformed JSON fails closed to `mode: "off"` on cold start):

| Key | Type | Default | Valid Range | Description |
|---|---|---|---|---|
| `schemaVersion` | `number` | `2` | `2` | Configuration schema version |
| `mode` | `string` | `"idle-auto"` | `"idle-auto"` \| `"pre-send-auto"` \| `"confirm"` \| `"off"` | Trigger mode |
| `transportMode` | `string` | `"auto"` | `"auto"` \| `"rpc"` \| `"cdp"` | Dispatch transport: `auto` (LS RPC primary + CDP fallback), `rpc`, or `cdp` |
| `percentThreshold` | `number` | `60` | `10` – `95` | Context usage percentage trigger threshold (**OR** with `tokenThreshold`) |
| `tokenThreshold` | `number` | `240000` | `10000` – `2000000` | Absolute token trigger threshold (defaults to `240k`, ahead of ~250k silent compaction) |
| `hysteresisDropPct` | `number` | `8` | `1` – `25` | Margin below threshold required to auto-clear pause & circuit breaker |
| `minGainPercent` | `number` | `8` | `1` – `50` | Minimum percentage drop for meaningful compaction gain |
| `minGainTokens` | `number` | `20000` | `1000` – `200000` | Minimum token drop for meaningful compaction gain |
| `idleGraceMs` | `number` | `15000` | `1000` – `120000` | Visible grace countdown before `idle-auto` dispatches `/compact` (ms) |
| `idleRecentWindowMs` | `number` | `1800000` | `60000` – `86400000` | Activity window limiting `idle-auto` to recently active conversations (ms) |
| `maxAutoCompactions` | `number` | `2` | `0` – `10` | Compaction count after which `idle-auto` auto-demotes to Handoff guidance (`0` = unlimited) |
| `autoResend` | `boolean` | `true` | `true` \| `false` | Whether `pre-send-auto` auto-submits after a verified drop |
| `cooldownMs` | `number` | `120000` | `5000` – `3600000` | Minimum cooldown between automatic compactions per session (ms) |
| `submitStartTimeoutMs` | `number` | `8000` | `1500` – `30000` | Timeout waiting for `/compact` start confirmation (ms) |
| `compactionTimeoutMs` | `number` | `180000` | `15000` – `600000` | Maximum wait for `/compact` completion (ms) |
| `idleSettleMs` | `number` | `1200` | `300` – `10000` | Post-compaction idle stability window (ms) |
| `postIdleMetricWaitMs` | `number` | `6000` | `500` – `30000` | Post-idle window waiting for updated metrics (ms) |
| `sendReceiptTimeoutMs` | `number` | `4000` | `500` – `30000` | Timeout confirming resend delivery (ms) |
| `outboxTtlMs` | `number` | `600000` | `30000` – `3600000` | Active TTL before unsent outbox items transition to `expired` (kept on disk for manual retry/discard) |
| `persistOutboxWal` | `boolean` | `true` | `true` \| `false` | Persist queued drafts as `0o600` WAL files (`false` keeps RAM-only) |
| `focusPreset` | `string` | `"none"` | `"none"` \| `"coding"` \| `"research"` \| `"writing"` \| `"handoff"` \| `"custom"` | Compaction focus preset |
| `focusPrompt` | `string` | `""` | up to 500 chars | Custom focus text when `focusPreset` is `"custom"` |
| `rehydrateEnabled` | `boolean` | `true` | `true` \| `false` | Allow `PreInvocation` delegation when `hooks.json` `enabled: false` is removed (keep disabled alongside `agy-context`) |
| `notifications.enabled` | `boolean` | `true` | `true` \| `false` | Hook notification toggle (forwarded as `AGY_CONTEXT_NO_NOTIFY=1` when delegating) |
| `notifications.onRehydrate` | `boolean` | `true` | `true` \| `false` | Legacy config option (now handled by `agy-context`) |
| `notifications.onMultiCompaction` | `boolean` | `true` | `true` \| `false` | Legacy config option (now handled by `agy-context`) |
| `notifications.onWatermark` | `boolean` | `false` | `true` \| `false` | Legacy config option (now handled by `agy-context`) |
| `reanchorNote` | `string` | `""` | up to 2000 chars | Legacy config option (now handled via `agy-context/reanchor.local.md`) |
| `reanchorFile` | `string` | `""` | up to 512 chars | Legacy config option (now handled via `agy-context/reanchor.local.md`) |

---

## License

[MIT License](./LICENSE)

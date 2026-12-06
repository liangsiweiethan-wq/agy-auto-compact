# Auto Compact for Antigravity (`agy-powertools-mods-auto-compact`)

[简体中文](./README.md) | [Security & Privacy](./SECURITY.md) | [Changelog](./CHANGELOG.md)

A lightweight community companion mod for Antigravity 2.0 (designed to coexist side-by-side with [Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)). When conversation context usage crosses your configured **`%` OR `token` threshold**, it intercepts the outgoing message and either runs native `/compact` with verified drop and automatic resend (**Mode A**) or presents a non-disruptive confirmation banner (**Mode B**).

---

## Features

### 1. Mode A (`auto`) — Full-Auto Two-Phase `/compact` + Verified Drop + Auto-Resend

When you submit a regular message in the main composer (respecting Antigravity's `Enter` vs `Cmd/Ctrl+Enter` `sendWithModEnter` keybinding, or the Send button — automatically skipping empty drafts, `/` slash commands, open autocomplete menus, and IME composition) and context usage hits `percentThreshold` **OR** `tokenThreshold`:

1. **Draft & Attachment Snapshot**: Captures the full Lexical `EditorState`, plain text, and media attachments (`getMediaAttachments()`, aborting fail-closed if unreadable). If attachments are present, it clears them via `setMediaAttachments([])` and verifies they are empty before running `/compact` — aborting safely with your draft intact if attachments cannot be cleanly detached.
2. **Genuine Native `/compact` Insertion**: Constructs Antigravity v2.38.0's native Lexical `contextScopeItemMention` node first (rejecting `'@contextScopeItemMention'` fallback text and verifying `SLASH_COMMAND_TYPE_SYSTEM` payload), falling back to `beautifulMention` (`trigger: '/'`, `value: 'compact'`) or the composer-scoped native slash listbox selection, appends the active focus instruction (`focusPreset` template or custom `focusPrompt`), and synchronously re-verifies the chip, focus suffix, conversation ID, and empty attachments after the 80ms settle right before `submit()`. **It NEVER sends literal plain text `"/compact"`**.
3. **Verified Compaction Drop**: Waits for compaction start confirmation (busy transition or sustained composer clear), tracks the original conversation `cascadeId` through Phase 2 idle settle (`idleSettleMs`, guarded by a 4.5s floor when host busy status is never observed unless usage has already dropped significantly, up to `compactionTimeoutMs`), and evaluates Phase 3 post-compact metrics (`postIdleMetricWaitMs`). Auto-resend proceeds immediately when usage drops cleanly below thresholds or when `compactedPending` (`post-compact-estimate`) sits below both thresholds with significant gain (or `observedBusy && hasAnyDrop`); missing triggered metrics, unmet pending estimates, zero-drop, `low-gain`, or `still-high` outcomes never auto-send — the draft stays protected in `pendingRestoresByCascade` and `low-gain` / `still-high` trip the per-conversation circuit breaker.
4. **Dirty-Safe Restore & Send-Receipt Confirmation**:
   - **Lexical `dirtyLeaves` Sync**: Plain-text drafts restore directly via `setComposerLines` (inside `le.update(..., { discrete: true })`) so Lexical marks dirty leaves cleanly for Antigravity's 150ms debounced `input-draft-sync` and send-button enablement; drafts containing `@` / rich nodes restore via `setEditorState` followed by a selection `le.update` flush.
   - With `autoResend: false` (Mode A): restores your draft and attachments cleanly to the composer without auto-submitting (and without tripping the circuit breaker).
   - With `autoResend: true`: restores draft state and verifies text/rich-node/attachment identity (`attachmentsMatch`), waits **180ms** past host `input-draft-sync` debounce while re-verifying cancellation, navigation generation, live resend permission, newly typed content/attachments, and busy state, submits once, and confirms host send receipt (`sendReceiptTimeoutMs`) before clearing recovery state.
5. **Zero-Loss Recovery Queue, Auto-Backfill & Per-Conversation Isolation**: Cancelling, timing out, navigating away, composer occupation, or missing send receipts never discard drafts — snapshots remain queued per `cascadeId` in `pendingRestoresByCascade`. Returning to an empty composer in that conversation automatically backfills the queued draft and attachments while keeping the persistent recovery banner mounted until explicitly restored or discarded, and `safeRestoreSnapshot` refuses to overwrite newer text or foreign attachments.
6. **Loop & Fatigue Protection**: Built-in per-conversation cooldown (`cooldownMs`), circuit breaker, hysteresis auto-unlock (`hysteresisPercent` below threshold clears pause/breaker), and a multi-compaction heads-up (after ≥ 2 compactions in the same conversation).

### 2. Mode B (`confirm`) — Non-Disruptive Confirm-Before-Send Banner

Leaves your draft and attachments completely untouched in the composer and mounts a confirmation banner (`[data-testid="ptmod-auto-compact-confirm"]`) directly above it with an inline editable **Focus Prompt** field (pre-filled from your active `focusPreset` / `focusPrompt` for per-send additions without mutating global config), 4 actions, and `Esc`:

- **`压缩后发送` (Compact & Send)**: Captures the latest live draft, attachments, and temporary focus input, then executes the two-phase `/compact` + resend flow (proceeds even when Mode A `autoResend` is `false`).
- **`本次直接发送` (Send Now)**: Dispatches this message once for the current conversation without compacting (never bypasses other conversations).
- **`本会话暂停` (Pause Conversation)**: Pauses auto-interception for the current conversation until resumed via the status badge or until usage drops below hysteresis.
- **`取消` / `Esc` (Cancel)**: Dismisses the banner without sending; draft and attachments remain untouched.

### 3. In-UI Settings Popover (`⚙`) & Always-Reachable Status Badge

A lightweight status badge (`ptmod-auto-compact-badge`) stays accessible above the composer (including below threshold and in `mode: "off"` so `⚙ 设置` is always reachable), expanding when armed, paused, or circuit-open with `暂停`/`恢复` (Pause/Resume) and `解除熔断` (Reset Breaker):

- Switch trigger mode: `auto` (Mode A), `confirm` (Mode B), or `off`
- Adjust `%` threshold (`10`–`95`) **OR** `token` threshold (`10k`–`2000k`)
- Toggle `autoResend` (Mode A) and opt-in `persistDraftBackup` (10-min TTL `localStorage` backup, **default `false`** for privacy)
- Choose **`focusPreset`** (`none` / `coding` / `research` / `writing` / `custom`, persisted **immediately** to `config.json`; selecting `custom` expands the 500-character custom `focusPrompt` input, also persisted immediately on edit)
- Inspect live usage readings, data source, and last compaction stats (`before → after`)
- Trigger a manual `/compact` (`立即 /compact`) while keeping any existing composer draft intact (restored without auto-sending)
- Persist changes atomically to `config.json` via verified top-frame CDP `Runtime.addBinding` (`__ptModAutoCompactBridge`), waiting for confirmed persistence acknowledgment before reporting saved, without disposing active jobs or accumulating document-script registrations.

---

## Prerequisites & Transparent Runtime Disclosure

> In compliance with Agy Powertools `COMPANION_PLUGINS.md` Section 4.4, this section explicitly documents all prerequisites, runtime behavior, and local files/storage touched by this plugin.

### Prerequisites

1. **Node.js ≥ 22.4.0** (uses global `WebSocket` and direct `node:http` loopback transport; zero external npm runtime dependencies).
2. **Antigravity launched with `--remote-debugging-port`**: e.g., via the `agy-powertools` launcher or by passing `--remote-debugging-port` manually so that `DevToolsActivePort` is present.
3. **Context Metrics & State Sources**:
   - Reads primarily from `agy-powertools`'s context ring (`[data-testid="agy-context-ring-trigger"]`, traversing both `f` and `f.alternate` React fiber branches, validating `data.conversationId || data.cascadeId` to filter stale cross-conversation frames, ranking candidates by `exactCidMatch -> stateRev -> smallest ring-% diff -> depth`, and blocking text/ARIA fallbacks when only foreign frames exist) and `globalThis.__agyNativeAdapter` (for conversation ID and background running state), providing both exact `%` and token counts.
   - When `!compactedPending`, aligns live usage with `estimatedUsedTokens`, non-`compacted` native `[data-testid="context-usage-indicator"]` `aria-label` percentages, and Plan-Execute (`hasOrchestrator` while `isCurrent` has `role: 'execution'`) active planner metrics selected via `[data-testid="model-selector-trigger"]` label matching, maximum `compactions`, and `maxTokens` tie-breaking — strictly disabled while `compactedPending` is active.
   - Falls back gracefully to Antigravity's native `[data-testid="context-usage-indicator"]` (`aria-label` percentage) and native composer DOM inspection when the Powertools ring is unavailable.

### Runtime Behavior Disclosure

- **Registered Sidecar**: Registers a local Node.js sidecar via `sidecars/auto-compact/sidecar.json` (`main.mjs`, `restart_policy: "always"`, `NODE_USE_ENV_PROXY: "0"`, `has_web_ui: false`, `allows_user_interactions: false`). Automatically disposes and exits if the plugin manifest is uninstalled or lock ownership is lost.
- **CDP Script Injection & DOM Automation**: Connects exclusively over local loopback CDP (`127.0.0.1` via direct `node:http` for JSON discovery), validates browser identity, target URLs, and live Hub DOM readiness (with a 30s per-target negative probe cache invalidated on URL changes), locks onto the verified top-frame default execution context (`Page.getFrameTree` + `Runtime.enable` `executionContextId`), verifies live instances via content-based SHA-256 `computeEngineHash` (version + rendered script body), serializes per-target script/config reconciliation (`syncChain`), and only injects its renderer or accepts `__ptModAutoCompactBridge` saves from that verified Hub context (ignoring unrelated `localhost` pages and iframes). When triggered, the renderer programmatically inserts a native Lexical `/compact` node, submits it, and restores/resends the user's draft in the composer DOM.

### All Local Paths Read & Written (Cross-Platform)

| Purpose | Access | Path / Storage Key |
|---|---|---|
| CDP active port file (macOS) | Read-only | `~/Library/Application Support/Antigravity/DevToolsActivePort` |
| CDP active port file (Windows) | Read-only | `%APPDATA%\Antigravity\DevToolsActivePort` (fallback: `~\AppData\Roaming\Antigravity\DevToolsActivePort`) |
| CDP active port file (Linux) | Read-only | `$XDG_CONFIG_HOME/Antigravity/DevToolsActivePort` (fallback: `~/.config/Antigravity/DevToolsActivePort`) |
| Plugin install directory (side-by-side with `agy-powertools`) | Install / Uninstall | `~/.gemini/config/plugins/agy-powertools-mods-auto-compact/` |
| Plugin configuration (atomic write) | Read / Write | `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/config.json` |
| Single-instance heartbeat lockfile | Read / Write | `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/runtime.lock.json` |
| Sidecar log (256 KiB rotation; zero prompt content) | Append | `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/auto-compact.log` (and `.1`) |
| Optional crash draft backup (**OFF by default**, 10-min TTL) | Only when enabled | Browser `localStorage` key prefix `ptmod:auto-compact:draft:<cascadeId>` |

**Environment Variable Overrides**:
- `ANTIGRAVITY_CDP_PORT_FILE` (or `AGY_BROWSER_ACTIVE_PORT_FILE`): explicit path to `DevToolsActivePort`.
- `ANTIGRAVITY_USER_DATA_DIR`: overrides the Antigravity user data directory containing `DevToolsActivePort`.
- `ANTIGRAVITY_APP_DATA_DIR`: overrides the base Antigravity app data directory (default: `~/.gemini/antigravity`).

### Safety Commitments

- **ZERO outbound network requests** — strictly `127.0.0.1` loopback (`NODE_USE_ENV_PROXY=0`, `redirect: 'error'`, loopback-only host checks).
- **ZERO binary or host edits** — never modifies `app.asar`, Antigravity binaries/install directory, or any files/settings inside `agy-powertools/`.
- **ZERO credential access** — never reads, intercepts, or writes OAuth tokens, Refresh Tokens, API keys, or OS Keychain / Credential Manager / Secret Service entries.
- **ZERO unsafe DOM/code sinks** — zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval(` calls; all UI elements are created via `document.createElement` + `textContent`, scoped under `data-agy-ext-root="agy-powertools-mods-auto-compact"`, and styled using native/Powertools semantic CSS variables.

---

## Installation, Diagnostics & Clean Uninstall

### Install

```bash
git clone https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact.git
cd agy-powertools-mods-auto-compact
node scripts/install.mjs
```

The installer verifies Node.js ≥ 22.4.0 (`fetch` and `WebSocket`), copies only runtime files to `~/.gemini/config/plugins/agy-powertools-mods-auto-compact/` (excluding `.git/`, `test/`, `.github/`, `scripts/`, and symlinks), and validates `plugin.json`. **Restart Antigravity** to start the sidecar.

> For CI or isolated testing, pass `--target-dir <dir>` (or use `npm run install-plugin`).

### Read-Only Diagnostic (`--probe`)

```bash
npm run probe
# Equivalent to: node sidecars/auto-compact/main.mjs --probe
```

- **Strictly read-only**: writes zero files (never creates `config.json`, lockfiles, or logs).
- **Allowlist-redacted by default**: strips `/c/[redacted]` IDs, `cascadeId`, `focusPrompt` user text, `convState` details, and absolute `DevToolsActivePort` paths, and separates `installed` vs `compatible` status so output is safe to share in issue reports.
- Pass `--verbose` for full local target URLs/titles/paths:
  ```bash
  node sidecars/auto-compact/main.mjs --probe --verbose
  ```

### Verification Commands

```bash
npm run check          # Syntax check all modules (node --check)
npm test               # Run node:test unit & renderer node:vm harness tests
npm run privacy-check  # Scan runtime/repo files (including lib/ & sidecars/) for leaked paths, secrets, unsafe DOM sinks, and manifest compliance
```

### Clean Uninstall

```bash
# Remove plugin files (keeps config.json under plugin_data/)
node scripts/uninstall.mjs

# Remove plugin files AND purge all local plugin data (config, lockfile, logs)
node scripts/uninstall.mjs --purge-data
```

The uninstaller verifies ownership of the target directory (`plugin.json` matching `agy-powertools-mods-auto-compact`), removes `~/.gemini/config/plugins/agy-powertools-mods-auto-compact/` first so a running sidecar stops cleanly instead of re-injecting, then invokes `--dispose-all` to detach live renderer listeners/UI (and clears reachable `ptmod:auto-compact:draft:*` `localStorage` entries when `--purge-data` is supplied) before deleting `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/`. Supports `--target-dir <dir>` and `--data-dir <dir>` (unconditionally protecting `agy-powertools` and shared directories).

> **Window reload fallback**: If Antigravity was busy, offline, or had closed/unloaded origins during uninstall, reload the Antigravity window (or restart Antigravity) to clear any remaining in-memory renderer script. Offline browser `localStorage` keys under `ptmod:auto-compact:draft:*` (if `persistDraftBackup` was enabled) stay in browser storage until the plugin runs again or you clear them manually in DevTools.

---

## Complete Configuration Reference (`config.json`)

Located at `~/.gemini/antigravity/plugin_data/agy-powertools-mods-auto-compact/config.json`. Editable via the in-UI `⚙` popover or directly on disk (hot-reloaded by the sidecar without restart). Malformed JSON is **fail-closed**: while running, the last known good config is preserved; on cold start, malformed config falls back to `mode: "off"`.

| Key | Type | Default | Valid Range | Description |
|---|---|---|---|---|
| `mode` | `string` | `"auto"` | `"auto"` \| `"confirm"` \| `"off"` | Trigger mode: `auto` (Mode A), `confirm` (Mode B), or `off` (disabled; legacy `enabled: false` without `mode` also maps to `"off"`) |
| `percentThreshold` | `number` | `60` | `10` – `95` | Context usage percentage trigger threshold (combined with `tokenThreshold` via **OR**) |
| `tokenThreshold` | `number` | `300000` | `10000` – `2000000` | Absolute token count trigger threshold (e.g., `300000` triggers at 300k on 1M-context models) |
| `autoResend` | `boolean` | `true` | `true` \| `false` | Whether Mode A auto-submits the restored draft after a verified drop (`false` restores draft only; Mode B `Compact & Send` always submits) |
| `focusPreset` | `string` | `"none"` | `"none"` \| `"coding"` \| `"research"` \| `"writing"` \| `"custom"` | Compaction focus template: `none` (plain `/compact`), `coding` (todos/paths/symbols/root-causes/rejected-options/verification), `research`, `writing`, or `custom` (`focusPrompt`; inferred `custom` for legacy configs with non-empty `focusPrompt`) |
| `focusPrompt` | `string` | `""` | up to 500 chars | Custom focus instruction appended after native `/compact` when `focusPreset: "custom"` (control chars stripped) |
| `persistDraftBackup` | `boolean` | `false` | `true` \| `false` | Opt-in browser `localStorage` crash draft backup (10-min TTL; off by default; disabling purges stored keys) |
| `minGainPercent` | `number` | `5` | `1` – `50` | Minimum percentage drop required to count as meaningful compaction gain |
| `minGainTokens` | `number` | `15000` | `1000` – `200000` | Minimum token drop required to count as meaningful compaction gain |
| `hysteresisPercent` | `number` | `8` | `1` – `25` | Margin below threshold required to automatically clear per-conversation circuit breaker and pause state |
| `cooldownMs` | `number` | `120000` | `5000` – `3600000` | Minimum cooldown between automatic compaction attempts in the same conversation (ms; default 2 min) |
| `submitStartTimeoutMs` | `number` | `8000` | `1500` – `30000` | Timeout waiting for `/compact` submission confirmation (busy transition or composer clear, ms) |
| `compactionTimeoutMs` | `number` | `180000` | `15000` – `600000` | Maximum time to wait for `/compact` to finish before aborting with draft preserved (ms; default 3 min) |
| `idleSettleMs` | `number` | `1200` | `300` – `10000` | Continuous idle settle duration required after compaction before reading post-compact metrics (ms) |
| `postIdleMetricWaitMs` | `number` | `4000` | `500` – `15000` | Wait window after idle settle for context metrics to leave `compactedPending` (ms) |
| `sendReceiptTimeoutMs` | `number` | `2500` | `500` – `10000` | Timeout waiting for host send receipt after auto-resend (busy transition or composer clear, ms) |

---

## Agy Powertools Registry Metadata (`plugins/registry.json`)

Ready-to-submit entry for the Agy Powertools curated companion registry (`plugins/registry.json`):

```json
{
  "id": "agy-powertools-mods-auto-compact",
  "name": "agy-powertools-mods-auto-compact",
  "author": "liangsiweiethan-wq",
  "repoUrl": "https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact",
  "releasesUrl": "https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact/releases",
  "category": "extension",
  "summary": {
    "zh-CN": "在上下文达到自定义 % 或 Token 阈值时，自动执行原生 /compact 并在校验下降后续发原消息（支持方案 A 全自动与方案 B 发送前确认）。",
    "en": "Triggers native Antigravity /compact at configurable % or token thresholds with verified drop and auto-resend (Mode A) or confirm-before-send banner (Mode B)."
  },
  "riskNote": {
    "zh-CN": "独立社区维护。注册本地 Node.js sidecar，仅通过 127.0.0.1 本地 CDP 连接 Antigravity Hub 顶层页面并注入脚本以读取上下文、触发 /compact 与恢复草稿；零外网请求、不改 app.asar、不读取凭据或钥匙串；崩溃草稿 localStorage 备份默认关闭。",
    "en": "Independently maintained companion mod. Registers a local Node.js sidecar connecting strictly to 127.0.0.1 local CDP on top-level Antigravity Hub pages to read context usage, submit native /compact, and restore/resend drafts; zero outbound network requests, zero app.asar edits, zero credential/keychain access; localStorage draft backup is opt-in (off by default)."
  },
  "legacyCompatible": false,
  "recommendedNaming": "agy-powertools-mods-*"
}
```

---

## License

[MIT License](./LICENSE)

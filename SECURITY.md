# Security & Privacy Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `2.x` | Yes |
| `1.x` | Security fixes migrated to `2.x` |

---

## Threat Model & Local Architecture

`agy-auto-compact` automates Antigravity's native `/compact` workflow, cross-tab message queueing, and post-compaction context rehydration **without** modifying `app.asar`, Antigravity client binaries, or sibling plugins (`agy-powertools`, `agy-transcript-search`).

### 1. Loopback-Only Network Surface (LS RPC, Aux Pane, CDP)

- **Zero Outbound Network Calls**: All communications stay strictly on `127.0.0.1` / `localhost` (`isLoopbackUrl` enforced; `NODE_USE_ENV_PROXY=0` in `sidecar.json`; direct `node:http` bypassing proxy env vars; HTTP redirects rejected).
- **Language Server Connect-RPC**: Authenticates solely to local `ANTIGRAVITY_LS_ADDRESS` (or live PID-verified `daemon/hub_*.json`) using `x-codeium-csrf-token` from process environment or daemon bootstrap file, with bounded timeouts and 32 MiB payload limits.
- **Aux Pane HTTP Server (`src/ui/aux-server.mjs`)**:
  - Binds exclusively to `127.0.0.1` on the Antigravity-assigned `ANTIGRAVITY_SIDECAR_WEB_PORT` (or explicit port).
  - Every API request (`/api/state`, `/api/config`, `/api/action`, `/api/doctor`) requires the per-launch `ANTIGRAVITY_SIDECAR_UI_TOKEN` (via `x-sidecar-token` header or `?token=` query) verified with `crypto.timingSafeEqual` (fail-closed `401` on empty or mismatched tokens).
  - Serves `SafeContentFrame`-compatible HTML/CSS/JS constructed exclusively with `document.createElement`, `textContent`, `setAttribute`, and `replaceChildren`.
- **CDP Bridge Hardening (`src/sidecar/cdp-client.mjs` & `cdp-bridge.mjs`)**:
  - Verifies `/json/version` browser identity and validates `ws://127.0.0.1:<port>/devtools/page/...` URLs (zero query/hash/credentials).
  - Targets strictly verified Antigravity Hub pages matching the active LS HTTP or HTTPS port + live DOM readiness probe, with exponential backoff and target quarantine (`30s -> 60s -> 120s -> 300s`) on `Page.getFrameTree` timeouts.
  - Binds `Runtime.addBinding('__agyAutoCompactBridge')` gated by per-session `bridgeNonce`, verified top-frame default `executionContextId`, `16,384`-byte payload limit, and per-window rate limiting.
  - Incremental state/config updates push lightweight JSON diffs via `__agyAutoCompact.applyState(...)` instead of re-injecting scripts.

### 2. Hook Safety & Antigravity `2.38.0` Panic Immunity

- `src/hook/pre-invocation.mjs` is shipped disabled (`enabled: false` in `hooks.json`) by default to avoid no-op hook spawns when `agy-context` owns `PreInvocation`; when enabled (`rehydrateEnabled !== false`), it validates sibling `agy-context/src/guard/cli.mjs` (non-symlink regular file confined inside plugins root) and delegates fail-open (`{}` exit `0`).
- Emits strictly plain `{ injectSteps: [{ systemMessage: { systemMessage } }] }` with **zero `metadata` field** (`systemMessage.metadata` is banned by `scripts/check.mjs` and `scripts/privacy-scan.mjs` to avoid Antigravity `2.38.0` `proto_utils.go:34` scrub panics).
- Enforces a hard `<= 12,000` UTF-8 byte ceiling (surrogate-safe binary search) and never dumps source file contents into system messages.

### 3. Zero Unsafe Sinks & Code Hygiene

- Static checks (`npm run check` and `npm run privacy-check`) enforce `<= 400` LOC per `.mjs` file and reject `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval(`, `new Function`, `systemMessage.metadata`, hardcoded user paths, real UUIDs, emails, and secrets across `src/`, `sidecars/`, and `scripts/`.

### 4. Durable WAL Outbox & Privacy Controls

- **Transactional Outbox (`src/sidecar/outbox-wal.mjs`)**:
  - Persists intercepted/queued message snapshots atomically (`0o600` POSIX mode inside `0o700` `PLUGIN_DATA/outbox/`) only while waiting for compaction & verified landing, with an enforced `outboxTtlMs` (`600,000 ms` / 10 min default).
  - Never silently deletes unsent messages on TTL expiry: `pruneExpired()` / `loadFromDisk()` transition timed-out items to `expired` (`lastError: 'ttl-expired'`) on disk for user review/retry, and `shredAndUnlink()` runs on the cascade WAL file once empty after verified delivery (`markSentAndPurge`) or explicit user `discard` (as well as across existing owned WAL files when disabling persistence).
  - Setting `persistOutboxWal: false` keeps queued items strictly in sidecar RAM (zero disk writes).
- **Zero Prompt Logging**: `auto-compact.log` logs only lifecycle, RPC/CDP diagnostics, and sanitized error codes (`safeErrorMessage()` strips home paths, bearer tokens, and query tokens). Draft text, prompts, `focusPrompt`, and `reanchorNote` are never written to logs or `--probe`/`doctor` output.
- **Zero Credential Access**: Never reads OAuth tokens, refresh tokens, API keys, `ai-providers.json`, or OS credential stores (Keychain / Credential Manager / Secret Service).
- **Safe Install & Uninstall**: `scripts/install.mjs` uses atomic staging + backup rollback and never copies `.git/`, `test/`, `scripts/`, or symlinks. `scripts/uninstall.mjs` protects `agy-powertools`, `agy-transcript-search`, and shared `.gemini` parents, retries Windows `EBUSY`/`EPERM` cleanly, and `--purge-data` removes only plugin-owned files/subdirs while preserving unrelated user files.

---

## Responsible Disclosure

If you discover a security or privacy vulnerability in `agy-auto-compact`:

1. **Do not** disclose exploitable details publicly before a fix is available.
2. Open a private report via **GitHub Security Advisories**:
   - <https://github.com/liangsiweiethan-wq/agy-auto-compact/security/advisories/new>
3. Include affected version, OS/Node version, reproduction steps, and impact.
4. For general bugs or feature requests, open an issue at:
   - <https://github.com/liangsiweiethan-wq/agy-auto-compact/issues>

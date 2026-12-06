# Security & Privacy Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.x` | Yes |

---

## Threat Model: Local Chrome DevTools Protocol (CDP)

This plugin automates Antigravity's native `/compact` workflow **without** modifying `app.asar`, client binaries, or `agy-powertools`. To do so, its local Node.js sidecar connects to the local Chromium DevTools endpoint exposed by Antigravity when launched with `--remote-debugging-port`.

### Understanding Local CDP Exposure

- Any local debugging port bound to loopback (`127.0.0.1`) is reachable by other processes running under the same local OS user account.
- **Keep `--remote-debugging-port` bound strictly to loopback (`127.0.0.1`)** — never expose Antigravity's debugging port on `0.0.0.0` or forward it across untrusted networks.
- This plugin does **not** open any new listening sockets or HTTP servers; it acts strictly as a loopback CDP client against Antigravity's existing `DevToolsActivePort`.

### Controls Implemented in This Plugin

1. **Loopback-Only Transport & Proxy Bypass**
   - `sidecars/auto-compact/sidecar.json` sets `"NODE_USE_ENV_PROXY": "0"` so HTTP/WebSocket traffic to `127.0.0.1` cannot be diverted through `HTTP_PROXY` / `HTTPS_PROXY` environment variables.
   - HTTP discovery requests (`/json/version` and `/json` on `127.0.0.1:<port>`) use direct `node:http` (`agent: false`), unconditionally bypassing proxy env vars, rejecting 3xx redirects, bounding payload size (`4 MiB`), and enforcing bounded timeouts (`2000ms` / `2500ms`). Standalone CLI tools warn (`proxyHazard: true`) if `NODE_USE_ENV_PROXY=1` is active for WebSockets.
2. **Browser Identity Verification (`/json/version`)**
   - Before listing targets or connecting WebSockets, `verifyAntigravityBrowser()` checks `/json/version` to confirm `Browser` / `User-Agent` identifies Antigravity/Electron/Chrome and validates any returned browser `webSocketDebuggerUrl` against the expected port.
3. **Strict WebSocket URL Validation (`validateCdpWsUrl`)**
   - `connectCdp()` unconditionally requires a valid integer `expectedPort` (`1..65535`) and verifies every CDP WebSocket URL satisfies:
     - Protocol is strictly `ws:` (no `wss:`, `http:`, etc.)
     - Hostname is a loopback address (`127.0.0.1`, `localhost`, `[::1]`, `::1`)
     - Port matches the exact integer read from `DevToolsActivePort`
     - Zero embedded credentials (`username` / `password`), zero query parameters (`?`), and zero URL fragments (`#`)
     - Pathname starts with `/devtools/page/` (or `/devtools/browser/` during `/json/version` verification)
4. **Top-Level Hub Verification & Context-Locked Bridge (`isHubTarget`, `Page.getFrameTree`, `Runtime.enable`)**
   - `isHubTarget()` restricts targets to `type === 'page'` on loopback `http:`/`https:` Hub routes (`/`, `/c/*`, `/workspace*`, `/workbench*`).
   - Before installing `Runtime.addBinding` or `Page.addScriptToEvaluateOnNewDocument`, `attachTarget()` verifies the top-frame default execution context via `Page.getFrameTree` + `Runtime.enable` and runs a live Hub readiness probe (`.surface-composer-card`, `[data-testid="agent-input-box"]`, `__agyNativeAdapter`, or Antigravity title) so arbitrary `localhost` dev pages are never touched.
   - `Runtime.bindingCalled` (`__ptModAutoCompactBridge`) rejects any payload whose `executionContextId` does not match the verified top-frame default context, and navigation off loopback origins closes the CDP session.
5. **Safe Script Injection & Lifecycle Hygiene**
   - The sidecar uses `Page.addScriptToEvaluateOnNewDocument` and `Runtime.evaluate` solely to run the plugin's own bundled renderer script with JSON-serialized, schema-validated config values (`normalizeConfig()`).
   - The slash command is hardcoded (`COMPACT_COMMAND = '/compact'`), `focusPreset` is validated against `none | coding | research | writing | custom`, and `focusPrompt` is stripped of ASCII control characters and capped at 500 characters (`sanitizeFocusPrompt()`).
   - Config updates reconcile via monotonic revision tracking (`desiredRev`), remove the prior `newDocScriptId` (`Page.removeScriptToEvaluateOnNewDocument`) before registering the replacement, and push live updates via `setConfig(...)`, preventing script accumulation or job interruption.
   - Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval(` calls exist in `lib/` or `sidecars/`; UI elements are constructed strictly with `document.createElement` and `textContent`.
6. **Fail-Closed Config, Non-Destructive Lock & Safe Install/Uninstall**
   - Malformed or type-invalid `config.json` keeps the last known good configuration while running, or defaults to `mode: "off"` on cold start, logging only stable error codes (`JSON_PARSE_ERROR`, `INVALID_CONFIG_MODE`, etc.) with zero raw input excerpts.
   - `lib/lock.mjs` serializes exclusive lock acquisition and stale recovery via a mutex directory (`runtime.lock.json.acquire.lock`) and atomic `renameSync`, tracks `lock.lost` if ownership is superseded (stopping automation gracefully), and **never** sends `SIGTERM` or `SIGKILL` to an unverified PID.
   - `scripts/install.mjs` and `scripts/uninstall.mjs` unconditionally protect `agy-powertools` and shared `.gemini` parent paths and verify `plugin.json` ownership before replacing or removing non-empty directories.

---

## Privacy Posture

- **Opt-In Crash Draft Backup (OFF by Default)**:
  - `persistDraftBackup` defaults to `false`. While disabled, your draft text is never written to browser `localStorage`, and any stale `ptmod:auto-compact:draft:*` keys are purged when the plugin runs.
  - When explicitly enabled by the user, draft text is stored only under `localStorage` key `ptmod:auto-compact:draft:<cascadeId>` with an enforced **10-minute TTL** (`DRAFT_TTL_MS`), automatically cleared after restore or confirmed resend, and never stores media attachments on disk. Note that while the browser window is closed or unloaded, keys persist until the plugin runs again, `uninstall.mjs --purge-data` clears reachable Hub windows, or you delete them in DevTools.
- **Redacted Read-Only Diagnostics (`--probe`)**:
  - `npm run probe` (`node sidecars/auto-compact/main.mjs --probe`) is strictly read-only (writes zero files), constructs redacted state via an explicit allowlist (omitting `focusPrompt`, masking `/c/[redacted]`, `cascadeId`, `convState` internals, `activeJob.cascadeId`, and absolute `DevToolsActivePort` paths), and fails closed on cold malformed `config.json`. Pass `--verbose` only for local debugging when you intentionally want unredacted paths/URLs.
- **Zero Prompt Logging**:
  - `auto-compact.log` (rotated at 256 KiB to `auto-compact.log.1`) records only sidecar lifecycle events, target attach/detach status, mode updates, and error messages. User prompts, draft text, attachments, and `focusPrompt` values are never logged.
- **Zero Telemetry & Zero Credential Access**:
  - Zero outbound network calls (loopback `127.0.0.1` only).
  - Never accesses OAuth tokens, Refresh Tokens, API keys, `ai-providers.json` secrets, or OS credential stores (macOS Keychain, Windows Credential Manager, Linux Secret Service).
- **Local File Permissions**:
  - Data directory (`0o700`) and files (`0o600`) apply owner-only POSIX modes on macOS and Linux. On Windows, POSIX mode bits are no-ops and standard OS user-profile ACLs govern access to `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-powertools-mods-auto-compact\`.

---

## Responsible Disclosure

If you discover a security or privacy vulnerability in this plugin:

1. **Do not** disclose exploitable details in a public issue before a fix is available.
2. Submit a private report via **GitHub Security Advisories**:
   - <https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact/security/advisories/new>
3. Include affected version, OS/Node version, reproduction steps, and impact.
4. For non-sensitive bugs or feature requests, open a standard issue at:
   - <https://github.com/liangsiweiethan-wq/agy-powertools-mods-auto-compact/issues>

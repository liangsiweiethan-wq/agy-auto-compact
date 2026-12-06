# Changelog

All notable changes to `agy-powertools-mods-auto-compact` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-06

### Added

- **Mode A (`auto`) — Two-Phase Auto `/compact` & Verified Auto-Resend**:
  - Intercepts normal message sends (`Enter`, `Cmd/Ctrl+Enter`, Send button) when context usage crosses `percentThreshold` (`%`) **or** `tokenThreshold` (tokens).
  - Inserts a genuine Antigravity Lexical `beautifulMention` `/compact` node (`SLASH_COMMAND_TYPE_SYSTEM` metadata, with native slash-menu fallback and chip verification) and optional `focusPrompt` — never submits literal plain text `"/compact"`.
  - Captures and restores Lexical `EditorState`, plain text, and media attachments with pre-compact detach verification and post-compact round-trip verification (`attachmentsMatch`).
  - Evaluates verified post-compact drop past `compactedPending`, supports `autoResend: false`, confirms send receipt (`sendReceiptTimeoutMs`), and supports cancellation at any point including the 100ms pre-resend settle window.
  - Full per-conversation isolation by `cascadeId` (jobs, pause state, cooldown, circuit breaker, hysteresis auto-unlock, and scoped draft restore buttons).
- **Mode B (`confirm`) — Non-Disruptive Confirm-Before-Send Banner**:
  - Leaves composer draft and attachments untouched and offers `压缩后发送`, `本次直接发送`, `本会话暂停`, and `取消` / `Esc`.
- **In-UI Settings Popover (`⚙`) & Status Badge**:
  - Inline settings panel above the composer for mode, `%`/token thresholds, `autoResend`, opt-in `persistDraftBackup`, custom `focusPrompt`, live usage telemetry, last compaction stats, and manual `/compact` trigger.
  - Atomic persistence to `config.json` via CDP `Runtime.addBinding` (`__ptModAutoCompactBridge`) and hot config propagation (`setConfig`) without disposing active jobs or accumulating `Page.addScriptToEvaluateOnNewDocument` registrations.
- **Hardened Sidecar & Cross-Platform Tooling**:
  - Loopback-only CDP client (`127.0.0.1`, `NODE_USE_ENV_PROXY=0`, `redirect: 'error'`, `/json/version` check, strict `validateCdpWsUrl`, top-level Hub target check).
  - Fail-closed `config.json` loading and non-destructive exclusive single-instance heartbeat lock (`runtime.lock.json`).
  - Strictly read-only, redacted-by-default diagnostic CLI (`npm run probe` / `--probe --verbose`) and live renderer cleanup (`--dispose-all`).
  - Cross-platform install (`scripts/install.mjs`), clean uninstall (`scripts/uninstall.mjs [--purge-data]`), privacy/safety scanner (`scripts/privacy-scan.mjs`), `node:test` + `node:vm` test suite, and GitHub Actions CI matrix across Linux, macOS, and Windows on Node 22 & 24.
  - Bilingual documentation (`README.md`, `README_EN.md`) and security/privacy policy (`SECURITY.md`) compliant with Agy Powertools `COMPANION_PLUGINS.md`.

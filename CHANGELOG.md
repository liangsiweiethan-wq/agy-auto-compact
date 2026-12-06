# Changelog

All notable changes to `agy-powertools-mods-auto-compact` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-06

### Added

- **Mode A (`auto`) — Two-Phase Auto `/compact` & Verified Auto-Resend**:
  - Intercepts normal message sends (`Enter`, `Cmd/Ctrl+Enter`, Send button) when context usage crosses `percentThreshold` (`%`) **or** `tokenThreshold` (tokens).
  - Inserts a genuine Antigravity Lexical `contextScopeItemMention` (v2.38.0, rejecting `@contextScopeItemMention` fallback text) or `beautifulMention` `/compact` node (`SLASH_COMMAND_TYPE_SYSTEM` metadata, with native slash-menu fallback and chip verification) and optional focus retention instruction — never submits literal plain text `"/compact"`.
  - **Compaction Focus Presets (`focusPreset`)**: Built-in high-density presets (`none` | `coding` | `research` | `writing` | `custom`) with up to 500-character custom focus instructions (`sanitizeFocusPrompt`).
  - Captures and restores Lexical `EditorState`, plain text, and media attachments with pre-compact detach verification (`media.readError` fail-closed guard) and post-compact round-trip verification (`attachmentsMatch` via `WeakMap` token identity).
  - **Zero-Loss Recovery Queue & Dirty-Safe Restore (`pendingRestoresByCascade`)**: Restores plain-text drafts via Lexical `setComposerLines` (`dirtyLeaves` host sync) and `@` rich-node drafts via `setEditorState` + selection `le.update`, settles 180ms past host `input-draft-sync` debounce before resend, queues drafts across navigation/timeout/cancel/occupation/unconfirmed-receipt without discarding, auto-backfills on return to an empty composer while retaining the persistent recovery bar, and enforces a 4.5s Phase 2 no-busy floor unless significant usage drop is already confirmed.
  - Evaluates verified post-compact drop including `compactedPending` (`post-compact-estimate`) unlock when below both thresholds with significant gain or `observedBusy && hasAnyDrop` (exiting Phase 3 cleanly), supports `autoResend: false`, confirms send receipt (`sendReceiptTimeoutMs`), and supports cancellation at any point including the 180ms pre-resend settle window.
  - Full per-conversation isolation by `cascadeId` (jobs, pause state, cooldown, circuit breaker, hysteresis auto-unlock, scoped draft restore buttons, and `f.alternate` + `data.conversationId` + `stateRev` ranked React fiber context reader).
- **Mode B (`confirm`) — Non-Disruptive Confirm-Before-Send Banner**:
  - Leaves composer draft and attachments untouched, includes an inline editable focus prompt pre-filled from the active `focusPreset`, and offers `压缩后发送`, `本次直接发送`, `本会话暂停`, and `取消` / `Esc`.
- **In-UI Settings Popover (`⚙`) & Status Badge**:
  - Always-reachable inline settings badge and popover above the composer (including `off` mode and below threshold) for mode, `%`/token thresholds, `autoResend`, opt-in `persistDraftBackup`, compaction focus preset dropdown + conditional custom input, live usage telemetry, last compaction stats, and manual `/compact` trigger.
  - Atomic persistence to `config.json` via verified top-frame CDP `Runtime.addBinding` (`__ptModAutoCompactBridge`) with save acknowledgement (`onBridgeSaveResult`) and hot config propagation (`setConfig`) without disposing active jobs or accumulating `Page.addScriptToEvaluateOnNewDocument` registrations.
- **Hardened Sidecar & Cross-Platform Tooling**:
  - Loopback-only CDP client (`127.0.0.1`, direct `node:http` bypassing proxy env vars, redirect rejection, `/json/version` check, strict `validateCdpWsUrl`, top-level Hub target & default execution-context guard).
  - Fail-closed `config.json` loading and atomic directory-mutex-guarded exclusive single-instance heartbeat lock (`runtime.lock.json` with lock-loss self-stop).
  - Strictly read-only, allowlist-redacted diagnostic CLI (`npm run probe` / `--probe --verbose`) and verified live renderer cleanup (`--dispose-all`).
  - Cross-platform install (`scripts/install.mjs` with `plugin.json` ownership guard), clean uninstall (`scripts/uninstall.mjs [--purge-data]` with backup purge ordering), privacy/safety scanner (`scripts/privacy-scan.mjs`), `node:test` + `node:vm` test suite, and GitHub Actions CI matrix across Linux, macOS, and Windows on Node 22 & 24 (Node `>=22.4.0`).
  - Bilingual documentation (`README.md`, `README_EN.md`) and security/privacy policy (`SECURITY.md`) compliant with Agy Powertools `COMPANION_PLUGINS.md`.

### Fixed

- **Antigravity v2.38.0 `contextScopeItemMention` & Health Telemetry**: Added `isCompactMentionNode` supporting both `contextScopeItemMention` (accepting `[/compact](slashCommand;compact)` and numeric proto3 enum `type === 1` alongside `SLASH_COMMAND_TYPE_SYSTEM`, rejecting `'@contextScopeItemMention'` fallback text) and `beautifulMention`, prioritized `contextScopeItemMention` in Strategy A with `beautifulMention` and slash-menu fallback, skipped manual `[...](slashCommand;...)` chips in `handleSubmitEvent`, recognized leftover `[/compact](slashCommand;compact)` in `safeRestoreSnapshot`, aborted `/compact` insertion cleanly if the user types during wait without clearing new text, and exposed/redacted `health.hasContextScopeMention`.
- **Context Usage & Plan-Execute Alignment (`!compactedPending`)**: Unified `readDomContextUsage` and `buildUnifiedProbeExpression` to align `estimatedUsedTokens`, non-`compacted` `[data-testid="context-usage-indicator"]` `aria-label` percentages, and Plan-Execute (`hasOrchestrator`) active planner promotion (`model-selector-trigger` matching via `matchesModelTriggerLabel`, maximum `compactions`, and `maxTokens` tie-break) while keeping `compactedPending`, `isCurrent.role === 'planner'`, and card-scoped queries (`card.querySelector(...)` when `card` is present) strictly isolated from sibling cards.
- **Recovery Queue, Send-Receipt & Sidecar/Lock Hardening**: Pruned expired `pendingRestoresByCascade` entries past `DRAFT_TTL_MS`, gated busy+empty auto-clear on explicit manual submit (`manualSubmitSeenAt`), preserved `pendingRestoresByCascade` across hot `buildHash` upgrades (`__ptModAutoCompactHandoff`), awaited `submitRes.promise` settlement in `waitForSendReceipt` even after immediate composer clear, preserved `autoBackfilled` across route switches for `fallback-restored` / `receipt-unconfirmed` / `cancelled`, switched `computeEngineHash` to SHA-256 over version + rendered script body, failed closed on `Page.getFrameTree` / non-matching `topFrameId` contexts, mutex-guarded `lock.touch()`/`lock.release()` (`withGuardDir` + 3-strike sidecar exit on `lock-touch-failed`), added a 30s `rejectedTargets` DOM-probe negative cache (invalidated on URL change), and serialized per-target script/config updates via `entry.syncChain`.

# Changelog

All notable changes to `agy-auto-compact` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1] - 2026-12-23

### Changed

- **Config Hardening & UI/Pill Sync (`ee317ff`)**: Switched UI/pill config saves to sparse patches with serialized flushing, strict integer validation, `409` disk conflict detection, and hot-reload logging; exposed `maxAuto` and thresholds in `npm run doctor`.
- **Hook Consolidation & Doc Alignment (`37a1e16`, `c7e5c38`)**: Disabled the redundant `PreInvocation` hook by default (`hooks.json` `"enabled": false`) and replaced duplicated rehydration modules with a thin fail-open delegate to sibling `agy-context`; unified `README.en.md` and domain-named unit test suites.
- **Version Alignment**: Bumped `package.json`, `plugin.json`, `src/shared/constants.mjs`, `src/renderer/bridge-client.mjs`, `docs/ARCHITECTURE.md`, `README.md`, and `README.en.md` to `2.0.1`.

### Fixed

- Matched Antigravity Hub CDP targets strictly by protocol against `lsHttpPort` / `lsHttpsPort` (`ee317ff`).
- Woke `idle-auto` sessions armed after a concurrency-cap collision (`f2f70b9`).
- Avoided multi-model compaction double-counting, supported `maxAutoCompactions: 0` (unlimited) with capped state UI (`c372cfa`), ignored foreign `PLUGIN_DATA` directories (`2acaa8f`), and added `rehydrateEnabled` toggle with `agy-context` marker deduplication (`9541a99`).
- Replaced legacy `agy-transcript-search` references in `README.md` and `docs/ARCHITECTURE.md` with `agy-context`.

## [2.0.0] - 2026-12-07

### Added

- **Standalone Unified Plugin Identity (`agy-auto-compact`)**:
  - Upgraded from a Powertools-coupled mod (`agy-powertools-mods-auto-compact` v1.0.0) into an independent, zero-dependency Antigravity v2 companion plugin combining pre-compact orchestration, zero-loss cross-tab message recovery, Aux Pane dashboard, and post-compact `PreInvocation` rehydration.
  - Automatic first-run read/import migration (`migrateLegacyConfigIfNeeded`) from `../agy-powertools-mods-auto-compact/config.json` (bumping stale `postIdleMetricWaitMs <= 3000` to `6000`, translating legacy `mode: "auto"` to `"pre-send-auto"`, removing legacy `enabled`/`hysteresisPercent`/`persistDraftBackup` shims, and setting `schemaVersion: 2`).
- **SSOT Telemetry & Hybrid Fallback (`src/sidecar/{ls-client,protobuf,sqlite-reader,telemetry-store}.mjs`)**:
  - Primary telemetry via Language Server Connect-RPC (`GetAllCascadeTrajectories`, incremental `GetCascadeTrajectoryGeneratorMetadata` with `includeMessages: false`, `GetCascadeTrajectorySteps`) with per-`(method, cascadeId, offset)` single-flight deduplication and `BigInt` timestamp parsing.
  - Read-only `node:sqlite` (`DatabaseSync(..., { readOnly: true })`) + self-contained protobuf wire decoder fallback (`conversations/<id>.db`: `gen_metadata`, `steps` `step_type=23`, `trajectory_meta`) when LS RPC is busy/unavailable.
  - Plan-Execute orchestrator planner promotion, `compactedPending` immediate drop estimation with 60s deadlock breaker, and 30-item `recentOutcomes` ring buffer.
- **Idle-Safepoint Compaction FSM & Dual-Axis Evaluation (`src/sidecar/compaction-fsm.mjs`)**:
  - Clock-injectable per-`cascadeId` FSM (`IDLE | ARMED | GRACE_WAIT | DISPATCHING | COMPACTING | SETTLING | COOLDOWN | CIRCUIT_OPEN`) implementing all 5 safety invariants: `BOOT_EXEMPT`, transition-only `RUNNING -> IDLE` trigger (skipping `CANCELING`, subtrajectories, and stale sessions beyond `idleRecentWindowMs`), global concurrency cap `= 1` with visible `idleGraceMs` countdown (`15s`) + `snoozeByTyping` + 1-click Cancel/Pause, auto-demotion to Handoff recommendation at `compactionCount >= maxAutoCompactions` (`2`), and monotonic `dispatchEpoch` fencing + hysteresis auto-unlock.
  - Supports `idle-auto` (new default), `pre-send-auto`, `confirm`, and `off` modes, plus manual `compactNow` and `armWhenIdle`.
- **Transactional WAL Outbox & Adaptive Dual-Transport (`src/sidecar/{outbox-wal,dispatch-transport}.mjs`)**:
  - Durable `0o600` WAL persistence (`persistOutboxWal: true`, `outboxTtlMs: 600000`) with `ack-before-clear` interception, `sending -> unknown` crash reconciliation, `.corrupt.<ts>` quarantine, `expired` retention for unsent TTL items, `shredAndUnlink()` zero-fill cleanup strictly on verified `sent` / explicit `discard`, native pass-through for oversized (`> 16 KiB`) drafts, and full Lexical-to-`TextOrScopeItem[]` serialization (`\n\n` multiline, `autolink`, decimal/alpha/roman `list`, `ghost-text` stripping, `@file`/`@folder` `ContextScopeItem`).
  - Adaptive `transportMode: "auto"` (`lsClient.sendUserCascadeMessage` primary with `[/compact](slashCommand;compact)`, preserved `userConfig`, `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE`, and 3-state `sent | failed | unknown` trajectory verification without blind CDP replay on ambiguous network timeouts; thin CDP `ClipboardEvent('paste')` fallback with `[data-lexical-decorator="true"]` leak rollback).
- **Hardened CDP Bridge & Modular Renderer (`src/sidecar/{cdp-client,cdp-bridge}.mjs`, `src/renderer/`)**:
  - Loopback-only CDP with exponential backoff + target quarantine (`30s -> 60s -> 120s -> 300s`) on `Page.getFrameTree` timeouts, `bridgeNonce` + 16 KiB limit + rate limiting, and incremental `applyState` JSON pushes without bundle re-injection.
  - Real browser ES modules (`i18n`, `composer-adapter`, `pill-ui`, `bridge-client`) assembled via `bundle.mjs` (`<= 35 KB` IIFE), `MutationObserver` DOM mounting (zero 500ms idle polling), path-safe slash regex, ultra-short confirmation word bypass, and `24.3% · 124k/512k` pill telemetry.
- **Official Antigravity Aux Pane Dashboard (`src/ui/`)**:
  - `has_web_ui: true` (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) loopback HTTP server with `timingSafeEqual` token auth and `SafeContentFrame blob:` assets displaying live sessions, outbox recovery queue, unified auto-save settings, collapsible Advanced section, 1-click Handoff Brief generator, recent outcomes, and live doctor telemetry.
- **Integrated `PreInvocation` Rehydration Hook (`hooks.json`, `src/hook/`)**:
  - Modularized `agy-context-guard` (`<= 12 KB` UTF-8 cap, fork ancestor lineage, modified files, repo rule paths, `agy-transcript-search_fts` lookup hint) with disjoint `rehydrate-state/<cid>.json` ownership, read-only legacy state import from `../agy-context-guard/state/<cid>.json`, dual-marker deduplication (`[AGY-CONTEXT-GUARD REHYDRATE` + `[AGY-AUTO-COMPACT REHYDRATE`), neutral open-source default re-anchor (`config.reanchorNote` / `config.reanchorFile` override), panic-free plain `systemMessage` output (zero `metadata`), and configurable notification toggles (`onWatermark` defaults `false`).
- **Diagnostics, Static Gates & Release Automation (`scripts/`, `.github/workflows/`, `AGENTS.md`)**:
  - Added `scripts/check.mjs` (recursive syntax check, `<= 400` LOC gate, forbidden-sink lint, `README`/`DEFAULT_CONFIG` parity check, bundle hash smoke check) and `scripts/doctor.mjs` (read-only live LS/SQLite/CDP/lock/config/panic diagnostic).
  - Upgraded `scripts/install.mjs` (atomic staging + rollback, legacy dir pruning, Node `>= 22.17.0` + `node:sqlite` check) & `scripts/uninstall.mjs` (Windows `EBUSY` retry, selective `--purge-data`), added `docs/ARCHITECTURE.md`, `AGENTS.md`, `assets/logo.svg`, and `.github/workflows/release.yml`.

### Removed

- Removed the monolithic 4,815-line template-literal `lib/renderer-script.mjs` and 6,477-line `test/auto-compact.test.mjs`, replacing them with modular `src/` files and fast fake-clock `test/{unit,contract,fault-injection}/` suites.
- Removed React Fiber context-usage guessing, 6,000-hook `capturePinnedSendMessage` closure walking, 500ms idle DOM polling, and `buildMarkdown` dead code in the hook.

## [1.0.0] - 2026-12-06

### Added

- **Mode A (`auto`) — Two-Phase Auto `/compact` & Verified Auto-Resend**:
  - Intercepted normal message sends (`Enter`, `Cmd/Ctrl+Enter`, Send button) when context usage crossed `percentThreshold` (`%`) or `tokenThreshold` (tokens).
  - Inserted native Antigravity Lexical `contextScopeItemMention` / `beautifulMention` `/compact` chips with `focusPreset` presets (`none` | `coding` | `research` | `writing` | `custom`), captured/detached attachments, verified post-compact drop (`compactedPending`, `minGainPercent`, `minGainTokens`), restored drafts via `setComposerLines` / `setEditorState`, and supported per-`cascadeId` `pendingRestoresByCascade` recovery queues.
- **Mode B (`confirm`) — Non-Disruptive Confirm-Before-Send Banner**:
  - Presented inline confirmation banner with editable focus prompt and `压缩后发送`, `本次直接发送`, `本会话暂停`, and `取消` / `Esc`.
- **In-UI Settings Popover & Hardened Sidecar**:
  - Inline settings popover synced via `__ptModAutoCompactBridge`, loopback-only CDP client, directory-mutex heartbeat lock (`runtime.lock.json`), `--probe` read-only CLI, cross-platform installer/uninstaller, privacy scanner, bilingual docs, and 3-OS GitHub Actions CI.

### Fixed

- Hardened v2.38.0 `contextScopeItemMention` handling, Plan-Execute orchestrator active planner promotion, recovery queue TTL pruning, send-receipt settlement, SHA-256 engine hashing, top-frame CDP context locking, and `syncChain` serialization.

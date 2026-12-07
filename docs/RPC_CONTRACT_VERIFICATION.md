# Live Antigravity 2.38.0 RPC & SQLite Contract Verification (Step 0 Smoke Gate)

Verified on `2026-12-07` against local Antigravity Desktop `2.38.0` (`language_server` `hub-2.38.0`, `agy` CLI `1.5.25`) using a single disposable conversation (`flash_lite`), which was deleted cleanly immediately afterward (`DeleteConversation: 200`).

## 1. Endpoints & Headers

- **LanguageServerService** (`http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/<Method>`):
  - Headers: `Content-Type: application/json`, `x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}`.
- **ConversationService** (`http://${ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/<Method>`):
  - Headers: `Content-Type: application/json`, `Connect-Protocol-Version: 1`, `x-antigravity-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}`.

## 2. Empirical Results

| RPC / Storage Probe | Request / Path | Observed Status & Latency | Key Response Facts |
|---|---|---|---|
| `GetAllCascadeTrajectories` | `{"excludeSubtrajectories": true}` | `200` / `13 ms` | Returns `trajectorySummaries[cascadeId]` with `status`, `stepCount`, `lastModifiedTime`, `lastUserInputTime`, `lastUserInputStepIndex`, `annotations`, `trajectoryMetadata`, `latestExecutorTerminationReason`. |
| `GetCascadeTrajectoryGeneratorMetadata` | `{"cascadeId": "<id>", "generatorMetadataOffset": 0, "includeMessages": false}` | `200` / `2 ms` | Incremental tail only (`includeMessages: false` avoids multi-MB payload); returns `chatModel.{model, usage.{inputTokens, cacheReadTokens, outputTokens, thinkingOutputTokens, responseOutputTokens, apiProvider}, chatStartMetadata.{startStepIndex, checkpointIndex, contextWindowMetadata.{estimatedTokensUsed, maxContextTokens, tokenBreakdown}}}`. |
| `GetCascadeTrajectorySteps` | `{"cascadeId": "<id>", "stepOffset": N}` | `200` / `1 ms` | Fetches tail steps or `lastUserInputStepIndex` (`steps[].type`, `CORTEX_STEP_TYPE_CHECKPOINT`); empirically verified on live Antigravity `2.38.0` that `steps[].userInput` includes `clientMessageId` (UUID string) alongside `items`, `userResponse`, `activeUserState`, `userConfig`, and `userAgentSpec`. |
| `SendUserCascadeMessage` (`/compact`) | `{"cascadeId": "<id>", "items": [{"item": {"slashCommand": {"info": {"name": "compact", "type": "SLASH_COMMAND_TYPE_SYSTEM"}}}}], "cascadeConfig": "<userConfig if present>", "clientMessageId": "..."}` | `200 {}` / `1614 ms` to `CHECKPOINT` | Sidecar-originated `slashCommand` accepted directly by LS; deterministically produced `[CORTEX_STEP_TYPE_USER_INPUT, CORTEX_STEP_TYPE_CHECKPOINT]`. |
| `SendUserCascadeMessage` (`WHEN_IDLE`) | `{"cascadeId": "<id>", "items": [{"text": "..."}], "deliveryStrategy": "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE", "clientMessageId": "..."}` | `200 {}` | Native server-side queuing succeeded; produced `[CORTEX_STEP_TYPE_USER_INPUT, CORTEX_STEP_TYPE_SYSTEM_MESSAGE, CORTEX_STEP_TYPE_PLANNER_RESPONSE]`. |
| SQLite Fallback (`DatabaseSync` read-only) | `~/.gemini/antigravity/conversations/<id>.db` | Instant local read | Confirmed tables: `trajectory_meta`, `steps` (`idx, step_type, status, has_subtrajectory, metadata, step_payload, ...`), `gen_metadata` (`idx, data, size`), `executor_metadata`, `parent_references`, `trajectory_metadata_blob`, `battle_mode_infos`. |

## 3. Architectural Decision

- **Decision Rule Triggered**: Because `SendUserCascadeMessage` (`/compact`) cleanly generated `CORTEX_STEP_TYPE_CHECKPOINT` in `1.6s` and `WHEN_IDLE` queued resend worked natively, default `transportMode` is locked to **`"auto"`** (LS RPC primary copying `steps[lastUserInputStepIndex].userInput.userConfig` when present, with thin CDP `ClipboardEvent('paste')` fallback).
- **Daemon Discovery Safety**: `~/.gemini/antigravity/daemon/hub_*.json` can contain stale files from exited sessions; fallback discovery must check `process.kill(pid, 0)` (liveness) and prefer active `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` first.

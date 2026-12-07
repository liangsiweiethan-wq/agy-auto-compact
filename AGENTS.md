# Repository Guidelines (`agy-auto-compact`)

This repository implements **AGY Auto Compact (`agy-auto-compact`)**, a zero-dependency Node.js (`>= 22.17.0`) pure-ESM Antigravity v2 companion plugin combining idle-safepoint & pre-send auto `/compact`, a transactional WAL outbox for zero-loss cross-tab resend, an Aux Pane dashboard, and a lean `PreInvocation` post-compaction rehydration hook.

## Non-Negotiable Engineering Rules

1. **Single-Writer Deployment Rule**
   - Never edit `~/.gemini/config/plugins/agy-auto-compact/` directly.
   - Make all edits in this git repo, verify with `npm run check && npm test && npm run privacy-check`, and deploy via `node scripts/install.mjs` (atomic staging + backup swap).

2. **Zero-Async-Gap-Before-Submit Rule**
   - Never place an `await` between final verification of `(cascadeId, navGen, compactMentionNode, attachments)` and `submit()`.
   - Every Language Server / CDP / async call MUST have a bounded timeout, single-flight deduplication for read/metadata RPCs, and 3-state landing verification (`sent | failed | unknown` — never assume `sent` on timeout).
   - `src/hook/pre-invocation.mjs` MUST emit strictly plain `{ injectSteps: [{ systemMessage: { systemMessage } }] }` with **NO `metadata` key** (prevents Antigravity `2.38.0` `proto_utils.go:34` scrub panic).

3. **`<= 400` LOC Modularity & Hygiene**
   - Every `.mjs` file under `src/`, `sidecars/`, `scripts/`, and `test/` MUST stay `<= 400` lines (`wc -l`).
   - Zero third-party npm dependencies (`dependencies` and `devDependencies` stay empty).
   - Zero unsafe sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `eval(`, `new Function`, `systemMessage.metadata`) anywhere in `src/`, `sidecars/`, or `scripts/`.
   - Never commit personal paths, real UUIDs, emails, secrets, or private local prompt overrides (`config.reanchorNote` / `config.reanchorFile` remain strictly in local `plugin_data/agy-auto-compact/config.json`).

4. **Fake-Timer + Real Host Contract Testing**
   - All FSM, grace countdown, debounce, backoff, and WAL TTL tests MUST use injected fake clocks so the full `npm test` suite completes in `< 2.5s` wall-clock time.
   - Keep contract fixtures (`test/contract/`) aligned with verified Antigravity `2.38.0` payloads (`docs/RPC_CONTRACT_VERIFICATION.md`).

5. **Mandatory Verification Before Commit / Release**
   - Always run:
     ```bash
     npm run check
     npm test
     npm run privacy-check
     npm run doctor
     ```
   - Obtain independent dual-model delta reviews (Claude + GPT/Codex) on any substantive runtime, hook, or sidecar change before committing or tagging a release.

## Directory Map

- `src/shared/` — Constants (`DEFAULT_CONFIG`), config normalization & v1 migration, atomic I/O & redaction utilities, exclusive heartbeat lock.
- `src/sidecar/` — LS Connect-RPC client, protobuf decoder, read-only SQLite fallback, telemetry store, transactional outbox WAL, compaction FSM, adaptive dual-transport dispatcher, CDP client & bridge.
- `src/renderer/` — Modular browser ES sources (`i18n`, `composer-adapter`, `pill-ui`, `bridge-client`) + `bundle.mjs` IIFE assembler.
- `src/ui/` — Loopback-only Aux Pane HTTP server (`aux-server.mjs`) & `SafeContentFrame`-compatible assets.
- `src/hook/` — Thin fail-open `PreInvocation` delegate (`pre-invocation.mjs` -> sibling `agy-context`, `hooks.json` `enabled: false` by default).
- `sidecars/auto-compact/` — Sidecar manifest (`sidecar.json`) and entrypoint (`main.mjs`).
- `scripts/` — `check.mjs`, `doctor.mjs`, `privacy-scan.mjs`, `install.mjs`, `uninstall.mjs`.
- `test/` — `unit/`, `contract/`, and `fault-injection/` suites (`node:test` + `node:assert/strict`).

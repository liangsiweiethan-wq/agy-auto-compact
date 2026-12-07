import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { extractSnapshotItems, stripTransientLexicalJson } from '../../src/renderer/composer-adapter.mjs';
import { createLsClient, extractCascadeConfigForMessage } from '../../src/sidecar/ls-client.mjs';
import { buildTextOrScopeItemsFromSnapshot } from '../../src/sidecar/outbox-wal.mjs';
import { classifyCheckpoint, decodeGeneration } from '../../src/sidecar/protobuf.mjs';
import { clearDatabaseCache, isSqliteSupported, readConversationDb } from '../../src/sidecar/sqlite-reader.mjs';
import { createTelemetryStore } from '../../src/sidecar/telemetry-store.mjs';
import { hasStepClientMessageId } from '../../src/sidecar/transport-verify.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import {
  LEXICAL_FIXTURES,
  RPC_FIXTURES,
  buildCheckpointPayloadBlob,
  buildGenMetadataBlob,
  buildSqliteFixtureDb,
} from '../helpers/fixtures-238.mjs';
import { startMockLsServer } from '../helpers/mock-servers.mjs';

const HOOK_SCRIPT = resolve(import.meta.dirname, '../../src/hook/pre-invocation.mjs');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('contract: Antigravity 2.38.0 host fixtures', () => {
  it('Lexical 2.38.0 fixtures map cleanly to Connect-JSON TextOrScopeItem[]', () => {
    const multi = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.multiline });
    assert.equal(multi.ok, true);
    assert.deepEqual(multi.items, [{ text: 'First requirement line\nSecond requirement line' }]);

    const auto = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.autolink });
    assert.equal(auto.ok, true);
    assert.equal(auto.items[0].text, 'Check endpoint http://127.0.0.1:8080/health now');

    const lists = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.lists });
    assert.equal(lists.ok, true);
    const joined = lists.items.map(i => i.text).join('');
    assert.ok(joined.includes('1. Decimal item'));
    assert.ok(joined.includes('   a. Alpha item'));
    assert.ok(joined.includes('      ii. Roman item'));
    assert.ok(joined.includes('- Bullet item'));

    const ghost = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.ghostText });
    assert.equal(ghost.ok, true);
    assert.deepEqual(ghost.items, [{ text: 'Keep real prompt' }]);
    const rendererGhost = extractSnapshotItems(stripTransientLexicalJson(LEXICAL_FIXTURES.ghostText));
    assert.equal(rendererGhost.text, 'Keep real prompt');
    const rendererFiles = extractSnapshotItems(LEXICAL_FIXTURES.fileMentionScope);
    assert.equal(rendererFiles.hasMentions, true);
    assert.equal(rendererFiles.items[1].item.file.relativeWorkspacePath, 'src/app.mjs');

    const slashMention = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.compactScopeChip });
    assert.equal(slashMention.ok, false);
    assert.equal(slashMention.reason, 'mention-slash-command');

    const files = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.fileMentionScope });
    assert.equal(files.ok, true);
    assert.equal(files.mentionCount, 2);
    assert.equal(files.items[1].item.file.absoluteUri, 'file:///workspace/repo/src/app.mjs');
    assert.equal(files.items[3].item.directory.directoryUri, 'file:///workspace/repo/src/sidecar');
  });

  it('LS Connect-RPC 2.38.0 JSON payloads hydrate telemetryStore & extract userConfig', async (t) => {
    const server = await startMockLsServer((req) => {
      assert.equal(req.headers['x-codeium-csrf-token'], 'csrf-contract');
      if (req.method === 'GetAllCascadeTrajectories') return RPC_FIXTURES.allTrajectories;
      if (req.method === 'GetCascadeTrajectoryGeneratorMetadata') return RPC_FIXTURES.generatorMetadata;
      if (req.method === 'GetCascadeTrajectorySteps') return RPC_FIXTURES.stepsWithUserConfig;
      return {};
    });
    t.after(() => server.close());

    const clock = createFakeClock(Date.parse('2026-12-07T01:21:00Z'));
    const lsClient = createLsClient({
      env: { ANTIGRAVITY_LS_ADDRESS: server.address, ANTIGRAVITY_CSRF_TOKEN: 'csrf-contract' },
    });
    t.after(() => lsClient.close());

    const store = createTelemetryStore({ lsClient, clock, appDataDir: makeTempDir('ac-c-empty-') });
    const snaps = await store.refreshAll({ activeCascadeId: 'cid-active' });
    assert.equal(snaps.length, 1);
    const snap = snaps[0];
    assert.equal(snap.cascadeId, 'cid-active');
    assert.equal(snap.usageText, '24.3% · 124k/512k');
    assert.equal(snap.compactionCount, 1);
    assert.equal(snap.status, 'idle');

    const userCfgRes = await extractCascadeConfigForMessage(lsClient, 'cid-active', snap.lastUserInputStepIndex);
    assert.equal(userCfgRes.ok, true);
    assert.equal(userCfgRes.cascadeConfig.checkpointConfig.maxTokenLimit, 512_000);
    assert.equal(userCfgRes.cascadeConfig.checkpointConfig.tokenThreshold, 240_000);
    assert.equal(hasStepClientMessageId(RPC_FIXTURES.stepsWithUserConfig.steps, 'msg-238-echo-01'), true);
    assert.equal(store.hasClientMessageId('cid-active', 'msg-238-echo-01'), true);
  });

  it('SQLite steps + gen_metadata protobuf wire bytes decode checkpoints and Plan-Execute roles', (t) => {
    assert.equal(isSqliteSupported(), true);
    clearDatabaseCache();
    const appData = makeTempDir('ac-c-sql-');
    t.after(() => {
      clearDatabaseCache();
      rmSync(appData, { recursive: true, force: true });
    });

    const dbDir = join(appData, 'conversations');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'cid-wire.db');

    const plannerBlob = buildGenMetadataBlob({
      modelEnum: 1402,
      modelName: 'Claude Opus 5.5 (High)',
      executionModelEnum: 1530,
      inputTokens: 2_000,
      cacheReadTokens: 122_000,
      usedTokens: 124_000,
      maxTokens: 512_000,
      stepIndices: [10],
    });
    const execBlob = buildGenMetadataBlob({
      modelEnum: 1530,
      modelName: 'Gemini 4 Hydrogen (High)',
      executionModelEnum: 1530,
      inputTokens: 500,
      cacheReadTokens: 15_000,
      usedTokens: 15_500,
      maxTokens: 1_000_000,
      stepIndices: [11],
    });
    const decodedPlanner = decodeGeneration(plannerBlob);
    assert.equal(decodedPlanner.role, 'planner');
    assert.equal(decodedPlanner.providerInputTokens, 124_000);
    assert.equal(decodeGeneration(execBlob).role, 'execution');

    const nonCompactBlob = buildCheckpointPayloadBlob({ nonCompactionTitle: 'Early turn title' });
    const doneCompactBlob = buildCheckpointPayloadBlob({ summary: 'Compacted summary text', requests: ['Task 1'], artifactCount: 2 });
    assert.equal(classifyCheckpoint(nonCompactBlob, { status: 3, hasStatus: true, hasPayload: true }).isCompaction, false);
    assert.equal(classifyCheckpoint(doneCompactBlob, { status: 3, hasStatus: true, hasPayload: true }).isCompaction, true);
    assert.equal(classifyCheckpoint(Buffer.alloc(0), { status: 5, hasStatus: true, hasPayload: true }).isCompaction, true);

    buildSqliteFixtureDb(dbPath, {
      meta: { title: 'Wire session' },
      steps: [
        { idx: 2, step_type: 23, status: 3, step_payload: nonCompactBlob },
        { idx: 5, step_type: 23, status: 5, step_payload: Buffer.alloc(0) },
        { idx: 12, step_type: 23, status: 3, step_payload: doneCompactBlob },
      ],
      genMetadata: [
        { idx: 0, data: plannerBlob },
        { idx: 1, data: execBlob },
      ],
    });

    const parsedDb = readConversationDb(appData, 'cid-wire');
    assert.ok(parsedDb);
    assert.deepEqual(parsedDb.checkpointSteps, [5, 12]);
    assert.equal(parsedDb.latestCheckpoint.stepIndex, 12);
    assert.ok(parsedDb.latestCheckpoint.summaryTokens >= 500);
    assert.equal(parsedDb.generations.length, 2);
  });

  it('PreInvocation hook CLI stdin/stdout contract delegates without metadata and fails open', (t) => {
    const tmp = makeTempDir('ac-c-hook-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const stubCli = join(tmp, 'guard', 'cli.mjs');
    mkdirSync(join(stubCli, '..'), { recursive: true });
    writeFileSync(
      stubCli,
      'export function runGuardHook(raw) {\n'
      + '  const p = JSON.parse(raw);\n'
      + '  return { injectSteps: [{ systemMessage: { systemMessage: `Contract task:${p.conversationId}` } }] };\n'
      + '}\n',
      'utf8',
    );
    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    mkdirSync(pluginData, { recursive: true });
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_CONTEXT_GUARD_CLI: stubCli, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({ conversationId: 'cid-c', transcriptPath: '/tmp/t.jsonl' }),
      encoding: 'utf8',
      env,
    });
    assert.equal(res.status, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.injectSteps.length, 1);
    assert.equal('metadata' in parsed.injectSteps[0].systemMessage, false);
    assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes('Contract task:cid-c'));

    writeFileSync(join(pluginData, 'config.json'), JSON.stringify({ rehydrateEnabled: false }), 'utf8');
    const resDisabled = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({ conversationId: 'cid-c', transcriptPath: '/tmp/t.jsonl' }),
      encoding: 'utf8',
      env,
    });
    assert.equal(resDisabled.status, 0);
    assert.deepEqual(JSON.parse(resDisabled.stdout), {});
  });
});

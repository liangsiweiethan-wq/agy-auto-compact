import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { computeModelUsage, isCompactionCheckpointStep, normalizeLsGeneration } from '../../src/sidecar/context-calc.mjs';
import { createCdpBridge } from '../../src/sidecar/cdp-bridge.mjs';
import { createLsClient } from '../../src/sidecar/ls-client.mjs';
import { classifyCheckpoint } from '../../src/sidecar/protobuf.mjs';
import { clearDatabaseCache } from '../../src/sidecar/sqlite-reader.mjs';
import { createTelemetryStore } from '../../src/sidecar/telemetry-store.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { buildGenMetadataBlob, buildSqliteFixtureDb } from '../helpers/fixtures-238.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('unit: telemetry-store, context-calc, and LS deadline/retry', () => {
  it('aborts slow dripping LS HTTP stream at hard wall-clock deadline and recovers on next call', async (t) => {
    let reqNum = 0;
    const timers = new Set();
    const server = http.createServer((req, res) => {
      reqNum += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (reqNum === 1) {
        // Drip chunk periodically past total 60ms deadline without ever ending
        res.write('{"trajectorySummaries":');
        const id = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(' ');
        }, 15);
        timers.add(id);
        res.on('close', () => clearInterval(id));
      } else {
        res.end(JSON.stringify({ trajectorySummaries: { 'cid-ok': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1 } } }));
      }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    t.after(async () => {
      for (const id of timers) clearInterval(id);
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
    });

    const ls = createLsClient({
      env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`, ANTIGRAVITY_CSRF_TOKEN: 'tok-drip' },
      defaultTimeoutMs: 60,
    });
    t.after(() => ls.close());

    await assert.rejects(() => ls.getAllCascadeTrajectories(), /timeout/i);
    const okRes = await ls.getAllCascadeTrajectories();
    assert.ok(okRes.trajectorySummaries['cid-ok']);
  });

  it('LS rediscovery updates CSRF header for reads on ECONNREFUSED and never replays writes', async (t) => {
    const calls = [];
    let currentAddress = '127.0.0.1:1'; // closed port -> ECONNREFUSED
    let currentToken = 'stale-tok';
    const ls = createLsClient({
      discover: () => ({ source: 'mock', address: currentAddress, csrfToken: currentToken, httpPort: 1 }),
      transport: async ({ address, method, headers }) => {
        calls.push({ address, method, csrf: headers['x-codeium-csrf-token'] });
        if (address === '127.0.0.1:1') {
          currentAddress = '127.0.0.1:2';
          currentToken = 'fresh-tok';
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        }
        return { trajectorySummaries: {} };
      },
    });
    t.after(() => ls.close());

    // Read retries once after rediscovery with new CSRF token
    await ls.getAllCascadeTrajectories();
    assert.deepEqual(calls, [
      { address: '127.0.0.1:1', method: 'GetAllCascadeTrajectories', csrf: 'stale-tok' },
      { address: '127.0.0.1:2', method: 'GetAllCascadeTrajectories', csrf: 'fresh-tok' },
    ]);

    // Write NEVER auto-retries on ECONNRESET/ECONNREFUSED
    let writeAttempts = 0;
    const lsWrite = createLsClient({
      discover: () => ({ source: 'mock', address: '127.0.0.1:1', csrfToken: 'tok-1' }),
      transport: async () => {
        writeAttempts += 1;
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      },
    });
    t.after(() => lsWrite.close());
    await assert.rejects(() => lsWrite.sendUserCascadeMessage({ cascadeId: 'c1', items: [{ text: 'hi' }] }), /socket reset/);
    assert.equal(writeAttempts, 1);
  });

  it('coalesces concurrent refreshSession calls with exact genMetaOffset and isolates SQLite cursor', async (t) => {
    clearDatabaseCache();
    const appData = makeTempDir('ac-tel-');
    t.after(() => {
      clearDatabaseCache();
      rmSync(appData, { recursive: true, force: true });
    });

    let releaseMeta;
    const gate = new Promise(r => { releaseMeta = r; });
    const reqOffsets = [];
    const lsClient = {
      async getCascadeTrajectoryGeneratorMetadata({ generatorMetadataOffset }) {
        reqOffsets.push(generatorMetadataOffset);
        await gate;
        return {
          generatorMetadata: [
            { stepIndices: [10], chatModel: { model: 'Opus', usage: { inputTokens: 1000, cacheReadTokens: 99000 }, chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 500000 } } } },
          ],
        };
      },
      async getCascadeTrajectorySteps() { return { steps: [] }; },
    };

    const clock = createFakeClock(1_000_000);
    const store = createTelemetryStore({ lsClient, appDataDir: appData, clock });
    const p1 = store.refreshSession('cid-coal');
    const p2 = store.refreshSession('cid-coal');
    releaseMeta();
    const [s1, s2] = await Promise.all([p1, p2]);
    assert.deepEqual(reqOffsets, [0]);
    assert.equal(s1.usedTokens, 100_000);
    assert.equal(s2.usedTokens, 100_000);

    // SQLite fallback does not clobber LS genMetaOffset
    mkdirSync(join(appData, 'conversations'), { recursive: true });
    buildSqliteFixtureDb(join(appData, 'conversations', 'cid-sql.db'), {
      genMetadata: [{ idx: 0, data: buildGenMetadataBlob({ usedTokens: 50_000, maxTokens: 500_000 }) }],
    });
    const sqlSnap = await store.refreshSession('cid-sql', { forceSqlite: true });
    assert.equal(sqlSnap.usedTokens, 124_000);
    await store.refreshSession('cid-sql');
    assert.equal(reqOffsets.at(-1), 0, 'SQLite fallback must NOT overwrite LS genMetaOffset');
  });

  it('enforces 2.38.0 sessionSummary checkpoint parity and latest Plan-Execute planner selection', () => {
    // Ordinary DONE checkpoint without summary -> NOT a compaction
    assert.equal(isCompactionCheckpointStep({
      type: 'CORTEX_STEP_TYPE_CHECKPOINT',
      status: 'CORTEX_STEP_STATUS_DONE',
      checkpoint: { userIntent: 'Initial title only' },
    }).isCompaction, false);

    // Live 2.38.0 DONE checkpoint with sessionSummary -> IS compaction
    const realCp = isCompactionCheckpointStep({
      type: 'CORTEX_STEP_TYPE_CHECKPOINT',
      status: 'CORTEX_STEP_STATUS_DONE',
      checkpoint: { sessionSummary: '# Resuming from compaction\nKey decisions preserved.' },
    });
    assert.equal(realCp.isCompaction, true);
    assert.equal(realCp.isDone, true);

    // CLEARED checkpoint (status 5) -> counts toward compaction count with isDone: false
    const clearedCp = isCompactionCheckpointStep({ type: 23, status: 5 });
    assert.equal(clearedCp.isCompaction, true);
    assert.equal(clearedCp.isDone, false);

    // Latest Plan-Execute planner selection using plannerConfig.planExecuteConfig
    const g0PlannerOld = normalizeLsGeneration({
      stepIndices: [1],
      plannerConfig: { planExecuteConfig: { executionModel: 'Gemini-Flash' } },
      chatModel: { model: 'Claude-Sonnet', usage: { inputTokens: 1000, cacheReadTokens: 100000 }, chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 500000 } } },
    }, 0);
    const g1PlannerNew = normalizeLsGeneration({
      stepIndices: [2],
      plannerConfig: { planExecuteConfig: { executionModel: 'Gemini-Flash' } },
      chatModel: { model: 'Claude-Opus', usage: { inputTokens: 2000, cacheReadTokens: 300000 }, chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 500000 } } },
    }, 1);
    const g2Exec = normalizeLsGeneration({
      stepIndices: [3],
      plannerConfig: { planExecuteConfig: { executionModel: 'Gemini-Flash' } },
      chatModel: { model: 'Gemini-Flash', usage: { inputTokens: 500, cacheReadTokens: 20000 }, chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 1000000 } } },
    }, 2);

    assert.equal(g0PlannerOld.role, 'planner');
    assert.equal(g1PlannerNew.role, 'planner');
    assert.equal(g2Exec.role, 'execution');

    const usage = computeModelUsage({
      isPlanExecute: true,
      generations: [g0PlannerOld, g1PlannerNew, g2Exec],
      checkpointSteps: [],
      latestCheckpoint: null,
    }, 1_000_000);
    assert.equal(usage.modelName, 'Claude-Opus', 'Must select latest planner generation even when latest gen is execution');
    assert.equal(usage.usedTokens, 302_000);

    // Multi-model Plan-Execute single compaction must NOT double-count across planner models
    const mkPlanner = (model, tokens, idx) => normalizeLsGeneration({
      stepIndices: [idx],
      plannerConfig: { planExecuteConfig: { executionModel: 'Gemini-Flash' } },
      chatModel: { model, usage: { inputTokens: 1000, cacheReadTokens: tokens - 1000 }, chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 500_000 } } },
    }, idx);
    const peGens = [
      mkPlanner('gemini-4-neon', 260_000, 1),
      mkPlanner('gemini-4-hydrogen', 280_000, 2),
      mkPlanner('gemini-4-neon', 60_000, 11),
      mkPlanner('gemini-4-hydrogen', 70_000, 12),
    ];
    assert.equal(computeModelUsage({ isPlanExecute: true, generations: peGens, checkpointSteps: [{ stepIndex: 10 }], latestCheckpoint: { stepIndex: 10 } }, 1_000_000).compactionCount, 1);
    assert.equal(computeModelUsage({ isPlanExecute: true, generations: peGens, checkpointSteps: [], latestCheckpoint: null }, 1_000_000).compactionCount, 1);
  });

  it('telemetryStore re-reads in-place tail mutation, passes annotations, retries deadline-skipped dirty targets, and validates protobuf/CDP edge cases', async (t) => {
    const appData = makeTempDir('ac-tel-r2-');
    t.after(() => rmSync(appData, { recursive: true, force: true }));
    const clock = createFakeClock(5_000_000);

    // 1) In-place RUNNING->DONE tail checkpoint mutation (same stepCount=5) + annotations + deadline skip retry
    let tailDone = false;
    let simulateSlowBatch = false;
    const stepReqOffsets = [];
    const fetchedMetaCids = [];
    const summaries = {
      'cid-tail': {
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 5,
        lastModifiedTime: new Date(5_000_000).toISOString(),
        annotations: { swarmPaused: true, customBadge: 'alpha' },
      },
    };
    const lsClient = {
      async getAllCascadeTrajectories() {
        return { trajectorySummaries: summaries };
      },
      async getCascadeTrajectoryGeneratorMetadata({ cascadeId }) {
        fetchedMetaCids.push(cascadeId);
        if (simulateSlowBatch) clock.advanceBy(400);
        return {
          generatorMetadata: [
            { stepIndices: [4], chatModel: { model: 'Opus', usage: { inputTokens: 1000, cacheReadTokens: 199000 }, chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 500000 } } } },
          ],
        };
      },
      async getCascadeTrajectorySteps({ cascadeId, stepOffset }) {
        if (cascadeId === 'cid-tail') {
          stepReqOffsets.push(stepOffset);
          return {
            steps: [
              {
                index: 4,
                type: 'CORTEX_STEP_TYPE_CHECKPOINT',
                status: tailDone ? 'CORTEX_STEP_STATUS_DONE' : 'CORTEX_STEP_STATUS_RUNNING',
                ...(tailDone ? { checkpoint: { sessionSummary: 'Tail settled summary' } } : {}),
              },
            ],
          };
        }
        return { steps: [] };
      },
    };

    const store = createTelemetryStore({ lsClient, appDataDir: appData, clock });
    const firstAll = await store.refreshAll({ activeCascadeId: 'cid-tail' });
    const tailSnap1 = firstAll.find(s => s.cascadeId === 'cid-tail');
    assert.deepEqual(tailSnap1.annotations, { swarmPaused: true, customBadge: 'alpha' });
    assert.equal(tailSnap1.compactionCount, 0);

    // Next tick: stepCount stays 5, yet pendingTailStepIdx=4 forces re-read and detects DONE summary idempotently
    tailDone = true;
    await store.refreshAll({ activeCascadeId: 'cid-tail' });
    const tailSnap2 = store.getSnapshot('cid-tail');
    assert.equal(stepReqOffsets.at(-1), 4);
    assert.equal(tailSnap2.compactionCount, 1);
    assert.equal(tailSnap2.latestCheckpoint.stepIndex, 4);

    // Deadline skip marks low-priority candidates dirty and fetches them on the subsequent tick
    for (let i = 1; i <= 6; i += 1) {
      summaries[`cid-low-${i}`] = {
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 2,
        lastModifiedTime: new Date(clock.now()).toISOString(),
      };
    }
    fetchedMetaCids.length = 0;
    simulateSlowBatch = true;
    await store.refreshAll();
    const firstTickLow = fetchedMetaCids.filter(id => id.startsWith('cid-low-'));
    assert.equal(firstTickLow.length, 4, 'deadline after first 4-item batch must skip remaining low-prio candidates');

    simulateSlowBatch = false;
    fetchedMetaCids.length = 0;
    await store.refreshAll();
    const secondTickLow = fetchedMetaCids.filter(id => id.startsWith('cid-low-'));
    assert.equal(secondTickLow.length, 2, 'deadline-skipped candidates must remain detailsDirty and fetch on next tick');

    // 2) protobuf classifyCheckpoint without payload rejects DONE(3) and accepts CLEARED(5)
    assert.equal(classifyCheckpoint(null, { status: 3, hasStatus: true, hasPayload: false }).isCompaction, false);
    assert.equal(classifyCheckpoint(null, { status: 5, hasStatus: true, hasPayload: false }).isCompaction, true);

    // 3) cdp-bridge enforces exact /c/<cid> path match & marks execFallback timeout ambiguous
    let targetUrl = 'https://127.0.0.1:8443/c/conv-exact/other';
    const bridge = createCdpBridge({
      clock,
      getLsHttpsPort: () => 8443,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true }),
      fetchTargets: async () => ({
        ok: true,
        targets: [{ id: 't-path', type: 'page', url: targetUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t-path' }],
        error: '',
      }),
      getConfig: () => ({ mode: 'idle-auto' }),
      getStateSnapshot: () => ({ sessions: {}, outbox: [] }),
      buildBundle: () => ({ code: '/*noop*/', buildHash: 'h-path' }),
      cdpConnect: async (_wsUrl, opts) => ({
        closed: false,
        on() {},
        close() { this.closed = true; },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: targetUrl } } };
          if (method === 'Runtime.enable') {
            opts.onEvent('Runtime.executionContextCreated', { context: { id: 3, auxData: { isDefault: true, type: 'default', frameId: 'f1' } } });
            return {};
          }
          if (method === 'Runtime.evaluate' && params.expression.includes('execFallback')) {
            throw Object.assign(new Error('CDP command timeout (Runtime.evaluate)'), { code: 'ETIMEDOUT' });
          }
          return { result: { value: method === 'Runtime.evaluate' && params.expression.includes('__agyNativeAdapter') } };
        },
      }),
    });
    t.after(() => bridge.stop());

    await bridge.poll();
    assert.equal(bridge.getActiveCascadeId(), '', '/c/conv-exact/other must NOT match as active cascade');
    assert.equal(await bridge.getTabOverrides('conv-exact'), null);
    assert.equal((await bridge.execFallback('conv-exact', { type: 'compact' })).reason, 'target-not-viewing-cascade');

    await bridge.stop();
    const exactBridge = createCdpBridge({
      clock,
      getLsHttpsPort: () => 8443,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true }),
      fetchTargets: async () => ({
        ok: true,
        targets: [{ id: 't-exact', type: 'page', url: 'https://127.0.0.1:8443/c/conv-exact/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t-exact' }],
        error: '',
      }),
      getConfig: () => ({ mode: 'idle-auto' }),
      getStateSnapshot: () => ({ sessions: {}, outbox: [] }),
      buildBundle: () => ({ code: '/*noop*/', buildHash: 'h-exact' }),
      cdpConnect: async (_wsUrl, opts) => ({
        closed: false,
        on() {},
        close() { this.closed = true; },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f2', url: 'https://127.0.0.1:8443/c/conv-exact/' } } };
          if (method === 'Runtime.enable') {
            opts.onEvent('Runtime.executionContextCreated', { context: { id: 4, auxData: { isDefault: true, type: 'default', frameId: 'f2' } } });
            return {};
          }
          if (method === 'Runtime.evaluate' && params.expression.includes('execFallback')) {
            throw Object.assign(new Error('CDP command timeout (Runtime.evaluate)'), { code: 'ETIMEDOUT' });
          }
          return { result: { value: method === 'Runtime.evaluate' && params.expression.includes('__agyNativeAdapter') } };
        },
      }),
    });
    t.after(() => exactBridge.stop());
    await exactBridge.poll();
    assert.equal(exactBridge.getActiveCascadeId(), 'conv-exact');
    const timeoutRes = await exactBridge.execFallback('conv-exact', { type: 'compact' });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.isAmbiguous, true);
    assert.equal(timeoutRes.reason, 'exec-fallback-timeout');
  });
});

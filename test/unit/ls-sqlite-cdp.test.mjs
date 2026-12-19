import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  connectCdp,
  isHubTarget,
  validateCdpWsUrl,
} from '../../src/sidecar/cdp-client.mjs';
import {
  BACKOFF_STEPS_MS,
  createCdpBridge,
} from '../../src/sidecar/cdp-bridge.mjs';
import { createLsClient, extractCascadeConfigForMessage } from '../../src/sidecar/ls-client.mjs';
import { clearDatabaseCache, readConversationDb } from '../../src/sidecar/sqlite-reader.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import {
  RPC_FIXTURES,
  buildCheckpointPayloadBlob,
  buildGenMetadataBlob,
  buildSqliteFixtureDb,
} from '../helpers/fixtures-238.mjs';
import { startMockCdpServer, startMockLsServer } from '../helpers/mock-servers.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockCdpClient({ wsUrl, onSend, opts }) {
  let closed = false;
  return {
    wsUrl,
    get closed() { return closed; },
    async send(method, params = {}, timeoutMs = 5000) {
      return onSend(method, params, timeoutMs, opts);
    },
    close() {
      if (closed) return;
      closed = true;
      opts?.onClose?.();
    },
  };
}

describe('unit: ls-client, sqlite-reader, cdp-client, and cdp-bridge', () => {
  it('ls-client performs incremental queries, single-flight dedup on slow responses, and extracts userConfig', async (t) => {
    let releaseSlow;
    let slowArrived;
    const slowGate = new Promise(r => { releaseSlow = r; });
    const slowStarted = new Promise(r => { slowArrived = r; });

    const server = await startMockLsServer(async (req) => {
      assert.equal(req.headers['x-codeium-csrf-token'], 'tok-ls');
      if (req.method === 'GetAllCascadeTrajectories') {
        return RPC_FIXTURES.allTrajectories;
      }
      if (req.method === 'GetCascadeTrajectoryGeneratorMetadata') {
        assert.equal(req.body.includeMessages, false);
        if (req.body.cascadeId === 'cid-slow') {
          slowArrived();
          await slowGate;
        }
        return {
          generatorMetadata: [{
            stepIndices: [req.body.generatorMetadataOffset],
            chatModel: { usage: { inputTokens: '100', cacheReadTokens: '900' } },
          }],
        };
      }
      if (req.method === 'GetCascadeTrajectorySteps') {
        return RPC_FIXTURES.stepsWithUserConfig;
      }
      return {};
    });
    t.after(() => server.close());

    const ls = createLsClient({
      env: { ANTIGRAVITY_LS_ADDRESS: server.address, ANTIGRAVITY_CSRF_TOKEN: 'tok-ls' },
      defaultTimeoutMs: 2_000,
    });
    t.after(() => ls.close());

    const all = await ls.getAllCascadeTrajectories({ excludeSubtrajectories: true });
    assert.ok(all.trajectorySummaries['cid-active']);

    // Concurrent single-flight deduplication for identical (cascadeId, method, offset)
    const p1 = ls.getCascadeTrajectoryGeneratorMetadata({ cascadeId: 'cid-slow', generatorMetadataOffset: 7, includeMessages: false });
    const p2 = ls.getCascadeTrajectoryGeneratorMetadata({ cascadeId: 'cid-slow', generatorMetadataOffset: 7, includeMessages: false });
    // Distinct cascadeId executes separately
    const p3 = ls.getCascadeTrajectoryGeneratorMetadata({ cascadeId: 'cid-other', generatorMetadataOffset: 7, includeMessages: false });

    await slowStarted;
    assert.equal(server.requests.filter(r => r.body.cascadeId === 'cid-slow').length, 1);
    releaseSlow();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.deepEqual(r1, r2);
    assert.equal(r1.generatorMetadata[0].stepIndices[0], 7);
    assert.equal(r3.generatorMetadata[0].stepIndices[0], 7);
    assert.equal(server.requests.filter(r => r.body.cascadeId === 'cid-slow').length, 1);

    const cfgRes = await extractCascadeConfigForMessage(ls, 'cid-active', 40);
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.cascadeConfig.checkpointConfig.maxTokenLimit, 512_000);
    const invalidRes = await extractCascadeConfigForMessage(ls, 'cid-active', -1);
    assert.equal(invalidRes.ok, false);
    assert.equal(invalidRes.cascadeConfig, null);

    // HTTP 500 RPC body is sanitized to http-500 without leaking response body
    const fakeErrLs = { getCascadeTrajectorySteps: async () => { throw Object.assign(new Error('LS RPC 500: {"secret":"leak"}'), { status: 500 }); } };
    const errRes = await extractCascadeConfigForMessage(fakeErrLs, 'cid-active', 1);
    assert.equal(errRes.ok, false);
    assert.equal(errRes.reason, 'http-500');
  });

  it('sqlite-reader decodes gen_metadata and CHECKPOINT status 3 vs 5 blobs cleanly', (t) => {
    clearDatabaseCache();
    const appData = makeTempDir('ac-sql-');
    t.after(() => {
      clearDatabaseCache();
      rmSync(appData, { recursive: true, force: true });
    });

    assert.equal(readConversationDb(appData, 'missing-cid'), null);
    assert.equal(readConversationDb(appData, '../escape'), null);

    mkdirSync(join(appData, 'conversations'), { recursive: true });
    const dbPath = join(appData, 'conversations', 'cid-db.db');
    const genBlob = buildGenMetadataBlob({
      modelEnum: 1402,
      modelName: 'Claude Opus 5.5 (High)',
      inputTokens: 4_000,
      cacheReadTokens: 120_000,
      usedTokens: 124_000,
      maxTokens: 512_000,
      stepIndices: [8, 9],
    });
    const earlyTitleBlob = buildCheckpointPayloadBlob({ nonCompactionTitle: 'Init title' });
    const doneCpBlob = buildCheckpointPayloadBlob({ summary: 'Summary body', requests: ['R1'] });

    buildSqliteFixtureDb(dbPath, {
      meta: { root_id: 'cid-db' },
      steps: [
        { idx: 1, step_type: 23, status: 3, step_payload: earlyTitleBlob },
        { idx: 4, step_type: 23, status: 5, step_payload: Buffer.alloc(0) },
        { idx: 10, step_type: 23, status: 3, step_payload: doneCpBlob },
      ],
      genMetadata: [{ idx: 0, data: genBlob }],
    });

    const data = readConversationDb(appData, 'cid-db');
    assert.ok(data);
    assert.equal(data.generations.length, 1);
    assert.equal(data.generations[0].providerInputTokens, 124_000);
    assert.deepEqual(data.checkpointSteps, [4, 10]);
    assert.equal(data.latestCheckpoint.stepIndex, 10);
    assert.equal(data.meta.root_id, 'cid-db');
  });

  it('cdp-client validates Hub targets/WS URLs and communicates over real loopback WebSocket', async (t) => {
    const ws = 'ws://127.0.0.1:9222/devtools/page/p1';
    assert.equal(validateCdpWsUrl(ws, 9222), true);
    assert.equal(validateCdpWsUrl('ws://evil.example.com:9222/devtools/page/p1', 9222), false);
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/devtools/page/p1?token=a', 9222), false);

    assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:8443/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 8443 }), true);
    assert.equal(isHubTarget({ type: 'page', url: 'http://127.0.0.1:8080/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 8443, lsHttpPort: 8080 }), true);
    assert.equal(isHubTarget({ type: 'page', url: 'http://127.0.0.1:8080/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 0, lsHttpPort: 8080 }), true);
    assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:8080/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 0, lsHttpPort: 8080 }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'http://127.0.0.1:8443/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 8443, lsHttpPort: null }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'http://127.0.0.1:8080/c/abc', webSocketDebuggerUrl: ws }, { lsHttpPort: -1 }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'http://127.0.0.1:9999/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 8443, lsHttpPort: 8080 }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:9999/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 8443 }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:8443/admin', webSocketDebuggerUrl: ws }, { lsHttpsPort: 8443 }), false);
    assert.equal(isHubTarget({ type: 'iframe', url: 'https://127.0.0.1:8443/c/abc', webSocketDebuggerUrl: ws }, { lsHttpsPort: 8443 }), false);

    const cdpSrv = await startMockCdpServer({
      targets: [{ id: 'hub-1', type: 'page', url: 'https://127.0.0.1:8443/c/abc' }],
      onRpc: async ({ method }) => (method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'f1', url: 'https://127.0.0.1:8443/c/abc' } } } : {}),
    });
    t.after(() => cdpSrv.close());

    const client = await connectCdp(`ws://127.0.0.1:${cdpSrv.port}/devtools/page/hub-1`, { expectedPort: cdpSrv.port });
    t.after(() => client.close());
    const tree = await client.send('Page.getFrameTree');
    assert.equal(tree.frameTree.frame.id, 'f1');
  });

  it('cdp-bridge enforces exponential backoff + 10-failure quarantine, bridgeNonce, and incremental pushState', async (t) => {
    const clock = createFakeClock(1_000_000);
    const logs = [];
    const badTarget = {
      id: 't-bad',
      type: 'page',
      url: 'https://127.0.0.1:8443/c/bad',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t-bad',
    };
    const goodTarget = {
      id: 't-good',
      type: 'page',
      url: 'https://127.0.0.1:8443/c/good',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t-good',
    };

    const evalCalls = [];
    const newDocCalls = [];
    const bridgeMsgs = [];
    let goodOpts = null;
    let activeTargets = [badTarget];
    let capturedNonce = '';

    let fetchedPorts = null;
    const bridge = createCdpBridge({
      clock,
      getLsHttpsPort: () => 8443,
      getLsHttpPort: () => 8080,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true, browser: 'Electron/34' }),
      fetchTargets: async (_port, httpsP, httpP) => { fetchedPorts = { httpsP, httpP }; return { ok: true, targets: activeTargets, error: '' }; },
      getConfig: () => ({ mode: 'idle-auto', percentThreshold: 60 }),
      getStateSnapshot: () => ({ sessions: {}, outbox: [] }),
      buildBundle: ({ bridgeNonce }) => {
        capturedNonce = bridgeNonce;
        return { code: `/*nonce:${bridgeNonce}*/`, buildHash: 'hash-v2' };
      },
      onBridgeMessage: async msg => {
        bridgeMsgs.push(msg);
        return { ok: true, saved: true };
      },
      log: (level, msg, meta) => logs.push({ level, msg, meta }),
      cdpConnect: async (wsUrl, opts) => makeMockCdpClient({
        wsUrl,
        opts,
        onSend: async (method, params) => {
          if (wsUrl.endsWith('/t-bad') && method === 'Page.getFrameTree') {
            throw new Error('CDP command timeout (Page.getFrameTree)');
          }
          if (wsUrl.endsWith('/t-good')) {
            goodOpts = opts;
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'f-good', url: goodTarget.url } } };
            }
            if (method === 'Runtime.enable') {
              opts.onEvent('Runtime.executionContextCreated', {
                context: { id: 7, origin: 'https://127.0.0.1:8443', auxData: { isDefault: true, type: 'default', frameId: 'f-good' } },
              });
              return {};
            }
            if (method === 'Page.addScriptToEvaluateOnNewDocument') {
              newDocCalls.push(params.source);
              return { identifier: `doc-${newDocCalls.length}` };
            }
            if (method === 'Runtime.evaluate') {
              evalCalls.push(params.expression);
              if (params.expression.includes('__agyNativeAdapter')) return { result: { value: true } };
              if (params.expression.includes('?.buildHash ===')) return { result: { value: false } };
              return { result: { value: true } };
            }
          }
          return {};
        },
      }),
    });
    t.after(() => bridge.stop());

    // Drive 10 attach failures respecting exponential backoff [30s, 60s, 120s, 300s]
    for (let i = 0; i < 10; i += 1) {
      await bridge.poll();
      const st = bridge.getQuarantineStatus()[0];
      assert.equal(st.failures, i + 1);
      if (i < 9) {
        const expectedStep = BACKOFF_STEPS_MS[Math.min(i, BACKOFF_STEPS_MS.length - 1)];
        assert.equal(st.quarantined, false);
        // Immediate poll before backoff expires does NOT retry
        await bridge.poll();
        assert.equal(bridge.getQuarantineStatus()[0].failures, i + 1);
        clock.advanceBy(expectedStep);
      } else {
        assert.equal(st.quarantined, true);
      }
    }
    // Quarantined target never retries or spams logs
    const warnCountAtQuarantine = logs.filter(l => l.level === 'warn').length;
    assert.ok(warnCountAtQuarantine <= 5, `expected bounded backoff logs, got ${warnCountAtQuarantine}`);
    clock.advanceBy(1_000_000);
    await bridge.poll();
    assert.equal(logs.filter(l => l.level === 'warn').length, warnCountAtQuarantine);

    // Attach good Hub target -> verify nonce check and incremental pushState without full re-inject
    activeTargets = [goodTarget];
    await bridge.poll();
    assert.equal(bridge.clientCount, 1);
    assert.deepEqual(fetchedPorts, { httpsP: 8443, httpP: 8080 });
    const initialNewDocCount = newDocCalls.length;
    const validNonce = capturedNonce;

    // Invalid nonce rejected, wrong contextId rejected, valid nonce delivered
    goodOpts.onEvent('Runtime.bindingCalled', { name: '__agyAutoCompactBridge', executionContextId: 999, payload: JSON.stringify({ nonce: validNonce, type: 'saveConfig' }) });
    goodOpts.onEvent('Runtime.bindingCalled', { name: '__agyAutoCompactBridge', executionContextId: 7, payload: JSON.stringify({ nonce: 'wrong', type: 'saveConfig' }) });
    goodOpts.onEvent('Runtime.bindingCalled', { name: '__agyAutoCompactBridge', executionContextId: 7, payload: JSON.stringify({ nonce: validNonce, requestId: 'req-1', type: 'saveConfig' }) });
    await clock.flushMicrotasks();
    assert.equal(bridgeMsgs.length, 1);
    assert.ok(evalCalls.some(e => e.includes('onBridgeAck') && e.includes('req-1')));

    const evalCountBeforePush = evalCalls.length;
    await bridge.pushState({ config: { mode: 'confirm', percentThreshold: 70 }, sessions: {} });
    assert.equal(newDocCalls.length, initialNewDocCount, 'pushState with same buildHash must NOT re-inject full bundle');
    const pushedExpr = evalCalls.slice(evalCountBeforePush).find(e => e.includes('applyState'));
    assert.ok(pushedExpr && pushedExpr.includes('"percentThreshold":70'));
  });
});

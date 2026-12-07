import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  isOwnedCorruptWalFile,
  isOwnedShredTempFile,
} from '../../src/shared/ownership.mjs';
import { createCdpBridge } from '../../src/sidecar/cdp-bridge.mjs';
import { FSM_STATES, createCompactionFsm } from '../../src/sidecar/compaction-fsm.mjs';
import { isCompactionCheckpointStep } from '../../src/sidecar/context-calc.mjs';
import { createActionHandler } from '../../src/sidecar/controller-helpers.mjs';
import { buildDoctorReport } from '../../src/sidecar/diagnostics.mjs';
import { createDispatchTransport } from '../../src/sidecar/dispatch-transport.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import {
  hasMatchingStructuredUserInput,
  isDeterministicPreAcceptError,
} from '../../src/sidecar/transport-verify.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { startMockCdpServer } from '../helpers/mock-servers.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSnap(cid, overrides = {}) {
  return {
    cascadeId: cid,
    status: 'idle',
    rawStatus: 'CASCADE_RUN_STATUS_IDLE',
    latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_COMPLETED',
    isSubtrajectory: false,
    usedPercent: 78,
    usedTokens: 390_000,
    maxTokens: 500_000,
    compactedPending: false,
    compactionCount: 0,
    latestCheckpoint: { stepIndex: 8 },
    lastModifiedTimeMs: 1_000_000,
    annotations: {},
    ...overrides,
  };
}

describe('unit: Round 4 sidecar uncertain ACK, reload state reset, receipt safety, ownership, and doctor parity', () => {
  it('uncertain ACK preserves WAL as needs-manual without bypassOnce; certain false discards newly enqueued WAL', async (t) => {
    const clock = createFakeClock(1_000_000);
    const wal = createOutboxWal({ clock, persistOutboxWal: false });
    let ackReturn = 'timeout'; // 'timeout' | 'false'
    let dispatches = 0;

    const fsm = createCompactionFsm({
      config: { mode: 'confirm', percentThreshold: 60 },
      clock,
      outboxWal: wal,
      onDispatchCompact: async () => { dispatches += 1; return { ok: true }; },
    });
    t.after(() => fsm.stop());
    fsm.onTelemetrySnapshot(makeSnap('c-unc', { status: 'idle' }));

    const handleAction = createActionHandler({
      fsm,
      outboxWal: wal,
      telemetryStore: { getSnapshot: () => null },
      getConfig: () => fsm.config,
      getCdpBridge: () => null,
      onStateChange: () => {},
    });

    const target = { id: 'h-unc', type: 'page', url: 'https://127.0.0.1:8443/c/c-unc', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/h-unc' };
    const newDocSnapshots = [];
    const evalCalls = [];
    let targetOpts = null;
    let capturedNonce = '';
    const bridge = createCdpBridge({
      clock,
      getLsHttpsPort: () => 8443,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true }),
      fetchTargets: async () => ({ ok: true, targets: [target], error: '' }),
      getConfig: () => fsm.config,
      getStateSnapshot: () => ({ config: fsm.config, sessions: { 'c-unc': { fsmState: 'IDLE', usedPercent: 78 } }, outbox: [] }),
      buildBundle: ({ bridgeNonce, stateSnapshot }) => {
        capturedNonce = bridgeNonce;
        newDocSnapshots.push(stateSnapshot);
        return { code: '/*r4*/', buildHash: 'bh-r4-ack' };
      },
      onBridgeMessage: (msg, ctx) => {
        if (msg.type === 'preSendSubmit') return fsm.handlePreSendSubmit(msg.cascadeId, msg.snapshot, { deferDispatch: ctx.deferDispatch });
        return handleAction({ action: msg.action, cascadeId: msg.cascadeId, payload: msg.payload }, { deferDispatch: ctx.deferDispatch });
      },
      cdpConnect: async (_wsUrl, opts) => {
        targetOpts = opts;
        return {
          closed: false,
          on() {},
          close() { this.closed = true; },
          async send(method, params) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: target.url } } };
            if (method === 'Runtime.enable') {
              opts.onEvent('Runtime.executionContextCreated', { context: { id: 10, auxData: { isDefault: true, type: 'default', frameId: 'f1' } } });
              return {};
            }
            if (method === 'Runtime.evaluate') {
              evalCalls.push(params.expression);
              if (params.expression.includes('onBridgeAck')) {
                if (ackReturn === 'timeout') throw new Error('timeout waiting ack');
                return { result: { value: false } };
              }
              if (params.expression.includes('applyState')) return { result: { value: { ok: true } } };
              return { result: { value: params.expression.includes('__agyNativeAdapter') } };
            }
            return {};
          },
        };
      },
    });
    t.after(() => bridge.stop());
    await bridge.poll();

    // AddScriptToEvaluateOnNewDocument MUST freeze empty { sessions:{}, outbox:[] }, then immediately push live applyState
    assert.deepEqual(newDocSnapshots[0], { sessions: {}, outbox: [] });
    assert.equal(evalCalls.some(e => e.includes('applyState') && e.includes('c-unc')), true);

    // Reload / new default executionContextId triggers immediate fresh applyState push
    const evalsBeforeNav = evalCalls.length;
    targetOpts.onEvent('Runtime.executionContextCreated', { context: { id: 22, auxData: { isDefault: true, type: 'default', frameId: 'f1' } } });
    await clock.flushMicrotasks();
    assert.equal(evalCalls.slice(evalsBeforeNav).some(e => e.includes('applyState')), true);

    // 1) Timeout/uncertain ACK on confirmCompact MUST retain WAL as needs-manual ('ack-delivery-uncertain') without bypassOnce
    ackReturn = 'timeout';
    targetOpts.onEvent('Runtime.bindingCalled', {
      name: '__agyAutoCompactBridge',
      executionContextId: 22,
      payload: JSON.stringify({
        nonce: capturedNonce,
        requestId: 'req-unc',
        type: 'action',
        action: 'confirmCompact',
        cascadeId: 'c-unc',
        payload: { snapshot: { clientMessageId: 'm-unc-1', text: 'Never delete on uncertain ACK' } },
      }),
    });
    await clock.flushMicrotasks();
    assert.equal(dispatches, 0);
    assert.equal(wal.getQueue('c-unc').length, 1);
    assert.equal(wal.getQueue('c-unc')[0].status, 'needs-manual');
    assert.equal(wal.getQueue('c-unc')[0].lastError, 'ack-delivery-uncertain');
    assert.equal(fsm.getSessionState('c-unc').bypassOnce, false);

    // 2) Certain ACK false (renderer confirmed keeping draft) discards newly enqueued pre-send WAL item
    fsm.setConfig({ mode: 'pre-send-auto', percentThreshold: 60 });
    ackReturn = 'false';
    targetOpts.onEvent('Runtime.bindingCalled', {
      name: '__agyAutoCompactBridge',
      executionContextId: 22,
      payload: JSON.stringify({
        nonce: capturedNonce,
        requestId: 'req-cert',
        type: 'preSendSubmit',
        cascadeId: 'c-unc',
        snapshot: { clientMessageId: 'm-cert-2', text: 'Safe to discard when renderer kept' },
      }),
    });
    await clock.flushMicrotasks();
    assert.equal(wal.getQueue('c-unc').some(x => x.clientMessageId === 'm-cert-2'), false);
    assert.equal(wal.getQueue('c-unc').length, 1);
  });

  it('requires restoredVerified on restoreOutbox/cancelConfirm and marks mid-eval WS disconnect ambiguous', async (t) => {
    const clock = createFakeClock(2_000_000);
    const wal = createOutboxWal({ clock, persistOutboxWal: false });
    wal.enqueue('c-rest', { clientMessageId: 'm-r1', text: 'Must verify restore' });
    const fsm = createCompactionFsm({ config: { mode: 'confirm' }, clock, outboxWal: wal });
    t.after(() => fsm.stop());

    // restoreOutbox without restoredVerified: true -> needs-manual ('restore-unverified')
    const handleUnver = createActionHandler({
      fsm,
      outboxWal: wal,
      telemetryStore: { getSnapshot: () => null },
      getConfig: () => fsm.config,
      getCdpBridge: () => ({ execFallback: async () => ({ ok: true }) }),
      onStateChange: () => {},
    });
    const unvRes = await handleUnver({ action: 'restoreOutbox', cascadeId: 'c-rest', payload: { itemId: 'm-r1' } });
    assert.deepEqual(unvRes, { ok: false, error: 'restore-unverified' });
    assert.equal(wal.getQueue('c-rest')[0].status, 'needs-manual');
    assert.equal(wal.getQueue('c-rest')[0].lastError, 'restore-unverified');

    // cdp-bridge execFallback WebSocket close mid-eval -> isAmbiguous: true ('cdp-response-lost')
    const tgt = { id: 'h-ws', type: 'page', url: 'https://127.0.0.1:8443/c/c-ws', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/h-ws' };
    const wsBridge = createCdpBridge({
      clock,
      getLsHttpsPort: () => 8443,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true }),
      fetchTargets: async () => ({ ok: true, targets: [tgt], error: '' }),
      getConfig: () => ({ mode: 'idle-auto' }),
      getStateSnapshot: () => ({}),
      buildBundle: () => ({ code: '/*b*/', buildHash: 'bh-ws' }),
      cdpConnect: async (_wsUrl, opts) => ({
        closed: false,
        on() {},
        close() { this.closed = true; },
        async send(method, params) {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: tgt.url } } };
          if (method === 'Runtime.enable') {
            opts.onEvent('Runtime.executionContextCreated', { context: { id: 5, auxData: { isDefault: true, type: 'default', frameId: 'f1' } } });
            return {};
          }
          if (method === 'Runtime.evaluate' && params.expression.includes('execFallback')) {
            throw new Error('WebSocket closed before response');
          }
          return { result: { value: params.expression?.includes('__agyNativeAdapter') } };
        },
      }),
    });
    t.after(() => wsBridge.stop());
    await wsBridge.poll();
    const wsRes = await wsBridge.execFallback('c-ws', { type: 'compact' });
    assert.deepEqual(wsRes, { ok: false, isAmbiguous: true, reason: 'cdp-response-lost' });
  });

  it('enforces numeric status checks, immutable media keys, receipt-unavailable abort, and reconcileOutbox claim+purge check', async () => {
    // Numeric integer status only (string '404' rejected); mutable uri/filePath rejected in media match
    assert.equal(isDeterministicPreAcceptError({ status: '404' }), false);
    assert.equal(isDeterministicPreAcceptError({ status: 404 }), true);

    const uriStep = [{ index: 1, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'pic' }], media: [{ uri: 'file:///a.png', mimeType: 'image/png' }] } }];
    assert.equal(hasMatchingStructuredUserInput(uriStep, { clientMessageId: 'm1', items: [{ text: 'pic' }], media: [{ uri: 'file:///a.png', mimeType: 'image/png' }] }, 1), false);
    const digestStep = [{ index: 1, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'pic' }], media: [{ digest: 'sha-xyz' }] } }];
    assert.equal(hasMatchingStructuredUserInput(digestStep, { clientMessageId: 'm1', items: [{ text: 'pic' }], media: [{ digest: 'sha-xyz' }] }, 1), true);

    // Unknown item when receipt lookup fails -> receipt-check-unavailable without sending RPC
    const clock = createFakeClock(3_000_000);
    const wal = createOutboxWal({ clock, persistOutboxWal: false });
    const enq = wal.enqueue('c-rec', { clientMessageId: 'm-rec', text: 'Hold unknown' });
    wal.updateStatus('c-rec', 'm-rec', { status: 'unknown', retryCount: 1 });
    let sendCalls = 0;
    const tDown = createDispatchTransport({
      lsClient: {
        async getCascadeTrajectorySteps() { throw new Error('ls-down'); },
        async sendUserCascadeMessage() { sendCalls += 1; },
      },
      outboxWal: wal,
      clock,
    });
    const unav = await tDown.dispatchResend('c-rec', wal.getQueue('c-rec')[0]);
    assert.equal(unav.status, 'unknown');
    assert.equal(unav.reason, 'receipt-check-unavailable');
    assert.equal(sendCalls, 0);

    // sentViaCdpAt when check.ok && !landed && !allowCdpReplay -> needs-manual (cdp-delivery-unverifiable)
    wal.updateStatus('c-rec', 'm-rec', { sentViaCdpAt: 1_000 });
    const tCheckOk = createDispatchTransport({
      lsClient: {
        async getCascadeTrajectorySteps() { return { steps: [] }; },
        async sendUserCascadeMessage() { sendCalls += 1; },
      },
      outboxWal: wal,
      clock,
    });
    const cdpUnver = await tCheckOk.dispatchResend('c-rec', wal.getQueue('c-rec')[0]);
    assert.equal(cdpUnver.status, 'needs-manual');
    assert.equal(cdpUnver.reason, 'cdp-delivery-unverifiable');
    assert.equal(sendCalls, 0);

    // reconcileOutbox skips claimed items and only counts successful markSentAndPurge
    assert.equal(wal.tryClaim('m-rec'), true);
    const tLanded = createDispatchTransport({
      lsClient: { async getCascadeTrajectorySteps() { return { steps: [{ index: 0, userInput: { clientMessageId: 'm-rec' } }] }; } },
      outboxWal: wal,
      clock,
    });
    assert.equal(await tLanded.reconcileOutbox(), 0);
    wal.releaseClaim('m-rec');
    assert.equal(await tLanded.reconcileOutbox(), 1);
    assert.equal(enq.ok, true);
  });

  it('protects foreign WAL files, retains ENOSPC-recovered RAM queues, and aligns mode-off/context-calc/doctor', async (t) => {
    const tmp = makeTempDir('ac-r4-wal-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const outboxDir = join(tmp, 'outbox');
    mkdirSync(outboxDir, { recursive: true });

    // 1) ownership.mjs removes sibling shortcut; unzeroed crash shred containing WAL markers is owned
    writeFileSync(join(outboxDir, 'c1.json'), JSON.stringify({ cascadeId: 'c1', items: [{ clientMessageId: 'm1', createdAt: 10 }] }), 'utf8');
    const fakeCorrupt = join(outboxDir, 'c1.json.corrupt.999');
    const fakeShred = join(outboxDir, '.c1.json.ac.shred.123.abcd');
    const crashShred = join(outboxDir, '.c1.json.ac.shred.456.ef01');
    writeFileSync(fakeCorrupt, 'arbitrary text', 'utf8');
    writeFileSync(fakeShred, 'arbitrary bytes', 'utf8');
    writeFileSync(crashShred, JSON.stringify({ cascadeId: 'c1', items: [{ clientMessageId: 'm1', createdAt: 10 }] }), 'utf8');
    assert.equal(isOwnedCorruptWalFile('c1.json.corrupt.999', fakeCorrupt), false);
    assert.equal(isOwnedShredTempFile('.c1.json.ac.shred.123.abcd', fakeShred), false);
    assert.equal(isOwnedShredTempFile('.c1.json.ac.shred.456.ef01', crashShred), true);

    // 2) foreign-file-conflict prevents overwriting valid foreign JSON at walPathFor(cid)
    const clock = createFakeClock(4_000_000);
    const wal = createOutboxWal({ pluginDataDir: tmp, clock, persistOutboxWal: true });
    writeFileSync(join(outboxDir, 'foreign-cid.json'), JSON.stringify({ externalApp: true, payload: 42 }), 'utf8');
    const conflict = wal.enqueue('foreign-cid', { clientMessageId: 'm-f', text: 'Do not clobber' });
    assert.deepEqual(conflict, { ok: false, reason: 'foreign-file-conflict' });
    assert.equal(JSON.parse(readFileSync(join(outboxDir, 'foreign-cid.json'), 'utf8')).externalApp, true);

    // 3) loadFromDisk keeps valid sending->unknown items in RAM even if disk rewrite throws ENOSPC
    const enqDir = makeTempDir('ac-r4-load-');
    t.after(() => rmSync(enqDir, { recursive: true, force: true }));
    const walSeed = createOutboxWal({ pluginDataDir: enqDir, clock, persistOutboxWal: true });
    walSeed.enqueue('c-recov', { clientMessageId: 'm-recov-1', text: 'Recovered draft' });
    walSeed.updateStatus('c-recov', 'm-recov-1', { status: 'sending' });

    const tag = `r4Load=${Date.now()}`;
    globalThis.__acR4LoadFs = {
      ...realFs,
      writeSync() { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); },
    };
    const hook = registerHooks({
      resolve(specifier, ctx, next) {
        if (ctx.parentURL?.includes('r4Load') && specifier === '../shared/util.mjs') return next(`${specifier}?${tag}`, ctx);
        if (specifier === 'node:fs' && ctx.parentURL?.includes('r4Load')) return { shortCircuit: true, url: 'mock:ac-fs-r4load' };
        return next(specifier, ctx);
      },
      load(url, _ctx, next) {
        if (url === 'mock:ac-fs-r4load') {
          const ex = Object.keys(realFs).filter(k => k !== 'default').map(k => `export const ${k} = globalThis.__acR4LoadFs.${k};`);
          ex.push('export default globalThis.__acR4LoadFs;');
          return { shortCircuit: true, format: 'module', source: ex.join('\n') };
        }
        return next(url, _ctx);
      },
    });
    try {
      const { createOutboxWal: mkWalR4 } = await import(`../../src/sidecar/outbox-wal.mjs?${tag}`);
      const walLoaded = mkWalR4({ pluginDataDir: enqDir, clock, persistOutboxWal: true });
      assert.equal(walLoaded.loadFromDisk(), 1);
      assert.equal(walLoaded.getQueue('c-recov')[0].status, 'unknown');
    } finally {
      hook.deregister();
      delete globalThis.__acR4LoadFs;
    }

    // 4) mode-off marks ARMED pre-send WAL needs-manual; CLEARED w/ non-summary fields is NOT compaction; doctor rpc respects transportMode
    const walOff = createOutboxWal({ clock, persistOutboxWal: false });
    const fsm = createCompactionFsm({ config: { mode: 'pre-send-auto', percentThreshold: 60 }, clock, outboxWal: walOff, onDispatchCompact: async () => new Promise(() => {}) });
    t.after(() => fsm.stop());
    fsm.onTelemetrySnapshot(makeSnap('c-slot', { status: 'idle' }));
    fsm.onTelemetrySnapshot(makeSnap('c-armed', { status: 'idle' }));
    void fsm.handlePreSendSubmit('c-slot', { clientMessageId: 's1', text: 'slot' });
    await clock.flushMicrotasks();
    await fsm.handlePreSendSubmit('c-armed', { clientMessageId: 'a1', text: 'aborted by off' });
    fsm.setConfig({ ...fsm.config, mode: 'off' });
    assert.equal(walOff.getQueue('c-armed')[0].status, 'needs-manual');
    assert.equal(walOff.getQueue('c-armed')[0].lastError, 'mode-off');

    assert.equal(isCompactionCheckpointStep({ type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_CLEARED', checkpoint: { userIntent: 'Not compaction' } }).isCompaction, false);

    const docDir = makeTempDir('ac-doc-rpc-');
    t.after(() => rmSync(docDir, { recursive: true, force: true }));
    mkdirSync(docDir, { recursive: true });
    writeFileSync(join(docDir, 'config.json'), JSON.stringify({ mode: 'idle-auto', transportMode: 'rpc', postIdleMetricWaitMs: 6000 }), 'utf8');
    const cdpSrv = await startMockCdpServer({ targets: [{ id: 'hub-1', type: 'page', url: 'https://127.0.0.1:8443/c/c1' }] });
    t.after(() => cdpSrv.close());
    const portFile = join(docDir, 'DevToolsActivePort');
    writeFileSync(portFile, `${cdpSrv.port}\n/devtools/browser/root\n`, 'utf8');
    const docRpc = await buildDoctorReport({
      dataDir: docDir,
      appDataDir: docDir,
      env: { ANTIGRAVITY_CDP_PORT_FILE: portFile },
      lsClient: { getInfo: () => null },
    });
    assert.equal(docRpc.cdp.targetsReady, true);
    assert.equal(docRpc.ok, false);
    assert.equal(existsSync(join(outboxDir, 'foreign-cid.json')), true);
  });
});

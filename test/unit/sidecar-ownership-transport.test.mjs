import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createCdpBridge } from '../../src/sidecar/cdp-bridge.mjs';
import { FSM_STATES, createCompactionFsm } from '../../src/sidecar/compaction-fsm.mjs';
import { createActionHandler } from '../../src/sidecar/controller-helpers.mjs';
import { buildDoctorReport } from '../../src/sidecar/diagnostics.mjs';
import { createDispatchTransport } from '../../src/sidecar/dispatch-transport.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import { classifyCheckpoint } from '../../src/sidecar/protobuf.mjs';
import {
  hasMatchingStructuredUserInput,
  isDeterministicPreAcceptError,
} from '../../src/sidecar/transport-verify.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { encodeStringField } from '../helpers/fixtures-238.mjs';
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

describe('unit: sidecar ownership, transport verification, WAL mutex, and doctor cdpReady', () => {
  it('enforces structured pre-accept checks and canonical scope/media verification in transport-verify', () => {
    // Message-text spoofing of "HTTP 404" or "ECONNREFUSED" on 500/SyntaxError must NEVER classify as deterministic pre-accept
    assert.equal(isDeterministicPreAcceptError(new Error('HTTP 404 spoofed in text')), false);
    assert.equal(isDeterministicPreAcceptError(new Error('LS RPC 400 in message only')), false);
    assert.equal(isDeterministicPreAcceptError(Object.assign(new Error('ECONNREFUSED in msg'), { status: 500 })), false);
    assert.equal(isDeterministicPreAcceptError(new SyntaxError('unexpected token HTTP 404')), false);
    assert.equal(isDeterministicPreAcceptError(Object.assign(new Error('bad'), { status: 404 })), true);
    assert.equal(isDeterministicPreAcceptError({ cause: { statusCode: 400 } }), true);
    assert.equal(isDeterministicPreAcceptError({ code: 'ECONNREFUSED' }), true);

    // Plain-text-only messages without clientMessageId NEVER verify
    const plainStep = [{ index: 5, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'hello' }] } }];
    assert.equal(hasMatchingStructuredUserInput(plainStep, { clientMessageId: 'm-1', text: 'hello', items: [{ text: 'hello' }] }, 5), false);

    // Scope item match succeeds cleanly
    const scopeItem = { item: { file: { relativeWorkspacePath: 'src/a.mjs' } } };
    const scopeStep = [{ index: 5, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'see ' }, scopeItem] } }];
    assert.equal(hasMatchingStructuredUserInput(scopeStep, { clientMessageId: 'm-2', items: [{ text: 'see ' }, scopeItem] }, 5), true);

    // Media without canonical identifiers (count-only or mismatched sha256) NEVER matches; exact canonical media matches
    const countOnlyStep = [{ index: 5, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'pic' }], media: [{}] } }];
    assert.equal(hasMatchingStructuredUserInput(countOnlyStep, { clientMessageId: 'm-3', items: [{ text: 'pic' }], media: [{}] }, 5), false);

    const hashStep = [{
      index: 5,
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { items: [{ text: 'pic' }], media: [{ sha256: 'abc123', mimeType: 'image/png' }] },
    }];
    assert.equal(
      hasMatchingStructuredUserInput(hashStep, { clientMessageId: 'm-3', items: [{ text: 'pic' }], media: [{ sha256: 'zzz999', mimeType: 'image/png' }] }, 5),
      false,
    );
    assert.equal(
      hasMatchingStructuredUserInput(hashStep, { clientMessageId: 'm-3', items: [{ text: 'pic' }], media: [{ sha256: 'abc123', mimeType: 'image/png' }] }, 5),
      true,
    );
  });

  it('aborts dispatchResend before sending if markSending WAL persist fails, and marks needs-manual on CDP failure', async () => {
    const clock = createFakeClock(1_000_000);
    let rpcSent = 0;
    let cdpCalls = 0;
    const statusPatches = [];
    const itemStub = {
      clientMessageId: 'm-persist',
      originCascadeId: 'cid-w',
      text: 'Hold before send',
      status: 'queued',
    };
    const fakeWal = {
      tryClaim: () => true,
      releaseClaim: () => {},
      isClaimed: () => false,
      getQueue: () => [itemStub],
      listAll: () => [itemStub],
      updateStatus: (_cid, _id, patch) => {
        statusPatches.push(patch);
        return patch.status === 'sending' ? null : { ...patch };
      },
      markSentAndPurge: () => true,
    };
    const transportFailPersist = createDispatchTransport({
      lsClient: { async sendUserCascadeMessage() { rpcSent += 1; } },
      cdpBridge: { async execFallback() { cdpCalls += 1; return { ok: true, submitted: true }; } },
      outboxWal: fakeWal,
      getConfig: () => ({ transportMode: 'auto' }),
      clock,
    });

    const failPersist = await transportFailPersist.dispatchResend('cid-w', {
      clientMessageId: 'm-persist',
      originCascadeId: 'cid-w',
      text: 'Hold before send',
    });
    assert.equal(failPersist.status, 'failed');
    assert.equal(failPersist.reason, 'wal-persist-failed');
    assert.equal(rpcSent, 0);
    assert.equal(cdpCalls, 0);

    // When markSending succeeds and auto mode falls back on ECONNREFUSED to failing CDP -> WAL becomes needs-manual
    const wal2 = createOutboxWal({ clock, persistOutboxWal: false });
    const enq = wal2.enqueue('cid-cdp-fail', { clientMessageId: 'm-cf', text: 'Needs manual fallback' });
    const transportCdpFail = createDispatchTransport({
      lsClient: {
        async sendUserCascadeMessage() {
          throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
        },
      },
      cdpBridge: {
        async execFallback() {
          return { ok: false, reason: 'composer-occupied' };
        },
      },
      outboxWal: wal2,
      getConfig: () => ({ transportMode: 'auto' }),
      clock,
    });
    const cdpFailRes = await transportCdpFail.dispatchResend('cid-cdp-fail', enq.item);
    assert.equal(cdpFailRes.status, 'failed');
    assert.equal(wal2.getQueue('cid-cdp-fail')[0].status, 'needs-manual');

    // !lsClient + transportMode:'auto' ALSO persists sending -> CDP failure marks needs-manual; count-only reconcile keeps unknown
    const walNoLs = createOutboxWal({ clock, persistOutboxWal: false });
    const enqNoLs = walNoLs.enqueue('cid-nols', { clientMessageId: 'm-nols', text: 'pic', media: [{}] });
    const tNoLs = createDispatchTransport({
      lsClient: null,
      cdpBridge: { async execFallback() { return { ok: false, reason: 'no-hub' }; } },
      outboxWal: walNoLs,
      getConfig: () => ({ transportMode: 'auto' }),
      clock,
    });
    const noLsRes = await tNoLs.dispatchResend('cid-nols', enqNoLs.item);
    assert.equal(noLsRes.status, 'failed');
    assert.equal(walNoLs.getQueue('cid-nols')[0].status, 'needs-manual');
    assert.equal(walNoLs.getQueue('cid-nols')[0].retryCount, 1);

    const tRecon = createDispatchTransport({
      lsClient: { async getCascadeTrajectorySteps() { return { steps: [{ index: 0, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'pic' }], media: [{}] } }] }; } },
      outboxWal: walNoLs,
      clock,
    });
    walNoLs.updateStatus('cid-nols', 'm-nols', { status: 'unknown', beforeStepCount: 0 });
    assert.equal(await tRecon.reconcileOutbox(), 0);
    assert.equal(walNoLs.getQueue('cid-nols')[0].status, 'unknown');
  });

  it('guards WAL failOpen, ARMED pre-send abort, live autoResend toggle, and controller claim/discard failures', async (t) => {
    const clock = createFakeClock(2_000_000);
    const wal = createOutboxWal({ clock, persistOutboxWal: false });

    // 1) handlePreSendSubmit returns failOpen ONLY when WAL persist fails (never on not-armed)
    let releaseA;
    const resends = [];
    const fsm = createCompactionFsm({
      config: { mode: 'pre-send-auto', percentThreshold: 60, autoResend: true, idleSettleMs: 300, postIdleMetricWaitMs: 300 },
      clock,
      outboxWal: wal,
      onDispatchCompact: async cid => (cid === 'cid-slot' ? new Promise(r => { releaseA = r; }) : { ok: true, checkpointConfirmed: true }),
      onBeforeSettle: async cid => {
        fsm.onTelemetrySnapshot(makeSnap(cid, { status: 'idle', usedPercent: 20, usedTokens: 100_000, latestCheckpoint: { stepIndex: 10 } }));
      },
      onResendOutbox: async cid => { resends.push(cid); },
    });
    t.after(() => fsm.stop());

    const notArmed = await fsm.handlePreSendSubmit('cid-unknown', { clientMessageId: 'u1', text: 'hi' });
    assert.equal(notArmed.intercepted, false);
    assert.equal(notArmed.failOpen, undefined);

    const failEnqFsm = createCompactionFsm({
      config: { mode: 'pre-send-auto', percentThreshold: 60 },
      clock,
      outboxWal: { enqueue: () => ({ ok: false, reason: 'ENOSPC' }), getQueue: () => [] },
    });
    t.after(() => failEnqFsm.stop());
    failEnqFsm.onTelemetrySnapshot(makeSnap('cid-failopen', { status: 'idle' }));
    const failOpenRes = await failEnqFsm.handlePreSendSubmit('cid-failopen', { clientMessageId: 'f1', text: 'hi' });
    assert.equal(failOpenRes.intercepted, false);
    assert.equal(failOpenRes.failOpen, true);

    // Implicit ARMED idle-auto wake enforces idleRecentWindowMs (stale lastModifiedTimeMs skipped)
    const staleClock = createFakeClock(10_000_000);
    const staleDispatches = [];
    let relStale;
    const staleFsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleRecentWindowMs: 60_000, idleSettleMs: 300, postIdleMetricWaitMs: 500 },
      clock: staleClock,
      onDispatchCompact: async cid => {
        staleDispatches.push(cid);
        if (cid === 'cid-h') return new Promise(r => { relStale = r; });
        return { ok: true, checkpointConfirmed: true };
      },
      onBeforeSettle: async cid => {
        staleFsm.onTelemetrySnapshot(makeSnap(cid, { status: 'idle', usedPercent: 20, usedTokens: 100_000, latestCheckpoint: { stepIndex: 10 } }));
      },
    });
    t.after(() => staleFsm.stop());
    staleFsm.onTelemetrySnapshot(makeSnap('cid-h', { status: 'busy', lastModifiedTimeMs: staleClock.now() }));
    staleFsm.onTelemetrySnapshot(makeSnap('cid-h', { status: 'idle', lastModifiedTimeMs: staleClock.now() }));
    await staleClock.advanceAsync(15_000);
    staleFsm.onTelemetrySnapshot(makeSnap('cid-stale-arm', { status: 'busy', lastModifiedTimeMs: staleClock.now() }));
    staleFsm.onTelemetrySnapshot(makeSnap('cid-stale-arm', { status: 'idle', lastModifiedTimeMs: staleClock.now() }));
    staleClock.advanceBy(120_000);
    relStale({ ok: true, checkpointConfirmed: true });
    await staleClock.flushMicrotasks();
    assert.deepEqual(staleDispatches, ['cid-h']);

    // Hold slot on cid-slot, queue cid-b in pre-send-auto, then switch mode to 'off' -> aborted queued WAL -> needs-manual
    fsm.onTelemetrySnapshot(makeSnap('cid-slot', { status: 'idle' }));
    fsm.onTelemetrySnapshot(makeSnap('cid-b', { status: 'idle' }));
    const pSlot = fsm.handlePreSendSubmit('cid-slot', { clientMessageId: 'm-slot', text: 'Slot msg' });
    await clock.flushMicrotasks();
    const pB = await fsm.handlePreSendSubmit('cid-b', { clientMessageId: 'm-b', text: 'Aborted pre-send' });
    assert.equal(pB.reason, 'concurrency-cap');

    // Flip autoResend to false BEFORE cid-slot finishes settling -> finalizeSettle respects live config.autoResend
    fsm.setConfig({ ...fsm.config, mode: 'idle-auto', autoResend: false });
    releaseA({ ok: true, checkpointConfirmed: true });
    await pSlot;
    await clock.flushMicrotasks();
    assert.equal(resends.length, 0, 'finalizeSettle must honor live autoResend: false');
    assert.equal(wal.getQueue('cid-b')[0].status, 'needs-manual');

    // 2) Controller claim lock & wal-discard-failed handling
    const handle = createActionHandler({
      fsm,
      outboxWal: wal,
      telemetryStore: { getSnapshot: () => null },
      getConfig: () => fsm.config,
      getCdpBridge: () => ({ execFallback: async () => ({ ok: true, submitted: false }) }),
      onStateChange: () => {},
    });
    assert.equal(wal.tryClaim('m-b'), true);
    assert.equal((await handle({ action: 'restoreOutbox', cascadeId: 'cid-b', payload: { itemId: 'm-b' } })).error, 'outbox-item-busy');
    assert.equal((await handle({ action: 'discardOutbox', cascadeId: 'cid-b', payload: { itemId: 'm-b' } })).error, 'outbox-item-busy');
    wal.releaseClaim('m-b');

    const unpurgeableWal = {
      tryClaim: () => true,
      releaseClaim: () => {},
      isClaimed: () => false,
      getQueue: () => [{ clientMessageId: 'm-stuck', originCascadeId: 'cid-s', text: 'draft', status: 'failed' }],
      listAll: () => [],
      discard: () => false,
      updateStatus: (cid, id, patch) => wal.enqueue(cid, { clientMessageId: id, text: 'draft', ...patch }),
    };
    const hFailDiscard = createActionHandler({
      fsm,
      outboxWal: unpurgeableWal,
      telemetryStore: { getSnapshot: () => null },
      getConfig: () => fsm.config,
      getCdpBridge: () => ({ execFallback: async () => ({ ok: true, restoredVerified: true }) }),
      onStateChange: () => {},
    });
    const discardFailRes = await hFailDiscard({ action: 'restoreOutbox', cascadeId: 'cid-s', payload: { itemId: 'm-stuck' } });
    assert.equal(discardFailRes.ok, false);
    assert.equal(discardFailRes.error, 'wal-discard-failed');
    assert.equal(discardFailRes.restoredInComposer, true);
  });

  it('cdp-bridge invokes abortDeferred if onBridgeAck fails/returns false; protobuf & doctor validate transport and health rules', async (t) => {
    const clock = createFakeClock(3_000_000);
    let aborted = 0;
    let started = 0;
    let capturedNonce = '';
    let targetOpts = null;
    const target = { id: 'h1', type: 'page', url: 'https://127.0.0.1:8443/c/c-abort', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/h1' };
    const bridge = createCdpBridge({
      clock,
      getLsHttpsPort: () => 8443,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true }),
      fetchTargets: async () => ({ ok: true, targets: [target], error: '' }),
      getConfig: () => ({ mode: 'pre-send-auto' }),
      getStateSnapshot: () => ({ sessions: {}, outbox: [] }),
      buildBundle: ({ bridgeNonce }) => {
        capturedNonce = bridgeNonce;
        return { code: '/*b*/', buildHash: 'bh-abort' };
      },
      onBridgeMessage: async () => ({
        intercepted: true,
        ok: true,
        clientMessageId: 'm-abort',
        startDeferred: async () => { started += 1; },
        abortDeferred: async () => { aborted += 1; },
      }),
      cdpConnect: async (_wsUrl, opts) => {
        targetOpts = opts;
        return {
          closed: false,
          on() {},
          close() { this.closed = true; },
          async send(method, params) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: target.url } } };
            if (method === 'Runtime.enable') {
              opts.onEvent('Runtime.executionContextCreated', { context: { id: 9, auxData: { isDefault: true, type: 'default', frameId: 'f1' } } });
              return {};
            }
            if (method === 'Runtime.evaluate' && params.expression.includes('onBridgeAck')) {
              return { result: { value: false } };
            }
            return { result: { value: params.expression?.includes('__agyNativeAdapter') } };
          },
        };
      },
    });
    t.after(() => bridge.stop());
    await bridge.poll();
    targetOpts.onEvent('Runtime.bindingCalled', {
      name: '__agyAutoCompactBridge',
      executionContextId: 9,
      payload: JSON.stringify({ nonce: capturedNonce, requestId: 'req-false', type: 'preSendSubmit', cascadeId: 'c-abort' }),
    });
    await clock.flushMicrotasks();
    assert.equal(started, 0);
    assert.equal(aborted, 1);

    // protobuf: non-empty non-checkpoint payload + status=5 must NOT count as compaction
    const nonCheckpointBytes = encodeStringField(1, 'unrelated-step-payload');
    assert.equal(classifyCheckpoint(nonCheckpointBytes, { status: 5, hasStatus: true, hasPayload: true }).isCompaction, false);

    // diagnostics: browserOk without Hub targets reports targetsReady=false & ok=false; adding 1 Hub target flips both true
    const tmp = makeTempDir('ac-doc-r3-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ mode: 'idle-auto', transportMode: 'cdp', postIdleMetricWaitMs: 6000 }), 'utf8');

    let targetList = [];
    const cdpSrv = await startMockCdpServer({
      targets: () => targetList,
    });
    t.after(() => cdpSrv.close());
    const portFile = join(tmp, 'DevToolsActivePort');
    writeFileSync(portFile, `${cdpSrv.port}\n/devtools/browser/root\n`, 'utf8');
    const docEnv = { ANTIGRAVITY_CDP_PORT_FILE: portFile, ANTIGRAVITY_LS_ADDRESS: '' };
    const noTargetReport = await buildDoctorReport({ dataDir, appDataDir: tmp, env: docEnv });
    assert.equal(noTargetReport.cdp.browserOk, true);
    assert.equal(noTargetReport.cdp.targetsReady, false);
    assert.equal(noTargetReport.ok, false);

    targetList = [{ id: 'hub-1', type: 'page', url: 'https://127.0.0.1:8443/c/c1' }];
    const withTargetReport = await buildDoctorReport({
      dataDir,
      appDataDir: tmp,
      env: docEnv,
      lsClient: { getInfo: () => ({ lsVersion: '2.38.0', httpsPort: 8443 }), async getAllCascadeTrajectories() { throw new Error('ls off'); } },
    });
    assert.equal(withTargetReport.cdp.targetsReady, true);
    assert.equal(withTargetReport.ok, true);
  });
});

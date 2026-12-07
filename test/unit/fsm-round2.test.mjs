import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCdpBridge } from '../../src/sidecar/cdp-bridge.mjs';
import { FSM_STATES, createCompactionFsm } from '../../src/sidecar/compaction-fsm.mjs';
import { createActionHandler } from '../../src/sidecar/controller-helpers.mjs';
import { createDispatchTransport } from '../../src/sidecar/dispatch-transport.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import { initRendererRuntime } from '../../src/renderer/bridge-client.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import {
  FakeClipboardEvent,
  FakeDataTransfer,
  FakeDocument,
  FakeKeyboardEvent,
  FakeMutationObserver,
} from '../helpers/fake-dom.mjs';
import { createFakeLexical } from '../helpers/fake-lexical.mjs';

function makeSnap(cid, overrides = {}) {
  return {
    cascadeId: cid,
    status: 'idle',
    rawStatus: 'CASCADE_RUN_STATUS_IDLE',
    latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_COMPLETED',
    isSubtrajectory: false,
    usedPercent: 76,
    usedTokens: 380_000,
    maxTokens: 500_000,
    compactedPending: false,
    compactionCount: 0,
    latestCheckpoint: { stepIndex: 10 },
    lastModifiedTimeMs: 1_000_000,
    annotations: {},
    ...overrides,
  };
}

describe('unit: FSM Round 2 wake matrix, pause safety, SETTLING metric poll, and two-phase WAL ack', () => {
  it('wakes confirmCompact and compactNow after concurrency-cap while preserving autoResend: false', async (t) => {
    const clock = createFakeClock(1_000_000);
    const dispatches = [];
    const resends = [];
    let releaseA;
    const wal = createOutboxWal({ clock, persistOutboxWal: false });

    const fsm = createCompactionFsm({
      config: { mode: 'confirm', autoResend: false, idleSettleMs: 100, postIdleMetricWaitMs: 500, cooldownMs: 100 },
      clock,
      outboxWal: wal,
      onDispatchCompact: async (cid, _focus, meta) => {
        dispatches.push({ cid, trigger: meta.trigger });
        if (cid === 'cid-a') return new Promise(r => { releaseA = r; });
        return { ok: true, checkpointConfirmed: true };
      },
      onBeforeSettle: async cid => {
        fsm.onTelemetrySnapshot(makeSnap(cid, {
          status: 'idle',
          usedPercent: 25,
          usedTokens: 125_000,
          latestCheckpoint: { stepIndex: 12 },
        }));
      },
      onResendOutbox: async cid => {
        resends.push(cid);
      },
    });
    t.after(() => fsm.stop());

    fsm.onTelemetrySnapshot(makeSnap('cid-a', { status: 'idle', usedPercent: 76 }));
    fsm.onTelemetrySnapshot(makeSnap('cid-b', { status: 'busy', usedPercent: 78 }));
    fsm.onTelemetrySnapshot(makeSnap('cid-c', { status: 'busy', usedPercent: 79 }));

    const pA = fsm.triggerManualCompact('cid-a');
    await clock.flushMicrotasks();
    assert.equal(fsm.getSessionState('cid-a').fsmState, FSM_STATES.DISPATCHING);

    // confirmCompact hits concurrency-cap -> arms cid-b without dropping WAL or forcing autoResend
    wal.enqueue('cid-b', { clientMessageId: 'msg-b', text: 'Confirm wake draft' });
    const cB = await fsm.confirmCompact('cid-b');
    assert.equal(cB.ok, false);
    assert.equal(cB.reason, 'concurrency-cap');
    assert.equal(fsm.getSessionState('cid-b').fsmState, FSM_STATES.ARMED);

    // compactNow hits concurrency-cap -> arms cid-c
    const mC = await fsm.triggerManualCompact('cid-c');
    assert.equal(mC.ok, false);
    assert.equal(mC.reason, 'concurrency-cap');
    assert.equal(fsm.getSessionState('cid-c').fsmState, FSM_STATES.ARMED);

    // Clear slot A -> confirm stays ARMED while cid-b is busy, then wakes on idle with autoResend: false
    releaseA({ ok: true, checkpointConfirmed: true });
    await pA;
    await clock.flushMicrotasks();
    assert.equal(dispatches.some(d => d.cid === 'cid-b'), false);

    fsm.onTelemetrySnapshot(makeSnap('cid-b', { status: 'idle', usedPercent: 78 }));
    await clock.flushMicrotasks();
    assert.equal(dispatches[1]?.cid, 'cid-b');
    assert.equal(dispatches[1]?.trigger, 'confirm');
    assert.equal(resends.length, 0, 'autoResend: false must NOT auto-resend WAL on confirm wake');

    // Once cid-c stops being busy, manual wake dispatches automatically too
    fsm.onTelemetrySnapshot(makeSnap('cid-c', { status: 'idle', usedPercent: 79 }));
    await clock.flushMicrotasks();
    assert.equal(dispatches[2]?.cid, 'cid-c');
    assert.equal(dispatches[2]?.trigger, 'manual');
  });

  it('armCompactWhenIdle respects busy/already-compacting and pauseSession/bypassOnce preserve COMPACTING slot', async (t) => {
    const clock = createFakeClock(2_000_000);
    const dispatches = [];
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleSettleMs: 300, postIdleMetricWaitMs: 500, compactionTimeoutMs: 15_000 },
      clock,
      onDispatchCompact: async cid => {
        dispatches.push(cid);
        return cid === 'cid-other' ? { ok: true, checkpointConfirmed: true } : { ok: true };
      },
      onBeforeSettle: async cid => {
        fsm.onTelemetrySnapshot(makeSnap(cid, {
          status: 'idle',
          usedPercent: 22,
          usedTokens: 110_000,
          latestCheckpoint: { stepIndex: 11 },
        }));
      },
    });
    t.after(() => fsm.stop());

    // armCompactWhenIdle on busy session stays ARMED until clean idle transition
    fsm.onTelemetrySnapshot(makeSnap('cid-busy', { status: 'busy', usedPercent: 72 }));
    const armBusy = await fsm.armCompactWhenIdle('cid-busy');
    assert.deepEqual(armBusy, { ok: true, armed: true });
    assert.equal(fsm.getSessionState('cid-busy').fsmState, FSM_STATES.ARMED);
    assert.equal(dispatches.length, 0);

    // While COMPACTING, armCompactWhenIdle refuses already-compacting without overwriting state
    fsm.onTelemetrySnapshot(makeSnap('cid-act', { status: 'idle', usedPercent: 75 }));
    await fsm.triggerManualCompact('cid-act');
    assert.equal(fsm.getSessionState('cid-act').fsmState, FSM_STATES.COMPACTING);
    const armDuring = await fsm.armCompactWhenIdle('cid-act');
    assert.deepEqual(armDuring, { ok: false, reason: 'already-compacting' });
    assert.equal(fsm.getSessionState('cid-act').fsmState, FSM_STATES.COMPACTING);

    // pauseSession and bypassOnce during COMPACTING must NOT clear activeCompactionCid or COMPACTING state
    fsm.pauseSession('cid-act');
    fsm.bypassOnce('cid-act');
    assert.equal(fsm.getSessionState('cid-act').fsmState, FSM_STATES.COMPACTING);
    assert.equal(fsm.getSessionState('cid-act').paused, true);

    // Global slot stays occupied while cid-act finishes COMPACTING -> cid-busy still hits concurrency-cap
    const capCheck = await fsm.triggerManualCompact('cid-other');
    assert.deepEqual(capCheck, { ok: false, reason: 'concurrency-cap' });

    // Completing cid-act releases activeCompactionCid cleanly and allows cid-busy when it goes idle
    fsm.onTelemetrySnapshot(makeSnap('cid-act', { status: 'busy', usedPercent: 75 }));
    fsm.onTelemetrySnapshot(makeSnap('cid-act', { status: 'idle', usedPercent: 22, usedTokens: 110_000, latestCheckpoint: { stepIndex: 11 } }));
    await clock.advanceAsync(400);
    assert.equal(dispatches.includes('cid-other'), true);

    fsm.onTelemetrySnapshot(makeSnap('cid-busy', { status: 'idle', usedPercent: 72 }));
    await clock.advanceAsync(400);
    assert.equal(dispatches.includes('cid-busy'), true);
  });

  it('SETTLING polls onBeforeSettle up to postIdleMetricWaitMs before final evaluation', async (t) => {
    const clock = createFakeClock(3_000_000);
    let settledDrop = false;
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', postIdleMetricWaitMs: 3_000, idleSettleMs: 100 },
      clock,
      onDispatchCompact: async () => ({ ok: true, checkpointConfirmed: true }),
      onBeforeSettle: async cid => {
        fsm.onTelemetrySnapshot(makeSnap(cid, settledDrop
          ? { status: 'idle', usedPercent: 20, usedTokens: 100_000, latestCheckpoint: { stepIndex: 12 } }
          : { status: 'idle', usedPercent: 76, usedTokens: 380_000, latestCheckpoint: { stepIndex: 10 } }));
      },
    });
    t.after(() => fsm.stop());

    fsm.onTelemetrySnapshot(makeSnap('cid-settle', { status: 'idle', usedPercent: 76 }));
    await fsm.triggerManualCompact('cid-settle');
    assert.equal(fsm.getSessionState('cid-settle').fsmState, FSM_STATES.SETTLING);
    await clock.advanceAsync(2_000);
    assert.equal(fsm.getSessionState('cid-settle').fsmState, FSM_STATES.SETTLING);
    assert.equal(fsm.getSessionState('cid-settle').circuitOpen, false);

    settledDrop = true;
    await clock.advanceAsync(600);
    assert.equal(fsm.getSessionState('cid-settle').fsmState, FSM_STATES.COOLDOWN);
    assert.equal(fsm.getSessionState('cid-settle').circuitOpen, false);
  });

  it('two-phase bridge handleBinding sends WAL ack before awaiting slow compaction dispatch and aborts on WAL failure', async (t) => {
    const clock = createFakeClock(4_000_000);
    let releaseCompact;
    let dispatchStarted = false;
    const wal = createOutboxWal({ clock, persistOutboxWal: false });

    const fsm = createCompactionFsm({
      config: { mode: 'pre-send-auto', percentThreshold: 60 },
      clock,
      outboxWal: wal,
      onDispatchCompact: async () => {
        dispatchStarted = true;
        return new Promise(r => { releaseCompact = r; });
      },
    });
    t.after(() => fsm.stop());
    fsm.onTelemetrySnapshot(makeSnap('conv-fast', { status: 'idle', usedPercent: 76 }));

    const handleAction = createActionHandler({
      fsm,
      outboxWal: wal,
      telemetryStore: { getSnapshot: () => null },
      getConfig: () => fsm.config,
      getCdpBridge: () => null,
      onStateChange: () => {},
    });

    const evalCalls = [];
    let targetOpts = null;
    let capturedNonce = '';
    const target = {
      id: 'hub-fast',
      type: 'page',
      url: 'https://127.0.0.1:8443/c/conv-fast',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/hub-fast',
    };
    const bridge = createCdpBridge({
      clock,
      getLsHttpsPort: () => 8443,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true }),
      fetchTargets: async () => ({ ok: true, targets: [target], error: '' }),
      getConfig: () => fsm.config,
      getStateSnapshot: () => ({ config: fsm.config, sessions: {}, outbox: [] }),
      buildBundle: ({ bridgeNonce }) => {
        capturedNonce = bridgeNonce;
        return { code: `/*n:${bridgeNonce}*/`, buildHash: 'bh-fast' };
      },
      onBridgeMessage: async (msg, ctx) => {
        if (msg.type === 'preSendSubmit') {
          return fsm.handlePreSendSubmit(msg.cascadeId, msg.snapshot, { deferDispatch: ctx.deferDispatch });
        }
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
              opts.onEvent('Runtime.executionContextCreated', { context: { id: 11, auxData: { isDefault: true, type: 'default', frameId: 'f1' } } });
              return {};
            }
            if (method === 'Runtime.evaluate') {
              evalCalls.push(params.expression);
              if (params.expression.includes('__agyNativeAdapter')) return { result: { value: true } };
              if (params.expression.includes('buildHash ===')) return { result: { value: false } };
              return { result: { value: true } };
            }
            return {};
          },
        };
      },
    });
    t.after(() => bridge.stop());
    await bridge.poll();

    // Pre-send submit receives fast WAL ack BEFORE slow onDispatchCompact completes
    targetOpts.onEvent('Runtime.bindingCalled', {
      name: '__agyAutoCompactBridge',
      executionContextId: 11,
      payload: JSON.stringify({
        nonce: capturedNonce,
        requestId: 'req-fast-1',
        type: 'preSendSubmit',
        cascadeId: 'conv-fast',
        snapshot: { clientMessageId: 'wal-fast-1', text: 'Two-phase draft' },
      }),
    });
    await clock.flushMicrotasks();

    const ackExpr = evalCalls.find(e => e.includes('req-fast-1'));
    assert.ok(ackExpr, 'onBridgeAck must fire immediately once WAL is persisted');
    assert.equal(ackExpr.includes('"clientMessageId":"wal-fast-1"'), true);
    assert.equal(ackExpr.includes('startDeferred'), false);
    assert.equal(dispatchStarted, true);
    assert.equal(fsm.getSessionState('conv-fast').fsmState, FSM_STATES.DISPATCHING);
    releaseCompact({ ok: true });
    await clock.flushMicrotasks();

    // Failing WAL enqueue blocks preSendSubmit and confirmCompact without invoking compaction
    const failingWal = { enqueue: () => ({ ok: false, reason: 'ENOSPC' }), getQueue: () => [] };
    let dispatchesOnFail = 0;
    const failFsm = createCompactionFsm({
      config: { mode: 'pre-send-auto', percentThreshold: 60 },
      clock,
      outboxWal: failingWal,
      onDispatchCompact: async () => { dispatchesOnFail += 1; return { ok: true }; },
    });
    t.after(() => failFsm.stop());
    failFsm.onTelemetrySnapshot(makeSnap('conv-fail', { status: 'idle', usedPercent: 76 }));
    const blocked = await failFsm.handlePreSendSubmit('conv-fail', { clientMessageId: 'bad-wal', text: 'Hold' }, { deferDispatch: true });
    assert.equal(blocked.intercepted, false);
    assert.equal(blocked.ok, false);
    assert.equal(dispatchesOnFail, 0);
  });

  it('executes pre-send-auto and confirm end-to-end with transportMode cdp without composer-occupied', async (t) => {
    const clock = createFakeClock(5_000_000);
    const doc = new FakeDocument();
    const loc = { protocol: 'http:', hostname: '127.0.0.1', pathname: '/c/conv-cdp', hash: '' };
    const card = doc.createElement('div');
    card.className = 'surface-composer-card';
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    const lexical = createFakeLexical({ enableContextScopeMention: true });
    editor.__lexicalEditor = lexical;
    const submissions = [];
    const box = { getMediaAttachments: () => [], setMediaAttachments: () => {}, submit: () => submissions.push(lexical.getText()) };
    editor.__reactFiber$cdp = { memoizedProps: { inputBoxRef: { current: box }, cascadeId: 'conv-cdp' } };
    editor.addEventListener('paste', ev => {
      if ((ev.clipboardData?.getData('text/plain') || '').includes('[/compact](slashCommand;compact)')) {
        const chip = doc.createElement('span');
        chip.setAttribute('data-lexical-decorator', 'true');
        chip.setAttribute('data-slash-command', 'compact');
        chip.textContent = '/compact';
        editor.appendChild(chip);
        lexical.setText('/compact');
      }
    });
    card.appendChild(editor);
    doc.body.appendChild(card);

    globalThis.KeyboardEvent = FakeKeyboardEvent;
    globalThis.ClipboardEvent = FakeClipboardEvent;
    globalThis.DataTransfer = FakeDataTransfer;
    globalThis.__agyAutoCompactBridge = () => {};
    const rt = initRendererRuntime({
      config: { mode: 'pre-send-auto', transportMode: 'cdp', percentThreshold: 60 },
      meta: { buildHash: 'bh-cdp-e2e' },
      bridgeNonce: 'n-cdp',
      document: doc,
      window: { addEventListener() {}, removeEventListener() {}, KeyboardEvent: FakeKeyboardEvent, ClipboardEvent: FakeClipboardEvent, DataTransfer: FakeDataTransfer },
      navigator: { language: 'en-US' },
      location: loc,
      MutationObserverCtor: FakeMutationObserver,
      sleep: () => Promise.resolve(),
    });
    t.after(() => { rt.dispose(); delete globalThis.__agyAutoCompactBridge; });

    for (const [mode, draftText] of [['pre-send-auto', 'Pre-send draft'], ['confirm', 'Confirm draft']]) {
      lexical.setText(draftText);
      const wal = createOutboxWal({ clock, persistOutboxWal: false });
      const transport = createDispatchTransport({
        cdpBridge: { execFallback: (_cid, cmd) => rt.execFallback(cmd) },
        outboxWal: wal,
        getConfig: () => ({ transportMode: 'cdp' }),
        clock,
      });
      const fsm = createCompactionFsm({
        config: { mode, transportMode: 'cdp', percentThreshold: 60 },
        clock,
        outboxWal: wal,
        onDispatchCompact: (cid, focus) => transport.dispatchCompact(cid, focus, { transportMode: 'cdp' }),
      });
      t.after(() => fsm.stop());
      fsm.onTelemetrySnapshot(makeSnap('conv-cdp', { status: 'idle', usedPercent: 78 }));

      const snap = { clientMessageId: `wal-${mode}`, text: draftText };
      if (mode === 'pre-send-auto') {
        const res = await fsm.handlePreSendSubmit('conv-cdp', snap);
        assert.equal(res.intercepted, true);
        assert.equal(res.ok, true);
      } else {
        const handleAction = createActionHandler({ fsm, outboxWal: wal, telemetryStore: { getSnapshot: () => null }, getConfig: () => fsm.config, getCdpBridge: () => null, onStateChange: () => {} });
        const pre = await fsm.handlePreSendSubmit('conv-cdp', snap);
        assert.equal(pre.action, 'confirm');
        const conf = await handleAction({ action: 'confirmCompact', cascadeId: 'conv-cdp', payload: { snapshot: snap } });
        assert.equal(conf.ok, true);
      }
      assert.equal(submissions.at(-1), '/compact');
    }
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createComposerAdapter } from '../../src/renderer/composer-adapter.mjs';
import { createCompactionFsm } from '../../src/sidecar/compaction-fsm.mjs';
import { createDispatchTransport } from '../../src/sidecar/dispatch-transport.mjs';
import { createLsClient } from '../../src/sidecar/ls-client.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import { createTelemetryStore } from '../../src/sidecar/telemetry-store.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { FakeDocument, FakeKeyboardEvent } from '../helpers/fake-dom.mjs';
import { createFakeLexical } from '../helpers/fake-lexical.mjs';
import { startMockLsServer } from '../helpers/mock-servers.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function buildComposerDom(initialCid, initialText) {
  const doc = new FakeDocument();
  const loc = { pathname: `/c/${initialCid}`, hash: '' };
  const card = doc.createElement('div');
  card.className = 'surface-composer-card';
  const editor = doc.createElement('div');
  editor.setAttribute('data-lexical-editor', 'true');
  editor.setAttribute('contenteditable', 'true');
  const lexical = createFakeLexical();
  lexical.setText(initialText);
  editor.__lexicalEditor = lexical;
  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('data-testid', 'send-button');
  card.append(editor, sendBtn);
  doc.body.appendChild(card);
  return { doc, loc, card, editor, lexical, sendBtn };
}

describe('fault-injection: tab-switch and ambiguous RPC transport matrix', () => {
  it('aborts on 0ms/90ms/180ms tab switch without mis-sending to Conv B and succeeds on return to Conv A', async (t) => {
    const dir = makeTempDir('ac-fi-switch-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(1_000_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: true });
    const fsm = createCompactionFsm({
      config: { mode: 'pre-send-auto', percentThreshold: 60, autoResend: true },
      clock,
      outboxWal: wal,
      onDispatchCompact: async () => ({ ok: true }),
    });
    t.after(() => fsm.stop());

    fsm.onTelemetrySnapshot({
      cascadeId: 'conv-a',
      status: 'busy',
      usedPercent: 78,
      usedTokens: 390_000,
      maxTokens: 500_000,
      latestCheckpoint: { stepIndex: 5 },
    });

    const { doc, loc, editor, lexical, sendBtn } = buildComposerDom('conv-a', 'Send this only to Conv A');
    const submittedText = [];
    sendBtn.addEventListener('click', () => submittedText.push({ path: loc.pathname, text: lexical.getText() }));
    let intercepted = null;

    const adapter = createComposerAdapter({
      document: doc,
      window: { KeyboardEvent: FakeKeyboardEvent },
      location: loc,
      sleep: ms => new Promise(r => clock.setTimeout(r, ms)),
      shouldInterceptSubmit: ({ cascadeId }) => fsm.shouldInterceptPreSend(cascadeId),
      onSubmitIntercepted: async payload => {
        intercepted = payload;
        await fsm.handlePreSendSubmit(payload.cascadeId, payload.snapshot);
      },
    });
    adapter.attach();
    t.after(() => adapter.detach());

    const ev = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    editor.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, true);
    await clock.flushMicrotasks();
    assert.ok(intercepted);

    // 1) 0ms switch to Conv B -> mismatch abort
    loc.pathname = '/c/conv-b';
    lexical.setText('Conv B draft');
    const r0 = await adapter.restoreAndMaybeSubmit('conv-a', intercepted.snapshot, { autoSubmit: true, debounceMs: 180 });
    assert.equal(r0.ok, false);
    assert.equal(r0.reason, 'conversation-mismatch');
    assert.equal(submittedText.length, 0);

    // 2) 90ms switch mid-180ms debounce
    loc.pathname = '/c/conv-a';
    lexical.clear();
    const p90 = adapter.restoreAndMaybeSubmit('conv-a', intercepted.snapshot, { autoSubmit: true, debounceMs: 180 });
    await clock.advanceAsync(90);
    loc.pathname = '/c/conv-b';
    lexical.setText('Conv B at 90ms');
    await clock.advanceAsync(100);
    assert.equal((await p90).ok, false);
    assert.equal(submittedText.length, 0);

    // 3) 180ms late switch right before debounce completion (at 179ms)
    loc.pathname = '/c/conv-a';
    lexical.clear();
    const p180 = adapter.restoreAndMaybeSubmit('conv-a', intercepted.snapshot, { autoSubmit: true, debounceMs: 180 });
    await clock.advanceAsync(175);
    loc.pathname = '/c/conv-b';
    await clock.advanceAsync(10);
    const r180 = await p180;
    assert.equal(r180.ok, false);
    assert.equal(r180.reason, 'pre-submit-changed');
    assert.equal(submittedText.length, 0);

    // 4) Return to origin Conv A with empty composer -> restores & submits cleanly
    loc.pathname = '/c/conv-a';
    lexical.clear();
    const pOk = adapter.restoreAndMaybeSubmit('conv-a', intercepted.snapshot, { autoSubmit: true, debounceMs: 180 });
    await clock.advanceAsync(185);
    const rOk = await pOk;
    assert.equal(rOk.ok, true);
    assert.equal(rOk.submitted, true);
    assert.deepEqual(submittedText, [{ path: '/c/conv-a', text: 'Send this only to Conv A' }]);
  });

  it('never falls back to CDP on ambiguous RPC timeout and reconciles unknown WAL items on next tick', async (t) => {
    const dir = makeTempDir('ac-fi-tx-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(2_000_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: true });

    let sendMode = 'timeout'; // 'timeout' | 'http-500' | 'ok'
    let trajectorySteps = [];
    const server = await startMockLsServer(async (req, res) => {
      if (req.method === 'SendUserCascadeMessage') {
        assert.equal(req.body.cascadeId, 'conv-a');
        if (sendMode === 'http-500') return { status: 500, body: { error: 'deterministic-500' } };
        if (sendMode === 'timeout') {
          await new Promise(r => setTimeout(r, 60));
          if (!res.writableEnded) return {};
          return;
        }
        return {};
      }
      if (req.method === 'GetCascadeTrajectorySteps') {
        return { steps: trajectorySteps };
      }
      return {};
    });
    t.after(() => server.close());

    const lsClient = createLsClient({ env: { ANTIGRAVITY_LS_ADDRESS: server.address, ANTIGRAVITY_CSRF_TOKEN: 'tok-fi' } });
    t.after(() => lsClient.close());
    const store = createTelemetryStore({ lsClient, clock, appDataDir: dir });

    const cdpCalls = [];
    const transport = createDispatchTransport({
      lsClient,
      cdpBridge: {
        async execFallback(cid, cmd) {
          cdpCalls.push({ cid, cmd });
          return { ok: true, submitted: true };
        },
      },
      telemetryStore: store,
      outboxWal: wal,
      getConfig: () => ({ transportMode: 'auto', submitStartTimeoutMs: 25, sendReceiptTimeoutMs: 25 }),
      clock,
    });

    // 1) Ambiguous timeout on /compact MUST NOT fall back to CDP (prevents double-compact!)
    sendMode = 'timeout';
    const compactRes = await transport.dispatchCompact('conv-a', 'focus', { verifyCheckpointWaitMs: 0 });
    assert.equal(compactRes.ok, true);
    assert.equal(compactRes.ambiguousTimeout, true);
    assert.equal(compactRes.transport, 'rpc');
    assert.equal(cdpCalls.length, 0);

    // 2) Ambiguous timeout on resend MUST NOT fall back to CDP; stays unknown until reconciled
    const enq1 = wal.enqueue('conv-a', { clientMessageId: 'm-ambig', text: 'Ambiguous resend' });
    const resendUnk = await transport.dispatchResend('conv-b', enq1.item);
    assert.equal(resendUnk.status, 'unknown');
    assert.equal(resendUnk.reason, 'rpc-ambiguous-unverified');
    assert.equal(cdpCalls.length, 0);
    assert.equal(wal.getQueue('conv-a')[0].status, 'unknown');

    // Subsequent tick sees clientMessageId in trajectory -> reconcileOutbox purges WAL cleanly
    trajectorySteps = [{ index: 0, userInput: { clientMessageId: 'm-ambig' } }];
    assert.equal(await transport.reconcileOutbox(), 1);
    assert.equal(wal.getQueue('conv-a').length, 0);

    // 3) HTTP 500 and malformed JSON are ambiguous: NEVER fall back to CDP (stays 'unknown', cdpCalls=0)
    trajectorySteps = [];
    sendMode = 'http-500';
    const enq500 = wal.enqueue('conv-a', { clientMessageId: 'm-500', text: 'Never double replay on 500' });
    const resend500 = await transport.dispatchResend('conv-b', enq500.item);
    assert.equal(resend500.status, 'unknown');
    assert.equal(resend500.transport, 'rpc');
    assert.equal(cdpCalls.length, 0);
    assert.equal(wal.getQueue('conv-a')[0].status, 'unknown');
    wal.discard('conv-a', 'm-500');

    // 4) Deterministic HTTP 404 falls back to CDP; historic same-text step with different attachments does NOT reconcile
    sendMode = 'http-404';
    const srv404 = await startMockLsServer(async (req) => {
      if (req.method === 'SendUserCascadeMessage') return { status: 404, body: { error: 'not-found' } };
      if (req.method === 'GetCascadeTrajectorySteps') return { steps: trajectorySteps };
      return {};
    });
    t.after(() => srv404.close());
    const ls404 = createLsClient({ env: { ANTIGRAVITY_LS_ADDRESS: srv404.address, ANTIGRAVITY_CSRF_TOKEN: 'tok-404' } });
    t.after(() => ls404.close());
    const store404 = createTelemetryStore({ lsClient: ls404, clock, appDataDir: dir });
    const cdp404 = createDispatchTransport({
      lsClient: ls404,
      cdpBridge: {
        async execFallback(cid, cmd) {
          cdpCalls.push({ cid, cmd });
          if (cmd.timeoutSim) return { ok: false, isAmbiguous: true, reason: 'exec-fallback-timeout' };
          return { ok: true, submitted: true };
        },
      },
      telemetryStore: store404,
      outboxWal: wal,
      getConfig: () => ({ transportMode: 'auto', submitStartTimeoutMs: 50, sendReceiptTimeoutMs: 50 }),
      clock,
    });

    const enqMedia = wal.enqueue('conv-a', {
      clientMessageId: 'm-media',
      text: 'Same text draft',
      media: [{ id: 'img-1', mimeType: 'image/png' }],
    });
    await store404.refreshSession('conv-a');
    // Seed stepCount=2 so beforeStepCount is set cleanly for CDP verification
    trajectorySteps = [
      { index: 0, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'Same text draft' }], media: [] } },
      { index: 1, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' },
    ];
    await store404.refreshSession('conv-a');

    const resendCdp = await cdp404.dispatchResend('conv-b', enqMedia.item);
    assert.equal(resendCdp.status, 'unknown');
    assert.equal(resendCdp.transport, 'cdp');
    assert.equal(cdpCalls.at(-1).cmd.type, 'restoreAndSubmit');

    // dispatchCompact in CDP fallback forwards expectedWalText from queued WAL item
    await cdp404.dispatchCompact('conv-a', 'focus');
    assert.equal(cdpCalls.at(-1).cmd.type, 'compact');
    assert.equal(cdpCalls.at(-1).cmd.expectedWalText, 'Same text draft');

    // Historic step with matching text ONLY (missing media attachment) must NOT falsely reconcile WAL!
    assert.equal(await cdp404.reconcileOutbox(), 0);
    assert.equal(wal.getQueue('conv-a').length, 1);

    // Matching clientMessageId at new step reconciles cleanly
    trajectorySteps = [
      ...trajectorySteps,
      { index: 2, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { clientMessageId: 'm-media', items: [{ text: 'Same text draft' }], media: [{ id: 'img-1' }] } },
    ];
    assert.equal(await cdp404.reconcileOutbox(), 1);
    assert.equal(wal.getQueue('conv-a').length, 0);
  });

  it('guards cascadeConfig failure, malformed JSON response, CDP exec timeout, and concurrent inFlightResends', async (t) => {
    const dir = makeTempDir('ac-fi-cfg-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(3_000_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: true });

    let sendCalls = 0;
    let releaseSend;
    let onSendEntered = null;
    const sendEntered = new Promise(r => { onSendEntered = r; });
    let lsScenario = 'bad-cfg'; // 'bad-cfg' | 'bad-json' | 'hold-send'
    const server = await startMockLsServer(async (req, res) => {
      if (req.method === 'GetAllCascadeTrajectories') {
        return {
          trajectorySummaries: {
            'conv-cfg': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 3, lastUserInputStepIndex: 1 },
          },
        };
      }
      if (req.method === 'GetCascadeTrajectoryGeneratorMetadata') return { generatorMetadata: [] };
      if (req.method === 'GetCascadeTrajectorySteps') {
        if (lsScenario === 'bad-cfg') return { status: 500, body: { error: 'steps-unavailable' } };
        return { steps: [{ index: 0, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' }, { index: 1, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { cascadeConfig: { plannerConfig: {} } } }] };
      }
      if (req.method === 'SendUserCascadeMessage') {
        sendCalls += 1;
        if (lsScenario === 'bad-json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{not-valid-json');
          return;
        }
        await new Promise(r => {
          releaseSend = r;
          onSendEntered?.();
        });
        return {};
      }
      return {};
    });
    t.after(() => server.close());

    const lsClient = createLsClient({ env: { ANTIGRAVITY_LS_ADDRESS: server.address, ANTIGRAVITY_CSRF_TOKEN: 'tok-cfg' } });
    t.after(() => lsClient.close());
    const store = createTelemetryStore({ lsClient, clock, appDataDir: dir });
    await store.refreshAll({ activeCascadeId: 'conv-cfg' });

    const cdpExecCalls = [];
    const transport = createDispatchTransport({
      lsClient,
      cdpBridge: {
        async execFallback(cid, cmd) {
          cdpExecCalls.push({ cid, cmd });
          return { ok: false, isAmbiguous: true, reason: 'exec-fallback-timeout' };
        },
      },
      telemetryStore: store,
      outboxWal: wal,
      getConfig: () => ({ transportMode: 'auto', submitStartTimeoutMs: 500, sendReceiptTimeoutMs: 500 }),
      clock,
    });

    // 1) extractCascadeConfigForMessage { ok: false } fails compact & resend WITHOUT dropping cascadeConfig or deleting WAL
    const badCfgCompact = await transport.dispatchCompact('conv-cfg', '');
    assert.equal(badCfgCompact.ok, false);
    assert.match(badCfgCompact.reason, /cascade-config-unavailable/);
    const enqCfg = wal.enqueue('conv-cfg', { clientMessageId: 'm-cfg', text: 'Preserve WAL on cfg err' });
    const badCfgResend = await transport.dispatchResend('conv-cfg', enqCfg.item);
    assert.equal(badCfgResend.status, 'failed');
    assert.match(badCfgResend.reason, /cascade-config-unavailable/);
    assert.equal(sendCalls, 0);
    assert.equal(wal.getQueue('conv-cfg').length, 1);

    // 2) Malformed JSON SyntaxError on SendUserCascadeMessage is ambiguous -> status: 'unknown', zero CDP fallback
    lsScenario = 'bad-json';
    const malRes = await transport.dispatchResend('conv-cfg', wal.getQueue('conv-cfg')[0]);
    assert.equal(malRes.status, 'unknown');
    assert.equal(cdpExecCalls.length, 0);

    // 3) CDP mode execFallback timeout on a fresh item keeps WAL as 'unknown' (never dropped)
    const enqCdpTime = wal.enqueue('conv-cfg', { clientMessageId: 'm-cdp-to', text: 'Timeout via CDP' });
    const cdpTimeRes = await transport.dispatchResend('conv-cfg', enqCdpTime.item, { transportMode: 'cdp' });
    assert.equal(cdpTimeRes.status, 'unknown');
    assert.equal(cdpTimeRes.reason, 'exec-fallback-timeout');
    assert.equal(wal.getQueue('conv-cfg').length, 2);

    // 4) Concurrent dispatchResend on same clientMessageId deduplicates in-flight RPC
    lsScenario = 'hold-send';
    sendCalls = 0;
    const enqConc = wal.enqueue('conv-cfg', { clientMessageId: 'm-conc', text: 'Concurrent resend dedup' });
    const p1 = transport.dispatchResend('conv-cfg', enqConc.item);
    await sendEntered;
    const p2 = await transport.dispatchResend('conv-cfg', enqConc.item);
    assert.equal(p2.status, 'unknown');
    assert.equal(p2.reason, 'resend-already-in-flight');
    assert.equal(sendCalls, 1);
    releaseSend();
    await p1;
  });
});

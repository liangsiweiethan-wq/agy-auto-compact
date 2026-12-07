import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { attachmentsMatch, createComposerAdapter, restoreDraft } from '../../src/renderer/composer-adapter.mjs';
import { buildRendererBundle } from '../../src/renderer/bundle.mjs';
import { isOwnedCorruptWalFile, isOwnedShredTempFile } from '../../src/shared/ownership.mjs';
import { FSM_STATES, createCompactionFsm } from '../../src/sidecar/compaction-fsm.mjs';
import { createActionHandler } from '../../src/sidecar/controller-helpers.mjs';
import { createDispatchTransport } from '../../src/sidecar/dispatch-transport.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import { hasMatchingStructuredUserInput } from '../../src/sidecar/transport-verify.mjs';
import { startAuxServer } from '../../src/ui/aux-server.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { FakeClipboardEvent, FakeDataTransfer, FakeDocument, FakeEvent, FakeKeyboardEvent } from '../helpers/fake-dom.mjs';
import { createFakeLexical } from '../helpers/fake-lexical.mjs';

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

describe('unit: Round 5 hardening (pre-CDP provenance, step offset, restore parity, strict ownership, P2s)', () => {
  it('persists CDP provenance before dispatch, refreshes stale WAL items under claim, and rejects malformed {} receipt responses', async (t) => {
    const dir = makeTempDir('ac-r5-cdp-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(50_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: true });
    const enq = wal.enqueue('conv-1', { clientMessageId: 'm-r5-1', text: 'Send once' });
    const staleArg = { ...enq.item };
    let seenBeforeDispatch = null;
    let cdpCount = 0;

    const transport = createDispatchTransport({
      lsClient: {
        async getCascadeTrajectorySteps() { return {}; },
        async sendUserCascadeMessage() { throw Object.assign(new Error('not found'), { status: 404 }); },
      },
      cdpBridge: {
        async execFallback() {
          seenBeforeDispatch = wal.getQueue('conv-1')[0];
          cdpCount += 1;
          return { ok: true, submitted: true };
        },
      },
      telemetryStore: { getSnapshot: () => ({ stepCount: 10, lastUserInputStepIndex: -1 }) },
      outboxWal: wal,
      getConfig: () => ({ transportMode: 'cdp' }),
      clock,
    });

    const first = await transport.dispatchResend('conv-1', staleArg);
    assert.equal(cdpCount, 1);
    assert.ok(seenBeforeDispatch?.sentViaCdpAt > 0);
    assert.equal(seenBeforeDispatch?.beforeStepCount, 10);
    assert.equal(first.status, 'unknown');

    // Passing staleArg (with retryCount: 0 & no sentViaCdpAt) still reads live WAL & blocks duplicate CDP under malformed {}.
    const second = await transport.dispatchResend('conv-1', staleArg);
    assert.equal(cdpCount, 1);
    assert.equal(second.status, 'unknown');
    assert.equal(second.reason, 'receipt-check-unavailable');

    // Older indexless step at offset 0 does NOT match minStepIndex 10.
    const matched = hasMatchingStructuredUserInput(
      [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ item: { file: { relativeWorkspacePath: 'a.mjs' } } }] } }],
      {
        clientMessageId: 'm-scope',
        items: [{ item: { file: { relativeWorkspacePath: 'a.mjs' } } }],
        media: [],
      },
      10,
      { baseOffset: 0 },
    );
    assert.equal(matched, false);
  });

  it('enforces full canonical attachment equivalence, rich lexical restore fidelity, and strict boolean controller ok', async (t) => {
    const a1 = [{ id: 'att-1', mimeType: 'image/png', sha256: 'aaa' }];
    const a2 = [{ id: 'att-1', mimeType: 'image/png', sha256: 'bbb' }];
    assert.equal(attachmentsMatch(a1, a2), false);

    const doc = new FakeDocument();
    const editor = doc.createElement('div');
    const le = createFakeLexical();
    le.setEditorState = () => { throw new Error('import-broken'); };
    editor.__lexicalEditor = le;
    const box = { getMediaAttachments: () => [], setMediaAttachments: () => {} };

    const formattedRes = restoreDraft(editor, box, {
      text: 'Bold text',
      hasUnsupportedRichNodes: true,
      lexicalJSON: {
        root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text: 'Bold text', format: 1 }] }] },
      },
      media: [],
    });
    assert.equal(formattedRes.ok, false);
    assert.equal(formattedRes.reason, 'rich-restore-failed');

    // Controller rejects non-boolean truthy ok: 1 without purging WAL.
    const dir = makeTempDir('ac-r5-ctrl-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const wal = createOutboxWal({ pluginDataDir: dir, clock: createFakeClock(1000) });
    wal.enqueue('conv-1', { clientMessageId: 'm-ctrl', text: 'Keep me' });
    const handler = createActionHandler({
      fsm: { getSessionState: () => null },
      outboxWal: wal,
      transport: {},
      telemetryStore: { getSnapshot: () => makeSnap('conv-1') },
      getConfig: () => ({}),
      getCdpBridge: () => ({ execFallback: async () => ({ ok: 1, restoredVerified: true }) }),
      onStateChange: () => {},
    });
    const act = await handler({ action: 'restoreOutbox', cascadeId: 'conv-1', itemId: 'm-ctrl' });
    assert.equal(act.ok, false);
    assert.equal(wal.getQueue('conv-1').length, 1);
  });

  it('protects foreign JSON mentioning WAL keys and cleans interrupted NUL-prefixed .ac.shred. leftovers', (t) => {
    const dir = makeTempDir('ac-r5-own-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const foreignCorrupt = join(dir, 'conv-1.json.corrupt.123');
    writeFileSync(foreignCorrupt, JSON.stringify({ cascadeId: 'other', clientMessageId: 'x', items: [] }), 'utf8');
    assert.equal(isOwnedCorruptWalFile('conv-1.json.corrupt.123', foreignCorrupt), false);

    const foreignShred = join(dir, '.conv-1.json.ac.shred.10.abcd1234');
    writeFileSync(foreignShred, JSON.stringify({ cascadeId: 'other', clientMessageId: 'x' }), 'utf8');
    assert.equal(isOwnedShredTempFile('.conv-1.json.ac.shred.10.abcd1234', foreignShred), false);

    const interruptedShred = join(dir, '.conv-1.json.ac.shred.11.abcd1234');
    const tail = Buffer.from(',"originCascadeId":"conv-1","createdAt":1000,"expiresAt":2000,"status":"queued"}],"pluginId":"agy-auto-compact"}\n', 'utf8');
    writeFileSync(interruptedShred, Buffer.concat([Buffer.alloc(32, 0), tail]));
    assert.equal(isOwnedShredTempFile('.conv-1.json.ac.shred.11.abcd1234', interruptedShred), true);
  });

  it('re-queues needs-manual on repeat submit, fences mode=off deferred start, sanitizes aux state, and bounds 500-< bundle', async (t) => {
    const dir = makeTempDir('ac-r5-fsm-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(20_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock });
    let dispatched = 0;
    const fsm = createCompactionFsm({
      config: { mode: 'pre-send-auto', percentThreshold: 60, autoResend: true },
      clock,
      outboxWal: wal,
      onDispatchCompact: async () => { dispatched += 1; return { ok: true }; },
    });
    fsm.onTelemetrySnapshot(makeSnap('conv-off', { status: 'busy' }));
    fsm.onTelemetrySnapshot(makeSnap('conv-off', { status: 'idle', usedPercent: 76 }));
    const sub1 = await fsm.handlePreSendSubmit('conv-off', { clientMessageId: 'm-re', text: 'Resend me' }, { deferDispatch: true });
    sub1.abortDeferred({ uncertain: true });
    assert.equal(wal.getQueue('conv-off')[0].status, 'needs-manual');

    // Second submit with same clientMessageId re-queues needs-manual -> queued cleanly.
    const sub2 = await fsm.handlePreSendSubmit('conv-off', { clientMessageId: 'm-re', text: 'Resend me' }, { deferDispatch: true });
    assert.equal(wal.getQueue('conv-off')[0].status, 'queued');

    // Turning mode off before deferred start blocks dispatch & marks WAL needs-manual.
    fsm.setConfig({ mode: 'off', percentThreshold: 60, autoResend: true });
    const deferredRes = await sub2.startDeferred();
    assert.equal(deferredRes.ok, false);
    assert.equal(deferredRes.reason, 'mode-off');
    assert.equal(dispatched, 0);
    assert.equal(wal.getQueue('conv-off')[0].status, 'needs-manual');

    // Worst-case 500-< focusPrompt bundle stays <= 35,840 B.
    const worst = buildRendererBundle({ config: { focusPrompt: '<'.repeat(500) } });
    assert.ok(Buffer.byteLength(worst.code, 'utf8') <= 35_840);

    // Aux /api/state strips hook-only config & WAL lexicalJSON.
    const srv = await startAuxServer({
      port: 0,
      token: 'tok-r5',
      getState: () => ({
        config: { mode: 'idle-auto', reanchorNote: 'PRIVATE_NOTE', reanchorFile: '/secret/path' },
        outbox: [{ clientMessageId: 'm1', text: 'hi', lexicalJSON: { root: {} } }],
      }),
    });
    t.after(() => srv.close());
    const resp = await fetch(`http://127.0.0.1:${srv.port}/api/state`, {
      headers: { 'X-Sidecar-Token': 'tok-r5' },
    }).then(r => r.json());
    assert.equal('reanchorNote' in resp.config, false);
    assert.equal('reanchorFile' in resp.config, false);
    assert.equal('lexicalJSON' in resp.outbox[0], false);
  });

  it('guards stale live stepCount, pre-submit CDP retries, right-align/indent paragraphs, >256KiB foreign shred, wal-requeue fail, and confirm mode=off', async (t) => {
    const dir = makeTempDir('ac-r6-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(70_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock });

    // 1) Stale cached stepCount=10 while LS already has step 10 + pre-submit CDP fail -> reconcile keeps WAL & Retry works even without LS
    const scopeItem = [{ item: { file: { relativeWorkspacePath: 'x.mjs' } } }];
    wal.enqueue('conv-s', { clientMessageId: 'm-r6', text: '@x.mjs', items: scopeItem, hasMentions: true });
    let hubAttached = false;
    let lsAvailable = true;
    const tr = createDispatchTransport({
      lsClient: {
        async getCascadeTrajectorySteps({ stepOffset }) {
          if (!lsAvailable) throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
          if (stepOffset === 10) return { steps: [{ index: 10, type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: scopeItem } }] };
          return { steps: [] };
        },
      },
      cdpBridge: {
        async execFallback() {
          if (!hubAttached) return { ok: false, reason: 'no-attached-hub-target' };
          return { ok: true, submitted: true };
        },
      },
      telemetryStore: { getSnapshot: () => ({ stepCount: 10, lastUserInputStepIndex: -1 }) },
      outboxWal: wal,
      getConfig: () => ({ transportMode: 'cdp' }),
      clock,
    });
    const r1 = await tr.dispatchResend('conv-s', wal.getQueue('conv-s')[0]);
    assert.equal(r1.status, 'failed');
    assert.equal(wal.getQueue('conv-s')[0].cdpDispatchState, 'pre-submit-failed');
    assert.equal(await tr.reconcileOutbox(), 0);
    assert.equal(wal.getQueue('conv-s').length, 1);

    // After hub recovers (even with LS unavailable), Retry retries CDP instead of blocking on pre-submit failure
    lsAvailable = false;
    hubAttached = true;
    const r2 = await tr.dispatchResend('conv-s', wal.getQueue('conv-s')[0]);
    assert.equal(r2.status, 'unknown');

    // 2) Paragraph align/indent fails closed instead of flattening on setEditorState throw
    const doc = new FakeDocument();
    const editor = doc.createElement('div');
    const le = createFakeLexical();
    le.setEditorState = () => { throw new Error('boom'); };
    editor.__lexicalEditor = le;
    const alignRes = restoreDraft(editor, { getMediaAttachments: () => [], setMediaAttachments: () => {} }, {
      text: 'Aligned',
      lexicalJSON: { root: { type: 'root', children: [{ type: 'paragraph', format: 'right', indent: 1, children: [{ type: 'text', text: 'Aligned' }] }] } },
      media: [],
    });
    assert.equal(alignRes.ok, false);
    assert.equal(alignRes.reason, 'rich-restore-failed');

    // 3) >256KiB valid foreign JSON at .ac.shred. preserved, while 70KiB NUL-prefixed WAL tail with trailing pluginId IS swept
    const bigForeign = join(dir, '.conv-s.json.ac.shred.20.deadbeef');
    writeFileSync(bigForeign, JSON.stringify({ cascadeId: 'foreign', clientMessageId: 'x', padding: 'a'.repeat(270_000) }), 'utf8');
    assert.equal(isOwnedShredTempFile('.conv-s.json.ac.shred.20.deadbeef', bigForeign), false);
    const bigInterrupted = join(dir, '.conv-s.json.ac.shred.21.deadbeef');
    writeFileSync(bigInterrupted, Buffer.concat([Buffer.alloc(65_536, 0), Buffer.from('...,"expiresAt":2000,"status":"queued","pluginId": "agy-auto-compact"\n}', 'utf8')]));
    assert.equal(isOwnedShredTempFile('.conv-s.json.ac.shred.21.deadbeef', bigInterrupted), true);
    const foreignWithPluginId = join(dir, '.conv-s.json.ac.shred.22.deadbeef');
    writeFileSync(foreignWithPluginId, Buffer.concat([Buffer.alloc(32, 0), Buffer.from('...,"other":1,"pluginId": "agy-auto-compact"\n}', 'utf8')]));
    assert.equal(isOwnedShredTempFile('.conv-s.json.ac.shred.22.deadbeef', foreignWithPluginId), false);

    // 4) wal-requeue-failed never fails-open, keeps intercepted=false (editor untouched), and deferred confirmCompact respects mode=off
    let failRequeue = false;
    const walMock = {
      enqueue: () => ({ ok: true, deduplicated: true, item: { clientMessageId: 'm-dup', originCascadeId: 'conv-q', status: 'needs-manual', items: [{ text: 'hi' }] } }),
      updateStatus: () => (failRequeue ? null : { clientMessageId: 'm-dup', status: 'queued' }),
      getQueue: () => [{ clientMessageId: 'm-dup', status: 'queued' }],
      listAll: () => [],
      discard: () => true,
    };
    const fsm = createCompactionFsm({ config: { mode: 'pre-send-auto', percentThreshold: 60 }, clock, outboxWal: walMock, onDispatchCompact: async () => ({ ok: true }) });
    fsm.onTelemetrySnapshot(makeSnap('conv-q', { status: 'busy' }));
    fsm.onTelemetrySnapshot(makeSnap('conv-q', { status: 'idle', usedPercent: 80 }));
    failRequeue = true;
    const dupFail = await fsm.handlePreSendSubmit('conv-q', { clientMessageId: 'm-dup', text: 'hi' });
    assert.equal(dupFail.intercepted, false);
    assert.equal(dupFail.ok, false);
    assert.equal(Boolean(dupFail.failOpen), false);
    assert.equal(dupFail.reason, 'wal-requeue-failed');

    let modeNow = 'confirm';
    const actWal = createOutboxWal({ pluginDataDir: dir, clock });
    const h = createActionHandler({ fsm, outboxWal: actWal, transport: {}, telemetryStore: { getSnapshot: () => makeSnap('conv-c') }, getConfig: () => ({ mode: modeNow, outboxTtlMs: 600_000 }), getCdpBridge: () => null, onStateChange: () => {} });
    const def = await h({ action: 'confirmCompact', cascadeId: 'conv-c', payload: { snapshot: { clientMessageId: 'm-c1', text: 'Hold' } } }, { deferDispatch: true });
    modeNow = 'off';
    const defOut = await def.startDeferred();
    assert.equal(defOut.ok, false);
    assert.equal(defOut.reason, 'mode-off');
    assert.equal(actWal.getQueue('conv-c')[0].status, 'needs-manual');
  });

  it('holds claim across async CDP resend, preserves hadAmbiguousRpc, verifies post-setter rich parity, and injects into empty Lexical paragraph', async (t) => {
    const dir = makeTempDir('ac-r7-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(90_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock });
    wal.enqueue('conv-lock', { clientMessageId: 'm-lock', text: 'Send once' });
    let releaseSteps = null;
    let stepCalls = 0;
    let cdpSends = 0;
    const tr = createDispatchTransport({
      lsClient: {
        getCascadeTrajectorySteps: () => (++stepCalls === 1
          ? new Promise(res => { releaseSteps = () => res({ steps: [] }); })
          : Promise.resolve({ steps: [] })),
      },
      cdpBridge: { async execFallback() { cdpSends += 1; return { ok: true, submitted: true }; } },
      telemetryStore: { getSnapshot: () => ({ stepCount: 1, lastUserInputStepIndex: -1 }) },
      outboxWal: wal,
      getConfig: () => ({ transportMode: 'cdp' }),
      clock,
    });
    const p1 = tr.dispatchResend('conv-lock', wal.getQueue('conv-lock')[0]);
    const p2 = tr.dispatchResend('conv-lock', wal.getQueue('conv-lock')[0]);
    const res2 = await p2;
    assert.equal(res2.reason, 'resend-already-in-flight');
    releaseSteps();
    await p1;
    assert.equal(cdpSends, 1);

    // Rich lexical parity checks catch silent format drops both before and after media setter
    const doc = new FakeDocument();
    const card = doc.createElement('div'); card.className = 'surface-composer-card';
    const ed = doc.createElement('div'); ed.setAttribute('data-lexical-editor', 'true');
    const le = createFakeLexical({ enableContextScopeMention: true });
    let lexObj = null;
    le.parseEditorState = raw => JSON.parse(JSON.stringify(raw));
    le.setEditorState = st => { lexObj = st; };
    le.getEditorState = () => ({ toJSON: () => lexObj });
    le.update = undefined;
    ed.__lexicalEditor = le;
    const richSnap = {
      text: 'Aligned',
      lexicalJSON: { root: { type: 'root', children: [{ type: 'paragraph', format: 'right', indent: 1, children: [{ type: 'text', text: 'Aligned' }] }] } },
      media: [{ id: 'img-1', mimeType: 'image/png', sha256: 'abc' }],
    };
    let media = [];
    const stripBox = {
      getMediaAttachments: () => media,
      setMediaAttachments: next => { media = [...next]; lexObj = { root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text: 'Aligned' }] }] } }; },
    };
    const stripRes = restoreDraft(ed, stripBox, richSnap);
    assert.equal(stripRes.ok, false);
    assert.equal(stripRes.reason, 'restore-mismatch');

    // Empty Lexical paragraph is NOT treated as occupied in injectCompactViaCdp
    const lePaste = createFakeLexical({ enableContextScopeMention: true });
    lePaste.setEditorState(lePaste.parseEditorState({ root: { type: 'root', children: [{ type: 'paragraph', children: [] }] } }));
    ed.__lexicalEditor = lePaste;
    const emptyBox = { getMediaAttachments: () => [], submit: () => {} };
    ed.__reactFiber$t = { memoizedProps: { inputBoxRef: { current: emptyBox }, cascadeId: 'conv-empty' } };
    card.appendChild(ed); doc.body.appendChild(card);
    ed.addEventListener('paste', () => {
      const chip = doc.createElement('span'); chip.setAttribute('data-slash-command', 'compact'); chip.textContent = '/compact';
      ed.appendChild(chip); lePaste.setText('/compact');
    });
    const ad = createComposerAdapter({
      document: doc, location: { pathname: '/c/conv-empty' },
      window: { KeyboardEvent: FakeKeyboardEvent, ClipboardEvent: FakeClipboardEvent, DataTransfer: FakeDataTransfer },
      sleep: () => Promise.resolve(),
    });
    const inj = await ad.injectCompactViaCdp(card, ed, emptyBox, 'conv-empty', '', { settleMs: 0 });
    assert.equal(inj.ok, true);
  });
});

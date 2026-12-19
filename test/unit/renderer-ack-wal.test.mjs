import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { initRendererRuntime } from '../../src/renderer/bridge-client.mjs';
import {
  createComposerAdapter,
  hasVerifiedCompactMention,
  restoreDraft,
} from '../../src/renderer/composer-adapter.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import {
  FakeClipboardEvent,
  FakeDataTransfer,
  FakeDocument,
  FakeEvent,
  FakeKeyboardEvent,
  FakeMutationObserver,
} from '../helpers/fake-dom.mjs';
import { createFakeLexical } from '../helpers/fake-lexical.mjs';

const APP_JS_PATH = resolve(import.meta.dirname, '../../src/ui/assets/app.js');

let harnessSeq = 0;

function createHarness({
  cascadeId = 'conv-1',
  mode = 'pre-send-auto',
  usage = { usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000 },
  initialText = '',
  initialMedia = [],
  pasteMode = 'valid-compact',
  hasMediaSetter = true,
  buildHash = `h-r2-${++harnessSeq}`,
} = {}) {
  const clock = createFakeClock(2_000_000);
  const doc = new FakeDocument();
  const loc = { protocol: 'http:', hostname: '127.0.0.1', pathname: `/c/${cascadeId}`, hash: '' };
  const card = doc.createElement('div');
  card.className = 'surface-composer-card';
  const editor = doc.createElement('div');
  editor.setAttribute('data-lexical-editor', 'true');
  editor.setAttribute('contenteditable', 'true');
  const lexical = createFakeLexical({ enableContextScopeMention: pasteMode === 'valid-compact' });
  if (pasteMode !== 'valid-compact') {
    lexical._nodes.delete('beautifulMention');
    lexical._nodes.delete('contextScopeItemMention');
  }
  if (initialText) lexical.setText(initialText);
  editor.__lexicalEditor = lexical;

  let mediaItems = [...initialMedia];
  let currentCid = cascadeId;
  const submissions = [];
  const box = {
    getMediaAttachments: () => mediaItems,
    submit: () => submissions.push({ cascadeId: currentCid, route: loc.pathname, text: lexical.getText() }),
  };
  if (hasMediaSetter) box.setMediaAttachments = next => { mediaItems = [...next]; };

  editor.__reactFiber$test = { memoizedProps: { inputBoxRef: { current: box }, cascadeId } };
  editor.addEventListener('paste', ev => {
    const txt = ev.clipboardData?.getData('text/plain') || '';
    if (!txt.includes('[/compact](slashCommand;compact)')) return;
    if (pasteMode === 'valid-compact') {
      const chip = doc.createElement('span');
      chip.setAttribute('data-lexical-decorator', 'true');
      chip.setAttribute('data-slash-command', 'compact');
      chip.textContent = '/compact';
      editor.appendChild(chip);
      lexical.setText('/compact');
    } else if (pasteMode === 'unrelated-decorator') {
      // Plain "/compact" text next to an unrelated decorator must be rejected.
      const unrelated = doc.createElement('span');
      unrelated.setAttribute('data-lexical-decorator', 'true');
      unrelated.textContent = '@notes.md';
      editor.appendChild(unrelated);
      lexical.setText('/compact');
    }
  });

  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('data-testid', 'send-button');
  card.append(editor, sendBtn);
  doc.body.appendChild(card);

  const bridgeCalls = [];
  globalThis.__agyAutoCompactBridge = raw => bridgeCalls.push(JSON.parse(raw));
  globalThis.KeyboardEvent = FakeKeyboardEvent;
  globalThis.ClipboardEvent = FakeClipboardEvent;
  globalThis.DataTransfer = FakeDataTransfer;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;

  const rt = initRendererRuntime({
    config: { mode, percentThreshold: 60, tokenThreshold: 240_000 },
    meta: { buildHash },
    bridgeNonce: 'nonce-r2',
    initialState: {
      sessions: { [cascadeId]: { cascadeId, ...usage, fsmState: 'IDLE' } },
      outbox: [{ id: 'ob-1', originCascadeId: cascadeId, status: 'failed', text: 'Recoverable' }],
    },
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, KeyboardEvent: FakeKeyboardEvent, ClipboardEvent: FakeClipboardEvent, DataTransfer: FakeDataTransfer },
    navigator: { language: 'en-US', clipboard: { writeText: async () => {} } },
    location: loc,
    MutationObserverCtor: FakeMutationObserver,
    sleep: ms => new Promise(r => clock.setTimeout(r, ms)),
  });

  const cleanup = () => {
    rt.dispose();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    delete globalThis.__agyAutoCompactBridge;
  };

  return { rt, clock, doc, loc, card, editor, lexical, box, bridgeCalls, submissions, cleanup, setMedia: m => { mediaItems = [...m]; } };
}

describe('unit: renderer ack window, strict matching, CDP WAL overwrite, and app.js error honesty', () => {
  it('handles late acks inside 15s window, preserves stable clientMessageId on Confirm double-click, and handles failed-with-WAL acks', async (t) => {
    const env = createHarness({ mode: 'pre-send-auto', initialText: 'Late ack draft' });
    t.after(env.cleanup);

    // Late ack at 4000ms (after 3000ms soft warning, before 15000ms hard drop) still clears draft cleanly
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqLate = env.bridgeCalls.at(-1);
    await env.clock.advanceAsync(4_000);
    assert.equal(env.lexical.getText(), 'Late ack draft');
    env.rt.onBridgeAck(reqLate.requestId, { intercepted: true, clientMessageId: 'wal-late' });
    assert.equal(env.lexical.getText(), '');

    // Intercepted + ok:false + WAL id clears draft & shows In Outbox toast (does not drop WAL warning)
    env.lexical.setText('Protected draft');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqWalWarn = env.bridgeCalls.at(-1);
    env.rt.onBridgeAck(reqWalWarn.requestId, { intercepted: true, ok: false, clientMessageId: 'wal-prot', reason: 'circuit-open' });
    assert.equal(env.lexical.getText(), '');
    const toastEl = env.doc.querySelector('[data-testid="agy-ac-toast"]');
    assert.ok(toastEl?.textContent.includes('Outbox'));

    // Hard timeout after 15_100ms expires pending ack cleanly
    env.lexical.setText('Expired ack draft');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqExp = env.bridgeCalls.at(-1);
    await env.clock.advanceAsync(15_100);
    env.rt.onBridgeAck(reqExp.requestId, { intercepted: true, clientMessageId: 'wal-expired' });
    assert.equal(env.lexical.getText(), 'Expired ack draft');

    // !canFit must pass natively BEFORE busy check even when fsmState is COMPACTING
    env.rt.applyState({
      config: { mode: 'pre-send-auto' },
      sessions: { 'conv-1': { cascadeId: 'conv-1', usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000, fsmState: 'COMPACTING' } },
    });
    env.lexical.setText('Z'.repeat(17_000));
    const evBusyHuge = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(evBusyHuge);
    assert.equal(evBusyHuge.defaultPrevented, false);

    // Duplicate Confirm click reuses stable snapshot.clientMessageId for WAL deduplication
    env.rt.applyState({
      config: { mode: 'confirm' },
      sessions: { 'conv-1': { cascadeId: 'conv-1', usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000, fsmState: 'IDLE' } },
    });
    env.lexical.setText('Confirm stable id');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const confirmBtn = env.doc.querySelector('[data-testid="agy-ac-confirm-submit"]');
    assert.ok(confirmBtn);
    confirmBtn.click();
    confirmBtn.click();
    const confirmMsgs = env.bridgeCalls.filter(c => c.action === 'confirmCompact');
    assert.equal(confirmMsgs.length, 2);
    assert.ok(confirmMsgs[0].payload.snapshot.clientMessageId);
    assert.equal(confirmMsgs[0].payload.snapshot.clientMessageId, confirmMsgs[1].payload.snapshot.clientMessageId);
  });

  it('allows expectedWalText overwrite in CDP compact, aborts on route-vs-fiber mismatch, and rejects unrelated decorators', async (t) => {
    const walEnv = createHarness({ mode: 'idle-auto', initialText: 'Draft safely in WAL' });
    t.after(walEnv.cleanup);

    // Mismatched expectedWalText still fails closed with composer-occupied
    const badWal = await walEnv.rt.execFallback({ type: 'compact', cascadeId: 'conv-1', expectedWalText: 'Different text', settleMs: 10 });
    assert.equal(badWal.ok, false);
    assert.equal(badWal.reason, 'composer-occupied');
    assert.equal(walEnv.lexical.getText(), 'Draft safely in WAL');

    // Exact expectedWalText overwrites cleanly for CDP compact (no false composer-occupied)
    const okWalP = walEnv.rt.execFallback({ type: 'compact', cascadeId: 'conv-1', expectedWalText: 'Draft safely in WAL', settleMs: 10 });
    await walEnv.clock.advanceAsync(15);
    const okWal = await okWalP;
    assert.equal(okWal.ok, true);
    assert.equal(walEnv.submissions.length, 1);

    // Route switched to /c/conv-2 while React fiber cascadeId is still stale 'conv-1' -> pre-submit-changed
    walEnv.lexical.clear();
    const pSwitch = walEnv.rt.execFallback({ type: 'compact', cascadeId: 'conv-1', settleMs: 30 });
    await walEnv.clock.advanceAsync(10);
    walEnv.loc.pathname = '/c/conv-2';
    await walEnv.clock.advanceAsync(25);
    const resSwitch = await pSwitch;
    assert.equal(resSwitch.ok, false);
    assert.equal(resSwitch.reason, 'pre-submit-changed');
    assert.equal(walEnv.submissions.length, 1);

    // Plain "/compact" text next to an unrelated decorator chip must fail hasVerifiedCompactMention & roll back
    walEnv.cleanup();
    const badDecoEnv = createHarness({ mode: 'idle-auto', pasteMode: 'unrelated-decorator' });
    t.after(badDecoEnv.cleanup);
    const decoP = badDecoEnv.rt.execFallback({ type: 'compact', cascadeId: 'conv-1', settleMs: 10 });
    await badDecoEnv.clock.advanceAsync(15);
    const decoRes = await decoP;
    assert.equal(decoRes.ok, false);
    assert.equal(decoRes.reason, 'compact-mention-unverified');
    assert.equal(hasVerifiedCompactMention(badDecoEnv.editor), false);
    assert.equal(badDecoEnv.lexical.getText(), '');
  });

  it('enforces strict restoreDraft media/occupancy guards, whitespace/mention snapshot drift, and single-owner restoreOutbox', () => {
    const doc = new FakeDocument();
    const card = doc.createElement('div');
    card.className = 'surface-composer-card';
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    const lexical = createFakeLexical({ enableContextScopeMention: true });
    editor.__lexicalEditor = lexical;
    let media = [{ id: 'att-1' }];
    const box = { getMediaAttachments: () => media, setMediaAttachments: next => { media = [...next]; } };
    editor.__reactFiber$t = { memoizedProps: { inputBoxRef: { current: box }, cascadeId: 'conv-1' } };
    card.appendChild(editor);
    doc.body.appendChild(card);

    // Attachment in composer blocks restoreDraft with occupied
    const occRes = restoreDraft(editor, box, { text: 'New text', media: { supported: true, items: [] } });
    assert.equal(occRes.ok, false);
    assert.equal(occRes.reason, 'occupied');

    // Missing setMediaAttachments when snapshot has media -> media-setter-missing
    media = [];
    const noSetterRes = restoreDraft(editor, { getMediaAttachments: () => [] }, {
      text: 'Has image',
      media: { supported: true, items: [{ id: 'img-9' }] },
    });
    assert.equal(noSetterRes.ok, false);
    assert.equal(noSetterRes.reason, 'media-setter-missing');

    // snapshotMatches rejects trailing whitespace drift & mention target drift
    const adapter = createComposerAdapter({ document: doc, location: { pathname: '/c/conv-1' } });
    lexical.setText('Hello ');
    assert.equal(adapter.snapshotMatches(editor, box, { text: 'Hello', items: [], media: { supported: true, items: [] } }), false);
    lexical.setEditorState(lexical.parseEditorState({
      root: {
        type: 'root',
        children: [{
          type: 'paragraph',
          children: [{
            type: 'contextScopeItemMention',
            data: { mentionText: 'a.mjs', data: JSON.stringify({ scopeItem: { case: 'file', value: { uri: 'file:///a.mjs' } } }) },
          }],
        }],
      },
    }));
    const snapA = adapter.captureSnapshot(editor, box);
    lexical.setEditorState(lexical.parseEditorState({
      root: {
        type: 'root',
        children: [{
          type: 'paragraph',
          children: [{
            type: 'contextScopeItemMention',
            data: { mentionText: 'a.mjs', data: JSON.stringify({ scopeItem: { case: 'file', value: { uri: 'file:///b.mjs' } } }) },
          }],
        }],
      },
    }));
    assert.equal(adapter.snapshotMatches(editor, box, snapA), false);

    // Clicking Restore on outbox item dispatches action to Sidecar once without locally restoring composer
    const env = createHarness({ mode: 'idle-auto' });
    try {
      const restoreBtn = env.doc.querySelector('[data-testid="agy-ac-outbox-restore"]');
      assert.ok(restoreBtn);
      restoreBtn.click();
      const act = env.bridgeCalls.at(-1);
      assert.equal(act.action, 'restoreOutbox');
      assert.equal(env.lexical.getText(), '', 'renderer must leave restoreOutbox execution solely to Sidecar');
    } finally {
      env.cleanup();
    }
  });

  it('app.js shows saveErr (never Saved) on HTTP 500 or { ok: false }', async () => {
    const clock = createFakeClock(3_000_000);
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    root.id = 'agy-ac-app';
    doc.body.appendChild(root);

    const postResponses = [
      { ok: false, status: 500, json: async () => ({ error: 'server-boom' }) },
      { ok: true, status: 200, json: async () => ({ ok: false, error: 'disk-full' }) },
      { ok: true, status: 200, json: async () => ({ ok: true, config: { mode: 'confirm' } }) },
    ];
    let postIdx = 0;

    const appSource = readFileSync(APP_JS_PATH, 'utf8');
    const sandbox = {
      document: doc,
      location: { search: '' },
      navigator: { language: 'en-US', clipboard: { writeText: async () => {} } },
      URLSearchParams,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval,
      clearInterval: clock.clearInterval,
      Date: { now: () => clock.now() },
      fetch: async (url, init = {}) => {
        if (init.method === 'POST' && url === '/api/config') {
          return postResponses[postIdx++] || postResponses.at(-1);
        }
        return { ok: true, status: 200, json: async () => ({ config: { mode: 'idle-auto' }, sessions: [], outbox: [] }) };
      },
      console,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(appSource, sandbox, { filename: 'app.js' });
    await clock.flushMicrotasks();

    const triggerSave = async nextMode => {
      const sel = doc.querySelector('[data-testid="agy-ac-cfg-mode"]');
      sel.value = nextMode;
      sel.dispatchEvent(new FakeEvent('change'));
      await clock.advanceAsync(360);
      return doc.querySelector('[data-testid="agy-ac-save-status"]')?.textContent;
    };

    assert.equal(await triggerSave('confirm'), 'Save failed');
    assert.equal(await triggerSave('pre-send-auto'), 'Save failed');
    assert.equal(await triggerSave('confirm'), 'Saved');
  });

  it('app.js posts sparse patches, cancels invalid/float prefix edits, and serializes concurrent saves', async () => {
    const clock = createFakeClock(4_000_000);
    const doc = new FakeDocument();
    const root = doc.createElement('div'); root.id = 'agy-ac-app'; doc.body.appendChild(root);
    const posted = []; const pendingPosts = [];
    const sandbox = {
      document: doc, location: { search: '' }, navigator: { language: 'en-US', clipboard: { writeText: async () => {} } },
      URLSearchParams, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      setInterval: clock.setInterval, clearInterval: clock.clearInterval, Date: { now: () => clock.now() },
      fetch: (url, init = {}) => {
        if (init.method === 'POST' && url === '/api/config') {
          const body = JSON.parse(init.body); posted.push(body);
          return new Promise(resolve => pendingPosts.push({ body, resolve }));
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ config: { mode: 'idle-auto', maxAutoCompactions: 0, percentThreshold: 60 }, sessions: [], outbox: [] }) });
      }, console,
    };
    sandbox.window = sandbox; sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(APP_JS_PATH, 'utf8'), sandbox, { filename: 'app.js' });
    await clock.flushMicrotasks();

    // Prefix-commit cancellation ('1' -> '' and '0.4') never posts invalid/default values
    const maxIn = doc.querySelector('[data-testid="agy-ac-cfg-max-auto"]');
    maxIn.value = '1'; maxIn.dispatchEvent(new FakeEvent('input'));
    maxIn.value = ''; maxIn.dispatchEvent(new FakeEvent('input'));
    maxIn.value = '0.4'; maxIn.dispatchEvent(new FakeEvent('input'));
    await clock.advanceAsync(400);
    assert.equal(posted.length, 0);

    // Serialized overlapping saves: POST #2 waits for POST #1, failure keeps Save failed
    const modeSel = doc.querySelector('[data-testid="agy-ac-cfg-mode"]');
    modeSel.value = 'confirm'; modeSel.dispatchEvent(new FakeEvent('change'));
    await clock.advanceAsync(360);
    assert.equal(pendingPosts.length, 1);
    assert.deepEqual(posted[0], { mode: 'confirm' });

    maxIn.value = '0'; maxIn.dispatchEvent(new FakeEvent('input'));
    await clock.advanceAsync(360);
    assert.equal(pendingPosts.length, 1, 'POST #2 must wait until POST #1 finishes');

    pendingPosts[0].resolve({ ok: true, status: 200, json: async () => ({ ok: true, config: { mode: 'confirm', maxAutoCompactions: 0 } }) });
    await clock.flushMicrotasks(12);
    assert.equal(pendingPosts.length, 2);
    assert.deepEqual(posted[1], { maxAutoCompactions: 0 });
    pendingPosts[1].resolve({ ok: false, status: 500, json: async () => ({ ok: false, error: 'boom' }) });
    await clock.flushMicrotasks(12);
    assert.equal(doc.querySelector('[data-testid="agy-ac-save-status"]').textContent, 'Save failed');
  });
});

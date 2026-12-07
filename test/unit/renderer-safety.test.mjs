import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initRendererRuntime } from '../../src/renderer/bridge-client.mjs';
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

function setupRuntime({
  cascadeId = 'conv-1',
  mode = 'pre-send-auto',
  usage = { usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000 },
  initialText = '',
  initialMedia = [],
  mediaReadError = false,
} = {}) {
  const clock = createFakeClock(1_000_000);
  const doc = new FakeDocument();
  const loc = { protocol: 'http:', hostname: '127.0.0.1', pathname: `/c/${cascadeId}`, hash: '' };
  const card = doc.createElement('div');
  card.className = 'surface-composer-card';
  const editor = doc.createElement('div');
  editor.setAttribute('data-lexical-editor', 'true');
  editor.setAttribute('contenteditable', 'true');
  const lexical = createFakeLexical({ enableContextScopeMention: true });
  if (initialText) lexical.setText(initialText);
  editor.__lexicalEditor = lexical;

  let mediaItems = [...initialMedia];
  let curReadError = mediaReadError;
  const submissions = [];
  const box = {
    getMediaAttachments() {
      if (curReadError) throw new Error('media-read-failed');
      return mediaItems;
    },
    setMediaAttachments(next) { mediaItems = [...next]; },
    submit() {
      submissions.push({ cascadeId: currentCid, text: lexical.getText(), media: [...mediaItems] });
    },
  };
  let currentCid = cascadeId;
  let reactFiberKey = '__reactFiber$test';
  editor[reactFiberKey] = { memoizedProps: { inputBoxRef: { current: box }, cascadeId } };

  editor.addEventListener('paste', ev => {
    const txt = ev.clipboardData?.getData('text/plain') || '';
    if (txt.includes('[/compact](slashCommand;compact)')) {
      const chip = doc.createElement('span');
      chip.setAttribute('data-lexical-decorator', 'true');
      chip.setAttribute('data-slash-command', 'compact');
      chip.textContent = '/compact';
      editor.appendChild(chip);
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
    meta: { buildHash: 'h-safety' },
    bridgeNonce: 'nonce-init',
    initialState: { sessions: { [cascadeId]: { cascadeId, ...usage, fsmState: 'IDLE' } }, outbox: [] },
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

  return {
    rt, clock, doc, loc, card, editor, lexical, box, bridgeCalls, submissions, cleanup,
    setMedia: next => { mediaItems = [...next]; },
    setMediaReadError: v => { curReadError = v; },
    switchTab: cid => {
      currentCid = cid;
      loc.pathname = `/c/${cid}`;
      editor[reactFiberKey].memoizedProps.cascadeId = cid;
    },
  };
}

describe('unit: renderer safety invariants (ack-before-clear, oversize pass-through, nonce, navGen)', () => {
  it('enforces ack-before-clear on preSendSubmit and confirmCompact (and preserves draft on reject/timeout)', async (t) => {
    const env = setupRuntime({
      mode: 'pre-send-auto',
      initialText: 'Keep me until ack',
      initialMedia: [{ id: 'img-1', mimeType: 'image/png' }],
    });
    t.after(env.cleanup);

    // 1) Intercept -> draft & media stay untouched until ack
    const ev1 = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(ev1);
    assert.equal(ev1.defaultPrevented, true);
    const req1 = env.bridgeCalls.at(-1);
    assert.equal(req1.type, 'preSendSubmit');
    assert.equal(env.lexical.getText(), 'Keep me until ack');
    assert.equal(env.box.getMediaAttachments().length, 1);

    // Rejected ack keeps draft & media intact
    env.rt.onBridgeAck(req1.requestId, { intercepted: false, reason: 'not-armed' });
    assert.equal(env.lexical.getText(), 'Keep me until ack');
    assert.equal(env.box.getMediaAttachments().length, 1);

    // Timeout (3000ms) keeps draft & media intact
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const req2 = env.bridgeCalls.at(-1);
    await env.clock.advanceAsync(3_100);
    assert.equal(env.lexical.getText(), 'Keep me until ack');
    assert.equal(env.box.getMediaAttachments().length, 1);
    void req2;

    // Confirmed ack clears text AND media (clearMedia: true)
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const req3 = env.bridgeCalls.at(-1);
    env.rt.onBridgeAck(req3.requestId, { intercepted: true, clientMessageId: 'wal-1' });
    assert.equal(env.lexical.getText(), '');
    assert.equal(env.box.getMediaAttachments().length, 0);

    // 2) confirmCompact ack-before-clear keeps confirm banner & draft until ok+clientMessageId ack
    env.rt.applyState({ config: { mode: 'confirm' } });
    env.lexical.setText('Confirm draft');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const subBtn = env.doc.querySelector('[data-testid="agy-ac-confirm-submit"]');
    assert.ok(subBtn);
    subBtn.click();
    const confReq = env.bridgeCalls.at(-1);
    assert.equal(confReq.action, 'confirmCompact');
    assert.equal(env.lexical.getText(), 'Confirm draft');
    assert.ok(env.doc.querySelector('[data-testid="agy-ac-confirm"]'));

    env.rt.onBridgeAck(confReq.requestId, { ok: true, clientMessageId: 'wal-2' });
    assert.equal(env.lexical.getText(), '');
    assert.equal(env.doc.querySelector('[data-testid="agy-ac-confirm"]'), null);
  });

  it('passes oversized (>16KB) and unreadable-media drafts through natively without truncation, and updates bridgeNonce', (t) => {
    const env = setupRuntime({ mode: 'pre-send-auto' });
    t.after(env.cleanup);

    // Oversized draft (> 16384 bytes) must NOT be intercepted or truncated
    const huge = 'X'.repeat(17_000);
    env.lexical.setText(huge);
    const evHuge = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(evHuge);
    assert.equal(evHuge.defaultPrevented, false, 'Oversized >16KB draft must pass through natively');
    assert.equal(env.bridgeCalls.some(c => c.type === 'preSendSubmit'), false);

    // Unreadable media error must pass through natively
    env.lexical.setText('Short draft with broken media');
    env.setMediaReadError(true);
    const evErr = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(evErr);
    assert.equal(evErr.defaultPrevented, false);
    env.setMediaReadError(false);

    // applyState updates bridgeNonce on reconnect without re-injecting
    env.rt.applyState({ bridgeNonce: 'rotated-nonce-999' });
    env.lexical.setText('Normal sized draft');
    const evOk = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(evOk);
    assert.equal(evOk.defaultPrevented, true);
    assert.equal(env.bridgeCalls.at(-1).nonce, 'rotated-nonce-999');
  });

  it('injectCompactViaCdp refuses occupied composer and re-verifies navGen/media before submit; restoreAndMaybeSubmit aborts on attachment drift', async (t) => {
    const env = setupRuntime({
      mode: 'idle-auto',
      initialText: 'User typed draft',
    });
    t.after(env.cleanup);

    // Occupied text -> refused without wiping draft
    const occText = await env.rt.execFallback({ type: 'compact', cascadeId: 'conv-1', settleMs: 10 });
    assert.equal(occText.ok, false);
    assert.equal(occText.reason, 'composer-occupied');
    assert.equal(env.lexical.getText(), 'User typed draft');

    // Occupied media -> refused without wiping
    env.lexical.clear();
    env.setMedia([{ id: 'img-a' }]);
    const occMedia = await env.rt.execFallback({ type: 'compact', cascadeId: 'conv-1', settleMs: 10 });
    assert.equal(occMedia.ok, false);
    assert.equal(occMedia.reason, 'composer-occupied');
    env.setMedia([]);

    // Mid-paste tab switch changes navGen/cascadeId -> aborts BEFORE submit()
    const pNav = env.rt.execFallback({ type: 'compact', cascadeId: 'conv-1', settleMs: 30 });
    await env.clock.advanceAsync(10);
    env.switchTab('conv-2');
    await env.clock.advanceAsync(25);
    const resNav = await pNav;
    assert.equal(resNav.ok, false);
    assert.equal(resNav.reason, 'pre-submit-changed');
    assert.equal(env.submissions.length, 0);

    // restoreAndMaybeSubmit aborts if attachment list mutates mid-debounce
    env.switchTab('conv-1');
    env.lexical.clear();
    const pAtt = env.rt.execFallback({
      type: 'restoreAndSubmit',
      cascadeId: 'conv-1',
      snapshot: { text: 'Restore with img', media: { supported: true, items: [{ id: 'img-1' }] } },
      autoSubmit: true,
      debounceMs: 180,
    });
    await env.clock.advanceAsync(90);
    env.setMedia([{ id: 'img-1' }, { id: 'img-2' }]);
    await env.clock.advanceAsync(100);
    const resAtt = await pAtt;
    assert.equal(resAtt.ok, false);
    assert.equal(resAtt.reason, 'pre-submit-changed');
    assert.equal(env.submissions.length, 0);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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

let r3Seq = 0;

function makeComposerEnv({
  cascadeId = 'conv-r3',
  mode = 'pre-send-auto',
  fsmState = 'IDLE',
  initialText = '',
  initialMedia = [],
} = {}) {
  const clock = createFakeClock(6_000_000);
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
  const submissions = [];
  const box = {
    getMediaAttachments: () => mediaItems,
    setMediaAttachments: next => { mediaItems = [...next]; },
    submit: () => submissions.push({ cascadeId, route: loc.pathname, text: lexical.getText(), media: [...mediaItems] }),
  };
  editor.__reactFiber$r3 = { memoizedProps: { inputBoxRef: { current: box }, cascadeId } };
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
    meta: { buildHash: `bh-r3-${++r3Seq}` },
    bridgeNonce: 'nonce-r3',
    initialState: {
      sessions: { [cascadeId]: { cascadeId, usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000, fsmState } },
      outbox: [],
    },
    document: doc,
    window: { addEventListener() {}, removeEventListener() {}, KeyboardEvent: FakeKeyboardEvent, ClipboardEvent: FakeClipboardEvent, DataTransfer: FakeDataTransfer },
    navigator: { language: 'en-US', clipboard: { writeText: async () => {} } },
    location: loc,
    MutationObserverCtor: FakeMutationObserver,
    sleep: () => Promise.resolve(),
  });

  const cleanup = () => {
    rt.dispose();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    delete globalThis.__agyAutoCompactBridge;
  };

  return { rt, clock, doc, loc, editor, lexical, box, bridgeCalls, submissions, cleanup, setMedia: m => { mediaItems = [...m]; } };
}

describe('unit: Round 3 renderer mention hardening, WAL overwrite, failOpen, dedup, and bp leak fix', () => {
  it('rejects bare data-lexical-decorator without compact attrs, hand-typed slash overwrite, and untrimmed expectedWalText drift', async (t) => {
    const doc = new FakeDocument();
    const card = doc.createElement('div');
    card.className = 'surface-composer-card';
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    const lexical = createFakeLexical({ enableContextScopeMention: false });
    lexical._nodes.delete('beautifulMention');
    lexical._nodes.delete('contextScopeItemMention');
    editor.__lexicalEditor = lexical;
    const box = { getMediaAttachments: () => [], setMediaAttachments: () => {}, submit: () => {} };
    editor.__reactFiber$t = { memoizedProps: { inputBoxRef: { current: box }, cascadeId: 'conv-1' } };
    card.appendChild(editor);
    doc.body.appendChild(card);

    // Bare data-lexical-decorator="true" with "/compact" text (no slash/mention attr) must return false
    const bareDeco = doc.createElement('span');
    bareDeco.setAttribute('data-lexical-decorator', 'true');
    bareDeco.textContent = '/compact';
    editor.appendChild(bareDeco);
    lexical.setText('/compact');
    assert.equal(hasVerifiedCompactMention(editor), false);

    // restoreDraft must NOT overwrite plain /compact without a verified compact mention
    const rPlain = restoreDraft(editor, box, { text: 'Restored draft', media: { supported: true, items: [] } });
    assert.equal(rPlain.ok, false);
    assert.equal(rPlain.reason, 'occupied');

    // Adding explicit mention attr passes hasVerifiedCompactMention and allows restoreDraft overwrite
    bareDeco.setAttribute('data-slash-command', 'compact');
    assert.equal(hasVerifiedCompactMention(editor), true);
    assert.equal(restoreDraft(editor, box, { text: 'Restored cleanly', media: { supported: true, items: [] } }).ok, true);

    // injectCompactViaCdp refuses hand-typed slash command & untrimmed whitespace drift, supports expectedWalSnapshot w/ media
    const env = makeComposerEnv({ mode: 'idle-auto' });
    t.after(env.cleanup);

    env.lexical.setText('/compact');
    const slashRefused = await env.rt.execFallback({ type: 'compact', cascadeId: 'conv-r3', expectedWalText: '/compact' });
    assert.equal(slashRefused.ok, false);
    assert.equal(slashRefused.reason, 'composer-occupied');

    env.lexical.setText('Exact WAL ');
    const wsRefused = await env.rt.execFallback({ type: 'compact', cascadeId: 'conv-r3', expectedWalText: 'Exact WAL' });
    assert.equal(wsRefused.ok, false);
    assert.equal(wsRefused.reason, 'composer-occupied');

    // Mention-bearing editor must fail expectedWalText check even if text matches exactly
    env.lexical.setEditorState(env.lexical.parseEditorState({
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
    const mentionRefused = await env.rt.execFallback({ type: 'compact', cascadeId: 'conv-r3', expectedWalText: '@a.mjs' });
    assert.equal(mentionRefused.ok, false);
    assert.equal(mentionRefused.reason, 'composer-occupied');

    env.lexical.setText('With photo');
    env.setMedia([{ id: 'img-wal', mimeType: 'image/png' }]);
    const snapOk = await env.rt.execFallback({
      type: 'compact',
      cascadeId: 'conv-r3',
      expectedWalSnapshot: { text: 'With photo', items: [{ text: 'With photo' }], media: { supported: true, items: [{ id: 'img-wal', mimeType: 'image/png' }] } },
    });
    assert.equal(snapOk.ok, true);
    assert.equal(env.submissions.length, 1);
  });

  it('treats SETTLING as busy (with !canFit first), avoids bp leak across submits, and deduplicates in-flight preSendSubmit', async (t) => {
    const env = makeComposerEnv({ mode: 'pre-send-auto', fsmState: 'SETTLING' });
    t.after(env.cleanup);

    // Oversized >16KB passes natively even during SETTLING
    env.lexical.setText('O'.repeat(17_000));
    const evHuge = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(evHuge);
    assert.equal(evHuge.defaultPrevented, false);

    // Normal draft during SETTLING is intercepted with busy toast
    env.lexical.setText('Wait while settling');
    const evBusy = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(evBusy);
    assert.equal(evBusy.defaultPrevented, true);
    assert.equal(env.bridgeCalls.some(m => m.type === 'preSendSubmit'), false);

    // Back to IDLE: duplicate identical Enter presses while first preSendSubmit ack is pending drop 2nd call
    env.rt.applyState({
      sessions: { 'conv-r3': { cascadeId: 'conv-r3', usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000, fsmState: 'IDLE' } },
    });
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const sentSubs = env.bridgeCalls.filter(m => m.type === 'preSendSubmit');
    assert.equal(sentSubs.length, 1);
    const stableCid = sentSubs[0].snapshot.clientMessageId;
    assert.ok(stableCid);

    // After timeout, retrying identical draft reuses the SAME clientMessageId (and confirm reuses it if switched)
    await env.clock.advanceAsync(15_100);
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const retrySub = env.bridgeCalls.filter(m => m.type === 'preSendSubmit').at(-1);
    assert.equal(retrySub.snapshot.clientMessageId, stableCid);
    assert.equal(env.rt.onBridgeAck(sentSubs[0].requestId, { intercepted: true, clientMessageId: stableCid }), false);
    assert.equal(env.rt.onBridgeAck(retrySub.requestId, { intercepted: true, clientMessageId: stableCid }), true);
    assert.equal(env.lexical.getText(), '');

    // bypassOnce submits synchronously without leaving leaky bp Set for the next message
    env.rt.applyState({ config: { mode: 'confirm' } });
    env.lexical.setText('Bypass this once');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const bypassBtn = env.doc.querySelector('[data-testid="agy-ac-confirm-bypass"]');
    assert.ok(bypassBtn);
    bypassBtn.click();
    assert.equal(env.submissions.length, 1);
    assert.equal(env.submissions[0].text, 'Bypass this once');

    env.lexical.setText('Next message must intercept');
    const evNext = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    env.editor.dispatchEvent(evNext);
    assert.equal(evNext.defaultPrevented, true, 'bypassOnce must NOT leak into subsequent submits');
  });

  it('onBridgeAck returns boolean and honors failOpen only when route, navGen, and snapshot remain unchanged', async (t) => {
    const env = makeComposerEnv({ mode: 'pre-send-auto', initialText: 'Safe failOpen draft' });
    t.after(env.cleanup);

    // 1) Non-matching navGen / edited draft on failOpen must refuse submit and return false
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqDrifted = env.bridgeCalls.filter(m => m.type === 'preSendSubmit').at(-1);
    env.lexical.setText('Edited after intercept');
    assert.equal(env.rt.onBridgeAck(reqDrifted.requestId, { intercepted: false, failOpen: true }), false);
    assert.equal(env.submissions.length, 0);

    // 1b) NavGen A -> B -> A transition must refuse clearing editor and return false from onBridgeAck
    env.rt.applyState({
      sessions: {
        'conv-r3': { cascadeId: 'conv-r3', usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000, fsmState: 'IDLE' },
        'conv-b': { cascadeId: 'conv-b', usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000, fsmState: 'IDLE' },
      },
    });
    env.lexical.setText('Keep across A-B-A switch');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqAba = env.bridgeCalls.filter(m => m.type === 'preSendSubmit').at(-1);
    env.loc.pathname = '/c/conv-b';
    env.editor.__reactFiber$r3.memoizedProps.cascadeId = 'conv-b';
    env.rt.getState(); // bumps navGen on conv-b
    env.loc.pathname = '/c/conv-r3';
    env.editor.__reactFiber$r3.memoizedProps.cascadeId = 'conv-r3';
    assert.equal(env.rt.onBridgeAck(reqAba.requestId, { intercepted: true, clientMessageId: 'wal-aba' }), false);
    assert.equal(env.lexical.getText(), 'Keep across A-B-A switch');

    // 2) Typing cleared pending id -> clean retry with failOpen: true submits synchronously and returns true
    env.editor.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    env.lexical.setText('Unmodified failOpen draft');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqClean = env.bridgeCalls.filter(m => m.type === 'preSendSubmit').at(-1);
    assert.equal(env.rt.onBridgeAck(reqClean.requestId, { intercepted: false, failOpen: true }), true);
    assert.equal(env.submissions.length, 1);
    assert.equal(env.submissions[0].text, 'Unmodified failOpen draft');

    // 3) Rejected without failOpen returns false and does not submit or wipe composer
    env.lexical.setText('Keep on reject');
    env.editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqReject = env.bridgeCalls.filter(m => m.type === 'preSendSubmit').at(-1);
    assert.equal(env.rt.onBridgeAck(reqReject.requestId, { intercepted: false, reason: 'not-armed' }), false);
    assert.equal(env.submissions.length, 1);
    assert.equal(env.lexical.getText(), 'Keep on reject');

    // Also confirm getNavGen() increments on route/tab navigation
    const adapter = createComposerAdapter({ document: env.doc, window: { addEventListener() {}, removeEventListener() {} }, location: env.loc });
    adapter.attach();
    const g0 = adapter.getNavGen();
    env.loc.pathname = '/c/conv-other';
    adapter.getComposerMeta(env.editor, env.doc.querySelector('.surface-composer-card'));
    assert.ok(adapter.getNavGen() > g0);
    adapter.detach();
  });
});

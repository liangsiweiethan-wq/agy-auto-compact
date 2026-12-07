import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveForkAncestors } from '../../src/hook/workspace-context.mjs';
import { initRendererRuntime } from '../../src/renderer/bridge-client.mjs';
import { buildRendererBundle, pickRendererConfig } from '../../src/renderer/bundle.mjs';
import {
  createComposerAdapter,
  restoreDraft,
} from '../../src/renderer/composer-adapter.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import {
  FakeClipboardEvent,
  FakeDataTransfer,
  FakeDocument,
  FakeKeyboardEvent,
  FakeMutationObserver,
} from '../helpers/fake-dom.mjs';
import { createFakeLexical } from '../helpers/fake-lexical.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJsonl(filePath, rows) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('unit: Round 4 renderer bundle pruning, restoreDraft verification, navigation/ack guards, and fork truncation', () => {
  it('pickRendererConfig strips sensitive/sidecar keys and buildRendererBundle strips WAL lexicalJSON under 35840B', () => {
    const picked = pickRendererConfig({
      mode: 'confirm',
      percentThreshold: 70,
      reanchorNote: 'SECRET_REANCHOR_NOTE',
      reanchorFile: 'secret/note.md',
      notifications: { enabled: true },
      persistOutboxWal: true,
      transportMode: 'cdp',
    });
    assert.deepEqual(picked, { mode: 'confirm', percentThreshold: 70 });

    const emptyBundle = buildRendererBundle({ config: {}, bridgeNonce: 'n-empty' });
    assert.ok(Buffer.byteLength(emptyBundle.code, 'utf8') <= 35_840);

    const outboxInput = [{
      clientMessageId: 'wal-b-1',
      originCascadeId: 'conv-b1',
      text: 'Hold draft',
      lexicalJSON: { root: { children: [{ text: 'HUGE_LEXICAL_MARKER_ONLY_IN_SIDEBAR '.repeat(120) }] } },
    }];
    const oneSession = buildRendererBundle({
      config: { mode: 'pre-send-auto', reanchorNote: 'DO_NOT_SERIALIZE_ME' },
      bridgeNonce: 'n-1s',
      stateSnapshot: {
        sessions: { 'conv-b1': { cascadeId: 'conv-b1', usedPercent: 72, usedTokens: 360_000, maxTokens: 500_000 } },
        outbox: outboxInput,
      },
    });
    assert.equal(oneSession.code.includes('DO_NOT_SERIALIZE_ME'), false);
    assert.equal(oneSession.code.includes('HUGE_LEXICAL_MARKER_ONLY_IN_SIDEBAR'), false);
    assert.ok(outboxInput[0].lexicalJSON, 'must NOT mutate caller outbox object');
    assert.ok(Buffer.byteLength(oneSession.code, 'utf8') <= 35_840);
  });

  it('restoreDraft enforces rich-restore-failed, media-restore-mismatch, restore-mismatch, and restoredVerified: true', async () => {
    const doc = new FakeDocument();
    const card = doc.createElement('div');
    card.className = 'surface-composer-card';
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    const lexical = createFakeLexical({ enableContextScopeMention: true });
    editor.__lexicalEditor = lexical;
    let media = [];
    let corruptSetMedia = false;
    const box = {
      getMediaAttachments: () => media,
      setMediaAttachments: next => { media = corruptSetMedia ? [] : [...next]; },
      submit: () => {},
    };
    editor.__reactFiber$r4 = { memoizedProps: { inputBoxRef: { current: box }, cascadeId: 'conv-rd' } };
    card.appendChild(editor);
    doc.body.appendChild(card);

    // 1) Rich mention snapshot whose Lexical JSON fails -> refuses plain-text fallback with rich-restore-failed
    const badLexEditor = {
      __lexicalEditor: {
        parseEditorState: () => { throw new Error('bad-lexical'); },
        update: fn => fn(),
      },
      textContent: '',
    };
    const richFail = restoreDraft(badLexEditor, box, {
      text: 'See @a.mjs',
      hasMentions: true,
      items: [{ item: { file: { uri: 'file:///a.mjs' } } }],
      lexicalJSON: '{"root":{}}',
      media: { supported: true, items: [] },
    });
    assert.deepEqual(richFail, { ok: false, reason: 'rich-restore-failed' });

    // 2) Media read-back mismatch after setMediaAttachments -> media-restore-mismatch
    corruptSetMedia = true;
    const mediaMismatch = restoreDraft(editor, box, {
      text: 'Draft with media',
      media: { supported: true, items: [{ id: 'img-1', mimeType: 'image/png' }] },
    });
    assert.deepEqual(mediaMismatch, { ok: false, reason: 'media-restore-mismatch' });
    corruptSetMedia = false;

    // 3) Final read-back mismatch if editor ignores text change -> restore-mismatch
    const readOnlyEditor = { textContent: 'unchanged' };
    Object.defineProperty(readOnlyEditor, 'textContent', { get: () => 'stale-text', set: () => {} });
    const textMismatch = restoreDraft(readOnlyEditor, box, { text: 'Expected text', media: { supported: true, items: [] } });
    assert.deepEqual(textMismatch, { ok: false, reason: 'restore-mismatch' });

    // 4) Valid restoreDraft + restoreAndMaybeSubmit(autoSubmit:false) return ok: true, restoredVerified: true
    lexical.clear();
    media = [];
    const okDirect = restoreDraft(editor, box, {
      text: 'Verified draft',
      media: { supported: true, items: [{ id: 'img-ok', mimeType: 'image/png' }] },
    });
    assert.deepEqual(okDirect, { ok: true, restoredVerified: true });

    lexical.clear();
    media = [];
    const adapter = createComposerAdapter({ document: doc, location: { pathname: '/c/conv-rd' } });
    const okRst = await adapter.restoreAndMaybeSubmit('conv-rd', { text: 'Adapter verified', media: { supported: true, items: [] } }, { autoSubmit: false });
    assert.deepEqual(okRst, { ok: true, submitted: false, restoredVerified: true });
  });

  it('fences win.navigation navigate + box replacement, rejects >14.5s acks, and syncs reload sessionState', (t) => {
    const clock = createFakeClock(1_000_000);
    const origNow = Date.now;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    Date.now = () => clock.now();
    globalThis.setTimeout = clock.setTimeout;
    globalThis.clearTimeout = clock.clearTimeout;
    globalThis.KeyboardEvent = FakeKeyboardEvent;
    globalThis.ClipboardEvent = FakeClipboardEvent;
    globalThis.DataTransfer = FakeDataTransfer;

    const doc = new FakeDocument();
    const card = doc.createElement('div');
    card.className = 'surface-composer-card';
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    const lexical = createFakeLexical({ enableContextScopeMention: true });
    lexical.setText('Hold ack');
    editor.__lexicalEditor = lexical;
    const boxA = { getMediaAttachments: () => [], setMediaAttachments: () => {}, submit: () => {} };
    const boxB = { getMediaAttachments: () => [], setMediaAttachments: () => {}, submit: () => {} };
    editor.__reactFiber$nav = { memoizedProps: { inputBoxRef: { current: boxA }, cascadeId: 'conv-n1' } };
    card.appendChild(editor);
    doc.body.appendChild(card);

    const navListeners = [];
    const win = {
      addEventListener() {},
      removeEventListener() {},
      navigation: {
        addEventListener: (ev, fn) => { if (ev === 'navigate') navListeners.push(fn); },
        removeEventListener: (ev, fn) => {
          const i = navListeners.indexOf(fn);
          if (i !== -1) navListeners.splice(i, 1);
        },
      },
      KeyboardEvent: FakeKeyboardEvent,
    };
    const bridgeCalls = [];
    globalThis.__agyAutoCompactBridge = raw => bridgeCalls.push(JSON.parse(raw));

    const rt = initRendererRuntime({
      config: { mode: 'pre-send-auto', percentThreshold: 60 },
      meta: { buildHash: 'bh-r4-nav' },
      bridgeNonce: 'n-r4',
      initialState: { sessions: { 'conv-n1': { cascadeId: 'conv-n1', usedPercent: 76, usedTokens: 380_000, maxTokens: 500_000, fsmState: 'IDLE' } } },
      document: doc,
      window: win,
      navigator: { language: 'en-US' },
      location: { protocol: 'http:', hostname: '127.0.0.1', pathname: '/c/conv-n1', hash: '' },
      MutationObserverCtor: FakeMutationObserver,
      sleep: () => Promise.resolve(),
    });
    t.after(() => {
      rt.dispose();
      Date.now = origNow;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      delete globalThis.__agyAutoCompactBridge;
    });

    // 1) Navigation event listener bumps navGen synchronously even on same route path
    assert.equal(navListeners.length, 1);
    editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqNav = bridgeCalls.at(-1);
    navListeners[0]();
    assert.equal(rt.onBridgeAck(reqNav.requestId, { intercepted: true, clientMessageId: 'w-nav' }), false);
    assert.equal(lexical.getText(), 'Hold ack');

    // 2) Box instance replacement blocks clearing on ack
    lexical.setText('Hold box');
    editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqBox = bridgeCalls.at(-1);
    editor.__reactFiber$nav.memoizedProps.inputBoxRef.current = boxB;
    assert.equal(rt.onBridgeAck(reqBox.requestId, { intercepted: true, clientMessageId: 'w-box' }), false);
    assert.equal(lexical.getText(), 'Hold box');

    // 3) Hard 14_500ms ack age rejection even without timer expiry callback
    clock.advanceBy(14_600);
    editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqExp = bridgeCalls.at(-1);
    clock.advanceBy(14_600);
    assert.equal(rt.onBridgeAck(reqExp.requestId, { intercepted: true, clientMessageId: 'w-exp' }), false);

    // 4) Non-failOpen preSendSubmit reject carrying sessionState & mode syncs runtime immediately
    lexical.setText('Sync reload race');
    editor.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' }));
    const reqSync = bridgeCalls.at(-1);
    assert.equal(rt.onBridgeAck(reqSync.requestId, {
      intercepted: false,
      reason: 'not-armed',
      mode: 'confirm',
      sessionState: { cascadeId: 'conv-n1', fsmState: 'GRACE_WAIT', graceRemainingMs: 12_000, usedPercent: 76 },
    }), false);
    assert.equal(rt.config.mode, 'confirm');
    assert.equal(rt.getState().session.fsmState, 'GRACE_WAIT');
  });

  it('resolveForkAncestors enforces workspace/timestamp proof on root_conversation_id and skips truncated heuristics', (t) => {
    const tmp = makeTempDir('ac-hook-r4-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const brainDir = join(tmp, 'brain');
    const rootPath = join(brainDir, 'cid-root', '.system_generated', 'logs', 'transcript_full.jsonl');
    const looseChild = join(brainDir, 'cid-loose', '.system_generated', 'logs', 'transcript.jsonl');
    const provenChild = join(brainDir, 'cid-proven', '.system_generated', 'logs', 'transcript.jsonl');

    // Stale root >300s ago with different workspace must NOT attach via loose root_conversation_id alone
    writeJsonl(rootPath, [
      { step_index: 1, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00.000Z', workspace_uris: ['file:///ws/root'], content: 'root' },
      { step_index: 19, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:01:00.000Z' },
    ]);
    writeJsonl(looseChild, [
      { step_index: 20, type: 'USER_INPUT', created_at: '2026-01-01T02:00:00.000Z', root_conversation_id: 'cid-root', workspace_uris: ['file:///ws/other'], content: 'child' },
    ]);
    assert.deepEqual(resolveForkAncestors(looseChild, null), []);

    // Overlapping workspace proves root_conversation_id link cleanly
    writeJsonl(provenChild, [
      { step_index: 20, type: 'USER_INPUT', created_at: '2026-01-01T02:00:00.000Z', root_conversation_id: 'cid-root', workspace_uris: ['file:///ws/root'], content: 'child' },
    ]);
    const okRoot = resolveForkAncestors(provenChild, null);
    assert.equal(okRoot.length, 1);
    assert.equal(okRoot[0].cid, 'cid-root');

    // Deadline truncation forces heuristic resolver to return [] instead of partial match
    const heurParent = join(brainDir, 'cid-hparent', '.system_generated', 'logs', 'transcript_full.jsonl');
    const heurChild = join(brainDir, 'cid-hchild', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(heurParent, [{ step_index: 1, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00.000Z', workspace_uris: ['file:///ws/h'], content: 'hp' }, { step_index: 9, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:30.000Z' }]);
    writeJsonl(heurChild, [{ step_index: 10, type: 'USER_INPUT', created_at: '2026-01-01T00:00:45.000Z', workspace_uris: ['file:///ws/h'], content: 'hc' }]);

    const origNow = Date.now;
    let calls = 0;
    Date.now = () => {
      calls += 1;
      return calls === 1 ? 1_000_000 : 1_000_000 + 5_000;
    };
    try {
      assert.deepEqual(resolveForkAncestors(heurChild, null), []);
    } finally {
      Date.now = origNow;
    }
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { buildProbeExpression, buildRendererBundle } from '../../src/renderer/bundle.mjs';
import { isSlashCommandText, isUltraShortConfirmation } from '../../src/renderer/composer-adapter.mjs';
import { startAuxServer } from '../../src/ui/aux-server.mjs';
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

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createVmEnv({
  cascadeId = 'conv-1',
  mode = 'pre-send-auto',
  usage = { usedPercent: 72, usedTokens: 360_000, maxTokens: 500_000 },
  enableLexicalFallback = true,
  simulateDecoratorPaste = true,
} = {}) {
  const clock = createFakeClock(1_000_000);
  const doc = new FakeDocument();
  const loc = { protocol: 'http:', hostname: '127.0.0.1', pathname: `/c/${cascadeId}`, hash: '' };
  const card = doc.createElement('div');
  card.className = 'surface-composer-card';
  const editor = doc.createElement('div');
  editor.setAttribute('data-lexical-editor', 'true');
  editor.setAttribute('contenteditable', 'true');
  const lexical = createFakeLexical({ enableContextScopeMention: enableLexicalFallback });
  if (!enableLexicalFallback) {
    lexical._nodes.delete('beautifulMention');
    lexical._nodes.delete('contextScopeItemMention');
  }
  editor.__lexicalEditor = lexical;
  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('data-testid', 'send-button');
  const submissions = [];
  sendBtn.addEventListener('click', () => {
    submissions.push({
      text: lexical.getText(),
      hasDecorator: Boolean(editor.querySelector('[data-lexical-decorator="true"]')),
    });
  });

  if (simulateDecoratorPaste) {
    editor.addEventListener('paste', ev => {
      const txt = ev.clipboardData?.getData('text/plain') || '';
      if (txt.includes('[/compact](slashCommand;compact)')) {
        const chip = doc.createElement('span');
        chip.setAttribute('data-lexical-decorator', 'true');
        chip.setAttribute('data-slash-command', 'compact');
        chip.textContent = '/compact';
        editor.appendChild(chip);
        const focusPart = txt.replace('[/compact](slashCommand;compact)', '').trim();
        lexical.setText('/compact' + (focusPart ? ' ' + focusPart : ''));
      }
    });
  } else {
    // Broken paste: leaks plain text without decorator chip or mention node
    editor.addEventListener('paste', ev => {
      const txt = ev.clipboardData?.getData('text/plain') || '';
      lexical.setText(txt);
    });
  }

  card.append(editor, sendBtn);
  doc.body.appendChild(card);

  const bridgeCalls = [];
  const bundle = buildRendererBundle({
    config: { mode, percentThreshold: 60, tokenThreshold: 240_000 },
    bridgeNonce: 'nonce-123',
    stateSnapshot: { sessions: { [cascadeId]: { cascadeId, ...usage, fsmState: 'IDLE' } }, outbox: [] },
  });

  const intervalIds = [];
  const sandbox = {
    document: doc,
    location: loc,
    navigator: { language: 'en-US', clipboard: { writeText: async () => {} } },
    MutationObserver: FakeMutationObserver,
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    ClipboardEvent: FakeClipboardEvent,
    DataTransfer: FakeDataTransfer,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: (fn, ms) => {
      const id = clock.setInterval(fn, ms);
      intervalIds.push({ id, ms });
      return id;
    },
    clearInterval: clock.clearInterval,
    Date: { now: () => clock.now() },
    __agyNativeAdapter: { composerCascadeId: () => cascadeId },
    __agyAutoCompactBridge: raw => bridgeCalls.push(JSON.parse(raw)),
    console,
    TextEncoder,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundle.code, sandbox, { filename: 'renderer-bundle.vm.js' });

  return { sandbox, doc, card, editor, lexical, sendBtn, submissions, bridgeCalls, clock, intervalIds, bundle };
}

describe('unit: renderer bundle & aux-server', () => {
  it('bundle builds valid <=35KB JS parseable in node:vm with path-safe slash regex & short-word bypass', () => {
    const { bundle, sandbox, editor, lexical, bridgeCalls, intervalIds, doc } = createVmEnv({
      mode: 'pre-send-auto',
      usage: { usedPercent: 72, usedTokens: 360_000, maxTokens: 500_000 },
    });
    assert.ok(Buffer.byteLength(bundle.code, 'utf8') <= 35 * 1024, 'bundle must be <= 35 KB');
    assert.ok(sandbox.__agyAutoCompact);
    assert.equal(bundle.buildHash, sandbox.__agyAutoCompact.buildHash);

    // Zero idle 500ms polling timers mounted (MutationObserver used instead)
    assert.equal(intervalIds.some(x => x.ms <= 1000), false, 'must NOT mount 500ms idle poll interval');
    assert.equal(doc.querySelector('[data-testid="agy-ac-usage"]').textContent, '72% · 360k/500k');

    // Path regex: OS user home path (built dynamically) is NOT a slash command; /compact IS
    const userLikePath = ['', 'Users', 'foo', 'bar'].join('/');
    assert.equal(isSlashCommandText(userLikePath), false);
    assert.equal(isSlashCommandText('/etc/hosts'), false);
    assert.equal(isSlashCommandText('/compact'), true);
    assert.equal(isSlashCommandText('/compact keep path'), true);
    assert.equal(isSlashCommandText('[/compact](slashCommand;compact)'), true);

    // Path prompt is intercepted in pre-send-auto, whereas ultra-short 'ok' / '继续' bypass when <85%
    lexical.setText(userLikePath);
    const evPath = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    editor.dispatchEvent(evPath);
    assert.equal(evPath.defaultPrevented, true);
    assert.equal(bridgeCalls.some(m => m.type === 'preSendSubmit'), true);

    assert.equal(isUltraShortConfirmation('ok'), true);
    assert.equal(isUltraShortConfirmation('继续'), true);
    assert.equal(isUltraShortConfirmation('ok', { hasMediaOrMentions: true }), false);

    lexical.setText('继续');
    const evShort = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    editor.dispatchEvent(evShort);
    assert.equal(evShort.defaultPrevented, false, 'ultra-short confirmation word bypasses <85%');

    // At >=85% critical usage, short confirmation word IS intercepted
    sandbox.__agyAutoCompact.applyState({
      sessions: { 'conv-1': { cascadeId: 'conv-1', usedPercent: 88, usedTokens: 440_000, maxTokens: 500_000, fsmState: 'IDLE' } },
    });
    lexical.setText('ok');
    const evCritical = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter' });
    editor.dispatchEvent(evCritical);
    assert.equal(evCritical.defaultPrevented, true);

    const probe = vm.runInNewContext(buildProbeExpression(), {
      document: doc,
      location: { pathname: '/c/conv-1' },
      __agyNativeAdapter: { composerCascadeId: () => 'conv-1' },
    });
    assert.equal(probe.installed, false);
    assert.equal(probe.health.hasCard, true);
    sandbox.__agyAutoCompact.dispose();
  });

  it('verifies ClipboardEvent paste [data-lexical-decorator="true"], rolls back on leak, and mounts via MutationObserver', async () => {
    // 1) Successful decorator paste
    const okEnv = createVmEnv({ simulateDecoratorPaste: true, enableLexicalFallback: false });
    const pastePromise = okEnv.sandbox.__agyAutoCompact.execFallback({
      type: 'compact',
      cascadeId: 'conv-1',
      focusPrompt: 'keep symbols',
      settleMs: 30,
    });
    await okEnv.clock.advanceAsync(35);
    const okRes = await pastePromise;
    assert.equal(okRes.ok, true);
    assert.equal(okRes.method, 'clipboard-paste');
    assert.equal(okEnv.submissions.length, 1);
    assert.equal(okEnv.submissions[0].hasDecorator, true);
    okEnv.sandbox.__agyAutoCompact.dispose();

    // 2) Broken plain-text paste without decorator or Lexical fallback -> rolls back cleanly
    const leakEnv = createVmEnv({ simulateDecoratorPaste: false, enableLexicalFallback: false });
    const leakPromise = leakEnv.sandbox.__agyAutoCompact.execFallback({
      type: 'compact',
      cascadeId: 'conv-1',
      focusPrompt: 'never leak',
      settleMs: 30,
    });
    await leakEnv.clock.advanceAsync(35);
    const leakRes = await leakPromise;
    assert.equal(leakRes.ok, false);
    assert.equal(leakRes.reason, 'compact-mention-unverified');
    assert.equal(leakEnv.submissions.length, 0);
    assert.equal(leakEnv.lexical.getText(), '', 'Must clear leaked plain-text /compact on rollback');

    // 3) MutationObserver mounts pill automatically when composer card is replaced in DOM
    leakEnv.card.remove();
    leakEnv.doc.querySelector('[data-testid="agy-ac-pill"]')?.remove();
    await leakEnv.clock.advanceAsync(50);
    assert.equal(Boolean(leakEnv.doc.querySelector('[data-testid="agy-ac-pill"]')), false);
    const newCard = leakEnv.doc.createElement('div');
    newCard.className = 'surface-composer-card';
    const newEd = leakEnv.doc.createElement('div');
    newEd.setAttribute('data-lexical-editor', 'true');
    newCard.appendChild(newEd);
    leakEnv.doc.body.appendChild(newCard);
    await leakEnv.clock.advanceAsync(50);
    assert.equal(Boolean(leakEnv.doc.querySelector('[data-testid="agy-ac-pill"]')), true);

    // Own [data-agy-ac-root="1"] DOM mutations do NOT trigger re-mount loop, and COMPACTING disables Compact button
    let renderReads = 0;
    const origApply = leakEnv.sandbox.__agyAutoCompact.applyState;
    const pillEl = leakEnv.doc.querySelector('[data-testid="agy-ac-pill"]');
    const ownChild = leakEnv.doc.createElement('span');
    ownChild.textContent = 'probe';
    pillEl.appendChild(ownChild);
    // If MutationObserver had scheduled a re-render, render() would wipe ownChild within 40ms
    await leakEnv.clock.advanceAsync(60);
    assert.equal(ownChild.parentNode, pillEl, 'MutationObserver must ignore own [data-agy-ac-root] mutations');

    origApply({
      sessions: { 'conv-1': { cascadeId: 'conv-1', usedPercent: 75, usedTokens: 375_000, maxTokens: 500_000, fsmState: 'COMPACTING' } },
    });
    const compactBtn = leakEnv.doc.querySelector('[data-testid="agy-ac-compact-now-btn"]');
    assert.equal(compactBtn.disabled, true);
    void renderReads;
    leakEnv.sandbox.__agyAutoCompact.dispose();
  });

  it('aux-server enforces timingSafeEqual token auth and serves static + /api/* routes', async (t) => {
    const appData = makeTempDir('ac-aux-');
    t.after(() => rmSync(appData, { recursive: true, force: true }));
    const preloadDir = join(appData, 'lib', 'node_modules', 'sidecar_sdk');
    mkdirSync(preloadDir, { recursive: true });
    writeFileSync(join(preloadDir, 'preload.js'), 'globalThis.__sidecarPreloadLoaded = true;\n', 'utf8');

    const actions = [];
    let currentCfg = { mode: 'idle-auto', percentThreshold: 60 };
    const srv = await startAuxServer({
      port: 0,
      token: 'secret-aux-tok',
      env: { ANTIGRAVITY_APP_DATA_DIR: appData },
      getState: () => ({ config: currentCfg, sessions: { 'cid-1': { usageText: '24.3% · 124k/512k' } } }),
      onUpdateConfig: patch => {
        currentCfg = { ...currentCfg, ...patch };
        return { ok: true, config: currentCfg };
      },
      onAction: body => {
        actions.push(body);
        return { ok: true, action: body.action };
      },
      onDoctor: () => ({ ok: true, checks: [{ id: 'node', ok: true }] }),
    });
    t.after(() => srv.close());

    const base = `http://127.0.0.1:${srv.port}`;

    // Static routes & preload.js work without API token
    const preloadRes = await fetch(`${base}/preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.ok((await preloadRes.text()).includes('__sidecarPreloadLoaded'));
    assert.equal((await fetch(`${base}/`)).status, 200);

    // 401 when missing or wrong token (including OPTIONS /api/*)
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { method: 'OPTIONS' })).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-sidecar-token': 'wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/api/state?token=wrong`)).status, 401);
    assert.equal((await fetch(`${base}/api/state`, { method: 'OPTIONS', headers: { 'x-sidecar-token': 'secret-aux-tok' } })).status, 204);

    // Header auth + query auth both succeed
    const stRes = await fetch(`${base}/api/state`, { headers: { 'x-sidecar-token': 'secret-aux-tok' } });
    assert.equal(stRes.status, 200);
    assert.equal((await stRes.json()).sessions['cid-1'].usageText, '24.3% · 124k/512k');

    const docRes = await fetch(`${base}/api/doctor?token=secret-aux-tok`);
    assert.equal(docRes.status, 200);
    assert.equal((await docRes.json()).ok, true);

    const cfgRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-sidecar-token': 'secret-aux-tok' },
      body: JSON.stringify({ mode: 'confirm', percentThreshold: 70 }),
    });
    assert.equal(cfgRes.status, 200);
    assert.equal((await cfgRes.json()).config.mode, 'confirm');

    const actRes = await fetch(`${base}/api/action?token=secret-aux-tok`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'compactNow', cascadeId: 'cid-1' }),
    });
    assert.equal(actRes.status, 200);
    assert.equal(actions[0].action, 'compactNow');
  });

  it('shows CAPPED dot and handoff banner at cap, and IDLE without banner when maxAutoCompactions=0', () => {
    const { sandbox, doc } = createVmEnv({
      mode: 'idle-auto',
      usage: { usedPercent: 72, usedTokens: 360_000, maxTokens: 500_000 },
    });
    sandbox.__agyAutoCompact.applyState({
      config: { maxAutoCompactions: 2, language: 'en' },
      sessions: { 'conv-1': { cascadeId: 'conv-1', usedPercent: 72, usedTokens: 360_000, maxTokens: 500_000, compactionCount: 2, fsmState: 'IDLE' } },
    });
    assert.equal(doc.querySelector('[data-role="dot"]').getAttribute('data-state'), 'CAPPED');
    assert.equal(doc.querySelector('[data-role="status"]').textContent, 'Capped');
    assert.ok(doc.querySelector('[data-testid="agy-ac-handoff-banner"]'));

    sandbox.__agyAutoCompact.applyState({ config: { maxAutoCompactions: 2, language: 'zh' } });
    assert.equal(doc.querySelector('[data-role="status"]').textContent, '已达上限');

    sandbox.__agyAutoCompact.applyState({
      config: { maxAutoCompactions: 0, language: 'en' },
      sessions: { 'conv-1': { cascadeId: 'conv-1', usedPercent: 72, usedTokens: 360_000, maxTokens: 500_000, compactionCount: 5, fsmState: 'IDLE', handoffRecommended: false } },
    });
    assert.equal(doc.querySelector('[data-role="dot"]').getAttribute('data-state'), 'IDLE');
    assert.equal(doc.querySelector('[data-testid="agy-ac-handoff-banner"]'), null);
    assert.equal(doc.querySelector('[data-role="status"]'), null);
    sandbox.__agyAutoCompact.dispose();
  });

  it('pill settings save posts only edited valid fields without clobbering unedited settings', () => {
    const { sandbox, doc, bridgeCalls } = createVmEnv({ mode: 'idle-auto' });
    sandbox.__agyAutoCompact.applyState({ config: { maxAutoCompactions: 0, idleGraceMs: 5000 } });
    doc.querySelector('[data-testid="agy-ac-gear"]').dispatchEvent(new FakeEvent('click'));
    const saveBtn = doc.querySelector('[data-testid="agy-ac-save-btn"]');
    const pctIn = doc.querySelector('[data-testid="agy-ac-percent-input"]');
    const graceIn = doc.querySelector('[data-testid="agy-ac-grace-input"]');
    assert.ok(saveBtn && pctIn && graceIn);

    // No edits -> sends nothing
    saveBtn.dispatchEvent(new FakeEvent('click'));
    assert.equal(bridgeCalls.filter(m => m.type === 'saveConfig').length, 0);

    // Blank / non-integer invalid input -> sends nothing (no default fallback)
    pctIn.value = ''; pctIn.dispatchEvent(new FakeEvent('input'));
    pctIn.value = '75.5'; pctIn.dispatchEvent(new FakeEvent('input'));
    saveBtn.dispatchEvent(new FakeEvent('click'));
    assert.equal(bridgeCalls.filter(m => m.type === 'saveConfig').length, 0);

    // Editing only percentThreshold posts strictly { percentThreshold: 75 }
    pctIn.value = '75'; pctIn.dispatchEvent(new FakeEvent('input'));
    saveBtn.dispatchEvent(new FakeEvent('click'));
    const saveMsg = bridgeCalls.find(m => m.type === 'saveConfig');
    assert.ok(saveMsg);
    assert.deepEqual(saveMsg.config, { percentThreshold: 75 });
    assert.equal(sandbox.__agyAutoCompact.onBridgeAck(saveMsg.requestId, { ok: true }), true);
    assert.equal(sandbox.__agyAutoCompact.config.maxAutoCompactions, 0);
    assert.equal(sandbox.__agyAutoCompact.config.idleGraceMs, 5000);

    // After external update, editing only idleGraceMs must NOT resend stale percentThreshold: 75
    sandbox.__agyAutoCompact.applyState({ config: { percentThreshold: 85 } });
    graceIn.value = '10'; graceIn.dispatchEvent(new FakeEvent('input'));
    saveBtn.dispatchEvent(new FakeEvent('click'));
    const saveMsg2 = bridgeCalls.filter(m => m.type === 'saveConfig')[1];
    assert.deepEqual(saveMsg2.config, { idleGraceMs: 10000 });
    assert.equal(sandbox.__agyAutoCompact.onBridgeAck(saveMsg2.requestId, { ok: true }), true);
    assert.equal(sandbox.__agyAutoCompact.config.percentThreshold, 85);

    // Rejected mode change from confirm -> off must NOT weaken confirmed policy
    sandbox.__agyAutoCompact.applyState({ config: { mode: 'confirm' } });
    const modeSel = doc.querySelector('[data-testid="agy-ac-mode-select"]');
    const saveBtn3 = doc.querySelector('[data-testid="agy-ac-save-btn"]');
    modeSel.value = 'off'; modeSel.dispatchEvent(new FakeEvent('change'));
    saveBtn3.dispatchEvent(new FakeEvent('click'));
    const saveMsg3 = bridgeCalls.filter(m => m.type === 'saveConfig')[2];
    assert.ok(saveMsg3);
    assert.equal(sandbox.__agyAutoCompact.config.mode, 'confirm');
    assert.equal(sandbox.__agyAutoCompact.onBridgeAck(saveMsg3.requestId, { ok: false, error: 'config-concurrent-modification' }), true);
    assert.equal(sandbox.__agyAutoCompact.config.mode, 'confirm');

    // Empty ack (missing ok: true) must NOT be treated as a confirmed saveConfig
    modeSel.value = 'off'; modeSel.dispatchEvent(new FakeEvent('change'));
    saveBtn3.dispatchEvent(new FakeEvent('click'));
    const saveMsg4 = bridgeCalls.filter(m => m.type === 'saveConfig')[3];
    assert.ok(saveMsg4);
    assert.equal(sandbox.__agyAutoCompact.onBridgeAck(saveMsg4.requestId, {}), true);
    assert.equal(sandbox.__agyAutoCompact.config.mode, 'confirm');
    sandbox.__agyAutoCompact.dispose();
  });
});

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  DEFAULT_CONFIG,
  evaluateCompactionResult,
  evaluateTrigger,
  hasUsageDroppedBelowHysteresis,
  loadConfigSafe,
  normalizeConfig,
  sanitizeFocusPrompt,
  writeConfigAtomic,
} from '../lib/config.mjs';
import { acquireSingleInstanceLock } from '../lib/lock.mjs';
import { isHubTarget, validateCdpWsUrl } from '../lib/cdp-client.mjs';
import { buildRendererScript } from '../lib/renderer-script.mjs';
import { createSidecarController, runProbe } from '../sidecars/auto-compact/main.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeTempDir(prefix = 'auto-compact-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await waitMs(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

// ============================================================================
// 1. Config & Decision Logic (lib/config.mjs)
// ============================================================================
describe('1. Config & Decision Logic (lib/config.mjs)', () => {
  const baseNow = 1_700_000_000_000;
  const cfg = normalizeConfig({
    mode: 'auto',
    percentThreshold: 60,
    tokenThreshold: 300_000,
    hysteresisPercent: 8,
    minGainPercent: 5,
    minGainTokens: 15_000,
    cooldownMs: 120_000,
  });

  it('evaluateTrigger handles below-threshold, percent-only, token-only, and both', () => {
    const below = evaluateTrigger({ usedPercent: 45, usedTokens: 180_000 }, cfg, null, baseNow);
    assert.deepEqual(below, { trigger: false, hitPercent: false, hitTokens: false, reason: 'below-threshold' });

    const pctOnly = evaluateTrigger({ usedPercent: 60, usedTokens: 120_000 }, cfg, null, baseNow);
    assert.deepEqual(pctOnly, { trigger: true, hitPercent: true, hitTokens: false, reason: 'percent' });

    // Token-only on 1M window: 300k is 30% (< 60%), still triggers via tokens >= 300k
    const tokOnly = evaluateTrigger({ usedPercent: 30, usedTokens: 300_000, maxTokens: 1_000_000 }, cfg, null, baseNow);
    assert.deepEqual(tokOnly, { trigger: true, hitPercent: false, hitTokens: true, reason: 'tokens' });

    const both = evaluateTrigger({ usedPercent: 75, usedTokens: 350_000 }, cfg, null, baseNow);
    assert.deepEqual(both, { trigger: true, hitPercent: true, hitTokens: true, reason: 'both' });
  });

  it('evaluateTrigger respects mode=off, userPaused, bypassOnce, circuitOpen, and cooldown', () => {
    const high = { usedPercent: 75, usedTokens: 350_000 };

    const off = evaluateTrigger(high, { ...cfg, mode: 'off' }, null, baseNow);
    assert.equal(off.trigger, false);
    assert.equal(off.reason, 'mode-off');

    const paused = evaluateTrigger(high, cfg, { userPaused: true }, baseNow);
    assert.equal(paused.trigger, false);
    assert.equal(paused.reason, 'user-paused');

    const bypass = evaluateTrigger(high, cfg, { bypassOnce: true }, baseNow);
    assert.equal(bypass.trigger, false);
    assert.equal(bypass.reason, 'bypass-once');
    assert.equal(bypass.hitPercent, true);
    assert.equal(bypass.hitTokens, true);

    const circuit = evaluateTrigger(high, cfg, { circuitOpen: true }, baseNow);
    assert.equal(circuit.trigger, false);
    assert.equal(circuit.reason, 'circuit-open');

    const cooling = evaluateTrigger(high, cfg, { lastAttemptAt: baseNow - 30_000 }, baseNow);
    assert.equal(cooling.trigger, false);
    assert.equal(cooling.reason, 'cooldown');

    const cooledDown = evaluateTrigger(high, cfg, { lastAttemptAt: baseNow - 120_001 }, baseNow);
    assert.equal(cooledDown.trigger, true);
    assert.equal(cooledDown.reason, 'both');
  });

  it('hasUsageDroppedBelowHysteresis unlocks only when below both hysteresis bounds', () => {
    // pctLimit = 60 - 8 = 52; tokLimit = 300_000 * 0.92 = 276_000
    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: 51.9, usedTokens: 275_999 }, cfg), true);
    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: 52, usedTokens: 200_000 }, cfg), false);
    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: 40, usedTokens: 276_000 }, cfg), false);
    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: 40, usedTokens: null }, cfg), true);
    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: null, usedTokens: 200_000 }, cfg), true);
    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: null, usedTokens: null }, cfg), false);
    assert.equal(hasUsageDroppedBelowHysteresis(null, cfg), false);
  });

  it('evaluateCompactionResult classifies dropped, pending, missing-metric, no-signal, still-high, and low-gain', () => {
    const clean = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 350_000 },
      { usedPercent: 18, usedTokens: 90_000, compactedPending: false },
      cfg,
      true,
    );
    assert.equal(clean.status, 'dropped');
    assert.equal(clean.reason, 'below-threshold');

    const pending = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 350_000 },
      { usedPercent: 18, usedTokens: 90_000, compactedPending: true },
      cfg,
      true,
    );
    assert.equal(pending.status, 'uncertain');
    assert.equal(pending.reason, 'pending-estimate');

    const missingToken = evaluateCompactionResult(
      { usedPercent: 35, usedTokens: 350_000 },
      { usedPercent: 20, usedTokens: null },
      cfg,
      true,
    );
    assert.equal(missingToken.status, 'uncertain');
    assert.equal(missingToken.reason, 'missing-triggered-metric');

    const missingPercent = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 120_000 },
      { usedPercent: null, usedTokens: 80_000 },
      cfg,
      true,
    );
    assert.equal(missingPercent.status, 'uncertain');
    assert.equal(missingPercent.reason, 'missing-triggered-metric');

    // No busy signal AND no significant gain -> uncertain
    const noSignal = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 350_000 },
      { usedPercent: 74, usedTokens: 345_000 },
      cfg,
      false,
    );
    assert.equal(noSignal.status, 'uncertain');
    assert.equal(noSignal.reason, 'no-compaction-signal');

    // Observed busy + meaningful drop (>=5% / >=15k) but still above threshold -> still-high
    const stillHigh = evaluateCompactionResult(
      { usedPercent: 85, usedTokens: 420_000 },
      { usedPercent: 65, usedTokens: 320_000 },
      cfg,
      true,
    );
    assert.equal(stillHigh.status, 'still-high');

    // Observed busy + tiny drop (<5% and <15k) and still above threshold -> low-gain
    const lowGain = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 350_000 },
      { usedPercent: 73, usedTokens: 345_000 },
      cfg,
      true,
    );
    assert.equal(lowGain.status, 'low-gain');
  });

  it('loadConfigSafe fails closed on malformed JSON, writeConfigAtomic round-trips, sanitizeFocusPrompt cleans & caps', (t) => {
    const dir = makeTempDir('auto-compact-cfg-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Missing config -> defaults
    const missing = loadConfigSafe(dir, null);
    assert.equal(missing.ok, true);
    assert.equal(missing.missing, true);
    assert.equal(missing.config.mode, DEFAULT_CONFIG.mode);

    // Malformed JSON with NO prior lastGoodConfig -> fail-closed mode='off'
    writeFileSync(join(dir, 'config.json'), '{not-valid-json', 'utf8');
    const failNoPrior = loadConfigSafe(dir, null);
    assert.equal(failNoPrior.ok, false);
    assert.equal(failNoPrior.config.mode, 'off');

    // Malformed JSON with prior lastGoodConfig -> keeps lastGoodConfig
    const priorGood = normalizeConfig({ mode: 'confirm', percentThreshold: 72, tokenThreshold: 400_000 });
    const failWithPrior = loadConfigSafe(dir, priorGood);
    assert.equal(failWithPrior.ok, false);
    assert.equal(failWithPrior.config.mode, 'confirm');
    assert.equal(failWithPrior.config.percentThreshold, 72);
    assert.equal(failWithPrior.config.tokenThreshold, 400_000);

    // Non-object JSON root (array) -> fail-closed
    writeFileSync(join(dir, 'config.json'), '["auto"]', 'utf8');
    const failArray = loadConfigSafe(dir, null);
    assert.equal(failArray.ok, false);
    assert.equal(failArray.config.mode, 'off');

    // writeConfigAtomic round-trip
    const written = writeConfigAtomic(dir, {
      mode: 'confirm',
      percentThreshold: 68,
      tokenThreshold: 250_000,
      autoResend: false,
      focusPrompt: '  keep\x00file\npaths\tstrictly  ',
      persistDraftBackup: true,
    });
    assert.equal(written.config.mode, 'confirm');
    assert.equal(written.config.focusPrompt, 'keep file paths strictly');
    const reloaded = loadConfigSafe(dir, null);
    assert.equal(reloaded.ok, true);
    assert.deepEqual(reloaded.config, written.config);
    // Ensure no leftover tmp files
    assert.deepEqual(readdirSync(dir), ['config.json']);

    // sanitizeFocusPrompt strips control chars, collapses whitespace, caps to 300
    assert.equal(sanitizeFocusPrompt('a\x00b\x07c\x1fd\x7fe\n\tf'), 'a b c d e f');
    const longInput = 'x'.repeat(450);
    assert.equal(sanitizeFocusPrompt(longInput).length, 300);
    assert.equal(sanitizeFocusPrompt(null), '');
  });
});

// ============================================================================
// 2. Single-Instance Lock (lib/lock.mjs)
// ============================================================================
describe('2. Single-Instance Lock (lib/lock.mjs)', () => {
  it('acquires exclusively, updates heartbeat via touch(), and removes on release()', (t) => {
    const dir = makeTempDir('auto-compact-lock-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_700_000_000_000;
    const lock = acquireSingleInstanceLock(dir, {
      pid: 42424,
      now: () => clock,
      isPidAlive: () => true,
    });
    assert.equal(lock.acquired, true);
    assert.equal(existsSync(lock.lockPath), true);

    const before = JSON.parse(readFileSync(lock.lockPath, 'utf8'));
    assert.equal(before.pid, 42424);
    assert.equal(before.heartbeatAt, clock);

    clock += 5_000;
    assert.equal(lock.touch(), true);
    const after = JSON.parse(readFileSync(lock.lockPath, 'utf8'));
    assert.equal(after.token, lock.token);
    assert.equal(after.heartbeatAt, clock);

    lock.release();
    assert.equal(existsSync(lock.lockPath), false);
    assert.equal(lock.touch(), false);
  });

  it('prevents second acquire while healthy owner is live without killing anything', (t) => {
    const dir = makeTempDir('auto-compact-lock-live-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const origKill = process.kill;
    const killCalls = [];
    process.kill = (...args) => {
      killCalls.push(args);
      return origKill.apply(process, args);
    };
    t.after(() => { process.kill = origKill; });

    const clock = 1_700_000_000_000;
    const first = acquireSingleInstanceLock(dir, {
      pid: 55501,
      now: () => clock,
      isPidAlive: () => true,
    });
    assert.equal(first.acquired, true);

    const second = acquireSingleInstanceLock(dir, {
      pid: 55502,
      now: () => clock + 1_000,
      isPidAlive: pid => pid === 55501,
      staleMs: 20_000,
    });
    assert.equal(second.acquired, false);
    assert.equal(second.reason, 'already-running');
    assert.equal(second.ownerPid, 55501);
    assert.equal(killCalls.length, 0);

    first.release();
  });

  it('recovers stale lock (dead PID or expired heartbeat) atomically without sending signals', (t) => {
    const dir = makeTempDir('auto-compact-lock-stale-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const origKill = process.kill;
    const killCalls = [];
    process.kill = (...args) => {
      killCalls.push(args);
      return origKill.apply(process, args);
    };
    t.after(() => { process.kill = origKill; });

    // Case 1: dead PID
    let clock = 1_700_000_000_000;
    const deadOwner = acquireSingleInstanceLock(dir, {
      pid: 60001,
      now: () => clock,
      isPidAlive: () => false,
    });
    assert.equal(deadOwner.acquired, true);

    const recoveredDead = acquireSingleInstanceLock(dir, {
      pid: 60002,
      now: () => clock + 1_000,
      isPidAlive: () => false,
      staleMs: 20_000,
    });
    assert.equal(recoveredDead.acquired, true);
    assert.notEqual(recoveredDead.token, deadOwner.token);
    assert.equal(killCalls.length, 0);

    // Case 2: expired heartbeat even though PID appears alive
    clock += 30_000;
    const recoveredExpired = acquireSingleInstanceLock(dir, {
      pid: 60003,
      now: () => clock,
      isPidAlive: () => true,
      staleMs: 20_000,
    });
    assert.equal(recoveredExpired.acquired, true);
    assert.notEqual(recoveredExpired.token, recoveredDead.token);
    assert.equal(killCalls.length, 0);

    // Old owners' release() MUST NOT delete lock owned by recoveredExpired!
    deadOwner.release();
    recoveredDead.release();
    assert.equal(existsSync(recoveredExpired.lockPath), true);
    const currentRecord = JSON.parse(readFileSync(recoveredExpired.lockPath, 'utf8'));
    assert.equal(currentRecord.token, recoveredExpired.token);
    assert.equal(currentRecord.pid, 60003);

    recoveredExpired.release();
    assert.equal(existsSync(recoveredExpired.lockPath), false);
  });
});

// ============================================================================
// 3. CDP Validation & Sidecar Controller (lib/cdp-client.mjs & sidecars/auto-compact/main.mjs)
// ============================================================================
describe('3. CDP Validation & Sidecar Controller', () => {
  it('validateCdpWsUrl accepts valid loopback page URLs and rejects unsafe/malformed URLs', () => {
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/devtools/page/1', 9222), true);
    assert.equal(validateCdpWsUrl('ws://localhost:9222/devtools/page/ABC-123', 9222), true);
    assert.equal(validateCdpWsUrl('ws://[::1]:9222/devtools/page/1', 9222), true);

    // Wrong port
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9333/devtools/page/1', 9222), false);
    // Foreign host
    assert.equal(validateCdpWsUrl('ws://evil.example.com:9222/devtools/page/1', 9222), false);
    assert.equal(validateCdpWsUrl('ws://192.168.1.5:9222/devtools/page/1', 9222), false);
    // wss: rejected
    assert.equal(validateCdpWsUrl('wss://127.0.0.1:9222/devtools/page/1', 9222), false);
    // Query params or hash rejected
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/devtools/page/1?token=abc', 9222), false);
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/devtools/page/1#frag', 9222), false);
    // Credentials rejected (constructed dynamically to avoid triggering email regex in privacy scan)
    assert.equal(validateCdpWsUrl('ws://' + 'user:pass' + '@' + '127.0.0.1:9222/devtools/page/1', 9222), false);
    assert.equal(validateCdpWsUrl('ws://' + 'user' + '@' + '127.0.0.1:9222/devtools/page/1', 9222), false);
    // Wrong path
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/devtools/browser/1', 9222), false);
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/devtools/browser/1', 9222, { allowBrowserEndpoint: true }), true);
    assert.equal(validateCdpWsUrl('ws://127.0.0.1:9222/other/1', 9222), false);
    assert.equal(validateCdpWsUrl('', 9222), false);
  });

  it('isHubTarget accepts local Hub pages and rejects iframes, data: URLs, and foreign origins', () => {
    const ws = 'ws://127.0.0.1:9222/devtools/page/1';
    assert.equal(isHubTarget({ type: 'page', url: 'http://127.0.0.1:3000/c/conv-1', webSocketDebuggerUrl: ws }), true);
    assert.equal(isHubTarget({ type: 'page', url: 'http://localhost:3000/', webSocketDebuggerUrl: ws }), true);
    assert.equal(isHubTarget({ type: 'page', url: 'https://127.0.0.1:8443/workspace', webSocketDebuggerUrl: ws }), true);

    assert.equal(isHubTarget({ type: 'iframe', url: 'http://127.0.0.1:3000/c/conv-1', webSocketDebuggerUrl: ws }), false);
    assert.equal(isHubTarget({ type: 'background_page', url: 'http://127.0.0.1:3000/', webSocketDebuggerUrl: ws }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'data:text/html,<h1>hi</h1>', webSocketDebuggerUrl: ws }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'https://example.com/c/conv-1', webSocketDebuggerUrl: ws }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'chrome://settings', webSocketDebuggerUrl: ws }), false);
    assert.equal(isHubTarget({ type: 'page', url: 'http://127.0.0.1:3000/c/conv-1' }), false);
  });

  it('createSidecarController manages attach, route changes, transient errors, config updates, malformed config, and stop cleanly', async (t) => {
    const dir = makeTempDir('auto-compact-sidecar-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Seed initial config with mode='confirm' so we can detect any spurious flip to 'auto'
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 65, tokenThreshold: 250_000 });

    const port = 9222;
    let currentTarget = {
      id: 'target-1',
      type: 'page',
      title: 'Antigravity Hub',
      url: 'http://127.0.0.1:3000/c/aaa',
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/target-1`,
    };
    let fetchBehavior = () => ({ ok: true, targets: [currentTarget], error: '' });

    let nextDocId = 1;
    const mockClients = [];
    let lockReleased = false;
    let lockTouches = 0;

    const controller = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      readPort: () => port,
      verifyBrowser: async () => ({ ok: true, browser: 'Chrome/130' }),
      fetchTargets: async () => fetchBehavior(),
      acquireLock: () => ({
        acquired: true,
        lockPath: join(dir, 'runtime.lock.json'),
        token: 'mock-tok',
        touch() { lockTouches += 1; return true; },
        release() { lockReleased = true; },
      }),
      cdpConnect: async (wsUrl, opts) => {
        const calls = [];
        const activeNewDocIds = new Set();
        let injectedHash = null;
        let closed = false;

        const client = {
          wsUrl,
          opts,
          calls,
          activeNewDocIds,
          get closed() { return closed; },
          async send(method, params = {}) {
            calls.push({ method, params });
            if (method === 'Runtime.addBinding') return {};
            if (method === 'Page.addScriptToEvaluateOnNewDocument') {
              const id = `doc-script-${nextDocId++}`;
              activeNewDocIds.add(id);
              return { identifier: id };
            }
            if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
              activeNewDocIds.delete(params.identifier);
              return {};
            }
            if (method === 'Runtime.evaluate') {
              const expr = String(params.expression || '');
              if (expr.includes('?.buildHash ===')) {
                const match = expr.match(/===\s*"([^"]+)"/);
                const want = match ? match[1] : '';
                return { result: { value: injectedHash === want } };
              }
              if (expr.includes('globalThis.__ptModAutoCompact?.setConfig?.(')) {
                return { result: { value: true } };
              }
              if (expr.includes('globalThis.__ptModAutoCompact?.dispose?.(')) {
                injectedHash = null;
                return { result: { value: true } };
              }
              // Full script injection
              const m = expr.match(/"buildHash":"([^"]+)"/);
              if (m) injectedHash = m[1];
              return { result: { value: undefined } };
            }
            return {};
          },
          close() {
            if (closed) return;
            closed = true;
            opts?.onClose?.();
          },
        };
        mockClients.push(client);
        return client;
      },
    });

    assert.equal(controller.acquired, true);

    // 1) Initial attach
    await controller.tick();
    assert.equal(controller.clientCount, 1);
    assert.equal(mockClients.length, 1);
    assert.ok(lockTouches >= 1);

    const client = mockClients[0];
    const addBindings = client.calls.filter(c => c.method === 'Runtime.addBinding');
    const addNewDocs = client.calls.filter(c => c.method === 'Page.addScriptToEvaluateOnNewDocument');
    const fullInjects = client.calls.filter(
      c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('globalThis.__ptModAutoCompact ='),
    );
    assert.equal(addBindings.length, 1);
    assert.equal(addBindings[0].params.name, '__ptModAutoCompactBridge');
    assert.equal(addNewDocs.length, 1);
    assert.equal(fullInjects.length, 1);
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-1']);

    // 2) Route URL change (/c/aaa -> /c/bbb, same target.id) MUST NOT re-inject or dispose!
    const callCountBeforeNav = client.calls.length;
    currentTarget = { ...currentTarget, url: 'http://127.0.0.1:3000/c/bbb' };
    await controller.tick();
    assert.equal(controller.clientCount, 1);
    assert.equal(mockClients.length, 1);
    const navCalls = client.calls.slice(callCountBeforeNav);
    assert.equal(navCalls.filter(c => c.method === 'Page.addScriptToEvaluateOnNewDocument').length, 0);
    assert.equal(
      navCalls.filter(c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('globalThis.__ptModAutoCompact =')).length,
      0,
    );
    assert.equal(
      navCalls.filter(c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('dispose')).length,
      0,
    );

    // 3) Transient fetchTargets error ({ ok: false }) MUST preserve existing client connection!
    fetchBehavior = () => ({ ok: false, targets: [], error: 'ECONNRESET' });
    await controller.tick();
    assert.equal(controller.clientCount, 1);
    assert.equal(client.closed, false);

    // Restore healthy target listing
    fetchBehavior = () => ({ ok: true, targets: [currentTarget], error: '' });

    // 4) Config file edit -> updates via setConfig(...) and removes old newDocScriptId before adding replacement
    const cfgPath = join(dir, 'config.json');
    const prevMtime = statSync(cfgPath).mtimeMs;
    const callCountBeforeCfg = client.calls.length;
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 55, tokenThreshold: 220_000 });
    // Guarantee distinct mtimeMs across fast filesystems
    const nextTime = new Date(prevMtime + 2000);
    utimesSync(cfgPath, nextTime, nextTime);

    await controller.tick();
    const cfgCalls = client.calls.slice(callCountBeforeCfg);
    const removeIdx = cfgCalls.findIndex(
      c => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params.identifier === 'doc-script-1',
    );
    const reAddIdx = cfgCalls.findIndex(c => c.method === 'Page.addScriptToEvaluateOnNewDocument');
    const setCfgCalls = cfgCalls.filter(
      c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('setConfig?.('),
    );
    assert.ok(removeIdx >= 0, 'should remove previous newDocScriptId');
    assert.ok(reAddIdx > removeIdx, 'should register replacement after removing old newDocScriptId');
    assert.equal(setCfgCalls.length, 1);
    assert.ok(setCfgCalls[0].params.expression.includes('"percentThreshold":55'));
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-2']);

    // Second edit verifies NO accumulation of stale registrations
    const mtime2 = statSync(cfgPath).mtimeMs;
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 58, tokenThreshold: 230_000 });
    const nextTime2 = new Date(mtime2 + 2000);
    utimesSync(cfgPath, nextTime2, nextTime2);
    await controller.tick();
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-3']);

    // 5) Malformed config.json MUST keep last good config (no spurious flip to 'auto', no setConfig call)
    const callCountBeforeBad = client.calls.length;
    const mtime3 = statSync(cfgPath).mtimeMs;
    writeFileSync(cfgPath, '{ broken json !!!', 'utf8');
    const nextTime3 = new Date(mtime3 + 2000);
    utimesSync(cfgPath, nextTime3, nextTime3);
    await controller.tick();

    const badCfgCalls = client.calls.slice(callCountBeforeBad);
    assert.equal(
      badCfgCalls.filter(c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('setConfig')).length,
      0,
    );
    assert.equal(badCfgCalls.filter(c => c.method === 'Page.addScriptToEvaluateOnNewDocument').length, 0);
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-3']);

    // 5b) Runtime.bindingCalled (__ptModAutoCompactBridge) saves config atomically and rotates newDocScriptId
    const callCountBeforeBridge = client.calls.length;
    client.opts.onEvent('Runtime.bindingCalled', {
      name: '__ptModAutoCompactBridge',
      payload: JSON.stringify({
        type: 'saveConfig',
        config: { mode: 'confirm', percentThreshold: 66, tokenThreshold: 260_000 },
      }),
    });
    await waitFor(
      () => client.calls.slice(callCountBeforeBridge).some(
        c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('"percentThreshold":66'),
      ),
      { timeoutMs: 2000, label: 'bridge saveConfig push' },
    );
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-4']);
    const persisted = loadConfigSafe(dir, null);
    assert.equal(persisted.ok, true);
    assert.equal(persisted.config.percentThreshold, 66);

    // 6) stop({ disposeRenderers: true }) removes newDocScriptId and calls dispose({ restoreDraft: true })
    const callCountBeforeStop = client.calls.length;
    await controller.stop({ disposeRenderers: true });
    const stopCalls = client.calls.slice(callCountBeforeStop);
    assert.ok(
      stopCalls.some(c => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params.identifier === 'doc-script-4'),
      'stop must remove active newDocScriptId',
    );
    assert.ok(
      stopCalls.some(
        c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('dispose?.({ restoreDraft: true })'),
      ),
      'stop must call dispose({ restoreDraft: true })',
    );
    assert.equal(client.activeNewDocIds.size, 0);
    assert.equal(client.closed, true);
    assert.equal(controller.clientCount, 0);
    assert.equal(lockReleased, true);
  });

  it('createSidecarController fails closed to mode=off when config.json is malformed on startup', async (t) => {
    const dir = makeTempDir('auto-compact-sidecar-bad-init-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'config.json'), '{ malformed-on-boot', 'utf8');

    const injectedSources = [];
    const controller = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true, browser: 'Chrome/130' }),
      fetchTargets: async () => ({
        ok: true,
        targets: [{
          id: 't-bad',
          type: 'page',
          url: 'http://127.0.0.1:3000/c/boot',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t-bad',
        }],
        error: '',
      }),
      acquireLock: () => ({
        acquired: true,
        lockPath: join(dir, 'runtime.lock.json'),
        token: 'tok-bad',
        touch: () => true,
        release: () => {},
      }),
      cdpConnect: async () => ({
        closed: false,
        async send(method, params = {}) {
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            injectedSources.push(String(params.source || ''));
            return { identifier: 'bad-doc-1' };
          }
          if (method === 'Runtime.evaluate') {
            return { result: { value: false } };
          }
          return {};
        },
        close() {},
      }),
    });

    await controller.tick();
    assert.equal(injectedSources.length, 1);
    assert.ok(injectedSources[0].includes('"mode":"off"'), 'malformed startup config must fail closed to mode=off');
    await controller.stop({ disposeRenderers: false });
  });

  it('runProbe on a brand-new empty temp dataDir writes ZERO files (strictly read-only)', async (t) => {
    const emptyDir = makeTempDir('auto-compact-probe-empty-');
    const nonexistentSubDir = join(emptyDir, 'never-created');
    t.after(() => rmSync(emptyDir, { recursive: true, force: true }));

    const env = { ANTIGRAVITY_CDP_PORT_FILE: join(emptyDir, 'no-such-DevToolsActivePort') };

    const res1 = await runProbe({ dataDir: emptyDir, env });
    assert.equal(res1.ok, false);
    assert.equal(res1.reason, 'no-devtools-port');
    assert.deepEqual(readdirSync(emptyDir), []);

    const res2 = await runProbe({ dataDir: nonexistentSubDir, env });
    assert.equal(res2.ok, false);
    assert.equal(existsSync(nonexistentSubDir), false);
    assert.deepEqual(readdirSync(emptyDir), []);
  });
});

// ============================================================================
// Lightweight Fake DOM + Fake Lexical Harness for node:vm Renderer Tests
// ============================================================================
function parseCompoundSelector(sel) {
  const s = sel.trim();
  let rest = s;
  let tag = '';
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9_-]*/);
  if (tagMatch) {
    tag = tagMatch[0].toUpperCase();
    rest = rest.slice(tagMatch[0].length);
  }
  let id = '';
  const classes = [];
  const attrs = [];

  while (rest.length > 0) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m) break;
      id = m[1];
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) break;
      classes.push(m[1]);
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([a-zA-Z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (!m) break;
      attrs.push({
        name: m[1],
        hasValue: m[2] !== undefined || m[3] !== undefined || m[4] !== undefined,
        value: m[2] ?? m[3] ?? m[4] ?? '',
      });
      rest = rest.slice(m[0].length);
    } else {
      break;
    }
  }
  return { tag, id, classes, attrs };
}

function matchesSimple(el, parsed) {
  if (!el || el.nodeType !== 1) return false;
  if (parsed.tag && el.tagName !== parsed.tag) return false;
  if (parsed.id && el.id !== parsed.id) return false;
  for (const cls of parsed.classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const attr of parsed.attrs) {
    if (!el.hasAttribute(attr.name)) return false;
    if (attr.hasValue && el.getAttribute(attr.name) !== attr.value) return false;
  }
  return true;
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1 || !selector) return false;
  const groups = selector.split(',');
  for (const grp of groups) {
    const parts = grp.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const leaf = parseCompoundSelector(parts[parts.length - 1]);
    if (!matchesSimple(el, leaf)) continue;
    let cur = el.parentElement;
    let idx = parts.length - 2;
    while (idx >= 0 && cur) {
      if (matchesSimple(cur, parseCompoundSelector(parts[idx]))) {
        idx--;
      }
      cur = cur.parentElement;
    }
    if (idx < 0) return true;
  }
  return false;
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
    this._stopPropagation = false;
    this._stopImmediatePropagation = false;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stopPropagation = true;
  }
  stopImmediatePropagation() {
    this._stopImmediatePropagation = true;
    this._stopPropagation = true;
  }
}

class FakeKeyboardEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, { bubbles: true, cancelable: true, ...init });
    this.key = init.key || '';
    this.code = init.code || '';
    this.keyCode = init.keyCode ?? 0;
    this.which = init.which ?? this.keyCode;
    this.shiftKey = Boolean(init.shiftKey);
    this.altKey = Boolean(init.altKey);
    this.metaKey = Boolean(init.metaKey);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.isComposing = Boolean(init.isComposing);
  }
}

class FakeNode {
  constructor(nodeType, ownerDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get children() {
    return this.childNodes.filter(n => n.nodeType === 1);
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (typeof n === 'string') {
        this.appendChild(this.ownerDocument.createTextNode(n));
      } else if (n) {
        this.appendChild(n);
      }
    }
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type, fn, capture = false) {
    const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
    let list = this._listeners.get(type);
    if (!list) {
      list = [];
      this._listeners.set(type, list);
    }
    if (!list.some(e => e.fn === fn && e.capture === cap)) {
      list.push({ fn, capture: cap });
    }
  }
  removeEventListener(type, fn, capture = false) {
    const cap = typeof capture === 'boolean' ? capture : Boolean(capture?.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.findIndex(e => e.fn === fn && e.capture === cap);
    if (idx !== -1) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    ev.target = this;
    const path = [];
    let cur = this;
    while (cur) {
      path.unshift(cur);
      cur = cur.parentNode;
    }

    // Capture phase (ancestors -> target)
    for (const node of path) {
      ev.currentTarget = node;
      const list = [...(node._listeners.get(ev.type) || [])];
      for (const entry of list) {
        if (!entry.capture && node !== this) continue;
        if (node === this && !entry.capture) continue;
        entry.fn.call(node, ev);
        if (ev._stopImmediatePropagation) return !ev.defaultPrevented;
      }
      if (ev._stopPropagation) return !ev.defaultPrevented;
    }

    // Target phase (non-capture)
    ev.currentTarget = this;
    for (const entry of [...(this._listeners.get(ev.type) || [])]) {
      if (entry.capture) continue;
      entry.fn.call(this, ev);
      if (ev._stopImmediatePropagation) return !ev.defaultPrevented;
    }
    if (ev._stopPropagation || !ev.bubbles) return !ev.defaultPrevented;

    // Bubble phase (parent -> document)
    for (let i = path.length - 2; i >= 0; i--) {
      const node = path[i];
      ev.currentTarget = node;
      const list = [...(node._listeners.get(ev.type) || [])];
      for (const entry of list) {
        if (entry.capture) continue;
        entry.fn.call(node, ev);
        if (ev._stopImmediatePropagation) return !ev.defaultPrevented;
      }
      if (ev._stopPropagation) return !ev.defaultPrevented;
    }
    return !ev.defaultPrevented;
  }
}

class FakeTextNode extends FakeNode {
  constructor(value, ownerDocument) {
    super(3, ownerDocument);
    this.nodeValue = String(value ?? '');
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? '');
  }
}

class FakeElement extends FakeNode {
  constructor(tagName, ownerDocument) {
    super(1, ownerDocument);
    this.tagName = String(tagName || 'div').toUpperCase();
    this._attrs = new Map();
    this.style = {};
    this.disabled = false;
    this.checked = false;
    this.selected = false;
    this._value = undefined;
    this._rect = { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32 };
    this.classList = {
      contains: cls => this.className.split(/\s+/).filter(Boolean).includes(cls),
      add: cls => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        set.add(cls);
        this.className = [...set].join(' ');
      },
      remove: cls => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        set.delete(cls);
        this.className = [...set].join(' ');
      },
    };
  }
  get id() {
    return this._attrs.get('id') || '';
  }
  set id(v) {
    this._attrs.set('id', String(v));
  }
  get className() {
    return this._attrs.get('class') || '';
  }
  set className(v) {
    this._attrs.set('class', String(v));
  }
  get type() {
    return this._attrs.get('type') || '';
  }
  set type(v) {
    this._attrs.set('type', String(v));
  }
  get value() {
    if (this.tagName === 'SELECT') {
      if (this._value !== undefined) return this._value;
      const opt = this.children.find(c => c.tagName === 'OPTION' && c.selected) || this.children[0];
      return opt ? opt.value : '';
    }
    return this._value ?? '';
  }
  set value(v) {
    this._value = String(v ?? '');
    if (this.tagName === 'SELECT') {
      for (const c of this.children) {
        if (c.tagName === 'OPTION') c.selected = c.value === this._value;
      }
    }
  }
  get textContent() {
    return this.childNodes.map(c => c.textContent).join('');
  }
  set textContent(v) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    const str = String(v ?? '');
    if (str) this.appendChild(this.ownerDocument.createTextNode(str));
  }
  setAttribute(k, v) {
    this._attrs.set(String(k), String(v));
  }
  getAttribute(k) {
    return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
  }
  hasAttribute(k) {
    return this._attrs.has(String(k));
  }
  removeAttribute(k) {
    this._attrs.delete(String(k));
  }
  matches(sel) {
    return matchesSelector(this, sel);
  }
  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = node => {
      for (const c of node.childNodes) {
        if (c.nodeType === 1) {
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  getBoundingClientRect() {
    return { ...this._rect };
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent(new FakeEvent('click', { bubbles: true, cancelable: true }));
  }
}

class FakeDocument extends FakeNode {
  constructor() {
    super(9, null);
    this.ownerDocument = this;
    this.activeElement = null;
    this.documentElement = this.createElement('html');
    this.head = this.createElement('head');
    this.body = this.createElement('body');
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag) {
    return new FakeElement(tag, this);
  }
  createTextNode(text) {
    return new FakeTextNode(text, this);
  }
  getElementById(id) {
    const walk = node => {
      for (const c of node.childNodes) {
        if (c.nodeType === 1) {
          if (c.id === id) return c;
          const found = walk(c);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(this.documentElement);
  }
  querySelectorAll(sel) {
    return this.documentElement.querySelectorAll(sel);
  }
  querySelector(sel) {
    return this.documentElement.querySelector(sel);
  }
  createTreeWalker(root, _whatToShow, filter) {
    const nodes = [];
    const walk = n => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) {
          if (!filter || filter.acceptNode(c) === 1) nodes.push(c);
        } else if (c.nodeType === 1) {
          if (!filter || filter.acceptNode(c) !== 2) walk(c);
        }
      }
    };
    walk(root);
    let idx = 0;
    return {
      nextNode: () => (idx < nodes.length ? nodes[idx++] : null),
    };
  }
}

class FakeLocalStorage {
  constructor() {
    this._map = new Map();
  }
  get length() {
    return this._map.size;
  }
  key(i) {
    return [...this._map.keys()][i] ?? null;
  }
  getItem(k) {
    return this._map.has(String(k)) ? this._map.get(String(k)) : null;
  }
  setItem(k, v) {
    this._map.set(String(k), String(v));
  }
  removeItem(k) {
    this._map.delete(String(k));
  }
  clear() {
    this._map.clear();
  }
}

function createFakeLexical({ onSetEditorState = null } = {}) {
  let keyCounter = 1;
  const nextKey = () => String(keyCounter++);

  class FakeLexicalTextNode {
    constructor(text = '') {
      this.__type = 'text';
      this.__key = nextKey();
      this.__text = String(text);
    }
    static importJSON(json) {
      return new FakeLexicalTextNode(json?.text || '');
    }
    getType() { return 'text'; }
    getTextContent() { return this.__text; }
    clone() { return new FakeLexicalTextNode(this.__text); }
    toJSON() { return { type: 'text', text: this.__text }; }
  }

  class FakeBeautifulMentionNode {
    constructor(trigger = '/', value = '', data = null) {
      this.__type = 'beautifulMention';
      this.__key = nextKey();
      this.__trigger = trigger;
      this.__value = value;
      this.__data = data ? JSON.parse(JSON.stringify(data)) : null;
    }
    static importJSON(json) {
      return new FakeBeautifulMentionNode(json?.trigger, json?.value, json?.data);
    }
    getType() { return 'beautifulMention'; }
    getValue() { return this.__value; }
    getTrigger() { return this.__trigger; }
    getData() { return this.__data; }
    getTextContent() { return String(this.__trigger || '') + String(this.__value || ''); }
    clone() { return new FakeBeautifulMentionNode(this.__trigger, this.__value, this.__data); }
    toJSON() {
      return {
        type: 'beautifulMention',
        trigger: this.__trigger,
        value: this.__value,
        data: this.__data ? JSON.parse(JSON.stringify(this.__data)) : null,
      };
    }
  }

  class FakeParagraphNode {
    constructor() {
      this.__type = 'paragraph';
      this.__key = nextKey();
      this._children = [];
      this._onMutate = null;
    }
    static importJSON() {
      return new FakeParagraphNode();
    }
    getType() { return 'paragraph'; }
    append(...nodes) {
      this._children.push(...nodes);
      this._onMutate?.();
      return this;
    }
    selectEnd() {}
    getTextContent() {
      return this._children.map(c => c.getTextContent()).join('');
    }
    clone() {
      const p = new FakeParagraphNode();
      for (const c of this._children) p._children.push(c.clone());
      return p;
    }
    toJSON() {
      return { type: 'paragraph', children: this._children.map(c => c.toJSON()) };
    }
  }

  class FakeRootNode {
    constructor() {
      this.__type = 'root';
      this.__key = 'root';
      this._children = [];
      this._onMutate = null;
    }
    getType() { return 'root'; }
    clear() {
      this._children = [];
      this._onMutate?.();
    }
    append(...nodes) {
      for (const n of nodes) {
        n._onMutate = this._onMutate;
        this._children.push(n);
      }
      this._onMutate?.();
      return this;
    }
    getTextContent() {
      return this._children.map(c => c.getTextContent()).join('\n');
    }
    clone() {
      const r = new FakeRootNode();
      for (const c of this._children) r._children.push(c.clone());
      return r;
    }
    toJSON() {
      return { type: 'root', children: this._children.map(c => c.toJSON()) };
    }
  }

  function makeEditorState(root) {
    const state = {
      _root: root,
      _nodeMap: new Map(),
      rebuild() {
        this._nodeMap.clear();
        this._nodeMap.set('root', this._root);
        const visit = n => {
          for (const child of n._children || []) {
            this._nodeMap.set(child.__key, child);
            if (child._children) visit(child);
          }
        };
        visit(this._root);
      },
      read(fn) {
        return fn();
      },
      clone() {
        return makeEditorState(this._root.clone());
      },
      toJSON() {
        return this._root.toJSON();
      },
    };
    const bindMutate = () => state.rebuild();
    root._onMutate = bindMutate;
    for (const c of root._children) c._onMutate = bindMutate;
    state.rebuild();
    return state;
  }

  let currentState = makeEditorState(new FakeRootNode());

  const editor = {
    _nodes: new Map([
      ['paragraph', { klass: FakeParagraphNode }],
      ['text', { klass: FakeLexicalTextNode }],
      ['beautifulMention', { klass: FakeBeautifulMentionNode }],
    ]),
    getEditorState() {
      return currentState;
    },
    setEditorState(nextState) {
      currentState = nextState.clone();
      onSetEditorState?.(currentState);
    },
    update(fn) {
      const working = currentState.clone();
      currentState = working;
      fn();
      working.rebuild();
    },
    setText(text) {
      this.update(() => {
        const root = currentState._nodeMap.get('root');
        root.clear();
        for (const line of String(text || '').split('\n')) {
          const p = new FakeParagraphNode();
          if (line) p.append(new FakeLexicalTextNode(line));
          root.append(p);
        }
      });
    },
    clear() {
      this.update(() => {
        currentState._nodeMap.get('root').clear();
      });
    },
    getText() {
      return currentState._root.getTextContent();
    },
    getTreeJSON() {
      return currentState.toJSON();
    },
  };

  return editor;
}

const FAST_VM_CONFIG = {
  mode: 'auto',
  percentThreshold: 60,
  tokenThreshold: 300_000,
  autoResend: true,
  focusPrompt: '',
  persistDraftBackup: false,
  minGainPercent: 5,
  minGainTokens: 15_000,
  hysteresisPercent: 8,
  cooldownMs: 5_000,
  submitStartTimeoutMs: 1_500,
  compactionTimeoutMs: 15_000,
  idleSettleMs: 300,
  postIdleMetricWaitMs: 500,
  sendReceiptTimeoutMs: 500,
};

function createRendererHarness({
  config = {},
  buildHash = 'test-build-hash',
  initialCascadeId = 'conv-a',
  initialUsage = { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000, compactedPending: false },
  initialText = 'Original user prompt',
  initialAttachments = [],
  onCompactSubmit = null,
  onMessageSubmit = null,
  onSetEditorState = null,
  seedLocalStorage = null,
  bridgeHandler = null,
} = {}) {
  const doc = new FakeDocument();
  const storage = new FakeLocalStorage();
  if (seedLocalStorage) {
    for (const [k, v] of Object.entries(seedLocalStorage)) {
      storage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }

  let cascadeId = initialCascadeId;
  const usageByCascade = new Map([[initialCascadeId, { ...initialUsage }]]);
  const runningConversations = new Set();
  const attachmentsByCascade = new Map([[initialCascadeId, [...initialAttachments]]]);
  const submissions = [];
  const bridgePayloads = [];
  const activeTimeouts = new Set();
  const activeIntervals = new Set();

  const container = doc.createElement('div');
  const card = doc.createElement('div');
  card.className = 'surface-composer-card';
  const editorEl = doc.createElement('div');
  editorEl.setAttribute('data-lexical-editor', 'true');
  editorEl.setAttribute('contenteditable', 'true');
  const sendBtn = doc.createElement('button');
  sendBtn.setAttribute('data-testid', 'send-button');
  const ringBtn = doc.createElement('button');
  ringBtn.setAttribute('data-testid', 'agy-context-ring-trigger');

  card.append(editorEl, sendBtn, ringBtn);
  container.appendChild(card);
  doc.body.appendChild(container);

  const lexical = createFakeLexical({ onSetEditorState });
  lexical.setText(initialText);
  editorEl.__lexicalEditor = lexical;

  const getUsage = cid => usageByCascade.get(cid) || { usedPercent: 10, usedTokens: 20_000, maxTokens: 1_000_000, compactedPending: false };
  const getAttachments = cid => attachmentsByCascade.get(cid) || [];

  ringBtn.__reactFiber$test = {
    get memoizedProps() {
      const u = getUsage(cascadeId);
      return {
        data: {
          cascadeId,
          contextWindow: { ...u, cascadeId, source: u.source || 'powertools-fiber' },
        },
      };
    },
    return: null,
  };

  const box = {
    getMediaAttachments() {
      return [...getAttachments(cascadeId)];
    },
    setMediaAttachments(items) {
      attachmentsByCascade.set(cascadeId, [...items]);
    },
    submit() {
      const tree = lexical.getTreeJSON();
      const text = lexical.getText();
      const flatNodes = [];
      for (const p of tree.children || []) {
        for (const c of p.children || []) flatNodes.push(c);
      }
      const mentionNode = flatNodes.find(n => n.type === 'beautifulMention' && n.trigger === '/' && n.value === 'compact') || null;
      const isPlainCompactText = !mentionNode && text.trim().startsWith('/compact');
      const record = {
        cascadeId,
        text,
        tree,
        flatNodes,
        mentionNode,
        isCompactPill: Boolean(mentionNode),
        isPlainCompactText,
        attachments: [...getAttachments(cascadeId)],
        atMs: Date.now(),
      };
      submissions.push(record);

      if (record.isCompactPill) {
        if (onCompactSubmit) {
          onCompactSubmit(record, api);
        } else {
          const targetCid = record.cascadeId;
          lexical.clear();
          runningConversations.add(targetCid);
          const tm = setTimeout(() => {
            activeTimeouts.delete(tm);
            runningConversations.delete(targetCid);
            usageByCascade.set(targetCid, {
              usedPercent: 18,
              usedTokens: 90_000,
              maxTokens: 1_000_000,
              compactedPending: false,
            });
          }, 220);
          activeTimeouts.add(tm);
        }
      } else {
        if (onMessageSubmit) {
          onMessageSubmit(record, api);
        } else {
          lexical.clear();
        }
      }
    },
  };

  editorEl.__reactFiber$test = {
    get memoizedProps() {
      return {
        value: {
          cascadeId,
          inputBoxRef: { current: box },
        },
      };
    },
    return: null,
  };

  const locationObj = {
    protocol: 'http:',
    hostname: '127.0.0.1',
    get pathname() { return `/c/${cascadeId}`; },
  };

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    RegExp,
    document: doc,
    location: locationObj,
    localStorage: storage,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    setTimeout(fn, ms, ...args) {
      const id = setTimeout(() => {
        activeTimeouts.delete(id);
        fn(...args);
      }, ms);
      activeTimeouts.add(id);
      return id;
    },
    clearTimeout(id) {
      activeTimeouts.delete(id);
      clearTimeout(id);
    },
    setInterval(fn, ms, ...args) {
      const id = setInterval(fn, ms, ...args);
      activeIntervals.add(id);
      return id;
    },
    clearInterval(id) {
      activeIntervals.delete(id);
      clearInterval(id);
    },
    __agyNativeAdapter: {
      composerCascadeId() { return cascadeId; },
      runningConversationIds() { return [...runningConversations]; },
    },
    __ptModAutoCompactBridge(payload) {
      bridgePayloads.push(payload);
      bridgeHandler?.(payload);
    },
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  const mergedConfig = { ...FAST_VM_CONFIG, ...config };
  const scriptSrc = buildRendererScript(mergedConfig, { buildHash });
  vm.runInContext(scriptSrc, ctx);

  const api = {
    sandbox,
    ctx,
    doc,
    card,
    editorEl,
    sendBtn,
    ringBtn,
    lexical,
    box,
    storage,
    submissions,
    bridgePayloads,
    runningConversations,
    scriptSrc,
    get cascadeId() { return cascadeId; },
    setUsage(cid, nextUsage) {
      usageByCascade.set(cid, { ...nextUsage });
    },
    setAttachments(cid, items) {
      attachmentsByCascade.set(cid, [...items]);
    },
    switchConversation(nextCid, { text = '', usage = { usedPercent: 15, usedTokens: 40_000, maxTokens: 1_000_000, compactedPending: false }, attachments = [] } = {}) {
      cascadeId = nextCid;
      if (!usageByCascade.has(nextCid)) usageByCascade.set(nextCid, { ...usage });
      if (!attachmentsByCascade.has(nextCid)) attachmentsByCascade.set(nextCid, [...attachments]);
      lexical.setText(text);
    },
    pressEnter(opts = {}) {
      const ev = new FakeKeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, ...opts });
      editorEl.dispatchEvent(ev);
      return ev;
    },
    pressEscape() {
      const ev = new FakeKeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27 });
      editorEl.dispatchEvent(ev);
      return ev;
    },
    clickSend() {
      const ev = new FakeEvent('click', { bubbles: true, cancelable: true });
      sendBtn.dispatchEvent(ev);
      return ev;
    },
    reInject(nextConfig, nextBuildHash = buildHash) {
      const src = buildRendererScript({ ...FAST_VM_CONFIG, ...nextConfig }, { buildHash: nextBuildHash });
      vm.runInContext(src, ctx);
    },
    destroy() {
      try { sandbox.__ptModAutoCompact?.dispose?.({ restoreDraft: false }); } catch {}
      for (const id of activeTimeouts) clearTimeout(id);
      for (const id of activeIntervals) clearInterval(id);
      activeTimeouts.clear();
      activeIntervals.clear();
    },
  };

  return api;
}

// ============================================================================
// 4. Actual Generated Renderer node:vm Harness Tests (Tests A - J)
// ============================================================================
describe('4. Generated Renderer node:vm Harness Tests', { concurrency: 6 }, () => {
  it('Test A (Native /compact Pill): inserts real beautifulMention + focusPrompt, never plain "/compact", restores draft+attachments, sends once, clears backup', async (t) => {
    const attachments = [{ id: 'img-1', name: 'arch.png', mimeType: 'image/png' }];
    const harness = createRendererHarness({
      config: {
        mode: 'auto',
        autoResend: true,
        focusPrompt: 'preserve\x00file paths and API contracts',
        persistDraftBackup: true,
      },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000, compactedPending: false },
      initialText: 'Please refactor the parser module',
      initialAttachments: attachments,
    });
    t.after(() => harness.destroy());

    const ev = harness.pressEnter();
    assert.equal(ev.defaultPrevented, true, 'Mode A should intercept initial submit');

    await waitFor(() => harness.submissions.length >= 2 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'two-phase compaction + resend completion',
    });

    assert.equal(harness.submissions.length, 2);

    // Phase 1: Native /compact beautifulMention pill (NEVER plain text "/compact")
    const compactSub = harness.submissions[0];
    assert.equal(compactSub.isCompactPill, true);
    assert.equal(compactSub.isPlainCompactText, false);
    assert.equal(compactSub.mentionNode.type, 'beautifulMention');
    assert.equal(compactSub.mentionNode.trigger, '/');
    assert.equal(compactSub.mentionNode.value, 'compact');
    const parsedScope = JSON.parse(compactSub.mentionNode.data.data);
    assert.equal(parsedScope.slashCommand.info.name, 'compact');
    assert.equal(parsedScope.slashCommand.info.type, 'SLASH_COMMAND_TYPE_SYSTEM');
    // Focus prompt appended as sibling text node
    const textSibling = compactSub.flatNodes.find(n => n.type === 'text');
    assert.ok(textSibling, 'focusPrompt text node should be appended after compact pill');
    assert.equal(textSibling.text, ' preserve file paths and API contracts');
    // Attachments were temporarily cleared before sending /compact
    assert.equal(compactSub.attachments.length, 0);

    // Phase 2: Original message + attachments restored identically and sent ONCE
    const resendSub = harness.submissions[1];
    assert.equal(resendSub.isCompactPill, false);
    assert.equal(resendSub.text, 'Please refactor the parser module');
    assert.deepEqual(resendSub.attachments, attachments);

    // Backup cleared after send receipt confirmed
    assert.equal(harness.storage.getItem('ptmod:auto-compact:draft:conv-a'), null);

    // Ok toast displayed
    const toast = harness.doc.querySelector('[data-testid="ptmod-auto-compact-toast"]');
    assert.ok(toast, 'success toast should be mounted');
    assert.equal(toast.getAttribute('data-tone'), 'ok');
    assert.equal(harness.sandbox.__ptModAutoCompact.getState().convState.compactionsCount, 1);
  });

  it('Test B (Cancel during 100ms pre-resend settle): prevents second submit and leaves draft restored', async (t) => {
    let clickedCancelDuringSettle = false;
    let harnessRef = null;

    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Do not send me if cancelled',
      initialAttachments: [{ id: 'att-b', name: 'spec.md' }],
      onSetEditorState(state) {
        // Triggered right when restoreDraft() restores snapshot just before the 100ms pre-resend settle sleep
        if (!clickedCancelDuringSettle && state._root.getTextContent() === 'Do not send me if cancelled') {
          const cancelBtn = harnessRef?.doc.querySelector('[data-testid="ptmod-auto-compact-cancel"]');
          if (cancelBtn) {
            clickedCancelDuringSettle = true;
            cancelBtn.click();
          }
        }
      },
    });
    harnessRef = harness;
    t.after(() => harness.destroy());

    harness.pressEnter();

    await waitFor(() => clickedCancelDuringSettle && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'cancel during 100ms pre-resend settle',
    });

    assert.equal(clickedCancelDuringSettle, true);
    const nonCompactSubmits = harness.submissions.filter(s => !s.isCompactPill);
    assert.equal(nonCompactSubmits.length, 0, 'original message must be sent 0 times');
    assert.equal(harness.lexical.getText(), 'Do not send me if cancelled');
    assert.deepEqual(harness.box.getMediaAttachments(), [{ id: 'att-b', name: 'spec.md' }]);
  });

  it('Test C (Ignored resend): no-op resend times out receipt, preserves backup, and warns instead of claiming sent', async (t) => {
    const harness = createRendererHarness({
      config: {
        mode: 'auto',
        autoResend: true,
        persistDraftBackup: true,
        sendReceiptTimeoutMs: 500,
      },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Resend ignored by host',
      onMessageSubmit() {
        // Host ignores submit: does NOT clear editor and does NOT become busy!
      },
    });
    t.after(() => harness.destroy());

    harness.pressEnter();

    await waitFor(() => harness.submissions.length >= 2 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'ignored resend receipt timeout',
    });

    assert.equal(harness.submissions.length, 2);
    // Backup MUST NOT be deleted when receipt timed out
    const backupRaw = harness.storage.getItem('ptmod:auto-compact:draft:conv-a');
    assert.ok(backupRaw, 'draft backup must remain in localStorage after ignored resend');
    assert.equal(JSON.parse(backupRaw).text, 'Resend ignored by host');

    // Toast warns cleanly instead of claiming sent
    const toast = harness.doc.querySelector('[data-testid="ptmod-auto-compact-toast"]');
    assert.ok(toast);
    assert.equal(toast.getAttribute('data-tone'), 'warn');
    assert.ok(toast.textContent.includes('未收到宿主发送回执'), `unexpected toast: ${toast.textContent}`);
    assert.ok(!toast.textContent.includes('并自动发出原消息'));
  });

  it('Test D (autoResend: false): restores draft after clean drop, does NOT auto-send, keeps circuitOpen false', async (t) => {
    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: false },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Manual send after compact',
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 20, usedTokens: 80_000, maxTokens: 1_000_000, compactedPending: false });
        }, 220);
      },
    });
    t.after(() => harness.destroy());

    harness.pressEnter();

    await waitFor(() => harness.submissions.length >= 1 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'autoResend=false completion',
    });

    assert.equal(harness.submissions.length, 1, 'only /compact should be submitted');
    assert.equal(harness.submissions[0].isCompactPill, true);
    assert.equal(harness.lexical.getText(), 'Manual send after compact');
    assert.equal(harness.sandbox.__ptModAutoCompact.getState().convState.circuitOpen, false);
  });

  it('Test E (Missing token metric after token trigger): treated as uncertain, NOT auto-resent, draft restored', async (t) => {
    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true, postIdleMetricWaitMs: 500 },
      initialUsage: { usedPercent: 35, usedTokens: 350_000, maxTokens: 1_000_000, compactedPending: false },
      initialText: 'Token triggered message',
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          // Token metric goes missing after token-based trigger!
          api.setUsage(rec.cascadeId, { usedPercent: 20, usedTokens: null, maxTokens: 1_000_000, compactedPending: false });
        }, 220);
      },
    });
    t.after(() => harness.destroy());

    harness.pressEnter();

    await waitFor(() => harness.submissions.length >= 1 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'missing token metric uncertain handling',
    });

    assert.equal(harness.submissions.length, 1, 'must NOT auto-resend on missing triggered metric');
    assert.equal(harness.lexical.getText(), 'Token triggered message');
    const toast = harness.doc.querySelector('[data-testid="ptmod-auto-compact-toast"]');
    assert.ok(toast);
    assert.equal(toast.getAttribute('data-tone'), 'warn');
    assert.ok(toast.textContent.includes('missing-triggered-metric'), `unexpected toast: ${toast.textContent}`);
    assert.equal(harness.sandbox.__ptModAutoCompact.getState().convState.circuitOpen, false);
  });

  it('Test F (Conversation switch mid-compaction): does NOT block Enter/Click in chat B and chat A draft NEVER leaks into chat B', async (t) => {
    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      initialCascadeId: 'conv-a',
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Secret draft belonging only to chat A',
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 85_000, maxTokens: 1_000_000, compactedPending: false });
        }, 250);
      },
    });
    t.after(() => harness.destroy());

    // Start compaction on chat A
    const evA = harness.pressEnter();
    assert.equal(evA.defaultPrevented, true);

    await waitFor(() => harness.submissions.length === 1 && harness.runningConversations.has('conv-a'), {
      timeoutMs: 3000,
      label: 'chat A compacting busy',
    });

    // Switch to chat B while chat A is actively compacting
    harness.switchConversation('conv-b', {
      text: 'Hello chat B',
      usage: { usedPercent: 15, usedTokens: 40_000, maxTokens: 1_000_000 },
    });

    // Enter & Click in chat B MUST NOT be blocked
    const enterB = harness.pressEnter();
    assert.equal(enterB.defaultPrevented, false, 'Enter in chat B must not be blocked while chat A compacts');
    const clickB = harness.clickSend();
    assert.equal(clickB.defaultPrevented, false, 'Send click in chat B must not be blocked while chat A compacts');

    // Wait for chat A's compaction to finish in background
    await waitFor(() => !harness.runningConversations.has('conv-a'), { timeoutMs: 3000, label: 'chat A idle' });
    await waitMs(600);

    // Chat A draft MUST NEVER leak into chat B composer or be auto-sent
    assert.equal(harness.lexical.getText(), 'Hello chat B');
    assert.equal(harness.submissions.length, 1, 'chat A must not auto-send after user switched away');

    // Even clicking the toast's Restore button while on chat B must refuse to leak chat A's draft into chat B
    const restoreBtn = harness.doc.querySelector('[data-testid="ptmod-auto-compact-restore"]');
    if (restoreBtn) {
      restoreBtn.click();
      assert.equal(harness.lexical.getText(), 'Hello chat B');
    }
  });

  it('Test G (Attachment protection): new attachment added while waiting aborts auto-resend and does not overwrite user attachments', async (t) => {
    const newUserAttachment = { id: 'user-added-img', name: 'fresh-screenshot.png' };
    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Original message with old attachment',
      initialAttachments: [{ id: 'old-att', name: 'old.png' }],
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        // User attaches a brand-new image while compaction is running
        setTimeout(() => {
          api.setAttachments(rec.cascadeId, [newUserAttachment]);
        }, 40);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 85_000, maxTokens: 1_000_000, compactedPending: false });
        }, 220);
      },
    });
    t.after(() => harness.destroy());

    harness.pressEnter();

    await waitFor(() => harness.submissions.length >= 1 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'attachment protection abort',
    });

    assert.equal(harness.submissions.length, 1, 'auto-resend must abort when user added a new attachment');
    assert.deepEqual(harness.box.getMediaAttachments(), [newUserAttachment], 'must NOT overwrite user-added attachments');
    const toast = harness.doc.querySelector('[data-testid="ptmod-auto-compact-toast"]');
    assert.ok(toast);
    assert.equal(toast.getAttribute('data-tone'), 'warn');
  });

  it('Test H (Mode B confirm): leaves draft+attachments untouched, Escape dismisses (0 submits), 本次直接发送 submits once, 压缩后发送 runs Mode A', async (t) => {
    const initialAtts = [{ id: 'doc-1', name: 'notes.pdf' }];
    const harness = createRendererHarness({
      config: { mode: 'confirm', autoResend: true },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Confirm mode message',
      initialAttachments: initialAtts,
    });
    t.after(() => harness.destroy());

    // 1) Pressing Enter mounts confirm banner and leaves draft + attachments completely untouched
    const ev1 = harness.pressEnter();
    assert.equal(ev1.defaultPrevented, true);
    assert.ok(harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm"]'));
    assert.equal(harness.lexical.getText(), 'Confirm mode message');
    assert.deepEqual(harness.box.getMediaAttachments(), initialAtts);
    assert.equal(harness.submissions.length, 0);

    // 2) Pressing Escape dismisses banner with 0 submits
    harness.pressEscape();
    assert.equal(harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm"]'), null);
    assert.equal(harness.submissions.length, 0);
    assert.equal(harness.lexical.getText(), 'Confirm mode message');

    // 3) Re-trigger confirm and click "本次直接发送" -> submits ONCE without compacting
    const ev2 = harness.pressEnter();
    assert.equal(ev2.defaultPrevented, true);
    const sendNowBtn = harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm-send-now"]');
    assert.ok(sendNowBtn);
    sendNowBtn.click();

    assert.equal(harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm"]'), null);
    assert.equal(harness.submissions.length, 1);
    assert.equal(harness.submissions[0].isCompactPill, false);
    assert.equal(harness.submissions[0].text, 'Confirm mode message');
    assert.deepEqual(harness.submissions[0].attachments, initialAtts);

    // 4) Next message (after 300ms bypassUntilMs window) MUST still prompt confirm (no leaked bypassOnce!),
    //    then clicking "压缩后发送" runs full Mode A two-phase flow!
    await waitMs(350);
    harness.lexical.setText('Second message after send-now');
    harness.setAttachments('conv-a', initialAtts);
    const ev3 = harness.pressEnter();
    assert.equal(ev3.defaultPrevented, true, 'next send after 本次直接发送 must still trigger confirm banner');
    const compactSendBtn = harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm-compact-send"]');
    assert.ok(compactSendBtn, 'confirm banner should mount for subsequent message');
    compactSendBtn.click();

    await waitFor(() => harness.submissions.length >= 3 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'Mode B 压缩后发送 full Mode A flow',
    });

    assert.equal(harness.submissions[1].isCompactPill, true);
    assert.equal(harness.submissions[2].isCompactPill, false);
    assert.equal(harness.submissions[2].text, 'Second message after send-now');
    assert.deepEqual(harness.submissions[2].attachments, initialAtts);
  });

  it('Test I (Opt-in localStorage backup & TTL purge + in-UI setConfig / bridge save without disposing running jobs)', async (t) => {
    const expiredTs = Date.now() - 11 * 60 * 1000;
    const freshTs = Date.now() - 30 * 1000;

    // Part 1: Default persistDraftBackup=false writes nothing and purges pre-existing backups
    const hOptOut = createRendererHarness({
      config: { mode: 'auto', persistDraftBackup: false },
      seedLocalStorage: {
        'ptmod:auto-compact:draft:conv-old': { jobId: 'j1', cascadeId: 'conv-old', text: 'stale', savedAt: freshTs },
      },
      onCompactSubmit(rec, api) {
        // Check localStorage right during active job: must NOT have written backup!
        assert.equal(api.storage.getItem('ptmod:auto-compact:draft:conv-a'), null);
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000 });
        }, 220);
      },
    });
    t.after(() => hOptOut.destroy());
    assert.equal(hOptOut.storage.getItem('ptmod:auto-compact:draft:conv-old'), null, 'persistDraftBackup=false purges existing backups');
    hOptOut.pressEnter();
    await waitFor(() => hOptOut.submissions.length >= 2 && !hOptOut.sandbox.__ptModAutoCompact.getState().activeJob, { timeoutMs: 4000 });

    // Part 2: persistDraftBackup=true purges expired TTL (>10min), keeps fresh backup,
    //         and in-UI bridge save + setConfig / same-hash re-injection do NOT dispose a running job!
    const hOptIn = createRendererHarness({
      config: { mode: 'auto', persistDraftBackup: true, percentThreshold: 60 },
      seedLocalStorage: {
        'ptmod:auto-compact:draft:conv-expired': { jobId: 'exp', cascadeId: 'conv-expired', text: 'too old', savedAt: expiredTs },
        'ptmod:auto-compact:draft:conv-fresh': { jobId: 'fr', cascadeId: 'conv-fresh', text: 'still valid', savedAt: freshTs },
      },
      initialText: 'Job running during config save',
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000 });
        }, 250);
      },
    });
    t.after(() => hOptIn.destroy());

    // Expired purged, fresh kept
    assert.equal(hOptIn.storage.getItem('ptmod:auto-compact:draft:conv-expired'), null);
    assert.ok(hOptIn.storage.getItem('ptmod:auto-compact:draft:conv-fresh'));

    // Open in-UI settings via badge gear button and save via __ptModAutoCompactBridge
    const gearBtn = hOptIn.doc.querySelector('[data-testid="ptmod-auto-compact-gear"]');
    assert.ok(gearBtn, 'badge gear button should be mounted when above threshold');
    gearBtn.click();
    const settingsPanel = hOptIn.doc.querySelector('[data-testid="ptmod-auto-compact-settings"]');
    assert.ok(settingsPanel, 'settings panel should open');
    const modeSelect = settingsPanel.querySelector('[data-testid="ptmod-auto-compact-mode-select"]');
    modeSelect.value = 'auto';
    modeSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    const saveBtn = settingsPanel.querySelector('[data-testid="ptmod-auto-compact-save"]');
    saveBtn.click();

    assert.equal(hOptIn.bridgePayloads.length, 1);
    const savedPayload = JSON.parse(hOptIn.bridgePayloads[0]);
    assert.equal(savedPayload.type, 'saveConfig');
    assert.equal(savedPayload.config.mode, 'auto');
    assert.equal(savedPayload.config.persistDraftBackup, true);

    // Start compaction job, then call setConfig AND re-inject with SAME buildHash mid-job!
    hOptIn.pressEnter();
    await waitFor(() => Boolean(hOptIn.sandbox.__ptModAutoCompact.getState().activeJob), { timeoutMs: 2000 });
    const jobIdBefore = hOptIn.sandbox.__ptModAutoCompact.getState().activeJob.id;
    assert.ok(hOptIn.storage.getItem('ptmod:auto-compact:draft:conv-a'), 'active job draft should be backed up');

    hOptIn.sandbox.__ptModAutoCompact.setConfig({ ...FAST_VM_CONFIG, persistDraftBackup: true, percentThreshold: 62 });
    hOptIn.reInject({ mode: 'auto', persistDraftBackup: true, percentThreshold: 64 });

    const jobAfterCfgUpdate = hOptIn.sandbox.__ptModAutoCompact.getState().activeJob;
    assert.ok(jobAfterCfgUpdate, 'running job must NOT be disposed by setConfig or same-hash re-injection');
    assert.equal(jobAfterCfgUpdate.id, jobIdBefore);
    assert.equal(jobAfterCfgUpdate.cancelled, false);
    assert.equal(hOptIn.sandbox.__ptModAutoCompact.config.percentThreshold, 64);

    await waitFor(() => hOptIn.submissions.length >= 2 && !hOptIn.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'job completes after mid-job setConfig',
    });
    assert.equal(hOptIn.submissions[1].text, 'Job running during config save');
  });

  it('Test J (Static security & manifest checks): valid JS, zero unsafe HTML/eval sinks, valid plugin.json < 32 KiB', () => {
    const script = buildRendererScript(DEFAULT_CONFIG, { buildHash: 'static-check' });
    // Must parse as valid JavaScript
    assert.doesNotThrow(() => new Function(script));

    // Must contain ZERO unsafe HTML or eval sinks
    for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'eval(']) {
      assert.equal(script.includes(forbidden), false, `generated renderer script must not contain ${forbidden}`);
    }

    // Valid plugin.json < 32 KiB
    const manifestPath = join(REPO_ROOT, 'plugin.json');
    const raw = readFileSync(manifestPath, 'utf8');
    assert.ok(Buffer.byteLength(raw, 'utf8') < 32 * 1024, 'plugin.json must be < 32 KiB');
    const manifest = JSON.parse(raw);
    assert.equal(manifest.name, 'agy-powertools-mods-auto-compact');
    assert.equal(typeof manifest.displayName, 'string');
    assert.ok(manifest.displayName.length > 0);
    assert.match(manifest.version, /^\d+\.\d+\.\d+/);
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.length > 0);
  });
});

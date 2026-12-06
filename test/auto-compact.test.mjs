import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  DEFAULT_CONFIG,
  FOCUS_PRESET_PROMPTS,
  FOCUS_PROMPT_MAX_LEN,
  VALID_FOCUS_PRESETS,
  evaluateCompactionResult,
  evaluateTrigger,
  hasUsageDroppedBelowHysteresis,
  loadConfigSafe,
  normalizeConfig,
  resolveEffectiveFocusPrompt,
  sanitizeFocusPrompt,
  writeConfigAtomic,
} from '../lib/config.mjs';
import { acquireSingleInstanceLock } from '../lib/lock.mjs';
import { connectCdp, isHubTarget, validateCdpWsUrl } from '../lib/cdp-client.mjs';
import { buildRendererScript, buildUnifiedProbeExpression, matchesModelTriggerLabel, readDomContextUsage } from '../lib/renderer-script.mjs';
import { computeEngineHash, createSidecarController, runDisposeAll, runProbe } from '../sidecars/auto-compact/main.mjs';
import { installPlugin } from '../scripts/install.mjs';
import { assertSafeRemovalPath, uninstallPlugin } from '../scripts/uninstall.mjs';
import { runPrivacyScan } from '../scripts/privacy-scan.mjs';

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

    const pendingEst = evaluateTrigger({ ...high, compactedPending: true }, cfg, null, baseNow);
    assert.equal(pendingEst.trigger, false);
    assert.equal(pendingEst.reason, 'pending-estimate');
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

    const cleanPendingBelow = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 350_000 },
      { usedPercent: 18, usedTokens: 90_000, compactedPending: true, source: 'post-compact-estimate' },
      cfg,
      true,
    );
    assert.equal(cleanPendingBelow.status, 'dropped');
    assert.equal(cleanPendingBelow.reason, 'post-compact-estimate');

    const quietBusyPendingBelow = evaluateCompactionResult(
      { usedPercent: 62, usedTokens: 305_000 },
      { usedPercent: 59, usedTokens: 295_000, compactedPending: true },
      cfg,
      true,
    );
    assert.equal(quietBusyPendingBelow.status, 'dropped');
    assert.equal(quietBusyPendingBelow.reason, 'post-compact-estimate');

    const pendingNoBusySigGain = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 350_000 },
      { usedPercent: 18, usedTokens: 90_000, compactedPending: true },
      cfg,
      false,
    );
    assert.equal(pendingNoBusySigGain.status, 'dropped');
    assert.equal(pendingNoBusySigGain.reason, 'post-compact-estimate');

    const pendingStillHigh = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 350_000 },
      { usedPercent: 65, usedTokens: 320_000, compactedPending: true },
      cfg,
      true,
    );
    assert.equal(pendingStillHigh.status, 'uncertain');
    assert.equal(pendingStillHigh.reason, 'pending-estimate');

    const pendingTinyNoBusy = evaluateCompactionResult(
      { usedPercent: 62, usedTokens: 305_000 },
      { usedPercent: 59, usedTokens: 295_000, compactedPending: true },
      cfg,
      false,
    );
    assert.equal(pendingTinyNoBusy.status, 'uncertain');
    assert.equal(pendingTinyNoBusy.reason, 'pending-estimate');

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

    // Observed busy + zero drop even below threshold -> uncertain (no-usage-drop)
    const noDrop = evaluateCompactionResult(
      { usedPercent: 55, usedTokens: 200_000 },
      { usedPercent: 55, usedTokens: 200_000 },
      cfg,
      true,
    );
    assert.equal(noDrop.status, 'uncertain');
    assert.equal(noDrop.reason, 'no-usage-drop');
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

    // sanitizeFocusPrompt strips control chars, collapses whitespace, caps to 500
    assert.equal(sanitizeFocusPrompt('a\x00b\x07c\x1fd\x7fe\n\tf'), 'a b c d e f');
    const longInput = 'x'.repeat(650);
    assert.equal(sanitizeFocusPrompt(longInput).length, FOCUS_PROMPT_MAX_LEN);
    assert.equal(FOCUS_PROMPT_MAX_LEN, 500);
    assert.equal(sanitizeFocusPrompt(null), '');

    // focusPreset built-in presets, legacy inference, and strict validation
    assert.deepEqual(VALID_FOCUS_PRESETS, ['none', 'coding', 'research', 'writing', 'custom']);
    assert.equal(resolveEffectiveFocusPrompt({ focusPreset: 'none', focusPrompt: 'ignored' }), '');
    assert.equal(resolveEffectiveFocusPrompt({ focusPreset: 'coding' }), FOCUS_PRESET_PROMPTS.coding);
    assert.equal(resolveEffectiveFocusPrompt({ focusPreset: 'research' }), FOCUS_PRESET_PROMPTS.research);
    assert.equal(resolveEffectiveFocusPrompt({ focusPreset: 'writing' }), FOCUS_PRESET_PROMPTS.writing);
    assert.equal(resolveEffectiveFocusPrompt({ focusPreset: 'custom', focusPrompt: 'keep API types' }), 'keep API types');
    assert.equal(resolveEffectiveFocusPrompt({ focusPreset: 'coding' }, 'temporary override'), 'temporary override');
    assert.equal(normalizeConfig({ focusPrompt: 'legacy prompt' }).focusPreset, 'custom');
    assert.equal(normalizeConfig({ mode: 'bogus', autoResend: 'false' }).mode, 'off');
    assert.equal(normalizeConfig({ mode: 'bogus', autoResend: 'false' }).autoResend, false);

    // Invalid explicit config keys fail closed without leaking excerpts in error
    writeFileSync(join(dir, 'config.json'), '{"mode":"invalid-secret-text","autoResend":"false"}', 'utf8');
    const badMode = loadConfigSafe(dir, null);
    assert.equal(badMode.ok, false);
    assert.equal(badMode.config.mode, 'off');
    assert.equal(badMode.error.includes('invalid-secret-text'), false);

    writeFileSync(join(dir, 'config.json'), '{"focusPreset":"bogus"}', 'utf8');
    const badPreset = loadConfigSafe(dir, null);
    assert.equal(badPreset.ok, false);
    assert.equal(badPreset.config.mode, 'off');
    assert.equal(badPreset.error, 'INVALID_CONFIG_FOCUS_PRESET');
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

  it('tracks lock.lost when another owner takes over after stale expiry', (t) => {
    const dir = makeTempDir('auto-compact-lock-lost-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_700_000_000_000;
    const ownerA = acquireSingleInstanceLock(dir, { pid: 70001, now: () => clock, isPidAlive: () => true });
    assert.equal(ownerA.acquired, true);
    assert.equal(ownerA.lost, false);

    clock += 30_000;
    const ownerB = acquireSingleInstanceLock(dir, { pid: 70002, now: () => clock, isPidAlive: () => true, staleMs: 20_000 });
    assert.equal(ownerB.acquired, true);

    assert.equal(ownerA.touch(), false);
    assert.equal(ownerA.lost, true);
    assert.equal(ownerB.touch(), true);
    ownerA.release();
    assert.equal(existsSync(ownerB.lockPath), true);
    ownerB.release();
  });

  it('guards touch() and release() behind guardDir without clobbering recovered token', (t) => {
    const dir = makeTempDir('auto-compact-lock-guard-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_700_000_000_000;
    const ownerA = acquireSingleInstanceLock(dir, {
      pid: 71001,
      now: () => clock,
      isPidAlive: () => true,
      guardStaleMs: 60_000,
    });
    assert.equal(ownerA.acquired, true);

    // While guardDir is actively held by another process, touch() returns false without setting lost=true
    const guardDir = join(dir, '.runtime.lock.json.acquire.lock');
    mkdirSync(guardDir, { mode: 0o700 });
    assert.equal(ownerA.touch(), false);
    assert.equal(ownerA.lost, false);
    rmSync(guardDir, { recursive: true, force: true });

    // Once stale lock is taken over by ownerB, ownerA.touch() detects token mismatch, sets lost=true, and preserves ownerB
    clock += 30_000;
    const ownerB = acquireSingleInstanceLock(dir, {
      pid: 71002,
      now: () => clock,
      isPidAlive: () => true,
      staleMs: 20_000,
    });
    assert.equal(ownerB.acquired, true);
    assert.equal(ownerA.touch(), false);
    assert.equal(ownerA.lost, true);
    ownerA.release();
    const rec = JSON.parse(readFileSync(ownerB.lockPath, 'utf8'));
    assert.equal(rec.token, ownerB.token);
    ownerB.release();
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
    assert.equal(isHubTarget({ type: 'page', url: 'http://localhost:3000/admin', webSocketDebuggerUrl: ws }), false);
  });

  it('connectCdp rejects missing or invalid expectedPort before connecting', async () => {
    await assert.rejects(
      () => connectCdp('ws://127.0.0.1:9222/devtools/page/1', { WebSocketImpl: class {} }),
      /Refused untrusted CDP WebSocket URL/,
    );
    await assert.rejects(
      () => connectCdp('ws://127.0.0.1:9222/devtools/page/1', { expectedPort: 0, WebSocketImpl: class {} }),
      /Refused untrusted CDP WebSocket URL/,
    );
  });

  it('createSidecarController manages attach, context trust, route changes, transient errors, config updates, malformed config, uninstall stop, and stop cleanly', async (t) => {
    const dir = makeTempDir('auto-compact-sidecar-');
    const manifestDir = makeTempDir('auto-compact-manifest-');
    const manifestPath = join(manifestDir, 'plugin.json');
    writeFileSync(manifestPath, '{"name":"agy-powertools-mods-auto-compact"}\n', 'utf8');
    t.after(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(manifestDir, { recursive: true, force: true });
    });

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
    const devServerTarget = {
      id: 'target-dev',
      type: 'page',
      title: 'Local Admin App',
      url: 'http://localhost:3000/',
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/target-dev`,
    };
    let fetchBehavior = () => ({ ok: true, targets: [currentTarget, devServerTarget], error: '' });

    let nextDocId = 1;
    const mockClients = [];
    let lockReleased = false;
    let lockTouches = 0;

    const controller = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      installManifestPath: manifestPath,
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
        const isDevServer = wsUrl.endsWith('/target-dev');
        const frameId = isDevServer ? 'frame-dev' : 'frame-hub';

        const client = {
          wsUrl,
          opts,
          calls,
          activeNewDocIds,
          get closed() { return closed; },
          async send(method, params = {}) {
            calls.push({ method, params });
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: frameId, url: isDevServer ? 'http://localhost:3000/' : currentTarget.url } } };
            }
            if (method === 'Page.enable') return {};
            if (method === 'Runtime.enable') {
              opts?.onEvent?.('Runtime.executionContextCreated', {
                context: {
                  id: 1,
                  origin: isDevServer ? 'http://localhost:3000' : 'http://127.0.0.1:3000',
                  auxData: { isDefault: true, type: 'default', frameId },
                },
              });
              return {};
            }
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
              if (expr.includes('globalThis.__ptModAutoCompact?.onBridgeSaveResult?.(')) {
                return { result: { value: undefined } };
              }
              if (expr.includes('globalThis.__ptModAutoCompact?.dispose?.(')) {
                injectedHash = null;
                return { result: { value: { ok: true } } };
              }
              if (expr.includes('.surface-composer-card') && !expr.includes('globalThis.__ptModAutoCompact =')) {
                return { result: { value: !isDevServer } };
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

    // 1) Initial attach: Hub attaches, non-Hub localhost dev server is REJECTED before addBinding/addScript!
    await controller.tick();
    assert.equal(controller.clientCount, 1);
    const hubClient = mockClients.find(c => c.wsUrl.endsWith('/target-1'));
    const devClient = mockClients.find(c => c.wsUrl.endsWith('/target-dev'));
    assert.ok(hubClient);
    assert.ok(devClient);
    assert.equal(devClient.closed, true);
    assert.equal(devClient.calls.filter(c => c.method === 'Runtime.addBinding').length, 0);
    assert.equal(devClient.calls.filter(c => c.method === 'Page.addScriptToEvaluateOnNewDocument').length, 0);
    assert.ok(lockTouches >= 1);

    const client = hubClient;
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
    fetchBehavior = () => ({ ok: true, targets: [currentTarget], error: '' });
    await controller.tick();
    assert.equal(controller.clientCount, 1);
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

    // 3) Transient fetchTargets error ({ ok: false }) MUST preserve existing client connection,
    //    AND config change observed during failed poll reconciles on next healthy poll!
    const cfgPath = join(dir, 'config.json');
    const prevMtime0 = statSync(cfgPath).mtimeMs;
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 57, tokenThreshold: 225_000 });
    utimesSync(cfgPath, new Date(prevMtime0 + 1500), new Date(prevMtime0 + 1500));
    fetchBehavior = () => ({ ok: false, targets: [], error: 'ECONNRESET' });
    await controller.tick();
    assert.equal(controller.clientCount, 1);
    assert.equal(client.closed, false);

    // Restore healthy target listing -> must reconcile the pending 57% update!
    fetchBehavior = () => ({ ok: true, targets: [currentTarget], error: '' });
    await controller.tick();
    assert.ok(client.calls.some(c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('"percentThreshold":57')));

    // 4) Config file edit -> updates via setConfig(...) and removes old newDocScriptId before adding replacement
    const prevMtime = statSync(cfgPath).mtimeMs;
    const callCountBeforeCfg = client.calls.length;
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 55, tokenThreshold: 220_000 });
    const nextTime = new Date(prevMtime + 2000);
    utimesSync(cfgPath, nextTime, nextTime);

    await controller.tick();
    const cfgCalls = client.calls.slice(callCountBeforeCfg);
    const removeIdx = cfgCalls.findIndex(
      c => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params.identifier === 'doc-script-2',
    );
    const reAddIdx = cfgCalls.findIndex(c => c.method === 'Page.addScriptToEvaluateOnNewDocument');
    const setCfgCalls = cfgCalls.filter(
      c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('setConfig?.('),
    );
    assert.ok(removeIdx >= 0, 'should remove previous newDocScriptId');
    assert.ok(reAddIdx > removeIdx, 'should register replacement after removing old newDocScriptId');
    assert.equal(setCfgCalls.length, 1);
    assert.ok(setCfgCalls[0].params.expression.includes('"percentThreshold":55'));
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-3']);

    // Second edit verifies NO accumulation of stale registrations
    const mtime2 = statSync(cfgPath).mtimeMs;
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 58, tokenThreshold: 230_000 });
    const nextTime2 = new Date(mtime2 + 2000);
    utimesSync(cfgPath, nextTime2, nextTime2);
    await controller.tick();
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-4']);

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
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-4']);

    // 5a) Spoofed executionContextId in Runtime.bindingCalled MUST be rejected!
    client.opts.onEvent('Runtime.bindingCalled', {
      name: '__ptModAutoCompactBridge',
      executionContextId: 999,
      payload: JSON.stringify({
        type: 'saveConfig',
        requestId: 'spoof-1',
        config: { mode: 'off', percentThreshold: 91 },
      }),
    });
    await waitMs(40);
    assert.equal(loadConfigSafe(dir, null).ok, false, 'spoofed context must not overwrite config.json');

    // 5b) Verified top-frame executionContextId (1) saves config atomically, sends ack, and rotates newDocScriptId
    const callCountBeforeBridge = client.calls.length;
    client.opts.onEvent('Runtime.bindingCalled', {
      name: '__ptModAutoCompactBridge',
      executionContextId: 1,
      payload: JSON.stringify({
        type: 'saveConfig',
        requestId: 'req-ok-1',
        config: { mode: 'confirm', percentThreshold: 66, tokenThreshold: 260_000, focusPreset: 'coding' },
      }),
    });
    await waitFor(
      () => client.calls.slice(callCountBeforeBridge).some(
        c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('"percentThreshold":66'),
      ),
      { timeoutMs: 2000, label: 'bridge saveConfig push' },
    );
    assert.ok(
      client.calls.slice(callCountBeforeBridge).some(
        c => c.method === 'Runtime.evaluate' && String(c.params.expression).includes('onBridgeSaveResult?.("req-ok-1", true'),
      ),
    );
    assert.deepEqual([...client.activeNewDocIds], ['doc-script-5']);
    const persisted = loadConfigSafe(dir, null);
    assert.equal(persisted.ok, true);
    assert.equal(persisted.config.percentThreshold, 66);
    assert.equal(persisted.config.focusPreset, 'coding');

    // 6) Removing plugin.json (uninstalled) triggers dispose & stop cleanly on next tick!
    let exitReason = '';
    const uninstallCtrl = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      installManifestPath: manifestPath,
      readPort: () => port,
      verifyBrowser: async () => ({ ok: true, browser: 'Chrome/130' }),
      fetchTargets: async () => ({ ok: true, targets: [], error: '' }),
      acquireLock: () => ({ acquired: true, lost: false, touch: () => true, release: () => {} }),
      onLifecycleExit(reason) { exitReason = reason; },
    });
    rmSync(manifestPath, { force: true });
    await uninstallCtrl.tick();
    assert.equal(exitReason, 'uninstalled');

    // 7) stop({ disposeRenderers: true }) removes newDocScriptId and calls dispose({ restoreDraft: true })
    const callCountBeforeStop = client.calls.length;
    await controller.stop({ disposeRenderers: true });
    const stopCalls = client.calls.slice(callCountBeforeStop);
    assert.ok(
      stopCalls.some(c => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params.identifier === 'doc-script-5'),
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
      cdpConnect: async (_wsUrl, opts) => ({
        closed: false,
        async send(method, params = {}) {
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'f-bad', url: 'http://127.0.0.1:3000/c/boot' } } };
          }
          if (method === 'Runtime.enable') {
            opts?.onEvent?.('Runtime.executionContextCreated', {
              context: { id: 1, origin: 'http://127.0.0.1:3000', auxData: { isDefault: true, type: 'default', frameId: 'f-bad' } },
            });
            return {};
          }
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            injectedSources.push(String(params.source || ''));
            return { identifier: 'bad-doc-1' };
          }
          if (method === 'Runtime.evaluate') {
            if (String(params.expression || '').includes('.surface-composer-card')) {
              return { result: { value: true } };
            }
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

  it('runProbe on a brand-new empty temp dataDir writes ZERO files and redacts focusPrompt/convState by default', async (t) => {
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

    // Cold read on malformed config.json fails closed to mode='off' in probe too!
    const badCfgDir = makeTempDir('auto-compact-probe-badcfg-');
    t.after(() => rmSync(badCfgDir, { recursive: true, force: true }));
    writeFileSync(join(badCfgDir, 'config.json'), '{"mode":"invalid"}', 'utf8');
    const res3 = await runProbe({ dataDir: badCfgDir, env });
    assert.equal(res3.configOk, false);
    assert.equal(res3.configError, 'INVALID_CONFIG_MODE');
  });

  it('computeEngineHash changes when script body or version changes', () => {
    const baseHash = computeEngineHash('1.0.0');
    assert.match(baseHash, /^[0-9a-f]{16}$/);
    const hA = computeEngineHash('1.0.0', '(() => { return "a"; })()');
    const hB = computeEngineHash('1.0.0', '(() => { return "b"; })()');
    const hVer = computeEngineHash('1.0.1', '(() => { return "a"; })()');
    assert.match(hA, /^[0-9a-f]{16}$/);
    assert.notEqual(hA, hB);
    assert.notEqual(hA, hVer);
  });

  it('createSidecarController caches non-Hub DOM probe failures for 30s and invalidates on URL change', async (t) => {
    const dir = makeTempDir('auto-compact-neg-cache-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeConfigAtomic(dir, { mode: 'confirm' });

    let fakeNow = 10_000;
    let connectCalls = 0;
    let probeShouldPass = false;
    const devTarget = {
      id: 'target-dev-cache',
      type: 'page',
      title: 'Dev App',
      url: 'http://localhost:3000/page-1',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/target-dev-cache',
    };

    const controller = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      now: () => fakeNow,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true, browser: 'Chrome/130' }),
      fetchTargets: async () => ({ ok: true, targets: [devTarget], error: '' }),
      acquireLock: () => ({ acquired: true, lost: false, touch: () => true, release: () => {} }),
      cdpConnect: async (_wsUrl, opts) => {
        connectCalls += 1;
        let closed = false;
        return {
          get closed() { return closed; },
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'f-dev', url: devTarget.url } } };
            }
            if (method === 'Runtime.enable') {
              opts?.onEvent?.('Runtime.executionContextCreated', {
                context: { id: 1, origin: 'http://localhost:3000', auxData: { isDefault: true, type: 'default', frameId: 'f-dev' } },
              });
              return {};
            }
            if (method === 'Page.addScriptToEvaluateOnNewDocument') {
              return { identifier: 'doc-dev-1' };
            }
            if (method === 'Runtime.evaluate') {
              const expr = String(params.expression || '');
              if (expr.includes('.surface-composer-card') && !expr.includes('globalThis.__ptModAutoCompact =')) {
                return { result: { value: probeShouldPass } };
              }
              return { result: { value: false } };
            }
            return {};
          },
          close() { closed = true; opts?.onClose?.(); },
        };
      },
    });
    t.after(() => controller.stop({ disposeRenderers: false }));

    // Tick 1: DOM probe fails -> target cached for 30s
    await controller.tick();
    assert.equal(connectCalls, 1);
    assert.equal(controller.clientCount, 0);

    // Tick 2 within 30s with same URL -> skipped without cdpConnect
    fakeNow += 15_000;
    await controller.tick();
    assert.equal(connectCalls, 1);

    // Tick 3 with changed URL -> negative cache invalidated immediately
    fakeNow += 5_000;
    devTarget.url = 'http://localhost:3000/page-2';
    await controller.tick();
    assert.equal(connectCalls, 2);
    assert.equal(controller.clientCount, 0);

    // Tick 4 within 30s of Tick 3 -> skipped again
    fakeNow += 29_000;
    await controller.tick();
    assert.equal(connectCalls, 2);

    // Tick 5 after 30s TTL expiry -> re-probed and attached once probe passes
    fakeNow += 2_000;
    probeShouldPass = true;
    await controller.tick();
    assert.equal(connectCalls, 3);
    assert.equal(controller.clientCount, 1);
  });

  it('createSidecarController serializes syncEntryDocumentScriptAndConfig per entry via syncChain', async (t) => {
    const dir = makeTempDir('auto-compact-sync-chain-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 60 });

    const target = {
      id: 'target-serial',
      type: 'page',
      title: 'Antigravity Hub',
      url: 'http://127.0.0.1:3000/c/s1',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/target-serial',
    };

    let nextDocId = 1;
    const activeNewDocIds = new Set();
    const events = [];
    let clientRef = null;
    let clientOpts = null;
    let releaseFirstRemove = null;
    let holdFirstRemove = false;

    const controller = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true, browser: 'Chrome/130' }),
      fetchTargets: async () => ({ ok: true, targets: [target], error: '' }),
      acquireLock: () => ({ acquired: true, lost: false, touch: () => true, release: () => {} }),
      cdpConnect: async (_wsUrl, opts) => {
        clientOpts = opts;
        let injectedHash = null;
        let closed = false;
        clientRef = {
          get closed() { return closed; },
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'f-s1', url: target.url } } };
            }
            if (method === 'Runtime.enable') {
              opts?.onEvent?.('Runtime.executionContextCreated', {
                context: { id: 1, origin: 'http://127.0.0.1:3000', auxData: { isDefault: true, type: 'default', frameId: 'f-s1' } },
              });
              return {};
            }
            if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
              events.push(`remove:start:${params.identifier}`);
              if (holdFirstRemove) {
                holdFirstRemove = false;
                await new Promise(resolve => { releaseFirstRemove = resolve; });
              }
              activeNewDocIds.delete(params.identifier);
              events.push(`remove:done:${params.identifier}`);
              return {};
            }
            if (method === 'Page.addScriptToEvaluateOnNewDocument') {
              const id = `doc-${nextDocId++}`;
              activeNewDocIds.add(id);
              events.push(`add:${id}`);
              return { identifier: id };
            }
            if (method === 'Runtime.evaluate') {
              const expr = String(params.expression || '');
              if (expr.includes('?.buildHash ===')) {
                const match = expr.match(/===\s*"([^"]+)"/);
                return { result: { value: injectedHash === (match ? match[1] : '') } };
              }
              if (expr.includes('globalThis.__ptModAutoCompact?.setConfig?.(')) {
                const m = expr.match(/"percentThreshold":(\d+)/);
                events.push(`setConfig:${m ? m[1] : '?'}`);
                return { result: { value: true } };
              }
              if (expr.includes('.surface-composer-card') && !expr.includes('globalThis.__ptModAutoCompact =')) {
                return { result: { value: true } };
              }
              const m = expr.match(/"buildHash":"([^"]+)"/);
              if (m) injectedHash = m[1];
              return { result: { value: undefined } };
            }
            return {};
          },
          close() { closed = true; opts?.onClose?.(); },
        };
        return clientRef;
      },
    });
    t.after(() => controller.stop({ disposeRenderers: false }));

    await controller.tick();
    assert.deepEqual([...activeNewDocIds], ['doc-1']);
    events.length = 0;

    // Trigger tick() config sync (percentThreshold=55) and pause on remove(doc-1)
    const cfgPath = join(dir, 'config.json');
    const prevMtime = statSync(cfgPath).mtimeMs;
    writeConfigAtomic(dir, { mode: 'confirm', percentThreshold: 55 });
    utimesSync(cfgPath, new Date(prevMtime + 2000), new Date(prevMtime + 2000));
    holdFirstRemove = true;

    const tickPromise = controller.tick();
    await waitFor(() => typeof releaseFirstRemove === 'function', { timeoutMs: 2000, label: 'paused removeScript' });

    // Concurrently trigger UI bridge save (percentThreshold=77) while tick's sync is in flight!
    clientOpts.onEvent('Runtime.bindingCalled', {
      name: '__ptModAutoCompactBridge',
      executionContextId: 1,
      payload: JSON.stringify({
        type: 'saveConfig',
        requestId: 'serial-1',
        config: { mode: 'confirm', percentThreshold: 77 },
      }),
    });
    await waitMs(30);
    // Bridge sync MUST NOT have started remove/add before first sync finished!
    assert.deepEqual(events, ['remove:start:doc-1']);

    releaseFirstRemove();
    await tickPromise;
    await waitFor(() => events.includes('setConfig:77'), { timeoutMs: 2000, label: 'serialized bridge sync completion' });

    assert.deepEqual(events, [
      'remove:start:doc-1',
      'remove:done:doc-1',
      'add:doc-2',
      'setConfig:55',
      'remove:start:doc-2',
      'remove:done:doc-2',
      'add:doc-3',
      'setConfig:77',
    ]);
    assert.deepEqual([...activeNewDocIds], ['doc-3']);
  });

  it('createSidecarController fails closed on Page.getFrameTree error, ignores subframe contexts, and stops after 3 consecutive touch() failures', async (t) => {
    const dir = makeTempDir('auto-compact-p1-6-7-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeConfigAtomic(dir, { mode: 'confirm' });

    const target = {
      id: 'target-frame-test',
      type: 'page',
      title: 'Antigravity Hub',
      url: 'http://127.0.0.1:3000/c/ft1',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/target-frame-test',
    };

    // 1) Page.getFrameTree failure rejects attach
    const ctrlBadTree = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true, browser: 'Chrome/130' }),
      fetchTargets: async () => ({ ok: true, targets: [target], error: '' }),
      acquireLock: () => ({ acquired: true, lost: false, touch: () => true, release: () => {} }),
      cdpConnect: async (_wsUrl, opts) => {
        let closed = false;
        return {
          get closed() { return closed; },
          async send(method) {
            if (method === 'Page.getFrameTree') throw new Error('getFrameTree failed');
            return {};
          },
          close() { closed = true; opts?.onClose?.(); },
        };
      },
    });
    t.after(() => ctrlBadTree.stop({ disposeRenderers: false }));
    await ctrlBadTree.tick();
    assert.equal(ctrlBadTree.clientCount, 0);

    // 2) Subframe executionContextCreated is ignored; only matching topFrameId is trusted
    let attachedClientOpts = null;
    let onlySubframe = true;
    const ctrlFrameGuard = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: true, browser: 'Chrome/130' }),
      fetchTargets: async () => ({ ok: true, targets: [target], error: '' }),
      acquireLock: () => ({ acquired: true, lost: false, touch: () => true, release: () => {} }),
      cdpConnect: async (_wsUrl, opts) => {
        attachedClientOpts = opts;
        let closed = false;
        return {
          get closed() { return closed; },
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') {
              return { frameTree: { frame: { id: 'frame-top', url: target.url } } };
            }
            if (method === 'Runtime.enable') {
              opts?.onEvent?.('Runtime.executionContextCreated', {
                context: { id: 99, origin: 'http://127.0.0.1:3000', auxData: { isDefault: true, type: 'default', frameId: 'frame-sub' } },
              });
              if (!onlySubframe) {
                opts?.onEvent?.('Runtime.executionContextCreated', {
                  context: { id: 1, origin: 'http://127.0.0.1:3000', auxData: { isDefault: true, type: 'default', frameId: 'frame-top' } },
                });
              }
              return {};
            }
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'doc-top-1' };
            if (method === 'Runtime.evaluate') {
              if (String(params.expression || '').includes('.surface-composer-card') && !String(params.expression || '').includes('globalThis.__ptModAutoCompact =')) {
                return { result: { value: true } };
              }
              return { result: { value: false } };
            }
            return {};
          },
          close() { closed = true; opts?.onClose?.(); },
        };
      },
    });
    t.after(() => ctrlFrameGuard.stop({ disposeRenderers: false }));

    await ctrlFrameGuard.tick();
    assert.equal(ctrlFrameGuard.clientCount, 0, 'subframe context alone must fail attach');

    onlySubframe = false;
    await ctrlFrameGuard.tick();
    assert.equal(ctrlFrameGuard.clientCount, 1);

    // Bridge call from subframe context 99 must be rejected while top context 1 succeeds
    attachedClientOpts.onEvent('Runtime.bindingCalled', {
      name: '__ptModAutoCompactBridge',
      executionContextId: 99,
      payload: JSON.stringify({ type: 'saveConfig', requestId: 'sub-rej', config: { mode: 'off', percentThreshold: 88 } }),
    });
    await waitMs(30);
    assert.equal(loadConfigSafe(dir, null).config.percentThreshold, 60);

    // 3) Sidecar stops after 3 consecutive non-lost lock.touch() failures (and resets on success)
    let touchQueue = [false, false, true, false, false, false];
    let exitReason = '';
    const ctrlTouch = createSidecarController({
      dataDir: dir,
      pollMs: 60_000,
      readPort: () => 9222,
      verifyBrowser: async () => ({ ok: false, reason: 'skip' }),
      acquireLock: () => ({
        acquired: true,
        lost: false,
        touch() { return touchQueue.length ? touchQueue.shift() : false; },
        release() {},
      }),
      onLifecycleExit(reason) { exitReason = reason; },
    });
    t.after(() => ctrlTouch.stop({ disposeRenderers: false }));

    await ctrlTouch.tick(); // fail #1
    await ctrlTouch.tick(); // fail #2
    assert.equal(exitReason, '');
    await ctrlTouch.tick(); // success -> resets consecutiveTouchFailures to 0
    assert.equal(exitReason, '');
    await ctrlTouch.tick(); // fail #1
    await ctrlTouch.tick(); // fail #2
    assert.equal(exitReason, '');
    await ctrlTouch.tick(); // fail #3 -> stops
    assert.equal(exitReason, 'lock-touch-failed');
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

function createFakeLexical({
  onSetEditorState = null,
  enableContextScopeMention = false,
  contextScopeText = '/compact',
} = {}) {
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

  class FakeContextScopeItemMentionNode {
    constructor(trigger = '@', value = 'contextScopeItemMention', data = null) {
      this.__type = 'contextScopeItemMention';
      this.__key = nextKey();
      this.__trigger = trigger;
      this.__value = value;
      this.__data = data ? JSON.parse(JSON.stringify(data)) : null;
    }
    static importJSON(json) {
      return new FakeContextScopeItemMentionNode(json?.trigger, json?.value, json?.data);
    }
    getType() { return 'contextScopeItemMention'; }
    getValue() { return this.__value; }
    getTrigger() { return this.__trigger; }
    getData() { return this.__data; }
    getTextContent() { return contextScopeText; }
    clone() { return new FakeContextScopeItemMentionNode(this.__trigger, this.__value, this.__data); }
    toJSON() {
      return {
        type: 'contextScopeItemMention',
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

  const nodeEntries = [
    ['paragraph', { klass: FakeParagraphNode }],
    ['text', { klass: FakeLexicalTextNode }],
    ['beautifulMention', { klass: FakeBeautifulMentionNode }],
  ];
  if (enableContextScopeMention) {
    nodeEntries.push(['contextScopeItemMention', { klass: FakeContextScopeItemMentionNode }]);
  }

  const editor = {
    _nodes: new Map(nodeEntries),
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
  onLexicalUpdate = null,
  seedLocalStorage = null,
  bridgeHandler = null,
  sendWithModEnter = false,
  disableBmImportJson = false,
  enableSlashMenuFallback = false,
  enableContextScopeMention = false,
  contextScopeText = '/compact',
  nowFn = null,
} = {}) {
  const doc = new FakeDocument();
  const storage = new FakeLocalStorage();
  if (seedLocalStorage) {
    for (const [k, v] of Object.entries(seedLocalStorage)) {
      storage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }

  let cascadeId = initialCascadeId;
  let modEnterRequired = Boolean(sendWithModEnter);
  const usageByCascade = new Map([[initialCascadeId, { ...initialUsage }]]);
  const runningConversations = new Set();
  const attachmentsByCascade = new Map([[initialCascadeId, [...initialAttachments]]]);
  const submissions = [];
  const bridgePayloads = [];
  const activeTimeouts = new Set();
  const activeIntervals = new Set();
  const windowListeners = new Map();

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

  const lexical = createFakeLexical({
    onSetEditorState,
    enableContextScopeMention,
    contextScopeText,
  });
  lexical.setText(initialText);
  const origUpdate = lexical.update.bind(lexical);
  lexical.update = fn => {
    origUpdate(fn);
    onLexicalUpdate?.(lexical, api);
    if (enableSlashMenuFallback && lexical.getText().trim() === '/compact' && !card.querySelector('[data-testid="fake-slash-menu"]')) {
      const menu = doc.createElement('div');
      menu.setAttribute('role', 'listbox');
      menu.setAttribute('data-testid', 'fake-slash-menu');
      const opt = doc.createElement('button');
      opt.setAttribute('role', 'option');
      opt.textContent = 'compact';
      opt.addEventListener('click', () => {
        // Replicate native Lexical mention chip creation on menu click.
        const chip = doc.createElement('span');
        chip.setAttribute('data-lexical-beautiful-mention-trigger', '/');
        chip.setAttribute('data-lexical-beautiful-mention-value', 'compact');
        chip.textContent = '/compact';
        editorEl.appendChild(chip);
        menu.remove();
        // Temporarily expose beautifulMention node in editor state for verification.
        const st = lexical.getEditorState();
        const root = st._nodeMap.get('root');
        root.clear();
        const p = new (lexical._nodes.get('paragraph').klass)();
        p.append({
          __type: 'beautifulMention',
          __trigger: '/',
          __value: 'compact',
          getType: () => 'beautifulMention',
          getValue: () => 'compact',
          getTextContent: () => '/compact',
          exportJSON: () => ({ type: 'beautifulMention', version: 1, trigger: '/', value: 'compact' }),
          clone() { return this; },
          toJSON() { return this.exportJSON(); },
        });
        root.append(p);
        st.rebuild();
      });
      menu.appendChild(opt);
      card.appendChild(menu);
    }
  };
  if (disableBmImportJson) {
    lexical._nodes.delete('beautifulMention');
  }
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
      const mentionNode = flatNodes.find(n => {
        if (n.type === 'beautifulMention' && n.trigger === '/' && n.value === 'compact') return true;
        if (n.type === 'contextScopeItemMention') {
          try {
            const parsed = JSON.parse(String(n.data?.data || ''));
            return parsed?.slashCommand?.info?.name === 'compact' && contextScopeText !== '@contextScopeItemMention';
          } catch {
            return false;
          }
        }
        return false;
      }) || null;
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
          return onMessageSubmit(record, api);
        } else {
          lexical.clear();
        }
      }
    },
  };

  editorEl.__reactFiber$test = {
    get memoizedProps() {
      return {
        sendWithModEnter: modEnterRequired,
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
    Date: nowFn ? class extends Date { static now() { return nowFn(); } } : Date,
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
    addEventListener(type, fn) {
      let set = windowListeners.get(type);
      if (!set) { set = new Set(); windowListeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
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
    setSendWithModEnter(val) {
      modEnterRequired = Boolean(val);
    },
    switchConversation(nextCid, { text = '', usage = { usedPercent: 15, usedTokens: 40_000, maxTokens: 1_000_000, compactedPending: false }, attachments = [] } = {}) {
      cascadeId = nextCid;
      if (!usageByCascade.has(nextCid)) usageByCascade.set(nextCid, { ...usage });
      if (!attachmentsByCascade.has(nextCid)) attachmentsByCascade.set(nextCid, [...attachments]);
      lexical.setText(text);
      for (const fn of windowListeners.get('popstate') || []) fn();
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

  it('Test B (Cancel during 180ms pre-resend settle): prevents second submit and leaves draft restored', async (t) => {
    let clickedCancelDuringSettle = false;
    let harnessRef = null;

    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Do not send me if cancelled',
      initialAttachments: [{ id: 'att-b', name: 'spec.md' }],
      onLexicalUpdate(lex) {
        // Triggered right when dirty-safe restoreDraft() sets plain text via setComposerLines before the 180ms pre-resend settle sleep
        if (!clickedCancelDuringSettle && lex.getText() === 'Do not send me if cancelled') {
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
      label: 'cancel during 180ms pre-resend settle',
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

  it('Test H (Mode B confirm): leaves draft+attachments untouched, editable temporary focus input, Escape dismisses, 本次直接发送 submits once, 压缩后发送 ignores autoResend=false', async (t) => {
    const initialAtts = [{ id: 'doc-1', name: 'notes.pdf' }];
    const harness = createRendererHarness({
      config: { mode: 'confirm', autoResend: false, focusPreset: 'coding' },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Confirm mode message',
      initialAttachments: initialAtts,
    });
    t.after(() => harness.destroy());

    // 1) Pressing Enter mounts confirm banner with pre-filled preset focus input and leaves draft + attachments untouched
    const ev1 = harness.pressEnter();
    assert.equal(ev1.defaultPrevented, true);
    const confirmBanner = harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm"]');
    assert.ok(confirmBanner);
    const confirmFocusInput = confirmBanner.querySelector('[data-testid="ptmod-auto-compact-confirm-focus"]');
    assert.ok(confirmFocusInput, 'Mode B confirm banner must render temporary editable focus input');
    assert.equal(confirmFocusInput.value, FOCUS_PRESET_PROMPTS.coding);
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

    // 4) Next message MUST still prompt confirm (no leaked bypassOnce!),
    //    editing temporary focus input applies to /compact WITHOUT mutating global config,
    //    and clicking "压缩后发送" sends even when autoResend=false!
    harness.lexical.setText('Second message after send-now');
    harness.setAttachments('conv-a', initialAtts);
    const ev3 = harness.pressEnter();
    assert.equal(ev3.defaultPrevented, true, 'next send after 本次直接发送 must still trigger confirm banner');
    const confirmFocus2 = harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm-focus"]');
    assert.ok(confirmFocus2);
    confirmFocus2.value = FOCUS_PRESET_PROMPTS.coding + ' 额外保留测试端口';
    const compactSendBtn = harness.doc.querySelector('[data-testid="ptmod-auto-compact-confirm-compact-send"]');
    assert.ok(compactSendBtn, 'confirm banner should mount for subsequent message');
    compactSendBtn.click();

    await waitFor(() => harness.submissions.length >= 3 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'Mode B 压缩后发送 full Mode A flow',
    });

    assert.equal(harness.submissions[1].isCompactPill, true);
    const focusNode = harness.submissions[1].flatNodes.find(n => n.type === 'text');
    assert.equal(focusNode?.text, ' ' + FOCUS_PRESET_PROMPTS.coding + ' 额外保留测试端口');
    assert.equal(harness.sandbox.__ptModAutoCompact.config.focusPreset, 'coding');
    assert.equal(harness.sandbox.__ptModAutoCompact.config.focusPrompt, '');
    assert.equal(harness.submissions[2].isCompactPill, false);
    assert.equal(harness.submissions[2].text, 'Second message after send-now');
    assert.deepEqual(harness.submissions[2].attachments, initialAtts);
  });

  it('Test I (Opt-in localStorage backup, focusPreset UI, always-reachable gear even in off mode, bridge save ack, and hot config)', async (t) => {
    const expiredTs = Date.now() - 11 * 60 * 1000;
    const freshTs = Date.now() - 30 * 1000;

    // Part 1: Default persistDraftBackup=false writes nothing and purges pre-existing backups
    const hOptOut = createRendererHarness({
      config: { mode: 'auto', persistDraftBackup: false },
      seedLocalStorage: {
        'ptmod:auto-compact:draft:conv-old': { jobId: 'j1', cascadeId: 'conv-old', text: 'stale', savedAt: freshTs },
      },
      onCompactSubmit(rec, api) {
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

    // Part 2: Below-threshold & mode='off' STILL show gear button; focusPreset dropdown toggles custom input and saves immediately!
    let hRef = null;
    const hOptIn = createRendererHarness({
      config: { mode: 'off', persistDraftBackup: true, percentThreshold: 60 },
      initialUsage: { usedPercent: 12, usedTokens: 20_000, maxTokens: 1_000_000 },
      seedLocalStorage: {
        'ptmod:auto-compact:draft:conv-expired': { jobId: 'exp', cascadeId: 'conv-expired', text: 'too old', savedAt: expiredTs },
        'ptmod:auto-compact:draft:conv-fresh': { jobId: 'fr', cascadeId: 'conv-fresh', text: 'still valid', savedAt: freshTs },
      },
      initialText: 'Job running during config save',
      bridgeHandler(raw) {
        const msg = JSON.parse(raw);
        if (msg.requestId) {
          hRef?.sandbox?.__ptModAutoCompact?.onBridgeSaveResult?.(msg.requestId, true, '');
        }
      },
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000 });
        }, 250);
      },
    });
    hRef = hOptIn;
    t.after(() => hOptIn.destroy());

    // Expired purged, fresh kept
    assert.equal(hOptIn.storage.getItem('ptmod:auto-compact:draft:conv-expired'), null);
    assert.ok(hOptIn.storage.getItem('ptmod:auto-compact:draft:conv-fresh'));

    // Gear button must be reachable even when mode='off' and below threshold!
    const gearBtn = hOptIn.doc.querySelector('[data-testid="ptmod-auto-compact-gear"]');
    assert.ok(gearBtn, 'badge gear button must stay reachable in off mode and below threshold');
    gearBtn.click();
    const settingsPanel = hOptIn.doc.querySelector('[data-testid="ptmod-auto-compact-settings"]');
    assert.ok(settingsPanel, 'settings panel should open');

    const presetSelect = settingsPanel.querySelector('[data-testid="ptmod-auto-compact-focus-preset"]');
    const customRow = settingsPanel.querySelector('[data-testid="ptmod-auto-compact-focus-prompt-row"]');
    const customInput = settingsPanel.querySelector('[data-testid="ptmod-auto-compact-focus-prompt"]');
    assert.ok(presetSelect && customRow && customInput);
    assert.equal(customRow.style.display, 'none', 'custom focusPrompt row hidden unless preset=custom');

    // Selecting 'coding' immediately persists via bridge without closing panel
    presetSelect.value = 'coding';
    presetSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    assert.equal(hOptIn.bridgePayloads.length, 1);
    assert.equal(JSON.parse(hOptIn.bridgePayloads[0]).config.focusPreset, 'coding');
    assert.equal(customRow.style.display, 'none');

    // Selecting 'custom' expands custom input row and persists immediately
    presetSelect.value = 'custom';
    presetSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    assert.equal(customRow.style.display, '');
    assert.equal(hOptIn.bridgePayloads.length, 2);
    customInput.value = 'keep schema invariants';
    customInput.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    assert.equal(hOptIn.bridgePayloads.length, 3);
    assert.equal(JSON.parse(hOptIn.bridgePayloads[2]).config.focusPrompt, 'keep schema invariants');

    // Switch mode back to 'auto', raise usage, save via Save button
    hOptIn.setUsage('conv-a', { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 });
    const modeSelect = settingsPanel.querySelector('[data-testid="ptmod-auto-compact-mode-select"]');
    modeSelect.value = 'auto';
    modeSelect.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    const saveBtn = settingsPanel.querySelector('[data-testid="ptmod-auto-compact-save"]');
    saveBtn.click();

    assert.equal(hOptIn.bridgePayloads.length, 4);
    const savedPayload = JSON.parse(hOptIn.bridgePayloads[3]);
    assert.equal(savedPayload.type, 'saveConfig');
    assert.equal(savedPayload.config.mode, 'auto');
    assert.equal(savedPayload.config.persistDraftBackup, true);
    assert.equal(savedPayload.config.focusPreset, 'custom');
    assert.equal(savedPayload.config.focusPrompt, 'keep schema invariants');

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
    assert.doesNotThrow(() => new Function(script));
    for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'eval(']) {
      assert.equal(script.includes(forbidden), false, `generated renderer script must not contain ${forbidden}`);
    }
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

  it('Test K (Pre-submit 80ms tamper guard): refuses to submit if /compact chip is replaced or attachment appears during 80ms wait', async (t) => {
    let tampered = false;
    const harness = createRendererHarness({
      config: { mode: 'auto' },
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Original message before tamper',
      onLexicalUpdate(lex) {
        if (!tampered && lex.getText().trim() === '/compact') {
          tampered = true;
          // During the 80ms sleep after insert, replace the pill with plain text "/compact"!
          setTimeout(() => {
            lex.setText('/compact');
          }, 20);
        }
      },
    });
    t.after(() => harness.destroy());

    harness.pressEnter();
    await waitFor(() => tampered && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 3000,
      label: 'tampered chip abort',
    });

    assert.equal(harness.submissions.length, 0, 'MUST NEVER submit plain-text /compact when pill was tampered during 80ms settle');
  });

  it('Test L (Attachment safety & non-destructive recovery): aborts on unreadable attachments, rejects same-name object swap, and never clobbers new attachment on Restore', async (t) => {
    // 1) Throwing getMediaAttachments aborts BEFORE touching composer
    const hErr = createRendererHarness({
      config: { mode: 'auto' },
      initialText: 'Draft with broken media getter',
    });
    t.after(() => hErr.destroy());
    hErr.box.getMediaAttachments = () => { throw new Error('media read error'); };
    hErr.pressEnter();
    await waitMs(80);
    assert.equal(hErr.submissions.length, 0);
    assert.equal(hErr.lexical.getText(), 'Draft with broken media getter');

    // 2) Same-name distinct object without id/uri fails attachmentsMatch and aborts auto-resend
    const att1 = { name: 'shot.png' };
    const att2 = { name: 'shot.png' };
    const hSwap = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      initialText: 'Message with shot.png',
      initialAttachments: [att1],
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.setAttachments(rec.cascadeId, [att2]);
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000 });
        }, 220);
      },
    });
    t.after(() => hSwap.destroy());
    hSwap.pressEnter();
    await waitFor(() => hSwap.submissions.length >= 1 && !hSwap.sandbox.__ptModAutoCompact.getState().activeJob, { timeoutMs: 4000 });
    assert.equal(hSwap.submissions.length, 1, 'must abort resend when a different same-name object is attached');
    assert.equal(hSwap.box.getMediaAttachments()[0], att2);

    // Clicking persistent backup restore while att2 is present MUST NOT overwrite att2!
    const backupRestore = hSwap.doc.querySelector('[data-testid="ptmod-auto-compact-backup-restore"]');
    assert.ok(backupRestore, 'in-memory recovery banner should be mounted');
    backupRestore.click();
    assert.equal(hSwap.box.getMediaAttachments()[0], att2, 'safeRestoreSnapshot must refuse to clobber new attachment');
  });

  it('Test M (Persistent in-memory recovery + A->B->A navigation guard + mid-job autoResend toggle + sendWithModEnter)', async (t) => {
    // 1) A -> B -> A mid-compaction + autoResend toggled false + modEnter check
    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      sendWithModEnter: true,
      initialCascadeId: 'conv-a',
      initialText: 'Draft in A',
      initialAttachments: [{ id: 'a-1', name: 'plan.md' }],
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        // Quick A -> B -> A switch between 250ms poll ticks!
        setTimeout(() => {
          api.switchConversation('conv-b', { text: 'Draft in B' });
          api.switchConversation('conv-a', { text: '' });
        }, 40);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000 });
        }, 220);
      },
    });
    t.after(() => harness.destroy());

    // Plain Enter with sendWithModEnter=true MUST NOT intercept!
    const plainEv = harness.pressEnter();
    assert.equal(plainEv.defaultPrevented, false, 'plain Enter must remain newline when sendWithModEnter=true');

    // Cmd/Ctrl+Enter MUST intercept!
    const modEv = harness.pressEnter({ metaKey: true });
    assert.equal(modEv.defaultPrevented, true, 'Cmd+Enter must trigger Mode A when sendWithModEnter=true');

    await waitFor(() => harness.submissions.length >= 1 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, { timeoutMs: 4000 });
    assert.equal(harness.submissions.length, 1, 'A->B->A navigation must prevent auto-resend');

    // Recovery banner persists in-memory even with persistDraftBackup=false and survives switching to B and back to A without leaking into B!
    harness.switchConversation('conv-b', { text: 'Draft in B' });
    const backupInB = harness.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]');
    assert.equal(backupInB, null, 'A recovery banner must NEVER appear in B');

    harness.switchConversation('conv-a', { text: '' });
    const backupInA = harness.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]');
    assert.ok(backupInA, 'A persistent recovery banner must appear on returning to A');
    const restoreBtn = backupInA.querySelector('[data-testid="ptmod-auto-compact-backup-restore"]');
    restoreBtn.click();
    assert.equal(harness.lexical.getText(), 'Draft in A');
    assert.deepEqual(harness.box.getMediaAttachments(), [{ id: 'a-1', name: 'plan.md' }]);
  });

  it('Test N (Slash-menu Strategy B fallback): clicks native compact option, appends focusPrompt, and submits', async (t) => {
    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true, focusPreset: 'writing' },
      disableBmImportJson: true,
      enableSlashMenuFallback: true,
      initialText: 'Paragraph to polish',
    });
    t.after(() => harness.destroy());

    harness.pressEnter();
    await waitFor(() => harness.submissions.length >= 2 && !harness.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 5000,
      label: 'slash menu fallback completion',
    });

    assert.equal(harness.submissions[0].isCompactPill, true);
    assert.equal(harness.submissions[0].text.includes(FOCUS_PRESET_PROMPTS.writing), true);
    assert.equal(harness.submissions[1].isCompactPill, false);
    assert.equal(harness.submissions[1].text, 'Paragraph to polish');
  });

  it('Test O (Install/Uninstall ownership & protected path guards + privacy-scan): blocks shared/Powertools/unrelated dirs', async (t) => {
    const sandbox = makeTempDir('auto-compact-pkg-guard-');
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));

    // 1) Install refuses to overwrite non-empty unrelated directory without matching plugin.json
    const foreignDir = join(sandbox, 'unrelated-folder');
    mkdtempSync(join(sandbox, 'unrelated-sub-')); // ensure sandbox exists
    mkdirSafe(foreignDir);
    writeFileSync(join(foreignDir, 'important.txt'), 'keep me\n', 'utf8');
    assert.throws(() => installPlugin({ targetDir: foreignDir }), /without matching agy-powertools-mods-auto-compact plugin\.json/);

    // 2) Uninstall refuses to delete explicit foreign directory lacking matching plugin.json
    await assert.rejects(
      () => uninstallPlugin({ targetDir: foreignDir, explicitTargetDir: true }),
      /missing matching agy-powertools-mods-auto-compact plugin\.json/,
    );
    assert.equal(existsSync(join(foreignDir, 'important.txt')), true);

    // 3) Install + Uninstall round-trip succeeds on valid target and refuses agy-powertools path
    const validTarget = join(sandbox, 'agy-powertools-mods-auto-compact');
    const instRes = installPlugin({ targetDir: validTarget });
    assert.equal(instRes.manifest.name, 'agy-powertools-mods-auto-compact');
    assert.equal(existsSync(join(validTarget, 'sidecars', 'auto-compact', 'main.mjs')), true);
    assert.equal(existsSync(join(validTarget, 'test')), false);

    assert.throws(() => assertSafeRemovalPath(join(sandbox, 'agy-powertools'), { explicit: true }), /agy-powertools/);

    const dataDir = join(sandbox, 'data-custom');
    mkdirSafe(dataDir);
    writeFileSync(join(dataDir, 'foreign.db'), 'keep\n', 'utf8');
    await assert.rejects(
      () => uninstallPlugin({ targetDir: validTarget, explicitTargetDir: true, dataDir, explicitDataDir: true, purgeData: true }),
      /unrecognized files/,
    );

    const validDataDir = join(sandbox, 'plugin_data', 'agy-powertools-mods-auto-compact');
    mkdirSafe(validDataDir);
    writeFileSync(join(validDataDir, 'config.json'), '{}\n', 'utf8');
    const uninstRes = await uninstallPlugin({
      targetDir: validTarget,
      explicitTargetDir: true,
      dataDir: validDataDir,
      explicitDataDir: true,
      purgeData: true,
      env: { ANTIGRAVITY_CDP_PORT_FILE: join(sandbox, 'no-port') },
    });
    assert.equal(uninstRes.targetRemoved, true);
    assert.equal(uninstRes.dataRemoved, true);

    // 4) Repository privacy scan passes with 0 findings
    const scan = runPrivacyScan();
    assert.equal(scan.status, 'PASS');
    assert.equal(scan.findingCount, 0);
  });

  it('Test P (P0 Context Ring Cross-Conversation & f.alternate Isolation): validates conversationId/cascadeId, scans alternate fibers, ranks by exactCid->stateRev->ringPctDiff->depth, and blocks foreign text fallback', async (t) => {
    // 1) Stale primary fiber `f` carries foreign `data.conversationId` ('conv-old') with higher stateRev;
    //    `f.alternate` carries current `data.conversationId` ('conv-cur') and must win.
    const doc1 = new FakeDocument();
    const card1 = doc1.createElement('div');
    card1.className = 'surface-composer-card';
    const editor1 = doc1.createElement('div');
    editor1.setAttribute('data-lexical-editor', 'true');
    editor1.setAttribute('contenteditable', 'true');
    const ring1 = doc1.createElement('button');
    ring1.setAttribute('data-testid', 'agy-context-ring-trigger');
    ring1.textContent = '24%';
    card1.append(editor1, ring1);
    doc1.body.appendChild(card1);

    const altCur = {
      memoizedProps: {
        data: {
          conversationId: 'conv-cur',
          stateRev: 12,
          contextWindow: { usedPercent: 24, usedTokens: 240_000, maxTokens: 1_000_000, source: 'powertools-fiber' },
        },
      },
      return: null,
    };
    const primaryStale = {
      memoizedProps: {
        data: {
          conversationId: 'conv-old',
          stateRev: 99,
          contextWindow: { usedPercent: 91, usedTokens: 910_000, maxTokens: 1_000_000, source: 'powertools-fiber' },
        },
      },
      alternate: altCur,
      return: null,
    };
    altCur.alternate = primaryStale; // cyclic alternate link must not hang
    ring1.__reactFiber$test = primaryStale;
    editor1.__reactFiber$test = {
      memoizedProps: { value: { cascadeId: 'conv-cur', inputBoxRef: { current: {} } } },
      return: null,
    };

    const u1 = readDomContextUsage(doc1, card1, 'conv-cur');
    assert.equal(u1.usedPercent, 24);
    assert.equal(u1.usedTokens, 240_000);
    assert.equal(u1.source, 'powertools-fiber');

    // Verify buildUnifiedProbeExpression runs the identical f/alternate logic when main script is not yet injected
    const probeVal1 = vm.runInNewContext(buildUnifiedProbeExpression(), {
      document: doc1,
      location: { pathname: '/c/conv-cur', hostname: '127.0.0.1', protocol: 'http:' },
      __agyNativeAdapter: { composerCascadeId: () => 'conv-cur' },
    });
    assert.equal(probeVal1.installed, false);
    assert.equal(probeVal1.usage.usedPercent, 24);
    assert.equal(probeVal1.usage.usedTokens, 240_000);

    // 2) `f.return.alternate` holds higher stateRev for SAME conversationId -> higher stateRev wins
    const parentAlt = {
      memoizedProps: {
        data: {
          conversationId: 'conv-cur',
          stateRev: 18,
          contextWindow: { usedPercent: 33, usedTokens: 330_000, maxTokens: 1_000_000 },
        },
      },
      return: null,
    };
    const parentPrimary = {
      memoizedProps: {
        data: {
          conversationId: 'conv-cur',
          stateRev: 7,
          contextWindow: { usedPercent: 79, usedTokens: 790_000, maxTokens: 1_000_000 },
        },
      },
      alternate: parentAlt,
      return: null,
    };
    parentAlt.alternate = parentPrimary;
    ring1.__reactFiber$test = { memoizedProps: {}, return: parentPrimary };
    ring1.textContent = '33%';
    const u2 = readDomContextUsage(doc1, card1, 'conv-cur');
    assert.equal(u2.usedPercent, 33);
    assert.equal(u2.usedTokens, 330_000);

    // 3) Equal stateRev ranks by smallest diff from ring text percentage, then by depth
    ring1.textContent = '46%';
    const deeperExact = {
      memoizedProps: {
        data: {
          cascadeId: 'conv-cur',
          stateRev: 5,
          contextWindow: { usedPercent: 45.8, usedTokens: 458_000, maxTokens: 1_000_000 },
        },
      },
      return: null,
    };
    const shallowWrongPct = {
      memoizedProps: {
        data: {
          conversationId: 'conv-cur',
          stateRev: 5,
          contextWindow: { usedPercent: 80, usedTokens: 800_000, maxTokens: 1_000_000 },
        },
      },
      return: deeperExact,
    };
    ring1.__reactFiber$test = shallowWrongPct;
    const u3 = readDomContextUsage(doc1, card1, 'conv-cur');
    assert.equal(u3.usedPercent, 45.8);

    // Equal diff -> shallower depth wins
    ring1.__reactFiber$test = {
      memoizedProps: {
        data: {
          conversationId: 'conv-cur',
          stateRev: 5,
          contextWindow: { usedPercent: 46, usedTokens: 461_000, maxTokens: 1_000_000 },
        },
      },
      return: {
        memoizedProps: {
          data: {
            conversationId: 'conv-cur',
            stateRev: 5,
            contextWindow: { usedPercent: 46, usedTokens: 462_000, maxTokens: 1_000_000 },
          },
        },
        return: null,
      },
    };
    const u3b = readDomContextUsage(doc1, card1, 'conv-cur');
    assert.equal(u3b.usedTokens, 461_000);

    // 4) Foreign-only fiber forbids BOTH powertools-text AND native-aria fallbacks
    ring1.textContent = '92%';
    ring1.__reactFiber$test = {
      memoizedProps: {
        data: {
          conversationId: 'conv-foreign',
          contextWindow: { usedPercent: 92, usedTokens: 920_000, maxTokens: 1_000_000 },
        },
      },
      return: null,
    };
    const nativeBtn = doc1.createElement('button');
    nativeBtn.setAttribute('data-testid', 'context-usage-indicator');
    nativeBtn.setAttribute('aria-label', '95% context used');
    card1.append(nativeBtn);

    const u4 = readDomContextUsage(doc1, card1, 'conv-cur');
    assert.equal(u4.usedPercent, null);
    assert.equal(u4.usedTokens, null);
    assert.equal(u4.source, 'none');

    const probeVal4 = vm.runInNewContext(buildUnifiedProbeExpression(), {
      document: doc1,
      location: { pathname: '/c/conv-cur', hostname: '127.0.0.1', protocol: 'http:' },
      __agyNativeAdapter: { composerCascadeId: () => 'conv-cur' },
    });
    assert.equal(probeVal4.usage.usedPercent, null);
    assert.equal(probeVal4.usage.source, 'none');

    // 5) Full VM harness: stale primary fiber at 95% for conv-old MUST NOT trigger Mode A on conv-cur at 22%
    const harness = createRendererHarness({
      config: { mode: 'auto', autoResend: true, percentThreshold: 70 },
      initialCascadeId: 'conv-cur',
      initialText: 'Message in cur conv',
    });
    t.after(() => harness.destroy());
    harness.ringBtn.textContent = '22%';
    harness.ringBtn.__reactFiber$test = {
      memoizedProps: {
        data: {
          conversationId: 'conv-old',
          stateRev: 40,
          contextWindow: { usedPercent: 95, usedTokens: 950_000, maxTokens: 1_000_000 },
        },
      },
      alternate: {
        memoizedProps: {
          data: {
            conversationId: 'conv-cur',
            stateRev: 15,
            contextWindow: { usedPercent: 22, usedTokens: 220_000, maxTokens: 1_000_000 },
          },
        },
        return: null,
      },
      return: null,
    };
    const stBefore = harness.sandbox.__ptModAutoCompact.getState();
    assert.equal(stBefore.usage.usedPercent, 22);
    const evCur = harness.pressEnter();
    assert.equal(evCur.defaultPrevented, false, 'Must not trigger compaction from stale foreign primary fiber');
    assert.equal(harness.submissions.length, 0, 'Pass-through leaves event unprevented with no intercepted compact submission');

    // Now simulate conv-cur itself rising above threshold on alternate fiber -> MUST intercept and compact
    harness.ringBtn.textContent = '88%';
    harness.ringBtn.__reactFiber$test.alternate.memoizedProps.data.contextWindow = {
      usedPercent: 88,
      usedTokens: 880_000,
      maxTokens: 1_000_000,
    };
    const evCurHigh = harness.pressEnter();
    assert.equal(evCurHigh.defaultPrevented, true, 'Matching alternate fiber above threshold must trigger compaction');
    await waitFor(() => harness.submissions.length >= 1, { timeoutMs: 3000, label: 'alternate fiber compact submit' });
    assert.equal(harness.submissions[0].isCompactPill, true);
  });

  it('Test Q (runProbe Live Mock CDP Redaction & Installed Gate): redacts focusPrompt/convState by default and sets ok=false when not installed', async (t) => {
    const tmp = makeTempDir('auto-compact-probe-mock-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    let mockEvalValue = null;
    const srv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Antigravity/1.0 Chrome/130.0.0.0', 'Protocol-Version': '1.3' }));
        return;
      }
      if (req.url === '/json') {
        const addr = srv.address();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{
          id: 'hub-mock-1',
          type: 'page',
          title: 'Antigravity - Secret Workspace Title',
          url: 'http://127.0.0.1:59021/c/conv-secret-id',
          webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/hub-mock-1`,
        }]));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    srv.on('upgrade', (req, socket) => {
      const wsKey = req.headers['sec-websocket-key'];
      const accept = createHash('sha1').update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let buf = Buffer.alloc(0);
      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const op = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) break;
            len = buf.readUInt16BE(2);
            off = 4;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) break;
          const payload = Buffer.alloc(len);
          if (masked) {
            const mask = buf.subarray(off, off + 4);
            for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i % 4];
          } else {
            buf.copy(payload, 0, off, off + len);
          }
          buf = buf.subarray(off + maskLen + len);
          if (op === 0x08) {
            socket.end();
            break;
          }
          if (op === 0x01) {
            const msg = JSON.parse(payload.toString('utf8'));
            const reply = JSON.stringify({ id: msg.id, result: { result: { value: mockEvalValue } } });
            const raw = Buffer.from(reply, 'utf8');
            let hdr;
            if (raw.length < 126) {
              hdr = Buffer.from([0x81, raw.length]);
            } else {
              hdr = Buffer.from([0x81, 126, 0, 0]);
              hdr.writeUInt16BE(raw.length, 2);
            }
            socket.write(Buffer.concat([hdr, raw]));
          }
        }
      });
    });

    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => srv.close(() => resolve())));

    const port = srv.address().port;
    const portFile = join(tmp, 'DevToolsActivePort');
    writeFileSync(portFile, `${port}\n/devtools/browser/mock\n`, 'utf8');
    const dataDir = join(tmp, 'data');
    mkdirSafe(dataDir);
    const env = { ANTIGRAVITY_CDP_PORT_FILE: portFile };

    // 1) Installed + healthy -> non-verbose redacts sensitive fields by allowlist
    mockEvalValue = {
      installed: true,
      version: '1.0.0',
      pathname: '/c/conv-secret-id?foo=secret',
      cascadeId: 'conv-secret-id',
      config: {
        mode: 'auto',
        percentThreshold: 80,
        tokenThreshold: 120000,
        autoResend: true,
        persistDraftBackup: false,
        focusPreset: 'custom',
        focusPrompt: 'CONFIDENTIAL_FOCUS_STRING_123',
      },
      health: { hasCard: true, hasEditor: true, hasBox: true, hasLexical: true, hasBeautifulMention: true, hasContextScopeMention: true },
      usage: { usedPercent: 44, usedTokens: 88000, maxTokens: 200000, compactedPending: false, source: 'powertools-fiber' },
      convState: { userPaused: true, compactionsCount: 2, secretNote: 'PRIVATE_CONV_DETAIL' },
      activeJob: { id: 'j-1', cascadeId: 'conv-secret-id', phase: 'compacting', cancelled: false },
    };

    const probeInstalled = await runProbe({ dataDir, env, verbose: false });
    assert.equal(probeInstalled.ok, true);
    assert.equal(probeInstalled.installed, true);
    assert.equal(probeInstalled.compatible, true);
    assert.equal(probeInstalled.targets.length, 1);
    const p1 = probeInstalled.targets[0];
    assert.equal(p1.title, undefined);
    assert.equal(p1.url, undefined);
    assert.equal(p1.state.cascadeId, '[redacted]');
    assert.equal(p1.state.pathname, '/c/[redacted]');
    assert.equal(p1.state.config.focusPreset, 'custom');
    assert.equal(p1.state.config.focusPrompt, undefined);
    assert.equal(p1.state.convState.redacted, true);
    assert.equal(p1.state.convState.userPaused, true);
    assert.equal(p1.state.convState.secretNote, undefined);
    assert.equal(p1.state.activeJob.cascadeId, '[redacted]');
    assert.equal(p1.state.health.hasContextScopeMention, true);
    assert.equal(JSON.stringify(probeInstalled).includes('CONFIDENTIAL_FOCUS_STRING_123'), false);
    assert.equal(JSON.stringify(probeInstalled).includes('PRIVATE_CONV_DETAIL'), false);
    assert.equal(JSON.stringify(probeInstalled).includes('Secret Workspace Title'), false);
    assert.equal(JSON.stringify(probeInstalled).includes('conv-secret-id'), false);

    // 2) Compatible DOM but script not installed -> ok=false, installed=false, compatible=true
    mockEvalValue = {
      installed: false,
      version: null,
      pathname: '/c/conv-secret-id',
      cascadeId: 'conv-secret-id',
      health: { hasCard: true, hasEditor: true, hasBox: true, hasLexical: true, hasBeautifulMention: true, hasContextScopeMention: true },
      usage: { usedPercent: 18, usedTokens: 36000, maxTokens: 200000, compactedPending: false, source: 'powertools-fiber' },
    };
    const probeUninstalled = await runProbe({ dataDir, env, verbose: false });
    assert.equal(probeUninstalled.ok, false);
    assert.equal(probeUninstalled.installed, false);
    assert.equal(probeUninstalled.compatible, true);
    assert.equal(probeUninstalled.targets[0].ok, false);
    assert.equal(probeUninstalled.targets[0].installed, false);
    assert.equal(probeUninstalled.targets[0].compatible, true);
  });

  it('Test R (compactedPending Unlock + Dirty-Safe Restore + 180ms Settle): exits Phase 3 on post-compact-estimate, restores plain text via setComposerLines, preserves @ rich node via setEditorState+update, and waits 180ms before submit', async (t) => {
    // Part 1: Plain-text draft with persistent compactedPending=true ("post-compact-estimate")
    let restoredAtMs = 0;
    let resendAtMs = 0;
    let setEditorStateCountDuringRestore = 0;
    let trackingRestore = false;

    const hPlain = createRendererHarness({
      config: { mode: 'auto', autoResend: true, postIdleMetricWaitMs: 3000 },
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000, compactedPending: false },
      initialText: 'Plain text needs dirtyLeaves sync',
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        trackingRestore = true;
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          // Host stays in post-compact-estimate until next user turn!
          api.setUsage(rec.cascadeId, {
            usedPercent: 18,
            usedTokens: 90_000,
            maxTokens: 1_000_000,
            compactedPending: true,
            source: 'post-compact-estimate',
          });
        }, 180);
      },
      onLexicalUpdate(lex) {
        if (trackingRestore && lex.getText() === 'Plain text needs dirtyLeaves sync' && !restoredAtMs) {
          restoredAtMs = Date.now();
        }
      },
      onMessageSubmit(rec, api) {
        resendAtMs = Date.now();
        api.lexical.clear();
      },
    });
    t.after(() => hPlain.destroy());

    const origSetState = hPlain.lexical.setEditorState.bind(hPlain.lexical);
    hPlain.lexical.setEditorState = st => {
      if (trackingRestore) setEditorStateCountDuringRestore += 1;
      return origSetState(st);
    };

    const tStart = Date.now();
    hPlain.pressEnter();
    await waitFor(() => hPlain.submissions.length >= 2 && !hPlain.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'compactedPending unlock completion',
    });

    assert.equal(hPlain.submissions.length, 2);
    assert.equal(hPlain.submissions[1].text, 'Plain text needs dirtyLeaves sync');
    assert.equal(setEditorStateCountDuringRestore, 0, 'Plain text restore MUST use setComposerLines, not setEditorState');
    assert.ok(restoredAtMs > 0 && resendAtMs - restoredAtMs >= 165, `Expected >=180ms pre-resend debounce settle, got ${resendAtMs - restoredAtMs}ms`);
    assert.ok(Date.now() - tStart < 2600, 'Phase 3 must break immediately once post-compact-estimate qualifies as dropped');

    // Part 2: Rich @mention draft uses setEditorState + follow-up selection le.update()
    let richPhase = false;
    let richSetEditorStateCount = 0;
    let richFollowupUpdateCount = 0;
    const hRich = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: '',
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        richPhase = true;
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000, compactedPending: true });
        }, 180);
      },
    });
    t.after(() => hRich.destroy());

    // Populate composer with a rich '@' beautifulMention node + trailing text
    const origRichSet = hRich.lexical.setEditorState.bind(hRich.lexical);
    const origRichUpd = hRich.lexical.update.bind(hRich.lexical);
    hRich.lexical.setEditorState = st => {
      if (richPhase) richSetEditorStateCount += 1;
      return origRichSet(st);
    };
    hRich.lexical.update = fn => {
      if (richPhase && richSetEditorStateCount > 0) richFollowupUpdateCount += 1;
      return origRichUpd(fn);
    };

    const P = hRich.lexical._nodes.get('paragraph').klass;
    const T = hRich.lexical._nodes.get('text').klass;
    const BM = hRich.lexical._nodes.get('beautifulMention').klass;
    hRich.lexical.update(() => {
      const st = hRich.lexical.getEditorState();
      const root = st._nodeMap.get('root');
      root.clear();
      const p = new P();
      p.append(new BM('@', 'auth.ts', { file: 'src/auth.ts' }), new T(' check token flow'));
      root.append(p);
    });

    hRich.pressEnter();
    await waitFor(() => hRich.submissions.length >= 2 && !hRich.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'rich @mention restore + resend',
    });

    assert.equal(richSetEditorStateCount, 1, 'Rich @mention restore must call setEditorState once');
    assert.ok(richFollowupUpdateCount >= 1, 'Rich @mention restore must follow up with selection le.update()');
    assert.equal(hRich.submissions[1].text, '@auth.ts check token flow');
    assert.ok(hRich.submissions[1].flatNodes.some(n => n.type === 'beautifulMention' && n.trigger === '@' && n.value === 'auth.ts'));
  });

  it('Test S (Zero-Loss pendingRestoresByCascade Auto-Backfill & Persistent Bar + Phase 2 4.5s No-Busy Guard)', async (t) => {
    // Part 1: Auto-backfill on return to empty composer while keeping persistent recovery banner + non-clobber on occupied box
    const hRec = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      initialCascadeId: 'conv-a',
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Keep me in queue A',
      initialAttachments: [{ id: 'q-1', name: 'trace.log' }],
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        setTimeout(() => {
          api.runningConversations.delete(rec.cascadeId);
          api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000 });
        }, 200);
      },
    });
    t.after(() => hRec.destroy());

    hRec.pressEnter();
    await waitFor(() => hRec.submissions.length === 1 && hRec.runningConversations.has('conv-a'), { timeoutMs: 2500 });
    hRec.switchConversation('conv-b', { text: 'Working in B' });
    await waitFor(() => !hRec.runningConversations.has('conv-a') && hRec.sandbox.__ptModAutoCompact.getState().activeJobsCount === 0, {
      timeoutMs: 4000,
      label: 'conv-a background job finishes after switching to B',
    });
    assert.equal(hRec.lexical.getText(), 'Working in B');

    // Return to A while A has temporary occupied text -> must NOT overwrite occupied text, yet mounts persistent banner
    hRec.switchConversation('conv-a', { text: 'Temporary text blocking backfill' });
    assert.equal(hRec.lexical.getText(), 'Temporary text blocking backfill');
    assert.ok(hRec.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'), 'Persistent bar must appear in occupied A');

    // Clear composer via B -> empty A round-trip -> auto-backfills Draft + attachment AND retains persistent bar!
    hRec.switchConversation('conv-b', { text: 'Working in B' });
    hRec.switchConversation('conv-a', { text: '' });
    assert.equal(hRec.lexical.getText(), 'Keep me in queue A', 'Returning to empty A composer must auto-backfill draft');
    assert.deepEqual(hRec.box.getMediaAttachments(), [{ id: 'q-1', name: 'trace.log' }]);
    const persistentBar = hRec.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]');
    assert.ok(persistentBar, 'Persistent recovery bar must stay mounted after auto-backfill');

    // Explicit Discard removes the persistent bar cleanly
    persistentBar.querySelector('[data-testid="ptmod-auto-compact-backup-discard"]').click();
    assert.equal(hRec.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'), null);

    // Part 2: Phase 2 anti-early-settle when `busy` is NEVER observed:
    // idleSettleMs is 300ms, usage does not drop until 2100ms after submit (900ms into Phase 2).
    // Without the guard, Phase 2 would settle at ~300ms and fail with no-compaction-signal!
    // With the guard, Phase 2 waits until significant drop at 2100ms (<4.5s) and auto-resends cleanly.
    const hDropWait = createRendererHarness({
      config: { mode: 'auto', autoResend: true, idleSettleMs: 300, postIdleMetricWaitMs: 500 },
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Needs anti-early-settle wait',
      onCompactSubmit(rec, api) {
        api.lexical.clear(); // No runningConversations.add -> sawBusy remains FALSE!
        setTimeout(() => {
          api.setUsage(rec.cascadeId, { usedPercent: 20, usedTokens: 80_000, maxTokens: 1_000_000, compactedPending: true });
        }, 2100);
      },
    });
    t.after(() => hDropWait.destroy());
    hDropWait.pressEnter();
    await waitFor(() => hDropWait.submissions.length >= 2 && !hDropWait.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 6500,
      label: 'Phase 2 waits past idleSettleMs until significant drop when sawBusy=false',
    });
    assert.equal(hDropWait.submissions.length, 2);
    assert.equal(hDropWait.submissions[1].text, 'Needs anti-early-settle wait');

    // Part 3: Phase 2 waits at least 4.5s when neither busy nor usage drop occurs!
    const hMin45 = createRendererHarness({
      config: { mode: 'auto', autoResend: true, idleSettleMs: 300, postIdleMetricWaitMs: 500 },
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Must wait 4.5s before settling',
      onCompactSubmit(_rec, api) {
        api.lexical.clear(); // sawBusy=false, no drop ever arrives
      },
    });
    t.after(() => hMin45.destroy());
    const startNoBusyMs = Date.now();
    hMin45.pressEnter();
    await waitFor(() => !hMin45.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 9500,
      label: 'Phase 2 4.5s no-busy floor',
    });
    const elapsedNoBusy = Date.now() - startNoBusyMs;
    // Phase 1 clear (1.6s) + Phase 2 floor (4.5s) + Phase 3 (0.5s) >= 6.4s
    assert.ok(elapsedNoBusy >= 6200, `Expected Phase 1 + Phase 2 4.5s floor >= 6200ms, got ${elapsedNoBusy}ms`);
    assert.equal(hMin45.lexical.getText(), 'Must wait 4.5s before settling');
    assert.ok(hMin45.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'), 'Draft remains in pendingRestoresByCascade after unconfirmed compaction');
  });

  it('Test T (Context Usage Alignment, compactedPending Non-Pollution & Plan-Execute Orchestrator Promotion)', async (t) => {
    // 1) matchesModelTriggerLabel boundary & case checks
    assert.equal(matchesModelTriggerLabel('Claude Opus 4.6 (Thinking)', { shortName: 'Opus 4.6', fullName: 'Claude Opus 4.6 (Thinking)' }), true);
    assert.equal(matchesModelTriggerLabel('Current: Claude Opus 4.6', { fullName: 'Claude Opus 4.6 (Thinking)' }), true);
    assert.equal(matchesModelTriggerLabel('GPT-4o', { shortName: 'GPT-4', fullName: 'GPT-4' }), false);
    assert.equal(matchesModelTriggerLabel('Claude Sonnet 4.6', { shortName: 'Opus 4.6', fullName: 'Claude Opus 4.6 (Thinking)' }), false);

    // 2) !compactedPending alignment: 58.1% / 297k + est 301k + native aria 60% -> 60% / 301k
    const doc = new FakeDocument();
    const card = doc.createElement('div');
    card.className = 'surface-composer-card';
    const editor = doc.createElement('div');
    editor.setAttribute('data-lexical-editor', 'true');
    editor.setAttribute('contenteditable', 'true');
    const ring = doc.createElement('button');
    ring.setAttribute('data-testid', 'agy-context-ring-trigger');
    ring.textContent = '58.1%';
    const nativeBtn = doc.createElement('button');
    nativeBtn.setAttribute('data-testid', 'context-usage-indicator');
    nativeBtn.setAttribute('aria-label', '60% context used');
    card.append(editor, ring, nativeBtn);
    doc.body.appendChild(card);

    let fiberCw = {
      usedPercent: 58.1,
      usedTokens: 297_000,
      maxTokens: 1_000_000,
      estimatedUsedTokens: 301_000,
      compactedPending: false,
      source: 'powertools-fiber',
    };
    ring.__reactFiber$test = {
      get memoizedProps() {
        return { data: { conversationId: 'conv-align', stateRev: 10, contextWindow: fiberCw } };
      },
      return: null,
    };
    editor.__reactFiber$test = {
      memoizedProps: { value: { cascadeId: 'conv-align', inputBoxRef: { current: {} } } },
      return: null,
    };

    const aligned = readDomContextUsage(doc, card, 'conv-align');
    assert.equal(aligned.usedPercent, 60);
    assert.equal(aligned.usedTokens, 301_000);
    assert.equal(aligned.compactedPending, false);
    const probeAligned = vm.runInNewContext(buildUnifiedProbeExpression(), {
      document: doc,
      location: { pathname: '/c/conv-align', hostname: '127.0.0.1', protocol: 'http:' },
      __agyNativeAdapter: { composerCascadeId: () => 'conv-align' },
    });
    assert.equal(probeAligned.usage.usedPercent, 60);
    assert.equal(probeAligned.usage.usedTokens, 301_000);

    // Ignoring "compacted" aria-label even when !compactedPending
    nativeBtn.setAttribute('aria-label', '95% compacted');
    const ignoreCompactedAria = readDomContextUsage(doc, card, 'conv-align');
    assert.equal(ignoreCompactedAria.usedPercent, 58.1);
    assert.equal(ignoreCompactedAria.usedTokens, 301_000);

    // 3) compactedPending === true MUST NOT merge estimatedUsedTokens, nativeAria, or models[]
    nativeBtn.setAttribute('aria-label', '84% context used');
    fiberCw = {
      usedPercent: 18,
      usedTokens: 90_000,
      maxTokens: 1_000_000,
      estimatedUsedTokens: 450_000,
      compactedPending: true,
      hasOrchestrator: true,
      models: [
        { role: 'execution', isCurrent: true, maxTokens: 1_000_000, usedPercent: 18, usedTokens: 90_000 },
        { role: 'planner', shortName: 'Opus 4.6', compactions: 1, maxTokens: 1_000_000, usedPercent: 86, usedTokens: 860_000 },
      ],
      source: 'post-compact-estimate',
    };
    const pendingSafe = readDomContextUsage(doc, card, 'conv-align');
    assert.equal(pendingSafe.compactedPending, true);
    assert.equal(pendingSafe.usedPercent, 18);
    assert.equal(pendingSafe.usedTokens, 90_000);
    const probePendingSafe = vm.runInNewContext(buildUnifiedProbeExpression(), {
      document: doc,
      location: { pathname: '/c/conv-align', hostname: '127.0.0.1', protocol: 'http:' },
      __agyNativeAdapter: { composerCascadeId: () => 'conv-align' },
    });
    assert.equal(probePendingSafe.usage.usedPercent, 18);
    assert.equal(probePendingSafe.usage.usedTokens, 90_000);

    // 4) Plan-Execute hasOrchestrator:
    // 4a) isCurrent === 'planner' MUST NOT pull other models[]
    nativeBtn.setAttribute('aria-label', '22% context used');
    fiberCw = {
      usedPercent: 22,
      usedTokens: 220_000,
      maxTokens: 1_000_000,
      compactedPending: false,
      hasOrchestrator: true,
      models: [
        { role: 'planner', isCurrent: true, shortName: 'Sonnet 4.6', maxTokens: 1_000_000, usedPercent: 22, usedTokens: 220_000 },
        { role: 'planner', isCurrent: false, shortName: 'Opus 4.6', compactions: 3, maxTokens: 1_000_000, usedPercent: 91, usedTokens: 910_000 },
      ],
    };
    const plannerCurrent = readDomContextUsage(doc, card, 'conv-align');
    assert.equal(plannerCurrent.usedPercent, 22);
    assert.equal(plannerCurrent.usedTokens, 220_000);

    // 4b) isCurrent === 'execution' narrows via model-selector-trigger -> max compactions -> maxTokens match
    const modelTrigger = doc.createElement('button');
    modelTrigger.setAttribute('data-testid', 'model-selector-trigger');
    modelTrigger.textContent = 'Claude Opus 4.6';
    modelTrigger.setAttribute('aria-label', 'Model: Claude Opus 4.6 (Thinking)');
    card.appendChild(modelTrigger);

    fiberCw = {
      usedPercent: 14,
      usedTokens: 140_000,
      maxTokens: null,
      compactedPending: false,
      hasOrchestrator: true,
      models: [
        { role: 'execution', isCurrent: true, shortName: 'Flash', maxTokens: 1_000_000, usedPercent: 14, usedTokens: 140_000 },
        { role: 'planner', shortName: 'Sonnet 4.6', fullName: 'Claude Sonnet 4.6', compactions: 5, maxTokens: 1_000_000, usedPercent: 93, usedTokens: 930_000 },
        { role: 'planner', shortName: 'Opus 4.6', fullName: 'Claude Opus 4.6 (Thinking)', compactions: 1, maxTokens: 1_000_000, usedPercent: 89, usedTokens: 890_000 },
        { role: 'planner', shortName: 'Opus 4.6', fullName: 'Claude Opus 4.6 (Thinking)', compactions: 2, maxTokens: 200_000, usedPercent: 72, usedTokens: 144_000 },
        { role: 'planner', shortName: 'Opus 4.6', fullName: 'Claude Opus 4.6 (Thinking)', compactions: 2, maxTokens: 1_000_000, usedPercent: 65, usedTokens: 650_000 },
      ],
    };
    const promoted = readDomContextUsage(doc, card, 'conv-align');
    assert.equal(promoted.usedPercent, 65);
    assert.equal(promoted.usedTokens, 650_000);
    assert.equal(promoted.maxTokens, 1_000_000);

    const probePromoted = vm.runInNewContext(buildUnifiedProbeExpression(), {
      document: doc,
      location: { pathname: '/c/conv-align', hostname: '127.0.0.1', protocol: 'http:' },
      __agyNativeAdapter: { composerCascadeId: () => 'conv-align' },
    });
    assert.equal(probePromoted.usage.usedPercent, 65);
    assert.equal(probePromoted.usage.usedTokens, 650_000);
    assert.equal(probePromoted.usage.maxTokens, 1_000_000);

    // 5) P1-5: Sibling card's 95% indicator and model-selector-trigger MUST NOT pollute current card's 22% usage
    const siblingCard = doc.createElement('div');
    siblingCard.className = 'surface-composer-card';
    const siblingNative = doc.createElement('button');
    siblingNative.setAttribute('data-testid', 'context-usage-indicator');
    siblingNative.setAttribute('aria-label', '95% context used');
    const siblingModelBtn = doc.createElement('button');
    siblingModelBtn.setAttribute('data-testid', 'model-selector-trigger');
    siblingModelBtn.textContent = 'Claude Sonnet 4.6';
    siblingCard.append(siblingNative, siblingModelBtn);
    doc.body.appendChild(siblingCard);

    nativeBtn.remove();
    modelTrigger.remove();
    fiberCw = {
      usedPercent: 22,
      usedTokens: 220_000,
      maxTokens: 1_000_000,
      compactedPending: false,
      hasOrchestrator: true,
      models: [
        { role: 'execution', isCurrent: true, shortName: 'Flash', maxTokens: 1_000_000, usedPercent: 22, usedTokens: 220_000 },
        { role: 'planner', shortName: 'Sonnet 4.6', fullName: 'Claude Sonnet 4.6', compactions: 0, maxTokens: 1_000_000, usedPercent: 90, usedTokens: 900_000 },
        { role: 'planner', shortName: 'Opus 4.6', fullName: 'Claude Opus 4.6', compactions: 2, maxTokens: 1_000_000, usedPercent: 30, usedTokens: 300_000 },
      ],
    };
    const scopedToCard = readDomContextUsage(doc, card, 'conv-align');
    assert.equal(scopedToCard.usedPercent, 30, 'Must not pick 95% native indicator or Sonnet 4.6 selector from sibling card');
    assert.equal(scopedToCard.usedTokens, 300_000);
  });

  it('Test U (Antigravity v2.38.0 contextScopeItemMention [/compact](slashCommand;compact), Enum 1, Rejection & Manual Pass-Through)', async (t) => {
    // 1) Happy path with Antigravity v2.38.0 contextScopeItemMention getTextContent() === '[/compact](slashCommand;compact)' and focusPreset='coding'
    const hScope = createRendererHarness({
      config: { mode: 'auto', autoResend: true, focusPreset: 'coding' },
      enableContextScopeMention: true,
      contextScopeText: '[/compact](slashCommand;compact)',
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Context scope prompt',
    });
    t.after(() => hScope.destroy());

    assert.equal(hScope.sandbox.__ptModAutoCompact.getState().health.hasContextScopeMention, true);
    hScope.pressEnter();
    await waitFor(() => hScope.submissions.length >= 2 && !hScope.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: '[/compact](slashCommand;compact) auto-compact + resend',
    });
    assert.equal(hScope.submissions[0].isCompactPill, true);
    assert.equal(hScope.submissions[0].mentionNode.type, 'contextScopeItemMention');
    assert.equal(hScope.submissions[0].mentionNode.trigger, '@');
    assert.equal(hScope.submissions[0].mentionNode.value, 'contextScopeItemMention');
    assert.equal(hScope.submissions[0].mentionNode.data.mentionText, 'compact');
    const scopePayload = JSON.parse(hScope.submissions[0].mentionNode.data.data);
    assert.equal(scopePayload.slashCommand.info.name, 'compact');
    assert.equal(scopePayload.slashCommand.info.type, 'SLASH_COMMAND_TYPE_SYSTEM');
    assert.equal(hScope.submissions[0].text.startsWith('[/compact](slashCommand;compact) '), true);
    assert.equal(hScope.submissions[0].text.includes(FOCUS_PRESET_PROMPTS.coding), true);
    assert.equal(hScope.submissions[1].text, 'Context scope prompt');

    // Empty focusPrompt with '[/compact](slashCommand;compact)' also succeeds, and manual '[swarm](slashCommand;swarm)' passes through unintercepted!
    hScope.setUsage('conv-a', { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 });
    hScope.sandbox.__ptModAutoCompact.setConfig({ ...hScope.sandbox.__ptModAutoCompact.config, focusPreset: 'none' });
    hScope.lexical.setText('[swarm](slashCommand;swarm)');
    const swarmEv = hScope.pressEnter();
    assert.equal(swarmEv.defaultPrevented, false, 'Manual v2.38.0 slash command chip must pass through unintercepted');
    assert.equal(hScope.submissions.length, 2);

    // Empty focus with [/compact](slashCommand;compact) + numeric proto3 enum info.type === 1
    const hEnum1 = createRendererHarness({
      config: { mode: 'auto', autoResend: true, focusPreset: 'none' },
      enableContextScopeMention: true,
      contextScopeText: '[/compact](slashCommand;compact)',
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Numeric enum 1 draft',
    });
    t.after(() => hEnum1.destroy());
    const OrigCsm = hEnum1.lexical._nodes.get('contextScopeItemMention').klass;
    hEnum1.lexical._nodes.set('contextScopeItemMention', {
      klass: class extends OrigCsm {
        static importJSON(json) {
          const parsed = JSON.parse(String(json?.data?.data || '{}'));
          parsed.slashCommand.info.type = 1;
          return OrigCsm.importJSON({
            ...json,
            data: { ...json.data, data: JSON.stringify(parsed) },
          });
        }
      },
    });
    hEnum1.pressEnter();
    await waitFor(() => hEnum1.submissions.length >= 2 && !hEnum1.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'numeric proto3 enum type===1 auto-compact + resend',
    });
    assert.equal(JSON.parse(hEnum1.submissions[0].mentionNode.data.data).slashCommand.info.type, 1);
    assert.equal(hEnum1.submissions[1].text, 'Numeric enum 1 draft');

    // Verify both uninstalled and installed buildUnifiedProbeExpression report hasContextScopeMention=true
    const probeUninstalledScope = vm.runInNewContext(buildUnifiedProbeExpression(), {
      document: hScope.doc,
      location: { pathname: '/c/conv-a', hostname: '127.0.0.1', protocol: 'http:' },
      __agyNativeAdapter: { composerCascadeId: () => 'conv-a' },
    });
    assert.equal(probeUninstalledScope.installed, false);
    assert.equal(probeUninstalledScope.health.hasContextScopeMention, true);
    const probeInstalledScope = vm.runInContext(buildUnifiedProbeExpression(), hScope.ctx);
    assert.equal(probeInstalledScope.installed, true);
    assert.equal(probeInstalledScope.health.hasContextScopeMention, true);

    // 1b) Leftover '[/compact](slashCommand;compact)' is safely replaced by original draft on abort/cancel
    const hLeftover = createRendererHarness({
      config: { mode: 'auto', autoResend: true, focusPreset: 'writing' },
      enableContextScopeMention: true,
      contextScopeText: '[/compact](slashCommand;compact)',
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Restore over leftover [/compact] chip',
      onCompactSubmit(rec, api) {
        // Leave [/compact](slashCommand;compact) + focus in composer and fail to transition busy -> start-timeout restores draft over leftover!
      },
    });
    t.after(() => hLeftover.destroy());
    hLeftover.pressEnter();
    await waitFor(() => !hLeftover.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'leftover [/compact](slashCommand;compact) restored on start-timeout',
    });
    assert.equal(hLeftover.lexical.getText(), 'Restore over leftover [/compact] chip');

    // 2) Broken '@contextScopeItemMention' fallback text is REJECTED and falls back to beautifulMention
    const hFallback = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      enableContextScopeMention: true,
      contextScopeText: '@contextScopeItemMention',
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Fallback to beautifulMention',
    });
    t.after(() => hFallback.destroy());
    hFallback.pressEnter();
    await waitFor(() => hFallback.submissions.length >= 2 && !hFallback.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'reject @contextScopeItemMention and fall back to beautifulMention',
    });
    assert.equal(hFallback.submissions[0].mentionNode.type, 'beautifulMention');
    assert.equal(hFallback.submissions[1].text, 'Fallback to beautifulMention');

    // 3) Broken '@contextScopeItemMention' with NO beautifulMention & NO slash menu aborts cleanly with draft intact
    const hReject = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      enableContextScopeMention: true,
      contextScopeText: '@contextScopeItemMention',
      disableBmImportJson: true,
      initialUsage: { usedPercent: 75, usedTokens: 350_000, maxTokens: 1_000_000 },
      initialText: 'Never send broken fallback',
    });
    t.after(() => hReject.destroy());
    hReject.pressEnter();
    await waitFor(() => !hReject.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 3000,
      label: 'broken @contextScopeItemMention aborts cleanly',
    });
    assert.equal(hReject.submissions.length, 0);
    assert.equal(hReject.lexical.getText(), 'Never send broken fallback');
  });

  it('Test V (P1-1 Manual Submit Guard, pendingRestoresByCascade TTL Expiry & syncNavigationState Guard)', async (t) => {
    let fakeNow = 1_700_000_000_000;
    const h = createRendererHarness({
      config: { mode: 'auto', autoResend: true, persistDraftBackup: true },
      initialCascadeId: 'conv-a',
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Draft to cancel and send manually',
      nowFn: () => fakeNow,
      onCompactSubmit(rec, api) {
        api.lexical.clear();
        api.runningConversations.add(rec.cascadeId);
        // Cancel immediately after submit starts so markRecovery('cancelled', { autoBackfilled: true }) runs
        setTimeout(() => {
          const cancelBtn = api.doc.querySelector('[data-testid="ptmod-auto-compact-cancel"]');
          cancelBtn?.click();
          setTimeout(() => {
            api.runningConversations.delete(rec.cascadeId);
            api.setUsage(rec.cascadeId, { usedPercent: 18, usedTokens: 90_000, maxTokens: 1_000_000 });
          }, 80);
        }, 60);
      },
    });
    t.after(() => h.destroy());

    h.pressEnter();
    await waitFor(() => h.sandbox.__ptModAutoCompact.getState().pendingRestoreCount === 1 && !h.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'cancelled job queues pendingRestore with autoBackfilled=true',
    });
    assert.equal(h.lexical.getText(), 'Draft to cancel and send manually');
    assert.ok(h.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'));

    // Switching A -> B -> empty A MUST NOT reset autoBackfilled=false for reason='cancelled' (so empty A stays empty!)
    h.switchConversation('conv-b', { text: 'In conv B' });
    h.switchConversation('conv-a', { text: '' });
    assert.equal(h.lexical.getText(), '', 'autoBackfilled must remain true for cancelled reason so returning does not re-fill');

    // P1-1: Empty + busy WITHOUT manualSubmitSeenAt MUST NOT delete pendingRestoresByCascade!
    h.runningConversations.add('conv-a');
    h.sandbox.__ptModAutoCompact.setConfig(h.sandbox.__ptModAutoCompact.config);
    assert.equal(h.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'must keep draft if busy occurred without manual submit');
    assert.ok(h.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'));

    // Now simulate user manually pressing Enter on the backfilled draft (even in mode='off'!), clearing composer + busy -> auto-clears!
    h.runningConversations.delete('conv-a');
    h.lexical.setText('Draft to cancel and send manually');
    h.sandbox.__ptModAutoCompact.setConfig({ ...h.sandbox.__ptModAutoCompact.config, mode: 'off' });
    const offSendEv = h.pressEnter();
    assert.equal(offSendEv.defaultPrevented, false, 'mode=off must never preventDefault');
    h.lexical.clear();
    h.runningConversations.add('conv-a');
    h.sandbox.__ptModAutoCompact.setConfig(h.sandbox.__ptModAutoCompact.config);
    assert.equal(h.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 0);
    assert.equal(h.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'), null);
    assert.equal(h.storage.getItem('ptmod:auto-compact:draft:conv-a'), null);

    // Part 2: pendingRestoresByCascade entries older than DRAFT_TTL_MS (10 min) are pruned on syncBadgeAndBackup
    fakeNow += 10_000; // Advance past 5s cooldownMs in FAST_VM_CONFIG
    h.runningConversations.delete('conv-a');
    h.sandbox.__ptModAutoCompact.setConfig({ ...h.sandbox.__ptModAutoCompact.config, mode: 'auto' });
    h.setUsage('conv-a', { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 });
    h.lexical.setText('TTL expired draft');
    h.pressEnter();
    await waitFor(() => h.sandbox.__ptModAutoCompact.getState().pendingRestoreCount === 1 && !h.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'second cancelled job populates pendingRestoresByCascade',
    });

    fakeNow += (10 * 60 * 1000) + 1000;
    h.sandbox.__ptModAutoCompact.setConfig(h.sandbox.__ptModAutoCompact.config);
    assert.equal(h.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 0);
    assert.equal(h.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'), null);
  });

  it('Test W (P1-2 Async Submit Rejection, P1-3 Cross-buildHash Handoff & P1-4 Typing Abort During Insert)', async (t) => {
    // 1) P1-2: Async box.submit() promise rejection after immediate composer clear must NOT confirm sent
    const hRej = createRendererHarness({
      config: { mode: 'auto', autoResend: true, sendReceiptTimeoutMs: 400 },
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Async submit reject test',
      onMessageSubmit(_rec, api) {
        api.lexical.clear(); // immediateCleared === true
        return new Promise((_, reject) => setTimeout(() => reject(new Error('host submit failed')), 45));
      },
    });
    t.after(() => hRej.destroy());
    hRej.pressEnter();
    await waitFor(() => hRej.submissions.length >= 2 && !hRej.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'P1-2 async submit rejection completes',
    });
    assert.equal(hRej.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1);
    assert.ok(hRej.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'));

    // 2) P1-3: Cross-buildHash upgrade handoff preserves pendingRestoresByCascade, while dispose({ preserveRecovery: false }) clears
    hRej.reInject({ mode: 'auto', autoResend: true }, 'upgrade-hash-v2');
    assert.equal(hRej.sandbox.__ptModAutoCompact.buildHash, 'upgrade-hash-v2');
    assert.equal(hRej.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'upgrade handoff must preserve recovery entries');
    assert.ok(hRej.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'));

    hRej.sandbox.__ptModAutoCompact.dispose({ restoreDraft: false, preserveRecovery: false });
    assert.equal(hRej.sandbox.__ptModAutoCompactHandoff, undefined);
    hRej.reInject({ mode: 'auto', autoResend: true }, 'upgrade-hash-v3');
    assert.equal(hRej.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 0);

    // 3) P1-4: Typing during Strategy A 60ms wait aborts cleanly without clearing editor or falling back to Strategy B
    let typedDuringWait = false;
    const hTypeAbort = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      enableContextScopeMention: true,
      contextScopeText: '[/compact](slashCommand;compact)',
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Original before typing',
      onLexicalUpdate(lex) {
        if (!typedDuringWait && lex.getText() === '[/compact](slashCommand;compact)') {
          typedDuringWait = true;
          setTimeout(() => {
            hTypeAbort.pressEnter({ key: 'x', code: 'KeyX', keyCode: 88 });
            lex.setText('User kept typing here');
          }, 15);
        }
      },
    });
    t.after(() => hTypeAbort.destroy());

    hTypeAbort.pressEnter();
    await waitFor(() => typedDuringWait && !hTypeAbort.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 3000,
      label: 'P1-4 user typing abort during Strategy A wait',
    });
    assert.equal(hTypeAbort.submissions.length, 0);
    assert.equal(hTypeAbort.lexical.getText(), 'User kept typing here', 'Must NOT wipe user typing after Strategy A abort');
    assert.equal(hTypeAbort.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1);
  });

  it('Test X (Round-4 P1-A Exact-Draft Submit Guard, P1-B Safe Restore, P1-C Hot-Upgrade Resend Guard & P2-2 execCommand Self-Edit Guard)', async (t) => {
    // 1) P1-A: Exact-draft manual submit guard across rejected submit, non-matching submit, slash command, TTL window, and confirm Promise rejection
    let p1aOffset = 0;
    const hP1A = createRendererHarness({
      config: { mode: 'auto', autoResend: true, persistDraftBackup: true, sendReceiptTimeoutMs: 350 },
      initialCascadeId: 'conv-a',
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Exact original draft',
      nowFn: () => Date.now() + p1aOffset,
      onMessageSubmit() {
        // Ignore resend -> receipt-unconfirmed -> autoBackfilled: true + backup stored
      },
    });
    t.after(() => hP1A.destroy());

    hP1A.pressEnter();
    await waitFor(() => hP1A.submissions.length >= 2 && !hP1A.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'P1-A receipt-unconfirmed baseline',
    });
    assert.equal(hP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1);
    assert.ok(hP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // 1a) Rejected exact-draft submit (stamps manualSubmitSeenAt), then replacing with unrelated message + clear + busy MUST NOT delete backup
    hP1A.pressEnter(); // exact draft rejected (stays in composer, stays idle)
    hP1A.lexical.setText('Different message after rejected submit');
    hP1A.pressEnter();
    hP1A.lexical.clear();
    hP1A.runningConversations.add('conv-a');
    hP1A.sandbox.__ptModAutoCompact.setConfig(hP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'Different submit after rejected matching submit must NOT delete recovery');
    assert.ok(hP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // 1b) Rejected exact-draft submit followed by capture-phase input edit (no handleSubmitEvent) invalidates manualSubmitSeenAt
    hP1A.runningConversations.delete('conv-a');
    hP1A.lexical.setText('Exact original draft');
    hP1A.pressEnter(); // stamps manualSubmitSeenAt
    hP1A.lexical.setText('Edited after rejected exact submit');
    hP1A.editorEl.dispatchEvent(new FakeEvent('input', { bubbles: true }));
    hP1A.lexical.clear();
    hP1A.runningConversations.add('conv-a');
    hP1A.sandbox.__ptModAutoCompact.setConfig(hP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'input edit must invalidate manualSubmitSeenAt');
    assert.ok(hP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // 1c) Rejected exact-draft submit followed by slash command ('/help') -> empty + busy MUST NOT delete backup
    hP1A.runningConversations.delete('conv-a');
    hP1A.lexical.setText('Exact original draft');
    hP1A.pressEnter(); // stamps manualSubmitSeenAt
    hP1A.lexical.setText('/help');
    hP1A.pressEnter(); // slash early return resets manualSubmitSeenAt = 0
    hP1A.lexical.clear();
    hP1A.runningConversations.add('conv-a');
    hP1A.sandbox.__ptModAutoCompact.setConfig(hP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'Slash command after rejected exact submit must NOT delete recovery');
    assert.ok(hP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // 1d) Advancing clock past clearWindowMs (+4000ms) invalidates manualSubmitSeenAt even if empty + busy occurs afterward
    hP1A.runningConversations.delete('conv-a');
    hP1A.lexical.setText('Exact original draft');
    hP1A.pressEnter(); // stamps manualSubmitSeenAt
    p1aOffset += 4_000;
    hP1A.lexical.clear();
    hP1A.runningConversations.add('conv-a');
    hP1A.sandbox.__ptModAutoCompact.setConfig(hP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'Stale manualSubmitSeenAt past clearWindowMs must invalidate');
    assert.ok(hP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // 1f) Restore and submit exact original draft when accepted (empty + busy within clearWindowMs) -> clears both
    hP1A.runningConversations.delete('conv-a');
    hP1A.lexical.setText('Exact original draft');
    hP1A.pressEnter();
    hP1A.lexical.clear();
    hP1A.runningConversations.add('conv-a');
    hP1A.sandbox.__ptModAutoCompact.setConfig(hP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 0);
    assert.equal(hP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'), null);

    // 1e) Confirm-banner "本次直接发送" unsettled deferred Promise ordering guard (reject + resolve)
    let clockOffset = 0;
    let directSubmitMode = 'ignore'; // 'ignore' | 'defer-reject' | 'defer-resolve'
    let rejectDeferredDirect = null;
    let resolveDeferredDirect = null;
    const hConfirmP1A = createRendererHarness({
      config: { mode: 'auto', autoResend: true, persistDraftBackup: true, sendReceiptTimeoutMs: 350 },
      initialCascadeId: 'conv-a',
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Confirm direct send exact draft',
      nowFn: () => Date.now() + clockOffset,
      onMessageSubmit(_rec, api) {
        if (directSubmitMode === 'defer-reject') {
          api.lexical.clear();
          api.runningConversations.add(api.cascadeId);
          return new Promise((_resolve, reject) => { rejectDeferredDirect = reject; });
        }
        if (directSubmitMode === 'defer-resolve') {
          api.lexical.clear();
          api.runningConversations.add(api.cascadeId);
          return new Promise(resolve => { resolveDeferredDirect = resolve; });
        }
      },
    });
    t.after(() => hConfirmP1A.destroy());
    hConfirmP1A.pressEnter();
    await waitFor(() => hConfirmP1A.submissions.length >= 2 && !hConfirmP1A.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 4000,
      label: 'P1-A confirm direct-send baseline',
    });
    clockOffset += 10_000; // Advance past 5s cooldownMs so confirm banner mounts
    hConfirmP1A.sandbox.__ptModAutoCompact.setConfig({ ...hConfirmP1A.sandbox.__ptModAutoCompact.config, mode: 'confirm' });
    hConfirmP1A.setUsage('conv-a', { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 });
    hConfirmP1A.pressEnter();
    const directSendBtn1 = hConfirmP1A.doc.querySelector('[data-testid="ptmod-auto-compact-confirm-send-now"]');
    assert.ok(directSendBtn1);
    directSubmitMode = 'defer-reject';
    directSendBtn1.click();
    assert.equal(typeof rejectDeferredDirect, 'function');

    // BEFORE rejecting the deferred Promise, empty + busy poll MUST NOT delete recovery or localStorage backup!
    hConfirmP1A.sandbox.__ptModAutoCompact.setConfig(hConfirmP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hConfirmP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'Unsettled direct-send Promise must NOT allow premature deletion');
    assert.ok(hConfirmP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // Reject deferred Promise, flush microtasks, poll again, and submit unrelated message -> recovery & backup STILL exist
    rejectDeferredDirect(new Error('deferred direct send rejected'));
    await waitMs(0);
    hConfirmP1A.sandbox.__ptModAutoCompact.setConfig(hConfirmP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hConfirmP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1);
    assert.ok(hConfirmP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));
    hConfirmP1A.runningConversations.delete('conv-a');
    hConfirmP1A.lexical.setText('Unrelated after rejected direct send');
    clockOffset += 10_000;
    hConfirmP1A.sandbox.__ptModAutoCompact.setConfig({ ...hConfirmP1A.sandbox.__ptModAutoCompact.config, mode: 'off' });
    hConfirmP1A.pressEnter();
    hConfirmP1A.lexical.clear();
    hConfirmP1A.runningConversations.add('conv-a');
    hConfirmP1A.sandbox.__ptModAutoCompact.setConfig(hConfirmP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hConfirmP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1);
    assert.ok(hConfirmP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // Now restore exact draft and test positive async path: deferred Promise keeps pending until resolved, then clears!
    hConfirmP1A.runningConversations.delete('conv-a');
    hConfirmP1A.sandbox.__ptModAutoCompact.setConfig({ ...hConfirmP1A.sandbox.__ptModAutoCompact.config, mode: 'confirm' });
    hConfirmP1A.lexical.setText('Confirm direct send exact draft');
    clockOffset += 10_000;
    hConfirmP1A.pressEnter();
    const directSendBtn2 = hConfirmP1A.doc.querySelector('[data-testid="ptmod-auto-compact-confirm-send-now"]');
    assert.ok(directSendBtn2);
    directSubmitMode = 'defer-resolve';
    directSendBtn2.click();
    assert.equal(typeof resolveDeferredDirect, 'function');
    hConfirmP1A.sandbox.__ptModAutoCompact.setConfig(hConfirmP1A.sandbox.__ptModAutoCompact.config);
    assert.equal(hConfirmP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'Must remain queued before deferred Promise resolves');
    assert.ok(hConfirmP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'));
    resolveDeferredDirect();
    await waitMs(0); // Flush Promise.then -> stamps manualSubmitSeenAt & triggers syncBadgeAndBackup()
    assert.equal(hConfirmP1A.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 0);
    assert.equal(hConfirmP1A.storage.getItem('ptmod:auto-compact:draft:conv-a'), null);

    // 2) P1-B: insert-user-edited with [/compact](slashCommand;compact) + new text is never auto-backfilled or overwritten by restore
    let typedAfterPill = false;
    const hP1B = createRendererHarness({
      config: { mode: 'auto', autoResend: true },
      enableContextScopeMention: true,
      contextScopeText: '[/compact](slashCommand;compact)',
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Old snapshot draft',
      onLexicalUpdate(lex) {
        if (!typedAfterPill && lex.getText() === '[/compact](slashCommand;compact)') {
          typedAfterPill = true;
          setTimeout(() => {
            hP1B.pressEnter({ key: 'n', code: 'KeyN', keyCode: 78 });
            lex.setText('[/compact](slashCommand;compact) new user text');
          }, 15);
        }
      },
    });
    t.after(() => hP1B.destroy());
    hP1B.pressEnter();
    await waitFor(() => typedAfterPill && !hP1B.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 3000,
      label: 'P1-B insert-user-edited abort',
    });
    assert.equal(hP1B.submissions.length, 0);
    assert.equal(hP1B.lexical.getText(), '[/compact](slashCommand;compact) new user text');
    assert.equal(hP1B.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1);

    // Neither syncBadgeAndBackup() nor manual backup restore button may overwrite '[/compact](slashCommand;compact) new user text'
    hP1B.sandbox.__ptModAutoCompact.setConfig(hP1B.sandbox.__ptModAutoCompact.config);
    assert.equal(hP1B.lexical.getText(), '[/compact](slashCommand;compact) new user text');
    const p1bRestoreBtn = hP1B.doc.querySelector('[data-testid="ptmod-auto-compact-backup-restore"]');
    assert.ok(p1bRestoreBtn);
    p1bRestoreBtn.click();
    assert.equal(hP1B.lexical.getText(), '[/compact](slashCommand;compact) new user text');

    // 3) P1-C: Hot buildHash upgrade while Phase 4 waitForSendReceipt is pending (resendDispatched === true)
    const hP1C = createRendererHarness({
      config: { mode: 'auto', autoResend: true, persistDraftBackup: true, sendReceiptTimeoutMs: 1200 },
      initialCascadeId: 'conv-a',
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Dispatched once only',
      onMessageSubmit(_rec, api) {
        api.lexical.clear(); // Dispatched and cleared, while async submit promise is still pending receipt
        return new Promise(() => {});
      },
    });
    t.after(() => hP1C.destroy());
    hP1C.pressEnter();
    await waitFor(() => hP1C.submissions.length === 2 && hP1C.sandbox.__ptModAutoCompact.getState().activeJob?.phase === 'waiting-receipt', {
      timeoutMs: 4000,
      label: 'P1-C Phase 4 waiting-receipt',
    });
    assert.equal(hP1C.lexical.getText(), '');

    // Trigger hot buildHash upgrade during waitForSendReceipt (persistDraftBackup=true)
    hP1C.reInject({ mode: 'auto', autoResend: true, persistDraftBackup: true }, 'hot-upgrade-p1c');
    assert.equal(hP1C.sandbox.__ptModAutoCompact.buildHash, 'hot-upgrade-p1c');
    assert.equal(hP1C.lexical.getText(), '', 'Hot upgrade after resendDispatched must NOT re-insert draft into empty composer');
    assert.equal(hP1C.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1);
    assert.ok(hP1C.storage.getItem('ptmod:auto-compact:draft:conv-a'));
    const p1cBanner = hP1C.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]');
    assert.ok(p1cBanner);
    assert.equal(p1cBanner.getAttribute('data-reason'), 'upgrade-handoff-unconfirmed');
    assert.equal(p1cBanner.getAttribute('data-backfilled'), '1');
    assert.ok(p1cBanner.textContent.includes('升级前已尝试自动续发（未确认回执）'));

    // Switching away and back leaves composer empty, and an unrelated submit + busy MUST NOT auto-delete upgrade-handoff-unconfirmed
    hP1C.switchConversation('conv-b', { text: 'In B' });
    hP1C.switchConversation('conv-a', { text: '' });
    assert.equal(hP1C.lexical.getText(), '');
    hP1C.lexical.setText('Other message after rejected upgrade resend');
    hP1C.pressEnter();
    hP1C.lexical.clear();
    hP1C.runningConversations.add('conv-a');
    hP1C.sandbox.__ptModAutoCompact.setConfig(hP1C.sandbox.__ptModAutoCompact.config);
    assert.equal(hP1C.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 1, 'Unrelated submit after unconfirmed upgrade handoff must NOT delete recovery');
    assert.ok(hP1C.storage.getItem('ptmod:auto-compact:draft:conv-a'));

    // Clicking Discard cleanly clears both pendingRestoresByCascade and localStorage backup and removes the banner
    const p1cDiscardBtn = hP1C.doc.querySelector('[data-testid="ptmod-auto-compact-backup-discard"]');
    assert.ok(p1cDiscardBtn);
    p1cDiscardBtn.click();
    assert.equal(hP1C.sandbox.__ptModAutoCompact.getState().pendingRestoreCount, 0);
    assert.equal(hP1C.storage.getItem('ptmod:auto-compact:draft:conv-a'), null);
    assert.equal(hP1C.doc.querySelector('[data-testid="ptmod-auto-compact-backup"]'), null);

    // 4) P2-2: Strategy B document.execCommand('insertText', ...) firing synchronous input does NOT trip userEditedDuringInsert
    let execCommandCalls = 0;
    let savedTextNodeEntry = null;
    const hExecCmd = createRendererHarness({
      config: { mode: 'auto', autoResend: true, focusPreset: 'coding' },
      disableBmImportJson: true,
      enableSlashMenuFallback: true,
      initialUsage: { usedPercent: 78, usedTokens: 390_000, maxTokens: 1_000_000 },
      initialText: 'Strategy B execCommand draft',
      onLexicalUpdate(lex) {
        // Once Strategy B menu click sets beautifulMention, remove 'text' node klass so appendFocusPromptToMention falls back to execCommand
        if (!savedTextNodeEntry && lex.getText().trim() === '/compact') {
          Promise.resolve().then(() => {
            const origOpt = hExecCmd.doc.querySelector('[data-testid="fake-slash-menu"] [role="option"]');
            if (origOpt && !savedTextNodeEntry) {
              const origClick = origOpt.click.bind(origOpt);
              origOpt.click = () => {
                origClick();
                savedTextNodeEntry = lex._nodes.get('text');
                lex._nodes.delete('text');
              };
            }
          });
        }
      },
    });
    t.after(() => hExecCmd.destroy());
    hExecCmd.doc.createRange = () => ({ selectNodeContents() {}, collapse() {} });
    hExecCmd.sandbox.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
    hExecCmd.doc.execCommand = (cmd, _ui, val) => {
      if (cmd !== 'insertText') return false;
      execCommandCalls += 1;
      hExecCmd.editorEl.dispatchEvent(new FakeEvent('beforeinput', { bubbles: true }));
      hExecCmd.editorEl.dispatchEvent(new FakeEvent('input', { bubbles: true }));
      if (savedTextNodeEntry) {
        hExecCmd.lexical._nodes.set('text', savedTextNodeEntry);
      }
      const TextKlass = hExecCmd.lexical._nodes.get('text')?.klass;
      if (TextKlass) {
        const st = hExecCmd.lexical.getEditorState();
        const root = st._nodeMap.get('root');
        const p = root._children[root._children.length - 1];
        p.append(new TextKlass(val));
        st.rebuild();
      }
      return true;
    };

    hExecCmd.pressEnter();
    await waitFor(() => hExecCmd.submissions.length >= 2 && !hExecCmd.sandbox.__ptModAutoCompact.getState().activeJob, {
      timeoutMs: 5000,
      label: 'P2-2 Strategy B execCommand completion',
    });
    assert.ok(execCommandCalls >= 1, 'Expected appendFocusPromptToMention to exercise execCommand fallback');
    assert.equal(hExecCmd.submissions[0].isCompactPill, true);
    assert.equal(hExecCmd.submissions[0].text.includes(FOCUS_PRESET_PROMPTS.coding), true);
    assert.equal(hExecCmd.submissions[1].text, 'Strategy B execCommand draft');
  });
});

function mkdirSafe(dirPath) {
  mkdirSync(dirPath, { recursive: true });
}

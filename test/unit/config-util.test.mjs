import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_CONFIG,
  PLUGIN_ID,
} from '../../src/shared/constants.mjs';
import {
  evaluateCompactionResult,
  hasUsageDroppedBelowHysteresis,
  isForeignPluginDataDir,
  loadConfigSafe,
  migrateLegacyConfigIfNeeded,
  normalizeConfig,
  resolveDataDir,
  writeConfigAtomic,
} from '../../src/shared/config.mjs';
import { runDoctor } from '../../scripts/doctor.mjs';
import { createSidecarController } from '../../sidecars/auto-compact/main.mjs';
import { acquireSingleInstanceLock } from '../../src/shared/lock.mjs';
import {
  computeDirHash,
  formatUsageText,
  isLoopbackUrl,
  safeErrorMessage,
  shredAndUnlink,
} from '../../src/shared/util.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('unit: config, util, and lock', () => {
  it('normalizeConfig validates modes, transportMode, bounds, and legacy aliases', () => {
    const def = normalizeConfig();
    assert.equal(def.schemaVersion, 2);
    assert.equal(def.mode, 'idle-auto');
    assert.equal(def.transportMode, 'auto');
    assert.equal(def.tokenThreshold, 240_000);
    assert.equal(def.postIdleMetricWaitMs, 6_000);
    assert.equal(def.rehydrateEnabled, true);
    assert.equal(def.reanchorNote, '');

    for (const mode of ['idle-auto', 'pre-send-auto', 'confirm', 'off']) {
      assert.equal(normalizeConfig({ mode }).mode, mode);
    }
    assert.equal(normalizeConfig({ mode: 'UNKNOWN' }).mode, 'off');
    assert.equal(normalizeConfig({ enabled: false }).mode, 'off');

    for (const transportMode of ['auto', 'rpc', 'cdp']) {
      assert.equal(normalizeConfig({ transportMode }).transportMode, transportMode);
    }
    assert.equal(normalizeConfig({ transportMode: 'ws-magic' }).transportMode, 'auto');

    const clamped = normalizeConfig({
      percentThreshold: 999,
      tokenThreshold: 1,
      idleGraceMs: 50,
      maxAutoCompactions: 99,
      outboxTtlMs: 5,
      focusPrompt: '  keep\nthis\tprompt  ',
      rehydrateEnabled: false,
      reanchorNote: 'custom note\nline2',
    });
    assert.equal(clamped.percentThreshold, 95);
    assert.equal(clamped.tokenThreshold, 10_000);
    assert.equal(clamped.idleGraceMs, 1_000);
    assert.equal(clamped.maxAutoCompactions, 10);
    assert.equal(clamped.outboxTtlMs, 30_000);
    assert.equal(clamped.focusPreset, 'custom');
    assert.equal(clamped.focusPrompt, 'keep this prompt');
    assert.equal(clamped.rehydrateEnabled, false);
    assert.equal(clamped.reanchorNote, 'custom note\nline2');
  });

  it('loadConfigSafe fails closed on malformed JSON and invalid fields', (t) => {
    const dir = makeTempDir('ac-cfg-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const missing = loadConfigSafe(dir);
    assert.equal(missing.ok, true);
    assert.equal(missing.missing, true);
    assert.equal(missing.config.mode, DEFAULT_CONFIG.mode);

    const cfgPath = join(dir, 'config.json');
    writeFileSync(cfgPath, '{bad json', 'utf8');
    const bad = loadConfigSafe(dir, null);
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'JSON_PARSE_ERROR');
    assert.equal(bad.config.mode, 'off');

    const keptGood = loadConfigSafe(dir, { mode: 'confirm', percentThreshold: 72 });
    assert.equal(keptGood.ok, false);
    assert.equal(keptGood.config.mode, 'confirm');
    assert.equal(keptGood.config.percentThreshold, 72);

    writeFileSync(cfgPath, JSON.stringify({ mode: 'invalid-mode' }), 'utf8');
    const badMode = loadConfigSafe(dir);
    assert.equal(badMode.ok, false);
    assert.equal(badMode.error, 'INVALID_CONFIG_MODE');
    assert.equal(badMode.config.mode, 'off');

    writeFileSync(cfgPath, JSON.stringify({ transportMode: 'bogus' }), 'utf8');
    const badTx = loadConfigSafe(dir);
    assert.equal(badTx.ok, false);
    assert.equal(badTx.error, 'INVALID_CONFIG_TRANSPORT_MODE');
  });

  it('migrateLegacyConfigIfNeeded upgrades postIdleMetricWaitMs 3000->6000 and translates mode/enabled', (t) => {
    const root = makeTempDir('ac-mig-');
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const legacyDir = join(root, 'agy-powertools-mods-auto-compact');
    const newDir = join(root, PLUGIN_ID);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, 'config.json'),
      JSON.stringify({
        mode: 'auto',
        enabled: true,
        postIdleMetricWaitMs: 3000,
        tokenThreshold: 300000,
        hysteresisPercent: 9,
        persistDraftBackup: true,
      }),
      'utf8',
    );

    const res = migrateLegacyConfigIfNeeded(newDir);
    assert.equal(res.migrated, true);
    assert.equal(res.ok, true);
    assert.equal(res.config.schemaVersion, 2);
    assert.equal(res.config.mode, 'pre-send-auto');
    assert.equal(res.config.postIdleMetricWaitMs, 6000);
    assert.equal(res.config.hysteresisDropPct, 9);
    assert.equal(res.config.persistOutboxWal, true);
    assert.equal('enabled' in res.config, false);
    if (process.platform !== 'win32') {
      assert.equal(statSync(res.path).mode & 0o777, 0o600);
    }

    const second = migrateLegacyConfigIfNeeded(newDir);
    assert.equal(second.migrated, false);
    assert.equal(second.reason, 'already-exists');

    const offDir = join(root, 'off-target');
    writeFileSync(join(legacyDir, 'config.json'), JSON.stringify({ enabled: false, postIdleMetricWaitMs: 8000 }), 'utf8');
    const offRes = migrateLegacyConfigIfNeeded(offDir);
    assert.equal(offRes.migrated, true);
    assert.equal(offRes.config.mode, 'off');
    assert.equal(offRes.config.postIdleMetricWaitMs, 8000);
  });

  it('formatUsageText strictly returns "24.3% · 124k/512k" and fallbacks', () => {
    assert.equal(formatUsageText({ usedPercent: 24.34, usedTokens: 124_000, maxTokens: 512_000 }), '24.3% · 124k/512k');
    assert.equal(formatUsageText({ usedPercent: 24.3, usedTokens: 124_000 }), '24.3% · 124k');
    assert.equal(formatUsageText({ usedPercent: 61 }), '61%');
    assert.equal(formatUsageText(null), '--');
    assert.equal(formatUsageText({}), '--');
  });

  it('isLoopbackUrl, safeErrorMessage, shredAndUnlink, and computeDirHash behave safely', (t) => {
    assert.equal(isLoopbackUrl('http://127.0.0.1:62080/x'), true);
    assert.equal(isLoopbackUrl('https://localhost:8443/c/1'), true);
    assert.equal(isLoopbackUrl('ws://[::1]:9222/devtools/page/1'), true);
    assert.equal(isLoopbackUrl('http://evil.example.com:8080/'), false);
    assert.equal(isLoopbackUrl('http://' + 'u:p' + '@' + '127.0.0.1:8080/'), false);
    assert.equal(isLoopbackUrl('file:///tmp/x'), false);

    const scrubbed = safeErrorMessage(new Error('fail at http://127.0.0.1:99?token=secret123'));
    assert.equal(scrubbed.includes('secret123'), false);
    assert.equal(scrubbed.includes('token=[redacted]'), true);

    const dir = makeTempDir('ac-util-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // Verify shredAndUnlink zeroes bytes in place before unlinking via open inode fd
    const secretFile = join(dir, 'wal.json');
    const payload = Buffer.from('sensitive-draft-payload-123456', 'utf8');
    writeFileSync(secretFile, payload, { mode: 0o600 });
    const fd = openSync(secretFile, 'r');
    try {
      assert.equal(shredAndUnlink(secretFile), true);
      assert.equal(existsSync(secretFile), false);
      const after = Buffer.alloc(payload.length);
      const n = readSync(fd, after, 0, payload.length, 0);
      assert.equal(n, payload.length);
      assert.equal(after.every(b => b === 0), true);
    } finally {
      closeSync(fd);
    }
    assert.equal(shredAndUnlink(join(dir, 'nonexistent.json')), false);

    // computeDirHash deterministic + sensitive to nested .mjs changes
    const srcDir = join(dir, 'src');
    mkdirSync(join(srcDir, 'nested'), { recursive: true });
    writeFileSync(join(srcDir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(srcDir, 'nested', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    writeFileSync(join(srcDir, 'notes.txt'), 'ignored', 'utf8');
    const h1 = computeDirHash(srcDir);
    assert.equal(h1, computeDirHash(srcDir));
    writeFileSync(join(srcDir, 'notes.txt'), 'still ignored', 'utf8');
    assert.equal(computeDirHash(srcDir), h1);
    writeFileSync(join(srcDir, 'nested', 'b.mjs'), 'export const b = 3;\n', 'utf8');
    assert.notEqual(computeDirHash(srcDir), h1);
  });

  it('lock heartbeat uses injected clock and fires onLockLost after 3 consecutive failures', (t) => {
    const dir = makeTempDir('ac-lock-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(10_000);
    const lostReasons = [];

    const lock = acquireSingleInstanceLock(dir, {
      clock,
      heartbeatIntervalMs: 5_000,
      maxTouchFailures: 3,
      autoHeartbeat: true,
      onLockLost: reason => lostReasons.push(reason),
      isPidAlive: () => true,
      pid: 4242,
    });
    assert.equal(lock.acquired, true);
    assert.equal(lock.heartbeatActive, true);

    clock.advanceBy(5_000);
    assert.equal(lock.consecutiveFailures, 0);

    // Simulate external removal of lock file -> touch sees missing token -> lock-lost
    rmSync(lock.lockPath, { force: true });
    clock.advanceBy(5_000);
    assert.equal(lock.lost, true);
    assert.deepEqual(lostReasons, ['lock-lost']);
    lock.release();
  });

  it('evaluateCompactionResult and hasUsageDroppedBelowHysteresis classify outcomes cleanly', () => {
    const cfg = writeConfigAtomic(makeTempDir('ac-eval-'), {
      percentThreshold: 60,
      tokenThreshold: 240_000,
      hysteresisDropPct: 8,
      minGainPercent: 8,
      minGainTokens: 20_000,
    }).config;

    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: 51, usedTokens: 200_000 }, cfg), true);
    assert.equal(hasUsageDroppedBelowHysteresis({ usedPercent: 51, usedTokens: 230_000 }, cfg), false);

    const dropped = evaluateCompactionResult(
      { usedPercent: 70, usedTokens: 350_000, maxTokens: 512_000 },
      { usedPercent: 24.3, usedTokens: 124_000, maxTokens: 512_000 },
      cfg,
      { observedBusy: true, checkpointAdvanced: true },
    );
    assert.equal(dropped.status, 'dropped');
    assert.equal(dropped.beforeText, '70% · 350k/512k');
    assert.equal(dropped.afterText, '24.3% · 124k/512k');

    const pending = evaluateCompactionResult(
      { usedPercent: 75, usedTokens: 380_000 },
      { usedPercent: 25, usedTokens: 120_000, compactedPending: true },
      cfg,
      { observedBusy: true, checkpointAdvanced: false },
    );
    assert.equal(pending.status, 'dropped');
    assert.equal(pending.reason, 'post-compact-estimate');
  });

  it('resolveDataDir ignores foreign PLUGIN_DATA directories', () => {
    const fakeHome = join(tmpdir(), 'ac-foreign-plugin-data-home');
    const expected = join(fakeHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
    const foreignPaths = [
      ['', 'Users', 'u', '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'].join('/'),
      ['', 'Users', 'u', '.gemini', 'antigravity', 'plugin_data', 'agy-fast', ''].join('/'),
      ['C:', 'Users', 'u', '.gemini', 'antigravity', 'plugin_data', 'agy-context'].join('\\'),
    ];

    for (const pluginData of foreignPaths) {
      assert.equal(isForeignPluginDataDir(pluginData, PLUGIN_ID), true);
      const env = { HOME: fakeHome, PLUGIN_DATA: pluginData };
      assert.equal(resolveDataDir({ home: fakeHome, env }), expected);
    }

    const ownPluginData = ['', 'Users', 'u', '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID].join('/');
    assert.equal(isForeignPluginDataDir(ownPluginData, PLUGIN_ID), false);
    assert.equal(resolveDataDir({ home: fakeHome, env: { HOME: fakeHome, PLUGIN_DATA: ownPluginData } }), ownPluginData);

    const customDir = '/tmp/custom-ac-data';
    assert.equal(isForeignPluginDataDir(customDir, PLUGIN_ID), false);
    assert.equal(resolveDataDir({ home: fakeHome, env: { HOME: fakeHome, PLUGIN_DATA: customDir } }), customDir);
  });

  it('runDoctor reads own config.json even when PLUGIN_DATA points to a foreign plugin', async (t) => {
    const tmp = makeTempDir('ac-doctor-foreign-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const ownDataDir = join(tmp, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
    mkdirSync(ownDataDir, { recursive: true });
    writeFileSync(
      join(ownDataDir, 'config.json'),
      JSON.stringify({ mode: 'confirm', transportMode: 'cdp' }),
      'utf8',
    );

    const report = await runDoctor({
      home: tmp,
      env: {
        HOME: tmp,
        PLUGIN_DATA: join(tmp, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'),
        ANTIGRAVITY_CDP_PORT_FILE: join(tmp, 'missing-cdp'),
        ANTIGRAVITY_LS_ADDRESS: '',
      },
      isPidAlive: () => false,
    });

    assert.equal(report.config.exists, true);
    assert.equal(report.config.mode, 'confirm');
    assert.equal(report.config.maxAutoCompactions, 2);
    assert.equal(report.config.percentThreshold, 60);
    assert.equal(report.config.tokenThreshold, 240_000);
  });

  it('sidecar updateConfig merges fresh disk edits safely, rejects invalid disk/patches, and logs known keys only', async (t) => {
    const dataDir = makeTempDir('ac-ctrl-cfg-');
    const appDataDir = makeTempDir('ac-ctrl-app-');
    t.after(() => { rmSync(dataDir, { recursive: true, force: true }); rmSync(appDataDir, { recursive: true, force: true }); });
    writeConfigAtomic(dataDir, { mode: 'idle-auto', maxAutoCompactions: 2, persistOutboxWal: true, notifications: { enabled: true, onWatermark: false } });
    const walDir = join(dataDir, 'outbox');
    mkdirSync(walDir, { recursive: true });
    writeFileSync(join(walDir, 'cid-1.json'), JSON.stringify({ items: [{ clientMessageId: 'm1', originCascadeId: 'cid-1', text: 'keep me', status: 'queued', createdAt: Date.now(), expiresAt: Date.now() + 60_000 }] }), 'utf8');
    const ctrl = createSidecarController({
      dataDir, appDataDir,
      env: { HOME: appDataDir, ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CDP_PORT_FILE: join(appDataDir, 'missing') },
      installManifestPath: '', enableAuxServer: false,
    });
    assert.equal(ctrl.acquired, true);
    t.after(() => ctrl.stop());

    // External disk edit with persistOutboxWal:false overridden by UI patch persistOutboxWal:true must NOT shred WAL
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ mode: 'off', maxAutoCompactions: 0, persistOutboxWal: false, notifications: { enabled: true, onWatermark: true } }), 'utf8');
    const res = ctrl.updateConfig({ mode: 'confirm', persistOutboxWal: true, notifications: { onMultiCompaction: false }, secretExtraKey: 'ignore' });
    assert.equal(res.ok, true);
    assert.equal(res.config.mode, 'confirm');
    assert.equal(res.config.maxAutoCompactions, 0);
    assert.equal(res.config.notifications.onWatermark, true);
    assert.equal(res.config.notifications.onMultiCompaction, false);
    assert.equal(existsSync(join(walDir, 'cid-1.json')), true, 'must not shred disk WAL before merging UI patch');

    // Reject non-object / invalid notifications patch without resetting notifications
    assert.equal(ctrl.updateConfig([]).ok, false);
    assert.equal(ctrl.updateConfig({ notifications: null }).ok, false);
    assert.equal(ctrl.updateConfig({ notifications: { enabled: 'false' } }).ok, false);
    assert.equal(ctrl.getStateSnapshot().config.notifications.onMultiCompaction, false);

    // Reject save when disk config.json is malformed instead of overwriting user edit
    writeFileSync(join(dataDir, 'config.json'), '{broken json', 'utf8');
    const badDisk = ctrl.updateConfig({ mode: 'idle-auto' });
    assert.equal(badDisk.ok, false);
    assert.equal(badDisk.status, 409);
    assert.equal(badDisk.error, 'config-disk-invalid');
    assert.equal(readFileSync(join(dataDir, 'config.json'), 'utf8'), '{broken json');

    const logText = readFileSync(join(dataDir, 'auto-compact.log'), 'utf8');
    assert.ok(logText.includes('Config hot-reloaded from disk'));
    assert.ok(logText.includes('Config updated via UI'));
    assert.equal(logText.includes('secretExtraKey'), false);
  });
});

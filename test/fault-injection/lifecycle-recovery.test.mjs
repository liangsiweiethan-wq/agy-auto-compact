import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as realFs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { withBusyRetry } from '../../scripts/install-guard.mjs';
import { installPlugin } from '../../scripts/install.mjs';
import { uninstallPlugin } from '../../scripts/uninstall.mjs';
import { createSidecarController } from '../../sidecars/auto-compact/main.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const SIDECAR_MAIN = join(REPO_ROOT, 'sidecars', 'auto-compact', 'main.mjs');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedWalSending(dataDir, cid, msgId, text) {
  mkdirSync(join(dataDir, 'outbox'), { recursive: true });
  const now = Date.now();
  const walPath = join(dataDir, 'outbox', `${cid}.json`);
  writeFileSync(walPath, JSON.stringify({
    cascadeId: cid,
    items: [{
      clientMessageId: msgId,
      originCascadeId: cid,
      text,
      items: [{ text }],
      media: [],
      createdAt: now,
      expiresAt: now + 600_000,
      status: 'sending',
    }],
  }), { mode: 0o600 });
  return walPath;
}

async function spawnSidecarUntilLocked(env, dataDir, lockPath) {
  const child = spawn(process.execPath, [SIDECAR_MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString('utf8'); });
  const guardPath = join(dataDir, '.runtime.lock.json.acquire.lock');
  const cfgPath = join(dataDir, 'config.json');
  const deadline = Date.now() + 2_000;
  while (
    (!existsSync(lockPath) || !existsSync(cfgPath) || existsSync(guardPath)) &&
    Date.now() < deadline
  ) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(existsSync(lockPath), true, `sidecar failed to acquire lock: ${stderr}`);
  return { child, getStderr: () => stderr };
}

describe('fault-injection: lifecycle signals, WAL crash recovery, and install/uninstall', () => {
  it('abrupt kill (SIGKILL) preserves WAL and recovers sending->unknown on restart (plus POSIX SIGTERM)', async (t) => {
    const tmp = makeTempDir('ac-fi-kill-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const appData = join(tmp, 'appData');
    const dataDir = join(appData, 'plugin_data', 'agy-auto-compact');
    mkdirSync(join(dataDir, 'outbox'), { recursive: true });

    const env = {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      PLUGIN_DATA: dataDir,
      ANTIGRAVITY_CDP_PORT_FILE: join(appData, 'DevToolsActivePort-missing'),
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      NODE_USE_ENV_PROXY: '0',
    };
    delete env.NODE_TEST_CONTEXT;

    const lockPath = join(dataDir, 'runtime.lock.json');

    // 1) Cross-platform abrupt kill (SIGKILL on POSIX, TerminateProcess on Windows) while WAL item is 'sending'
    const runKill = await spawnSidecarUntilLocked(env, dataDir, lockPath);
    const walPath = seedWalSending(dataDir, 'conv-kill', 'msg-kill-1', 'Survive abrupt kill');
    const killExit = new Promise(r => runKill.child.once('exit', (code, signal) => r({ code, signal })));
    runKill.child.kill('SIGKILL');
    await killExit;
    assert.equal(existsSync(walPath), true, 'abrupt kill must preserve outbox WAL');

    // Restart recovers stale lock + transitions crashed 'sending' -> 'unknown'
    const ctrlAfterKill = createSidecarController({
      dataDir,
      appDataDir: appData,
      env,
      enableAuxServer: false,
      installManifestPath: join(REPO_ROOT, 'plugin.json'),
    });
    assert.equal(ctrlAfterKill.acquired, true);
    const killSnap = ctrlAfterKill.getStateSnapshot();
    assert.equal(killSnap.outbox.length, 1);
    assert.equal(killSnap.outbox[0].clientMessageId, 'msg-kill-1');
    assert.equal(killSnap.outbox[0].status, 'unknown');
    await ctrlAfterKill.stop({ disposeRenderers: false });

    // 2) Graceful SIGTERM handler exit 0 + lock release (POSIX only; Windows terminates immediately on SIGTERM)
    if (process.platform !== 'win32') {
      const runTerm = await spawnSidecarUntilLocked(env, dataDir, lockPath);
      const termExit = new Promise(r => runTerm.child.once('exit', (code, signal) => r({ code, signal })));
      runTerm.child.kill('SIGTERM');
      const exited = await termExit;
      assert.equal(exited.code, 0, `unexpected SIGTERM exit: ${JSON.stringify(exited)} ${runTerm.getStderr()}`);
      assert.equal(existsSync(lockPath), false, 'SIGTERM should release runtime.lock.json');
      assert.equal(existsSync(walPath), true, 'SIGTERM must preserve outbox WAL');
    }
  });

  it('install/uninstall --purge-data preserves unrelated JSON inside outbox/ and rehydrate-state/, and handles rollback cleanly', async (t) => {
    const tmp = makeTempDir('ac-fi-inst-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const targetDir = join(tmp, 'plugins', 'agy-auto-compact');
    const dataDir = join(tmp, 'plugin_data', 'agy-auto-compact');

    const installed = installPlugin({ repoRoot: REPO_ROOT, targetDir });
    assert.equal(installed.manifest.name, 'agy-auto-compact');
    for (const reqEntry of ['plugin.json', 'hooks.json', 'package.json', 'sidecars', 'src', 'assets']) {
      assert.equal(existsSync(join(targetDir, reqEntry)), true, `missing installed ${reqEntry}`);
    }
    for (const forbidden of ['.git', '.github', 'node_modules', 'test', 'scripts', 'docs']) {
      assert.equal(existsSync(join(targetDir, forbidden)), false, `forbidden entry copied: ${forbidden}`);
    }

    // Inject real post-backup swap failure AND transient EBUSY during rollback renameSync
    writeFileSync(join(targetDir, 'existing-sentinel.txt'), 'keep-on-failed-upgrade', 'utf8');
    let failSwapOnce = true;
    let rollbackBusyLeft = 1;
    globalThis.__acMockFs = {
      ...realFs,
      renameSync(from, to) {
        if (failSwapOnce && String(from).includes('.tmp-install-')) {
          failSwapOnce = false;
          throw Object.assign(new Error('injected swap failure'), { code: 'EIO' });
        }
        if (rollbackBusyLeft > 0 && String(from).includes('.tmp-backup-') && String(to) === targetDir) {
          rollbackBusyLeft -= 1;
          throw Object.assign(new Error('transient rollback lock'), { code: 'EBUSY' });
        }
        return realFs.renameSync(from, to);
      },
    };
    const hooksHandle = registerHooks({
      resolve(specifier, ctx, next) {
        if (specifier === 'node:fs' && ctx.parentURL?.includes('rollbackCase')) {
          return { shortCircuit: true, url: 'mock:ac-fs-rollback' };
        }
        return next(specifier, ctx);
      },
      load(url, _ctx, next) {
        if (url === 'mock:ac-fs-rollback') {
          const exports = Object.keys(realFs).filter(k => k !== 'default');
          const lines = exports.map(k => `export const ${k} = globalThis.__acMockFs.${k};`);
          lines.push('export default globalThis.__acMockFs;');
          return { shortCircuit: true, format: 'module', source: lines.join('\n') };
        }
        return next(url, _ctx);
      },
    });
    try {
      let mod;
      try {
        mod = await import(`../../scripts/install.mjs?rollbackCase=${Date.now()}`);
      } finally {
        hooksHandle.deregister();
      }
      assert.throws(() => mod.installPlugin({ repoRoot: REPO_ROOT, targetDir, retryDelaysMs: [1, 1] }), /injected swap failure/);
    } finally {
      delete globalThis.__acMockFs;
    }
    assert.equal(readFileSync(join(targetDir, 'existing-sentinel.txt'), 'utf8'), 'keep-on-failed-upgrade');
    assert.equal(readdirSync(join(tmp, 'plugins')).some(n => n.startsWith('.tmp-install-') || n.startsWith('.tmp-backup-')), false);

    // Seed plugin-owned files + decoy/unrelated files in root, outbox/, and rehydrate-state/
    mkdirSync(join(dataDir, 'outbox'), { recursive: true });
    mkdirSync(join(dataDir, 'rehydrate-state'), { recursive: true });
    writeFileSync(join(dataDir, 'config.json'), '{}\n', 'utf8');
    writeFileSync(join(dataDir, 'outbox', 'c1.json'), JSON.stringify({
      cascadeId: 'c1',
      items: [{ clientMessageId: 'm1', text: 'owned', createdAt: 1_700_000_000_000 }],
    }), 'utf8');
    writeFileSync(join(dataDir, 'outbox', 'c1.json.corrupt.456'), '{"cascadeId":"c1","items":[{"clientMessageId":"m1"', 'utf8');
    writeFileSync(join(dataDir, 'outbox', '.c1.json.ac.shred.999.abcd'), Buffer.alloc(16, 0));
    writeFileSync(join(dataDir, 'rehydrate-state', 'c1.json'), JSON.stringify({
      checked_offset: 12,
      last_rehydrated_checkpoint: 10,
      compaction_count: 1,
      active_tokens: 5000,
    }), 'utf8');
    writeFileSync(join(dataDir, 'rehydrate-state', '.c1.json.ac.tmp.999.abcd'), '{"checked_offset":1,"last_rehydrated_checkpoint":1,"compaction_count":0,"active_tokens":10}', 'utf8');

    const unrelatedRoot = join(dataDir, 'user-note.json');
    const unrelatedOutbox = join(dataDir, 'outbox', 'custom-backup.json');
    const wrongNameOutbox = join(dataDir, 'outbox', 'wrong-name.json');
    const emptyItemsOutbox = join(dataDir, 'outbox', 'empty-items.json');
    const unrelatedCorrupt = join(dataDir, 'outbox', 'other.json.corrupt.123');
    const unrelatedShred = join(dataDir, 'outbox', '.foreign.json.ac.shred.999.abcd');
    const decoyState = join(dataDir, 'rehydrate-state', 'decoy.json');
    const unrelatedTmp = join(dataDir, 'rehydrate-state', 'unrelated.ac.tmp.999');
    const siblingForeignCorrupt = join(dataDir, 'outbox', 'c1.json.corrupt.999');
    const siblingForeignTmp = join(dataDir, 'outbox', '.c1.json.ac.tmp.999');
    const siblingForeignShred = join(dataDir, 'outbox', '.c1.json.ac.shred.888.abcd');
    writeFileSync(unrelatedRoot, '{"keep":true}\n', 'utf8');
    writeFileSync(unrelatedOutbox, '{"unrelatedOutbox":true}\n', 'utf8');
    writeFileSync(wrongNameOutbox, JSON.stringify({ cascadeId: 'different-cid', items: [{ clientMessageId: 'm2', createdAt: 1_700_000_000_000 }] }), 'utf8');
    writeFileSync(emptyItemsOutbox, JSON.stringify({ cascadeId: 'empty-items', items: [] }), 'utf8');
    writeFileSync(unrelatedCorrupt, 'foreign non-wal corrupt text', 'utf8');
    writeFileSync(unrelatedShred, 'non-zero foreign data', 'utf8');
    writeFileSync(decoyState, JSON.stringify({ checked_offset: 1 }), 'utf8');
    writeFileSync(unrelatedTmp, 'keep-tmp\n', 'utf8');
    writeFileSync(siblingForeignCorrupt, 'sibling name foreign corrupt', 'utf8');
    writeFileSync(siblingForeignTmp, '{"foreignSibling":true}', 'utf8');
    writeFileSync(siblingForeignShred, 'non-zero sibling foreign shred', 'utf8');

    const uninstalled = await uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir, purgeData: true, skipDispose: true });
    assert.equal(uninstalled.targetRemoved, true);
    assert.equal(existsSync(targetDir), false);
    assert.equal(existsSync(join(dataDir, 'config.json')), false);
    assert.equal(existsSync(join(dataDir, 'outbox', 'c1.json')), false);
    assert.equal(existsSync(join(dataDir, 'outbox', 'c1.json.corrupt.456')), false);
    assert.equal(existsSync(join(dataDir, 'outbox', '.c1.json.ac.shred.999.abcd')), false);
    assert.equal(existsSync(join(dataDir, 'rehydrate-state', 'c1.json')), false);
    assert.equal(existsSync(join(dataDir, 'rehydrate-state', '.c1.json.ac.tmp.999.abcd')), false);
    assert.equal(readFileSync(unrelatedRoot, 'utf8'), '{"keep":true}\n');
    assert.equal(readFileSync(unrelatedOutbox, 'utf8'), '{"unrelatedOutbox":true}\n');
    assert.equal(existsSync(wrongNameOutbox), true);
    assert.equal(existsSync(emptyItemsOutbox), true);
    assert.equal(existsSync(unrelatedCorrupt), true);
    assert.equal(existsSync(unrelatedShred), true);
    assert.equal(existsSync(siblingForeignCorrupt), true);
    assert.equal(existsSync(siblingForeignTmp), true);
    assert.equal(existsSync(siblingForeignShred), true);
    assert.equal(readFileSync(decoyState, 'utf8'), JSON.stringify({ checked_offset: 1 }));
    assert.equal(readFileSync(unrelatedTmp, 'utf8'), 'keep-tmp\n');

    // withBusyRetry retries EBUSY cleanly
    let tries = 0;
    const val = withBusyRetry(() => {
      tries += 1;
      if (tries < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return 'ok';
    }, { retryDelaysMs: [1, 1, 1] });
    assert.equal(val, 'ok');
    assert.equal(tries, 3);
  });
});

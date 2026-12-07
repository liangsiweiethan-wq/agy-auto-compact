import assert from 'node:assert/strict';
import * as realFs from 'node:fs';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildTextOrScopeItemsFromSnapshot,
  createOutboxWal,
} from '../../src/sidecar/outbox-wal.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { LEXICAL_FIXTURES } from '../helpers/fixtures-238.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('unit: outbox WAL & Lexical TextOrScopeItem conversion', () => {
  it('persists WAL atomically with 0600 mode and shreds bytes on markSentAndPurge', (t) => {
    const dir = makeTempDir('ac-wal-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(1_000_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: true, defaultTtlMs: 600_000 });

    const enq = wal.enqueue('cid-1', {
      clientMessageId: 'msg-1',
      text: 'Hold sensitive secret draft',
      lexicalJSON: LEXICAL_FIXTURES.multiline,
    });
    assert.equal(enq.ok, true);
    const walFile = join(dir, 'outbox', 'cid-1.json');
    assert.equal(existsSync(walFile), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(walFile).mode & 0o777, 0o600);
    }

    const size = statSync(walFile).size;
    const fd = openSync(walFile, 'r');
    try {
      assert.equal(wal.markSentAndPurge('cid-1', 'msg-1'), true);
      assert.equal(existsSync(walFile), false);
      assert.equal(wal.getQueue('cid-1').length, 0);
      const buf = Buffer.alloc(size);
      const readBytes = readSync(fd, buf, 0, size, 0);
      assert.equal(readBytes, size);
      assert.equal(buf.every(b => b === 0), true, 'WAL file bytes must be zeroed before unlink');
    } finally {
      closeSync(fd);
    }
  });

  it('maps sending->unknown on crash recovery, quarantines corrupt WALs, and transitions expired unsent items without deletion', (t) => {
    const dir = makeTempDir('ac-wal-ttl-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(5_000_000);

    const wal1 = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: true, defaultTtlMs: 600_000 });
    wal1.enqueue('cid-a', { clientMessageId: 'm-1', text: 'First queued draft' });
    wal1.updateStatus('cid-a', 'm-1', { status: 'sending' });

    clock.advanceBy(300_000);
    wal1.enqueue('cid-a', { clientMessageId: 'm-2', text: 'Newer queued draft' });

    // Plant a corrupt WAL file -> must be quarantined (.corrupt.<ts>), never silently shredded
    const corruptPath = join(dir, 'outbox', 'cid-corrupt.json');
    writeFileSync(corruptPath, '{corrupt json', 'utf8');

    // Crash recovery at +300s: 'sending' maps to 'unknown' (not 'queued') so reconcile verifies before replay
    const wal2 = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: true, defaultTtlMs: 600_000 });
    assert.equal(wal2.loadFromDisk(), 2);
    assert.equal(wal2.getQueue('cid-a')[0].status, 'unknown');
    assert.equal(existsSync(corruptPath), false);
    const outboxFiles = readdirSync(join(dir, 'outbox'));
    assert.equal(outboxFiles.some(n => n.startsWith('cid-corrupt.json.corrupt.')), true);

    // Advance past m-1 600,000ms TTL -> transitions to status='expired' WITHOUT silent deletion
    clock.advanceBy(300_000);
    const expired1 = wal2.pruneExpired();
    assert.equal(expired1.length, 1);
    assert.equal(expired1[0].clientMessageId, 'm-1');
    assert.equal(wal2.getQueue('cid-a')[0].status, 'expired');
    assert.equal(wal2.getQueue('cid-a')[0].lastError, 'ttl-expired');
    assert.equal(wal2.getQueue('cid-a').length, 2);

    // Advance past m-2 TTL -> both retained on disk as expired until explicitly discarded/purged
    clock.advanceBy(300_000);
    const expired2 = wal2.pruneExpired();
    assert.equal(expired2.length, 1);
    assert.equal(wal2.getQueue('cid-a').every(x => x.status === 'expired'), true);
    assert.equal(existsSync(join(dir, 'outbox', 'cid-a.json')), true);

    // Explicit discard removes and shreds when empty
    wal2.discard('cid-a', 'm-1');
    wal2.discard('cid-a', 'm-2');
    assert.equal(existsSync(join(dir, 'outbox', 'cid-a.json')), false);
  });

  it('supports RAM-only mode (persistOutboxWal: false) and shreds existing disk WALs when disabled', (t) => {
    const dir = makeTempDir('ac-wal-ram-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(10_000);

    const ramWal = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: false });
    const res = ramWal.enqueue('cid-ram', { clientMessageId: 'ram-1', text: 'In memory only' });
    assert.equal(res.ok, true);
    assert.equal(ramWal.getQueue('cid-ram').length, 1);
    assert.equal(existsSync(join(dir, 'outbox')), false);

    ramWal.setPersistOutboxWal(true);
    assert.equal(existsSync(join(dir, 'outbox', 'cid-ram.json')), true);
    const emptyDecoy = join(dir, 'outbox', 'empty-items.json');
    const wrongNameDecoy = join(dir, 'outbox', 'wrong-name.json');
    const unprovenCorrupt = join(dir, 'outbox', 'unknown.json.corrupt.777');
    writeFileSync(emptyDecoy, JSON.stringify({ cascadeId: 'empty-items', items: [] }), 'utf8');
    writeFileSync(wrongNameDecoy, JSON.stringify({ cascadeId: 'other-cid', items: [{ clientMessageId: 'x1', createdAt: 10_000 }] }), 'utf8');
    writeFileSync(unprovenCorrupt, 'unproven foreign corrupt content', 'utf8');
    writeFileSync(join(dir, 'outbox', 'cid-ram.json.corrupt.12345'), '{"cascadeId":"cid-ram","items":[{"clientMessageId":"ram-1"', 'utf8');
    writeFileSync(join(dir, 'outbox', 'unrelated-note.json'), JSON.stringify({ custom: true }), 'utf8');
    ramWal.setPersistOutboxWal(false);
    const remainingFiles = readdirSync(join(dir, 'outbox')).sort();
    assert.deepEqual(remainingFiles, ['empty-items.json', 'unknown.json.corrupt.777', 'unrelated-note.json', 'wrong-name.json']);
    assert.equal(ramWal.getQueue('cid-ram').length, 1);

    // persistOutboxWal: false loadFromDisk() also shreds owned disk WALs without loading them
    ramWal.setPersistOutboxWal(true);
    assert.equal(existsSync(join(dir, 'outbox', 'cid-ram.json')), true);
    const ramOnlyReload = createOutboxWal({ pluginDataDir: dir, clock, persistOutboxWal: false });
    assert.equal(ramOnlyReload.loadFromDisk(), 0);
    assert.equal(existsSync(join(dir, 'outbox', 'cid-ram.json')), false);
  });

  it('keeps RAM unpoisoned on ENOSPC/unlink failures and preserves corrupt file if quarantine renameSync fails', async (t) => {
    const dir = makeTempDir('ac-wal-io-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(20_000);
    const faults = { failWrite: false, failUnlink: false, failShredRm: false, failQuarantineRename: false };

    globalThis.__acWalMockFs = {
      ...realFs,
      writeSync(fd, buf, ...rest) {
        if (faults.failWrite) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        return realFs.writeSync(fd, buf, ...rest);
      },
      renameSync(from, to) {
        if (faults.failQuarantineRename && String(to).includes('.corrupt.')) {
          throw Object.assign(new Error('EACCES: rename blocked'), { code: 'EACCES' });
        }
        if (faults.failUnlink && String(to).includes('.ac.shred.')) {
          throw Object.assign(new Error('EACCES: shred rename failed'), { code: 'EACCES' });
        }
        return realFs.renameSync(from, to);
      },
      rmSync(p, opts) {
        if (faults.failShredRm && String(p).includes('.ac.shred.')) {
          throw Object.assign(new Error('EPERM: rm shred temp failed'), { code: 'EPERM' });
        }
        return realFs.rmSync(p, opts);
      },
    };

    const tag = `walIo=${Date.now()}`;
    const hooksHandle = registerHooks({
      resolve(specifier, ctx, next) {
        if (ctx.parentURL?.includes('walIo') && specifier === '../shared/util.mjs') {
          return next(`${specifier}?${tag}`, ctx);
        }
        if (specifier === 'node:fs' && ctx.parentURL?.includes('walIo')) {
          return { shortCircuit: true, url: 'mock:ac-fs-wal' };
        }
        return next(specifier, ctx);
      },
      load(url, _ctx, next) {
        if (url === 'mock:ac-fs-wal') {
          const exports = Object.keys(realFs).filter(k => k !== 'default');
          const lines = exports.map(k => `export const ${k} = globalThis.__acWalMockFs.${k};`);
          lines.push('export default globalThis.__acWalMockFs;');
          return { shortCircuit: true, format: 'module', source: lines.join('\n') };
        }
        return next(url, _ctx);
      },
    });

    try {
      const { createOutboxWal: createHookedWal } = await import(`../../src/sidecar/outbox-wal.mjs?${tag}`);
      const wal = createHookedWal({ pluginDataDir: dir, clock, persistOutboxWal: true, defaultTtlMs: 600_000 });

      // 1) Enqueue write failure must NOT mutate RAM -> retry with same clientMessageId also fails (no fake deduplicated: true)
      faults.failWrite = true;
      const e1 = wal.enqueue('cid-io', { clientMessageId: 'm-io-1', text: 'Critical draft' });
      assert.equal(e1.ok, false);
      assert.match(e1.reason, /ENOSPC/);
      assert.equal(wal.getQueue('cid-io').length, 0);
      const eRetry = wal.enqueue('cid-io', { clientMessageId: 'm-io-1', text: 'Critical draft' });
      assert.equal(eRetry.ok, false);
      assert.equal(eRetry.deduplicated, undefined);

      // Persist two valid items, then fail updateStatus & markSentAndPurge writes
      faults.failWrite = false;
      assert.equal(wal.enqueue('cid-io', { clientMessageId: 'm-io-1', text: 'Critical draft' }).ok, true);
      assert.equal(wal.enqueue('cid-io', { clientMessageId: 'm-io-2', text: 'Second draft' }).ok, true);

      faults.failWrite = true;
      assert.equal(wal.updateStatus('cid-io', 'm-io-1', { status: 'sending' }), null);
      assert.equal(wal.getQueue('cid-io')[0].status, 'queued');
      assert.equal(wal.markSentAndPurge('cid-io', 'm-io-1'), false);
      assert.equal(wal.getQueue('cid-io').length, 2);

      // Fail renameSync inside shredAndUnlink -> canonical file bytes untouched on disk & RAM intact
      faults.failWrite = false;
      assert.equal(wal.markSentAndPurge('cid-io', 'm-io-2'), true);
      const cidIoPath = join(dir, 'outbox', 'cid-io.json');
      const rawBeforeShredFail = readFileSync(cidIoPath, 'utf8');
      faults.failUnlink = true;
      assert.equal(wal.markSentAndPurge('cid-io', 'm-io-1'), false);
      assert.equal(wal.getQueue('cid-io').length, 1);
      assert.equal(readFileSync(cidIoPath, 'utf8'), rawBeforeShredFail);

      // Fail rmSync AFTER rename+zeroing -> canonical WAL gone, .ac.shred leftover swept cleanly on loadFromDisk()
      faults.failUnlink = false;
      faults.failShredRm = true;
      assert.equal(wal.markSentAndPurge('cid-io', 'm-io-1'), true);
      assert.equal(existsSync(cidIoPath), false);
      assert.equal(readdirSync(join(dir, 'outbox')).some(n => n.includes('.ac.shred.')), true);
      faults.failShredRm = false;
      wal.loadFromDisk();
      assert.equal(readdirSync(join(dir, 'outbox')).some(n => n.includes('.ac.shred.')), false);

      // 2) Quarantine renameSync failure preserves original corrupt file intact (never shredded)
      const badPath = join(dir, 'outbox', 'cid-bad.json');
      writeFileSync(badPath, '{corrupt json', 'utf8');
      faults.failUnlink = false;
      faults.failQuarantineRename = true;
      wal.loadFromDisk();
      assert.equal(existsSync(badPath), true);
      faults.failQuarantineRename = false;
      wal.loadFromDisk();
      assert.equal(existsSync(badPath), false);

      // 3) Foreign valid JSON stays untouched (not quarantined); owned .ac.shred. leftover swept; RAM claim mutex works
      const foreignJson = join(dir, 'outbox', 'foreign-note.json');
      const leftoverShred = join(dir, 'outbox', '.cid-io.json.ac.shred.123.abcd');
      writeFileSync(foreignJson, JSON.stringify({ thirdParty: true }), 'utf8');
      writeFileSync(leftoverShred, Buffer.alloc(16, 0));
      wal.loadFromDisk();
      assert.equal(existsSync(foreignJson), true);
      assert.equal(existsSync(leftoverShred), false);
      assert.equal(wal.tryClaim('m-claim-1'), true);
      assert.equal(wal.tryClaim('m-claim-1'), false);
      assert.equal(wal.isClaimed('m-claim-1'), true);
      wal.releaseClaim('m-claim-1');
      assert.equal(wal.isClaimed('m-claim-1'), false);
    } finally {
      hooksHandle.deregister();
      delete globalThis.__acWalMockFs;
    }
  });

  it('buildTextOrScopeItemsFromSnapshot handles multiline, autolink, nested lists, ghost-text, and @file/@folder', () => {
    const multi = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.multiline });
    assert.equal(multi.ok, true);
    assert.deepEqual(multi.items, [{ text: 'First requirement line\nSecond requirement line' }]);

    const link = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.autolink });
    assert.equal(link.ok, true);
    assert.deepEqual(link.items, [{ text: 'Check endpoint http://127.0.0.1:8080/health now' }]);

    const listRes = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.lists });
    assert.equal(listRes.ok, true);
    const listText = listRes.items.map(i => i.text).join('');
    assert.ok(listText.includes('1. Decimal item'));
    assert.ok(listText.includes('   a. Alpha item'));
    assert.ok(listText.includes('      ii. Roman item'));
    assert.ok(listText.includes('2. Second decimal'));
    assert.ok(listText.includes('- Bullet item'));

    const ghost = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.ghostText });
    assert.equal(ghost.ok, true);
    assert.deepEqual(ghost.items, [{ text: 'Keep real prompt' }]);

    const scope = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.fileMentionScope });
    assert.equal(scope.ok, true);
    assert.equal(scope.mentionCount, 2);
    assert.equal(scope.items[1].item.file.relativeWorkspacePath, 'src/app.mjs');
    assert.equal(scope.items[3].item.directory.directoryUri, 'file:///workspace/repo/src/sidecar');

    const blockedCmd = buildTextOrScopeItemsFromSnapshot({ lexicalJSON: LEXICAL_FIXTURES.compactScopeChip });
    assert.equal(blockedCmd.ok, false);
    assert.equal(blockedCmd.reason, 'mention-slash-command');

    const blockedHelp = buildTextOrScopeItemsFromSnapshot({
      lexicalJSON: { root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text: '/help' }] }] } },
    });
    assert.equal(blockedHelp.ok, false);
    assert.equal(blockedHelp.reason, 'special-slash-command');
  });
});

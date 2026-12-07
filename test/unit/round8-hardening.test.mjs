import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createComposerAdapter } from '../../src/renderer/composer-adapter.mjs';
import { isOwnedShredTempFile } from '../../src/shared/ownership.mjs';
import { createDispatchTransport } from '../../src/sidecar/dispatch-transport.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { FakeDocument } from '../helpers/fake-dom.mjs';
import { createFakeLexical } from '../helpers/fake-lexical.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('unit: Round 8 hardening (WHEN_IDLE RPC replay fence, symmetric sM rich check, status tail allowlist)', () => {
  it('blocks duplicate RPC or CDP replay when accepted WHEN_IDLE RPC has empty trajectory', async (t) => {
    const dir = makeTempDir('ac-r8-rpc-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const clock = createFakeClock(10_000);
    const wal = createOutboxWal({ pluginDataDir: dir, clock });
    wal.enqueue('conv-rpc', { clientMessageId: 'm-when-idle', text: 'Queued on server' });

    let rpcCalls = 0;
    let cdpCalls = 0;
    const tr = createDispatchTransport({
      lsClient: {
        async sendUserCascadeMessage() {
          rpcCalls += 1;
          if (rpcCalls > 1) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
          return {};
        },
        async getCascadeTrajectorySteps() {
          return { steps: [] };
        },
      },
      cdpBridge: {
        async execFallback() {
          cdpCalls += 1;
          return { ok: true, submitted: true };
        },
      },
      telemetryStore: { getSnapshot: () => ({ stepCount: 0, lastUserInputStepIndex: -1 }) },
      outboxWal: wal,
      getConfig: () => ({ transportMode: 'auto' }),
      clock,
    });

    const first = await tr.dispatchResend('conv-rpc', wal.getQueue('conv-rpc')[0]);
    assert.equal(first.status, 'unknown');
    assert.equal(rpcCalls, 1);
    assert.equal(wal.getQueue('conv-rpc')[0].rpcAcceptedOrAmbiguous, true);

    const second = await tr.dispatchResend('conv-rpc', wal.getQueue('conv-rpc')[0]);
    assert.equal(second.status, 'needs-manual');
    assert.equal(second.reason, 'rpc-delivery-unverifiable');
    assert.equal(rpcCalls, 1);
    assert.equal(cdpCalls, 0);
  });

  it('rejects added formatting during debounce after plain-text restore and ignores non-WAL status:active tails', async (t) => {
    const doc = new FakeDocument();
    const card = doc.createElement('div'); card.className = 'surface-composer-card';
    const ed = doc.createElement('div'); ed.setAttribute('data-lexical-editor', 'true');
    const le = createFakeLexical();
    let lexObj = null;
    le.parseEditorState = raw => JSON.parse(JSON.stringify(raw));
    le.setEditorState = st => { lexObj = st; };
    le.getEditorState = () => ({ toJSON: () => lexObj });
    le.update = (fn) => {
      fn?.();
      lexObj = { root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text: 'Plain text' }] }] } };
    };
    ed.__lexicalEditor = le;
    const box = { getMediaAttachments: () => [], submit: () => {} };
    ed.__reactFiber$t = { memoizedProps: { inputBoxRef: { current: box }, cascadeId: 'conv-fmt' } };
    card.appendChild(ed); doc.body.appendChild(card);

    const clock = createFakeClock(20_000);
    const ad = createComposerAdapter({
      document: doc,
      location: { pathname: '/c/conv-fmt' },
      sleep: ms => new Promise(r => clock.setTimeout(r, ms)),
    });
    const plainSnap = {
      text: 'Plain text',
      lexicalJSON: { root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text: 'Plain text' }] }] } },
      items: [],
      hasMentions: false,
      hasUnsupportedRichNodes: false,
      media: [],
    };
    const p = ad.restoreAndMaybeSubmit('conv-fmt', plainSnap, { autoSubmit: true, debounceMs: 50 });
    await clock.advanceAsync(20);
    // Simulate added alignment/indent during submit debounce window
    lexObj = { root: { type: 'root', children: [{ type: 'paragraph', format: 'right', indent: 1, children: [{ type: 'text', text: 'Plain text' }] }] } };
    await clock.advanceAsync(40);
    const res = await p;
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'pre-submit-changed');

    const dir = makeTempDir('ac-r8-shred-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const activeForeign = join(dir, '.conv-rpc.json.ac.shred.30.deadbeef');
    writeFileSync(
      activeForeign,
      Buffer.concat([Buffer.alloc(32, 0), Buffer.from('...,"createdAt":1000,"pluginId":"agy-auto-compact","status":"active"}', 'utf8')]),
    );
    assert.equal(isOwnedShredTempFile('.conv-rpc.json.ac.shred.30.deadbeef', activeForeign), false);

    // Legacy sending WAL recovered via loadFromDisk without provenance also fences duplicate CDP replay
    const legacyDir = makeTempDir('ac-r9-leg-');
    t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(legacyDir, 'outbox'), { recursive: true });
    writeFileSync(join(legacyDir, 'outbox', 'conv-leg.json'), JSON.stringify({
      cascadeId: 'conv-leg',
      items: [{ clientMessageId: 'm-leg-1', originCascadeId: 'conv-leg', createdAt: 1000, status: 'sending', text: 'Legacy' }],
    }), 'utf8');
    const walLeg = createOutboxWal({ pluginDataDir: legacyDir, clock });
    walLeg.loadFromDisk();
    assert.equal(walLeg.getQueue('conv-leg')[0].rpcAcceptedOrAmbiguous, true);
    let legCdp = 0;
    const trLeg = createDispatchTransport({
      lsClient: { async getCascadeTrajectorySteps() { return { steps: [] }; } },
      cdpBridge: { async execFallback() { legCdp += 1; return { ok: true, submitted: true }; } },
      outboxWal: walLeg,
      getConfig: () => ({ transportMode: 'auto' }),
      clock,
    });
    const rLeg = await trLeg.dispatchResend('conv-leg', walLeg.getQueue('conv-leg')[0]);
    assert.equal(rLeg.status, 'needs-manual');
    assert.equal(rLeg.reason, 'rpc-delivery-unverifiable');
    assert.equal(legCdp, 0);

    const expDir = join(legacyDir, 'expired-legacy');
    mkdirSync(join(expDir, 'outbox'), { recursive: true });
    writeFileSync(join(expDir, 'outbox', 'conv-exp.json'), JSON.stringify({
      cascadeId: 'conv-exp',
      items: [{ clientMessageId: 'm-exp-1', originCascadeId: 'conv-exp', createdAt: 100, expiresAt: 500, status: 'unknown', text: 'Expired unknown' }],
    }), 'utf8');
    const expClock = createFakeClock(10_000);
    const walExp = createOutboxWal({ pluginDataDir: expDir, clock: expClock });
    walExp.loadFromDisk();
    const loadedExp = walExp.getQueue('conv-exp')[0];
    assert.equal(loadedExp.status, 'expired');
    assert.equal(loadedExp.rpcAcceptedOrAmbiguous, true);
    let expCdp = 0;
    const trExp = createDispatchTransport({
      lsClient: { async getCascadeTrajectorySteps() { return { steps: [] }; } },
      cdpBridge: { async execFallback() { expCdp += 1; return { ok: true, submitted: true }; } },
      outboxWal: walExp,
      getConfig: () => ({ transportMode: 'auto' }),
      clock: expClock,
    });
    const rExp = await trExp.dispatchResend('conv-exp', loadedExp);
    assert.equal(rExp.status, 'needs-manual');
    assert.equal(rExp.reason, 'rpc-delivery-unverifiable');
    assert.equal(expCdp, 0);

    // Case A: pre-upgrade WAL already saved with status='expired' and missing retryCount
    const expDiskDir = join(legacyDir, 'expired-on-disk');
    mkdirSync(join(expDiskDir, 'outbox'), { recursive: true });
    writeFileSync(join(expDiskDir, 'outbox', 'conv-exp-disk.json'), JSON.stringify({
      cascadeId: 'conv-exp-disk',
      items: [{ clientMessageId: 'm-exp-disk-1', originCascadeId: 'conv-exp-disk', createdAt: 100, expiresAt: 500, status: 'expired', text: 'Pre-upgrade expired' }],
    }), 'utf8');
    const walExpDisk = createOutboxWal({ pluginDataDir: expDiskDir, clock: expClock });
    walExpDisk.loadFromDisk();
    const loadedDiskExp = walExpDisk.getQueue('conv-exp-disk')[0];
    assert.equal(loadedDiskExp.status, 'expired');
    assert.equal(loadedDiskExp.rpcAcceptedOrAmbiguous, true);
    let expDiskRpc = 0;
    let expDiskCdp = 0;
    const trExpDisk = createDispatchTransport({
      lsClient: {
        async sendUserCascadeMessage() { expDiskRpc += 1; return {}; },
        async getCascadeTrajectorySteps() { return { steps: [] }; },
      },
      cdpBridge: { async execFallback() { expDiskCdp += 1; return { ok: true, submitted: true }; } },
      outboxWal: walExpDisk,
      getConfig: () => ({ transportMode: 'auto' }),
      clock: expClock,
    });
    const rDiskAuto = await trExpDisk.dispatchResend('conv-exp-disk', loadedDiskExp);
    assert.equal(rDiskAuto.status, 'needs-manual');
    assert.equal(rDiskAuto.reason, 'rpc-delivery-unverifiable');
    const rDiskCdp = await trExpDisk.dispatchResend('conv-exp-disk', walExpDisk.getQueue('conv-exp-disk')[0], { transportMode: 'cdp' });
    assert.equal(rDiskCdp.status, 'needs-manual');
    assert.equal(rDiskCdp.reason, 'rpc-delivery-unverifiable');
    assert.equal(expDiskRpc, 0);
    assert.equal(expDiskCdp, 0);

    // Case B: expired draft with explicit retryCount=0 remains retryable
    const expZeroDir = join(legacyDir, 'expired-zero-retry');
    mkdirSync(join(expZeroDir, 'outbox'), { recursive: true });
    writeFileSync(join(expZeroDir, 'outbox', 'conv-exp-zero.json'), JSON.stringify({
      cascadeId: 'conv-exp-zero',
      items: [{ clientMessageId: 'm-exp-zero-1', originCascadeId: 'conv-exp-zero', createdAt: 100, expiresAt: 500, status: 'expired', retryCount: 0, text: 'Unsent draft' }],
    }), 'utf8');
    const walExpZero = createOutboxWal({ pluginDataDir: expZeroDir, clock: expClock });
    walExpZero.loadFromDisk();
    const loadedZero = walExpZero.getQueue('conv-exp-zero')[0];
    assert.equal(loadedZero.status, 'expired');
    assert.equal(loadedZero.rpcAcceptedOrAmbiguous, undefined);
    let expZeroRpc = 0;
    let expZeroCdp = 0;
    const trExpZero = createDispatchTransport({
      lsClient: {
        async sendUserCascadeMessage() { expZeroRpc += 1; return {}; },
        async getCascadeTrajectorySteps() {
          return { steps: expZeroRpc > 0 ? [{ userInput: { clientMessageId: 'm-exp-zero-1' } }] : [] };
        },
      },
      cdpBridge: { async execFallback() { expZeroCdp += 1; return { ok: true, submitted: true }; } },
      outboxWal: walExpZero,
      getConfig: () => ({ transportMode: 'auto' }),
      clock: expClock,
    });
    const rZero = await trExpZero.dispatchResend('conv-exp-zero', loadedZero);
    assert.equal(rZero.status, 'sent');
    assert.equal(expZeroRpc, 1);
    assert.equal(expZeroCdp, 0);

    const foreignName = '.conv-exp.json.ac.shred.999.deadbeef';
    const foreignShred = join(expDir, 'outbox', foreignName);
    writeFileSync(foreignShred, Buffer.concat([Buffer.alloc(32, 0), Buffer.from(',"status":"queued","expiresAt":2000}', 'utf8')]));
    assert.equal(isOwnedShredTempFile(foreignName, foreignShred), false);
    const ownedName = '.conv-exp.json.ac.shred.998.deadbeef';
    const ownedShred = join(expDir, 'outbox', ownedName);
    writeFileSync(ownedShred, Buffer.concat([Buffer.alloc(32, 0), Buffer.from(',"status":"queued"}],"pluginId":"agy-auto-compact"\n}', 'utf8')]));
    assert.equal(isOwnedShredTempFile(ownedName, ownedShred), true);
  });
});

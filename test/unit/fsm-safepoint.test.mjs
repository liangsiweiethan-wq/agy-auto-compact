import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { normalizeConfig } from '../../src/shared/config.mjs';
import { FSM_STATES, createCompactionFsm } from '../../src/sidecar/compaction-fsm.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';

function makeSnap(cid, overrides = {}) {
  return {
    cascadeId: cid,
    status: 'idle',
    rawStatus: 'CASCADE_RUN_STATUS_IDLE',
    latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_COMPLETED',
    isSubtrajectory: false,
    usedPercent: 72,
    usedTokens: 360_000,
    maxTokens: 500_000,
    compactedPending: false,
    compactionCount: 0,
    latestCheckpoint: { stepIndex: 10 },
    lastModifiedTimeMs: 1_000_000,
    annotations: {},
    ...overrides,
  };
}

describe('unit: compaction FSM safepoint invariants', () => {
  it('Invariant 1 (BOOT_EXEMPT): already-idle sessions at boot do not trigger until a real busy->idle turn', async (t) => {
    const clock = createFakeClock(1_000_000);
    const dispatches = [];
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 15_000 },
      clock,
      onDispatchCompact: async cid => {
        dispatches.push(cid);
        return { ok: true };
      },
    });
    t.after(() => fsm.stop());

    fsm.onTelemetrySnapshot(makeSnap('cid-boot', { status: 'idle', usedPercent: 85 }));
    assert.equal(fsm.getSessionState('cid-boot').bootExempt, true);
    assert.equal(fsm.getSessionState('cid-boot').fsmState, FSM_STATES.IDLE);

    await clock.advanceAsync(30_000);
    assert.equal(dispatches.length, 0);

    fsm.onTelemetrySnapshot(makeSnap('cid-boot', { status: 'busy', rawStatus: 'CASCADE_RUN_STATUS_RUNNING' }));
    assert.equal(fsm.getSessionState('cid-boot').bootExempt, false);
    fsm.onTelemetrySnapshot(makeSnap('cid-boot', { status: 'idle', lastModifiedTimeMs: clock.now() }));
    assert.equal(fsm.getSessionState('cid-boot').fsmState, FSM_STATES.GRACE_WAIT);

    await clock.advanceAsync(15_000);
    assert.deepEqual(dispatches, ['cid-boot']);
  });

  it('Invariant 2 (Transition-only): skips CANCELING, subtrajectories, swarm/plan-execute pause, stale, and cancels GRACE_WAIT on busy/ineligible', async (t) => {
    const clock = createFakeClock(5_000_000);
    const dispatches = [];
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 15_000, idleRecentWindowMs: 1_800_000 },
      clock,
      onDispatchCompact: async cid => {
        dispatches.push(cid);
        return { ok: true };
      },
    });
    t.after(() => fsm.stop());

    const cases = [
      ['cid-cancel', { rawStatus: 'CASCADE_RUN_STATUS_IDLE', latestExecutorTerminationReason: 'USER_CANCELED' }],
      ['cid-sub', { isSubtrajectory: true }],
      ['cid-swarm', { annotations: { swarmPaused: true } }],
      ['cid-stale', { lastModifiedTimeMs: clock.now() - 1_900_000 }],
    ];
    for (const [cid, extra] of cases) {
      fsm.onTelemetrySnapshot(makeSnap(cid, { status: 'busy', rawStatus: 'CASCADE_RUN_STATUS_RUNNING' }));
      fsm.onTelemetrySnapshot(makeSnap(cid, { status: 'idle', lastModifiedTimeMs: clock.now(), ...extra }));
      assert.equal(fsm.getSessionState(cid).fsmState, FSM_STATES.IDLE, `expected ${cid} to skip GRACE_WAIT`);
    }

    fsm.onTelemetrySnapshot(makeSnap('cid-canceling', { status: 'busy' }));
    fsm.onTelemetrySnapshot(makeSnap('cid-canceling', { status: 'canceling', rawStatus: 'CASCADE_RUN_STATUS_CANCELING' }));
    assert.equal(fsm.getSessionState('cid-canceling').fsmState, FSM_STATES.IDLE);

    // GRACE_WAIT cancels immediately when session goes busy or drops below threshold
    fsm.onTelemetrySnapshot(makeSnap('cid-flap', { status: 'busy' }));
    fsm.onTelemetrySnapshot(makeSnap('cid-flap', { status: 'idle', lastModifiedTimeMs: clock.now() }));
    assert.equal(fsm.getSessionState('cid-flap').fsmState, FSM_STATES.GRACE_WAIT);
    assert.ok(fsm.getSessionState('cid-flap').graceExpiresAt > clock.now());

    fsm.onTelemetrySnapshot(makeSnap('cid-flap', { status: 'busy', rawStatus: 'CASCADE_RUN_STATUS_RUNNING' }));
    assert.equal(fsm.getSessionState('cid-flap').fsmState, FSM_STATES.IDLE);
    assert.equal(fsm.getSessionState('cid-flap').graceExpiresAt, 0);

    await clock.advanceAsync(20_000);
    assert.equal(dispatches.length, 0);
  });

  it('Invariant 3: enforces concurrency cap=1, grace countdown, snoozeByTyping, 1-click cancel, re-entrancy guard, and ARMED wake', async (t) => {
    const clock = createFakeClock(1_000_000);
    const dispatches = [];
    let resolveDispatchA;
    const wal = createOutboxWal({ clock, persistOutboxWal: false });
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 15_000, idleSettleMs: 500, cooldownMs: 120_000 },
      clock,
      outboxWal: wal,
      onDispatchCompact: async cid => {
        dispatches.push(cid);
        if (cid === 'cid-a') return new Promise(r => { resolveDispatchA = r; });
        return { ok: true, checkpointConfirmed: true };
      },
      onBeforeSettle: async cid => {
        if (cid === 'cid-a') {
          fsm.onTelemetrySnapshot(makeSnap('cid-a', {
            status: 'idle',
            usedPercent: 24,
            usedTokens: 120_000,
            latestCheckpoint: { stepIndex: 12 },
          }));
        }
      },
    });
    t.after(() => fsm.stop());

    fsm.onTelemetrySnapshot(makeSnap('cid-a', { status: 'busy' }));
    fsm.onTelemetrySnapshot(makeSnap('cid-a', { status: 'idle', lastModifiedTimeMs: clock.now() }));
    assert.equal(fsm.getSessionState('cid-a').fsmState, FSM_STATES.GRACE_WAIT);

    clock.advanceBy(10_000);
    assert.equal(fsm.getSessionState('cid-a').graceRemainingMs, 5_000);
    assert.equal(fsm.snoozeByTyping('cid-a'), true);
    assert.equal(fsm.getSessionState('cid-a').graceRemainingMs, 15_000);

    assert.equal(fsm.cancelGrace('cid-a'), true);
    assert.equal(fsm.getSessionState('cid-a').bypassOnce, true);
    await clock.advanceAsync(20_000);
    assert.equal(dispatches.length, 0);

    fsm.onTelemetrySnapshot(makeSnap('cid-a', { status: 'busy' }));
    fsm.onTelemetrySnapshot(makeSnap('cid-a', { status: 'idle', lastModifiedTimeMs: clock.now() }));
    await clock.advanceAsync(15_000);
    assert.equal(fsm.getSessionState('cid-a').fsmState, FSM_STATES.DISPATCHING);
    const epochBefore = fsm.getSessionState('cid-a').dispatchEpoch;

    // Same-session re-entrancy returns already-compacting without bumping epoch
    const reent = await fsm.triggerManualCompact('cid-a');
    assert.equal(reent.ok, false);
    assert.equal(reent.reason, 'already-compacting');
    assert.equal(fsm.getSessionState('cid-a').dispatchEpoch, epochBefore);

    // Concurrent pre-send cid-b queues in ARMED and auto-wakes when cid-a finishes
    fsm.setConfig({ ...fsm.config, mode: 'pre-send-auto' });
    fsm.onTelemetrySnapshot(makeSnap('cid-b', { status: 'busy', usedPercent: 75 }));
    const preB = await fsm.handlePreSendSubmit('cid-b', { text: 'Queued while A compacts' });
    assert.equal(preB.intercepted, true);
    assert.equal(preB.reason, 'concurrency-cap');
    assert.equal(fsm.getSessionState('cid-b').fsmState, FSM_STATES.ARMED);

    resolveDispatchA({ ok: true, checkpointConfirmed: true });
    await clock.advanceAsync(600);
    assert.equal(fsm.getSessionState('cid-a').fsmState, FSM_STATES.COOLDOWN);
    // cid-b stays ARMED while still busy; wakes cleanly once telemetry reports non-busy idle
    assert.equal(fsm.getSessionState('cid-b').fsmState, FSM_STATES.ARMED);
    assert.deepEqual(dispatches, ['cid-a']);

    fsm.onTelemetrySnapshot(makeSnap('cid-b', { status: 'idle', usedPercent: 75, lastModifiedTimeMs: clock.now() }));
    await clock.flushMicrotasks();
    assert.deepEqual(dispatches, ['cid-a', 'cid-b']);
  });

  it('Invariant 4: compactionCount >= maxAutoCompactions demotes idle-auto & pre-send-auto to handoff while allowing manual', async (t) => {
    const clock = createFakeClock(2_000_000);
    const dispatches = [];
    const wal = createOutboxWal({ clock, persistOutboxWal: false });
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 1_000, maxAutoCompactions: 2 },
      clock,
      outboxWal: wal,
      onDispatchCompact: async cid => {
        dispatches.push(cid);
        return { ok: true };
      },
    });
    t.after(() => fsm.stop());

    fsm.onTelemetrySnapshot(makeSnap('cid-cap', { status: 'busy', compactionCount: 2 }));
    fsm.onTelemetrySnapshot(makeSnap('cid-cap', { status: 'idle', compactionCount: 2, lastModifiedTimeMs: clock.now() }));
    await clock.advanceAsync(5_000);
    assert.equal(dispatches.length, 0);
    assert.equal(fsm.getSessionState('cid-cap').handoffRecommended, true);

    // pre-send-auto also stops intercepting at cap=2
    fsm.setConfig({ ...fsm.config, mode: 'pre-send-auto' });
    assert.equal(fsm.shouldInterceptPreSend('cid-cap'), false);

    // confirm mode and explicit manual trigger remain allowed
    fsm.setConfig({ ...fsm.config, mode: 'confirm' });
    assert.equal(fsm.shouldInterceptPreSend('cid-cap'), true);
    const man = await fsm.triggerManualCompact('cid-cap');
    assert.equal(man.ok, true);
    assert.deepEqual(dispatches, ['cid-cap']);
  });

  it('Invariant 5: monotonic dispatchEpoch fencing, hysteresis reset, dual-axis eval, and 30-item ring cap', async (t) => {
    const clock = createFakeClock(3_000_000);
    let dropTokens = 120_000;
    let dropPct = 24;
    let cpIdx = 10;
    const fsm = createCompactionFsm({
      config: {
        mode: 'idle-auto',
        percentThreshold: 60,
        tokenThreshold: 240_000,
        hysteresisDropPct: 8,
        minGainPercent: 8,
        minGainTokens: 20_000,
        idleGraceMs: 1_000,
        idleSettleMs: 500,
        cooldownMs: 5_000,
        maxAutoCompactions: 10,
      },
      clock,
      onDispatchCompact: async () => {
        cpIdx += 1;
        return { ok: true, checkpointConfirmed: true };
      },
      onBeforeSettle: async (cid) => {
        fsm.onTelemetrySnapshot(makeSnap(cid, {
          status: 'idle',
          usedPercent: dropPct,
          usedTokens: dropTokens,
          latestCheckpoint: { stepIndex: cpIdx },
          lastModifiedTimeMs: clock.now(),
        }));
      },
    });
    t.after(() => fsm.stop());

    dropPct = 55;
    dropTokens = 230_000;
    fsm.onTelemetrySnapshot(makeSnap('cid-ring', { status: 'busy', usedPercent: 70, usedTokens: 350_000 }));
    await fsm.triggerManualCompact('cid-ring');
    assert.equal(fsm.getSessionState('cid-ring').hysteresisLatched, true);
    assert.equal(fsm.getSessionState('cid-ring').dispatchEpoch, 1);

    await clock.advanceAsync(5_000);
    fsm.onTelemetrySnapshot(makeSnap('cid-ring', { status: 'busy', usedPercent: 62, usedTokens: 280_000 }));
    fsm.onTelemetrySnapshot(makeSnap('cid-ring', { status: 'idle', usedPercent: 62, usedTokens: 280_000, lastModifiedTimeMs: clock.now() }));
    assert.equal(fsm.getSessionState('cid-ring').fsmState, FSM_STATES.IDLE);

    fsm.onTelemetrySnapshot(makeSnap('cid-ring', { status: 'idle', usedPercent: 45, usedTokens: 180_000 }));
    assert.equal(fsm.getSessionState('cid-ring').hysteresisLatched, false);

    dropPct = 20;
    dropTokens = 100_000;
    for (let i = 0; i < 35; i += 1) {
      fsm.onTelemetrySnapshot(makeSnap('cid-ring', { status: 'idle', usedPercent: 75, usedTokens: 360_000 }));
      await fsm.triggerManualCompact('cid-ring');
      await clock.advanceAsync(5_000);
    }
    assert.equal(fsm.getRecentOutcomes().length, 30);
    assert.equal(fsm.getSessionState('cid-ring').dispatchEpoch, 36);

    dropPct = 75;
    dropTokens = 360_000;
    fsm.onTelemetrySnapshot(makeSnap('cid-ring', { status: 'idle', usedPercent: 75, usedTokens: 360_000 }));
    await fsm.triggerManualCompact('cid-ring');
    // Unchanged usage polls SETTLING up to postIdleMetricWaitMs (default 6000ms) before tripping circuit
    assert.equal(fsm.getSessionState('cid-ring').fsmState, FSM_STATES.SETTLING);
    await clock.advanceAsync(6_000);
    assert.equal(fsm.getSessionState('cid-ring').circuitOpen, true);
    fsm.resumeSession('cid-ring');
    assert.equal(fsm.getSessionState('cid-ring').circuitOpen, false);
  });

  it('supports maxAutoCompactions=0 (unlimited), guards null/empty coercion, and reconciles handoff + onHandoffRecommended', async (t) => {
    assert.equal(normalizeConfig({ maxAutoCompactions: 0 }).maxAutoCompactions, 0);
    assert.equal(normalizeConfig({ maxAutoCompactions: null }).maxAutoCompactions, 2);
    assert.equal(normalizeConfig({ maxAutoCompactions: '' }).maxAutoCompactions, 2);

    const clock = createFakeClock(4_000_000);
    const dispatches = [];
    const wal = createOutboxWal({ clock, persistOutboxWal: false });
    const fsmUnlim = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 1_000, maxAutoCompactions: 0 },
      clock,
      outboxWal: wal,
      onDispatchCompact: async cid => { dispatches.push(cid); return { ok: true }; },
    });
    t.after(() => fsmUnlim.stop());

    fsmUnlim.onTelemetrySnapshot(makeSnap('cid-unlim', { status: 'busy', compactionCount: 6 }));
    fsmUnlim.onTelemetrySnapshot(makeSnap('cid-unlim', { status: 'idle', compactionCount: 6, lastModifiedTimeMs: clock.now() }));
    assert.equal(fsmUnlim.getSessionState('cid-unlim').handoffRecommended, false);
    await clock.advanceAsync(1_000);
    assert.deepEqual(dispatches, ['cid-unlim']);

    fsmUnlim.setConfig({ ...fsmUnlim.config, mode: 'pre-send-auto' });
    fsmUnlim.onTelemetrySnapshot(makeSnap('cid-pre', { status: 'idle', compactionCount: 6 }));
    assert.equal(fsmUnlim.shouldInterceptPreSend('cid-pre'), true);
    assert.equal(fsmUnlim.getSessionState('cid-pre').handoffRecommended, false);

    const handoffEvents = [];
    const recDispatches = [];
    const fsmCap = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 1_000, maxAutoCompactions: 2 },
      clock,
      onHandoffRecommended: s => handoffEvents.push(s.cascadeId),
      onDispatchCompact: async cid => { recDispatches.push(cid); return { ok: true }; },
    });
    t.after(() => fsmCap.stop());

    fsmCap.onTelemetrySnapshot(makeSnap('cid-rec', { status: 'busy', compactionCount: 2 }));
    fsmCap.onTelemetrySnapshot(makeSnap('cid-rec', { status: 'idle', compactionCount: 2, lastModifiedTimeMs: clock.now() }));
    assert.equal(fsmCap.getSessionState('cid-rec').handoffRecommended, true);
    assert.deepEqual(handoffEvents, ['cid-rec']);

    fsmCap.setConfig({ ...fsmCap.config, maxAutoCompactions: 0 });
    assert.equal(fsmCap.getSessionState('cid-rec').handoffRecommended, false);
    fsmCap.onTelemetrySnapshot(makeSnap('cid-rec', { status: 'busy', compactionCount: 2 }));
    fsmCap.onTelemetrySnapshot(makeSnap('cid-rec', { status: 'idle', compactionCount: 2, lastModifiedTimeMs: clock.now() }));
    await clock.advanceAsync(1_000);
    assert.deepEqual(recDispatches, ['cid-rec']);
  });

  it('wakes idle-auto session armed on concurrency-cap and clears ARMED idle-auto on busy', async (t) => {
    const clock = createFakeClock(5_000_000);
    const dispatches = [];
    let releaseA;
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 1_000, idleSettleMs: 100, postIdleMetricWaitMs: 300, cooldownMs: 1_000, maxAutoCompactions: 0 },
      clock,
      onDispatchCompact: async cid => {
        dispatches.push(cid);
        if (cid === 'cid-a') return new Promise(r => { releaseA = r; });
        return { ok: true, checkpointConfirmed: true };
      },
      onBeforeSettle: async cid => {
        fsm.onTelemetrySnapshot(makeSnap(cid, { status: 'idle', usedPercent: 25, usedTokens: 100_000, latestCheckpoint: { stepIndex: 11 }, lastModifiedTimeMs: clock.now() }));
      },
    });
    t.after(() => fsm.stop());

    for (const cid of ['cid-a', 'cid-c', 'cid-b']) {
      fsm.onTelemetrySnapshot(makeSnap(cid, { status: 'busy' }));
    }
    fsm.onTelemetrySnapshot(makeSnap('cid-a', { status: 'idle', lastModifiedTimeMs: clock.now() }));
    await clock.advanceAsync(200);
    fsm.onTelemetrySnapshot(makeSnap('cid-c', { status: 'idle', lastModifiedTimeMs: clock.now() }));
    await clock.advanceAsync(200);
    fsm.onTelemetrySnapshot(makeSnap('cid-b', { status: 'idle', lastModifiedTimeMs: clock.now() }));

    await clock.advanceAsync(600);
    assert.deepEqual(dispatches, ['cid-a']);

    await clock.advanceAsync(200);
    assert.equal(fsm.getSessionState('cid-c').fsmState, FSM_STATES.ARMED);
    fsm.onTelemetrySnapshot(makeSnap('cid-c', { status: 'busy' }));
    assert.equal(fsm.getSessionState('cid-c').fsmState, FSM_STATES.IDLE);

    await clock.advanceAsync(200);
    assert.equal(fsm.getSessionState('cid-b').fsmState, FSM_STATES.ARMED);

    releaseA({ ok: true, checkpointConfirmed: true });
    await clock.advanceAsync(100);
    assert.equal(fsm.getSessionState('cid-b').fsmState, FSM_STATES.GRACE_WAIT);

    await clock.advanceAsync(1_000);
    assert.deepEqual(dispatches, ['cid-a', 'cid-b']);
  });

  it('logs grace entry once, sanitizes RPC error reasons, and tolerates throwing log callbacks', async (t) => {
    const clock = createFakeClock(6_000_000);
    const logs = [];
    let shouldFail = false;
    const fsm = createCompactionFsm({
      config: { mode: 'idle-auto', idleGraceMs: 1_000, idleSettleMs: 100, maxAutoCompactions: 2 },
      clock,
      log: (level, msg, extra) => { logs.push({ level, msg, extra }); if (extra?.cid === 'cid-thrw') throw new Error('log-boom'); },
      onDispatchCompact: async () => (shouldFail ? { ok: false, reason: 'LS RPC 500: {"sig":"secret-tok"}' } : { ok: true, checkpointConfirmed: true }),
      onBeforeSettle: async cid => fsm.onTelemetrySnapshot(makeSnap(cid, { status: 'idle', usedPercent: 20, usedTokens: 100_000, latestCheckpoint: { stepIndex: 11 } })),
    });
    t.after(() => fsm.stop());
    fsm.onTelemetrySnapshot(makeSnap('cid-log-1234', { status: 'busy' }));
    fsm.onTelemetrySnapshot(makeSnap('cid-log-1234', { status: 'idle', lastModifiedTimeMs: clock.now() }));
    fsm.snoozeByTyping('cid-log-1234');
    await clock.advanceAsync(1_200);
    shouldFail = true;
    await fsm.triggerManualCompact('cid-thrw-99');
    assert.equal(logs.filter(l => l.msg === 'Grace countdown started').length, 1);
    assert.equal(logs.some(l => l.msg === 'Compaction dispatched' && l.extra.cid === 'cid-log-'), true);
    assert.equal(logs.some(l => l.msg === 'Compaction outcome' && l.extra.status === 'dropped'), true);
    assert.equal(logs.some(l => l.msg === 'Compaction outcome' && l.extra.reason === 'ls-rpc-500'), true);
    assert.equal(JSON.stringify(logs).includes('secret-tok'), false);
  });
});

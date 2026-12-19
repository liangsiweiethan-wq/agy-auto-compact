import { normalizeConfig, resolveEffectiveFocusPrompt } from '../shared/config.mjs';
import { createDefaultClock, safeErrorMessage } from '../shared/util.mjs';
import {
  abortDeferredWalAction, applySettleEvaluation, canTriggerIdleAuto, clearAllSessionTimers,
  clearArmAndGraceFields, clearTimerField, createCompactJob, createSessionRecord,
  enterGraceWaitState, evaluateGraceExpiry, findNextWakePlan, formatSessionFsmView,
  FSM_STATES, hitsThreshold, isActiveCompactingState, isAutoCompactionCapped, isCleanTermination,
  isGraceEligible, isPostCompactMetricSettled, logFsmEvent, markQueuedOutboxNeedsManual,
  MAX_RECENT_OUTCOMES, reconcileHandoffFlags, resetGraceWaitToIdle, resetModeOffSessions,
  scheduleCooldownTimer, scheduleTimerField, updateBootAndBusyState,
} from './fsm-helpers.mjs';

export { FSM_STATES, hitsThreshold };

export function createCompactionFsm({
  config: initialConfig,
  clock = createDefaultClock(),
  outboxWal = null,
  onDispatchCompact = null,
  onResendOutbox = null,
  onBeforeSettle = null,
  onHandoffRecommended = null,
  onStateChange = null,
  log = null,
} = {}) {
  let config = normalizeConfig(initialConfig);
  const sessions = new Map();
  const recentOutcomes = [];
  let activeCompactionCid = null;
  let stopped = false;

  const ensureSession = (cid) => {
    let s = sessions.get(cid);
    if (!s) {
      s = createSessionRecord(cid);
      sessions.set(cid, s);
    }
    return s;
  };
  const notify = () => { try { onStateChange?.(); } catch {} };
  const effectiveCompactions = (s, snap) => Math.max(s.localCompactionCount, Number(snap?.compactionCount || 0));

  const recordOutcome = (s, outcome) => {
    const entry = { cascadeId: s.cascadeId, atMs: clock.now(), ...outcome };
    s.lastOutcome = entry;
    recentOutcomes.unshift(entry);
    if (recentOutcomes.length > MAX_RECENT_OUTCOMES) recentOutcomes.length = MAX_RECENT_OUTCOMES;
    logFsmEvent(log, (outcome.status === 'failed' || outcome.status === 'timeout') ? 'warn' : 'info', 'Compaction outcome', s.cascadeId, { status: outcome.status, reason: outcome.reason || '', ...(outcome.beforeText ? { before: outcome.beforeText } : {}), ...(outcome.afterText ? { after: outcome.afterText } : {}) });
  };

  const markHandoffOnce = (s) => {
    if (!s.handoffRecommended) {
      s.handoffRecommended = true;
      recordOutcome(s, { status: 'handoff-recommended', reason: 'max-auto-compactions-reached' });
      try { onHandoffRecommended?.(s); } catch {}
      notify();
    }
  };

  const transitionToCooldown = (s) => scheduleCooldownTimer(s, clock, config.cooldownMs, notify, () => stopped);

  const finishActive = (s, epoch) => {
    if (s.dispatchEpoch !== epoch) return false;
    clearTimerField(s, 'activeTimer', clock);
    if (activeCompactionCid === s.cascadeId) activeCompactionCid = null;
    s.activeJob = null;
    return true;
  };

  const onPreSendAborted = (other, reason) => markQueuedOutboxNeedsManual(outboxWal, other.cascadeId, reason, notify);

  const wakeNextArmedSession = (excludeCid) => {
    if (stopped || activeCompactionCid) return;
    const plan = findNextWakePlan(sessions, excludeCid, outboxWal, config, markHandoffOnce, clock.now(), onPreSendAborted);
    if (!plan) return;
    if (plan.kind === 'compact') {
      void startCompaction(plan.session, {
        trigger: plan.trigger,
        focusOverride: plan.focusOverride,
        resendAfter: plan.resendAfter,
      });
    } else if (plan.kind === 'grace') {
      enterGraceWait(plan.session);
    }
  };

  const finalizeSettle = async (s, epoch, job) => {
    if (stopped || !finishActive(s, epoch)) return;
    const { dropped, evalRes } = applySettleEvaluation(s, job, config);
    if (dropped) transitionToCooldown(s);
    recordOutcome(s, {
      status: dropped ? 'dropped' : evalRes.status,
      reason: evalRes.reason,
      beforeText: evalRes.beforeText,
      afterText: evalRes.afterText,
    });
    notify();
    if (dropped && job.resendAfter && config.mode !== 'off' && config.autoResend && outboxWal && outboxWal.getQueue(s.cascadeId).length > 0) {
      try { await onResendOutbox?.(s.cascadeId, epoch); } catch {}
    }
    wakeNextArmedSession(s.cascadeId);
  };

  const pollSettling = async (s, epoch, job, settleDeadline) => {
    if (stopped || s.dispatchEpoch !== epoch) return;
    if (onBeforeSettle) {
      try { await onBeforeSettle(s.cascadeId, epoch); } catch {}
      if (stopped || s.dispatchEpoch !== epoch) return;
    }
    if (!onBeforeSettle || isPostCompactMetricSettled(s.lastSnapshot, job, config) || clock.now() >= settleDeadline) {
      await finalizeSettle(s, epoch, job);
      return;
    }
    const stepMs = Math.max(1, Math.min(500, settleDeadline - clock.now()));
    scheduleTimerField(s, 'activeTimer', clock, () => {
      void pollSettling(s, epoch, job, settleDeadline);
    }, stepMs, () => stopped);
  };

  const settleAndEvaluate = async (s, epoch, job) => {
    if (stopped || s.dispatchEpoch !== epoch) return;
    s.state = FSM_STATES.SETTLING;
    notify();
    await pollSettling(s, epoch, job, clock.now() + config.postIdleMetricWaitMs);
  };

  const startCompaction = async (s, { trigger = 'idle-auto', focusOverride = undefined, resendAfter = false } = {}) => {
    if (stopped) return { ok: false, reason: 'stopped' };
    if (isActiveCompactingState(s)) return { ok: false, reason: 'already-compacting' };
    if (activeCompactionCid && activeCompactionCid !== s.cascadeId) {
      s.armedTrigger = trigger;
      s.armedResendAfter = resendAfter;
      s.armedFocusOverride = focusOverride;
      s.state = FSM_STATES.ARMED;
      notify();
      return { ok: false, reason: 'concurrency-cap' };
    }
    clearTimerField(s, 'graceTimer', clock);
    clearTimerField(s, 'activeTimer', clock);
    clearArmAndGraceFields(s);
    s.pendingConfirm = null;
    s.dispatchEpoch += 1;
    const epoch = s.dispatchEpoch;
    activeCompactionCid = s.cascadeId;
    s.state = FSM_STATES.DISPATCHING;

    const snap = s.lastSnapshot;
    const job = createCompactJob(snap, { epoch, trigger, resendAfter, startedAt: clock.now() });
    s.activeJob = job;
    logFsmEvent(log, 'info', 'Compaction dispatched', s.cascadeId, { trigger, pct: snap?.usedPercent ?? null, tok: snap?.usedTokens ?? null, count: effectiveCompactions(s, snap) });
    notify();

    const focusPrompt = resolveEffectiveFocusPrompt(config, focusOverride);
    let dispatchRes;
    try {
      dispatchRes = await onDispatchCompact?.(s.cascadeId, focusPrompt, { epoch, trigger, snapshot: snap });
    } catch (err) {
      dispatchRes = { ok: false, reason: safeErrorMessage(err) };
    }
    if (stopped || s.dispatchEpoch !== epoch) {
      if (activeCompactionCid === s.cascadeId) {
        activeCompactionCid = null;
        s.activeJob = null;
        wakeNextArmedSession(s.cascadeId);
      }
      return { ok: false, reason: 'epoch-cancelled' };
    }

    if (!dispatchRes?.ok) {
      finishActive(s, epoch);
      s.circuitOpen = true;
      s.state = FSM_STATES.CIRCUIT_OPEN;
      recordOutcome(s, { status: 'failed', reason: dispatchRes?.reason || 'dispatch-failed' });
      notify();
      wakeNextArmedSession(s.cascadeId);
      return { ok: false, reason: dispatchRes?.reason || 'dispatch-failed' };
    }
    if (dispatchRes.checkpointConfirmed) {
      job.observedBusy = true;
      await settleAndEvaluate(s, epoch, job);
      return { ok: true, epoch };
    }

    s.state = FSM_STATES.COMPACTING;
    notify();
    scheduleTimerField(s, 'activeTimer', clock, () => {
      if (s.dispatchEpoch !== epoch || s.state !== FSM_STATES.COMPACTING) return;
      finishActive(s, epoch);
      s.circuitOpen = true;
      s.state = FSM_STATES.CIRCUIT_OPEN;
      recordOutcome(s, { status: 'timeout', reason: 'compaction-timeout' });
      notify();
      wakeNextArmedSession(s.cascadeId);
    }, config.compactionTimeoutMs, () => stopped);
    return { ok: true, epoch };
  };

  const resetGraceToIdle = (s) => resetGraceWaitToIdle(s, clock, notify);

  const tryFireGrace = (s) => evaluateGraceExpiry(s, {
    clock,
    config,
    count: effectiveCompactions(s, s.lastSnapshot),
    isGraceOk: isGraceEligible(s, s.lastSnapshot, config),
    isStopped: () => stopped,
    onReset: () => resetGraceToIdle(s),
    onHandoff: () => markHandoffOnce(s),
    onRetryTimer: () => tryFireGrace(s),
    onFire: () => void startCompaction(s, { trigger: 'idle-auto' }),
  });

  const enterGraceWait = (s) => { const wasGrace = s.state === FSM_STATES.GRACE_WAIT; enterGraceWaitState(s, clock, config, () => tryFireGrace(s), notify, () => stopped); if (!wasGrace) logFsmEvent(log, 'info', 'Grace countdown started', s.cascadeId, { graceMs: config.idleGraceMs, pct: s.lastSnapshot?.usedPercent ?? null, tok: s.lastSnapshot?.usedTokens ?? null }); };

  return {
    get config() { return config; },
    setConfig(nextConfig) { config = normalizeConfig(nextConfig); if (config.mode === 'off') resetModeOffSessions(sessions, clock, onPreSendAborted, outboxWal); reconcileHandoffFlags(sessions, config); notify(); },
    onTelemetrySnapshot(snap) {
      if (stopped || !snap?.cascadeId) return;
      const now = clock.now();
      const s = ensureSession(snap.cascadeId);
      const prevStatus = s.lastObservedStatus;
      s.lastSnapshot = snap;
      s.lastObservedStatus = snap.status;

      updateBootAndBusyState(s, snap, config);
      if (s.state === FSM_STATES.GRACE_WAIT && !isGraceEligible(s, snap, config)) resetGraceToIdle(s);
      if (s.state === FSM_STATES.COMPACTING && s.activeJob) {
        const job = s.activeJob;
        if (snap.status === 'busy') job.observedBusy = true;
        const cpAdvanced = (snap.latestCheckpoint?.stepIndex ?? -1) > job.beforeCheckpointIdx;
        if (!job.settlingScheduled && (cpAdvanced || (job.observedBusy && snap.status === 'idle'))) {
          job.settlingScheduled = true;
          scheduleTimerField(s, 'activeTimer', clock, () => { void settleAndEvaluate(s, job.epoch, job); }, config.idleSettleMs, () => stopped);
        }
        return;
      }
      if (isActiveCompactingState(s)) return;
      if (s.state === FSM_STATES.COOLDOWN && now >= s.cooldownUntil) s.state = FSM_STATES.IDLE;
      if (s.state === FSM_STATES.ARMED && !s.pendingConfirm && !activeCompactionCid && (s.armedExplicit || s.armedTrigger)) {
        wakeNextArmedSession('');
        if (s.state !== FSM_STATES.ARMED) return;
      }
      if (!canTriggerIdleAuto(s, snap, prevStatus, config, now)) return;
      if (isAutoCompactionCapped(effectiveCompactions(s, snap), config.maxAutoCompactions)) {
        markHandoffOnce(s);
        return;
      }
      if (activeCompactionCid && activeCompactionCid !== s.cascadeId) {
        s.state = FSM_STATES.ARMED;
        notify();
        return;
      }
      enterGraceWait(s);
    },
    snoozeByTyping(cascadeId) {
      const s = sessions.get(cascadeId);
      if (!s) return false;
      s.lastTypingAt = clock.now();
      if (s.state === FSM_STATES.GRACE_WAIT) { enterGraceWait(s); return true; }
      return false;
    },
    cancelGrace(cascadeId) {
      const s = sessions.get(cascadeId);
      if (!s || (s.state !== FSM_STATES.GRACE_WAIT && s.state !== FSM_STATES.ARMED)) return false;
      clearTimerField(s, 'graceTimer', clock);
      clearArmAndGraceFields(s, { nextState: FSM_STATES.IDLE });
      s.bypassOnce = true;
      notify();
      return true;
    },
    pauseSession(cascadeId) {
      const s = ensureSession(cascadeId);
      s.paused = true;
      clearTimerField(s, 'graceTimer', clock);
      if (!isActiveCompactingState(s)) {
        clearArmAndGraceFields(s, {
          nextState: (s.state === FSM_STATES.GRACE_WAIT || s.state === FSM_STATES.ARMED) ? FSM_STATES.IDLE : null,
        });
      }
      notify();
    },
    resumeSession(cascadeId) {
      const s = ensureSession(cascadeId);
      s.paused = false;
      s.circuitOpen = false;
      s.bypassOnce = false;
      if (s.state === FSM_STATES.CIRCUIT_OPEN) s.state = FSM_STATES.IDLE;
      notify();
    },
    bypassOnce(cascadeId) {
      const s = ensureSession(cascadeId);
      s.bypassOnce = true;
      clearTimerField(s, 'graceTimer', clock);
      if (!isActiveCompactingState(s)) {
        s.pendingConfirm = null;
        if (s.state === FSM_STATES.GRACE_WAIT || s.state === FSM_STATES.ARMED) {
          clearArmAndGraceFields(s, { nextState: FSM_STATES.IDLE });
        }
      }
      notify();
    },
    shouldInterceptPreSend(cascadeId) {
      if (config.mode !== 'pre-send-auto' && config.mode !== 'confirm') return false;
      const s = sessions.get(cascadeId);
      if (!s || !s.lastSnapshot) return false;
      if (s.paused || s.bypassOnce || s.circuitOpen || s.hysteresisLatched) return false;
      if (s.state !== FSM_STATES.IDLE && s.state !== FSM_STATES.ARMED) return false;
      if (!hitsThreshold(s.lastSnapshot, config).hit) return false;
      if (config.mode === 'pre-send-auto' && isAutoCompactionCapped(effectiveCompactions(s, s.lastSnapshot), config.maxAutoCompactions)) {
        markHandoffOnce(s);
        return false;
      }
      return true;
    },
    async handlePreSendSubmit(cascadeId, draft, { deferDispatch = false } = {}) {
      if (!this.shouldInterceptPreSend(cascadeId)) {
        return { intercepted: false, reason: 'not-armed', sessionState: this.getSessionState(cascadeId), mode: config.mode };
      }
      const s = ensureSession(cascadeId);
      const enq = outboxWal
        ? outboxWal.enqueue(cascadeId, draft, { ttlMs: config.outboxTtlMs })
        : { ok: true, item: { clientMessageId: 'ram' } };
      if (!enq.ok) return { intercepted: false, ok: false, reason: enq.reason, failOpen: true };
      const clientMessageId = enq.item.clientMessageId;
      if (enq.deduplicated && outboxWal && (enq.item.status === 'needs-manual' || enq.item.status === 'failed')) {
        if (!outboxWal.updateStatus(cascadeId, clientMessageId, { status: 'queued', lastError: '' })) {
          return { intercepted: false, ok: false, failOpen: false, clientMessageId, reason: 'wal-requeue-failed' };
        }
      }
      if (config.mode === 'confirm') {
        s.pendingConfirm = { clientMessageId, createdAt: clock.now() };
        s.state = FSM_STATES.ARMED;
        notify();
        return { intercepted: true, ok: true, action: 'confirm', clientMessageId };
      }
      const startDeferred = () => {
        if (config.mode === 'off') {
          markQueuedOutboxNeedsManual(outboxWal, cascadeId, 'mode-off', notify);
          return Promise.resolve({ ok: false, reason: 'mode-off' });
        }
        return startCompaction(s, { trigger: 'pre-send-auto', resendAfter: config.autoResend });
      };
      const abortDeferred = ({ uncertain = true } = {}) => abortDeferredWalAction({
        outboxWal, session: s, cascadeId, clientMessageId, canDiscard: !enq.deduplicated, uncertain, notify,
      });
      if (deferDispatch) {
        return { intercepted: true, ok: true, action: 'compact', clientMessageId, startDeferred, abortDeferred };
      }
      const res = await startDeferred();
      return { intercepted: true, action: 'compact', clientMessageId, ...res };
    },
    confirmCompact(cascadeId, focusOverride) {
      if (config.mode === 'off') {
        markQueuedOutboxNeedsManual(outboxWal, cascadeId, 'mode-off', notify);
        return Promise.resolve({ ok: false, reason: 'mode-off' });
      }
      return startCompaction(ensureSession(cascadeId), { trigger: 'confirm', focusOverride, resendAfter: config.autoResend });
    },
    clearPendingArm(cascadeId, clientMessageId = null) {
      const s = sessions.get(cascadeId);
      if (!s) return;
      if (!clientMessageId || s.pendingConfirm?.clientMessageId === clientMessageId) s.pendingConfirm = null;
      if (s.state === FSM_STATES.ARMED) clearArmAndGraceFields(s, { nextState: FSM_STATES.IDLE });
      notify();
    },
    cancelConfirm(cascadeId) {
      const s = ensureSession(cascadeId);
      const pending = s.pendingConfirm;
      s.pendingConfirm = null;
      s.bypassOnce = true;
      if (s.state === FSM_STATES.ARMED) clearArmAndGraceFields(s, { nextState: FSM_STATES.IDLE });
      notify();
      return { ok: true, clientMessageId: pending?.clientMessageId || null };
    },
    triggerManualCompact(cascadeId, focusOverride) {
      return startCompaction(ensureSession(cascadeId), { trigger: 'manual', focusOverride, resendAfter: false });
    },
    armCompactWhenIdle(cascadeId) {
      const s = ensureSession(cascadeId);
      if (isActiveCompactingState(s)) return Promise.resolve({ ok: false, reason: 'already-compacting' });
      if (s.lastSnapshot?.status === 'idle' && isCleanTermination(s.lastSnapshot)) {
        return startCompaction(s, { trigger: 'manual-when-idle', resendAfter: false });
      }
      s.armedExplicit = true;
      s.armedTrigger = 'manual-when-idle';
      s.armedResendAfter = false;
      s.state = FSM_STATES.ARMED;
      notify();
      return Promise.resolve({ ok: true, armed: true });
    },
    getSessionState(cascadeId) { return formatSessionFsmView(sessions.get(cascadeId), config, clock.now(), this.shouldInterceptPreSend(cascadeId)); },
    getRecentOutcomes() { return [...recentOutcomes]; },
    stop() { stopped = true; for (const s of sessions.values()) clearAllSessionTimers(s, clock); activeCompactionCid = null; },
  };
}

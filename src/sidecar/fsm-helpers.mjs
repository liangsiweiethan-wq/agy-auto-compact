import { evaluateCompactionResult, hasUsageDroppedBelowHysteresis } from '../shared/config.mjs';
import {
  abortDeferredWalAction,
  clearAllSessionTimers,
  clearArmFieldsOnly,
  clearTimerField,
  enterGraceWaitState,
  evaluateGraceExpiry,
  markQueuedOutboxNeedsManual,
  resetGraceWaitToIdle,
  scheduleCooldownTimer,
  scheduleTimerField,
} from './fsm-timers.mjs';

export {
  abortDeferredWalAction,
  clearAllSessionTimers,
  clearTimerField,
  enterGraceWaitState,
  evaluateGraceExpiry,
  markQueuedOutboxNeedsManual,
  resetGraceWaitToIdle,
  scheduleCooldownTimer,
  scheduleTimerField,
};

export const FSM_STATES = Object.freeze({
  IDLE: 'IDLE',
  ARMED: 'ARMED',
  GRACE_WAIT: 'GRACE_WAIT',
  DISPATCHING: 'DISPATCHING',
  COMPACTING: 'COMPACTING',
  SETTLING: 'SETTLING',
  COOLDOWN: 'COOLDOWN',
  CIRCUIT_OPEN: 'CIRCUIT_OPEN',
});

export const MAX_RECENT_OUTCOMES = 30;
const UNCLEAN_TERM_RE = /CANCEL|ABORT|INTERRUPT|ERROR|FAIL|PAUSE|WAIT/i;

export function hitsThreshold(snapshot, config) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { hit: false, hitPercent: false, hitTokens: false };
  }
  if (snapshot.compactedPending === true) {
    return { hit: false, hitPercent: false, hitTokens: false };
  }
  const hitPercent = Number.isFinite(snapshot.usedPercent) && snapshot.usedPercent >= config.percentThreshold;
  const hitTokens = Number.isFinite(snapshot.usedTokens) && snapshot.usedTokens >= config.tokenThreshold;
  return { hit: hitPercent || hitTokens, hitPercent, hitTokens };
}

export function isCleanTermination(snap) {
  if (!snap || snap.status !== 'idle') return false;
  const raw = String(snap.rawStatus || '').toUpperCase();
  if (raw.includes('WAIT') || raw.includes('PAUSE') || raw.includes('CANCEL')) return false;
  const term = String(snap.latestExecutorTerminationReason || '');
  if (term && UNCLEAN_TERM_RE.test(term)) return false;
  if (snap.annotations?.swarmPaused || snap.annotations?.planExecuteWaiting) return false;
  return true;
}

export function isActiveCompactingState(s) {
  return Boolean(
    s && (
      s.activeJob ||
      s.state === FSM_STATES.DISPATCHING ||
      s.state === FSM_STATES.COMPACTING ||
      s.state === FSM_STATES.SETTLING
    ),
  );
}

export function createSessionRecord(cascadeId) {
  return {
    cascadeId,
    state: FSM_STATES.IDLE,
    bootObserved: false,
    bootExempt: false,
    sawBusyTurn: false,
    lastObservedStatus: 'unknown',
    paused: false,
    bypassOnce: false,
    circuitOpen: false,
    hysteresisLatched: false,
    armedExplicit: false,
    armedTrigger: '',
    armedResendAfter: false,
    armedFocusOverride: undefined,
    dispatchEpoch: 0,
    graceStartedAt: 0,
    graceExpiresAt: 0,
    graceTotalMs: 0,
    cooldownUntil: 0,
    lastTypingAt: 0,
    lastOutcome: null,
    pendingConfirm: null,
    handoffRecommended: false,
    localCompactionCount: 0,
    graceTimer: null,
    activeTimer: null,
    cooldownTimer: null,
    activeJob: null,
    lastSnapshot: null,
  };
}

export function isGraceEligible(session, snap, config) {
  if (!session || !snap || session.paused || session.circuitOpen) return false;
  if (snap.status !== 'idle' || snap.isSubtrajectory || !isCleanTermination(snap)) return false;
  return hitsThreshold(snap, config).hit;
}

export const isAutoCompactionCapped = (count, maxAutoCompactions) => (
  Number(maxAutoCompactions) > 0 && Number(count || 0) >= Number(maxAutoCompactions)
);

export function reconcileHandoffFlags(sessions, config) {
  for (const s of sessions.values()) {
    const count = Math.max(s.localCompactionCount, Number(s.lastSnapshot?.compactionCount || 0));
    if (!isAutoCompactionCapped(count, config.maxAutoCompactions)) {
      s.handoffRecommended = false;
    }
  }
}

export function formatSessionFsmView(s, config, now, shouldIntercept) {
  if (!s) return null;
  const snap = s.lastSnapshot;
  const compactionCount = Math.max(s.localCompactionCount, Number(snap?.compactionCount || 0));
  return {
    cascadeId: s.cascadeId,
    fsmState: s.state,
    bootExempt: s.bootExempt,
    paused: s.paused,
    bypassOnce: s.bypassOnce,
    circuitOpen: s.circuitOpen,
    hysteresisLatched: s.hysteresisLatched,
    dispatchEpoch: s.dispatchEpoch,
    graceExpiresAt: s.state === FSM_STATES.GRACE_WAIT ? s.graceExpiresAt : 0,
    graceRemainingMs: s.state === FSM_STATES.GRACE_WAIT ? Math.max(0, s.graceExpiresAt - now) : 0,
    graceTotalMs: s.graceTotalMs,
    compactionCount,
    maxAutoCompactions: config.maxAutoCompactions,
    shouldInterceptPreSend: shouldIntercept,
    pendingConfirm: s.pendingConfirm ? { ...s.pendingConfirm } : null,
    handoffRecommended: isAutoCompactionCapped(compactionCount, config.maxAutoCompactions)
      || (Number(config.maxAutoCompactions) > 0 && Boolean(s.handoffRecommended)),
    lastOutcome: s.lastOutcome,
  };
}

export function applySettleEvaluation(s, job, config) {
  const snap = s.lastSnapshot;
  const afterUsage = snap ? {
    usedPercent: snap.usedPercent,
    usedTokens: snap.usedTokens,
    maxTokens: snap.maxTokens,
    compactedPending: snap.compactedPending,
  } : null;
  const checkpointAdvanced = (snap?.latestCheckpoint?.stepIndex ?? -1) > job.beforeCheckpointIdx;
  const evalRes = evaluateCompactionResult(job.beforeUsage, afterUsage, config, {
    observedBusy: job.observedBusy,
    checkpointAdvanced,
  });
  const count = Math.max(s.localCompactionCount, Number(snap?.compactionCount || 0));
  if (evalRes.status === 'dropped') {
    s.circuitOpen = false;
    s.hysteresisLatched = !hasUsageDroppedBelowHysteresis(afterUsage, config);
    s.localCompactionCount = Math.max(s.localCompactionCount + 1, count);
    if (isAutoCompactionCapped(s.localCompactionCount, config.maxAutoCompactions)) s.handoffRecommended = true;
    return { dropped: true, evalRes };
  }
  s.circuitOpen = true;
  s.state = FSM_STATES.CIRCUIT_OPEN;
  return { dropped: false, evalRes };
}

export function isPostCompactMetricSettled(snap, job, config) {
  if (!snap) return false;
  if (snap.compactedPending === true) return false;
  const cpAdvanced = (snap.latestCheckpoint?.stepIndex ?? -1) > job.beforeCheckpointIdx;
  const evalRes = evaluateCompactionResult(job.beforeUsage, snap, config, {
    observedBusy: job.observedBusy,
    checkpointAdvanced: cpAdvanced,
  });
  return evalRes.status === 'dropped';
}

export function updateBootAndBusyState(s, snap, config) {
  if (!s.bootObserved) {
    s.bootObserved = true;
    if (snap.status !== 'busy') s.bootExempt = true;
  }
  if (snap.status === 'busy') {
    s.bootExempt = false;
    s.sawBusyTurn = true;
    if (s.bypassOnce) s.bypassOnce = false;
    if (s.state === FSM_STATES.ARMED && !s.armedExplicit && !s.pendingConfirm && (!s.armedTrigger || s.armedTrigger === 'idle-auto')) {
      clearArmFieldsOnly(s, FSM_STATES.IDLE);
    }
  }
  if (s.hysteresisLatched && hasUsageDroppedBelowHysteresis(snap, config)) {
    s.hysteresisLatched = false;
  }
}

export function resetModeOffSessions(sessions, clock, onPreSendAborted = null, outboxWal = null) {
  const touched = new Set();
  for (const s of sessions.values()) {
    if (s.state === FSM_STATES.GRACE_WAIT || s.state === FSM_STATES.ARMED) {
      const hadPreSend = s.state === FSM_STATES.ARMED && s.armedTrigger === 'pre-send-auto';
      clearTimerField(s, 'graceTimer', clock);
      clearArmAndGraceFields(s, { nextState: FSM_STATES.IDLE });
      if (hadPreSend) {
        onPreSendAborted?.(s, 'mode-off');
        touched.add(s.cascadeId);
      }
    }
  }
  if (outboxWal) {
    for (const item of outboxWal.listAll()) {
      if (item.status === 'queued' && !touched.has(item.originCascadeId)) {
        outboxWal.updateStatus(item.originCascadeId, item.clientMessageId, { status: 'needs-manual', lastError: 'mode-off' });
      }
    }
  }
}

export function clearArmAndGraceFields(s, { nextState = null } = {}) {
  clearArmFieldsOnly(s, nextState);
}

export function findNextWakePlan(
  sessions,
  excludeCid,
  outboxWal,
  config,
  recordHandoff = null,
  now = Date.now(),
  onPreSendAborted = null,
) {
  for (const other of sessions.values()) {
    if (other.cascadeId === excludeCid || other.state !== FSM_STATES.ARMED) continue;
    if (other.pendingConfirm || other.paused || other.circuitOpen) continue;
    const snap = other.lastSnapshot;
    const count = Math.max(other.localCompactionCount, Number(snap?.compactionCount || 0));
    const trig = other.armedTrigger || (other.armedExplicit ? 'armed-idle' : '');

    if (other.armedExplicit || trig === 'armed-idle' || trig === 'manual-when-idle') {
      if (snap?.status === 'idle' && isCleanTermination(snap)) {
        return {
          kind: 'compact',
          session: other,
          trigger: trig || 'armed-idle',
          focusOverride: other.armedFocusOverride,
          resendAfter: Boolean(config.autoResend && other.armedResendAfter),
        };
      }
      continue;
    }

    if (trig === 'confirm' || trig === 'manual' || trig === 'pre-send-auto') {
      if (snap?.status === 'busy') continue;
      if (trig === 'pre-send-auto') {
        if (config.mode !== 'pre-send-auto' || other.hysteresisLatched || !hitsThreshold(snap, config).hit) {
          const reason = config.mode !== 'pre-send-auto'
            ? 'pre-send-mode-disabled'
            : (other.hysteresisLatched ? 'pre-send-hysteresis-latched' : 'pre-send-below-threshold');
          clearArmAndGraceFields(other, { nextState: FSM_STATES.IDLE });
          onPreSendAborted?.(other, reason);
          continue;
        }
        if (isAutoCompactionCapped(count, config.maxAutoCompactions)) {
          recordHandoff?.(other);
          clearArmAndGraceFields(other, { nextState: FSM_STATES.IDLE });
          onPreSendAborted?.(other, 'max-auto-compactions-reached');
          continue;
        }
      }
      return {
        kind: 'compact',
        session: other,
        trigger: trig,
        focusOverride: other.armedFocusOverride,
        resendAfter: Boolean(config.autoResend && other.armedResendAfter),
      };
    }

    if (canTriggerIdleAuto(other, snap, null, config, now)) {
      if (isAutoCompactionCapped(count, config.maxAutoCompactions)) {
        recordHandoff?.(other);
        clearArmAndGraceFields(other, { nextState: FSM_STATES.IDLE });
        continue;
      }
      return { kind: 'grace', session: other };
    }
  }
  return null;
}

export function createCompactJob(snap, { epoch, trigger, resendAfter, startedAt }) {
  return {
    epoch,
    trigger,
    resendAfter,
    beforeUsage: snap ? { usedPercent: snap.usedPercent, usedTokens: snap.usedTokens, maxTokens: snap.maxTokens } : null,
    beforeCheckpointIdx: snap?.latestCheckpoint?.stepIndex ?? -1,
    observedBusy: false,
    settlingScheduled: false,
    startedAt,
  };
}

const SAFE_LOG_REASON_RE = /^[a-z0-9][a-z0-9_.:-]{0,79}$/i;

export function sanitizeLogReason(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (SAFE_LOG_REASON_RE.test(s)) return s;
  const rpc = s.match(/LS RPC (\d{3})\b/i);
  if (rpc) return `ls-rpc-${rpc[1]}`;
  const http = s.match(/\bhttp[- ](\d{3})\b/i);
  if (http) return `http-${http[1]}`;
  return 'error-redacted';
}

export function logFsmEvent(log, level, msg, cascadeId, extra = null) {
  if (typeof log !== 'function') return;
  try {
    const clean = extra && Object.hasOwn(extra, 'reason') ? { ...extra, reason: sanitizeLogReason(extra.reason) } : (extra || {});
    log(level, msg, { cid: String(cascadeId || '').slice(0, 8), ...clean });
  } catch {}
}

export function canTriggerIdleAuto(s, snap, prevStatus, config, now) {
  const transitionedToIdle = prevStatus === 'busy' && snap.status === 'idle';
  const armedPendingCap = s.state === FSM_STATES.ARMED && !s.pendingConfirm && (!s.armedTrigger || s.armedTrigger === 'idle-auto') && snap.status === 'idle';
  if (config.mode !== 'idle-auto' || (!transitionedToIdle && !armedPendingCap)) return false;
  if (s.bootExempt || s.paused || s.bypassOnce || s.circuitOpen || s.hysteresisLatched) return false;
  if (s.state !== FSM_STATES.IDLE && s.state !== FSM_STATES.ARMED) return false;
  if (snap.isSubtrajectory || !isCleanTermination(snap)) return false;
  if (snap.lastModifiedTimeMs > 0 && (now - snap.lastModifiedTimeMs) > config.idleRecentWindowMs) return false;
  return hitsThreshold(snap, config).hit;
}

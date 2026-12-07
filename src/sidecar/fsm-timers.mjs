export function clearTimerField(session, field, clock) {
  if (session[field] !== null) {
    clock.clearTimeout(session[field]);
    session[field] = null;
  }
}

export function clearAllSessionTimers(session, clock) {
  clearTimerField(session, 'graceTimer', clock);
  clearTimerField(session, 'activeTimer', clock);
  clearTimerField(session, 'cooldownTimer', clock);
}

export function scheduleTimerField(session, field, clock, fn, ms, isStopped) {
  clearTimerField(session, field, clock);
  const id = clock.setTimeout(() => {
    if (session[field] === id) session[field] = null;
    if (!isStopped()) fn();
  }, Math.max(0, ms));
  session[field] = id;
  return id;
}

export function clearArmFieldsOnly(s, nextState = null) {
  s.graceStartedAt = 0;
  s.graceExpiresAt = 0;
  s.armedExplicit = false;
  s.armedTrigger = '';
  s.armedResendAfter = false;
  s.armedFocusOverride = undefined;
  if (nextState) s.state = nextState;
}

export function scheduleCooldownTimer(s, clock, cooldownMs, notify, isStopped) {
  s.state = 'COOLDOWN';
  s.cooldownUntil = clock.now() + cooldownMs;
  scheduleTimerField(s, 'cooldownTimer', clock, () => {
    if (s.state === 'COOLDOWN') {
      s.state = 'IDLE';
      notify();
    }
  }, cooldownMs, isStopped);
}

export function resetGraceWaitToIdle(s, clock, notify) {
  clearTimerField(s, 'graceTimer', clock);
  s.graceStartedAt = 0;
  s.graceExpiresAt = 0;
  if (s.armedTrigger === 'idle-auto') s.armedTrigger = '';
  if (s.state === 'GRACE_WAIT') s.state = 'IDLE';
  notify();
}

export function enterGraceWaitState(s, clock, config, onExpire, notify, isStopped) {
  const now = clock.now();
  s.state = 'GRACE_WAIT';
  s.graceStartedAt = now;
  s.graceTotalMs = config.idleGraceMs;
  s.graceExpiresAt = now + config.idleGraceMs;
  scheduleTimerField(s, 'graceTimer', clock, onExpire, config.idleGraceMs, isStopped);
  notify();
}

export function evaluateGraceExpiry(s, { clock, config, count, isGraceOk, isStopped, onReset, onHandoff, onRetryTimer, onFire }) {
  if (isStopped() || s.state !== 'GRACE_WAIT') return;
  if (config.mode !== 'idle-auto' || s.hysteresisLatched || s.bypassOnce || !isGraceOk) {
    onReset();
    return;
  }
  if (Number(config.maxAutoCompactions) > 0 && count >= config.maxAutoCompactions) {
    onReset();
    onHandoff();
    return;
  }
  const elapsedSinceTyping = clock.now() - s.lastTypingAt;
  if (s.lastTypingAt > 0 && elapsedSinceTyping < config.idleGraceMs) {
    const rem = config.idleGraceMs - elapsedSinceTyping;
    s.graceExpiresAt = clock.now() + rem;
    scheduleTimerField(s, 'graceTimer', clock, onRetryTimer, rem, isStopped);
    return;
  }
  onFire();
}

export function markQueuedOutboxNeedsManual(outboxWal, cascadeId, reason, notify = null) {
  if (!outboxWal) return false;
  let changed = false;
  for (const it of outboxWal.getQueue(cascadeId)) {
    if (it.status === 'queued') {
      if (outboxWal.updateStatus(cascadeId, it.clientMessageId, { status: 'needs-manual', lastError: reason })) {
        changed = true;
      }
    }
  }
  if (changed) notify?.();
  return changed;
}

export function abortDeferredWalAction({
  outboxWal,
  session,
  cascadeId,
  clientMessageId,
  canDiscard = true,
  uncertain = true,
  notify = null,
}) {
  if (clientMessageId && outboxWal) {
    if (!uncertain && canDiscard) {
      if (outboxWal.discard(cascadeId, clientMessageId) === false) {
        outboxWal.updateStatus(cascadeId, clientMessageId, {
          status: 'needs-manual',
          lastError: 'abort-discard-failed',
        });
      }
    } else if (uncertain) {
      outboxWal.updateStatus(cascadeId, clientMessageId, {
        status: 'needs-manual',
        lastError: 'ack-delivery-uncertain',
      });
    }
  }
  if (session) {
    if (!clientMessageId || session.pendingConfirm?.clientMessageId === clientMessageId) {
      session.pendingConfirm = null;
    }
    if (session.state === 'ARMED') {
      clearArmFieldsOnly(session, 'IDLE');
    }
  }
  notify?.();
}

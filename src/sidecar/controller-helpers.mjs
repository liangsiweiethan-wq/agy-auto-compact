import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveEffectiveFocusPrompt } from '../shared/config.mjs';
import { formatUsageText } from '../shared/util.mjs';
import { generateHandoffBrief } from './diagnostics.mjs';
import { abortDeferredWalAction, isAutoCompactionCapped } from './fsm-helpers.mjs';

const MAX_LOG_BYTES = 256 * 1024;

export function createSidecarLogger(dataDir) {
  let logPath = '';
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    logPath = join(dataDir, 'auto-compact.log');
  } catch {}
  return (level, msg, extra = null) => {
    if (!logPath) return;
    try {
      if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) {
        const bak = `${logPath}.1`;
        try { rmSync(bak, { force: true }); } catch {}
        try { renameSync(logPath, bak); } catch {}
      }
      appendFileSync(
        logPath,
        JSON.stringify({ ts: new Date().toISOString(), level, msg: String(msg || ''), ...(extra ? { extra } : {}) }) + '\n',
        { mode: 0o600 },
      );
    } catch {}
  };
}

export function notifyCapReached(config, session, env = process.env) {
  if (process.platform !== 'darwin') return;
  if (config?.notifications?.enabled === false || config?.notifications?.onMultiCompaction === false) return;
  if (env?.AGY_AUTO_COMPACT_NO_NOTIFY === '1' || env?.NODE_TEST_CONTEXT) return;
  const cap = Number(config?.maxAutoCompactions || 0);
  if (!(cap > 0)) return;
  const rawTitle = String(session?.lastSnapshot?.title || session?.title || '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  const label = rawTitle ? rawTitle.slice(0, 48) : (String(session?.cascadeId || '').slice(0, 8) || 'session');
  const title = 'AGY Auto Compact';
  const body = `Session ${label} reached ${cap} auto-compactions; handoff recommended.`;
  const script = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
  try {
    execFile('osascript', ['-e', script, title, body], { timeout: 3000 }, () => {})?.unref?.();
  } catch {}
}

export function buildSessionViews({ telemetryStore, fsm, outboxWal, config }) {
  const out = {};
  for (const snap of telemetryStore.listSnapshots()) {
    const f = fsm.getSessionState(snap.cascadeId);
    const q = outboxWal.getQueue(snap.cascadeId);
    const compCount = f?.compactionCount ?? snap.compactionCount;
    const handoffRec = isAutoCompactionCapped(compCount, config.maxAutoCompactions)
      || (Number(config.maxAutoCompactions) > 0 && Boolean(f?.handoffRecommended));
    out[snap.cascadeId] = {
      cascadeId: snap.cascadeId,
      title: snap.title,
      status: snap.status,
      usedPercent: snap.usedPercent,
      usedTokens: snap.usedTokens,
      maxTokens: snap.maxTokens,
      usageText: formatUsageText(snap),
      usageSource: snap.usageSource,
      modelName: snap.modelName,
      fsmState: f?.fsmState || 'IDLE',
      graceExpiresAt: f?.graceExpiresAt || 0,
      graceRemainingMs: f?.graceRemainingMs || 0,
      graceTotalMs: f?.graceTotalMs || 0,
      compactionCount: compCount,
      maxAutoCompactions: config.maxAutoCompactions,
      paused: Boolean(f?.paused),
      circuitOpen: Boolean(f?.circuitOpen),
      shouldInterceptPreSend: Boolean(f?.shouldInterceptPreSend),
      handoffRecommended: handoffRec,
      handoffBrief: handoffRec ? generateHandoffBrief(snap, f, q) : '',
      lastOutcome: f?.lastOutcome || null,
      updatedAt: snap.updatedAt,
    };
  }
  return out;
}

export function createActionHandler({
  fsm,
  outboxWal,
  transport,
  telemetryStore,
  getConfig,
  getCdpBridge,
  onStateChange,
}) {
  return async (raw = {}, { deferDispatch = false } = {}) => {
    const action = raw?.action;
    const cascadeId = raw?.cascadeId;
    const payload = raw?.payload && typeof raw.payload === 'object' ? raw.payload : raw;
    if (!action) return { ok: false, error: 'missing-action' };
    const cfg = getConfig ? getConfig() : fsm.config;
    const msgId = payload?.clientMessageId || payload?.itemId;
    const focusOverride = payload?.focusPrompt !== undefined || payload?.focusPreset !== undefined
      ? resolveEffectiveFocusPrompt({
          ...cfg,
          ...(payload.focusPreset !== undefined ? { focusPreset: payload.focusPreset } : {}),
          ...(payload.focusPrompt !== undefined ? { focusPrompt: payload.focusPrompt } : {}),
        })
      : undefined;

    if (action === 'compactNow') return fsm.triggerManualCompact(cascadeId, focusOverride);
    if (action === 'armWhenIdle') return fsm.armCompactWhenIdle(cascadeId);
    if (action === 'cancelGrace') return { ok: fsm.cancelGrace(cascadeId) };
    if (action === 'pauseSession') { fsm.pauseSession(cascadeId); return { ok: true }; }
    if (action === 'resumeSession') { fsm.resumeSession(cascadeId); return { ok: true }; }
    if (action === 'bypassOnce') { fsm.bypassOnce(cascadeId); return { ok: true }; }
    if (action === 'confirmCompact') {
      const cur = fsm.getSessionState(cascadeId);
      if (cur && ['DISPATCHING', 'COMPACTING', 'SETTLING'].includes(cur.fsmState)) {
        return { ok: false, reason: 'already-compacting' };
      }
      let clientMessageId = null;
      let newlyEnqueued = false;
      if (payload?.snapshot) {
        const enq = outboxWal.enqueue(cascadeId, payload.snapshot, { ttlMs: cfg.outboxTtlMs });
        if (!enq.ok) return { ok: false, reason: enq.reason };
        clientMessageId = enq.item.clientMessageId;
        newlyEnqueued = !enq.deduplicated;
      } else {
        clientMessageId = outboxWal.getQueue(cascadeId).at(-1)?.clientMessageId || null;
      }
      const startDeferred = async () => {
        const latestCfg = getConfig ? getConfig() : fsm.config;
        if (latestCfg?.mode === 'off') {
          if (clientMessageId) {
            outboxWal.updateStatus(cascadeId, clientMessageId, { status: 'needs-manual', lastError: 'mode-off' });
            onStateChange();
          }
          return { ok: false, reason: 'mode-off' };
        }
        const res = await fsm.confirmCompact(cascadeId, focusOverride);
        if (!res?.ok && res?.reason === 'concurrency-cap') {
          return { ok: true, armed: true, ...(clientMessageId ? { clientMessageId } : {}) };
        }
        return { ...res, ...(clientMessageId ? { clientMessageId } : {}) };
      };
      if (deferDispatch) {
        return {
          ok: true,
          pending: true,
          ...(clientMessageId ? { clientMessageId } : {}),
          startDeferred,
          abortDeferred: ({ uncertain = true } = {}) => {
            abortDeferredWalAction({
              outboxWal,
              session: null,
              cascadeId,
              clientMessageId,
              canDiscard: newlyEnqueued,
              uncertain,
            });
            fsm.clearPendingArm?.(cascadeId, clientMessageId);
            onStateChange?.();
          },
        };
      }
      return startDeferred();
    }
    if (action === 'cancelConfirm') {
      const res = fsm.cancelConfirm(cascadeId);
      const item = res.clientMessageId
        ? outboxWal.getQueue(cascadeId).find(i => i.clientMessageId === res.clientMessageId)
        : null;
      if (item) {
        if (outboxWal.tryClaim && !outboxWal.tryClaim(item.clientMessageId)) {
          return { ok: false, error: 'outbox-item-busy' };
        }
        try {
          const restoreRes = await getCdpBridge()?.execFallback?.(cascadeId, {
            type: 'restoreAndSubmit',
            cascadeId,
            snapshot: item,
            autoSubmit: false,
          });
          if (restoreRes?.ok !== true) {
            return { ok: false, reason: restoreRes?.reason || 'restore-failed' };
          }
          if (restoreRes.restoredVerified !== true) {
            outboxWal.updateStatus(cascadeId, item.clientMessageId, {
              status: 'needs-manual',
              lastError: 'restore-unverified',
            });
            return { ok: false, error: 'restore-unverified' };
          }
          if (!outboxWal.discard(cascadeId, item.clientMessageId)) {
            outboxWal.updateStatus(cascadeId, item.clientMessageId, {
              status: 'needs-manual',
              lastError: 'wal-discard-failed',
            });
            return { ok: false, error: 'wal-discard-failed', restoredInComposer: true };
          }
        } finally {
          outboxWal.releaseClaim?.(item.clientMessageId);
        }
      }
      return { ok: true };
    }
    if (action === 'retryOutbox') {
      const targetItem = outboxWal.getQueue(cascadeId).find(i => i.clientMessageId === msgId)
        || outboxWal.listAll().find(i => i.clientMessageId === msgId);
      if (!targetItem) return { ok: false, error: 'outbox-item-not-found' };
      const res = await transport.dispatchResend(targetItem.originCascadeId, targetItem);
      onStateChange();
      return { ok: res.status === 'sent', ...res };
    }
    if (action === 'restoreOutbox') {
      const item = outboxWal.getQueue(cascadeId).find(i => i.clientMessageId === msgId)
        || outboxWal.listAll().find(i => i.clientMessageId === msgId);
      if (!item) return { ok: false, error: 'outbox-item-not-found' };
      if (outboxWal.tryClaim && !outboxWal.tryClaim(item.clientMessageId)) {
        return { ok: false, error: 'outbox-item-busy' };
      }
      try {
        const res = await getCdpBridge()?.execFallback?.(cascadeId, {
          type: 'restoreAndSubmit',
          cascadeId,
          snapshot: item,
          autoSubmit: false,
        });
        if (res?.ok !== true) {
          onStateChange();
          return { ok: false, reason: res?.reason || res?.error || 'restore-failed' };
        }
        const cid = item.originCascadeId || cascadeId;
        if (res.restoredVerified !== true) {
          outboxWal.updateStatus(cid, item.clientMessageId, {
            status: 'needs-manual',
            lastError: 'restore-unverified',
          });
          onStateChange();
          return { ok: false, error: 'restore-unverified' };
        }
        if (!outboxWal.discard(cid, item.clientMessageId)) {
          outboxWal.updateStatus(cid, item.clientMessageId, {
            status: 'needs-manual',
            lastError: 'wal-discard-failed',
          });
          onStateChange();
          return { ok: false, error: 'wal-discard-failed', restoredInComposer: true };
        }
        onStateChange();
        return res;
      } finally {
        outboxWal.releaseClaim?.(item.clientMessageId);
      }
    }
    if (action === 'discardOutbox') {
      if (msgId && outboxWal.isClaimed?.(msgId)) {
        return { ok: false, error: 'outbox-item-busy' };
      }
      const target = outboxWal.listAll().find(i => i.clientMessageId === msgId);
      return { ok: outboxWal.discard(target?.originCascadeId || cascadeId, msgId) };
    }
    if (action === 'generateHandoff') {
      const snap = telemetryStore.getSnapshot(cascadeId);
      const brief = generateHandoffBrief(snap, fsm.getSessionState(cascadeId), outboxWal.getQueue(cascadeId));
      return { ok: true, brief, handoffBrief: brief };
    }
    return { ok: false, error: `unknown-action:${action}` };
  };
}

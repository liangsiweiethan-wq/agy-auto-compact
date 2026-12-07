import { randomUUID } from 'node:crypto';
import { createDefaultClock, safeErrorMessage } from '../shared/util.mjs';
import { isCompactionCheckpointStep } from './context-calc.mjs';
import { extractCascadeConfigForMessage } from './ls-client.mjs';
import {
  applyCdpFailureState,
  canContentMatchWalItem,
  createCdpTransportHelpers,
  hasMatchingStructuredUserInput,
  hasPriorCdpSubmission,
  hasStepClientMessageId,
  isAmbiguousNetworkError,
  isCdpReplayBlocked,
  isDeterministicPreAcceptError,
  resolveLiveBeforeStepCount,
} from './transport-verify.mjs';

export { isAmbiguousNetworkError, isDeterministicPreAcceptError };

const COMPACT_SLASH_ITEM = Object.freeze({
  item: {
    slashCommand: {
      info: {
        name: 'compact',
        type: 'SLASH_COMMAND_TYPE_SYSTEM',
      },
    },
  },
});

export function createDispatchTransport({
  lsClient = null,
  cdpBridge = null,
  telemetryStore = null,
  outboxWal = null,
  getConfig = () => ({}),
  clock = createDefaultClock(),
} = {}) {
  const sleep = ms => new Promise(resolve => clock.setTimeout(resolve, Math.max(0, ms)));
  const inFlightResends = new Set();

  const verifyClientMessageLanded = async (cascadeId, itemOrId, stepOffset = 0) => {
    const item = itemOrId && typeof itemOrId === 'object' ? itemOrId : null;
    const clientMessageId = item ? item.clientMessageId : itemOrId;
    if (!cascadeId || !clientMessageId) return { ok: false, landed: false, reason: 'invalid-args' };
    if (telemetryStore?.hasClientMessageId?.(cascadeId, clientMessageId)) {
      return { ok: true, landed: true };
    }
    if (!lsClient) return { ok: false, landed: false, reason: 'ls-unavailable' };
    const beforeStepCount = Number(item?.beforeStepCount || 0);
    const canVerifyContent = canContentMatchWalItem(item);
    const checkSteps = (steps, baseOffset) => {
      if (hasStepClientMessageId(steps, clientMessageId)) return true;
      if (canVerifyContent) {
        return hasMatchingStructuredUserInput(steps, item, beforeStepCount, { baseOffset });
      }
      return false;
    };
    try {
      const res = await lsClient.getCascadeTrajectorySteps({ cascadeId, stepOffset });
      if (!res || !Array.isArray(res.steps)) return { ok: false, landed: false, reason: 'malformed-steps-response' };
      if (checkSteps(res.steps, stepOffset)) return { ok: true, landed: true };
      if (stepOffset > 0) {
        const full = await lsClient.getCascadeTrajectorySteps({ cascadeId, stepOffset: 0 });
        if (!full || !Array.isArray(full.steps)) return { ok: false, landed: false, reason: 'malformed-steps-response' };
        if (checkSteps(full.steps, 0)) return { ok: true, landed: true };
      }
      return { ok: true, landed: false };
    } catch (err) {
      return { ok: false, landed: false, reason: safeErrorMessage(err) };
    }
  };

  const verifyCheckpointAppeared = async (cascadeId, beforeCpIdx, startStepOffset, maxWaitMs) => {
    const deadline = clock.now() + Math.max(0, maxWaitMs);
    const pollStep = 250;
    while (clock.now() <= deadline) {
      if (telemetryStore) {
        const snap = await telemetryStore.refreshSession(cascadeId);
        if ((snap?.latestCheckpoint?.stepIndex ?? -1) > beforeCpIdx) {
          return true;
        }
      } else if (lsClient) {
        try {
          const res = await lsClient.getCascadeTrajectorySteps({ cascadeId, stepOffset: startStepOffset });
          if (Array.isArray(res?.steps) && res.steps.some(st => isCompactionCheckpointStep(st).isDone)) return true;
        } catch {}
      }
      if (clock.now() >= deadline) break;
      await sleep(Math.min(pollStep, Math.max(10, deadline - clock.now())));
    }
    return false;
  };

  const { dispatchCompactViaCdp, dispatchResendViaCdp } = createCdpTransportHelpers({
    cdpBridge,
    telemetryStore,
    outboxWal,
    lsClient,
    clock,
  });

  return {
    async dispatchCompact(cascadeId, focusPrompt = '', opts = {}) {
      const cfg = getConfig();
      const mode = opts.transportMode || cfg.transportMode || 'auto';
      const cdpOverride = opts.cdpOverride || (await cdpBridge?.getTabOverrides?.(cascadeId)) || null;
      const forceCdpOverride = Boolean(cdpOverride?.hasUnsyncedOverride && !cdpOverride?.checkpointConfig);

      if (mode === 'cdp' || (mode === 'auto' && forceCdpOverride)) {
        return dispatchCompactViaCdp(cascadeId, focusPrompt);
      }

      if (!lsClient) {
        return mode === 'auto'
          ? dispatchCompactViaCdp(cascadeId, focusPrompt)
          : { ok: false, transport: 'rpc', reason: 'ls-unavailable' };
      }

      const snap = opts.snapshot || telemetryStore?.getSnapshot?.(cascadeId) || null;
      const beforeCpIdx = snap?.latestCheckpoint?.stepIndex ?? -1;
      const startStepOffset = snap?.stepCount || 0;
      const lastUserStepIdx = snap?.lastUserInputStepIndex ?? -1;

      let cascadeConfig = null;
      if (lastUserStepIdx >= 0) {
        const cfgRes = await extractCascadeConfigForMessage(lsClient, cascadeId, lastUserStepIdx, {
          timeoutMs: cfg.submitStartTimeoutMs || 8_000,
        });
        if (!cfgRes?.ok) {
          if (mode === 'auto' && cfgRes?.isPreAccept) {
            return dispatchCompactViaCdp(cascadeId, focusPrompt);
          }
          return {
            ok: false,
            transport: 'rpc',
            reason: `cascade-config-unavailable:${cfgRes?.reason || 'unknown'}`,
          };
        }
        cascadeConfig = cfgRes.cascadeConfig;
      }
      if (cdpOverride?.checkpointConfig && typeof cdpOverride.checkpointConfig === 'object') {
        cascadeConfig = { ...(cascadeConfig || {}), checkpointConfig: cdpOverride.checkpointConfig };
      }

      const items = [COMPACT_SLASH_ITEM];
      if (focusPrompt) items.push({ text: ` ${focusPrompt}` });
      const clientMessageId = randomUUID();
      const verifyWait = opts.verifyCheckpointWaitMs ?? 0;

      try {
        await lsClient.sendUserCascadeMessage(
          {
            cascadeId,
            items,
            ...(cascadeConfig ? { cascadeConfig } : {}),
            clientMessageId,
          },
          { timeoutMs: cfg.submitStartTimeoutMs || 8_000 },
        );
      } catch (err) {
        if (isDeterministicPreAcceptError(err)) {
          if (mode === 'auto') {
            return dispatchCompactViaCdp(cascadeId, focusPrompt);
          }
          return { ok: false, transport: 'rpc', reason: safeErrorMessage(err) };
        }
        const checkpointConfirmed = await verifyCheckpointAppeared(cascadeId, beforeCpIdx, startStepOffset, verifyWait);
        return {
          ok: true,
          transport: 'rpc',
          clientMessageId,
          checkpointConfirmed,
          ambiguousTimeout: true,
        };
      }

      const checkpointConfirmed = await verifyCheckpointAppeared(cascadeId, beforeCpIdx, startStepOffset, verifyWait);
      return {
        ok: true,
        transport: 'rpc',
        clientMessageId,
        checkpointConfirmed,
      };
    },

    async dispatchResend(cascadeId, outboxItem, opts = {}) {
      const id = outboxItem?.clientMessageId;
      if (!id) {
        return { status: 'failed', reason: 'missing-outbox-item' };
      }
      const claimed = outboxWal ? outboxWal.tryClaim(id) : !inFlightResends.has(id);
      if (!claimed || inFlightResends.has(id)) {
        if (claimed && outboxWal) outboxWal.releaseClaim(id);
        return {
          status: 'unknown',
          reason: 'resend-already-in-flight',
          clientMessageId: id,
        };
      }
      inFlightResends.add(id);
      try {
        const baseCid = outboxItem.originCascadeId || cascadeId;
        const hasWalQuery = typeof outboxWal?.getQueue === 'function' || typeof outboxWal?.listAll === 'function';
        const currentItem = hasWalQuery
          ? (outboxWal.getQueue?.(baseCid)?.find(i => i.clientMessageId === id)
            || outboxWal.listAll?.().find(i => i.clientMessageId === id))
          : outboxItem;
        if (outboxWal && hasWalQuery && !currentItem) {
          return { status: 'failed', reason: 'outbox-item-not-found', clientMessageId: id };
        }
        const originCid = currentItem.originCascadeId || baseCid;
        const cfg = getConfig();
        const mode = opts.transportMode || cfg.transportMode || 'auto';
        const snap = telemetryStore?.getSnapshot?.(originCid) || null;
        const stepOffset = Math.max(0, (snap?.stepCount || 0) - 5);
        let beforeStepCount = snap?.stepCount ?? 0, beforeStepCountVerified = false;
        const priorCdpSub = hasPriorCdpSubmission(currentItem);
        const persistWalPatch = (patch) => !outboxWal || Boolean(outboxWal.updateStatus(originCid, id, patch));
        const markSending = ({ viaCdp = false, base = null, viaRpc = false } = {}) => persistWalPatch({
          status: 'sending',
          retryCount: (currentItem.retryCount || 0) + 1,
          ...(viaRpc ? { rpcAcceptedOrAmbiguous: true } : {}),
          ...(viaCdp ? {
            sentViaCdpAt: clock.now(),
            cdpDispatchState: 'dispatched-intent',
            beforeStepCount: base ? base.beforeStepCount : beforeStepCount,
            beforeStepCountVerified: base ? base.beforeStepCountVerified : beforeStepCountVerified,
          } : {}),
        });
        const markCdpIntent = (base) => persistWalPatch({
          sentViaCdpAt: clock.now(),
          cdpDispatchState: 'dispatched-intent',
          beforeStepCount: base.beforeStepCount,
          beforeStepCountVerified: base.beforeStepCountVerified,
        });
        const finishCdpResend = (cdpRes) => applyCdpFailureState(outboxWal, originCid, id, cdpRes);

        const hadPriorRpc = Boolean(
          currentItem.hadAmbiguousRpc ||
          currentItem.rpcAcceptedOrAmbiguous ||
          ((currentItem.status === 'unknown' || currentItem.status === 'sending' ||
            ((currentItem.status === 'expired' || currentItem.status === 'needs-manual') && currentItem.retryCount !== 0)) &&
            !priorCdpSub &&
            currentItem.cdpDispatchState !== 'pre-submit-failed' &&
            currentItem.rpcAcceptedOrAmbiguous !== false),
        );
        const needsStrictReceipt = currentItem.status === 'unknown' || currentItem.status === 'sending' ||
          hadPriorRpc || priorCdpSub ||
          (currentItem.retryCount > 0 && currentItem.cdpDispatchState !== 'pre-submit-failed');
        if (
          currentItem.retryCount > 0 || priorCdpSub || hadPriorRpc ||
          ['sending', 'unknown', 'needs-manual', 'failed', 'expired'].includes(currentItem.status)
        ) {
          const checkOffset = priorCdpSub && currentItem.beforeStepCount > 0 ? Math.max(0, Number(currentItem.beforeStepCount)) : 0;
          const check = await verifyClientMessageLanded(originCid, currentItem, checkOffset);
          if (check.ok && check.landed) {
            outboxWal?.markSentAndPurge(originCid, id);
            return { status: 'sent', transport: 'rpc', deduplicated: true, clientMessageId: id };
          }
          if (!check.ok && needsStrictReceipt) {
            return { status: 'unknown', transport: mode, reason: 'receipt-check-unavailable', clientMessageId: id };
          }
          if (check.ok && isCdpReplayBlocked(currentItem, opts.allowCdpReplay)) {
            outboxWal?.updateStatus(originCid, id, { status: 'needs-manual', lastError: 'cdp-delivery-unverifiable' });
            return { status: 'needs-manual', transport: mode, reason: 'cdp-delivery-unverifiable', clientMessageId: id };
          }
          if (check.ok && hadPriorRpc && !opts.allowAmbiguousReplay) {
            outboxWal?.updateStatus(originCid, id, { status: 'needs-manual', lastError: 'rpc-delivery-unverifiable' });
            return { status: 'needs-manual', transport: 'rpc', reason: 'rpc-delivery-unverifiable', clientMessageId: id };
          }
        }

        const sendCdpNow = async (alreadySending) => {
          const live = await resolveLiveBeforeStepCount(lsClient, originCid, snap?.stepCount ?? 0);
          beforeStepCount = live.beforeStepCount;
          beforeStepCountVerified = live.beforeStepCountVerified;
          const ok = alreadySending ? markCdpIntent(live) : markSending({ viaCdp: true, base: live });
          if (!ok) {
            return { status: 'failed', transport: 'cdp', reason: 'wal-persist-failed', clientMessageId: id };
          }
          return finishCdpResend(await dispatchResendViaCdp(originCid, currentItem, live));
        };

        if (mode === 'cdp') return await sendCdpNow(false);

        if (!lsClient) {
          if (mode === 'auto') return await sendCdpNow(false);
          return { status: 'failed', transport: 'rpc', reason: 'ls-unavailable' };
        }

        const lastUserStepIdx = snap?.lastUserInputStepIndex ?? -1;
        let cascadeConfig = null;
        if (lastUserStepIdx >= 0) {
          const cfgRes = await extractCascadeConfigForMessage(lsClient, originCid, lastUserStepIdx, {
            timeoutMs: cfg.sendReceiptTimeoutMs || 4_000,
          });
          if (!cfgRes?.ok) {
            if (mode === 'auto' && cfgRes?.isPreAccept) return await sendCdpNow(false);
            const reason = `cascade-config-unavailable:${cfgRes?.reason || 'unknown'}`;
            outboxWal?.updateStatus(originCid, id, {
              status: 'failed',
              lastError: reason,
            });
            return { status: 'failed', transport: 'rpc', reason };
          }
          cascadeConfig = cfgRes.cascadeConfig;
        }

        if (!markSending({ viaRpc: true })) {
          return { status: 'failed', transport: 'rpc', reason: 'wal-persist-failed', clientMessageId: id };
        }

        let rpcErr = null;
        try {
          await lsClient.sendUserCascadeMessage(
            {
              cascadeId: originCid,
              items: Array.isArray(currentItem.items) ? currentItem.items : [{ text: String(currentItem.text || '') }],
              ...(Array.isArray(currentItem.media) && currentItem.media.length > 0 ? { media: currentItem.media } : {}),
              ...(cascadeConfig ? { cascadeConfig } : {}),
              clientMessageId: id,
              deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
            },
            { timeoutMs: cfg.sendReceiptTimeoutMs || 4_000 },
          );
        } catch (err) {
          rpcErr = err;
        }

        if (rpcErr && isDeterministicPreAcceptError(rpcErr)) {
          persistWalPatch({ rpcAcceptedOrAmbiguous: false });
          if (mode === 'auto') return await sendCdpNow(true);
          const reason = safeErrorMessage(rpcErr);
          outboxWal?.updateStatus(originCid, id, {
            status: 'failed',
            lastError: reason,
          });
          return { status: 'failed', transport: 'rpc', reason };
        }

        // 3-state verification: never fall back to CDP on ambiguous RPC error and never guess sent.
        const landedCheck = await verifyClientMessageLanded(originCid, currentItem, stepOffset);
        if (landedCheck.ok && landedCheck.landed) {
          outboxWal?.markSentAndPurge(originCid, id);
          return { status: 'sent', transport: 'rpc', clientMessageId: id };
        }

        const reason = rpcErr ? 'rpc-ambiguous-unverified' : 'receipt-unconfirmed';
        outboxWal?.updateStatus(originCid, id, {
          status: 'unknown',
          lastError: reason,
          hadAmbiguousRpc: true,
        });
        return { status: 'unknown', transport: 'rpc', reason, clientMessageId: id };
      } finally {
        inFlightResends.delete(id);
        outboxWal?.releaseClaim?.(id);
      }
    },

    async reconcileOutbox() {
      if (!outboxWal) return 0;
      let reconciled = 0;
      for (const item of outboxWal.listAll()) {
        if (item.status !== 'unknown' && item.status !== 'needs-manual') continue;
        const cid = item.originCascadeId;
        const id = item.clientMessageId;
        if (!cid || !id || inFlightResends.has(id)) continue;
        if (outboxWal.tryClaim && !outboxWal.tryClaim(id)) continue;
        inFlightResends.add(id);
        try {
          const beforeStepCount = Number(item.beforeStepCount || 0);
          const offset = Math.max(0, beforeStepCount);
          const check = await verifyClientMessageLanded(cid, item, offset);
          let confirmed = Boolean(check.ok && check.landed);
          if (!confirmed && check.ok && canContentMatchWalItem(item) && lsClient) {
            try {
              const res = await lsClient.getCascadeTrajectorySteps({ cascadeId: cid, stepOffset: offset });
              if (res && Array.isArray(res.steps)) {
                confirmed = hasMatchingStructuredUserInput(res.steps, item, beforeStepCount, { baseOffset: offset });
              }
            } catch {}
          }
          if (confirmed && outboxWal.markSentAndPurge(cid, id) === true) {
            reconciled += 1;
          }
        } finally {
          inFlightResends.delete(id);
          outboxWal.releaseClaim?.(id);
        }
      }
      return reconciled;
    },
  };
}

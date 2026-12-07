import { safeErrorMessage } from '../shared/util.mjs';

const PRE_ACCEPT_CODES = new Set(['LS_UNAVAILABLE', 'ECONNREFUSED']);
const PRE_ACCEPT_STATUSES = new Set([400, 401, 403, 404, 422, 501]);

function extractHttpStatus(err) {
  const raw = err?.status !== undefined ? err.status : err?.statusCode;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : 0;
}

export function isDeterministicPreAcceptError(err, depth = 0) {
  if (!err || depth >= 3) return false;
  const code = String(err.code || '').toUpperCase();
  if (PRE_ACCEPT_CODES.has(code)) return true;
  if (PRE_ACCEPT_STATUSES.has(extractHttpStatus(err))) return true;
  if (err.cause && err.cause !== err) {
    return isDeterministicPreAcceptError(err.cause, depth + 1);
  }
  return false;
}

export function isAmbiguousNetworkError(err) {
  if (!err) return false;
  if (isDeterministicPreAcceptError(err)) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  const status = extractHttpStatus(err);
  if (status >= 500 || status === 408 || status === 429) return true;
  if (err.name === 'SyntaxError') return true;
  return (
    code === 'ETIMEDOUT' ||
    code === 'ABORT_ERR' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ERR_SOCKET_CLOSED' ||
    code === 'UND_ERR_SOCKET' ||
    /timeout|aborted|socket hang up|econnreset|epipe|unexpected token|json/i.test(msg)
  );
}

export function hasStepClientMessageId(steps = [], clientMessageId) {
  if (!Array.isArray(steps) || !clientMessageId) return false;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const id = step.userInput?.clientMessageId || step.step?.value?.clientMessageId || step.clientMessageId;
    if (id === clientMessageId) return true;
  }
  return false;
}

const normText = s => String(s || '').replace(/\u200B/g, '').replace(/\r\n?/g, '\n');

function stableCanonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(v => stableCanonicalJson(v)).join(',')}]`;
  const keys = Object.keys(val).filter(k => k !== '$typeName' && val[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableCanonicalJson(val[k])}`).join(',')}}`;
}

function normalizeScopePayload(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.scopeItem?.case) {
    return { [item.scopeItem.case]: item.scopeItem.value ?? {} };
  }
  if (item.chunk?.case === 'item' && item.chunk.value) {
    return normalizeScopePayload(item.chunk.value);
  }
  return item;
}

function extractCanonicalTokens(rawItems, fallbackText = '') {
  const tokens = [];
  const pushText = (t) => {
    const cleaned = normText(t);
    if (!cleaned) return;
    const prev = tokens.at(-1);
    if (prev && prev.kind === 'text') prev.value += cleaned;
    else tokens.push({ kind: 'text', value: cleaned });
  };

  if (Array.isArray(rawItems) && rawItems.length > 0) {
    for (const it of rawItems) {
      if (!it || typeof it !== 'object') continue;
      if (typeof it.text === 'string') {
        pushText(it.text);
      } else if (it.chunk?.case === 'text') {
        pushText(it.chunk.value);
      } else if (it.item && typeof it.item === 'object') {
        const sc = normalizeScopePayload(it.item);
        if (sc) tokens.push({ kind: 'scope', key: stableCanonicalJson(sc) });
      } else if (it.chunk?.case === 'item' && it.chunk.value) {
        const sc = normalizeScopePayload(it.chunk.value);
        if (sc) tokens.push({ kind: 'scope', key: stableCanonicalJson(sc) });
      }
    }
  } else if (fallbackText) {
    pushText(fallbackText);
  }

  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].kind === 'text') {
      tokens[i].value = tokens[i].value.trim();
    }
  }
  return tokens.filter(t => t.kind !== 'text' || t.value.length > 0);
}

function mediaStableSignature(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return '';
  for (const key of ['sha256', 'contentHash', 'digest', 'blobId']) {
    if (typeof m[key] === 'string' && m[key].trim()) {
      return `${key}:${m[key].trim()}`;
    }
  }
  const id = typeof m.id === 'string' ? m.id.trim() : '';
  const mime = typeof m.mimeType === 'string' ? m.mimeType.trim() : '';
  if (id && mime) return `id-mime:${id}|${mime}`;
  return '';
}

function mediaArraysMatch(expectedMedia, stepMedia) {
  if (expectedMedia.length === 0) return stepMedia.length === 0;
  if (stepMedia.length !== expectedMedia.length) return false;
  const expSigs = expectedMedia.map(mediaStableSignature);
  const stepSigs = stepMedia.map(mediaStableSignature);
  if (expSigs.some(s => !s) || stepSigs.some(s => !s)) return false;
  return expSigs.every((sig, idx) => sig === stepSigs[idx]);
}

export function hasMatchingStructuredUserInput(steps = [], outboxItem = {}, minStepIndex = 0, { baseOffset = null } = {}) {
  if (!Array.isArray(steps) || !outboxItem || !Number.isInteger(minStepIndex) || minStepIndex <= 0) {
    return false;
  }
  const expectedTokens = extractCanonicalTokens(outboxItem.items, outboxItem.text || '');
  const expectedMedia = Array.isArray(outboxItem.media)
    ? outboxItem.media
    : Array.isArray(outboxItem.media?.items)
      ? outboxItem.media.items
      : [];
  const hasScopeItem = expectedTokens.some(t => t.kind === 'scope');
  const hasVerifiableMedia = expectedMedia.length > 0 && expectedMedia.every(m => Boolean(mediaStableSignature(m)));
  const canMatchByContent = hasScopeItem || hasVerifiableMedia;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== 'object') continue;
    const idx = Number.isInteger(step.index)
      ? step.index
      : (Number.isInteger(baseOffset) && baseOffset >= 0 ? baseOffset + i : -1);
    if (idx < minStepIndex) continue;
    const isUser = step.type === 'CORTEX_STEP_TYPE_USER_INPUT' || step.type === 14 || step.type === 1 || Boolean(step.userInput);
    if (!isUser) continue;

    const val = step.userInput || step.step?.value || {};
    const stepClientId = val.clientMessageId || step.clientMessageId || '';
    if (stepClientId) {
      if (outboxItem.clientMessageId && stepClientId === outboxItem.clientMessageId) return true;
      continue;
    }
    if (!canMatchByContent) continue;

    const stepMedia = Array.isArray(val.media) ? val.media : [];
    if (!mediaArraysMatch(expectedMedia, stepMedia)) continue;

    const stepTokens = extractCanonicalTokens(val.items, val.userResponse || val.text || '');
    if (stepTokens.length !== expectedTokens.length) continue;
    let allMatch = true;
    for (let j = 0; j < expectedTokens.length; j += 1) {
      const a = expectedTokens[j];
      const b = stepTokens[j];
      if (a.kind !== b.kind) {
        allMatch = false;
        break;
      }
      if (a.kind === 'text' ? a.value !== b.value : a.key !== b.key) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return true;
  }
  return false;
}

export const DEFINITE_PRE_SUBMIT_CDP_REASONS = new Set([
  'cdp-unavailable', 'no-attached-hub-target', 'target-not-viewing-cascade',
  'no-composer', 'missing-composer', 'conversation-mismatch', 'occupied',
  'media-setter-missing', 'media-restore-mismatch', 'restore-mismatch',
  'rich-restore-failed', 'pre-submit-changed', 'restore-failed',
  'composer-occupied', 'cdp-resend-not-submitted',
]);

export function canContentMatchWalItem(item) {
  return Boolean(
    item?.sentViaCdpAt &&
    item?.cdpDispatchState !== 'pre-submit-failed' &&
    item?.beforeStepCountVerified === true &&
    Number(item?.beforeStepCount || 0) > 0,
  );
}

export function hasPriorCdpSubmission(item) {
  return Boolean(item?.sentViaCdpAt && item?.cdpDispatchState !== 'pre-submit-failed');
}

export function isCdpReplayBlocked(item, allowCdpReplay = false) {
  return hasPriorCdpSubmission(item) && !allowCdpReplay;
}

export function applyCdpFailureState(outboxWal, cascadeId, id, cdpRes) {
  if (cdpRes?.status === 'failed') {
    const preFail = DEFINITE_PRE_SUBMIT_CDP_REASONS.has(cdpRes.reason);
    outboxWal?.updateStatus(cascadeId, id, {
      status: 'needs-manual',
      lastError: cdpRes.reason || 'cdp-failed',
      ...(preFail ? { sentViaCdpAt: 0, cdpDispatchState: 'pre-submit-failed' } : {}),
    });
  }
  return cdpRes;
}

export async function resolveLiveBeforeStepCount(lsClient, cascadeId, cachedCount = 0) {
  const base = Math.max(0, Number(cachedCount || 0));
  if (!lsClient || !cascadeId) return { beforeStepCount: base, beforeStepCountVerified: false };
  try {
    const res = await lsClient.getCascadeTrajectorySteps({ cascadeId, stepOffset: base });
    if (res && Array.isArray(res.steps)) {
      let maxIdx = base - 1;
      for (let i = 0; i < res.steps.length; i += 1) {
        const idx = Number.isInteger(res.steps[i]?.index) ? res.steps[i].index : base + i;
        if (idx > maxIdx) maxIdx = idx;
      }
      return { beforeStepCount: Math.max(base, maxIdx + 1), beforeStepCountVerified: true };
    }
  } catch {}
  return { beforeStepCount: base, beforeStepCountVerified: false };
}

export function createCdpTransportHelpers({ cdpBridge, telemetryStore, outboxWal, lsClient, clock }) {
  return {
    async dispatchCompactViaCdp(cascadeId, focusPrompt) {
      if (!cdpBridge?.execFallback) {
        return { ok: false, transport: 'cdp', reason: 'cdp-unavailable' };
      }
      const queuedWal = outboxWal?.getQueue?.(cascadeId)?.find(
        it => it.status === 'queued' || it.status === 'sending' || it.status === 'unknown',
      ) || null;
      try {
        const res = await cdpBridge.execFallback(cascadeId, {
          type: 'compact',
          cascadeId,
          focusPrompt: focusPrompt || '',
          expectedWalText: queuedWal?.text || '',
          expectedWalSnapshot: queuedWal,
        });
        if (res?.isAmbiguous) {
          return {
            ok: true,
            transport: 'cdp',
            method: res.method || 'cdp-paste',
            checkpointConfirmed: false,
            ambiguousTimeout: true,
            reason: res.reason || 'exec-fallback-timeout',
          };
        }
        if (res?.ok) {
          return {
            ok: true,
            transport: 'cdp',
            method: res.method || 'cdp-paste',
            checkpointConfirmed: Boolean(res.checkpointConfirmed),
          };
        }
        return { ok: false, transport: 'cdp', reason: res?.reason || 'cdp-compact-failed' };
      } catch (err) {
        const msg = String(err?.message || '');
        if (err?.code === 'ETIMEDOUT' || /timeout/i.test(msg)) {
          return {
            ok: true,
            transport: 'cdp',
            checkpointConfirmed: false,
            ambiguousTimeout: true,
            reason: 'exec-fallback-timeout',
          };
        }
        return { ok: false, transport: 'cdp', reason: safeErrorMessage(err) };
      }
    },

    async dispatchResendViaCdp(
      cascadeId,
      outboxItem,
      { beforeStepCount: explicitBefore = null, beforeStepCountVerified = true } = {},
    ) {
      if (!cdpBridge?.execFallback) {
        return { status: 'failed', transport: 'cdp', reason: 'cdp-unavailable' };
      }
      const beforeStepCount = Number.isInteger(explicitBefore) && explicitBefore >= 0
        ? explicitBefore
        : (telemetryStore?.getSnapshot?.(cascadeId)?.stepCount ?? 0);
      const markUnknown = (reason) => {
        outboxWal?.updateStatus(cascadeId, outboxItem.clientMessageId, {
          status: 'unknown',
          lastError: reason,
          sentViaCdpAt: outboxItem.sentViaCdpAt || clock.now(),
          cdpDispatchState: 'submitted-ambiguous',
          beforeStepCount,
          beforeStepCountVerified: Boolean(beforeStepCountVerified),
        });
        return {
          status: 'unknown',
          transport: 'cdp',
          reason,
          clientMessageId: outboxItem.clientMessageId,
        };
      };
      try {
        const res = await cdpBridge.execFallback(cascadeId, {
          type: 'restoreAndSubmit',
          cascadeId,
          snapshot: {
            text: outboxItem.text || '',
            lexicalJSON: outboxItem.lexicalJSON || null,
            items: outboxItem.items || [],
            media: outboxItem.media || [],
          },
          autoSubmit: true,
          debounceMs: 180,
        });
        if (res?.isAmbiguous) return markUnknown(res.reason || 'exec-fallback-timeout');
        if (res?.ok && res?.submitted) {
          if (lsClient && beforeStepCountVerified) {
            try {
              const stepRes = await lsClient.getCascadeTrajectorySteps({ cascadeId, stepOffset: beforeStepCount });
              if (stepRes && Array.isArray(stepRes.steps)) {
                const steps = stepRes.steps;
                if (
                  hasStepClientMessageId(steps, outboxItem.clientMessageId) ||
                  (beforeStepCount > 0 && hasMatchingStructuredUserInput(steps, outboxItem, beforeStepCount, { baseOffset: beforeStepCount }))
                ) {
                  outboxWal?.markSentAndPurge(cascadeId, outboxItem.clientMessageId);
                  return { status: 'sent', transport: 'cdp', clientMessageId: outboxItem.clientMessageId };
                }
              }
            } catch {}
          }
          return markUnknown('awaiting-delivery-verify');
        }
        return {
          status: 'failed',
          transport: 'cdp',
          reason: res?.reason || 'cdp-resend-not-submitted',
        };
      } catch (err) {
        const msg = String(err?.message || '');
        if (err?.code === 'ETIMEDOUT' || /timeout/i.test(msg)) {
          return markUnknown('exec-fallback-timeout');
        }
        return { status: 'failed', transport: 'cdp', reason: safeErrorMessage(err) };
      }
    },
  };
}

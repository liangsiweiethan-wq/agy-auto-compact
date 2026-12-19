import { GLOBAL_KEY } from '../shared/constants.mjs';
import { createDefaultClock, safeErrorMessage } from '../shared/util.mjs';
import { attachHubTarget, buildDiffKey, evalInEntry, extractTargetCascadeId } from './cdp-attach.mjs';
import { connectCdp, listHubTargets, readDevToolsPort, verifyAntigravityBrowser } from './cdp-client.mjs';

export const BACKOFF_STEPS_MS = Object.freeze([30_000, 60_000, 120_000, 300_000]);
export const MAX_BRIDGE_PAYLOAD_BYTES = 16_384;
const RATE_WINDOW_MS = 5_000;
const RATE_MAX_MSGS = 30;
const DEFAULT_QUARANTINE_FAILURES = 10;

export function createCdpBridge({
  buildBundle,
  getConfig,
  getStateSnapshot,
  onBridgeMessage,
  getLsHttpsPort = () => null,
  getLsHttpPort = () => null,
  readPort = () => readDevToolsPort(),
  verifyBrowser = port => verifyAntigravityBrowser(port),
  fetchTargets = (port, lsHttpsPort, lsHttpPort) => listHubTargets(port, { lsHttpsPort, lsHttpPort }),
  cdpConnect = (wsUrl, opts) => connectCdp(wsUrl, opts),
  clock = createDefaultClock(),
  log = () => {},
  maxAttachFailures = DEFAULT_QUARANTINE_FAILURES,
} = {}) {
  const clients = new Map();
  const failedTargets = new Map();
  const rejectedTargets = new Map();
  let stopped = false;
  let cachedBundleKey = '';
  let cachedBundleMeta = null;

  const getCachedBundleMeta = (cfg) => {
    const bootCfg = { ...(cfg || {}), focusPrompt: '' };
    const key = JSON.stringify(bootCfg);
    if (!cachedBundleMeta || cachedBundleKey !== key) {
      cachedBundleMeta = buildBundle({
        config: bootCfg,
        bridgeNonce: 'check',
        stateSnapshot: { sessions: {}, outbox: [] },
        meta: {},
      });
      cachedBundleKey = key;
    }
    return cachedBundleMeta;
  };

  const allowRate = (entry) => {
    const now = clock.now();
    entry.rateTimestamps = entry.rateTimestamps.filter(t => now - t < RATE_WINDOW_MS);
    if (entry.rateTimestamps.length >= RATE_MAX_MSGS) return false;
    entry.rateTimestamps.push(now);
    return true;
  };

  const handleBinding = async (entry, params) => {
    if (stopped) return;
    if (!entry.supportsContextTracking || !entry.topDefaultContextId || params?.executionContextId !== entry.topDefaultContextId) {
      log('warn', 'Rejected bridge call from unverified context');
      return;
    }
    const raw = String(params?.payload || '');
    if (Buffer.byteLength(raw, 'utf8') > MAX_BRIDGE_PAYLOAD_BYTES) {
      log('warn', 'Rejected oversized bridge payload', { targetId: entry.targetId });
      return;
    }
    if (!allowRate(entry)) {
      log('warn', 'Rate-limited bridge payload', { targetId: entry.targetId });
      return;
    }
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object' || msg.nonce !== entry.bridgeNonce) {
      log('warn', 'Rejected bridge call with invalid nonce', { targetId: entry.targetId });
      return;
    }
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const sendAck = async (ackData) => {
      if (!requestId) return { delivered: true, certainRejected: false };
      if (entry.client.closed) return { delivered: false, certainRejected: true };
      try {
        const evalRes = await evalInEntry(
          entry,
          `globalThis.${GLOBAL_KEY}?.onBridgeAck?.(${JSON.stringify(requestId)}, ${JSON.stringify(ackData)})`,
          { returnByValue: true, timeoutMs: 4500 },
        );
        if (!evalRes?.exceptionDetails && evalRes?.result?.value === true) {
          return { delivered: true, certainRejected: false };
        }
        if (!evalRes?.exceptionDetails && evalRes?.result?.value === false) {
          return { delivered: false, certainRejected: true };
        }
        return { delivered: false, certainRejected: false };
      } catch {
        return { delivered: false, certainRejected: false };
      }
    };
    try {
      const res = await onBridgeMessage?.(msg, {
        targetId: entry.targetId,
        deferDispatch: Boolean(requestId),
      });
      const startDeferred = typeof res?.startDeferred === 'function' ? res.startDeferred : null;
      const abortDeferred = typeof res?.abortDeferred === 'function' ? res.abortDeferred : null;
      let ackPayload = res ?? { ok: true };
      if (ackPayload && typeof ackPayload === 'object' && ('startDeferred' in ackPayload || 'abortDeferred' in ackPayload)) {
        const { startDeferred: _sd, abortDeferred: _ad, ...rest } = ackPayload;
        ackPayload = rest;
      }
      const ack = await sendAck(ackPayload);
      if (ack.delivered === true) {
        if (startDeferred) {
          Promise.resolve().then(() => startDeferred()).catch(err => {
            log('warn', 'Deferred bridge action failed', { error: safeErrorMessage(err) });
          });
        }
      } else if (abortDeferred || startDeferred) {
        log('warn', 'Bridge ack not confirmed by renderer; aborting deferred action', {
          targetId: entry.targetId,
          requestId,
          uncertain: !ack.certainRejected,
        });
        try { abortDeferred?.({ uncertain: !ack.certainRejected }); } catch {}
      }
    } catch (err) {
      await sendAck({ ok: false, error: safeErrorMessage(err) });
    }
  };

  const pushFreshToEntry = async (entry) => {
    if (stopped || !entry || entry.client.closed || !entry.topDefaultContextId) return;
    const latestState = getStateSnapshot() || {};
    const cfg = latestState.config || getConfig();
    const diffKey = buildDiffKey({ ...latestState, config: cfg });
    const entryPayload = JSON.stringify({ ...latestState, config: cfg, bridgeNonce: entry.bridgeNonce });
    try {
      const evalRes = await evalInEntry(
        entry,
        `globalThis.${GLOBAL_KEY}?.applyState?.(${entryPayload})`,
        { returnByValue: true, timeoutMs: 2500 },
      );
      if (!evalRes?.exceptionDetails && evalRes?.result?.value !== undefined) {
        entry.appliedStateJson = diffKey;
      }
    } catch {}
  };

  const recordAttachFailure = (target, err) => {
    const now = clock.now();
    const prev = failedTargets.get(target.id);
    const failures = (prev && prev.wsUrl === target.webSocketDebuggerUrl ? prev.failures : 0) + 1;
    const backoffMs = BACKOFF_STEPS_MS[Math.min(failures - 1, BACKOFF_STEPS_MS.length - 1)];
    const quarantined = failures >= maxAttachFailures;
    const nextRetryAt = quarantined ? Number.POSITIVE_INFINITY : now + backoffMs;
    const msg = safeErrorMessage(err);
    failedTargets.set(target.id, {
      url: String(target.url || ''),
      wsUrl: String(target.webSocketDebuggerUrl || ''),
      failures,
      nextRetryAt,
      quarantined,
      lastError: msg,
    });
    if (failures === 1 || quarantined || (failures & (failures - 1)) === 0) {
      log('warn', quarantined ? 'Quarantined failing CDP target' : 'CDP target attach failed; backing off', {
        targetId: target.id,
        failures,
        backoffMs: quarantined ? 'quarantined' : backoffMs,
        error: msg,
      });
    }
  };

  return {
    get clientCount() { return clients.size; },
    getQuarantineStatus() {
      return [...failedTargets.entries()].map(([targetId, info]) => ({
        targetId,
        failures: info.failures,
        quarantined: info.quarantined,
        nextRetryAt: info.nextRetryAt,
        lastError: info.lastError,
      }));
    },
    async poll() {
      if (stopped) return;
      const port = readPort();
      if (!port) return;
      const ver = await verifyBrowser(port);
      if (!ver.ok) return;
      const listed = await fetchTargets(port, getLsHttpsPort(), getLsHttpPort());
      if (!listed.ok) return;

      const now = clock.now();
      const liveIds = new Set(listed.targets.map(t => t.id));
      for (const [id, entry] of clients.entries()) {
        if (!liveIds.has(id) || entry.client.closed) {
          try { entry.client.close(); } catch {}
          clients.delete(id);
        }
      }

      for (const target of listed.targets) {
        if (stopped) return;
        const existing = clients.get(target.id);
        if (existing && (existing.port !== port || existing.wsUrl !== target.webSocketDebuggerUrl)) {
          try { existing.client.close(); } catch {}
          clients.delete(target.id);
        }
        if (existing && !existing.client.closed) {
          existing.targetUrl = String(target.url || existing.targetUrl);
          continue;
        }
        const rej = rejectedTargets.get(target.id);
        if (rej && rej.wsUrl === target.webSocketDebuggerUrl && now < rej.expiresAt) continue;

        const fail = failedTargets.get(target.id);
        if (fail && fail.wsUrl === target.webSocketDebuggerUrl && (fail.quarantined || now < fail.nextRetryAt)) {
          continue;
        }
        try {
          const attached = await attachHubTarget({
            target,
            port,
            cdpConnect,
            buildBundle,
            getConfig,
            getStateSnapshot,
            onBinding: handleBinding,
            onContextReady: pushFreshToEntry,
            onClientClose: (id, closedClient) => {
              if (clients.get(id)?.client === closedClient) clients.delete(id);
            },
            onRejected: t => rejectedTargets.set(t.id, {
              url: String(t.url || ''),
              wsUrl: String(t.webSocketDebuggerUrl || ''),
              expiresAt: clock.now() + 30_000,
            }),
            clock,
            isStopped: () => stopped,
            log,
          });
          if (attached) {
            clients.set(target.id, attached);
            failedTargets.delete(target.id);
            rejectedTargets.delete(target.id);
          }
        } catch (err) {
          if (!String(err?.message || '').includes('not an active Antigravity Hub page')) {
            recordAttachFailure(target, err);
          }
        }
      }
    },
    async pushState(statePayload) {
      if (stopped || clients.size === 0) return;
      const cfg = statePayload?.config || getConfig();
      const diffKey = buildDiffKey(statePayload);
      const bundleMeta = getCachedBundleMeta(cfg);
      for (const [id, entry] of clients.entries()) {
        if (stopped || entry.client.closed || !entry.topDefaultContextId) continue;
        const entryPayload = JSON.stringify({ ...statePayload, bridgeNonce: entry.bridgeNonce });
        try {
          if (entry.appliedBuildHash !== bundleMeta.buildHash) {
            const full = buildBundle({
              config: { ...(cfg || {}), focusPrompt: '' },
              bridgeNonce: entry.bridgeNonce,
              stateSnapshot: { sessions: {}, outbox: [] },
              meta: {},
            });
            if (entry.newDocScriptId) {
              await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId }).catch(() => {});
            }
            const reg = await entry.client.send('Page.addScriptToEvaluateOnNewDocument', { source: full.code });
            entry.newDocScriptId = reg?.identifier || '';
            await evalInEntry(entry, full.code, { timeoutMs: 5000 });
            const applyRes = await evalInEntry(
              entry,
              `globalThis.${GLOBAL_KEY}?.applyState?.(${entryPayload})`,
              { returnByValue: true, timeoutMs: 2500 },
            );
            entry.appliedBuildHash = full.buildHash;
            entry.appliedStateJson = (!applyRes?.exceptionDetails && applyRes?.result?.value !== undefined)
              ? diffKey
              : '';
          } else if (entry.appliedStateJson !== diffKey) {
            const applyRes = await evalInEntry(
              entry,
              `globalThis.${GLOBAL_KEY}?.applyState?.(${entryPayload})`,
              { returnByValue: true, timeoutMs: 2500 },
            );
            if (!applyRes?.exceptionDetails && applyRes?.result?.value !== undefined) {
              entry.appliedStateJson = diffKey;
            }
          }
        } catch (err) {
          log('warn', 'Failed pushing state to CDP target', { targetId: id, error: safeErrorMessage(err) });
          try { entry.client.close(); } catch {}
          clients.delete(id);
        }
      }
    },
    getActiveCascadeId() {
      for (const entry of clients.values()) {
        if (entry.client.closed) continue;
        const cid = extractTargetCascadeId(entry.targetUrl);
        if (cid) return cid;
      }
      return '';
    },
    async getTabOverrides(cascadeId) {
      const candidates = [...clients.values()].filter(e => !e.client.closed);
      const matched = candidates.find(e => extractTargetCascadeId(e.targetUrl) === cascadeId);
      if (!matched) return null;
      try {
        const res = await evalInEntry(
          matched,
          `globalThis.${GLOBAL_KEY}?.getTabOverrides?.(${JSON.stringify(cascadeId)}) ?? null`,
          { returnByValue: true, timeoutMs: 1500 },
        );
        return res?.result?.value || null;
      } catch {
        return null;
      }
    },
    async execFallback(cascadeId, cmd) {
      const candidates = [...clients.values()].filter(e => !e.client.closed);
      const matched = candidates.find(e => extractTargetCascadeId(e.targetUrl) === cascadeId);
      if (!matched) {
        return { ok: false, reason: candidates.length ? 'target-not-viewing-cascade' : 'no-attached-hub-target' };
      }
      try {
        const res = await evalInEntry(
          matched,
          `globalThis.${GLOBAL_KEY}?.execFallback?.(${JSON.stringify(cmd)})`,
          { returnByValue: true, awaitPromise: true, timeoutMs: 8000 },
        );
        if (res?.exceptionDetails) {
          return { ok: false, reason: res.exceptionDetails.text || 'exec-fallback-exception' };
        }
        return res?.result?.value || { ok: false, reason: 'empty-fallback-result' };
      } catch (err) {
        const msg = String(err?.message || '');
        const isTimeout = err?.code === 'ETIMEDOUT' || /timeout/i.test(msg);
        return {
          ok: false,
          isAmbiguous: true,
          reason: isTimeout ? 'exec-fallback-timeout' : 'cdp-response-lost',
        };
      }
    },
    async stop({ disposeRenderers = false } = {}) {
      if (stopped) return;
      stopped = true;
      for (const entry of clients.values()) {
        if (disposeRenderers && !entry.client.closed) {
          try {
            if (entry.newDocScriptId) {
              await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId }, 1500);
            }
            await evalInEntry(entry, `globalThis.${GLOBAL_KEY}?.dispose?.({ restoreDraft: true })`, { timeoutMs: 1500 });
          } catch {}
        }
        try { entry.client.close(); } catch {}
      }
      clients.clear();
      failedTargets.clear();
      rejectedTargets.clear();
    },
  };
}

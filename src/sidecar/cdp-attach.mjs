import { randomBytes } from 'node:crypto';
import { BRIDGE_BINDING, GLOBAL_KEY } from '../shared/constants.mjs';
import { isLoopbackUrl, safeErrorMessage } from '../shared/util.mjs';

export function buildDiffKey(statePayload) {
  const sessions = statePayload?.sessions;
  const strippedSessions = {};
  if (sessions && typeof sessions === 'object') {
    for (const [cid, view] of Object.entries(sessions)) {
      if (!view || typeof view !== 'object') continue;
      const { updatedAt: _u, graceRemainingMs: _g, ...rest } = view;
      strippedSessions[cid] = rest;
    }
  }
  return JSON.stringify({
    config: statePayload?.config || null,
    sessions: strippedSessions,
    outbox: statePayload?.outbox || [],
    recentOutcomes: statePayload?.recentOutcomes || [],
  });
}

export function extractTargetCascadeId(targetUrl) {
  try {
    const pathname = new URL(String(targetUrl || '')).pathname;
    const m = pathname.match(/^\/c\/([^/?#]+)\/?$/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

export const HUB_PROBE_EXPR = `(() => {
  try {
    if (window !== window.top) return false;
    const p = String(location.protocol || '').toLowerCase();
    const h = String(location.hostname || '').toLowerCase();
    if ((p !== 'http:' && p !== 'https:') || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(h)) return false;
    return Boolean(
      document.querySelector('.surface-composer-card,[data-testid="agent-input-box"]') ||
      globalThis.__agyNativeAdapter ||
      /antigravity/i.test(String(document.title || ''))
    );
  } catch { return false; }
})()`;

export function evalInEntry(entry, expression, { returnByValue = false, awaitPromise = false, timeoutMs = 3000 } = {}) {
  const params = {
    expression,
    ...(returnByValue ? { returnByValue: true } : {}),
    ...(awaitPromise ? { awaitPromise: true } : {}),
    ...(entry.topDefaultContextId ? { contextId: entry.topDefaultContextId } : {}),
  };
  return entry.client.send('Runtime.evaluate', params, timeoutMs);
}

export async function attachHubTarget({
  target,
  port,
  cdpConnect,
  buildBundle,
  getConfig,
  getStateSnapshot,
  onBinding,
  onContextReady = null,
  onClientClose,
  onRejected,
  clock,
  isStopped,
  log,
}) {
  const bridgeNonce = randomBytes(16).toString('hex');
  let entry = null;
  const client = await cdpConnect(target.webSocketDebuggerUrl, {
    expectedPort: port,
    onClose() {
      if (entry) onClientClose(target.id, entry.client);
    },
    onEvent(method, params) {
      if (!entry) return;
      if (method === 'Runtime.executionContextCreated') {
        const ctx = params?.context;
        if (
          ctx && ctx.auxData?.isDefault === true &&
          (!ctx.auxData?.type || ctx.auxData.type === 'default') &&
          Boolean(entry.topFrameId) && ctx.auxData?.frameId === entry.topFrameId &&
          (!ctx.origin || isLoopbackUrl(ctx.origin))
        ) {
          entry.topDefaultContextId = ctx.id;
          entry.supportsContextTracking = true;
          entry.appliedStateJson = '';
          if (entry.initialized) {
            Promise.resolve().then(() => onContextReady?.(entry)).catch(() => {});
          }
        }
        return;
      }
      if (method === 'Runtime.executionContextDestroyed') {
        if (params?.executionContextId === entry.topDefaultContextId) entry.topDefaultContextId = null;
        return;
      }
      if (method === 'Runtime.executionContextsCleared') {
        entry.topDefaultContextId = null;
        entry.appliedStateJson = '';
        return;
      }
      if (method === 'Page.frameNavigated') {
        if (params?.frame?.id && params.frame.id === entry.topFrameId) {
          if (!isLoopbackUrl(params.frame.url)) {
            try { client.close(); } catch {}
          } else {
            entry.appliedStateJson = '';
            if (typeof params.frame.url === 'string' && params.frame.url) {
              entry.targetUrl = params.frame.url;
            }
          }
        }
        return;
      }
      if (method === 'Runtime.bindingCalled' && params?.name === BRIDGE_BINDING) {
        void onBinding(entry, params);
      }
    },
  });

  entry = {
    targetId: target.id,
    targetUrl: String(target.url || ''),
    client,
    port,
    wsUrl: target.webSocketDebuggerUrl,
    bridgeNonce,
    newDocScriptId: '',
    appliedBuildHash: '',
    appliedStateJson: '',
    topFrameId: '',
    topDefaultContextId: null,
    supportsContextTracking: false,
    initialized: false,
    rateTimestamps: [],
  };

  try {
    const ft = await client.send('Page.getFrameTree', {}, 3000);
    const topFrame = ft?.frameTree?.frame;
    if (!topFrame || !String(topFrame.id || '').trim() || !isLoopbackUrl(topFrame.url)) {
      throw new Error('Refusing unverified or non-loopback top frame');
    }
    entry.topFrameId = String(topFrame.id).trim();
    await client.send('Page.enable', {}, 3000);
    await client.send('Runtime.enable', {}, 3000);
    if (!entry.topDefaultContextId) {
      await new Promise(res => clock.setTimeout(res, 25));
    }
    if (!entry.supportsContextTracking || !entry.topDefaultContextId) {
      throw new Error('Could not verify top-frame default execution context');
    }

    const hubProbe = await evalInEntry(entry, HUB_PROBE_EXPR, { returnByValue: true, timeoutMs: 3000 });
    if (hubProbe?.exceptionDetails || hubProbe?.result?.value !== true) {
      onRejected(target);
      throw new Error('Target is not an active Antigravity Hub page');
    }

    await client.send('Runtime.addBinding', { name: BRIDGE_BINDING }, 3000);

    const cfg = getConfig();
    const stateSnapshot = getStateSnapshot();
    const bundle = buildBundle({
      config: { ...(cfg || {}), focusPrompt: '' },
      bridgeNonce,
      stateSnapshot: { sessions: {}, outbox: [] },
      meta: {},
    });
    const chk = await evalInEntry(
      entry,
      `globalThis.${GLOBAL_KEY}?.buildHash === ${JSON.stringify(bundle.buildHash)}`,
      { returnByValue: true, timeoutMs: 3000 },
    );

    const reg = await client.send('Page.addScriptToEvaluateOnNewDocument', { source: bundle.code });
    entry.newDocScriptId = reg?.identifier || '';
    if (chk?.result?.value !== true) {
      const evalRes = await evalInEntry(entry, bundle.code, { timeoutMs: 5000 });
      if (evalRes?.exceptionDetails) {
        throw new Error(evalRes.exceptionDetails.text || 'Inject evaluation error');
      }
    }
    const applyRes = await evalInEntry(
      entry,
      `globalThis.${GLOBAL_KEY}?.applyState?.(${JSON.stringify({ ...stateSnapshot, config: cfg, bridgeNonce })})`,
      { returnByValue: true, timeoutMs: 3000 },
    );

    if (isStopped() || client.closed) {
      try { client.close(); } catch {}
      return null;
    }
    entry.initialized = true;
    entry.appliedBuildHash = bundle.buildHash;
    entry.appliedStateJson = (!applyRes?.exceptionDetails && applyRes?.result?.value !== undefined)
      ? JSON.stringify({ ...stateSnapshot, config: cfg })
      : '';
    log('info', 'Attached CDP bridge to Hub target', { targetId: target.id });
    return entry;
  } catch (err) {
    try { client.close(); } catch {}
    throw new Error(safeErrorMessage(err));
  }
}

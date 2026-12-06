import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  connectCdp,
  hasLoopbackProxyHazard,
  listHubTargets,
  readDevToolsPort,
  resolveDevToolsPortFile,
  verifyAntigravityBrowser,
} from '../../lib/cdp-client.mjs';
import {
  DEFAULT_CONFIG,
  ensureConfigFile,
  loadConfigSafe,
  resolveDataDir,
  writeConfigAtomic,
} from '../../lib/config.mjs';
import { acquireSingleInstanceLock } from '../../lib/lock.mjs';
import {
  RENDERER_VERSION,
  buildRendererScript,
  buildUnifiedProbeExpression,
} from '../../lib/renderer-script.mjs';

const POLL_MS = 3_000;
const REJECTED_TARGET_TTL_MS = 30_000;
const BRIDGE_BINDING = '__ptModAutoCompactBridge';
const MAX_LOG_BYTES = 256 * 1024;
const DEFAULT_MANIFEST_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../plugin.json');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function createLogger(dataDir) {
  let logPath = '';
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    logPath = join(dataDir, 'auto-compact.log');
  } catch {}

  return function log(level, msg, extra = null) {
    if (!logPath) return;
    try {
      if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) {
        const bak = logPath + '.1';
        try { rmSync(bak, { force: true }); } catch {}
        try { renameSync(logPath, bak); } catch {}
      }
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        level,
        msg: String(msg || ''),
        ...(extra ? { extra } : {}),
      });
      appendFileSync(logPath, line + '\n', { mode: 0o600 });
    } catch {}
  };
}

export function computeEngineHash(version = RENDERER_VERSION, scriptBody = null) {
  const body = typeof scriptBody === 'string'
    ? scriptBody
    : buildRendererScript(DEFAULT_CONFIG, { buildHash: '__hash_probe__' });
  return createHash('sha256')
    .update(String(version) + '\n' + body)
    .digest('hex')
    .slice(0, 16);
}

function redactConfigForProbe(cfg, verbose) {
  if (!cfg || typeof cfg !== 'object') return null;
  if (verbose) return { ...cfg };
  return {
    mode: cfg.mode,
    percentThreshold: cfg.percentThreshold,
    tokenThreshold: cfg.tokenThreshold,
    autoResend: cfg.autoResend,
    focusPreset: cfg.focusPreset,
    persistDraftBackup: cfg.persistDraftBackup,
  };
}

function redactState(state, verbose) {
  if (!state || typeof state !== 'object' || verbose) return state;
  const safePathname = state.pathname
    ? String(state.pathname).split('?')[0].replace(/^\/c\/[^/?]+/, '/c/[redacted]')
    : '';
  const safeHealth = state.health && typeof state.health === 'object'
    ? {
      hasCard: Boolean(state.health.hasCard),
      hasEditor: Boolean(state.health.hasEditor),
      hasBox: Boolean(state.health.hasBox),
      hasLexical: Boolean(state.health.hasLexical),
      hasBeautifulMention: Boolean(state.health.hasBeautifulMention),
      hasContextScopeMention: Boolean(state.health.hasContextScopeMention),
      usageSource: String(state.health.usageSource || 'none'),
      canSubmit: Boolean(state.health.canSubmit),
      warning: String(state.health.warning || ''),
    }
    : null;
  const safeUsage = state.usage && typeof state.usage === 'object'
    ? {
      usedPercent: Number.isFinite(state.usage.usedPercent) ? state.usage.usedPercent : null,
      usedTokens: Number.isFinite(state.usage.usedTokens) ? state.usage.usedTokens : null,
      maxTokens: Number.isFinite(state.usage.maxTokens) ? state.usage.maxTokens : null,
      compactedPending: Boolean(state.usage.compactedPending),
      source: String(state.usage.source || 'none'),
    }
    : null;
  const safeActiveJob = state.activeJob && typeof state.activeJob === 'object'
    ? {
      id: String(state.activeJob.id || ''),
      cascadeId: '[redacted]',
      phase: String(state.activeJob.phase || ''),
      cancelled: Boolean(state.activeJob.cancelled),
    }
    : null;
  const safeConvState = state.convState && typeof state.convState === 'object'
    ? {
      userPaused: Boolean(state.convState.userPaused),
      bypassOnce: Boolean(state.convState.bypassOnce),
      circuitOpen: Boolean(state.convState.circuitOpen),
      compactionsCount: Number(state.convState.compactionsCount || 0),
      hasLastCompaction: Boolean(state.convState.lastCompaction),
      redacted: true,
    }
    : null;
  return {
    installed: Boolean(state.installed),
    version: state.version ?? null,
    ...(state.buildHash ? { buildHash: String(state.buildHash) } : {}),
    ...(state.pluginId ? { pluginId: String(state.pluginId) } : {}),
    ...(state.config ? { config: redactConfigForProbe(state.config, false) } : {}),
    pathname: safePathname,
    cascadeId: state.cascadeId ? '[redacted]' : '',
    health: safeHealth,
    ...(state.busyState ? { busyState: String(state.busyState) } : {}),
    usage: safeUsage,
    ...(state.installed ? { activeJob: safeActiveJob, convState: safeConvState } : {}),
  };
}

export async function runProbe({ verbose = false, dataDir = resolveDataDir(), env = process.env } = {}) {
  // Strictly read-only: NEVER write config.json or lockfiles during --probe.
  const cfgState = loadConfigSafe(dataDir, null);
  const proxyHazard = hasLoopbackProxyHazard(env);
  const portFile = resolveDevToolsPortFile({ env });
  const port = readDevToolsPort(portFile);
  if (!port) {
    return {
      ok: false,
      installed: false,
      compatible: false,
      reason: 'no-devtools-port',
      portFile: verbose ? portFile : 'DevToolsActivePort',
      configOk: cfgState.ok,
      ...(cfgState.error ? { configError: cfgState.error } : {}),
      proxyHazard,
    };
  }

  const ver = await verifyAntigravityBrowser(port);
  if (!ver.ok) {
    return {
      ok: false,
      installed: false,
      compatible: false,
      reason: 'browser-verify-failed:' + ver.reason,
      port,
      configOk: cfgState.ok,
      proxyHazard,
    };
  }

  const listed = await listHubTargets(port);
  if (!listed.ok) {
    return {
      ok: false,
      installed: false,
      compatible: false,
      reason: 'list-targets-failed:' + listed.error,
      port,
      configOk: cfgState.ok,
      proxyHazard,
    };
  }
  if (!listed.targets.length) {
    return {
      ok: false,
      installed: false,
      compatible: false,
      reason: 'no-hub-target',
      port,
      configOk: cfgState.ok,
      proxyHazard,
    };
  }

  const probes = [];
  let anyCompatible = false;
  let anyInstalledAndHealthy = false;
  for (const target of listed.targets) {
    let client = null;
    try {
      client = await connectCdp(target.webSocketDebuggerUrl, { expectedPort: port });
      const evalRes = await client.send('Runtime.evaluate', {
        expression: buildUnifiedProbeExpression(),
        returnByValue: true,
      }, 5000);
      if (evalRes?.exceptionDetails) {
        probes.push({ targetId: target.id, ok: false, installed: false, compatible: false, error: evalRes.exceptionDetails.text || 'eval-error' });
        continue;
      }
      const val = evalRes?.result?.value;
      if (!val || typeof val !== 'object') {
        probes.push({ targetId: target.id, ok: false, installed: false, compatible: false, error: 'empty-probe-state' });
        continue;
      }
      const compatible = Boolean(val.health?.hasCard && val.health?.hasEditor && val.health?.hasBox);
      const installed = Boolean(val.installed);
      const healthy = installed && compatible;
      if (compatible) anyCompatible = true;
      if (healthy) anyInstalledAndHealthy = true;
      probes.push({
        targetId: target.id,
        ok: healthy,
        installed,
        compatible,
        ...(verbose ? { title: target.title, url: target.url } : {}),
        state: redactState(val, verbose),
      });
    } catch (err) {
      probes.push({ targetId: target.id, ok: false, installed: false, compatible: false, error: String(err?.message || err) });
    } finally {
      try { client?.close(); } catch {}
    }
  }

  return {
    ok: anyInstalledAndHealthy,
    installed: anyInstalledAndHealthy,
    compatible: anyCompatible,
    port,
    browser: ver.browser,
    configOk: cfgState.ok,
    ...(cfgState.error ? { configError: cfgState.error } : {}),
    proxyHazard,
    config: redactConfigForProbe(cfgState.config, verbose),
    targets: probes,
  };
}

export async function runDisposeAll({ env = process.env, purgeBackups = false } = {}) {
  const portFile = resolveDevToolsPortFile({ env });
  const port = readDevToolsPort(portFile);
  if (!port) return { ok: true, disposed: 0, failed: 0, reason: 'no-devtools-port' };
  const ver = await verifyAntigravityBrowser(port);
  if (!ver.ok) return { ok: false, disposed: 0, failed: 0, reason: ver.reason };
  const listed = await listHubTargets(port);
  if (!listed.ok) return { ok: false, disposed: 0, failed: 0, reason: listed.error };

  let disposed = 0;
  let failed = 0;
  const errors = [];
  const disposeOpts = JSON.stringify({ restoreDraft: true, purgeBackups: Boolean(purgeBackups) });
  for (const target of listed.targets) {
    let client = null;
    try {
      client = await connectCdp(target.webSocketDebuggerUrl, { expectedPort: port });
      const res = await client.send('Runtime.evaluate', {
        expression: `(() => {
          const inst = globalThis.__ptModAutoCompact;
          if (!inst || typeof inst.dispose !== 'function') return { ok: true, noop: true };
          const out = inst.dispose(${disposeOpts});
          return out && typeof out === 'object' ? out : { ok: true };
        })()`,
        returnByValue: true,
      }, 3000);
      if (res?.exceptionDetails) {
        failed += 1;
        errors.push({ targetId: target.id, error: res.exceptionDetails.text || 'dispose-eval-error' });
      } else if (res?.result?.value?.ok === true) {
        if (!res.result.value.noop) disposed += 1;
      } else {
        failed += 1;
        errors.push({ targetId: target.id, error: 'dispose-unconfirmed' });
      }
    } catch (err) {
      failed += 1;
      errors.push({ targetId: target.id, error: String(err?.message || err) });
    } finally {
      try { client?.close(); } catch {}
    }
  }
  return {
    ok: failed === 0,
    disposed,
    failed,
    ...(errors.length ? { errors } : {}),
    ...(failed > 0 ? { reason: 'partial-dispose-failure' } : {}),
  };
}

export function createSidecarController({
  dataDir = resolveDataDir(),
  env = process.env,
  pollMs = POLL_MS,
  installManifestPath = DEFAULT_MANIFEST_PATH,
  readPort = () => readDevToolsPort(resolveDevToolsPortFile({ env })),
  verifyBrowser = port => verifyAntigravityBrowser(port),
  fetchTargets = port => listHubTargets(port),
  cdpConnect = (wsUrl, opts) => connectCdp(wsUrl, opts),
  acquireLock = () => acquireSingleInstanceLock(dataDir),
  now = Date.now,
  onLifecycleExit = null,
} = {}) {
  const log = createLogger(dataDir);
  if (hasLoopbackProxyHazard(env)) {
    log('warn', 'Loopback proxy environment variables detected (WebSocket may obey proxy unless NODE_USE_ENV_PROXY=0)');
  }
  const lock = acquireLock();
  if (!lock.acquired) {
    log('info', 'Sidecar lock already held; exiting cleanly', { ownerPid: lock.ownerPid, reason: lock.reason });
    return { acquired: false, ownerPid: lock.ownerPid, reason: lock.reason };
  }

  let initial = ensureConfigFile(dataDir);
  let lastGoodConfig = initial.config;
  let lastMtimeMs = initial.mtimeMs;
  let desiredRev = 1;
  const engineHash = computeEngineHash(RENDERER_VERSION);
  let scriptSource = buildRendererScript(lastGoodConfig, { buildHash: engineHash });

  const clients = new Map(); // targetId -> { client, port, wsUrl, newDocScriptId, appliedConfigJson, appliedRev, topFrameId, topDefaultContextId, supportsContextTracking, syncChain }
  const rejectedTargets = new Map(); // targetId -> { url, wsUrl, expiresAt }
  let stopped = false;
  let polling = false;
  let activeTickPromise = null;
  const activeBridgeOps = new Set();
  let timer = null;
  let consecutiveTouchFailures = 0;

  const evalInEntry = async (entry, expression, { returnByValue = false, timeoutMs = 3000 } = {}) => {
    const params = {
      expression,
      ...(returnByValue ? { returnByValue: true } : {}),
      ...(entry.topDefaultContextId ? { contextId: entry.topDefaultContextId } : {}),
    };
    return entry.client.send('Runtime.evaluate', params, timeoutMs);
  };

  const pushConfigToClient = async (entry, cfg, rev) => {
    const cfgJson = JSON.stringify(cfg);
    if (entry.appliedConfigJson === cfgJson && entry.appliedRev === rev) return;
    const res = await evalInEntry(entry, `globalThis.__ptModAutoCompact?.setConfig?.(${cfgJson})`, {
      returnByValue: true,
      timeoutMs: 3000,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'setConfig evaluation failed');
    }
    entry.appliedConfigJson = cfgJson;
    entry.appliedRev = rev;
  };

  const syncEntryDocumentScriptAndConfig = (entry, cfg, source, rev) => {
    const run = async () => {
      if (stopped || entry.client.closed) return;
      if (entry.appliedRev > rev) return;
      const cfgJson = JSON.stringify(cfg);
      if (entry.appliedRev === rev && entry.appliedConfigJson === cfgJson) return;
      if (entry.newDocScriptId) {
        try {
          await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId });
          entry.newDocScriptId = '';
        } catch (err) {
          const msg = String(err?.message || err || '');
          if (/not found|unknown|no script/i.test(msg)) {
            entry.newDocScriptId = '';
          } else {
            throw err;
          }
        }
      }
      const reg = await entry.client.send('Page.addScriptToEvaluateOnNewDocument', { source });
      if (reg?.identifier) entry.newDocScriptId = reg.identifier;
      await pushConfigToClient(entry, cfg, rev);
    };
    const prev = entry.syncChain || Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    entry.syncChain = next;
    return next;
  };

  const handleBridgePayload = (entry, params) => {
    if (stopped) return;
    // Enforce verified top-frame default execution context when context tracking is active.
    if (!entry.supportsContextTracking || !entry.topDefaultContextId || params?.executionContextId !== entry.topDefaultContextId) {
      log('warn', 'Rejected UI bridge message from unverified execution context', {
        executionContextId: params?.executionContextId ?? null,
        expectedContextId: entry.topDefaultContextId ?? null,
      });
      return;
    }

    const op = (async () => {
      let requestId = '';
      try {
        const msg = JSON.parse(String(params?.payload || '{}'));
        requestId = typeof msg?.requestId === 'string' ? msg.requestId : '';
        if (msg?.type === 'saveConfig' && msg.config) {
          const saved = writeConfigAtomic(dataDir, msg.config);
          lastGoodConfig = saved.config;
          lastMtimeMs = saved.mtimeMs;
          desiredRev += 1;
          const rev = desiredRev;
          const nextSource = buildRendererScript(lastGoodConfig, { buildHash: engineHash });
          scriptSource = nextSource;

          try {
            await evalInEntry(
              entry,
              `globalThis.__ptModAutoCompact?.onBridgeSaveResult?.(${JSON.stringify(requestId)}, true, "")`,
              { timeoutMs: 2500 },
            );
          } catch {}

          for (const targetEntry of clients.values()) {
            if (stopped || targetEntry.client.closed) continue;
            try {
              await syncEntryDocumentScriptAndConfig(targetEntry, lastGoodConfig, nextSource, rev);
            } catch (err) {
              log('warn', 'Failed propagating saved config to target', { error: String(err?.message || err) });
            }
          }
          log('info', 'Updated config via UI bridge', { mode: lastGoodConfig.mode });
        }
      } catch (err) {
        log('warn', 'Failed handling UI bridge message', { error: String(err?.message || err) });
        if (requestId && !entry.client.closed) {
          try {
            await evalInEntry(
              entry,
              `globalThis.__ptModAutoCompact?.onBridgeSaveResult?.(${JSON.stringify(requestId)}, false, ${JSON.stringify(String(err?.code || err?.message || 'save-failed'))})`,
              { timeoutMs: 2500 },
            );
          } catch {}
        }
      }
    })();
    activeBridgeOps.add(op);
    void op.finally(() => activeBridgeOps.delete(op));
  };

  const attachTarget = async (target, port) => {
    let entry = null;
    const client = await cdpConnect(target.webSocketDebuggerUrl, {
      expectedPort: port,
      onClose() {
        if (!entry) return;
        const cur = clients.get(target.id);
        if (cur?.client === client) clients.delete(target.id);
      },
      onEvent(method, params) {
        if (!entry) return;
        if (method === 'Runtime.executionContextCreated') {
          const ctx = params?.context;
          if (
            ctx &&
            ctx.auxData?.isDefault === true &&
            (!ctx.auxData?.type || ctx.auxData.type === 'default') &&
            Boolean(entry.topFrameId) &&
            ctx.auxData?.frameId === entry.topFrameId &&
            (!ctx.origin || isLoopbackHttpUrl(ctx.origin))
          ) {
            entry.topDefaultContextId = ctx.id;
            entry.supportsContextTracking = true;
          }
          return;
        }
        if (method === 'Runtime.executionContextDestroyed') {
          if (params?.executionContextId === entry.topDefaultContextId) {
            entry.topDefaultContextId = null;
          }
          return;
        }
        if (method === 'Runtime.executionContextsCleared') {
          entry.topDefaultContextId = null;
          return;
        }
        if (method === 'Page.frameNavigated') {
          if (params?.frame?.id && params.frame.id === entry.topFrameId && !isLoopbackHttpUrl(params.frame.url)) {
            try { client.close(); } catch {}
          }
          return;
        }
        if (method === 'Runtime.bindingCalled' && params?.name === BRIDGE_BINDING) {
          handleBridgePayload(entry, params);
        }
      },
    });

    entry = {
      client,
      port,
      wsUrl: target.webSocketDebuggerUrl,
      newDocScriptId: '',
      appliedConfigJson: '',
      appliedRev: 0,
      topFrameId: '',
      topDefaultContextId: null,
      supportsContextTracking: false,
      syncChain: Promise.resolve(),
    };

    try {
      const ft = await client.send('Page.getFrameTree', {}, 3000);
      const topFrame = ft?.frameTree?.frame;
      if (!topFrame || !String(topFrame.id || '').trim() || !isLoopbackHttpUrl(topFrame.url)) {
        throw new Error('Refusing unverified or non-loopback top frame');
      }
      entry.topFrameId = String(topFrame.id).trim();
      await client.send('Page.enable', {}, 3000);
      await client.send('Runtime.enable', {}, 3000);

      if (!entry.topDefaultContextId) {
        // Allow one short micro-yield for initial executionContextCreated notifications if queued.
        await new Promise(res => setTimeout(res, 25));
      }
      if (!entry.supportsContextTracking || !entry.topDefaultContextId) {
        throw new Error('Could not verify top-frame default execution context');
      }

      // Live Hub verification before adding bridge bindings or persistent document scripts.
      const hubProbe = await evalInEntry(
        entry,
        `(() => {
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
          } catch {
            return false;
          }
        })()`,
        { returnByValue: true, timeoutMs: 3000 },
      );
      if (hubProbe?.exceptionDetails || hubProbe?.result?.value !== true) {
        rejectedTargets.set(target.id, {
          url: String(target.url || ''),
          wsUrl: String(target.webSocketDebuggerUrl || ''),
          expiresAt: now() + REJECTED_TARGET_TTL_MS,
        });
        throw new Error('Target is not an active Antigravity Hub page');
      }

      if (stopped || client.closed) {
        try { client.close(); } catch {}
        return;
      }

      await client.send('Runtime.addBinding', { name: BRIDGE_BINDING }, 3000);

      const chk = await evalInEntry(
        entry,
        `globalThis.__ptModAutoCompact?.buildHash === ${JSON.stringify(engineHash)}`,
        { returnByValue: true, timeoutMs: 3000 },
      );

      const rev = desiredRev;
      const cfg = lastGoodConfig;
      const source = scriptSource;

      if (chk?.result?.value === true) {
        await pushConfigToClient(entry, cfg, rev);
        const reg = await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
        entry.newDocScriptId = reg?.identifier || '';
        if (stopped || client.closed) {
          try { client.close(); } catch {}
          return;
        }
        clients.set(target.id, entry);
        rejectedTargets.delete(target.id);
        return;
      }

      const reg = await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
      entry.newDocScriptId = reg?.identifier || '';
      const evalRes = await evalInEntry(entry, source, { timeoutMs: 5000 });
      if (evalRes?.exceptionDetails) {
        throw new Error(evalRes.exceptionDetails.text || 'Inject evaluation error');
      }
      entry.appliedConfigJson = JSON.stringify(cfg);
      entry.appliedRev = rev;
      if (stopped || client.closed) {
        try { client.close(); } catch {}
        return;
      }
      clients.set(target.id, entry);
      rejectedTargets.delete(target.id);
      log('info', 'Attached auto-compact script to Hub target', { targetId: target.id });
    } catch (err) {
      try { client.close(); } catch {}
      throw err;
    }
  };

  const refreshConfigIfChanged = () => {
    const cfgPath = join(dataDir, 'config.json');
    if (!existsSync(cfgPath)) return false;
    let mtimeMs = lastMtimeMs;
    try { mtimeMs = statSync(cfgPath).mtimeMs; } catch {}
    if (mtimeMs === lastMtimeMs) return false;
    lastMtimeMs = mtimeMs;
    const loaded = loadConfigSafe(dataDir, lastGoodConfig);
    if (!loaded.ok) {
      log('warn', 'Malformed config.json; keeping last good config', { error: loaded.error });
      return false;
    }
    const prevJson = JSON.stringify(lastGoodConfig);
    const nextJson = JSON.stringify(loaded.config);
    if (prevJson === nextJson) return false;
    lastGoodConfig = loaded.config;
    desiredRev += 1;
    scriptSource = buildRendererScript(lastGoodConfig, { buildHash: engineHash });
    return true;
  };

  async function tick() {
    if (stopped || polling) return activeTickPromise;
    polling = true;
    const run = (async () => {
      try {
        if (installManifestPath && !existsSync(installManifestPath)) {
          log('info', 'Plugin manifest removed; disposing renderers and stopping sidecar');
          await stop({ disposeRenderers: true, awaitInFlight: false });
          onLifecycleExit?.('uninstalled');
          return;
        }

        if (!lock.touch()) {
          if (lock.lost) {
            log('warn', 'Lost single-instance lock ownership; stopping sidecar');
            await stop({ disposeRenderers: false, awaitInFlight: false });
            onLifecycleExit?.('lock-lost');
            return;
          }
          consecutiveTouchFailures += 1;
          if (consecutiveTouchFailures >= 3) {
            log('warn', 'Repeated single-instance lock touch failures; stopping sidecar', {
              consecutiveTouchFailures,
            });
            await stop({ disposeRenderers: false, awaitInFlight: false });
            onLifecycleExit?.('lock-touch-failed');
            return;
          }
        } else {
          consecutiveTouchFailures = 0;
        }

        refreshConfigIfChanged();
        const port = readPort();
        if (!port) return;
        const ver = await verifyBrowser(port);
        if (!ver.ok) return;
        const listed = await fetchTargets(port);
        // Treat fetch failure as transient unknown state — do NOT drop existing clients.
        if (!listed.ok) {
          log('warn', 'Transient failure listing CDP targets', { error: listed.error });
          return;
        }

        const liveIds = new Set(listed.targets.map(t => t.id));
        for (const [id, entry] of clients.entries()) {
          if (!liveIds.has(id) || entry.client.closed) {
            try { entry.client.close(); } catch {}
            clients.delete(id);
          }
        }
        for (const id of rejectedTargets.keys()) {
          if (!liveIds.has(id)) rejectedTargets.delete(id);
        }

        for (const target of listed.targets) {
          if (stopped) return;
          const existing = clients.get(target.id);
          // Key by targetId and wsUrl/port ONLY — ignore route URL changes (/c/<id>).
          if (existing && (existing.port !== port || existing.wsUrl !== target.webSocketDebuggerUrl)) {
            try { existing.client.close(); } catch {}
            clients.delete(target.id);
          }
          const entry = clients.get(target.id);
          if (!entry) {
            const rej = rejectedTargets.get(target.id);
            if (rej) {
              if (
                rej.url === String(target.url || '') &&
                rej.wsUrl === String(target.webSocketDebuggerUrl || '') &&
                now() < rej.expiresAt
              ) {
                continue;
              }
              rejectedTargets.delete(target.id);
            }
            await attachTarget(target, port).catch(err => {
              if (!String(err?.message || '').includes('not an active Antigravity Hub page')) {
                log('warn', 'Failed attaching target', { targetId: target.id, error: String(err?.message || err) });
              }
            });
            continue;
          }
          try {
            const targetRev = desiredRev;
            const targetCfg = lastGoodConfig;
            const targetSource = scriptSource;
            const targetCfgJson = JSON.stringify(targetCfg);
            if (entry.appliedRev !== targetRev || entry.appliedConfigJson !== targetCfgJson) {
              await syncEntryDocumentScriptAndConfig(entry, targetCfg, targetSource, targetRev);
            } else {
              const chk = await evalInEntry(
                entry,
                `globalThis.__ptModAutoCompact?.buildHash === ${JSON.stringify(engineHash)}`,
                { returnByValue: true, timeoutMs: 3000 },
              );
              if (chk?.result?.value !== true) {
                const evalRes = await evalInEntry(entry, targetSource, { timeoutMs: 5000 });
                if (evalRes?.exceptionDetails) {
                  throw new Error(evalRes.exceptionDetails.text || 'Re-inject evaluation error');
                }
                entry.appliedConfigJson = targetCfgJson;
                entry.appliedRev = targetRev;
              }
            }
          } catch (err) {
            log('warn', 'Error maintaining target connection', { targetId: target.id, error: String(err?.message || err) });
            try { entry.client.close(); } catch {}
            clients.delete(target.id);
          }
        }
      } catch (err) {
        log('error', 'Unhandled error in sidecar tick', { error: String(err?.message || err) });
      } finally {
        polling = false;
        activeTickPromise = null;
      }
    })();
    activeTickPromise = run;
    return run;
  }

  async function stop({ disposeRenderers = true, awaitInFlight = true } = {}) {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (awaitInFlight) {
      if (activeTickPromise) {
        try { await activeTickPromise; } catch {}
      }
      if (activeBridgeOps.size > 0) {
        try { await Promise.allSettled([...activeBridgeOps]); } catch {}
      }
    }
    for (const entry of clients.values()) {
      if (disposeRenderers && !entry.client.closed) {
        try {
          if (entry.newDocScriptId) {
            await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId }, 1500);
          }
          await evalInEntry(entry, 'globalThis.__ptModAutoCompact?.dispose?.({ restoreDraft: true })', { timeoutMs: 1500 });
        } catch {}
      }
      try { entry.client.close(); } catch {}
    }
    clients.clear();
    rejectedTargets.clear();
    lock.release();
  }

  return {
    acquired: true,
    engineHash,
    tick,
    stop,
    get clientCount() { return clients.size; },
    start() {
      if (timer || stopped) return;
      void tick();
      timer = setInterval(() => { void tick(); }, pollMs);
    },
  };
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain && !process.env.NODE_TEST_CONTEXT) {
  if (process.argv.includes('--probe')) {
    const verbose = process.argv.includes('--verbose');
    const res = await runProbe({ verbose });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (process.argv.includes('--dispose-all')) {
    const purgeBackups = process.argv.includes('--purge-backups');
    const res = await runDisposeAll({ purgeBackups });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else {
    const ctrl = createSidecarController({
      onLifecycleExit() {
        process.exit(0);
      },
    });
    if (!ctrl.acquired) {
      process.exit(0);
    }
    const onSig = () => {
      void ctrl.stop({ disposeRenderers: true }).finally(() => process.exit(0));
    };
    process.on('SIGTERM', onSig);
    process.on('SIGINT', onSig);
    process.on('unhandledRejection', err => {
      const log = createLogger(resolveDataDir());
      log('error', 'unhandledRejection', { error: String(err?.stack || err) });
    });
    ctrl.start();
  }
}

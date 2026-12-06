import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  connectCdp,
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
const BRIDGE_BINDING = '__ptModAutoCompactBridge';
const MAX_LOG_BYTES = 256 * 1024;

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

export function computeEngineHash(version = RENDERER_VERSION) {
  return createHash('sha256').update(String(version)).digest('hex').slice(0, 16);
}

function redactState(state, verbose) {
  if (!state || verbose) return state;
  const copy = { ...state };
  if (copy.pathname) copy.pathname = String(copy.pathname).replace(/^\/c\/[^/?]+/, '/c/[redacted]');
  if (copy.cascadeId) copy.cascadeId = '[redacted]';
  if (copy.convState) copy.convState = { ...copy.convState, redacted: true };
  if (copy.activeJob) copy.activeJob = { ...copy.activeJob, cascadeId: '[redacted]' };
  return copy;
}

export async function runProbe({ verbose = false, dataDir = resolveDataDir(), env = process.env } = {}) {
  // Strictly read-only: NEVER write config.json or lockfiles during --probe.
  const cfgState = loadConfigSafe(dataDir, DEFAULT_CONFIG);
  const portFile = resolveDevToolsPortFile({ env });
  const port = readDevToolsPort(portFile);
  if (!port) {
    return { ok: false, reason: 'no-devtools-port', portFile: verbose ? portFile : 'DevToolsActivePort', configOk: cfgState.ok };
  }

  const ver = await verifyAntigravityBrowser(port);
  if (!ver.ok) {
    return { ok: false, reason: 'browser-verify-failed:' + ver.reason, port, configOk: cfgState.ok };
  }

  const listed = await listHubTargets(port);
  if (!listed.ok) {
    return { ok: false, reason: 'list-targets-failed:' + listed.error, port, configOk: cfgState.ok };
  }
  if (!listed.targets.length) {
    return { ok: false, reason: 'no-hub-target', port, configOk: cfgState.ok };
  }

  const probes = [];
  let anyHealthy = false;
  for (const target of listed.targets) {
    let client = null;
    try {
      client = await connectCdp(target.webSocketDebuggerUrl, { expectedPort: port });
      const evalRes = await client.send('Runtime.evaluate', {
        expression: buildUnifiedProbeExpression(),
        returnByValue: true,
      }, 5000);
      if (evalRes?.exceptionDetails) {
        probes.push({ targetId: target.id, ok: false, error: evalRes.exceptionDetails.text || 'eval-error' });
        continue;
      }
      const val = evalRes?.result?.value;
      if (!val || typeof val !== 'object') {
        probes.push({ targetId: target.id, ok: false, error: 'empty-probe-state' });
        continue;
      }
      const healthy = Boolean(val.health?.hasCard && val.health?.hasEditor && val.health?.hasBox);
      if (healthy) anyHealthy = true;
      probes.push({
        targetId: target.id,
        ok: healthy,
        ...(verbose ? { title: target.title, url: target.url } : {}),
        state: redactState(val, verbose),
      });
    } catch (err) {
      probes.push({ targetId: target.id, ok: false, error: String(err?.message || err) });
    } finally {
      try { client?.close(); } catch {}
    }
  }

  return {
    ok: anyHealthy,
    port,
    browser: ver.browser,
    configOk: cfgState.ok,
    config: { mode: cfgState.config.mode, percentThreshold: cfgState.config.percentThreshold, tokenThreshold: cfgState.config.tokenThreshold },
    targets: probes,
  };
}

export async function runDisposeAll({ env = process.env } = {}) {
  const portFile = resolveDevToolsPortFile({ env });
  const port = readDevToolsPort(portFile);
  if (!port) return { ok: true, disposed: 0, reason: 'no-devtools-port' };
  const ver = await verifyAntigravityBrowser(port);
  if (!ver.ok) return { ok: false, disposed: 0, reason: ver.reason };
  const listed = await listHubTargets(port);
  if (!listed.ok) return { ok: false, disposed: 0, reason: listed.error };

  let disposed = 0;
  for (const target of listed.targets) {
    let client = null;
    try {
      client = await connectCdp(target.webSocketDebuggerUrl, { expectedPort: port });
      await client.send('Runtime.evaluate', {
        expression: 'globalThis.__ptModAutoCompact?.dispose?.({ restoreDraft: true })',
      }, 3000);
      disposed += 1;
    } catch {} finally {
      try { client?.close(); } catch {}
    }
  }
  return { ok: true, disposed };
}

export function createSidecarController({
  dataDir = resolveDataDir(),
  env = process.env,
  pollMs = POLL_MS,
  readPort = () => readDevToolsPort(resolveDevToolsPortFile({ env })),
  verifyBrowser = port => verifyAntigravityBrowser(port),
  fetchTargets = port => listHubTargets(port),
  cdpConnect = (wsUrl, opts) => connectCdp(wsUrl, opts),
  acquireLock = () => acquireSingleInstanceLock(dataDir),
} = {}) {
  const log = createLogger(dataDir);
  const lock = acquireLock();
  if (!lock.acquired) {
    log('info', 'Sidecar lock already held; exiting cleanly', { ownerPid: lock.ownerPid, reason: lock.reason });
    return { acquired: false, ownerPid: lock.ownerPid, reason: lock.reason };
  }

  let initial = ensureConfigFile(dataDir);
  let lastGoodConfig = initial.config;
  let lastMtimeMs = initial.mtimeMs;
  const engineHash = computeEngineHash(RENDERER_VERSION);
  let scriptSource = buildRendererScript(lastGoodConfig, { buildHash: engineHash });

  const clients = new Map(); // targetId -> { client, port, wsUrl, newDocScriptId, appliedConfigJson }
  let stopped = false;
  let polling = false;
  let timer = null;

  const pushConfigToClient = async (entry, cfg) => {
    const cfgJson = JSON.stringify(cfg);
    if (entry.appliedConfigJson === cfgJson) return;
    await entry.client.send('Runtime.evaluate', {
      expression: `globalThis.__ptModAutoCompact?.setConfig?.(${cfgJson})`,
    }, 3000);
    entry.appliedConfigJson = cfgJson;
  };

  const handleBridgePayload = async rawPayload => {
    try {
      const msg = JSON.parse(String(rawPayload || '{}'));
      if (msg?.type === 'saveConfig' && msg.config) {
        const saved = writeConfigAtomic(dataDir, msg.config);
        lastGoodConfig = saved.config;
        lastMtimeMs = saved.mtimeMs;
        scriptSource = buildRendererScript(lastGoodConfig, { buildHash: engineHash });
        for (const entry of clients.values()) {
          if (entry.newDocScriptId) {
            try {
              await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId });
            } catch {}
          }
          const reg = await entry.client.send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
          entry.newDocScriptId = reg?.identifier || '';
          await pushConfigToClient(entry, lastGoodConfig);
        }
        log('info', 'Updated config via UI bridge', { mode: lastGoodConfig.mode });
      }
    } catch (err) {
      log('warn', 'Failed handling UI bridge message', { error: String(err?.message || err) });
    }
  };

  const attachTarget = async (target, port) => {
    const client = await cdpConnect(target.webSocketDebuggerUrl, {
      expectedPort: port,
      onClose() {
        const cur = clients.get(target.id);
        if (cur?.client === client) clients.delete(target.id);
      },
      onEvent(method, params) {
        if (method === 'Runtime.bindingCalled' && params?.name === BRIDGE_BINDING) {
          void handleBridgePayload(params.payload);
        }
      },
    });

    try {
      try {
        await client.send('Runtime.addBinding', { name: BRIDGE_BINDING }, 3000);
      } catch {}

      const chk = await client.send('Runtime.evaluate', {
        expression: `globalThis.__ptModAutoCompact?.buildHash === ${JSON.stringify(engineHash)}`,
        returnByValue: true,
      }, 3000);

      if (chk?.result?.value === true) {
        const entry = { client, port, wsUrl: target.webSocketDebuggerUrl, newDocScriptId: '', appliedConfigJson: '' };
        await pushConfigToClient(entry, lastGoodConfig);
        const reg = await client.send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
        entry.newDocScriptId = reg?.identifier || '';
        clients.set(target.id, entry);
        return;
      }

      const reg = await client.send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
      const evalRes = await client.send('Runtime.evaluate', { expression: scriptSource }, 5000);
      if (evalRes?.exceptionDetails) {
        throw new Error(evalRes.exceptionDetails.text || 'Inject evaluation error');
      }
      clients.set(target.id, {
        client,
        port,
        wsUrl: target.webSocketDebuggerUrl,
        newDocScriptId: reg?.identifier || '',
        appliedConfigJson: JSON.stringify(lastGoodConfig),
      });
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
    scriptSource = buildRendererScript(lastGoodConfig, { buildHash: engineHash });
    return true;
  };

  async function tick() {
    if (stopped || polling) return;
    polling = true;
    try {
      lock.touch();
      const cfgChanged = refreshConfigIfChanged();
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

      for (const target of listed.targets) {
        const existing = clients.get(target.id);
        // Key by targetId and wsUrl/port ONLY — ignore route URL changes (/c/<id>).
        if (existing && (existing.port !== port || existing.wsUrl !== target.webSocketDebuggerUrl)) {
          try { existing.client.close(); } catch {}
          clients.delete(target.id);
        }
        const entry = clients.get(target.id);
        if (!entry) {
          await attachTarget(target, port).catch(err => {
            log('warn', 'Failed attaching target', { targetId: target.id, error: String(err?.message || err) });
          });
          continue;
        }
        try {
          if (cfgChanged) {
            if (entry.newDocScriptId) {
              try {
                await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId });
              } catch {}
            }
            const reg = await entry.client.send('Page.addScriptToEvaluateOnNewDocument', { source: scriptSource });
            entry.newDocScriptId = reg?.identifier || '';
            await pushConfigToClient(entry, lastGoodConfig);
          } else {
            const chk = await entry.client.send('Runtime.evaluate', {
              expression: `globalThis.__ptModAutoCompact?.buildHash === ${JSON.stringify(engineHash)}`,
              returnByValue: true,
            }, 3000);
            if (chk?.result?.value !== true) {
              await entry.client.send('Runtime.evaluate', { expression: scriptSource }, 5000);
              entry.appliedConfigJson = JSON.stringify(lastGoodConfig);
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
    }
  }

  async function stop({ disposeRenderers = true } = {}) {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    for (const entry of clients.values()) {
      if (disposeRenderers && !entry.client.closed) {
        try {
          if (entry.newDocScriptId) {
            await entry.client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.newDocScriptId }, 1500);
          }
          await entry.client.send('Runtime.evaluate', {
            expression: 'globalThis.__ptModAutoCompact?.dispose?.({ restoreDraft: true })',
          }, 1500);
        } catch {}
      }
      try { entry.client.close(); } catch {}
    }
    clients.clear();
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

const isMain = (() => {
  try {
    const argv1 = process.argv[1] || '';
    return argv1.endsWith('main.mjs');
  } catch {
    return false;
  }
})();

if (isMain && !process.env.NODE_TEST_CONTEXT) {
  if (process.argv.includes('--probe')) {
    const verbose = process.argv.includes('--verbose');
    const res = await runProbe({ verbose });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (process.argv.includes('--dispose-all')) {
    const res = await runDisposeAll();
    console.log(JSON.stringify(res, null, 2));
  } else {
    const ctrl = createSidecarController();
    if (!ctrl.acquired) {
      // Exit non-zero? No, wait briefly or exit 1? Antigravity restart_policy=always retries immediately on non-zero;
      // exit 0 if another healthy instance already owns the lock.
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

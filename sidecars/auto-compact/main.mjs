import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ensureConfigFile,
  loadConfigSafe,
  migrateLegacyConfigIfNeeded,
  normalizeConfig,
  resolveAppDataDir,
  resolveDataDir,
  writeConfigAtomic,
} from '../../src/shared/config.mjs';
import { PLUGIN_ID, VERSION } from '../../src/shared/constants.mjs';
import { acquireSingleInstanceLock } from '../../src/shared/lock.mjs';
import { createDefaultClock, safeErrorMessage } from '../../src/shared/util.mjs';
import { createCdpBridge } from '../../src/sidecar/cdp-bridge.mjs';
import { hasLoopbackProxyHazard } from '../../src/sidecar/cdp-client.mjs';
import { createCompactionFsm } from '../../src/sidecar/compaction-fsm.mjs';
import {
  buildSessionViews,
  createActionHandler,
  createSidecarLogger,
  notifyCapReached,
} from '../../src/sidecar/controller-helpers.mjs';
import {
  buildDoctorReport,
  persistDiagnosticsSnapshot,
  runDisposeAll,
  runProbe,
} from '../../src/sidecar/diagnostics.mjs';
import { createDispatchTransport } from '../../src/sidecar/dispatch-transport.mjs';
import { createLsClient } from '../../src/sidecar/ls-client.mjs';
import { createOutboxWal } from '../../src/sidecar/outbox-wal.mjs';
import { createTelemetryStore } from '../../src/sidecar/telemetry-store.mjs';
import { buildRendererBundle, pickRendererConfig } from '../../src/renderer/bundle.mjs';
import { startAuxServer } from '../../src/ui/aux-server.mjs';

export { buildDoctorReport, runDisposeAll, runProbe };

const POLL_MS = 3_000;
const DEFAULT_MANIFEST_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../plugin.json');
const buildRendererOutbox = (items = []) => (Array.isArray(items) ? items : []).map((it) => {
  if (!it || typeof it !== 'object') return it;
  const { lexicalJSON: _lj, ...rest } = it;
  return rest;
});

export function createSidecarController({
  dataDir = resolveDataDir(),
  appDataDir = resolveAppDataDir(),
  env = process.env,
  pollMs = POLL_MS,
  installManifestPath = DEFAULT_MANIFEST_PATH,
  clock = createDefaultClock(),
  auxPort = undefined,
  auxToken = undefined,
  enableAuxServer = true,
  buildBundle = buildRendererBundle,
  startAuxServerImpl = startAuxServer,
  onLifecycleExit = null,
} = {}) {
  const log = createSidecarLogger(dataDir);
  if (hasLoopbackProxyHazard(env)) {
    log('warn', 'Loopback proxy detected; ensure NODE_USE_ENV_PROXY=0');
  }

  let stopped = false;
  let timer = null;
  let polling = false;
  let auxHandle = null;

  const lock = acquireSingleInstanceLock(dataDir, {
    clock,
    onLockLost(reason) {
      log('warn', 'Independent heartbeat lost lock ownership; stopping', { reason });
      void stop({ disposeRenderers: false, awaitInFlight: false }).finally(() => onLifecycleExit?.(reason));
    },
  });
  if (!lock.acquired) {
    log('info', 'Sidecar lock held by another live instance', { ownerPid: lock.ownerPid });
    return { acquired: false, ownerPid: lock.ownerPid, reason: lock.reason };
  }

  migrateLegacyConfigIfNeeded(dataDir);
  const initialCfg = ensureConfigFile(dataDir);
  let lastGoodConfig = initialCfg.config;
  let lastConfigMtimeMs = initialCfg.mtimeMs;
  let cdpBridge = null;

  const lsClient = createLsClient({ env, appDataDir });
  const telemetryStore = createTelemetryStore({
    lsClient,
    appDataDir,
    clock,
    recentWindowMs: lastGoodConfig.idleRecentWindowMs,
  });
  const outboxWal = createOutboxWal({
    pluginDataDir: dataDir,
    clock,
    persistOutboxWal: lastGoodConfig.persistOutboxWal,
    defaultTtlMs: lastGoodConfig.outboxTtlMs,
  });
  outboxWal.loadFromDisk();

  const transport = createDispatchTransport({
    lsClient,
    cdpBridge: {
      execFallback: (cid, cmd) => cdpBridge?.execFallback?.(cid, cmd),
      getTabOverrides: cid => cdpBridge?.getTabOverrides?.(cid) ?? null,
    },
    telemetryStore,
    outboxWal,
    getConfig: () => lastGoodConfig,
    clock,
  });

  const getStateSnapshot = () => ({
    version: VERSION,
    pluginId: PLUGIN_ID,
    config: lastGoodConfig,
    transportMode: lastGoodConfig.transportMode,
    lsConnected: Boolean(lsClient.getInfo()),
    cdpConnected: (cdpBridge?.clientCount || 0) > 0,
    lsInfo: lsClient.getInfo(),
    sessions: buildSessionViews({ telemetryStore, fsm, outboxWal, config: lastGoodConfig }),
    outbox: outboxWal.listAll(),
    recentOutcomes: fsm.getRecentOutcomes(),
    quarantine: cdpBridge?.getQuarantineStatus?.() || [],
  });

  const getBridgeStateSnapshot = () => {
    const state = getStateSnapshot();
    return {
      config: pickRendererConfig(state.config),
      sessions: state.sessions,
      outbox: buildRendererOutbox(state.outbox),
      recentOutcomes: state.recentOutcomes,
    };
  };

  const pushRendererUpdate = () => {
    if (!cdpBridge || stopped) return;
    const state = getStateSnapshot();
    persistDiagnosticsSnapshot(dataDir, {
      recentOutcomes: state.recentOutcomes,
      quarantinedTargets: state.quarantine,
      updatedAt: clock.now(),
    });
    void cdpBridge.pushState({
      config: pickRendererConfig(state.config),
      sessions: state.sessions,
      outbox: buildRendererOutbox(state.outbox),
      recentOutcomes: state.recentOutcomes,
    });
  };

  const fsm = createCompactionFsm({
    config: lastGoodConfig,
    clock,
    outboxWal,
    onDispatchCompact: (cid, focus, opts) => transport.dispatchCompact(cid, focus, opts),
    onBeforeSettle: cid => telemetryStore.refreshSession(cid).then(s => { if (s) fsm.onTelemetrySnapshot(s); }),
    async onResendOutbox(cid) {
      for (const item of outboxWal.getQueue(cid)) {
        if (!lastGoodConfig.autoResend || lastGoodConfig.mode === 'off') break;
        if (item.status === 'queued' || item.status === 'failed') {
          await transport.dispatchResend(cid, item);
        }
      }
      pushRendererUpdate();
    },
    onHandoffRecommended: (s) => notifyCapReached(lastGoodConfig, s, env),
    onStateChange: pushRendererUpdate,
  });

  const updateConfig = (nextPatch) => {
    const merged = normalizeConfig({ ...lastGoodConfig, ...(nextPatch || {}) });
    const saved = writeConfigAtomic(dataDir, merged);
    lastGoodConfig = saved.config;
    lastConfigMtimeMs = saved.mtimeMs;
    fsm.setConfig(lastGoodConfig);
    outboxWal.setPersistOutboxWal(lastGoodConfig.persistOutboxWal);
    pushRendererUpdate();
    return { ok: true, config: lastGoodConfig };
  };

  const handleAction = createActionHandler({
    fsm,
    outboxWal,
    transport,
    telemetryStore,
    getConfig: () => lastGoodConfig,
    getCdpBridge: () => cdpBridge,
    onStateChange: pushRendererUpdate,
  });

  cdpBridge = createCdpBridge({
    buildBundle,
    getConfig: () => pickRendererConfig(lastGoodConfig),
    getStateSnapshot: getBridgeStateSnapshot,
    getLsHttpsPort: () => lsClient.getInfo()?.httpsPort ?? null,
    clock,
    log,
    onBridgeMessage: async (msg, ctx = {}) => {
      const deferDispatch = Boolean(ctx?.deferDispatch);
      if (msg.type === 'saveConfig') {
        const res = updateConfig(msg.config);
        return { ok: res.ok, config: pickRendererConfig(res.config) };
      }
      if (msg.type === 'typingHeartbeat') return { ok: fsm.snoozeByTyping(msg.cascadeId) };
      if (msg.type === 'preSendSubmit') return fsm.handlePreSendSubmit(msg.cascadeId, msg.snapshot, { deferDispatch });
      if (msg.type === 'action') return handleAction(msg, { deferDispatch });
      return { ok: false, error: 'unknown-bridge-type' };
    },
  });

  const refreshConfigIfChanged = () => {
    const cfgPath = join(dataDir, 'config.json');
    if (!existsSync(cfgPath)) return;
    let mtimeMs = lastConfigMtimeMs;
    try { mtimeMs = statSync(cfgPath).mtimeMs; } catch {}
    if (mtimeMs === lastConfigMtimeMs) return;
    lastConfigMtimeMs = mtimeMs;
    const loaded = loadConfigSafe(cfgPath, lastGoodConfig);
    if (!loaded.ok) {
      log('warn', 'Malformed config.json; retaining previous valid config', { error: loaded.error });
      return;
    }
    lastGoodConfig = loaded.config;
    fsm.setConfig(lastGoodConfig);
    outboxWal.setPersistOutboxWal(lastGoodConfig.persistOutboxWal);
  };

  async function tick() {
    if (stopped || polling) return;
    polling = true;
    try {
      if (installManifestPath && !existsSync(installManifestPath)) {
        await stop({ disposeRenderers: true, awaitInFlight: false });
        onLifecycleExit?.('uninstalled');
        return;
      }
      refreshConfigIfChanged();
      outboxWal.pruneExpired();
      const snaps = await telemetryStore.refreshAll({
        activeCascadeId: cdpBridge?.getActiveCascadeId?.() || '',
      });
      for (const snap of snaps) fsm.onTelemetrySnapshot(snap);
      await transport.reconcileOutbox();
      await cdpBridge.poll();
      pushRendererUpdate();
    } catch (err) {
      log('error', 'Sidecar tick error', { error: safeErrorMessage(err) });
    } finally {
      polling = false;
    }
  }

  async function stop({ disposeRenderers = false } = {}) {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clock.clearInterval(timer);
      timer = null;
    }
    fsm.stop();
    await cdpBridge?.stop({ disposeRenderers });
    try { await auxHandle?.close?.(); } catch {}
    lsClient.close();
    lock.release();
  }

  return {
    acquired: true,
    tick,
    stop,
    getStateSnapshot,
    handleAction,
    updateConfig,
    async start() {
      if (timer || stopped) return;
      lock.startHeartbeat();
      if (enableAuxServer) {
        const port = auxPort !== undefined ? auxPort : (Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT) || 0);
        const token = auxToken !== undefined ? auxToken : (env.ANTIGRAVITY_SIDECAR_UI_TOKEN || randomBytes(16).toString('hex'));
        const startedAux = await Promise.resolve(startAuxServerImpl({
          port,
          token,
          getState: getStateSnapshot,
          onAction: handleAction,
          onUpdateConfig: updateConfig,
          onDoctor: () => buildDoctorReport({ dataDir, appDataDir, env, lsClient, cdpBridge, fsm, outboxWal }),
          env,
        }));
        if (stopped) {
          try { await startedAux?.close?.(); } catch {}
          return;
        }
        auxHandle = startedAux;
      }
      if (stopped) return;
      void tick();
      timer = clock.setInterval(() => { void tick(); }, pollMs);
    },
  };
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain && !process.env.NODE_TEST_CONTEXT) {
  if (process.argv.includes('--probe')) {
    const res = await runProbe({ verbose: process.argv.includes('--verbose') });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (process.argv.includes('--dispose-all')) {
    const res = await runDisposeAll({ purgeBackups: process.argv.includes('--purge-backups') });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } else if (process.argv.includes('--doctor')) {
    console.log(JSON.stringify(await buildDoctorReport(), null, 2));
  } else {
    let ctrl = null;
    let sigExiting = false;
    const onSig = () => {
      if (sigExiting) return;
      sigExiting = true;
      if (!ctrl) {
        process.exit(0);
        return;
      }
      void ctrl.stop({ disposeRenderers: false }).finally(() => process.exit(0));
    };
    process.on('SIGTERM', onSig);
    process.on('SIGINT', onSig);
    process.on('unhandledRejection', err => createSidecarLogger(resolveDataDir())('error', 'unhandledRejection', { error: safeErrorMessage(err) }));
    ctrl = createSidecarController({ onLifecycleExit: () => process.exit(0) });
    if (!ctrl.acquired) process.exit(0);
    if (sigExiting) {
      await ctrl.stop({ disposeRenderers: false });
      process.exit(0);
    } else {
      await ctrl.start();
    }
  }
}

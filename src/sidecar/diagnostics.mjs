import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfigSafe, resolveAppDataDir, resolveDataDir } from '../shared/config.mjs';
import { GLOBAL_KEY, PLUGIN_ID, VERSION } from '../shared/constants.mjs';
import { defaultIsPidAlive } from '../shared/lock.mjs';
import { formatUsageText, safeErrorMessage, writeFileAtomic } from '../shared/util.mjs';
import {
  connectCdp,
  hasLoopbackProxyHazard,
  listHubTargets,
  readDevToolsPort,
  resolveDevToolsPortFile,
  verifyAntigravityBrowser,
} from './cdp-client.mjs';
import { createLsClient, discoverLanguageServer } from './ls-client.mjs';

export function readDiagnosticsSnapshot(dataDir = resolveDataDir()) {
  const file = join(dataDir, 'outcomes.json');
  if (!existsSync(file)) return { recentOutcomes: [], quarantinedTargets: [], updatedAt: 0 };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      recentOutcomes: Array.isArray(parsed?.recentOutcomes) ? parsed.recentOutcomes : [],
      quarantinedTargets: Array.isArray(parsed?.quarantinedTargets) ? parsed.quarantinedTargets : [],
      updatedAt: Number(parsed?.updatedAt || 0),
    };
  } catch {
    return { recentOutcomes: [], quarantinedTargets: [], updatedAt: 0 };
  }
}

export function persistDiagnosticsSnapshot(
  dataDir = resolveDataDir(),
  { recentOutcomes = [], quarantinedTargets = [], updatedAt = Date.now() } = {},
) {
  try {
    writeFileAtomic(
      join(dataDir, 'outcomes.json'),
      JSON.stringify({
        version: VERSION,
        pluginId: PLUGIN_ID,
        updatedAt,
        recentOutcomes: recentOutcomes.slice(0, 30),
        quarantinedTargets,
      }, null, 2) + '\n',
      0o600,
    );
  } catch {}
}

function readLockSummary(dataDir) {
  const lockPath = join(dataDir, 'runtime.lock.json');
  if (!existsSync(lockPath)) return { active: false, pid: null, stale: false, heartbeatAt: 0 };
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
    const pid = Number(parsed?.pid || 0);
    const heartbeatAt = Number(parsed?.heartbeatAt || parsed?.startedAt || 0);
    const alive = defaultIsPidAlive(pid);
    const stale = !alive || (Date.now() - heartbeatAt) > 20_000;
    return { active: alive && !stale, pid: pid || null, stale, heartbeatAt };
  } catch {
    return { active: false, pid: null, stale: true, heartbeatAt: 0 };
  }
}

function countOutboxFiles(dataDir) {
  const dir = join(dataDir, 'outbox');
  if (!existsSync(dir)) return 0;
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const parsed = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'));
      if (Array.isArray(parsed?.items)) total += parsed.items.length;
    }
  } catch {}
  return total;
}

export function redactProbeState(state, verbose = false) {
  if (!state || typeof state !== 'object') return state;
  const safePath = state.pathname
    ? safeErrorMessage(String(state.pathname).split('?')[0].replace(/^\/c\/[^/?]+/, '/c/[redacted]'))
    : '';
  const redactConfig = (cfg) => {
    if (!cfg || typeof cfg !== 'object') return cfg;
    const out = { ...cfg };
    if (out.reanchorNote) out.reanchorNote = '[redacted]';
    if (out.reanchorFile) out.reanchorFile = '[redacted]';
    if (out.focusPrompt) out.focusPrompt = '[redacted]';
    return out;
  };
  if (verbose) {
    return {
      ...state,
      ...(state.pathname ? { pathname: safePath } : {}),
      ...(state.config ? { config: redactConfig(state.config) } : {}),
      ...(state.session ? { session: { ...state.session, handoffBrief: state.session.handoffBrief ? '[redacted]' : '' } } : {}),
    };
  }
  return {
    installed: Boolean(state.installed),
    version: state.version ?? null,
    ...(state.buildHash ? { buildHash: String(state.buildHash) } : {}),
    ...(state.pluginId ? { pluginId: String(state.pluginId) } : {}),
    pathname: safePath,
    cascadeId: state.cascadeId ? '[redacted]' : '',
    health: state.health || null,
    usage: state.usage || null,
  };
}

export async function buildDoctorReport({
  dataDir = resolveDataDir(),
  appDataDir = resolveAppDataDir(),
  env = process.env,
  lsClient = null,
  cdpBridge = null,
  fsm = null,
  outboxWal = null,
} = {}) {
  const cfgState = loadConfigSafe(dataDir, null);
  const warnings = [];
  if (cfgState.ok && !cfgState.missing) {
    if (cfgState.config.postIdleMetricWaitMs <= 3000) warnings.push('stale-postIdleMetricWaitMs');
    if (cfgState.config.tokenThreshold === 300_000) warnings.push('legacy-tokenThreshold-300k');
  }
  const diag = readDiagnosticsSnapshot(dataDir);
  const ownedClient = lsClient ? null : createLsClient({ env, appDataDir });
  const client = lsClient || ownedClient;
  const lsInfo = client.getInfo();
  const lsReport = {
    ok: false,
    source: lsInfo?.source || 'none',
    lsVersion: lsInfo?.lsVersion || '',
    httpPort: lsInfo?.httpPort || null,
    httpsPort: lsInfo?.httpsPort || null,
    trajectoriesCount: 0,
    trajectoriesLatencyMs: null,
    metadataLatencyMs: null,
    error: '',
  };
  try {
    if (lsInfo) {
      const t0 = Date.now();
      const all = await client.getAllCascadeTrajectories({ excludeSubtrajectories: true }, { timeoutMs: 3000 });
      lsReport.trajectoriesLatencyMs = Date.now() - t0;
      const summaries = all?.trajectorySummaries || {};
      const cids = Object.keys(summaries);
      lsReport.trajectoriesCount = cids.length;
      if (cids[0]) {
        const t1 = Date.now();
        await client.getCascadeTrajectoryGeneratorMetadata({
          cascadeId: cids[0],
          generatorMetadataOffset: 0,
          includeMessages: false,
        }, { timeoutMs: 3000 });
        lsReport.metadataLatencyMs = Date.now() - t1;
      }
      lsReport.ok = true;
    } else {
      lsReport.error = 'ls-not-discovered';
    }
  } catch (err) {
    lsReport.error = safeErrorMessage(err);
  } finally {
    ownedClient?.close?.();
  }

  const port = readDevToolsPort(resolveDevToolsPortFile({ env }));
  const ver = port ? await verifyAntigravityBrowser(port) : { ok: false, reason: 'no-devtools-port' };
  const listed = ver.ok ? await listHubTargets(port, { lsHttpsPort: lsInfo?.httpsPort ?? null, lsHttpPort: lsInfo?.httpPort ?? null }) : { ok: false, targets: [] };
  const cdpReady = Boolean(ver.ok && listed.ok && (listed.targets?.length || 0) > 0);

  const mode = cfgState.config.transportMode;
  const transportOk = mode === 'rpc'
    ? lsReport.ok
    : mode === 'cdp'
      ? cdpReady
      : (lsReport.ok || cdpReady);

  return {
    ok: cfgState.ok && transportOk,
    version: VERSION,
    pluginId: PLUGIN_ID,
    nodeVersion: process.version,
    config: {
      ok: cfgState.ok,
      missing: cfgState.missing,
      error: cfgState.error,
      mode: cfgState.config.mode,
      transportMode: cfgState.config.transportMode,
      maxAutoCompactions: cfgState.config.maxAutoCompactions,
      percentThreshold: cfgState.config.percentThreshold,
      tokenThreshold: cfgState.config.tokenThreshold,
      warnings,
    },
    lock: readLockSummary(dataDir),
    ls: lsReport,
    cdp: {
      port: port || null,
      browserOk: ver.ok,
      targetsReady: cdpReady,
      browser: ver.browser || '',
      targetsCount: listed.targets?.length || 0,
      proxyHazard: hasLoopbackProxyHazard(env),
      quarantine: cdpBridge?.getQuarantineStatus?.() || diag.quarantinedTargets,
    },
    outboxCount: outboxWal ? outboxWal.listAll().length : countOutboxFiles(dataDir),
    recentOutcomes: (fsm?.getRecentOutcomes?.() || diag.recentOutcomes).slice(0, 10),
  };
}

export async function runProbe({
  verbose = false,
  dataDir = resolveDataDir(),
  appDataDir = resolveAppDataDir(),
  env = process.env,
  probeExpr = '',
} = {}) {
  const cfgState = loadConfigSafe(dataDir, null);
  const proxyHazard = hasLoopbackProxyHazard(env);
  const lsInfo = discoverLanguageServer({ env, appDataDir });
  const port = readDevToolsPort(resolveDevToolsPortFile({ env }));
  const diag = readDiagnosticsSnapshot(dataDir);
  if (!port) {
    return {
      ok: Boolean(lsInfo),
      installed: false,
      compatible: false,
      reason: 'no-devtools-port',
      lsAvailable: Boolean(lsInfo),
      configOk: cfgState.ok,
      ...(cfgState.error ? { configError: cfgState.error } : {}),
      proxyHazard,
      recentOutcomes: diag.recentOutcomes.slice(0, 5),
    };
  }
  const ver = await verifyAntigravityBrowser(port);
  if (!ver.ok) {
    return {
      ok: Boolean(lsInfo),
      installed: false,
      compatible: false,
      reason: `browser-verify-failed:${safeErrorMessage(ver.reason)}`,
      port,
      lsAvailable: Boolean(lsInfo),
      configOk: cfgState.ok,
      proxyHazard,
      recentOutcomes: diag.recentOutcomes.slice(0, 5),
    };
  }
  const listed = await listHubTargets(port, { lsHttpsPort: lsInfo?.httpsPort ?? null, lsHttpPort: lsInfo?.httpPort ?? null });
  if (!listed.ok || !listed.targets.length) {
    return {
      ok: Boolean(lsInfo),
      installed: false,
      compatible: false,
      reason: listed.ok ? 'no-hub-target' : `list-targets-failed:${safeErrorMessage(listed.error)}`,
      port,
      lsAvailable: Boolean(lsInfo),
      configOk: cfgState.ok,
      proxyHazard,
      recentOutcomes: diag.recentOutcomes.slice(0, 5),
    };
  }

  let expr = probeExpr;
  if (!expr) {
    try {
      const mod = await import('../renderer/bundle.mjs');
      expr = mod.buildProbeExpression();
    } catch {
      expr = `({ installed: Boolean(globalThis.${GLOBAL_KEY}), version: globalThis.${GLOBAL_KEY}?.version || null, buildHash: globalThis.${GLOBAL_KEY}?.buildHash || '' })`;
    }
  }

  const probes = [];
  let anyInstalled = false;
  let anyCompatible = false;
  for (const target of listed.targets) {
    let client = null;
    try {
      client = await connectCdp(target.webSocketDebuggerUrl, { expectedPort: port });
      const evalRes = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true }, 5000);
      const val = evalRes?.result?.value;
      const installed = Boolean(val?.installed);
      const compatible = Boolean(val?.health?.hasCard && val?.health?.hasEditor);
      if (installed) anyInstalled = true;
      if (compatible) anyCompatible = true;
      probes.push({
        targetId: target.id,
        ok: installed,
        installed,
        compatible,
        state: redactProbeState(val, verbose),
      });
    } catch (err) {
      probes.push({ targetId: target.id, ok: false, installed: false, compatible: false, error: safeErrorMessage(err) });
    } finally {
      try { client?.close(); } catch {}
    }
  }
  return {
    ok: anyInstalled || Boolean(lsInfo),
    installed: anyInstalled,
    compatible: anyCompatible,
    lsAvailable: Boolean(lsInfo),
    port,
    browser: ver.browser,
    configOk: cfgState.ok,
    proxyHazard,
    targets: probes,
    recentOutcomes: diag.recentOutcomes.slice(0, 5),
  };
}

export async function runDisposeAll({ env = process.env, appDataDir = resolveAppDataDir({ env }), purgeBackups = false } = {}) {
  const port = readDevToolsPort(resolveDevToolsPortFile({ env }));
  if (!port) return { ok: true, disposed: 0, failed: 0, reason: 'no-devtools-port' };
  const ver = await verifyAntigravityBrowser(port);
  if (!ver.ok) return { ok: false, disposed: 0, failed: 0, reason: safeErrorMessage(ver.reason) };
  const lsInfo = discoverLanguageServer({ env, appDataDir });
  const listed = await listHubTargets(port, { lsHttpsPort: lsInfo?.httpsPort ?? null, lsHttpPort: lsInfo?.httpPort ?? null });
  if (!listed.ok) return { ok: false, disposed: 0, failed: 0, reason: safeErrorMessage(listed.error) };

  let disposed = 0;
  let failed = 0;
  const errors = [];
  const disposeOpts = JSON.stringify({ restoreDraft: true, purgeBackups: Boolean(purgeBackups) });
  for (const target of listed.targets) {
    let client = null;
    try {
      client = await connectCdp(target.webSocketDebuggerUrl, { expectedPort: port });
      const res = await client.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const inst = globalThis.${GLOBAL_KEY};
            if (!inst || typeof inst.dispose !== 'function') return { ok: true, noop: true };
            const out = inst.dispose(${disposeOpts});
            return out && typeof out === 'object' ? out : { ok: true };
          })()`,
          returnByValue: true,
        },
        3000,
      );
      if (res?.exceptionDetails || res?.result?.value?.ok !== true) {
        failed += 1;
        errors.push({ targetId: target.id, error: res?.exceptionDetails?.text || 'dispose-unconfirmed' });
      } else if (!res.result.value.noop) {
        disposed += 1;
      }
    } catch (err) {
      failed += 1;
      errors.push({ targetId: target.id, error: safeErrorMessage(err) });
    } finally {
      try { client?.close(); } catch {}
    }
  }
  return { ok: failed === 0, disposed, failed, ...(errors.length ? { errors } : {}) };
}

export function generateHandoffBrief(snapshot, fsmState, outboxItems = []) {
  const title = snapshot?.title || snapshot?.cascadeId || 'Session';
  const usage = formatUsageText(snapshot);
  const compactions = fsmState?.compactionCount ?? snapshot?.compactionCount ?? 0;
  const lines = [
    `## Session Handoff Brief (${title})`,
    `- **Session ID**: \`${snapshot?.cascadeId || fsmState?.cascadeId || 'unknown'}\``,
    `- **Model**: ${snapshot?.modelName || 'unknown'}`,
    `- **Context Usage**: ${usage} (Compactions: ${compactions})`,
    `- **FSM State**: ${fsmState?.fsmState || 'IDLE'}`,
    `- **Pending Outbox Items**: ${outboxItems.length}`,
  ];
  if (fsmState?.lastOutcome) {
    lines.push(`- **Last Compaction Outcome**: ${fsmState.lastOutcome.status} (${fsmState.lastOutcome.reason})`);
  }
  lines.push('', '### Next Steps', '- Start a fresh session and provide this brief plus key modified file paths and current verification status.');
  return lines.join('\n');
}

#!/usr/bin/env node
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveAppDataDir, resolveDataDir } from '../src/shared/config.mjs';
import { LEGACY_PLUGIN_IDS, PLUGIN_ID } from '../src/shared/constants.mjs';
import { defaultIsPidAlive } from '../src/shared/lock.mjs';
import { safeErrorMessage } from '../src/shared/util.mjs';
import { resolveDevToolsPortFile } from '../src/sidecar/cdp-client.mjs';
import { buildDoctorReport } from '../src/sidecar/diagnostics.mjs';
import { isSqliteSupported, readConversationDb } from '../src/sidecar/sqlite-reader.mjs';
import { getDefaultTargetDir } from './install-guard.mjs';

const TAIL_READ_BYTES = 256 * 1024;
const REQUIRED_NODE_MIN = '22.17.0';

export function redactText(raw, home = homedir()) {
  let out = safeErrorMessage(raw, 500);
  if (home && home !== '~') out = out.split(home).join('~');
  return out.replace(/\/c\/[0-9a-f-]{8,}/gi, '/c/[redacted]');
}

function redactCid(cid) {
  const s = String(cid || '').trim();
  if (!s) return '';
  return s.length > 8 ? `${s.slice(0, 8)}...` : '[redacted]';
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return { exists: false, ok: true, data: null };
    return { exists: true, ok: true, data: JSON.parse(readFileSync(filePath, 'utf8')) };
  } catch (err) {
    return { exists: true, ok: false, data: null, error: safeErrorMessage(err) };
  }
}

function readTailText(filePath, maxBytes = TAIL_READ_BYTES) {
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const bytes = Math.min(st.size, maxBytes);
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(bytes);
    const n = readSync(fd, buf, 0, bytes, st.size - bytes);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

function checkNodeRuntime(raw = process.versions.node) {
  const [maj, min] = String(raw || '').split('.').map(Number);
  const ok = Number.isInteger(maj) && Number.isInteger(min) && (maj > 22 || (maj === 22 && min >= 17));
  return { version: raw, minRequired: REQUIRED_NODE_MIN, ok, sqliteSupported: isSqliteSupported() };
}

function checkInstallState(repoRoot, targetDir, home) {
  const repoPkg = readJsonSafe(join(repoRoot, 'package.json'));
  const repoPlugin = readJsonSafe(join(repoRoot, 'plugin.json'));
  const instPlugin = readJsonSafe(join(targetDir, 'plugin.json'));
  const instHooks = existsSync(join(targetDir, 'hooks.json'));
  const instSidecar = existsSync(join(targetDir, 'sidecars', 'auto-compact', 'main.mjs'));
  const gemCfg = readJsonSafe(join(home, '.gemini', 'config', 'config.json'));
  const pluginsMap = gemCfg.data?.plugins || {};

  const legacyActive = [];
  for (const id of LEGACY_PLUGIN_IDS) {
    const dirExists = existsSync(join(home, '.gemini', 'config', 'plugins', id));
    const enabled = pluginsMap[id]?.enabled === true;
    if (dirExists || enabled) legacyActive.push({ id, dirExists, enabled });
  }

  const repoVersion = String(repoPlugin.data?.version || repoPkg.data?.version || '');
  const installedVersion = instPlugin.exists ? String(instPlugin.data?.version || '') : null;
  return {
    repoVersion,
    installedVersion,
    installed: Boolean(instPlugin.exists && instHooks && instSidecar),
    versionMatch: Boolean(installedVersion && installedVersion === repoVersion),
    hooksPresent: instHooks,
    sidecarPresent: instSidecar,
    enabledInConfig: pluginsMap[PLUGIN_ID]?.enabled !== false,
    legacyActive,
  };
}

function readAntigravityAppVersion(platform = process.platform) {
  if (platform !== 'darwin') return '';
  const plistPath = '/Applications/Antigravity.app/Contents/Info.plist';
  try {
    if (!existsSync(plistPath)) return '';
    const m = readFileSync(plistPath, 'utf8').match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function scanDaemonHubs(appDataDir, isPidAlive) {
  const daemonDir = join(appDataDir, 'daemon');
  if (!existsSync(daemonDir)) return { total: 0, live: 0, stale: 0 };
  let total = 0;
  let live = 0;
  let stale = 0;
  try {
    for (const ent of readdirSync(daemonDir, { withFileTypes: true })) {
      if (!ent.isFile() || !/^hub_.*\.json$/i.test(ent.name)) continue;
      total += 1;
      const pid = Number(readJsonSafe(join(daemonDir, ent.name)).data?.pid);
      if (isPidAlive(pid)) live += 1;
      else stale += 1;
    }
  } catch {}
  return { total, live, stale };
}

function checkSqliteSample(appDataDir) {
  const convDir = join(appDataDir, 'conversations');
  let dbCid = '';
  if (existsSync(convDir)) {
    try {
      const dbs = readdirSync(convDir)
        .filter(n => n.endsWith('.db'))
        .map(n => ({ id: n.slice(0, -3), mtimeMs: statSync(join(convDir, n)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (dbs.length) dbCid = dbs[0].id;
    } catch {}
  }
  const dbData = dbCid ? readConversationDb(appDataDir, dbCid, { force: true }) : null;
  return {
    supported: isSqliteSupported(),
    checkedDb: Boolean(dbCid),
    readable: Boolean(dbData),
    stepCount: dbData?.stepCount ?? 0,
    generationsCount: dbData?.generations?.length ?? 0,
    checkpointStepsCount: dbData?.checkpointSteps?.length ?? 0,
  };
}

function collectConfigWarnings(dataDir, baseCfg, home) {
  const rawCfg = readJsonSafe(join(dataDir, 'config.json'));
  const legacyCfgPath = join(dirname(dataDir), 'agy-powertools-mods-auto-compact', 'config.json');
  const legacyExists = existsSync(legacyCfgPath);
  const warnings = [];
  if (!rawCfg.exists && legacyExists) {
    warnings.push('V2 config.json is missing while legacy agy-powertools-mods-auto-compact config exists.');
  } else if (legacyExists) {
    warnings.push('Legacy agy-powertools-mods-auto-compact/config.json still exists on disk.');
  }
  if (!baseCfg.ok) warnings.push(`config.json invalid (${baseCfg.error}); running fail-closed.`);
  if (rawCfg.data && typeof rawCfg.data === 'object') {
    const waitMs = Number(rawCfg.data.postIdleMetricWaitMs);
    if (Number.isFinite(waitMs) && waitMs <= 3000) {
      warnings.push(`Stale postIdleMetricWaitMs=${waitMs} (<=3000); recommended 6000.`);
    }
    if (Number(rawCfg.data.tokenThreshold) === 300_000) {
      warnings.push('Legacy tokenThreshold=300000 detected; recommended 240000 to beat ~250k silent compaction.');
    }
    if (rawCfg.data.mode === 'off') warnings.push('Automation mode is currently "off".');
  }
  return {
    exists: rawCfg.exists,
    legacyConfigPresent: legacyExists,
    warnings: warnings.map(w => redactText(w, home)),
  };
}

function scanLanguageServerPanics({ env, home, appDataDir }) {
  const portFile = resolveDevToolsPortFile({ env, home });
  const userDataLogs = join(dirname(portFile), 'logs');
  const macLogs = join(home, 'Library', 'Logs', 'Antigravity');
  const crashesDir = join(appDataDir, 'crashes');
  const candidates = [];
  const addIfLog = (p) => {
    try {
      const st = statSync(p);
      if (st.isFile() && st.size > 0) candidates.push({ path: p, mtimeMs: st.mtimeMs });
    } catch {}
  };
  addIfLog(join(macLogs, 'language_server.log'));
  addIfLog(join(appDataDir, 'logs', 'language_server.log'));
  if (existsSync(userDataLogs)) {
    try {
      const dirs = readdirSync(userDataLogs, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => ({ path: join(userDataLogs, d.name), mtimeMs: statSync(join(userDataLogs, d.name)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 2);
      for (const dir of dirs) addIfLog(join(dir.path, 'language_server.log'));
      addIfLog(join(userDataLogs, 'language_server.log'));
    } catch {}
  }
  if (existsSync(crashesDir)) {
    try {
      for (const ent of readdirSync(crashesDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith('.log')) addIfLog(join(crashesDir, ent.name));
      }
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let checkedFiles = 0;
  let protoUtilsPanics = 0;
  for (const cand of candidates.slice(0, 3)) {
    checkedFiles += 1;
    const tail = readTailText(cand.path, TAIL_READ_BYTES);
    for (const line of tail.split(/\r?\n/)) {
      if (line.includes('proto_utils') && /panic/i.test(line)) protoUtilsPanics += 1;
    }
  }
  return { checkedFiles, protoUtilsPanics };
}

export async function runDoctor({
  env = process.env,
  home: explicitHome,
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const home =
    explicitHome ||
    (typeof env?.HOME === 'string' && env.HOME.trim()) ||
    (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) ||
    homedir();
  const resolvedTargetDir = targetDir || getDefaultTargetDir(home);
  const appDataDir = resolveAppDataDir({ home, env });
  const dataDir = resolveDataDir({ home, env });
  const node = checkNodeRuntime();
  const install = checkInstallState(repoRoot, resolvedTargetDir, home);
  const daemonHubs = scanDaemonHubs(appDataDir, isPidAlive);
  const base = await buildDoctorReport({ dataDir, appDataDir, env });
  const sqlite = checkSqliteSample(appDataDir);
  const cfgMeta = collectConfigWarnings(dataDir, base.config, home);
  const panics = scanLanguageServerPanics({ env, home, appDataDir });

  const warnings = [...cfgMeta.warnings];
  if (panics.protoUtilsPanics > 0) {
    warnings.push(`Detected ${panics.protoUtilsPanics} proto_utils panic line(s) in recent language_server logs.`);
  }
  if (install.legacyActive.length > 0) {
    warnings.push(`Legacy plugin(s) active/present: ${install.legacyActive.map(l => l.id).join(', ')}.`);
  }

  const recentOutcomes = (base.recentOutcomes || []).slice(0, 5).map(item => ({
    cascadeId: redactCid(item?.cascadeId),
    at: item?.atMs ? new Date(item.atMs).toISOString() : (item?.at || ''),
    status: String(item?.status || item?.outcome || 'unknown'),
    reason: redactText(item?.reason || '', home),
    beforeText: String(item?.beforeText || ''),
    afterText: String(item?.afterText || ''),
  }));

  const transportMode = base.config?.transportMode;
  const cdpReady = Boolean(base.cdp?.browserOk && (base.cdp?.targetsCount || 0) > 0);
  const transportReady =
    transportMode === 'rpc'
      ? Boolean(base.ls?.ok)
      : transportMode === 'cdp'
        ? cdpReady
        : Boolean(base.ls?.ok || cdpReady);

  const ready = Boolean(
    node.ok &&
      node.sqliteSupported &&
      install.installed &&
      install.versionMatch &&
      base.config?.ok &&
      transportReady &&
      base.lock.active &&
      panics.protoUtilsPanics === 0,
  );
  const toolOk = true;

  return {
    ok: ready,
    toolOk,
    ready,
    checkedAt: new Date().toISOString(),
    node,
    antigravityVersion: readAntigravityAppVersion() || base.ls.lsVersion || 'unknown',
    install,
    daemonHubs,
    ls: { ...base.ls, error: base.ls.error ? redactText(base.ls.error, home) : '' },
    sqlite,
    cdp: base.cdp,
    lock: {
      ...base.lock,
      heartbeatAgeMs: base.lock.heartbeatAt ? Math.max(0, Date.now() - base.lock.heartbeatAt) : null,
    },
    config: { ...base.config, ...cfgMeta, warnings },
    outboxCount: base.outboxCount,
    panics,
    recentOutcomes,
    warnings,
  };
}

function printHuman(report) {
  console.log(`AGY Auto Compact Doctor (${report.checkedAt})`);
  console.log(`- Status: ready=${report.ready} (toolOk=${report.toolOk}, ok=${report.ok})`);
  console.log(`- Node: v${report.node.version} (ok=${report.node.ok}, node:sqlite=${report.node.sqliteSupported})`);
  console.log(`- Antigravity: ${report.antigravityVersion} | Installed: ${report.install.installed} (inst=${report.install.installedVersion || 'none'}, repo=${report.install.repoVersion})`);
  console.log(`- LS Daemon: live=${report.daemonHubs.live}/${report.daemonHubs.total} | RPC ok=${report.ls.ok} (all=${report.ls.trajectoriesLatencyMs ?? 'n/a'}ms, meta=${report.ls.metadataLatencyMs ?? 'n/a'}ms, count=${report.ls.trajectoriesCount})`);
  console.log(`- SQLite Fallback: readable=${report.sqlite.readable} (steps=${report.sqlite.stepCount}, gens=${report.sqlite.generationsCount}, checkpoints=${report.sqlite.checkpointStepsCount})`);
  console.log(`- CDP Hub: browserOk=${report.cdp.browserOk} (targets=${report.cdp.targetsCount}, quarantine=${report.cdp.quarantine.length}, proxyHazard=${report.cdp.proxyHazard})`);
  console.log(`- Sidecar Lock: pid=${report.lock.pid ?? 'none'} (active=${report.lock.active}, stale=${report.lock.stale}) | Outbox: ${report.outboxCount}`);
  const tok = report.config.tokenThreshold;
  const tokStr = Number.isFinite(tok) ? (tok % 1000 === 0 ? `${tok / 1000}k` : String(tok)) : 'n/a';
  console.log(`- Config: mode=${report.config.mode}, transport=${report.config.transportMode}, maxAuto=${report.config.maxAutoCompactions ?? 'n/a'}, threshold=${report.config.percentThreshold ?? 'n/a'}%/${tokStr}, ok=${report.config.ok}`);
  console.log(`- Panics (language_server.log): ${report.panics.protoUtilsPanics} match(es) across ${report.panics.checkedFiles} file(s)`);
  console.log(`- Recent Outcomes (${report.recentOutcomes.length}): ${report.recentOutcomes.length ? report.recentOutcomes.map(o => `${o.cascadeId}:${o.status}`).join(', ') : 'none'}`);
  if (report.warnings.length) {
    console.log('- Warnings:');
    for (const w of report.warnings) console.log(`  * ${w}`);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/doctor.mjs [--json] [--strict]');
    process.exit(0);
  }
  const report = await runDoctor();
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHuman(report);
  }
  const exitOk = args.includes('--strict') ? report.ready : report.toolOk;
  process.exit(exitOk ? 0 : 1);
}

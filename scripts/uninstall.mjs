#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDataDir } from '../src/shared/config.mjs';
import { PLUGIN_ID } from '../src/shared/constants.mjs';
import {
  extractOwnedAtomicTmpBase,
  isOwnedCorruptWalFile,
  isOwnedOutboxWalPayload,
  isOwnedRehydrateStatePayload,
  isOwnedShredTempFile,
} from '../src/shared/ownership.mjs';
import {
  assertProtectedPathBase,
  getDefaultTargetDir,
  lstatOrNull,
  withBusyRetry,
} from './install-guard.mjs';

const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;
const KNOWN_ROOT_DATA_FILES = new Set([
  'config.json',
  'runtime.lock.json',
  'diagnostics.json',
  'outcomes.json',
  'telemetry.json',
  'auto-compact.log',
  'auto-compact.log.1',
]);
const KNOWN_ROOT_TMP_RE =
  /^\.(?:config\.json|runtime\.lock\.json|diagnostics\.json|outcomes\.json|telemetry\.json|auto-compact\.log|auto-compact\.log\.1)\.(?:(?:ac\.)?tmp\.\d+(?:\.[a-f0-9]+)?|ac\.shred\.\d+\.[a-f0-9]+)$/;
const KNOWN_ROOT_LOCK_DIR = '.runtime.lock.json.acquire.lock';
const KNOWN_PLUGIN_SUBDIRS = new Set(['outbox', 'rehydrate-state']);
const SAFE_SUBDIR_JSON_RE = /^(?!\.)[a-zA-Z0-9._-]+\.json$/;

export { getDefaultTargetDir };

function isKnownRootDataEntry(name) {
  return KNOWN_ROOT_DATA_FILES.has(name) || KNOWN_ROOT_TMP_RE.test(name);
}

function isOwnedSubdirJson(subdirName, entryPath, expectedFileName = '') {
  try {
    const parsed = JSON.parse(readFileSync(entryPath, 'utf8'));
    if (subdirName === 'outbox') return isOwnedOutboxWalPayload(parsed, expectedFileName);
    if (subdirName === 'rehydrate-state') return isOwnedRehydrateStatePayload(parsed);
  } catch {
    return false;
  }
  return false;
}

export function assertSafeRemovalPath(
  rawPath,
  { explicit = false, kind = 'target', label = 'target directory', repoRoot } = {},
) {
  const resolved = assertProtectedPathBase(rawPath, { label, repoRoot });
  const base = process.platform === 'win32' ? basename(resolved).toLowerCase() : basename(resolved);
  if (!explicit && base !== PLUGIN_ID) {
    throw new Error(
      `Refusing to remove ${label} "${resolved}": basename must be "${PLUGIN_ID}" unless explicitly specified.`,
    );
  }

  const st = lstatOrNull(resolved);
  if (st) {
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlink ${label}: "${resolved}"`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to remove non-directory ${label}: "${resolved}"`);
    }
    if (kind === 'target') {
      if (lstatOrNull(join(resolved, '.git'))) {
        throw new Error(`Refusing to remove ${label} "${resolved}": directory contains .git repository metadata.`);
      }
      const manifestPath = join(resolved, 'plugin.json');
      const mSt = lstatOrNull(manifestPath);
      let manifestName = '';
      if (mSt && mSt.isFile() && !mSt.isSymbolicLink()) {
        try {
          manifestName = String(JSON.parse(readFileSync(manifestPath, 'utf8'))?.name || '');
        } catch {}
      }
      if (manifestName !== PLUGIN_ID) {
        throw new Error(
          `Refusing to remove ${label} "${resolved}": missing matching ${PLUGIN_ID} plugin.json ownership manifest.`,
        );
      }
    }
  }
  return resolved;
}

function removeTargetDir(resolvedPath, retryDelaysMs) {
  const st = lstatOrNull(resolvedPath);
  if (!st) return false;
  withBusyRetry(() => rmSync(resolvedPath, { recursive: true, force: true }), { retryDelaysMs });
  return true;
}

function purgeKnownSubdir(subdirName, subPath, retryDelaysMs) {
  const st = lstatOrNull(subPath);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return;

  const toDelete = [];
  for (const entry of readdirSync(subPath)) {
    const entryPath = join(subPath, entry);
    const entryStat = lstatOrNull(entryPath);
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isFile()) continue;

    if (SAFE_SUBDIR_JSON_RE.test(entry)) {
      if (isOwnedSubdirJson(subdirName, entryPath, entry)) {
        toDelete.push(entryPath);
      }
      continue;
    }
    if (
      subdirName === 'outbox' &&
      (isOwnedCorruptWalFile(entry, entryPath) || isOwnedShredTempFile(entry, entryPath))
    ) {
      toDelete.push(entryPath);
      continue;
    }
    const tmpBase = extractOwnedAtomicTmpBase(entry);
    if (tmpBase && isOwnedSubdirJson(subdirName, entryPath, tmpBase)) {
      toDelete.push(entryPath);
    }
  }

  for (const targetFile of toDelete) {
    withBusyRetry(() => unlinkSync(targetFile), { retryDelaysMs });
  }
  if (readdirSync(subPath).length === 0) {
    withBusyRetry(() => rmdirSync(subPath), { retryDelaysMs });
  }
}

function purgeDataDirSafely(resolvedData, retryDelaysMs) {
  const st = lstatOrNull(resolvedData);
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to purge unsafe plugin data path: "${resolvedData}"`);
  }

  for (const entry of readdirSync(resolvedData)) {
    const full = join(resolvedData, entry);
    const est = lstatOrNull(full);
    if (!est || est.isSymbolicLink()) continue;
    if (est.isDirectory() && KNOWN_PLUGIN_SUBDIRS.has(entry)) {
      purgeKnownSubdir(entry, full, retryDelaysMs);
    } else if (est.isDirectory() && entry === KNOWN_ROOT_LOCK_DIR) {
      withBusyRetry(() => rmSync(full, { recursive: true, force: true }), { retryDelaysMs });
    } else if (est.isFile() && isKnownRootDataEntry(entry)) {
      withBusyRetry(() => unlinkSync(full), { retryDelaysMs });
    }
  }

  if (readdirSync(resolvedData).length === 0) {
    withBusyRetry(() => rmdirSync(resolvedData), { retryDelaysMs });
    return true;
  }
  return false;
}

export async function bestEffortDisposeAll({
  timeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS,
  env = process.env,
  purgeBackups = false,
} = {}) {
  if (typeof globalThis.fetch !== 'function' || typeof globalThis.WebSocket !== 'function') {
    return { ok: false, disposed: 0, failed: 0, timedOut: false, reason: 'missing-fetch-or-websocket' };
  }
  const sidecarMainPath = resolve(dirname(fileURLToPath(import.meta.url)), '../sidecars/auto-compact/main.mjs');
  if (!existsSync(sidecarMainPath)) {
    return { ok: true, disposed: 0, failed: 0, timedOut: false, reason: 'no-sidecar-entry' };
  }

  let timer = null;
  try {
    const disposePromise = import(pathToFileURL(sidecarMainPath).href)
      .then(mod => {
        if (typeof mod?.runDisposeAll !== 'function') {
          return { ok: true, disposed: 0, failed: 0, timedOut: false, reason: 'no-dispose-hook' };
        }
        return mod.runDisposeAll({ env, purgeBackups });
      })
      .then(res => ({
        ok: Boolean(res?.ok),
        disposed: Number.isFinite(res?.disposed) ? res.disposed : 0,
        failed: Number.isFinite(res?.failed) ? res.failed : 0,
        timedOut: false,
        reason: String(res?.reason || ''),
      }))
      .catch(err => ({
        ok: false,
        disposed: 0,
        failed: 0,
        timedOut: false,
        reason: String(err?.message || err),
      }));

    const timeoutPromise = new Promise(resolveTimeout => {
      timer = setTimeout(() => {
        resolveTimeout({ ok: false, disposed: 0, failed: 0, timedOut: true, reason: 'dispose-timeout' });
      }, timeoutMs);
      timer.unref?.();
    });

    return await Promise.race([disposePromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function uninstallPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  explicitTargetDir = false,
  dataDir,
  explicitDataDir = false,
  purgeData = false,
  env = process.env,
  disposeTimeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS,
  skipDispose = false,
  retryDelaysMs = [40, 80, 160, 320],
} = {}) {
  const effectiveDataDir = dataDir === undefined ? resolveDataDir({ env }) : dataDir;
  const resolvedTarget = assertSafeRemovalPath(targetDir, {
    explicit: explicitTargetDir,
    kind: 'target',
    label: 'plugin directory',
    repoRoot,
  });

  const resolvedData = purgeData
    ? assertSafeRemovalPath(effectiveDataDir, {
        explicit: explicitDataDir,
        kind: 'data',
        label: 'plugin data directory',
        repoRoot,
      })
    : resolve(effectiveDataDir);

  // Remove installed plugin files first so any running sidecar sees manifest removal and exits.
  const targetRemoved = removeTargetDir(resolvedTarget, retryDelaysMs);

  const disposeResult = skipDispose
    ? { ok: true, disposed: 0, failed: 0, timedOut: false, reason: 'skipped' }
    : await bestEffortDisposeAll({ timeoutMs: disposeTimeoutMs, env, purgeBackups: purgeData });

  const dataRemoved = purgeData ? purgeDataDirSafely(resolvedData, retryDelaysMs) : false;

  return {
    disposeResult,
    targetDir: resolvedTarget,
    targetRemoved,
    dataDir: resolvedData,
    purgeData,
    dataRemoved,
  };
}

function parseCliArgs(argv) {
  let targetDir = getDefaultTargetDir();
  let explicitTargetDir = false;
  let dataDir = resolveDataDir();
  let explicitDataDir = false;
  let purgeData = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--purge-data') {
      purgeData = true;
    } else if (arg === '--target-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) throw new Error('Option --target-dir requires a directory path.');
      targetDir = val;
      explicitTargetDir = true;
      i += 1;
    } else if (arg.startsWith('--target-dir=')) {
      const val = arg.slice('--target-dir='.length);
      if (!val) throw new Error('Option --target-dir requires a directory path.');
      targetDir = val;
      explicitTargetDir = true;
    } else if (arg === '--data-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) throw new Error('Option --data-dir requires a directory path.');
      dataDir = val;
      explicitDataDir = true;
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) throw new Error('Option --data-dir requires a directory path.');
      dataDir = val;
      explicitDataDir = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { targetDir, explicitTargetDir, dataDir, explicitDataDir, purgeData, help };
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
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node scripts/uninstall.mjs [--target-dir <dir>] [--data-dir <dir>] [--purge-data]');
      process.exit(0);
    }
    const res = await uninstallPlugin(opts);
    console.log(
      res.targetRemoved
        ? `Removed plugin directory: ${res.targetDir}`
        : `Plugin directory not found (already removed): ${res.targetDir}`,
    );
    if (res.purgeData) {
      console.log(
        res.dataRemoved
          ? `Removed plugin data directory: ${res.dataDir}`
          : `Cleared plugin data entries under: ${res.dataDir}`,
      );
    } else {
      console.log(`Preserved plugin data directory: ${res.dataDir} (pass --purge-data to remove).`);
    }
  } catch (err) {
    console.error(`Uninstall failed: ${err?.message || err}`);
    process.exit(1);
  }
}

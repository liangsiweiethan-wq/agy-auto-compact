#!/usr/bin/env node
import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ID, resolveDataDir } from '../lib/config.mjs';
import { runDisposeAll } from '../sidecars/auto-compact/main.mjs';

const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;
const KNOWN_DATA_ENTRIES = new Set(['config.json', 'runtime.lock.json', 'auto-compact.log', 'auto-compact.log.1']);

function isKnownDataEntry(name) {
  if (KNOWN_DATA_ENTRIES.has(name)) return true;
  return name.startsWith('.config.json.tmp.') || name.startsWith('.runtime.lock.json.');
}

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
}

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function isSameOrAncestor(candidateDir, childDir) {
  const rel = relative(candidateDir, childDir);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function assertSafeRemovalPath(rawPath, { explicit = false, kind = 'target', label = 'target directory', repoRoot } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`Refusing to remove empty ${label}.`);
  }
  const resolved = resolve(rawPath);
  const root = parse(resolved).root;
  const resolvedHome = resolve(homedir());
  const resolvedTmp = resolve(tmpdir());
  const resolvedRepo = repoRoot ? resolve(repoRoot) : null;

  if (resolved === root || dirname(resolved) === root) {
    throw new Error(`Refusing to remove root or top-level system path for ${label}: "${resolved}"`);
  }
  if (resolved === resolvedHome || resolved === resolvedTmp) {
    throw new Error(`Refusing to remove home or temp root directory for ${label}: "${resolved}"`);
  }
  const protectedDirs = [
    join(resolvedHome, '.gemini'),
    join(resolvedHome, '.gemini', 'config'),
    join(resolvedHome, '.gemini', 'config', 'plugins'),
    join(resolvedHome, '.gemini', 'antigravity'),
    join(resolvedHome, '.gemini', 'antigravity', 'plugin_data'),
  ];
  if (protectedDirs.includes(resolved)) {
    throw new Error(`Refusing to remove shared Antigravity directory for ${label}: "${resolved}"`);
  }
  const powertoolsDir = join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-powertools');
  const powertoolsDataDir = join(resolvedHome, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools');
  if (
    isSameOrAncestor(powertoolsDir, resolved) ||
    isSameOrAncestor(powertoolsDataDir, resolved) ||
    resolved.split(sep).includes('agy-powertools')
  ) {
    throw new Error(`Refusing to remove agy-powertools directory for ${label}: "${resolved}"`);
  }
  if (resolvedRepo && isSameOrAncestor(resolved, resolvedRepo)) {
    throw new Error(`Refusing to remove repository or its ancestor for ${label}: "${resolved}"`);
  }
  if (!explicit && basename(resolved) !== PLUGIN_ID) {
    throw new Error(
      `Refusing to remove ${label} "${resolved}": basename must be "${PLUGIN_ID}" unless explicitly specified.`,
    );
  }

  const st = lstatOrNull(resolved);
  if (st && st.isDirectory() && !st.isSymbolicLink()) {
    const entries = readdirSync(resolved);
    if (kind === 'target' && entries.length > 0) {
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
    } else if (kind === 'data' && basename(resolved) !== PLUGIN_ID && entries.some(e => !isKnownDataEntry(e))) {
      throw new Error(
        `Refusing to purge ${label} "${resolved}": directory contains unrecognized files.`,
      );
    }
  }
  return resolved;
}

export async function bestEffortDisposeAll({
  timeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS,
  env = process.env,
  purgeBackups = false,
} = {}) {
  if (typeof globalThis.fetch !== 'function' || typeof globalThis.WebSocket !== 'function') {
    return { ok: false, disposed: 0, failed: 0, timedOut: false, reason: 'missing-fetch-or-websocket' };
  }

  let timer = null;
  try {
    const disposePromise = Promise.resolve()
      .then(() => runDisposeAll({ env, purgeBackups }))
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
        resolveTimeout({ ok: false, disposed: 0, timedOut: true, reason: 'dispose-timeout' });
      }, timeoutMs);
      timer.unref?.();
    });

    return await Promise.race([disposePromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function removeExactPath(resolvedPath) {
  const st = lstatOrNull(resolvedPath);
  if (!st) return false;
  if (st.isSymbolicLink()) {
    rmSync(resolvedPath, { force: true });
    return true;
  }
  rmSync(resolvedPath, { recursive: true, force: true });
  return true;
}

export async function uninstallPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  explicitTargetDir = false,
  dataDir = resolveDataDir(),
  explicitDataDir = false,
  purgeData = false,
  env = process.env,
  disposeTimeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS,
} = {}) {
  const resolvedTarget = assertSafeRemovalPath(targetDir, {
    explicit: explicitTargetDir,
    kind: 'target',
    label: 'plugin directory',
    repoRoot,
  });

  const resolvedData = purgeData
    ? assertSafeRemovalPath(dataDir, {
      explicit: explicitDataDir,
      kind: 'data',
      label: 'plugin data directory',
      repoRoot,
    })
    : resolve(dataDir);

  // Remove plugin files first so any running sidecar sees manifest removal and stops instead of re-injecting.
  const targetRemoved = removeExactPath(resolvedTarget);

  // Best-effort unload of active renderer listeners (and browser draft backups if --purge-data).
  const disposeResult = await bestEffortDisposeAll({
    timeoutMs: disposeTimeoutMs,
    env,
    purgeBackups: purgeData,
  });

  const dataRemoved = purgeData ? removeExactPath(resolvedData) : false;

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
      if (!val || val.startsWith('-')) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
      explicitTargetDir = true;
      i += 1;
    } else if (arg.startsWith('--target-dir=')) {
      const val = arg.slice('--target-dir='.length);
      if (!val) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
      explicitTargetDir = true;
    } else if (arg === '--data-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('Option --data-dir requires a directory path.');
      }
      dataDir = val;
      explicitDataDir = true;
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) {
        throw new Error('Option --data-dir requires a directory path.');
      }
      dataDir = val;
      explicitDataDir = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { targetDir, explicitTargetDir, dataDir, explicitDataDir, purgeData, help };
}

function printHelp() {
  console.log([
    `Uninstall ${PLUGIN_ID} and unload active renderer listeners.`,
    '',
    'Usage:',
    '  node scripts/uninstall.mjs [--target-dir <dir>] [--data-dir <dir>] [--purge-data]',
    '',
    'Options:',
    `  --target-dir <dir>  Plugin directory to remove (default: ${getDefaultTargetDir()})`,
    `  --data-dir <dir>    Plugin data directory for --purge-data (default: ${resolveDataDir()})`,
    '  --purge-data        Also remove plugin_data config, lockfile, and logs',
    '  -h, --help          Show this help message',
  ].join('\n'));
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }

    const res = await uninstallPlugin(opts);
    const { disposeResult } = res;
    if (disposeResult.ok && disposeResult.disposed > 0) {
      console.log(`Renderer cleanup: disposed ${disposeResult.disposed} active Hub target(s).`);
    } else if (disposeResult.reason === 'no-devtools-port') {
      console.log('Renderer cleanup: Antigravity DevTools port not active (skipped).');
    } else if (disposeResult.timedOut) {
      console.log('Renderer cleanup: timed out after 5s (continued uninstall).');
    } else if (disposeResult.ok) {
      console.log('Renderer cleanup: no active Hub targets needed disposal.');
    } else {
      console.log(`Renderer cleanup: best-effort dispose skipped (${disposeResult.reason || 'unavailable'}).`);
    }

    if (res.targetRemoved) {
      console.log(`Removed plugin directory: ${res.targetDir}`);
    } else {
      console.log(`Plugin directory not found (already removed): ${res.targetDir}`);
    }

    if (res.purgeData) {
      if (res.dataRemoved) {
        console.log(`Removed plugin data directory: ${res.dataDir}`);
      } else {
        console.log(`Plugin data directory not found (already removed): ${res.dataDir}`);
      }
    } else {
      console.log(`Preserved plugin data directory: ${res.dataDir} (pass --purge-data to remove).`);
    }

    console.log('');
    console.log('Note: If Antigravity was busy or running during uninstall, reload the window or restart Antigravity to ensure all renderer listeners and sidecar processes are cleared.');

    if (disposeResult.timedOut) {
      process.exit(0);
    }
  } catch (err) {
    console.error(`Uninstall failed: ${err?.message || err}`);
    process.exit(1);
  }
}

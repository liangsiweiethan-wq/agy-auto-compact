#!/usr/bin/env node
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ID } from '../src/shared/constants.mjs';
import {
  FORBIDDEN_NESTED_DIRS,
  copyEntryStrict,
  validateSourceTree,
} from './install-fs.mjs';
import {
  MAX_MANIFEST_BYTES,
  PLUGIN_NAME_RE,
  assertProtectedPathBase,
  assertTargetOwnership,
  getDefaultTargetDir,
  isPlainObject,
  lstatOrNull,
  matchesDirIdentity,
  validateHooksManifest,
  validatePluginManifest,
  withBusyRetry,
} from './install-guard.mjs';

const require = createRequire(import.meta.url);

export { MAX_MANIFEST_BYTES, PLUGIN_NAME_RE, getDefaultTargetDir, validateHooksManifest, validatePluginManifest };

export const REQUIRED_RUNTIME_ENTRIES = Object.freeze([
  'plugin.json',
  'hooks.json',
  'package.json',
  'sidecars',
  'src',
  'assets',
]);
export const OPTIONAL_RUNTIME_ENTRIES = Object.freeze([
  'LICENSE',
  'README.md',
  'README_EN.md',
  'SECURITY.md',
  'CHANGELOG.md',
]);
export const RUNTIME_ENTRIES = Object.freeze([
  ...REQUIRED_RUNTIME_ENTRIES,
  ...OPTIONAL_RUNTIME_ENTRIES,
]);

export function checkNodeEnvironment(opts = {}) {
  const versions = Object.hasOwn(opts, 'versions') ? opts.versions : process.versions;
  const fetchImpl = Object.hasOwn(opts, 'fetchImpl') ? opts.fetchImpl : globalThis.fetch;
  const WebSocketImpl = Object.hasOwn(opts, 'WebSocketImpl') ? opts.WebSocketImpl : globalThis.WebSocket;
  const errors = [];
  const rawVersion = String(versions?.node || '');
  const parts = rawVersion.split('.').map(Number);
  const major = parts[0];
  const minor = parts[1];

  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 22 || (major === 22 && minor < 17)) {
    errors.push(`Node.js >= 22.17.0 is required (detected: ${rawVersion || 'unknown'}).`);
  }
  if (typeof fetchImpl !== 'function') {
    errors.push('Global fetch() is required (available by default in Node.js >= 22).');
  }
  if (typeof WebSocketImpl !== 'function') {
    errors.push('Global WebSocket is required (available by default in Node.js >= 22).');
  }

  let sqliteMod = Object.hasOwn(opts, 'sqlite') ? opts.sqlite : null;
  if (!sqliteMod) {
    try {
      sqliteMod = require('node:sqlite');
    } catch (err) {
      errors.push(`Built-in node:sqlite module is required (${err?.message || err}).`);
    }
  }
  if (sqliteMod && typeof sqliteMod.DatabaseSync !== 'function') {
    errors.push('Built-in node:sqlite module must export DatabaseSync.');
  }

  return { ok: errors.length === 0, nodeVersion: rawVersion, errors };
}

function validateSidecarManifest(sidecarPath) {
  const st = lstatOrNull(sidecarPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Missing or invalid sidecar.json at "${sidecarPath}"`);
  }
  const parsed = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  if (
    !isPlainObject(parsed) ||
    parsed.command !== 'node' ||
    !Array.isArray(parsed.args) ||
    !parsed.args.includes('main.mjs')
  ) {
    throw new Error(`Invalid sidecar.json at "${sidecarPath}": must specify command "node" and args ["main.mjs"].`);
  }
}

function verifyInstalledPayload(targetRoot) {
  const verified = validatePluginManifest(join(targetRoot, 'plugin.json'));
  validateHooksManifest(join(targetRoot, 'hooks.json'));
  validateSidecarManifest(join(targetRoot, 'sidecars', 'auto-compact', 'sidecar.json'));

  const requiredFiles = [
    join(targetRoot, 'package.json'),
    join(targetRoot, 'assets', 'logo.svg'),
    join(targetRoot, 'sidecars', 'auto-compact', 'main.mjs'),
    join(targetRoot, 'src', 'hook', 'pre-invocation.mjs'),
    join(targetRoot, 'src', 'shared', 'constants.mjs'),
    join(targetRoot, 'src', 'renderer', 'bundle.mjs'),
    join(targetRoot, 'src', 'ui', 'aux-server.mjs'),
    join(targetRoot, 'src', 'ui', 'assets', 'index.html'),
  ];
  for (const requiredFile of requiredFiles) {
    const st = lstatOrNull(requiredFile);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Post-install verification failed: missing regular file "${requiredFile}"`);
    }
  }
  for (const forbidden of FORBIDDEN_NESTED_DIRS) {
    if (lstatOrNull(join(targetRoot, forbidden))) {
      throw new Error(`Post-install verification failed: unexpected non-runtime entry "${forbidden}"`);
    }
  }
  return verified;
}

export function installPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  envCheckOpts = {},
  retryDelaysMs = [40, 80, 160, 320],
} = {}) {
  const envCheck = checkNodeEnvironment(envCheckOpts);
  if (!envCheck.ok) {
    throw new Error(`Environment check failed:\n- ${envCheck.errors.join('\n- ')}`);
  }

  const resolvedRepo = resolve(repoRoot);
  const resolvedTarget = assertProtectedPathBase(targetDir, { label: 'target directory', repoRoot: resolvedRepo });
  assertTargetOwnership(resolvedTarget);

  validatePluginManifest(join(resolvedRepo, 'plugin.json'));
  validateHooksManifest(join(resolvedRepo, 'hooks.json'));

  const entriesToCopy = [];
  for (const entry of REQUIRED_RUNTIME_ENTRIES) {
    const src = join(resolvedRepo, entry);
    if (!lstatOrNull(src)) {
      throw new Error(`Missing required runtime entry in repository: "${entry}"`);
    }
    validateSourceTree(src, entry);
    entriesToCopy.push({ entry, src });
  }
  for (const entry of OPTIONAL_RUNTIME_ENTRIES) {
    const src = join(resolvedRepo, entry);
    if (!lstatOrNull(src)) continue;
    validateSourceTree(src, entry);
    entriesToCopy.push({ entry, src });
  }

  const parentDir = dirname(resolvedTarget);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = mkdtempSync(join(parentDir, `.tmp-install-${process.pid}-`));
  const stagingStat = lstatSync(stagingDir, { bigint: true });
  const stagingIdentity = { dev: stagingStat.dev, ino: stagingStat.ino };
  let backupDir = null;

  try {
    for (const { entry, src } of entriesToCopy) {
      copyEntryStrict(src, join(stagingDir, entry), entry);
    }
    verifyInstalledPayload(stagingDir);
    if (!matchesDirIdentity(stagingDir, stagingIdentity)) {
      throw new Error(`Staging directory identity changed before swap: "${stagingDir}"`);
    }

    const existingTargetId = assertTargetOwnership(resolvedTarget);
    if (existingTargetId) {
      backupDir = join(
        parentDir,
        `.tmp-backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      withBusyRetry(() => renameSync(resolvedTarget, backupDir), { retryDelaysMs });
      try {
        assertTargetOwnership(backupDir, {
          expectedDev: existingTargetId.dev,
          expectedIno: existingTargetId.ino,
        });
      } catch (ownershipErr) {
        if (matchesDirIdentity(backupDir, existingTargetId) && !lstatOrNull(resolvedTarget)) {
          try {
            withBusyRetry(() => renameSync(backupDir, resolvedTarget), { retryDelaysMs });
          } catch (rollbackErr) {
            throw new Error(
              `Backup ownership check failed (${ownershipErr?.message}); rollback also failed (${rollbackErr?.message}). Preserved "${backupDir}".`,
            );
          }
          throw new Error(`Aborted install after backup ownership failure; restored "${resolvedTarget}".`);
        }
        throw new Error(`Aborted install; preserved backup at "${backupDir}": ${ownershipErr?.message}`);
      }
    }

    let verified;
    let swapped = false;
    try {
      withBusyRetry(() => renameSync(stagingDir, resolvedTarget), { retryDelaysMs });
      swapped = true;
      if (!matchesDirIdentity(resolvedTarget, stagingIdentity)) {
        throw new Error(`Post-swap directory identity mismatch at "${resolvedTarget}".`);
      }
      verified = verifyInstalledPayload(resolvedTarget);
      if (!matchesDirIdentity(resolvedTarget, stagingIdentity)) {
        throw new Error(`Post-verify directory identity mismatch at "${resolvedTarget}".`);
      }
    } catch (swapErr) {
      const targetIsOurs = swapped && matchesDirIdentity(resolvedTarget, stagingIdentity);
      if (backupDir && lstatOrNull(backupDir)) {
        let rollbackErrMsg = '';
        try {
          if (swapped && targetIsOurs) {
            if (!lstatOrNull(stagingDir)) {
              withBusyRetry(() => renameSync(resolvedTarget, stagingDir), { retryDelaysMs });
            } else {
              withBusyRetry(() => rmSync(resolvedTarget, { recursive: true, force: true }), { retryDelaysMs });
            }
          }
          if (!lstatOrNull(resolvedTarget) && matchesDirIdentity(backupDir, existingTargetId)) {
            withBusyRetry(() => renameSync(backupDir, resolvedTarget), { retryDelaysMs });
          } else {
            rollbackErrMsg = `cannot restore "${resolvedTarget}" cleanly`;
          }
        } catch (err) {
          rollbackErrMsg = err?.message || String(err);
        }
        if (rollbackErrMsg) {
          throw new Error(`${swapErr?.message}; rollback failed (${rollbackErrMsg}). Preserved "${backupDir}".`);
        }
      } else if (targetIsOurs) {
        try {
          withBusyRetry(() => rmSync(resolvedTarget, { recursive: true, force: true }), { retryDelaysMs });
        } catch {}
      }
      throw swapErr;
    }

    if (backupDir && matchesDirIdentity(backupDir, existingTargetId)) {
      withBusyRetry(() => rmSync(backupDir, { recursive: true, force: true }), { retryDelaysMs });
    }

    return {
      targetDir: resolvedTarget,
      manifest: verified.manifest,
      manifestBytes: verified.size,
      copiedEntries: entriesToCopy.map(item => item.entry),
    };
  } finally {
    if (matchesDirIdentity(stagingDir, stagingIdentity)) {
      withBusyRetry(() => rmSync(stagingDir, { recursive: true, force: true }), { retryDelaysMs });
    }
  }
}

function parseCliArgs(argv) {
  let targetDir = getDefaultTargetDir();
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--target-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) throw new Error('Option --target-dir requires a directory path.');
      targetDir = val;
      i += 1;
    } else if (arg.startsWith('--target-dir=')) {
      const val = arg.slice('--target-dir='.length);
      if (!val) throw new Error('Option --target-dir requires a directory path.');
      targetDir = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { targetDir, help };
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
    const { targetDir, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log(`Usage: node scripts/install.mjs [--target-dir <dir>] (default: ${getDefaultTargetDir()})`);
      process.exit(0);
    }
    const result = installPlugin({ targetDir });
    console.log(`Installed ${result.manifest.name}@${result.manifest.version}`);
    console.log(`Target path: ${result.targetDir}`);
    console.log(`Copied runtime entries: ${result.copiedEntries.join(', ')}`);
    console.log(`Verified plugin.json (${result.manifestBytes} bytes).`);
    console.log('');
    console.log('Next steps:');
    console.log('1. Restart Antigravity so the hook and sidecar are loaded.');
    console.log('2. Run "npm run doctor" after Antigravity starts to verify live health.');
  } catch (err) {
    console.error(`Install failed: ${err?.message || err}`);
    process.exit(1);
  }
}

#!/usr/bin/env node
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ID } from '../lib/config.mjs';

export const PLUGIN_NAME_RE = /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/;
export const MAX_MANIFEST_BYTES = 32 * 1024;
export const REQUIRED_RUNTIME_ENTRIES = Object.freeze([
  'plugin.json',
  'package.json',
  'sidecars',
  'lib',
]);
export const OPTIONAL_RUNTIME_ENTRIES = Object.freeze([
  'LICENSE',
  'README.md',
  'README_EN.md',
  'SECURITY.md',
]);
export const RUNTIME_ENTRIES = Object.freeze([
  ...REQUIRED_RUNTIME_ENTRIES,
  ...OPTIONAL_RUNTIME_ENTRIES,
]);

const SKIPPED_NESTED_FILES = new Set(['.DS_Store']);
const FORBIDDEN_NESTED_DIRS = new Set(['.git', '.github', 'node_modules', 'test', 'scripts', 'tmp', 'dist-bundle']);
const FORBIDDEN_FILE_SUFFIXES = ['.log'];

function isSkippedOrExcludedFile(name) {
  return SKIPPED_NESTED_FILES.has(name) || FORBIDDEN_FILE_SUFFIXES.some(ext => name.endsWith(ext));
}

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
}

export function checkNodeEnvironment(opts = {}) {
  const versions = Object.hasOwn(opts, 'versions') ? opts.versions : process.versions;
  const fetchImpl = Object.hasOwn(opts, 'fetchImpl') ? opts.fetchImpl : globalThis.fetch;
  const WebSocketImpl = Object.hasOwn(opts, 'WebSocketImpl') ? opts.WebSocketImpl : globalThis.WebSocket;
  const errors = [];
  const rawVersion = String(versions?.node || '');
  const parts = rawVersion.split('.').map(Number);
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  if (!Number.isInteger(major) || major < 22 || (major === 22 && minor < 4)) {
    errors.push(`Node.js >= 22.4.0 is required (detected: ${rawVersion || 'unknown'}).`);
  }
  if (typeof fetchImpl !== 'function') {
    errors.push('Global fetch() is required (available by default in Node.js >= 22).');
  }
  if (typeof WebSocketImpl !== 'function') {
    errors.push('Global WebSocket is required (available by default in Node.js >= 22).');
  }
  return { ok: errors.length === 0, nodeVersion: rawVersion, errors };
}

export function validatePluginManifest(manifestPath) {
  let st;
  try {
    st = lstatSync(manifestPath);
  } catch (err) {
    throw new Error(`Missing plugin manifest at "${manifestPath}": ${err?.message || err}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`plugin.json must not be a symlink: "${manifestPath}"`);
  }
  if (!st.isFile()) {
    throw new Error(`plugin.json must be a regular file: "${manifestPath}"`);
  }
  if (st.size >= MAX_MANIFEST_BYTES) {
    throw new Error(`plugin.json must be smaller than ${MAX_MANIFEST_BYTES} bytes (got ${st.size} bytes).`);
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`plugin.json contains invalid JSON: ${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('plugin.json root must be a JSON object.');
  }
  if (typeof parsed.name !== 'string' || !PLUGIN_NAME_RE.test(parsed.name)) {
    throw new Error(
      `plugin.json "name" must match ${PLUGIN_NAME_RE} (got ${JSON.stringify(parsed.name)}).`,
    );
  }
  return { manifest: parsed, size: st.size };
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

function assertSafeTargetDir(targetDir, repoRoot) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    throw new Error('Target directory must be a non-empty path.');
  }
  const resolvedTarget = resolve(targetDir);
  const resolvedRepo = resolve(repoRoot);
  const resolvedHome = resolve(homedir());
  const root = parse(resolvedTarget).root;

  if (resolvedTarget === root) {
    throw new Error(`Refusing to install into filesystem root: "${resolvedTarget}"`);
  }
  if (resolvedTarget === resolvedHome) {
    throw new Error(`Refusing to install directly into home directory: "${resolvedTarget}"`);
  }
  const protectedDirs = [
    join(resolvedHome, '.gemini'),
    join(resolvedHome, '.gemini', 'config'),
    join(resolvedHome, '.gemini', 'config', 'plugins'),
    join(resolvedHome, '.gemini', 'antigravity'),
    join(resolvedHome, '.gemini', 'antigravity', 'plugin_data'),
  ];
  if (protectedDirs.includes(resolvedTarget)) {
    throw new Error(`Refusing to install directly into shared Antigravity directory: "${resolvedTarget}"`);
  }
  const powertoolsDir = join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-powertools');
  if (isSameOrAncestor(powertoolsDir, resolvedTarget) || resolvedTarget.split(sep).includes('agy-powertools')) {
    throw new Error(`Refusing to install into agy-powertools directory: "${resolvedTarget}"`);
  }
  if (isSameOrAncestor(resolvedTarget, resolvedRepo)) {
    throw new Error(`Refusing to install into repository or its ancestor: "${resolvedTarget}"`);
  }

  const existing = lstatOrNull(resolvedTarget);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing symlink target directory: "${resolvedTarget}"`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`Target path exists and is not a directory: "${resolvedTarget}"`);
    }
    const existingEntries = readdirSync(resolvedTarget);
    if (existingEntries.length > 0) {
      const destManifest = join(resolvedTarget, 'plugin.json');
      try {
        const verified = validatePluginManifest(destManifest);
        if (verified.manifest.name !== PLUGIN_ID) {
          throw new Error(`unexpected plugin name ${verified.manifest.name}`);
        }
      } catch (err) {
        throw new Error(
          `Refusing to overwrite existing non-empty directory without matching ${PLUGIN_ID} plugin.json ("${resolvedTarget}"): ${err?.message || err}`,
        );
      }
    }
  }
  return resolvedTarget;
}

function validateSourceTree(srcPath, relLabel) {
  const st = lstatSync(srcPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink in source payload: "${relLabel}"`);
  }
  if (st.isDirectory()) {
    for (const name of readdirSync(srcPath)) {
      const childPath = join(srcPath, name);
      const childLabel = `${relLabel}/${name}`;
      const childStat = lstatSync(childPath);
      if (childStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink in source payload: "${childLabel}"`);
      }
      if (isSkippedOrExcludedFile(name)) {
        if (FORBIDDEN_FILE_SUFFIXES.some(ext => name.endsWith(ext))) {
          throw new Error(`Refusing non-runtime log file inside source payload: "${childLabel}"`);
        }
        continue;
      }
      if (FORBIDDEN_NESTED_DIRS.has(name)) {
        throw new Error(`Refusing non-runtime entry inside source payload: "${childLabel}"`);
      }
      validateSourceTree(childPath, childLabel);
    }
    return;
  }
  if (!st.isFile()) {
    throw new Error(`Refusing unsupported file type in source payload: "${relLabel}"`);
  }
}

function copyEntryStrict(srcPath, destPath, relLabel) {
  const srcStat = lstatSync(srcPath);
  if (srcStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink during copy: "${relLabel}"`);
  }
  const destStat = lstatOrNull(destPath);
  if (destStat && destStat.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink at destination: "${destPath}"`);
  }

  if (srcStat.isDirectory()) {
    mkdirSync(destPath, { recursive: true });
    for (const name of readdirSync(srcPath)) {
      const childSrc = join(srcPath, name);
      const childStat = lstatSync(childSrc);
      if (childStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink during copy: "${relLabel}/${name}"`);
      }
      if (isSkippedOrExcludedFile(name)) continue;
      copyEntryStrict(childSrc, join(destPath, name), `${relLabel}/${name}`);
    }
    return;
  }

  if (!srcStat.isFile()) {
    throw new Error(`Refusing non-regular file during copy: "${relLabel}"`);
  }
  mkdirSync(dirname(destPath), { recursive: true });
  copyFileSync(srcPath, destPath);
}

export function installPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
} = {}) {
  const envCheck = checkNodeEnvironment();
  if (!envCheck.ok) {
    throw new Error(`Environment check failed:\n- ${envCheck.errors.join('\n- ')}`);
  }

  const resolvedRepo = resolve(repoRoot);
  const resolvedTarget = assertSafeTargetDir(targetDir, resolvedRepo);

  // Validate source manifest before touching destination.
  validatePluginManifest(join(resolvedRepo, 'plugin.json'));

  const entriesToCopy = [];
  for (const entry of REQUIRED_RUNTIME_ENTRIES) {
    const src = join(resolvedRepo, entry);
    const st = lstatOrNull(src);
    if (!st) {
      throw new Error(`Missing required runtime entry in repository: "${entry}"`);
    }
    validateSourceTree(src, entry);
    entriesToCopy.push({ entry, src, isDir: st.isDirectory() });
  }
  for (const entry of OPTIONAL_RUNTIME_ENTRIES) {
    const src = join(resolvedRepo, entry);
    const st = lstatOrNull(src);
    if (!st) continue;
    validateSourceTree(src, entry);
    entriesToCopy.push({ entry, src, isDir: st.isDirectory() });
  }

  mkdirSync(resolvedTarget, { recursive: true });

  for (const { entry, src, isDir } of entriesToCopy) {
    const dest = join(resolvedTarget, entry);
    const destStat = lstatOrNull(dest);
    if (destStat) {
      if (destStat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink at destination: "${dest}"`);
      }
      if (isDir) {
        rmSync(dest, { recursive: true, force: true });
      }
    }
    copyEntryStrict(src, dest, entry);
  }

  const verified = validatePluginManifest(join(resolvedTarget, 'plugin.json'));
  const sidecarManifest = join(resolvedTarget, 'sidecars', 'auto-compact', 'sidecar.json');
  const sidecarEntry = join(resolvedTarget, 'sidecars', 'auto-compact', 'main.mjs');
  for (const requiredOut of [sidecarManifest, sidecarEntry]) {
    const st = lstatOrNull(requiredOut);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Post-install verification failed: missing regular file "${requiredOut}"`);
    }
  }

  return {
    targetDir: resolvedTarget,
    manifest: verified.manifest,
    manifestBytes: verified.size,
    copiedEntries: entriesToCopy.map(item => item.entry),
  };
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
      if (!val || val.startsWith('-')) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
      i += 1;
    } else if (arg.startsWith('--target-dir=')) {
      const val = arg.slice('--target-dir='.length);
      if (!val) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { targetDir, help };
}

function printHelp() {
  console.log([
    `Install ${PLUGIN_ID} into an Antigravity plugins directory.`,
    '',
    'Usage:',
    '  node scripts/install.mjs [--target-dir <dir>]',
    '',
    'Options:',
    `  --target-dir <dir>  Custom installation directory (default: ${getDefaultTargetDir()})`,
    '  -h, --help          Show this help message',
  ].join('\n'));
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    const { targetDir, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      printHelp();
      process.exit(0);
    }
    const result = installPlugin({ targetDir });
    console.log(`Installed ${result.manifest.name}@${result.manifest.version}`);
    console.log(`Target path: ${result.targetDir}`);
    console.log(`Copied runtime entries: ${result.copiedEntries.join(', ')}`);
    console.log(`Verified plugin.json (${result.manifestBytes} bytes).`);
    console.log('');
    console.log('Next steps:');
    console.log('1. Restart Antigravity so the companion plugin and sidecar are loaded.');
    console.log('2. Optional: run "npm run probe" after Antigravity starts to verify CDP connectivity.');
  } catch (err) {
    console.error(`Install failed: ${err?.message || err}`);
    process.exit(1);
  }
}

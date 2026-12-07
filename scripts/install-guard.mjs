import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { PLUGIN_ID } from '../src/shared/constants.mjs';

export const PLUGIN_NAME_RE = /^agy-[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_MANIFEST_BYTES = 32 * 1024;
export const FORBIDDEN_DATA_FILE_SUFFIXES = Object.freeze([
  '.log',
  '.jsonl',
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.db',
]);

export function hasForbiddenSuffix(name) {
  const lower = String(name || '').toLowerCase();
  return FORBIDDEN_DATA_FILE_SUFFIXES.some(ext => lower.endsWith(ext));
}

export function normalizePathForCompare(targetPath) {
  const resolved = resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
}

export function lstatOrNull(targetPath, opts = undefined) {
  try {
    return lstatSync(targetPath, opts);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function isSameOrAncestor(candidateDir, childDir) {
  const normCandidate = normalizePathForCompare(candidateDir);
  const normChild = normalizePathForCompare(childDir);
  const rel = relative(normCandidate, normChild);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function getRealIdentity(targetPath) {
  try {
    const real = realpathSync(targetPath);
    const st = statSync(real);
    return `${String(st.dev)}:${String(st.ino)}`;
  } catch {
    return null;
  }
}

export function collectAncestorIdentities(targetPath) {
  const identities = new Set();
  let probe = resolve(targetPath);
  while (true) {
    const id = getRealIdentity(probe);
    if (id) identities.add(id);
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return identities;
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
  if (!isPlainObject(parsed)) {
    throw new Error('plugin.json root must be a JSON object.');
  }
  if (typeof parsed.name !== 'string' || !PLUGIN_NAME_RE.test(parsed.name) || parsed.name !== PLUGIN_ID) {
    throw new Error(`plugin.json "name" must equal "${PLUGIN_ID}" (got ${JSON.stringify(parsed.name)}).`);
  }
  if (typeof parsed.version !== 'string' || !/^\d+\.\d+\.\d+/.test(parsed.version)) {
    throw new Error(`plugin.json "version" must be a semver string (got ${JSON.stringify(parsed.version)}).`);
  }
  return { manifest: parsed, size: st.size };
}

export function validateHooksManifest(hooksPath) {
  const st = lstatOrNull(hooksPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Missing or invalid regular file hooks.json at "${hooksPath}"`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(hooksPath, 'utf8'));
  } catch (err) {
    throw new Error(`hooks.json contains invalid JSON: ${err?.message || err}`);
  }
  const group = parsed?.[PLUGIN_ID];
  if (!isPlainObject(parsed) || !isPlainObject(group) || !Array.isArray(group.PreInvocation)) {
    throw new Error(`hooks.json must define "${PLUGIN_ID}.PreInvocation" array.`);
  }
  const hasHook = group.PreInvocation.some(
    entry =>
      isPlainObject(entry) &&
      entry.type === 'command' &&
      typeof entry.command === 'string' &&
      entry.command.includes('pre-invocation.mjs'),
  );
  if (!hasHook) {
    throw new Error('hooks.json PreInvocation must invoke "./src/hook/pre-invocation.mjs".');
  }
  return parsed;
}

export function assertProtectedPathBase(rawPath, { label = 'directory', repoRoot } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`Refusing empty ${label}.`);
  }
  const resolved = resolve(rawPath);
  const normResolved = normalizePathForCompare(resolved);
  const root = parse(resolved).root;
  const resolvedHome = resolve(homedir());
  const resolvedTmp = resolve(tmpdir());
  const resolvedRepo = repoRoot ? resolve(repoRoot) : null;

  if (
    normResolved === normalizePathForCompare(root) ||
    normalizePathForCompare(dirname(resolved)) === normalizePathForCompare(root)
  ) {
    throw new Error(`Refusing root or top-level system path for ${label}: "${resolved}"`);
  }
  if (
    normResolved === normalizePathForCompare(resolvedHome) ||
    normResolved === normalizePathForCompare(resolvedTmp)
  ) {
    throw new Error(`Refusing home or temp root directory for ${label}: "${resolved}"`);
  }

  const protectedDirs = [
    join(resolvedHome, '.gemini'),
    join(resolvedHome, '.gemini', 'config'),
    join(resolvedHome, '.gemini', 'config', 'plugins'),
    join(resolvedHome, '.gemini', 'antigravity'),
    join(resolvedHome, '.gemini', 'antigravity', 'plugin_data'),
    join(resolvedHome, '.gemini', 'antigravity', 'brain'),
    join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-powertools'),
    join(resolvedHome, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'),
    join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-transcript-search'),
    join(resolvedHome, '.gemini', 'antigravity', 'plugin_data', 'agy-transcript-search'),
  ];
  if (protectedDirs.some(dir => isSameOrAncestor(dir, resolved) && normalizePathForCompare(dir) === normResolved)) {
    throw new Error(`Refusing shared or sibling plugin directory for ${label}: "${resolved}"`);
  }
  const siblingPlugins = ['agy-powertools', 'agy-transcript-search'];
  for (const sibling of siblingPlugins) {
    const pDir = join(resolvedHome, '.gemini', 'config', 'plugins', sibling);
    const dDir = join(resolvedHome, '.gemini', 'antigravity', 'plugin_data', sibling);
    if (isSameOrAncestor(pDir, resolved) || isSameOrAncestor(dDir, resolved)) {
      throw new Error(`Refusing protected sibling plugin directory for ${label}: "${resolved}"`);
    }
  }

  if (resolvedRepo && (isSameOrAncestor(resolved, resolvedRepo) || isSameOrAncestor(resolvedRepo, resolved))) {
    throw new Error(
      `Refusing repository, its subdirectory, or its ancestor for ${label}: "${resolved}"`,
    );
  }
  const repoId = resolvedRepo ? getRealIdentity(resolvedRepo) : null;
  if (repoId && collectAncestorIdentities(resolved).has(repoId)) {
    throw new Error(`Refusing path inside source repository tree for ${label}: "${resolved}"`);
  }
  const targetId = getRealIdentity(resolved);
  if (targetId && resolvedRepo && collectAncestorIdentities(resolvedRepo).has(targetId)) {
    throw new Error(`Refusing path that is an ancestor of source repository for ${label}: "${resolved}"`);
  }

  return resolved;
}

export function matchesDirIdentity(dirPath, identity) {
  if (!identity) return false;
  const cur = lstatOrNull(dirPath, { bigint: true });
  return Boolean(
    cur &&
      !cur.isSymbolicLink() &&
      cur.isDirectory() &&
      cur.dev === identity.dev &&
      cur.ino === identity.ino,
  );
}

export function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, Math.round(ms));
}

export function withBusyRetry(fn, { retryDelaysMs = [40, 80, 160, 320] } = {}) {
  for (let i = 0; ; i += 1) {
    try {
      return fn();
    } catch (err) {
      const code = err?.code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
      if (!retryable || i >= retryDelaysMs.length) throw err;
      sleepSyncMs(retryDelaysMs[i]);
    }
  }
}

export function assertTargetOwnership(dirPath, { expectedDev, expectedIno } = {}) {
  const existing = lstatOrNull(dirPath, { bigint: true });
  if (!existing) {
    if (expectedDev !== undefined || expectedIno !== undefined) {
      throw new Error(`Target directory disappeared before ownership verification: "${dirPath}"`);
    }
    return null;
  }
  if (existing.isSymbolicLink()) {
    throw new Error(`Refusing symlink target directory: "${dirPath}"`);
  }
  if (!existing.isDirectory()) {
    throw new Error(`Target path exists and is not a directory: "${dirPath}"`);
  }
  if (
    (expectedDev !== undefined && existing.dev !== expectedDev) ||
    (expectedIno !== undefined && existing.ino !== expectedIno)
  ) {
    throw new Error(`Directory identity mismatch at "${dirPath}" (possible concurrent swap).`);
  }
  if (lstatOrNull(join(dirPath, '.git'))) {
    throw new Error(`Refusing directory containing ".git": "${dirPath}"`);
  }
  if (readdirSync(dirPath).length > 0) {
    validatePluginManifest(join(dirPath, 'plugin.json'));
  }
  return { dev: existing.dev, ino: existing.ino };
}

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const MAC_HOME_RE = new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'Users', '[^/\\s"\':]+'].join('\\/'), 'g');
const LINUX_HOME_RE = new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'home', '[A-Za-z0-9._-]+'].join('\\/'), 'g');
const WIN_HOME_RE = new RegExp('[A-Za-z]:\\\\+' + 'Users' + '\\\\+[^\\\\\\s"\':]+', 'gi');
const SECRET_QUERY_RE = /([?&](?:token|csrf|csrfToken|key|secret)=)[^&\s]+/gi;
const BEARER_RE = new RegExp('\\b' + 'Bea' + 'rer\\s+[A-Za-z0-9._-]+', 'gi');
const API_KEY_RE = new RegExp('\\b(?:' + 'sk' + '-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|' + 'gh' + '[op]_[A-Za-z0-9]{12,}|' + 'AI' + 'za[A-Za-z0-9_-]{16,})', 'g');

export function isLoopbackUrl(rawUrl, { protocols = ['http:', 'https:', 'ws:', 'wss:'] } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) return false;
    if (!protocols.includes(parsed.protocol)) return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function clampInt(val, fallback, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function nowMs() {
  return Date.now();
}

export function createDefaultClock() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: id => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: id => clearInterval(id),
  };
}

export function safeErrorMessage(errOrMsg, maxLen = 240) {
  const raw = errOrMsg instanceof Error
    ? (errOrMsg.message || errOrMsg.name || 'Error')
    : String(errOrMsg ?? '');
  const sanitized = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(MAC_HOME_RE, '~')
    .replace(LINUX_HOME_RE, '~')
    .replace(WIN_HOME_RE, '~')
    .replace(SECRET_QUERY_RE, '$1[redacted]')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(API_KEY_RE, '[redacted-key]')
    .trim();
  if (!sanitized) return 'unknown-error';
  return sanitized.length > maxLen ? sanitized.slice(0, maxLen) + '...' : sanitized;
}

export function snapshotFileState(filePath) {
  try {
    const st = statSync(filePath);
    const buf = readFileSync(filePath);
    return {
      exists: true,
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false };
    return null;
  }
}

export function fileStatesEqual(a, b) {
  if (!a || !b || a.exists !== b.exists) return false;
  if (!a.exists) return true;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.sha256 === b.sha256;
}

export function writeFileAtomic(filePath, data, mode = 0o600, opts = undefined) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.${basename(filePath)}.ac.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let fd = null;
  try {
    fd = openSync(tmpPath, 'w', mode);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    if (typeof opts?.beforeRename === 'function') opts.beforeRename();
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
  if (process.platform !== 'win32') {
    let dirFd = null;
    try {
      dirFd = openSync(dir, 'r');
      fsyncSync(dirFd);
    } catch {
      // Best-effort directory fsync.
    } finally {
      if (dirFd !== null) {
        try { closeSync(dirFd); } catch {}
      }
    }
  }
}

export function shredAndUnlink(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile()) {
    try {
      rmSync(filePath, { force: true });
      return true;
    } catch {
      return false;
    }
  }
  const shredPath = join(
    dirname(filePath),
    `.${basename(filePath)}.ac.shred.${process.pid}.${randomBytes(4).toString('hex')}`,
  );
  try {
    renameSync(filePath, shredPath);
  } catch {
    return false;
  }
  if (st.size > 0) {
    let fd = null;
    try {
      fd = openSync(shredPath, 'r+');
      const chunkSize = Math.min(st.size, 64 * 1024);
      const zeros = Buffer.alloc(chunkSize, 0);
      let written = 0;
      while (written < st.size) {
        const len = Math.min(chunkSize, st.size - written);
        written += writeSync(fd, zeros, 0, len, written);
      }
      try { fsyncSync(fd); } catch {}
    } catch {
      // Best-effort overwrite before unlink after rename isolated live path.
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  }
  try {
    rmSync(shredPath, { force: true });
  } catch {}
  return true;
}

function formatCompactTokens(tokens) {
  return `${Math.round(tokens / 1000)}k`;
}

export function formatUsageText(usage) {
  if (!usage || typeof usage !== 'object') return '--';
  const hasPct = Number.isFinite(usage.usedPercent);
  const hasUsed = Number.isFinite(usage.usedTokens);
  const hasMax = Number.isFinite(usage.maxTokens) && usage.maxTokens > 0;
  const parts = [];
  if (hasPct) {
    parts.push(`${Math.round(usage.usedPercent * 10) / 10}%`);
  }
  if (hasUsed && hasMax) {
    parts.push(`${formatCompactTokens(usage.usedTokens)}/${formatCompactTokens(usage.maxTokens)}`);
  } else if (hasUsed) {
    parts.push(formatCompactTokens(usage.usedTokens));
  }
  return parts.length ? parts.join(' \u00B7 ') : '--';
}

function collectMjsFiles(rootDir, currentDir, out) {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectMjsFiles(rootDir, full, out);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      const rel = relative(rootDir, full).split('\\').join('/');
      out.push({ rel, full });
    }
  }
}

export function computeDirHash(dir) {
  const hash = createHash('sha256');
  if (!dir || !existsSync(dir)) {
    return hash.update('missing-dir').digest('hex').slice(0, 16);
  }
  const files = [];
  collectMjsFiles(dir, dir, files);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const file of files) {
    hash.update(file.rel);
    hash.update('\0');
    hash.update(readFileSync(file.full));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

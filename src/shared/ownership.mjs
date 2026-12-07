import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';

export const VALID_WAL_STATUSES = new Set([
  'queued',
  'sending',
  'sent',
  'unknown',
  'failed',
  'expired',
  'needs-manual',
]);

const CORRUPT_WAL_RE = /^((?!\.)[a-zA-Z0-9._-]+\.json)\.corrupt\.\d+$/;
const SHRED_TMP_RE = /^\.((?!\.)[a-zA-Z0-9._-]+\.json)\.ac\.shred\.\d+\.[a-f0-9]+$/;
const ATOMIC_TMP_RE = /^\.((?!\.)[a-zA-Z0-9._-]+\.json)\.(?:ac\.)?tmp\.\d+(?:\.[a-f0-9]+)?$/;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function safeWalFileName(cascadeId) {
  const raw = String(cascadeId || '').trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'session';
  if (safe === raw && raw !== '.' && raw !== '..') return `${safe}.json`;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${safe}-${digest}.json`;
}

export function isOwnedOutboxWalPayload(parsed, fileName = '') {
  if (!isPlainObject(parsed)) return false;
  const cid = String(parsed.cascadeId || parsed.originCascadeId || '').trim();
  if (!cid) return false;
  if (fileName && fileName !== safeWalFileName(cid)) return false;
  if (!Array.isArray(parsed.items) || parsed.items.length === 0) return false;
  return parsed.items.every((it) => {
    if (!isPlainObject(it)) return false;
    if (typeof it.clientMessageId !== 'string' || !it.clientMessageId) return false;
    if (it.originCascadeId !== undefined && String(it.originCascadeId).trim() !== cid) return false;
    if (it.status !== undefined && !VALID_WAL_STATUSES.has(it.status)) return false;
    return Number.isFinite(it.createdAt) || Number.isFinite(it.expiresAt) || Number.isFinite(it.savedAt);
  });
}

const MAX_OWNERSHIP_JSON_BYTES = 4 * 1024 * 1024;

export function isOwnedCorruptWalFile(entryName, entryPath) {
  const m = String(entryName || '').match(CORRUPT_WAL_RE);
  if (!m || !entryPath) return false;
  try {
    const st = lstatSync(entryPath);
    if (!st.isFile() || st.size > MAX_OWNERSHIP_JSON_BYTES) return false;
    const text = readFileSync(entryPath, 'utf8');
    try {
      return isOwnedOutboxWalPayload(JSON.parse(text), m[1]);
    } catch {
      if (!/"items"\s*:\s*\[/.test(text) || !text.includes('"clientMessageId"')) return false;
      const cidMatch = text.match(/"(?:cascadeId|originCascadeId)"\s*:\s*"([^"\\]+)"/);
      return Boolean(cidMatch && safeWalFileName(cidMatch[1].trim()) === m[1]);
    }
  } catch {
    return false;
  }
}

export function isOwnedShredTempFile(entryName, entryPath) {
  const m = String(entryName || '').match(SHRED_TMP_RE);
  if (!m || !entryPath) return false;
  let fd = null;
  try {
    const st = lstatSync(entryPath);
    if (!st.isFile()) return false;
    if (st.size === 0) return true;
    fd = openSync(entryPath, 'r');
    const chunk = Buffer.alloc(Math.min(65536, st.size));
    let offset = 0;
    let firstNonZero = -1;
    let tailBuf = Buffer.alloc(0);
    while (offset < st.size) {
      const toRead = Math.min(chunk.length, st.size - offset);
      const read = readSync(fd, chunk, 0, toRead, offset);
      if (read <= 0) break;
      let seg = chunk.subarray(0, read);
      if (firstNonZero === -1) {
        for (let i = 0; i < read; i += 1) {
          if (chunk[i] !== 0) {
            firstNonZero = offset + i;
            seg = chunk.subarray(i, read);
            break;
          }
        }
      }
      if (firstNonZero > 0) {
        const merged = Buffer.concat([tailBuf, Buffer.from(seg)]);
        tailBuf = merged.length > 262144 ? merged.subarray(merged.length - 262144) : merged;
      }
      offset += read;
    }
    if (firstNonZero === -1 && offset === st.size) return true;
    if (firstNonZero === 0) {
      if (st.size > MAX_OWNERSHIP_JSON_BYTES) return false;
      try {
        const parsed = JSON.parse(readFileSync(entryPath, 'utf8'));
        return isOwnedOutboxWalPayload(parsed, m[1]) || isOwnedRehydrateStatePayload(parsed);
      } catch {
        return false;
      }
    }
    const text = tailBuf.toString('utf8');
    if (text.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        return isOwnedOutboxWalPayload(parsed, m[1]) || isOwnedRehydrateStatePayload(parsed);
      } catch {}
    }
    const walStRe = /"status"\s*:\s*"(?:queued|sending|sent|unknown|failed|expired|needs-manual)"/;
    const isWalTail = walStRe.test(text) && /"pluginId"\s*:\s*"agy-auto-compact"/.test(text);
    const isStateTail = /"last_rehydrated_checkpoint"\s*:/.test(text) && /"compaction_count"\s*:/.test(text);
    return isWalTail || isStateTail;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function extractOwnedAtomicTmpBase(entryName) {
  const m = String(entryName || '').match(ATOMIC_TMP_RE);
  return m ? m[1] : null;
}

export function isOwnedRehydrateStatePayload(parsed) {
  if (!isPlainObject(parsed)) return false;
  if (!Number.isFinite(parsed.checked_offset) || parsed.checked_offset < 0) return false;
  if (!Object.hasOwn(parsed, 'last_rehydrated_checkpoint')) return false;
  const lastCp = parsed.last_rehydrated_checkpoint;
  if (lastCp !== null && (!Number.isInteger(lastCp) || lastCp < 0)) return false;
  if (!Number.isInteger(parsed.compaction_count) || parsed.compaction_count < 0) return false;
  return typeof parsed.active_tokens === 'number' || Object.hasOwn(parsed, 'warned_tier');
}

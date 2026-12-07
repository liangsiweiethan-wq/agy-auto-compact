import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { PLUGIN_ID } from '../shared/constants.mjs';
import {
  extractOwnedAtomicTmpBase,
  isOwnedCorruptWalFile,
  isOwnedOutboxWalPayload,
  isOwnedShredTempFile,
  safeWalFileName,
} from '../shared/ownership.mjs';
import { createDefaultClock, safeErrorMessage, shredAndUnlink, writeFileAtomic } from '../shared/util.mjs';
import {
  buildTextOrScopeItemsFromSnapshot,
  isValidContextScopeItem,
  toWireContextScopeItem,
} from './lexical-items.mjs';

export { buildTextOrScopeItemsFromSnapshot, isValidContextScopeItem, toWireContextScopeItem };

export function createOutboxWal({
  pluginDataDir,
  clock = createDefaultClock(),
  persistOutboxWal = true,
  defaultTtlMs = 600_000,
} = {}) {
  const outboxDir = pluginDataDir ? resolve(pluginDataDir, 'outbox') : '';
  const queues = new Map();
  const claimedIds = new Set();
  let persist = Boolean(persistOutboxWal) && Boolean(outboxDir);

  const walPathFor = (cascadeId) => {
    if (!outboxDir) return '';
    const candidate = resolve(outboxDir, safeWalFileName(cascadeId));
    if (!candidate.startsWith(outboxDir + sep)) {
      throw new Error('Invalid outbox WAL path');
    }
    return candidate;
  };

  const tryParseJsonFile = (full) => {
    try {
      return { ok: true, parsed: JSON.parse(readFileSync(full, 'utf8')) };
    } catch {
      return { ok: false, parsed: null };
    }
  };

  const persistCandidateList = (cascadeId, list) => {
    if (!persist) return { ok: true };
    const filePath = walPathFor(cascadeId);
    if (!filePath) return { ok: true };
    try {
      if (existsSync(filePath)) {
        const existing = tryParseJsonFile(filePath);
        if (existing.ok && !isOwnedOutboxWalPayload(existing.parsed, basename(filePath))) {
          return { ok: false, reason: 'foreign-file-conflict' };
        }
      }
      if (list.length === 0) {
        if (existsSync(filePath) && !shredAndUnlink(filePath)) {
          return { ok: false, reason: 'wal-unlink-failed' };
        }
        return { ok: true };
      }
      writeFileAtomic(
        filePath,
        JSON.stringify({ schemaVersion: 2, cascadeId, items: list, pluginId: PLUGIN_ID }, null, 2) + '\n',
        0o600,
      );
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: safeErrorMessage(err) };
    }
  };

  const shredAllDisk = () => {
    if (!outboxDir || !existsSync(outboxDir)) return;
    try {
      const entries = readdirSync(outboxDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = join(outboxDir, entry.name);
        if (entry.name.endsWith('.json')) {
          const res = tryParseJsonFile(full);
          if (res.ok && isOwnedOutboxWalPayload(res.parsed, entry.name)) {
            shredAndUnlink(full);
          }
          continue;
        }
        if (isOwnedCorruptWalFile(entry.name, full)) {
          shredAndUnlink(full);
          continue;
        }
        if (isOwnedShredTempFile(entry.name, full)) {
          shredAndUnlink(full);
          continue;
        }
        const tmpBase = extractOwnedAtomicTmpBase(entry.name);
        if (!tmpBase) continue;
        const res = tryParseJsonFile(full);
        if (res.ok && isOwnedOutboxWalPayload(res.parsed, tmpBase)) {
          shredAndUnlink(full);
        }
      }
    } catch {}
  };

  const sweepShredTemps = () => {
    if (!outboxDir || !existsSync(outboxDir)) return;
    try {
      for (const entry of readdirSync(outboxDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const full = join(outboxDir, entry.name);
        if (isOwnedShredTempFile(entry.name, full)) {
          shredAndUnlink(full);
        }
      }
    } catch {}
  };

  const quarantineCorrupt = (full, now) => {
    try { chmodSync(full, 0o600); } catch {}
    try {
      renameSync(full, `${full}.corrupt.${now}`);
    } catch {
      // Leave original file intact on transient rename failure.
    }
  };

  return {
    get persistOutboxWal() {
      return persist;
    },
    tryClaim(clientMessageId) {
      if (!clientMessageId || claimedIds.has(clientMessageId)) return false;
      claimedIds.add(clientMessageId);
      return true;
    },
    releaseClaim(clientMessageId) {
      if (clientMessageId) claimedIds.delete(clientMessageId);
    },
    isClaimed(clientMessageId) {
      return Boolean(clientMessageId && claimedIds.has(clientMessageId));
    },
    setPersistOutboxWal(enabled) {
      const nextPersist = Boolean(enabled) && Boolean(outboxDir);
      if (!nextPersist) {
        persist = false;
        shredAllDisk();
        return;
      }
      persist = true;
      for (const [cid, list] of queues.entries()) {
        persistCandidateList(cid, list);
      }
    },
    loadFromDisk() {
      if (!persist) {
        shredAllDisk();
        return 0;
      }
      if (!outboxDir || !existsSync(outboxDir)) return 0;
      const now = clock.now();
      let loadedCount = 0;
      for (const entry of readdirSync(outboxDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const full = join(outboxDir, entry.name);
        let rawText;
        try {
          rawText = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          quarantineCorrupt(full, now);
          continue;
        }
        if (!isOwnedOutboxWalPayload(parsed, entry.name)) {
          continue;
        }
        const cid = String(parsed.cascadeId || parsed.originCascadeId || '').trim();
        const kept = [];
        for (const item of parsed.items) {
          if (item.status === 'sent') continue;
          const isExpired = Number.isFinite(item.expiresAt) && now >= item.expiresAt;
          const nextStatus = isExpired
            ? 'expired'
            : (item.status === 'sending' ? 'unknown' : (item.status || 'queued'));
          const hasZeroRetry = item.retryCount === 0;
          const isLegacyInDoubt = item.rpcAcceptedOrAmbiguous === undefined &&
            !item.sentViaCdpAt &&
            item.cdpDispatchState !== 'pre-submit-failed' &&
            (item.status === 'unknown' ||
              item.status === 'sending' ||
              ((item.status === 'expired' || item.status === 'needs-manual') && !hasZeroRetry) ||
              (Number(item.retryCount) > 0 && item.status !== 'failed'));
          kept.push({
            ...item,
            status: nextStatus,
            ...(isLegacyInDoubt ? { rpcAcceptedOrAmbiguous: true } : {}),
            ...(isExpired && !item.lastError ? { lastError: 'ttl-expired' } : {}),
          });
        }
        persistCandidateList(cid, kept);
        if (kept.length > 0) {
          queues.set(cid, kept);
          loadedCount += kept.length;
        } else {
          queues.delete(cid);
        }
      }
      sweepShredTemps();
      return loadedCount;
    },
    enqueue(cascadeId, draft, { ttlMs = defaultTtlMs } = {}) {
      if (!cascadeId) return { ok: false, reason: 'missing-cascade-id' };
      const existingList = queues.get(cascadeId) || [];
      if (draft?.clientMessageId) {
        const dup = existingList.find(it => it.clientMessageId === draft.clientMessageId);
        if (dup) return { ok: true, item: dup, deduplicated: true };
      }
      const built = buildTextOrScopeItemsFromSnapshot(draft);
      if (!built.ok) return { ok: false, reason: built.reason };
      const media = Array.isArray(draft?.media?.items)
        ? draft.media.items
        : (Array.isArray(draft?.media) ? draft.media : []);
      if (built.items.length === 0 && media.length === 0) {
        return { ok: false, reason: 'empty-draft' };
      }
      const createdAt = clock.now();
      const item = {
        clientMessageId: draft?.clientMessageId || randomUUID(),
        originCascadeId: cascadeId,
        text: String(draft?.text || ''),
        items: built.items,
        lexicalJSON: draft?.lexicalJSON || null,
        media,
        createdAt,
        expiresAt: createdAt + Math.max(1_000, Number(ttlMs) || defaultTtlMs),
        status: 'queued',
        lastError: '',
        retryCount: 0,
      };
      const candidateList = [...existingList, item];
      const diskRes = persistCandidateList(cascadeId, candidateList);
      if (!diskRes.ok) return { ok: false, reason: diskRes.reason };
      queues.set(cascadeId, candidateList);
      return { ok: true, item };
    },
    updateStatus(cascadeId, clientMessageId, patch = {}) {
      const list = queues.get(cascadeId);
      if (!list) return null;
      const idx = list.findIndex(it => it.clientMessageId === clientMessageId);
      if (idx === -1) return null;
      const updated = { ...list[idx], ...patch };
      const candidateList = list.map((it, i) => (i === idx ? updated : it));
      const diskRes = persistCandidateList(cascadeId, candidateList);
      if (!diskRes.ok) return null;
      queues.set(cascadeId, candidateList);
      return updated;
    },
    markSentAndPurge(cascadeId, clientMessageId) {
      const list = queues.get(cascadeId);
      if (!list) return false;
      const next = list.filter(it => it.clientMessageId !== clientMessageId);
      if (next.length === list.length) return false;
      const diskRes = persistCandidateList(cascadeId, next);
      if (!diskRes.ok) return false;
      if (next.length === 0) queues.delete(cascadeId);
      else queues.set(cascadeId, next);
      return true;
    },
    discard(cascadeId, clientMessageId) {
      return this.markSentAndPurge(cascadeId, clientMessageId);
    },
    pruneExpired(now = clock.now()) {
      const newlyExpired = [];
      for (const [cid, list] of queues.entries()) {
        const next = [];
        const candidatesExpired = [];
        let changed = false;
        for (const it of list) {
          if (it.status === 'sent') {
            changed = true;
            continue;
          }
          if (it.status !== 'expired' && Number.isFinite(it.expiresAt) && now >= it.expiresAt) {
            const marked = { ...it, status: 'expired', lastError: 'ttl-expired' };
            next.push(marked);
            candidatesExpired.push(marked);
            changed = true;
          } else {
            next.push(it);
          }
        }
        if (changed) {
          const diskRes = persistCandidateList(cid, next);
          if (!diskRes.ok) continue;
          newlyExpired.push(...candidatesExpired);
          if (next.length === 0) queues.delete(cid);
          else queues.set(cid, next);
        }
      }
      return newlyExpired;
    },
    getQueue(cascadeId) {
      return [...(queues.get(cascadeId) || [])];
    },
    listAll() {
      const out = [];
      for (const list of queues.values()) out.push(...list);
      return out;
    },
  };
}

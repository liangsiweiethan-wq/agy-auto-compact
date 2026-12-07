import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  classifyCheckpoint,
  decodeGeneration,
  decodeWorkspaceMetadata,
  fields,
  first,
  milliseconds,
} from './protobuf.mjs';

let DatabaseSync = null;
try {
  const mod = process.getBuiltinModule?.('node:sqlite')
    || createRequire(import.meta.url)('node:sqlite');
  DatabaseSync = mod?.DatabaseSync || null;
} catch {
  DatabaseSync = null;
}

const DB_CACHE_LIMIT = 64;
const cache = new Map();
const SAFE_CID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function fileStamp(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

export function walFileStamp(walPath) {
  try {
    const st = statSync(walPath);
    return st.size > 0 ? `${st.mtimeMs}:${st.size}` : '';
  } catch (err) {
    return ['ENOENT', 'ENOTDIR'].includes(err?.code) ? '' : null;
  }
}

function readGenerations(db) {
  const generations = [];
  try {
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
      try {
        generations.push({ index: row.idx, ...decodeGeneration(row.data) });
      } catch {}
    }
  } catch {}
  return generations;
}

function readCheckpointsAndTimes(db) {
  const times = new Map();
  const checkpointSteps = [];
  const checkpointRows = [];
  let stepCount = 0;
  let lastStepType = null;
  let cols = [];
  try {
    cols = db.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
  } catch {
    return { times, checkpointSteps, latestCheckpoint: null, stepCount, lastStepType };
  }
  if (!cols.length) {
    return { times, checkpointSteps, latestCheckpoint: null, stepCount, lastStepType };
  }
  const hasStepType = cols.includes('step_type');
  const hasStatus = cols.includes('status');
  const hasPayload = cols.includes('step_payload');
  const hasMetadata = cols.includes('metadata');
  const selectCols = ['idx'];
  if (hasStepType) selectCols.push('step_type');
  if (hasStatus) selectCols.push('status');
  if (hasMetadata) selectCols.push('metadata');

  const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM steps ORDER BY idx`).all();
  stepCount = rows.length;
  for (const row of rows) {
    if (hasStepType) lastStepType = row.step_type;
    let createdMs = null;
    let finishedMs = null;
    let completedMs = null;
    if (hasMetadata && row.metadata) {
      try {
        const f = fields(row.metadata);
        createdMs = milliseconds(first(f, 1));
        finishedMs = milliseconds(first(f, 7));
        completedMs = milliseconds(first(f, 8));
        times.set(row.idx, {
          createdMs,
          viewableMs: milliseconds(first(f, 6)),
          finishedMs,
          completedMs,
          startedMs: milliseconds(first(f, 32)),
        });
      } catch {}
    }
    if (hasStepType && row.step_type === 23) {
      checkpointRows.push({
        idx: row.idx,
        status: hasStatus ? row.status : null,
        completedMs: completedMs ?? finishedMs ?? createdMs ?? null,
      });
    }
  }

  let latestCheckpoint = null;
  const payloadStmt = hasPayload && checkpointRows.length
    ? db.prepare('SELECT step_payload FROM steps WHERE idx = ?')
    : null;
  for (const row of checkpointRows) {
    let stepPayload = null;
    if (payloadStmt) {
      try {
        stepPayload = payloadStmt.get(row.idx)?.step_payload ?? null;
      } catch {}
    }
    const { isCompaction, summaryTokens } = classifyCheckpoint(stepPayload, {
      status: row.status,
      hasStatus,
      hasPayload,
    });
    if (isCompaction) {
      checkpointSteps.push(row.idx);
      if (!hasStatus || row.status === 3) {
        latestCheckpoint = {
          stepIndex: row.idx,
          summaryTokens,
          completedAtMs: row.completedMs,
        };
      }
    }
  }
  return { times, checkpointSteps, latestCheckpoint, stepCount, lastStepType };
}

function readTrajectoryMeta(db) {
  const meta = {};
  try {
    const cols = db.prepare('PRAGMA table_info(trajectory_meta)').all().map(c => c.name);
    if (cols.length) {
      const rows = db.prepare('SELECT * FROM trajectory_meta').all();
      for (const row of rows) {
        if (row && typeof row === 'object') {
          if ('key' in row && 'value' in row) {
            meta[String(row.key)] = row.value;
          } else {
            Object.assign(meta, row);
          }
        }
      }
    }
  } catch {}
  let workspace = null;
  try {
    const blobRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    if (blobRow?.data) workspace = decodeWorkspaceMetadata(blobRow.data);
  } catch {}
  return { meta, workspace };
}

export function isSqliteSupported() {
  return Boolean(DatabaseSync);
}

export function clearDatabaseCache() {
  cache.clear();
}

export function readConversationDb(appDataDir, conversationId, { force = false } = {}) {
  if (!DatabaseSync || !appDataDir || !SAFE_CID_RE.test(String(conversationId || ''))) {
    return null;
  }
  const dbPath = join(appDataDir, 'conversations', `${conversationId}.db`);
  if (!existsSync(dbPath)) return null;

  const walStamp = walFileStamp(`${dbPath}-wal`);
  const stamp = walStamp === null ? null : `${fileStamp(dbPath)}|${walStamp}`;
  const cached = cache.get(dbPath);
  if (!force && stamp !== null && cached?.stamp === stamp) {
    cache.delete(dbPath);
    cache.set(dbPath, cached);
    return cached.value;
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
    const generations = readGenerations(db);
    const { times, checkpointSteps, latestCheckpoint, stepCount, lastStepType } = readCheckpointsAndTimes(db);
    const { meta, workspace } = readTrajectoryMeta(db);
    const value = {
      generations,
      times,
      checkpointSteps,
      latestCheckpoint,
      stepCount,
      lastStepType,
      meta,
      workspace,
    };
    if (stamp !== null) {
      cache.delete(dbPath);
      if (cache.size >= DB_CACHE_LIMIT) cache.delete(cache.keys().next().value);
      cache.set(dbPath, { stamp, value });
    }
    return value;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export const readDatabase = readConversationDb;

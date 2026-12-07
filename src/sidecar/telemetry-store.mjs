import { resolveAppDataDir } from '../shared/config.mjs';
import { createDefaultClock, formatUsageText } from '../shared/util.mjs';
import {
  computeModelUsage,
  isCompactionCheckpointStep,
  normalizeLsGeneration,
  normalizeRunStatus,
  parseTimestampMs,
} from './context-calc.mjs';
import { readConversationDb } from './sqlite-reader.mjs';

export { normalizeLsGeneration, normalizeRunStatus, parseTimestampMs };

const MAX_CLIENT_MSG_IDS = 128;
const MAX_IDLE_PENDING_RETRIES = 5;

function isStepNonTerminal(step) {
  if (!step || typeof step !== 'object') return false;
  const st = step.status;
  if (st === 0 || st === 1 || st === 2) return true;
  const s = String(st || '').toUpperCase();
  return Boolean(
    s && (s.includes('PENDING') || s.includes('RUNNING') || s.includes('UNSPECIFIED') || s.includes('WAITING') || s.includes('GENERATING')),
  );
}

export function createTelemetryStore({
  lsClient = null,
  appDataDir = resolveAppDataDir(),
  clock = createDefaultClock(),
  recentWindowMs = 1_800_000,
} = {}) {
  const sessions = new Map();
  const listeners = new Set();

  const ensureRecord = (cascadeId) => {
    let rec = sessions.get(cascadeId);
    if (!rec) {
      rec = {
        cascadeId,
        title: '',
        rawStatus: '',
        status: 'unknown',
        previousStatus: 'unknown',
        stepCount: 0,
        lastModifiedTimeMs: 0,
        lastUserInputTimeMs: 0,
        lastUserInputStepIndex: -1,
        latestExecutorTerminationReason: '',
        isSubtrajectory: false,
        isPlanExecute: false,
        annotations: {},
        trajectoryMetadata: {},
        genMetaOffset: 0,
        stepOffset: 0,
        pendingTailStepIdx: null,
        pendingTailIdleRetries: 0,
        detailsDirty: false,
        forceSqliteSnapshot: false,
        sqliteGenCount: 0,
        sqliteStepCount: 0,
        sqliteSnapshot: null,
        generations: [],
        checkpointSteps: [],
        latestCheckpoint: null,
        seenClientMessageIds: new Set(),
        compactedPendingSinceMs: null,
        snapshot: null,
      };
      sessions.set(cascadeId, rec);
    }
    return rec;
  };

  const applySummary = (rec, summary) => {
    rec.previousStatus = rec.status;
    rec.rawStatus = String(summary?.status || '');
    rec.status = normalizeRunStatus(rec.rawStatus);
    rec.title = String(summary?.annotations?.title || summary?.summary || rec.title || '');
    const nextSteps = Number(summary?.stepCount || rec.stepCount || 0);
    if (nextSteps !== rec.stepCount || rec.status === 'busy') {
      rec.pendingTailIdleRetries = 0;
    }
    rec.stepCount = nextSteps;
    rec.lastModifiedTimeMs = parseTimestampMs(summary?.lastModifiedTime) || rec.lastModifiedTimeMs;
    rec.lastUserInputTimeMs = parseTimestampMs(summary?.lastUserInputTime) || rec.lastUserInputTimeMs;
    if (Number.isInteger(summary?.lastUserInputStepIndex)) {
      rec.lastUserInputStepIndex = summary.lastUserInputStepIndex;
    }
    rec.latestExecutorTerminationReason = String(summary?.latestExecutorTerminationReason || '');
    rec.isPlanExecute = Boolean(summary?.annotations?.planExecute);
    rec.annotations = summary?.annotations && typeof summary.annotations === 'object'
      ? { ...summary.annotations }
      : rec.annotations;
    rec.trajectoryMetadata = summary?.trajectoryMetadata || rec.trajectoryMetadata;
    const rootCid = summary?.trajectoryMetadata?.rootConversationId;
    rec.isSubtrajectory = Boolean(rootCid && rootCid !== rec.cascadeId);
  };

  const ingestSteps = (rec, steps, baseOffset, now) => {
    let minPendingIdx = null;
    let maxNextIdx = baseOffset + steps.length;
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const idx = Number.isInteger(step?.index) ? step.index : baseOffset + i;
      if (idx + 1 > maxNextIdx) maxNextIdx = idx + 1;
      if (isStepNonTerminal(step)) {
        minPendingIdx = minPendingIdx === null ? idx : Math.min(minPendingIdx, idx);
      }
      const clientMsgId = step?.userInput?.clientMessageId || step?.step?.value?.clientMessageId || step?.clientMessageId;
      if (typeof clientMsgId === 'string' && clientMsgId) {
        if (rec.seenClientMessageIds.size >= MAX_CLIENT_MSG_IDS) {
          rec.seenClientMessageIds.delete(rec.seenClientMessageIds.values().next().value);
        }
        rec.seenClientMessageIds.add(clientMsgId);
      }
      const cp = isCompactionCheckpointStep(step);
      if (cp.isCompaction) {
        if (!rec.checkpointSteps.includes(idx)) {
          rec.checkpointSteps.push(idx);
          rec.checkpointSteps.sort((a, b) => a - b);
        }
        if (cp.isDone) {
          const prevIdx = rec.latestCheckpoint?.stepIndex ?? -1;
          if (idx >= prevIdx) {
            rec.latestCheckpoint = { stepIndex: idx, summaryTokens: cp.summaryTokens, detectedAtMs: now };
          }
        }
      }
    }
    if (steps.length > 0) {
      rec.stepOffset = Math.max(rec.stepOffset, maxNextIdx);
      if (minPendingIdx !== null) {
        if (rec.status === 'idle') {
          rec.pendingTailIdleRetries += 1;
          rec.pendingTailStepIdx = rec.pendingTailIdleRetries <= MAX_IDLE_PENDING_RETRIES ? minPendingIdx : null;
        } else {
          rec.pendingTailIdleRetries = 0;
          rec.pendingTailStepIdx = minPendingIdx;
        }
      } else {
        rec.pendingTailStepIdx = null;
        rec.pendingTailIdleRetries = 0;
      }
    } else if (rec.status === 'idle' && rec.pendingTailStepIdx !== null) {
      rec.pendingTailIdleRetries += 1;
      if (rec.pendingTailIdleRetries > MAX_IDLE_PENDING_RETRIES) rec.pendingTailStepIdx = null;
    }
  };

  const refreshPromises = new Map();

  const applySqliteFallback = (rec, now, { forceOverwrite = false } = {}) => {
    const dbData = readConversationDb(appDataDir, rec.cascadeId);
    if (!dbData) return false;
    rec.sqliteGenCount = (dbData.generations || []).length;
    rec.sqliteStepCount = dbData.stepCount || 0;
    rec.sqliteSnapshot = {
      generations: dbData.generations || [],
      checkpointSteps: dbData.checkpointSteps || [],
      latestCheckpoint: dbData.latestCheckpoint
        ? { ...dbData.latestCheckpoint, detectedAtMs: dbData.latestCheckpoint.completedAtMs || now }
        : null,
      stepCount: dbData.stepCount || 0,
    };
    if (forceOverwrite) rec.forceSqliteSnapshot = true;
    return true;
  };

  const buildSnapshot = (rec, now) => {
    const useSqlite = Boolean(rec.sqliteSnapshot && (rec.forceSqliteSnapshot || rec.generations.length === 0));
    const effective = useSqlite
      ? {
          ...rec,
          generations: rec.sqliteSnapshot.generations,
          checkpointSteps: rec.sqliteSnapshot.checkpointSteps,
          latestCheckpoint: rec.sqliteSnapshot.latestCheckpoint,
          stepCount: Math.max(rec.stepCount, rec.sqliteSnapshot.stepCount),
        }
      : rec;
    const usageInfo = computeModelUsage(effective, now);
    const snap = {
      cascadeId: rec.cascadeId,
      title: rec.title,
      rawStatus: rec.rawStatus,
      status: rec.status,
      previousStatus: rec.previousStatus,
      stepCount: effective.stepCount,
      lastModifiedTimeMs: rec.lastModifiedTimeMs,
      lastUserInputTimeMs: rec.lastUserInputTimeMs,
      lastUserInputStepIndex: rec.lastUserInputStepIndex,
      latestExecutorTerminationReason: rec.latestExecutorTerminationReason,
      isSubtrajectory: rec.isSubtrajectory,
      isPlanExecute: rec.isPlanExecute,
      annotations: rec.annotations && typeof rec.annotations === 'object' ? { ...rec.annotations } : {},
      usedTokens: usageInfo.usedTokens,
      maxTokens: usageInfo.maxTokens,
      usedPercent: usageInfo.usedPercent,
      usageText: formatUsageText(usageInfo),
      compactedPending: usageInfo.compactedPending,
      compactedPendingTimedOut: usageInfo.compactedPendingTimedOut,
      usageSource: usageInfo.source,
      modelName: usageInfo.modelName,
      role: usageInfo.role,
      compactionCount: usageInfo.compactionCount,
      checkpointSteps: [...effective.checkpointSteps],
      latestCheckpoint: effective.latestCheckpoint ? { ...effective.latestCheckpoint } : null,
      seenClientMessageIds: new Set(rec.seenClientMessageIds),
      models: usageInfo.models,
      updatedAt: now,
    };
    rec.snapshot = snap;
    return snap;
  };

  const refreshDetailsFromLs = (rec, now) => {
    if (!lsClient) return Promise.resolve(false);
    const existing = refreshPromises.get(rec.cascadeId);
    if (existing) return existing;
    const p = (async () => {
      try {
        const startGenOffset = rec.genMetaOffset;
        const startStepOffset = rec.pendingTailStepIdx !== null
          ? Math.min(rec.stepOffset, rec.pendingTailStepIdx)
          : rec.stepOffset;
        const genRes = await lsClient.getCascadeTrajectoryGeneratorMetadata({
          cascadeId: rec.cascadeId,
          generatorMetadataOffset: startGenOffset,
          includeMessages: false,
        });
        const newGens = Array.isArray(genRes?.generatorMetadata) ? genRes.generatorMetadata : [];
        if (startGenOffset === 0) rec.generations = [];
        for (let i = 0; i < newGens.length; i += 1) {
          rec.generations.push(normalizeLsGeneration(newGens[i], startGenOffset + i));
        }
        rec.genMetaOffset = startGenOffset + newGens.length;
        if (rec.generations.length > 0) rec.forceSqliteSnapshot = false;

        if (rec.stepCount > startStepOffset || startStepOffset === 0 || rec.pendingTailStepIdx !== null) {
          const stepRes = await lsClient.getCascadeTrajectorySteps({
            cascadeId: rec.cascadeId,
            stepOffset: startStepOffset,
          });
          const steps = Array.isArray(stepRes?.steps) ? stepRes.steps : [];
          ingestSteps(rec, steps, startStepOffset, now);
        }
        rec.detailsDirty = false;
        return true;
      } catch {
        rec.detailsDirty = true;
        return false;
      } finally {
        if (refreshPromises.get(rec.cascadeId) === p) refreshPromises.delete(rec.cascadeId);
      }
    })();
    refreshPromises.set(rec.cascadeId, p);
    return p;
  };

  const emit = () => {
    const all = [...sessions.values()].map(r => r.snapshot).filter(Boolean);
    for (const fn of listeners) {
      try { fn(all); } catch {}
    }
  };

  return {
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async refreshSession(cascadeId, { forceSqlite = false } = {}) {
      if (!cascadeId) return null;
      const now = clock.now();
      const rec = ensureRecord(cascadeId);
      const ok = forceSqlite ? false : await refreshDetailsFromLs(rec, now);
      if (!ok) applySqliteFallback(rec, now, { forceOverwrite: forceSqlite });
      const snap = buildSnapshot(rec, now);
      emit();
      return snap;
    },
    async refreshAll({ activeCascadeId = '' } = {}) {
      const now = clock.now();
      let summaries = null;
      if (lsClient) {
        try {
          const allRes = await lsClient.getAllCascadeTrajectories({ excludeSubtrajectories: true });
          summaries = allRes?.trajectorySummaries || null;
        } catch {
          summaries = null;
        }
      }
      if (summaries && typeof summaries === 'object') {
        const candidates = [];
        for (const [cid, summary] of Object.entries(summaries)) {
          const rec = ensureRecord(cid);
          const prevStepCount = rec.stepCount;
          applySummary(rec, summary);
          const isRecent = rec.lastModifiedTimeMs > 0 && (now - rec.lastModifiedTimeMs) <= recentWindowMs;
          const needsFetch = rec.detailsDirty
            || rec.pendingTailStepIdx !== null
            || cid === activeCascadeId
            || rec.status === 'busy'
            || rec.stepCount !== prevStepCount
            || (isRecent && rec.genMetaOffset === 0);
          if (needsFetch) {
            const prio = cid === activeCascadeId ? 0 : (rec.status === 'busy' ? 1 : 2);
            candidates.push({ rec, prio });
          } else {
            buildSnapshot(rec, now);
          }
        }
        candidates.sort((a, b) => a.prio - b.prio);
        const deadlineMs = clock.now() + 1_500;
        for (let i = 0; i < candidates.length; i += 4) {
          const batch = candidates.slice(i, i + 4);
          if (i > 0 && clock.now() > deadlineMs && batch.every(c => c.prio > 1)) {
            for (const c of candidates.slice(i)) {
              c.rec.detailsDirty = true;
              buildSnapshot(c.rec, now);
            }
            break;
          }
          await Promise.all(batch.map(async ({ rec }) => {
            const ok = await refreshDetailsFromLs(rec, now);
            if (!ok && rec.generations.length === 0) applySqliteFallback(rec, now);
            buildSnapshot(rec, now);
          }));
        }
      } else if (activeCascadeId) {
        const rec = ensureRecord(activeCascadeId);
        applySqliteFallback(rec, now);
        buildSnapshot(rec, now);
      }
      emit();
      return this.listSnapshots();
    },
    getSnapshot(cascadeId) {
      return sessions.get(cascadeId)?.snapshot || null;
    },
    listSnapshots() {
      return [...sessions.values()].map(r => r.snapshot).filter(Boolean);
    },
    hasClientMessageId(cascadeId, clientMessageId) {
      if (!cascadeId || !clientMessageId) return false;
      return Boolean(sessions.get(cascadeId)?.seenClientMessageIds.has(clientMessageId));
    },
  };
}

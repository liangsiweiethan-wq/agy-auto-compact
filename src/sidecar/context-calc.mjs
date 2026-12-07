export const COMPACTED_PENDING_DEADLOCK_MS = 60_000;

export function parseTimestampMs(ts) {
  if (ts == null) return 0;
  if (typeof ts === 'bigint') {
    const n = Number(ts);
    return Number.isFinite(n) && n > 0 ? (n > 1e12 ? Math.round(n) : Math.round(n * 1000)) : 0;
  }
  if (typeof ts === 'number') {
    if (!Number.isFinite(ts) || ts <= 0) return 0;
    return ts > 1e12 ? Math.round(ts) : Math.round(ts * 1000);
  }
  if (typeof ts === 'string') {
    const s = ts.trim();
    if (!s) return 0;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? (n > 1e12 ? Math.round(n) : Math.round(n * 1000)) : 0;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (typeof ts === 'object') {
    const sec = Number(ts.seconds);
    const nanos = Number(ts.nanos ?? 0);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.round(sec * 1000) + (Number.isFinite(nanos) ? Math.floor(nanos / 1e6) : 0);
    }
  }
  return 0;
}

export function normalizeRunStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toUpperCase();
  if (!s) return 'unknown';
  if (s.includes('CANCEL')) return 'canceling';
  if (s.includes('RUNNING') || s.includes('BUSY') || s.includes('STREAM') || s.includes('WAITING')) return 'busy';
  if (s.includes('IDLE') || s.includes('DONE') || s.includes('COMPLETE')) return 'idle';
  return 'unknown';
}

function shortModelName(name) {
  const clean = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  if (!clean) return 'unknown';
  const g4 = clean.match(/^gemini[\s-]+4[\s-]+([a-z0-9]+)/i);
  if (g4) return g4[1].toLowerCase();
  const gVer = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+(pro|flash)/i);
  if (gVer) return `${gVer[1]}-${gVer[2].toLowerCase()}`;
  return clean.replace(/-(?:high|xhigh|medium|low|trial|n)$/i, '').toLowerCase();
}

export function normalizeLsGeneration(entry, index = 0) {
  const chat = entry?.chatModel || {};
  const usage = chat?.usage || {};
  const start = chat?.chatStartMetadata || {};
  const ctxMeta = start?.contextWindowMetadata || {};
  const planExec = entry?.plannerConfig?.planExecuteConfig || entry?.plannerConfig?.planExecute || {};
  const rawModel = String(chat?.model || chat?.modelName || '');
  const modelName = String(chat?.modelDisplayName || rawModel);
  const modelEnum = Number(chat?.modelEnum || 0) || null;
  const executionModel = planExec?.executionModel || null;
  const executionModelEnum = Number(planExec?.executionModelEnum || 0) || null;
  let role = '';
  if (executionModel && (rawModel || modelName)) {
    role = (rawModel === String(executionModel) || modelName === String(executionModel)) ? 'execution' : 'planner';
  } else if (executionModelEnum && modelEnum) {
    role = modelEnum === executionModelEnum ? 'execution' : 'planner';
  }
  const hasInput = usage.inputTokens !== undefined || usage.cacheReadTokens !== undefined;
  const inputTokens = Number(usage.inputTokens || 0);
  const cacheReadTokens = Number(usage.cacheReadTokens || 0);
  const maxTokens = Number(ctxMeta.maxContextTokens || 0);
  const estUsed = Number(ctxMeta.estimatedTokensUsed || 0);
  return {
    index,
    stepIndices: Array.isArray(entry?.stepIndices) ? entry.stepIndices.map(Number).filter(Number.isFinite) : [],
    modelName,
    modelEnum,
    executionModelEnum,
    role,
    providerInputTokens: hasInput ? inputTokens + cacheReadTokens : null,
    inputTokens,
    cacheReadTokens,
    outputTokens: Number(usage.outputTokens || 0),
    context: maxTokens > 0 || estUsed > 0
      ? { usedTokens: estUsed, maxTokens: maxTokens > 0 ? maxTokens : null }
      : null,
  };
}

export function isCompactionCheckpointStep(step) {
  if (!step || typeof step !== 'object') return { isCompaction: false, isDone: false, summaryTokens: 0 };
  const isCp = step.step?.case === 'checkpoint'
    || step.type === 23
    || step.type === 'CORTEX_STEP_TYPE_CHECKPOINT'
    || Boolean(step.checkpoint);
  if (!isCp) return { isCompaction: false, isDone: false, summaryTokens: 0 };
  const cpVal = step.step?.value || step.checkpoint || {};
  if (cpVal.intentOnly === true) return { isCompaction: false, isDone: false, summaryTokens: 0 };
  const status = step.status;
  const isDone = status === 3 || status === 'CORTEX_STEP_STATUS_DONE';
  const isCleared = status === 5 || status === 'CORTEX_STEP_STATUS_CLEARED';
  if (!isDone && !isCleared) return { isCompaction: false, isDone: false, summaryTokens: 0 };
  const summary = (typeof cpVal.sessionSummary === 'string' && cpVal.sessionSummary)
    || (typeof cpVal.summary === 'string' && cpVal.summary)
    || '';
  const hasSummary = Boolean(summary.trim());
  const summaryTokens = hasSummary ? Math.max(500, Math.ceil(summary.length / 3.5)) : 0;
  if (isCleared) {
    const hasNonSummaryFields = !hasSummary && Object.keys(cpVal).some(k => cpVal[k] !== undefined && k !== 'intentOnly');
    if (hasNonSummaryFields) return { isCompaction: false, isDone: false, summaryTokens: 0 };
    return { isCompaction: true, isDone: false, summaryTokens };
  }
  return { isCompaction: hasSummary, isDone: hasSummary, summaryTokens };
}

export function computeModelUsage(record, now) {
  const gens = record.generations || [];
  const valid = gens.filter(g => (g.providerInputTokens > 0 || g.context?.usedTokens > 0));
  const hasOrchestrator = Boolean(record.isPlanExecute)
    || valid.some(g => g.role === 'execution' || g.role === 'planner' || /orchestrator/i.test(g.modelName));

  const perModel = new Map();
  let lastGen = null;
  let lastKey = '';
  for (const g of valid) {
    const used = g.providerInputTokens > 0 ? g.providerInputTokens : (g.context?.usedTokens ?? 0);
    const rawMax = g.context?.maxTokens > 0 ? g.context.maxTokens : null;
    const role = hasOrchestrator ? (g.role || 'planner') : '';
    const key = `${role}:${shortModelName(g.modelName)}`;
    const prev = perModel.get(key);
    let compactions = prev?.compactions || 0;
    if (prev && prev.usedTokens > 0 && used < prev.usedTokens * 0.72 && prev.usedTokens - used > 30_000) {
      compactions += 1;
    }
    const inherited = rawMax == null && prev?.modelName === g.modelName ? prev.maxTokens : null;
    const resolvedMax = rawMax != null && used <= rawMax
      ? rawMax
      : (inherited > 0 && inherited >= used ? inherited : null);
    const maxStep = g.stepIndices?.length ? Math.max(...g.stepIndices) : -1;
    const entry = {
      key,
      role,
      modelName: g.modelName,
      usedTokens: used,
      maxTokens: resolvedMax,
      usedPercent: resolvedMax ? Number(((used / resolvedMax) * 100).toFixed(1)) : null,
      compactions,
      maxStep,
    };
    perModel.delete(key);
    perModel.set(key, entry);
    lastKey = key;
    lastGen = entry;
  }

  const models = [...perModel.values()].map(m => ({ ...m, isCurrent: m.key === lastKey }));
  const modelCompactions = models.reduce((max, m) => Math.max(max, m.compactions), 0);
  const compactionCount = record.checkpointSteps.length > 0
    ? record.checkpointSteps.length
    : modelCompactions;

  const planners = models.filter(m => m.role === 'planner');
  const primary = hasOrchestrator ? (planners.at(-1) || lastGen) : lastGen;

  if (!primary) {
    record.compactedPendingSinceMs = null;
    return {
      usedTokens: null,
      maxTokens: null,
      usedPercent: null,
      compactedPending: false,
      compactedPendingTimedOut: false,
      source: 'none',
      modelName: '',
      role: '',
      compactionCount,
      models,
    };
  }

  let usedTokens = primary.usedTokens;
  const maxTokens = primary.maxTokens;
  let compactedPending = false;
  let compactedPendingTimedOut = false;
  let source = valid.at(-1)?.providerInputTokens > 0 ? 'provider-usage' : 'client-estimate';

  const cp = record.latestCheckpoint;
  if (cp && cp.stepIndex > primary.maxStep && primary.maxStep >= 0 && usedTokens > 0) {
    const summaryEst = cp.summaryTokens > 0 ? cp.summaryTokens : Math.min(Math.round(usedTokens * 0.12), 12_000);
    const fixedEst = Math.min(Math.round(usedTokens * 0.12), 18_000);
    const estTotal = summaryEst + fixedEst;
    if (estTotal < usedTokens) {
      if (record.compactedPendingSinceMs == null) {
        record.compactedPendingSinceMs = cp.detectedAtMs || now;
      }
      if (now - record.compactedPendingSinceMs < COMPACTED_PENDING_DEADLOCK_MS) {
        compactedPending = true;
        usedTokens = estTotal;
        source = 'post-compact-estimate';
      } else {
        compactedPending = false;
        compactedPendingTimedOut = true;
        usedTokens = estTotal;
        source = 'post-compact-settled';
      }
    }
  } else {
    record.compactedPendingSinceMs = null;
  }

  const usedPercent = maxTokens ? Number(((usedTokens / maxTokens) * 100).toFixed(1)) : null;
  return {
    usedTokens,
    maxTokens,
    usedPercent,
    compactedPending,
    compactedPendingTimedOut,
    source,
    modelName: primary.modelName,
    role: primary.role,
    compactionCount,
    models,
  };
}

import fs from "node:fs";
import path from "node:path";
import {
  collectWorkspaceHints,
  inferCidFromTranscriptPath,
  readFirstStepInfo,
} from "./workspace-context.mjs";

export const MAX_FORK_DEPTH = 4;
export const FORK_RESOLVE_DEADLINE_MS = 1_200;
const HEURISTIC_MAX_GAP_MS = 300_000;
const FUTURE_SKEW_MS = 5_000;

const PARENT_ID_KEYS = [
  "parent_conversation_id", "parentConversationId", "parent_cascade_id",
  "parentCascadeId", "forked_from", "forkedFrom",
];
const ROOT_ID_KEYS = ["root_conversation_id", "rootConversationId"];

function pickFirstStr(sources, keys) {
  for (const src of sources) {
    for (const k of keys) if (typeof src?.[k] === "string" && src[k].trim()) return src[k].trim();
  }
  return null;
}

export function workspacesOverlap(wsA, wsB) {
  if (!wsA || !wsB || wsA.size === 0 || wsB.size === 0) return false;
  for (const a of wsA) {
    for (const b of wsB) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
    }
  }
  return false;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isSafeDirEntry(p) {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isSafeFileEntry(p) {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function resolveConfinedTranscript(brainDir, cidName, explicitFilePath = null) {
  if (typeof cidName !== "string" || !cidName || cidName === "." || cidName === "..") return null;
  if (cidName.includes("/") || cidName.includes("\\") || cidName.includes("\0")) return null;
  const realBrain = safeRealpath(brainDir);
  if (!realBrain || !isSafeDirEntry(brainDir)) return null;

  const candDir = path.join(brainDir, cidName);
  if (!isSafeDirEntry(candDir)) return null;
  const realCandDir = safeRealpath(candDir);
  if (!realCandDir || realCandDir !== path.join(realBrain, cidName)) return null;

  const sysDir = path.join(candDir, ".system_generated");
  const logsDir = path.join(sysDir, "logs");
  if (!isSafeDirEntry(sysDir) || !isSafeDirEntry(logsDir)) return null;
  const realLogsDir = safeRealpath(logsDir);
  if (!realLogsDir) return null;

  const fullCand = path.join(logsDir, "transcript_full.jsonl");
  const compactCand = path.join(logsDir, "transcript.jsonl");
  if (explicitFilePath !== null) {
    if (typeof explicitFilePath !== "string" || !explicitFilePath || !isSafeFileEntry(explicitFilePath)) return null;
    const realExplicit = safeRealpath(explicitFilePath);
    if (!realExplicit) return null;
    const allowedFull = isSafeFileEntry(fullCand) ? safeRealpath(fullCand) : null;
    const allowedCompact = isSafeFileEntry(compactCand) ? safeRealpath(compactCand) : null;
    if (realExplicit !== allowedFull && realExplicit !== allowedCompact) return null;
    return realExplicit;
  }
  if (isSafeFileEntry(fullCand)) return safeRealpath(fullCand);
  if (isSafeFileEntry(compactCand)) return safeRealpath(compactCand);
  return null;
}

export function inspectTranscriptContext(jsonlPath, targetStep = null, gitRootCache = new Map()) {
  try {
    let maxStep = -1;
    let foundTarget = false;
    let targetEpochMs = null;
    let parentCid = null;
    let rootCid = null;
    const workspaces = new Set();
    for (const line of fs.readFileSync(jsonlPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const step = Number(obj.step_index ?? -1);
      if (step > maxStep) maxStep = step;
      if (targetStep !== null && step === targetStep) {
        foundTarget = true;
        const ts = obj.created_at ? Date.parse(obj.created_at) : NaN;
        if (Number.isFinite(ts)) targetEpochMs = ts;
      }
      const srcs = [obj, obj?.metadata];
      if (!parentCid) parentCid = pickFirstStr(srcs, PARENT_ID_KEYS);
      if (!rootCid) rootCid = pickFirstStr(srcs, ROOT_ID_KEYS);
      collectWorkspaceHints(obj, workspaces, gitRootCache);
    }
    return { maxStep, foundTarget, targetEpochMs, parentCid, rootCid, workspaces };
  } catch {
    return null;
  }
}

function evaluateCandidate({
  cid,
  candFile,
  needPrev,
  childFirstStep,
  childFirstEpoch,
  childParentCid,
  childRootCid,
  childWorkspaces,
  gitRootCache,
}) {
  if (childFirstStep <= 0 || !candFile) return null;
  const candFirst = readFirstStepInfo(candFile);
  if (!candFirst || candFirst.step < 0 || candFirst.step > needPrev) return null;
  const candCtx = inspectTranscriptContext(candFile, needPrev, gitRootCache);
  if (!candCtx || !candCtx.foundTarget || candCtx.maxStep < needPrev) return null;
  if (childRootCid && candCtx.rootCid && candCtx.rootCid !== childRootCid) return null;

  const isDirectParent = childParentCid !== null && cid === childParentCid;
  const isRootParent = childRootCid !== null && cid === childRootCid;
  if (childParentCid !== null && !isDirectParent) return null;
  const explicitMatch = isDirectParent || isRootParent;

  if (explicitMatch) {
    if (childWorkspaces.size > 0 && candCtx.workspaces.size > 0 && !workspacesOverlap(childWorkspaces, candCtx.workspaces)) {
      return null;
    }
    const validTimestamps = Number.isFinite(childFirstEpoch) && Number.isFinite(candCtx.targetEpochMs);
    if (validTimestamps && candCtx.targetEpochMs > childFirstEpoch + FUTURE_SKEW_MS) {
      return null;
    }
    if (!isDirectParent) {
      const hasWsOverlap = workspacesOverlap(childWorkspaces, candCtx.workspaces);
      const withinHeuristicGap = validTimestamps && (childFirstEpoch - candCtx.targetEpochMs <= HEURISTIC_MAX_GAP_MS);
      if (!hasWsOverlap && !withinHeuristicGap) return null;
    }
  } else {
    if (candCtx.maxStep !== needPrev) return null;
    if (!workspacesOverlap(childWorkspaces, candCtx.workspaces)) return null;
    if (!Number.isFinite(childFirstEpoch) || !Number.isFinite(candCtx.targetEpochMs)) return null;
    if (candCtx.targetEpochMs > childFirstEpoch + FUTURE_SKEW_MS) return null;
    if (childFirstEpoch - candCtx.targetEpochMs > HEURISTIC_MAX_GAP_MS) return null;
  }

  return {
    explicitMatch,
    isDirectParent,
    cid,
    path: candFile,
    min_step: candFirst.step,
    max_step: needPrev,
    firstEpoch: candFirst.epochMs,
    parentCid: candCtx.parentCid,
    rootCid: candCtx.rootCid || childRootCid,
    workspaces: candCtx.workspaces.size > 0 ? candCtx.workspaces : childWorkspaces,
  };
}

function findQualifyingMatches(brainDir, state, visited, deadline, gitRootCache) {
  let entries = [];
  try { entries = fs.readdirSync(brainDir, { withFileTypes: true }); } catch { return { matches: [], truncated: false }; }
  const needPrev = state.childFirstStep - 1;
  const matches = [];
  let truncated = false;
  for (const ent of entries) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
    if (!ent.isDirectory() || visited.has(ent.name)) continue;
    if (state.childParentCid && ent.name !== state.childParentCid) continue;
    const candFile = resolveConfinedTranscript(brainDir, ent.name, null);
    if (!candFile) continue;
    const m = evaluateCandidate({ cid: ent.name, candFile, needPrev, ...state, gitRootCache });
    if (m) matches.push(m);
  }
  return { matches, truncated };
}

function selectHopMatch(matches, truncated = false) {
  const explicit = matches.filter((m) => m.explicitMatch);
  if (explicit.length > 0) {
    const direct = explicit.filter((m) => m.isDirectParent);
    if (direct.length === 1) return direct[0];
    if (explicit.length === 1) return explicit[0];
    return null;
  }
  if (truncated) return null;
  return matches.length === 1 ? matches[0] : null;
}

function validateCachedAncestors(cachedAncestors, brainDir, initialState, childCid, deadline, gitRootCache) {
  if (!Array.isArray(cachedAncestors) || cachedAncestors.length === 0 || cachedAncestors.length > MAX_FORK_DEPTH) {
    return null;
  }
  const visited = new Set([childCid]);
  let state = { ...initialState };
  const validatedRev = [];

  for (let i = cachedAncestors.length - 1; i >= 0; i -= 1) {
    if (Date.now() > deadline || state.childFirstStep <= 0) return null;
    const entry = cachedAncestors[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const needPrev = state.childFirstStep - 1;
    if (!Number.isInteger(entry.min_step) || entry.min_step < 0 || entry.max_step !== needPrev) return null;
    if (visited.has(entry.cid)) return null;

    const candFile = resolveConfinedTranscript(brainDir, entry.cid, entry.path);
    if (!candFile) return null;
    const cand = evaluateCandidate({ cid: entry.cid, candFile, needPrev, ...state, gitRootCache });
    if (!cand || cand.min_step !== entry.min_step) return null;
    if (!cand.explicitMatch) {
      const { matches: siblingMatches, truncated } = findQualifyingMatches(brainDir, state, visited, deadline, gitRootCache);
      if (truncated || siblingMatches.length !== 1 || siblingMatches[0].cid !== cand.cid) return null;
    }

    validatedRev.push({ cid: cand.cid, path: cand.path, min_step: cand.min_step, max_step: cand.max_step });
    visited.add(cand.cid);
    state = {
      childFirstStep: cand.min_step,
      childFirstEpoch: cand.firstEpoch,
      childParentCid: cand.parentCid,
      childRootCid: cand.rootCid,
      childWorkspaces: cand.workspaces,
    };
  }
  return validatedRev.reverse();
}

export function resolveForkAncestors(fullPath, cachedAncestors = null) {
  const first = readFirstStepInfo(fullPath);
  if (!first || first.step <= 0) return [];

  const gitRootCache = new Map();
  const childCtx = inspectTranscriptContext(fullPath, null, gitRootCache);
  const brainDir = path.dirname(path.dirname(path.dirname(path.dirname(fullPath))));
  const deadline = Date.now() + FORK_RESOLVE_DEADLINE_MS;
  const childCid = inferCidFromTranscriptPath(fullPath);
  let state = {
    childFirstStep: first.step,
    childFirstEpoch: first.epochMs,
    childParentCid: childCtx?.parentCid || null,
    childRootCid: childCtx?.rootCid || null,
    childWorkspaces: childCtx?.workspaces || new Set(),
  };

  if (Array.isArray(cachedAncestors) && cachedAncestors.length > 0) {
    const valid = validateCachedAncestors(cachedAncestors, brainDir, state, childCid, deadline, gitRootCache);
    if (valid) return valid;
  }

  const ancestorsRev = [];
  const visited = new Set([childCid]);
  for (let hop = 0; hop < MAX_FORK_DEPTH; hop += 1) {
    if (Date.now() > deadline || state.childFirstStep <= 0) break;
    const { matches, truncated } = findQualifyingMatches(brainDir, state, visited, deadline, gitRootCache);
    const best = selectHopMatch(matches, truncated);
    if (!best) break;
    ancestorsRev.push({ cid: best.cid, path: best.path, min_step: best.min_step, max_step: best.max_step });
    visited.add(best.cid);
    state = {
      childFirstStep: best.min_step,
      childFirstEpoch: best.firstEpoch,
      childParentCid: best.parentCid,
      childRootCid: best.rootCid,
      childWorkspaces: best.workspaces,
    };
  }
  return ancestorsRev.reverse();
}

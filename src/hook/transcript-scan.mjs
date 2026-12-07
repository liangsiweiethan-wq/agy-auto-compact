import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  FORK_RESOLVE_DEADLINE_MS,
  MAX_FORK_DEPTH,
  inferCidFromTranscriptPath,
  readFirstStepInfo,
  resolveForkAncestors,
  unwrapArg,
} from "./workspace-context.mjs";

export {
  FORK_RESOLVE_DEADLINE_MS,
  MAX_FORK_DEPTH,
  inferCidFromTranscriptPath,
  readFirstStepInfo,
  resolveForkAncestors,
  unwrapArg,
};

export const PLUGIN_ID = "agy-auto-compact";
export const LEGACY_CONTEXT_GUARD_ID = "agy-context-guard";
export const MARKER_PREFIX = "[AGY-AUTO-COMPACT REHYDRATE v2";
export const AUTO_COMPACT_MARKER_PREFIX = "[AGY-AUTO-COMPACT REHYDRATE";
export const LEGACY_MARKER_PREFIX = "[AGY-CONTEXT-GUARD REHYDRATE";
export const AGY_CONTEXT_MARKER_PREFIX = "[AGY-CONTEXT REHYDRATE";
export const SHORT_USER_MAX_CHARS = 4;

export function extractUserText(raw) {
  if (!raw || typeof raw !== "string") return "";
  const matches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)];
  if (matches.length > 0) {
    return matches.map((m) => m[1].trim()).filter(Boolean).join("\n");
  }
  return raw.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim();
}

export function isBareCompactCommand(txt) {
  return /^\/compact\s*$/i.test(String(txt || "").trim());
}

export function isLowInfoShortTurn(txt) {
  if (/[A-Za-z0-9/]/.test(txt)) return false;
  let coreLen = 0;
  for (const ch of txt) {
    if (!/[\s\p{P}\p{S}\p{C}]/u.test(ch)) {
      coreLen += 1;
      if (coreLen > SHORT_USER_MAX_CHARS) return false;
    }
  }
  return coreLen <= SHORT_USER_MAX_CHARS;
}

export function hasRehydrateMarker(text) {
  const str = String(text || "");
  return str.includes(AUTO_COMPACT_MARKER_PREFIX) || str.includes(LEGACY_MARKER_PREFIX) || str.includes(AGY_CONTEXT_MARKER_PREFIX);
}

function isForeignPluginDataDir(rawPath, expectedPluginId = PLUGIN_ID) {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return false;
  const segments = trimmed.split(/[\\/]+/).filter((seg) => seg && seg !== ".");
  if (segments.length < 2) return false;
  const parent = segments[segments.length - 2].toLowerCase();
  const leaf = segments[segments.length - 1].toLowerCase();
  return parent === "plugin_data" && leaf !== String(expectedPluginId).toLowerCase();
}

export function resolvePluginDataDir(env = process.env) {
  const explicit = typeof env?.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (explicit && !isForeignPluginDataDir(explicit, PLUGIN_ID)) return explicit;
  const home = typeof env?.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();
  const appData =
    typeof env?.ANTIGRAVITY_APP_DATA_DIR === "string" && env.ANTIGRAVITY_APP_DATA_DIR.trim()
      ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
      : path.join(home, ".gemini", "antigravity");
  return path.join(appData, "plugin_data", PLUGIN_ID);
}

export function findPaths(payload, env = process.env) {
  const tp = typeof payload?.transcriptPath === "string" ? payload.transcriptPath : "";
  const ad = typeof payload?.artifactDirectoryPath === "string" ? payload.artifactDirectoryPath : "";
  const cid = typeof payload?.conversationId === "string" ? payload.conversationId : "";
  const home = typeof env?.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : os.homedir();

  const candidates = [];
  if (tp) candidates.push(tp);
  if (ad) candidates.push(path.join(ad, ".system_generated", "logs", "transcript.jsonl"));
  if (cid) {
    candidates.push(
      path.join(home, ".gemini", "antigravity", "brain", cid, ".system_generated", "logs", "transcript.jsonl"),
      path.join(home, ".gemini", "antigravity-cli", "brain", cid, ".system_generated", "logs", "transcript.jsonl"),
    );
  }

  let compactPath = null;
  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) {
        compactPath = candidate;
        break;
      }
    } catch {
      // ignore missing/inaccessible candidates
    }
  }
  if (!compactPath) return null;

  const logsDir = path.dirname(compactPath);
  const fullCand = path.join(logsDir, "transcript_full.jsonl");
  let fullPath = compactPath;
  try {
    if (fs.statSync(fullCand).isFile()) fullPath = fullCand;
  } catch {
    // fallback to compactPath
  }

  const effectiveCid = cid || inferCidFromTranscriptPath(compactPath);
  const pluginDataDir = resolvePluginDataDir(env);
  const statePath = path.join(pluginDataDir, "rehydrate-state", `${effectiveCid}.json`);
  const legacyStatePath = path.join(path.dirname(pluginDataDir), LEGACY_CONTEXT_GUARD_ID, "state", `${effectiveCid}.json`);
  const configPath = path.join(pluginDataDir, "config.json");

  return {
    compactPath,
    fullPath,
    pluginDataDir,
    configPath,
    statePath,
    legacyStatePath,
    cid: effectiveCid,
  };
}

export function loadState(statePath) {
  try {
    if (!fs.statSync(statePath).isFile()) return { hadState: false, data: {} };
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { hadState: true, data: parsed };
    }
  } catch {
    // fail-open
  }
  return { hadState: false, data: {} };
}

export function loadStateWithMigration(statePath, legacyStatePath) {
  const current = loadState(statePath);
  if (current.hadState) {
    return { hadState: true, migratedFromLegacy: false, data: current.data };
  }
  if (legacyStatePath) {
    const legacy = loadState(legacyStatePath);
    if (legacy.hadState) {
      const inherited = {
        last_rehydrated_checkpoint: legacy.data.last_rehydrated_checkpoint ?? null,
        compaction_count:
          Number.isInteger(legacy.data.compaction_count) && legacy.data.compaction_count >= 0
            ? legacy.data.compaction_count
            : legacy.data.last_rehydrated_checkpoint !== null && legacy.data.last_rehydrated_checkpoint !== undefined
              ? 1
              : 0,
        checked_offset: Number(legacy.data.checked_offset) || 0,
        active_tokens: Number(legacy.data.active_tokens) || 0,
        warned_tier: Number(legacy.data.warned_tier) || 0,
        fork_ancestors: Array.isArray(legacy.data.fork_ancestors) ? legacy.data.fork_ancestors : null,
      };
      return { hadState: true, migratedFromLegacy: true, data: inherited };
    }
  }
  return { hadState: false, migratedFromLegacy: false, data: {} };
}

export function saveState(statePath, data) {
  try {
    const dir = path.dirname(statePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${path.basename(statePath)}.ac.tmp.${process.pid}`);
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, statePath);
  } catch {
    // fail-open
  }
}

export function readConfigReadOnly(configPath) {
  const defaults = {
    rehydrateEnabled: true,
    notifications: {
      enabled: true,
      onRehydrate: true,
      onMultiCompaction: true,
      onWatermark: false,
    },
    reanchorNote: "",
    reanchorFile: "",
  };
  try {
    if (!configPath || !fs.statSync(configPath).isFile()) return defaults;
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    const notif =
      parsed.notifications && typeof parsed.notifications === "object" && !Array.isArray(parsed.notifications)
        ? parsed.notifications
        : {};
    return {
      rehydrateEnabled: typeof parsed.rehydrateEnabled === "boolean" ? parsed.rehydrateEnabled : defaults.rehydrateEnabled,
      notifications: {
        enabled: typeof notif.enabled === "boolean" ? notif.enabled : defaults.notifications.enabled,
        onRehydrate: typeof notif.onRehydrate === "boolean" ? notif.onRehydrate : defaults.notifications.onRehydrate,
        onMultiCompaction:
          typeof notif.onMultiCompaction === "boolean" ? notif.onMultiCompaction : defaults.notifications.onMultiCompaction,
        onWatermark: typeof notif.onWatermark === "boolean" ? notif.onWatermark : defaults.notifications.onWatermark,
      },
      reanchorNote: typeof parsed.reanchorNote === "string" ? parsed.reanchorNote.trim() : "",
      reanchorFile: typeof parsed.reanchorFile === "string" ? parsed.reanchorFile.trim() : "",
    };
  } catch {
    return defaults;
  }
}

export function scanTranscript(compactPath, prevState = {}) {
  const st = fs.statSync(compactPath);
  const fileSize = st.size;
  const prevOffset = Number(prevState.checked_offset) || 0;
  const prevCp = prevState.last_rehydrated_checkpoint ?? null;
  const prevSeenCp = prevState.last_seen_checkpoint ?? prevCp;
  const prevCompactionCount =
    Number.isInteger(prevState.compaction_count) && prevState.compaction_count >= 0
      ? prevState.compaction_count
      : prevCp !== null && prevCp !== undefined
        ? 1
        : 0;

  let incremental = false;
  if (prevOffset > 0 && prevOffset < fileSize) {
    const fd = fs.openSync(compactPath, "r");
    try {
      const buf = Buffer.alloc(1);
      fs.readSync(fd, buf, 0, 1, prevOffset - 1);
      incremental = buf[0] === 0x0a;
    } finally {
      fs.closeSync(fd);
    }
  } else if (prevOffset === fileSize && prevOffset > 0) {
    return {
      newOffset: fileSize,
      latestCp: prevSeenCp,
      maxStep: -1,
      activeTokens: Number(prevState.active_tokens) || 0,
      warnedTier: Number(prevState.warned_tier) || 0,
      compactionCount: prevCompactionCount,
      alreadyMarkedCp: prevCp,
      unchanged: true,
    };
  }

  let latestCp = incremental ? prevSeenCp : null;
  let activeTokens = incremental ? (Number(prevState.active_tokens) || 0) : 0;
  let warnedTier = incremental ? (Number(prevState.warned_tier) || 0) : 0;
  let compactionCount = incremental ? prevCompactionCount : 0;
  let maxStep = -1;
  let alreadyMarkedCp = null;

  const startOffset = incremental ? prevOffset : 0;
  const bytesToRead = fileSize - startOffset;
  let chunkStr = "";
  if (bytesToRead > 0) {
    const fd = fs.openSync(compactPath, "r");
    try {
      const buf = Buffer.allocUnsafe(bytesToRead);
      let totalRead = 0;
      while (totalRead < bytesToRead) {
        const n = fs.readSync(fd, buf, totalRead, bytesToRead - totalRead, startOffset + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      chunkStr = buf.subarray(0, totalRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  }

  for (const rawLine of chunkStr.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const stepIdx = Number(obj.step_index ?? -1);
    if (stepIdx > maxStep) maxStep = stepIdx;

    if (obj.type === "CHECKPOINT") {
      if (latestCp === null || stepIdx < 0 || stepIdx !== latestCp) {
        compactionCount += 1;
      }
      if (!incremental && prevCp !== null && stepIdx === prevCp) {
        compactionCount = Math.max(compactionCount, prevCompactionCount);
      }
      latestCp = stepIdx;
      activeTokens = 0;
      warnedTier = 0;
    } else if (obj.type === "PLANNER_RESPONSE") {
      const tok = (Number(obj.input_tokens) || 0) + (Number(obj.cache_read_tokens) || 0);
      if (tok > 0) activeTokens = tok;
    } else if (obj.type === "SYSTEM_MESSAGE" && latestCp !== null) {
      if (hasRehydrateMarker(obj.content)) {
        alreadyMarkedCp = latestCp;
      }
    }
  }

  if (!incremental && prevCp !== null && latestCp === prevCp) {
    compactionCount = Math.max(compactionCount, prevCompactionCount);
  }

  return {
    newOffset: fileSize,
    latestCp,
    maxStep,
    activeTokens,
    warnedTier,
    compactionCount,
    alreadyMarkedCp,
    unchanged: false,
  };
}

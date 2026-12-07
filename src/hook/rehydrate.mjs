import fs from "node:fs";
import path from "node:path";
import {
  MARKER_PREFIX,
  extractUserText,
  isBareCompactCommand,
  isLowInfoShortTurn,
  unwrapArg,
} from "./transcript-scan.mjs";
import {
  DISK_IO_DEADLINE_MS,
  MAX_MODIFIED_FILES,
  MAX_REPO_RULE_FILES,
  extractModifiedPathsFromToolCall,
  findRepoRuleFiles,
  inferCidFromTranscriptPath,
  isEligibleWorkspacePath,
  readFirstStepInfo,
} from "./workspace-context.mjs";

export {
  DISK_IO_DEADLINE_MS,
  MAX_MODIFIED_FILES,
  MAX_REPO_RULE_FILES,
  extractModifiedPathsFromToolCall,
  findRepoRuleFiles,
};

export const MAX_INJECT_BYTES = 12_000;
export const BUDGET_USER_TIMELINE_CHARS = 8_000;
export const EARLY_ENTRY_MAX_CHARS = 160;
export const FOLD_PASTE_THRESHOLD = 500;
export const FOLD_PASTE_HEAD = 220;
export const FOLD_PASTE_TAIL = 140;
export const COMPACTION_NEW_SESSION_THRESHOLD = 2;
export const POST_COMPACT_REANCHOR_HEADING = "## 5. Post-Compact State Anchor";
export const DEFAULT_REANCHOR_NOTE =
  "Compaction only folds older messages; active workspace rules, tool routing, and task constraints remain unchanged. Continue directly from the timeline above without repeating compaction details.";

const MAX_REANCHOR_FILE_BYTES = 8_192;

export function buildMultiCompactionNotice(compactionCount) {
  if (compactionCount < COMPACTION_NEW_SESSION_THRESHOLD) return "";
  return ` Session compacted ${compactionCount} times; consider persisting key conclusions and starting a fresh session.`;
}

export function resolveReanchorNote(config = {}, pluginDataDir = "") {
  const inline = typeof config?.reanchorNote === "string" ? config.reanchorNote.trim() : "";
  if (inline) return inline;

  const rawFile = typeof config?.reanchorFile === "string" ? config.reanchorFile.trim() : "";
  if (rawFile) {
    const resolved = path.isAbsolute(rawFile)
      ? rawFile
      : pluginDataDir
        ? path.join(pluginDataDir, rawFile)
        : path.resolve(rawFile);
    try {
      const st = fs.lstatSync(resolved);
      if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_REANCHOR_FILE_BYTES) {
        const content = fs.readFileSync(resolved, "utf8").trim();
        if (content) return content;
      }
    } catch {
      // fail-open to default neutral re-anchor
    }
  }
  return DEFAULT_REANCHOR_NOTE;
}

export function foldUserPaste(txt, segPath, lineNo, stepIdx) {
  if (txt.length <= FOLD_PASTE_THRESHOLD) return { text: txt, folded: false };
  const omitted = txt.length - FOLD_PASTE_HEAD - FOLD_PASTE_TAIL;
  if (omitted <= 80) return { text: txt, folded: false };
  const loc = segPath ? `${segPath} line ${lineNo} (step ${stepIdx})` : `step ${stepIdx}`;
  return {
    text: `${txt.slice(0, FOLD_PASTE_HEAD)}\n  ...[folded ${omitted} chars; see ${loc}]...\n${txt.slice(-FOLD_PASTE_TAIL)}`,
    folded: true,
  };
}

export function compactEarlyEntry(txt, segPath, lineNo, stepIdx, maxChars = EARLY_ENTRY_MAX_CHARS) {
  const clean = txt.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  const loc = segPath ? `${segPath} line ${lineNo} (step ${stepIdx})` : `step ${stepIdx}`;
  return `${clean.slice(0, maxChars)} ...[see ${loc}]`;
}

function clampTimelineLines(lines, maxChars, keepHeadCount) {
  let block = lines.join("\n");
  if (block.length <= maxChars || lines.length <= 6) return block;
  const head = lines.slice(0, keepHeadCount).join("\n");
  const tail = [];
  let used = head.length + 64;
  for (let i = lines.length - 1; i >= keepHeadCount; i -= 1) {
    if (used + lines[i].length + 1 > maxChars) break;
    tail.push(lines[i]);
    used += lines[i].length + 1;
  }
  tail.reverse();
  const omitted = lines.length - keepHeadCount - tail.length;
  return `${head}\n- [... ${omitted} middle requests omitted for budget ...]\n${tail.join("\n")}`;
}

export function fitUserTimeline(entries, maxChars, prevCpStep = -1) {
  const total = entries.length;
  const lines = [];
  let kept = 0;

  if (prevCpStep < 0) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (i > 0 && i < total - 10 && isLowInfoShortTurn(entry.text)) continue;
      const { text: folded } = foldUserPaste(entry.text, entry.segPath, entry.lineNo, entry.step);
      kept += 1;
      lines.push(`- [#${i + 1} @ step ${entry.step}]: ${folded}`);
    }
    return { block: clampTimelineLines(lines, maxChars, 3), kept, total };
  }

  const indexed = entries.map((e, i) => ({ ...e, origIdx: i + 1 }));
  const earlier = indexed.filter((e) => e.step <= prevCpStep);
  const recent = indexed.filter((e) => e.step > prevCpStep);

  if (earlier.length <= 4) {
    for (const entry of earlier) {
      if (entry.origIdx > 1 && recent.length >= 3 && isLowInfoShortTurn(entry.text)) continue;
      const fmt =
        recent.length >= 3
          ? compactEarlyEntry(entry.text, entry.segPath, entry.lineNo, entry.step)
          : foldUserPaste(entry.text, entry.segPath, entry.lineNo, entry.step).text;
      kept += 1;
      lines.push(`- [#${entry.origIdx} @ step ${entry.step}]: ${fmt}`);
    }
  } else {
    const headItem = earlier[0];
    kept += 1;
    lines.push(
      `- [#${headItem.origIdx} @ step ${headItem.step}]: ${compactEarlyEntry(headItem.text, headItem.segPath, headItem.lineNo, headItem.step)}`,
    );

    const earlierRest = earlier.slice(1);
    const substantive = earlierRest.filter((e) => !isLowInfoShortTurn(e.text));
    const bridgeCount = recent.length >= 3 ? 2 : Math.min(4, earlier.length - 1);
    const bridge = (substantive.length > 0 ? substantive : earlierRest).slice(-bridgeCount);
    const omittedCount = Math.max(0, earlier.length - 1 - bridge.length);
    if (omittedCount > 0) {
      lines.push(`- [... ${omittedCount} earlier pre-checkpoint requests archived; see transcript_full.jsonl ...]`);
    }
    for (const item of bridge) {
      kept += 1;
      lines.push(
        `- [#${item.origIdx} @ step ${item.step}]: ${compactEarlyEntry(item.text, item.segPath, item.lineNo, item.step)}`,
      );
    }
  }

  const recentLen = recent.length;
  for (let ri = 0; ri < recentLen; ri += 1) {
    const entry = recent[ri];
    if (recentLen > 10 && ri < recentLen - 10 && isLowInfoShortTurn(entry.text)) continue;
    const { text: folded } = foldUserPaste(entry.text, entry.segPath, entry.lineNo, entry.step);
    kept += 1;
    lines.push(`- [#${entry.origIdx} @ step ${entry.step}]: ${folded}`);
  }

  return { block: clampTimelineLines(lines, maxChars, 2), kept, total };
}

function truncateUtf8WithTail(prefix, tail, maxBytes) {
  const maxPrefixBytes = Math.max(0, maxBytes - Buffer.byteLength(tail, "utf8"));
  let lo = 0;
  let hi = prefix.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(prefix.slice(0, mid), "utf8") <= maxPrefixBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && lo < prefix.length) {
    const code = prefix.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return `${prefix.slice(0, lo)}${tail}`;
}

export function buildLeanRehydration(fullPath, targetCp, ancestors = [], opts = {}) {
  const compactionCount = Math.max(1, Number.isInteger(opts?.compactionCount) ? opts.compactionCount : 1);
  const reanchorNote =
    typeof opts?.reanchorNote === "string" && opts.reanchorNote.trim()
      ? opts.reanchorNote.trim()
      : DEFAULT_REANCHOR_NOTE;
  const first = readFirstStepInfo(fullPath);
  const curMinStep = first ? first.step : 0;
  const curCid = inferCidFromTranscriptPath(fullPath);

  const segments = [
    ...ancestors,
    { cid: curCid, path: fullPath, min_step: curMinStep, max_step: targetCp - 1 },
  ];

  const userEntries = [];
  const modifiedTouch = {};
  const touchedPaths = {};
  const transcriptPaths = [];
  let prevCpStep = -1;

  for (const seg of segments) {
    const segPath = seg.path;
    const minStep = Number(seg.min_step);
    const maxStep = Math.min(Number(seg.max_step), targetCp - 1);
    if (minStep > maxStep || !fs.existsSync(segPath)) continue;
    if (!transcriptPaths.includes(segPath)) transcriptPaths.push(segPath);

    const rawLines = fs.readFileSync(segPath, "utf8").split("\n");
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const line = rawLines[idx].trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const stepIdx = Number(obj.step_index ?? -1);
      if (stepIdx < minStep || stepIdx > maxStep) continue;

      if (obj.type === "CHECKPOINT" && stepIdx > prevCpStep) {
        prevCpStep = stepIdx;
      } else if (obj.type === "USER_INPUT") {
        const txt = extractUserText(obj.content);
        if (txt && !isBareCompactCommand(txt)) {
          userEntries.push({ step: stepIdx, text: txt, segPath, lineNo: idx + 1 });
        }
      } else if (obj.type === "PLANNER_RESPONSE" && Array.isArray(obj.tool_calls)) {
        for (const tc of obj.tool_calls) {
          for (const mp of extractModifiedPathsFromToolCall(tc)) {
            if (stepIdx > (modifiedTouch[mp] ?? -1)) modifiedTouch[mp] = stepIdx;
            if (stepIdx > (touchedPaths[mp] ?? -1)) touchedPaths[mp] = stepIdx;
          }
          const rp = unwrapArg(tc?.args?.Path || tc?.args?.AbsolutePath || "");
          if (typeof rp === "string" && isEligibleWorkspacePath(rp)) {
            if (stepIdx > (touchedPaths[rp] ?? -1)) touchedPaths[rp] = stepIdx;
          }
        }
      }
    }
  }

  if (userEntries.length === 0) return null;

  const modifiedPaths = Object.entries(modifiedTouch)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_MODIFIED_FILES)
    .map(([p]) => p);
  const repoRules = findRepoRuleFiles(touchedPaths);
  const reanchorSection = `${POST_COMPACT_REANCHOR_HEADING}\n${reanchorNote}`;

  let budget = BUDGET_USER_TIMELINE_CHARS;
  let prefixWithoutReanchor = "";
  let msg = "";
  let timelineMeta = { kept: userEntries.length, total: userEntries.length };

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { block, kept, total } = fitUserTimeline(userEntries, budget, prevCpStep);
    timelineMeta = { kept, total };

    const parts = [
      `${MARKER_PREFIX} | checkpoint=${targetCp} | compactions=${compactionCount}]`,
      "The harness just compacted earlier history into `<CONTEXT_SUMMARY>`, which only lists up to 10 recent user requests.",
    ];
    if (compactionCount >= COMPACTION_NEW_SESSION_THRESHOLD) {
      parts.push(
        `> **Multi-Compaction Alert**: This session has compacted **${compactionCount}** times (>= ${COMPACTION_NEW_SESSION_THRESHOLD}). After completing the current reply, proactively advise the user to persist key conclusions/progress to workspace files and start a fresh session to avoid context dilution.`,
      );
    }
    parts.push(
      "Trust the verbatim user request timeline below over `<CONTEXT_SUMMARY>` if anything conflicts. File contents are NOT dumped here; read them on demand.",
      `## 1. Pre-Compaction User Request Timeline (${kept}/${total} kept)\n${block}`,
    );

    if (modifiedPaths.length > 0) {
      parts.push("## 2. Recently Modified Workspace Files (Paths Only)\n" + modifiedPaths.map((p) => `- \`${p}\``).join("\n"));
    }
    if (repoRules.length > 0) {
      parts.push("## 3. Touched Repo Rule Files (Paths Only)\n" + repoRules.map((p) => `- \`${p}\``).join("\n"));
    }
    if (transcriptPaths.length > 0) {
      parts.push(
        "## 4. Raw Transcript Logs\n" +
          "Prefer `agy-transcript-search_fts` (`transcript_list_sessions` / `transcript_search` / `transcript_read_steps` / `transcript_timeline`) over reading raw `transcript*.jsonl` directly.\n" +
          transcriptPaths.map((p) => `- \`${p}\``).join("\n"),
      );
    }

    prefixWithoutReanchor = parts.join("\n\n");
    msg = `${prefixWithoutReanchor}\n\n${reanchorSection}`;
    if (Buffer.byteLength(msg, "utf8") <= MAX_INJECT_BYTES) break;
    budget = Math.max(1_500, Math.floor(budget * 0.6));
  }

  if (Buffer.byteLength(msg, "utf8") > MAX_INJECT_BYTES) {
    msg = truncateUtf8WithTail(prefixWithoutReanchor, `\n...[truncated to 12KB byte cap]\n\n${reanchorSection}`, MAX_INJECT_BYTES);
  }

  return {
    message: msg,
    bytes: Buffer.byteLength(msg, "utf8"),
    kept: timelineMeta.kept,
    total: timelineMeta.total,
  };
}

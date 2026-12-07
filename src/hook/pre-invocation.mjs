#!/usr/bin/env node
/**
 * Antigravity PreInvocation hook for agy-auto-compact:
 * 1. Lean post-compaction user-request rehydration + state re-anchor (<= 12,000 UTF-8 bytes, paths only).
 * 2. Emits ONLY plain { injectSteps: [{ systemMessage: { systemMessage } }] } (NO metadata field)
 *    to prevent Antigravity 2.38.0 proto_utils.go:34 map<string,string> scrub panics.
 * 3. Disjoint state ownership under PLUGIN_DATA/rehydrate-state/<cid>.json with read-only legacy fallback.
 * 4. Fail-open: always exits 0 and writes "{}" on any error.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  COMPACTION_NEW_SESSION_THRESHOLD,
  buildLeanRehydration,
  buildMultiCompactionNotice,
  resolveReanchorNote,
} from "./rehydrate.mjs";
import {
  PLUGIN_ID,
  findPaths,
  loadStateWithMigration,
  readConfigReadOnly,
  resolveForkAncestors,
  saveState,
  scanTranscript,
} from "./transcript-scan.mjs";

export const FRESH_CHECKPOINT_MAX_GAP = 8;

export const WATERMARK_TIERS = Object.freeze([
  {
    tier: 1,
    threshold: 150_000,
    buildNotice: (tokens, compactionCount = 0, includeMulti = true) => ({
      subtitle: `Context ${Math.round(tokens / 1000)}k (150k tier)`,
      body: `Passed 150k cache stability sweet spot; persist key findings periodically.${includeMulti ? buildMultiCompactionNotice(compactionCount) : ""}`,
    }),
  },
  {
    tier: 2,
    threshold: 280_000,
    buildNotice: (tokens, compactionCount = 0, includeMulti = true) => ({
      subtitle: `Context ${Math.round(tokens / 1000)}k (280k tier)`,
      body: `High cache-miss zone; consider persisting progress or running /compact.${includeMulti ? buildMultiCompactionNotice(compactionCount) : ""}`,
    }),
  },
  {
    tier: 3,
    threshold: 400_000,
    buildNotice: (tokens, compactionCount = 0, includeMulti = true) => ({
      subtitle: `Context ${Math.round(tokens / 1000)}k (400k tier)`,
      body: `Approaching ~512k auto-compaction ceiling; run /compact or start a fresh session.${includeMulti ? buildMultiCompactionNotice(compactionCount) : ""}`,
    }),
  },
]);

export function sendDesktopNotice(title, subtitle, body, env = process.env, opts = {}) {
  try {
    if (process.platform !== "darwin") return false;
    if (
      env.AGY_AUTO_COMPACT_NO_NOTIFY === "1" ||
      env.AGY_CONTEXT_GUARD_NO_NOTIFY === "1" ||
      env.NODE_TEST_CONTEXT
    ) {
      return false;
    }
    if (typeof opts.transcriptPath === "string" && opts.transcriptPath.includes("/antigravity-cli/")) {
      return false;
    }
    const child = spawn(
      "/usr/bin/osascript",
      [
        "-e",
        "on run {t, s, m}",
        "-e",
        "display notification m with title t subtitle s",
        "-e",
        "end run",
        "--",
        String(title || PLUGIN_ID),
        String(subtitle || ""),
        String(body || ""),
      ],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function runHook(rawInput, env = process.env, deps = {}) {
  if (!rawInput || (typeof rawInput === "string" && !rawInput.trim())) return {};
  const payload = typeof rawInput === "string" ? JSON.parse(rawInput) : rawInput;
  const paths = findPaths(payload, env);
  if (!paths) return {};

  const notify = typeof deps.notify === "function" ? deps.notify : sendDesktopNotice;
  const cfg = readConfigReadOnly(paths.configPath);
  if (cfg.rehydrateEnabled === false) return {};
  const notifCfg = cfg.notifications;
  const notificationsEnabled = notifCfg.enabled !== false;
  const allowRehydrateNotice = notificationsEnabled && notifCfg.onRehydrate !== false;
  const allowMultiNotice = notificationsEnabled && notifCfg.onMultiCompaction !== false;
  const allowWatermarkNotice = notificationsEnabled && notifCfg.onWatermark === true;

  const { hadState, data: prevState } = loadStateWithMigration(paths.statePath, paths.legacyStatePath);
  const scan = scanTranscript(paths.compactPath, prevState);

  const prevCp = prevState.last_rehydrated_checkpoint ?? null;
  const prevSkippedCp = prevState.last_skipped_checkpoint ?? null;
  const nextState = {
    last_rehydrated_checkpoint: prevCp,
    last_seen_checkpoint: scan.latestCp,
    last_skipped_checkpoint: prevSkippedCp,
    checked_offset: scan.newOffset,
    active_tokens: scan.activeTokens,
    warned_tier: scan.warnedTier,
    compaction_count: scan.compactionCount,
    fork_ancestors: prevState.fork_ancestors || null,
    last_notice: prevState.last_notice || null,
  };

  if (scan.latestCp !== null && scan.alreadyMarkedCp === scan.latestCp) {
    nextState.last_rehydrated_checkpoint = scan.latestCp;
  }

  const injectSteps = [];
  let rehydratedNow = false;

  const hasFreshCp =
    scan.latestCp !== null &&
    scan.latestCp !== prevCp &&
    scan.latestCp !== prevSkippedCp &&
    scan.alreadyMarkedCp !== scan.latestCp;

  if (hasFreshCp) {
    const isStaleFirstRun =
      !hadState &&
      scan.maxStep > scan.latestCp &&
      scan.maxStep - scan.latestCp > FRESH_CHECKPOINT_MAX_GAP;

    if (isStaleFirstRun) {
      nextState.last_skipped_checkpoint = scan.latestCp;
    } else {
      const ancestors = resolveForkAncestors(paths.fullPath, nextState.fork_ancestors);
      nextState.fork_ancestors = ancestors;
      const reanchorNote = resolveReanchorNote(cfg, paths.pluginDataDir);
      const rehyd = buildLeanRehydration(paths.fullPath, scan.latestCp, ancestors, {
        compactionCount: Math.max(1, scan.compactionCount),
        reanchorNote,
      });
      if (rehyd) {
        rehydratedNow = true;
        nextState.last_rehydrated_checkpoint = scan.latestCp;
        nextState.warned_tier = 0;
        const kb = (rehyd.bytes / 1024).toFixed(1);
        const isMulti = scan.compactionCount >= COMPACTION_NEW_SESSION_THRESHOLD;
        const rehydSubtitle = isMulti
          ? `Compaction #${scan.compactionCount} re-anchored (step ${scan.latestCp})`
          : `Post-compact rehydration ready (step ${scan.latestCp})`;
        const multiSuffix = allowMultiNotice ? buildMultiCompactionNotice(scan.compactionCount) : "";
        const rehydBody = `Restored ${rehyd.kept}/${rehyd.total} pre-compact user requests (${kb} KB) + state anchor.${multiSuffix}`;

        // Strictly plain systemMessage WITHOUT a metadata field to avoid Go 2.38.0 proto_utils.go:34 scrub panic.
        injectSteps.push({ systemMessage: { systemMessage: rehyd.message } });

        if (allowRehydrateNotice || (isMulti && allowMultiNotice)) {
          notify(PLUGIN_ID, rehydSubtitle, rehydBody, env, { transcriptPath: paths.compactPath });
          nextState.last_notice = {
            kind: "rehydrate",
            at: new Date().toISOString(),
            checkpoint: scan.latestCp,
            compaction_count: scan.compactionCount,
            subtitle: rehydSubtitle,
            body: rehydBody,
          };
        }
      }
    }
  }

  if (!rehydratedNow && scan.activeTokens > 0) {
    let matchedTier = null;
    for (const tierEntry of WATERMARK_TIERS) {
      if (scan.activeTokens >= tierEntry.threshold) matchedTier = tierEntry;
    }
    if (matchedTier && matchedTier.tier > nextState.warned_tier) {
      nextState.warned_tier = matchedTier.tier;
      if (allowWatermarkNotice) {
        const { subtitle, body } = matchedTier.buildNotice(
          scan.activeTokens,
          scan.compactionCount,
          allowMultiNotice,
        );
        notify(PLUGIN_ID, subtitle, body, env, { transcriptPath: paths.compactPath });
        nextState.last_notice = {
          kind: "watermark",
          at: new Date().toISOString(),
          tier: matchedTier.tier,
          active_tokens: scan.activeTokens,
          compaction_count: scan.compactionCount,
          subtitle,
          body,
        };
      }
    }
  }

  saveState(paths.statePath, nextState);
  return injectSteps.length > 0 ? { injectSteps } : {};
}

function isDirectMain() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  try {
    const rawIn = fs.readFileSync(0, "utf8");
    const out = runHook(rawIn, process.env);
    process.stdout.write(JSON.stringify(out) + "\n");
  } catch {
    process.stdout.write("{}\n");
  }
}

import fs from "node:fs";
import path from "node:path";

export const MAX_MODIFIED_FILES = 8;
export const MAX_REPO_RULE_FILES = 4;
export const DISK_IO_DEADLINE_MS = 1_000;
export {
  FORK_RESOLVE_DEADLINE_MS,
  MAX_FORK_DEPTH,
  resolveForkAncestors,
  workspacesOverlap,
} from "./fork-lineage.mjs";

const WRITE_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const SKIP_PATH_SUBSTRINGS = [
  "/.system_generated/",
  "/.git/",
  "/node_modules/",
  "/__pycache__/",
  "/tmp/",
];

const SKIP_SYS_PREFIXES = [
  "/usr/",
  "/bin/",
  "/sbin/",
  "/etc/",
  "/proc/",
  "/sys/",
  "/dev/",
  "/var/",
  "/tmp/",
  "/System/",
  "/Library/",
  "/opt/",
];

const REPO_RULE_NAMES = ["AGENTS.md", "GEMINI.md"];

export function unwrapArg(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

export function inferCidFromTranscriptPath(tpath) {
  const parts = String(tpath || "").split(path.sep);
  if (parts.length >= 4 && parts.at(-2) === "logs" && parts.at(-3) === ".system_generated") {
    return parts.at(-4) || "unknown";
  }
  return path.basename(path.dirname(String(tpath || ""))) || "unknown";
}

export function isEligibleWorkspacePath(p) {
  if (!p || typeof p !== "string" || !p.startsWith("/")) return false;
  return !SKIP_PATH_SUBSTRINGS.some((sub) => p.includes(sub));
}

function extractApplyEditsPaths(cwdRaw, editsRaw) {
  const found = [];
  const cwd = unwrapArg(cwdRaw);
  const edits = unwrapArg(editsRaw);
  if (!Array.isArray(edits)) return found;
  for (const ed of edits) {
    const ep = ed?.path;
    if (typeof ep === "string" && ep) {
      const resolved = path.isAbsolute(ep) ? ep : typeof cwd === "string" && cwd ? path.resolve(cwd, ep) : "";
      if (resolved && isEligibleWorkspacePath(resolved)) {
        found.push(resolved);
      }
    }
  }
  return found;
}

export function extractModifiedPathsFromToolCall(tc) {
  const name = tc?.name || "";
  const rawArgs = tc?.args || {};
  const found = [];

  if (WRITE_TOOL_NAMES.has(name)) {
    for (const key of ["Path", "TargetFile", "AbsolutePath", "File"]) {
      const val = unwrapArg(rawArgs[key]);
      if (typeof val === "string" && isEligibleWorkspacePath(val)) {
        found.push(val);
        break;
      }
    }
  } else if (name === "mcp_agy-fast_fast_apply_edits") {
    found.push(...extractApplyEditsPaths(rawArgs.cwd, rawArgs.edits));
  } else if (name === "call_mcp_tool") {
    const serverName = unwrapArg(rawArgs.ServerName);
    const toolName = unwrapArg(rawArgs.ToolName);
    if (serverName === "agy-fast_fast" && toolName === "apply_edits") {
      const args = unwrapArg(rawArgs.Arguments);
      if (args && typeof args === "object") {
        found.push(...extractApplyEditsPaths(args.cwd, args.edits));
      }
    }
  }
  return found;
}

function findGitRoot(startDir, dirToRoot = new Map()) {
  if (!startDir || startDir === "/") return null;
  if (dirToRoot.has(startDir)) return dirToRoot.get(startDir);
  let root = null;
  let walk = startDir;
  const visited = [];
  for (let i = 0; i < 6; i += 1) {
    if (dirToRoot.has(walk)) {
      root = dirToRoot.get(walk);
      break;
    }
    visited.push(walk);
    try {
      if (fs.existsSync(path.join(walk, ".git"))) {
        root = walk;
        break;
      }
    } catch {
      break;
    }
    const parent = path.dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }
  for (const v of visited) dirToRoot.set(v, root);
  return root;
}

export function findRepoRuleFiles(pathTouch) {
  const deadline = Date.now() + DISK_IO_DEADLINE_MS;
  const dirLatest = new Map();

  for (const [rawPath, stepIdx] of Object.entries(pathTouch)) {
    if (!rawPath.startsWith("/") || SKIP_SYS_PREFIXES.some((p) => rawPath.startsWith(p))) continue;
    if (SKIP_PATH_SUBSTRINGS.some((s) => rawPath.includes(s))) continue;
    const norm = rawPath.replace(/\/+$/, "");
    if (!norm) continue;
    const base = path.basename(norm);
    const candDir = base.includes(".") && !base.startsWith(".") ? path.dirname(norm) : norm;
    if (!candDir || candDir === "/") continue;
    if (stepIdx > (dirLatest.get(candDir) ?? -1)) {
      dirLatest.set(candDir, stepIdx);
    }
  }

  const sortedDirs = [...dirLatest.entries()].sort((a, b) => b[1] - a[1]);
  const dirToRoot = new Map();
  const rootRules = new Map();
  const repoRules = new Map();

  for (const [curDir, stepIdx] of sortedDirs) {
    if (Date.now() > deadline) break;
    const root = findGitRoot(curDir, dirToRoot);
    if (!root) continue;
    if (!rootRules.has(root)) {
      const found = [];
      for (const rn of REPO_RULE_NAMES) {
        const rp = path.join(root, rn);
        try {
          if (fs.statSync(rp).isFile()) found.push(rp);
        } catch {
          // ignore
        }
      }
      rootRules.set(root, found);
    }
    for (const rp of rootRules.get(root)) {
      if (stepIdx > (repoRules.get(rp) ?? -1)) repoRules.set(rp, stepIdx);
    }
    if (repoRules.size >= MAX_REPO_RULE_FILES * 2) break;
  }

  return [...repoRules.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_REPO_RULE_FILES)
    .map(([p]) => p);
}

export function readFirstStepInfo(jsonlPath) {
  try {
    const fd = fs.openSync(jsonlPath, "r");
    try {
      const buf = Buffer.allocUnsafe(16_384);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.subarray(0, n).toString("utf8").split("\n").slice(0, 12);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (typeof obj.step_index === "number") {
            const ts = obj.created_at ? Date.parse(obj.created_at) : NaN;
            return { step: obj.step_index, epochMs: Number.isFinite(ts) ? ts : null };
          }
        } catch {
          // ignore
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // ignore
  }
  return null;
}

function normalizeWsHint(raw) {
  if (typeof raw !== "string") return "";
  let val = raw.trim();
  if (!val) return "";
  if (val.startsWith("file://")) {
    try { val = decodeURIComponent(new URL(val).pathname); } catch { val = val.slice(7); }
  }
  if (!val.startsWith("/") || val.includes("/.system_generated/")) return "";
  return val.replace(/\/+$/, "") || "";
}

function addWsHint(rawPath, isDir, workspaces, gitRootCache) {
  const norm = normalizeWsHint(rawPath);
  if (!norm) return;
  const dir = isDir ? norm : path.dirname(norm);
  if (dir && dir !== "/") workspaces.add(findGitRoot(dir, gitRootCache) || dir);
}

export function collectWorkspaceHints(obj, workspaces, gitRootCache) {
  for (const src of [obj, obj?.metadata]) {
    if (!src || typeof src !== "object") continue;
    for (const key of ["workspace_uris", "workspaceUris", "workspaces"]) {
      if (Array.isArray(src[key])) src[key].forEach((u) => addWsHint(u, true, workspaces, gitRootCache));
    }
    for (const key of ["workspace_uri", "workspaceUri", "cwd"]) addWsHint(src[key], true, workspaces, gitRootCache);
  }
  if (obj.type === "PLANNER_RESPONSE" && Array.isArray(obj.tool_calls)) {
    for (const tc of obj.tool_calls) {
      for (const mp of extractModifiedPathsFromToolCall(tc)) addWsHint(mp, false, workspaces, gitRootCache);
      addWsHint(unwrapArg(tc?.args?.cwd || ""), true, workspaces, gitRootCache);
      addWsHint(unwrapArg(tc?.args?.Path || tc?.args?.AbsolutePath || tc?.args?.TargetFile || tc?.args?.File || ""), false, workspaces, gitRootCache);
    }
  }
}

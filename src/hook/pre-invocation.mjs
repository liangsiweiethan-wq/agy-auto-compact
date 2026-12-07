#!/usr/bin/env node
/**
 * Thin fail-open PreInvocation delegate for agy-auto-compact:
 * Reads PLUGIN_DATA/config.json; when rehydrateEnabled !== false, delegates
 * to sibling agy-context/src/guard/cli.mjs instead of duplicating rehydrate logic
 * and strictly strips all output to metadata-free { injectSteps: [{ systemMessage: { systemMessage } }] }.
 * hooks.json ships disabled (enabled=false) by default to avoid no-op hook spawns.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfigSafe, resolveDataDir } from '../shared/config.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');
const MAX_CONFIG_BYTES = 64 * 1024;

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function readRawConfigFlags(dataDir) {
  const loaded = loadConfigSafe(dataDir, null);
  let rehydrateDisabled = Boolean(loaded?.ok && loaded.config?.rehydrateEnabled === false);
  let notificationsDisabled = Boolean(loaded?.ok && loaded.config?.notifications?.enabled === false);
  try {
    const cfgPath = path.join(dataDir, 'config.json');
    const st = lstatOrNull(cfgPath);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size >= MAX_CONFIG_BYTES) {
      return { rehydrateDisabled, notificationsDisabled };
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      if (raw.rehydrateEnabled === false) rehydrateDisabled = true;
      if (raw.notifications && typeof raw.notifications === 'object' && raw.notifications.enabled === false) {
        notificationsDisabled = true;
      }
    }
  } catch {
    // Keep safe defaults from loadConfigSafe.
  }
  return { rehydrateDisabled, notificationsDisabled };
}

export function sanitizeHookOutput(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return {};
  if (!Array.isArray(result.injectSteps) || result.injectSteps.length === 0) return {};
  const cleanSteps = [];
  for (const step of result.injectSteps) {
    const msg = step?.systemMessage?.systemMessage;
    if (typeof msg !== 'string' || !msg.length) return {};
    cleanSteps.push({ systemMessage: { systemMessage: msg } });
  }
  return { injectSteps: cleanSteps };
}

export function resolveDelegateGuardCli(env = process.env) {
  const override = typeof env?.AGY_CONTEXT_GUARD_CLI === 'string' ? env.AGY_CONTEXT_GUARD_CLI.trim() : '';
  if (override) {
    if (!path.isAbsolute(override)) return null;
    const target = path.resolve(override);
    const parentSt = lstatOrNull(path.dirname(target));
    const fileSt = lstatOrNull(target);
    if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) return null;
    return fileSt && !fileSt.isSymbolicLink() && fileSt.isFile() ? target : null;
  }

  const pluginsRoot = path.dirname(PLUGIN_ROOT);
  const segs = ['agy-context', 'src', 'guard', 'cli.mjs'];
  let cur = pluginsRoot;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]);
    const st = lstatOrNull(cur);
    if (!st || st.isSymbolicLink()) return null;
    if (i < segs.length - 1 ? !st.isDirectory() : !st.isFile()) return null;
  }
  try {
    const rootReal = fs.realpathSync(path.join(pluginsRoot, 'agy-context'));
    const fileReal = fs.realpathSync(cur);
    if (!fileReal.startsWith(rootReal + path.sep)) return null;
    return fileReal;
  } catch {
    return null;
  }
}

export async function runHook(rawInput, env = process.env, deps = {}) {
  try {
    if (!rawInput || (typeof rawInput === 'string' && !rawInput.trim())) return {};
    const dataDir = resolveDataDir({ env });
    const flags = readRawConfigFlags(dataDir);
    if (flags.rehydrateDisabled) return {};

    const delegatePath = resolveDelegateGuardCli(env);
    if (!delegatePath) return {};

    const mod = await import(pathToFileURL(delegatePath).href);
    if (typeof mod?.runGuardHook !== 'function') return {};

    const delegateEnv = { ...env };
    if (
      flags.notificationsDisabled ||
      env?.AGY_AUTO_COMPACT_NO_NOTIFY === '1' ||
      env?.AGY_CONTEXT_GUARD_NO_NOTIFY === '1'
    ) {
      delegateEnv.AGY_CONTEXT_NO_NOTIFY = '1';
    }
    const result = await mod.runGuardHook(rawInput, delegateEnv, deps);
    return sanitizeHookOutput(result);
  } catch {
    return {};
  }
}

function readStdin() {
  return new Promise((resolvePromise) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolvePromise(data));
    process.stdin.on('error', () => resolvePromise(''));
  });
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(THIS_FILE);
  } catch {
    return path.resolve(process.argv[1]) === THIS_FILE;
  }
}

if (isDirectMain()) {
  try {
    const raw = await readStdin();
    const out = await runHook(raw, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

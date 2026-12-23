#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { DEFAULT_CONFIG } from '../src/shared/constants.mjs';
import { computeDirHash } from '../src/shared/util.mjs';
import { UNSAFE_CODE_RULES } from './privacy-rules.mjs';

export const MAX_MJS_LOC = 400;
export const MAX_RENDERER_BUNDLE_BYTES = 35 * 1024;
const SYNTAX_ROOTS = ['src', 'sidecars', 'scripts', 'test'];
const LOC_ROOTS = ['src', 'sidecars', 'scripts', 'test'];
const SINK_ROOTS = ['src', 'sidecars', 'scripts'];

function countLinesWcStyle(text) {
  if (!text) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function walkFiles(dirPath, predicate, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (entry.isFile() && predicate(entry.name, full)) {
      out.push(full);
    }
  }
  return out;
}

function checkSyntaxAndLoc(repoRoot, errors) {
  const checked = new Set();
  for (const root of SYNTAX_ROOTS) {
    const isJsTarget = name => name.endsWith('.mjs') || (root === 'src' && name.endsWith('.js'));
    for (const file of walkFiles(join(repoRoot, root), isJsTarget)) {
      checked.add(file);
    }
  }
  if (checked.size === 0) {
    errors.push('No .mjs files found under src/, sidecars/, scripts/, or test/.');
    return 0;
  }

  for (const file of [...checked].sort()) {
    const rel = relative(repoRoot, file).split('\\').join('/');
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || err).trim();
      errors.push(`Syntax check failed in ${rel}: ${stderr}`);
    }

    const inLocRoot = LOC_ROOTS.some(r => rel.startsWith(`${r}/`));
    const isAppJs = rel === 'src/ui/assets/app.js';
    if (inLocRoot && (rel.endsWith('.mjs') || isAppJs)) {
      const lines = countLinesWcStyle(readFileSync(file, 'utf8'));
      if (lines > MAX_MJS_LOC) {
        errors.push(`LOC limit exceeded in ${rel}: ${lines} lines > ${MAX_MJS_LOC} max.`);
      }
    }
  }
  return checked.size;
}

function checkForbiddenSinks(repoRoot, errors) {
  for (const root of SINK_ROOTS) {
    const files = walkFiles(
      join(repoRoot, root),
      name => name.endsWith('.mjs') || name.endsWith('.js') || name.endsWith('.html'),
    );
    for (const file of files.sort()) {
      const rel = relative(repoRoot, file).split('\\').join('/');
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        for (const { rule, re, detail } of UNSAFE_CODE_RULES) {
          if (re.test(line)) {
            errors.push(`Forbidden sink (${rule}) at ${rel}:${i + 1}: ${detail}`);
          }
        }
      }
    }
  }
}

function parseDocConfigDefaults(markdown) {
  const defaults = new Map();
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*`[^`]+`\s*\|\s*`([^`]+)`\s*\|/);
    if (m) defaults.set(m[1], m[2]);
  }
  return defaults;
}

function checkDocParity(repoRoot, errors) {
  const expected = [
    ['mode', JSON.stringify(DEFAULT_CONFIG.mode)],
    ['transportMode', JSON.stringify(DEFAULT_CONFIG.transportMode)],
    ['percentThreshold', String(DEFAULT_CONFIG.percentThreshold)],
    ['tokenThreshold', String(DEFAULT_CONFIG.tokenThreshold)],
    ['idleGraceMs', String(DEFAULT_CONFIG.idleGraceMs)],
    ['maxAutoCompactions', String(DEFAULT_CONFIG.maxAutoCompactions)],
    ['postIdleMetricWaitMs', String(DEFAULT_CONFIG.postIdleMetricWaitMs)],
    ['sendReceiptTimeoutMs', String(DEFAULT_CONFIG.sendReceiptTimeoutMs)],
    ['outboxTtlMs', String(DEFAULT_CONFIG.outboxTtlMs)],
  ];
  for (const docName of ['README.md', 'README.en.md']) {
    const docPath = join(repoRoot, docName);
    if (!existsSync(docPath)) {
      errors.push(`Missing documentation file: ${docName}`);
      continue;
    }
    const defaults = parseDocConfigDefaults(readFileSync(docPath, 'utf8'));
    for (const [key, expectedVal] of expected) {
      const actual = defaults.get(key);
      if (actual !== expectedVal) {
        errors.push(`Doc parity mismatch in ${docName} for "${key}": expected ${expectedVal}, got ${actual ?? 'missing'}`);
      }
    }
  }
}

async function checkRendererBundle(repoRoot, errors) {
  const rendererDir = join(repoRoot, 'src', 'renderer');
  const bundlePath = join(rendererDir, 'bundle.mjs');
  if (!existsSync(bundlePath)) {
    errors.push('Missing src/renderer/bundle.mjs');
    return;
  }

  let mod;
  try {
    mod = await import(pathToFileURL(bundlePath).href);
  } catch (err) {
    errors.push(`Failed importing src/renderer/bundle.mjs: ${err?.message || err}`);
    return;
  }
  if (typeof mod?.buildRendererBundle !== 'function') {
    errors.push('src/renderer/bundle.mjs must export buildRendererBundle().');
    return;
  }

  const realBundle = mod.buildRendererBundle({
    config: { ...DEFAULT_CONFIG, mode: 'pre-send-auto', focusPrompt: '' },
    bridgeNonce: '0123456789abcdef0123456789abcdef',
    stateSnapshot: { sessions: {}, outbox: [] },
  });
  if (!realBundle || typeof realBundle.code !== 'string' || !realBundle.buildHash) {
    errors.push('buildRendererBundle() must return { code, buildHash }.');
    return;
  }
  const byteLen = Buffer.byteLength(realBundle.code, 'utf8');
  if (byteLen > MAX_RENDERER_BUNDLE_BYTES) {
    errors.push(`Renderer bundle exceeds ${MAX_RENDERER_BUNDLE_BYTES} bytes (got ${byteLen}).`);
  }
  try {
    new vm.Script(realBundle.code, { filename: 'renderer-bundle.vm.js' });
  } catch (err) {
    errors.push(`Renderer bundle failed JS parse in node:vm: ${err?.message || err}`);
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'agy-ac-bundle-check-'));
  try {
    const tmpSrc = join(sandbox, 'src');
    cpSync(join(repoRoot, 'src', 'shared'), join(tmpSrc, 'shared'), { recursive: true });
    cpSync(rendererDir, join(tmpSrc, 'renderer'), { recursive: true });

    const targetCandidate = ['i18n.mjs', 'composer-adapter.mjs', 'pill-ui.mjs', 'bridge-client.mjs']
      .map(name => join(tmpSrc, 'renderer', name))
      .find(p => existsSync(p));
    if (!targetCandidate) {
      errors.push('No renderer source module found under src/renderer/ for bundle hash smoke check.');
      return;
    }

    const baseDirHash = computeDirHash(join(tmpSrc, 'renderer'));
    writeFileSync(targetCandidate, `${readFileSync(targetCandidate, 'utf8')}\n// check-hash-probe\n`, 'utf8');
    const mutatedDirHash = computeDirHash(join(tmpSrc, 'renderer'));
    if (mutatedDirHash === baseDirHash) {
      errors.push('computeDirHash() failed to change when a renderer file was modified.');
    }

    const tmpBundleMod = await import(`${pathToFileURL(join(tmpSrc, 'renderer', 'bundle.mjs')).href}?probe=${Date.now()}`);
    const mutatedBundle = tmpBundleMod.buildRendererBundle({
      config: DEFAULT_CONFIG,
      bridgeNonce: 'check-nonce-0000',
      stateSnapshot: { sessions: {}, outbox: [] },
    });
    if (mutatedBundle.buildHash === realBundle.buildHash) {
      errors.push('buildRendererBundle().buildHash did not change when a renderer module was modified.');
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

export async function runCheck({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
} = {}) {
  const resolvedRoot = resolve(repoRoot);
  const errors = [];
  const checkedCount = checkSyntaxAndLoc(resolvedRoot, errors);
  checkForbiddenSinks(resolvedRoot, errors);
  checkDocParity(resolvedRoot, errors);
  await checkRendererBundle(resolvedRoot, errors);
  return { ok: errors.length === 0, checkedCount, errors };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  const res = await runCheck();
  if (!res.ok) {
    console.error(`Check failed (${res.errors.length} issue(s) across ${res.checkedCount} .mjs files):`);
    for (const err of res.errors) console.error(`- ${err}`);
    process.exit(1);
  }
  console.log(`Check passed (${res.checkedCount} .mjs files, <=${MAX_MJS_LOC} LOC, zero unsafe sinks, doc parity & bundle hash verified).`);
}

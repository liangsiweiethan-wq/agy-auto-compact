#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ID } from '../src/shared/constants.mjs';
import { MAX_MANIFEST_BYTES, PLUGIN_NAME_RE, isPlainObject } from './install-guard.mjs';
import {
  EMAIL_RE,
  PATH_RULES,
  PERSONAL_PROMPT_RULES,
  SECRET_RULES,
  SYNTHETIC_UUID_PREFIXES,
  UNSAFE_CODE_RULES,
  UUID_RE,
  hasForbiddenArtifactSuffix,
  isPlaceholderEmailDomain,
} from './privacy-rules.mjs';

export { MAX_MANIFEST_BYTES, PLUGIN_ID, PLUGIN_NAME_RE };

const ALWAYS_SKIP_DIRS = new Set(['.git', 'node_modules']);

function loadGitignoreMatchers(repoRoot) {
  const gitignorePath = join(repoRoot, '.gitignore');
  const dirNames = new Set();
  const exactNames = new Set();
  const suffixes = [];
  if (!existsSync(gitignorePath)) return { dirNames, exactNames, suffixes };

  for (const raw of readFileSync(gitignorePath, 'utf8').split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    if (trimmed.endsWith('/')) {
      const cleaned = trimmed.replace(/^\/+/, '').replace(/\/+$/, '');
      if (cleaned && !cleaned.includes('*')) dirNames.add(cleaned);
    } else if (trimmed.startsWith('*.') && !trimmed.slice(2).includes('*')) {
      suffixes.push(trimmed.slice(1));
    } else if (!trimmed.includes('/') && !trimmed.includes('*')) {
      exactNames.add(trimmed);
    }
  }
  return { dirNames, exactNames, suffixes };
}

function isIgnoredEntry(name, isDir, matchers) {
  if (ALWAYS_SKIP_DIRS.has(name)) return true;
  if (isDir && matchers.dirNames.has(name)) return true;
  if (matchers.exactNames.has(name)) return true;
  return !isDir && matchers.suffixes.some(ext => name.endsWith(ext));
}

function validateManifests(repoRoot, findings) {
  const manifestPath = join(repoRoot, 'plugin.json');
  const st = existsSync(manifestPath) ? lstatSync(manifestPath) : null;
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size >= MAX_MANIFEST_BYTES) {
    findings.push({
      rule: 'manifest-invalid',
      file: 'plugin.json',
      line: 0,
      detail: 'plugin.json must be a regular non-symlink file smaller than 32 KiB',
    });
  } else {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (!isPlainObject(parsed)) throw new Error('root must be an object');
      if (typeof parsed.name !== 'string' || !PLUGIN_NAME_RE.test(parsed.name) || parsed.name !== PLUGIN_ID) {
        findings.push({
          rule: 'manifest-invalid',
          file: 'plugin.json',
          line: 0,
          detail: `plugin.json "name" must equal "${PLUGIN_ID}" and match ${PLUGIN_NAME_RE}`,
        });
      }
      if (typeof parsed.version !== 'string' || !/^\d+\.\d+\.\d+/.test(parsed.version)) {
        findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'invalid semver version' });
      }
      if (typeof parsed.displayName !== 'string' || !parsed.displayName.trim()) {
        findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'empty displayName' });
      }
      if (typeof parsed.description !== 'string' || !parsed.description.trim()) {
        findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'empty description' });
      }
    } catch (err) {
      findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: String(err?.message || err) });
    }
  }

  const hooksPath = join(repoRoot, 'hooks.json');
  const hSt = existsSync(hooksPath) ? lstatSync(hooksPath) : null;
  if (!hSt || hSt.isSymbolicLink() || !hSt.isFile()) {
    findings.push({ rule: 'manifest-invalid', file: 'hooks.json', line: 0, detail: 'Missing regular hooks.json' });
  } else {
    try {
      const hParsed = JSON.parse(readFileSync(hooksPath, 'utf8'));
      if (!isPlainObject(hParsed) || !isPlainObject(hParsed[PLUGIN_ID]) || !Array.isArray(hParsed[PLUGIN_ID].PreInvocation)) {
        findings.push({
          rule: 'manifest-invalid',
          file: 'hooks.json',
          line: 0,
          detail: `hooks.json must define "${PLUGIN_ID}.PreInvocation"`,
        });
      }
    } catch (err) {
      findings.push({ rule: 'manifest-invalid', file: 'hooks.json', line: 0, detail: String(err?.message || err) });
    }
  }
}

function checkTrackedGitArtifacts(repoRoot, findings) {
  if (!existsSync(join(repoRoot, '.git'))) {
    return { available: false, ok: true, trackedCount: 0, error: '' };
  }
  let output;
  try {
    output = execFileSync('git', ['ls-files', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const errMsg = String(err?.stderr || err?.message || err).trim() || 'git ls-files failed';
    findings.push({
      rule: 'incomplete-git-check',
      file: '.git',
      line: 0,
      detail: `git ls-files failed; tracked-artifact verification incomplete (${errMsg})`,
    });
    return { available: true, ok: false, trackedCount: 0, error: errMsg };
  }
  const tracked = output.split('\0').filter(Boolean);
  for (const relPosix of tracked) {
    if (hasForbiddenArtifactSuffix(relPosix) || relPosix.toLowerCase().endsWith('.log')) {
      findings.push({
        rule: 'tracked-artifact',
        file: relPosix,
        line: 0,
        detail: 'Forbidden transcript, SQLite, or log artifact is tracked in git',
      });
    }
  }
  return { available: true, ok: true, trackedCount: tracked.length, error: '' };
}

const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|eot|pdf|zip|gz|tar|wasm|exe|dll|dylib|so)$/i;

function decodeTextBuffer(buf, relPosix) {
  if (BINARY_EXT_RE.test(relPosix)) return null;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    const evenLen = body.length - (body.length % 2);
    for (let i = 0; i < evenLen; i += 2) {
      const hi = body[i];
      body[i] = body[i + 1];
      body[i + 1] = hi;
    }
    return body.subarray(0, evenLen).toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  if (!buf.includes(0)) return buf.toString('utf8');
  if (buf.length >= 4 && buf.length % 2 === 0) {
    let oddZero = 0;
    let evenZero = 0;
    const pairs = Math.min(buf.length / 2, 256);
    for (let i = 0; i < pairs; i += 1) {
      if (buf[i * 2] === 0) evenZero += 1;
      if (buf[i * 2 + 1] === 0) oddZero += 1;
    }
    if (oddZero > pairs * 0.4 && evenZero < pairs * 0.1) return buf.toString('utf16le');
    if (evenZero > pairs * 0.4 && oddZero < pairs * 0.1) {
      const swapped = Buffer.from(buf);
      for (let i = 0; i < swapped.length; i += 2) {
        const hi = swapped[i];
        swapped[i] = swapped[i + 1];
        swapped[i + 1] = hi;
      }
      return swapped.toString('utf16le');
    }
  }
  return null;
}

function scanTextFile(filePath, relPosix, findings) {
  const buf = readFileSync(filePath);
  const text = decodeTextBuffer(buf, relPosix);
  if (text === null) return false;

  const isCheckedCode =
    relPosix.startsWith('src/') || relPosix.startsWith('sidecars/') || relPosix.startsWith('scripts/');
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;

    for (const { rule, re, detail } of PATH_RULES) {
      if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
    }
    for (const { rule, re, detail } of SECRET_RULES) {
      if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
    }
    for (const { rule, re, detail } of PERSONAL_PROMPT_RULES) {
      if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
    }

    EMAIL_RE.lastIndex = 0;
    let emailMatch;
    while ((emailMatch = EMAIL_RE.exec(line)) !== null) {
      if (!isPlaceholderEmailDomain(emailMatch[1])) {
        findings.push({
          rule: 'personal-email',
          file: relPosix,
          line: lineNum,
          detail: `Non-placeholder email domain "@${emailMatch[1]}" detected`,
        });
      }
    }

    UUID_RE.lastIndex = 0;
    let uuidMatch;
    while ((uuidMatch = UUID_RE.exec(line)) !== null) {
      const lowerUuid = uuidMatch[0].toLowerCase();
      if (!SYNTHETIC_UUID_PREFIXES.some(prefix => lowerUuid.startsWith(prefix))) {
        findings.push({
          rule: 'real-uuid',
          file: relPosix,
          line: lineNum,
          detail: 'Potential real conversation/user UUID detected',
        });
      }
    }

    if (isCheckedCode) {
      for (const { rule, re, detail } of UNSAFE_CODE_RULES) {
        if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
      }
    }
  }
  return true;
}

export function runPrivacyScan({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
} = {}) {
  const resolvedRoot = resolve(repoRoot);
  const matchers = loadGitignoreMatchers(resolvedRoot);
  const findings = [];
  let scannedFiles = 0;
  let skippedBinaryFiles = 0;

  validateManifests(resolvedRoot, findings);
  const gitStatus = checkTrackedGitArtifacts(resolvedRoot, findings);

  function walk(dirPath) {
    for (const name of readdirSync(dirPath).sort()) {
      const fullPath = join(dirPath, name);
      const relPosix = relative(resolvedRoot, fullPath).split('\\').join('/');
      const st = lstatSync(fullPath);

      if (st.isSymbolicLink()) {
        if (!ALWAYS_SKIP_DIRS.has(name)) {
          findings.push({ rule: 'symlink', file: relPosix, line: 0, detail: 'Symlinks are forbidden in repository' });
        }
        continue;
      }

      const inRuntimeDir =
        relPosix === 'src' ||
        relPosix.startsWith('src/') ||
        relPosix === 'sidecars' ||
        relPosix.startsWith('sidecars/') ||
        relPosix === 'assets' ||
        relPosix.startsWith('assets/');

      if (st.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(name) || (!inRuntimeDir && isIgnoredEntry(name, true, matchers))) continue;
        walk(fullPath);
        continue;
      }
      if (st.isFile()) {
        if (hasForbiddenArtifactSuffix(name)) {
          findings.push({
            rule: 'transcript-artifact',
            file: relPosix,
            line: 0,
            detail: 'Raw transcript or SQLite artifact file is forbidden in repository',
          });
          continue;
        }
        if (!inRuntimeDir && isIgnoredEntry(name, false, matchers)) continue;
        if (scanTextFile(fullPath, relPosix, findings)) scannedFiles += 1;
        else skippedBinaryFiles += 1;
      }
    }
  }

  walk(resolvedRoot);

  return {
    status: findings.length === 0 ? 'PASS' : 'FAIL',
    scannedFiles,
    skippedBinaryFiles,
    gitStatus,
    findingCount: findings.length,
    findings,
  };
}

function parseCliArgs(argv) {
  let repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--root') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) throw new Error('Option --root requires a directory path.');
      repoRoot = val;
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const val = arg.slice('--root='.length);
      if (!val) throw new Error('Option --root requires a directory path.');
      repoRoot = val;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return { repoRoot, help };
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
  try {
    const { repoRoot, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log('Usage: node scripts/privacy-scan.mjs [--root <dir>]');
      process.exit(0);
    }
    const report = runPrivacyScan({ repoRoot });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.status === 'PASS' ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ status: 'FAIL', error: String(err?.message || err) }, null, 2));
    process.exit(1);
  }
}

#!/usr/bin/env node
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLUGIN_NAME_RE = /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/;
export const MAX_MANIFEST_BYTES = 32 * 1024;

const ALWAYS_SKIP_DIRS = new Set(['.git', 'node_modules']);

// Dynamically build patterns so this script does not contain literal matches for its own rules.
const PATH_RULES = [
  {
    rule: 'hardcoded-user-path',
    re: new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'Users', ''].join('\\/')),
    detail: 'Hardcoded macOS user path detected',
  },
  {
    rule: 'hardcoded-user-path',
    re: new RegExp('[A-Za-z]:\\\\+' + 'Users' + '\\\\+', 'i'),
    detail: 'Hardcoded Windows user path detected',
  },
  {
    rule: 'hardcoded-user-path',
    re: new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'home', '[a-z]'].join('\\/')),
    detail: 'Hardcoded Linux home path detected',
  },
];

const SECRET_RULES = [
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'sk' + '-(?:proj-|ant-)?[A-Za-z0-9]{16,}'),
    detail: 'Potential API secret key detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'gh' + 'o_'),
    detail: 'Potential GitHub OAuth token detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'gh' + 'p_'),
    detail: 'Potential GitHub personal access token detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'AI' + 'za[A-Za-z0-9_-]{20,}'),
    detail: 'Potential Google API key detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'Bea' + 'rer\\s+[A-Za-z0-9._-]{20,}'),
    detail: 'Potential Bearer authorization token detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('-----BEGIN (?:[A-Z0-9 ]+ )?' + 'PRIVATE KEY-----'),
    detail: 'Potential private key block detected',
  },
];

const UNSAFE_DOM_RULES = [
  {
    rule: 'unsafe-dom-sink',
    re: new RegExp('\\b' + 'inner' + 'HTML\\b'),
    detail: 'Forbidden DOM sink in runtime code',
  },
  {
    rule: 'unsafe-dom-sink',
    re: new RegExp('\\b' + 'outer' + 'HTML\\b'),
    detail: 'Forbidden DOM sink in runtime code',
  },
  {
    rule: 'unsafe-dom-sink',
    re: new RegExp('\\b' + 'insertAdjacent' + 'HTML\\b'),
    detail: 'Forbidden DOM sink in runtime code',
  },
  {
    rule: 'unsafe-dom-sink',
    re: new RegExp('\\b' + 'ev' + 'al\\s*\\('),
    detail: 'Forbidden dynamic eval call in runtime code',
  },
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;
const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'example.edu',
  'localhost',
  'localhost.localdomain',
  'invalid',
  'test',
]);

function isPlaceholderEmailDomain(domain) {
  const lower = String(domain || '').toLowerCase();
  if (PLACEHOLDER_EMAIL_DOMAINS.has(lower)) return true;
  if (lower.endsWith('.example.com') || lower.endsWith('.example') || lower.endsWith('.invalid')) {
    return true;
  }
  return false;
}

function loadGitignoreMatchers(repoRoot) {
  const gitignorePath = join(repoRoot, '.gitignore');
  const dirNames = new Set();
  const exactNames = new Set();
  const suffixes = [];

  if (!existsSync(gitignorePath)) {
    return { dirNames, exactNames, suffixes };
  }
  const lines = readFileSync(gitignorePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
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
  if (!isDir && matchers.suffixes.some(ext => name.endsWith(ext))) return true;
  return false;
}

function validateManifest(repoRoot, findings) {
  const manifestPath = join(repoRoot, 'plugin.json');
  let st;
  try {
    st = lstatSync(manifestPath);
  } catch {
    findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'Missing plugin.json' });
    return;
  }
  if (st.isSymbolicLink()) {
    findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'plugin.json must not be a symlink' });
    return;
  }
  if (!st.isFile()) {
    findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'plugin.json must be a regular file' });
    return;
  }
  if (st.size >= MAX_MANIFEST_BYTES) {
    findings.push({
      rule: 'manifest-invalid',
      file: 'plugin.json',
      line: 0,
      detail: `plugin.json size ${st.size} bytes must be < ${MAX_MANIFEST_BYTES} bytes`,
    });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    findings.push({
      rule: 'manifest-invalid',
      file: 'plugin.json',
      line: 0,
      detail: `Invalid JSON: ${err?.message || err}`,
    });
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'plugin.json root must be an object' });
    return;
  }
  if (typeof parsed.name !== 'string' || !PLUGIN_NAME_RE.test(parsed.name)) {
    findings.push({
      rule: 'manifest-invalid',
      file: 'plugin.json',
      line: 0,
      detail: `plugin.json "name" fails required pattern ${PLUGIN_NAME_RE}`,
    });
  }
}

function scanTextFile(filePath, relPosix, findings) {
  const buf = readFileSync(filePath);
  // Skip binary files containing NUL bytes.
  if (buf.includes(0)) return false;

  const isRuntimeCode = relPosix.startsWith('lib/') || relPosix.startsWith('sidecars/');
  const lines = buf.toString('utf8').split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;

    for (const { rule, re, detail } of PATH_RULES) {
      if (re.test(line)) {
        findings.push({ rule, file: relPosix, line: lineNum, detail });
      }
    }

    for (const { rule, re, detail } of SECRET_RULES) {
      if (re.test(line)) {
        findings.push({ rule, file: relPosix, line: lineNum, detail });
      }
    }

    EMAIL_RE.lastIndex = 0;
    let emailMatch;
    while ((emailMatch = EMAIL_RE.exec(line)) !== null) {
      const domain = emailMatch[1];
      if (!isPlaceholderEmailDomain(domain)) {
        findings.push({
          rule: 'personal-email',
          file: relPosix,
          line: lineNum,
          detail: `Non-placeholder email domain "@${domain}" detected`,
        });
      }
    }

    if (isRuntimeCode) {
      for (const { rule, re, detail } of UNSAFE_DOM_RULES) {
        if (re.test(line)) {
          findings.push({ rule, file: relPosix, line: lineNum, detail });
        }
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

  validateManifest(resolvedRoot, findings);

  function walk(dirPath) {
    const entries = readdirSync(dirPath).sort();
    for (const name of entries) {
      const fullPath = join(dirPath, name);
      const relPosix = relative(resolvedRoot, fullPath).split('\\').join('/');
      const st = lstatSync(fullPath);

      if (st.isSymbolicLink()) {
        if (!ALWAYS_SKIP_DIRS.has(name)) {
          findings.push({
            rule: 'symlink',
            file: relPosix,
            line: 0,
            detail: 'Symlinks are forbidden in repository',
          });
        }
        continue;
      }

      const inRuntimeDir = relPosix === 'lib' || relPosix.startsWith('lib/') || relPosix === 'sidecars' || relPosix.startsWith('sidecars/');

      if (st.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(name) || (!inRuntimeDir && isIgnoredEntry(name, true, matchers))) continue;
        walk(fullPath);
        continue;
      }

      if (st.isFile()) {
        if (!inRuntimeDir && isIgnoredEntry(name, false, matchers)) continue;
        if (scanTextFile(fullPath, relPosix, findings)) {
          scannedFiles += 1;
        } else {
          skippedBinaryFiles += 1;
        }
      }
    }
  }

  walk(resolvedRoot);

  return {
    status: findings.length === 0 ? 'PASS' : 'FAIL',
    scannedFiles,
    skippedBinaryFiles,
    findingCount: findings.length,
    findings,
  };
}

function parseCliArgs(argv) {
  let repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--root') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('Option --root requires a directory path.');
      }
      repoRoot = val;
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const val = arg.slice('--root='.length);
      if (!val) {
        throw new Error('Option --root requires a directory path.');
      }
      repoRoot = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { repoRoot, help };
}

const isMain = Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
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

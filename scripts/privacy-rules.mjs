// Shared pattern rules constructed dynamically so scanners never trigger their own literals.
export const FORBIDDEN_DATA_FILE_SUFFIXES = Object.freeze([
  '.jsonl',
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.db',
]);

export const PATH_RULES = Object.freeze([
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
]);

export const SECRET_RULES = Object.freeze([
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'sk' + '-(?:proj-|ant-)?[A-Za-z0-9]{16,}'),
    detail: 'Potential API secret key detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'gh' + 'o_[A-Za-z0-9_]{12,}'),
    detail: 'Potential GitHub OAuth token detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'gh' + 'p_[A-Za-z0-9_]{12,}'),
    detail: 'Potential GitHub personal access token detected',
  },
  {
    rule: 'secret-token',
    re: new RegExp('\\b' + 'github_' + 'pat_[A-Za-z0-9_]{20,}'),
    detail: 'Potential GitHub fine-grained PAT detected',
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
]);

export const UNSAFE_CODE_RULES = Object.freeze([
  {
    rule: 'unsafe-eval',
    re: new RegExp('\\b' + 'ev' + 'al\\s*\\('),
    detail: 'Forbidden dynamic eval call in runtime/script code',
  },
  {
    rule: 'unsafe-eval',
    re: new RegExp('\\bnew\\s+' + 'Func' + 'tion\\s*\\('),
    detail: 'Forbidden dynamic Function constructor in runtime/script code',
  },
  {
    rule: 'unsafe-dom-sink',
    re: new RegExp('\\b' + 'inner' + 'HTML\\b'),
    detail: 'Forbidden DOM HTML sink in runtime/script code',
  },
  {
    rule: 'unsafe-dom-sink',
    re: new RegExp('\\b' + 'outer' + 'HTML\\b'),
    detail: 'Forbidden DOM HTML sink in runtime/script code',
  },
  {
    rule: 'unsafe-dom-sink',
    re: new RegExp('\\b' + 'insertAdjacent' + 'HTML\\b'),
    detail: 'Forbidden DOM HTML sink in runtime/script code',
  },
  {
    rule: 'unsafe-hook-metadata',
    re: new RegExp('systemMessage' + '\\.metadata\\b'),
    detail: 'Forbidden hook metadata property on systemMessage (Antigravity 2.38.0 panic hazard)',
  },
]);

export const PERSONAL_PROMPT_RULES = Object.freeze([
  {
    rule: 'personal-prompt-leak',
    re: new RegExp('压缩仅折叠' + '历史消息' + '，不改变既有'),
    detail: 'Personal local re-anchor prompt must not be committed into the repository',
  },
  {
    rule: 'personal-prompt-leak',
    re: new RegExp('主动技能路由' + '（`' + 'design-grill'),
    detail: 'Personal local re-anchor routing phrase must not be committed into the repository',
  },
  {
    rule: 'personal-prompt-leak',
    re: new RegExp('不因摘要稀释' + '回弹安全腔'),
    detail: 'Personal local re-anchor phrase must not be committed into the repository',
  },
  {
    rule: 'personal-prompt-leak',
    re: new RegExp('人设口径' + '及前置授权'),
    detail: 'Personal local re-anchor phrase must not be committed into the repository',
  },
]);
export const PERSONAL_PROMPT_RULE = PERSONAL_PROMPT_RULES[0];

export const UUID_RE = new RegExp(
  '\\b[0-9a-f]{8}-[0-9a-f]{4}-' + '[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\b',
  'gi',
);
export const SYNTHETIC_UUID_PREFIXES = Object.freeze([
  '00000000-',
  '11111111-',
  '12345678-',
  'aaaaaaaa-',
  'deadbeef-',
  'ffffffff-',
]);

export const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;
const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'example.edu',
  'localhost',
  'localhost.localdomain',
  'invalid',
  'test',
  'users.noreply.github.com',
]);

export function isPlaceholderEmailDomain(domain) {
  const lower = String(domain || '').toLowerCase();
  if (PLACEHOLDER_EMAIL_DOMAINS.has(lower)) return true;
  return (
    lower.endsWith('.example.com') ||
    lower.endsWith('.example') ||
    lower.endsWith('.invalid') ||
    lower.endsWith('.localhost')
  );
}

export function hasForbiddenArtifactSuffix(name) {
  const lower = String(name || '').toLowerCase();
  return FORBIDDEN_DATA_FILE_SUFFIXES.some(ext => lower.endsWith(ext));
}

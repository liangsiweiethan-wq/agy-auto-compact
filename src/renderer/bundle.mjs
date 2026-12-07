import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_BINDING, PLUGIN_ID, VERSION } from '../shared/constants.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_ORDER = Object.freeze(['i18n.mjs', 'composer-adapter.mjs', 'pill-ui.mjs', 'bridge-client.mjs']);
const RENDERER_CONFIG_KEYS = Object.freeze([
  'mode', 'percentThreshold', 'tokenThreshold', 'idleGraceMs',
  'maxAutoCompactions', 'focusPreset', 'focusPrompt', 'autoResend', 'language', 'telemetryPollMs',
]);

const IMPORT_RE = /^[ \t]*import\s+(?:(?:type\s+)?(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*\{[^}]*\})?)\s+from\s+)?['"][^'"]+['"]\s*;?[ \t]*(?:\r?\n|$)/gm;
const EXPORT_DECL_RE = /^[ \t]*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm;
const EXPORT_DEFAULT_RE = /^[ \t]*export\s+default\s+/gm;
const EXPORT_LIST_RE = /^[ \t]*export\s*\{[^}]*\}\s*(?:from\s+['"][^'"]+['"])?\s*;?[ \t]*(?:\r?\n|$)/gm;
const ID_RE = /[A-Za-z0-9_$]/;
const REGEX_PREV_KW = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'else', 'do']);

export function stripEsmModule(source) {
  return String(source || '')
    .replace(IMPORT_RE, '')
    .replace(EXPORT_DECL_RE, '')
    .replace(EXPORT_DEFAULT_RE, '')
    .replace(EXPORT_LIST_RE, '');
}

function compactJs(src) {
  let out = '', i = 0, prevSig = '', prevWord = '';
  const tplDepths = [];
  const canStartRegex = () => !prevSig || '([{,;:=!?&|^~+-*/%<>\n'.includes(prevSig) || REGEX_PREV_KW.has(prevWord);
  while (i < src.length) {
    const ch = src[i];
    if (tplDepths.length > 0 && tplDepths[tplDepths.length - 1] === 0) {
      if (ch === '`') { tplDepths.pop(); out += ch; i += 1; prevSig = '`'; prevWord = ''; continue; }
      if (ch === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
      if (ch === '$' && src[i + 1] === '{') { tplDepths[tplDepths.length - 1] = 1; out += '${'; i += 2; prevSig = '{'; prevWord = ''; continue; }
      out += ch; i += 1; continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch; out += q; i += 1;
      while (i < src.length) {
        const c = src[i];
        if (c === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
        out += c; i += 1;
        if (c === q) break;
      }
      prevSig = q; prevWord = ''; continue;
    }
    if (ch === '`') { tplDepths.push(0); out += ch; i += 1; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2; continue;
    }
    if (ch === '/' && canStartRegex()) {
      out += '/'; i += 1; let inClass = false;
      while (i < src.length) {
        const c = src[i];
        if (c === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        out += c; i += 1;
        if (c === '/' && !inClass) break;
      }
      while (i < src.length && /[a-z]/i.test(src[i])) { out += src[i]; i += 1; }
      prevSig = '/'; prevWord = ''; continue;
    }
    if (ch === ';') {
      let j = i + 1; while (j < src.length && (src[j] === ' ' || src[j] === '\t' || src[j] === '\r' || src[j] === '\n')) j += 1;
      if (src[j] === '}') { i += 1; continue; }
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      while (i < src.length && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r')) i += 1;
      const nxt = src[i] || '';
      const last = out[out.length - 1] || '';
      if ((ID_RE.test(last) && ID_RE.test(nxt)) || (last === '+' && nxt === '+') || (last === '-' && nxt === '-')) out += ' ';
      continue;
    }
    if (ch === '\n') {
      while (i < src.length && (src[i] === '\n' || src[i] === '\r' || src[i] === ' ' || src[i] === '\t')) i += 1;
      const last = out[out.length - 1] || '', nxt = src[i] || '';
      if (last && last !== '\n' && !'{([,;'.includes(last) && !'}]),;'.includes(nxt)) {
        if (ID_RE.test(last) && ID_RE.test(nxt)) out += '\n';
        else if (!';'.includes(last)) { out += '\n'; prevSig = '\n'; prevWord = ''; }
      }
      continue;
    }
    if (tplDepths.length > 0 && tplDepths[tplDepths.length - 1] > 0) {
      if (ch === '{') tplDepths[tplDepths.length - 1] += 1;
      else if (ch === '}') {
        tplDepths[tplDepths.length - 1] -= 1;
        if (tplDepths[tplDepths.length - 1] === 0) { out += '}'; i += 1; prevSig = '}'; prevWord = ''; continue; }
      }
    }
    out += ch;
    if (ID_RE.test(ch)) prevWord = ID_RE.test(prevSig) ? prevWord + ch : ch;
    else prevWord = '';
    prevSig = ch; i += 1;
  }
  return out;
}

function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function pickRendererConfig(cfg = {}) {
  if (!cfg || typeof cfg !== 'object') return {};
  const out = {};
  for (const k of RENDERER_CONFIG_KEYS) if (cfg[k] !== undefined) out[k] = cfg[k];
  return out;
}

export function buildRendererBundle({ config = {}, bridgeNonce = '', stateSnapshot = {}, meta = {} } = {}) {
  const rawParts = MODULE_ORDER.map(name => readFileSync(join(HERE, name), 'utf8'));
  const computedHash = createHash('sha256').update(`${VERSION}\n${rawParts.join('\n')}`).digest('hex').slice(0, 16);
  const runtimeBody = compactJs(rawParts.map(src => stripEsmModule(src).trim()).join('\n'));
  const buildHash = String(meta.buildHash || computedHash);
  const rawCfg = pickRendererConfig(config);
  const snap = stateSnapshot && typeof stateSnapshot === 'object'
    ? {
        ...stateSnapshot,
        ...(Array.isArray(stateSnapshot.outbox)
          ? { outbox: stateSnapshot.outbox.map(it => { if (!it || typeof it !== 'object') return it; const { lexicalJSON: _, ...rest } = it; return rest; }) }
          : {}),
      }
    : {};
  const { pluginId: mPid, version: mVer, bridgeBindingName: mBb, ...restMeta } = meta || {};
  const mergedMeta = {
    ...(mPid && mPid !== PLUGIN_ID ? { pluginId: mPid } : {}),
    ...(mVer && mVer !== VERSION ? { version: mVer } : {}),
    ...restMeta,
    buildHash,
  };
  const bridgeBindingName = mBb && mBb !== BRIDGE_BINDING ? String(mBb) : '';
  const renderCode = cfgObj => [
    '(() => {',
    "'use strict';",
    runtimeBody,
    `return initRendererRuntime({config:${safeJson(cfgObj)},meta:${safeJson(mergedMeta)},bridgeNonce:${safeJson(String(bridgeNonce || ''))},initialState:${safeJson(snap)}${bridgeBindingName ? `,bridgeBindingName:${safeJson(bridgeBindingName)}` : ''}});`,
    '})();',
  ].join('\n');
  let code = renderCode(rawCfg);
  if (Buffer.byteLength(code, 'utf8') > 35_840 && rawCfg.focusPrompt) {
    code = renderCode({ ...rawCfg, focusPrompt: '' });
  }
  return { code, buildHash };
}

export function buildProbeExpression() {
  return `(() => {
  const inst = globalThis.__agyAutoCompact;
  if (inst && typeof inst.getState === 'function') return { installed: true, ...inst.getState() };
  const m = String(location?.pathname || '').match(/^\\/c\\/([a-zA-Z0-9_-]+)(?:\\/|$)/);
  let card = null, editor = null;
  for (const c of document?.querySelectorAll?.('.surface-composer-card') || []) {
    if (!c.isConnected || c.closest('[data-agy-editor-slot],[data-testid="agy-inline-edit-host"]')) continue;
    const e = c.querySelector('[data-lexical-editor="true"],[contenteditable="true"]');
    if (e) { card = c; editor = e; break; }
  }
  const le = editor?.__lexicalEditor;
  let cascadeId = m ? m[1] : '';
  try { const ad = globalThis.__agyNativeAdapter; if (ad?.composerCascadeId && editor) cascadeId = String(ad.composerCascadeId(editor) || cascadeId || '').trim(); } catch {}
  const aria = String((card || document)?.querySelector?.('[data-testid="context-usage-indicator"]')?.getAttribute?.('aria-label') || '');
  const pm = aria.match(/(\\d+(?:\\.\\d+)?)\\s*%/);
  return {
    installed: false, version: null, pathname: location?.pathname || '', cascadeId,
    health: { hasCard: Boolean(card), hasEditor: Boolean(editor), hasLexical: Boolean(le), hasBeautifulMention: Boolean(le?._nodes?.get?.('beautifulMention')?.klass), hasContextScopeMention: Boolean(le?._nodes?.get?.('contextScopeItemMention')?.klass), usageSource: pm ? 'native-aria' : 'none' },
    usage: { usedPercent: pm ? Number(pm[1]) : null, source: pm ? 'native-aria' : 'none' },
  };
})()`;
}

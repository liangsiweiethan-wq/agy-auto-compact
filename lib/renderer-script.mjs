import { readFileSync } from 'node:fs';
import {
  COMPACT_COMMAND,
  DEFAULT_CONFIG,
  VALID_MODES,
  evaluateCompactionResult,
  evaluateTrigger,
  formatUsageText,
  hasUsageDroppedBelowHysteresis,
  normalizeConfig,
  sanitizeFocusPrompt,
} from './config.mjs';

function readPackageVersion() {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
    if (typeof manifest?.version === 'string' && manifest.version.trim()) {
      return manifest.version.trim();
    }
  } catch {}
  return '1.0.0';
}

export const RENDERER_VERSION = readPackageVersion();

function clampInt(val, fallback, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

const SHARED_PURE_HELPERS = [
  `const PLUGIN_ID = 'agy-powertools-mods-auto-compact';`,
  `const COMPACT_COMMAND = ${JSON.stringify(COMPACT_COMMAND)};`,
  `const VALID_MODES = ${JSON.stringify(VALID_MODES)};`,
  `const DEFAULT_CONFIG = ${JSON.stringify(DEFAULT_CONFIG)};`,
  clampInt.toString(),
  sanitizeFocusPrompt.toString(),
  normalizeConfig.toString(),
  formatUsageText.toString(),
  hasUsageDroppedBelowHysteresis.toString(),
  evaluateTrigger.toString(),
  evaluateCompactionResult.toString(),
].join('\n');

export function buildRendererScript(rawConfig = {}, meta = {}) {
  const cfg = normalizeConfig(rawConfig);
  const buildHash = String(meta.buildHash || RENDERER_VERSION);
  const serializedCfg = JSON.stringify(cfg);
  const serializedMeta = JSON.stringify({
    pluginId: 'agy-powertools-mods-auto-compact',
    version: RENDERER_VERSION,
    buildHash,
  });

  return `(() => {
  // Only run in top-level loopback Antigravity Hub window.
  try {
    if (window !== window.top) return;
    const h = String(location.hostname || '').toLowerCase();
    const p = String(location.protocol || '').toLowerCase();
    if ((p !== 'http:' && p !== 'https:') || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(h)) return;
  } catch {
    return;
  }

  const META = ${serializedMeta};
  try {
    const existing = globalThis.__ptModAutoCompact;
    if (existing) {
      if (existing.buildHash === META.buildHash && typeof existing.setConfig === 'function') {
        existing.setConfig(${serializedCfg});
        return;
      }
      if (typeof existing.dispose === 'function') {
        existing.dispose({ restoreDraft: true });
      }
    }
  } catch {}

  ${SHARED_PURE_HELPERS}

  let CFG = normalizeConfig(${serializedCfg});
  const ROOT_ATTR = 'data-agy-ext-root';
  const ROOT_VAL = PLUGIN_ID;
  const STYLE_ID = 'ptmod-auto-compact-style';
  const DRAFT_KEY_PREFIX = 'ptmod:auto-compact:draft:';
  const DRAFT_TTL_MS = 10 * 60 * 1000;
  const SEND_BTN_SELECTOR = '[data-testid="send-button"],button[aria-label="Send message"],button[aria-label="发送消息"],button[aria-label="傳送訊息"],button[type="submit"]';

  let disposed = false;
  let bypassUntilMs = 0;
  let toastTimer = null;
  let settingsOpen = false;
  let lastWarningMsg = '';

  const jobsByCascade = new Map();
  const convStates = new Map(); // cascadeId -> { userPaused, bypassOnce, circuitOpen, lastAttemptAt, lastCompaction, compactionsCount }
  const confirmStates = new Map(); // cascadeId -> { draftSignature, cleanup }
  const fallbackStrategiesWarned = new Set();

  function now() { return Date.now(); }
  const sleep = ms => new Promise(res => setTimeout(res, ms));

  function getConvState(cascadeId) {
    if (!cascadeId) return { userPaused: false, bypassOnce: false, circuitOpen: false, lastAttemptAt: 0, lastCompaction: null, compactionsCount: 0 };
    let st = convStates.get(cascadeId);
    if (!st) {
      st = { userPaused: false, bypassOnce: false, circuitOpen: false, lastAttemptAt: 0, lastCompaction: null, compactionsCount: 0 };
      convStates.set(cascadeId, st);
    }
    return st;
  }

  function currentRouteCascadeId() {
    const m = String(location.pathname || '').match(/^\\/c\\/([a-zA-Z0-9_-]+)(?:\\/|$)/);
    return m ? m[1] : '';
  }

  function ensureStyle() {
    let style = document.getElementById(STYLE_ID);
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.setAttribute(ROOT_ATTR, ROOT_VAL);
      (document.head || document.documentElement).appendChild(style);
    }
    style.textContent = [
      '.ptmod-auto-compact-host{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 2px 6px 2px;padding:6px 10px;border-radius:10px;border:1px solid var(--border,rgba(128,128,128,.25));background:var(--card,rgba(128,128,128,.08));color:var(--foreground,inherit);font-size:12px;line-height:1.4;box-sizing:border-box}',
      '.ptmod-auto-compact-host[data-tone="warn"]{border-color:color-mix(in srgb,var(--warning,#f59e0b) 55%,var(--border,rgba(128,128,128,.25)))}',
      '.ptmod-auto-compact-host[data-tone="ok"]{border-color:color-mix(in srgb,var(--success,#10b981) 55%,var(--border,rgba(128,128,128,.25)))}',
      '.ptmod-auto-compact-host[data-tone="error"]{border-color:color-mix(in srgb,var(--error,#ef4444) 55%,var(--border,rgba(128,128,128,.25)))}',
      '.ptmod-auto-compact-msg{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ptmod-auto-compact-actions{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;flex-wrap:wrap}',
      '.ptmod-auto-compact-btn{appearance:none;border:1px solid var(--border,rgba(128,128,128,.3));background:var(--secondary,transparent);color:var(--secondary-foreground,inherit);border-radius:6px;padding:2px 8px;font-size:11px;line-height:1.5;cursor:pointer}',
      '.ptmod-auto-compact-btn[data-primary="true"]{background:var(--primary,#2563eb);color:#fff;border-color:transparent}',
      '.ptmod-auto-compact-btn:hover{opacity:.88}',
      '.ptmod-auto-compact-badge{display:inline-flex;align-items:center;gap:8px;padding:3px 10px;margin:0 2px 5px 2px;border-radius:999px;border:1px solid color-mix(in srgb,var(--border,rgba(128,128,128,.28)) 85%,transparent);background:var(--card,transparent);color:var(--muted-foreground,inherit);font-size:11px;line-height:1.4;width:fit-content;max-width:100%}',
      '.ptmod-auto-compact-badge[data-armed="true"]{border-color:color-mix(in srgb,var(--warning,#f59e0b) 50%,var(--border,rgba(128,128,128,.25)))}',
      '.ptmod-auto-compact-badge-link{appearance:none;border:none;background:transparent;color:var(--foreground,inherit);font-size:11px;padding:0 2px;cursor:pointer;text-decoration:underline;opacity:.85}',
      '.ptmod-auto-compact-settings{margin:0 2px 8px 2px;padding:10px 12px;border-radius:12px;border:1px solid var(--border,rgba(128,128,128,.3));background:var(--card,rgba(24,24,27,.95));color:var(--foreground,inherit);font-size:12px;display:flex;flex-direction:column;gap:8px;box-sizing:border-box}',
      '.ptmod-auto-compact-row{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.ptmod-auto-compact-input{border:1px solid var(--border,rgba(128,128,128,.3));background:var(--background,transparent);color:var(--foreground,inherit);border-radius:6px;padding:3px 7px;font-size:12px;min-width:72px}',
      '.ptmod-auto-compact-input-wide{flex:1 1 200px;min-width:160px}',
      '.ptmod-auto-compact-muted{color:var(--muted-foreground,inherit);opacity:.8;font-size:11px}',
    ].join('');
  }

  function removeAllUi(keepStyle = false) {
    const nodes = document.querySelectorAll('[' + ROOT_ATTR + '="' + ROOT_VAL + '"]');
    for (const el of nodes) {
      if (keepStyle && el.id === STYLE_ID) continue;
      el.remove();
    }
  }

  function findMainComposer(hintEl = null) {
    const cards = [...document.querySelectorAll('.surface-composer-card')];
    for (const card of cards) {
      if (!card.isConnected) continue;
      if (card.closest('[data-agy-editor-slot],[data-testid="agy-inline-edit-host"]')) continue;
      if (hintEl && card.contains(hintEl)) {
        const editor = card.querySelector('[data-lexical-editor="true"],[contenteditable="true"]');
        if (editor) return { card, editor };
      }
    }
    for (const card of cards) {
      if (!card.isConnected) continue;
      if (card.closest('[data-agy-editor-slot],[data-testid="agy-inline-edit-host"]')) continue;
      const editor = card.querySelector('[data-lexical-editor="true"],[contenteditable="true"]');
      if (editor) return { card, editor };
    }
    const inputBox = document.querySelector('[data-testid="agent-input-box"]');
    if (inputBox && inputBox.isConnected && !inputBox.closest('[data-agy-editor-slot],[data-testid="agy-inline-edit-host"]')) {
      const editor = inputBox.querySelector('[data-lexical-editor="true"],[contenteditable="true"]');
      if (editor) return { card: inputBox, editor };
    }
    return null;
  }

  function findReactHandles(editor) {
    if (!editor) return { box: null, chatCtx: null, cascadeId: currentRouteCascadeId() };
    let box = null;
    let chatCtx = null;
    let cascadeId = '';
    try {
      const ad = globalThis.__agyNativeAdapter;
      if (typeof ad?.composerCascadeId === 'function') {
        cascadeId = String(ad.composerCascadeId(editor) || '').trim();
      }
    } catch {}
    try {
      const fk = Object.keys(editor).find(k => k.startsWith('__reactFiber$'));
      let f = fk ? editor[fk] : null;
      let depth = 0;
      while (f && depth < 75) {
        const p = f.memoizedProps;
        const v = p?.value;
        if (v && typeof v === 'object') {
          if (!box && v.inputBoxRef?.current) box = v.inputBoxRef.current;
          if (!chatCtx && typeof v.sendMessage === 'function') chatCtx = v;
          if (!cascadeId && typeof v.cascadeId === 'string' && v.cascadeId) cascadeId = v.cascadeId;
        }
        if (!box && p?.inputBoxRef?.current) box = p.inputBoxRef.current;
        f = f.return;
        depth++;
      }
    } catch {}
    if (!cascadeId) cascadeId = currentRouteCascadeId();
    return { box, chatCtx, cascadeId };
  }

  function isGhostAncestor(node, stopEl) {
    let el = node?.nodeType === 1 ? node : node?.parentElement;
    while (el && el !== stopEl) {
      if (el.getAttribute('aria-hidden') === 'true') return true;
      const tid = el.getAttribute('data-testid') || '';
      if (tid === 'agy-composer-ghost-text' || tid === 'composer-placeholder' || tid === 'agent-input-placeholder') return true;
      if (el.hasAttribute('data-agy-ghost-phase')) return true;
      if (el.classList?.contains('agy-beta-ghost-overlay') || el.classList?.contains('ghost-text') || el.classList?.contains('lexical-placeholder')) {
        return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  function readComposerText(editor) {
    if (!editor) return '';
    try {
      const le = editor.__lexicalEditor;
      if (le && typeof le.getEditorState === 'function') {
        const es = le.getEditorState();
        if (typeof es?.read === 'function') {
          const text = es.read(() => {
            const root = es._nodeMap?.get?.('root');
            return root && typeof root.getTextContent === 'function' ? String(root.getTextContent() || '') : null;
          });
          if (typeof text === 'string') return text.replace(/\\u200B/g, '');
        }
      }
    } catch {}

    // Fallback: block-aware DOM walk preserving paragraph newlines while excluding ghost overlays.
    try {
      const blocks = [];
      const childBlocks = [...(editor.children || [])].filter(c => !isGhostAncestor(c, editor));
      const walkTexts = rootEl => {
        const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            return isGhostAncestor(node, rootEl) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
          }
        });
        let chunk = '';
        let n;
        while ((n = walker.nextNode())) chunk += n.nodeValue || '';
        return chunk.replace(/\\u200B/g, '');
      };
      if (childBlocks.length > 0) {
        for (const child of childBlocks) {
          blocks.push(walkTexts(child));
        }
        return blocks.join('\\n');
      }
      return walkTexts(editor);
    } catch {
      return '';
    }
  }

  function hasVerifiedCompactMention(editor) {
    if (!editor) return false;
    try {
      const le = editor.__lexicalEditor;
      if (le && typeof le.getEditorState === 'function') {
        const es = le.getEditorState();
        if (typeof es?.read === 'function') {
          const found = es.read(() => {
            const map = es._nodeMap;
            if (map && typeof map.values === 'function') {
              for (const node of map.values()) {
                const t = typeof node?.getType === 'function' ? node.getType() : node?.__type;
                if (t === 'beautifulMention') {
                  const trig = node.__trigger || node.trigger;
                  const val = typeof node?.getValue === 'function' ? node.getValue() : (node.__value || node.value);
                  if (trig === '/' && val === 'compact') return true;
                }
              }
            }
            return false;
          });
          if (found) return true;
        }
      }
    } catch {}

    // Fallback DOM check for native beautiful-mention chip.
    const chip = editor.querySelector('[data-lexical-beautiful-mention-trigger="/"][data-lexical-beautiful-mention-value="compact"], [data-beautiful-mention="/compact"]');
    return Boolean(chip);
  }

  function captureAttachments(box) {
    if (!box || typeof box.getMediaAttachments !== 'function') {
      return { supported: false, items: [], signatures: [] };
    }
    try {
      const raw = box.getMediaAttachments();
      if (!Array.isArray(raw)) {
        return { supported: false, items: [], signatures: [], readError: true };
      }
      const items = [...raw];
      const signatures = items.map((item, idx) => {
        if (!item || typeof item !== 'object') return String(item ?? idx);
        return String(item.id || item.uri || item.path || item.name || item.fileName || item.mimeType || idx);
      });
      return { supported: true, items, signatures };
    } catch {
      return { supported: false, items: [], signatures: [], readError: true };
    }
  }

  function attachmentsMatch(snapA, snapB) {
    if (!snapA?.supported && !snapB?.supported) return !snapA?.readError && !snapB?.readError;
    if (snapA?.supported !== snapB?.supported) return false;
    if (snapA.signatures.length !== snapB.signatures.length) return false;
    for (let i = 0; i < snapA.signatures.length; i++) {
      if (snapA.signatures[i] !== snapB.signatures[i]) return false;
    }
    return true;
  }

  function parseHumanTokens(raw) {
    const m = String(raw || '').match(/(\\d+(?:\\.\\d+)?)\\s*([kKmM])/);
    if (!m) return null;
    const val = Number(m[1]);
    if (!Number.isFinite(val)) return null;
    return Math.round(val * (m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000));
  }

  function noteFallback(name) {
    if (!fallbackStrategiesWarned.has(name)) {
      fallbackStrategiesWarned.add(name);
      lastWarningMsg = 'Fallback selector used: ' + name;
    }
  }

  function readContextUsage(card = null, expectedCascadeId = '') {
    let usedPercent = null;
    let usedTokens = null;
    let maxTokens = null;
    let compactedPending = false;
    let source = 'none';

    const ringBtn = card ? card.querySelector('[data-testid="agy-context-ring-trigger"]') : null;
    const globalRing = ringBtn || (!card ? document.querySelector('[data-testid="agy-context-ring-trigger"]') : null);
    if (globalRing) {
      try {
        const fk = Object.keys(globalRing).find(k => k.startsWith('__reactFiber$'));
        let f = fk ? globalRing[fk] : null;
        let d = 0;
        while (f && d < 24) {
          const cw = f.memoizedProps?.data?.contextWindow;
          const cwCid = f.memoizedProps?.data?.cascadeId || f.memoizedProps?.cascadeId || cw?.cascadeId || '';
          if (cw && typeof cw === 'object' && (!expectedCascadeId || !cwCid || cwCid === expectedCascadeId)) {
            if (Number.isFinite(cw.usedPercent)) usedPercent = Number(cw.usedPercent);
            if (Number.isFinite(cw.usedTokens)) usedTokens = Number(cw.usedTokens);
            if (Number.isFinite(cw.maxTokens)) maxTokens = Number(cw.maxTokens);
            else if (Number.isFinite(cw.reportedMaxTokens)) maxTokens = Number(cw.reportedMaxTokens);
            compactedPending = Boolean(cw.compactedPending || cw.source === 'post-compact-estimate');
            source = cw.source || 'powertools-fiber';
            break;
          }
          f = f.return;
          d++;
        }
      } catch {}

      if (usedPercent == null && usedTokens == null) {
        const txt = String(globalRing.textContent || '').trim();
        const pm = txt.match(/(\\d+(?:\\.\\d+)?)\\s*%/);
        if (pm) {
          usedPercent = Number(pm[1]);
          source = 'powertools-text';
          noteFallback('powertools-text');
        } else {
          const tok = parseHumanTokens(txt);
          if (tok != null) {
            usedTokens = tok;
            source = 'powertools-text';
            noteFallback('powertools-text');
          }
        }
      }
    }

    const nativeBtn = card ? card.querySelector('[data-testid="context-usage-indicator"]') : document.querySelector('[data-testid="context-usage-indicator"]');
    if (nativeBtn && usedPercent == null) {
      const aria = String(nativeBtn.getAttribute('aria-label') || '');
      const pm = aria.match(/(\\d+(?:\\.\\d+)?)\\s*%/);
      if (pm) {
        usedPercent = Number(pm[1]);
        if (source === 'none') {
          source = 'native-aria';
          noteFallback('native-aria');
        }
      }
    }

    return { usedPercent, usedTokens, maxTokens, compactedPending, source };
  }

  function queryConversationBusy(card, cascadeId) {
    // Returns 'busy' | 'idle' | 'unknown'
    try {
      const ad = globalThis.__agyNativeAdapter;
      if (typeof ad?.runningConversationIds === 'function') {
        const running = ad.runningConversationIds();
        if (Array.isArray(running) && cascadeId) {
          return running.includes(cascadeId) ? 'busy' : 'idle';
        }
      }
    } catch {}
    if (card && card.isConnected) {
      if (card.querySelector('[data-testid="input-cancel-button"]')) return 'busy';
      return 'idle';
    }
    return 'unknown';
  }

  function hasOpenAutocomplete(card, editor) {
    const scope = card || document;
    const controlledId = editor?.getAttribute?.('aria-controls');
    if (controlledId) {
      const el = document.getElementById(controlledId);
      if (el && el.isConnected) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
    }
    const pops = scope.querySelectorAll('[role="listbox"],[role="menu"]');
    for (const pop of pops) {
      if (!pop.isConnected) continue;
      if (pop.closest('[data-testid="agy-context-popup"],[data-testid="agy-stats-popup"],[data-testid="agy-composer-quota-popover"],[data-testid="ptmod-auto-compact-settings"]')) continue;
      const rect = pop.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return true;
    }
    return false;
  }

  function findComposerScopedMenu(card, editor) {
    const controlledId = editor?.getAttribute?.('aria-controls');
    if (controlledId) {
      const controlled = document.getElementById(controlledId);
      if (controlled && controlled.isConnected) return controlled;
    }
    const cardRect = card?.getBoundingClientRect?.();
    const pops = [...document.querySelectorAll('[role="listbox"],[role="menu"]')];
    for (const pop of pops) {
      if (!pop.isConnected) continue;
      if (pop.closest('[data-testid="agy-context-popup"],[data-testid="agy-stats-popup"],[data-testid="agy-composer-quota-popover"],[data-testid="ptmod-auto-compact-settings"]')) continue;
      const r = pop.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (card?.contains(pop)) return pop;
      if (cardRect && Math.abs(r.left - cardRect.left) < 420 && Math.abs(r.bottom - cardRect.top) < 480) {
        return pop;
      }
    }
    return null;
  }

  function findSendButton(card) {
    if (!card) return null;
    const candidates = card.querySelectorAll(SEND_BTN_SELECTOR);
    for (const btn of candidates) {
      if (!btn.isConnected || btn.disabled) continue;
      if (btn.closest('[data-agy-ext-root]')) continue;
      const tid = btn.getAttribute('data-testid') || '';
      if (tid.includes('voice') || tid.includes('cancel') || tid.includes('context') || tid.includes('model') || tid.includes('permissions')) continue;
      return btn;
    }
    return null;
  }

  function setComposerLines(editor, text) {
    if (!editor) return false;
    const want = String(text || '');
    const le = editor.__lexicalEditor;
    if (le && typeof le.update === 'function') {
      try {
        le.update(() => {
          const root = le.getEditorState?.()?._nodeMap?.get?.('root');
          if (!root) return;
          const P = le._nodes?.get?.('paragraph')?.klass;
          const T = le._nodes?.get?.('text')?.klass;
          if (typeof root.clear === 'function') root.clear();
          if (P && typeof P.importJSON === 'function' && T && typeof T.importJSON === 'function') {
            const lines = want === '' ? [''] : want.split('\\n');
            let lastP = null;
            for (const line of lines) {
              const p = P.importJSON({ type: 'paragraph', version: 1, children: [], direction: null, format: '', indent: 0, textFormat: 0, textStyle: '' });
              if (line) {
                const t = T.importJSON({ type: 'text', version: 1, detail: 0, format: 0, mode: 'normal', style: '', text: line });
                p.append(t);
              }
              root.append(p);
              lastP = p;
            }
            if (lastP && typeof lastP.selectEnd === 'function') lastP.selectEnd();
          } else if (P) {
            const p = new P();
            if (want && T) p.append(new T(want));
            root.append(p);
            if (typeof p.selectEnd === 'function') p.selectEnd();
          }
        }, { discrete: true });
        if (readComposerText(editor).trim() === want.trim()) return true;
      } catch {}
    }

    try {
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      if (want) {
        document.execCommand('insertText', false, want);
      } else {
        document.execCommand('delete', false);
      }
      return readComposerText(editor).trim() === want.trim();
    } catch {
      return false;
    }
  }

  function appendFocusPromptToMention(editor, cleanFocus) {
    if (!editor || !cleanFocus) return false;
    const suffix = ' ' + cleanFocus;
    const le = editor.__lexicalEditor;

    if (le && typeof le.update === 'function') {
      const T = le._nodes?.get?.('text')?.klass;
      if (T) {
        try {
          let appended = false;
          le.update(() => {
            const nodeMap = le._pendingEditorState?._nodeMap || le.getEditorState?.()?._nodeMap;
            const root = nodeMap?.get?.('root');
            let targetParagraph = null;

            if (nodeMap && typeof nodeMap.values === 'function') {
              for (const node of nodeMap.values()) {
                const nt = typeof node?.getType === 'function' ? node.getType() : node?.__type;
                if (nt === 'beautifulMention') {
                  const trig = node.__trigger || node.trigger;
                  const val = typeof node?.getValue === 'function' ? node.getValue() : (node.__value || node.value);
                  if (trig === '/' && val === 'compact') {
                    const parent = typeof node.getParent === 'function'
                      ? node.getParent()
                      : (node.__parent ? nodeMap.get(node.__parent) : null);
                    if (parent && typeof parent.append === 'function') {
                      targetParagraph = parent;
                      break;
                    }
                  }
                }
              }
            }

            if (!targetParagraph && root) {
              if (typeof root.getLastChild === 'function') {
                targetParagraph = root.getLastChild();
              } else if (typeof root.getChildren === 'function') {
                const kids = root.getChildren();
                if (Array.isArray(kids) && kids.length > 0) targetParagraph = kids[kids.length - 1];
              } else {
                const rawKids = Array.isArray(root.children)
                  ? root.children
                  : (Array.isArray(root.__children) ? root.__children : null);
                if (rawKids && rawKids.length > 0) {
                  const last = rawKids[rawKids.length - 1];
                  targetParagraph = typeof last === 'string' ? nodeMap?.get?.(last) : last;
                }
              }
            }

            if (!targetParagraph && nodeMap && typeof nodeMap.values === 'function') {
              for (const node of nodeMap.values()) {
                const nt = typeof node?.getType === 'function' ? node.getType() : node?.__type;
                if (nt === 'paragraph' && typeof node.append === 'function') {
                  targetParagraph = node;
                }
              }
            }

            if (targetParagraph && typeof targetParagraph.append === 'function') {
              const t = typeof T.importJSON === 'function'
                ? T.importJSON({ type: 'text', version: 1, detail: 0, format: 0, mode: 'normal', style: '', text: suffix })
                : new T(suffix);
              targetParagraph.append(t);
              if (typeof targetParagraph.selectEnd === 'function') targetParagraph.selectEnd();
              appended = true;
            }
          }, { discrete: true });
          if (appended) return true;
        } catch {}
      }
    }

    try {
      editor.focus();
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (typeof document.execCommand === 'function') {
        return Boolean(document.execCommand('insertText', false, suffix));
      }
    } catch {}
    return false;
  }

  async function insertNativeCompactCommand(card, editor, focusPrompt = '') {
    const cleanFocus = sanitizeFocusPrompt(focusPrompt);
    const le = editor?.__lexicalEditor;

    // Strategy A: construct native BeautifulMentionNode directly inside Lexical update.
    if (le && typeof le.update === 'function') {
      const P = le._nodes?.get?.('paragraph')?.klass;
      const T = le._nodes?.get?.('text')?.klass;
      const BM = le._nodes?.get?.('beautifulMention')?.klass;
      if (P && BM && typeof BM.importJSON === 'function') {
        try {
          const scopeData = JSON.stringify({
            slashCommand: {
              info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' },
              argumentValues: {}
            }
          });
          le.update(() => {
            const root = le.getEditorState?.()?._nodeMap?.get?.('root');
            if (!root) return;
            if (typeof root.clear === 'function') root.clear();
            const p = typeof P.importJSON === 'function'
              ? P.importJSON({ type: 'paragraph', version: 1, children: [], direction: null, format: '', indent: 0, textFormat: 0, textStyle: '' })
              : new P();
            const bm = BM.importJSON({
              type: 'beautifulMention',
              version: 1,
              trigger: '/',
              value: 'compact',
              data: { mentionText: 'compact', data: scopeData }
            });
            p.append(bm);
            if (cleanFocus && T) {
              const t = typeof T.importJSON === 'function'
                ? T.importJSON({ type: 'text', version: 1, detail: 0, format: 0, mode: 'normal', style: '', text: ' ' + cleanFocus })
                : new T(' ' + cleanFocus);
              p.append(t);
            }
            root.append(p);
            if (typeof p.selectEnd === 'function') p.selectEnd();
          }, { discrete: true });
          await sleep(60);
          if (hasVerifiedCompactMention(editor)) {
            return { ok: true, method: 'lexical-beautiful-mention' };
          }
        } catch {}
      }
    }

    // Strategy B: type "/compact" to open native slash listbox, click "compact" option, and verify pill.
    setComposerLines(editor, COMPACT_COMMAND);
    const deadline = now() + 900;
    while (!disposed && now() < deadline) {
      await sleep(90);
      if (hasVerifiedCompactMention(editor)) {
        if (cleanFocus) appendFocusPromptToMention(editor, cleanFocus);
        return { ok: true, method: 'slash-menu' };
      }
      const menu = findComposerScopedMenu(card, editor);
      if (menu) {
        const items = [...menu.querySelectorAll('[role="option"],[role="menuitem"],button')];
        const targetItem = items.find(el => {
          const txt = String(el.textContent || '').trim().toLowerCase();
          return txt === 'compact' || txt === '/compact' || txt.startsWith('compact\\n') || txt.startsWith('compact ');
        });
        if (targetItem) {
          targetItem.click();
          await sleep(100);
          if (hasVerifiedCompactMention(editor)) {
            if (cleanFocus) appendFocusPromptToMention(editor, cleanFocus);
            return { ok: true, method: 'slash-menu-click' };
          }
        }
      }
    }

    return { ok: false, method: 'failed' };
  }

  function restoreDraft(editor, box, snapshot) {
    if (!editor || !snapshot) return { ok: false, reason: 'missing-editor-or-snapshot' };
    let textOk = false;
    const le = editor.__lexicalEditor;
    if (le && snapshot.lexicalState && typeof le.setEditorState === 'function') {
      try {
        le.setEditorState(snapshot.lexicalState);
        textOk = readComposerText(editor).trim() === String(snapshot.text || '').trim();
      } catch {}
    }
    if (!textOk) {
      textOk = setComposerLines(editor, snapshot.text);
    }
    if (!textOk) {
      return { ok: false, reason: 'text-restore-mismatch' };
    }

    if (snapshot.media?.supported) {
      if (typeof box?.setMediaAttachments !== 'function') {
        if (snapshot.media.items.length > 0) return { ok: false, reason: 'media-setter-missing' };
      } else {
        try {
          box.setMediaAttachments([...snapshot.media.items]);
        } catch {
          return { ok: false, reason: 'media-restore-threw' };
        }
        const afterMedia = captureAttachments(box);
        if (!attachmentsMatch(snapshot.media, afterMedia)) {
          return { ok: false, reason: 'media-verify-mismatch' };
        }
      }
    }
    return { ok: true };
  }

  function triggerNativeSubmit(card, editor, box) {
    bypassUntilMs = now() + 300;
    try {
      if (typeof box?.submit === 'function') {
        const res = box.submit();
        if (res && typeof res.catch === 'function') res.catch(() => {});
        return { invoked: true, via: 'box.submit' };
      }
    } catch {}
    try {
      const btn = findSendButton(card);
      if (btn) {
        btn.click();
        return { invoked: true, via: 'send-button' };
      }
    } catch {}
    try {
      editor.focus();
      const ev = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      });
      const notCancelled = editor.dispatchEvent(ev);
      return { invoked: true, via: notCancelled ? 'enter-key' : 'enter-key-handled' };
    } catch {
      return { invoked: false, via: 'none' };
    }
  }

  async function waitForSendReceipt(card, editor, cascadeId, initialText, timeoutMs) {
    const deadline = now() + timeoutMs;
    const wantLen = String(initialText || '').trim().length;
    while (!disposed && now() < deadline) {
      await sleep(100);
      const curComp = findMainComposer();
      const curCid = curComp ? findReactHandles(curComp.editor).cascadeId : currentRouteCascadeId();
      if (queryConversationBusy(curComp?.card, cascadeId) === 'busy') {
        return { confirmed: true, via: 'busy' };
      }
      if (curCid === cascadeId && curComp?.editor === editor) {
        const curText = readComposerText(curComp.editor).trim();
        if (wantLen > 0 && curText === '') {
          return { confirmed: true, via: 'composer-cleared' };
        }
      }
    }
    return { confirmed: false, via: 'timeout' };
  }

  function saveDraftBackup(cascadeId, jobId, text) {
    if (!CFG.persistDraftBackup || !cascadeId || !text) return;
    try {
      localStorage.setItem(DRAFT_KEY_PREFIX + cascadeId, JSON.stringify({
        jobId,
        cascadeId,
        text,
        savedAt: now(),
      }));
    } catch {}
  }

  function readDraftBackup(cascadeId) {
    if (!cascadeId) return null;
    try {
      const raw = localStorage.getItem(DRAFT_KEY_PREFIX + cascadeId);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.text !== 'string' || !parsed.savedAt || (now() - parsed.savedAt) > DRAFT_TTL_MS) {
        localStorage.removeItem(DRAFT_KEY_PREFIX + cascadeId);
        return null;
      }
      if (parsed.cascadeId && parsed.cascadeId !== cascadeId) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function purgeExpiredBackups() {
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith(DRAFT_KEY_PREFIX)) continue;
        try {
          const parsed = JSON.parse(localStorage.getItem(k) || '{}');
          if (!parsed?.savedAt || (now() - parsed.savedAt) > DRAFT_TTL_MS || !CFG.persistDraftBackup) {
            localStorage.removeItem(k);
          }
        } catch {
          localStorage.removeItem(k);
        }
      }
    } catch {}
  }

  function clearDraftBackup(cascadeId, expectedJobId = '') {
    try {
      if (!cascadeId) return;
      if (expectedJobId) {
        const cur = readDraftBackup(cascadeId);
        if (cur && cur.jobId && cur.jobId !== expectedJobId) return;
      }
      localStorage.removeItem(DRAFT_KEY_PREFIX + cascadeId);
    } catch {}
  }

  function mountBanner(card, { testId, tone = 'info', text, buttons = [] }) {
    ensureStyle();
    const targetCard = card || findMainComposer()?.card;
    if (!targetCard || !targetCard.parentNode) return null;
    let el = targetCard.parentNode.querySelector('[data-testid="' + testId + '"]');
    if (!el) {
      el = document.createElement('div');
      el.setAttribute(ROOT_ATTR, ROOT_VAL);
      el.setAttribute('data-testid', testId);
      el.className = 'ptmod-auto-compact-host';
      targetCard.parentNode.insertBefore(el, targetCard);
    }
    el.setAttribute('data-tone', tone);
    while (el.firstChild) el.removeChild(el.firstChild);

    const msg = document.createElement('span');
    msg.className = 'ptmod-auto-compact-msg';
    msg.textContent = text;
    el.appendChild(msg);

    if (buttons.length) {
      const act = document.createElement('span');
      act.className = 'ptmod-auto-compact-actions';
      for (const b of buttons) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ptmod-auto-compact-btn';
        if (b.primary) btn.setAttribute('data-primary', 'true');
        if (b.testId) btn.setAttribute('data-testid', b.testId);
        btn.textContent = b.label;
        btn.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          b.onClick?.();
        });
        act.appendChild(btn);
      }
      el.appendChild(act);
    }
    return el;
  }

  function showToast(text, { tone = 'info', durationMs = 4500, card = null, buttons = [] } = {}) {
    if (disposed) return;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    mountBanner(card, { testId: 'ptmod-auto-compact-toast', tone, text, buttons });
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        toastTimer = null;
        document.querySelector('[data-testid="ptmod-auto-compact-toast"]')?.remove();
      }, durationMs);
    }
  }

  function makeScopedRestoreButton(job, label = '恢复原消息') {
    return {
      testId: 'ptmod-auto-compact-restore',
      label,
      onClick() {
        const comp = findMainComposer();
        if (!comp) return;
        const h = findReactHandles(comp.editor);
        if (h.cascadeId !== job.cascadeId) {
          showToast('当前不在原会话，请切回原会话后再点恢复（防串发保护）', { tone: 'warn', card: comp.card, durationMs: 5000 });
          return;
        }
        const curText = readComposerText(comp.editor).trim();
        if (curText && curText !== job.snapshot.text.trim()) {
          showToast('当前输入框已有新内容，请先清空后再点恢复', { tone: 'warn', card: comp.card, durationMs: 5000, buttons: [makeScopedRestoreButton(job, label)] });
          return;
        }
        const res = restoreDraft(comp.editor, h.box, job.snapshot);
        if (res.ok) {
          clearDraftBackup(job.cascadeId, job.id);
          showToast('已恢复原消息到原会话输入框', { tone: 'ok', card: comp.card, durationMs: 3500 });
        } else {
          showToast('恢复未完整（' + res.reason + '），请手工核对', { tone: 'error', card: comp.card, durationMs: 6000 });
        }
      }
    };
  }

  function updateJobBanner(job, text, tone = 'warn') {
    const comp = findMainComposer();
    const curCid = comp ? findReactHandles(comp.editor).cascadeId : currentRouteCascadeId();
    if (!comp || curCid !== job.cascadeId) return;
    mountBanner(comp.card, {
      testId: 'ptmod-auto-compact-status',
      tone,
      text,
      buttons: job.hasDraft ? [{
        testId: 'ptmod-auto-compact-cancel',
        label: '取消自动续发',
        onClick() { job.cancelled = true; }
      }] : []
    });
  }

  function dismissConfirmBanner(cascadeId = '') {
    document.querySelector('[data-testid="ptmod-auto-compact-confirm"]')?.remove();
    if (cascadeId) confirmStates.delete(cascadeId);
  }

  function showConfirmBanner(ctx) {
    const { card, cascadeId, usage, snapshot } = ctx;
    confirmStates.set(cascadeId, { atMs: now(), snapshot });
    mountBanner(card, {
      testId: 'ptmod-auto-compact-confirm',
      tone: 'warn',
      text: '当前上下文 ' + formatUsageText(usage) + '（已达阈值），发送前是否先执行 /compact？',
      buttons: [
        {
          testId: 'ptmod-auto-compact-confirm-compact-send',
          label: '压缩后发送',
          primary: true,
          onClick() {
            dismissConfirmBanner(cascadeId);
            const cur = findMainComposer();
            if (!cur) return;
            const h = findReactHandles(cur.editor);
            if (h.cascadeId !== cascadeId) return;
            let liveLex = null;
            try { liveLex = cur.editor.__lexicalEditor?.getEditorState?.() || null; } catch {}
            const liveMedia = captureAttachments(h.box);
            void runAutoCompactJob({
              card: cur.card,
              editor: cur.editor,
              box: h.box,
              cascadeId,
              usage: readContextUsage(cur.card, cascadeId),
              snapshot: {
                text: readComposerText(cur.editor),
                lexicalState: liveLex || snapshot.lexicalState,
                media: liveMedia.supported ? liveMedia : snapshot.media,
                savedAt: now(),
              },
              resendRequested: true,
            });
          }
        },
        {
          testId: 'ptmod-auto-compact-confirm-send-now',
          label: '本次直接发送',
          onClick() {
            dismissConfirmBanner(cascadeId);
            const cur = findMainComposer();
            if (!cur) return;
            const h = findReactHandles(cur.editor);
            if (h.cascadeId !== cascadeId) return;
            const res = triggerNativeSubmit(cur.card, cur.editor, h.box);
            if (!res?.invoked) {
              getConvState(cascadeId).bypassOnce = true;
            }
          }
        },
        {
          testId: 'ptmod-auto-compact-confirm-pause',
          label: '本会话暂停',
          onClick() {
            dismissConfirmBanner(cascadeId);
            getConvState(cascadeId).userPaused = true;
            syncBadgeAndBackup();
          }
        },
        {
          testId: 'ptmod-auto-compact-confirm-cancel',
          label: '取消',
          onClick() {
            dismissConfirmBanner(cascadeId);
          }
        }
      ]
    });
  }

  async function runAutoCompactJob(initial) {
    const { cascadeId, resendRequested = true } = initial;
    if (!cascadeId || jobsByCascade.has(cascadeId)) return;

    const hasDraft = Boolean(String(initial.snapshot?.text || '').trim() || initial.snapshot?.media?.items?.length);
    const job = {
      id: now() + '-' + Math.random().toString(16).slice(2, 8),
      cascadeId,
      editor: initial.editor,
      box: initial.box,
      card: initial.card,
      beforeUsage: initial.usage,
      snapshot: initial.snapshot,
      hasDraft,
      resendRequested,
      cancelled: false,
      leftConversation: false,
      phase: 'init',
    };
    jobsByCascade.set(cascadeId, job);
    const convState = getConvState(cascadeId);
    convState.lastAttemptAt = now();

    if (hasDraft) saveDraftBackup(cascadeId, job.id, job.snapshot.text);
    document.querySelector('[data-testid="ptmod-auto-compact-badge"]')?.remove();

    try {
      // Verify and clear attachments safely before sending /compact.
      if (job.snapshot.media?.items?.length) {
        if (typeof job.box?.setMediaAttachments !== 'function') {
          showToast('当前输入框不支持临时分离附件，已中止自动压缩以防误发图片', { tone: 'error', card: job.card, durationMs: 6000 });
          return;
        }
        try {
          job.box.setMediaAttachments([]);
        } catch {
          showToast('清空临时附件失败，已保留原消息', { tone: 'error', card: job.card, durationMs: 6000 });
          return;
        }
        const clearedCheck = captureAttachments(job.box);
        if (clearedCheck.readError || clearedCheck.items.length > 0) {
          restoreDraft(job.editor, job.box, job.snapshot);
          showToast('未能确认临时附件已清空，已中止自动 /compact 并保留原草稿', { tone: 'error', card: job.card, durationMs: 6000 });
          return;
        }
      }

      updateJobBanner(
        job,
        hasDraft
          ? '上下文已达 ' + formatUsageText(job.beforeUsage) + '，正在执行 /compact，完成后将自动发送你的消息…'
          : '正在手动执行原生 /compact…',
        'warn'
      );

      job.phase = 'inserting-compact';
      const ins = await insertNativeCompactCommand(job.card, job.editor, CFG.focusPrompt);
      if (!ins.ok || !hasVerifiedCompactMention(job.editor)) {
        if (hasDraft) restoreDraft(job.editor, job.box, job.snapshot);
        else setComposerLines(job.editor, '');
        clearDraftBackup(cascadeId, job.id);
        showToast('未能构造原生 /compact 指令节点，已还原草稿（绝不会当普通文本发出）', {
          tone: 'error',
          card: job.card,
          durationMs: 7000,
        });
        return;
      }

      await sleep(80);
      if (disposed || job.cancelled) {
        if (hasDraft) restoreDraft(job.editor, job.box, job.snapshot);
        clearDraftBackup(cascadeId, job.id);
        showToast('已取消自动压缩，原消息已恢复到输入框', { tone: 'info', card: job.card });
        return;
      }

      triggerNativeSubmit(job.card, job.editor, job.box);

      // Phase 1: wait for /compact submission confirmation (either busy state OR sustained composer clear)
      job.phase = 'waiting-start';
      const startDeadline = now() + CFG.submitStartTimeoutMs;
      let sawBusy = false;
      let clearedAtMs = 0;

      while (!disposed && !job.cancelled && now() < startDeadline) {
        await sleep(160);
        const curComp = findMainComposer();
        const curCid = curComp ? findReactHandles(curComp.editor).cascadeId : currentRouteCascadeId();
        if (curCid && curCid !== job.cascadeId) {
          job.leftConversation = true;
        }
        const busyState = queryConversationBusy(curCid === job.cascadeId ? curComp?.card : null, job.cascadeId);
        if (busyState === 'busy') {
          sawBusy = true;
          break;
        }
        if (curCid === job.cascadeId && curComp) {
          const curTxt = readComposerText(curComp.editor).trim();
          if (!curTxt && !hasVerifiedCompactMention(curComp.editor)) {
            if (!clearedAtMs) clearedAtMs = now();
            if (now() - clearedAtMs >= 1600) break;
          } else {
            clearedAtMs = 0;
          }
        }
      }

      if (!sawBusy && !clearedAtMs && !job.cancelled && !disposed) {
        const curComp = findMainComposer();
        const curCid = curComp ? findReactHandles(curComp.editor).cascadeId : currentRouteCascadeId();
        if (hasDraft && curCid === job.cascadeId && curComp) {
          restoreDraft(curComp.editor, findReactHandles(curComp.editor).box, job.snapshot);
          clearDraftBackup(cascadeId, job.id);
        }
        showToast('自动 /compact 未能启动，原消息已保留', {
          tone: 'error',
          durationMs: 7000,
          card: curComp?.card,
          buttons: hasDraft ? [makeScopedRestoreButton(job)] : [],
        });
        return;
      }

      // Phase 2: track original cascadeId until continuous idle settle
      job.phase = 'waiting-idle';
      const compactDeadline = now() + CFG.compactionTimeoutMs;
      let idleSince = 0;
      let timedOut = false;

      while (!disposed && !job.cancelled) {
        if (now() >= compactDeadline) {
          timedOut = true;
          break;
        }
        await sleep(250);
        const curComp = findMainComposer();
        const curCid = curComp ? findReactHandles(curComp.editor).cascadeId : currentRouteCascadeId();
        if (curCid && curCid !== job.cascadeId) {
          job.leftConversation = true;
        }
        const busyState = queryConversationBusy(curCid === job.cascadeId ? curComp?.card : null, job.cascadeId);
        if (busyState === 'busy') {
          sawBusy = true;
          idleSince = 0;
        } else if (busyState === 'idle') {
          if (!idleSince) idleSince = now();
          if (now() - idleSince >= CFG.idleSettleMs) break;
        }
      }

      if (disposed) return;

      if (timedOut) {
        showToast('自动 /compact 等待超时（已保护草稿），切回原会话可点击恢复。', {
          tone: 'error',
          durationMs: 12000,
          buttons: hasDraft ? [makeScopedRestoreButton(job)] : [],
        });
        return;
      }

      // Phase 3: wait briefly for post-compact metrics to leave compactedPending / settle
      job.phase = 'waiting-metrics';
      const metricDeadline = now() + CFG.postIdleMetricWaitMs;
      let afterUsage = null;
      let evalRes = { status: 'uncertain', reason: 'pending' };

      while (!disposed && !job.cancelled) {
        const curComp = findMainComposer();
        const curCid = curComp ? findReactHandles(curComp.editor).cascadeId : currentRouteCascadeId();
        if (curCid && curCid !== job.cascadeId) {
          job.leftConversation = true;
        }
        if (curCid === job.cascadeId && curComp) {
          afterUsage = readContextUsage(curComp.card, job.cascadeId);
          evalRes = evaluateCompactionResult(job.beforeUsage, afterUsage, CFG, sawBusy);
          if (!afterUsage.compactedPending && evalRes.status === 'dropped') break;
        }
        if (now() >= metricDeadline) break;
        await sleep(250);
      }

      const curComp = findMainComposer();
      const curHandles = curComp ? findReactHandles(curComp.editor) : { box: null, cascadeId: currentRouteCascadeId() };
      const onSameConv = curHandles.cascadeId === job.cascadeId;

      if (job.cancelled) {
        if (hasDraft) {
          if (onSameConv && curComp && !readComposerText(curComp.editor).trim() && !captureAttachments(curHandles.box).items.length) {
            const rr = restoreDraft(curComp.editor, curHandles.box, job.snapshot);
            if (rr.ok) clearDraftBackup(cascadeId, job.id);
            showToast('已取消自动续发，原消息已恢复到输入框', { tone: 'info', card: curComp.card });
          } else {
            showToast('已取消自动续发，可切回原会话后点击恢复草稿', {
              tone: 'info',
              durationMs: 10000,
              buttons: [makeScopedRestoreButton(job, '恢复原草稿')],
            });
          }
        }
        return;
      }

      if (!hasDraft) {
        if (evalRes.status === 'dropped') {
          convState.circuitOpen = false;
          convState.compactionsCount += 1;
          convState.lastCompaction = { before: evalRes.beforeText, after: evalRes.afterText, atMs: now() };
          showToast('已完成 /compact（' + evalRes.beforeText + ' → ' + evalRes.afterText + '）', { tone: 'ok', card: curComp?.card });
        } else {
          showToast('手动 /compact 结束（' + formatUsageText(afterUsage) + '）', { tone: 'info', card: curComp?.card });
        }
        return;
      }

      // If user left original conversation mid-compaction, never auto-send behind their back.
      if (job.leftConversation || !onSameConv || !curComp) {
        showToast('原会话 /compact 已完成，因期间切换过会话，请在原会话点击恢复后发送', {
          tone: 'info',
          durationMs: 12000,
          card: curComp?.card,
          buttons: [makeScopedRestoreButton(job)],
        });
        return;
      }

      // Guard against overwriting new user text OR new user attachments added while compacting.
      const existingText = readComposerText(curComp.editor).trim();
      const existingMedia = captureAttachments(curHandles.box);
      if (existingText || existingMedia.items.length > 0 || existingMedia.readError) {
        showToast('检测到输入框已有新内容或新附件，已保护未覆盖，可点右侧按钮恢复原草稿', {
          tone: 'warn',
          durationMs: 12000,
          card: curComp.card,
          buttons: [makeScopedRestoreButton(job)],
        });
        return;
      }

      // Evaluate result & apply Mode A resend or clean restore.
      if (evalRes.status === 'dropped') {
        convState.circuitOpen = false;
        convState.compactionsCount += 1;
        convState.lastCompaction = { before: evalRes.beforeText, after: evalRes.afterText, atMs: now() };

        const restored = restoreDraft(curComp.editor, curHandles.box, job.snapshot);
        if (!restored.ok) {
          showToast('原消息恢复异常（' + restored.reason + '），未自动发出，请手动核对', {
            tone: 'error',
            durationMs: 10000,
            card: curComp.card,
            buttons: [makeScopedRestoreButton(job, '重试恢复')],
          });
          return;
        }

        if (!job.resendRequested || !CFG.autoResend) {
          clearDraftBackup(cascadeId, job.id);
          showToast(
            '已完成 /compact（' + evalRes.beforeText + ' → ' + evalRes.afterText + '），已按设置放回输入框',
            { tone: 'ok', durationMs: 5000, card: curComp.card }
          );
          return;
        }

        // Pre-send micro-settle followed by full re-verification before final host submit().
        await sleep(100);
        const postComp = findMainComposer();
        const postHandles = postComp ? findReactHandles(postComp.editor) : { box: null, cascadeId: '' };
        const postMedia = captureAttachments(postHandles.box);
        if (
          disposed ||
          job.cancelled ||
          job.leftConversation ||
          !postComp ||
          postHandles.cascadeId !== job.cascadeId ||
          postComp.editor !== curComp.editor ||
          queryConversationBusy(postComp.card, job.cascadeId) === 'busy' ||
          readComposerText(postComp.editor).trim() !== String(job.snapshot.text || '').trim() ||
          !attachmentsMatch(job.snapshot.media, postMedia)
        ) {
          showToast('续发前状态已变化或已取消，原消息保留在输入框，请手动发送', {
            tone: 'warn',
            durationMs: 8000,
            card: postComp?.card || curComp.card,
          });
          return;
        }

        triggerNativeSubmit(postComp.card, postComp.editor, postHandles.box);
        const receipt = await waitForSendReceipt(postComp.card, postComp.editor, job.cascadeId, job.snapshot.text, CFG.sendReceiptTimeoutMs);
        if (receipt.confirmed) {
          clearDraftBackup(cascadeId, job.id);
          const multiNote = convState.compactionsCount >= 2 ? '（已连续压缩 ' + convState.compactionsCount + ' 次，建议适时新开会话）' : '';
          showToast(
            '已完成自动 /compact（' + evalRes.beforeText + ' → ' + evalRes.afterText + '）并自动发出原消息' + multiNote,
            { tone: 'ok', durationMs: 5000, card: postComp.card }
          );
        } else {
          // Host ignored or delayed submit — keep backup & warn cleanly instead of falsely claiming success.
          showToast('已尝试自动续发，但未收到宿主发送回执；如原文仍在框内请直接按回车', {
            tone: 'warn',
            durationMs: 9000,
            card: postComp.card,
            buttons: [makeScopedRestoreButton(job)],
          });
        }
        return;
      }

      // Compression didn't drop sufficiently or was uncertain.
      if (evalRes.status === 'low-gain' || evalRes.status === 'still-high') {
        convState.circuitOpen = true;
      }
      const fallbackRestore = restoreDraft(curComp.editor, curHandles.box, job.snapshot);
      if (fallbackRestore.ok) clearDraftBackup(cascadeId, job.id);

      const reasonLabel = evalRes.status === 'uncertain'
        ? '无法确认压缩结果（' + formatUsageText(afterUsage) + ' / ' + evalRes.reason + '）'
        : evalRes.status === 'low-gain'
          ? '压缩收益过低（' + evalRes.beforeText + ' → ' + evalRes.afterText + '），已熔断防死循环'
          : '压缩后仍高于阈值（' + evalRes.beforeText + ' → ' + evalRes.afterText + '），已熔断防死循环';

      showToast(reasonLabel + '，原消息已放回输入框，请手动确认发送或新开会话', {
        tone: 'warn',
        durationMs: 9000,
        card: curComp.card,
        buttons: fallbackRestore.ok ? [] : [makeScopedRestoreButton(job)],
      });
    } finally {
      document.querySelector('[data-testid="ptmod-auto-compact-status"]')?.remove();
      if (jobsByCascade.get(cascadeId) === job) {
        jobsByCascade.delete(cascadeId);
      }
      syncBadgeAndBackup();
    }
  }

  function isSubmitKeyEvent(e) {
    if (e.key !== 'Enter') return false;
    if (e.shiftKey || e.altKey) return false;
    if (e.isComposing || e.keyCode === 229) return false;
    // Intercept plain Enter OR Cmd/Ctrl+Enter (when user configures Mod+Enter to send).
    return (!e.metaKey && !e.ctrlKey) || (e.metaKey !== e.ctrlKey);
  }

  function handleSubmitEvent(e, kind) {
    if (disposed || CFG.mode === 'off' || now() < bypassUntilMs) return;
    const comp = findMainComposer(e.target);
    if (!comp) return;

    if (kind === 'keydown') {
      if (!comp.editor.contains(e.target) && e.target !== comp.editor) return;
      if (!isSubmitKeyEvent(e)) return;
      if (hasOpenAutocomplete(comp.card, comp.editor)) return;
    } else if (kind === 'click') {
      const btn = e.target?.closest?.(SEND_BTN_SELECTOR);
      if (!btn || btn.disabled || !comp.card.contains(btn)) return;
      if (btn.closest('[data-agy-ext-root]')) return;
      const tid = btn.getAttribute('data-testid') || '';
      if (tid.includes('voice') || tid.includes('cancel') || tid.includes('context') || tid.includes('model') || tid.includes('permissions')) return;
    }

    const { box, cascadeId } = findReactHandles(comp.editor);
    if (!cascadeId) return;

    // Only block sends inside the conversation that currently owns a running compaction job.
    if (jobsByCascade.has(cascadeId)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      return;
    }
    if (queryConversationBusy(comp.card, cascadeId) === 'busy') return;

    const text = readComposerText(comp.editor);
    const trimmed = text.trim();
    const mediaSnap = captureAttachments(box);
    if ((!trimmed && !mediaSnap.items.length) || trimmed.startsWith('/')) return;

    const usage = readContextUsage(comp.card, cascadeId);
    const state = getConvState(cascadeId);

    if (hasUsageDroppedBelowHysteresis(usage, CFG)) {
      state.circuitOpen = false;
      state.bypassOnce = false;
      state.userPaused = false;
    }

    const decision = evaluateTrigger(usage, CFG, state, now());
    if (!decision.trigger) {
      if (decision.reason === 'bypass-once') {
        state.bypassOnce = false;
      } else if (decision.reason === 'circuit-open') {
        showToast('本会话已熔断防反复压缩（' + formatUsageText(usage) + '），本次直接放行，建议新开会话', {
          tone: 'warn',
          durationMs: 4500,
          card: comp.card,
        });
      }
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    e.stopPropagation();

    let lexicalState = null;
    try { lexicalState = comp.editor.__lexicalEditor?.getEditorState?.() || null; } catch {}
    const snapshot = { text, lexicalState, media: mediaSnap, savedAt: now() };

    if (CFG.mode === 'confirm') {
      showConfirmBanner({ card: comp.card, editor: comp.editor, box, cascadeId, usage, snapshot });
      return;
    }

    void runAutoCompactJob({
      card: comp.card,
      editor: comp.editor,
      box,
      cascadeId,
      usage,
      snapshot,
      resendRequested: CFG.autoResend,
    });
  }

  const onKeyDown = e => {
    if (e.key === 'Escape') {
      const comp = findMainComposer();
      const cid = comp ? findReactHandles(comp.editor).cascadeId : currentRouteCascadeId();
      if (confirmStates.has(cid)) {
        dismissConfirmBanner(cid);
        return;
      }
      if (settingsOpen) {
        settingsOpen = false;
        document.querySelector('[data-testid="ptmod-auto-compact-settings"]')?.remove();
        return;
      }
    }
    handleSubmitEvent(e, 'keydown');
  };
  const onClick = e => handleSubmitEvent(e, 'click');

  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('click', onClick, true);

  function saveConfigToSidecar(nextCfg) {
    const normalized = normalizeConfig(nextCfg);
    CFG = normalized;
    try {
      if (typeof globalThis.__ptModAutoCompactBridge === 'function') {
        globalThis.__ptModAutoCompactBridge(JSON.stringify({ type: 'saveConfig', config: normalized }));
        showToast('设置已保存并生效', { tone: 'ok', durationMs: 2500 });
      } else {
        showToast('当前未连接持久化通道，仅临时生效', { tone: 'warn', durationMs: 4000 });
      }
    } catch {
      showToast('保存设置失败，请检查 sidecar 日志', { tone: 'error', durationMs: 4000 });
    }
    syncBadgeAndBackup();
  }

  function renderSettingsPanel(card, cascadeId, usage) {
    const existing = document.querySelector('[data-testid="ptmod-auto-compact-settings"]');
    if (!settingsOpen) {
      existing?.remove();
      return;
    }
    if (!card || !card.parentNode) return;
    ensureStyle();

    let panel = existing;
    if (!panel || panel.parentNode !== card.parentNode) {
      existing?.remove();
      panel = document.createElement('div');
      panel.setAttribute(ROOT_ATTR, ROOT_VAL);
      panel.setAttribute('data-testid', 'ptmod-auto-compact-settings');
      panel.className = 'ptmod-auto-compact-settings';
      card.parentNode.insertBefore(panel, card);
    }
    while (panel.firstChild) panel.removeChild(panel.firstChild);

    const draft = { ...CFG };

    const addHeader = () => {
      const row = document.createElement('div');
      row.className = 'ptmod-auto-compact-row';
      const title = document.createElement('strong');
      title.textContent = 'Auto Compact 设置 · v' + META.version;
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'ptmod-auto-compact-btn';
      closeBtn.textContent = '关闭';
      closeBtn.addEventListener('click', () => {
        settingsOpen = false;
        panel.remove();
      });
      row.append(title, closeBtn);
      panel.appendChild(row);
    };
    addHeader();

    // Mode select
    const modeRow = document.createElement('div');
    modeRow.className = 'ptmod-auto-compact-row';
    const modeLbl = document.createElement('span');
    modeLbl.textContent = '触发模式';
    const modeSelect = document.createElement('select');
    modeSelect.className = 'ptmod-auto-compact-input';
    modeSelect.setAttribute('data-testid', 'ptmod-auto-compact-mode-select');
    for (const [val, lbl] of [['auto', '方案 A · 自动压缩并续发'], ['confirm', '方案 B · 发送前确认'], ['off', '关闭']]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = lbl;
      opt.selected = draft.mode === val;
      modeSelect.appendChild(opt);
    }
    modeSelect.addEventListener('change', () => { draft.mode = modeSelect.value; });
    modeRow.append(modeLbl, modeSelect);
    panel.appendChild(modeRow);

    // Threshold row
    const thRow = document.createElement('div');
    thRow.className = 'ptmod-auto-compact-row';
    const thLbl = document.createElement('span');
    thLbl.textContent = '触发线 (百分比% OR Token k)';
    const thWrap = document.createElement('span');
    thWrap.className = 'ptmod-auto-compact-actions';
    const pctInput = document.createElement('input');
    pctInput.type = 'number';
    pctInput.min = '10';
    pctInput.max = '95';
    pctInput.className = 'ptmod-auto-compact-input';
    pctInput.value = String(draft.percentThreshold);
    pctInput.addEventListener('input', () => { draft.percentThreshold = clampInt(pctInput.value, draft.percentThreshold, 10, 95); });
    const tokInput = document.createElement('input');
    tokInput.type = 'number';
    tokInput.min = '10';
    tokInput.max = '2000';
    tokInput.className = 'ptmod-auto-compact-input';
    tokInput.value = String(Math.round(draft.tokenThreshold / 1000));
    tokInput.addEventListener('input', () => { draft.tokenThreshold = clampInt(Number(tokInput.value) * 1000, draft.tokenThreshold, 10_000, 2_000_000); });
    thWrap.append(pctInput, document.createTextNode('% 或'), tokInput, document.createTextNode('k'));
    thRow.append(thLbl, thWrap);
    panel.appendChild(thRow);

    // Toggles row
    const optRow = document.createElement('div');
    optRow.className = 'ptmod-auto-compact-row';
    const mkCheck = (labelText, checked, onChange) => {
      const l = document.createElement('label');
      l.style.display = 'inline-flex';
      l.style.alignItems = 'center';
      l.style.gap = '4px';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(checked);
      cb.addEventListener('change', () => onChange(cb.checked));
      l.append(cb, document.createTextNode(labelText));
      return l;
    };
    optRow.append(
      mkCheck('压缩后自动续发 (方案 A)', draft.autoResend, v => { draft.autoResend = v; }),
      mkCheck('本地崩溃草稿备份 (10min TTL)', draft.persistDraftBackup, v => { draft.persistDraftBackup = v; })
    );
    panel.appendChild(optRow);

    // Focus prompt
    const fpRow = document.createElement('div');
    fpRow.className = 'ptmod-auto-compact-row';
    const fpLbl = document.createElement('span');
    fpLbl.textContent = '压缩保留重点';
    const fpInput = document.createElement('input');
    fpInput.type = 'text';
    fpInput.maxLength = 300;
    fpInput.placeholder = '可选，例如：保留修改文件路径与约束';
    fpInput.className = 'ptmod-auto-compact-input ptmod-auto-compact-input-wide';
    fpInput.value = draft.focusPrompt;
    fpInput.addEventListener('input', () => { draft.focusPrompt = sanitizeFocusPrompt(fpInput.value); });
    fpRow.append(fpLbl, fpInput);
    panel.appendChild(fpRow);

    // Telemetry + footer
    const footRow = document.createElement('div');
    footRow.className = 'ptmod-auto-compact-row';
    const st = getConvState(cascadeId);
    const info = document.createElement('span');
    info.className = 'ptmod-auto-compact-muted';
    const lastTxt = st.lastCompaction ? (' · 上次 ' + st.lastCompaction.before + ' → ' + st.lastCompaction.after) : '';
    info.textContent = '读数: ' + formatUsageText(usage) + ' (' + (usage?.source || 'none') + ')' + lastTxt;

    const btns = document.createElement('span');
    btns.className = 'ptmod-auto-compact-actions';
    const manualBtn = document.createElement('button');
    manualBtn.type = 'button';
    manualBtn.className = 'ptmod-auto-compact-btn';
    manualBtn.textContent = '立即 /compact';
    manualBtn.addEventListener('click', () => {
      settingsOpen = false;
      panel.remove();
      void globalThis.__ptModAutoCompact?.triggerManualCompact?.();
    });
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ptmod-auto-compact-btn';
    saveBtn.setAttribute('data-primary', 'true');
    saveBtn.setAttribute('data-testid', 'ptmod-auto-compact-save');
    saveBtn.textContent = '保存设置';
    saveBtn.addEventListener('click', () => {
      settingsOpen = false;
      panel.remove();
      saveConfigToSidecar(draft);
    });
    btns.append(manualBtn, saveBtn);
    footRow.append(info, btns);
    panel.appendChild(footRow);
  }

  function syncBadgeAndBackup() {
    if (disposed) return;
    const comp = findMainComposer();
    if (!comp || !comp.card?.parentNode) return;
    const handles = findReactHandles(comp.editor);
    const cascadeId = handles.cascadeId;
    if (!cascadeId) return;

    purgeExpiredBackups();

    // Show recoverable backup banner if present for this exact cascadeId and no active job.
    const backup = !jobsByCascade.has(cascadeId) ? readDraftBackup(cascadeId) : null;
    if (backup && !document.querySelector('[data-testid="ptmod-auto-compact-backup"]')) {
      mountBanner(comp.card, {
        testId: 'ptmod-auto-compact-backup',
        tone: 'info',
        text: '发现本会话未发出的草稿备份（' + backup.text.slice(0, 32).replace(/\\s+/g, ' ') + (backup.text.length > 32 ? '…' : '') + '）',
        buttons: [
          {
            label: '恢复到输入框',
            primary: true,
            onClick() {
              const c = findMainComposer();
              if (!c) return;
              const h = findReactHandles(c.editor);
              if (h.cascadeId !== cascadeId) return;
              if (setComposerLines(c.editor, backup.text)) {
                clearDraftBackup(cascadeId);
                document.querySelector('[data-testid="ptmod-auto-compact-backup"]')?.remove();
                showToast('已恢复草稿', { tone: 'ok', card: c.card, durationMs: 3000 });
              }
            }
          },
          {
            label: '丢弃',
            onClick() {
              clearDraftBackup(cascadeId);
              document.querySelector('[data-testid="ptmod-auto-compact-backup"]')?.remove();
            }
          }
        ]
      });
    } else if (!backup) {
      document.querySelector('[data-testid="ptmod-auto-compact-backup"]')?.remove();
    }

    if (jobsByCascade.has(cascadeId)) {
      document.querySelector('[data-testid="ptmod-auto-compact-badge"]')?.remove();
      return;
    }

    const usage = readContextUsage(comp.card, cascadeId);
    const state = getConvState(cascadeId);
    if (hasUsageDroppedBelowHysteresis(usage, CFG)) {
      state.circuitOpen = false;
      state.userPaused = false;
    }

    const decision = evaluateTrigger(usage, CFG, state, now());
    const hitThreshold = decision.hitPercent || decision.hitTokens || decision.trigger;
    const shouldShowBadge = CFG.mode !== 'off' && (hitThreshold || state.circuitOpen || state.userPaused || settingsOpen);

    if (!shouldShowBadge) {
      document.querySelector('[data-testid="ptmod-auto-compact-badge"]')?.remove();
      return;
    }

    ensureStyle();
    let badge = comp.card.parentNode.querySelector('[data-testid="ptmod-auto-compact-badge"]');
    let labelEl;
    let pauseBtn;
    let resetBtn;
    let gearBtn;

    if (!badge) {
      badge = document.createElement('div');
      badge.setAttribute(ROOT_ATTR, ROOT_VAL);
      badge.setAttribute('data-testid', 'ptmod-auto-compact-badge');
      badge.className = 'ptmod-auto-compact-badge';

      labelEl = document.createElement('span');
      labelEl.setAttribute('data-role', 'label');

      pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.setAttribute('data-role', 'pause');
      pauseBtn.className = 'ptmod-auto-compact-badge-link';
      pauseBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const cur = findMainComposer();
        const cid = cur ? findReactHandles(cur.editor).cascadeId : currentRouteCascadeId();
        if (!cid) return;
        const s = getConvState(cid);
        s.userPaused = !s.userPaused;
        syncBadgeAndBackup();
      });

      resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.setAttribute('data-role', 'reset');
      resetBtn.className = 'ptmod-auto-compact-badge-link';
      resetBtn.textContent = '解除熔断';
      resetBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const cur = findMainComposer();
        const cid = cur ? findReactHandles(cur.editor).cascadeId : currentRouteCascadeId();
        if (!cid) return;
        const s = getConvState(cid);
        s.circuitOpen = false;
        s.lastAttemptAt = 0;
        syncBadgeAndBackup();
      });

      gearBtn = document.createElement('button');
      gearBtn.type = 'button';
      gearBtn.setAttribute('data-role', 'gear');
      gearBtn.setAttribute('data-testid', 'ptmod-auto-compact-gear');
      gearBtn.className = 'ptmod-auto-compact-badge-link';
      gearBtn.textContent = '⚙ 设置';
      gearBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        settingsOpen = !settingsOpen;
        const cur = findMainComposer();
        const cid = cur ? findReactHandles(cur.editor).cascadeId : currentRouteCascadeId();
        renderSettingsPanel(cur?.card, cid, readContextUsage(cur?.card, cid));
      });

      badge.append(labelEl, pauseBtn, resetBtn, gearBtn);
      comp.card.parentNode.insertBefore(badge, comp.card);
    } else {
      labelEl = badge.querySelector('[data-role="label"]');
      pauseBtn = badge.querySelector('[data-role="pause"]');
      resetBtn = badge.querySelector('[data-role="reset"]');
      gearBtn = badge.querySelector('[data-role="gear"]');
    }

    badge.setAttribute('data-armed', decision.trigger ? 'true' : 'false');
    const modeLabel = CFG.mode === 'confirm' ? '方案B·确认' : '方案A·自动';
    labelEl.textContent = state.circuitOpen
      ? '已达 ' + formatUsageText(usage) + '（已熔断，建议新开会话）'
      : state.userPaused
        ? '已达 ' + formatUsageText(usage) + '（已暂停自动压缩）'
        : modeLabel + ' 就绪 · ' + formatUsageText(usage);

    pauseBtn.style.display = state.circuitOpen ? 'none' : '';
    pauseBtn.textContent = state.userPaused ? '恢复' : '暂停';
    resetBtn.style.display = state.circuitOpen ? '' : 'none';
  }

  const badgeTimer = setInterval(syncBadgeAndBackup, 2000);
  syncBadgeAndBackup();

  globalThis.__ptModAutoCompact = {
    version: META.version,
    buildHash: META.buildHash,
    pluginId: PLUGIN_ID,
    get config() { return { ...CFG }; },
    setConfig(next) {
      CFG = normalizeConfig(next);
      purgeExpiredBackups();
      syncBadgeAndBackup();
      if (settingsOpen) {
        const comp = findMainComposer();
        const cid = comp ? findReactHandles(comp.editor).cascadeId : currentRouteCascadeId();
        renderSettingsPanel(comp?.card, cid, readContextUsage(comp?.card, cid));
      }
      return { ...CFG };
    },
    async triggerManualCompact() {
      const comp = findMainComposer();
      if (!comp) return { ok: false, reason: 'no-composer' };
      const handles = findReactHandles(comp.editor);
      if (!handles.cascadeId) return { ok: false, reason: 'no-cascade' };
      if (jobsByCascade.has(handles.cascadeId)) return { ok: false, reason: 'job-active' };
      if (queryConversationBusy(comp.card, handles.cascadeId) === 'busy') return { ok: false, reason: 'busy' };
      const existingText = readComposerText(comp.editor);
      const existingMedia = captureAttachments(handles.box);
      const hasDraft = Boolean(existingText.trim() || existingMedia.items.length);
      let lexicalState = null;
      try { lexicalState = comp.editor.__lexicalEditor?.getEditorState?.() || null; } catch {}
      await runAutoCompactJob({
        card: comp.card,
        editor: comp.editor,
        box: handles.box,
        cascadeId: handles.cascadeId,
        usage: readContextUsage(comp.card, handles.cascadeId),
        snapshot: { text: existingText, lexicalState, media: existingMedia, savedAt: now() },
        resendRequested: false,
        hasDraftOverride: hasDraft,
      });
      return { ok: true };
    },
    getState() {
      const comp = findMainComposer();
      const handles = comp ? findReactHandles(comp.editor) : { box: null, cascadeId: currentRouteCascadeId() };
      const cid = handles.cascadeId;
      const usage = readContextUsage(comp?.card, cid);
      const le = comp?.editor?.__lexicalEditor;
      return {
        version: META.version,
        buildHash: META.buildHash,
        pluginId: PLUGIN_ID,
        config: { ...CFG },
        pathname: location.pathname,
        cascadeId: cid,
        health: {
          hasCard: Boolean(comp?.card),
          hasEditor: Boolean(comp?.editor),
          hasBox: Boolean(handles.box),
          hasLexical: Boolean(le),
          hasBeautifulMention: Boolean(le?._nodes?.get?.('beautifulMention')?.klass),
          usageSource: usage.source,
          canSubmit: Boolean(handles.box?.submit || findSendButton(comp?.card)),
          warning: lastWarningMsg,
        },
        busyState: queryConversationBusy(comp?.card, cid),
        usage,
        activeJob: jobsByCascade.get(cid) ? {
          id: jobsByCascade.get(cid).id,
          cascadeId: cid,
          phase: jobsByCascade.get(cid).phase,
          cancelled: jobsByCascade.get(cid).cancelled,
        } : null,
        convState: cid ? { ...getConvState(cid) } : null,
      };
    },
    dispose({ restoreDraft: shouldRestore = true } = {}) {
      if (disposed) return;
      disposed = true;
      clearInterval(badgeTimer);
      if (toastTimer) clearTimeout(toastTimer);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('click', onClick, true);
      confirmStates.clear();
      if (shouldRestore) {
        const comp = findMainComposer();
        const curCid = comp ? findReactHandles(comp.editor).cascadeId : currentRouteCascadeId();
        for (const job of jobsByCascade.values()) {
          job.cancelled = true;
          if (job.hasDraft && comp && curCid === job.cascadeId && !readComposerText(comp.editor).trim()) {
            restoreDraft(comp.editor, findReactHandles(comp.editor).box, job.snapshot);
          }
        }
      }
      jobsByCascade.clear();
      removeAllUi(false);
      try { delete globalThis.__ptModAutoCompact; } catch { globalThis.__ptModAutoCompact = undefined; }
    }
  };
})();`;
}

export function buildUnifiedProbeExpression() {
  return `(() => {
    const m = String(location.pathname || '').match(/^\\/c\\/([a-zA-Z0-9_-]+)(?:\\/|$)/);
    let card = null, editor = null;
    for (const c of document.querySelectorAll('.surface-composer-card')) {
      if (!c.isConnected || c.closest('[data-agy-editor-slot],[data-testid="agy-inline-edit-host"]')) continue;
      const e = c.querySelector('[data-lexical-editor="true"],[contenteditable="true"]');
      if (e) { card = c; editor = e; break; }
    }
    let hasBox = false, cascadeId = m ? m[1] : '';
    const le = editor?.__lexicalEditor;
    if (editor) {
      try {
        const ad = globalThis.__agyNativeAdapter;
        if (typeof ad?.composerCascadeId === 'function') {
          cascadeId = String(ad.composerCascadeId(editor) || cascadeId || '').trim();
        }
        const fk = Object.keys(editor).find(k => k.startsWith('__reactFiber$'));
        let f = fk ? editor[fk] : null, d = 0;
        while (f && d < 75) {
          const v = f.memoizedProps?.value;
          if (v?.inputBoxRef?.current || f.memoizedProps?.inputBoxRef?.current) hasBox = true;
          f = f.return; d++;
        }
      } catch {}
    }
    const inst = globalThis.__ptModAutoCompact;
    if (inst && typeof inst.getState === 'function') {
      const st = inst.getState();
      return { installed: true, ...st };
    }
    let usedPercent = null, usedTokens = null, maxTokens = null, compactedPending = false, source = 'none';
    const ringBtn = card?.querySelector('[data-testid="agy-context-ring-trigger"]') || document.querySelector('[data-testid="agy-context-ring-trigger"]');
    if (ringBtn) {
      try {
        const fk = Object.keys(ringBtn).find(k => k.startsWith('__reactFiber$'));
        let f = fk ? ringBtn[fk] : null, d = 0;
        while (f && d < 24) {
          const cw = f.memoizedProps?.data?.contextWindow;
          if (cw && typeof cw === 'object') {
            if (Number.isFinite(cw.usedPercent)) usedPercent = Number(cw.usedPercent);
            if (Number.isFinite(cw.usedTokens)) usedTokens = Number(cw.usedTokens);
            if (Number.isFinite(cw.maxTokens)) maxTokens = Number(cw.maxTokens);
            else if (Number.isFinite(cw.reportedMaxTokens)) maxTokens = Number(cw.reportedMaxTokens);
            compactedPending = Boolean(cw.compactedPending || cw.source === 'post-compact-estimate');
            source = cw.source || 'powertools-fiber';
            break;
          }
          f = f.return; d++;
        }
      } catch {}
    }
    const nativeBtn = card?.querySelector('[data-testid="context-usage-indicator"]') || document.querySelector('[data-testid="context-usage-indicator"]');
    if (nativeBtn && usedPercent == null) {
      const pm = String(nativeBtn.getAttribute('aria-label') || '').match(/(\\d+(?:\\.\\d+)?)\\s*%/);
      if (pm) { usedPercent = Number(pm[1]); source = 'native-aria'; }
    }
    return {
      installed: false,
      version: null,
      pathname: location.pathname,
      cascadeId,
      health: {
        hasCard: Boolean(card),
        hasEditor: Boolean(editor),
        hasBox,
        hasLexical: Boolean(le),
        hasBeautifulMention: Boolean(le?._nodes?.get?.('beautifulMention')?.klass),
        usageSource: source,
        canSubmit: hasBox,
      },
      usage: { usedPercent, usedTokens, maxTokens, compactedPending, source }
    };
  })()`;
}

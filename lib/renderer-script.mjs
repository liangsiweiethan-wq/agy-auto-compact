import { readFileSync } from 'node:fs';
import {
  COMPACT_COMMAND,
  DEFAULT_CONFIG,
  FOCUS_PRESET_PROMPTS,
  FOCUS_PROMPT_MAX_LEN,
  VALID_FOCUS_PRESETS,
  VALID_MODES,
  evaluateCompactionResult,
  evaluateTrigger,
  formatUsageText,
  hasUsageDroppedBelowHysteresis,
  normalizeConfig,
  resolveEffectiveFocusPrompt,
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

export function parseHumanTokens(raw) {
  const m = String(raw || '').match(/(\d+(?:\.\d+)?)\s*([kKmM])/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  return Math.round(val * (m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000));
}

export function matchesModelTriggerLabel(triggerLabel, modelEntry) {
  if (!triggerLabel || !modelEntry || typeof modelEntry !== 'object') return false;
  const label = String(triggerLabel || '').trim();
  if (!label) return false;
  const rawNames = [
    modelEntry.shortName,
    modelEntry.fullName,
    String(modelEntry.fullName || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim(),
  ];
  for (const raw of rawNames) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(?:^|[^a-z0-9])' + escaped + '(?:$|[^a-z0-9])', 'i');
    if (re.test(label)) return true;
  }
  return false;
}

export function compareRingUsageCandidates(a, b) {
  if (a.exactCidMatch !== b.exactCidMatch) return a.exactCidMatch ? -1 : 1;
  if (a.hasStateRev !== b.hasStateRev) return a.hasStateRev ? -1 : 1;
  if (a.hasStateRev && a.stateRev !== b.stateRev) return b.stateRev - a.stateRev;
  const aHasDiff = Number.isFinite(a.ringPctDiff);
  const bHasDiff = Number.isFinite(b.ringPctDiff);
  if (aHasDiff !== bHasDiff) return aHasDiff ? -1 : 1;
  if (aHasDiff && Math.abs(a.ringPctDiff - b.ringPctDiff) > 1e-6) {
    return a.ringPctDiff - b.ringPctDiff;
  }
  if (a.depth !== b.depth) return a.depth - b.depth;
  return a.order - b.order;
}

export function readBestRingFiberCandidate(ringEl, expectedCascadeId = '') {
  if (!ringEl) return { candidate: null, sawForeignMatch: false, ringTextPct: null };
  const expectedCid = String(expectedCascadeId || '').trim();
  const ringTxt = String(ringEl.textContent || '').trim();
  const ringPm = ringTxt.match(/(\d+(?:\.\d+)?)\s*%/);
  const ringTextPct = ringPm ? Number(ringPm[1]) : null;
  let fk = '';
  try {
    fk = Object.keys(ringEl).find(k => k.startsWith('__reactFiber$')) || '';
  } catch {}
  const rootFiber = fk ? ringEl[fk] : null;
  if (!rootFiber) {
    return { candidate: null, sawForeignMatch: false, ringTextPct };
  }

  const visited = new Set();
  const queue = [[rootFiber, 0]];
  try {
    if (rootFiber.alternate && typeof rootFiber.alternate === 'object') {
      queue.push([rootFiber.alternate, 0]);
    }
  } catch {}

  const candidates = [];
  let sawForeignMatch = false;
  let order = 0;

  while (queue.length > 0) {
    const [node, depth] = queue.shift();
    if (!node || typeof node !== 'object' || visited.has(node) || depth >= 24) continue;
    visited.add(node);

    try {
      const props = node.memoizedProps;
      const cw = props?.data?.contextWindow;
      if (cw && typeof cw === 'object') {
        const cwCid = String(
          props?.data?.conversationId ||
          props?.data?.cascadeId ||
          props?.conversationId ||
          props?.cascadeId ||
          cw?.conversationId ||
          cw?.cascadeId ||
          ''
        ).trim();
        if (expectedCid && cwCid && cwCid !== expectedCid) {
          sawForeignMatch = true;
        } else {
          const exactCidMatch = Boolean(expectedCid && cwCid && cwCid === expectedCid);
          const rawRev = props?.data?.stateRev ?? cw?.stateRev ?? props?.stateRev;
          const numRev = Number(rawRev);
          const hasStateRev = rawRev !== null && rawRev !== undefined && rawRev !== '' && typeof rawRev !== 'boolean' && Number.isFinite(numRev);
          const usedPercent = Number.isFinite(cw.usedPercent) ? Number(cw.usedPercent) : null;
          const usedTokens = Number.isFinite(cw.usedTokens) ? Number(cw.usedTokens) : null;
          const maxTokens = Number.isFinite(cw.maxTokens)
            ? Number(cw.maxTokens)
            : (Number.isFinite(cw.reportedMaxTokens) ? Number(cw.reportedMaxTokens) : null);
          const estimatedUsedTokens = Number.isFinite(cw.estimatedUsedTokens) && cw.estimatedUsedTokens > 0
            ? Number(cw.estimatedUsedTokens)
            : null;
          const hasOrchestrator = Boolean(cw.hasOrchestrator);
          const models = Array.isArray(cw.models) ? cw.models : null;
          const ringPctDiff = ringTextPct !== null && Number.isFinite(usedPercent)
            ? Math.abs(usedPercent - ringTextPct)
            : Infinity;
          candidates.push({
            exactCidMatch,
            hasStateRev,
            stateRev: hasStateRev ? numRev : 0,
            ringPctDiff,
            usedPercent,
            usedTokens,
            maxTokens,
            estimatedUsedTokens,
            hasOrchestrator,
            models,
            compactedPending: Boolean(cw.compactedPending || cw.source === 'post-compact-estimate'),
            source: cw.source || 'powertools-fiber',
            depth,
            order: order++,
          });
        }
      }
    } catch {}

    try {
      if (node.alternate && typeof node.alternate === 'object' && !visited.has(node.alternate)) {
        queue.push([node.alternate, depth]);
      }
      if (node.return && typeof node.return === 'object' && depth + 1 < 24 && !visited.has(node.return)) {
        queue.push([node.return, depth + 1]);
      }
    } catch {}
  }

  if (candidates.length === 0) {
    return { candidate: null, sawForeignMatch, ringTextPct };
  }

  candidates.sort(compareRingUsageCandidates);
  return { candidate: candidates[0], sawForeignMatch, ringTextPct };
}

export function readDomContextUsage(doc, card = null, expectedCascadeId = '', noteFallback = null) {
  let usedPercent = null;
  let usedTokens = null;
  let maxTokens = null;
  let compactedPending = false;
  let source = 'none';
  let estimatedUsedTokens = null;
  let hasOrchestrator = false;
  let models = null;
  if (!doc) return { usedPercent, usedTokens, maxTokens, compactedPending, source };

  const cardRings = card ? Array.from(card.querySelectorAll('[data-testid="agy-context-ring-trigger"]')) : [];
  const rings = cardRings.length > 0 ? cardRings : Array.from(doc.querySelectorAll('[data-testid="agy-context-ring-trigger"]'));

  let bestCandidate = null;
  let sawForeignRing = false;
  let firstUnmatchedRing = null;

  for (const ringEl of rings) {
    const res = readBestRingFiberCandidate(ringEl, expectedCascadeId);
    if (res.sawForeignMatch) sawForeignRing = true;
    else if (!firstUnmatchedRing) firstUnmatchedRing = ringEl;
    if (res.candidate && (!bestCandidate || compareRingUsageCandidates(res.candidate, bestCandidate) < 0)) {
      bestCandidate = res.candidate;
    }
  }

  if (bestCandidate) {
    usedPercent = bestCandidate.usedPercent;
    usedTokens = bestCandidate.usedTokens;
    maxTokens = bestCandidate.maxTokens;
    compactedPending = bestCandidate.compactedPending;
    source = bestCandidate.source;
    estimatedUsedTokens = bestCandidate.estimatedUsedTokens;
    hasOrchestrator = Boolean(bestCandidate.hasOrchestrator);
    models = Array.isArray(bestCandidate.models) ? bestCandidate.models : null;
  } else if (rings.length > 0 && !sawForeignRing && firstUnmatchedRing) {
    const txt = String(firstUnmatchedRing.textContent || '').trim();
    if (txt.startsWith('≈')) compactedPending = true;
    const pm = txt.match(/(\d+(?:\.\d+)?)\s*%/);
    if (pm) {
      usedPercent = Number(pm[1]);
      source = 'powertools-text';
      if (typeof noteFallback === 'function') noteFallback('powertools-text');
    } else {
      const tok = parseHumanTokens(txt);
      if (tok != null) {
        usedTokens = tok;
        source = 'powertools-text';
        if (typeof noteFallback === 'function') noteFallback('powertools-text');
      }
    }
  }

  if (!compactedPending) {
    if (Number.isFinite(estimatedUsedTokens) && estimatedUsedTokens > 0) {
      usedTokens = Number.isFinite(usedTokens) ? Math.max(usedTokens, estimatedUsedTokens) : estimatedUsedTokens;
      if (Number.isFinite(maxTokens) && maxTokens > 0) {
        const estPct = Number((estimatedUsedTokens / maxTokens * 100).toFixed(1));
        usedPercent = Number.isFinite(usedPercent) ? Math.max(usedPercent, estPct) : estPct;
      }
    }

    if (!sawForeignRing) {
      const nativeBtn = card ? card.querySelector('[data-testid="context-usage-indicator"]') : doc.querySelector('[data-testid="context-usage-indicator"]');
      const aria = String(nativeBtn?.getAttribute?.('aria-label') || '');
      if (nativeBtn && !/compacted/i.test(aria)) {
        const pm = aria.match(/(\d+(?:\.\d+)?)\s*%/);
        if (pm) {
          const nativePct = Number(pm[1]);
          usedPercent = Number.isFinite(usedPercent) ? Math.max(usedPercent, nativePct) : nativePct;
          if (source === 'none') {
            source = 'native-aria';
            if (typeof noteFallback === 'function') noteFallback('native-aria');
          }
        }
      }
    }

    if (hasOrchestrator && Array.isArray(models) && models.length > 0) {
      const currentModel = models.find(m => m && m.isCurrent === true);
      if (currentModel && currentModel.role === 'execution') {
        let planners = models.filter(m => m && m.role === 'planner' && (Number.isFinite(m.usedPercent) || Number.isFinite(m.usedTokens)));
        if (planners.length > 0) {
          const modelBtn = card ? card.querySelector('[data-testid="model-selector-trigger"]') : doc.querySelector('[data-testid="model-selector-trigger"]');
          const triggerLabel = modelBtn
            ? [modelBtn.textContent, modelBtn.getAttribute?.('aria-label')].filter(Boolean).join(' ').trim()
            : '';
          if (triggerLabel) {
            const matched = planners.filter(m => matchesModelTriggerLabel(triggerLabel, m));
            if (matched.length > 0) planners = matched;
          }
          let maxCompactions = -Infinity;
          for (const m of planners) {
            const c = Number.isFinite(m.compactions) ? Number(m.compactions) : 0;
            if (c > maxCompactions) maxCompactions = c;
          }
          planners = planners.filter(m => (Number.isFinite(m.compactions) ? Number(m.compactions) : 0) === maxCompactions);
          const curMax = Number.isFinite(currentModel.maxTokens) && currentModel.maxTokens > 0 ? Number(currentModel.maxTokens) : 0;
          planners.sort((a, b) => {
            if (curMax > 0) {
              const aMatch = Number(a.maxTokens) === curMax;
              const bMatch = Number(b.maxTokens) === curMax;
              if (aMatch !== bMatch) return aMatch ? -1 : 1;
            }
            const aPct = Number.isFinite(a.usedPercent) ? Number(a.usedPercent) : -1;
            const bPct = Number.isFinite(b.usedPercent) ? Number(b.usedPercent) : -1;
            if (bPct !== aPct) return bPct - aPct;
            const aTok = Number.isFinite(a.usedTokens) ? Number(a.usedTokens) : -1;
            const bTok = Number.isFinite(b.usedTokens) ? Number(b.usedTokens) : -1;
            return bTok - aTok;
          });
          const activePlanner = planners[0];
          if (activePlanner) {
            if (Number.isFinite(activePlanner.usedPercent)) {
              const pPct = Number(activePlanner.usedPercent);
              usedPercent = Number.isFinite(usedPercent) ? Math.max(usedPercent, pPct) : pPct;
            }
            if (Number.isFinite(activePlanner.usedTokens)) {
              const pTok = Number(activePlanner.usedTokens);
              usedTokens = Number.isFinite(usedTokens) ? Math.max(usedTokens, pTok) : pTok;
            }
            if (maxTokens == null && Number.isFinite(activePlanner.maxTokens) && activePlanner.maxTokens > 0) {
              maxTokens = Number(activePlanner.maxTokens);
            }
          }
        }
      }
    }
  }

  return { usedPercent, usedTokens, maxTokens, compactedPending, source };
}

const SHARED_DOM_USAGE_HELPERS = [
  parseHumanTokens.toString(),
  matchesModelTriggerLabel.toString(),
  compareRingUsageCandidates.toString(),
  readBestRingFiberCandidate.toString(),
  readDomContextUsage.toString(),
].join('\n');

const SHARED_PURE_HELPERS = [
  `const PLUGIN_ID = 'agy-powertools-mods-auto-compact';`,
  `const COMPACT_COMMAND = ${JSON.stringify(COMPACT_COMMAND)};`,
  `const VALID_MODES = ${JSON.stringify(VALID_MODES)};`,
  `const FOCUS_PROMPT_MAX_LEN = ${JSON.stringify(FOCUS_PROMPT_MAX_LEN)};`,
  `const VALID_FOCUS_PRESETS = ${JSON.stringify(VALID_FOCUS_PRESETS)};`,
  `const FOCUS_PRESET_PROMPTS = ${JSON.stringify(FOCUS_PRESET_PROMPTS)};`,
  `const DEFAULT_CONFIG = ${JSON.stringify(DEFAULT_CONFIG)};`,
  clampInt.toString(),
  SHARED_DOM_USAGE_HELPERS,
  sanitizeFocusPrompt.toString(),
  normalizeConfig.toString(),
  resolveEffectiveFocusPrompt.toString(),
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
        existing.dispose({ restoreDraft: true, preserveRecovery: true });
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
  let internalSubmitCascadeId = '';
  let navGeneration = 0;
  let lastObservedCascadeId = '';
  let toastTimer = null;
  let routeSyncTimer = null;
  let settingsOpen = false;
  let lastWarningMsg = '';
  let bridgeReqSeq = 0;
  let selfEditingDepth = 0;
  let nextManualSubmitToken = 1;

  const jobsByCascade = new Map();
  const convStates = new Map(); // cascadeId -> { userPaused, bypassOnce, circuitOpen, lastAttemptAt, lastCompaction, compactionsCount }
  const confirmStates = new Map(); // cascadeId -> { atMs, snapshot }
  const pendingRestoresByCascade = new Map(); // cascadeId -> { jobId, cascadeId, snapshot, reason, savedAt, autoBackfilled, manualSubmitSeenAt, manualSubmitPendingToken }
  const pendingBridgeSaves = new Map(); // requestId -> { resolve, timer }
  const fallbackStrategiesWarned = new Set();
  const attachmentObjTokens = new WeakMap();
  let nextAttachmentObjToken = 1;

  function now() { return Date.now(); }
  const sleep = ms => new Promise(res => setTimeout(res, ms));
  function clearManualSubmitTracking(rec) {
    if (!rec) return;
    rec.manualSubmitSeenAt = 0;
    rec.manualSubmitPendingToken = 0;
  }
  function withSelfEditing(fn) {
    selfEditingDepth += 1;
    try {
      return fn();
    } finally {
      selfEditingDepth = Math.max(0, selfEditingDepth - 1);
    }
  }

  try {
    const handoff = globalThis.__ptModAutoCompactHandoff;
    try { delete globalThis.__ptModAutoCompactHandoff; } catch { globalThis.__ptModAutoCompactHandoff = undefined; }
    if (handoff && Array.isArray(handoff.entries)) {
      const curNow = now();
      for (const pair of handoff.entries) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const [cid, rec] = pair;
        if (!cid || !rec || typeof rec !== 'object' || !rec.savedAt || (curNow - rec.savedAt) > DRAFT_TTL_MS) continue;
        pendingRestoresByCascade.set(cid, {
          ...rec,
          cascadeId: String(rec.cascadeId || cid),
          autoBackfilled: Boolean(rec.autoBackfilled),
          manualSubmitSeenAt: Number(rec.manualSubmitSeenAt || 0),
          manualSubmitPendingToken: 0,
        });
      }
    }
  } catch {}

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

  function removeForeignScopedBanners(activeCid) {
    for (const tid of ['ptmod-auto-compact-confirm', 'ptmod-auto-compact-status', 'ptmod-auto-compact-backup']) {
      for (const el of document.querySelectorAll('[data-testid="' + tid + '"]')) {
        const owner = el.getAttribute('data-cascade-id') || '';
        if (!activeCid || (owner && owner !== activeCid)) {
          el.remove();
        }
      }
    }
    for (const cid of [...confirmStates.keys()]) {
      if (cid !== activeCid) confirmStates.delete(cid);
    }
  }

  function syncNavigationState(observedCid = '') {
    const cid = observedCid || currentRouteCascadeId();
    if (cid && lastObservedCascadeId && cid !== lastObservedCascadeId) {
      const prevRec = pendingRestoresByCascade.get(lastObservedCascadeId);
      if (prevRec) {
        clearManualSubmitTracking(prevRec);
        if (
          prevRec.reason !== 'fallback-restored' &&
          prevRec.reason !== 'receipt-unconfirmed' &&
          prevRec.reason !== 'cancelled' &&
          prevRec.reason !== 'upgrade-handoff-unconfirmed'
        ) {
          prevRec.autoBackfilled = false;
        }
      }
      navGeneration += 1;
      removeForeignScopedBanners(cid);
    }
    if (cid) lastObservedCascadeId = cid;
    return cid;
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
      '.ptmod-auto-compact-host[data-stacked="true"]{flex-direction:column;align-items:stretch;gap:6px}',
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

  function requiresModEnter(editor, card) {
    for (const el of [editor, card]) {
      if (!el) continue;
      try {
        const fk = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
        let f = fk ? el[fk] : null;
        let d = 0;
        while (f && d < 85) {
          const p = f.memoizedProps;
          for (const obj of [p, p?.value]) {
            if (!obj || typeof obj !== 'object') continue;
            if (typeof obj.sendWithModEnter === 'boolean') return obj.sendWithModEnter;
            if (typeof obj.sendWithEnter === 'boolean') return !obj.sendWithEnter;
          }
          f = f.return;
          d++;
        }
      } catch {}
    }
    return false;
  }

  function isCompactMentionNode(child, { requireSystemPayload = false } = {}) {
    if (!child || typeof child !== 'object') return false;
    const json = typeof child.exportJSON === 'function' ? child.exportJSON() : null;
    const t = json?.type || (typeof child.getType === 'function' ? child.getType() : child.__type);
    if (t !== 'contextScopeItemMention' && t !== 'beautifulMention') return false;

    const getRawPayload = () => {
      const dataObj = json?.data ?? (typeof child.getData === 'function' ? child.getData() : (child.__data ?? child.data));
      return dataObj?.data;
    };
    const parseSystemSlashPayload = requireType => {
      const rawData = getRawPayload();
      if (!rawData) return false;
      try {
        const parsed = typeof rawData === 'object' ? rawData : JSON.parse(String(rawData));
        if (parsed?.slashCommand?.info?.name !== 'compact') return false;
        if (requireType && parsed?.slashCommand?.info?.type !== 'SLASH_COMMAND_TYPE_SYSTEM' && parsed?.slashCommand?.info?.type !== 1) return false;
        return true;
      } catch {
        return false;
      }
    };

    if (t === 'contextScopeItemMention') {
      const txt = typeof child.getTextContent === 'function'
        ? String(child.getTextContent() || '').replace(/\\u200B/g, '').trim()
        : '';
      if (txt === '@contextScopeItemMention') return false;
      return parseSystemSlashPayload(requireSystemPayload);
    }

    const trig = json?.trigger ?? child.__trigger ?? child.trigger;
    const val = json?.value ?? (typeof child.getValue === 'function' ? child.getValue() : (child.__value || child.value));
    if (trig !== '/' || val !== 'compact') return false;
    if (requireSystemPayload && !parseSystemSlashPayload(true)) return false;
    return true;
  }

  function hasVerifiedCompactMention(editor, { expectedFocus = '', requireSystemPayload = false } = {}) {
    if (!editor) return false;
    const cleanFocus = sanitizeFocusPrompt(expectedFocus);
    const expectedText = COMPACT_COMMAND + (cleanFocus ? ' ' + cleanFocus : '');
    try {
      const le = editor.__lexicalEditor;
      if (le && typeof le.getEditorState === 'function') {
        const es = le.getEditorState();
        if (typeof es?.read === 'function') {
          const found = es.read(() => {
            const nodeMap = es._nodeMap;
            const root = nodeMap?.get?.('root') || es._root;
            if (!root) return false;
            const getChildrenOf = n => {
              if (!n) return [];
              if (typeof n.getChildren === 'function') return n.getChildren() || [];
              if (Array.isArray(n._children)) return n._children;
              if (Array.isArray(n.children)) return n.children;
              if (Array.isArray(n.__children)) return n.__children.map(k => nodeMap?.get?.(k)).filter(Boolean);
              return [];
            };
            const topKids = getChildrenOf(root);
            if (!topKids.length) return false;
            let matchedNode = null;
            for (const block of topKids) {
              for (const child of getChildrenOf(block)) {
                if (isCompactMentionNode(child, { requireSystemPayload })) {
                  matchedNode = child;
                  break;
                }
              }
              if (matchedNode) break;
            }
            if (!matchedNode) return false;
            const matchedJson = typeof matchedNode?.exportJSON === 'function' ? matchedNode.exportJSON() : null;
            const matchedType = matchedJson?.type || (typeof matchedNode?.getType === 'function' ? matchedNode.getType() : matchedNode?.__type);
            const rootTxt = typeof root.getTextContent === 'function' ? String(root.getTextContent() || '').replace(/\\u200B/g, '') : null;
            if (typeof rootTxt === 'string') {
              const trimmedRoot = rootTxt.trim();
              if (trimmedRoot === expectedText) return true;
              if (matchedType === 'contextScopeItemMention') {
                const nodeTxt = typeof matchedNode?.getTextContent === 'function'
                  ? String(matchedNode.getTextContent() || '').replace(/\\u200B/g, '').trim()
                  : '';
                const focusSuffix = cleanFocus ? ' ' + cleanFocus : '';
                if ((nodeTxt === '/compact' || nodeTxt === 'compact' || nodeTxt === '@compact' || nodeTxt === '[/compact](slashCommand;compact)') && trimmedRoot === (nodeTxt + focusSuffix)) {
                  return true;
                }
              }
              return false;
            }
            return true;
          });
          if (found) return true;
          return false;
        }
      }
    } catch {}

    // Fallback DOM check for native beautiful-mention chip.
    if (requireSystemPayload) return false;
    const chip = editor.querySelector('[data-lexical-beautiful-mention-trigger="/"][data-lexical-beautiful-mention-value="compact"], [data-beautiful-mention="/compact"]');
    if (!chip) return false;
    return readComposerText(editor).trim() === expectedText;
  }

  function getAttachmentObjToken(item) {
    let tok = attachmentObjTokens.get(item);
    if (!tok) {
      tok = nextAttachmentObjToken++;
      attachmentObjTokens.set(item, tok);
    }
    return tok;
  }

  function captureAttachments(box) {
    if (!box || typeof box.getMediaAttachments !== 'function') {
      return { supported: false, items: [], signatures: [], readError: false };
    }
    try {
      const raw = box.getMediaAttachments();
      if (!Array.isArray(raw)) {
        return { supported: false, items: [], signatures: [], readError: true };
      }
      const items = [...raw];
      const signatures = items.map((item, idx) => {
        if (!item || typeof item !== 'object') return JSON.stringify({ prim: String(item ?? idx) });
        const hasStrongId = Boolean(
          item.id || item.uri || item.path || item.url || item.hash || item.sha256 ||
          (Number.isFinite(item.size) && Number.isFinite(item.lastModified))
        );
        return JSON.stringify({
          id: item.id || '',
          uri: item.uri || '',
          path: item.path || '',
          url: item.url || '',
          name: item.name || item.fileName || '',
          size: Number.isFinite(item.size) ? item.size : null,
          lastModified: Number.isFinite(item.lastModified) ? item.lastModified : null,
          mimeType: item.mimeType || item.type || '',
          hash: item.hash || item.sha256 || '',
          ...(hasStrongId ? {} : { ref: getAttachmentObjToken(item) }),
        });
      });
      return { supported: true, items, signatures, readError: false };
    } catch {
      return { supported: false, items: [], signatures: [], readError: true };
    }
  }

  function attachmentsMatch(snapA, snapB) {
    if (snapA?.readError || snapB?.readError) return false;
    if (!snapA?.supported && !snapB?.supported) return true;
    if (snapA?.supported !== snapB?.supported) return false;
    if (snapA.signatures.length !== snapB.signatures.length) return false;
    for (let i = 0; i < snapA.signatures.length; i++) {
      if (snapA.signatures[i] !== snapB.signatures[i]) return false;
    }
    return true;
  }

  function hasRichLexicalJson(rawJson) {
    if (!rawJson) return false;
    try {
      const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
      const root = parsed?.root && typeof parsed.root === 'object' ? parsed.root : parsed;
      const stack = [root];
      while (stack.length > 0) {
        const node = stack.pop();
        if (!node || typeof node !== 'object') continue;
        const t = String(node.type || '');
        if (t && t !== 'root' && t !== 'paragraph' && t !== 'text' && t !== 'linebreak' && t !== 'tab') {
          return true;
        }
        if (Array.isArray(node.children)) {
          for (const child of node.children) stack.push(child);
        }
      }
    } catch {}
    return false;
  }

  function snapshotHasRichLexicalNodes(snapshot) {
    return hasRichLexicalJson(snapshot?.lexicalJSON);
  }

  function captureSnapshot(editor, box) {
    const text = readComposerText(editor);
    let lexicalState = null;
    let lexicalJSON = null;
    try {
      lexicalState = editor?.__lexicalEditor?.getEditorState?.() || null;
      if (typeof lexicalState?.toJSON === 'function') {
        lexicalJSON = JSON.stringify(lexicalState.toJSON());
      }
    } catch {}
    const media = captureAttachments(box);
    return { text, lexicalState, lexicalJSON, media, savedAt: now() };
  }

  function verifySnapshotInComposer(editor, box, snapshot) {
    if (!editor || !snapshot) return false;
    if (readComposerText(editor) !== String(snapshot.text || '')) return false;
    if (snapshot.lexicalJSON) {
      try {
        const curJson = editor.__lexicalEditor?.getEditorState?.()?.toJSON?.();
        if (curJson) {
          if (snapshotHasRichLexicalNodes(snapshot)) {
            if (JSON.stringify(curJson) !== snapshot.lexicalJSON) return false;
          } else if (hasRichLexicalJson(curJson)) {
            return false;
          }
        }
      } catch {}
    }
    const curMedia = captureAttachments(box);
    return attachmentsMatch(snapshot.media, curMedia);
  }

  function noteFallback(name) {
    if (!fallbackStrategiesWarned.has(name)) {
      fallbackStrategiesWarned.add(name);
      lastWarningMsg = 'Fallback selector used: ' + name;
    }
  }

  function readContextUsage(card = null, expectedCascadeId = '') {
    return readDomContextUsage(document, card, expectedCascadeId, noteFallback);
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
    const pops = [...document.querySelectorAll('[role="listbox"],[role="menu"]')];
    for (const pop of pops) {
      if (!pop.isConnected) continue;
      if (pop.closest('[data-testid="agy-context-popup"],[data-testid="agy-stats-popup"],[data-testid="agy-composer-quota-popover"],[data-testid="ptmod-auto-compact-settings"]')) continue;
      const r = pop.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (card?.contains(pop)) return pop;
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
          const nodeMap = le._pendingEditorState?._nodeMap || le.getEditorState?.()?._nodeMap;
          const root = nodeMap?.get?.('root');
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
        if (readComposerText(editor) === want || readComposerText(editor).trim() === want.trim()) return true;
      } catch {}
    }

    try {
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      withSelfEditing(() => {
        if (want) {
          document.execCommand('insertText', false, want);
        } else {
          document.execCommand('delete', false);
        }
      });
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
                if (isCompactMentionNode(node)) {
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
        return Boolean(withSelfEditing(() => document.execCommand('insertText', false, suffix)));
      }
    } catch {}
    return false;
  }

  async function insertNativeCompactCommand(card, editor, focusPrompt = '') {
    const cleanFocus = sanitizeFocusPrompt(focusPrompt);
    const le = editor?.__lexicalEditor;

    let userEditedDuringInsert = false;
    const markUserEditDuringInsert = ev => {
      if (selfEditingDepth > 0) return;
      if (ev?.type === 'keydown') {
        const k = ev.key;
        if (k === 'Shift' || k === 'Control' || k === 'Meta' || k === 'Alt' || k === 'Escape' || k === 'Enter') return;
      }
      userEditedDuringInsert = true;
    };
    editor?.addEventListener?.('input', markUserEditDuringInsert, true);
    editor?.addEventListener?.('beforeinput', markUserEditDuringInsert, true);
    editor?.addEventListener?.('keydown', markUserEditDuringInsert, true);

    try {
      // Strategy A: construct native mention node directly inside Lexical update
      // (Antigravity v2.38.0 contextScopeItemMention first, then beautifulMention).
      if (le && typeof le.update === 'function') {
        const P = le._nodes?.get?.('paragraph')?.klass;
        const T = le._nodes?.get?.('text')?.klass;
        const scopeData = JSON.stringify({
          slashCommand: {
            info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' },
            argumentValues: {}
          }
        });
        const strategies = [
          {
            nodeType: 'contextScopeItemMention',
            method: 'lexical-context-scope-mention',
            payload: {
              type: 'contextScopeItemMention',
              version: 1,
              trigger: '@',
              value: 'contextScopeItemMention',
              data: { mentionText: 'compact', data: scopeData }
            }
          },
          {
            nodeType: 'beautifulMention',
            method: 'lexical-beautiful-mention',
            payload: {
              type: 'beautifulMention',
              version: 1,
              trigger: '/',
              value: 'compact',
              data: { mentionText: 'compact', data: scopeData }
            }
          }
        ];
        for (const st of strategies) {
          if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };
          const Klass = le._nodes?.get?.(st.nodeType)?.klass;
          if (!P || !Klass || typeof Klass.importJSON !== 'function' || (cleanFocus && !T)) continue;
          try {
            le.update(() => {
              const nodeMap = le._pendingEditorState?._nodeMap || le.getEditorState?.()?._nodeMap;
              const root = nodeMap?.get?.('root');
              if (!root) return;
              if (typeof root.clear === 'function') root.clear();
              const p = typeof P.importJSON === 'function'
                ? P.importJSON({ type: 'paragraph', version: 1, children: [], direction: null, format: '', indent: 0, textFormat: 0, textStyle: '' })
                : new P();
              const mentionNode = Klass.importJSON(st.payload);
              p.append(mentionNode);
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
            if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };
            if (hasVerifiedCompactMention(editor, { expectedFocus: cleanFocus, requireSystemPayload: true })) {
              return { ok: true, method: st.method };
            }
          } catch {}
        }
      }

      if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };

      // Strategy B: type "/compact" to open native slash listbox, click "compact" option, and verify pill + focusPrompt.
      setComposerLines(editor, COMPACT_COMMAND);
      const deadline = now() + 900;
      while (!disposed && !userEditedDuringInsert && now() < deadline) {
        await sleep(90);
        if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };
        if (hasVerifiedCompactMention(editor, { expectedFocus: '' })) {
          if (cleanFocus) {
            if (!appendFocusPromptToMention(editor, cleanFocus)) break;
            await sleep(40);
            if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };
            if (!hasVerifiedCompactMention(editor, { expectedFocus: cleanFocus })) break;
          }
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
            withSelfEditing(() => targetItem.click());
            await sleep(100);
            if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };
            if (hasVerifiedCompactMention(editor, { expectedFocus: '' })) {
              if (cleanFocus) {
                if (!appendFocusPromptToMention(editor, cleanFocus)) break;
                await sleep(40);
                if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };
                if (!hasVerifiedCompactMention(editor, { expectedFocus: cleanFocus })) break;
              }
              return { ok: true, method: 'slash-menu-click' };
            }
          }
        }
      }

      if (disposed || userEditedDuringInsert) return { ok: false, method: 'user-edited', userEdited: true };
      setComposerLines(editor, '');
      return { ok: false, method: 'failed' };
    } finally {
      editor?.removeEventListener?.('input', markUserEditDuringInsert, true);
      editor?.removeEventListener?.('beforeinput', markUserEditDuringInsert, true);
      editor?.removeEventListener?.('keydown', markUserEditDuringInsert, true);
    }
  }

  function restoreDraft(editor, box, snapshot) {
    if (!editor || !snapshot) return { ok: false, reason: 'missing-editor-or-snapshot' };
    let textOk = false;
    const le = editor.__lexicalEditor;
    const hasRichNodes = snapshotHasRichLexicalNodes(snapshot);
    if (hasRichNodes && le && snapshot.lexicalState && typeof le.setEditorState === 'function') {
      try {
        le.setEditorState(snapshot.lexicalState);
        if (typeof le.update === 'function') {
          le.update(() => {
            const nodeMap = le._pendingEditorState?._nodeMap || le.getEditorState?.()?._nodeMap;
            const root = nodeMap?.get?.('root');
            if (typeof root?.selectEnd === 'function') {
              root.selectEnd();
            } else {
              const kids = typeof root?.getChildren === 'function' ? root.getChildren() : (root?._children || root?.children || []);
              const last = Array.isArray(kids) && kids.length ? kids[kids.length - 1] : null;
              if (typeof last?.selectEnd === 'function') last.selectEnd();
            }
          }, { discrete: true });
        }
        textOk = readComposerText(editor) === String(snapshot.text || '');
      } catch {}
    }
    if (!textOk) {
      textOk = setComposerLines(editor, snapshot.text);
    }
    if (!textOk) {
      return { ok: false, reason: 'text-restore-mismatch' };
    }

    if (snapshot.media?.readError) {
      return { ok: false, reason: 'media-snapshot-unreadable' };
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

  function safeRestoreSnapshot(comp, handles, cascadeId, snapshot, { jobId = '', clearOnSuccess = true, allowLeftoverCompact = true, expectedCompactFocus = '' } = {}) {
    if (!comp?.editor || !snapshot) return { ok: false, reason: 'missing-composer' };
    if (!handles || handles.cascadeId !== cascadeId) {
      return { ok: false, reason: 'conversation-mismatch' };
    }
    const curMedia = captureAttachments(handles.box);
    if (curMedia.readError) {
      return { ok: false, reason: 'media-read-error' };
    }
    const curText = readComposerText(comp.editor);
    const trimmedCur = curText.trim();
    const cleanExpectedFocus = sanitizeFocusPrompt(expectedCompactFocus);
    const exactCompactPlain = COMPACT_COMMAND + (cleanExpectedFocus ? ' ' + cleanExpectedFocus : '');
    const exactCompactScope = '[/compact](slashCommand;compact)' + (cleanExpectedFocus ? ' ' + cleanExpectedFocus : '');
    const hasLeftoverCompact = allowLeftoverCompact && curMedia.items.length === 0 && (
      trimmedCur === COMPACT_COMMAND ||
      trimmedCur === '[/compact](slashCommand;compact)' ||
      (cleanExpectedFocus !== '' && (trimmedCur === exactCompactPlain || trimmedCur === exactCompactScope)) ||
      hasVerifiedCompactMention(comp.editor, { expectedFocus: '' }) ||
      (cleanExpectedFocus !== '' && hasVerifiedCompactMention(comp.editor, { expectedFocus: cleanExpectedFocus }))
    );
    const matchesTarget = curText === String(snapshot.text || '') && attachmentsMatch(snapshot.media, curMedia);
    const matchesMediaOnly = curText.trim() === '' && attachmentsMatch(snapshot.media, curMedia);
    const isEmpty = curText.trim() === '' && curMedia.items.length === 0;
    if (!isEmpty && !hasLeftoverCompact && !matchesTarget && !matchesMediaOnly) {
      return { ok: false, reason: 'composer-has-new-content' };
    }
    const res = restoreDraft(comp.editor, handles.box, snapshot);
    if (res.ok && clearOnSuccess) {
      const rec = pendingRestoresByCascade.get(cascadeId);
      if (!jobId || !rec || rec.jobId === jobId) {
        pendingRestoresByCascade.delete(cascadeId);
      }
      clearDraftBackup(cascadeId, jobId);
    }
    return res;
  }

  function triggerNativeSubmit(card, editor, box, cascadeId = '') {
    internalSubmitCascadeId = cascadeId;
    try {
      if (typeof box?.submit === 'function') {
        try {
          const res = box.submit();
          const promise = res && typeof res.then === 'function' ? Promise.resolve(res) : null;
          return { invoked: true, via: 'box.submit', promise };
        } catch (err) {
          return { invoked: false, via: 'box.submit-threw', error: String(err?.message || err), promise: null };
        }
      }
      try {
        const btn = findSendButton(card);
        if (btn) {
          btn.click();
          return { invoked: true, via: 'send-button', promise: null };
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
        return { invoked: true, via: notCancelled ? 'enter-key' : 'enter-key-handled', promise: null };
      } catch {
        return { invoked: false, via: 'none', promise: null };
      }
    } finally {
      internalSubmitCascadeId = '';
    }
  }

  async function waitForSendReceipt(card, editor, cascadeId, snapshot, submitRes, timeoutMs) {
    if (!submitRes?.invoked) {
      return { confirmed: false, via: submitRes?.via || 'submit-not-invoked' };
    }

    let submitRejected = false;
    let submitSettled = !submitRes.promise;
    if (submitRes.promise) {
      submitRes.promise.then(
        () => { submitSettled = true; },
        () => { submitRejected = true; submitSettled = true; }
      );
    }

    let sawManualUserEdit = false;
    const markUserEdit = ev => {
      if (ev?.type === 'keydown') {
        const k = ev.key;
        if (k === 'Shift' || k === 'Control' || k === 'Meta' || k === 'Alt' || k === 'Escape' || k === 'Enter') return;
      }
      sawManualUserEdit = true;
    };
    editor?.addEventListener?.('input', markUserEdit, true);
    editor?.addEventListener?.('keydown', markUserEdit, true);

    const wantLen = String(snapshot?.text || '').trim().length;
    const wantMediaLen = Number(snapshot?.media?.items?.length || 0);
    const isClearedAfterSubmit = (curText, curMedia) => {
      if (wantLen > 0) return curText === '';
      if (wantMediaLen > 0) return !curMedia.readError && curMedia.items.length === 0;
      return false;
    };
    // Check immediately if synchronous submit() already cleared composer or turned conversation busy.
    const immediateComp = findMainComposer();
    const immediateCid = immediateComp ? findReactHandles(immediateComp.editor).cascadeId : currentRouteCascadeId();
    const immediateCleared = immediateCid === cascadeId &&
      immediateComp?.editor === editor &&
      (wantLen > 0 || wantMediaLen > 0) &&
      isClearedAfterSubmit(
        readComposerText(immediateComp.editor).trim(),
        captureAttachments(findReactHandles(immediateComp.editor).box),
      );

    try {
      if (submitRejected) return { confirmed: false, via: 'submit-rejected' };
      if (immediateCleared) {
        // Yield a microtask so any already-settled promise state surfaces.
        if (!submitSettled) await sleep(0);
        if (submitRejected) return { confirmed: false, via: 'submit-rejected' };
        if (submitSettled) return { confirmed: true, via: 'composer-cleared' };
      }

      const deadline = now() + timeoutMs;
      while (!disposed && now() < deadline) {
        await sleep(100);
        if (submitRejected) {
          return { confirmed: false, via: 'submit-rejected' };
        }
        if (!submitSettled) continue;
        const curComp = findMainComposer();
        const curHandles = curComp ? findReactHandles(curComp.editor) : { box: null, cascadeId: currentRouteCascadeId() };
        const curCid = curHandles.cascadeId;
        if (queryConversationBusy(curCid === cascadeId ? curComp?.card : null, cascadeId) === 'busy') {
          return { confirmed: true, via: 'busy' };
        }
        if (!sawManualUserEdit && curCid === cascadeId && curComp?.editor === editor) {
          const curText = readComposerText(curComp.editor).trim();
          const curMedia = captureAttachments(curHandles.box);
          if (isClearedAfterSubmit(curText, curMedia)) {
            return { confirmed: true, via: 'composer-cleared' };
          }
        }
      }
      return { confirmed: false, via: submitRejected ? 'submit-rejected' : 'timeout' };
    } finally {
      editor?.removeEventListener?.('input', markUserEdit, true);
      editor?.removeEventListener?.('keydown', markUserEdit, true);
    }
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

  function purgeAllBackups() {
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith(DRAFT_KEY_PREFIX)) {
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

  function mountBanner(card, { testId, tone = 'info', text, buttons = [], cascadeId = '', jobId = '', stacked = false, extraEl = null }) {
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
    if (cascadeId) el.setAttribute('data-cascade-id', cascadeId);
    else el.removeAttribute('data-cascade-id');
    if (jobId) el.setAttribute('data-job-id', jobId);
    else el.removeAttribute('data-job-id');
    if (stacked) el.setAttribute('data-stacked', 'true');
    else el.removeAttribute('data-stacked');

    while (el.firstChild) el.removeChild(el.firstChild);

    const msg = document.createElement('span');
    msg.className = 'ptmod-auto-compact-msg';
    msg.textContent = text;

    let act = null;
    if (buttons.length) {
      act = document.createElement('span');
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
    }

    if (stacked) {
      const topRow = document.createElement('div');
      topRow.className = 'ptmod-auto-compact-row';
      topRow.appendChild(msg);
      if (act) topRow.appendChild(act);
      el.appendChild(topRow);
      if (extraEl) el.appendChild(extraEl);
    } else {
      el.appendChild(msg);
      if (act) el.appendChild(act);
      if (extraEl) el.appendChild(extraEl);
    }
    return el;
  }

  function showToast(text, { tone = 'info', durationMs = 4500, card = null, buttons = [], cascadeId = '' } = {}) {
    if (disposed) return;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    mountBanner(card, { testId: 'ptmod-auto-compact-toast', tone, text, buttons, cascadeId });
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
        const res = safeRestoreSnapshot(comp, h, job.cascadeId, job.snapshot, {
          jobId: job.id,
          clearOnSuccess: true,
          expectedCompactFocus: job.effectiveFocus || '',
        });
        if (res.ok) {
          document.querySelector('[data-testid="ptmod-auto-compact-backup"][data-cascade-id="' + job.cascadeId + '"]')?.remove();
          showToast('已恢复原消息到原会话输入框', { tone: 'ok', card: comp.card, durationMs: 3500 });
        } else if (res.reason === 'composer-has-new-content') {
          showToast('当前输入框已有新内容或新附件，请先清空后再点恢复', {
            tone: 'warn',
            card: comp.card,
            durationMs: 5000,
            buttons: [makeScopedRestoreButton(job, label)],
          });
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
      cascadeId: job.cascadeId,
      jobId: job.id,
      buttons: job.hasDraft ? [{
        testId: 'ptmod-auto-compact-cancel',
        label: job.willResend ? '取消自动续发' : '取消',
        onClick() { job.cancelled = true; }
      }] : []
    });
  }

  function dismissConfirmBanner(cascadeId = '') {
    if (cascadeId) {
      for (const el of document.querySelectorAll('[data-testid="ptmod-auto-compact-confirm"]')) {
        const owner = el.getAttribute('data-cascade-id') || '';
        if (!owner || owner === cascadeId) el.remove();
      }
      confirmStates.delete(cascadeId);
    } else {
      document.querySelector('[data-testid="ptmod-auto-compact-confirm"]')?.remove();
      confirmStates.clear();
    }
  }

  function showConfirmBanner(ctx) {
    const { card, cascadeId, usage, snapshot } = ctx;
    confirmStates.set(cascadeId, { atMs: now(), snapshot });

    const focusRow = document.createElement('div');
    focusRow.className = 'ptmod-auto-compact-row';
    const focusLbl = document.createElement('span');
    focusLbl.className = 'ptmod-auto-compact-muted';
    focusLbl.textContent = '聚焦重点';
    const focusInput = document.createElement('input');
    focusInput.type = 'text';
    focusInput.maxLength = FOCUS_PROMPT_MAX_LEN;
    focusInput.className = 'ptmod-auto-compact-input ptmod-auto-compact-input-wide';
    focusInput.setAttribute('data-testid', 'ptmod-auto-compact-confirm-focus');
    focusInput.placeholder = '可选：发送前可临时编辑本次 /compact 保留重点';
    focusInput.value = resolveEffectiveFocusPrompt(CFG);
    focusRow.append(focusLbl, focusInput);

    mountBanner(card, {
      testId: 'ptmod-auto-compact-confirm',
      tone: 'warn',
      cascadeId,
      stacked: true,
      extraEl: focusRow,
      text: '当前上下文 ' + formatUsageText(usage) + '（已达阈值），发送前是否先执行 /compact？',
      buttons: [
        {
          testId: 'ptmod-auto-compact-confirm-compact-send',
          label: '压缩后发送',
          primary: true,
          onClick() {
            const liveFocus = sanitizeFocusPrompt(focusInput.value);
            dismissConfirmBanner(cascadeId);
            const cur = findMainComposer();
            if (!cur) return;
            const h = findReactHandles(cur.editor);
            if (h.cascadeId !== cascadeId) return;
            if (jobsByCascade.has(cascadeId) || queryConversationBusy(cur.card, cascadeId) === 'busy') return;
            const liveMedia = captureAttachments(h.box);
            if (liveMedia.readError) {
              showToast('无法读取当前附件状态，已中止压缩以防误发或丢失附件', { tone: 'error', card: cur.card, durationMs: 6000 });
              return;
            }
            const liveSnap = captureSnapshot(cur.editor, h.box);
            void runAutoCompactJob({
              card: cur.card,
              editor: cur.editor,
              box: h.box,
              cascadeId,
              usage: readContextUsage(cur.card, cascadeId),
              snapshot: liveSnap,
              resendRequested: true,
              explicitResend: true,
              focusPromptOverride: liveFocus,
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
            const rec = pendingRestoresByCascade.get(cascadeId);
            const matchedRec = (rec && rec.autoBackfilled === true && verifySnapshotInComposer(cur.editor, h.box, rec.snapshot)) ? rec : null;
            const res = triggerNativeSubmit(cur.card, cur.editor, h.box, cascadeId);
            if (res?.invoked && matchedRec) {
              clearManualSubmitTracking(matchedRec);
              if (res.promise) {
                const pendingToken = nextManualSubmitToken++;
                matchedRec.manualSubmitPendingToken = pendingToken;
                res.promise.then(
                  () => {
                    if (
                      disposed ||
                      pendingRestoresByCascade.get(cascadeId) !== matchedRec ||
                      matchedRec.manualSubmitPendingToken !== pendingToken
                    ) {
                      return;
                    }
                    matchedRec.manualSubmitPendingToken = 0;
                    matchedRec.manualSubmitSeenAt = now();
                    syncBadgeAndBackup();
                  },
                  () => {
                    if (matchedRec.manualSubmitPendingToken === pendingToken) {
                      clearManualSubmitTracking(matchedRec);
                    }
                  },
                );
              } else {
                matchedRec.manualSubmitSeenAt = now();
              }
            } else {
              clearManualSubmitTracking(rec);
            }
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
    const { cascadeId, resendRequested = true, explicitResend = false, focusPromptOverride = undefined } = initial;
    if (!cascadeId || jobsByCascade.has(cascadeId)) return;

    syncNavigationState(cascadeId);
    const startNavGen = navGeneration;
    const jobCfg = normalizeConfig(CFG);
    const effectiveFocus = resolveEffectiveFocusPrompt(jobCfg, focusPromptOverride);
    const hasDraft = typeof initial.hasDraftOverride === 'boolean'
      ? initial.hasDraftOverride
      : Boolean(String(initial.snapshot?.text || '').trim() || initial.snapshot?.media?.items?.length);
    const willResend = Boolean(hasDraft && (explicitResend || (resendRequested && jobCfg.autoResend)));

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
      explicitResend,
      willResend,
      effectiveFocus,
      resendDispatched: false,
      cancelled: false,
      leftConversation: false,
      phase: 'init',
    };
    jobsByCascade.set(cascadeId, job);
    const convState = getConvState(cascadeId);
    convState.lastAttemptAt = now();

    const markRecovery = (reason, { autoBackfilled = false } = {}) => {
      if (!hasDraft) return;
      pendingRestoresByCascade.set(cascadeId, {
        jobId: job.id,
        cascadeId,
        snapshot: job.snapshot,
        reason,
        savedAt: now(),
        autoBackfilled: Boolean(autoBackfilled),
        manualSubmitSeenAt: 0,
        manualSubmitPendingToken: 0,
      });
    };

    const clearRecoveryAndBackup = () => {
      const rec = pendingRestoresByCascade.get(cascadeId);
      if (rec && rec.jobId === job.id) pendingRestoresByCascade.delete(cascadeId);
      clearDraftBackup(cascadeId, job.id);
    };

    if (hasDraft) {
      saveDraftBackup(cascadeId, job.id, job.snapshot.text);
    }
    document.querySelector('[data-testid="ptmod-auto-compact-badge"]')?.remove();

    try {
      // Fail-closed if attachment reader failed at capture time.
      if (job.snapshot.media?.readError) {
        clearRecoveryAndBackup();
        showToast('无法可靠读取当前附件状态，已中止自动 /compact 并保留原消息', { tone: 'error', card: job.card, durationMs: 6000 });
        return;
      }

      // Verify and clear attachments safely before sending /compact.
      if (job.snapshot.media?.items?.length) {
        if (typeof job.box?.setMediaAttachments !== 'function') {
          clearRecoveryAndBackup();
          showToast('当前输入框不支持临时分离附件，已中止自动压缩以防误发图片', { tone: 'error', card: job.card, durationMs: 6000 });
          return;
        }
        try {
          job.box.setMediaAttachments([]);
        } catch {
          clearRecoveryAndBackup();
          showToast('清空临时附件失败，已保留原消息', { tone: 'error', card: job.card, durationMs: 6000 });
          return;
        }
        const clearedCheck = captureAttachments(job.box);
        if (clearedCheck.readError || clearedCheck.items.length > 0) {
          const curHandles = findReactHandles(job.editor);
          const rr = safeRestoreSnapshot({ card: job.card, editor: job.editor }, curHandles, cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: true, expectedCompactFocus: job.effectiveFocus || '' });
          if (!rr.ok) markRecovery('detach-abort');
          showToast('未能确认临时附件已清空，已中止自动 /compact 并保留原草稿', { tone: 'error', card: job.card, durationMs: 6000 });
          return;
        }
      }

      updateJobBanner(
        job,
        hasDraft
          ? (willResend
            ? '上下文已达 ' + formatUsageText(job.beforeUsage) + '，正在执行 /compact，完成后将自动发送你的消息…'
            : '正在执行 /compact，完成后将把原草稿放回输入框…')
          : '正在手动执行原生 /compact…',
        'warn'
      );

      job.phase = 'inserting-compact';
      const ins = await insertNativeCompactCommand(job.card, job.editor, effectiveFocus);
      const requireSystemPayload = ins.method === 'lexical-context-scope-mention' || ins.method === 'lexical-beautiful-mention';
      if (!ins.ok || !hasVerifiedCompactMention(job.editor, { expectedFocus: effectiveFocus, requireSystemPayload })) {
        if (ins.userEdited) {
          if (hasDraft) {
            markRecovery('insert-user-edited', { autoBackfilled: false });
          } else {
            clearRecoveryAndBackup();
          }
          showToast('检测到输入变化，已中止 /compact 插入并保留当前内容', {
            tone: 'info',
            card: job.card,
            durationMs: 7000,
            buttons: hasDraft && pendingRestoresByCascade.get(cascadeId)?.jobId === job.id ? [makeScopedRestoreButton(job)] : [],
          });
          return;
        }
        if (hasDraft) {
          const rr = safeRestoreSnapshot({ card: job.card, editor: job.editor }, findReactHandles(job.editor), cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: true, expectedCompactFocus: job.effectiveFocus || '' });
          if (!rr.ok) markRecovery('insert-failed');
        } else {
          setComposerLines(job.editor, '');
          clearRecoveryAndBackup();
        }
        showToast('未能构造原生 /compact 指令节点，已还原草稿（绝不会当普通文本发出）', {
          tone: 'error',
          card: job.card,
          durationMs: 7000,
        });
        return;
      }

      await sleep(80);

      // Reacquire live composer and synchronously verify everything right before invoking submit().
      const liveComp = findMainComposer();
      const liveHandles = liveComp ? findReactHandles(liveComp.editor) : { box: null, cascadeId: currentRouteCascadeId() };
      syncNavigationState(liveHandles.cascadeId);
      if (navGeneration !== startNavGen || (liveHandles.cascadeId && liveHandles.cascadeId !== job.cascadeId)) {
        job.leftConversation = true;
      }
      const liveMedia = captureAttachments(liveHandles.box);
      const liveReadyForCompactSubmit = !disposed &&
        !job.cancelled &&
        !job.leftConversation &&
        navGeneration === startNavGen &&
        Boolean(liveComp) &&
        liveHandles.cascadeId === job.cascadeId &&
        liveComp.editor === job.editor &&
        queryConversationBusy(liveComp.card, job.cascadeId) !== 'busy' &&
        hasVerifiedCompactMention(liveComp.editor, { expectedFocus: effectiveFocus, requireSystemPayload }) &&
        !liveMedia.readError &&
        liveMedia.items.length === 0;

      if (!liveReadyForCompactSubmit) {
        if (hasDraft) {
          const rr = liveComp
            ? safeRestoreSnapshot(liveComp, liveHandles, cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: !job.cancelled, expectedCompactFocus: job.effectiveFocus || '' })
            : { ok: false, reason: 'no-composer' };
          if (job.cancelled || !rr.ok) {
            markRecovery(job.cancelled ? 'cancelled' : 'pre-submit-abort', { autoBackfilled: Boolean(rr.ok) });
          }
        } else if (liveComp && liveHandles.cascadeId === job.cascadeId && hasVerifiedCompactMention(liveComp.editor, { expectedFocus: effectiveFocus })) {
          setComposerLines(liveComp.editor, '');
          clearRecoveryAndBackup();
        }
        showToast(job.cancelled ? '已取消自动压缩，原消息已保护' : '提交前检测到会话或内容变化，已中止自动 /compact（原消息已保护）', {
          tone: 'info',
          card: liveComp?.card || job.card,
          durationMs: 7000,
          buttons: hasDraft && pendingRestoresByCascade.get(cascadeId)?.jobId === job.id ? [makeScopedRestoreButton(job)] : [],
        });
        return;
      }

      const compactSubmit = triggerNativeSubmit(liveComp.card, liveComp.editor, liveHandles.box, job.cascadeId);
      if (!compactSubmit.invoked) {
        if (hasDraft) {
          const rr = safeRestoreSnapshot(liveComp, liveHandles, cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: true, expectedCompactFocus: job.effectiveFocus || '' });
          if (!rr.ok) markRecovery('compact-submit-failed');
        }
        showToast('未能触发宿主发送 /compact，原消息已保留', {
          tone: 'error',
          card: liveComp.card,
          durationMs: 7000,
          buttons: hasDraft && pendingRestoresByCascade.get(cascadeId)?.jobId === job.id ? [makeScopedRestoreButton(job)] : [],
        });
        return;
      }

      // Phase 1: wait for /compact submission confirmation (either busy state OR sustained composer clear)
      job.phase = 'waiting-start';
      const startDeadline = now() + jobCfg.submitStartTimeoutMs;
      const sustainedClearMs = Math.min(1600, Math.max(500, Math.floor(jobCfg.submitStartTimeoutMs * 0.75)));
      let sawBusy = false;
      let clearedAtMs = 0;
      let confirmedStart = false;

      while (!disposed && !job.cancelled && now() < startDeadline) {
        await sleep(160);
        const curComp = findMainComposer();
        const curCid = curComp ? findReactHandles(curComp.editor).cascadeId : currentRouteCascadeId();
        syncNavigationState(curCid);
        if (navGeneration !== startNavGen || (curCid && curCid !== job.cascadeId)) {
          job.leftConversation = true;
        }
        const busyState = queryConversationBusy(curCid === job.cascadeId ? curComp?.card : null, job.cascadeId);
        if (busyState === 'busy') {
          sawBusy = true;
          confirmedStart = true;
          break;
        }
        if (curCid === job.cascadeId && curComp) {
          const curTxt = readComposerText(curComp.editor).trim();
          if (!curTxt && !hasVerifiedCompactMention(curComp.editor, { expectedFocus: '' })) {
            if (!clearedAtMs) clearedAtMs = now();
            if (now() - clearedAtMs >= sustainedClearMs) {
              confirmedStart = true;
              break;
            }
          } else {
            clearedAtMs = 0;
          }
        }
      }

      if (!confirmedStart && !job.cancelled && !disposed) {
        const curComp = findMainComposer();
        const curHandles = curComp ? findReactHandles(curComp.editor) : { box: null, cascadeId: currentRouteCascadeId() };
        if (hasDraft) {
          const rr = curComp
            ? safeRestoreSnapshot(curComp, curHandles, cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: false, expectedCompactFocus: job.effectiveFocus || '' })
            : { ok: false };
          markRecovery('start-timeout', { autoBackfilled: Boolean(rr.ok) });
        }
        showToast('自动 /compact 未能启动，原消息已保留', {
          tone: 'error',
          durationMs: 7000,
          card: curComp?.card,
          buttons: hasDraft && pendingRestoresByCascade.get(cascadeId)?.jobId === job.id ? [makeScopedRestoreButton(job)] : [],
        });
        return;
      }

      // Phase 2: track original cascadeId until continuous idle settle (prevent early settle when busy signal is missing)
      job.phase = 'waiting-idle';
      const phase2StartAt = now();
      const compactDeadline = phase2StartAt + jobCfg.compactionTimeoutMs;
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
        syncNavigationState(curCid);
        if (navGeneration !== startNavGen || (curCid && curCid !== job.cascadeId)) {
          job.leftConversation = true;
        }
        const busyState = queryConversationBusy(curCid === job.cascadeId ? curComp?.card : null, job.cascadeId);
        if (busyState === 'busy') {
          sawBusy = true;
          idleSince = 0;
        } else if (busyState === 'idle') {
          if (!idleSince) idleSince = now();
          if (now() - idleSince >= jobCfg.idleSettleMs) {
            if (sawBusy || (now() - phase2StartAt >= 4500)) break;
            if (curCid === job.cascadeId && curComp) {
              const curUsage = readContextUsage(curComp.card, job.cascadeId);
              const pctDrop = (Number.isFinite(job.beforeUsage?.usedPercent) && Number.isFinite(curUsage?.usedPercent))
                ? (job.beforeUsage.usedPercent - curUsage.usedPercent)
                : null;
              const tokDrop = (Number.isFinite(job.beforeUsage?.usedTokens) && Number.isFinite(curUsage?.usedTokens))
                ? (job.beforeUsage.usedTokens - curUsage.usedTokens)
                : null;
              if ((pctDrop !== null && pctDrop >= jobCfg.minGainPercent) || (tokDrop !== null && tokDrop >= jobCfg.minGainTokens)) {
                break;
              }
            }
          }
        } else {
          idleSince = 0;
        }
      }

      if (disposed) {
        markRecovery('disposed');
        return;
      }

      if (timedOut) {
        markRecovery('compaction-timeout');
        showToast('自动 /compact 等待超时（已保护草稿），切回原会话空输入框时将自动回填。', {
          tone: 'error',
          durationMs: 12000,
          buttons: hasDraft ? [makeScopedRestoreButton(job)] : [],
        });
        return;
      }

      // Phase 3: wait briefly for post-compact metrics to settle
      job.phase = 'waiting-metrics';
      const metricDeadline = now() + jobCfg.postIdleMetricWaitMs;
      let afterUsage = null;
      let evalRes = { status: 'uncertain', reason: 'pending' };

      while (!disposed && !job.cancelled) {
        const curComp = findMainComposer();
        const curCid = curComp ? findReactHandles(curComp.editor).cascadeId : currentRouteCascadeId();
        syncNavigationState(curCid);
        if (navGeneration !== startNavGen || (curCid && curCid !== job.cascadeId)) {
          job.leftConversation = true;
        }
        if (curCid === job.cascadeId && curComp) {
          afterUsage = readContextUsage(curComp.card, job.cascadeId);
          evalRes = evaluateCompactionResult(job.beforeUsage, afterUsage, jobCfg, sawBusy);
          if (evalRes.status === 'dropped') break;
        }
        if (now() >= metricDeadline) break;
        await sleep(250);
      }

      const curComp = findMainComposer();
      const curHandles = curComp ? findReactHandles(curComp.editor) : { box: null, cascadeId: currentRouteCascadeId() };
      syncNavigationState(curHandles.cascadeId);
      if (navGeneration !== startNavGen) job.leftConversation = true;
      const onSameConv = curHandles.cascadeId === job.cascadeId;

      if (job.cancelled) {
        if (hasDraft) {
          const rr = onSameConv && curComp
            ? safeRestoreSnapshot(curComp, curHandles, cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: false, expectedCompactFocus: job.effectiveFocus || '' })
            : { ok: false };
          markRecovery('cancelled', { autoBackfilled: Boolean(rr.ok) });
          if (rr.ok) {
            showToast('已取消自动续发，原消息已恢复到输入框（已保留恢复条防丢）', { tone: 'info', card: curComp.card });
          } else {
            showToast('已取消自动续发，切回或清空原会话输入框后将自动回填原草稿', {
              tone: 'info',
              durationMs: 10000,
              card: curComp?.card,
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
        markRecovery('navigated-away');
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
        markRecovery('composer-conflict');
        showToast('检测到输入框已有新内容或新附件，已保护未覆盖，可点右侧按钮恢复原草稿', {
          tone: 'warn',
          durationMs: 12000,
          card: curComp.card,
          buttons: [makeScopedRestoreButton(job)],
        });
        return;
      }

      // Evaluate result & apply Mode A/B resend or clean restore.
      if (evalRes.status === 'dropped') {
        convState.circuitOpen = false;
        convState.compactionsCount += 1;
        convState.lastCompaction = { before: evalRes.beforeText, after: evalRes.afterText, atMs: now() };

        const restored = safeRestoreSnapshot(curComp, curHandles, cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: false, expectedCompactFocus: job.effectiveFocus || '' });
        if (!restored.ok) {
          markRecovery('restore-failed');
          showToast('原消息恢复异常（' + restored.reason + '），未自动发出，请手动核对', {
            tone: 'error',
            durationMs: 10000,
            card: curComp.card,
            buttons: [makeScopedRestoreButton(job, '重试恢复')],
          });
          return;
        }

        const allowResendNow = CFG.mode !== 'off' && Boolean(job.explicitResend || (job.resendRequested && CFG.autoResend));
        if (!allowResendNow) {
          clearRecoveryAndBackup();
          showToast(
            '已完成 /compact（' + evalRes.beforeText + ' → ' + evalRes.afterText + '），已放回输入框',
            { tone: 'ok', durationMs: 5000, card: curComp.card }
          );
          return;
        }

        // Wait past host 150ms input-draft-sync debounce before final verification & submit().
        await sleep(180);
        if (disposed) return;
        const postComp = findMainComposer();
        const postHandles = postComp ? findReactHandles(postComp.editor) : { box: null, cascadeId: currentRouteCascadeId() };
        syncNavigationState(postHandles.cascadeId);
        if (navGeneration !== startNavGen) job.leftConversation = true;
        const stillAllowed = CFG.mode !== 'off' && Boolean(job.explicitResend || (job.resendRequested && CFG.autoResend));

        if (
          disposed ||
          job.cancelled ||
          job.leftConversation ||
          !stillAllowed ||
          !postComp ||
          postHandles.cascadeId !== job.cascadeId ||
          postComp.editor !== curComp.editor ||
          queryConversationBusy(postComp.card, job.cascadeId) === 'busy' ||
          !verifySnapshotInComposer(postComp.editor, postHandles.box, job.snapshot)
        ) {
          const leftOrMismatch = !postComp || postHandles.cascadeId !== job.cascadeId || job.leftConversation;
          markRecovery(job.cancelled ? 'cancelled' : leftOrMismatch ? 'pre-resend-navigated' : 'pre-resend-aborted', {
            autoBackfilled: Boolean(!leftOrMismatch && postComp && verifySnapshotInComposer(postComp.editor, postHandles.box, job.snapshot)),
          });
          showToast('续发前状态已变化或已取消，原消息已保护（请手动发送或点恢复）', {
            tone: 'warn',
            durationMs: 8000,
            card: postComp?.card || curComp.card,
            buttons: [makeScopedRestoreButton(job)],
          });
          return;
        }

        const resendSubmit = triggerNativeSubmit(postComp.card, postComp.editor, postHandles.box, job.cascadeId);
        if (resendSubmit?.invoked) {
          job.phase = 'waiting-receipt';
          job.resendDispatched = true;
        }
        const receipt = await waitForSendReceipt(postComp.card, postComp.editor, job.cascadeId, job.snapshot, resendSubmit, jobCfg.sendReceiptTimeoutMs);
        if (disposed) return;
        if (receipt.confirmed) {
          clearRecoveryAndBackup();
          const multiNote = convState.compactionsCount >= 2 ? '（已连续压缩 ' + convState.compactionsCount + ' 次，建议适时新开会话）' : '';
          showToast(
            '已完成自动 /compact（' + evalRes.beforeText + ' → ' + evalRes.afterText + '）并自动发出原消息' + multiNote,
            { tone: 'ok', durationMs: 5000, card: postComp.card }
          );
        } else {
          markRecovery('receipt-unconfirmed', { autoBackfilled: true });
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
      const fallbackRestore = safeRestoreSnapshot(curComp, curHandles, cascadeId, job.snapshot, { jobId: job.id, clearOnSuccess: false, expectedCompactFocus: job.effectiveFocus || '' });
      markRecovery(fallbackRestore.ok ? 'fallback-restored' : 'fallback-restore-failed', { autoBackfilled: Boolean(fallbackRestore.ok) });

      const reasonLabel = evalRes.status === 'uncertain'
        ? '无法确认压缩结果（' + formatUsageText(afterUsage) + ' / ' + evalRes.reason + '）'
        : evalRes.status === 'low-gain'
          ? '压缩收益过低（' + evalRes.beforeText + ' → ' + evalRes.afterText + '），已熔断防死循环'
          : '压缩后仍高于阈值（' + evalRes.beforeText + ' → ' + evalRes.afterText + '），已熔断防死循环';

      showToast(reasonLabel + '，原消息已保护，请手动确认发送或新开会话', {
        tone: 'warn',
        durationMs: 9000,
        card: curComp.card,
        buttons: fallbackRestore.ok ? [] : [makeScopedRestoreButton(job)],
      });
    } finally {
      for (const el of document.querySelectorAll('[data-testid="ptmod-auto-compact-status"]')) {
        if ((el.getAttribute('data-job-id') || '') === job.id) el.remove();
      }
      if (jobsByCascade.get(cascadeId) === job) {
        jobsByCascade.delete(cascadeId);
      }
      syncBadgeAndBackup();
    }
  }

  function isSubmitKeyEvent(e, editor, card) {
    if (e.key !== 'Enter') return false;
    if (e.shiftKey || e.altKey) return false;
    if (e.isComposing || e.keyCode === 229) return false;
    const hasMod = Boolean(e.ctrlKey) !== Boolean(e.metaKey);
    const plainEnter = !e.ctrlKey && !e.metaKey;
    const modRequired = requiresModEnter(editor, card);
    return hasMod || (!modRequired && plainEnter);
  }

  function markMatchingManualRecoverySubmit(cascadeId, editor, box) {
    const rec = pendingRestoresByCascade.get(cascadeId);
    if (!rec) return;
    if (rec.autoBackfilled === true && verifySnapshotInComposer(editor, box, rec.snapshot)) {
      rec.manualSubmitPendingToken = 0;
      rec.manualSubmitSeenAt = now();
    } else {
      clearManualSubmitTracking(rec);
    }
  }

  function handleSubmitEvent(e, kind) {
    if (disposed) return;
    const comp = findMainComposer(e.target);
    if (!comp) return;

    if (kind === 'keydown') {
      if (!comp.editor.contains(e.target) && e.target !== comp.editor) return;
      if (!isSubmitKeyEvent(e, comp.editor, comp.card)) return;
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
    syncNavigationState(cascadeId);

    if (internalSubmitCascadeId && internalSubmitCascadeId === cascadeId) {
      return;
    }

    // Only block sends inside the conversation that currently owns a running compaction job (never when mode is off).
    if (jobsByCascade.has(cascadeId)) {
      if (CFG.mode !== 'off') {
        e.preventDefault();
        e.stopImmediatePropagation();
        e.stopPropagation();
      }
      return;
    }
    if (queryConversationBusy(comp.card, cascadeId) === 'busy') return;

    const existingRec = pendingRestoresByCascade.get(cascadeId);
    const text = readComposerText(comp.editor);
    const trimmed = text.trim();
    const mediaSnap = captureAttachments(box);
    if ((!trimmed && !mediaSnap.items.length && !mediaSnap.readError) || trimmed.startsWith('/') || /^\\[[^\\]]+\\]\\(slashCommand;/.test(trimmed)) {
      clearManualSubmitTracking(existingRec);
      return;
    }

    if (CFG.mode === 'off') {
      markMatchingManualRecoverySubmit(cascadeId, comp.editor, box);
      return;
    }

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
      markMatchingManualRecoverySubmit(cascadeId, comp.editor, box);
      return;
    }

    clearManualSubmitTracking(existingRec);

    if (mediaSnap.readError) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      showToast('无法读取当前附件状态，已中止自动压缩，请确认附件后重发', { tone: 'error', card: comp.card, durationMs: 6000 });
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    e.stopPropagation();

    const snapshot = captureSnapshot(comp.editor, box);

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
        syncBadgeAndBackup();
        return;
      }
    }
    handleSubmitEvent(e, 'keydown');
  };
  const onClick = e => handleSubmitEvent(e, 'click');
  const onComposerInput = e => {
    if (disposed || selfEditingDepth > 0 || internalSubmitCascadeId) return;
    const comp = findMainComposer(e.target);
    if (!comp || (!comp.editor.contains(e.target) && e.target !== comp.editor)) return;
    const handles = findReactHandles(comp.editor);
    const rec = handles.cascadeId ? pendingRestoresByCascade.get(handles.cascadeId) : null;
    if (!rec || (!rec.manualSubmitSeenAt && !rec.manualSubmitPendingToken)) return;
    const curText = readComposerText(comp.editor).trim();
    const curMedia = captureAttachments(handles.box);
    const isEmpty = !curText && !curMedia.readError && curMedia.items.length === 0;
    if (!isEmpty && !verifySnapshotInComposer(comp.editor, handles.box, rec.snapshot)) {
      clearManualSubmitTracking(rec);
    }
  };
  const onRouteChange = () => {
    syncNavigationState();
    syncBadgeAndBackup();
    if (routeSyncTimer) clearTimeout(routeSyncTimer);
    routeSyncTimer = setTimeout(() => {
      routeSyncTimer = null;
      if (!disposed) syncBadgeAndBackup();
    }, 120);
  };

  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('input', onComposerInput, true);
  window.addEventListener?.('popstate', onRouteChange);
  window.addEventListener?.('hashchange', onRouteChange);

  function saveConfigToSidecar(nextCfg, { silentToast = false } = {}) {
    const normalized = normalizeConfig(nextCfg);
    CFG = normalized;
    purgeExpiredBackups();
    syncBadgeAndBackup();
    try {
      if (typeof globalThis.__ptModAutoCompactBridge === 'function') {
        const requestId = 'req-' + (++bridgeReqSeq) + '-' + now();
        const timer = setTimeout(() => {
          const entry = pendingBridgeSaves.get(requestId);
          if (!entry) return;
          pendingBridgeSaves.delete(requestId);
          showToast('保存设置超时，请检查 sidecar 连接', { tone: 'warn', durationMs: 4000 });
          entry.resolve(false);
        }, 3000);
        const promise = new Promise(resolve => {
          pendingBridgeSaves.set(requestId, { resolve, timer });
        });
        globalThis.__ptModAutoCompactBridge(JSON.stringify({ type: 'saveConfig', requestId, config: normalized }));
        if (!silentToast) {
          showToast('正在保存设置…', { tone: 'info', durationMs: 1500 });
        }
        return promise;
      } else {
        showToast('当前未连接持久化通道，仅临时生效', { tone: 'warn', durationMs: 4000 });
        return Promise.resolve(false);
      }
    } catch {
      showToast('保存设置失败，请检查 sidecar 日志', { tone: 'error', durationMs: 4000 });
      return Promise.resolve(false);
    }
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
        syncBadgeAndBackup();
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
    pctInput.setAttribute('data-testid', 'ptmod-auto-compact-percent-input');
    pctInput.value = String(draft.percentThreshold);
    const tokInput = document.createElement('input');
    tokInput.type = 'number';
    tokInput.min = '10';
    tokInput.max = '2000';
    tokInput.className = 'ptmod-auto-compact-input';
    tokInput.setAttribute('data-testid', 'ptmod-auto-compact-token-input');
    tokInput.value = String(Math.round(draft.tokenThreshold / 1000));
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

    // Focus preset select + conditional custom input
    const presetRow = document.createElement('div');
    presetRow.className = 'ptmod-auto-compact-row';
    const presetLbl = document.createElement('span');
    presetLbl.textContent = '压缩聚焦模板';
    const presetSelect = document.createElement('select');
    presetSelect.className = 'ptmod-auto-compact-input';
    presetSelect.setAttribute('data-testid', 'ptmod-auto-compact-focus-preset');
    for (const [val, lbl] of [
      ['none', '不附带（默认 /compact）'],
      ['coding', '编程开发 (coding)'],
      ['research', '调研分析 (research)'],
      ['writing', '写作创作 (writing)'],
      ['custom', '自定义 (custom)'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = lbl;
      opt.selected = draft.focusPreset === val;
      presetSelect.appendChild(opt);
    }
    presetRow.append(presetLbl, presetSelect);
    panel.appendChild(presetRow);

    const presetPreview = document.createElement('div');
    presetPreview.className = 'ptmod-auto-compact-muted';
    presetPreview.setAttribute('data-testid', 'ptmod-auto-compact-focus-preview');
    panel.appendChild(presetPreview);

    const fpRow = document.createElement('div');
    fpRow.className = 'ptmod-auto-compact-row';
    fpRow.setAttribute('data-testid', 'ptmod-auto-compact-focus-prompt-row');
    const fpLbl = document.createElement('span');
    fpLbl.textContent = '自定义聚焦提示';
    const fpInput = document.createElement('input');
    fpInput.type = 'text';
    fpInput.maxLength = FOCUS_PROMPT_MAX_LEN;
    fpInput.placeholder = '最多 500 字符，例如：保留修改文件路径与约束';
    fpInput.className = 'ptmod-auto-compact-input ptmod-auto-compact-input-wide';
    fpInput.setAttribute('data-testid', 'ptmod-auto-compact-focus-prompt');
    fpInput.value = draft.focusPrompt;
    fpRow.append(fpLbl, fpInput);
    panel.appendChild(fpRow);

    const collectDraft = () => {
      const rawPct = String(pctInput.value ?? '').trim();
      const rawTok = String(tokInput.value ?? '').trim();
      return normalizeConfig({
        ...draft,
        mode: modeSelect.value,
        percentThreshold: rawPct === '' ? CFG.percentThreshold : clampInt(rawPct, CFG.percentThreshold, 10, 95),
        tokenThreshold: rawTok === '' ? CFG.tokenThreshold : clampInt(Number(rawTok) * 1000, CFG.tokenThreshold, 10_000, 2_000_000),
        focusPreset: presetSelect.value,
        focusPrompt: sanitizeFocusPrompt(fpInput.value),
      });
    };

    const syncPresetUi = () => {
      const p = presetSelect.value;
      fpRow.style.display = p === 'custom' ? '' : 'none';
      if (p === 'none') {
        presetPreview.style.display = 'none';
        presetPreview.textContent = '';
      } else if (p === 'custom') {
        presetPreview.style.display = 'none';
        presetPreview.textContent = '';
      } else {
        presetPreview.style.display = '';
        presetPreview.textContent = '模板内容：' + (FOCUS_PRESET_PROMPTS[p] || '');
      }
    };
    syncPresetUi();

    let fpSaveTimer = null;
    presetSelect.addEventListener('change', () => {
      draft.focusPreset = presetSelect.value;
      syncPresetUi();
      void saveConfigToSidecar(collectDraft(), { silentToast: true });
    });
    fpInput.addEventListener('input', () => {
      draft.focusPrompt = sanitizeFocusPrompt(fpInput.value);
      if (fpSaveTimer) clearTimeout(fpSaveTimer);
      fpSaveTimer = setTimeout(() => {
        fpSaveTimer = null;
        if (presetSelect.value === 'custom') {
          void saveConfigToSidecar(collectDraft(), { silentToast: true });
        }
      }, 300);
    });
    fpInput.addEventListener('change', () => {
      if (fpSaveTimer) {
        clearTimeout(fpSaveTimer);
        fpSaveTimer = null;
      }
      draft.focusPrompt = sanitizeFocusPrompt(fpInput.value);
      if (presetSelect.value === 'custom') {
        void saveConfigToSidecar(collectDraft(), { silentToast: true });
      }
    });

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
      syncBadgeAndBackup();
      void globalThis.__ptModAutoCompact?.triggerManualCompact?.();
    });
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ptmod-auto-compact-btn';
    saveBtn.setAttribute('data-primary', 'true');
    saveBtn.setAttribute('data-testid', 'ptmod-auto-compact-save');
    saveBtn.textContent = '保存设置';
    saveBtn.addEventListener('click', () => {
      if (fpSaveTimer) {
        clearTimeout(fpSaveTimer);
        fpSaveTimer = null;
      }
      const nextCfg = collectDraft();
      settingsOpen = false;
      panel.remove();
      void saveConfigToSidecar(nextCfg);
    });
    btns.append(manualBtn, saveBtn);
    footRow.append(info, btns);
    panel.appendChild(footRow);
  }

  function syncBadgeAndBackup() {
    if (disposed) return;
    const curNow = now();
    for (const [cid, rec] of pendingRestoresByCascade.entries()) {
      if (!rec || !rec.savedAt || (curNow - rec.savedAt) > DRAFT_TTL_MS) {
        pendingRestoresByCascade.delete(cid);
      }
    }
    purgeExpiredBackups();

    const comp = findMainComposer();
    if (!comp || !comp.card?.parentNode) return;
    const handles = findReactHandles(comp.editor);
    const cascadeId = handles.cascadeId;
    if (!cascadeId) return;
    syncNavigationState(cascadeId);

    // Auto-backfill empty composer & mount persistent recovery banner ONLY for exact active cascadeId.
    const activeJob = jobsByCascade.get(cascadeId) || null;
    let inMemRec = !activeJob ? pendingRestoresByCascade.get(cascadeId) : null;
    if (inMemRec && inMemRec.autoBackfilled && (inMemRec.manualSubmitPendingToken > 0 || inMemRec.manualSubmitSeenAt > 0)) {
      const curText = readComposerText(comp.editor).trim();
      const curMedia = captureAttachments(handles.box);
      const isEmptyComposer = !curText && !curMedia.readError && curMedia.items.length === 0;
      if (inMemRec.manualSubmitPendingToken > 0) {
        if (!isEmptyComposer && !verifySnapshotInComposer(comp.editor, handles.box, inMemRec.snapshot)) {
          clearManualSubmitTracking(inMemRec);
        }
      } else if (inMemRec.manualSubmitSeenAt > 0) {
        const submitAgeMs = curNow - inMemRec.manualSubmitSeenAt;
        const clearWindowMs = Math.max(CFG.sendReceiptTimeoutMs, 2500);
        if (isEmptyComposer && queryConversationBusy(comp.card, cascadeId) === 'busy' && submitAgeMs >= 0 && submitAgeMs <= clearWindowMs) {
          pendingRestoresByCascade.delete(cascadeId);
          clearDraftBackup(cascadeId, inMemRec.jobId);
          inMemRec = null;
        } else if (
          submitAgeMs < 0 ||
          submitAgeMs > clearWindowMs ||
          (!isEmptyComposer && !verifySnapshotInComposer(comp.editor, handles.box, inMemRec.snapshot))
        ) {
          clearManualSubmitTracking(inMemRec);
        }
      }
    }
    if (inMemRec && !inMemRec.autoBackfilled && inMemRec.reason !== 'insert-user-edited' && !confirmStates.has(cascadeId) && queryConversationBusy(comp.card, cascadeId) !== 'busy') {
      const bf = safeRestoreSnapshot(comp, handles, cascadeId, inMemRec.snapshot, { jobId: inMemRec.jobId, clearOnSuccess: false, allowLeftoverCompact: false });
      if (bf.ok) {
        inMemRec.autoBackfilled = true;
        clearManualSubmitTracking(inMemRec);
      }
    }
    const diskBackup = !activeJob && !inMemRec ? readDraftBackup(cascadeId) : null;
    const recSource = inMemRec
      ? {
          jobId: inMemRec.jobId,
          cascadeId,
          text: inMemRec.snapshot?.text || '',
          snapshot: inMemRec.snapshot,
          autoBackfilled: Boolean(inMemRec.autoBackfilled),
          reason: String(inMemRec.reason || ''),
        }
      : (diskBackup
        ? {
            jobId: diskBackup.jobId || '',
            cascadeId,
            text: diskBackup.text,
            snapshot: null,
            autoBackfilled: false,
            reason: 'disk-backup',
          }
        : null);

    const existingBackupEl = document.querySelector('[data-testid="ptmod-auto-compact-backup"]');
    if (recSource) {
      const sameOwner = existingBackupEl &&
        existingBackupEl.getAttribute('data-cascade-id') === cascadeId &&
        (existingBackupEl.getAttribute('data-job-id') || '') === recSource.jobId &&
        (existingBackupEl.getAttribute('data-backfilled') || '') === (recSource.autoBackfilled ? '1' : '0') &&
        (existingBackupEl.getAttribute('data-reason') || '') === recSource.reason;
      if (!sameOwner) {
        existingBackupEl?.remove();
        const previewTxt = String(recSource.text || '').slice(0, 32).replace(/\\s+/g, ' ');
        const bannerPrefix = recSource.reason === 'upgrade-handoff-unconfirmed'
          ? '升级前已尝试自动续发（未确认回执），如需重发可点恢复（'
          : (recSource.autoBackfilled ? '已自动回填本会话未发出的草稿（' : '发现本会话未发出的草稿备份（');
        const bannerText = bannerPrefix + (previewTxt || '[附件]') + (String(recSource.text || '').length > 32 ? '…' : '') + '）';
        mountBanner(comp.card, {
          testId: 'ptmod-auto-compact-backup',
          tone: 'info',
          cascadeId,
          jobId: recSource.jobId,
          text: bannerText,
          buttons: [
            {
              testId: 'ptmod-auto-compact-backup-restore',
              label: '恢复到输入框',
              primary: true,
              onClick() {
                const c = findMainComposer();
                if (!c) return;
                const h = findReactHandles(c.editor);
                if (h.cascadeId !== cascadeId) return;
                const snapToRestore = recSource.snapshot || { text: recSource.text, lexicalState: null, media: { supported: false, items: [], signatures: [] } };
                const rr = safeRestoreSnapshot(c, h, cascadeId, snapToRestore, { jobId: recSource.jobId, clearOnSuccess: true, allowLeftoverCompact: false });
                if (rr.ok) {
                  document.querySelector('[data-testid="ptmod-auto-compact-backup"][data-cascade-id="' + cascadeId + '"]')?.remove();
                  showToast('已恢复草稿', { tone: 'ok', card: c.card, durationMs: 3000 });
                } else {
                  showToast('未能自动覆盖输入框（' + rr.reason + '），请先清空输入框后再试', { tone: 'warn', card: c.card, durationMs: 4500 });
                }
              }
            },
            {
              testId: 'ptmod-auto-compact-backup-discard',
              label: '丢弃',
              onClick() {
                const curRec = pendingRestoresByCascade.get(cascadeId);
                if (curRec && (!recSource.jobId || curRec.jobId === recSource.jobId)) {
                  pendingRestoresByCascade.delete(cascadeId);
                }
                clearDraftBackup(cascadeId, recSource.jobId);
                document.querySelector('[data-testid="ptmod-auto-compact-backup"][data-cascade-id="' + cascadeId + '"]')?.remove();
              }
            }
          ]
        });
        const mountedBackup = document.querySelector('[data-testid="ptmod-auto-compact-backup"][data-cascade-id="' + cascadeId + '"]');
        if (mountedBackup) {
          mountedBackup.setAttribute('data-backfilled', recSource.autoBackfilled ? '1' : '0');
          mountedBackup.setAttribute('data-reason', recSource.reason);
        }
      }
    } else if (existingBackupEl) {
      existingBackupEl.remove();
    }

    if (activeJob) {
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
    const isExpandedState = CFG.mode !== 'off' && (hitThreshold || state.circuitOpen || state.userPaused || settingsOpen);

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

    badge.setAttribute('data-cascade-id', cascadeId);
    badge.setAttribute('data-armed', decision.trigger ? 'true' : 'false');

    if (CFG.mode === 'off') {
      labelEl.textContent = 'Auto Compact: 已关闭';
      pauseBtn.style.display = 'none';
      resetBtn.style.display = 'none';
    } else if (!isExpandedState) {
      const shortMode = CFG.mode === 'confirm' ? '方案B' : '方案A';
      labelEl.textContent = shortMode + ' · ' + formatUsageText(usage);
      pauseBtn.style.display = 'none';
      resetBtn.style.display = 'none';
    } else {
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
  }

  const badgeTimer = setInterval(syncBadgeAndBackup, 2000);
  syncBadgeAndBackup();

  globalThis.__ptModAutoCompact = {
    version: META.version,
    buildHash: META.buildHash,
    pluginId: PLUGIN_ID,
    get config() { return { ...CFG }; },
    onBridgeSaveResult(requestId, ok, errMsg = '') {
      const pending = pendingBridgeSaves.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingBridgeSaves.delete(requestId);
        pending.resolve(Boolean(ok));
      }
      if (ok) {
        showToast('设置已保存并生效', { tone: 'ok', durationMs: 2500 });
      } else {
        showToast('保存设置失败：' + (errMsg || '未知错误'), { tone: 'error', durationMs: 5000 });
      }
    },
    setConfig(next) {
      const nextNormalized = normalizeConfig(next);
      const changed = JSON.stringify(nextNormalized) !== JSON.stringify(CFG);
      CFG = nextNormalized;
      purgeExpiredBackups();
      syncBadgeAndBackup();
      if (settingsOpen && changed) {
        const panel = document.querySelector('[data-testid="ptmod-auto-compact-settings"]');
        const activeInside = panel && document.activeElement && panel.contains(document.activeElement);
        if (!activeInside) {
          const comp = findMainComposer();
          const cid = comp ? findReactHandles(comp.editor).cascadeId : currentRouteCascadeId();
          renderSettingsPanel(comp?.card, cid, readContextUsage(comp?.card, cid));
        }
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
      const snapshot = captureSnapshot(comp.editor, handles.box);
      const hasDraft = Boolean(snapshot.text.trim() || snapshot.media.items.length);
      await runAutoCompactJob({
        card: comp.card,
        editor: comp.editor,
        box: handles.box,
        cascadeId: handles.cascadeId,
        usage: readContextUsage(comp.card, handles.cascadeId),
        snapshot,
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
          hasContextScopeMention: Boolean(le?._nodes?.get?.('contextScopeItemMention')?.klass),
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
        activeJobsCount: jobsByCascade.size,
        pendingRestoreCount: pendingRestoresByCascade.size,
        convState: cid ? { ...getConvState(cid) } : null,
      };
    },
    dispose({ restoreDraft: shouldRestore = true, purgeBackups = false, preserveRecovery = false } = {}) {
      if (disposed) return { ok: true, alreadyDisposed: true };
      disposed = true;
      clearInterval(badgeTimer);
      if (toastTimer) clearTimeout(toastTimer);
      if (routeSyncTimer) clearTimeout(routeSyncTimer);
      for (const pending of pendingBridgeSaves.values()) {
        clearTimeout(pending.timer);
        pending.resolve(false);
      }
      pendingBridgeSaves.clear();
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('input', onComposerInput, true);
      window.removeEventListener?.('popstate', onRouteChange);
      window.removeEventListener?.('hashchange', onRouteChange);
      confirmStates.clear();
      const keepHandoff = Boolean(preserveRecovery && !purgeBackups);
      if (shouldRestore || keepHandoff) {
        const comp = shouldRestore ? findMainComposer() : null;
        const handles = comp ? findReactHandles(comp.editor) : null;
        const curCid = handles ? handles.cascadeId : currentRouteCascadeId();
        for (const job of jobsByCascade.values()) {
          job.cancelled = true;
          if (job.resendDispatched === true) {
            if (keepHandoff && job.hasDraft) {
              pendingRestoresByCascade.set(job.cascadeId, {
                jobId: job.id,
                cascadeId: job.cascadeId,
                snapshot: job.snapshot,
                reason: 'upgrade-handoff-unconfirmed',
                savedAt: now(),
                autoBackfilled: true,
                manualSubmitSeenAt: 0,
                manualSubmitPendingToken: 0,
              });
            }
            continue;
          }
          let restoredInline = false;
          if (shouldRestore && job.hasDraft && comp && handles && curCid === job.cascadeId) {
            const rr = safeRestoreSnapshot(comp, handles, job.cascadeId, job.snapshot, {
              jobId: job.id,
              clearOnSuccess: false,
              expectedCompactFocus: job.effectiveFocus || '',
            });
            restoredInline = Boolean(rr.ok);
          }
          if (keepHandoff && job.hasDraft && !restoredInline) {
            pendingRestoresByCascade.set(job.cascadeId, {
              jobId: job.id,
              cascadeId: job.cascadeId,
              snapshot: job.snapshot,
              reason: 'upgrade-handoff',
              savedAt: now(),
              autoBackfilled: false,
              manualSubmitSeenAt: 0,
              manualSubmitPendingToken: 0,
            });
          }
        }
      }
      if (keepHandoff) {
        globalThis.__ptModAutoCompactHandoff = {
          entries: [...pendingRestoresByCascade.entries()],
          atMs: now(),
        };
      } else {
        try { delete globalThis.__ptModAutoCompactHandoff; } catch { globalThis.__ptModAutoCompactHandoff = undefined; }
      }
      jobsByCascade.clear();
      pendingRestoresByCascade.clear();
      if (purgeBackups) {
        purgeAllBackups();
      }
      removeAllUi(false);
      try { delete globalThis.__ptModAutoCompact; } catch { globalThis.__ptModAutoCompact = undefined; }
      return { ok: true, purgeBackups: Boolean(purgeBackups) };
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
    ${SHARED_DOM_USAGE_HELPERS}
    const { usedPercent, usedTokens, maxTokens, compactedPending, source } = readDomContextUsage(document, card, cascadeId);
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
        hasContextScopeMention: Boolean(le?._nodes?.get?.('contextScopeItemMention')?.klass),
        usageSource: source,
        canSubmit: hasBox,
      },
      usage: { usedPercent, usedTokens, maxTokens, compactedPending, source }
    };
  })()`;
}

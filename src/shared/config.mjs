import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DEFAULT_CONFIG,
  FOCUS_PRESET_PROMPTS,
  FOCUS_PROMPT_MAX_LEN,
  PLUGIN_ID,
  VALID_FOCUS_PRESETS,
  VALID_MODES,
  VALID_TRANSPORT_MODES,
} from './constants.mjs';
import { clampInt, fileStatesEqual, formatUsageText, snapshotFileState, writeFileAtomic } from './util.mjs';

export function sanitizeFocusPrompt(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, FOCUS_PROMPT_MAX_LEN);
}

function sanitizeSafeText(raw, maxLen = 2000, allowNewlines = false) {
  if (typeof raw !== 'string') return '';
  const cleaned = allowNewlines
    ? raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim()
    : raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return cleaned.slice(0, maxLen);
}

function normalizeNotifications(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const def = DEFAULT_CONFIG.notifications;
  const pickBool = (k) => (typeof src[k] === 'boolean' ? src[k] : def[k]);
  return {
    enabled: pickBool('enabled'),
    onRehydrate: pickBool('onRehydrate'),
    onMultiCompaction: pickBool('onMultiCompaction'),
    onWatermark: pickBool('onWatermark'),
  };
}

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let mode = DEFAULT_CONFIG.mode;
  if (src.mode !== undefined) {
    const normalizedMode = typeof src.mode === 'string' ? src.mode.trim().toLowerCase() : '';
    mode = VALID_MODES.includes(normalizedMode) ? normalizedMode : 'off';
  } else if (src.enabled === false) {
    mode = 'off';
  }

  let transportMode = DEFAULT_CONFIG.transportMode;
  if (src.transportMode !== undefined) {
    const normalizedTransport = typeof src.transportMode === 'string'
      ? src.transportMode.trim().toLowerCase()
      : '';
    transportMode = VALID_TRANSPORT_MODES.includes(normalizedTransport)
      ? normalizedTransport
      : DEFAULT_CONFIG.transportMode;
  }

  const focusPrompt = sanitizeFocusPrompt(src.focusPrompt);
  let focusPreset = DEFAULT_CONFIG.focusPreset;
  if (src.focusPreset !== undefined) {
    const normalizedPreset = typeof src.focusPreset === 'string'
      ? src.focusPreset.trim().toLowerCase()
      : '';
    focusPreset = VALID_FOCUS_PRESETS.includes(normalizedPreset) ? normalizedPreset : 'none';
  } else if (focusPrompt) {
    focusPreset = 'custom';
  }

  const pickBool = (val, fallback) => (val === undefined ? fallback : (typeof val === 'boolean' ? val : false));

  return {
    schemaVersion: 2,
    mode,
    transportMode,
    percentThreshold: clampInt(src.percentThreshold, DEFAULT_CONFIG.percentThreshold, 10, 95),
    tokenThreshold: clampInt(src.tokenThreshold, DEFAULT_CONFIG.tokenThreshold, 10_000, 2_000_000),
    hysteresisDropPct: clampInt(
      src.hysteresisDropPct ?? src.hysteresisPercent,
      DEFAULT_CONFIG.hysteresisDropPct,
      1,
      25,
    ),
    minGainPercent: clampInt(src.minGainPercent, DEFAULT_CONFIG.minGainPercent, 1, 50),
    minGainTokens: clampInt(src.minGainTokens, DEFAULT_CONFIG.minGainTokens, 1_000, 200_000),
    idleGraceMs: clampInt(src.idleGraceMs, DEFAULT_CONFIG.idleGraceMs, 1_000, 120_000),
    idleRecentWindowMs: clampInt(src.idleRecentWindowMs, DEFAULT_CONFIG.idleRecentWindowMs, 60_000, 86_400_000),
    maxAutoCompactions: (src.maxAutoCompactions === null || typeof src.maxAutoCompactions === 'boolean' || (typeof src.maxAutoCompactions === 'string' && !src.maxAutoCompactions.trim()))
      ? DEFAULT_CONFIG.maxAutoCompactions
      : clampInt(src.maxAutoCompactions, DEFAULT_CONFIG.maxAutoCompactions, 0, 10),
    autoResend: pickBool(src.autoResend, DEFAULT_CONFIG.autoResend),
    cooldownMs: clampInt(src.cooldownMs, DEFAULT_CONFIG.cooldownMs, 5_000, 3_600_000),
    submitStartTimeoutMs: clampInt(src.submitStartTimeoutMs, DEFAULT_CONFIG.submitStartTimeoutMs, 1_500, 30_000),
    compactionTimeoutMs: clampInt(src.compactionTimeoutMs, DEFAULT_CONFIG.compactionTimeoutMs, 15_000, 600_000),
    idleSettleMs: clampInt(src.idleSettleMs, DEFAULT_CONFIG.idleSettleMs, 300, 10_000),
    postIdleMetricWaitMs: clampInt(src.postIdleMetricWaitMs, DEFAULT_CONFIG.postIdleMetricWaitMs, 500, 30_000),
    sendReceiptTimeoutMs: clampInt(src.sendReceiptTimeoutMs, DEFAULT_CONFIG.sendReceiptTimeoutMs, 500, 30_000),
    outboxTtlMs: clampInt(src.outboxTtlMs, DEFAULT_CONFIG.outboxTtlMs, 30_000, 3_600_000),
    persistOutboxWal: pickBool(
      src.persistOutboxWal !== undefined ? src.persistOutboxWal : src.persistDraftBackup,
      DEFAULT_CONFIG.persistOutboxWal,
    ),
    focusPreset,
    focusPrompt,
    rehydrateEnabled: pickBool(src.rehydrateEnabled, DEFAULT_CONFIG.rehydrateEnabled),
    notifications: normalizeNotifications(src.notifications),
    reanchorNote: sanitizeSafeText(src.reanchorNote, 2000, true),
    reanchorFile: sanitizeSafeText(src.reanchorFile, 512, false),
  };
}

export function resolveAppDataDir({ home = homedir(), env = process.env } = {}) {
  const appData = typeof env.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()
    ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
    : join(home, '.gemini', 'antigravity');
  return appData;
}

export function isForeignPluginDataDir(rawPath, expectedPluginId = PLUGIN_ID) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return false;
  const segments = trimmed.split(/[\\/]+/).filter(seg => seg && seg !== '.');
  if (segments.length < 2) return false;
  const parent = segments[segments.length - 2].toLowerCase();
  const leaf = segments[segments.length - 1].toLowerCase();
  return parent === 'plugin_data' && leaf !== String(expectedPluginId).toLowerCase();
}

export function resolveDataDir({ home = homedir(), env = process.env } = {}) {
  const explicit = typeof env?.PLUGIN_DATA === 'string' ? env.PLUGIN_DATA.trim() : '';
  if (explicit && !isForeignPluginDataDir(explicit, PLUGIN_ID)) {
    return explicit;
  }
  return join(resolveAppDataDir({ home, env }), 'plugin_data', PLUGIN_ID);
}

function resolveConfigPath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return join(resolveDataDir(), 'config.json');
  }
  if (targetPath.endsWith('.json')) return targetPath;
  try {
    if (existsSync(targetPath) && statSync(targetPath).isFile()) return targetPath;
  } catch {}
  return join(targetPath, 'config.json');
}

export function loadConfigSafe(targetPath = resolveDataDir(), lastGoodConfig = null) {
  const configPath = resolveConfigPath(targetPath);
  if (!existsSync(configPath)) {
    return { ok: true, missing: true, config: normalizeConfig(DEFAULT_CONFIG), error: '', fileState: { exists: false } };
  }
  const fileState = snapshotFileState(configPath);
  try {
    if (!fileState) {
      throw Object.assign(new Error('CONFIG_SNAPSHOT_ERROR'), { code: 'CONFIG_SNAPSHOT_ERROR' });
    }
    if (!fileState.exists) {
      return { ok: true, missing: true, config: normalizeConfig(DEFAULT_CONFIG), error: '', fileState };
    }
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('INVALID_CONFIG_ROOT'), { code: 'INVALID_CONFIG_ROOT' });
    }
    if (parsed.mode !== undefined) {
      const m = typeof parsed.mode === 'string' ? parsed.mode.trim().toLowerCase() : '';
      if (!VALID_MODES.includes(m)) {
        throw Object.assign(new Error('INVALID_CONFIG_MODE'), { code: 'INVALID_CONFIG_MODE' });
      }
    }
    if (parsed.transportMode !== undefined) {
      const t = typeof parsed.transportMode === 'string' ? parsed.transportMode.trim().toLowerCase() : '';
      if (!VALID_TRANSPORT_MODES.includes(t)) {
        throw Object.assign(new Error('INVALID_CONFIG_TRANSPORT_MODE'), { code: 'INVALID_CONFIG_TRANSPORT_MODE' });
      }
    }
    if (parsed.autoResend !== undefined && typeof parsed.autoResend !== 'boolean') {
      throw Object.assign(new Error('INVALID_CONFIG_AUTO_RESEND'), { code: 'INVALID_CONFIG_AUTO_RESEND' });
    }
    if (parsed.persistOutboxWal !== undefined && typeof parsed.persistOutboxWal !== 'boolean') {
      throw Object.assign(new Error('INVALID_CONFIG_PERSIST_OUTBOX_WAL'), { code: 'INVALID_CONFIG_PERSIST_OUTBOX_WAL' });
    }
    if (parsed.focusPreset !== undefined) {
      const p = typeof parsed.focusPreset === 'string' ? parsed.focusPreset.trim().toLowerCase() : '';
      if (!VALID_FOCUS_PRESETS.includes(p)) {
        throw Object.assign(new Error('INVALID_CONFIG_FOCUS_PRESET'), { code: 'INVALID_CONFIG_FOCUS_PRESET' });
      }
    }
    return { ok: true, missing: false, config: normalizeConfig(parsed), error: '', fileState };
  } catch (err) {
    const fallback = lastGoodConfig
      ? normalizeConfig(lastGoodConfig)
      : { ...normalizeConfig(DEFAULT_CONFIG), mode: 'off' };
    const code = err?.code && typeof err.code === 'string'
      ? err.code
      : err?.name === 'SyntaxError'
        ? 'JSON_PARSE_ERROR'
        : 'CONFIG_READ_ERROR';
    return { ok: false, missing: false, config: fallback, error: code };
  }
}

export function writeConfigAtomic(targetPath = resolveDataDir(), rawConfig = DEFAULT_CONFIG, opts = undefined) {
  const configPath = resolveConfigPath(targetPath);
  const normalized = normalizeConfig(rawConfig);
  const hasExpected = Boolean(opts && Object.hasOwn(opts, 'expectedState'));
  const expected = opts?.expectedState;
  if (hasExpected && (!expected || typeof expected.exists !== 'boolean')) {
    throw Object.assign(new Error('config-concurrent-modification'), { code: 'CONFIG_CONCURRENT_MODIFICATION' });
  }
  const beforeRename = hasExpected ? () => {
    if (!fileStatesEqual(snapshotFileState(configPath), expected)) {
      throw Object.assign(new Error('config-concurrent-modification'), { code: 'CONFIG_CONCURRENT_MODIFICATION' });
    }
  } : undefined;
  writeFileAtomic(configPath, JSON.stringify(normalized, null, 2) + '\n', 0o600, beforeRename ? { beforeRename } : undefined);
  let mtimeMs = Date.now();
  try { mtimeMs = statSync(configPath).mtimeMs; } catch {}
  return { path: configPath, config: normalized, mtimeMs };
}

export function ensureConfigFile(targetPath = resolveDataDir()) {
  const configPath = resolveConfigPath(targetPath);
  if (!existsSync(configPath)) {
    const written = writeConfigAtomic(configPath, DEFAULT_CONFIG);
    return { ok: true, created: true, ...written, error: '' };
  }
  const loaded = loadConfigSafe(configPath, null);
  let mtimeMs = 0;
  try { mtimeMs = statSync(configPath).mtimeMs; } catch {}
  return { ok: loaded.ok, created: false, path: configPath, config: loaded.config, mtimeMs, error: loaded.error };
}

export function migrateLegacyConfigIfNeeded(pluginDataDir = resolveDataDir()) {
  const targetConfigPath = join(pluginDataDir, 'config.json');
  if (existsSync(targetConfigPath)) {
    const loaded = loadConfigSafe(targetConfigPath, null);
    return { migrated: false, reason: 'already-exists', path: targetConfigPath, config: loaded.config, ok: loaded.ok };
  }
  const legacyPath = join(dirname(pluginDataDir), 'agy-powertools-mods-auto-compact', 'config.json');
  if (!existsSync(legacyPath)) {
    return { migrated: false, reason: 'no-legacy-config', path: targetConfigPath, config: null, ok: true };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(legacyPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { migrated: false, reason: 'legacy-invalid-root', path: targetConfigPath, config: null, ok: false };
    }
  } catch (err) {
    return {
      migrated: false,
      reason: 'legacy-parse-error',
      error: err?.name === 'SyntaxError' ? 'JSON_PARSE_ERROR' : 'LEGACY_READ_ERROR',
      path: targetConfigPath,
      config: null,
      ok: false,
    };
  }

  const draft = { ...raw };
  if (draft.enabled === false) {
    draft.mode = 'off';
  } else if (typeof draft.mode === 'string' && draft.mode.trim().toLowerCase() === 'auto') {
    draft.mode = 'pre-send-auto';
  } else if (typeof draft.mode === 'string' && VALID_MODES.includes(draft.mode.trim().toLowerCase())) {
    draft.mode = draft.mode.trim().toLowerCase();
  } else if (draft.mode === undefined && draft.enabled === true) {
    draft.mode = 'pre-send-auto';
  }
  delete draft.enabled;

  if (!Number.isFinite(Number(draft.postIdleMetricWaitMs)) || Number(draft.postIdleMetricWaitMs) <= 3000) {
    draft.postIdleMetricWaitMs = 6000;
  }
  if (draft.hysteresisDropPct === undefined && draft.hysteresisPercent !== undefined) {
    draft.hysteresisDropPct = draft.hysteresisPercent;
  }
  delete draft.hysteresisPercent;
  if (draft.persistOutboxWal === undefined && draft.persistDraftBackup !== undefined) {
    draft.persistOutboxWal = draft.persistDraftBackup;
  }
  delete draft.persistDraftBackup;
  draft.schemaVersion = 2;

  const written = writeConfigAtomic(targetConfigPath, draft);
  return {
    migrated: true,
    reason: 'migrated-legacy-v1',
    fromPath: legacyPath,
    path: written.path,
    config: written.config,
    ok: true,
  };
}

export function resolveEffectiveFocusPrompt(config = DEFAULT_CONFIG, overridePrompt = undefined) {
  if (overridePrompt !== undefined) {
    return sanitizeFocusPrompt(overridePrompt);
  }
  const cfg = normalizeConfig(config);
  if (cfg.focusPreset === 'none') return '';
  if (cfg.focusPreset === 'custom') return sanitizeFocusPrompt(cfg.focusPrompt);
  if (Object.hasOwn(FOCUS_PRESET_PROMPTS, cfg.focusPreset)) {
    return FOCUS_PRESET_PROMPTS[cfg.focusPreset];
  }
  return '';
}

export function hasUsageDroppedBelowHysteresis(usage, config = DEFAULT_CONFIG) {
  if (!usage || typeof usage !== 'object') return false;
  const cfg = normalizeConfig(config);
  const hasPct = Number.isFinite(usage.usedPercent);
  const hasTok = Number.isFinite(usage.usedTokens);
  if (!hasPct && !hasTok) return false;
  const pctLimit = Math.max(0, cfg.percentThreshold - cfg.hysteresisDropPct);
  const tokLimit = Math.max(0, Math.round(cfg.tokenThreshold * (1 - cfg.hysteresisDropPct / 100)));
  const belowPct = !hasPct || usage.usedPercent < pctLimit;
  const belowTok = !hasTok || usage.usedTokens < tokLimit;
  return belowPct && belowTok;
}

export function evaluateCompactionResult(beforeUsage, afterUsage, config = DEFAULT_CONFIG, optsOrBusy = false) {
  const opts = typeof optsOrBusy === 'object' && optsOrBusy !== null
    ? optsOrBusy
    : { observedBusy: Boolean(optsOrBusy), checkpointAdvanced: false };
  const observedBusy = Boolean(opts.observedBusy);
  const checkpointAdvanced = Boolean(opts.checkpointAdvanced);
  const cfg = normalizeConfig(config);
  const beforeText = formatUsageText(beforeUsage);
  const afterText = formatUsageText(afterUsage);

  if (!afterUsage || typeof afterUsage !== 'object') {
    if (checkpointAdvanced) {
      return { status: 'dropped', reason: 'native-checkpoint-confirmed', beforeText, afterText };
    }
    return { status: 'uncertain', reason: 'no-after-usage', beforeText, afterText };
  }

  const hasAfterPct = Number.isFinite(afterUsage.usedPercent);
  const hasAfterTok = Number.isFinite(afterUsage.usedTokens);
  if (!hasAfterPct && !hasAfterTok) {
    if (checkpointAdvanced) {
      return { status: 'dropped', reason: 'native-checkpoint-confirmed', beforeText, afterText };
    }
    return {
      status: 'uncertain',
      reason: afterUsage.compactedPending === true ? 'pending-estimate' : 'no-after-usage',
      beforeText,
      afterText,
    };
  }

  const beforeHitPct = Number.isFinite(beforeUsage?.usedPercent) && beforeUsage.usedPercent >= cfg.percentThreshold;
  const beforeHitTok = Number.isFinite(beforeUsage?.usedTokens) && beforeUsage.usedTokens >= cfg.tokenThreshold;
  if (!checkpointAdvanced && ((beforeHitTok && !hasAfterTok) || (beforeHitPct && !hasAfterPct))) {
    return { status: 'uncertain', reason: 'missing-triggered-metric', beforeText, afterText };
  }

  const pctDrop = (Number.isFinite(beforeUsage?.usedPercent) && hasAfterPct)
    ? (beforeUsage.usedPercent - afterUsage.usedPercent)
    : null;
  const tokDrop = (Number.isFinite(beforeUsage?.usedTokens) && hasAfterTok)
    ? (beforeUsage.usedTokens - afterUsage.usedTokens)
    : null;
  const hasSignificantGain = (pctDrop !== null && pctDrop >= cfg.minGainPercent)
    || (tokDrop !== null && tokDrop >= cfg.minGainTokens);
  const hasAnyDrop = (pctDrop !== null && pctDrop > 0) || (tokDrop !== null && tokDrop > 0);
  const belowPct = !hasAfterPct || afterUsage.usedPercent < cfg.percentThreshold;
  const belowTok = !hasAfterTok || afterUsage.usedTokens < cfg.tokenThreshold;

  if (afterUsage.compactedPending === true) {
    if (belowPct && belowTok && (checkpointAdvanced || hasSignificantGain || (observedBusy && hasAnyDrop))) {
      return { status: 'dropped', reason: 'post-compact-estimate', beforeText, afterText, pctDrop, tokDrop };
    }
    return { status: 'uncertain', reason: 'pending-estimate', beforeText, afterText };
  }

  if (checkpointAdvanced && belowPct && belowTok) {
    return { status: 'dropped', reason: 'native-checkpoint-confirmed', beforeText, afterText, pctDrop, tokDrop };
  }

  if (!observedBusy && !hasSignificantGain) {
    return { status: 'uncertain', reason: 'no-compaction-signal', beforeText, afterText };
  }

  if (belowPct && belowTok) {
    if (!hasAnyDrop && !checkpointAdvanced) {
      return { status: 'uncertain', reason: 'no-usage-drop', beforeText, afterText };
    }
    return { status: 'dropped', reason: 'below-threshold', beforeText, afterText, pctDrop, tokDrop };
  }

  if (!hasSignificantGain) {
    return { status: 'low-gain', reason: 'insufficient-drop', beforeText, afterText, pctDrop, tokDrop };
  }
  return { status: 'still-high', reason: 'still-above-threshold', beforeText, afterText, pctDrop, tokDrop };
}

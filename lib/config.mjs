import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PLUGIN_ID = 'agy-powertools-mods-auto-compact';
export const COMPACT_COMMAND = '/compact';
export const VALID_MODES = Object.freeze(['auto', 'confirm', 'off']);
export const FOCUS_PROMPT_MAX_LEN = 500;
export const VALID_FOCUS_PRESETS = Object.freeze(['none', 'coding', 'research', 'writing', 'custom']);
export const FOCUS_PRESET_PROMPTS = Object.freeze({
  none: '',
  coding: '保留未完成待办、已改/待改文件路径与关键符号名、报错根因与复现条件、已否决方案与取舍原因、以及最新测试/构建验证结果；省略寒暄与中间试错输出。',
  research: '保留核心研究问题、已验证事实与原始出处/链接、关键量化数据与对比结论、尚存疑点与待交叉验证假设、以及下一步检索方向；省略重复综述。',
  writing: '保留全文核心论点与大纲结构、已定稿段落风格/人称/术语约定、角色或叙事连续性约束、待写章节要点与操作者显式修改意见；省略草稿废案。',
});

export const DEFAULT_CONFIG = Object.freeze({
  mode: 'auto',
  percentThreshold: 60,
  tokenThreshold: 300_000,
  autoResend: true,
  focusPreset: 'none',
  focusPrompt: '',
  persistDraftBackup: false,
  minGainPercent: 5,
  minGainTokens: 15_000,
  hysteresisPercent: 8,
  cooldownMs: 120_000,
  submitStartTimeoutMs: 8_000,
  compactionTimeoutMs: 180_000,
  idleSettleMs: 1_200,
  postIdleMetricWaitMs: 4_000,
  sendReceiptTimeoutMs: 2_500,
});

function clampInt(val, fallback, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

export function sanitizeFocusPrompt(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, FOCUS_PROMPT_MAX_LEN);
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

  const focusPrompt = sanitizeFocusPrompt(src.focusPrompt);
  let focusPreset = DEFAULT_CONFIG.focusPreset;
  if (src.focusPreset !== undefined) {
    const normalizedPreset = typeof src.focusPreset === 'string' ? src.focusPreset.trim().toLowerCase() : '';
    focusPreset = VALID_FOCUS_PRESETS.includes(normalizedPreset) ? normalizedPreset : 'none';
  } else if (focusPrompt) {
    focusPreset = 'custom';
  }

  return {
    mode,
    percentThreshold: clampInt(src.percentThreshold, DEFAULT_CONFIG.percentThreshold, 10, 95),
    tokenThreshold: clampInt(src.tokenThreshold, DEFAULT_CONFIG.tokenThreshold, 10_000, 2_000_000),
    autoResend: src.autoResend === undefined
      ? DEFAULT_CONFIG.autoResend
      : (typeof src.autoResend === 'boolean' ? src.autoResend : false),
    focusPreset,
    focusPrompt,
    persistDraftBackup: src.persistDraftBackup === undefined
      ? DEFAULT_CONFIG.persistDraftBackup
      : (typeof src.persistDraftBackup === 'boolean' ? src.persistDraftBackup : false),
    minGainPercent: clampInt(src.minGainPercent, DEFAULT_CONFIG.minGainPercent, 1, 50),
    minGainTokens: clampInt(src.minGainTokens, DEFAULT_CONFIG.minGainTokens, 1_000, 200_000),
    hysteresisPercent: clampInt(src.hysteresisPercent, DEFAULT_CONFIG.hysteresisPercent, 1, 25),
    cooldownMs: clampInt(src.cooldownMs, DEFAULT_CONFIG.cooldownMs, 5_000, 3_600_000),
    submitStartTimeoutMs: clampInt(src.submitStartTimeoutMs, DEFAULT_CONFIG.submitStartTimeoutMs, 1_500, 30_000),
    compactionTimeoutMs: clampInt(src.compactionTimeoutMs, DEFAULT_CONFIG.compactionTimeoutMs, 15_000, 600_000),
    idleSettleMs: clampInt(src.idleSettleMs, DEFAULT_CONFIG.idleSettleMs, 300, 10_000),
    postIdleMetricWaitMs: clampInt(src.postIdleMetricWaitMs, DEFAULT_CONFIG.postIdleMetricWaitMs, 500, 15_000),
    sendReceiptTimeoutMs: clampInt(src.sendReceiptTimeoutMs, DEFAULT_CONFIG.sendReceiptTimeoutMs, 500, 10_000),
  };
}

export function resolveDataDir({ home = homedir(), env = process.env } = {}) {
  const appData = typeof env.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()
    ? env.ANTIGRAVITY_APP_DATA_DIR.trim()
    : join(home, '.gemini', 'antigravity');
  return join(appData, 'plugin_data', PLUGIN_ID);
}

export function loadConfigSafe(dataDir = resolveDataDir(), lastGoodConfig = null) {
  const configPath = join(dataDir, 'config.json');
  if (!existsSync(configPath)) {
    return { ok: true, missing: true, config: normalizeConfig(DEFAULT_CONFIG), error: '' };
  }
  try {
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
    if (parsed.autoResend !== undefined && typeof parsed.autoResend !== 'boolean') {
      throw Object.assign(new Error('INVALID_CONFIG_AUTO_RESEND'), { code: 'INVALID_CONFIG_AUTO_RESEND' });
    }
    if (parsed.persistDraftBackup !== undefined && typeof parsed.persistDraftBackup !== 'boolean') {
      throw Object.assign(new Error('INVALID_CONFIG_PERSIST_BACKUP'), { code: 'INVALID_CONFIG_PERSIST_BACKUP' });
    }
    if (parsed.focusPreset !== undefined) {
      const p = typeof parsed.focusPreset === 'string' ? parsed.focusPreset.trim().toLowerCase() : '';
      if (!VALID_FOCUS_PRESETS.includes(p)) {
        throw Object.assign(new Error('INVALID_CONFIG_FOCUS_PRESET'), { code: 'INVALID_CONFIG_FOCUS_PRESET' });
      }
    }
    return { ok: true, missing: false, config: normalizeConfig(parsed), error: '' };
  } catch (err) {
    // Fail-closed: keep last known good config, or turn automation off if none exists yet.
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

export function writeConfigAtomic(dataDir = resolveDataDir(), rawConfig = DEFAULT_CONFIG) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const normalized = normalizeConfig(rawConfig);
  const configPath = join(dataDir, 'config.json');
  const tmpPath = join(dataDir, `.config.json.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  writeFileSync(tmpPath, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 });
  try {
    renameSync(tmpPath, configPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
  let mtimeMs = Date.now();
  try { mtimeMs = statSync(configPath).mtimeMs; } catch {}
  return { path: configPath, config: normalized, mtimeMs };
}

export function ensureConfigFile(dataDir = resolveDataDir()) {
  const configPath = join(dataDir, 'config.json');
  if (!existsSync(configPath)) {
    const written = writeConfigAtomic(dataDir, DEFAULT_CONFIG);
    return { ok: true, created: true, ...written, error: '' };
  }
  const loaded = loadConfigSafe(dataDir, null);
  let mtimeMs = 0;
  try { mtimeMs = statSync(configPath).mtimeMs; } catch {}
  return { ok: loaded.ok, created: false, path: configPath, config: loaded.config, mtimeMs, error: loaded.error };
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

export function formatUsageText(usage) {
  if (!usage || typeof usage !== 'object') return '未知';
  const parts = [];
  if (Number.isFinite(usage.usedPercent)) {
    parts.push(`${Math.round(usage.usedPercent * 10) / 10}%`);
  }
  if (Number.isFinite(usage.usedTokens)) {
    parts.push(`${Math.round(usage.usedTokens / 1000)}k`);
  }
  return parts.length ? parts.join(' / ') : '未知';
}

export function hasUsageDroppedBelowHysteresis(usage, config = DEFAULT_CONFIG) {
  if (!usage || typeof usage !== 'object') return false;
  const cfg = normalizeConfig(config);
  const hasPct = Number.isFinite(usage.usedPercent);
  const hasTok = Number.isFinite(usage.usedTokens);
  if (!hasPct && !hasTok) return false;
  const pctLimit = Math.max(0, cfg.percentThreshold - cfg.hysteresisPercent);
  const tokLimit = Math.max(0, Math.round(cfg.tokenThreshold * (1 - cfg.hysteresisPercent / 100)));
  const belowPct = !hasPct || usage.usedPercent < pctLimit;
  const belowTok = !hasTok || usage.usedTokens < tokLimit;
  return belowPct && belowTok;
}

export function evaluateTrigger(usage, config = DEFAULT_CONFIG, state = null, nowMs = Date.now()) {
  const cfg = normalizeConfig(config);
  if (cfg.mode === 'off') {
    return { trigger: false, hitPercent: false, hitTokens: false, reason: 'mode-off' };
  }
  if (state?.userPaused) {
    return { trigger: false, hitPercent: false, hitTokens: false, reason: 'user-paused' };
  }
  if (!usage || typeof usage !== 'object') {
    return { trigger: false, hitPercent: false, hitTokens: false, reason: 'no-usage' };
  }
  if (usage.compactedPending === true) {
    return { trigger: false, hitPercent: false, hitTokens: false, reason: 'pending-estimate' };
  }
  const hasPct = Number.isFinite(usage.usedPercent);
  const hasTok = Number.isFinite(usage.usedTokens);
  if (!hasPct && !hasTok) {
    return { trigger: false, hitPercent: false, hitTokens: false, reason: 'no-usage' };
  }

  const hitPercent = hasPct && usage.usedPercent >= cfg.percentThreshold;
  const hitTokens = hasTok && usage.usedTokens >= cfg.tokenThreshold;
  if (!hitPercent && !hitTokens) {
    return { trigger: false, hitPercent: false, hitTokens: false, reason: 'below-threshold' };
  }

  if (state?.bypassOnce) {
    return { trigger: false, hitPercent, hitTokens, reason: 'bypass-once' };
  }
  if (state?.circuitOpen) {
    return { trigger: false, hitPercent, hitTokens, reason: 'circuit-open' };
  }
  if (Number.isFinite(state?.lastAttemptAt) && (nowMs - state.lastAttemptAt) < cfg.cooldownMs) {
    return { trigger: false, hitPercent, hitTokens, reason: 'cooldown' };
  }

  const reason = hitPercent && hitTokens ? 'both' : hitPercent ? 'percent' : 'tokens';
  return { trigger: true, hitPercent, hitTokens, reason };
}

export function evaluateCompactionResult(beforeUsage, afterUsage, config = DEFAULT_CONFIG, observedBusy = false) {
  const cfg = normalizeConfig(config);
  const beforeText = formatUsageText(beforeUsage);
  const afterText = formatUsageText(afterUsage);

  if (!afterUsage || typeof afterUsage !== 'object') {
    return { status: 'uncertain', reason: 'no-after-usage', beforeText, afterText };
  }

  const hasAfterPct = Number.isFinite(afterUsage.usedPercent);
  const hasAfterTok = Number.isFinite(afterUsage.usedTokens);
  if (!hasAfterPct && !hasAfterTok) {
    return {
      status: 'uncertain',
      reason: afterUsage.compactedPending === true ? 'pending-estimate' : 'no-after-usage',
      beforeText,
      afterText,
    };
  }

  const beforeHitPct = Number.isFinite(beforeUsage?.usedPercent) && beforeUsage.usedPercent >= cfg.percentThreshold;
  const beforeHitTok = Number.isFinite(beforeUsage?.usedTokens) && beforeUsage.usedTokens >= cfg.tokenThreshold;
  if ((beforeHitTok && !hasAfterTok) || (beforeHitPct && !hasAfterPct)) {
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

  // Antigravity/Powertools may hold compactedPending=true ("post-compact-estimate") until the next turn completes.
  if (afterUsage.compactedPending === true) {
    if (belowPct && belowTok && (hasSignificantGain || (observedBusy && hasAnyDrop))) {
      return { status: 'dropped', reason: 'post-compact-estimate', beforeText, afterText, pctDrop, tokDrop };
    }
    return { status: 'uncertain', reason: 'pending-estimate', beforeText, afterText };
  }

  if (!observedBusy && !hasSignificantGain) {
    return { status: 'uncertain', reason: 'no-compaction-signal', beforeText, afterText };
  }

  if (belowPct && belowTok) {
    if (!hasAnyDrop) {
      return { status: 'uncertain', reason: 'no-usage-drop', beforeText, afterText };
    }
    return { status: 'dropped', reason: 'below-threshold', beforeText, afterText, pctDrop, tokDrop };
  }

  if (!hasSignificantGain) {
    return { status: 'low-gain', reason: 'insufficient-drop', beforeText, afterText, pctDrop, tokDrop };
  }
  return { status: 'still-high', reason: 'still-above-threshold', beforeText, afterText, pctDrop, tokDrop };
}

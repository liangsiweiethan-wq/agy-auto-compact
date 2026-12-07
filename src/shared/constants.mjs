export const PLUGIN_ID = 'agy-auto-compact';
export const LEGACY_PLUGIN_IDS = Object.freeze([
  'agy-powertools-mods-auto-compact',
  'agy-context-guard',
]);
export const CSS_PREFIX = 'agy-ac-';
export const GLOBAL_KEY = '__agyAutoCompact';
export const BRIDGE_BINDING = '__agyAutoCompactBridge';
export const VERSION = '2.0.0';

export const COMPACT_COMMAND = '/compact';
export const COMPACT_PASTE_TEXT = '[/compact](slashCommand;compact)';

export const VALID_MODES = Object.freeze([
  'idle-auto',
  'pre-send-auto',
  'confirm',
  'off',
]);
export const VALID_TRANSPORT_MODES = Object.freeze(['auto', 'rpc', 'cdp']);
export const VALID_FOCUS_PRESETS = Object.freeze([
  'none',
  'coding',
  'research',
  'writing',
  'handoff',
  'custom',
]);
export const FOCUS_PROMPT_MAX_LEN = 500;

export const FOCUS_PRESETS = Object.freeze({
  none: Object.freeze({
    id: 'none',
    labelEn: 'None',
    labelZh: '无聚焦',
    prompt: '',
  }),
  coding: Object.freeze({
    id: 'coding',
    labelEn: 'Coding',
    labelZh: '编程开发',
    prompt: 'Preserve active tasks, modified/pending file paths and key symbols, verified root causes with repro steps, rejected approaches with rationale, and latest test/build verification results; omit boilerplate and trial-and-error logs.',
  }),
  research: Object.freeze({
    id: 'research',
    labelEn: 'Research',
    labelZh: '调研分析',
    prompt: 'Preserve core research questions, verified facts with primary sources/links, key quantitative data and comparative conclusions, open uncertainties/hypotheses to verify, and next lookup directions; omit redundant summaries.',
  }),
  writing: Object.freeze({
    id: 'writing',
    labelEn: 'Writing',
    labelZh: '文档写作',
    prompt: 'Preserve core thesis and outline structure, established tone/POV/terminology conventions, narrative or continuity constraints, pending section goals, and explicit user revision directives; omit discarded drafts.',
  }),
  handoff: Object.freeze({
    id: 'handoff',
    labelEn: 'Handoff',
    labelZh: '交接续接',
    prompt: 'Produce a crisp session handoff: current goal, completed milestones with exact file paths, active blockers or uncommitted edits, exact commands/checks last run, and the single next concrete action to resume cleanly.',
  }),
  custom: Object.freeze({
    id: 'custom',
    labelEn: 'Custom',
    labelZh: '自定义',
    prompt: '',
  }),
});

export const FOCUS_PRESET_PROMPTS = Object.freeze({
  none: FOCUS_PRESETS.none.prompt,
  coding: FOCUS_PRESETS.coding.prompt,
  research: FOCUS_PRESETS.research.prompt,
  writing: FOCUS_PRESETS.writing.prompt,
  handoff: FOCUS_PRESETS.handoff.prompt,
});

export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: 2,
  mode: 'idle-auto',
  transportMode: 'auto',
  percentThreshold: 60,
  tokenThreshold: 240_000,
  hysteresisDropPct: 8,
  minGainPercent: 8,
  minGainTokens: 20_000,
  idleGraceMs: 15_000,
  idleRecentWindowMs: 1_800_000,
  maxAutoCompactions: 2,
  autoResend: true,
  cooldownMs: 120_000,
  submitStartTimeoutMs: 8_000,
  compactionTimeoutMs: 180_000,
  idleSettleMs: 1_200,
  postIdleMetricWaitMs: 6_000,
  sendReceiptTimeoutMs: 4_000,
  outboxTtlMs: 600_000,
  persistOutboxWal: true,
  focusPreset: 'none',
  focusPrompt: '',
  rehydrateEnabled: true,
  notifications: Object.freeze({
    enabled: true,
    onRehydrate: true,
    onMultiCompaction: true,
    onWatermark: false,
  }),
  reanchorNote: '',
  reanchorFile: '',
});

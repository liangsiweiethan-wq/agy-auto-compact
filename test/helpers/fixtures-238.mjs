import { DatabaseSync } from 'node:sqlite';

export function encodeVarint(value) {
  let n = BigInt(value);
  if (n < 0n) {
    n = BigInt.asUintN(64, n);
  }
  const out = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

export function encodeVarintField(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

export function encodeBytesField(fieldNum, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(data.length), data]);
}

export function encodeStringField(fieldNum, text) {
  return encodeBytesField(fieldNum, Buffer.from(String(text || ''), 'utf8'));
}

export function buildGenMetadataBlob({
  modelEnum = 1402,
  modelName = 'Claude Opus 4.6 (Thinking)',
  executionModelEnum = null,
  inputTokens = 2_000,
  cacheReadTokens = 122_000,
  outputTokens = 1_200,
  thinkingTokens = 400,
  responseTokens = 800,
  usedTokens = 124_000,
  maxTokens = 512_000,
  stepIndices = [10, 11],
  executionId = 'exec-238',
} = {}) {
  const usageBuf = Buffer.concat([
    encodeVarintField(2, inputTokens),
    encodeVarintField(3, outputTokens),
    encodeVarintField(5, cacheReadTokens),
    encodeVarintField(9, thinkingTokens),
    encodeVarintField(10, responseTokens),
  ]);
  const ctxBuf = Buffer.concat([
    encodeVarintField(1, usedTokens),
    encodeVarintField(4, maxTokens),
  ]);
  const startBuf = encodeBytesField(10, ctxBuf);
  const chatParts = [
    encodeVarintField(3, modelEnum),
    encodeBytesField(4, usageBuf),
    encodeBytesField(9, startBuf),
    encodeStringField(21, modelName),
  ];
  const chatBuf = Buffer.concat(chatParts);
  const parts = [encodeBytesField(1, chatBuf)];
  for (const idx of stepIndices) {
    parts.push(encodeVarintField(2, idx));
  }
  if (Number.isFinite(executionModelEnum)) {
    const planExecBuf = encodeVarintField(1, executionModelEnum);
    const plannerCfgBuf = encodeBytesField(60, planExecBuf);
    parts.push(encodeBytesField(3, plannerCfgBuf));
  }
  if (executionId) {
    parts.push(encodeStringField(4, executionId));
  }
  return Buffer.concat(parts);
}

export function buildCheckpointPayloadBlob({
  summary = '',
  requests = [],
  artifactCount = 0,
  nonCompactionTitle = '',
} = {}) {
  const cpParts = [];
  if (nonCompactionTitle) {
    cpParts.push(encodeStringField(4, nonCompactionTitle));
  }
  if (summary) {
    cpParts.push(encodeStringField(5, summary));
  }
  for (let i = 0; i < artifactCount; i += 1) {
    cpParts.push(encodeStringField(14, `artifact-${i}`));
  }
  for (const req of requests) {
    cpParts.push(encodeBytesField(30, encodeStringField(1, req)));
  }
  if (!cpParts.length) return Buffer.alloc(0);
  return encodeBytesField(30, Buffer.concat(cpParts));
}

export function buildSqliteFixtureDb(dbPath, { meta = {}, steps = [], genMetadata = [] } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS trajectory_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      status INTEGER NOT NULL DEFAULT 3,
      has_subtrajectory INTEGER NOT NULL DEFAULT 0,
      metadata BLOB,
      step_payload BLOB
    );
    CREATE TABLE IF NOT EXISTS gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB NOT NULL,
      size INTEGER NOT NULL DEFAULT 0
    );
  `);
  const insMeta = db.prepare('INSERT OR REPLACE INTO trajectory_meta (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(meta)) {
    insMeta.run(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  const insStep = db.prepare(
    'INSERT OR REPLACE INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const s of steps) {
    insStep.run(
      s.idx,
      s.step_type,
      s.status ?? 3,
      s.has_subtrajectory ? 1 : 0,
      s.metadata ?? null,
      s.step_payload ?? null,
    );
  }
  const insGen = db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
  for (const g of genMetadata) {
    insGen.run(g.idx, g.data, g.data.length);
  }
  db.close();
  return dbPath;
}

export const LEXICAL_FIXTURES = Object.freeze({
  multiline: {
    root: {
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', text: 'First requirement line' }] },
        { type: 'paragraph', children: [{ type: 'text', text: 'Second requirement line' }] },
      ],
    },
  },
  autolink: {
    root: {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', text: 'Check endpoint ' },
            {
              type: 'autolink',
              url: 'http://127.0.0.1:8080/health',
              children: [{ type: 'text', text: 'http://127.0.0.1:8080/health' }],
            },
            { type: 'text', text: ' now' },
          ],
        },
      ],
    },
  },
  lists: {
    root: {
      type: 'root',
      children: [
        {
          type: 'list',
          listType: 'number',
          start: 1,
          children: [
            {
              type: 'listitem',
              value: 1,
              children: [
                { type: 'text', text: 'Decimal item' },
                {
                  type: 'list',
                  listType: 'number',
                  start: 1,
                  children: [
                    {
                      type: 'listitem',
                      value: 1,
                      children: [
                        { type: 'text', text: 'Alpha item' },
                        {
                          type: 'list',
                          listType: 'number',
                          start: 2,
                          children: [
                            { type: 'listitem', value: 2, children: [{ type: 'text', text: 'Roman item' }] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            { type: 'listitem', value: 2, children: [{ type: 'text', text: 'Second decimal' }] },
          ],
        },
        {
          type: 'list',
          listType: 'bullet',
          children: [
            { type: 'listitem', value: 1, children: [{ type: 'text', text: 'Bullet item' }] },
          ],
        },
      ],
    },
  },
  ghostText: {
    root: {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', text: 'Keep real prompt' },
            { type: 'ghost-text', text: ' suggested completion that must be omitted' },
          ],
        },
      ],
    },
  },
  compactScopeChip: {
    root: {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'contextScopeItemMention',
              trigger: '@',
              value: 'contextScopeItemMention',
              data: {
                mentionText: 'compact',
                data: JSON.stringify({
                  slashCommand: {
                    info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' },
                  },
                }),
              },
            },
            { type: 'text', text: ' keep state' },
          ],
        },
      ],
    },
  },
  fileMentionScope: {
    root: {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', text: 'Inspect ' },
            {
              type: 'contextScopeItemMention',
              trigger: '@',
              value: 'contextScopeItemMention',
              data: {
                mentionText: 'app.mjs',
                data: JSON.stringify({
                  file: { absoluteUri: 'file:///workspace/repo/src/app.mjs', relativeWorkspacePath: 'src/app.mjs' },
                }),
              },
            },
            { type: 'text', text: ' and ' },
            {
              type: 'contextScopeItemMention',
              trigger: '@',
              value: 'contextScopeItemMention',
              data: {
                mentionText: 'sidecar',
                data: JSON.stringify({
                  directory: { directoryUri: 'file:///workspace/repo/src/sidecar' },
                }),
              },
            },
          ],
        },
      ],
    },
  },
});

export const RPC_FIXTURES = Object.freeze({
  allTrajectories: {
    trajectorySummaries: {
      'cid-active': {
        stepCount: 42,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: '2026-12-07T01:20:00Z',
        lastUserInputTime: '2026-12-07T01:19:00Z',
        lastUserInputStepIndex: 40,
        trajectoryId: 'cid-active',
        annotations: { title: 'Refactor sidecar', planExecute: false },
        trajectoryMetadata: { projectId: 'proj-1', workspaceUris: ['file:///workspace/repo'] },
        latestExecutorTerminationReason: 'EXECUTOR_TERMINATION_REASON_COMPLETED',
      },
    },
  },
  generatorMetadata: {
    generatorMetadata: [
      {
        stepIndices: [40, 41],
        chatModel: {
          model: 'MODEL_CLAUDE_4_6_OPUS_THINKING',
          usage: {
            inputTokens: '2416',
            cacheReadTokens: '122000',
            outputTokens: '900',
            thinkingOutputTokens: '300',
            responseOutputTokens: '600',
          },
          chatStartMetadata: {
            startStepIndex: 0,
            checkpointIndex: 0,
            contextWindowMetadata: {
              estimatedTokensUsed: '124416',
              maxContextTokens: '512000',
            },
          },
        },
      },
    ],
  },
  stepsWithUserConfig: {
    steps: [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        userInput: {
          clientMessageId: 'msg-238-echo-01',
          items: [{ text: 'Echo live step' }],
          userResponse: 'Echo live step',
          userConfig: {
            checkpointConfig: { maxTokenLimit: 512_000, tokenThreshold: 240_000 },
            plannerConfig: { requestedModel: { model: 'MODEL_CLAUDE_4_6_OPUS_THINKING' } },
          },
        },
      },
      {
        type: 'CORTEX_STEP_TYPE_CHECKPOINT',
        status: 'CORTEX_STEP_STATUS_DONE',
        checkpoint: { sessionSummary: 'Compacted summary in 2.38.0 session' },
      },
    ],
  },
});

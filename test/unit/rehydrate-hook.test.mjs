import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  WATERMARK_TIERS,
  runHook,
  sendDesktopNotice,
} from '../../src/hook/pre-invocation.mjs';
import {
  DEFAULT_REANCHOR_NOTE,
  MAX_INJECT_BYTES,
  POST_COMPACT_REANCHOR_HEADING,
} from '../../src/hook/rehydrate.mjs';
import {
  AUTO_COMPACT_MARKER_PREFIX,
  LEGACY_MARKER_PREFIX,
} from '../../src/hook/transcript-scan.mjs';
import {
  resolveForkAncestors,
  workspacesOverlap,
} from '../../src/hook/workspace-context.mjs';

const HOOK_SCRIPT = resolve(import.meta.dirname, '../../src/hook/pre-invocation.mjs');

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJsonl(filePath, rows) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function appendJsonl(filePath, rows) {
  appendFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function createNotifySpy() {
  const notices = [];
  return {
    notices,
    deps: {
      notify(title, subtitle, body, _env, opts) {
        notices.push({ title, subtitle, body, opts });
        return true;
      },
    },
  };
}

describe('unit: PreInvocation rehydration hook', () => {
  it('emits plain systemMessage without metadata key on fresh CHECKPOINT', (t) => {
    const tmp = makeTempDir('ac-hook-t1-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const tpath = join(tmp, 'brain', 'cid-1', '.system_generated', 'logs', 'transcript.jsonl');
    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const spy = createNotifySpy();

    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nBuild modular FSM\n</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        input_tokens: 2_000,
        cache_read_tokens: 48_000,
        tool_calls: [{ name: 'edit_file', args: { Path: '/workspace/repo/src/fsm.mjs' } }],
      },
      { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact \n</USER_REQUEST>' },
      { step_index: 3, type: 'CHECKPOINT', input_tokens: 420_000, content: 'summary' },
    ]);

    const payload = JSON.stringify({ conversationId: 'cid-1', transcriptPath: tpath });
    const out = runHook(payload, env, spy.deps);

    assert.equal(out.injectSteps.length, 1);
    const step = out.injectSteps[0];
    assert.equal('metadata' in step.systemMessage, false, 'systemMessage MUST NOT contain metadata key');
    const msg = step.systemMessage.systemMessage;
    assert.ok(msg.startsWith(`${AUTO_COMPACT_MARKER_PREFIX} v2 | checkpoint=3 | compactions=1]`));
    assert.ok(Buffer.byteLength(msg, 'utf8') <= MAX_INJECT_BYTES);
    assert.ok(msg.includes('Build modular FSM'));
    assert.ok(msg.includes('/workspace/repo/src/fsm.mjs'));
    assert.ok(msg.endsWith(`${POST_COMPACT_REANCHOR_HEADING}\n${DEFAULT_REANCHOR_NOTE}`));
    assert.equal(spy.notices.length, 1);

    // Second invocation without new checkpoint returns {}
    assert.deepEqual(runHook(payload, env, spy.deps), {});
  });

  it('enforces <12KB UTF-8 safe byte cap with multi-byte text and preserves trailing re-anchor', (t) => {
    const tmp = makeTempDir('ac-hook-cap-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const tpath = join(tmp, 'brain', 'cid-cap', '.system_generated', 'logs', 'transcript.jsonl');
    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const spy = createNotifySpy();

    const rows = [];
    let step = 0;
    for (let i = 0; i < 65; i += 1) {
      rows.push({
        step_index: step++,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n请求 ${i}: ${'字'.repeat(180)} 🚀\n</USER_REQUEST>`,
      });
      if (i < 8) {
        rows.push({
          step_index: step++,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'edit_file', args: { Path: `/workspace/repo/dir_${i}/${'字'.repeat(550)}.mjs` } }],
        });
      }
    }
    rows.push({ step_index: step++, type: 'CHECKPOINT', content: 'cp' });
    writeJsonl(tpath, rows);

    const out = runHook(JSON.stringify({ conversationId: 'cid-cap', transcriptPath: tpath }), env, spy.deps);
    assert.equal(out.injectSteps.length, 1);
    assert.equal('metadata' in out.injectSteps[0].systemMessage, false);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(Buffer.byteLength(msg, 'utf8') <= MAX_INJECT_BYTES);
    assert.ok(msg.includes('...[truncated to 12KB byte cap]'));
    assert.ok(msg.endsWith(`${POST_COMPACT_REANCHOR_HEADING}\n${DEFAULT_REANCHOR_NOTE}`));
    // Ensure valid UTF-8 with zero replacement characters from broken surrogate slicing
    assert.equal(Buffer.from(msg, 'utf8').toString('utf8'), msg);
  });

  it('prevents double-rehydrate across both dual markers and imports legacy agy-context-guard state read-only', (t) => {
    const tmp = makeTempDir('ac-hook-dual-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const pluginDataRoot = join(tmp, 'plugin_data');
    const pluginData = join(pluginDataRoot, 'agy-auto-compact');
    const legacyDir = join(pluginDataRoot, 'agy-context-guard', 'state');
    mkdirSync(legacyDir, { recursive: true });
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const spy = createNotifySpy();

    // 1) Legacy marker already in transcript -> zero-double-rehydrate
    const tLegacyMark = join(tmp, 'brain', 'cid-lm', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tLegacyMark, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\ninitial task\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp1' },
      { step_index: 2, type: 'SYSTEM_MESSAGE', content: `${LEGACY_MARKER_PREFIX} v1 | checkpoint=1 | compactions=1]` },
    ]);
    assert.deepEqual(runHook(JSON.stringify({ conversationId: 'cid-lm', transcriptPath: tLegacyMark }), env, spy.deps), {});

    // 2) New marker already in transcript -> zero-double-rehydrate
    const tNewMark = join(tmp, 'brain', 'cid-nm', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tNewMark, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\ninitial task\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp1' },
      { step_index: 2, type: 'SYSTEM_MESSAGE', content: `${AUTO_COMPACT_MARKER_PREFIX} v2 | checkpoint=1 | compactions=1]` },
    ]);
    assert.deepEqual(runHook(JSON.stringify({ conversationId: 'cid-nm', transcriptPath: tNewMark }), env, spy.deps), {});

    // 3) Read-only import from ../agy-context-guard/state/<cid>.json
    const tImport = join(tmp, 'brain', 'cid-imp', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tImport, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nimported goal\n</USER_REQUEST>' },
      { step_index: 5, type: 'CHECKPOINT', content: 'cp1' },
    ]);
    const legacyStatePath = join(legacyDir, 'cid-imp.json');
    const legacySnapshot = JSON.stringify({
      last_rehydrated_checkpoint: 5,
      checked_offset: statSyncSize(tImport),
      compaction_count: 1,
      active_tokens: 100_000,
      warned_tier: 0,
    });
    writeFileSync(legacyStatePath, legacySnapshot, 'utf8');

    // Same checkpoint is NOT re-injected, and legacy state file stays untouched
    assert.deepEqual(runHook(JSON.stringify({ conversationId: 'cid-imp', transcriptPath: tImport }), env, spy.deps), {});
    assert.equal(readFileSync(legacyStatePath, 'utf8'), legacySnapshot);

    // Next checkpoint upgrades compaction_count -> 2 and writes to rehydrate-state/
    appendJsonl(tImport, [{ step_index: 6, type: 'CHECKPOINT', content: 'cp2' }]);
    const out2 = runHook(JSON.stringify({ conversationId: 'cid-imp', transcriptPath: tImport }), env, spy.deps);
    assert.equal(out2.injectSteps.length, 1);
    const msg2 = out2.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg2.startsWith(`${AUTO_COMPACT_MARKER_PREFIX} v2 | checkpoint=6 | compactions=2]`));
    assert.ok(msg2.includes('Multi-Compaction Alert'));
    assert.equal(existsSync(join(pluginData, 'rehydrate-state', 'cid-imp.json')), true);
    assert.equal(readFileSync(legacyStatePath, 'utf8'), legacySnapshot);
  });

  it('supports config.reanchorNote, watermark suppression when onWatermark=false, and fail-open CLI', (t) => {
    const tmp = makeTempDir('ac-hook-cfg-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const tpath = join(tmp, 'brain', 'cid-wm', '.system_generated', 'logs', 'transcript.jsonl');
    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    mkdirSync(pluginData, { recursive: true });
    writeFileSync(
      join(pluginData, 'config.json'),
      JSON.stringify({
        notifications: { enabled: true, onRehydrate: true, onMultiCompaction: true, onWatermark: false },
        reanchorNote: 'Custom repo re-anchor directive.',
      }),
      'utf8',
    );
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const spy = createNotifySpy();

    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nstart\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 10_000, cache_read_tokens: 280_000 },
    ]);
    assert.deepEqual(runHook(JSON.stringify({ conversationId: 'cid-wm', transcriptPath: tpath }), env, spy.deps), {});
    assert.equal(spy.notices.length, 0, 'onWatermark: false must suppress watermark desktop notice');

    // Enabling onWatermark fires tier notice cleanly
    assert.equal(WATERMARK_TIERS.length, 3);
    writeFileSync(
      join(pluginData, 'config.json'),
      JSON.stringify({
        notifications: { enabled: true, onRehydrate: true, onMultiCompaction: true, onWatermark: true },
        reanchorNote: 'Custom repo re-anchor directive.',
      }),
      'utf8',
    );
    appendJsonl(tpath, [{ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10_000, cache_read_tokens: 400_000 }]);
    assert.deepEqual(runHook(JSON.stringify({ conversationId: 'cid-wm', transcriptPath: tpath }), env, spy.deps), {});
    assert.equal(spy.notices.length, 1);
    assert.ok(spy.notices[0].subtitle.includes('400k'));

    // Fresh checkpoint uses config.reanchorNote
    appendJsonl(tpath, [{ step_index: 3, type: 'CHECKPOINT', content: 'cp' }]);
    const cpOut = runHook(JSON.stringify({ conversationId: 'cid-wm', transcriptPath: tpath }), env, spy.deps);
    assert.ok(cpOut.injectSteps[0].systemMessage.systemMessage.endsWith(`${POST_COMPACT_REANCHOR_HEADING}\nCustom repo re-anchor directive.`));

    // Subprocess fail-open on bad stdin
    for (const input of ['', 'bad-json', JSON.stringify({ conversationId: 'none', transcriptPath: '/no/such/file.jsonl' })]) {
      const res = spawnSync(process.execPath, [HOOK_SCRIPT], { input, encoding: 'utf8', env });
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), '{}');
    }
    assert.equal(sendDesktopNotice('t', 's', 'b', { AGY_AUTO_COMPACT_NO_NOTIFY: '1' }), false);
  });

  it('preserves checkpoint pending when transcript is incomplete and retries cleanly on flush', (t) => {
    const tmp = makeTempDir('ac-hook-t5-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const logsDir = join(tmp, 'brain', 'cid-delay', '.system_generated', 'logs');
    const compactPath = join(logsDir, 'transcript.jsonl');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const spy = createNotifySpy();

    // Compact transcript has CHECKPOINT at step 2 before full transcript USER_INPUT flushes.
    writeJsonl(compactPath, [{ step_index: 2, type: 'CHECKPOINT', content: 'cp-delay' }]);
    writeJsonl(fullPath, []);
    const first = runHook(JSON.stringify({ conversationId: 'cid-delay', transcriptPath: compactPath }), env, spy.deps);
    assert.deepEqual(first, {});

    const statePath = join(pluginData, 'rehydrate-state', 'cid-delay.json');
    const pendingState = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(pendingState.last_rehydrated_checkpoint, null);
    assert.equal(pendingState.last_seen_checkpoint, 2);

    // Once transcript_full.jsonl flushes and compact log advances, checkpoint 2 must rehydrate.
    writeJsonl(fullPath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nDelayed flush task\n</USER_REQUEST>' },
      { step_index: 2, type: 'CHECKPOINT', content: 'cp-delay' },
    ]);
    appendJsonl(compactPath, [{ step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 1_000 }]);

    const second = runHook(JSON.stringify({ conversationId: 'cid-delay', transcriptPath: compactPath }), env, spy.deps);
    assert.equal(second.injectSteps?.length, 1);
    assert.ok(second.injectSteps[0].systemMessage.systemMessage.includes('Delayed flush task'));
    const doneState = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(doneState.last_rehydrated_checkpoint, 2);
  });

  it('rejects unrelated sibling sessions, ties, empty workspaces, and poisoned cache in fork discovery', (t) => {
    const tmp = makeTempDir('ac-hook-t6-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    const brainDir = join(tmp, 'brain');
    const unrelatedPath = join(brainDir, 'cid-unrelated', '.system_generated', 'logs', 'transcript_full.jsonl');
    const trueParentPath = join(brainDir, 'cid-parent', '.system_generated', 'logs', 'transcript_full.jsonl');
    const childPath = join(brainDir, 'cid-child', '.system_generated', 'logs', 'transcript.jsonl');
    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const spy = createNotifySpy();
    const ws = ['file:///workspace/app-a'];

    // Unrelated session has step_index 49 in the middle (maxStep=80 !== needPrev 49).
    writeJsonl(unrelatedPath, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00.000Z', workspace_uris: ws, content: '<USER_REQUEST>\nUnrelated secret task\n</USER_REQUEST>' },
      { step_index: 49, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:01:00.000Z', input_tokens: 1_000 },
      { step_index: 80, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:01:10.000Z', input_tokens: 2_000 },
    ]);
    // Contiguous parent ends right at step_index 49 with overlapping workspace & nearby timestamp.
    writeJsonl(trueParentPath, [
      { step_index: 1, type: 'USER_INPUT', created_at: '2026-01-01T00:00:10.000Z', workspace_uris: ws, content: '<USER_REQUEST>\nContiguous parent goal\n</USER_REQUEST>' },
      { step_index: 49, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:01:00.000Z', input_tokens: 3_000 },
    ]);
    writeJsonl(childPath, [
      { step_index: 50, type: 'USER_INPUT', created_at: '2026-01-01T00:01:30.000Z', workspace_uris: ws, content: '<USER_REQUEST>\nChild follow-up\n</USER_REQUEST>' },
      { step_index: 51, type: 'CHECKPOINT', created_at: '2026-01-01T00:02:00.000Z', content: 'cp-fork' },
    ]);

    const out = runHook(JSON.stringify({ conversationId: 'cid-child', transcriptPath: childPath }), env, spy.deps);
    assert.equal(out.injectSteps?.length, 1);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.includes('Contiguous parent goal'));
    assert.ok(msg.includes('Child follow-up'));
    assert.equal(msg.includes('Unrelated secret task'), false);

    // workspacesOverlap requires non-empty sets on both sides
    assert.equal(workspacesOverlap(new Set(), new Set(['/workspace/app-a'])), false);
    assert.equal(workspacesOverlap(new Set(['/workspace/app-a']), new Set(['/workspace/app-a'])), true);

    // Poisoned cached ancestors (outside brainDir / symlink escape) are discarded & ties rejected
    const outsideFile = join(tmp, 'outside-secret.jsonl');
    writeJsonl(outsideFile, [{ step_index: 49, type: 'USER_INPUT', created_at: '2026-01-01T00:01:00.000Z', workspace_uris: ws, content: 'leak' }]);
    const cachedAncestors = resolveForkAncestors(childPath, [{ cid: 'cid-escape', path: outsideFile, min_step: 1, max_step: 49 }]);
    assert.equal(cachedAncestors.length, 1);
    assert.equal(cachedAncestors[0].cid, 'cid-parent');
    assert.equal(cachedAncestors[0].path, realpathSync(trueParentPath));

    const tiePath = join(brainDir, 'cid-parent-tie', '.system_generated', 'logs', 'transcript_full.jsonl');
    writeJsonl(tiePath, [
      { step_index: 1, type: 'USER_INPUT', created_at: '2026-01-01T00:00:10.000Z', workspace_uris: ws, content: '<USER_REQUEST>\nTie sibling\n</USER_REQUEST>' },
      { step_index: 49, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:01:00.000Z', input_tokens: 2_500 },
    ]);
    const symCandDir = join(brainDir, 'cid-sym');
    symlinkSync(join(tmp, 'outside-secret.jsonl'), symCandDir);
    assert.deepEqual(resolveForkAncestors(childPath, [{ cid: 'cid-parent', path: trueParentPath, min_step: 1, max_step: 49 }]), []);
  });

  it('skips hook when rehydrateEnabled is false and deduplicates agy-context markers', (t) => {
    const tmp = makeTempDir('ac-hook-opt1-');
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    mkdirSync(pluginData, { recursive: true });
    writeFileSync(join(pluginData, 'config.json'), JSON.stringify({ rehydrateEnabled: false }), 'utf8');
    const env = { ...process.env, PLUGIN_DATA: pluginData, AGY_AUTO_COMPACT_NO_NOTIFY: '1' };
    const spy = createNotifySpy();
    const tDisabled = join(tmp, 'brain', 'cid-disabled', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tDisabled, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nDisable hook check\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 10_000, cache_read_tokens: 400_000 },
      { step_index: 2, type: 'CHECKPOINT', content: 'cp' },
    ]);
    assert.deepEqual(runHook(JSON.stringify({ conversationId: 'cid-disabled', transcriptPath: tDisabled }), env, spy.deps), {});
    assert.equal(spy.notices.length, 0);
    assert.equal(existsSync(join(pluginData, 'rehydrate-state', 'cid-disabled.json')), false);

    writeFileSync(join(pluginData, 'config.json'), JSON.stringify({ rehydrateEnabled: true }), 'utf8');
    const tMarked = join(tmp, 'brain', 'cid-agy-ctx', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tMarked, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nAlready anchored by agy-context\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
      { step_index: 2, type: 'SYSTEM_MESSAGE', content: '[AGY-CONTEXT REHYDRATE v2 | checkpoint=2 | compactions=1]\nkept' },
    ]);
    assert.deepEqual(runHook(JSON.stringify({ conversationId: 'cid-agy-ctx', transcriptPath: tMarked }), env, spy.deps), {});
    assert.equal(spy.notices.length, 0);
  });
});

function statSyncSize(p) {
  return Buffer.byteLength(readFileSync(p, 'utf8'), 'utf8');
}

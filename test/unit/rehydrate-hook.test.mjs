import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { validateHooksManifest } from '../../scripts/install-guard.mjs';
import { runPrivacyScan } from '../../scripts/privacy-scan.mjs';
import { resolveDelegateGuardCli, runHook, sanitizeHookOutput } from '../../src/hook/pre-invocation.mjs';

const HOOK_SCRIPT = resolve(import.meta.dirname, '../../src/hook/pre-invocation.mjs');
const REPO_ROOT = resolve(import.meta.dirname, '../..');

function writeStubGuardCli(filePath, implSource) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, implSource, 'utf8');
}

describe('unit: thin PreInvocation delegate hook', () => {
  it('fails open, enforces metadata-free output sanitization, and honors disabled flags', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'ac-hook-thin-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    assert.deepEqual(sanitizeHookOutput({ injectSteps: [{ systemMessage: { systemMessage: 'ok', metadata: { boom: 1 } }, extra: 1 }] }), {
      injectSteps: [{ systemMessage: { systemMessage: 'ok' } }],
    });
    assert.deepEqual(sanitizeHookOutput({ injectSteps: [{ systemMessage: { systemMessage: '' } }] }), {});

    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    mkdirSync(pluginData, { recursive: true });
    writeFileSync(join(pluginData, 'config.json'), JSON.stringify({ mode: 'UNKNOWN', rehydrateEnabled: false }), 'utf8');

    const throwCli = join(tmp, 'guard', 'cli.mjs');
    writeStubGuardCli(
      throwCli,
      'export function runGuardHook() { throw new Error("must not run when disabled"); }\n',
    );
    const disabledEnv = { ...process.env, PLUGIN_DATA: pluginData, AGY_CONTEXT_GUARD_CLI: throwCli };
    assert.deepEqual(await runHook(JSON.stringify({ conversationId: 'cid-1', transcriptPath: '/tmp/t.jsonl' }), disabledEnv), {});

    writeFileSync(join(pluginData, 'config.json'), JSON.stringify({ rehydrateEnabled: true, notifications: { enabled: false } }), 'utf8');
    assert.deepEqual(await runHook('   ', { ...process.env, PLUGIN_DATA: pluginData, AGY_CONTEXT_GUARD_CLI: throwCli }), {});
    assert.deepEqual(await runHook(JSON.stringify({ conversationId: 'cid-err' }), { ...process.env, PLUGIN_DATA: pluginData, AGY_CONTEXT_GUARD_CLI: throwCli }), {});

    const metaCli = join(tmp, 'guard', 'meta.mjs');
    writeStubGuardCli(
      metaCli,
      'export function runGuardHook(_raw, env) {\n'
      + '  return { injectSteps: [{ systemMessage: { systemMessage: `clean:${env.AGY_CONTEXT_NO_NOTIFY || "0"}`, metadata: { leak: "1" } }, extraKey: true }] };\n'
      + '}\n',
    );
    const sanitizedOut = await runHook(JSON.stringify({ conversationId: 'cid-meta' }), {
      ...process.env,
      PLUGIN_DATA: pluginData,
      AGY_CONTEXT_GUARD_CLI: metaCli,
    });
    assert.equal(sanitizedOut.injectSteps.length, 1);
    assert.deepEqual(sanitizedOut, { injectSteps: [{ systemMessage: { systemMessage: 'clean:1' } }] });

    const rejectCli = join(tmp, 'guard', 'reject.mjs');
    writeStubGuardCli(rejectCli, 'export async function runGuardHook() { throw new Error("async fail"); }\n');
    assert.deepEqual(await runHook(JSON.stringify({ conversationId: 'cid-rej' }), { ...process.env, PLUGIN_DATA: pluginData, AGY_CONTEXT_GUARD_CLI: rejectCli }), {});

    const arrayCli = join(tmp, 'guard', 'arr.mjs');
    writeStubGuardCli(arrayCli, 'export function runGuardHook() { return ["bad"]; }\n');
    assert.deepEqual(await runHook(JSON.stringify({ conversationId: 'cid-arr' }), { ...process.env, PLUGIN_DATA: pluginData, AGY_CONTEXT_GUARD_CLI: arrayCli }), {});

    assert.deepEqual(
      await runHook(JSON.stringify({ conversationId: 'cid-miss' }), {
        ...process.env,
        PLUGIN_DATA: pluginData,
        AGY_CONTEXT_GUARD_CLI: join(tmp, 'missing.mjs'),
      }),
      {},
    );
  });

  it('rejects relative/symlinked delegate paths, supports symlinked CLI entry, and validates disabled hooks.json', async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'ac-hook-del-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));

    assert.equal(resolveDelegateGuardCli({ AGY_CONTEXT_GUARD_CLI: './relative/cli.mjs' }), null);

    const pluginData = join(tmp, 'plugin_data', 'agy-auto-compact');
    mkdirSync(pluginData, { recursive: true });
    writeFileSync(join(pluginData, 'config.json'), JSON.stringify({ rehydrateEnabled: true }), 'utf8');

    const realCli = join(tmp, 'real', 'cli.mjs');
    writeStubGuardCli(
      realCli,
      'export async function runGuardHook(raw, env) {\n'
      + '  const p = JSON.parse(raw);\n'
      + '  return { injectSteps: [{ systemMessage: { systemMessage: `ok:${p.conversationId}:${env.AGY_CONTEXT_NO_NOTIFY || "0"}` } }] };\n'
      + '}\n',
    );
    const symCli = join(tmp, 'sym-cli.mjs');
    symlinkSync(realCli, symCli);
    assert.equal(resolveDelegateGuardCli({ AGY_CONTEXT_GUARD_CLI: symCli }), null);

    const symDir = join(tmp, 'sym-dir');
    symlinkSync(join(tmp, 'real'), symDir);
    assert.equal(resolveDelegateGuardCli({ AGY_CONTEXT_GUARD_CLI: join(symDir, 'cli.mjs') }), null);
    assert.equal(resolveDelegateGuardCli({ AGY_CONTEXT_GUARD_CLI: realCli }), realCli);

    const env = {
      ...process.env,
      PLUGIN_DATA: pluginData,
      AGY_CONTEXT_GUARD_CLI: realCli,
      AGY_AUTO_COMPACT_NO_NOTIFY: '1',
    };
    const res = await runHook(JSON.stringify({ conversationId: 'cid-d1' }), env);
    assert.equal(res.injectSteps.length, 1);
    assert.equal('metadata' in res.injectSteps[0].systemMessage, false);
    assert.equal(res.injectSteps[0].systemMessage.systemMessage, 'ok:cid-d1:1');

    const symHook = join(tmp, 'sym-pre-invocation.mjs');
    symlinkSync(HOOK_SCRIPT, symHook);
    const symCliProc = spawnSync(process.execPath, [symHook], {
      input: JSON.stringify({ conversationId: 'cid-sym-hook' }),
      encoding: 'utf8',
      env: { ...env, AGY_CONTEXT_GUARD_CLI: join(tmp, 'missing.mjs') },
    });
    assert.equal(symCliProc.status, 0);
    assert.equal(symCliProc.stdout.trim(), '{}');

    const hooksManifest = validateHooksManifest(join(REPO_ROOT, 'hooks.json'));
    assert.equal(hooksManifest['agy-auto-compact'].enabled, false);
    const scan = runPrivacyScan(REPO_ROOT);
    assert.equal(scan.status, 'PASS');
  });
});

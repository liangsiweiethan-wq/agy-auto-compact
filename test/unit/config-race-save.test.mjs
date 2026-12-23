import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { loadConfigSafe, writeConfigAtomic } from '../../src/shared/config.mjs';
import { fileStatesEqual, snapshotFileState, writeFileAtomic } from '../../src/shared/util.mjs';
import { createFakeClock } from '../helpers/fake-clock.mjs';
import { FakeDocument, FakeEvent } from '../helpers/fake-dom.mjs';

const APP_JS_PATH = resolve(import.meta.dirname, '../../src/ui/assets/app.js');

function bootApp({ fetchImpl, startTime = 5_000_000 } = {}) {
  const clock = createFakeClock(startTime);
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  root.id = 'agy-ac-app';
  doc.body.appendChild(root);
  const sandbox = {
    document: doc,
    location: { search: '' },
    navigator: { language: 'en-US', clipboard: { writeText: async () => {} } },
    URLSearchParams,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Date: { now: () => clock.now() },
    fetch: fetchImpl,
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(APP_JS_PATH, 'utf8'), sandbox, { filename: 'app.js' });
  return { clock, doc };
}

describe('unit: config race CAS protection and app.js sequential save honesty', () => {
  it('app.js rolls back failed 409 fields and preserves Save failed across a later unrelated save', async () => {
    const serverCfg = { mode: 'idle-auto', maxAutoCompactions: 0, percentThreshold: 60 };
    const { clock, doc } = bootApp({
      fetchImpl: async (url, init = {}) => {
        if (init.method === 'POST' && url === '/api/config') {
          const patch = JSON.parse(init.body);
          if ('mode' in patch) {
            return { ok: false, status: 409, json: async () => ({ ok: false, error: 'config-concurrent-modification' }) };
          }
          Object.assign(serverCfg, patch);
          return { ok: true, status: 200, json: async () => ({ ok: true, config: { ...serverCfg } }) };
        }
        return { ok: true, status: 200, json: async () => ({ config: { ...serverCfg }, sessions: [], outbox: [] }) };
      },
    });
    await clock.flushMicrotasks();

    const selectedMode = () => doc.querySelector('[data-testid="agy-ac-cfg-mode"]').children.find(o => o.selected)?.getAttribute('value');
    const modeSel = doc.querySelector('[data-testid="agy-ac-cfg-mode"]');
    modeSel.value = 'off';
    modeSel.dispatchEvent(new FakeEvent('change'));
    await clock.advanceAsync(360);
    assert.equal(doc.querySelector('[data-testid="agy-ac-save-status"]').textContent, 'Save failed');
    assert.equal(selectedMode(), 'idle-auto');

    const maxIn = doc.querySelector('[data-testid="agy-ac-cfg-max-auto"]');
    maxIn.value = '1';
    maxIn.dispatchEvent(new FakeEvent('input'));
    await clock.advanceAsync(360);
    assert.equal(doc.querySelector('[data-testid="agy-ac-save-status"]').textContent, 'Save failed');
    assert.equal(selectedMode(), 'idle-auto');
    assert.equal(doc.querySelector('[data-testid="agy-ac-cfg-max-auto"]').value, '1');
    assert.equal(serverCfg.mode, 'idle-auto');
    assert.equal(serverCfg.maxAutoCompactions, 1);
  });

  it('app.js times out stalled response body reads and unblocks subsequent saves', async () => {
    let postCall = 0;
    const { clock, doc } = bootApp({
      fetchImpl: async (url, init = {}) => {
        if (init.method === 'POST' && url === '/api/config') {
          postCall += 1;
          if (postCall === 1) {
            return { ok: true, status: 200, json: () => new Promise(() => {}) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, config: { mode: 'confirm', maxAutoCompactions: 0 } }) };
        }
        return { ok: true, status: 200, json: async () => ({ config: { mode: 'idle-auto', maxAutoCompactions: 0 }, sessions: [], outbox: [] }) };
      },
    });
    await clock.flushMicrotasks();

    const modeSel = doc.querySelector('[data-testid="agy-ac-cfg-mode"]');
    modeSel.value = 'off';
    modeSel.dispatchEvent(new FakeEvent('change'));
    await clock.advanceAsync(360);
    assert.equal(doc.querySelector('[data-testid="agy-ac-save-status"]').textContent, 'Saving…');

    await clock.advanceAsync(10_500);
    assert.equal(doc.querySelector('[data-testid="agy-ac-save-status"]').textContent, 'Save failed');
    assert.equal(doc.querySelector('[data-testid="agy-ac-cfg-mode"]').children.find(o => o.selected)?.getAttribute('value'), 'idle-auto');

    const modeSel2 = doc.querySelector('[data-testid="agy-ac-cfg-mode"]');
    modeSel2.value = 'confirm';
    modeSel2.dispatchEvent(new FakeEvent('change'));
    await clock.advanceAsync(360);
    assert.equal(doc.querySelector('[data-testid="agy-ac-save-status"]').textContent, 'Saved');
    assert.equal(postCall, 2);
  });

  it('writeConfigAtomic rejects concurrent edits before rename, including same-mtime content changes', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-ac-cas-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = join(dir, 'config.json');
    const initial = writeConfigAtomic(cfgPath, { mode: 'confirm', maxAutoCompactions: 0 });
    const loaded = loadConfigSafe(cfgPath);
    assert.equal(loaded.ok, true);
    assert.equal(fileStatesEqual(loaded.fileState, snapshotFileState(cfgPath)), true);

    const origStat = statSync(cfgPath);
    const externalText = JSON.stringify({ mode: 'off', maxAutoCompactions: 0 }, null, 2) + '\n';
    writeFileSync(cfgPath, externalText, 'utf8');
    utimesSync(cfgPath, origStat.atime, origStat.mtime);

    assert.throws(
      () => writeConfigAtomic(cfgPath, { ...initial.config, percentThreshold: 50 }, { expectedState: loaded.fileState }),
      err => err?.code === 'CONFIG_CONCURRENT_MODIFICATION',
    );
    assert.equal(readFileSync(cfgPath, 'utf8'), externalText);
    assert.deepEqual(readdirSync(dir).filter(name => name.includes('.ac.tmp.')), []);

    let hookRan = false;
    assert.throws(
      () => writeFileAtomic(cfgPath, 'overwrite\n', 0o600, {
        beforeRename() {
          hookRan = true;
          throw Object.assign(new Error('abort-rename'), { code: 'ABORT_RENAME' });
        },
      }),
      err => err?.code === 'ABORT_RENAME',
    );
    assert.equal(hookRan, true);
    assert.equal(readFileSync(cfgPath, 'utf8'), externalText);
    assert.deepEqual(readdirSync(dir).filter(name => name.includes('.ac.tmp.')), []);

    for (const badState of [null, undefined, {}]) {
      assert.throws(
        () => writeConfigAtomic(cfgPath, { ...initial.config, percentThreshold: 45 }, { expectedState: badState }),
        err => err?.code === 'CONFIG_CONCURRENT_MODIFICATION',
      );
    }
    assert.equal(readFileSync(cfgPath, 'utf8'), externalText);

    const dirAsCfg = join(dir, 'unreadable.json');
    mkdirSync(dirAsCfg);
    const failedSnap = loadConfigSafe(dirAsCfg);
    assert.equal(failedSnap.ok, false);
    assert.equal(failedSnap.error, 'CONFIG_SNAPSHOT_ERROR');
  });
});

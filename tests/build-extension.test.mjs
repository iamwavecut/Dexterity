import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('Firefox builds without model assets and leaves Chrome output alone', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dexterity-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['tools/build_extension.mjs', 'extension', 'runtime/src', 'LICENSE', 'NOTICE']) {
    cpSync(new URL('../' + name, import.meta.url), join(root, name), { recursive: true });
  }
  const build = (...args) => execFileSync(process.execPath, ['tools/build_extension.mjs', ...args], { cwd: root, stdio: 'pipe' });
  const manifest = dir => JSON.parse(readFileSync(join(root, dir, 'manifest.json'), 'utf8'));
  const preview = 'dist/extension-firefox';
  build('--target', 'firefox');
  const ff = manifest(preview);
  assert.deepEqual(ff.permissions, ['storage', 'unlimitedStorage', 'activeTab', 'scripting']);
  assert.equal(ff.host_permissions, undefined);
  for (const file of [ff.sidebar_action.default_panel, ...ff.background.scripts, 'engine.js', 'session.js', 'firefox.js', 'firefox-input.js', 'runtime/model.js']) {
    assert.ok(existsSync(join(root, preview, file)));
  }
  assert.equal(existsSync(join(root, preview, 'assets/tokenizer.json')), false);

  mkdirSync(join(root, '.cache/web'), { recursive: true });
  writeFileSync(join(root, '.cache/web/tokenizer.json'), '{"vocab":["a","b","ab"],"merges":["a b"],"added":[]}');
  build('custom-ff', '--target', 'firefox');
  const asset = name => JSON.parse(readFileSync(join(root, 'custom-ff/assets', name)));
  assert.deepEqual(asset('tokenizer.json'), { vocab: ['a', 'b', 'ab'], added: [] });
  assert.deepEqual(asset('merges.json'), ['a b']);
  assert.deepEqual(manifest('custom-ff'), ff);
  build('custom');
  assert.equal(manifest('custom').background.service_worker, 'background.js');
  assert.equal(existsSync(join(root, 'custom/manifest.firefox.json')), false);
  assert.equal(existsSync(join(root, 'dist/extension')), false);
  assert.throws(() => build('custom', '--target', 'typo'), /Usage/);
  assert.ok(existsSync(join(root, 'custom/assets/tokenizer.json')));

  // Chromium exposes browser.runtime without getManifest in offscreen documents.
  globalThis.browser = { runtime: {} };
  t.after(() => { delete globalThis.browser; });
  t.mock.method(globalThis, 'fetch', async url => new Response(readFileSync(url)));
  for (const dir of ['custom', 'custom-ff']) {
    const { readTokenizer } = await import(pathToFileURL(join(root, dir, 'engine.js')));
    const tokenizer = await readTokenizer();
    assert.deepEqual(tokenizer.bpe('ab'), [2]);
  }
});

test('Firefox opens the sidebar and cannot start the Chromium CDP controller', async t => {
  let click, opened = false;
  const event = { addListener() {} };
  globalThis.browser = {
    runtime: { onStartup: event, onMessage: event },
    storage: { onChanged: event },
    action: { onClicked: { addListener(fn) { click = fn; } } },
    sidebarAction: { open() { opened = true; } },
  };
  t.after(() => { delete globalThis.browser; delete globalThis.dexterity; });
  await import('../extension/background.js');
  click();
  assert.equal(opened, true);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(globalThis.dexterity.start({ tabId: 1 }), /trusted input/);
    assert.equal(globalThis.dexterity.run, null);
  }
});

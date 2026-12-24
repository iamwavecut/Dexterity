import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('one version everywhere, and no more permissions than the store texts explain', () => {
  const read = name => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')), chrome = read('extension/manifest.json'), { version } = read('package.json');
  assert.deepEqual([chrome.version, read('extension/manifest.firefox.json').version, read('package-lock.json').version, read('package-lock.json').packages[''].version], Array(4).fill(version));
  assert.deepEqual(chrome.permissions, ['tabCapture', 'offscreen', 'debugger', 'storage', 'unlimitedStorage', 'sidePanel', 'scripting', 'activeTab']);
  assert.ok(chrome.description.length <= 132); // the limit of the Chrome Web Store
});

test('each build has every module that its files import', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dexterity-imports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['tools/build_extension.mjs', 'extension', 'runtime/src', 'LICENSE', 'NOTICE']) cpSync(new URL('../' + name, import.meta.url), join(root, name), { recursive: true });
  mkdirSync(join(root, '.cache/web'), { recursive: true });
  writeFileSync(join(root, '.cache/web/tokenizer.json'), '{"vocab":[],"merges":[],"added":[]}');
  for (const target of ['chrome', 'firefox']) {
    const out = join(root, target), seen = new Set();
    execFileSync(process.execPath, ['tools/build_extension.mjs', target, '--target', target], { cwd: root, stdio: 'pipe' });
    const visit = file => {
      if (seen.has(file)) return;
      seen.add(file);
      assert.ok(existsSync(file), `${target}: ${file} is missing`);
      const text = readFileSync(file, 'utf8');
      // loaded only when needed: the planner is not in Firefox, and firefox.js not in Chromium
      for (const [, name] of text.matchAll(/(?:^import [^;]*?from |^export [^;]*?from |import\(|new URL\()'(\.[^']+\.js)'/gm)) if (!name.endsWith(target === 'firefox' ? '/decision.js' : '/firefox.js')) visit(join(file, '..', name));
    };
    for (const entry of ['background.js', 'panel.js', 'weights-worker.js', ...(target === 'chrome' ? ['offscreen.js'] : ['firefox.js'])]) visit(join(out, entry));
    assert.ok(seen.size > 15);
    const unused = readdirSync(out).filter(f => f.endsWith('.js') && !seen.has(join(out, f)));
    // scripts of a page and of the panel's document
    assert.deepEqual(unused.sort(), ['mascot.js', 'mouse.js', 'overlay.js', ...(target === 'chrome' ? ['page.js'] : ['firefox-input.js'])].sort(), target);
  }
});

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
    runtime: { onStartup: event, onMessage: event, getURL: path => `moz-extension://id/${path}` },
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

test('the click on the icon opens the side panel itself, or the tab gives no video', async t => {
  const calls = [], listeners = {}, event = name => ({ addListener(f) { listeners[name] = f; } });
  globalThis.chrome = {
    runtime: { onStartup: event('startup'), onInstalled: event('installed'), onMessage: event('message'), getURL: path => `chrome-extension://id/${path}` },
    storage: { onChanged: event('storage') },
    action: { onClicked: event('click') },
    sidePanel: { setPanelBehavior: async o => { calls.push(o); }, open: async o => { calls.push(o); } },
  };
  t.after(() => { delete globalThis.chrome; delete globalThis.dexterity; });
  await import('../extension/background.js?chromium');
  listeners.installed(); listeners.click({ id: 3, windowId: 7 });
  assert.deepEqual(calls, [{ openPanelOnActionClick: false }, { windowId: 7 }]);
});

test('smooth motion queues the mouse release before the next line starts typing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dexterity-session-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(new URL('../extension', import.meta.url), root, { recursive: true });
  cpSync(new URL('../runtime/src', import.meta.url), join(root, 'runtime'), { recursive: true });
  const { Session } = await import(pathToFileURL(join(root, 'session.js')));
  const events = [];
  const session = new Session({
    width: 800, height: 600, start: [400, 300], motion: 'smooth', cursor: 'dexter', capture: 'cdp',
    instructions: [{ text: 'Click the field', endRule: 'release' }, { text: 'Type "abc"', endRule: 'release' }],
  }, null, msg => {
    if (msg.type === 'mouse') events.push(msg.command.left ? 'down' : 'up');
    if (msg.type === 'keys') events.push('type');
    return Promise.resolve({ ok: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  session.running = true;
  session.meter = { ticks: 0 };
  session.clock = [{ frame: 0, at: performance.now(), tick: 1000 / 30 }];
  session.player.takeStep([[0.5, 0.5, 1, 0, 0], [0.5, 0.5, 0, 0, 0]], 0);
  session.playFrame(0);
  t.mock.timers.tick(33);
  session.playFrame(1);
  assert.deepEqual(events, ['down']);
  t.mock.timers.tick(100);
  assert.deepEqual(events, ['down', 'up', 'type']);
  session.running = false;
});

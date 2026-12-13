import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Firefox builds without model assets and leaves Chrome output alone', t => {
  const root = mkdtempSync(join(tmpdir(), 'dexterity-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['tools/build_extension.mjs', 'extension', 'runtime/src']) {
    cpSync(new URL('../' + name, import.meta.url), join(root, name), { recursive: true });
  }
  const build = (...args) => execFileSync(process.execPath, ['tools/build_extension.mjs', ...args], { cwd: root, stdio: 'pipe' });
  const manifest = dir => JSON.parse(readFileSync(join(root, dir, 'manifest.json'), 'utf8'));
  const preview = 'dist/extension-firefox';
  build('--target', 'firefox');
  const ff = manifest(preview);
  assert.deepEqual(ff.permissions, ['storage']);
  assert.equal(ff.host_permissions, undefined);
  for (const file of [ff.sidebar_action.default_panel, ...ff.background.scripts]) {
    assert.ok(existsSync(join(root, preview, file)));
  }
  assert.equal(existsSync(join(root, preview, 'offscreen.js')), false);

  mkdirSync(join(root, '.cache/web'), { recursive: true });
  writeFileSync(join(root, '.cache/web/tokenizer.json'), '{}');
  build('custom');
  assert.equal(manifest('custom').background.service_worker, 'background.js');
  assert.equal(existsSync(join(root, 'custom/firefox')), false);
  assert.equal(existsSync(join(root, 'dist/extension')), false);
  assert.throws(() => build('custom', '--target', 'typo'), /Usage/);
  assert.ok(existsSync(join(root, 'custom/assets/tokenizer.json')));
});

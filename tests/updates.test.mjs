import test from 'node:test';
import assert from 'node:assert/strict';
import { latestZip, newer, setupUpdates } from '../extension/updates.js';

function release(version, firefox = false) {
  const name = `dexterity-${firefox ? 'firefox-' : ''}${version}.zip`;
  return { tag_name: 'v' + version, assets: [{ name, state: 'uploaded', size: 512 }] };
}

test('choose the latest published ZIP for this browser by numeric version', () => {
  const pending = release('1.0.0');
  pending.assets[0].state = 'open';
  const releases = [pending, { ...release('2.0.0'), draft: true }, { ...release('3.0.0'), prerelease: true },
    release('0.2.10'), release('0.2.11', true), release('0.2.9')];
  assert.deepEqual(latestZip(releases, false), { version: '0.2.10',
    url: 'https://github.com/iamwavecut/Dexterity/releases/download/v0.2.10/dexterity-0.2.10.zip' });
  assert.equal(latestZip(releases, true).version, '0.2.11');
  assert.equal(latestZip([release('0.2.0')], true), null);
  assert.equal(newer('0.2.0', '0.2.0.0'), false);
  assert.equal(newer('0.2.0', '0.2.1'), false);
});

test('store and unknown installations keep update controls hidden', async () => {
  for (const installType of ['normal', 'admin', 'other', undefined]) {
    const section = { hidden: true };
    await setupUpdates({ management: { getSelf: async () => ({ installType }) } }, section);
    assert.ok(section.hidden);
  }
  await setupUpdates({}, null);
});

test('a manual install checks only on click and clears a stale link on error', async t => {
  const nodes = { span: {}, button: {}, a: { removeAttribute(name) { delete this[name]; } }, '[role=status]': {} };
  const section = { hidden: true, querySelector: key => nodes[key] };
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json([release('0.2.1', true)]));
  await setupUpdates({ management: { getSelf: async () => ({ installType: 'development' }) },
    runtime: { getManifest: () => ({ version: '0.2.0', sidebar_action: {} }) } }, section);
  assert.equal(section.hidden, false);
  assert.equal(request.mock.callCount(), 0);
  await nodes.button.onclick();
  assert.match(nodes.a.href, /dexterity-firefox-0\.2\.1\.zip$/);
  assert.equal(nodes.a.hidden, false);
  request.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  await nodes.button.onclick();
  assert.equal(nodes.a.href, undefined);
  assert.equal(nodes.a.hidden, true);
  assert.equal(nodes.button.disabled, false);
});

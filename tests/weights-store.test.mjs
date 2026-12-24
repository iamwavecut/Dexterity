// The storage of the weights with an in-memory file system and server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFile, download, finish, partial, partName, MODEL, PLANNER, remove, stored } from '../extension/weights.js';

function storage() {
  const files = new Map();
  const handle = name => ({
    getFile: async () => new File([files.get(name)], name),
    createWritable: async ({ keepExistingData } = {}) => {
      let data = keepExistingData ? files.get(name) : new Uint8Array(0), at = 0;
      return {
        seek: async n => { at = n; },
        write: async v => { const next = new Uint8Array(Math.max(data.length, at + v.length)); next.set(data); next.set(v, at); data = next; at += v.length; },
        close: async () => { files.set(name, data); },
      };
    },
    move: async to => { files.set(to, files.get(name)); files.delete(name); },
  });
  const dir = {
    getFileHandle: async (name, { create } = {}) => { if (!files.has(name)) { if (!create) throw new Error('NotFound'); files.set(name, new Uint8Array(0)); } return handle(name); },
    removeEntry: async name => { if (!files.delete(name)) throw new Error('NotFound'); },
    keys: async function* () { yield* [...files.keys()]; },
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => dir } } });
  return files;
}
const bundle = (fill, meta = {}) => {
  const b = new Uint8Array(200).fill(fill), header = new TextEncoder().encode(JSON.stringify({ tensors: {}, meta }));
  b.set(new TextEncoder().encode('DXTBNDL1'));
  new DataView(b.buffer).setUint32(8, header.length, true);
  b.set(header, 12);
  return b;
};
// Serves `data`, honours Range, and can break off after `limit` bytes.
function serve(data, limit = Infinity) {
  globalThis.fetch = async (_, { headers = {} } = {}) => {
    const from = Number(/bytes=(\d+)-/.exec(headers.Range ?? '')?.[1] ?? 0), body = data.slice(from);
    const stream = new ReadableStream({ start(c) { c.enqueue(body.slice(0, limit)); c.close(); } });
    return new Response(stream, { status: from ? 206 : 200, headers: { 'content-length': String(body.length) } });
  };
}

test('a stopped download goes on, but never into a part of another file', async () => {
  const files = storage(), working = bundle(1), a = bundle(2), b = bundle(3);
  files.set('dexter.bin', working);
  files.set('dexter.bin.part', new Uint8Array(50)); // of release 0.2.1
  serve(a, 80);
  await assert.rejects(download('https://a/w.bin'), /stopped/);
  assert.deepEqual([...files.keys()].sort(), ['dexter.bin', partName('https://a/w.bin')].sort());
  serve(b);
  await download('https://b/w.bin');
  await finish({ strict: false, url: 'https://b/w.bin' });
  assert.deepEqual(files.get('dexter.bin'), b);
  serve(a, 80);
  await assert.rejects(download('https://a/w.bin'), /stopped/);
  serve(a);
  assert.equal(await download('https://a/w.bin'), 200);
  await finish({ strict: false, url: 'https://a/w.bin' });
  assert.deepEqual([...files], [['dexter.bin', a]]);
});

test('a source that does not answer or is no weights file keeps the part of another one', async () => {
  const files = storage(), a = bundle(2);
  serve(a, 80);
  await assert.rejects(download('https://a/w.bin'), /stopped/);
  globalThis.fetch = async () => new Response('', { status: 404 });
  await assert.rejects(download('https://typo/w.bin'), /404/);
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  await assert.rejects(download('https://b/w.bin'), /offline/);
  await assert.rejects(copyFile(new File(['not weights'], 'x.bin')), /not a Dexterity weights file/);
  assert.deepEqual([...files.keys()], [partName('https://a/w.bin')]);
  assert.equal(files.get(partName('https://a/w.bin')).length, 80);
});

test('a complete part is not downloaded again', async () => {
  const files = storage();
  files.set(partName(MODEL.url), { length: MODEL.bytes });
  const { File } = globalThis;
  globalThis.File = class { constructor([d]) { this.size = d.length; } };
  globalThis.fetch = async () => assert.fail('no request expected');
  try { assert.equal(await download(MODEL.url), MODEL.bytes); } finally { globalThis.File = File; }
});

test('a wrong file leaves the stored weights alone', async () => {
  const files = storage(), working = bundle(1);
  files.set('dexter.bin', working);
  serve(new TextEncoder().encode('<!doctype html>not weights'));
  await download('https://a/w.bin');
  await assert.rejects(finish({ strict: false, url: 'https://a/w.bin' }), /not a Dexterity weights file/);
  serve(bundle(4));
  await download(MODEL.url);
  assert.equal(await partial(), 200);
  await assert.rejects(finish({ strict: true, url: MODEL.url }), /SHA-256/);
  assert.deepEqual([...files], [['dexter.bin', working]]);
  assert.equal((await stored()).bytes, 200);
});

test('the two models keep apart: files, parts and kinds', async () => {
  const files = storage(), dexter = bundle(1), planner = bundle(2, { kind: 'decision' });
  files.set('dexter.bin', dexter);
  serve(dexter, 80);
  await assert.rejects(download('https://a/w.bin'), /stopped/);
  serve(planner);
  await download('https://a/w.bin', {}, PLANNER); // the same address, another model
  await finish({ strict: false, url: 'https://a/w.bin' }, PLANNER);
  assert.deepEqual([...files.keys()].sort(), ['dexter.bin', 'planner.bin', partName('https://a/w.bin')].sort());
  assert.deepEqual(files.get('planner.bin'), planner);
  await assert.rejects(copyFile(new File([planner], 'p.bin')), /not a Dexterity weights file/);
  await assert.rejects(copyFile(new File([dexter], 'd.bin'), {}, PLANNER), /not a Dexterity weights file/);
  await remove(PLANNER);
  assert.deepEqual([...files.keys()].sort(), ['dexter.bin', partName('https://a/w.bin')].sort());
  assert.equal(await stored(PLANNER), null);
});

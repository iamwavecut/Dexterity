// The storage of the weights with an in-memory file system and server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFile, download as get, finish, partial, partName, MODEL, PLANNER, remove, stored, sweep } from '../extension/weights.js';

const download = (url, options, model) => get(url, { retryMs: 0, ...options }, model);

function storage() {
  const files = new Map(), open = new Set();
  const put = (data, v, at) => { const next = new Uint8Array(Math.max(data.length, at + v.length)); next.set(data); next.set(v, at); return next; };
  const handle = name => ({
    getFile: async () => new File([files.get(name)], name),
    createWritable: async () => { // a new file; it appears when it is closed
      let data = new Uint8Array(0);
      return new WritableStream({ write(v) { data = put(data, v, data.length); }, close() { files.set(name, data); } });
    },
    createSyncAccessHandle: async () => {
      if (open.has(name)) throw new DOMException('Access Handles cannot be created', 'NoModificationAllowedError');
      open.add(name);
      return {
        getSize: () => files.get(name).length,
        truncate: n => { files.set(name, put(new Uint8Array(0), files.get(name).slice(0, n), 0)); },
        write: (v, { at }) => { files.set(name, put(files.get(name), v, at)); return v.length; },
        flush() {}, close() { open.delete(name); },
      };
    },
    move: async to => { files.set(to, files.get(name)); files.delete(name); },
  });
  const dir = {
    getFileHandle: async (name, { create } = {}) => { if (!files.has(name)) { if (!create) throw new Error('NotFound'); files.set(name, new Uint8Array(0)); } return handle(name); },
    removeEntry: async name => { if (open.has(name)) throw new DOMException('busy', 'NoModificationAllowedError'); if (!files.delete(name)) throw new Error('NotFound'); },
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
// Serves `data` and honours Range. `limits`: the bytes that each request gives before the connection
// breaks; after the last one there is no connection. Without limits every request goes through.
function serve(data, limits = null, headers = {}) {
  const asked = [];
  globalThis.fetch = async (_, { headers: { Range } = {} } = {}) => {
    const limit = limits ? limits[asked.length] : Infinity, from = Number(/bytes=(\d+)-/.exec(Range ?? '')?.[1] ?? 0), body = data.slice(from);
    asked.push(from);
    if (limit === undefined) throw new TypeError('Failed to fetch');
    const stream = new ReadableStream({ start(c) { c.enqueue(body.slice(0, limit)); if (limit < body.length) return; c.close(); }, pull(c) { if (limit < body.length) c.error(new TypeError('network error')); } });
    return new Response(stream, { status: from ? 206 : 200, headers: { 'content-length': String(body.length), ...headers } });
  };
  return asked;
}

test('a stopped download goes on, but never into a part of another file', async () => {
  const files = storage(), working = bundle(1), a = bundle(2), b = bundle(3);
  files.set('dexter.bin', working);
  files.set('dexter.bin.part', new Uint8Array(50)); // of release 0.2.1
  serve(a, [80]);
  await assert.rejects(download('https://a/w.bin'), /Failed to fetch/);
  assert.deepEqual([...files.keys()].sort(), ['dexter.bin', partName('https://a/w.bin')].sort());
  serve(b);
  await download('https://b/w.bin');
  await finish({ strict: false, url: 'https://b/w.bin' });
  assert.deepEqual(files.get('dexter.bin'), b);
  serve(a, [80]);
  await assert.rejects(download('https://a/w.bin'), /Failed to fetch/);
  serve(a);
  assert.equal(await download('https://a/w.bin'), 200);
  await finish({ strict: false, url: 'https://a/w.bin' });
  assert.deepEqual([...files], [['dexter.bin', a]]);
});

test('a source that does not answer or is no weights file keeps the part of another one', async () => {
  const files = storage(), a = bundle(2);
  serve(a, [80]);
  await assert.rejects(download('https://a/w.bin'), /Failed to fetch/);
  globalThis.fetch = async () => new Response('', { status: 404 });
  await assert.rejects(download('https://typo/w.bin'), /404/);
  globalThis.fetch = async () => { throw new TypeError('offline'); };
  await assert.rejects(download('https://b/w.bin'), /offline/);
  await assert.rejects(copyFile(new File(['not weights'], 'x.bin')), /not a Dexterity weights file/);
  assert.deepEqual([...files.keys()], [partName('https://a/w.bin')]);
  assert.equal(files.get(partName('https://a/w.bin')).length, 80);
});

test('a connection that breaks goes on by itself', async () => {
  const files = storage(), a = bundle(5), asked = serve(a, [50, 0, 0, 30, Infinity]), seen = [];
  assert.equal(await download('https://a/w.bin', { onProgress: (done, total) => seen.push([done, total]) }), 200);
  assert.deepEqual(asked, [0, 50, 50, 50, 80]);
  assert.deepEqual(files.get(partName('https://a/w.bin')), a);
  assert.deepEqual(seen.at(-1), [200, 200]);
  serve(a, [50, 0, 0, 0, 0, 0, Infinity]); // no progress five times in a row
  await assert.rejects(download('https://c/w.bin'), /network error/);
});

test('a server that is too busy for a moment is asked again', async () => {
  const files = storage(), a = bundle(5), asked = serve(a, [80, Infinity]), answer = globalThis.fetch, statuses = [503, 429];
  globalThis.fetch = async (...x) => (asked.length && statuses.length ? new Response('', { status: statuses.shift() }) : answer(...x));
  assert.equal(await download('https://a/w.bin'), 200);
  assert.deepEqual([files.get(partName('https://a/w.bin')), asked], [a, [0, 80]]);
  const once = serve(a, [80]), cut = globalThis.fetch;
  globalThis.fetch = async (...x) => (once.length ? new Response('', { status: 503 }) : cut(...x));
  await assert.rejects(download('https://b/w.bin'), /^TypeError: HTTP 503$/);
  assert.equal(files.get(partName('https://b/w.bin')).length, 80);
});

test('another answer than the published file leaves its part alone', async () => {
  const files = storage(), part = partName(MODEL.url);
  files.set(part, new Uint8Array(100).fill(7));
  serve(new TextEncoder().encode('<h1>Sign in to the Wi-Fi</h1>'), null, { 'content-type': 'text/html' });
  await assert.rejects(download(MODEL.url), /something else than the file/);
  globalThis.fetch = async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('<h1>Sign in</h1>')); c.close(); } }), { headers: { 'content-type': 'text/html; charset=utf-8' } }); // no length
  await assert.rejects(download(MODEL.url), /something else than the file/);
  assert.deepEqual([files.size, files.get(part).length], [1, 100]);
});

test('one window at a time writes a part, and what a broken copy left goes', async () => {
  const files = storage(), a = bundle(6), name = partName('https://a/w.bin');
  let go;
  globalThis.fetch = async () => new Response(new ReadableStream({ start(c) { c.enqueue(a.slice(0, 100)); go ??= () => { c.enqueue(a.slice(100)); c.close(); }; } }), { headers: { 'content-length': '200' } });
  const first = download('https://a/w.bin');
  while (!files.get(name)?.length) await new Promise(r => setTimeout(r));
  await assert.rejects(download('https://a/w.bin'), { name: 'NoModificationAllowedError' });
  files.set('dexter.bin.0a1b2c3d.part.crswap', a); files.set('planner.bin.part', a);
  await sweep();
  assert.deepEqual([...files.keys()], [name]);
  go(); await first;
  assert.deepEqual(files.get(name), a);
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
  files.set(partName(MODEL.url), bundle(4));
  assert.equal(await partial(), 200);
  await assert.rejects(finish({ strict: true, url: MODEL.url }), /SHA-256/);
  assert.deepEqual([...files], [['dexter.bin', working]]);
  assert.equal((await stored()).bytes, 200);
});

test('the two models keep apart: files, parts and kinds', async () => {
  const files = storage(), dexter = bundle(1), planner = bundle(2, { kind: 'decision' });
  files.set('dexter.bin', dexter);
  serve(dexter, [80]);
  await assert.rejects(download('https://a/w.bin'), /Failed to fetch/);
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

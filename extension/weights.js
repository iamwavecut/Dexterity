// The weights of the two models in the extension's origin private file system (OPFS): what this machine
// can run, the download (resumable, with progress), the check of the file, and deletion. The functions
// take the model last; without one they mean Dexter-1. download() writes in place, so it needs a worker
// (weights-worker.js, started by downloads.js).

// The published weights. The address is where the Dexterity model card keeps them; another address
// or a local file also works (then the file is not checked against this hash).
export const MODEL = {
  name: 'Dexter-1 0.8B, 3-bit TCQ',
  file: 'dexter-tcq3-v2.bin',
  bytes: 337515584,
  sha256: 'bff861655154cd05ce25fca114bb241a93ee7e334de3ab94256af7a2a943f88b',
  url: 'https://huggingface.co/WaveCut/Dexterity/resolve/main/dexter-tcq3-v2.bin',
  base: 'https://huggingface.co/SteelmanLabs/Dexter-1-0.8B',
  license: 'Apache 2.0',
  store: 'dexter.bin', // its name in OPFS
};
// The planner: it picks the actions for a goal (planner.js).
export const PLANNER = {
  name: 'T-Decision-1 2B, 4-bit TCQ',
  file: 't-decision-1-2b-tcq4.bin',
  bytes: 892439808,
  sha256: 'f6a5a34105c8ce101c013b287dcded2b24582279833be292479b5c5f79a67686',
  url: 'https://huggingface.co/WaveCut/Dexterity/resolve/main/t-decision-1-2b-tcq4.bin',
  base: 'https://huggingface.co/t-tech/T-Decision-1-2B',
  license: 'Apache 2.0',
  store: 'planner.bin',
  kind: 'decision', // of its header; the Dexter-1 file has none
};
export const MODELS = { [MODEL.store]: MODEL, [PLANNER.store]: PLANNER };
// The first published file, dexter-tcq3.bin. It still works, but the runtime expands it to float16.
export const isFirstFile = w => w?.bytes === 337570304;
// The name of a part holds a hash of its source, so that a download never goes on from a part of
// another file.
export function partName(source, model = MODEL) {
  let h = 0x811C9DC5;
  for (const c of new TextEncoder().encode(source)) h = Math.imul(h ^ c, 0x01000193) >>> 0;
  return `${model.store}.${h.toString(16).padStart(8, '0')}.part`;
}
const LOCAL = 'local file';
const NOT_WEIGHTS = 'this is not a Dexterity weights file. Nothing was changed.';
const NOT_THE_FILE = 'the server sent something else than the file (a sign-in page of the network?). What came so far is kept.';
// Whether a file is a bundle for this model: the magic, and the kind in its JSON header.
async function isBundle(file, model) {
  if (await file.slice(0, 8).text() !== 'DXTBNDL1') return false;
  try {
    const length = new DataView(await file.slice(8, 12).arrayBuffer()).getUint32(0, true);
    return JSON.parse(await file.slice(12, 12 + length).text()).meta?.kind === model.kind;
  } catch { return false; }
}
const FLUSH_BYTES = 32 << 20, PROGRESS_MS = 200;
const TRIES = 5, RETRY_MS = 3000; // a connection that breaks: so often in a row, each time from where it broke

export const mb = bytes => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

// Where browsers have no WebGPU yet (github.com/gpuweb/gpuweb/wiki/Implementation-Status, December 2026).
async function gpuHint() {
  const platform = navigator.userAgentData?.platform ?? '';
  if (/firefox/i.test(navigator.userAgent)) return 'Firefox has WebGPU on Windows from version 141 and on Macs with Apple silicon from version 147.';
  if (platform === 'Linux') return 'On Linux, Chrome has WebGPU for Intel Gen12 or later and for NVIDIA on Wayland; other GPUs need start options (see the README).';
  if (platform === 'Windows' && (await navigator.userAgentData.getHighEntropyValues(['architecture']).catch(() => ({}))).architecture === 'arm') return 'On Windows ARM computers, turn on chrome://flags/#enable-unsafe-webgpu.';
  return 'Turn on graphics acceleration in the browser settings and restart the browser.';
}
// WebGPU on this machine: { ok, adapter, f16, needMB } or { ok: false, why }.
export async function checkDevice() {
  if (!navigator.gpu) return { ok: false, why: `This browser has no WebGPU here. ${await gpuHint()}` };
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (!adapter) return { ok: false, why: `WebGPU found no graphics adapter. ${await gpuHint()}` };
  const info = adapter.info || {};
  const f16 = adapter.features.has('shader-f16');
  return { ok: true, adapter: info.description || [info.vendor, info.architecture].filter(Boolean).join(' ') || 'GPU', f16, needMB: f16 ? 500 : 600 };
}

// A model on a lost GPU device (driver reset, sleep) is gone, and a run without memory cannot go on:
// both get the reason. The working memory is taken at the first step, after the checks of the load.
export function watchDevice({ gpu: { device } }, lost, noMemory) {
  device.lost?.then(({ reason }) => { if (reason !== 'destroyed') lost('failed: the GPU was reset. Start again.'); });
  device.addEventListener?.('uncapturederror', ({ error }) => { if (error.constructor.name === 'GPUOutOfMemoryError') noMemory('failed: not enough GPU memory. Close other tabs that use the GPU.'); });
}

// Free and used storage of this origin (bytes); whether the browser keeps it under storage pressure.
export async function checkStorage() {
  const est = await navigator.storage.estimate().catch(() => ({}));
  const persisted = await navigator.storage.persisted?.().catch(() => false);
  return { quota: est.quota || 0, usage: est.usage || 0, persisted };
}

async function root() { return navigator.storage.getDirectory(); }

// The stored weights: { bytes, at } or null.
export async function stored(model = MODEL) {
  try { const f = await (await (await root()).getFileHandle(model.store)).getFile(); return { bytes: f.size, at: f.lastModified }; } catch { return null; }
}
// A download that stopped part way: its size in bytes, or 0.
export async function partial(model = MODEL) {
  try { return (await (await (await root()).getFileHandle(partName(model.url, model))).getFile()).size; } catch { return 0; }
}
async function drop(dir, names) {
  const found = [];
  for await (const name of dir.keys()) if (names(name)) found.push(name);
  for (const name of found) await dir.removeEntry(name).catch(() => {}); // one that is being written stays
}
// Remove the parts of other sources.
const dropParts = (dir, model, keep) => drop(dir, name => name.startsWith(`${model.store}.`) && name !== keep);
// Remove what a copy that broke off left behind, and the parts of releases before 0.3.0 without a hash.
export async function sweep() {
  await root().then(dir => drop(dir, name => Object.keys(MODELS).some(store => name.startsWith(`${store}.`) && (name.endsWith('.crswap') || name === `${store}.part`)))).catch(() => {}); // Firefox has no storage in private windows
}

// Download `url` into OPFS (in a worker). onProgress(done, total, bytesPerSecond). A download that
// stopped goes on from where it stopped when the server takes a Range request, and so does one whose
// connection breaks. The parts of other sources stay until this one answers. Resolves to the stored size.
export async function download(url, { onProgress = () => {}, signal, retryMs = RETRY_MS } = {}, model = MODEL) {
  const dir = await root(), part = partName(url, model), published = url === model.url;
  const size = () => dir.getFileHandle(part).then(h => h.getFile()).then(f => f.size, () => 0);
  const t0 = performance.now(), start = await size();
  let done = start, total = 0, shown = -Infinity;
  if (published && done === model.bytes) return done; // complete, but the check did not finish

  // One request: from `done` to the end of the file, or to where the connection breaks.
  async function load() {
    let res = await fetch(url, { headers: done ? { Range: `bytes=${done}-` } : {}, signal });
    if (res.status === 416) { // the part does not fit the file at this address: start again
      await dir.removeEntry(part).catch(() => {});
      done = 0;
      res = await fetch(url, { signal });
    }
    if (res.status === 429 || res.status >= 500) throw new TypeError(`HTTP ${res.status}`); // it can pass, as a broken connection does
    if (!res.ok) throw new Error(res.status === 404 ? 'no file at this address (HTTP 404)' : `HTTP ${res.status}`);
    const from = res.status === 206 ? done : 0, length = Number(res.headers.get('content-length')) || 0;
    const all = length ? from + length : published ? model.bytes : 0;
    // the published file has one size; anything else would replace the part that is here
    if (published && (all !== model.bytes || /^text\/html/i.test(res.headers.get('content-type') ?? ''))) { await res.body?.cancel(); throw new Error(NOT_THE_FILE); }
    total = all; done = from;
    await dropParts(dir, model, part);
    const file = await (await dir.getFileHandle(part, { create: true })).createSyncAccessHandle();
    let flushed = done;
    try {
      if (file.getSize() !== done) file.truncate(done);
      for (const reader = res.body.getReader(); ;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        // Chromium does not throw on a full disk, it returns another number
        if (file.write(value, { at: done }) !== value.byteLength) throw new Error('the disk is full. What came so far is kept.');
        done += value.byteLength;
        if (done - flushed >= FLUSH_BYTES) { file.flush(); flushed = done; }
        const now = performance.now();
        if (now - shown >= PROGRESS_MS || done === total) { shown = now; onProgress(done, total, (done - start) / Math.max(0.001, (now - t0) / 1000)); }
      }
      file.flush();
    } finally { file.close(); } // what came is kept, for the next try
  }

  for (let tries = 0, before = -1; ;) {
    try {
      await load();
      if (!total || done === total) return done;
      throw new TypeError(`the download stopped at ${mb(done)} of ${mb(total)}`);
    } catch (e) {
      if (signal?.aborted || !(e instanceof TypeError)) throw e; // a TypeError: no connection, or a broken one
      tries = done > before ? 1 : tries + 1; before = done;
      if (tries > TRIES || !done) throw e;
      await new Promise(r => setTimeout(r, retryMs));
    }
  }
}

// Copy a local file into OPFS (as the part file). onProgress(done, total).
export async function copyFile(file, { onProgress = () => {}, signal } = {}, model = MODEL) {
  if (!await isBundle(file, model)) throw new Error(NOT_WEIGHTS);
  const dir = await root(), part = partName(LOCAL, model);
  await dropParts(dir, model, part);
  const handle = await dir.getFileHandle(part, { create: true });
  const writer = await handle.createWritable();
  let done = 0;
  await file.stream().pipeThrough(new TransformStream({ transform(chunk, ctl) { done += chunk.byteLength; onProgress(done, file.size); ctl.enqueue(chunk); } })).pipeTo(writer, { signal });
  return done;
}

// Check the part file of `url` (without one, of the local file) and make it the weights. strict: it
// must be the published file (size and SHA-256); otherwise it must at least be a weights bundle.
// Returns { bytes, verified }.
export async function finish({ strict, url = LOCAL }, model = MODEL) {
  const dir = await root(), part = partName(url, model);
  const handle = await dir.getFileHandle(part);
  const file = await handle.getFile();
  if (!await isBundle(file, model)) { await dir.removeEntry(part).catch(() => {}); throw new Error(NOT_WEIGHTS); }
  let verified = false;
  if (strict || file.size === model.bytes) {
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join('');
    verified = hash === model.sha256;
    if (strict && !verified) { await dir.removeEntry(part).catch(() => {}); throw new Error('the file does not match the published weights (SHA-256); it was removed, download it again'); }
  }
  await dir.removeEntry(model.store).catch(() => {});
  await handle.move(model.store);
  return { bytes: file.size, verified };
}

// Remove the weights and any part file.
export async function remove(model = MODEL) {
  const dir = await root();
  await dir.removeEntry(model.store).catch(() => {});
  await dropParts(dir, model);
}

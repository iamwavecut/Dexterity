// The model weights in the extension's origin private file system (OPFS): what this machine can
// run, the download (resumable, with progress), the check of the file, and deletion.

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
};
export const WEIGHTS_FILE = 'dexter.bin';
// The first published file, dexter-tcq3.bin. It still works, but the runtime expands it to float16.
export const isFirstFile = w => w?.bytes === 337570304;
// The name of a part holds a hash of its source, so that a download never goes on from a part of
// another file.
export function partName(source) {
  let h = 0x811C9DC5;
  for (const c of new TextEncoder().encode(source)) h = Math.imul(h ^ c, 0x01000193) >>> 0;
  return `${WEIGHTS_FILE}.${h.toString(16).padStart(8, '0')}.part`;
}
const LOCAL = 'local file';
const NOT_WEIGHTS = 'this is not a Dexterity weights file; the stored weights stay as they were';
const isBundle = async file => await file.slice(0, 8).text() === 'DXTBNDL1';
const COMMIT_BYTES = 32 << 20; // the download is saved every 32 MB, so a broken one goes on from there

export const mb = bytes => `${Math.round(bytes / 1e6)} MB`;

// WebGPU on this machine: { ok, adapter, f16, needMB } or { ok: false, why }.
export async function checkDevice() {
  if (!navigator.gpu) return { ok: false, why: 'WebGPU is off in this browser.' };
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (!adapter) return { ok: false, why: 'WebGPU found no graphics adapter.' };
  const info = adapter.info || {};
  const f16 = adapter.features.has('shader-f16');
  return { ok: true, adapter: info.description || [info.vendor, info.architecture].filter(Boolean).join(' ') || 'GPU', f16, needMB: f16 ? 500 : 600 };
}

// Free and used storage of this origin (bytes); whether the browser keeps it under storage pressure.
export async function checkStorage() {
  const est = await navigator.storage.estimate().catch(() => ({}));
  const persisted = await navigator.storage.persisted?.().catch(() => false);
  return { quota: est.quota || 0, usage: est.usage || 0, persisted };
}

async function root() { return navigator.storage.getDirectory(); }

// The stored weights: { bytes, at } or null.
export async function stored() {
  try { const f = await (await (await root()).getFileHandle(WEIGHTS_FILE)).getFile(); return { bytes: f.size, at: f.lastModified }; } catch { return null; }
}
// A download that stopped part way: its size in bytes, or 0.
export async function partial() {
  try { return (await (await (await root()).getFileHandle(partName(MODEL.url))).getFile()).size; } catch { return 0; }
}
// Remove the parts of other sources.
async function dropParts(dir, keep) {
  const names = [];
  for await (const name of dir.keys()) if (name.endsWith('.part') && name !== keep) names.push(name);
  for (const name of names) await dir.removeEntry(name).catch(() => {});
}

// Download `url` into OPFS. onProgress(done, total, bytesPerSecond). A download that stopped goes on
// from where it stopped when the server takes a Range request. The parts of other sources stay until
// this one answers. Resolves to the stored size.
export async function download(url, { onProgress = () => {}, signal } = {}) {
  await navigator.storage.persist?.().catch(() => {});
  const dir = await root();
  const part = partName(url);
  let have = await dir.getFileHandle(part).then(h => h.getFile()).then(f => f.size, () => 0);
  if (url === MODEL.url && have === MODEL.bytes) return have; // complete, but the check did not finish
  let res = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {}, signal });
  if (res.status === 416) { // the part does not fit the file at this address: start again
    await dir.removeEntry(part).catch(() => {});
    have = 0;
    res = await fetch(url, { signal });
  }
  if (!res.ok) throw new Error(res.status === 404 ? 'no file at this address (HTTP 404)' : `HTTP ${res.status}`);
  if (res.status !== 206) have = 0;
  await dropParts(dir, part);
  const handle = await dir.getFileHandle(part, { create: true });
  const length = Number(res.headers.get('content-length')) || 0;
  const total = length ? have + length : (url === MODEL.url ? MODEL.bytes : 0);
  let writer = await handle.createWritable({ keepExistingData: have > 0 });
  if (have) await writer.seek(have);
  let done = have, since = 0;
  const t0 = performance.now(), start = have;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      await writer.write(value);
      done += value.byteLength; since += value.byteLength;
      onProgress(done, total, (done - start) / Math.max(0.001, (performance.now() - t0) / 1000));
      if (since >= COMMIT_BYTES) { await writer.close(); writer = await handle.createWritable({ keepExistingData: true }); await writer.seek(done); since = 0; }
    }
  } finally {
    await writer.close().catch(() => {}); // keep what came, for the next try
  }
  if (total && done !== total) throw new Error(`the download stopped at ${mb(done)} of ${mb(total)}`);
  return done;
}

// Copy a local file into OPFS (as the part file). onProgress(done, total).
export async function copyFile(file, { onProgress = () => {} } = {}) {
  if (!await isBundle(file)) throw new Error(NOT_WEIGHTS);
  const dir = await root(), part = partName(LOCAL);
  await dropParts(dir, part);
  const handle = await dir.getFileHandle(part, { create: true });
  const writer = await handle.createWritable();
  let done = 0;
  await file.stream().pipeThrough(new TransformStream({ transform(chunk, ctl) { done += chunk.byteLength; onProgress(done, file.size); ctl.enqueue(chunk); } })).pipeTo(writer);
  return done;
}

// Check the part file of `url` (without one, of the local file) and make it the weights. strict: it
// must be the published file (size and SHA-256); otherwise it must at least be a weights bundle.
// Returns { bytes, verified }.
export async function finish({ strict, url = LOCAL }) {
  const dir = await root(), part = partName(url);
  const handle = await dir.getFileHandle(part);
  const file = await handle.getFile();
  if (!await isBundle(file)) { await dir.removeEntry(part).catch(() => {}); throw new Error(NOT_WEIGHTS); }
  let verified = false;
  if (strict || file.size === MODEL.bytes) {
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join('');
    verified = hash === MODEL.sha256;
    if (strict && !verified) { await dir.removeEntry(part).catch(() => {}); throw new Error('the file does not match the published weights (SHA-256); it was removed, download it again'); }
  }
  await dir.removeEntry(WEIGHTS_FILE).catch(() => {});
  await handle.move(WEIGHTS_FILE);
  return { bytes: file.size, verified };
}

// Remove the weights and any part file.
export async function remove() {
  const dir = await root();
  await dir.removeEntry(WEIGHTS_FILE).catch(() => {});
  await dropParts(dir);
}

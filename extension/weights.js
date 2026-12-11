// The model weights in the extension's origin private file system (OPFS): what this machine can
// run, the download (resumable, with progress), the check of the file, and deletion.

// The published weights. The address is where the Dexterity model card keeps them; another address
// or a local file also works (then the file is not checked against this hash).
export const MODEL = {
  name: 'Dexter-1 0.8B, 3-bit TCQ',
  file: 'dexter-tcq3.bin',
  bytes: 337570304,
  sha256: '39ee61a9cead3a400c0363b0b78c82ca2f88069c205cd132c3a553798f0ef13d',
  url: 'https://huggingface.co/WaveCut/Dexterity/resolve/main/dexter-tcq3.bin',
  base: 'https://huggingface.co/SteelmanLabs/Dexter-1-0.8B',
  license: 'Apache 2.0',
};
export const WEIGHTS_FILE = 'dexter.bin'; // offscreen.js reads this name
const PART = WEIGHTS_FILE + '.part';
const COMMIT_BYTES = 32 << 20; // the download is saved every 32 MB, so a broken one goes on from there

export const mb = bytes => `${Math.round(bytes / 1e6)} MB`;

// WebGPU on this machine: { ok, adapter, f16, needMB } or { ok: false, why }.
export async function checkDevice() {
  if (!navigator.gpu) return { ok: false, why: 'WebGPU is off in this browser.' };
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
  if (!adapter) return { ok: false, why: 'WebGPU found no graphics adapter.' };
  const info = adapter.info || {};
  const f16 = adapter.features.has('shader-f16');
  return { ok: true, adapter: info.description || [info.vendor, info.architecture].filter(Boolean).join(' ') || 'GPU', f16, needMB: f16 ? 1500 : 3100 };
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
  try { return (await (await (await root()).getFileHandle(PART)).getFile()).size; } catch { return 0; }
}

// Download `url` into OPFS. onProgress(done, total, bytesPerSecond). A download that stopped goes on
// from where it stopped when the server takes a Range request. Resolves to the stored size.
export async function download(url, { onProgress = () => {}, signal } = {}) {
  await navigator.storage.persist?.().catch(() => {});
  const dir = await root();
  let handle = await dir.getFileHandle(PART, { create: true });
  let have = (await handle.getFile()).size;
  let res = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {}, signal });
  if (res.status === 416) { // the part does not fit the file at this address: start again
    await dir.removeEntry(PART).catch(() => {});
    handle = await dir.getFileHandle(PART, { create: true });
    have = 0;
    res = await fetch(url, { signal });
  }
  if (!res.ok) throw new Error(res.status === 404 ? 'no file at this address (HTTP 404)' : `HTTP ${res.status}`);
  if (res.status !== 206) have = 0;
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
  const handle = await (await root()).getFileHandle(PART, { create: true });
  const writer = await handle.createWritable();
  let done = 0;
  await file.stream().pipeThrough(new TransformStream({ transform(chunk, ctl) { done += chunk.byteLength; onProgress(done, file.size); ctl.enqueue(chunk); } })).pipeTo(writer);
  return done;
}

// Check the part file and make it the weights. strict: it must be the published file (size and
// SHA-256); otherwise it must at least be a weights bundle. Returns { bytes, verified }.
export async function finish({ strict }) {
  const dir = await root();
  const handle = await dir.getFileHandle(PART);
  const file = await handle.getFile();
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (!head.some(b => b !== 0)) throw new Error('the file is empty');
  let verified = false;
  if (strict || file.size === MODEL.bytes) {
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))].map(b => b.toString(16).padStart(2, '0')).join('');
    verified = hash === MODEL.sha256;
    if (strict && !verified) { await dir.removeEntry(PART).catch(() => {}); throw new Error('the file does not match the published weights (SHA-256); it was removed, download it again'); }
  }
  await dir.removeEntry(WEIGHTS_FILE).catch(() => {});
  await handle.move(WEIGHTS_FILE);
  return { bytes: file.size, verified };
}

// Remove the weights and any part file.
export async function remove() {
  const dir = await root();
  await dir.removeEntry(WEIGHTS_FILE).catch(() => {});
  await dir.removeEntry(PART).catch(() => {});
}

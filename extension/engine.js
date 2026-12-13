// Chrome owns the engine in its offscreen document. Firefox owns it in the sidebar.
import { createDevice } from './runtime/gpu.js';
import { Bundle } from './runtime/bundle.js';
import { DexterModel } from './runtime/model.js';
import { Tokenizer } from './runtime/tokenizer.js';
import { StepBuilder } from './runtime/step.js';
import { WEIGHTS_FILE } from './weights.js';

async function readTokenizer() {
  const url = new URL('./assets/tokenizer.json', import.meta.url);
  if (!globalThis.browser?.runtime.getManifest().sidebar_action) return Tokenizer.fetch(url);
  const [vocabulary, merges] = await Promise.all([url, new URL('merges.json', url)].map(async file => {
    const response = await fetch(file);
    if (!response.ok) throw new Error('Missing tokenizer data.');
    return response.json();
  }));
  return new Tokenizer({ ...vocabulary, merges });
}

async function readBundle(toPanel) {
  const root = await navigator.storage.getDirectory();
  const file = await (await root.getFileHandle(WEIGHTS_FILE)).getFile();
  toPanel('load', { stage: 'read', bytes: file.size });
  return Bundle.fromFile(file);
}

export async function createEngine(toPanel) {
  const t0 = performance.now();
  const gpu = await createDevice();
  try {
    const [bundle, tokenizer] = await Promise.all([
      readBundle(toPanel),
      readTokenizer().catch(() => {
        throw new Error('Missing or invalid tokenizer. Export the tokenizer and rebuild the extension.');
      }),
    ]);
    if (!bundle.meta.codec?.embedding) throw new Error('the weights bundle has no token embedding table (export it with tools/export_tcq.py --embed-bits)');
    gpu.device.pushErrorScope('validation');
    const model = await DexterModel.load(gpu, bundle, {
      onProgress: (i, n) => { if (i % 50 === 0 || i === n) toPanel('load', { stage: 'upload', done: i, total: n }); },
      onDecode: (i, n) => { if (i % 10 === 0 || i === n) toPanel('load', { stage: 'decode', done: i, total: n }); },
    });
    const error = await gpu.device.popErrorScope();
    if (error) throw new Error(error.message);
    const builder = new StepBuilder({
      config: bundle.meta, tokenizer, half: gpu.half,
      embed: (id, out, o) => out.set(model.embedding.row(id), o),
      stateProj: { w: model.host['h.state_proj.w'], b: model.host['h.state_proj.b'] }, headTokens: model.host['h.head_tokens.w'],
    });
    const engine = { gpu, model, builder, plans: new Map(), loadMs: Math.round(performance.now() - t0), adapter: gpu.adapter.info?.description || gpu.adapter.info?.architecture || '', half: gpu.half };
    // Count the retained weight buffers once. Runtime scratch, frames and driver caches are separate.
    const { words, scale, lut } = model.embedding;
    const cpu = new Set([...Object.values(model.host), words, scale, lut].map(v => v.buffer));
    const gpuBytes = [...new Set(Object.values(model.w))].reduce((n, b) => n + b.size, 0);
    const cpuBytes = [...cpu].reduce((n, b) => n + b.byteLength, 0);
    engine.info = { ms: engine.loadMs, half: gpu.half, adapter: engine.adapter,
      gpuMB: Math.round(gpuBytes / 1e6), cpuMB: Math.round(cpuBytes / 1e6) };
    toPanel('loaded', engine.info);
    return engine;
  } catch (error) {
    gpu.device.destroy();
    throw error;
  }
}

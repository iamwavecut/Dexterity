// Chrome owns the engine in its offscreen document. Firefox owns it in the sidebar.
import { createDevice } from './runtime/gpu.js';
import { Bundle } from './runtime/bundle.js';
import { DexterModel } from './runtime/model.js';
import { Tokenizer } from './runtime/tokenizer.js';
import { StepBuilder } from './runtime/step.js';
import { WEIGHTS_FILE } from './weights.js';

export async function createEngine(toPanel) {
  const t0 = performance.now();
  const gpu = await createDevice();
  try {
    const tokenizer = await Tokenizer.fetch(new URL('./assets/tokenizer.json', import.meta.url)).catch(() => {
      throw new Error('Missing or invalid tokenizer. Export the tokenizer and rebuild the extension.');
    });
    const root = await navigator.storage.getDirectory();
    const file = await (await root.getFileHandle(WEIGHTS_FILE)).getFile();
    toPanel('load', { stage: 'read', bytes: file.size });
    const bundle = new Bundle(await file.arrayBuffer());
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
    toPanel('loaded', { ms: engine.loadMs, half: gpu.half, adapter: engine.adapter, gpuMB: Math.round(gpu.allocated / 1e6) });
    return engine;
  } catch (error) {
    gpu.device.destroy();
    throw error;
  }
}

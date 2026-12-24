// Chrome owns the engine in its offscreen document. Firefox owns it in the sidebar.
import { createDevice } from './runtime/gpu.js';
import { Bundle } from './runtime/bundle.js';
import { DexterModel } from './runtime/model.js';
import { Tokenizer } from './runtime/tokenizer.js';
import { StepBuilder } from './runtime/step.js';
import { MODEL, PLANNER } from './weights.js';

async function readAsset(name) {
  try {
    const response = await fetch(new URL('./assets/' + name, import.meta.url));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    throw new Error(`Could not read ${name}. ${error.message || error}`, { cause: error });
  }
}

export async function readTokenizer() {
  // Chromium offscreen documents lack getManifest(). Use the packaged data itself.
  const data = await readAsset('tokenizer.json');
  if (data.merges === undefined) data.merges = await readAsset('merges.json');
  return new Tokenizer(data);
}

async function openFile(model) {
  try { return await (await (await navigator.storage.getDirectory()).getFileHandle(model.store)).getFile(); } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    throw new Error(`The file of ${model === PLANNER ? 'the planner' : 'the model'} is missing. Download it in Settings.`, { cause: error });
  }
}
// Runs `job` and throws a clear error when the device reported one meanwhile.
async function checked({ device }, what, job) {
  device.pushErrorScope('validation'); device.pushErrorScope('out-of-memory');
  let value, thrown = null;
  try { value = await job(); } catch (error) { thrown = error; }
  const [memory, other] = [await device.popErrorScope(), await device.popErrorScope()];
  if (memory) throw new Error(`There is not enough GPU memory for ${what}. Close other tabs that use the GPU.`);
  if (thrown ?? other) throw thrown ?? new Error(other.message);
  return value;
}

// The planner: a GPU device of its own, so that unloading it frees everything it took.
export async function createPlanner(toPanel) {
  const t0 = performance.now();
  const gpu = await createDevice();
  try {
    const file = await openFile(PLANNER);
    toPanel('load', { stage: 'read', bytes: file.size });
    const [{ DecisionModel }, bundle, tokenizer] = await Promise.all([import('./runtime/decision.js'), Bundle.fromFile(file), readTokenizer()]);
    const ask = await checked(gpu, 'the planner', async () => {
      const model = await DecisionModel.load(gpu, bundle, tokenizer, { onProgress: (i, n) => { if (i % 50 === 0 || i === n) toPanel('load', { stage: 'upload', done: i, total: n }); } });
      await gpu.checkPipelines();
      const ask = async (state, questions) => { const start = performance.now(), { answers } = await model.ask(state, questions); return { answers, ms: Math.round(performance.now() - start) }; };
      await ask('warm-up', { a: { type: 'noul', instructions: 'Is this a warm-up?' } });
      return ask;
    });
    const info = { ms: Math.round(performance.now() - t0), gpuMB: Math.round(gpu.allocated / 1e6) };
    toPanel('planner-loaded', info);
    return { gpu, ask, info };
  } catch (error) {
    gpu.device.destroy();
    throw error;
  }
}

export async function createEngine(toPanel) {
  const t0 = performance.now();
  const gpu = await createDevice();
  try {
    const file = await openFile(MODEL);
    toPanel('load', { stage: 'read', bytes: file.size });
    const [bundle, tokenizer] = await Promise.all([Bundle.fromFile(file), readTokenizer()]);
    if (!bundle.meta.codec?.embedding) throw new Error('the weights bundle has no token embedding table (export it with tools/export_tcq.py --embed-bits)');
    const model = await checked(gpu, 'the model', () => DexterModel.load(gpu, bundle, {
      onProgress: (i, n) => { if (i % 50 === 0 || i === n) toPanel('load', { stage: 'upload', done: i, total: n }); },
      onDecode: (i, n) => { if (i % 10 === 0 || i === n) toPanel('load', { stage: 'decode', done: i, total: n }); },
    }));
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

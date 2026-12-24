// Dexter-1 backbone and heads on WebGPU. load() uploads weights; plan() builds buffers and the
// dispatch lists for one input shape; a Plan runs a step from prepared inputs.
import { CodecDecoder, partTensors, RowTable } from './codec.js';
import { Program } from './gpu.js';
import * as K from './kernels.js';
import { mergeKernel, PackedWeights, packedMatmulKernel, PARTS, rotateKernel, SHORT_INPUT, TILE_ROWS, tileRows } from './packed.js';

function words(values) {
  // Pack a uniform block: integers as u32, numbers with a fraction or marked as float as f32.
  const buf = new ArrayBuffer(Math.ceil(values.length / 4) * 16);
  const u32 = new Uint32Array(buf); const f32 = new Float32Array(buf);
  values.forEach((v, i) => { if (typeof v === 'object') f32[i] = v.f; else u32[i] = v >>> 0; });
  return buf;
}
const F = f => ({ f });
// Replaying a short prompt helps most when it accounts for a large fraction of the rows.
const SHORT_ROWS = 512;

// Compare the bits, including signed zero. A caller can refill its typed
// arrays between steps, so the plan keeps its own copy of the last inputs.
function sameWords(a, b) {
  if (a?.length !== b.length) return false;
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// The tensors of a bundle on the GPU. shapes gives the rows and columns of a matrix by its buffer; a
// packed matrix also has its code.
export async function loadWeights(gpu, bundle, { onProgress, onDecode, expand = false } = {}) {
  const weights = {}, codec = bundle.meta.codec;
  const packed = codec && !expand && PackedWeights.supports(codec) ? new PackedWeights(gpu, bundle) : null;
  const skip = codec ? partTensors(codec) : new Set();
  const names = Object.keys(bundle.tensors).filter(n => !skip.has(n));
  names.forEach((name, i) => {
    const bytes = bundle.bytesOf(name);
    weights[name] = bundle.dtype(name) === 'f16' ? gpu.uploadHalf(bytes, undefined, name) : gpu.upload(bytes, undefined, name);
    onProgress?.(i + 1, names.length);
  });
  if (packed) Object.assign(weights, await packed.load(onDecode));
  else if (codec) Object.assign(weights, await new CodecDecoder(gpu, bundle).decodeAll(onDecode));
  const shapes = new Map(Object.entries(weights).map(([name, w]) => {
    if (w.code) return [w, w];
    const [rows, cols] = codec?.tensors[name] ? [codec.tensors[name].rows, codec.tensors[name].cols] : bundle.shape(name);
    return [w, { rows, cols }];
  }));
  return { weights, packed, shapes };
}

// Layers in one submission. The driver resets a GPU that works on one for too long (2 s on Windows), and the
// browser cannot draw meanwhile.
const SUBMIT_LAYERS = 6;

const matmul = (gpu, opts) => gpu.pipeline(K.matmulKernel(opts), `matmul ${JSON.stringify(opts)}`);

// The kernels of Layers.linear() for the given [epilogue, bias] pairs.
export function compileLinear(model, variants) {
  const g = model.gpu, k = model.kernels;
  // The kernels of linear(), by option. Compile every variant here: load() runs in the error scope of
  // its caller, and the first step should not wait for a compiler.
  const cache = new Map();
  const cached = (key, make) => { if (!cache.has(key)) cache.set(key, make()); return cache.get(key); };
  k.linear = (epilogue, bias, tile) => cached(`float ${epilogue} ${bias} ${tile}`, () => matmul(g, { epilogue, bias, tile }));
  k.packed = (epilogue, bias, bits, rows, split = false) => cached(`packed ${epilogue} ${bias} ${bits} ${rows} ${split}`,
    () => g.pipeline(packedMatmulKernel({ bits, rows, epilogue, bias, split, half: g.half }), `packed ${epilogue}`));
  k.merge = bias => cached(`merge ${bias}`, () => g.pipeline(mergeKernel({ bias }), 'merge'));
  k.rotate = (dim, block) => cached(`rotate ${dim} ${block}`, () => {
    const { code, workgroups } = rotateKernel({ dim, block, subgroups: g.subgroups, half: g.half, limits: g.device.limits });
    return { kernel: g.pipeline(code, 'rotate'), workgroups };
  });
  const coded = Object.values(model.w).filter(w => w.code);
  for (const [epilogue, bias] of variants) {
    const add = epilogue === 'add_f32';
    if (!coded.length) {
      k.linear(epilogue, bias, K.MATMUL_TILE);
      if (add) k.linear(epilogue, bias, K.SMALL_TILE);
    }
    for (const bits of new Set(coded.map(w => w.code.bits))) for (const rows of TILE_ROWS) k.packed(epilogue, bias, bits, rows, add && rows === TILE_ROWS[0]);
  }
  if (coded.length) {
    k.linear('f32', true, K.MATMUL_TILE); // image patches
    k.linear('f32', false, K.SMALL_TILE); // rows that are not coded
    for (const bias of [false, true]) k.merge(bias);
    for (const { cols, code } of coded) for (const { block } of model.packed.rounds(cols, code.seedIn)) k.rotate(cols, block);
  }
}

// The kernels that any decoder of the Qwen3.5 family needs.
export function compileDecoder({ gpu: g, kernels: k }) {
  k.mm = { f32: matmul(g, { epilogue: 'f32' }), nn16: matmul(g, { mode: 'nn', epilogue: 'f16' }) };
  k.rms16 = g.pipeline(K.rmsNormKernel({ out: 'f16' }), 'rmsnorm16');
  k.rms32 = g.pipeline(K.rmsNormKernel({ out: 'f32' }), 'rmsnorm32');
  k.softmax = g.pipeline(K.softmaxKernel({ causal: false }), 'softmax');
  k.conv = g.pipeline(K.gdnConvKernel(), 'gdn-conv');
  k.rec = g.pipeline(K.gdnRecurrenceKernel({ subgroups: g.subgroups }), 'gdn-recurrence');
  k.gdnNorm = g.pipeline(K.gdnNormKernel(), 'gdn-norm');
  k.attnPrep = g.pipeline(K.attnPrepKernel(), 'attn-prep');
  k.attnGate = g.pipeline(K.attnGateKernel(), 'attn-gate');
  k.dense = g.pipeline(K.denseF32Kernel(), 'dense');
}

export class DexterModel {
  constructor(gpu, config, weights) {
    this.gpu = gpu;
    this.config = config;
    this.w = weights;
    this.text = config.text_config;
    this.vision = config.vision_config;
    this.kernels = {};
  }

  // Trellis-coded matrices stay packed on the GPU, and the kernels decode them on the fly. expand
  // decodes them to float16 at load instead: older bundles need it, and benchmarks compare with it.
  static async load(gpu, bundle, { onProgress, onDecode, expand = false } = {}) {
    const { weights, packed, shapes } = await loadWeights(gpu, bundle, { onProgress, onDecode, expand });
    // Host copies of the small tensors the CPU side needs.
    const host = {};
    for (const name of ['h.state_proj.w', 'h.state_proj.b', 'h.head_tokens.w']) host[name] = bundle.get(name).slice();
    const model = Object.assign(new DexterModel(gpu, bundle.meta, weights), { host, packed, shapes });
    // Token embeddings: row-coded table decoded on the CPU per prompt token.
    model.embedding = bundle.meta.codec?.embedding ? new RowTable(bundle, bundle.meta.codec.embedding) : null;
    await gpu.compile(() => model.compileKernels());
    await gpu.device.queue.onSubmittedWorkDone();
    return model;
  }

  compileKernels() {
    const g = this.gpu;
    const k = this.kernels;
    compileLinear(this, [['f16', true], ['f32', true], ['f32', false], ['add_f32', true], ['add_f32', false], ['gelu_tanh', true], ['gelu_erf', true], ['silu_mul', false]]);
    compileDecoder(this);
    k.mm.scores = matmul(g, { epilogue: 'f32', causal: true });
    k.mm.pv = matmul(g, { mode: 'nn', epilogue: 'f16', causal: true });
    k.copyPrompt = g.pipeline(K.copyPromptKernel(), 'copy-prompt');
    k.ln16 = g.pipeline(K.layerNormKernel({ out: 'f16' }), 'layernorm16');
    k.lnGather32 = g.pipeline(K.layerNormKernel({ out: 'f32', affine: false, gather: true }), 'ln-gather');
    k.ln32 = g.pipeline(K.layerNormKernel({ out: 'f32', affine: false }), 'ln32');
    k.softmaxCausal = g.pipeline(K.softmaxKernel({ causal: true }), 'softmax-causal');
    k.vrope = g.pipeline(K.visionRopeKernel(), 'vision-rope');
    k.pos = g.pipeline(K.posEmbedKernel(), 'pos-embed');
    k.scatter = g.pipeline(K.scatterRowsKernel(), 'scatter');
    k.pointerKeys = g.pipeline(K.pointerKeysKernel(), 'pointer-keys');
    k.pointer = g.pipeline(K.pointerScoresKernel(), 'pointer-scores');
    k.cast = g.pipeline(K.castKernel(), 'cast');
  }

  plan(shape, { cachePrefix = false, reserve = 0 } = {}) {
    return new Plan(this, shape, cachePrefix, reserve);
  }
}

// Vision rotary and position-interpolation tables for a grid of (h, w) patches in merge order.
export function visionTables(vision, h, w) {
  const m = vision.spatial_merge_size;
  const side = Math.round(Math.sqrt(vision.num_position_embeddings));
  const n = h * w;
  const order = new Uint32Array(n); // merge order -> row-major patch index
  let o = 0;
  for (let bh = 0; bh < h / m; bh++) for (let bw = 0; bw < w / m; bw++) for (let ih = 0; ih < m; ih++) for (let iw = 0; iw < m; iw++) order[o++] = (bh * m + ih) * w + bw * m + iw;
  // torch.linspace(0, side-1, h) in float32, int() truncation as in the reference
  const lin = (count) => { const a = new Float32Array(count); for (let i = 0; i < count; i++) a[i] = count === 1 ? 0 : Math.fround(Math.fround((side - 1) / (count - 1)) * i); return a; };
  const rows = lin(h), cols = lin(w);
  const idx = new Uint32Array(4 * n), wt = new Float32Array(4 * n);
  for (let p = 0; p < n; p++) {
    const src = order[p]; const r = Math.floor(src / w), c = src % w;
    const rf = Math.trunc(rows[r]), cf = Math.trunc(cols[c]);
    const rc = Math.min(rf + 1, side - 1), cc = Math.min(cf + 1, side - 1);
    const dh = Math.fround(rows[r] - rf), dw = Math.fround(cols[c] - cf);
    idx[p] = rf * side + cf; idx[n + p] = rf * side + cc; idx[2 * n + p] = rc * side + cf; idx[3 * n + p] = rc * side + cc;
    wt[p] = (1 - dh) * (1 - dw); wt[n + p] = (1 - dh) * dw; wt[2 * n + p] = dh * (1 - dw); wt[3 * n + p] = dh * dw;
  }
  const headDim = vision.hidden_size / vision.num_heads;
  const rot = headDim / 2; // rotary dims per axis pair
  const freqs = rot / 2;
  const inv = new Float32Array(freqs);
  for (let i = 0; i < freqs; i++) inv[i] = 1 / Math.pow(10000, (2 * i) / rot);
  const cos = new Float32Array(n * headDim), sin = new Float32Array(n * headDim);
  for (let p = 0; p < n; p++) {
    const src = order[p]; const r = Math.floor(src / w), c = src % w;
    const half = new Float32Array(rot);
    for (let i = 0; i < freqs; i++) { half[i] = r * inv[i]; half[freqs + i] = c * inv[i]; }
    for (let d = 0; d < headDim; d++) { const a = half[d % rot]; cos[p * headDim + d] = Math.cos(a); sin[p * headDim + d] = Math.sin(a); }
  }
  return { idx, wt, cos, sin };
}

// m-RoPE tables for the text decoder: positions is Int32Array(3 * L) (t, h, w rows).
export function textRopeTables(text, positions, L) {
  const rope = text.rope_parameters;
  const rotary = Math.round(text.head_dim * (rope.partial_rotary_factor ?? 1));
  const half = rotary / 2;
  const section = rope.mrope_section;
  const theta = rope.rope_theta;
  const inv = new Float32Array(half);
  for (let i = 0; i < half; i++) inv[i] = Math.fround(1 / Math.pow(Math.fround(theta), Math.fround((2 * i) / rotary)));
  // The frame, crop and history reuse grid positions. Evaluate each
  // frequency once per distinct position, with the original f32 rounding.
  const cos = new Float32Array(L * rotary), sin = new Float32Array(L * rotary);
  const table = new Map();
  function phases(pos) {
    let values = table.get(pos);
    if (!values) {
      values = new Float32Array(rotary);
      for (let i = 0; i < half; i++) {
        const a = Math.fround(pos * inv[i]);
        values[i] = Math.cos(a); values[half + i] = Math.sin(a);
      }
      table.set(pos, values);
    }
    return values;
  }
  const axes = new Uint8Array(half);
  for (let i = 0; i < half; i++) {
    if (i % 3 === 1 && i < section[1] * 3) axes[i] = 1;
    else if (i % 3 === 2 && i < section[2] * 3) axes[i] = 2;
  }
  const rows = [];
  for (let t = 0; t < L; t++) {
    for (let axis = 0; axis < 3; axis++) rows[axis] = phases(positions[axis * L + t]);
    const row = t * rotary;
    for (let i = 0; i < half; i++) {
      const values = rows[axes[i]];
      cos[row + i] = cos[row + half + i] = values[i];
      sin[row + i] = sin[row + half + i] = values[half + i];
    }
  }
  return { cos, sin, rotary };
}

// Uniforms and matrix products shared by the plans of all models. A subclass provides `rotated` (two
// scratch buffers) and `partial` when the weights are packed.
export class Layers {
  constructor(model) {
    this.model = model;
    this.gpu = model.gpu;
    this.uniforms = new Map();
    this.uniformSlots = [];
  }

  // Intern identical parameters within a layout. On a completed plan, reuse
  // the same buffers in first-use order so their bind groups stay valid.
  params(values) {
    const data = words(values);
    const key = new Uint32Array(data).join();
    if (this.uniforms.has(key)) return this.uniforms.get(key);
    const index = this.uniforms.size;
    let slot = this.uniformSlots[index];
    if (!slot || slot.buffer.size < data.byteLength) {
      slot = this.uniformSlots[index] = { key, buffer: this.gpu.uniform(data) };
    } else if (slot.key !== key) {
      this.gpu.device.queue.writeBuffer(slot.buffer, 0, data);
      slot.key = key;
    }
    this.uniforms.set(key, slot.buffer);
    return slot.buffer;
  }

  mm(prog, kernel, { M, N, K: Kd, x, w, y, bias, xOff = 0, xStride = Kd, wOff = 0, wStride = Kd, yOff = 0, yStride = N, batch = 1, xBatch = 0, wBatch = 0, yBatch = 0, group = 1, kValid = 0, alpha = 1, shift = 0, tile = K.MATMUL_TILE }, label) {
    if (Kd % 16) throw new Error(`${label}: K=${Kd} is not a multiple of 16`);
    const u = this.params([M, N, Kd, kValid || Kd, xOff, xStride, xBatch, wOff, wStride, wBatch, yOff, yStride, yBatch, group, F(alpha), shift]);
    const buffers = bias ? [x, w, y, bias, u] : [x, w, y, u];
    prog.add(kernel, buffers, [Math.ceil(N / tile), Math.ceil(M / tile), batch], label);
  }

  // y = epilogue(x W^T + bias) for a float or a packed matrix.
  linear(prog, epilogue, { M, w, x, y, bias, xOff = 0, yOff = 0 }, label) {
    const { gpu: g, kernels, packed, shapes } = this.model;
    const { rows, cols, code, plain } = shapes.get(w);
    const yStride = epilogue === 'silu_mul' ? rows / 2 : rows;
    if (!code) {
      // The short decoder suffix and small image crops leave too few large
      // workgroups on the narrow residual projections.
      const tile = epilogue === 'add_f32' && M * rows <= 192 * 1024 ? K.SMALL_TILE : K.MATMUL_TILE;
      this.mm(prog, kernels.linear(epilogue, !!bias, tile), { M, N: rows, K: cols, x, w, y, bias, xOff, yOff, yStride, tile }, label);
      return;
    }
    let input = x, offset = xOff;
    const rounds = packed.rounds(cols, code.seedIn);
    rounds.forEach(({ block, table }, i) => {
      const { kernel, workgroups } = kernels.rotate(cols, block);
      const target = this.rotated[rounds.length - 1 - i];
      prog.add(kernel, [input, table, target, this.params([offset, cols, 0, 0])], [workgroups, M], `${label}.rotate`);
      input = target; offset = 0;
    });
    // On a short input the narrow residual projections have too few workgroups. Split their columns.
    const tile = tileRows(M), split = M <= SHORT_INPUT && epilogue === 'add_f32';
    const kernel = kernels.packed(epilogue, !!bias, code.bits, tile, split);
    const groups = [code.rows / 32, Math.ceil(M / tile), split ? PARTS : 1];
    const u = (offset, stride) => this.params([M, code.rows, cols, 0, cols, offset, stride, 0]);
    if (split) {
      prog.add(kernel, [input, code.stream, packed.lut, this.partial, u(0, code.rows)], groups, label);
      prog.add(kernels.merge(!!bias), [this.partial, code.scale, y, this.params([M, code.rows, yOff, yStride]), ...(bias ? [bias] : [])],
        [Math.ceil(code.rows / 256), M], `${label}.merge`);
    } else {
      prog.add(kernel, [input, code.stream, packed.lut, code.scale, y, u(yOff, yStride), ...(bias ? [bias] : [])], groups, label);
    }
    if (plain) this.mm(prog, kernels.linear(epilogue, false, K.SMALL_TILE), { tile: K.SMALL_TILE, M, N: plain.rows, K: cols, x, xOff, w: plain.w, y, yOff: yOff + plain.rowOffset, yStride }, label);
  }

  rows(n) { return n > 65535 ? [65535, Math.ceil(n / 65535)] : [n, 1]; }
}

export class Plan extends Layers {
  // shape: { L, frameGrid: [h, w] (patches), foveaGrid: [h, w], frameRow, foveaRow, promptLength, imageRows: Uint32Array, scatterRows }
  constructor(model, shape, cachePrefix, reserve) {
    super(model);
    this.shape = shape;
    const g = this.gpu, v = model.vision, t = model.text;
    // Reserve room for a different prompt without padding any dispatch.
    const limit = Math.min(g.device.limits.maxStorageBufferBindingSize, g.device.limits.maxBufferSize);
    this.projW = 6144 + 2048 + 16 + 16;
    const capacity = shape.L + reserve;
    const padded = Math.ceil(capacity / 16) * 16;
    const L = 8 * capacity * padded * 4 <= limit && capacity * this.projW * 4 <= limit ? capacity : shape.L;
    const stride = Math.ceil(L / 16) * 16;
    this.capacity = L;
    this.promptCapacity = shape.promptLength + L - shape.L;
    const hd = v.hidden_size, vh = v.num_heads;
    const images = [shape.frameGrid, shape.foveaGrid];
    const maxN = Math.max(...images.map(([a, b]) => a * b));
    const maxNp = Math.ceil(maxN / 16) * 16;
    const B = (bytes, label) => g.buffer(bytes, undefined, label);
    const HB = g.halfBytes;
    // Vision runs before the decoder. Each decoder layer uses either attention
    // or Gated DeltaNet. Their temporary matrices never overlap, including on
    // a prefix hit. K/V, convolution history and recurrent state stay separate.
    // Aim for 8M scores (32 MiB), or use the decoder's space if it needs more.
    const perHead = maxN * maxNp;
    const decoder = 8 * L * stride;
    const budget = Math.min(Math.floor(limit / 4), Math.max(8 * 1024 * 1024, decoder, perHead));
    const fit = Math.floor(budget / perHead);
    if (!fit) throw new Error('One vision attention head exceeds the GPU buffer limit');
    // Balance the groups. If nine heads fit, two groups of six use less space.
    this.visionBatch = Math.ceil(vh / Math.ceil(vh / fit));
    this.attentionElements = Math.max(this.visionBatch * perHead, decoder);
    // Both MLPs and the merger run after attention. Their intermediates
    // can overwrite scores. Normalized inputs are dead when attention
    // writes its output, and GDN never runs alongside decoder attention.
    const H = t.hidden_size;
    const scratch = {
      S: B(Math.max(this.attentionElements * 4, L * this.projW * 4, L * t.intermediate_size * HB,
        maxN * Math.max(v.intermediate_size, hd) * HB), 'scores / projection / MLP'),
      P: B(Math.max(this.attentionElements * HB, L * 6144 * 4), 'probabilities / convolution'),
    };
    const activation = B(Math.max(maxN * hd, L * H, L * 2048) * HB, 'normalized input / attention output');
    const qkv = B(Math.max(maxN * 3 * hd * HB, L * 5120 * 4), 'vision and decoder QKV / recurrence');
    // Inputs of packed products, rotated. The vision width takes two rounds.
    this.rotated = model.packed ? [
      B(Math.max(L * t.intermediate_size, maxN * v.intermediate_size) * HB, 'rotated input'), B(maxN * hd * HB, 'rotation round'),
    ] : null;
    this.partial = model.packed ? B(PARTS * SHORT_INPUT * Math.max(H, hd) * 4, 'partial sums') : null;
    // vision scratch (shared by both images)
    this.v = {
      patches: images.map(([a, b], i) => B(a * b * 1536 * HB, `patches${i}`)),
      h: B(maxN * hd * 4, 'v.h'), x: activation, qkv,
      ...scratch, O: activation, mlp: scratch.S, merge: scratch.S,
      tables: images.map(([a, b]) => {
        const tb = visionTables(v, a, b);
        return { idx: g.upload(tb.idx), wt: g.upload(tb.wt), cos: g.upload(tb.cos), sin: g.upload(tb.sin) };
      }),
    };
    // language scratch
    this.l = {
      h: B(L * H * 4, 'l.h'), x: activation,
      proj: scratch.S, conv: scratch.P, rec: qkv, gn: activation,
      qkv, Q: activation, ...scratch, O: activation,
      mlp: scratch.S, out: B(L * H * 4, 'l.out'),
      cos: B(L * 64 * 4, 'l.cos'), sin: B(L * 64 * 4, 'l.sin'),
      rows: B(L * 4, 'l.rows'), src: B((L - shape.imageRows.length) * H * 4, 'l.src'),
    };
    // A checkpoint ends just before the crop. Its tokens and RoPE positions
    // depend only on the instruction and the global frame at this shape.
    // On short plans, also retain the normalized prompt and vision-start
    // token. This avoids a second 1 MiB recurrent state for each GDN layer.
    this.cachePrompt = cachePrefix && L <= SHORT_ROWS;
    const recurrent = () => ({
      prompt: this.cachePrompt ? B((this.promptCapacity + 1) * H * HB, 'l.prompt') : null,
      state: B(16 * 128 * 128 * 4, 'l.state'), history: B(3 * 6144 * 4, 'l.history'),
    });
    const attention = () => ({ K: B(L * 512 * HB, 'l.K'), V: B(L * 512 * HB, 'l.V') });
    const shared = cachePrefix ? null : { ...recurrent(), ...attention() };
    this.layers = t.layer_types.map(kind => shared ?? (kind === 'linear_attention' ? recurrent() : attention()));
    if (cachePrefix) {
      this.checksLeft = 2;
      this.changed = B(12, 'input-changes');
      this.compare = new Program(g);
      // These embeddings precede text RoPE and do not depend on the prompt
      // or crop coordinates. Keep them separate from the decoder residual.
      this.images = images.map(([h, w], i) => {
        const patches = this.v.patches[i];
        const previous = B(patches.size, 'previous-patches');
        const features = B(h * w / 4 * H * 4, 'vision-features');
        this.compare.add(g.pipeline(K.compareFrameKernel(i), 'compare-image'),
          [patches, previous, this.changed], Math.ceil(patches.size / 4096));
        return { patches, previous, features };
      });
    }
    // heads
    const I = shape.imageRows.length, P = this.promptCapacity;
    this.hd = {
      imageRows: g.upload(shape.imageRows), imagePos: g.upload(shape.imagePositions),
      // Attention and recurrence have finished before the heads run.
      imgLN: scratch.S, keys: scratch.P,
      promptLN: B(P * 1024 * 4, 'h.promptLN'), actLN: B(2048 * 4, 'h.actLN'),
      queries: B((P + 1) * 256 * 4, 'h.queries'), heat: B(I * 4, 'h.heat'), logits: B(16 * 4, 'h.logits'),
    };
    this.bindings = { vision: [[], []], language: [], frame: [], suffix: [], heads: [] };
    this.buildPrograms();
  }

  // Reuse a completed plan's storage when only the text layout changed.
  // Only the vision embeddings can survive a layout change.
  reshape(shape) {
    const same = (a, b) => a[0] === b[0] && a[1] === b[1];
    if (shape.L > this.capacity || shape.promptLength > this.promptCapacity ||
        !same(shape.frameGrid, this.shape.frameGrid) || !same(shape.foveaGrid, this.shape.foveaGrid)) return false;
    this.savedKey = this.prefixKey = undefined;
    this.savedInputs = this.pendingInputs = null;
    this.shape = shape;
    const q = this.gpu.device.queue;
    q.writeBuffer(this.hd.imageRows, 0, shape.imageRows);
    q.writeBuffer(this.hd.imagePos, 0, shape.imagePositions);
    this.buildPrograms();
    return true;
  }

  buildPrograms() {
    const shape = this.shape;
    this.uniforms = new Map();
    this.Lp = Math.ceil(shape.L / 16) * 16;
    this.programs = {
      vision: [shape.frameGrid, shape.foveaGrid].map((grid, i) => this.buildVision(i, grid)),
      language: this.buildLanguage(), frame: this.cachePrompt ? this.buildLanguage('frame') : null,
      suffix: this.compare ? this.buildLanguage('suffix') : null, heads: this.buildHeads(),
    };
    if (this.indirect) this.buildDispatches();
  }

  // The grids and layer count stay fixed across reshapes. The row count and tile size can change, and
  // short inputs add steps that merge split products. Grow the buffers when the list no longer fits.
  buildDispatches() {
    const { vision, language, frame, suffix } = this.programs;
    const sizes = [];
    for (const [kind, program] of [...vision, frame ?? language, suffix].entries()) {
      for (const step of program.steps) {
        step.indirectOffset = sizes.length * 4;
        sizes.push(...step.workgroups, kind);
      }
    }
    const g = this.gpu;
    const data = new Uint32Array(sizes);
    if (!this.indirect || data.byteLength > this.sizes.size) {
      if (this.indirect) {
        this.compare.steps.pop();
        for (const old of [this.sizes, this.indirect]) { g.allocated -= old.size; old.destroy(); }
      }
      this.sizes = g.buffer(data.byteLength, undefined, 'dispatch sizes');
      this.indirect = g.buffer(data.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT, 'conditional dispatches');
      this.compare.add(g.pipeline(K.dispatchKernel(), 'dispatch'), [this.changed, this.sizes, this.indirect],
        Math.ceil(sizes.length / (4 * 64)));
    }
    g.device.queue.writeBuffer(this.sizes, 0, data);
  }

  buildVision(i, [gh, gw]) {
    const m = this.model, k = m.kernels, w = m.w, g = this.gpu, s = this.v, v = m.vision;
    const N = gh * gw, D = v.hidden_size, heads = v.num_heads, hd = D / heads, Np = Math.ceil(N / 16) * 16;
    const prog = new Program(g, this.bindings.vision[i]);
    const tb = s.tables[i];
    // A small crop can fit all heads in the same space as a few frame heads.
    const batchSize = Math.min(heads, Math.floor(this.attentionElements / (N * Np)));
    const tag = i === 0 ? 'frame' : 'fovea';
    this.linear(prog, 'f32', { M: N, x: s.patches[i], w: w['v.patch.w'], y: s.h, bias: w['v.patch.b'] }, `${tag}.vision:patch`);
    prog.add(k.pos, [s.h, w['v.pos'], tb.idx, tb.wt, this.params([N, D, 0, 0])], Math.ceil(N * D / 256), `${tag}.vision:pos`);
    const lnU = this.params([D, 0, D, 0, D, F(1e-6), 0, 0]);
    for (let b = 0; b < v.depth; b++) {
      const p = `v${b}.`;
      prog.add(k.ln16, [s.h, s.x, w[p + 'norm1.w'], w[p + 'norm1.b'], lnU], this.rows(N), `${tag}.vision:ln`);
      this.linear(prog, 'f16', { M: N, x: s.x, w: w[p + 'qkv.w'], y: s.qkv, bias: w[p + 'qkv.b'] }, `${tag}.vision:qkv`);
      prog.add(k.vrope, [s.qkv, tb.cos, tb.sin, this.params([N, heads, hd, 3 * D, D, 0, 0, 0])], Math.ceil(N * heads * (hd / 2) / 64), `${tag}.vision:rope`);
      for (let h = 0; h < heads; h += batchSize) {
        const batch = Math.min(heads - h, batchSize), offset = h * hd;
        this.mm(prog, k.mm.f32, { M: N, N, K: hd, x: s.qkv, w: s.qkv, y: s.S, xOff: offset, xStride: 3 * D, wOff: D + offset, wStride: 3 * D, yStride: Np, batch, xBatch: hd, wBatch: hd, yBatch: N * Np }, `${tag}.vision:scores`);
        prog.add(k.softmax, [s.S, s.P, this.params([N, N, Np, 0, F(1 / Math.sqrt(hd)), 0, 0, 0])], this.rows(batch * N), `${tag}.vision:softmax`);
        this.mm(prog, k.mm.nn16, { M: N, N: hd, K: Np, kValid: N, x: s.P, w: s.qkv, y: s.O, xStride: Np, wOff: 2 * D + offset, yOff: offset, wStride: 3 * D, yStride: D, batch, xBatch: N * Np, wBatch: hd, yBatch: hd }, `${tag}.vision:pv`);
      }
      this.linear(prog, 'add_f32', { M: N, x: s.O, w: w[p + 'proj.w'], y: s.h, bias: w[p + 'proj.b'] }, `${tag}.vision:proj`);
      prog.add(k.ln16, [s.h, s.x, w[p + 'norm2.w'], w[p + 'norm2.b'], lnU], this.rows(N), `${tag}.vision:ln`);
      this.linear(prog, 'gelu_tanh', { M: N, x: s.x, w: w[p + 'fc1.w'], y: s.mlp, bias: w[p + 'fc1.b'] }, `${tag}.vision:fc1`);
      this.linear(prog, 'add_f32', { M: N, x: s.mlp, w: w[p + 'fc2.w'], y: s.h, bias: w[p + 'fc2.b'] }, `${tag}.vision:fc2`);
    }
    prog.add(k.ln16, [s.h, s.x, w['v.merger.norm.w'], w['v.merger.norm.b'], lnU], this.rows(N), `${tag}.vision:merger`);
    const Nm = N / 4, Dm = 4 * D;
    this.linear(prog, 'gelu_erf', { M: Nm, x: s.x, w: w['v.merger.fc1.w'], y: s.merge, bias: w['v.merger.fc1.b'] }, `${tag}.vision:merger`);
    const row0 = i === 0 ? this.shape.frameRow : this.shape.foveaRow;
    this.linear(prog, 'f32', { M: Nm, x: s.merge, w: w['v.merger.fc2.w'], y: this.l.h, bias: w['v.merger.fc2.b'], yOff: row0 * v.out_hidden_size }, `${tag}.vision:merger`);
    return prog;
  }

  buildLanguage(path = 'language') {
    const m = this.model, k = m.kernels, w = m.w, g = this.gpu, s = this.l, t = m.text;
    const replay = path === 'frame', suffix = path === 'suffix';
    const start = replay ? this.shape.frameRow : suffix ? this.shape.foveaRow : 0;
    const total = this.shape.L, L = total - start, H = t.hidden_size, Lp = this.Lp;
    const cut = this.compare && !suffix ? this.shape.foveaRow : 0;
    const offset = start * H;
    const prog = Object.assign(new Program(g, this.bindings[path]), { ends: [] }); // where a submission ends
    if (!start) prog.add(k.scatter, [s.h, s.src, s.rows, this.params([this.shape.scatterRows, H, 0, 0])], Math.ceil(this.shape.scatterRows * H / 256), 'lm:embed');
    const rmsU = this.params([H, offset, H, 0, H, F(t.rms_norm_eps), 0, 0]);
    // When only the frame changed, attention keeps the prompt K/V. GDN
    // replays its saved inputs to regenerate the state before the crop.
    // The output projection and MLP need only the new rows.
    const gdnRows = replay ? total : L;
    const gdnRms = replay ? this.params([H, offset, H, offset, H, F(t.rms_norm_eps), 0, 0]) : rmsU;
    t.layer_types.forEach((kind, i) => {
      const p = `l${i}.`;
      const layer = this.layers[i];
      prog.add(k.rms16, [s.h, w[p + 'in_norm'], s.x, kind === 'linear_attention' ? gdnRms : rmsU], this.rows(L), 'lm:norm');
      if (kind === 'linear_attention') {
        if (layer.prompt && !suffix) {
          const buffers = replay ? [layer.prompt, s.x] : [s.x, layer.prompt];
          const bytes = this.shape.frameRow * H * g.halfBytes;
          prog.add(k.copyPrompt, buffers, bytes / K.PROMPT_COPY_BYTES, 'lm:prompt');
        }
        this.linear(prog, 'f32', { M: gdnRows, x: s.x, w: w[p + 'in_proj.w'], y: s.proj }, 'lm:gdn.proj');
        prog.add(k.conv, [s.proj, w[p + 'conv.w'], s.conv, layer.history, this.params([gdnRows, this.projW, 6144, 32, 16, F(1 / Math.sqrt(128)), cut, Number(suffix)]), w[p + 'A_log'], w[p + 'dt_bias']], [gdnRows, 48], 'lm:gdn.conv');
        prog.add(k.rec, [s.conv, s.proj, s.rec, layer.state, this.params([gdnRows, 6144, this.projW, 8208, 8192, 2048, 4096, 16, cut, Number(suffix)])], [g.subgroups ? 32 : 16, 16], 'lm:gdn.rec');
        prog.add(k.gdnNorm, [s.rec, s.proj, w[p + 'gdn_norm'], s.gn, this.params([gdnRows, 16, this.projW, 6144, F(t.rms_norm_eps), 0, 0, 0])], [gdnRows, 16], 'lm:gdn.norm');
        this.linear(prog, 'add_f32', { M: L, x: s.gn, xOff: replay ? start * 2048 : 0, w: w[p + 'out_proj.w'], y: s.h, yOff: offset }, 'lm:gdn.out');
      } else {
        this.linear(prog, 'f32', { M: L, x: s.x, w: w[p + 'qkv.w'], y: s.qkv }, 'lm:attn.qkv');
        prog.add(k.attnPrep, [s.qkv, w[p + 'q_norm'], w[p + 'k_norm'], s.cos, s.sin, s.Q, layer.K, layer.V, this.params([L, 5120, 8, 2, 256, 64, F(t.rms_norm_eps), start])], [L, 12], 'lm:attn.prep');
        this.mm(prog, k.mm.scores, { M: L, N: total, K: 256, shift: start, x: s.Q, w: layer.K, y: s.S, xStride: 2048, wStride: 512, yStride: Lp, batch: 8, xBatch: 256, wBatch: 256, yBatch: L * Lp, group: 4 }, 'lm:attn.scores');
        prog.add(k.softmaxCausal, [s.S, s.P, this.params([L, total, Lp, start, F(1 / 16), 0, 0, 0])], this.rows(8 * L), 'lm:attn.softmax');
        this.mm(prog, k.mm.pv, { M: L, N: 256, K: Lp, kValid: total, shift: start, x: s.P, w: layer.V, y: s.O, xStride: Lp, wStride: 512, yStride: 2048, batch: 8, xBatch: L * Lp, wBatch: 256, yBatch: 256, group: 4 }, 'lm:attn.pv');
        prog.add(k.attnGate, [s.O, s.qkv, this.params([L, 8, 256, 5120])], Math.ceil(L * 2048 / 256), 'lm:attn.gate');
        this.linear(prog, 'add_f32', { M: L, x: s.O, w: w[p + 'o_proj.w'], y: s.h, yOff: offset }, 'lm:attn.out');
      }
      prog.add(k.rms16, [s.h, w[p + 'post_norm'], s.x, rmsU], this.rows(L), 'lm:norm');
      this.linear(prog, 'silu_mul', { M: L, x: s.x, w: w[p + 'gate_up.w'], y: s.mlp }, 'lm:mlp.up');
      this.linear(prog, 'add_f32', { M: L, x: s.mlp, w: w[p + 'down.w'], y: s.h, yOff: offset }, 'lm:mlp.down');
      if (i % SUBMIT_LAYERS === SUBMIT_LAYERS - 1) prog.ends.push(prog.steps.length);
    });
    // The pointer head still reads the final hidden rows of the prefix.
    const finalU = start ? this.params([H, offset, H, offset, H, F(t.rms_norm_eps), 0, 0]) : rmsU;
    prog.add(k.rms32, [s.h, w.norm, s.out, finalU], this.rows(L), 'lm:final');
    return prog;
  }

  buildHeads() {
    const m = this.model, k = m.kernels, w = m.w, g = this.gpu, s = this.hd, out = this.l.out;
    const L = this.shape.L, I = this.shape.imageRows.length, P = this.shape.promptLength;
    const prog = new Program(g, this.bindings.heads);
    prog.add(k.lnGather32, [out, s.imgLN, s.imageRows, this.params([1024, 0, 1024, 0, 1024, F(1e-5), 0, 0])], this.rows(I), 'heads');
    prog.add(k.pointerKeys, [s.imgLN, w['h.pointer_head.key.w'], w['h.pointer_head.key.b'], s.keys, s.imagePos], [4, Math.ceil(I / 16)], 'heads');
    prog.add(k.ln32, [out, s.promptLN, this.params([1024, 0, 1024, 0, 1024, F(1e-5), 0, 0])], this.rows(P), 'heads');
    prog.add(k.ln32, [out, s.actLN, this.params([2048, (L - 2) * 1024, 2048, 0, 2048, F(1e-5), 0, 0])], 1, 'heads');
    prog.add(k.dense, [s.actLN, w['h.pointer_head.query.w'], w['h.pointer_head.query.b'], s.queries, this.params([1, 256, 2048, 2048, 0, 2048, 0, 0])], [4, 1], 'heads');
    prog.add(k.dense, [s.promptLN, w['h.pointer_head.prompt_query.w'], w['h.pointer_head.prompt_query.b'], s.queries, this.params([P, 256, 1024, 1024, 0, 1024, 256, 0])], [4, P], 'heads');
    prog.add(k.pointer, [s.queries, s.keys, s.heat, this.params([I, P + 1, 256, 0])], Math.ceil(I / 2), 'heads');
    prog.add(k.dense, [out, w['h.task_status_head.projection.w'], w['h.task_status_head.projection.b'], s.logits, this.params([1, 3, 2048, 2048, (L - 4) * 1024, 2048, 0, 0])], [1, 1], 'heads');
    prog.add(k.dense, [out, w['h.step_expert.projection.w'], w['h.step_expert.projection.b'], s.logits, this.params([1, 7, 2048, 2048, (L - 2) * 1024, 2048, 8, 0])], [1, 1], 'heads');
    return prog;
  }

  // Write per-step inputs. patches: [Uint16Array f16 frame, Uint16Array f16 fovea], or null when
  // a GpuPixels program (pixels.js) writes them; rows: Float32Array(R*1024) of text/state/head
  // embeddings and rowIndex: Uint32Array(R); cos/sin: Float32Array(L*64).
  write({ patches, rows, rowIndex, cos, sin, imagePositions, prefixKey }, probe = false) {
    this.prefixKey = prefixKey;
    const q = this.gpu.device.queue;
    patches?.forEach((p, i) => {
      if (!this.gpu.half && p instanceof Float32Array) q.writeBuffer(this.v.patches[i], 0, p);
      else this.gpu.writeHalf(this.v.patches[i], 0, p);
    });
    // A click check replaces the last output and input buffers, even if
    // the next primary step uses the same images as before the check.
    const saved = this.savedInputs;
    this.savedInputs = this.pendingInputs = null;
    this.sameHost = false;
    if (this.compare && !probe && imagePositions && prefixKey !== undefined) {
      const inputs = [imagePositions, rows, rowIndex, cos, sin].map(a =>
        new Uint32Array(a.buffer, a.byteOffset, a.byteLength / 4));
      this.sameHost = !!saved && inputs.every((a, i) => sameWords(saved[i], a));
      this.pendingInputs = saved ?? [];
      if (this.sameHost) return;
      inputs.forEach((a, i) => {
        if (this.pendingInputs[i]?.length !== a.length) this.pendingInputs[i] = a.slice();
        else this.pendingInputs[i].set(a);
      });
    }
    if (imagePositions) q.writeBuffer(this.hd.imagePos, 0, imagePositions);
    q.writeBuffer(this.l.src, 0, rows);
    q.writeBuffer(this.l.rows, 0, rowIndex);
    q.writeBuffer(this.l.cos, 0, cos);
    q.writeBuffer(this.l.sin, 0, sin);
  }

  // The mapped buffer holds the heatmap, 16 logits and two change flags.
  // A direct cache check can reuse it after unmapping the previous step.
  stage(encoder, output, flags) {
    const bytes = this.shape.imageRows.length * 4;
    const buffer = this.readback ??= this.gpu.device.createBuffer({
      size: bytes + 72, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    if (output) {
      encoder.copyBufferToBuffer(this.hd.heat, 0, buffer, 0, bytes);
      encoder.copyBufferToBuffer(this.hd.logits, 0, buffer, bytes, 64);
    }
    if (flags) encoder.copyBufferToBuffer(this.changed, 0, buffer, bytes + 64, 8);
    this.gpu.device.queue.submit([encoder.finish()]);
    return buffer;
  }

  // Indirect dispatches save a round trip on devices with slow readback.
  // On fast devices, omitting unused dispatches on the CPU costs less.
  // Measure the first two real checks, including preprocessing. Do not
  // switch paths because of a single compilation or scheduling stall.
  async readChanges(encoder, repeat) {
    // When the CPU inputs match, read the previous result alongside
    // the flags. A hit then needs only one queue submission and map.
    const start = performance.now();
    const flag = this.stage(encoder, repeat, true);
    await flag.mapAsync(GPUMapMode.READ);
    const bytes = flag.getMappedRange();
    const [frame, crop] = new Uint32Array(bytes, bytes.byteLength - 8, 2);
    const data = repeat && !frame && !crop ? new Float32Array(bytes.slice(0)) : null;
    flag.unmap();
    if (this.checksLeft) {
      if (performance.now() - start < 32) this.checksLeft = 0;
      else if (--this.checksLeft === 0) this.buildDispatches();
    }
    return { reuse: [frame === 0, crop === 0], data };
  }

  // A submission per image and per SUBMIT_LAYERS layers. Returns the encoder for what follows.
  encode(encoder, probe = false, { resume = false, reuse = [false, false], indirect } = {}) {
    const { language, frame, suffix, vision, heads } = this.programs, { device } = this.gpu;
    const cut = () => { device.queue.submit([encoder.finish()]); encoder = device.createCommandEncoder(); };
    const decode = (program, from, skip) => {
      for (const end of program.ends) { program.encode(encoder, from, end, skip); cut(); from = end; }
      program.encode(encoder, from, undefined, skip);
    };
    language.encode(encoder, 0, 1);
    // For indirect dispatch, preload the saved features. Only a changed
    // image overwrites them. A direct hit skips the corresponding pass.
    const hit = probe || (resume && reuse[0]);
    for (let i = hit ? 1 : 0; i < 2; i++) {
      const features = !probe && this.images?.[i].features;
      const offset = (i ? this.shape.foveaRow : this.shape.frameRow) * this.model.text.hidden_size * 4;
      if (indirect || reuse[i]) encoder.copyBufferToBuffer(features, 0, this.l.h, offset, features.size);
      if (!reuse[i]) {
        vision[i].encode(encoder, 0, undefined, indirect);
        if (features) encoder.copyBufferToBuffer(this.l.h, offset, features, 0, features.size);
        cut();
      }
    }
    if (hit) decode(suffix, 0);
    else if (indirect && resume) {
      // The GPU chooses the frame or crop path. It skips both on an
      // exact repeat. A new prompt always runs the full decoder.
      if (frame) decode(frame, 0, indirect);
      else decode(language, 1, indirect);
      decode(suffix, 0, indirect);
    } else if (resume && frame) decode(frame, 0);
    else decode(language, 1);
    heads.encode(encoder);
    return encoder;
  }

  async run(pre = []) {
    let encoder = this.gpu.device.createCommandEncoder();
    for (const p of pre) p.encode(encoder);
    const key = this.prefixKey;
    const resume = this.imagesValid && key !== undefined && key === this.savedKey;
    const repeat = resume && this.sameHost;
    this.sameHost = false;
    this.savedKey = undefined;
    let reuse, indirect;
    if (this.imagesValid) {
      this.imagesValid = false;
      if (this.indirect && repeat) this.gpu.device.queue.writeBuffer(this.changed, 0, new Uint32Array([0, 0, 1]));
      else encoder.clearBuffer(this.changed);
      this.compare.encode(encoder);
      indirect = this.indirect;
      if (!indirect) {
        const checked = await this.readChanges(encoder, repeat);
        reuse = checked.reuse;
        if (checked.data) return this.result(checked.data, key, reuse, { resume, repeat });
        encoder = this.gpu.device.createCommandEncoder();
      }
    } else if (this.compare) {
      for (const { patches, previous } of this.images) encoder.copyBufferToBuffer(patches, 0, previous, 0, patches.size);
    }
    return this.finish(encoder, { key, resume, reuse, indirect, repeat });
  }

  // The caller owns the same textures until the click check completes.
  // Leave the cached image pair intact. The probe does not replace either
  // the primary crop's features or its saved patches.
  runCrop(pixels, inputs) {
    if (!this.compare || inputs.patches || inputs.prefixKey === undefined || inputs.prefixKey !== this.savedKey) {
      throw new Error('A second crop requires a completed step with the same prompt and GPU frames');
    }
    this.savedKey = undefined;
    this.write(inputs, true);
    const encoder = this.gpu.device.createCommandEncoder();
    pixels.encodeCrop(encoder);
    return this.finish(encoder, { key: inputs.prefixKey, probe: true });
  }

  async finish(encoder, { key, probe = false, resume = false, reuse = [false, false], indirect, repeat = false }) {
    const I = this.shape.imageRows.length;
    const readback = this.stage(this.encode(encoder, probe, { resume, reuse, indirect }), true, indirect);
    await readback.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();
    if (indirect) {
      const [frame, crop] = new Uint32Array(data.buffer, (I + 16) * 4, 2);
      reuse = [frame === 0, crop === 0];
    }
    return this.result(data, key, reuse, { resume, repeat, probe });
  }

  result(data, key, reuse, { resume, repeat, probe = false }) {
    const I = this.shape.imageRows.length;
    this.savedKey = key;
    this.savedInputs = this.pendingInputs;
    this.pendingInputs = null;
    if (this.compare) this.imagesValid = true;
    const hit = probe || (resume && reuse[0]);
    return {
      prefixHit: hit, visionHits: reuse, decoderHit: repeat && reuse[0] && reuse[1],
      promptHit: this.cachePrompt && resume && !reuse[0],
      heatmap: data.subarray(0, I), status: data.subarray(I, I + 3), gesture: data.subarray(I + 8, I + 15),
    };
  }

  async profile(fine = false) {
    this.savedKey = undefined;
    const all = new Program(this.gpu);
    all.steps = [this.programs.language.steps[0], ...this.programs.vision.flatMap(p => p.steps), ...this.programs.language.steps.slice(1), ...this.programs.heads.steps];
    return all.profile(fine ? (label => label) : (label => label.split(':')[0] + ':' + (label.split(':')[1] || '').split('.')[0]));
  }
}

// Decode-at-load of trellis-coded weights (tools/tcq_codec.py) into the float16 matrices the
// runtime multiplies with (float32 on GPUs without shader-f16). Per coded part: trellis walk -> row scale -> inverse output rotation
// (over rows) -> inverse input rotation (over columns) -> float16 rows of the destination matrix
// (with a row offset and stride, so fused matrices such as gate/up can be assembled).

import { Program } from './gpu.js';
import { rotateBack, rotationRounds } from './rotation.js';

const SEQ = 256;
const MAX_X = 65535;

const DECODE = `
struct U { rows: u32, cols: u32, K: u32, L: u32, nseq: u32, perSeq: u32, rowStride: u32, colStride: u32 };
@group(0) @binding(0) var<storage, read> bits: array<u32>;
@group(0) @binding(1) var<storage, read> lut: array<f32>;
@group(0) @binding(2) var<storage, read> scale: array<f32>;
@group(0) @binding(3) var<storage, read_write> out: array<f32>;
@group(0) @binding(4) var<uniform> u: U;
fn readBits(pos: u32, n: u32) -> u32 {
  let w = pos >> 5u;
  let sh = pos & 31u;
  var v = bits[w] >> sh;
  if (sh + n > 32u) { v = v | (bits[w + 1u] << (32u - sh)); }
  return v & ((1u << n) - 1u);
}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  // Each 16 x 16 tile is one trellis. Decode its rows in parallel.
  let id = (wg.y * ${MAX_X}u + wg.x) * 64u + li;
  let q = id / 16u;
  if (q >= u.nseq) { return; }
  let r = id % u.rows;
  let col = (id / u.rows) * 16u;
  let mask = (1u << u.L) - 1u;
  // After ceil(L/K) transitions the L-bit state no longer depends on
  // the seed. Replay only those codes, including the first one in this row.
  let first = (id % 16u) * 16u;
  let base = q * u.perSeq;
  let count = (u.L + u.K - 1u) / u.K;
  var s = 0u;
  if (first < count) { s = readBits(base, u.L); }
  var pos = base + u.L + (first - min(first, count)) * u.K;
  for (var t = 0u; t < min(first, count); t++) {
    s = ((s << u.K) | readBits(pos, u.K)) & mask;
    pos += u.K;
  }
  let dst = r * u.rowStride + col * u.colStride;
  let factor = scale[r];
  out[dst] = lut[s] * factor;
  for (var j = 1u; j < 16u; j++) {
    s = ((s << u.K) | readBits(pos, u.K)) & mask;
    pos += u.K;
    out[dst + j * u.colStride] = lut[s] * factor;
  }
}`;

// One inverse RPBH round, part 1: per (vector, block) FWHT in workgroup memory, then signs and
// normalization. Both matrices store each vector contiguously.
const FWHT_BINDINGS = `
struct U { count: u32, dim: u32, block: u32, norm: f32 };
@group(0) @binding(0) var<storage, read> X: array<vec4f>;
@group(0) @binding(1) var<storage, read> signs: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4f>;
@group(0) @binding(3) var<uniform> u: U;
`;
const FWHT = `${FWHT_BINDINGS}
// Each lane starts with four consecutive values. The first two
// butterfly stages stay in registers. Larger stages exchange vectors.
var<workgroup> sm: array<vec4f, 1024>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let blocks = u.dim / u.block;
  let id = wg.y * ${MAX_X}u + wg.x;
  let v = id / blocks;
  if (v >= u.count) { return; }
  let n = u.block / 4u;
  let base = (id % blocks) * n;
  let start = v * (u.dim / 4u) + base;
  for (var k = li; k < n; k += 128u) {
    let a = X[start + k];
    let b = vec4f(a.x + a.y, a.x - a.y, a.z + a.w, a.z - a.w);
    sm[k] = vec4f(b.xy + b.zw, b.xy - b.zw);
  }
  workgroupBarrier();
  for (var h = 1u; h < n; h *= 2u) {
    for (var p = li; p < n / 2u; p += 128u) {
      let i = p + (p & ~(h - 1u));
      let a = sm[i]; let b = sm[i + h];
      sm[i] = a + b; sm[i + h] = a - b;
    }
    workgroupBarrier();
  }
  for (var k = li; k < n; k += 128u) { Y[start + k] = sm[k] * signs[base + k] * u.norm; }
}`;

// One subgroup per block. Keep all intermediate results in registers.
// The upper lane computes lower - upper to match the scalar butterfly.
function subgroupFwht(block) {
  const count = block / 128;
  const each = f => Array.from({ length: count }, (_, i) => f(i)).join('\n  ');
  const combine = [];
  for (let h = 1; h < count; h *= 2) {
    for (let i = 0; i < count; i++) {
      if (i & h) continue;
      combine.push(`{ let a = x${i}; x${i} = a + x${i + h}; x${i + h} = a - x${i + h}; }`);
    }
  }
  return `enable subgroups;
${FWHT_BINDINGS}
@compute @workgroup_size(32)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(subgroup_invocation_id) lane: u32) {
  let id = wg.y * ${MAX_X}u + wg.x;
  let start = id * ${block / 4}u + lane;
  let offset = start % (u.dim / 4u);
  ${each(i => `var x${i}: vec4f;
  {
    let a = X[start + ${32 * i}u];
    let b = vec4f(a.x + a.y, a.x - a.y, a.z + a.w, a.z - a.w);
    x${i} = vec4f(b.xy + b.zw, b.xy - b.zw);
  }`)}
  for (var h = 1u; h < 32u; h *= 2u) {
    ${each(i => `{
      let y = subgroupShuffleXor(x${i}, h);
      x${i} = select(x${i} + y, y - x${i}, (lane & h) != 0u);
    }`)}
  }
  ${combine.join('\n  ')}
  ${each(i => `Y[start + ${32 * i}u] = x${i} * signs[offset + ${32 * i}u] * u.norm;`)}
}`;
}

// The final input permutation also converts and interleaves the rows.
// The output rotation transposes 16 columns together for adjacent stores.
function gather({ transpose = false, store = false } = {}) {
  const dtype = store ? 'f16' : 'f32';
  return `${store ? 'enable f16;' : ''}
struct U { count: u32, dim: u32, stride: u32, offset: u32 };
@group(0) @binding(0) var<storage, read> Y: array<f32>;
@group(0) @binding(1) var<storage, read> inverse: array<u32>;
@group(0) @binding(2) var<storage, read_write> X: array<${dtype}>;
@group(0) @binding(3) var<uniform> u: U;
${transpose ? `
@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= u.count || id.y >= u.dim) { return; }
  X[id.y * u.count + id.x] = Y[id.x * u.dim + inverse[id.y]];
}` : `
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let e = (wg.y * ${MAX_X}u + wg.x) * 256u + li;
  if (e >= u.count * u.dim) { return; }
  let v = e / u.dim;
  let k = e % u.dim;
  X[u.offset + v * u.stride + k] = ${dtype}(Y[v * u.dim + inverse[k]]);
}`}`;
}

function grid(n) {
  return n <= MAX_X ? [n, 1] : [MAX_X, Math.ceil(n / MAX_X)];
}

function f16ToF32(bytes) {
  return new Float32Array(new Float16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2));
}

// Names of bundle tensors that only feed a decoder (not uploaded as weights).
export function partTensors(spec) {
  const out = new Set([spec.lut]);
  for (const t of Object.values(spec.tensors)) for (const p of t.parts) for (const n of Object.values(p.data)) out.add(n);
  if (spec.embedding) for (const n of Object.values(spec.embedding.data)) out.add(n);
  return out;
}

export class CodecDecoder {
  constructor(gpu, bundle) {
    this.gpu = gpu;
    this.bundle = bundle;
    this.spec = bundle.meta.codec;
    this.kernels = {
      decode: gpu.pipeline(DECODE, 'tcq-decode'),
      fwht: gpu.pipeline(FWHT, 'tcq-fwht'),
      gather: gpu.pipeline(gather(), 'tcq-gather'),
      transpose: gpu.pipeline(gather({ transpose: true }), 'tcq-transpose'),
      store: gpu.pipeline(gather({ store: true }), 'tcq-store'),
    };
    this.tables = new Map();
    this.lut = gpu.upload(bundle.get(this.spec.lut), undefined, 'tcq-lut');
  }

  rounds(dim, seed) {
    const key = `${dim}:${seed}`;
    if (!this.tables.has(key)) {
      this.tables.set(key, rotationRounds(dim, seed).map(r => ({
        ...r, signsBuf: this.gpu.upload(r.signs), inverseBuf: this.gpu.upload(r.inverse),
      })));
    }
    return this.tables.get(key);
  }

  // Decode transposed for an output rotation. Restore row-major order
  // during its last gather, before the input rotation.
  addInverseRotation(program, a, b, part, overRows, dest) {
    const { rows, cols } = part;
    const seed = overRows ? part.seedOut : part.seedIn;
    const count = overRows ? cols : rows, dim = overRows ? rows : cols;
    const rounds = this.rounds(dim, seed);
    for (let r = rounds.length - 1; r >= 0; r--) {
      const round = rounds[r];
      const u1 = new ArrayBuffer(16);
      new Uint32Array(u1).set([count, dim, round.block]);
      new Float32Array(u1)[3] = 1 / Math.sqrt(round.block);
      const transpose = overRows && r === 0;
      const store = !overRows && r === 0;
      const groups = count * (dim / round.block);
      let fwht = this.kernels.fwht;
      // A single subgroup must cover exactly one block. Larger grids
      // need the bounds check in the shared-memory kernel.
      if (this.gpu.subgroups && round.block >= 128 && round.block <= 1024 && groups <= MAX_X) {
        fwht = this.kernels[round.block] ??= this.gpu.pipeline(subgroupFwht(round.block), 'tcq-fwht');
      }
      program.add(fwht, [a, round.signsBuf, b, this.gpu.uniform(u1)], grid(groups), 'tcq-fwht');
      const stride = store ? part.rowStride * cols : dim;
      const offset = store ? part.rowOffset * cols : 0;
      const u2 = this.gpu.uniform(new Uint32Array([count, dim, stride, offset]));
      const kernel = transpose ? this.kernels.transpose : store ? this.kernels.store : this.kernels.gather;
      const work = transpose ? [Math.ceil(count / 16), Math.ceil(dim / 16)] : grid(Math.ceil(count * dim / 256));
      program.add(kernel, [b, round.inverseBuf, store ? dest : a, u2], work);
    }
  }

  // Decode every coded tensor; returns { runtimeName: GPUBuffer (float16 [rows, cols]) }.
  async decodeAll(onProgress) {
    const gpu = this.gpu;
    const entries = Object.entries(this.spec.tensors);
    let maxPart = 0, maxBits = 0, maxRows = 0;
    for (const [, t] of entries) for (const p of t.parts) if (p.codec === 'tcq') {
      maxPart = Math.max(maxPart, p.rows * p.cols);
      maxBits = Math.max(maxBits, this.bundle.bytesOf(p.data.bits).byteLength);
      maxRows = Math.max(maxRows, p.rows);
    }
    const a = gpu.buffer(maxPart * 4, undefined, 'tcq-a'), b = gpu.buffer(maxPart * 4, undefined, 'tcq-b');
    const bitsBuf = gpu.buffer(maxBits + 8, undefined, 'tcq-bits');
    const scaleBuf = gpu.buffer(maxRows * 4, undefined, 'tcq-scale');
    const out = {};
    let done = 0, pending = 0;
    for (const [name, t] of entries) {
      const dest = gpu.buffer(t.rows * t.cols * gpu.halfBytes, undefined, name);
      for (const p of t.parts) {
        if (p.codec === 'f16') {
          if (p.rowStride !== 1) throw new Error(`${name}: float16 parts must be contiguous`);
          gpu.writeHalf(dest, p.rowOffset * t.cols * 2, this.bundle.bytesOf(p.data.w));
          continue;
        }
        const program = new Program(gpu);
        const words = this.bundle.bytesOf(p.data.bits);
        // Writes and submissions share a queue. Each part consumes these
        // buffers before the next write, without a CPU wait per part.
        gpu.device.queue.writeBuffer(bitsBuf, 0, words);
        gpu.device.queue.writeBuffer(scaleBuf, 0, f16ToF32(this.bundle.bytesOf(p.data.scale)));
        const nseq = p.rows * p.cols / SEQ;
        const transpose = p.seedOut != null;
        const u = new Uint32Array([p.rows, p.cols, p.bits, p.L, nseq, p.L + (SEQ - 1) * p.bits,
          transpose ? 1 : p.cols, transpose ? p.rows : 1]);
        program.add(this.kernels.decode, [bitsBuf, this.lut, scaleBuf, a, gpu.uniform(u)], grid(Math.ceil(nseq * 16 / 64)), 'tcq-decode');
        if (transpose) this.addInverseRotation(program, a, b, p, true);
        this.addInverseRotation(program, a, b, p, false, dest);
        program.run();
        if (++pending === 8) {
          await gpu.device.queue.onSubmittedWorkDone();
          pending = 0;
        }
      }
      out[name] = dest;
      onProgress?.(++done, entries.length);
    }
    if (pending) await gpu.device.queue.onSubmittedWorkDone();
    for (const buffer of [a, b, bitsBuf, scaleBuf]) {
      gpu.allocated -= buffer.size;
      buffer.destroy();
    }
    return out;
  }
}

// Row-coded lookup table (tools/tcq_codec.encode_rows), decoded on the CPU one row at a time.
// Used for the token embeddings: the table stays compressed; a prompt needs a few dozen rows.
export class RowTable {
  // limit: how many decoded rows to keep.
  constructor(bundle, spec, limit = Infinity) {
    // These are the only large CPU tensors needed after model load.
    // Own the bytes so a small view cannot retain the entire weight file.
    const own = view => view.byteLength === view.buffer.byteLength ? view : view.slice();
    this.words = own(bundle.get(spec.data.bits));
    this.scale = new Float16Array(own(bundle.get(spec.data.scale)).buffer, 0, spec.rows);
    this.lut = bundle.get(spec.lut).slice();
    this.rows = spec.rows; this.dim = spec.cols; this.bits = spec.bits; this.L = spec.L;
    this.rounds = rotationRounds(spec.cols, spec.seed);
    this.cache = new Map();
    this.limit = limit;
  }

  readBits(pos, n) {
    const w = pos >>> 5, sh = pos & 31;
    let v = this.words[w] >>> sh;
    if (sh + n > 32) v = (v | (this.words[w + 1] << (32 - sh))) >>> 0;
    return n === 32 ? v >>> 0 : (v & ((1 << n) - 1)) >>> 0;
  }

  row(r) {
    if (this.cache.has(r)) return this.cache.get(r);
    const chunks = this.dim / SEQ, per = this.L + (SEQ - 1) * this.bits, mask = (1 << this.L) - 1;
    const out = new Float32Array(this.dim);
    const s0 = this.scale[r];
    for (let c = 0; c < chunks; c++) {
      let pos = (r * chunks + c) * per;
      let s = this.readBits(pos, this.L);
      pos += this.L;
      out[c * SEQ] = this.lut[s] * s0;
      for (let t = 1; t < SEQ; t++) {
        s = ((s << this.bits) | this.readBits(pos, this.bits)) & mask;
        pos += this.bits;
        out[c * SEQ + t] = this.lut[s] * s0;
      }
    }
    const v = rotateBack(out, this.rounds);
    if (this.cache.size >= this.limit) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(r, v);
    return v;
  }
}

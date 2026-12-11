// Decode-at-load of trellis-coded weights (tools/tcq_codec.py) into the float16 matrices the
// runtime multiplies with (float32 on GPUs without shader-f16). Per coded part: trellis walk -> row scale -> inverse output rotation
// (over rows) -> inverse input rotation (over columns) -> float16 rows of the destination matrix
// (with a row offset and stride, so fused matrices such as gate/up can be assembled).

import { Program } from './gpu.js';
import { rotateBack, rotationRounds } from './rotation.js';

const SEQ = 256;
const MAX_X = 65535;

const DECODE = `
struct U { rows: u32, cols: u32, K: u32, L: u32, nseq: u32, perSeq: u32, pad0: u32, pad1: u32 };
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
  let q = (wg.y * ${MAX_X}u + wg.x) * 64u + li;
  if (q >= u.nseq) { return; }
  let tiles = u.rows / 16u;
  let b = q / tiles;
  let i = q % tiles;
  let mask = (1u << u.L) - 1u;
  var pos = q * u.perSeq;
  var s = readBits(pos, u.L);
  pos += u.L;
  for (var t = 0u; t < ${SEQ}u; t++) {
    if (t > 0u) {
      s = ((s << u.K) | readBits(pos, u.K)) & mask;
      pos += u.K;
    }
    let r = i * 16u + t / 16u;
    out[r * u.cols + b * 16u + t % 16u] = lut[s] * scale[r];
  }
}`;

// One inverse RPBH round, part 1: per (vector, block) FWHT in workgroup memory, then signs and
// normalization. Reads X with strides (element se, vector sv); writes Y as [count, dim].
const FWHT = `
struct U { count: u32, dim: u32, block: u32, se: u32, sv: u32, norm: f32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var<storage, read> X: array<f32>;
@group(0) @binding(1) var<storage, read> signs: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<f32>;
@group(0) @binding(3) var<uniform> u: U;
var<workgroup> sm: array<f32, 4096>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let blocks = u.dim / u.block;
  let id = wg.y * ${MAX_X}u + wg.x;
  let v = id / blocks;
  let base = (id % blocks) * u.block;
  if (v >= u.count) { return; }
  for (var k = li; k < u.block; k += 256u) { sm[k] = X[v * u.sv + (base + k) * u.se]; }
  workgroupBarrier();
  var h = 1u;
  loop {
    if (h >= u.block) { break; }
    for (var p = li; p < u.block / 2u; p += 256u) {
      let i = (p / h) * 2u * h + (p % h);
      let a = sm[i];
      let c = sm[i + h];
      sm[i] = a + c;
      sm[i + h] = a - c;
    }
    workgroupBarrier();
    h = h * 2u;
  }
  for (var k = li; k < u.block; k += 256u) { Y[v * u.dim + base + k] = sm[k] * signs[base + k] * u.norm; }
}`;

// Part 2: out[v * sv + k * se] = Y[v * dim + inverse[k]].
const GATHER = `
struct U { count: u32, dim: u32, se: u32, sv: u32 };
@group(0) @binding(0) var<storage, read> Y: array<f32>;
@group(0) @binding(1) var<storage, read> inverse: array<u32>;
@group(0) @binding(2) var<storage, read_write> X: array<f32>;
@group(0) @binding(3) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let e = (wg.y * ${MAX_X}u + wg.x) * 256u + li;
  if (e >= u.count * u.dim) { return; }
  let v = e / u.dim;
  let k = e % u.dim;
  X[v * u.sv + k * u.se] = Y[v * u.dim + inverse[k]];
}`;

const SCATTER = `
enable f16;
struct U { rows: u32, cols: u32, rowOffset: u32, rowStride: u32 };
@group(0) @binding(0) var<storage, read> src: array<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<f16>;
@group(0) @binding(2) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let e = (wg.y * ${MAX_X}u + wg.x) * 256u + li;
  if (e >= u.rows * u.cols) { return; }
  let r = e / u.cols;
  let c = e % u.cols;
  dst[(u.rowOffset + r * u.rowStride) * u.cols + c] = f16(src[e]);
}`;

function grid(n) {
  return n <= MAX_X ? [n, 1] : [MAX_X, Math.ceil(n / MAX_X)];
}

function f16ToF32(bytes) {
  return new Float32Array(new Float16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2));
}

export class CodecDecoder {
  constructor(gpu, bundle) {
    this.gpu = gpu;
    this.bundle = bundle;
    this.spec = bundle.meta.codec;
    this.kernels = {
      decode: gpu.pipeline(DECODE, 'tcq-decode'),
      fwht: gpu.pipeline(FWHT, 'tcq-fwht'),
      gather: gpu.pipeline(GATHER, 'tcq-gather'),
      scatter: gpu.pipeline(SCATTER, 'tcq-scatter'),
    };
    this.tables = new Map();
    this.lut = gpu.upload(bundle.get(this.spec.lut), undefined, 'tcq-lut');
  }

  // Names of bundle tensors that only feed the decoder (not uploaded as weights).
  partTensors() {
    const out = new Set([this.spec.lut]);
    for (const t of Object.values(this.spec.tensors)) for (const p of t.parts) for (const n of Object.values(p.data)) out.add(n);
    if (this.spec.embedding) for (const n of Object.values(this.spec.embedding.data)) out.add(n);
    return out;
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

  // Inverse rotation rounds over a [rows, cols] f32 matrix in `a`, along columns (overRows=false:
  // each row is a vector) or along rows (each column is a vector). Uses `b` as scratch.
  addInverseRotation(program, a, b, rows, cols, seed, overRows) {
    const count = overRows ? cols : rows, dim = overRows ? rows : cols;
    const se = overRows ? cols : 1, sv = overRows ? 1 : cols;
    const rounds = this.rounds(dim, seed);
    for (let r = rounds.length - 1; r >= 0; r--) {
      const round = rounds[r];
      const u1 = new ArrayBuffer(32);
      new Uint32Array(u1).set([count, dim, round.block, se, sv]);
      new Float32Array(u1, 20, 1)[0] = 1 / Math.sqrt(round.block);
      program.add(this.kernels.fwht, [a, round.signsBuf, b, this.gpu.uniform(u1)], grid(count * (dim / round.block)), 'tcq-fwht');
      program.add(this.kernels.gather, [b, round.inverseBuf, a, this.gpu.uniform(new Uint32Array([count, dim, se, sv]))], grid(Math.ceil(count * dim / 256)), 'tcq-gather');
    }
  }

  // Decode every coded tensor; returns { runtimeName: GPUBuffer (float16 [rows, cols]) }.
  async decodeAll(onProgress) {
    const gpu = this.gpu;
    const entries = Object.entries(this.spec.tensors);
    let maxPart = 0;
    for (const [, t] of entries) for (const p of t.parts) if (p.codec === 'tcq') maxPart = Math.max(maxPart, p.rows * p.cols);
    const a = gpu.buffer(maxPart * 4, undefined, 'tcq-a'), b = gpu.buffer(maxPart * 4, undefined, 'tcq-b');
    const out = {};
    let done = 0;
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
        const bitsBuf = gpu.buffer(words.byteLength + 8, undefined, 'tcq-bits');
        gpu.device.queue.writeBuffer(bitsBuf, 0, words);
        const scaleBuf = gpu.upload(f16ToF32(this.bundle.bytesOf(p.data.scale)));
        const nseq = p.rows * p.cols / SEQ;
        const u = new Uint32Array([p.rows, p.cols, p.bits, p.L, nseq, p.L + (SEQ - 1) * p.bits, 0, 0]);
        program.add(this.kernels.decode, [bitsBuf, this.lut, scaleBuf, a, gpu.uniform(u)], grid(Math.ceil(nseq / 64)), 'tcq-decode');
        if (p.seedOut !== null && p.seedOut !== undefined) this.addInverseRotation(program, a, b, p.rows, p.cols, p.seedOut, true);
        this.addInverseRotation(program, a, b, p.rows, p.cols, p.seedIn, false);
        program.add(this.kernels.scatter, [a, dest, gpu.uniform(new Uint32Array([p.rows, p.cols, p.rowOffset, p.rowStride]))], grid(Math.ceil(p.rows * p.cols / 256)), 'tcq-scatter');
        program.run();
        await gpu.device.queue.onSubmittedWorkDone();
        bitsBuf.destroy();
        scaleBuf.destroy();
      }
      out[name] = dest;
      onProgress?.(++done, entries.length);
    }
    a.destroy();
    b.destroy();
    gpu.allocated -= 2 * Math.ceil(maxPart * 4 / 16) * 16;
    return out;
  }
}

// Row-coded lookup table (tools/tcq_codec.encode_rows), decoded on the CPU one row at a time.
// Used for the token embeddings: the table stays compressed; a prompt needs a few dozen rows.
export class RowTable {
  constructor(bundle, spec) {
    this.words = bundle.get(spec.data.bits);
    this.scale = new Float16Array(bundle.get(spec.data.scale).buffer, bundle.get(spec.data.scale).byteOffset, spec.rows);
    this.lut = bundle.get(spec.lut);
    this.rows = spec.rows; this.dim = spec.cols; this.bits = spec.bits; this.L = spec.L;
    this.rounds = rotationRounds(spec.cols, spec.seed);
    this.cache = new Map();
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
    this.cache.set(r, v);
    return v;
  }
}

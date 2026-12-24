// Matrix products that read trellis-coded weights (tools/tcq_codec.py) straight from the bitstream.
// The weights stay at about 3 bits in GPU memory. The kernel decodes one tile into workgroup memory,
// multiplies, and discards it.
//
// A state holds the last L / K codes, so a window of the stream gives each weight without a walk.
// REPACK turns a sequence into L / K + 255 equal codes, the oldest bit first, on a word boundary.
// Then four adjacent weights are four overlapping L-bit fields of one 32-bit window.
//
// The coded matrix is Wr = W V (tools/rotation.py), so y = W x is computed as y = Wr (V^T x): the
// rotation acts on the input activations, and all matrices that read them share it. A code rotated
// on the output side too would need one more pass per matrix for the same coding error.

import { halfToFloat, Program } from './gpu.js';
import { EPILOGUES, GELU_ERF } from './kernels.js';
import { rotationRounds } from './rotation.js';

const SEQ = 256, L = 12; // weights per sequence, bits of a trellis state
const MAX_X = 65535;
const COLS = 32; // rows of Wr per tile of the product
export const tileWords = (bits, L) => Math.ceil((L + (SEQ - 1) * bits) / 32);

// Coded bitstream (sequences without padding, codes from bit 0 up) -> tileWords per sequence,
// each code from the top bit down.
export const REPACK = `
struct U { nseq: u32, K: u32, L: u32, words: u32 };
@group(0) @binding(0) var<storage, read> bits: array<u32>;
@group(0) @binding(1) var<storage, read_write> out: array<u32>;
@group(0) @binding(2) var<uniform> u: U;
fn readBits(pos: u32, n: u32) -> u32 {
  let w = pos >> 5u; let sh = pos & 31u;
  var v = bits[w] >> sh;
  if (sh + n > 32u) { v = v | (bits[w + 1u] << (32u - sh)); }
  return v & ((1u << n) - 1u);
}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let id = (wg.y * ${MAX_X}u + wg.x) * 64u + li;
  let q = id / u.words; let w = id % u.words;
  if (q >= u.nseq) { return; }
  let base = q * (u.L + ${SEQ - 1}u * u.K);
  let first = readBits(base, u.L);
  let lead = u.L / u.K;
  var v = 0u;
  for (var c = w * 32u / u.K; c < lead + ${SEQ - 1}u && c * u.K < (w + 1u) * 32u; c++) {
    // The first state is a field of L bits. Its oldest code is the most significant one.
    var code = 0u;
    if (c < lead) { code = (first >> (u.L - (c + 1u) * u.K)) & ((1u << u.K) - 1u); }
    else { code = readBits(base + c * u.K, u.K); }
    let shift = i32((w + 1u) * 32u) - i32((c + 1u) * u.K);
    if (shift >= 0) { v |= code << u32(shift); } else { v |= code >> u32(-shift); }
  }
  out[id] = v;
}`;

// Y = epilogue(scale * (X Wr^T) + bias) for X [M, K] and coded Wr [N, K], N a multiple of 32, K of 16.
// A tile is rows x 32 results, and every decoded weight serves all of its rows. Each of the 64 lanes
// keeps rows / 8 x 4 sums in registers. Per block of 16 columns it reads rows / 16 vectors of X and
// decodes eight adjacent weights. They span L + 7 bits per weight, and two words hold them: they start
// on a multiple of eight codes.
// add_f32 adds PARTS sums over consecutive columns one after another. With split, each sum has its own
// workgroup and layer of Y, and mergeKernel adds them in the same order, so both give the same bits.
// A short input has few tiles, and one long chain of blocks per tile leaves most of the GPU idle.
export const PARTS = 4;
export function packedMatmulKernel({ bits, rows, epilogue, bias, split, half }) {
  // With split, the bias and the scale wait for mergeKernel.
  if (split) bias = false;
  const lane = rows / 8, loads = rows / 16, words = tileWords(bits, L), mask = (1 << L) - 1;
  const add = epilogue === 'add_f32', silu = epilogue === 'silu_mul', parts = add ? PARTS : 1;
  const out = add || epilogue === 'f32' ? 'f32' : 'f16', width = silu ? 2 : 4;
  const seq = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n      ');
  // The tile and the table take 16 bits per value on every device. The size of the workgroup memory
  // decides how many workgroups run at once: with float32 the kernel is more than twice as slow.
  const held = half ? 'vec4<f16>' : 'vec2u', squeeze = v => half ? v : `squeeze(${v})`, widen = v => half ? v : `widen(${v})`;
  const load = block => `${seq(loads, i => `x${i} = X[ia${i} + ${block} * 4u];`)}
      { let a = S[at + ${block} * step]; let b = S[at + ${block} * step + 1u];
        let window = (a << sh) | ((b >> 1u) >> (31u - sh));
        w0 = weights(window); w1 = weights((window << ${4 * bits}u) | ((b << sh) >> ${32 - 4 * bits}u)); }`;
  const store = v => split ? `Y[(part * u.M + row) * (u.N / 4u) + col] = ${v};`
    : `let o = (u.yOff + row * u.yStride) / ${width}u + col; ${
      add ? `Y[o] = fma(${v}, scale[col], Y[o])${bias ? ` + select(vec4f(), B[col], part == ${parts - 1}u)` : ''};`
        : `let v = ${v} * scale[col]${bias ? ' + B[col]' : ''}; Y[o] = vec${width}<${out}>(${EPILOGUES[epilogue]});`}`;
  return `enable f16;
struct U { M: u32, N: u32, K: u32, xOff: u32, xStride: u32, yOff: u32, yStride: u32, p0: u32 };
@group(0) @binding(0) var<storage, read> X: array<vec4<f16>>;
@group(0) @binding(1) var<storage, read> S: array<u32>;
@group(0) @binding(2) var<storage, read> LUT: array<${half ? `f16, ${1 << L}` : `u32, ${1 << (L - 1)}`}>;
${split ? '' : '@group(0) @binding(3) var<storage, read> scale: array<vec4f>;'}
@group(0) @binding(${split ? 3 : 4}) var<storage, read_write> Y: array<vec${width}<${out}>>;
@group(0) @binding(${split ? 4 : 5}) var<uniform> u: U;
${bias ? '@group(0) @binding(6) var<storage, read> B: array<vec4f>;' : ''}
var<workgroup> As: array<${held}, ${rows * 4}>;
var<workgroup> Bs: array<${held}, ${COLS * 4}>;
${half ? 'fn value(s: u32) -> f16 { return LUT[s]; }' : `fn value(s: u32) -> f32 { return unpack2x16float(LUT[s >> 1u])[s & 1u]; }
fn squeeze(v: vec4f) -> vec2u { return vec2u(pack2x16float(v.xy), pack2x16float(v.zw)); }
fn widen(v: vec2u) -> vec4f { return vec4f(unpack2x16float(v.x), unpack2x16float(v.y)); }`}
fn weights(v: u32) -> vec4<f16> {
  return vec4<f16>(${[0, 1, 2, 3].map(i => `value((v >> ${32 - L - bits * i}u) & ${mask}u)`).join(', ')});
}
${epilogue === 'gelu_erf' ? GELU_ERF : ''}
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let row0 = wg.y * ${rows}u; let col0 = wg.x * ${COLS}u;
  let tr = (li / 8u) * ${lane}u; let tc = (li % 8u) * 4u; let col = (col0 + tc) / 4u;
  ${seq(loads, i => `let ia${i} = (u.xOff + min(row0 + (li + ${64 * i}u) % ${rows}u, u.M - 1u) * u.xStride) / 4u + (li + ${64 * i}u) / ${rows}u;`)}
  // Lane li decodes columns 0-7 or 8-15 of row li % 32. Row n of a coded tile starts at code
  // 16 (n % 16). The tiles of 16 columns follow each other.
  let bit = ((li & 15u) * 16u + li / ${COLS}u * 8u) * ${bits}u; let sh = bit & 31u;
  let at = ((col0 + li % ${COLS}u) >> 4u) * ${words}u + (bit >> 5u);
  let to = li + li / ${COLS}u * ${COLS}u;
  let step = u.N / 16u * ${words}u; let blocks = u.K / 16u; let share = (blocks + ${parts - 1}u) / ${parts}u;
  ${seq(lane, i => `var acc${i}: vec4f;`)}
  ${seq(loads, i => `var x${i}: vec4<f16>;`)}
  var w0: vec4<f16>; var w1: vec4<f16>;
  for (var part = ${split ? 'wg.z; part <= wg.z' : `0u; part < ${parts}u`}; part++) {
    let first = part * share; let end = min(first + share, blocks);
    ${seq(lane, i => `acc${i} = vec4f();`)}
    ${load('first')}
    for (var b = first; b < end; b++) {
      ${seq(loads, i => `As[li + ${64 * i}u] = ${squeeze(`x${i}`)};`)}
      Bs[to] = ${squeeze('w0')}; Bs[to + ${COLS}u] = ${squeeze('w1')};
      if (b + 1u < end) { ${load('(b + 1u)')} }
      workgroupBarrier();
      ${seq(4, p => `{
        ${seq(4, j => `let b${j} = ${widen(`Bs[${p * COLS}u + tc + ${j}u]`)};`)}
        ${seq(4, l => `let c${l} = vec4<f16>(b0[${l}], b1[${l}], b2[${l}], b3[${l}]);`)}
        ${seq(lane, i => `{ let a = ${widen(`As[${p * rows}u + tr + ${i}u]`)};
          acc${i} = ${['x', 'y', 'z', 'w'].reduce((sum, q, l) => `fma(vec4f(f32(a.${q})), vec4f(c${l}), ${sum})`, `acc${i}`)}; }`)}
      }`)}
      workgroupBarrier();
    }
    ${seq(lane, i => `if (row0 + tr + ${i}u < u.M) { let row = row0 + tr + ${i}u; ${store(`acc${i}`)} }`)}
  }
}`;
}

// Y += scale * (layer 0 of Z), then layer 1 and so on, + bias.
export function mergeKernel({ bias = false }) {
  return `struct U { M: u32, N: u32, yOff: u32, yStride: u32 };
@group(0) @binding(0) var<storage, read> Z: array<vec4f>;
@group(0) @binding(1) var<storage, read> scale: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4f>;
@group(0) @binding(3) var<uniform> u: U;
${bias ? '@group(0) @binding(4) var<storage, read> B: array<vec4f>;' : ''}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let n = u.N / 4u;
  if (id.x >= n) { return; }
  let o = (u.yOff + id.y * u.yStride) / 4u + id.x; let s = scale[id.x];
  var y = Y[o];
  for (var part = 0u; part < ${PARTS}u; part++) { y = fma(Z[(part * u.M + id.y) * n + id.x], s, y); }
  Y[o] = y${bias ? ' + B[id.x]' : ''};
}`;
}

// Rows per tile for M rows. A taller tile decodes less, a shorter one computes less past the end. On
// the M2 Max one decode of a tile costs as much as ten rows. Few rows need many small tiles.
export const SHORT_INPUT = 192, TILE_ROWS = [32, 48, 64];
export function tileRows(M) {
  if (M <= SHORT_INPUT) return 32;
  const cost = rows => Math.ceil(M / rows) * (rows + 10);
  return cost(48) < cost(64) ? 48 : 64;
}

// ---------------------------------------------------------------------------------------------
// Rotation of activations. One round gathers the permuted columns, applies the signs and a
// Walsh-Hadamard transform per block. Table entry i holds the column of element i in bits 0-30 and
// its sign in bit 31.
const each = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n    ');

// The transform of n = block / 4 vectors: with one 32-lane subgroup per block all values stay in
// registers, otherwise they go through workgroup memory. load(k) and store(k, v) are WGSL for vector k.
function transform({ block, load, store, subgroups }) {
  const n = block / 4, registers = n / 32;
  const first = v => `vec4f(${v}.x + ${v}.y, ${v}.x - ${v}.y, ${v}.z + ${v}.w, ${v}.z - ${v}.w)`;
  const second = v => `vec4f(${v}.xy + ${v}.zw, ${v}.xy - ${v}.zw)`;
  if (subgroups) {
    const all = f => each(registers, i => f(`x${i}`, i));
    const combine = [];
    for (let h = 1; h < registers; h *= 2) for (let i = 0; i < registers; i++) {
      if (!(i & h)) combine.push(`{ let a = x${i}; x${i} = a + x${i + h}; x${i + h} = a - x${i + h}; }`);
    }
    return { globals: '', body: `
    ${all((x, i) => `var ${x} = ${load(`(lane + ${32 * i}u)`)}; ${x} = ${first(x)}; ${x} = ${second(x)};`)}
    ${each(5, b => all(x => `{ let y = subgroupShuffleXor(${x}, ${1 << b}u); ${x} = select(${x} + y, y - ${x}, (lane & ${1 << b}u) != 0u); }`))}
    ${combine.join('\n    ')}
    ${all((x, i) => store(`(lane + ${32 * i}u)`, x))}` };
  }
  const lanes = Math.min(128, Math.max(1, n / 2));
  const stages = [];
  for (let h = 1; h < n; h *= 2) stages.push(`for (var p = lane; p < ${n / 2}u; p += ${lanes}u) {
      let i = p + (p & ${(~(h - 1)) >>> 0}u); let a = sm[i]; let b = sm[i + ${h}u];
      sm[i] = a + b; sm[i + ${h}u] = a - b;
    }
    workgroupBarrier();`);
  return { lanes, globals: `var<workgroup> sm: array<vec4f, ${n}>;`, body: `
    for (var k = lane; k < ${n}u; k += ${lanes}u) { let a = ${load('k')}; let b = ${first('a')}; sm[k] = ${second('b')}; }
    workgroupBarrier();
    ${stages.join('\n    ')}
    for (var k = lane; k < ${n}u; k += ${lanes}u) { ${store('k', 'sm[k]')} }` };
}

// Input row and output row are contiguous. Where 32-lane subgroups can cover a row, one workgroup takes
// it through workgroup memory: the buffer is read in order, and only the copy is permuted. Each
// subgroup draws its block from a counter, so the order of the lanes in the workgroup does not matter.
export function rotateKernel({ dim, block, subgroups = false, half = true, limits }) {
  const lanes = dim / block * 32, registers = block / 128;
  const whole = subgroups && registers >= 1 && registers <= 16 && lanes <= limits.maxComputeInvocationsPerWorkgroup &&
    dim * (half ? 2 : 4) + 4 <= limits.maxComputeWorkgroupStorageSize;
  const t = transform({ block, subgroups: whole,
    load: k => `take(row, at + ${k})`,
    store: (k, v) => `Y[to + ${k}] = vec4<f16>(${v} * ${1 / Math.sqrt(block)});` });
  const columns = a => ['x', 'y', 'z', 'w'].map(q => `${a}[c.${q}]`).join(', ');
  return { workgroups: whole ? 1 : dim / block, code: `enable f16;
${whole ? 'enable subgroups;' : ''}
struct U { xOff: u32, xStride: u32, p0: u32, p1: u32 };
@group(0) @binding(0) var<storage, read> X: array<${whole ? 'vec4<f16>' : 'f16'}>;
@group(0) @binding(1) var<storage, read> table: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4<f16>>;
@group(0) @binding(3) var<uniform> u: U;
${whole ? `var<workgroup> stage: array<f16, ${dim}>;
var<workgroup> next: atomic<u32>;` : ''}
${t.globals}
fn take(row: u32, i: u32) -> vec4f {
  let e = table[i]; let c = ${whole ? '' : 'row + '}(e & vec4u(0x7fffffffu));
  let v = vec4f(vec4<f16>(${columns(whole ? 'stage' : 'X')}));
  return bitcast<vec4f>(bitcast<vec4u>(v) ^ (e & vec4u(0x80000000u)));
}
@compute @workgroup_size(${whole ? lanes : t.lanes})
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32${whole ? ', @builtin(subgroup_invocation_id) lane: u32' : ''}) {
  let row = u.xOff + wg.y * u.xStride;
  ${whole ? 'var part = 0u; if (subgroupElect()) { part = atomicAdd(&next, 1u); } part = subgroupBroadcastFirst(part);' : 'let part = wg.x;'}
  let at = part * ${block / 4}u; let to = wg.y * ${dim / 4}u + at;
  ${whole ? `for (var k = li; k < ${dim / 4}u; k += ${lanes}u) {
    let v = X[row / 4u + k]; let i = k * 4u;
    stage[i] = v.x; stage[i + 1u] = v.y; stage[i + 2u] = v.z; stage[i + 3u] = v.w;
  }
  workgroupBarrier();` : 'let lane = li;'}
  ${t.body}
}` };
}

// ---------------------------------------------------------------------------------------------
// Coded matrices of a bundle on the GPU.
export class PackedWeights {
  // The kernels need whole runtime matrices rotated on the input side only. Older bundles code the
  // parts of a fused matrix apart, or rotate the outputs too: codec.js expands those.
  static supports(spec) {
    return Object.values(spec.tensors).every(t => {
      const coded = t.parts.filter(p => p.codec === 'tcq');
      return coded.length === 1 && coded.every(p => p.seedOut == null && p.rowOffset === 0 && p.rowStride === 1 &&
        p.rows % 32 === 0 && p.cols % 16 === 0 && p.L === L && [2, 3, 4].includes(p.bits)) &&
        t.parts.length - coded.length <= 1 && t.parts.every(p => p.rowStride === 1);
    });
  }

  constructor(gpu, bundle) {
    this.gpu = gpu;
    this.bundle = bundle;
    this.spec = bundle.meta.codec;
    this.lut = gpu.upload(new Float16Array(bundle.get(this.spec.lut)), undefined, 'tcq-lut');
    this.tables = new Map();
  }

  rounds(dim, seed) {
    const key = `${dim}:${seed}`;
    if (!this.tables.has(key)) {
      this.tables.set(key, rotationRounds(dim, seed).map(({ block, perm, signs }) => ({
        block, table: this.gpu.upload(perm.map((c, i) => signs[i] < 0 ? (c | 0x80000000) >>> 0 : c), undefined, 'rotation'),
      })));
    }
    return this.tables.get(key);
  }

  // { name: { rows, cols, code, plain, size } }. code keeps its bitstream. plain holds the few
  // rows that are not coded. size counts the bytes on the GPU.
  async load(onProgress) {
    const { gpu, bundle } = this, repack = gpu.pipeline(REPACK, 'tcq-repack');
    const entries = Object.entries(this.spec.tensors);
    const size = p => bundle.bytesOf(p.data.bits).byteLength + 8;
    const source = gpu.buffer(Math.max(...entries.flatMap(([, t]) => t.parts.filter(p => p.codec === 'tcq').map(size))), undefined, 'tcq-source');
    const out = {};
    let done = 0;
    for (const [name, { rows, cols, parts }] of entries) {
      const p = parts.find(p => p.codec === 'tcq'), rest = parts.find(p => p.codec === 'f16');
      const nseq = p.rows * p.cols / SEQ, words = tileWords(p.bits, p.L), groups = Math.ceil(nseq * words / 64);
      const stream = gpu.buffer(nseq * words * 4 + 4, undefined, name);
      // Writes and submissions share a queue, so the matrices can take turns in one source buffer.
      gpu.device.queue.writeBuffer(source, 0, bundle.bytesOf(p.data.bits));
      const program = new Program(gpu);
      program.add(repack, [source, stream, gpu.uniform(new Uint32Array([nseq, p.bits, p.L, words]))], [Math.min(groups, MAX_X), Math.ceil(groups / MAX_X)]);
      program.run();
      const scale = gpu.upload(halfToFloat(bundle.bytesOf(p.data.scale)), undefined, `${name}.scale`);
      const w = rest && gpu.uploadHalf(bundle.bytesOf(rest.data.w), undefined, name);
      out[name] = { rows, cols, code: { ...p, stream, scale }, plain: rest && { ...rest, w }, size: stream.size + scale.size + (w?.size ?? 0) };
      if (++done % 8 === 0) await gpu.device.queue.onSubmittedWorkDone();
      onProgress?.(done, entries.length);
    }
    await gpu.device.queue.onSubmittedWorkDone();
    gpu.allocated -= source.size;
    source.destroy();
    this.bundle = null; // the model keeps this object for its tables, not the bytes of the file
    return out;
  }
}

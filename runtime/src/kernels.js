// WGSL kernel generators for the Dexter-1 backbone. Every kernel has one bind group: storage
// buffers first, a uniform block last. Activations are f16 between matmuls; the residual streams,
// norms, softmax, and the Gated DeltaNet recurrence run in f32.

const f16 = 'enable f16;\n';

// ---------------------------------------------------------------------------------------------
// Matmul: Y[b] = X[b] (M x K) * op(W[b / group]) with a fused epilogue.
//   mode 'nt': W is [N, K] (Linear weight, or keys for Q*K^T)
//   mode 'nn': W is [K, N] (values for P*V)
//   epilogue: 'f16' | 'f32' | 'add_f32' (Y += result) | 'gelu_tanh' | 'gelu_erf' | 'silu_mul'
// All offsets and strides are in elements; X and W offsets/strides must be multiples of 4, and
// K a multiple of 16. Output strides are vector aligned. Score rows have
// room for the last vector up to the padded stride, even for an odd prompt.
// In 'nn' mode, rows of W at or beyond kValid read as the last valid row.
// One vector load per lane for each operand. A 16 x 16 tile exposes more
// parallel work for short, narrow projections. Both sizes use 64 lanes.
export const MATMUL_TILE = 32;
export const SMALL_TILE = 16;

export const GELU_ERF = `fn erf_approx(x: f32) -> f32 {
  let s = sign(x); let a = abs(x);
  let t = 1.0 / (1.0 + 0.3275911 * a);
  let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-a * a);
  return s * y;
}
fn gelu(v: f32) -> f32 { return 0.5 * v * (1.0 + erf_approx(v * 0.7071067811865476)); }
`;

// Stored value for the sum v at index o. silu_mul takes interleaved gate and up columns.
export const EPILOGUES = {
  f16: 'v', f32: 'v', add_f32: 'Y[o] + v',
  // 0.5 v (1 + tanh(u)) == v / (1 + exp(-2u)). Metal tanh can return NaN.
  gelu_tanh: 'v / (1.0 + exp(-1.5957691216057308 * (v + 0.044715 * v * v * v)))',
  // Keep erf scalar. SwiftShader rounds the vector approximation differently.
  gelu_erf: 'vec4f(gelu(v.x), gelu(v.y), gelu(v.z), gelu(v.w))',
  silu_mul: 'v.xz / (1.0 + exp(-v.xz)) * v.yw',
};

export function matmulKernel({ mode = 'nt', epilogue = 'f16', bias = false, causal = false, tile = MATMUL_TILE }) {
  if (tile !== MATMUL_TILE && !(tile === SMALL_TILE && mode === 'nt' && (epilogue === 'add_f32' || epilogue === 'f32'))) {
    throw new Error('Unsupported matrix tile for this operation');
  }
  const T = tile / 8; // rows and columns per lane
  const BK = 256 / tile; // reduction depth per tile
  const nn = mode === 'nn', silu = epilogue === 'silu_mul';
  const vec = `vec${T}f`;
  const outType = epilogue === 'f32' || epilogue === 'add_f32' ? 'f32' : 'f16';
  const width = silu ? T / 2 : T;
  const seq = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n      ');
  // Expand four ordered outer products. Keep the accumulators in registers
  // even on compilers that leave nested loops over private arrays in memory.
  const weight = l => nn ? `vec4f(Bs[part + ${l * tile / 4}u + tc / 4u])`
    : `${vec}(${Array.from({ length: T }, (_, j) => `b${j}[${l}]`).join(', ')})`;
  const mac = seq(4, l => `{
        let w = ${weight(l)};
        ${seq(T, i => `acc[${i}] = fma(${vec}(a${i}[${l}]), w, acc[${i}]);`)}
      }`);
  const act = EPILOGUES[epilogue];
  return `${f16}
struct U { M: u32, N: u32, K: u32, kValid: u32,
  xOff: u32, xStride: u32, xBatch: u32, wOff: u32,
  wStride: u32, wBatch: u32, yOff: u32, yStride: u32,
  yBatch: u32, group: u32, alpha: f32, shift: u32 };
@group(0) @binding(0) var<storage, read> X: array<vec4<f16>>;
@group(0) @binding(1) var<storage, read> W: array<vec4<f16>>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec${width}<${outType}>>;
${bias ? `@group(0) @binding(3) var<storage, read> B: array<${vec}>;` : ''}
@group(0) @binding(${bias ? 4 : 3}) var<uniform> u: U;
var<workgroup> As: array<vec4<f16>, 64>;
var<workgroup> Bs: array<vec4<f16>, 64>;
${GELU_ERF}@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let b = wg.z;
  let xBase = u.xOff + b * u.xBatch;
  let wBase = u.wOff + (b / u.group) * u.wBatch;
  let yBase = u.yOff + b * u.yBatch;
  let row0 = wg.y * ${tile}u; let col0 = wg.x * ${tile}u;
  let tr = (li / 8u) * ${T}u; let tc = (li % 8u) * ${T}u;
  ${causal && !nn ? `if (col0 >= u.shift + row0 + ${tile}u) { return; }` : ''}
  let r = li / ${BK / 4}u; let c4 = li % ${BK / 4}u;
  let addr = c4 * ${tile}u + r;
  let ia = (xBase + min(row0 + r, u.M - 1u) * u.xStride) / 4u + c4;
  ${nn ? `let kr = li / ${tile / 4}u;
  let ib = wBase / 4u + min(col0 / 4u + li % ${tile / 4}u, u.N / 4u - 1u);`
    : `let ib = (wBase + min(col0 + r, u.N - 1u) * u.wStride) / 4u + c4;`}
  var acc: array<${vec}, ${T}>;
  var x = X[ia];
  var weight = W[ib${nn ? ' + min(kr, u.kValid - 1u) * (u.wStride / 4u)' : ''}];
  let end = ${causal && nn ? `min(u.K, u.shift + row0 + ${tile}u)` : 'u.K'};
  for (var k0 = 0u; k0 < end; k0 += ${BK}u) {
    As[addr] = x; Bs[${nn ? 'li' : 'addr'}] = weight;
    // Prefetch without reading beyond the last tile of either matrix.
    let next = min(k0 + ${BK}u, u.K - ${BK}u);
    x = X[ia + next / 4u];
    weight = W[ib + ${nn ? 'min(next + kr, u.kValid - 1u) * (u.wStride / 4u)' : 'next / 4u'}];
    workgroupBarrier();
    ${seq(BK / 4, k => `{
      let part = ${k * tile}u;
      ${seq(T, i => `let a${i} = vec4f(As[part + tr + ${i}u]);`)}
      ${nn ? '' : seq(T, j => `let b${j} = vec4f(Bs[part + tc + ${j}u]);`)}
      ${mac}
    }`)}
    workgroupBarrier();
  }
  let col = col0 + tc;
  if (col >= u.N) { return; }
  for (var i = 0u; i < ${T}u; i++) {
    let row = row0 + tr + i;
    if (row >= u.M) { break; }
    let v = acc[i]${silu ? '' : ' * u.alpha'}${bias ? ` + B[col / ${T}u]` : ''};
    let o = (yBase + row * u.yStride) / ${width}u + col / ${T}u;
    Y[o] = vec${width}<${outType}>(${act});
  }
}`;
}

// ---------------------------------------------------------------------------------------------
// Emit the fixed reduction tree with constant offsets. Keep barriers outside
// the lane checks and preserve the original pairings for float32 sums.
function reduceTree(width, array = 'red', { max = false, lane = 'li', index = lane, last = 1 } = {}) {
  const steps = [];
  for (let n = width / 2; n >= last; n /= 2) {
    const a = `${array}[${index}]`, b = `${array}[${index} + ${n}u]`;
    const op = max ? `${a} = max(${a}, ${b})` : `${a} += ${b}`;
    steps.push(`if (${lane} < ${n}u) { ${op}; } workgroupBarrier();`);
  }
  return steps.join('\n  ');
}

// Row reductions share one 256-thread workgroup per row and a tree reduction in workgroup memory.
const REDUCE = `
var<workgroup> red: array<f32, 256>;
fn reduce_sum(v: f32, li: u32) -> f32 {
  red[li] = v; workgroupBarrier();
  ${reduceTree(256)}
  let r = red[0]; workgroupBarrier(); return r;
}`;

// RMSNorm over D columns of f32 rows: y = x * rsqrt(mean(x^2) + eps) * (centred ? 1 + w : w).
export function rmsNormKernel({ out = 'f16', centred = true }) {
  return `${f16}
struct U { D: u32, xOff: u32, xStride: u32, yOff: u32, yStride: u32, eps: f32, p0: u32, p1: u32 };
@group(0) @binding(0) var<storage, read> X: array<f32>;
@group(0) @binding(1) var<storage, read> Wt: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<${out}>;
@group(0) @binding(3) var<uniform> u: U;
${REDUCE}
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let row = wg.x + wg.y * 65535u;
  let xb = u.xOff + row * u.xStride; let yb = u.yOff + row * u.yStride;
  var ss = 0.0;
  for (var i = li; i < u.D; i += 256u) { let v = X[xb + i]; ss += v * v; }
  let inv = inverseSqrt(reduce_sum(ss, li) / f32(u.D) + u.eps);
  for (var i = li; i < u.D; i += 256u) { Y[yb + i] = ${out}(X[xb + i] * inv * (${centred ? '1.0 + ' : ''}Wt[i])); }
}`;
}

// LayerNorm over D columns, optional affine, optional row gather (rows[r] gives the source row).
export function layerNormKernel({ out = 'f16', affine = true, gather = false }) {
  const bindings = [
    '@group(0) @binding(0) var<storage, read> X: array<f32>;',
    `@group(0) @binding(1) var<storage, read_write> Y: array<${out}>;`,
  ];
  if (affine) bindings.push('@group(0) @binding(2) var<storage, read> Wt: array<f32>;', '@group(0) @binding(3) var<storage, read> Bt: array<f32>;');
  if (gather) bindings.push(`@group(0) @binding(${bindings.length}) var<storage, read> rows: array<u32>;`);
  bindings.push(`@group(0) @binding(${bindings.length}) var<uniform> u: U;`);
  return `${f16}
struct U { D: u32, xOff: u32, xStride: u32, yOff: u32, yStride: u32, eps: f32, p0: u32, p1: u32 };
${bindings.join('\n')}
${REDUCE}
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let r = wg.x + wg.y * 65535u;
  let src = ${gather ? 'rows[r]' : 'r'};
  let xb = u.xOff + src * u.xStride; let yb = u.yOff + r * u.yStride;
  var s = 0.0;
  for (var i = li; i < u.D; i += 256u) { s += X[xb + i]; }
  let mean = reduce_sum(s, li) / f32(u.D);
  var ss = 0.0;
  for (var i = li; i < u.D; i += 256u) { let d = X[xb + i] - mean; ss += d * d; }
  let inv = inverseSqrt(reduce_sum(ss, li) / f32(u.D) + u.eps);
  for (var i = li; i < u.D; i += 256u) {
    let v = (X[xb + i] - mean) * inv;
    Y[yb + i] = ${out}(${affine ? 'v * Wt[i] + Bt[i]' : 'v'});
  }
}`;
}

// Pair consecutive columns. The reduction first combines terms 128 columns
// apart. Adding the two lanes last preserves the scalar 256-lane sum tree.
// The last causal pair can have only one valid column.
export function softmaxKernel({ causal = false }) {
  return `${f16}
struct U { rows: u32, nValid: u32, ld: u32, causalShift: u32, scale: f32, p0: u32, p1: u32, p2: u32 };
@group(0) @binding(0) var<storage, read> S: array<vec2f>;
@group(0) @binding(1) var<storage, read_write> P: array<vec2<f16>>;
@group(0) @binding(2) var<uniform> u: U;
var<workgroup> maxima: array<f32, 128>;
var<workgroup> sums: array<vec2f, 128>;
fn logits(index: u32, col: u32, limit: u32) -> vec2f {
  var v = S[index] * u.scale;
  ${causal ? 'if (2u * col + 1u == limit) { v.y = -3.4e38; }' : ''}
  return v;
}
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let row = wg.x + wg.y * 65535u;
  let ld = u.ld / 2u; let base = row * ld;
  let limit = ${causal ? 'min(u.nValid, row % u.rows + u.causalShift + 1u)' : 'u.nValid'};
  var m = vec2f(-3.4e38);
  for (var i = li; i < (limit + 1u) / 2u; i += 128u) {
    m = max(m, logits(base + i, i, limit));
  }
  maxima[li] = max(m.x, m.y); workgroupBarrier();
  ${reduceTree(128, 'maxima', { max: true })}
  let mx = maxima[0];
  var sum = vec2f(0.0);
  for (var i = li; i < (limit + 1u) / 2u; i += 128u) {
    sum += exp(logits(base + i, i, limit) - mx);
  }
  sums[li] = sum; workgroupBarrier();
  ${reduceTree(128, 'sums')}
  let inv = 1.0 / (sums[0].x + sums[0].y);
  for (var i = li; i < ld; i += 128u) {
    var p = vec2f(0.0);
    if (i * 2u < limit) {
      p = exp(logits(base + i, i, limit) - mx) * inv;
    }
    P[base + i] = vec2<f16>(p);
  }
}`;
}

// Vision rotary embedding applied in place to q and k inside the qkv rows (f16).
export function visionRopeKernel() {
  return `${f16}
struct U { N: u32, heads: u32, headDim: u32, ld: u32, kOff: u32, p0: u32, p1: u32, p2: u32 };
@group(0) @binding(0) var<storage, read_write> QKV: array<f16>;
@group(0) @binding(1) var<storage, read> C: array<f32>;
@group(0) @binding(2) var<storage, read> Sn: array<f32>;
@group(0) @binding(3) var<uniform> u: U;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let half = u.headDim / 2u;
  let d = gid.x % half; let rest = gid.x / half;
  let h = rest % u.heads; let n = rest / u.heads;
  if (n >= u.N) { return; }
  let c0 = C[n * u.headDim + d]; let s0 = Sn[n * u.headDim + d];
  let c1 = C[n * u.headDim + d + half]; let s1 = Sn[n * u.headDim + d + half];
  for (var part = 0u; part < 2u; part++) {
    let base = n * u.ld + part * u.kOff + h * u.headDim;
    let a = f32(QKV[base + d]); let b = f32(QKV[base + d + half]);
    QKV[base + d] = f16(a * c0 - b * s0);
    QKV[base + d + half] = f16(b * c1 + a * s1);
  }
}`;
}

// Bilinear position-embedding interpolation: H[n] += sum_k w[k][n] * pos[idx[k][n]].
export function posEmbedKernel() {
  return `${f16}
struct U { N: u32, D: u32, p0: u32, p1: u32 };
@group(0) @binding(0) var<storage, read_write> H: array<f32>;
@group(0) @binding(1) var<storage, read> Pos: array<f16>;
@group(0) @binding(2) var<storage, read> Idx: array<u32>;
@group(0) @binding(3) var<storage, read> Wt: array<f32>;
@group(0) @binding(4) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let n = gid.x / u.D; let d = gid.x % u.D;
  if (n >= u.N) { return; }
  var s = 0.0;
  for (var k = 0u; k < 4u; k++) { s += Wt[k * u.N + n] * f32(Pos[Idx[k * u.N + n] * u.D + d]); }
  H[n * u.D + d] += s;
}`;
}

// Gated DeltaNet: causal depthwise conv (kernel 4) + SiLU over the q|k|v channels, then L2
// normalisation of each q and k head (q also scaled by 1/sqrt(dk)). One workgroup per (t, head
// group of 128 channels). With a conv state, the 3 rows before t=0 come from it.
export function gdnConvKernel() {
  return `${f16}
struct U { L: u32, ldIn: u32, C: u32, keyGroups: u32, qGroups: u32, qScale: f32, cut: u32, resume: u32 };
@group(0) @binding(0) var<storage, read_write> Xin: array<f32>;
@group(0) @binding(1) var<storage, read> Wc: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<f32>;
@group(0) @binding(3) var<storage, read_write> St: array<f32>;
@group(0) @binding(4) var<uniform> u: U;
@group(0) @binding(5) var<storage, read> Alog: array<f32>;
@group(0) @binding(6) var<storage, read> DtBias: array<f32>;
var<workgroup> red: array<f32, 128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let t = wg.x; let g = wg.y;
  // The last two projection slices are disjoint from the convolution and z.
  // Compute each head's beta and decay once, before the value rows fan out.
  if (g == u.keyGroups && li < u.qGroups) {
    let b = (t + 1u) * u.ldIn - 2u * u.qGroups + li;
    let a = Xin[b + u.qGroups] + DtBias[li];
    let sp = select(log(1.0 + exp(a)), a, a > 20.0);
    Xin[b + u.qGroups] = exp(-exp(Alog[li]) * sp);
    Xin[b] = 1.0 / (1.0 + exp(-Xin[b]));
  }
  let c = g * 128u + li;
  if (u.resume == 0u && t < u.cut && t + 3u >= u.cut) {
    St[(t + 3u - u.cut) * u.C + c] = Xin[t * u.ldIn + c];
  }
  var acc = 0.0;
  for (var j = 0u; j < 4u; j++) {
    let tt = i32(t) + i32(j) - 3;
    var x = 0.0;
    if (tt >= 0) { x = Xin[u32(tt) * u.ldIn + c]; }
    else if (u.resume != 0u) { x = St[u32(tt + 3) * u.C + c]; }
    acc += Wc[c * 4u + j] * x;
  }
  var y = acc / (1.0 + exp(-acc));
  if (g < u.keyGroups) {
    red[li] = y * y; workgroupBarrier();
    ${reduceTree(128)}
    y = y * inverseSqrt(red[0] + 1e-6);
    if (g < u.qGroups) { y = y * u.qScale; }
  }
  Y[t * u.C + c] = y;
}`;
}

// A subgroup processes four value rows. The portable kernel processes
// two rows with 16 lanes and pairs the same dot products as the 32-lane tree.
export function gdnRecurrenceKernel({ subgroups = true }) {
  const bindings = `${subgroups ? 'enable subgroups;' : ''}
struct U { L: u32, ldQKV: u32, ldProj: u32, aOff: u32, bOff: u32, kOff: u32, vOff: u32, heads: u32, cut: u32, resume: u32 };
@group(0) @binding(0) var<storage, read> QKV: array<vec4f>;
@group(0) @binding(1) var<storage, read> Proj: array<f32>;
@group(0) @binding(2) var<storage, read_write> Out: array<${subgroups ? 'vec4f' : 'vec2f'}>;
@group(0) @binding(3) var<storage, read_write> State: array<vec4f>;
@group(0) @binding(4) var<uniform> u: U;
`;
  if (!subgroups) return bindings + gdnPortable;
  return bindings + `
@compute @workgroup_size(32)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) lane: u32) {
  let h = wg.y; let dv = wg.x;
  let sBase = (h * 32u + dv) * 128u + lane;
  var s0: vec4f; var s1: vec4f; var s2: vec4f; var s3: vec4f;
  if (u.resume != 0u) {
    s0 = State[sBase]; s1 = State[sBase + 32u];
    s2 = State[sBase + 64u]; s3 = State[sBase + 96u];
  }
  for (var t = 0u; t < u.L; t++) {
    let decay = Proj[t * u.ldProj + u.aOff + h];
    let beta = Proj[t * u.ldProj + u.bOff + h];
    let base = t * (u.ldQKV / 4u) + h * 32u;
    let q = QKV[base + lane];
    let k = QKV[base + u.kOff / 4u + lane];
    let v = QKV[base + u.vOff / 4u + dv];
    s0 *= decay; s1 *= decay; s2 *= decay; s3 *= decay;
    var x = vec4f(dot(s0, k), dot(s1, k), dot(s2, k), dot(s3, k));
    let mem = subgroupAdd(x);
    let delta = (v - mem) * beta;
    s0 += k * delta.x; s1 += k * delta.y; s2 += k * delta.z; s3 += k * delta.w;
    x = vec4f(dot(s0, q), dot(s1, q), dot(s2, q), dot(s3, q));
    let o = subgroupAdd(x);
    if (lane == 0u) { Out[(t * u.heads + h) * 32u + dv] = o; }
    if (t + 1u == u.cut) {
      State[sBase] = s0; State[sBase + 32u] = s1;
      State[sBase + 64u] = s2; State[sBase + 96u] = s3;
    }
  }
}`;
}

// The output at t does not feed the recurrence. Sum it alongside the
// memory lookup at t+1, then flush the last output after the loop.
// Lanes add terms 16 apart in registers and share only the middle stages.
const gdnPortable = `
var<workgroup> red: array<vec4f, 64>;
fn wg_sum(x: vec4f, lane: u32, row: u32) -> vec4f {
  let i = row * 16u + lane;
  red[i] = x; workgroupBarrier();
  ${reduceTree(16, 'red', { lane: 'lane', index: 'i', last: 2 })}
  let r = red[row * 16u] + red[row * 16u + 1u];
  workgroupBarrier();
  return r;
}
@compute @workgroup_size(16, 4)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let lane = lid.x; let row = lid.y;
  let h = wg.y; let dv = wg.x * 4u + row;
  let sBase = (h * 64u + dv) * 64u + lane;
  var a: vec4f; var b: vec4f; var c: vec4f; var d: vec4f;
  if (u.resume != 0u) {
    a = State[sBase]; b = State[sBase + 16u];
    c = State[sBase + 32u]; d = State[sBase + 48u];
  }
  var prev: vec2f;
  for (var t = 0u; t < u.L; t++) {
    let decay = Proj[t * u.ldProj + u.aOff + h];
    let beta = Proj[t * u.ldProj + u.bOff + h];
    let base = t * (u.ldQKV / 4u) + h * 32u;
    let q0 = QKV[base + lane]; let q1 = QKV[base + lane + 16u];
    let k0 = QKV[base + u.kOff / 4u + lane]; let k1 = QKV[base + u.kOff / 4u + lane + 16u];
    let values = QKV[base + u.vOff / 4u + dv / 2u];
    let v = select(values.xy, values.zw, dv % 2u != 0u);
    a *= decay; b *= decay; c *= decay; d *= decay;
    let mem = vec2f(dot(a, k0), dot(c, k0)) + vec2f(dot(b, k1), dot(d, k1));
    let pair = wg_sum(vec4f(mem, prev), lane, row);
    if (lane == 0u && t > 0u) { Out[((t - 1u) * u.heads + h) * 64u + dv] = pair.zw; }
    let delta = (v - pair.xy) * beta;
    a += k0 * delta.x; b += k1 * delta.x;
    c += k0 * delta.y; d += k1 * delta.y;
    prev = vec2f(dot(a, q0), dot(c, q0)) + vec2f(dot(b, q1), dot(d, q1));
    if (t + 1u == u.cut) {
      State[sBase] = a; State[sBase + 16u] = b;
      State[sBase + 32u] = c; State[sBase + 48u] = d;
    }
  }
  let last = wg_sum(vec4f(0.0, 0.0, prev), lane, row);
  if (lane == 0u) { Out[((u.L - 1u) * u.heads + h) * 64u + dv] = last.zw; }
}`;

// Gated RMSNorm of each value head: out = w * rmsnorm(y) * silu(z), f16 output.
export function gdnNormKernel() {
  return `${f16}
struct U { L: u32, heads: u32, ldZ: u32, zOff: u32, eps: f32, p0: u32, p1: u32, p2: u32 };
@group(0) @binding(0) var<storage, read> Yv: array<f32>;
@group(0) @binding(1) var<storage, read> Z: array<f32>;
@group(0) @binding(2) var<storage, read> Wt: array<f32>;
@group(0) @binding(3) var<storage, read_write> Out: array<f16>;
@group(0) @binding(4) var<uniform> u: U;
var<workgroup> red: array<f32, 128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let t = wg.x; let h = wg.y;
  let i = t * u.heads * 128u + h * 128u + li;
  let y = Yv[i];
  red[li] = y * y; workgroupBarrier();
  ${reduceTree(128)}
  let inv = inverseSqrt(red[0] / 128.0 + u.eps);
  let z = Z[t * u.ldZ + u.zOff + h * 128u + li];
  Out[i] = f16(Wt[li] * (y * inv) * (z / (1.0 + exp(-z))));
}`;
}

// Full attention input prep: per token, q heads get RMSNorm(1+w) and partial rotary; k heads the
// same with k_norm; v heads are copied. qkv rows are [q0 g0 q1 g1 ... q7 g7 | k0 k1 | v0 v1].
export function attnPrepKernel() {
  return `${f16}
struct U { L: u32, ld: u32, heads: u32, kvHeads: u32, headDim: u32, rotary: u32, eps: f32, start: u32 };
@group(0) @binding(0) var<storage, read> QKV: array<f32>;
@group(0) @binding(1) var<storage, read> Qn: array<f32>;
@group(0) @binding(2) var<storage, read> Kn: array<f32>;
@group(0) @binding(3) var<storage, read> C: array<f32>;
@group(0) @binding(4) var<storage, read> Sn: array<f32>;
@group(0) @binding(5) var<storage, read_write> Q: array<f16>;
@group(0) @binding(6) var<storage, read_write> K: array<f16>;
@group(0) @binding(7) var<storage, read_write> V: array<f16>;
@group(0) @binding(8) var<uniform> u: U;
var<workgroup> red: array<f32, 256>;
var<workgroup> vals: array<f32, 256>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let t = wg.x; let slot = wg.y;
  let row = t * u.ld;
  let isQ = slot < u.heads; let isK = !isQ && slot < u.heads + u.kvHeads;
  if (!isQ && !isK) {
    let kv = slot - u.heads - u.kvHeads;
    V[((u.start + t) * u.kvHeads + kv) * u.headDim + li] = f16(QKV[row + u.heads * 2u * u.headDim + (u.kvHeads + kv) * u.headDim + li]);
    return;
  }
  var src: u32; var w: f32;
  if (isQ) { src = row + slot * 2u * u.headDim; w = Qn[li]; }
  else { src = row + u.heads * 2u * u.headDim + (slot - u.heads) * u.headDim; w = Kn[li]; }
  let x = QKV[src + li];
  red[li] = x * x; workgroupBarrier();
  ${reduceTree(256)}
  let y = x * inverseSqrt(red[0] / f32(u.headDim) + u.eps) * (1.0 + w);
  vals[li] = y; workgroupBarrier();
  var r = y;
  let half = u.rotary / 2u;
  if (li < u.rotary) {
    let c = C[(u.start + t) * u.rotary + li]; let s = Sn[(u.start + t) * u.rotary + li];
    if (li < half) { r = y * c - vals[li + half] * s; } else { r = y * c + vals[li - half] * s; }
  }
  if (isQ) { Q[(t * u.heads + slot) * u.headDim + li] = f16(r); }
  else { K[((u.start + t) * u.kvHeads + slot - u.heads) * u.headDim + li] = f16(r); }
}`;
}

// O[t, h*hd + d] *= sigmoid(gate[t, h]) where the gate sits next to q in the qkv rows.
export function attnGateKernel() {
  return `${f16}
struct U { L: u32, heads: u32, headDim: u32, ld: u32 };
@group(0) @binding(0) var<storage, read_write> O: array<f16>;
@group(0) @binding(1) var<storage, read> QKV: array<f32>;
@group(0) @binding(2) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let width = u.heads * u.headDim;
  let t = gid.x / width; let i = gid.x % width;
  if (t >= u.L) { return; }
  let h = i / u.headDim; let d = i % u.headDim;
  let g = QKV[t * u.ld + h * 2u * u.headDim + u.headDim + d];
  O[t * width + i] = f16(f32(O[t * width + i]) / (1.0 + exp(-g)));
}`;
}

// Scatter rows: Hres[rows[r]] = Src[r] (f32, width D).
export function scatterRowsKernel() {
  return `
struct U { R: u32, D: u32, p0: u32, p1: u32 };
@group(0) @binding(0) var<storage, read_write> H: array<f32>;
@group(0) @binding(1) var<storage, read> Src: array<f32>;
@group(0) @binding(2) var<storage, read> Rows: array<u32>;
@group(0) @binding(3) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let r = gid.x / u.D; let d = gid.x % u.D;
  if (r >= u.R) { return; }
  H[Rows[r] * u.D + d] = Src[r * u.D + d];
}`;
}

// The pointer head projects all image rows with the same 256 x 1026 matrix.
// A workgroup shares a 16 x 64 output tile. Accumulate in the original order,
// including the two unaligned position columns after the hidden dimensions.
export function pointerKeysKernel() {
  return `
@group(0) @binding(0) var<storage, read> X: array<f32>;
@group(0) @binding(1) var<storage, read> W: array<f32>;
@group(0) @binding(2) var<storage, read> Bias: array<f32>;
@group(0) @binding(3) var<storage, read_write> Y: array<vec4f>;
@group(0) @binding(4) var<storage, read> Pos: array<vec2f>;
var<workgroup> xs: array<f32, 256>;
var<workgroup> ws: array<f32, 1024>;
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let r = wg.y * 16u + li / 16u;
  let c = li % 16u * 4u;
  let n = wg.x * 64u + c;
  let rows = arrayLength(&X) / 1024u;
  var s = vec4f(Bias[n], Bias[n+1], Bias[n+2], Bias[n+3]);
  for (var p = 0u; p < 1024u; p += 16u) {
    xs[li] = X[min(r, rows - 1u) * 1024u + p + li % 16u];
    for (var i = li; i < 1024u; i += 256u) {
      ws[(i % 16u) * 64u + i / 16u] = W[(wg.x * 64u + i / 16u) * 1026u + p + i % 16u];
    }
    workgroupBarrier();
    for (var j = 0u; j < 16u; j++) {
      let b = j * 64u + c;
      s += xs[li / 16u * 16u + j] * vec4f(ws[b], ws[b+1], ws[b+2], ws[b+3]);
    }
    workgroupBarrier();
  }
  if (r >= rows) { return; }
  for (var j = 0u; j < 4u; j++) {
    let b = (n + j) * 1026u + 1024u;
    s[j] += W[b] * Pos[r].x + W[b+1] * Pos[r].y;
  }
  Y[r * 64u + n / 4u] = s;
}`;
}

// Small f32 dense layer for the heads: Y[r, n] = sum_k X[xOff + r*xStride + k] * W[n*ldW + k]
// + b[n]. One thread per output.
export function denseF32Kernel() {
  return `
struct U { R: u32, N: u32, K: u32, ldW: u32, xOff: u32, xStride: u32, yOff: u32, p0: u32 };
@group(0) @binding(0) var<storage, read> X: array<vec4f>;
@group(0) @binding(1) var<storage, read> W: array<vec4f>;
@group(0) @binding(2) var<storage, read> Bv: array<f32>;
@group(0) @binding(3) var<storage, read_write> Y: array<f32>;
@group(0) @binding(4) var<uniform> u: U;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let n = gid.x; let r = gid.y;
  if (n >= u.N || r >= u.R) { return; }
  var s = Bv[n];
  let xb = u.xOff + r * u.xStride; let wb = n * u.ldW;
  for (var k = 0u; k < u.K / 4u; k++) {
    let x = X[xb / 4u + k]; let w = W[wb / 4u + k];
    s += x.x * w.x; s += x.y * w.y; s += x.z * w.z; s += x.w * w.w;
  }
  Y[u.yOff + r * u.N + n] = s;
}`;
}

// Pointer heatmap: heat[i] = logsumexp_q (Q[q] . Kp[i]) / sqrt(d), over nq valid queries.
export function pointerScoresKernel() {
  return `
struct U { I: u32, nq: u32, D: u32, p0: u32 };
@group(0) @binding(0) var<storage, read> Qs: array<vec4f>;
@group(0) @binding(1) var<storage, read> Ks: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Heat: array<f32>;
@group(0) @binding(3) var<uniform> u: U;
// Each workgroup handles two image rows. Compute the query dot products
// in parallel and update logsumexp in the original query order.
var<workgroup> scores: array<f32, 64>;
@compute @workgroup_size(32, 2)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let i = wg.x * 2u + lid.y;
  let scale = inverseSqrt(f32(u.D));
  var m = -3.4e38; var s = 0.0;
  let offset = lid.y * 32u;
  for (var start = 0u; start < u.nq; start += 32u) {
    let q = start + lid.x;
    var prod = 0.0;
    if (i < u.I && q < u.nq) {
      for (var d = 0u; d < u.D / 4u; d++) {
        let x = Qs[q * (u.D / 4u) + d]; let w = Ks[i * (u.D / 4u) + d];
        prod += x.x * w.x; prod += x.y * w.y; prod += x.z * w.z; prod += x.w * w.w;
      }
    }
    scores[offset + lid.x] = prod * scale;
    workgroupBarrier();
    if (lid.x == 0u) {
      for (var j = 0u; j < min(32u, u.nq - start); j++) {
        let v = scores[offset + j];
        if (v > m) { s = s * exp(m - v) + 1.0; m = v; } else { s += exp(v - m); }
      }
    }
    workgroupBarrier();
  }
  if (lid.x == 0u && i < u.I) { Heat[i] = m + log(s); }
}`;
}

// Cast f32 rows to f16 (used to feed matmuls from f32 buffers).
export function castKernel() {
  return `${f16}
struct U { n: u32, p0: u32, p1: u32, p2: u32 };
@group(0) @binding(0) var<storage, read> X: array<f32>;
@group(0) @binding(1) var<storage, read_write> Y: array<f16>;
@group(0) @binding(2) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x + gid.y * 65535u * 256u;
  if (i < u.n) { Y[i] = f16(X[i]); }
}`;
}


// Compare the resized patches, including both temporal slices of the frame.
// Each image has its own flag and each invocation owns four previous words.
export function compareFrameKernel(image = 0) {
  return `
@group(0) @binding(0) var<storage, read> current: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> previous: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> changed: array<atomic<u32>>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= arrayLength(&current)) { return; }
  let x = current[i];
  if (any(x != previous[i])) {
    atomicStore(&changed[${image}], 1u);
    previous[i] = x;
  }
}`;
}

// The frame and crop decide which of four recorded programs need work.
// A program with zero workgroups writes nothing.
export function dispatchKernel() {
  return `
@group(0) @binding(0) var<storage, read> changed: array<u32>;
@group(0) @binding(1) var<storage, read> sizes: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> args: array<vec4u>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= arrayLength(&sizes)) { return; }
  let s = sizes[i];
  // The host sets the last flag only when all non-image inputs match.
  let suffix = changed[0] == 0u && (changed[1] != 0u || changed[2] == 0u);
  let run = vec4u(changed[0], changed[1], changed[0], u32(suffix));
  args[i] = select(vec4u(0), s, run[s.w] != 0u);
}`;
}

// Each workgroup copies 128 vectors of 16 bytes. A 1024-element row
// occupies one group in float16 or two in float32.
export const PROMPT_COPY_BYTES = 128 * 16;
export function copyPromptKernel() {
  return `
@group(0) @binding(0) var<storage, read> src: array<vec4u>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4u>;
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id: vec3u) {
  dst[id.x] = src[id.x];
}`;
}

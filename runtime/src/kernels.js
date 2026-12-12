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
// K a multiple of 16. In 'nn' mode, rows of W at or beyond kValid read as the last valid row.
export const MATMUL_TILE = { BM: 64, BN: 64, BK: 16, TM: 4, TN: 4 };

export function matmulKernel({ mode = 'nt', epilogue = 'f16', bias = false }) {
  const { BM, BN, BK, TM, TN } = MATMUL_TILE;
  const threads = (BM / TM) * (BN / TN);
  const outF32 = epilogue === 'f32' || epilogue === 'add_f32';
  const outType = outF32 ? 'f32' : 'f16';
  const loadB = mode === 'nt' ? `
    for (var i = li; i < ${BN * BK / 4}u; i += ${threads}u) {
      let r = i / ${BK / 4}u; let c4 = i % ${BK / 4}u;
      let n = min(col0 + r, u.N - 1u);
      let v = W[(wBase + n * u.wStride + k0 + c4 * 4u) / 4u];
      let kk = c4 * 4u;
      Bs[kk * ${BN}u + r] = v.x; Bs[(kk + 1u) * ${BN}u + r] = v.y; Bs[(kk + 2u) * ${BN}u + r] = v.z; Bs[(kk + 3u) * ${BN}u + r] = v.w;
    }` : `
    for (var i = li; i < ${BN * BK / 4}u; i += ${threads}u) {
      let kr = i / ${BN / 4}u; let c4 = i % ${BN / 4}u;
      let k = min(k0 + kr, u.kValid - 1u);
      let n = min(col0 + c4 * 4u, u.N - 4u);
      let v = W[(wBase + k * u.wStride + n) / 4u];
      let base = kr * ${BN}u + c4 * 4u;
      Bs[base] = v.x; Bs[base + 1u] = v.y; Bs[base + 2u] = v.z; Bs[base + 3u] = v.w;
    }`;
  let store;
  if (epilogue === 'silu_mul') {
    store = `
  for (var i = 0u; i < ${TM}u; i++) {
    let r = row0 + tr + i; if (r >= u.M) { continue; }
    for (var j = 0u; j < ${TN}u; j += 2u) {
      let c = col0 + tc + j; if (c + 1u >= u.N + 1u) { continue; }
      var g = acc[i][j]; var up = acc[i][j + 1u];
      ${bias ? 'g += B[c]; up += B[c + 1u];' : ''}
      Y[yBase + r * u.yStride + c / 2u] = f16(g / (1.0 + exp(-g)) * up);
    }
  }`;
  } else {
    const act = {
      f16: 'v',
      f32: 'v',
      add_f32: 'Y[o] + v',
      // 0.5 v (1 + tanh(u)) == v / (1 + exp(-2u)); Metal's tanh returns NaN for large |u|.
      gelu_tanh: 'v / (1.0 + exp(-1.5957691216057308 * (v + 0.044715 * v * v * v)))',
      gelu_erf: '0.5 * v * (1.0 + erf_approx(v * 0.7071067811865476))',
    }[epilogue];
    store = `
  for (var i = 0u; i < ${TM}u; i++) {
    let r = row0 + tr + i; if (r >= u.M) { continue; }
    for (var j = 0u; j < ${TN}u; j++) {
      let c = col0 + tc + j; if (c >= u.N) { continue; }
      var v = acc[i][j] * u.alpha${bias ? ' + B[c]' : ''};
      let o = yBase + r * u.yStride + c;
      Y[o] = ${outType}(${act});
    }
  }`;
  }
  return `${f16}
struct U { M: u32, N: u32, K: u32, kValid: u32,
  xOff: u32, xStride: u32, xBatch: u32, wOff: u32,
  wStride: u32, wBatch: u32, yOff: u32, yStride: u32,
  yBatch: u32, group: u32, alpha: f32, pad: u32 };
@group(0) @binding(0) var<storage, read> X: array<vec4<f16>>;
@group(0) @binding(1) var<storage, read> W: array<vec4<f16>>;
@group(0) @binding(2) var<storage, read_write> Y: array<${outType}>;
${bias ? '@group(0) @binding(3) var<storage, read> B: array<f32>;\n@group(0) @binding(4) var<uniform> u: U;' : '@group(0) @binding(3) var<uniform> u: U;'}
var<workgroup> As: array<f16, ${BM * BK}>;
var<workgroup> Bs: array<f16, ${BN * BK}>;
fn erf_approx(x: f32) -> f32 {
  // Abramowitz-Stegun 7.1.26 has 1.5e-7 absolute error; enough for GELU in f16 output.
  let s = sign(x); let a = abs(x);
  let t = 1.0 / (1.0 + 0.3275911 * a);
  let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-a * a);
  return s * y;
}
@compute @workgroup_size(${threads})
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let b = wg.z;
  let xBase = u.xOff + b * u.xBatch;
  let wBase = u.wOff + (b / u.group) * u.wBatch;
  let yBase = u.yOff + b * u.yBatch;
  let row0 = wg.y * ${BM}u; let col0 = wg.x * ${BN}u;
  let tr = (li / ${BN / TN}u) * ${TM}u; let tc = (li % ${BN / TN}u) * ${TN}u;
  var acc: array<array<f32, ${TN}>, ${TM}>;
  for (var k0 = 0u; k0 < u.K; k0 += ${BK}u) {
    for (var i = li; i < ${BM * BK / 4}u; i += ${threads}u) {
      let r = i / ${BK / 4}u; let c4 = i % ${BK / 4}u;
      let m = min(row0 + r, u.M - 1u);
      let v = X[(xBase + m * u.xStride + k0 + c4 * 4u) / 4u];
      let base = r * ${BK}u + c4 * 4u;
      As[base] = v.x; As[base + 1u] = v.y; As[base + 2u] = v.z; As[base + 3u] = v.w;
    }
    ${loadB}
    workgroupBarrier();
    for (var k = 0u; k < ${BK}u; k++) {
      var a: array<f32, ${TM}>; var w: array<f32, ${TN}>;
      for (var i = 0u; i < ${TM}u; i++) { a[i] = f32(As[(tr + i) * ${BK}u + k]); }
      for (var j = 0u; j < ${TN}u; j++) { w[j] = f32(Bs[k * ${BN}u + tc + j]); }
      for (var i = 0u; i < ${TM}u; i++) { for (var j = 0u; j < ${TN}u; j++) { acc[i][j] = fma(a[i], w[j], acc[i][j]); } }
    }
    workgroupBarrier();
  }
  ${store}
}`;
}

// ---------------------------------------------------------------------------------------------
// Row reductions share one 256-thread workgroup per row and a tree reduction in workgroup memory.
const REDUCE = `
var<workgroup> red: array<f32, 256>;
fn reduce_sum(v: f32, li: u32) -> f32 {
  red[li] = v; workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) { if (li < s) { red[li] += red[li + s]; } workgroupBarrier(); }
  let r = red[0]; workgroupBarrier(); return r;
}
fn reduce_max(v: f32, li: u32) -> f32 {
  red[li] = v; workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) { if (li < s) { red[li] = max(red[li], red[li + s]); } workgroupBarrier(); }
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

// Tiled bidirectional FlashAttention for the vision encoder. Reads packed QKV (f16, [N, 3*D])
// and writes O (f16, [N, D]) in a single pass with online softmax and 2D register tiling,
// avoiding the [heads, N, N] score and probability buffers. Requires headDim == 64 (multiple of 4).
// Uses 15.1 KB of workgroup memory with shader-f16 (24.8 KB in f32 fallback).
export function visionFlashAttnKernel({ headDim = 64, br = 64, bc = 16 } = {}) {
  const d4 = headDim / 4; // 16 vec4<f16> per head
  // 8x8 = 64 threads when br == 32 (4x4 QK^T, 4x8 PV with vec4 FMAs; 12.4 KB shared mem),
  // or 16x16 = 256 threads when br == 64.
  const wgY = br === 32 ? 8 : 16;
  const wgX = br === 32 ? 8 : 16;
  const threads = wgY * wgX;
  const tm = br / wgY; // 4
  const tn = bc / wgX; // 4 when br=32,bc=32; 2 when br=64,bc=32; 1 when br=64,bc=16
  const td4 = d4 / wgX; // 2 vec4s (8 dims) when wgX=8; 1 vec4 (4 dims) when wgX=16
  return `${f16}
struct U { N: u32, D: u32, heads: u32, ld: u32, kOff: u32, vOff: u32, scale: f32, pad: u32 };
@group(0) @binding(0) var<storage, read> QKV: array<vec4<f16>>;
@group(0) @binding(1) var<storage, read_write> O: array<vec4<f16>>;
@group(0) @binding(2) var<uniform> u: U;
var<workgroup> Qs: array<vec4<f16>, ${br * d4}>;
var<workgroup> KVs: array<vec4<f16>, ${bc * d4}>;
var<workgroup> Ss: array<f32, ${br * bc}>;
var<workgroup> mRow: array<f32, ${br}>;
var<workgroup> lRow: array<f32, ${br}>;
var<workgroup> alphaRow: array<f32, ${br}>;
@compute @workgroup_size(${threads})
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let h = wg.y;
  let row0 = wg.x * ${br}u;
  let ld4 = u.ld / 4u;
  let d4Tot = u.D / 4u;
  let h4 = h * ${d4}u;
  let kBase4 = u.kOff / 4u + h4;
  let vBase4 = u.vOff / 4u + h4;

  // Cooperative load of Q tile [br x d4] once per workgroup
  for (var idx = li; idx < ${br * d4}u; idx += ${threads}u) {
    let r = idx / ${d4}u;
    let d = idx % ${d4}u;
    let gr = row0 + r;
    Qs[idx] = select(vec4<f16>(0.0), QKV[gr * ld4 + h4 + d], gr < u.N);
  }
  if (li < ${br}u) {
    mRow[li] = -3.4e38;
    lRow[li] = 0.0;
  }

  let ty = li / ${wgX}u;
  let tx = li % ${wgX}u;
  let rOff = ty * ${tm}u;
  let cOff = tx * ${tn}u;
  let d4Off = tx * ${td4}u;

  var acc: array<array<vec4<f32>, ${td4}>, ${tm}>;
  workgroupBarrier();

  for (var kv0 = 0u; kv0 < u.N; kv0 += ${bc}u) {
    // Load K tile [bc x d4] into shared KVs
    for (var idx = li; idx < ${bc * d4}u; idx += ${threads}u) {
      let c = idx / ${d4}u;
      let d = idx % ${d4}u;
      let gc = kv0 + c;
      KVs[idx] = select(vec4<f16>(0.0), QKV[gc * ld4 + kBase4 + d], gc < u.N);
    }
    workgroupBarrier();

    // 1. Q * K^T -> Ss [br x bc] with vectorized vec4 dot products
    var sc: array<array<f32, ${tn}>, ${tm}>;
    for (var d = 0u; d < ${d4}u; d++) {
      var qv: array<vec4<f32>, ${tm}>;
      var kv: array<vec4<f32>, ${tn}>;
      for (var i = 0u; i < ${tm}u; i++) { qv[i] = vec4<f32>(Qs[(rOff + i) * ${d4}u + d]); }
      for (var j = 0u; j < ${tn}u; j++) { kv[j] = vec4<f32>(KVs[(cOff + j) * ${d4}u + d]); }
      for (var i = 0u; i < ${tm}u; i++) {
        for (var j = 0u; j < ${tn}u; j++) {
          sc[i][j] += dot(qv[i], kv[j]);
        }
      }
    }
    for (var i = 0u; i < ${tm}u; i++) {
      for (var j = 0u; j < ${tn}u; j++) {
        let gc = kv0 + cOff + j;
        Ss[(rOff + i) * ${bc}u + cOff + j] = select(-3.4e38, sc[i][j] * u.scale, gc < u.N);
      }
    }
    workgroupBarrier();

    // 2. Load V tile [bc x d4] into KVs while computing online softmax over Ss
    for (var idx = li; idx < ${bc * d4}u; idx += ${threads}u) {
      let c = idx / ${d4}u;
      let d = idx % ${d4}u;
      let gc = kv0 + c;
      KVs[idx] = select(vec4<f16>(0.0), QKV[gc * ld4 + vBase4 + d], gc < u.N);
    }
    if (li < ${br}u) {
      let rowBase = li * ${bc}u;
      var tMax = -3.4e38;
      for (var j = 0u; j < ${bc}u; j++) { tMax = max(tMax, Ss[rowBase + j]); }
      let mOld = mRow[li];
      let mNew = max(mOld, tMax);
      let alpha = exp(mOld - mNew);
      var tSum = 0.0;
      for (var j = 0u; j < ${bc}u; j++) {
        let p = select(0.0, exp(Ss[rowBase + j] - mNew), kv0 + j < u.N);
        Ss[rowBase + j] = p;
        tSum += p;
      }
      mRow[li] = mNew;
      lRow[li] = lRow[li] * alpha + tSum;
      alphaRow[li] = alpha;
    }
    workgroupBarrier();

    // 3. Rescale acc once per tile, then acc += P * V with vectorized vec4 FMAs
    for (var i = 0u; i < ${tm}u; i++) {
      let a = alphaRow[rOff + i];
      for (var j = 0u; j < ${td4}u; j++) { acc[i][j] *= a; }
    }
    for (var k = 0u; k < ${bc}u; k++) {
      var pv: array<f32, ${tm}>;
      var vv: array<vec4<f32>, ${td4}>;
      for (var i = 0u; i < ${tm}u; i++) { pv[i] = Ss[(rOff + i) * ${bc}u + k]; }
      for (var j = 0u; j < ${td4}u; j++) { vv[j] = vec4<f32>(KVs[k * ${d4}u + d4Off + j]); }
      for (var i = 0u; i < ${tm}u; i++) {
        let p4 = vec4<f32>(pv[i]);
        for (var j = 0u; j < ${td4}u; j++) {
          acc[i][j] = fma(vv[j], p4, acc[i][j]);
        }
      }
    }
    workgroupBarrier();
  }

  // Write normalized O [N x d4Tot]
  for (var i = 0u; i < ${tm}u; i++) {
    let gr = row0 + rOff + i;
    if (gr >= u.N) { continue; }
    let invL = 1.0 / lRow[rOff + i];
    let oBase = gr * d4Tot + h4 + d4Off;
    for (var j = 0u; j < ${td4}u; j++) {
      O[oBase + j] = vec4<f16>(acc[i][j] * invL);
    }
  }
}`;
}

// Softmax over rows of S (f32, row stride ldS) into P (f16, same stride); columns >= nValid and,
// with causal, columns > row + causalShift are zero. Scale multiplies the logits.
export function softmaxKernel({ causal = false }) {
  return `${f16}
struct U { rows: u32, nValid: u32, ld: u32, causalShift: u32, scale: f32, p0: u32, p1: u32, p2: u32 };
@group(0) @binding(0) var<storage, read> S: array<f32>;
@group(0) @binding(1) var<storage, read_write> P: array<f16>;
@group(0) @binding(2) var<uniform> u: U;
${REDUCE}
@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let row = wg.x + wg.y * 65535u;
  let batchRow = row % u.rows;
  let base = row * u.ld;
  let limit = ${causal ? 'min(u.nValid, batchRow + u.causalShift + 1u)' : 'u.nValid'};
  var m = -3.4e38;
  for (var i = li; i < limit; i += 256u) { m = max(m, S[base + i] * u.scale); }
  m = reduce_max(m, li);
  var s = 0.0;
  for (var i = li; i < limit; i += 256u) { s += exp(S[base + i] * u.scale - m); }
  let inv = 1.0 / reduce_sum(s, li);
  for (var i = li; i < u.ld; i += 256u) {
    var p = 0.0;
    if (i < limit) { p = exp(S[base + i] * u.scale - m) * inv; }
    P[base + i] = f16(p);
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
export function gdnConvKernel({ withState = false }) {
  return `${f16}
struct U { L: u32, ldIn: u32, C: u32, keyGroups: u32, qGroups: u32, qScale: f32, p0: u32, p1: u32 };
@group(0) @binding(0) var<storage, read> Xin: array<f32>;
@group(0) @binding(1) var<storage, read> Wc: array<f32>;
@group(0) @binding(2) var<storage, read_write> Y: array<f32>;
${withState ? '@group(0) @binding(3) var<storage, read> St: array<f32>;\n@group(0) @binding(4) var<uniform> u: U;' : '@group(0) @binding(3) var<uniform> u: U;'}
var<workgroup> red: array<f32, 128>;
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let t = wg.x; let g = wg.y;
  let c = g * 128u + li;
  var acc = 0.0;
  for (var j = 0u; j < 4u; j++) {
    let tt = i32(t) + i32(j) - 3;
    var x = 0.0;
    if (tt >= 0) { x = Xin[u32(tt) * u.ldIn + c]; }
    ${withState ? 'else { x = St[u32(tt + 3) * u.C + c]; }' : ''}
    acc += Wc[c * 4u + j] * x;
  }
  var y = acc / (1.0 + exp(-acc));
  if (g < u.keyGroups) {
    red[li] = y * y; workgroupBarrier();
    for (var s = 64u; s > 0u; s >>= 1u) { if (li < s) { red[li] += red[li + s]; } workgroupBarrier(); }
    y = y * inverseSqrt(red[0] + 1e-6);
    if (g < u.qGroups) { y = y * u.qScale; }
  }
  Y[t * u.C + c] = y;
}`;
}

// Gated delta rule recurrence over t, one subgroup of 32 lanes per (head, value row); each lane
// keeps dk/32 state entries. Decay and beta come from the a/b projections.
export function gdnRecurrenceKernel({ subgroups = true, withState = false, saveState = true }) {
  const reduce = subgroups ? 'subgroupAdd(x)' : 'wg_sum(x, lane, row)';
  return `${f16}
${subgroups ? 'enable subgroups;' : ''}
struct U { L: u32, ldQKV: u32, ldProj: u32, aOff: u32, bOff: u32, kOff: u32, vOff: u32, heads: u32 };
@group(0) @binding(0) var<storage, read> QKV: array<f32>;
@group(0) @binding(1) var<storage, read> Proj: array<f32>;
@group(0) @binding(2) var<storage, read> Alog: array<f32>;
@group(0) @binding(3) var<storage, read> DtBias: array<f32>;
@group(0) @binding(4) var<storage, read_write> Out: array<f32>;
@group(0) @binding(5) var<storage, read_write> State: array<f32>;
@group(0) @binding(6) var<uniform> u: U;
${subgroups ? '' : `var<workgroup> red: array<f32, 128>;
fn wg_sum(x: f32, lane: u32, row: u32) -> f32 {
  let i = row * 32u + lane;
  red[i] = x; workgroupBarrier();
  for (var s = 16u; s > 0u; s >>= 1u) { if (lane < s) { red[i] += red[i + s]; } workgroupBarrier(); }
  let r = red[row * 32u]; workgroupBarrier(); return r;
}`}
@compute @workgroup_size(32, 4)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let lane = lid.x; let row = lid.y;
  let h = wg.y; let dv = wg.x * 4u + row;
  let negA = -exp(Alog[h]); let dtb = DtBias[h];
  let sBase = (h * 128u + dv) * 128u + lane * 4u;
  var s = ${withState ? 'vec4<f32>(State[sBase], State[sBase + 1u], State[sBase + 2u], State[sBase + 3u])' : 'vec4<f32>(0.0)'};
  for (var t = 0u; t < u.L; t++) {
    let a = Proj[t * u.ldProj + u.aOff + h] + dtb;
    let sp = select(log(1.0 + exp(a)), a, a > 20.0);
    let decay = exp(negA * sp);
    let beta = 1.0 / (1.0 + exp(-Proj[t * u.ldProj + u.bOff + h]));
    let qb = t * u.ldQKV + h * 128u + lane * 4u;
    let q = vec4<f32>(QKV[qb], QKV[qb + 1u], QKV[qb + 2u], QKV[qb + 3u]);
    let kb = qb + u.kOff;
    let k = vec4<f32>(QKV[kb], QKV[kb + 1u], QKV[kb + 2u], QKV[kb + 3u]);
    let v = QKV[t * u.ldQKV + u.vOff + h * 128u + dv];
    s = s * decay;
    var x = dot(s, k);
    let mem = ${reduce};
    let delta = (v - mem) * beta;
    s = s + k * delta;
    x = dot(s, q);
    let o = ${reduce};
    if (lane == 0u) { Out[t * (u.heads * 128u) + h * 128u + dv] = o; }
  }
  ${saveState ? 'State[sBase] = s.x; State[sBase + 1u] = s.y; State[sBase + 2u] = s.z; State[sBase + 3u] = s.w;' : ''}
}`;
}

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
  for (var s = 64u; s > 0u; s >>= 1u) { if (li < s) { red[li] += red[li + s]; } workgroupBarrier(); }
  let inv = inverseSqrt(red[0] / 128.0 + u.eps);
  let z = Z[t * u.ldZ + u.zOff + h * 128u + li];
  Out[i] = f16(Wt[li] * (y * inv) * (z / (1.0 + exp(-z))));
}`;
}

// Full attention input prep: per token, q heads get RMSNorm(1+w) and partial rotary; k heads the
// same with k_norm; v heads are copied. qkv rows are [q0 g0 q1 g1 ... q7 g7 | k0 k1 | v0 v1].
export function attnPrepKernel() {
  return `${f16}
struct U { L: u32, ld: u32, heads: u32, kvHeads: u32, headDim: u32, rotary: u32, eps: f32, p0: u32 };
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
    V[(t * u.kvHeads + kv) * u.headDim + li] = f16(QKV[row + u.heads * 2u * u.headDim + (u.kvHeads + kv) * u.headDim + li]);
    return;
  }
  var src: u32; var w: f32;
  if (isQ) { src = row + slot * 2u * u.headDim; w = Qn[li]; }
  else { src = row + u.heads * 2u * u.headDim + (slot - u.heads) * u.headDim; w = Kn[li]; }
  let x = QKV[src + li];
  red[li] = x * x; workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) { if (li < s) { red[li] += red[li + s]; } workgroupBarrier(); }
  let y = x * inverseSqrt(red[0] / f32(u.headDim) + u.eps) * (1.0 + w);
  vals[li] = y; workgroupBarrier();
  var r = y;
  let half = u.rotary / 2u;
  if (li < u.rotary) {
    let c = C[t * u.rotary + li]; let s = Sn[t * u.rotary + li];
    if (li < half) { r = y * c - vals[li + half] * s; } else { r = y * c + vals[li - half] * s; }
  }
  if (isQ) { Q[(t * u.heads + slot) * u.headDim + li] = f16(r); }
  else { K[(t * u.kvHeads + slot - u.heads) * u.headDim + li] = f16(r); }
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

// Small f32 dense layer for the heads: Y[r, n] = sum_k X[xOff + r*xStride + k] * W[n*ldW + k]
// (+ extra positional columns) + b[n]. One thread per output.
export function denseF32Kernel({ posCols = false }) {
  return `
struct U { R: u32, N: u32, K: u32, ldW: u32, xOff: u32, xStride: u32, yOff: u32, p0: u32 };
@group(0) @binding(0) var<storage, read> X: array<f32>;
@group(0) @binding(1) var<storage, read> W: array<f32>;
@group(0) @binding(2) var<storage, read> Bv: array<f32>;
@group(0) @binding(3) var<storage, read_write> Y: array<f32>;
${posCols ? '@group(0) @binding(4) var<storage, read> Pxy: array<f32>;\n@group(0) @binding(5) var<uniform> u: U;' : '@group(0) @binding(4) var<uniform> u: U;'}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let n = gid.x; let r = gid.y;
  if (n >= u.N || r >= u.R) { return; }
  var s = Bv[n];
  let xb = u.xOff + r * u.xStride; let wb = n * u.ldW;
  for (var k = 0u; k < u.K; k++) { s += X[xb + k] * W[wb + k]; }
  ${posCols ? 's += W[wb + u.K] * Pxy[r * 2u] + W[wb + u.K + 1u] * Pxy[r * 2u + 1u];' : ''}
  Y[u.yOff + r * u.N + n] = s;
}`;
}

// Pointer heatmap: heat[i] = logsumexp_q (Q[q] . Kp[i]) / sqrt(d), over nq valid queries.
export function pointerScoresKernel() {
  return `
struct U { I: u32, nq: u32, D: u32, p0: u32 };
@group(0) @binding(0) var<storage, read> Qs: array<f32>;
@group(0) @binding(1) var<storage, read> Ks: array<f32>;
@group(0) @binding(2) var<storage, read_write> Heat: array<f32>;
@group(0) @binding(3) var<uniform> u: U;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= u.I) { return; }
  let scale = inverseSqrt(f32(u.D));
  var m = -3.4e38; var s = 0.0;
  for (var q = 0u; q < u.nq; q++) {
    var dot = 0.0;
    for (var d = 0u; d < u.D; d++) { dot += Qs[q * u.D + d] * Ks[i * u.D + d]; }
    let v = dot * scale;
    if (v > m) { s = s * exp(m - v) + 1.0; m = v; } else { s += exp(v - m); }
  }
  Heat[i] = m + log(s);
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

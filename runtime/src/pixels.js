// GPU version of preprocess.js: frames in rgba8unorm textures -> vision patches written straight
// into the Plan's patch buffers (float16, or float32 without shader-f16).
//   pass 1 (per image): horizontal triangle filter, texture -> f32 rows [c][y][outW]
//   pass 2 (per image): vertical filter, round to uint8, normalize, write in Qwen merge order
// The fovea crop reads outside the frame as zero, as crop_clamped pads.

import { Program } from './gpu.js';
import { frameSize, PATCH, PROFILES } from './preprocess.js';

const HORIZONTAL = /* wgsl */`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> lo: array<u32>;
@group(0) @binding(2) var<storage, read> wt: array<f32>;
@group(0) @binding(3) var<storage, read_write> mid: array<f32>;
struct U { x0: i32, y0: i32, rows: u32, outW: u32, taps: u32, midOffset: u32, width: i32, height: i32 };
@group(0) @binding(4) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  let g = id.x + id.y * nw.x * 256u;
  if (g >= u.rows * u.outW) { return; }
  let y = g / u.outW; let ox = g % u.outW;
  let sy = u.y0 + i32(y);
  var acc = vec3<f32>(0.0);
  if (sy >= 0 && sy < u.height) {
    for (var k = 0u; k < u.taps; k++) {
      let w = wt[ox * u.taps + k];
      let sx = u.x0 + i32(lo[ox] + k);
      if (w != 0.0 && sx >= 0 && sx < u.width) {
        acc += w * round(textureLoad(src, vec2<i32>(sx, sy), 0).rgb * 255.0);
      }
    }
  }
  let plane = u.rows * u.outW;
  mid[u.midOffset + y * u.outW + ox] = acc.r;
  mid[u.midOffset + plane + y * u.outW + ox] = acc.g;
  mid[u.midOffset + 2u * plane + y * u.outW + ox] = acc.b;
}`;

const VERTICAL = /* wgsl */`
enable f16;
@group(0) @binding(0) var<storage, read> mid: array<f32>;
@group(0) @binding(1) var<storage, read> lo: array<u32>;
@group(0) @binding(2) var<storage, read> wt: array<f32>;
@group(0) @binding(3) var<storage, read_write> out: array<f16>;
// t0/t1: mid offsets of the two temporal frames; rows: mid rows per plane
struct U { outW: u32, outH: u32, taps: u32, rows: u32, t0: u32, t1: u32, total: u32, pad: u32 };
@group(0) @binding(4) var<uniform> u: U;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) id: vec3<u32>, @builtin(num_workgroups) nw: vec3<u32>) {
  let g = id.x + id.y * nw.x * 256u;
  if (g >= u.total) { return; }
  let n = g / 1536u; let e = g % 1536u;
  let c = e / 512u; let t = (e / 256u) % 2u; let py = (e / 16u) % 16u; let px = e % 16u;
  let half = u.outW / 32u;
  let mw = n % 2u; let mh = (n / 2u) % 2u; let bw = (n / 4u) % half; let bh = n / (4u * half);
  let oy = (bh * 2u + mh) * 16u + py; let ox = (bw * 2u + mw) * 16u + px;
  let base = select(u.t0, u.t1, t == 1u) + c * u.rows * u.outW;
  var acc = 0.0;
  for (var k = 0u; k < u.taps; k++) {
    acc += wt[oy * u.taps + k] * mid[base + (lo[oy] + k) * u.outW + ox];
  }
  let v = clamp(round(acc), 0.0, 255.0);
  out[g] = f16((v / 255.0 - 0.5) / 0.5);
}`;

// Triangle-filter taps padded to a fixed count: lo[out] (u32) and wt[out * taps] (f32).
export function taps(inSize, outSize) {
  const scale = inSize / outSize, support = scale >= 1 ? scale : 1, inv = scale >= 1 ? 1 / scale : 1;
  const rows = [];
  for (let i = 0; i < outSize; i++) {
    const center = scale * (i + 0.5);
    const a = Math.max(Math.trunc(center - support + 0.5), 0), b = Math.min(Math.trunc(center + support + 0.5), inSize);
    const w = [];
    for (let j = a; j < b; j++) w.push(Math.max(0, 1 - Math.abs((j - center + 0.5) * inv)));
    const total = w.reduce((s, v) => s + v, 0);
    rows.push({ lo: a, w: w.map(v => (total ? v / total : 0)) });
  }
  const count = Math.max(...rows.map(r => r.w.length));
  const lo = new Uint32Array(outSize), wt = new Float32Array(outSize * count);
  rows.forEach((r, i) => { lo[i] = r.lo; wt.set(r.w, i * count); });
  return { lo, wt, count };
}

const grid2d = n => (n > 65535 ? [65535, Math.ceil(n / 65535)] : [n, 1]);

export class GpuPixels {
  // targets: [frame patches buffer, fovea patches buffer] (Plan.v.patches)
  constructor(gpu, width, height, targets, profile = PROFILES.full, scratch) {
    const { crop: FOVEA_CROP, render: FOVEA_RENDER } = profile;
    this.gpu = gpu;
    this.width = width; this.height = height;
    const [h, w] = frameSize(height, width, profile);
    this.frameSize = [h, w];
    this.frameGrid = [h / PATCH, w / PATCH];
    this.foveaGrid = [FOVEA_RENDER / PATCH, FOVEA_RENDER / PATCH];
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
    this.earlier = gpu.device.createTexture({ size: [width, height], format: 'rgba8unorm', usage, label: 'frame.earlier' });
    this.newest = gpu.device.createTexture({ size: [width, height], format: 'rgba8unorm', usage: usage | GPUTextureUsage.COPY_SRC, label: 'frame.newest' });
    const hk = gpu.pipeline(HORIZONTAL, 'pixels.horizontal'), vk = gpu.pipeline(VERTICAL, 'pixels.vertical');
    const up = a => gpu.upload(a);
    const fx = taps(width, w), fy = taps(height, h), cx = taps(FOVEA_CROP, FOVEA_RENDER);
    const frameMid = 3 * height * w, foveaMid = 3 * FOVEA_CROP * FOVEA_RENDER;
    // The global vertical pass finishes before the crop starts. Both
    // finish before vision attention uses the plan's score buffer.
    const bytes = Math.max(2 * frameMid, foveaMid) * 4;
    this.mid = scratch?.size >= bytes ? scratch : gpu.buffer(bytes, undefined, 'pixels.mid');
    const t = { fxlo: up(fx.lo), fxw: up(fx.wt), fylo: up(fy.lo), fyw: up(fy.wt), clo: up(cx.lo), cw: up(cx.wt) };
    const uniform = vals => gpu.uniform(new Int32Array(vals));
    this.foveaUniform = uniform([0, 0, FOVEA_CROP, FOVEA_RENDER, cx.count, 0, width, height]);
    const prog = new Program(gpu);
    const frameTaps = (offset) => uniform([0, 0, height, w, fx.count, offset, width, height]);
    prog.add(hk, [this.earlier.createView(), t.fxlo, t.fxw, this.mid, frameTaps(0)], grid2d(Math.ceil(height * w / 256)), 'pixels');
    prog.add(hk, [this.newest.createView(), t.fxlo, t.fxw, this.mid, frameTaps(frameMid)], grid2d(Math.ceil(height * w / 256)), 'pixels');
    const frameTotal = this.frameGrid[0] * this.frameGrid[1] * 1536;
    const foveaTotal = this.foveaGrid[0] * this.foveaGrid[1] * 1536;
    prog.add(vk, [this.mid, t.fylo, t.fyw, targets[0], uniform([w, h, fy.count, height, 0, frameMid, frameTotal, 0])], grid2d(Math.ceil(frameTotal / 256)), 'pixels');
    this.cropStart = prog.steps.length;
    prog.add(hk, [this.newest.createView(), t.clo, t.cw, this.mid, this.foveaUniform], grid2d(Math.ceil(FOVEA_CROP * FOVEA_RENDER / 256)), 'pixels');
    prog.add(vk, [this.mid, t.clo, t.cw, targets[1], uniform([FOVEA_RENDER, FOVEA_RENDER, cx.count, FOVEA_CROP, 0, 0, foveaTotal, 0])], grid2d(Math.ceil(foveaTotal / 256)), 'pixels');
    this.program = prog;
  }

  // origin: fovea crop origin in pixels (layout.foveaBox(...).origin)
  setFovea(origin) {
    this.gpu.device.queue.writeBuffer(this.foveaUniform, 0, new Int32Array([origin[0], origin[1]]));
  }

  // Upload interleaved uint8 RGB(A) pixels into one of the frame textures (tests, still images).
  writeFrame(texture, data, channels = 4) {
    let rgba = data;
    if (channels !== 4) {
      rgba = new Uint8Array(this.width * this.height * 4);
      for (let i = 0, j = 0; i < this.width * this.height; i++, j += channels) { rgba[4 * i] = data[j]; rgba[4 * i + 1] = data[j + 1]; rgba[4 * i + 2] = data[j + 2]; rgba[4 * i + 3] = 255; }
    }
    this.gpu.device.queue.writeTexture({ texture }, rgba, { bytesPerRow: this.width * 4 }, [this.width, this.height]);
  }

  encode(encoder) { this.program.encode(encoder); }
  encodeCrop(encoder) { this.program.encode(encoder, this.cropStart); }
}

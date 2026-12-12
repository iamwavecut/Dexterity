// Frame preprocessing for Dexter (port of the reference image pipeline), CPU version:
//   frame pair  -> smart_resize (factor 32, at most 518400 px) with antialiased bilinear -> uint8
//   fovea       -> 224 px crop of the newest frame around the cursor -> bilinear to 672 px -> uint8
//   patches     -> (x / 255 - 0.5) / 0.5, Qwen merge order, vector layout (c, t, ph, pw) = 1536
// Images are RGB(A) uint8 row-major arrays. The antialiased resize follows the PIL/torchvision
// triangle filter in float; the reference rounds with integer weights, so single pixel values can
// differ by one.

import { foveaBox } from './layout.js';

export const PATCH = 16, MERGE = 2, TEMPORAL = 2, FACTOR = 32;
export const MIN_PIXELS = 65536, MAX_PIXELS = 518400;
export const FOVEA_CROP = 224, FOVEA_RENDER = 672;

// Input resolution and context are independent of screen coordinates and the player clock.
export const PROFILES = {
  full: { maxPixels: MAX_PIXELS, crop: FOVEA_CROP, render: FOVEA_RENDER, history: 60 },
  fast: { maxPixels: 262144, crop: 128, render: 192, history: 8 },
};

export function frameSize(height, width, profile) {
  return smartResize(height, width, FACTOR, MIN_PIXELS, profile.maxPixels);
}

function roundHalfEven(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// Qwen2-VL smart_resize: [height, width] in pixels.
export function smartResize(height, width, factor = FACTOR, minPixels = MIN_PIXELS, maxPixels = MAX_PIXELS) {
  let h = roundHalfEven(height / factor) * factor, w = roundHalfEven(width / factor) * factor;
  if (h * w > maxPixels) {
    const beta = Math.sqrt((height * width) / maxPixels);
    h = Math.max(factor, Math.floor(height / beta / factor) * factor);
    w = Math.max(factor, Math.floor(width / beta / factor) * factor);
  } else if (h * w < minPixels) {
    const beta = Math.sqrt(minPixels / (height * width));
    h = Math.ceil(height * beta / factor) * factor;
    w = Math.ceil(width * beta / factor) * factor;
  }
  return [h, w];
}

// Per output index: first source index and normalized weights of the triangle filter.
function filterTaps(inSize, outSize) {
  const scale = inSize / outSize;
  const support = scale >= 1 ? scale : 1;
  const inv = scale >= 1 ? 1 / scale : 1;
  const taps = [];
  for (let i = 0; i < outSize; i++) {
    const center = scale * (i + 0.5);
    const lo = Math.max(Math.trunc(center - support + 0.5), 0);
    const hi = Math.min(Math.trunc(center + support + 0.5), inSize);
    const w = [];
    let total = 0;
    for (let j = lo; j < hi; j++) {
      const v = Math.max(0, 1 - Math.abs((j - center + 0.5) * inv));
      w.push(v); total += v;
    }
    taps.push({ lo, w: w.map(v => (total ? v / total : 0)) });
  }
  return taps;
}

// Resize a region of an interleaved image (channels 3 or 4) to planar uint8 [3, outH, outW].
export function resizeAA(src, srcW, srcH, channels, outW, outH, region = [0, 0, srcW, srcH]) {
  const [x0, y0, rw, rh] = region;
  const tx = filterTaps(rw, outW), ty = filterTaps(rh, outH);
  const mid = new Float32Array(3 * rh * outW);
  for (let y = 0; y < rh; y++) {
    const row = (y0 + y) * srcW;
    for (let x = 0; x < outW; x++) {
      const { lo, w } = tx[x];
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < w.length; k++) {
        const p = (row + x0 + lo + k) * channels;
        r += w[k] * src[p]; g += w[k] * src[p + 1]; b += w[k] * src[p + 2];
      }
      const o = y * outW + x;
      mid[o] = r; mid[rh * outW + o] = g; mid[2 * rh * outW + o] = b;
    }
  }
  const out = new Uint8Array(3 * outH * outW);
  for (let c = 0; c < 3; c++) {
    for (let y = 0; y < outH; y++) {
      const { lo, w } = ty[y];
      for (let x = 0; x < outW; x++) {
        let v = 0;
        for (let k = 0; k < w.length; k++) v += w[k] * mid[c * rh * outW + (lo + k) * outW + x];
        out[c * outH * outW + y * outW + x] = Math.min(255, Math.max(0, Math.round(v)));
      }
    }
  }
  return out;
}

// Fovea crop region (pixels) for a crop window that may extend past the frame.
function cropRegion(origin, width, height, window) {
  const [x0, y0] = origin;
  if (x0 >= 0 && y0 >= 0 && x0 + window <= width && y0 + window <= height) return { region: [x0, y0, window, window] };
  return { region: null };
}

// Normalized pixel value per uint8 level: Float32Array, or Uint16Array of float16 bits.
export function pixelTable(half = false) {
  const f = Float32Array.from({ length: 256 }, (_, u) => (u / 255 - 0.5) / 0.5);
  if (!half) return f;
  if (typeof Float16Array === 'function') return new Uint16Array(Float16Array.from(f).buffer);
  return Uint16Array.from(f, floatToHalf);
}

export function floatToHalf(v) {
  const f32 = new Float32Array([v]), u = new Uint32Array(f32.buffer)[0];
  const sign = (u >>> 16) & 0x8000, exp = ((u >>> 23) & 0xff) - 112, man = u & 0x7fffff;
  if (exp <= 0) {
    if (exp < -10) return sign;
    const m = (man | 0x800000) >>> (1 - exp);
    const rounded = (m + 0xfff + ((m >>> 13) & 1)) >>> 13;
    return sign | rounded;
  }
  if (exp >= 31) return sign | 0x7c00;
  const rounded = (man + 0xfff + ((man >>> 13) & 1)) >>> 13;
  return sign | ((exp << 10) + rounded);
}

// Planar uint8 frames [3, h, w] (t = 0: earlier, t = 1: newest) -> patches [(h/16)(w/16), 1536]
// in merge order (array type of `table`, see pixelTable), plus the patch grid [h/16, w/16].
export function patchify(planes, h, w, table = pixelTable()) {
  const gh = h / PATCH, gw = w / PATCH;
  const out = new table.constructor(gh * gw * 1536);
  let n = 0;
  for (let bh = 0; bh < gh / MERGE; bh++) for (let bw = 0; bw < gw / MERGE; bw++) {
    for (let mh = 0; mh < MERGE; mh++) for (let mw = 0; mw < MERGE; mw++) {
      const py = (bh * MERGE + mh) * PATCH, px = (bw * MERGE + mw) * PATCH;
      let o = n * 1536;
      for (let c = 0; c < 3; c++) for (let t = 0; t < TEMPORAL; t++) {
        const plane = planes[t];
        for (let y = 0; y < PATCH; y++) for (let x = 0; x < PATCH; x++) {
          out[o++] = table[plane[c * h * w + (py + y) * w + px + x]];
        }
      }
      n++;
    }
  }
  return { patches: out, grid: [gh, gw] };
}

// earlier/newest: interleaved uint8 frames of the same size; cursor: newest unit xy.
export function prepareFrames(earlier, newest, width, height, channels, cursor, table = pixelTable(), profile = PROFILES.full) {
  const { crop: FOVEA_CROP, render: FOVEA_RENDER } = profile;
  const [h, w] = frameSize(height, width, profile);
  const a = resizeAA(earlier, width, height, channels, w, h);
  const b = resizeAA(newest, width, height, channels, w, h);
  const frame = patchify([a, b], h, w, table);
  const fb = foveaBox(cursor, width, height, FOVEA_CROP);
  const { region } = cropRegion(fb.origin, width, height, FOVEA_CROP);
  let crop;
  if (region) crop = resizeAA(newest, width, height, channels, FOVEA_RENDER, FOVEA_RENDER, region);
  else {
    // window larger than the frame: zero padding, as crop_clamped does
    const pad = new Uint8Array(FOVEA_CROP * FOVEA_CROP * channels);
    const [x0, y0] = fb.origin;
    for (let y = Math.max(0, y0); y < Math.min(height, y0 + FOVEA_CROP); y++)
      for (let x = Math.max(0, x0); x < Math.min(width, x0 + FOVEA_CROP); x++)
        for (let c = 0; c < channels; c++) pad[((y - y0) * FOVEA_CROP + x - x0) * channels + c] = newest[(y * width + x) * channels + c];
    crop = resizeAA(pad, FOVEA_CROP, FOVEA_CROP, channels, FOVEA_RENDER, FOVEA_RENDER);
  }
  const fovea = patchify([crop, crop], FOVEA_RENDER, FOVEA_RENDER, table);
  return { frame, fovea, foveaBox: fb.box, frameSize: [h, w] };
}

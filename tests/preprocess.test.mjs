// Compare runtime/src/preprocess.js with the reference patches (tools/export_pixel_vectors.py).
// Run: node tests/preprocess.test.mjs [.cache/web/pixels-scene12.bin]
import { readFileSync } from 'node:fs';
import { Bundle } from '../runtime/src/bundle.js';
import { prepareFrames } from '../runtime/src/preprocess.js';
import { need } from './files.mjs';

const [file] = need(process.argv[2] || '.cache/web/pixels-scene12.bin');
const b = new Bundle(readFileSync(file).buffer.slice(0));
const [H, W] = b.shape('newest');
const t0 = performance.now();
const out = prepareFrames(b.get('earlier'), b.get('newest'), W, H, 3, b.meta.cursor);
const ms = performance.now() - t0;
function compare(got, want) {
  let maxAbs = 0, off = 0, num = 0, den = 0;
  for (let i = 0; i < want.length; i++) {
    const d = Math.abs(got[i] - want[i]);
    maxAbs = Math.max(maxAbs, d); if (d > 1e-6) off++; num += d * d; den += want[i] * want[i];
  }
  return { maxAbs: +maxAbs.toPrecision(3), levels: Math.round(maxAbs * 127.5), differing: +(off / want.length).toFixed(4), relL2: +Math.sqrt(num / den).toPrecision(3) };
}
const frame = compare(out.frame.patches, b.get('frame_patches'));
const fovea = compare(out.fovea.patches, b.get('fovea_patches'));
console.log(JSON.stringify({ ms: Math.round(ms), grid: out.frame.grid, wantGrid: b.meta.frame_grid, box: out.foveaBox, wantBox: b.meta.fovea_box, frame, fovea }));

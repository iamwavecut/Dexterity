// Compare runtime/src/layout.js with the reference prefix layout on tests/vectors/layout.json
// (tools/export_layout_vectors.py). Run: node tests/layout.test.mjs
import { readFileSync } from 'node:fs';
import { Tokenizer } from '../runtime/src/tokenizer.js';
import { buildLayout, foveaBox, rowTimestamps } from '../runtime/src/layout.js';
import { need } from './files.mjs';

const root = new URL('..', import.meta.url);
const tok = new Tokenizer(JSON.parse(readFileSync(need('.cache/web/tokenizer.json')[0])));
const vectors = JSON.parse(readFileSync(new URL('tests/vectors/layout.json', root)));
const VS = 248053, VE = 248054;
let failed = 0;
const same = (a, b) => a.length === b.length && Array.from(a).every((v, i) => v === b[i]);
const close = (a, b, tol) => a.length === b.length && Array.from(a).every((v, i) => Math.abs(v - b[i]) <= tol);
for (const v of vectors) {
  const [W, H] = v.source_wh;
  const newest = v.states[v.states.length - 1];
  const fb = foveaBox(newest, W, H);
  const layout = buildLayout({
    promptIds: tok.encode(v.task + '\n'),
    frameGrid: v.frame_patches.map(x => x / 2), foveaGrid: v.fovea_patches.map(x => x / 2),
    foveaBox: fb.box, cursors: v.states.map(s => [s[0], s[1]]), timestamps: rowTimestamps(v.times),
    timestampIds: text => tok.encode(text), visionStart: VS, visionEnd: VE,
  });
  const checks = {
    fovea_box: close(fb.box, v.fovea_box, 0),
    token_ids: same(layout.tokenIds, v.token_ids),
    prompt_length: layout.promptLength === v.prompt_length,
    segment: same(layout.segment, v.segment),
    index: same(layout.index, v.index),
    positions: same(layout.positions, v.positions.flat()),
    image_positions: close(layout.imagePositions, v.image_positions.flat(), 0),
    image_sizes: close(layout.imageSizes, v.image_sizes.flat(), 0),
  };
  const bad = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  if (bad.length) failed++;
  console.log(v.fire, `L=${layout.L}`, bad.length ? `MISMATCH ${bad.join(', ')}` : 'ok');
}
process.exit(failed ? 1 : 0);

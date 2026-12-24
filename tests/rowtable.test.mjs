// Decode token embeddings from a TCQ bundle (runtime/src/codec.js RowTable) and compare them with
// the float32 rows of a golden fire. Expected relative L2 error per row is about sqrt(relative MSE
// of the code), e.g. 0.14 at 3 bits; a wrong rotation or bit order gives about 1.4.
// Run: node tests/rowtable.test.mjs [.cache/model/dexter-tcq3-v2.bin] [.cache/golden/fire_0.f32.bin]
import { readFileSync } from 'node:fs';
import { Bundle } from '../runtime/src/bundle.js';
import { RowTable } from '../runtime/src/codec.js';
import { need } from './files.mjs';

const [weightsFile = '.cache/model/dexter-tcq3-v2.bin', goldenFile = '.cache/golden/fire_0.f32.bin'] = process.argv.slice(2);
const [weightsPath, goldenPath] = need(weightsFile, goldenFile);
const weights = new Bundle(readFileSync(weightsPath).buffer.slice(0));
const spec = weights.meta.codec.embedding;
const table = new RowTable(weights, spec);
const golden = new Bundle(readFileSync(goldenPath).buffer.slice(0));
const seg = golden.get('segment'), ids = golden.get('token_ids'), idx = golden.get('index'), embeds = golden.get('embeds');
const errors = [];
const t0 = performance.now();
for (let r = 0; r < seg.length; r++) {
  if (seg[r] !== 0) continue;
  const want = embeds.subarray(r * 1024, (r + 1) * 1024), got = table.row(ids[idx[r]]);
  let num = 0, den = 0;
  for (let i = 0; i < 1024; i++) { num += (got[i] - want[i]) ** 2; den += want[i] ** 2; }
  errors.push(Math.sqrt(num / den));
}
const ms = (performance.now() - t0) / errors.length;
errors.sort((a, b) => a - b);
const median = errors[errors.length >> 1], max = errors[errors.length - 1];
console.log(JSON.stringify({ bits: spec.bits, rows: errors.length, msPerRow: +ms.toFixed(2), relL2Median: +median.toFixed(4), relL2Max: +max.toFixed(4) }));
process.exit(max < 0.5 ? 0 : 1);

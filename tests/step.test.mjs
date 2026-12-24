// Check runtime/src/step.js against the reference: prepared rows (text, state, head embeddings)
// of the golden fires (tools/golden.py) and layout/patches of tests/vectors/layout.json and
// .cache/web/pixels-scene12.bin. Run: node tests/step.test.mjs
import { openSync, readSync, readFileSync } from 'node:fs';
import { Bundle, parseBundleHeader } from '../runtime/src/bundle.js';
import { Tokenizer } from '../runtime/src/tokenizer.js';
import { StepBuilder } from '../runtime/src/step.js';
import { need } from './files.mjs';

need('.cache/model/dexter-f16.bin', '.cache/web/tokenizer.json', '.cache/web/pixels-scene12.bin', '.cache/golden/fire_0.f32.bin', '.cache/golden/fire_2.f32.bin');

const root = new URL('..', import.meta.url);
const path = p => new URL(p, root);

// Host tensors of the weights bundle without reading the whole file.
function hostTensors(file, names) {
  const fd = openSync(file, 'r');
  const head = Buffer.alloc(8 << 20);
  readSync(fd, head, 0, head.length, 0);
  const header = parseBundleHeader(new Uint8Array(head.buffer, head.byteOffset, head.length));
  const out = {};
  for (const n of names) {
    const e = header.tensors[n];
    const buf = Buffer.alloc(e.nbytes);
    readSync(fd, buf, 0, e.nbytes, header.start + e.offset);
    out[n] = new Float32Array(buf.buffer, buf.byteOffset, e.nbytes / 4).slice();
  }
  return { meta: header.meta, tensors: out };
}

const weights = hostTensors(path('.cache/model/dexter-f16.bin'), ['h.state_proj.w', 'h.state_proj.b', 'h.head_tokens.w']);
const tokenizer = new Tokenizer(JSON.parse(readFileSync(path('.cache/web/tokenizer.json'))));
const vectors = Object.fromEntries(JSON.parse(readFileSync(path('tests/vectors/layout.json'))).map(v => [v.fire, v]));
const compare = (got, want) => {
  let maxAbs = 0, num = 0, den = 0;
  for (let i = 0; i < want.length; i++) { const d = got[i] - want[i]; maxAbs = Math.max(maxAbs, Math.abs(d)); num += d * d; den += want[i] * want[i]; }
  return { maxAbs: +maxAbs.toPrecision(3), relL2: +Math.sqrt(num / den).toPrecision(3) };
};
const instruction = task => task.replace(/^Device: \S+\. Screen: \d+x\d+\. Task: /, '');
let failed = 0;
const report = (name, checks) => {
  const bad = Object.entries(checks).filter(([, v]) => v === false || (typeof v === 'object' && v.relL2 > 1e-6));
  if (bad.length) failed++;
  console.log(name, bad.length ? 'MISMATCH' : 'ok', JSON.stringify(checks));
};

// 1. Rows against the golden embeddings (fire_0, fire_2). Token embeddings come from the golden.
for (const fire of ['fire_0', 'fire_2']) {
  const v = vectors[fire];
  const golden = new Bundle(readFileSync(path(`.cache/golden/${fire}.f32.bin`)).buffer.slice(0));
  const embeds = golden.get('embeds'), seg = golden.get('segment'), ids = golden.get('token_ids'), idx = golden.get('index');
  const byId = new Map();
  for (let r = 0; r < seg.length; r++) if (seg[r] === 0) byId.set(ids[idx[r]], embeds.subarray(r * 1024, (r + 1) * 1024));
  const builder = new StepBuilder({
    config: weights.meta, tokenizer, half: false,
    embed: (id, out, o) => out.set(byId.get(id), o),
    stateProj: { w: weights.tensors['h.state_proj.w'], b: weights.tensors['h.state_proj.b'] },
    headTokens: weights.tensors['h.head_tokens.w'],
  });
  const [W, H] = v.source_wh;
  const blank = new Uint8Array(W * H * 4);
  const step = builder.build({ instruction: instruction(v.task), width: W, height: H, earlier: blank, newest: blank, states: v.states, times: v.times });
  const want = new Float32Array(step.inputs.rowIndex.length * 1024);
  step.inputs.rowIndex.forEach((r, j) => want.set(embeds.subarray(r * 1024, (r + 1) * 1024), j * 1024));
  report(fire, {
    L: step.shape.L === golden.meta.seq_len, scatter: step.inputs.rowIndex.length,
    projection: compare(step.projection, golden.get('projection_state')),
    rows: compare(step.inputs.rows, want),
    cos: compare(step.inputs.cos, golden.get('rope_cos')),
  });
}

// 2. Patches and layout from real frames (scene_12_near).
{
  const v = vectors.scene_12_near;
  const px = new Bundle(readFileSync(path('.cache/web/pixels-scene12.bin')).buffer.slice(0));
  const [W, H] = v.source_wh;
  const builder = new StepBuilder({
    config: weights.meta, tokenizer, half: true, embed: () => {},
    stateProj: { w: weights.tensors['h.state_proj.w'], b: weights.tensors['h.state_proj.b'] }, headTokens: weights.tensors['h.head_tokens.w'],
  });
  const t0 = performance.now();
  const step = builder.build({ instruction: instruction(v.task), width: W, height: H, channels: 3, earlier: px.get('earlier'), newest: px.get('newest'), states: v.states, times: v.times });
  const ms = performance.now() - t0;
  const half = bits => Float32Array.from(new Float16Array(bits.buffer, bits.byteOffset, bits.length));
  const fr = compare(half(step.inputs.patches[0]), px.get('frame_patches')), fo = compare(half(step.inputs.patches[1]), px.get('fovea_patches'));
  const same = (a, b) => a.length === b.length && Array.from(a).every((x, i) => x === b[i]);
  const ok = same(step.layout.tokenIds, v.token_ids) && same(step.layout.segment, v.segment) && same(step.layout.positions, v.positions.flat());
  console.log('scene_12_near', ok && fr.maxAbs < 0.01 && fo.maxAbs < 0.001 ? 'ok' : 'MISMATCH', JSON.stringify({ ms: Math.round(ms), layout: ok, frame: fr, fovea: fo, projection: compare(step.projection, v.projection_state.flat()) }));
  if (!(ok && fr.maxAbs < 0.01 && fo.maxAbs < 0.001)) failed++;
}
process.exit(failed ? 1 : 0);

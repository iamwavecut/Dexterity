import assert from 'node:assert/strict';
import test from 'node:test';
import { needsClickCheck, confirmClick, aimPress, clickAt, StepGesture } from '../runtime/src/heads.js';
import { PROFILES, frameSize, prepareFrames } from '../runtime/src/preprocess.js';
import { StepBuilder } from '../runtime/src/step.js';
import { Program } from '../runtime/src/gpu.js';

test('a dispatch reuses bindings only for the same pipeline and ordered buffers', () => {
  const gpu = { device: { createBindGroup: descriptor => descriptor } };
  const pipeline = () => ({ getBindGroupLayout: () => ({}) });
  const a = {}, b = {}, first = pipeline(), second = pipeline();
  const bindings = [];
  function record(pipeline, buffers, rows) {
    const program = new Program(gpu, bindings);
    program.add({ pipeline }, buffers, [rows, 2]);
    return program.steps[0];
  }
  const original = record(first, [a, b], 24);
  const resized = record(first, [a, b], 43);
  assert.equal(resized.bindGroup, original.bindGroup);
  assert.deepEqual(resized.workgroups, [43, 2, 1]);
  const reordered = record(first, [b, a], 43);
  assert.notEqual(reordered.bindGroup, original.bindGroup);
  const changed = record(second, [b, a], 43);
  assert.notEqual(changed.bindGroup, reordered.bindGroup);
  assert.notEqual(record(second, [b], 43).bindGroup, changed.bindGroup);
  assert.equal(bindings.length, 1);
});

test('only distant unheld clicks can request a second crop', () => {
  for (const gesture of Object.values(StepGesture)) {
    const read = { gesture, usedFovea: false };
    assert.equal(needsClickCheck(read, false), [2, 3, 4].includes(gesture));
    assert.equal(needsClickCheck(read, true), false);
    assert.equal(needsClickCheck({ ...read, usedFovea: true }, false), false);
  }
});

test('a second crop can refine the position or cancel the click', () => {
  const first = { pointer: [0.5, 0.5], gesture: StepGesture.CLICK, done: 1, rows: [[0.5, 0.5, 1, 0, 0]] };
  const zoom = { ...first, usedFovea: true, pointer: [0.51, 0.49] };
  const check = patch => confirmClick(first, { ...zoom, ...patch }, 1280, 800, 128);
  assert.deepEqual(check({}), zoom);
  for (const change of [{ done: 2 }, { gesture: StepGesture.RIGHT_CLICK }, { usedFovea: false }, { pointer: [0.53, 0.5] }]) {
    const move = check(change);
    assert.equal(move.gesture, StepGesture.UP);
    assert.equal(move.done, null);
    assert.deepEqual(move.rows, [[0.5, 0.5, 0, 0, 0]]);
  }
});

test('a second crop changes image positions without changing the state history or plan', () => {
  const H = 4;
  const builder = new StepBuilder({
    config: { text_config: { hidden_size: H, head_dim: 256, rope_parameters: { mrope_section: [11,11,10], rope_theta: 10000, partial_rotary_factor: 0.25 } },
      vision_config: { spatial_merge_size: 2 }, vision_start_token_id: 1, vision_end_token_id: 2 },
    tokenizer: { encode: () => [3] }, stateProj: { w: new Float32Array(5 * H), b: new Float32Array(H) },
    headTokens: new Float32Array(4 * H), embed: () => {},
  });
  const args = { instruction: 'Next', width: 1280, height: 800, states: Array(60).fill([0.1, 0.1, 0, 0, 0]), times: Array(60).fill(0) };
  const full = builder.build(args);
  const fast = builder.build({ ...args, profile: PROFILES.fast });
  const zoom = builder.build({ ...args, profile: PROFILES.fast, focus: [0.9, 0.9] });
  assert.equal(full.projection.length, 60 * 5);
  assert.equal(fast.projection.length, 8 * 5);
  assert.notEqual(full.key, fast.key);
  assert.equal(fast.key, zoom.key);
  assert.equal(fast.inputs.prefixKey, zoom.inputs.prefixKey);
  assert.deepEqual(fast.inputs.rows, zoom.inputs.rows);
  assert.notDeepEqual(fast.inputs.imagePositions, zoom.inputs.imagePositions);
  assert.equal(zoom.inputs.imagePositions, zoom.readout.imagePositions);
  const frame = new Uint8Array(args.width * args.height * 3);
  const cpu = prepareFrames(frame, frame, args.width, args.height, 3, [0.9, 0.9], undefined, PROFILES.fast);
  assert.deepEqual(cpu.frameSize, frameSize(args.height, args.width, PROFILES.fast));
  assert.deepEqual(cpu.frame.grid, zoom.shape.frameGrid);
  assert.deepEqual(cpu.fovea.grid, zoom.shape.foveaGrid);
  assert.deepEqual(cpu.foveaBox.slice(0, 2), zoom.foveaOrigin.map((n, i) => Math.fround(n / [1280, 800][i])));
});

test('a press outside a known control moves to its nearest inside point', () => {
  const box = [100, 50, 40, 20], rows = [[0.5, 0.5, 0, 0, 0], [0.5, 0.5, 1, 0, 0]];
  const read = (x, y, gesture) => ({ pointer: [x / 1000, y / 500], gesture, done: null, rows: rows.map(r => [x / 1000, y / 500, ...r.slice(2)]) });
  const aimed = aimPress(read(120, 90, StepGesture.CLICK), false, box, 1000, 500);
  assert.deepEqual(aimed.read.pointer.map((v, i) => Math.round(v * [1000, 500][i])), [120, 66]);
  assert.equal(aimed.offsetPx, 24);
  assert.deepEqual(aimed.read.rows.map(r => r[2]), [0, 1]);
  const inside = read(101, 51, StepGesture.CLICK), move = read(900, 400, StepGesture.UP);
  assert.equal(aimPress(inside, false, box, 1000, 500).read, inside);
  // y 110.6 is inside the field, but the press would be rounded to 111, its first pixel outside.
  const edge = aimPress(read(179, 110.6, StepGesture.CLICK), false, [111.97, 90, 153, 21], 1000, 500);
  assert.ok(Math.round(edge.read.pointer[1] * 500) < 111 && edge.offsetPx > 0);
  assert.equal(aimPress(move, false, box, 1000, 500).read, move);
  // a held button is released on the control too
  assert.equal(aimPress(move, true, box, 1000, 500).offsetPx > 0, true);
});

test('a click owed at a known control presses once in its middle', () => {
  const read = { pointer: [0.5, 0.5], gesture: StepGesture.UP, done: null, rows: Array(4).fill([0.5, 0.5, 0, 0, 0]) };
  const click = clickAt(read, [100, 40, 20, 10], 1000, 500);
  assert.deepEqual(click.rows, [[0.11, 0.09, 1, 0, 0], [0.11, 0.09, 0, 0, 0], [0.11, 0.09, 0, 0, 0], [0.11, 0.09, 0, 0, 0]]);
  assert.equal(click.gesture, StepGesture.CLICK);
});

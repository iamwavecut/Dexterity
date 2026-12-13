import test from 'node:test';
import assert from 'node:assert/strict';
import { RunMeter } from '../extension/performance.js';

test('a step that crosses a live update counts once, including the final partial second', () => {
  const meter = new RunMeter(200);
  meter.ticks = 100;
  meter.begin(4300);
  const live = meter.sample(5200, 75, 0, null, false);
  assert.deepEqual(live.bars, [0, 0, 0, 0, 90]);
  assert.equal(live.busy, 18);
  assert.equal(live.hz, 20);
  assert.equal(live.fps, 15);
  assert.equal(meter.next, 10200);
  meter.finish(5450);
  const end = meter.sample(5700, 80, 1, 1150, true);
  assert.deepEqual(end.bars, [0, 0, 0, 0, 90, 50]);
  assert.equal(end.busy, 21);
});

test('idle slots replace old data after a minute and short runs report immediately', () => {
  const meter = new RunMeter(0);
  meter.begin(0);
  meter.finish(200);
  assert.deepEqual(meter.sample(400, 0, 1, 200, true).bars, [50]);
  const later = meter.sample(61000, 0, 1, 200, true);
  assert.equal(later.first, 1);
  assert.deepEqual(later.bars, Array(60).fill(0));
});

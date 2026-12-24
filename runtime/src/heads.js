// Host-side readout of the heads: pointer selection from the heatmap and the step decode.
// Ports compute_global_first_pointer / compute_local_soft_argmax / StepExpert.decode of
// dexter_model.policy.

export const TaskStatus = { IN_PROGRESS: 0, COMPLETE: 1, IMPOSSIBLE: 2 };
export const StepGesture = { UP: 0, HOLD: 1, CLICK: 2, DOUBLE_CLICK: 3, RIGHT_CLICK: 4, SCROLL_UP: 5, SCROLL_DOWN: 6 };
const NOT_WHILE_LEFT_HELD = new Set([StepGesture.RIGHT_CLICK, StepGesture.SCROLL_UP, StepGesture.SCROLL_DOWN]);
const NEIGHBOURHOOD = 1.5;
const SECOND_PRESS_ROW = 2;

// heat: Float32Array(I); pos/size: Float32Array(2I); isCrop: Uint8Array(I)
export function globalFirstPointer(heat, pos, size, isCrop) {
  const I = heat.length;
  let best = -1;
  for (let i = 0; i < I; i++) if (!isCrop[i] && (best < 0 || heat[i] > heat[best])) best = i;
  const cx = pos[2 * best], cy = pos[2 * best + 1], sx = size[2 * best], sy = size[2 * best + 1];
  let lowX = Infinity, lowY = Infinity, highX = -Infinity, highY = -Infinity, anyNear = false;
  const nearby = new Uint8Array(I);
  for (let i = 0; i < I; i++) {
    if (!isCrop[i]) continue;
    lowX = Math.min(lowX, pos[2 * i] - size[2 * i] / 2); lowY = Math.min(lowY, pos[2 * i + 1] - size[2 * i + 1] / 2);
    highX = Math.max(highX, pos[2 * i] + size[2 * i] / 2); highY = Math.max(highY, pos[2 * i + 1] + size[2 * i + 1] / 2);
    if (Math.abs(pos[2 * i] - cx) <= NEIGHBOURHOOD * sx && Math.abs(pos[2 * i + 1] - cy) <= NEIGHBOURHOOD * sy) { nearby[i] = 1; anyNear = true; }
  }
  const covered = cx >= lowX && cx < highX && cy >= lowY && cy < highY;
  const mask = new Uint8Array(I);
  for (let i = 0; i < I; i++) mask[i] = covered && anyNear ? nearby[i] : (isCrop[i] ? 0 : 1);
  return { xy: localSoftArgmax(heat, pos, size, mask), usedFovea: covered && anyNear, best };
}

export function localSoftArgmax(heat, pos, size, mask) {
  let best = -1;
  for (let i = 0; i < heat.length; i++) if (mask[i] && (best < 0 || heat[i] > heat[best])) best = i;
  const cx = pos[2 * best], cy = pos[2 * best + 1], sx = size[2 * best], sy = size[2 * best + 1];
  let total = 0, x = 0, y = 0;
  const top = heat[best];
  for (let i = 0; i < heat.length; i++) {
    if (!mask[i]) continue;
    if (size[2 * i] !== sx || size[2 * i + 1] !== sy) continue;
    if (Math.abs(pos[2 * i] - cx) > NEIGHBOURHOOD * sx || Math.abs(pos[2 * i + 1] - cy) > NEIGHBOURHOOD * sy) continue;
    const wgt = Math.exp(heat[i] - top);
    total += wgt; x += wgt * pos[2 * i]; y += wgt * pos[2 * i + 1];
  }
  return [x / total, y / total];
}

export function softmax(logits) {
  const m = Math.max(...logits);
  const e = Array.from(logits, v => Math.exp(v - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map(v => v / s);
}

// Rows of [x, y, left, right, scroll] in raw action units for one step.
// leftHeld: the newest state has the left button down.
export function decodeStep(pointerXY, gestureLogits, leftHeld, nRows = 4) {
  let gesture = -1, bestLogit = -Infinity;
  gestureLogits.forEach((v, g) => {
    if (leftHeld && NOT_WHILE_LEFT_HELD.has(g)) return;
    if (v > bestLogit) { bestLogit = v; gesture = g; }
  });
  const x = Math.min(Math.max(pointerXY[0], 0), 1), y = Math.min(Math.max(pointerXY[1], 0), 1);
  const leftFree = NOT_WHILE_LEFT_HELD.has(gesture);
  const rows = [];
  for (let r = 0; r < nRows; r++) {
    const first = r === 0;
    let left = gesture === StepGesture.HOLD || (first && (gesture !== StepGesture.UP || leftHeld)) || (gesture === StepGesture.DOUBLE_CLICK && r === SECOND_PRESS_ROW);
    left = left && !leftFree;
    const right = gesture === StepGesture.RIGHT_CLICK && first;
    let scroll = 0;
    if (first && gesture === StepGesture.SCROLL_UP) scroll = 1;
    if (first && gesture === StepGesture.SCROLL_DOWN) scroll = -1;
    rows.push([x, y, left ? 1 : 0, right ? 1 : 0, scroll]);
  }
  return { gesture, rows };
}

export function crossedStatus(probabilities, completeThreshold = 0.9, impossibleThreshold = 0.9) {
  const complete = probabilities[TaskStatus.COMPLETE], impossible = probabilities[TaskStatus.IMPOSSIBLE];
  const c = complete >= completeThreshold, i = impossible >= impossibleThreshold;
  if (c && (!i || complete >= impossible)) return TaskStatus.COMPLETE;
  return i ? TaskStatus.IMPOSSIBLE : null;
}

// A second crop can refine a proposed click, but it cannot request another action.
export function needsClickCheck(read, leftHeld) {
  return !leftHeld && !read.usedFovea &&
    [StepGesture.CLICK, StepGesture.DOUBLE_CLICK, StepGesture.RIGHT_CLICK].includes(read.gesture);
}

// A caller that knows where the control is (box [x, y, width, height] in CSS px) moves a press that
// falls outside it to the nearest point inside. The outermost pixel counts as outside: the press is
// rounded to whole pixels and could miss. Moves and scrolls stay as the model made them.
export function aimPress(read, leftHeld, box, width, height) {
  const presses = leftHeld || [StepGesture.HOLD, StepGesture.CLICK, StepGesture.DOUBLE_CLICK, StepGesture.RIGHT_CLICK].includes(read.gesture);
  if (!presses) return { read, offsetPx: 0 };
  const nearest = (v, from, size) => { const pad = Math.min(size / 2, Math.max(2, size * 0.2)); return Math.min(Math.max(v, from + pad), from + size - pad); };
  const x = read.pointer[0] * width, y = read.pointer[1] * height;
  const inside = (v, from, size) => Math.abs(v - from - size / 2) <= Math.max(0, size / 2 - 1);
  if (inside(x, box[0], box[2]) && inside(y, box[1], box[3])) return { read, offsetPx: 0 };
  const to = [nearest(x, box[0], box[2]), nearest(y, box[1], box[3])], pointer = [to[0] / width, to[1] / height];
  return { read: { ...read, pointer, rows: read.rows.map(row => [...pointer, ...row.slice(2)]) }, offsetPx: Math.round(Math.hypot(to[0] - x, to[1] - y)) };
}

// A model that does not press at all: the click it owes, at the middle of the known control.
export function clickAt(read, box, width, height) {
  const pointer = [(box[0] + box[2] / 2) / width, (box[1] + box[3] / 2) / height];
  return { ...read, pointer, gesture: StepGesture.CLICK, done: null, rows: read.rows.map((_, r) => [...pointer, r === 0 ? 1 : 0, 0, 0]) };
}

export function confirmClick(first, zoom, width, height, crop) {
  const distance = Math.hypot((zoom.pointer[0] - first.pointer[0]) * width,
    (zoom.pointer[1] - first.pointer[1]) * height);
  if (zoom.usedFovea && zoom.gesture === first.gesture && zoom.done === first.done && distance <= crop / 4) {
    return zoom;
  }
  // Move to the first estimate and let the next live observation decide.
  return { ...first, gesture: StepGesture.UP, done: null, rows: first.rows.map(([x, y]) => [x, y, 0, 0, 0]) };
}

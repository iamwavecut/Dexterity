// Real-time play of Dexter steps (port of vla_client.session.StepPlayer, vla_client.screen
// MousePolicy/CursorExecutor, and the history window of dexter_model.episode.ObservationHistory).
// Frames tick at 30 Hz. Per frame: take finished steps, tick (play the planned row), observe (sample
// the cursor state, decide whether to request a step). A step's rows play from the frame it arrives;
// the next request is due 2 frames after its start (rows 4 - action offset 2).
// Known difference: the server re-places short clicks in the history (place_history_clicks, 50 ms
// hold); with one row per 33 ms frame and one-row presses that is the identity, so it is skipped.

export const PLAY = { buttonThreshold: 0.5, cursorDeadzone: 0.0, scrollThreshold: 0.5, scrollGain: 1.0 };
export const CONTROL_HZ = 30;
export const REQUEST_STRIDE = 4;
export const ACTION_OFFSET = 2;
export const HISTORY_ROWS = 60;
export const INPUT_FRAME_STRIDE_MS = 200;
const TIME_EPS_S = 1e-3;

export function normToScreen(x, y, width, height) {
  const px = Math.round(Math.min(Math.max(x, 0), 1) * width), py = Math.round(Math.min(Math.max(y, 0), 1) * height);
  return [Math.min(px, width - 1), Math.min(py, height - 1)];
}

function pressesTwice(rows) {
  for (const col of [2, 3]) {
    let presses = 0, before = false;
    for (const row of rows) { const down = row[col] >= 0.5; if (down && !before) presses++; before = down; }
    if (presses >= 2) return true;
  }
  return false;
}

class Step {
  constructor(start, rows, offset = ACTION_OFFSET) { this.start = start; this.rows = rows; this.offset = offset; }
  get end() { return this.start + this.rows.length; }
  get nextRequest() { return pressesTwice(this.rows) ? this.end : this.start + Math.max(1, this.rows.length - this.offset); }
}

export class MousePolicy {
  constructor(play = PLAY) { this.play = play; this.reset(); }
  reset() { this.leftDown = false; this.rightDown = false; this.scrollAccumulator = 0; this.unreportedScroll = 0; }
  read([, , left, right, scroll]) {
    const scrolls = Math.abs(scroll) >= this.play.scrollThreshold;
    return { left: left > this.play.buttonThreshold, right: right > this.play.buttonThreshold, scroll: scrolls ? scroll : 0 };
  }
  hasInput(intent) { const w = this.read(intent); return this.leftDown || this.rightDown || w.left || w.right || w.scroll !== 0; }
  decide(intent, width, height) {
    const w = this.read(intent);
    const released = (this.leftDown && !w.left) || (this.rightDown && !w.right);
    this.leftDown = w.left; this.rightDown = w.right;
    this.scrollAccumulator += w.scroll * this.play.scrollGain;
    const ticks = Math.trunc(this.scrollAccumulator);
    this.scrollAccumulator -= ticks;
    if (Math.abs(w.scroll) > Math.abs(this.unreportedScroll)) this.unreportedScroll = w.scroll;
    const [x, y] = normToScreen(intent[0], intent[1], width, height);
    return { command: { x, y, left: w.left, right: w.right, scrollTicks: ticks }, released };
  }
  takeScroll() { const s = this.unreportedScroll; this.unreportedScroll = 0; return s; }
}

export class StepPlayer {
  // output.apply(command) moves the pointer and changes buttons; position() is the current pointer
  // in pixels. endRule 'release' ends the play at the first button release, 'status' never here.
  // actionOffset: the next request is due this many rows before the end of a step (smooth motion in
  // the extension asks one row after the start: its model frames take longer than 1/30 s).
  constructor({ width, height, output, endRule = 'release', play = PLAY, actionOffset = ACTION_OFFSET }) {
    this.width = width; this.height = height; this.output = output; this.endRule = endRule; this.actionOffset = actionOffset;
    this.policy = new MousePolicy(play);
    this.deadzone = play.cursorDeadzone; this.held = null;
    this.steps = [];
    this.lastRequestFrame = null; this.requestBefore = null; this.awaitingStep = false; this.requestAfter = 0;
    this.lastObservedFrame = -1; this.lastTickedFrame = -1;
    this.released = false; this.inputSent = false; this.commanded = null;
  }

  takeStep(rows, frame) {
    const start = Math.max(frame, ...this.steps.map(s => s.end));
    const step = new Step(start, rows, this.actionOffset);
    this.steps = this.steps.filter(s => s.end > frame).concat(step);
    this.awaitingStep = false;
    this.requestAfter = step.nextRequest;
    return step;
  }

  tick(frame) {
    if (frame <= this.lastTickedFrame) throw new Error(`frame ${frame} is not after ${this.lastTickedFrame}`);
    const from = this.lastTickedFrame + 1;
    this.lastTickedFrame = frame;
    for (let missed = from; missed < frame; missed++) {
      const intent = this.plan(missed);
      if (intent && this.policy.hasInput(intent)) this.execute(intent);
      if (this.released) return;
    }
    const intent = this.plan(frame);
    if (intent) this.execute(intent);
  }

  plan(frame) {
    const step = this.steps.find(s => s.start <= frame && frame < s.end);
    if (!step) return null;
    const [x, y, left, right, scroll] = step.rows[frame - step.start];
    let xy = [x, y];
    if (this.deadzone && this.held && (xy[0] - this.held[0]) ** 2 + (xy[1] - this.held[1]) ** 2 < this.deadzone ** 2) xy = this.held;
    this.held = xy;
    return [xy[0], xy[1], left, right, scroll];
  }

  execute(intent) {
    const { command, released } = this.policy.decide(intent, this.width, this.height);
    if (released) {
      if (!this.commanded) throw new Error('a release needs a press posted before it');
      command.x = this.commanded[0]; command.y = this.commanded[1];
      this.released = this.endRule === 'release';
    }
    this.output.apply(command);
    this.commanded = [command.x, command.y];
    this.inputSent ||= command.left || command.right || command.scrollTicks !== 0;
  }

  // The commands that frames from..to-1 will give, from the current state (the frames between the
  // last ticked one and `from` play first; missed frames count as played). Nothing changes here: the
  // extension plans the path of its cursor ahead with them.
  preview(from, to) {
    const policy = Object.assign(new MousePolicy(this.policy.play), this.policy);
    let commanded = this.commanded;
    const out = [];
    for (let f = this.lastTickedFrame + 1; f < to; f++) {
      const step = this.steps.find(s => s.start <= f && f < s.end);
      if (!step) continue;
      const before = [policy.leftDown, policy.rightDown];
      const { command, released } = policy.decide(step.rows[f - step.start], this.width, this.height);
      if (released && commanded) { command.x = commanded[0]; command.y = commanded[1]; }
      commanded = [command.x, command.y];
      const press = (command.left && !before[0]) || (command.right && !before[1]);
      if (f >= from) out.push({ frame: f, ...command, press, release: released });
    }
    return out;
  }

  observe(frame) {
    if (frame <= this.lastObservedFrame) throw new Error(`frame ${frame} is not after ${this.lastObservedFrame}`);
    this.lastObservedFrame = frame;
    const request = this.lastRequestFrame === null || (!this.awaitingStep && frame >= this.requestAfter && frame - this.lastRequestFrame >= REQUEST_STRIDE);
    if (request) { this.requestBefore = this.lastRequestFrame; this.lastRequestFrame = frame; this.awaitingStep = true; }
    const [px, py] = this.output.position();
    const state = [Math.min(Math.max(px / this.width, 0), 1), Math.min(Math.max(py / this.height, 0), 1), +this.policy.leftDown, +this.policy.rightDown, this.policy.takeScroll()];
    return { state, request };
  }

  requestDropped() { this.lastRequestFrame = this.requestBefore; this.awaitingStep = false; }

  // The next instruction on the same stream: the steps of the last one are dropped and a request
  // goes out at the next observation; the buttons and the frame clock stay.
  next(endRule = this.endRule) {
    this.endRule = endRule; this.steps = []; this.released = false;
    this.lastRequestFrame = null; this.requestBefore = null; this.awaitingStep = false; this.requestAfter = 0;
  }
}

// Observation history: states, times, frame ids, and a frame handle per observation.
export class History {
  constructor() { this.states = []; this.times = []; this.frameIds = []; this.frames = []; }
  get length() { return this.states.length; }

  append(state, frameId, t, frame) {
    const newest = this.states[this.states.length - 1];
    // a held button at the same position replaces the newest row (is_still_hold)
    if (newest && [2, 3].some(d => newest[d] !== 0 && state[d] !== 0) && newest[0] === state[0] && newest[1] === state[1]) {
      this.states.pop(); this.times.pop(); this.frameIds.pop(); this.frames.pop();
    }
    this.states.push(state); this.times.push(t); this.frameIds.push(frameId); this.frames.push(frame);
  }

  // The newest 60 rows (the oldest row repeats while the history is shorter) and the two input
  // frames: the newest, and the last one at least 200 ms older (else the newest).
  window() {
    const end = this.states.length - 1;
    const rows = Array.from({ length: HISTORY_ROWS }, (_, h) => Math.min(Math.max(end - (HISTORY_ROWS - 1 - h), 0), end));
    const times = rows.map(r => this.times[r]);
    const newest = HISTORY_ROWS - 1;
    const cutoff = times[newest] - INPUT_FRAME_STRIDE_MS / 1000 + TIME_EPS_S;
    let earlier = -1;
    for (let i = 0; i < times.length; i++) if (times[i] <= cutoff) earlier = i;
    if (earlier < 0) earlier = newest;
    return {
      states: rows.map(r => this.states[r].slice()), times, frameId: this.frameIds[end],
      earlierFrame: this.frames[rows[earlier]], newestFrame: this.frames[rows[newest]],
    };
  }
}

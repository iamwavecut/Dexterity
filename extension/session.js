// Shared by the Chromium offscreen document and the Firefox sidebar: the model (WebGPU), frame capture, and the 30 Hz play loop.
// Frames: raw tab capture video (MediaStreamTrackProcessor) or CDP screencast images from the worker,
// or Firefox tab snapshots, composed on the GPU at the viewport size in CSS pixels into a ring of textures.
// Steps: StepBuilder (host inputs) + GpuPixels (patches on the GPU) + the WGSL model; the
// StepPlayer turns the rows into mouse commands for the Chromium worker or the Firefox content script.
//
// Model frames are composed from the captured page: the edge tint of a locked tab is removed and
// the standard arrow is drawn where the pointer was when the frame was painted (the Dexter client
// records the system cursor the same way). In 'arrow' mode the page itself shows that arrow. The
// Dexterity mouse ('dexter') has its nose tip at the pointer and is larger than the arrow, so the
// model sees it beside the arrow. While it runs between pointer positions it is not where the
// pointer is, so a frame painted then is "dirty": a request whose newest frame is dirty waits for
// the first clean frame (at most DEFER_MAX_MS), and a dirty earlier frame is replaced by the clean
// one before it. Its whiskers (a press, a release) stay at the pointer and do not make a frame dirty.
//
// Smooth motion (motion 'smooth', the Dexterity mouse): while the mouse travels, the model's clock
// runs slower than the wall clock. A frame of a step whose rows travel MOVE_PX or more (1/30 s in
// the model's history times) takes `tick` ms, so its 4 rows take 4 ticks, and the next step, asked
// for one row after the start (action offset 3), is ready before they end when a step takes less
// than 3 ticks: the tick follows the step time ((median + TICK_MARGIN_MS) / 2.5). Other frames (the
// mouse waits, or clicks where it is) take 1/30 s, as in real time: the model sees the pointer rest
// for as many frames as a person would, and clicks. The mouse glides through the rows, at row f at
// boundary(f) + ARRIVE * tick, when that row's command goes to the page: a click lands when the
// mouse arrives. At the first row of a travelling step it waits until the next frame (a beat), so
// the request of the next step gets a frame with the mouse still at the pointer.

import { RunMeter } from './performance.js';
import { scriptLine } from './lines.js';
import { needsClickCheck, confirmClick, aimPress, clickAt, StepGesture, TaskStatus } from './runtime/heads.js';
import { PROFILES } from './runtime/preprocess.js';
import { GpuPixels } from './runtime/pixels.js';
import { readStep } from './runtime/step.js';
import { StepPlayer, History, CONTROL_HZ, ACTION_OFFSET, REQUEST_STRIDE, normToScreen } from './runtime/player.js';

const RING = 12;
const ARROW = [[0, 0], [0, 17], [4, 13], [7, 20], [9, 19], [6, 12], [12, 12]];
// Ease of the Dexterity mouse for a move of `px` pixels (ms); the overlay lands by then. After the
// landing it takes SETTLE_MS to shrink back to its size at rest.
const easeMs = px => (px < 2 ? 0 : Math.round(Math.min(Math.max(30 + 0.06 * px, 40), 90)));
const SETTLE_MS = 80;
// A press shows the mouse's whiskers for POP_MS; a release makes them fly apart for BURST_MS.
const POP_MS = 100, BURST_MS = 600;
// A frame shows the overlay at rest when it was painted this long after the landing (one rAF and
// one swap at 60 Hz).
const LAND_MS = 35;
const DEFER_MAX_MS = 150;
const FAST_TICK_MS = 150;
const STALL_STEPS = 3, STALL_PX = 12;
const OWED_STEPS = 6; // with a known target: after so many idle steps the extension clicks it
const TICK_MS = [160, 400], TICK_START_MS = 220, TICK_MARGIN_MS = 40, ARRIVE = 0.4, MOVE_PX = 8;
const FRAME_MS = 1000 / CONTROL_HZ;
const GLIDE_PIN_MS = 30; // mouse.js: still this long after the gliding mouse stops
// Lines that the extension runs itself (lines.js). "Drag from (x1, y1) to (x2, y2)" (CSS px of the
// view): the planner of the Dexter-1 release ran such lines itself, not the model (its episodes mark
// those moves as reconstructed), and so does the extension: hover, press, PIXEL_STEP_PX per row,
// release. Typing, keys and scrolling at the pointer go to the service worker, which sends the events.
const PIXEL_STEP_PX = 40;
const DONE_AS = { type: 'typed', press: 'key pressed', scroll: 'scrolled', wait: 'waited', dance: 'danced' };
// A Wait line of POSE_MIN_MS or more and a Dance line: the Dexterity mouse stands up at the pointer and
// poses (mascot.js) until POSE_BACK_MS before the line ends, then turns back into the cursor in
// POSE_TURN_MS. The frames painted meanwhile are dirty, so the model of the next line sees the cursor.
const POSE_MIN_MS = 1500, POSE_BACK_MS = 500, POSE_TURN_MS = 220;
const RESIZE_HOLD_MS = 400; // the panel slides out for some frames
export const RESIZED = 'the view changed its size'; // the end of a line that its caller gives again
const median = a => (a.length ? a.slice().sort((x, y) => x - y)[a.length >> 1] : null);

// Composition of a model frame on the GPU, from the newest captured frame into a ring texture:
// copy, remove the edge tint ((frame - colour * (1 - keep)) / keep, keep = product of (1 - alpha) of
// the four strips), draw the standard arrow at the pointer (a sprite drawn once by Canvas 2D, at
// integer offsets, so it equals drawing the arrow into the frame).
const COMPOSE_WGSL = /* wgsl */ `
struct U { size: vec2f, view: vec2f, cursor: vec2f, flags: vec2f, color: vec4f }
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> u: U;
@group(0) @binding(3) var arrow: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> alpha: array<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}
fn edge(d: f32) -> f32 {
  let i = i32(d);
  if (i >= 0 && i < i32(arrayLength(&alpha))) { return 1.0 - alpha[i]; }
  return 1.0;
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  var c = textureSampleLevel(src, samp, pos.xy / u.size, 0.0).rgb;
  let x = floor(pos.x); let y = floor(pos.y);
  if (u.flags.x > 0.5 && x < u.view.x && y < u.view.y) {
    let keep = edge(x) * edge(u.view.x - 1.0 - x) * edge(y) * edge(u.view.y - 1.0 - y);
    if (keep < 1.0) { c = (c - u.color.rgb * (1.0 - keep)) / keep; }
  }
  if (u.flags.y > 0.5) {
    let s = vec2i(i32(x - u.cursor.x) + 2, i32(y - u.cursor.y) + 2);
    let d = vec2i(textureDimensions(arrow));
    if (all(s >= vec2i(0)) && all(s < d)) { let a = textureLoad(arrow, s, 0); c = a.rgb + c * (1.0 - a.a); }
  }
  return vec4f(clamp(c, vec3f(0.0), vec3f(1.0)), 1.0);
}`;

class FrameSource {
  // composite: draw the standard arrow into the frames. tint: { color, stops } to remove.
  constructor(gpu, width, height, { composite, tint }) {
    this.gpu = gpu; this.width = width; this.height = height; this.composite = composite; this.tint = tint;
    this.latest = null; this.latestPaint = 0; this.count = 0; this.closed = false;
    this.latency = []; this.onFrame = null;
    this.view = null; // layout viewport [w, h] that the tint covers, from the overlay
    this.stream = null; this.odd = null; // the size of a frame that does not cover the view
    const device = gpu.device;
    // alpha of the tint at the pixel centre d + 0.5 from the edge (CSS gradients interpolate linearly)
    const stops = tint?.stops ?? [[0, 0], [1, 0]], W = stops[stops.length - 1][0];
    const alpha = Float32Array.from({ length: W }, (_, d) => {
      const x = d + 0.5;
      for (let i = 1; i < stops.length; i++) if (x <= stops[i][0]) return stops[i - 1][1] + (stops[i][1] - stops[i - 1][1]) * (x - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]);
      return 0;
    });
    this.alpha = device.createBuffer({ size: Math.max(16, alpha.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.alpha, 0, alpha);
    this.uniform = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    // the arrow as Canvas 2D draws it at an integer position, premultiplied, 2 px of margin; a
    // canvas on the CPU (software raster, the anti-aliasing the arrow had in the earlier runs)
    const sprite = new OffscreenCanvas(16, 24), ctx = sprite.getContext('2d', { willReadFrequently: true });
    ctx.beginPath();
    ARROW.forEach(([dx, dy], i) => (i ? ctx.lineTo(2 + dx, 2 + dy) : ctx.moveTo(2 + dx, 2 + dy)));
    ctx.closePath(); ctx.fillStyle = '#000'; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke();
    this.arrow = device.createTexture({ size: [16, 24], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    device.queue.copyExternalImageToTexture({ source: sprite }, { texture: this.arrow, premultipliedAlpha: true }, [16, 24]);
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.pipeline = device.createRenderPipeline({
      layout: 'auto', label: 'compose',
      vertex: { module: device.createShaderModule({ code: COMPOSE_WGSL }), entryPoint: 'vs' },
      fragment: { module: device.createShaderModule({ code: COMPOSE_WGSL }), entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });
    this.src = null; this.bind = null;
  }
  // Tab video: raw frames, no encoding. Their timestamps (us) count on the monotonic clock that
  // performance.now() counts on from another origin; the offset is taken from the fastest frame
  // so far (capture to arrival takes a few ms at the least).
  async startTab(streamId, log) {
    const stream = this.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
      chromeMediaSource: 'tab', chromeMediaSourceId: streamId,
      maxWidth: this.width, maxHeight: this.height, minWidth: this.width, minHeight: this.height, maxFrameRate: 60 } } });
    if (this.closed) { this.stop(); return; }
    const track = stream.getVideoTracks()[0];
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    let offset = -Infinity;
    (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (this.closed || this.stream !== stream || !this.fits(value.displayWidth, value.displayHeight)) { value.close(); continue; }
        const arrived = performance.now();
        offset = Math.max(offset, value.timestamp / 1000 - arrived);
        const paint = performance.timeOrigin + value.timestamp / 1000 - offset;
        this.latest?.close?.(); this.latest = value; this.count++;
        this.latestPaint = paint;
        this.onFrame?.();
      }
    })().catch(e => log(`capture stopped: ${e.message || e}`));
  }
  stop() { this.stream?.getTracks().forEach(t => t.stop()); this.stream = null; }
  // The view has another size: what was captured for the old one goes.
  resize(width, height) {
    this.stop();
    this.width = width; this.height = height;
    this.latest?.close?.(); this.latest = null; this.latestPaint = 0; this.odd = null;
  }
  // A frame with another aspect ratio covers another area; stretching it would shift every click. The
  // tab video keeps its size: it shows a view that grew with bars around it (Session.resized).
  fits(width, height) {
    const fit = Math.abs(width / height - this.width / this.height) <= 0.02 * (this.width / this.height);
    this.odd = fit ? null : [width, height];
    return fit;
  }
  // Screencast images. time: the screencast's swap time (s since the epoch).
  async pushImage(base64, mime = 'image/jpeg', time = 0) {
    let bytes;
    if (Uint8Array.fromBase64) bytes = Uint8Array.fromBase64(base64);
    else {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    }
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
    this.pushBitmap(bitmap, time);
  }
  pushBitmap(bitmap, time) {
    const now = Date.now(), paint = time ? time * 1000 : now - 20;
    if (this.closed || paint < this.latestPaint || !this.fits(bitmap.width, bitmap.height)) { bitmap.close(); return; }
    this.latest?.close?.(); this.latest = bitmap; this.count++;
    this.latestPaint = paint;
    if (time) { this.latency.push(now - paint); if (this.latency.length > 900) this.latency.shift(); }
    this.onFrame?.();
  }
  // A captured frame into `src`. Some systems (Linux without a GPU driver for video) cannot copy a video
  // frame to WebGPU: from then on its pixels go through a canvas on the CPU.
  upload(frame, w, h) {
    const { queue } = this.gpu.device;
    if (!this.canvas) {
      try { queue.copyExternalImageToTexture({ source: frame }, { texture: this.src }, [w, h]); return; } catch (e) { console.log(`frames go through a canvas: ${e.message}`); }
    }
    if (this.canvas?.canvas.width !== w || this.canvas.canvas.height !== h) this.canvas = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
    this.canvas.drawImage(frame, 0, 0, w, h);
    queue.writeTexture({ texture: this.src }, this.canvas.getImageData(0, 0, w, h).data, { bytesPerRow: 4 * w }, [w, h]);
  }
  // Compose the newest frame into `texture` (width x height): the tint removed, the arrow at `cursor`.
  render(cursor, texture) {
    const f = this.latest;
    if (!f) return false;
    const device = this.gpu.device;
    const fw = f.displayWidth ?? f.width, fh = f.displayHeight ?? f.height;
    if (!this.src || this.src.width !== fw || this.src.height !== fh) {
      this.src?.destroy();
      this.src = device.createTexture({ size: [fw, fh], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      this.bind = device.createBindGroup({ layout: this.pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: this.src.createView() }, { binding: 1, resource: this.sampler }, { binding: 2, resource: { buffer: this.uniform } },
        { binding: 3, resource: this.arrow.createView() }, { binding: 4, resource: { buffer: this.alpha } }] });
    }
    this.upload(f, fw, fh);
    const untint = !!(this.tint && this.view), arrow = !!(this.composite && cursor);
    const [vw, vh] = untint ? [Math.min(this.view[0], this.width), Math.min(this.view[1], this.height)] : [0, 0];
    const c = this.tint?.color ?? [0, 0, 0];
    device.queue.writeBuffer(this.uniform, 0, new Float32Array([this.width, this.height, vw, vh, cursor?.[0] ?? 0, cursor?.[1] ?? 0, untint ? 1 : 0, arrow ? 1 : 0, c[0] / 255, c[1] / 255, c[2] / 255, 0]));
    const enc = device.createCommandEncoder({ label: 'compose' });
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    pass.setPipeline(this.pipeline); pass.setBindGroup(0, this.bind); pass.draw(3); pass.end();
    device.queue.submit([enc.finish()]);
    return true;
  }
  close() {
    this.closed = true;
    this.stop();
    this.latest?.close?.(); this.latest = null;
    this.src?.destroy(); this.src = null;
    this.arrow.destroy(); this.uniform.destroy(); this.alpha.destroy();
  }
}

// debugFrames: a ring texture as a PNG data URL (the copy is queued at once, the read waits).
function readTexture(gpu, texture, width, height) {
  const device = gpu.device, bytesPerRow = Math.ceil(width * 4 / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
  device.queue.submit([enc.finish()]);
  return (async () => {
    await buffer.mapAsync(GPUMapMode.READ);
    const rows = new Uint8Array(buffer.getMappedRange()), px = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) px.set(rows.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    buffer.destroy();
    const c = new OffscreenCanvas(width, height);
    c.getContext('2d').putImageData(new ImageData(px, width, height), 0, 0);
    const blob = await c.convertToBlob({ type: 'image/png' });
    return new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
  })();
}

export class Session {
  constructor(opts, eng, send) {
    this.post = send;
    this.toPanel = (type, data) => send({ to: 'panel', type, ...data });
    this.log = text => { console.log(text); this.toPanel('log', { text }); };
    this.opts = opts; this.eng = eng;
    const { width, height } = opts;
    this.width = width; this.height = height;
    this.pointer = opts.start.slice();
    this.moves = []; // pointer and button changes: { t (epoch ms), xy, clearAt (frames painted from then show the overlay at rest) }
    this.held = { left: false, right: false };
    this.views = opts.view ? [opts.view] : []; // tint geometry from the overlay: { at, w, h }
    // A run of explicit commands needs no model, capture or GPU.
    this.ring = [];
    if (eng) {
      const { gpu } = eng;
      this.source = new FrameSource(gpu, width, height, { composite: opts.cursor !== 'arrow', tint: opts.tint });
      this.source.onFrame = () => this.onFrame();
      this.makeRing();
    }
    this.next = null; // another size of the view: { width, height, at (performance ms) }
    this.renewing = false; // the capture starts anew for it
    this.turn = 0; // counts the starts of lines: a step belongs to the one that asked for it
    this.slot = 0; this.seq = 0;
    this.history = new History();
    // instructions: [{ text, endRule }], one after another on the same stream (as the Dexter client
    // takes the next prompt from its planner); each ends at its first button release ('release')
    // or when the model reports done ('status')
    // open: no lines yet. perform() gives them one by one, and the session rests between them.
    this.open = !!opts.open;
    this.instructions = this.open ? [] : opts.instructions?.length ? opts.instructions : [{ text: opts.instruction, endRule: opts.endRule }];
    this.index = this.open ? -1 : 0;
    this.resting = this.open;
    this.job = null; // open: the line being performed { resolve, press }
    this.smooth = opts.motion === 'smooth' && opts.cursor === 'dexter';
    this.idleSteps = 0;
    this.owedSteps = 0;
    this.fast = opts.inference === 'fast';
    this.tick = this.smooth ? (this.fast ? FAST_TICK_MS : (eng?.tickMs || TICK_START_MS)) : FRAME_MS; // smooth: a frame of a travelling step
    this.clock = []; // [{ frame, at (performance ms), tick }]: from `frame` on, frames start every `tick` ms
    this.planned = new Map(); // smooth: frame -> the waypoint sent to the overlay { x, y, at (epoch ms), hold, stop }
    this.rests = [{ from: -Infinity, to: Infinity }]; // smooth: when the mouse is still at the pointer (epoch ms)
    this.timers = new Set(); // smooth: commands that wait for the mouse
    this.closing = null; // smooth: the reason to end once the last commands went out
    this.lastFrame = -1; this.ticking = -1;
    this.player = new StepPlayer({ width, height, endRule: this.current?.endRule, actionOffset: this.smooth ? 3 : ACTION_OFFSET, output: {
      apply: command => (this.smooth ? this.applySmooth(command) : this.apply(command)),
      position: () => this.pointer,
    } });
    this.waiting = null; // a request whose newest frame is dirty
    this.stats = { deferMs: [], dirtyNewest: 0, dirtyEarlier: 0 };
    this.results = [];
    this.stepTimes = [];
    this.steps = 0;
    this.running = false;
    this.ending = null; this.endingFrame = null;
  }

  makeRing() {
    const usage = GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    for (const t of this.ring) t.destroy();
    this.ring = Array.from({ length: RING }, (_, i) => this.eng.gpu.device.createTexture({ size: [this.width, this.height], format: 'rgba8unorm', usage, label: `ring${i}` }));
    this.slot = 0;
  }

  apply(command) {
    const [px, py] = this.pointer, t = Date.now(), dexter = this.opts.cursor === 'dexter';
    if (command.x !== px || command.y !== py) {
      const ease = dexter ? easeMs(Math.hypot(command.x - px, command.y - py)) : 0;
      command.until = t + ease;
      command.rest = command.until + (ease ? SETTLE_MS : 0);
      this.moves.push({ t, xy: [command.x, command.y], clearAt: command.rest + LAND_MS });
      this.pointer = [command.x, command.y];
    }
    const left = !!command.left, right = !!command.right, h = this.held;
    if (this.job && ((left && !h.left) || (right && !h.right))) this.job.press = [command.x, command.y];
    if (dexter && ((left && !h.left) || (right && !h.right))) command.popUntil = t + POP_MS;
    if (dexter && ((!left && h.left) || (!right && h.right))) command.burstUntil = t + BURST_MS;
    this.held = { left, right };
    while (this.moves.length > 64) this.moves.shift();
    this.post({ to: 'background', type: 'mouse', command });
  }

  // Smooth motion: the command of the row being played goes to the page when the mouse arrives there
  // (its waypoint from route(), or a new one when the rows played otherwise than planned).
  applySmooth(command) {
    const f = this.ticking, h = this.held;
    const press = (command.left && !h.left) || (command.right && !h.right), release = (!command.left && h.left) || (!command.right && h.right);
    let p = this.planned.get(f);
    if (!p || p.x !== command.x || p.y !== command.y || p.stop !== (press || release)) {
      p = { x: command.x, y: command.y, at: p?.at ?? this.arrival(f), hold: p?.hold ?? 0, stop: press || release };
      this.planned.set(f, p);
      this.post({ to: 'background', type: 'path', path: [p] });
    }
    const at = p.at;
    if (command.x !== this.pointer[0] || command.y !== this.pointer[1]) {
      this.moves.push({ t: at, xy: [command.x, command.y], clearAt: at });
      this.pointer = [command.x, command.y];
    }
    if (this.job && press) this.job.press = [command.x, command.y];
    if (press) command.popUntil = at + POP_MS;
    if (release) command.burstUntil = at + BURST_MS;
    this.held = { left: !!command.left, right: !!command.right };
    while (this.moves.length > 64) this.moves.shift();
    command.glide = true;
    const id = setTimeout(() => {
      this.timers.delete(id);
      if (!this.running) return;
      this.post({ to: 'background', type: 'mouse', command });
      if (this.closing && !this.timers.size) {
        const reason = this.closing;
        this.closing = null;
        this.advance(reason);
      }
    }, Math.max(0, at - Date.now()));
    this.timers.add(id);
  }

  // Frame clock: the time (performance ms) when frame f starts, and when the mouse is at row f
  // (epoch ms, as the overlay counts).
  boundary(f) {
    let c = this.clock[0];
    for (const k of this.clock) if (k.frame <= f) c = k;
    return c.at + (f - c.frame) * c.tick;
  }
  arrival(f) {
    const b = this.boundary(f);
    return Math.round(b + ARRIVE * (this.boundary(f + 1) - b) + Date.now() - performance.now());
  }
  startOf(f) { return Math.round(this.boundary(f) + Date.now() - performance.now()); }

  // Smooth motion: the frame clock of a new step (slow when it travels), its waypoints for the
  // overlay (a beat at the first row), and the times when the mouse is still at the pointer.
  route(step) {
    const cmds = this.player.preview(step.start, step.end);
    let prev = this.planned.get(step.start - 1) ?? { x: this.pointer[0], y: this.pointer[1] }, travel = 0;
    for (const c of cmds) { travel += Math.hypot(c.x - prev.x, c.y - prev.y); prev = c; }
    const moving = travel >= MOVE_PX;
    this.adapt();
    this.setTick(step.start, moving ? this.tick : FRAME_MS);
    this.setTick(step.end, FRAME_MS);
    const now = Date.now();
    // the mouse leaves its last rest when the overlay hears of a route that travels
    if (moving) for (const r of this.rests) if (r.to === Infinity) r.to = Math.max(r.from, r.hold ?? 0, now);
    const points = cmds.map(c => {
      const at = this.arrival(c.frame), beat = c.frame === step.start;
      const p = { x: c.x, y: c.y, at, hold: beat ? Math.max(0, this.startOf(c.frame + 1) - at) : 0, stop: c.press || c.release };
      if (beat && moving) this.rests.push({ from: at + GLIDE_PIN_MS + LAND_MS, to: at + p.hold });
      this.planned.set(c.frame, p);
      return p;
    });
    const end = points.at(-1);
    if (end && moving) this.rests.push({ from: end.at + GLIDE_PIN_MS + LAND_MS, to: Infinity, hold: end.at + end.hold });
    while (this.rests.length > 24) this.rests.shift();
    for (const f of this.planned.keys()) if (f < this.lastFrame - 8) this.planned.delete(f);
    if (points.length) this.post({ to: 'background', type: 'path', path: points });
    // tests: the route with its button changes, for a replay (docs/site.js)
    if (this.opts.debugFrames) this.toPanel('route', { start: step.start, moving, tick: Math.round(this.tick), line: this.index, sent: now, points: points.map((p, i) => ({ ...p, press: cmds[i].press, release: cmds[i].release })) });
  }

  // Smooth motion: the tick of a travelling step follows the step time (the first step also builds
  // the pipelines, so it does not count).
  adapt() {
    const recent = this.stepTimes.slice(1).slice(-8);
    if (!recent.length) return;
    const want = Math.round(Math.min(Math.max((median(recent) + TICK_MARGIN_MS) / 2.5, this.fast ? FAST_TICK_MS : TICK_MS[0]), TICK_MS[1]));
    if (Math.abs(want - this.tick) >= 8) this.tick = want;
  }
  // From `frame` on (a frame not played yet), frames take `tick` ms.
  setTick(frame, tick) {
    const at = this.boundary(frame);
    this.clock = this.clock.filter(c => c.frame < frame);
    this.clock.push({ frame, at, tick });
    while (this.clock.length > 16) this.clock.shift();
  }

  // The pointer when a frame was painted (the arrow goes there).
  pointerAt(paint) {
    for (let i = this.moves.length - 1; i >= 0; i--) if (this.moves[i].t <= paint) return this.moves[i].xy;
    return this.opts.start;
  }

  // Whether a frame painted at `paint` holds nothing of the overlay after composition.
  cleanAt(paint) {
    if (this.opts.tint) {
      const v = this.viewAt(paint);
      if (!v || paint < v.at + LAND_MS) return false;
    }
    if (this.opts.cursor !== 'dexter') return true;
    if (this.smooth && !this.rests.some(r => r.from <= paint && paint <= r.to)) return false;
    return !this.moves.some(m => m.t <= paint && paint < m.clearAt);
  }
  viewAt(paint) {
    for (let i = this.views.length - 1; i >= 0; i--) if (this.views[i].at <= paint) return this.views[i];
    return null;
  }
  setView({ w, h, at }) {
    this.views.push({ w, h, at });
    if (this.views.length > 16) this.views.shift();
    this.log(`tint covers ${w}x${h}`);
  }

  // The frames of the view. A tab video that does not start (another app holds it, a slow driver) gives
  // way to the screencast of the debugger.
  async startCapture() {
    if (this.opts.capture !== 'tab') return this.firstFrame();
    try {
      await this.source.startTab(this.opts.streamId, this.log);
      return await this.firstFrame();
    } catch (e) {
      if (this.endedReason) return;
      this.log(`tab video failed (${e.message || e}); using the CDP screencast`);
    }
    this.source.resize(this.width, this.height);
    await this.recapture({ capture: 'cdp' });
    if (!this.endedReason) await this.firstFrame();
  }
  async recapture(how) {
    const answer = await this.post({ to: 'background', type: 'recapture', width: this.width, height: this.height, ...how });
    if (this.endedReason) return;
    if (!answer?.ok) throw new Error(answer?.error || 'no new capture');
    Object.assign(this.opts, answer.value);
  }
  async firstFrame() {
    const t0 = performance.now();
    while (!this.source.latest) {
      if (this.endedReason || this.next) return; // the next line starts a capture for the new size
      if (performance.now() - t0 > 5000) throw new Error(this.source.odd ? `captured frames are ${this.source.odd.join('x')}, the viewport is ${this.width}x${this.height}: the capture does not cover the viewport` : 'no frame from the capture within 5 s');
      await new Promise(r => setTimeout(r, 20));
    }
    const f = this.source.latest;
    this.log(`first frame ${f.displayWidth ?? f.width}x${f.displayHeight ?? f.height}, viewport ${this.width}x${this.height}`);
  }

  // The view of the tab has another size: the side panel closed or opened, the window, the zoom. The
  // capture belongs to the old one, and a click would go to a wrong place. The line that runs starts
  // again on a new capture; in an open session its caller measures the control anew. A line without the
  // model does not see the view, and a press that has begun must not come twice: there only the next line
  // starts that way.
  resized(width, height) {
    if (this.endedReason) return;
    this.next = width === this.width && height === this.height && !this.renewing ? null : { width, height, at: performance.now() };
    if (!this.next || !this.running || this.renewing || this.resting || this.closing || this.scripted || this.held.left || this.held.right) return;
    this.log(`the view is ${width}x${height} now`);
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    this.halt(Date.now());
    if (this.open) this.rest(RESIZED); else { this.letGo(); this.begin(); }
  }
  async renew() {
    this.renewing = true;
    const turn = this.turn, over = () => !this.running || turn !== this.turn;
    while (this.next) {
      // the size holds for a moment, and the step that runs is over: it reads the old textures
      while (performance.now() - this.next.at < RESIZE_HOLD_MS || this.inflight) { await new Promise(r => setTimeout(r, 30)); if (over()) return; }
      const { width, height } = this.next;
      this.next = null;
      this.width = this.player.width = width; this.height = this.player.height = height;
      const [x, y] = [Math.min(this.pointer[0], width - 1), Math.min(this.pointer[1], height - 1)];
      if (x !== this.pointer[0] || y !== this.pointer[1]) { // the pointer was where the view ends now
        const now = Date.now();
        this.moves.push({ t: now, xy: [x, y], clearAt: now + LAND_MS });
        this.pointer = [x, y];
        this.post({ to: 'background', type: 'mouse', command: { x, y, left: false, right: false, scrollTicks: 0, until: now, rest: now } });
      }
      if (!this.source) continue;
      this.source.resize(width, height);
      this.makeRing();
      if (this.opts.capture !== 'snapshot') await this.recapture();
      if (over()) return;
      await this.startCapture();
      if (over()) return;
    }
    this.renewing = false;
    this.player.next(); // it asked for steps meanwhile
    this.since = performance.now();
    this.script();
  }

  async start() {
    if (this.source) await this.startCapture();
    if (this.endedReason) return;
    this.running = true;
    this.clock0 = this.since = performance.now();
    this.meter = new RunMeter(this.clock0);
    if (this.eng) this.eng.sample = null;
    this.toPanel('performance', { sample: null });
    this.clock = [{ frame: 0, at: this.clock0, tick: FRAME_MS }]; // the mouse waits for the first step
    if (!this.open) this.begin();
    this.loop().catch(e => this.end(`failed: ${e.message || e}`));
  }

  report(now, final) {
    const sample = this.meter.sample(now, this.source?.count ?? 0, this.steps, median(this.stepTimes), final);
    if (this.eng) this.eng.sample = sample;
    this.toPanel('performance', { sample });
  }

  async loop() {
    let last = -1;
    while (this.running) {
      const now = performance.now();
      if (now >= this.meter.next) this.report(now, false);
      if (!this.closing && now >= this.boundary(last + 1)) {
        let frame = last + 1;
        while (this.boundary(frame + 1) <= now) frame++;
        this.playFrame(frame); last = frame;
      }
      let next = this.closing ? now + 20 : this.boundary(last + 1);
      // A slow motion tick can last longer than the capture deadline.
      // Wake for that deadline without advancing the model clock.
      if (this.waiting && !this.closing && this.running) {
        const deadline = this.waiting.since + DEFER_MAX_MS;
        if (performance.now() >= deadline) {
          const job = this.waiting; this.waiting = null;
          this.stats.dirtyNewest++; this.launch(job);
        } else next = Math.min(next, deadline);
      }
      await new Promise(r => setTimeout(r, Math.max(0, next - performance.now())));
    }
  }

  playFrame(frame) {
    this.meter.ticks++;
    this.lastFrame = frame;
    // smooth motion: the history counts model frames (1/30 s each), as the model was trained
    const t = this.smooth ? frame / CONTROL_HZ : (performance.now() - this.clock0) / 1000;
    for (const r of this.results.splice(0)) this.take(r, frame);
    this.ticking = frame;
    this.player.tick(frame);
    if (this.player.released) return this.finish('clicked (button released)');
    const { state, request } = this.player.observe(frame);
    if (this.source && !this.resting && !this.renewing) {
      const shot = this.capture(frame);
      this.history.append(state, frame, t, shot);
      if (request) this.request();
    }
    if (this.ending && frame + 1 >= this.endingFrame) return this.finish(`model status: ${this.ending}`);
    // the limit is for the model; the other lines end by themselves
    if (!this.resting && !this.renewing && !this.scripted && performance.now() - this.since > this.opts.maxSeconds * 1000) return this.fail(`time limit ${this.opts.maxSeconds} s`);
  }

  // A finished step: its rows play from `frame` on (or after the steps before it). Smooth motion: a
  // step that travels and has no step before it to follow starts a slow frame later, so that the
  // mouse has more than a tick to glide to its first row.
  take(r, frame) {
    if (this.resting || r.turn !== this.turn) return; // a step for the line before
    if (this.smooth && this.player.steps.every(s => s.end <= frame)) {
      let [x, y] = this.pointer, travel = 0;
      for (const [u, v] of r.rows) { const [px, py] = normToScreen(u, v, this.width, this.height); travel += Math.hypot(px - x, py - y); [x, y] = [px, py]; }
      if (travel >= MOVE_PX) {
        this.adapt();
        // A fast reply can arrive before the first hold can serve the next
        // observation. Idle on the 30 Hz clock until one lead-in tick and
        // the first row put the hold at the earliest legal request.
        const last = this.player.lastRequestFrame;
        if (last !== null && frame + 2 < last + REQUEST_STRIDE) {
          this.setTick(frame, FRAME_MS);
          frame = last + REQUEST_STRIDE - 2;
        }
        this.setTick(frame, this.tick);
        frame++;
      }
    }
    const step = this.player.takeStep(r.rows, frame);
    if (this.current.endRule === 'status' && r.done !== null && this.ending === null) { this.ending = r.done === 1 ? 'complete' : 'impossible'; this.endingFrame = step.end; }
    if (this.smooth) this.route(step);
  }

  // A line that the extension runs itself (no model). A drag: its rows take the place of a step at
  // once. Typing, a key, a scroll: the service worker sends the events, and the line ends when it
  // answers; the frames go on meanwhile, so the model's history holds what the page did.
  script() {
    const action = scriptLine(this.current.text);
    this.scripted = !!action;
    if (!action) return;
    if (action.kind === 'wait' || action.kind === 'dance') {
      const { index, turn } = this;
      this.log(`line ${index + 1}: ${action.kind === 'wait' ? `a pause of ${action.ms} ms` : `a dance of ${action.ms} ms, run without the model`}`);
      if (action.kind === 'dance' || action.ms >= POSE_MIN_MS) {
        // smooth motion: the pose starts when the mouse has come to rest at the pointer. The panel's
        // mascot poses with every cursor; the page's only with the Dexterity mouse.
        const now = Date.now(), from = Math.max(now + 60, this.smooth ? (this.rests.at(-1)?.from ?? 0) : 0);
        // the last line: the pose lasts into the end of the run, so the mouse goes on to its end pose
        // without the cursor between them
        const last = this.index === this.instructions.length - 1;
        const until = last ? now + action.ms + 600 : Math.max(from + 400, now + action.ms - POSE_BACK_MS);
        if (this.opts.cursor === 'dexter') this.moves.push({ t: from - 10, xy: this.pointer.slice(), clearAt: until + POSE_TURN_MS + LAND_MS });
        this.post({ to: 'background', type: 'pose', clip: action.kind === 'wait' ? 'wait' : action.clip || 'pick', from, until });
      }
      setTimeout(() => { if (this.running && this.turn === turn) this.finish(DONE_AS[action.kind]); }, action.ms);
      return;
    }
    if (action.kind !== 'drag') {
      const { index, turn } = this;
      this.log(`line ${index + 1}: ${action.kind === 'type' ? 'typing' : action.kind === 'press' ? 'a key' : 'a scroll at the pointer'}, run without the model`);
      this.post({ to: 'background', type: 'keys', action }).then(answer => {
        if (!this.running || this.turn !== turn) return;
        if (answer?.ok) this.finish(DONE_AS[action.kind]);
        else this.fail(`line ${index + 1} failed: ${answer?.error || 'no answer'}`);
      }, e => { if (this.running && this.turn === turn) this.fail(`line ${index + 1} failed: ${e.message || e}`); });
      return;
    }
    const [[x1, y1], [x2, y2]] = [action.from, action.to];
    const row = (x, y, down) => [x / this.width, y / this.height, down ? 1 : 0, 0, 0];
    const n = Math.max(2, Math.min(8, Math.round(Math.hypot(x2 - x1, y2 - y1) / PIXEL_STEP_PX)));
    const rows = [row(x1, y1, false), row(x1, y1, true)];
    for (let i = 1; i <= n; i++) rows.push(row(x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n, true));
    rows.push(row(x2, y2, false));
    this.player.endRule = 'release';
    this.log(`line ${this.index + 1}: a drag by pixels, run without the model`);
    this.take({ rows, turn: this.turn, done: null }, this.lastFrame + 1);
  }

  get current() { return this.instructions[this.index]; }
  announce() { this.toPanel('instruction', { index: this.index, total: this.instructions.length, text: this.current.shown ?? this.current.text, open: this.open, at: Date.now() }); }

  // A line that did not go through ends the run, but an open session goes on: its caller decides.
  fail(reason) { return this.open ? this.finish(reason) : this.end(reason); }

  // The current instruction ended: the run ends with the last one (or when the model reports the
  // task impossible); otherwise the next one starts on the same stream.
  finish(reason) {
    this.halt(this.planned.get(this.ticking)?.at ?? Date.now()); // the rows after this one do not play
    // Smooth motion posts the release at the waypoint. Queue it before
    // starting another line, including clicks followed immediately by typing.
    if (this.timers.size) { this.closing = reason; return; }
    this.advance(reason);
  }

  // Smooth motion: the mouse stops at the time `at`.
  halt(at) {
    if (!this.smooth) return;
    for (const f of this.planned.keys()) if (f > this.ticking) this.planned.delete(f);
    this.rests = this.rests.filter(r => r.from <= at);
    this.rests.push({ from: at + GLIDE_PIN_MS + LAND_MS, to: Infinity });
    this.post({ to: 'background', type: 'path', cut: at });
  }
  // A line that did not end by itself can leave a button down.
  letGo() {
    if (!this.held.left && !this.held.right) return;
    this.player.policy.reset();
    this.held = { left: false, right: false };
    this.post({ to: 'background', type: 'mouse', command: { x: this.pointer[0], y: this.pointer[1], left: false, right: false, scrollTicks: 0, glide: this.smooth } });
  }

  advance(reason) {
    if (this.open) return this.rest(reason);
    if (this.index === this.instructions.length - 1 || /impossible/.test(reason)) return this.end(reason);
    this.log(`instruction ${this.index + 1} of ${this.instructions.length}: ${reason}`);
    this.previousClick = reason.startsWith('clicked') && !this.scripted ? this.current.text : null;
    this.index++;
    this.begin();
  }

  begin() {
    this.turn++;
    // A previous click can bias a new instruction toward the same spot.
    // Start its visual history at the current pointer, keeping the live stream.
    this.history = new History();
    this.results.length = 0; this.waiting = null; this.ending = null; this.endingFrame = null;
    this.player.next(this.current.endRule);
    this.since = performance.now();
    this.announce();
    const kind = scriptLine(this.current.text)?.kind ?? 'model';
    if (this.next && /model|drag/.test(kind)) this.renew().catch(e => this.end(`failed: the view changed its size. ${e.message || e}`));
    else this.script();
  }

  // Open session: perform one line on the stream. target: see background.js. Resolves to { reason,
  // press }, the place of its last press.
  // again: the line before once more (the view changed its size); it stays one line of the run.
  perform(text, { endRule = 'release', target = null, shown = text, again = false } = {}) {
    if (!this.running || this.job) return Promise.resolve({ reason: this.endedReason ?? 'busy', press: null });
    return new Promise(resolve => {
      this.job = { resolve, press: null };
      this.opts.target = target;
      this.owedSteps = 0;
      if (!again) this.index++;
      this.instructions[this.index] = { text, shown, endRule };
      this.resting = false;
      this.begin();
    });
  }
  rest(reason) {
    const { job } = this;
    this.log(`line ${this.index + 1}: ${reason}`);
    this.previousClick = reason.startsWith('clicked') && !this.scripted ? this.current.text : null;
    this.resting = true; this.job = null;
    this.results.length = 0; this.waiting = null; this.ending = null; this.endingFrame = null;
    this.player.next();
    this.letGo();
    job.resolve({ reason, press: job.press });
  }

  capture(frame) {
    const shot = { slot: this.slot, seq: this.seq++, frame, paint: 0, clean: false };
    this.slot = (this.slot + 1) % RING;
    this.draw(shot);
    return shot;
  }

  // Compose the newest captured frame into the ring slot of `shot`.
  draw(shot) {
    const paint = this.source.latestPaint;
    const view = this.viewAt(paint) || this.views.at(-1);
    this.source.view = view ? [view.w, view.h] : null;
    shot.paint = paint; shot.clean = this.cleanAt(paint);
    this.source.render(this.pointerAt(paint), this.ring[shot.slot]);
  }

  // A fresh frame arrived: it may complete a request that waits for a clean frame.
  onFrame() {
    const job = this.waiting;
    if (!job || !this.running || !this.cleanAt(this.source.latestPaint)) return;
    this.waiting = null;
    this.draw(job.w.newestFrame);
    this.launch(job);
  }

  // The newest clean frame before `shot` whose ring slot still holds it.
  cleanBefore(shot) {
    const frames = this.history.frames;
    for (let i = frames.lastIndexOf(shot) - 1; i >= 0; i--) {
      const c = frames[i];
      if (this.seq - c.seq >= RING) break;
      if (c.clean) return c;
    }
    return null;
  }

  plan(step) {
    const { model, gpu, plans } = this.eng;
    const key = `${this.width}x${this.height}:${step.profile === PROFILES.fast}`;
    let entry = plans.get(key);
    // A previous session can still be reading back a result after Stop.
    const reusable = entry && !entry.busy && (entry.layout === step.key || entry.plan.reshape(step.shape));
    if (!reusable) {
      if (!entry && plans.size >= 2) plans.delete(plans.keys().next().value);
      const plan = model.plan(step.shape, { cachePrefix: true, reserve: 32 });
      const pixels = new GpuPixels(gpu, this.width, this.height, plan.v.patches, step.profile, plan.v.S);
      entry = { plan, pixels };
      plans.set(key, entry);
    }
    entry.layout = step.key;
    return entry;
  }

  request() {
    if (this.scripted) return; // the line plays its own rows
    // after a switch of instruction the step for the one before may still run: the model's buffers
    // take one step at a time, so the request goes out at a later frame
    if (this.inflight) { this.player.requestDropped(); return; }
    const checkRepeat = this.history.length === 1 && this.previousClick && this.previousClick !== this.current.text;
    const job = { w: this.history.window(), since: performance.now(), checkRepeat };
    if (this.waiting) { this.stats.dirtyNewest++; const old = this.waiting; this.waiting = null; this.launch(old); }
    if (!job.w.newestFrame.clean) { this.waiting = job; return; }
    this.launch(job);
  }

  // A new instruction can snap to the previous click on a downscaled frame.
  // Inspect the same pixels at 1:1, keeping the image grids and model buffers.
  async refineRepeat(entry, args, read) {
    const { plan, pixels } = entry;
    const [height, width] = pixels.frameSize;
    const [x, y, left, right] = args.states.at(-1);
    if (left || right || read.gesture !== StepGesture.CLICK || read.done === TaskStatus.IMPOSSIBLE ||
        width < args.profile.crop || height < args.profile.crop ||
        width * 1.5 > this.width || height * 1.5 > this.height ||
        Math.hypot((read.pointer[0] - x) * this.width, (read.pointer[1] - y) * this.height) >= 20) return read;

    const ox = Math.min(this.width - width, Math.max(0, Math.round(x * this.width - width / 2)));
    const oy = Math.min(this.height - height, Math.max(0, Math.round(y * this.height - height / 2)));
    // On the first observation History repeats one frame and one pointer state.
    const states = args.states.map(([u, v, ...buttons]) => [(u * this.width - ox) / width, (v * this.height - oy) / height, ...buttons]);
    const local = this.eng.builder.build({ ...args, width, height, states });
    if (entry.layout !== local.key && !plan.reshape(local.shape)) return read;
    entry.layout = local.key;
    const tile = entry.tile ??= new GpuPixels(this.eng.gpu, width, height, plan.v.patches, args.profile, plan.v.S);
    tile.setFovea(local.foveaOrigin);
    plan.write(local.inputs);
    const result = await plan.run([{ encode: enc => {
      for (const texture of [tile.earlier, tile.newest]) {
        enc.copyTextureToTexture({ texture: pixels.newest, origin: [ox, oy] }, { texture }, [width, height]);
      }
      tile.encode(enc);
    } }]);
    const zoom = readStep(result, local.readout);
    if (zoom.gesture !== read.gesture || zoom.done === TaskStatus.IMPOSSIBLE) return read;
    const px = ox + zoom.pointer[0] * width, py = oy + zoom.pointer[1] * height;
    if (Math.hypot(px - x * this.width, py - y * this.height) > args.profile.crop) return read;
    const pointer = [px / this.width, py / this.height];
    // Only the position can change. Keep the original gesture and task status.
    return { ...read, pointer, rows: read.rows.map(row => [...pointer, ...row.slice(2)]) };
  }

  launch({ w, since, checkRepeat }) {
    if (!this.running) return;
    const deferMs = Math.round(performance.now() - since);
    this.stats.deferMs.push(deferMs);
    if (!w.earlierFrame.clean) {
      const alt = this.cleanBefore(w.earlierFrame);
      if (alt) w.earlierFrame = alt; else this.stats.dirtyEarlier++;
    }
    const t0 = performance.now();
    this.meter.begin(t0);
    const { turn } = this;
    // If Fast keeps predicting an idle pointer, use the larger image for
    // the rest of the run. Never turn an idle prediction into a forced click.
    const profile = this.fast && this.idleSteps < STALL_STEPS ? PROFILES.fast : PROFILES.full;
    const args = { instruction: this.current.text, width: this.width, height: this.height, states: w.states, times: w.times, profile };
    const step = this.eng.builder.build(args);
    const entry = this.plan(step);
    const { plan, pixels } = entry;
    pixels.setFovea(step.foveaOrigin);
    plan.write(step.inputs);
    const ring = this.ring, size = [this.width, this.height];
    const copy = { encode: enc => {
      enc.copyTextureToTexture({ texture: ring[w.earlierFrame.slot] }, { texture: pixels.earlier }, size);
      enc.copyTextureToTexture({ texture: ring[w.newestFrame.slot] }, { texture: pixels.newest }, size);
      pixels.encode(enc);
    } };
    const hostMs = performance.now() - t0;
    const n = this.steps + 1;
    if (this.opts.debugFrames) this.dumpFrames(n, w);
    this.inflight = true;
    const infer = async () => {
      const out = await plan.run([copy]);
      const read = readStep(out, step.readout);
      if (checkRepeat && profile === PROFILES.full && this.running && this.turn === turn) {
        const adjusted = await this.refineRepeat(entry, args, read);
        return { read: adjusted, out, refined: adjusted !== read };
      }
      if (profile !== PROFILES.fast || !needsClickCheck(read, step.readout.leftHeld) ||
          !this.running || this.turn !== turn) return { read, out };

      // Inspect a distant candidate before moving. Keep the actual mouse history
      // and the same two textures. The second pass can only confirm the gesture.
      const probe = this.eng.builder.build({ ...args, focus: read.pointer });
      pixels.setFovea(probe.foveaOrigin);
      const next = await plan.runCrop(pixels, probe.inputs);
      const zoom = readStep(next, probe.readout);
      const checked = confirmClick(read, zoom, this.width, this.height, args.profile.crop);
      return { read: checked, out, refined: checked === zoom, probeHit: next.prefixHit };
    };
    entry.busy = true;
    infer().finally(() => { entry.busy = false; }).then(({ read, out, refined, probeHit }) => {
      this.inflight = false;
      if (!this.running) return;
      let aimedPx = 0;
      if (this.opts.target) ({ read, offsetPx: aimedPx } = aimPress(read, step.readout.leftHeld, this.opts.target, this.width, this.height));
      const now = performance.now(), ms = now - t0;
      this.meter.finish(now);
      const [x, y, left, right] = w.states.at(-1);
      const idle = !left && !right && read.gesture === StepGesture.UP && read.done === null &&
        Math.hypot((read.pointer[0] - x) * this.width, (read.pointer[1] - y) * this.height) < STALL_PX;
      let owed = false;
      if (this.opts.target && turn === this.turn && !this.resting) {
        this.owedSteps = idle ? this.owedSteps + 1 : 0;
        if (this.owedSteps >= OWED_STEPS) {
          this.owedSteps = 0;
          owed = true;
          read = clickAt(read, this.opts.target, this.width, this.height);
          this.log('The pointer stalled, but the control is known: the extension clicks it.');
        }
      }
      if (turn === this.turn && profile === PROFILES.fast && this.current.endRule === 'release') {
        this.idleSteps = idle ? this.idleSteps + 1 : 0;
        if (this.idleSteps === STALL_STEPS) this.log('The pointer stalled. Using Full detail for the rest of this run.');
      }
      this.steps++; this.stepTimes.push(ms);
      if (this.smooth) { if (!this.closing) this.take({ ...read, turn }, this.lastFrame + 1); }
      else this.results.push({ ...read, turn });
      this.toPanel('step', {
        n: this.steps, prefixHit: out.prefixHit, visionHits: out.visionHits, decoderHit: out.decoderHit, promptHit: out.promptHit, refined, probeHit, aimedPx, owed,
        ms: Math.round(ms), hostMs: +hostMs.toFixed(1), medianMs: Math.round(median(this.stepTimes)), deferMs,
        pointer: read.pointer.map(v => +v.toFixed(4)), gesture: read.gesture, status: read.status.map(v => +v.toFixed(3)), usedFovea: read.usedFovea,
        frame: w.frameId, cursor: this.pointer, tickMs: Math.round(this.tick), at: Date.now(),
      });
      if (this.opts.preview) this.preview(read);
    }, e => { this.inflight = false; this.end(`step failed: ${e.message || e}`); });
  }

  // debugFrames: the two composed input frames of step n as PNG data URLs.
  async dumpFrames(n, w) {
    const urls = {}, shots = [['earlier', w.earlierFrame], ['newest', w.newestFrame]];
    const pending = shots.map(([, shot]) => readTexture(this.eng.gpu, this.ring[shot.slot], this.width, this.height));
    for (const [i, [key]] of shots.entries()) urls[key] = await pending[i];
    this.toPanel('model-frames', { n, pointer: this.pointerAt(w.newestFrame.paint), clean: [w.earlierFrame.clean, w.newestFrame.clean], paint: [w.earlierFrame.paint, w.newestFrame.paint], ...urls });
  }

  async preview(read) {
    const c = new OffscreenCanvas(320, Math.round(320 * this.height / this.width));
    const ctx = c.getContext('2d');
    if (!this.source.latest) return;
    ctx.drawImage(this.source.latest, 0, 0, c.width, c.height); // the captured frame, as the page shows it
    const s = c.width / this.width;
    ctx.strokeStyle = '#e5484d'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(read.pointer[0] * c.width, read.pointer[1] * c.height, 6, 0, 2 * Math.PI); ctx.stroke();
    ctx.strokeStyle = '#3e63dd'; ctx.beginPath(); ctx.arc(this.pointer[0] * s, this.pointer[1] * s, 3, 0, 2 * Math.PI); ctx.stroke();
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
    const url = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
    this.toPanel('preview', { url });
  }

  end(reason) {
    if (!this.running && this.endedReason) return;
    this.running = false; this.endedReason = reason;
    this.job?.resolve({ reason, press: this.job.press });
    this.job = null;
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    if (this.eng && this.smooth && !this.fast) this.eng.tickMs = this.tick;
    if (this.meter) this.report(performance.now(), true);
    this.source?.close();
    for (const t of this.ring) t.destroy();
    const d = this.stats.deferMs;
    const summary = {
      reason, motion: this.smooth ? 'smooth' : 'real', tickMs: Math.round(this.tick), instruction: this.index + 1, instructions: this.instructions.length, steps: this.steps, medianMs: this.stepTimes.length ? Math.round(median(this.stepTimes)) : null, frames: this.source?.count ?? 0,
      seconds: this.clock0 == null ? 0 : +((performance.now() - this.clock0) / 1000).toFixed(1),
      deferMedianMs: median(d), deferMaxMs: d.length ? Math.max(...d) : null, dirtyNewest: this.stats.dirtyNewest, dirtyEarlier: this.stats.dirtyEarlier,
      frameLatencyMs: median(this.source?.latency ?? []),
    };
    this.log(`ended: ${reason}; ${JSON.stringify(summary)}`);
    this.toPanel('summary', summary);
    globalThis.lastSummary = summary;
    this.post({ to: 'background', type: 'ended', runId: this.opts.runId, reason });
  }
}

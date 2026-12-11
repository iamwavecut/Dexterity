// Offscreen document: the model (WebGPU), frame capture, and the 30 Hz play loop.
// Frames: tab capture video (MediaStreamTrackProcessor) or CDP screencast images from the worker,
// scaled to the viewport size in CSS pixels on a canvas and copied into a ring of GPU textures.
// Steps: StepBuilder (host inputs) + GpuPixels (patches on the GPU) + the WGSL model; the
// StepPlayer turns the rows into mouse commands that the worker dispatches through CDP.

import { createDevice } from './runtime/gpu.js';
import { Bundle } from './runtime/bundle.js';
import { DexterModel } from './runtime/model.js';
import { Tokenizer } from './runtime/tokenizer.js';
import { GpuPixels } from './runtime/pixels.js';
import { StepBuilder, readStep } from './runtime/step.js';
import { StepPlayer, History, CONTROL_HZ } from './runtime/player.js';

const WEIGHTS_FILE = 'dexter.bin';
const RING = 12;
const ARROW = [[0, 0], [0, 17], [4, 13], [7, 20], [9, 19], [6, 12], [12, 12]];
const post = msg => chrome.runtime.sendMessage(msg).catch(() => {});
const toPanel = (type, data = {}) => post({ to: 'panel', type, ...data });
const log = text => { console.log(text); toPanel('log', { text }); };

let engine = null; // { gpu, model, builder, loadMs }
let loading = null;
let session = null;

async function loadEngine() {
  if (engine) return engine;
  loading ??= (async () => {
    const t0 = performance.now();
    const gpu = await createDevice();
    const root = await navigator.storage.getDirectory();
    const file = await (await root.getFileHandle(WEIGHTS_FILE)).getFile();
    toPanel('load', { stage: 'read', bytes: file.size });
    const bundle = new Bundle(await file.arrayBuffer());
    if (!bundle.meta.codec?.embedding) throw new Error('the weights bundle has no token embedding table (export it with tools/export_tcq.py --embed-bits)');
    const model = await DexterModel.load(gpu, bundle, { onProgress: (i, n) => { if (i % 50 === 0 || i === n) toPanel('load', { stage: 'upload', done: i, total: n }); } });
    const tokenizer = await Tokenizer.fetch(chrome.runtime.getURL('assets/tokenizer.json'));
    const builder = new StepBuilder({
      config: bundle.meta, tokenizer, half: gpu.half,
      embed: (id, out, o) => out.set(model.embedding.row(id), o),
      stateProj: { w: model.host['h.state_proj.w'], b: model.host['h.state_proj.b'] }, headTokens: model.host['h.head_tokens.w'],
    });
    engine = { gpu, model, builder, plans: new Map(), loadMs: Math.round(performance.now() - t0), adapter: gpu.adapter.info?.description || gpu.adapter.info?.architecture || '', half: gpu.half };
    toPanel('loaded', { ms: engine.loadMs, half: gpu.half, adapter: engine.adapter, gpuMB: Math.round(gpu.allocated / 1e6) });
    return engine;
  })();
  try { return await loading; } catch (e) { loading = null; throw e; }
}

class FrameSource {
  constructor(width, height, drawCursor) {
    this.width = width; this.height = height; this.drawCursor = drawCursor;
    this.canvas = new OffscreenCanvas(width, height);
    this.ctx = this.canvas.getContext('2d', { alpha: false, willReadFrequently: false });
    this.latest = null; this.count = 0; this.closed = false;
  }
  async startTab(streamId) {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
      chromeMediaSource: 'tab', chromeMediaSourceId: streamId,
      maxWidth: this.width, maxHeight: this.height, minWidth: this.width, minHeight: this.height, maxFrameRate: CONTROL_HZ } } });
    const track = this.stream.getVideoTracks()[0];
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    (async () => {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        this.latest?.close?.(); this.latest = value; this.count++;
      }
    })().catch(e => log(`capture stopped: ${e.message || e}`));
  }
  async pushImage(base64, mime = 'image/jpeg') {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }));
    if (this.closed) { bitmap.close(); return; }
    this.latest?.close?.(); this.latest = bitmap; this.count++;
  }
  // Draw the newest frame at the viewport size (and the cursor when the page has no overlay).
  render(cursor) {
    if (!this.latest) return false;
    this.ctx.drawImage(this.latest, 0, 0, this.width, this.height);
    if (this.drawCursor && cursor) {
      const [x, y] = cursor;
      this.ctx.beginPath();
      ARROW.forEach(([dx, dy], i) => (i ? this.ctx.lineTo(x + dx, y + dy) : this.ctx.moveTo(x + dx, y + dy)));
      this.ctx.closePath(); this.ctx.fillStyle = '#000'; this.ctx.fill(); this.ctx.strokeStyle = '#fff'; this.ctx.lineWidth = 1; this.ctx.stroke();
    }
    return true;
  }
  close() {
    this.closed = true;
    this.stream?.getTracks().forEach(t => t.stop());
    this.latest?.close?.(); this.latest = null;
  }
}

class Session {
  constructor(opts, eng) {
    this.opts = opts; this.eng = eng;
    const { width, height } = opts;
    const gpu = eng.gpu;
    this.width = width; this.height = height;
    this.pointer = opts.start.slice();
    this.source = new FrameSource(width, height, opts.drawCursor);
    const usage = GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    this.ring = Array.from({ length: RING }, (_, i) => gpu.device.createTexture({ size: [width, height], format: 'rgba8unorm', usage, label: `ring${i}` }));
    this.slot = 0;
    this.history = new History();
    this.player = new StepPlayer({ width, height, endRule: opts.endRule, output: {
      apply: command => { this.pointer = [command.x, command.y]; post({ to: 'background', type: 'mouse', command }); },
      position: () => this.pointer,
    } });
    this.results = [];
    this.stepTimes = [];
    this.steps = 0;
    this.running = false;
    this.ending = null; this.endingFrame = null;
  }

  async start() {
    if (this.opts.capture === 'tab') await this.source.startTab(this.opts.streamId);
    // wait for the first frame
    const t0 = performance.now();
    while (!this.source.latest) {
      if (performance.now() - t0 > 5000) throw new Error('no frame from the capture within 5 s');
      await new Promise(r => setTimeout(r, 20));
    }
    const f = this.source.latest;
    const fw = f.displayWidth ?? f.width, fh = f.displayHeight ?? f.height;
    log(`first frame ${fw}x${fh}, viewport ${this.width}x${this.height}`);
    // a frame with another aspect ratio covers another area; stretching it would shift every click
    if (Math.abs(fw / fh - this.width / this.height) > 0.02 * (this.width / this.height)) {
      throw new Error(`captured frames are ${fw}x${fh}, the viewport is ${this.width}x${this.height}: the capture does not cover the viewport`);
    }
    this.running = true;
    this.clock0 = performance.now();
    this.loop().catch(e => this.end(`failed: ${e.message || e}`));
  }

  async loop() {
    let last = -1;
    while (this.running) {
      const now = performance.now();
      const frame = Math.floor((now - this.clock0) / 1000 * CONTROL_HZ);
      if (frame > last) { this.playFrame(frame); last = frame; }
      const next = this.clock0 + (last + 1) * 1000 / CONTROL_HZ;
      await new Promise(r => setTimeout(r, Math.max(0, next - performance.now())));
    }
  }

  playFrame(frame) {
    const t = (performance.now() - this.clock0) / 1000;
    for (const r of this.results.splice(0)) {
      const step = this.player.takeStep(r.rows, frame);
      if (this.opts.endRule === 'status' && r.done !== null && this.ending === null) { this.ending = r.done === 1 ? 'complete' : 'impossible'; this.endingFrame = step.end; }
    }
    this.player.tick(frame);
    if (this.player.released) return this.end('clicked (button released)');
    const { state, request } = this.player.observe(frame);
    const slot = this.capture();
    this.history.append(state, frame, t, slot);
    if (request) this.request();
    if (this.ending && frame + 1 >= this.endingFrame) return this.end(`model status: ${this.ending}`);
    if (t > this.opts.maxSeconds) return this.end(`time limit ${this.opts.maxSeconds} s`);
  }

  capture() {
    const f = this.source.latest;
    const fw = f?.displayWidth ?? f?.width, fh = f?.displayHeight ?? f?.height;
    if (f && Math.abs(fw / fh - this.width / this.height) > 0.02 * (this.width / this.height)) {
      throw new Error(`the captured view changed to ${fw}x${fh} (the run started at ${this.width}x${this.height})`);
    }
    const slot = this.slot; this.slot = (this.slot + 1) % RING;
    if (this.source.render(this.pointer)) {
      this.eng.gpu.device.queue.copyExternalImageToTexture({ source: this.source.canvas }, { texture: this.ring[slot] }, [this.width, this.height]);
    }
    return slot;
  }

  plan(step) {
    const { model, gpu, plans } = this.eng;
    const key = `${this.width}x${this.height}:${step.key}`;
    let entry = plans.get(key);
    if (!entry) {
      if (plans.size >= 2) plans.delete(plans.keys().next().value);
      const plan = model.plan(step.shape);
      const pixels = new GpuPixels(gpu, this.width, this.height, plan.v.patches);
      entry = { plan, pixels };
      plans.set(key, entry);
    }
    return entry;
  }

  request() {
    const w = this.history.window();
    const t0 = performance.now();
    const step = this.eng.builder.build({ instruction: this.opts.instruction, width: this.width, height: this.height, states: w.states, times: w.times });
    const { plan, pixels } = this.plan(step);
    pixels.setFovea(step.foveaOrigin);
    plan.write(step.inputs);
    const ring = this.ring, size = [this.width, this.height];
    const copy = { encode: enc => {
      enc.copyTextureToTexture({ texture: ring[w.earlierFrame] }, { texture: pixels.earlier }, size);
      enc.copyTextureToTexture({ texture: ring[w.newestFrame] }, { texture: pixels.newest }, size);
      pixels.encode(enc);
    } };
    const hostMs = performance.now() - t0;
    plan.run([copy]).then(out => {
      if (!this.running) return;
      const read = readStep(out, step.readout);
      const ms = performance.now() - t0;
      this.steps++; this.stepTimes.push(ms);
      this.results.push(read);
      const sorted = this.stepTimes.slice().sort((a, b) => a - b);
      toPanel('step', {
        n: this.steps, ms: Math.round(ms), hostMs: +hostMs.toFixed(1), medianMs: Math.round(sorted[sorted.length >> 1]),
        pointer: read.pointer.map(v => +v.toFixed(4)), gesture: read.gesture, status: read.status.map(v => +v.toFixed(3)), usedFovea: read.usedFovea,
        frame: w.frameId, cursor: this.pointer,
      });
      if (this.opts.preview) this.preview(read);
    }, e => this.end(`step failed: ${e.message || e}`));
  }

  async preview(read) {
    const c = new OffscreenCanvas(320, Math.round(320 * this.height / this.width));
    const ctx = c.getContext('2d');
    ctx.drawImage(this.source.canvas, 0, 0, c.width, c.height);
    const s = c.width / this.width;
    ctx.strokeStyle = '#e5484d'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(read.pointer[0] * c.width, read.pointer[1] * c.height, 6, 0, 2 * Math.PI); ctx.stroke();
    ctx.strokeStyle = '#3e63dd'; ctx.beginPath(); ctx.arc(this.pointer[0] * s, this.pointer[1] * s, 3, 0, 2 * Math.PI); ctx.stroke();
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
    const url = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
    toPanel('preview', { url });
  }

  end(reason) {
    if (!this.running && this.endedReason) return;
    this.running = false; this.endedReason = reason;
    this.source.close();
    for (const t of this.ring) t.destroy();
    const sorted = this.stepTimes.slice().sort((a, b) => a - b);
    const summary = { reason, steps: this.steps, medianMs: sorted.length ? Math.round(sorted[sorted.length >> 1]) : null, frames: this.source.count, seconds: +((performance.now() - this.clock0) / 1000).toFixed(1) };
    log(`ended: ${reason}; ${JSON.stringify(summary)}`);
    toPanel('summary', summary);
    globalThis.lastSummary = summary;
    post({ to: 'background', type: 'ended', reason });
    session = null;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'load') { loadEngine().then(e => reply({ ok: true, ms: e.loadMs }), e => reply({ ok: false, error: String(e.message || e) })); return true; }
  if (msg.type === 'run') {
    (async () => {
      const eng = await loadEngine();
      if (session) throw new Error('a session is already running');
      session = new Session({ preview: true, ...msg }, eng);
      await session.start();
    })().then(() => reply({ ok: true }), e => { log(`run failed: ${e.message || e}`); session?.end(`failed: ${e.message || e}`); post({ to: 'background', type: 'ended', reason: String(e.message || e) }); reply({ ok: false, error: String(e.message || e) }); });
    return true;
  }
  if (msg.type === 'frame') { session?.source.pushImage(msg.data, msg.mime).catch(() => {}); return; }
  if (msg.type === 'stop') { session?.end(msg.reason || 'stopped'); return; }
  if (msg.type === 'status') { reply({ loaded: !!engine, running: !!session }); return; }
});

globalThis.dexterity = { loadEngine, get session() { return session; }, get engine() { return engine; } };

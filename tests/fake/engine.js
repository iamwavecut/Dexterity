// Stands in for extension/engine.js in tests/run.test.mjs: no weights and no inference, all the rest is the
// real extension. The model clicks the control whose name the line has in quotes. The planner picks the
// first control that the goal names and that was not clicked yet; a goal with "unsure" gets a doubtful answer.
import { createDevice } from './runtime/gpu.js';
import { Session } from './session.js';

const pause = ms => new Promise(r => setTimeout(r, ms));
// draw: compose the frames on the GPU, as for the model (a software GPU, as on CI, cannot do that 30 times a
// second); noTab: the tab video does not start; noVideo: the GPU takes no video frame; hold: the model gives no
// answer, so no press can come.
const set = { loadMs: 0, error: null, draw: false, noTab: false, noVideo: false, hold: false };
chrome.runtime.onMessage.addListener((msg, _, reply) => { if (msg.to === 'fake') { Object.assign(set, msg.set); reply('set'); } });
const media = navigator.mediaDevices, open = media.getUserMedia;
media.getUserMedia = (...args) => (set.noTab ? Promise.reject(new Error('Timeout starting video source')) : open.apply(media, args));
async function loading() {
  await pause(set.loadMs);
  if (set.error) throw new Error(set.error);
  const gpu = await createDevice(), { queue } = gpu.device, copy = queue.copyExternalImageToTexture;
  queue.copyExternalImageToTexture = (from, ...to) => { if (set.noVideo && from.source instanceof VideoFrame) throw new Error('Failed to copy content from video element.'); copy.call(queue, from, ...to); };
  return gpu;
}
// The colour of the newest frame at 3/4 of its width and height, as the model gets it.
async function colorOf({ eng, source, width, height }) {
  const { device } = eng.gpu, texture = device.createTexture({ size: [width, height], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  source.render(null, texture);
  const buffer = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture, origin: [width * 3 >> 2, height * 3 >> 2] }, { buffer, bytesPerRow: 256 }, [1, 1]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  return [...new Uint8Array(buffer.getMappedRange(), 0, 3)];
}

export async function createEngine(toPanel) {
  const gpu = await loading(), info = { ms: 1, half: false, adapter: 'fake', gpuMB: 1, cpuMB: 1 };
  toPanel('loaded', info);
  return { gpu, plans: new Map(), loadMs: 1, info };
}
export async function createPlanner(toPanel) {
  const gpu = await loading(), info = { ms: 1, gpuMB: 1 };
  toPanel('planner-loaded', info);
  const ask = async (state, questions) => {
    await pause(50);
    const did = state.split('Actions already done:')[1], answers = {};
    for (const [key, q] of Object.entries(questions)) {
      if (q.type === 'noul') { answers[key] = { noul: did.includes(/One part of it: .*?(\w+)\. Do/.exec(q.instructions)[1]) ? 1 : 0 }; continue; }
      const goal = /goal: (.*?)\. (Its parts|Which)/.exec(q.instructions)[1], options = Object.entries(q.criteria);
      const [pick] = options.find(([, d]) => { const name = /^(?:click \w+|choose) "(.*?)"/.exec(d)?.[1]; return name && goal.includes(name) && !did.includes(`"${name}"`); }) ?? options.at(-1);
      const sure = /unsure/.test(goal) && !/clicked/.test(did) ? 0.1 : 0.9;
      answers[key] = { probabilities: Object.fromEntries(options.map(([k]) => [k, k === pick ? sure : 0.01])) };
    }
    return { answers, ms: 1 };
  };
  return { gpu, ask, info };
}

const { startCapture } = Session.prototype;
Session.prototype.startCapture = function start() { if (!set.draw) this.source.render = () => true; return startCapture.call(this); };

// A step: the rows of one click, on the control as it is now.
Session.prototype.launch = async function launch() {
  const { turn } = this;
  this.inflight = true;
  do await pause(100); while (set.hold);
  let box = this.opts.target;
  if (!box) {
    const name = /"(.*?)"/.exec(this.current.text)?.[1], page = (op, ...args) => this.post({ to: 'background', type: 'page', op, args });
    const control = (await page('observe', {}))?.value?.controls.find(c => c.name === name);
    box = control && (await page('locate', control.i))?.value?.box;
  }
  const color = set.draw && this.source.latest ? await colorOf(this) : null;
  this.inflight = false;
  if (!this.running || this.turn !== turn) return;
  this.steps++; this.stepTimes.push(100);
  this.toPanel('step', { n: this.steps, ms: 100, medianMs: 100, hostMs: 1, gesture: 0, pointer: [0, 0], status: [1, 0, 0], color });
  const [u, v] = box ? [(box[0] + box[2] / 2) / this.width, (box[1] + box[3] / 2) / this.height] : [0.5, 0.5], down = box ? 1 : 0;
  const read = { rows: [[u, v, 0, 0, 0], [u, v, down, 0, 0], [u, v, down, 0, 0], [u, v, 0, 0, 0]], done: null, turn };
  if (this.smooth) { if (!this.closing) this.take(read, this.lastFrame + 1); } else this.results.push(read);
};

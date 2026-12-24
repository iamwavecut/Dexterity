// Stands in for extension/engine.js in tests/run.test.mjs: no weights and no inference, all the rest is the
// real extension. The model clicks the control whose name the line has in quotes. The planner picks the
// first control that the goal names and that was not clicked yet; a goal with "unsure" gets a doubtful answer.
import { createDevice } from './runtime/gpu.js';
import { Session } from './session.js';

const pause = ms => new Promise(r => setTimeout(r, ms));
const set = { loadMs: 0, error: null };
chrome.runtime.onMessage.addListener(msg => { if (msg.to === 'fake') Object.assign(set, msg.set); });
async function loading() { await pause(set.loadMs); if (set.error) throw new Error(set.error); return createDevice(); }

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
      const [pick] = options.find(([, d]) => { const name = /^click \w+ "(.*?)"/.exec(d)?.[1]; return name && goal.includes(name) && !did.includes(`"${name}"`); }) ?? options.at(-1);
      const sure = /unsure/.test(goal) && !/clicked/.test(did) ? 0.1 : 0.9;
      answers[key] = { probabilities: Object.fromEntries(options.map(([k]) => [k, k === pick ? sure : 0.01])) };
    }
    return { answers, ms: 1 };
  };
  return { gpu, ask, info };
}

// A step: the rows of one click, on the control as it is now.
Session.prototype.launch = async function launch() {
  const { turn } = this;
  this.inflight = true;
  await pause(100);
  let box = this.opts.target;
  if (!box) {
    const name = /"(.*?)"/.exec(this.current.text)?.[1], page = (op, ...args) => this.post({ to: 'background', type: 'page', op, args });
    const control = (await page('observe', {}))?.value?.controls.find(c => c.name === name);
    box = control && (await page('locate', control.i))?.value?.box;
  }
  this.inflight = false;
  if (!this.running || this.turn !== turn) return;
  this.steps++; this.stepTimes.push(100);
  this.toPanel('step', { n: this.steps, ms: 100, medianMs: 100, hostMs: 1, gesture: 0, pointer: [0, 0], status: [1, 0, 0] });
  const [u, v] = box ? [(box[0] + box[2] / 2) / this.width, (box[1] + box[3] / 2) / this.height] : [0.5, 0.5], down = box ? 1 : 0;
  const read = { rows: [[u, v, 0, 0, 0], [u, v, down, 0, 0], [u, v, down, 0, 0], [u, v, 0, 0, 0]], done: null, turn };
  if (this.smooth) { if (!this.closing) this.take(read, this.lastFrame + 1); } else this.results.push(read);
};

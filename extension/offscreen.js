// The Chromium offscreen document owns the engine, the planner, the active session and the downloads.
import { Session } from './session.js';
import { Downloads } from './downloads.js';
import { createEngine, createPlanner } from './engine.js';
import { STOPPED, runGoal } from './task.js';
import { MODEL } from './weights.js';
const api = globalThis.browser ?? globalThis.chrome;
const post = msg => api.runtime.sendMessage(msg).catch(() => {});
const toPanel = (type, data = {}) => post({ to: 'panel', type, ...data });
const log = text => { console.log(text); toPanel('log', { text }); };

let session = null;
let stopped = null; // the id of the run that ended last, so that a late 'run' message starts nothing

// The two models: loaded when a run needs them, kept until the person unloads them. A model on a lost
// GPU device (driver reset, sleep, no memory) is gone: end the run, load it anew next time.
const models = { engine: null, planner: null }, loading = { engine: null, planner: null };
const create = { engine: createEngine, planner: createPlanner };
async function load(name) {
  if (models[name]) return models[name];
  loading[name] ??= create[name](toPanel);
  try {
    const model = await loading[name], { device } = model.gpu;
    if (models[name] === model) return model;
    models[name] = model;
    device.lost?.then(({ reason }) => {
      if (reason === 'destroyed' || models[name] !== model) return;
      models[name] = null;
      toPanel('unloaded', { model: name });
      session?.end('failed: the GPU was reset. Start again.');
    });
    // the working memory is taken at the first step, after the checks of the load
    device.addEventListener?.('uncapturederror', ({ error }) => {
      if (error.constructor.name === 'GPUOutOfMemoryError') session?.end('failed: not enough GPU memory. Close other tabs that use the GPU.');
    });
    return model;
  } finally { loading[name] = null; }
}
function unload(name) {
  if (!models[name]) return;
  models[name].gpu.device.destroy();
  models[name] = null;
  toPanel('unloaded', { model: name });
}

// A finished download has replaced the file: the next run loads the new one.
const stale = new Set();
const downloads = new Downloads(state => {
  toPanel('weights', state);
  if (state.state === 'done') { stale.add(state.store === MODEL.store ? 'engine' : 'planner'); refresh(); }
});
function refresh() { if (!session) { stale.forEach(unload); stale.clear(); } }

// ---------- A goal: the planner picks the lines that the open session performs ----------
let press = null; // the press that page.js reported
let question = null; // { id, resolve, port }: a question that waits on the page
async function call(type, data = {}) {
  const answer = await api.runtime.sendMessage({ to: 'background', type, ...data });
  if (!answer?.ok) throw new Error(answer?.error || 'the service worker did not answer');
  return answer.value;
}
const page = (op, ...args) => call('page', { op, args });
// Shows a question on the page and waits for the person; their input reaches the page meanwhile.
async function person(op, data, lock, signal) {
  const id = crypto.randomUUID(), stopped = () => question?.resolve('stop');
  if (lock) await call('lock', { on: false });
  try {
    const answer = new Promise(resolve => { question = { id, resolve, port: null }; });
    signal.addEventListener('abort', stopped);
    await page(op, { id, ...data }).catch(() => question.resolve('moved'));
    return await answer;
  } finally {
    signal.removeEventListener('abort', stopped);
    question?.port?.disconnect(); // takes the question off the page
    question = null;
    if (lock && !signal.aborted) await call('lock', { on: true });
  }
}
api.runtime.onConnect.addListener(port => {
  if (!question || port.name !== `dexterity-ask:${question.id}`) { port.disconnect(); return; }
  const { resolve } = question;
  question.port = port;
  port.onMessage.addListener(msg => resolve(msg.answer));
  port.onDisconnect.addListener(() => resolve('moved'));
});
async function pursue(session, { goal, limit, from, each, lock }, ask, signal) {
  let end;
  try {
    end = await runGoal({
      goal, limit, from, each, ask, page, signal, emit: (type, data) => toPanel(type, data), settle: () => call('settle'),
      perform: (line, target, shown) => session.perform(line, { target, shown }),
      pressed: () => { const p = press; press = null; return p; },
      person: (op, data) => person(op, data, lock, signal),
    });
  } catch (e) {
    if (signal.aborted) return; // stopped: the session has said why
    end = { done: false, reason: e.message || String(e) };
  }
  session.end(end.done ? end.reason : end.reason === STOPPED ? 'stopped by the user' : `goal not reached: ${end.reason}`);
}

const own = api.runtime.getURL('');
api.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.to !== 'offscreen') return;
  // the scripts in the page of the run report a press (page.js) and the size of the tint (overlay.js)
  if (msg.type === 'press' || msg.type === 'view') {
    if (!session || (sender.tab && sender.tab.id !== session.opts.tabId)) return;
    if (msg.type === 'press') press = msg; else session.setView(msg);
    return;
  }
  if (sender.url && !sender.url.startsWith(own)) return;
  const answer = job => { job.then(value => reply({ ok: true, value }), e => reply({ ok: false, error: String(e.message || e) })); return true; };
  if (msg.type === 'load') return answer(load('engine').then(e => e.loadMs));
  if (msg.type === 'load-planner') return answer(load('planner').then(p => p.info));
  if (msg.type === 'run') {
    return answer((async () => {
      const eng = msg.capture === 'none' ? null : await load('engine');
      const brain = msg.goal ? await load('planner') : null, over = new AbortController();
      if (stopped === msg.runId) throw new Error('stopped');
      if (session) throw new Error('a session is already running');
      press = null;
      session = new Session({ preview: true, open: !!brain, ...msg }, eng, event => {
        if (event.type === 'ended') { session = null; stopped = msg.runId; over.abort(); refresh(); }
        return post(event);
      });
      try { await session.start(); } catch (e) { log(`run failed: ${e.message || e}`); session?.end(`failed: ${e.message || e}`); throw e; }
      if (brain && session) pursue(session, msg, brain.ask, over.signal);
    })());
  }
  if (msg.type === 'frame') {
    const active = session;
    if (!active || active.opts.runId !== msg.runId) return;
    active.source.pushImage(msg.data, msg.mime, msg.time).then(() => reply(true), error => {
      reply(false);
      active.end(`failed to decode frame: ${error.message || error}`);
    });
    return true;
  }
  if (msg.type === 'resized') { if (session?.opts.runId === msg.runId) session.resized(msg.width, msg.height); return; }
  if (msg.type === 'stop') { stopped = msg.runId; if (session?.opts.runId === msg.runId) session.end(msg.reason || 'stopped'); return; }
  if (msg.type === 'status') { reply({ loaded: !!models.engine, running: !!session, info: models.engine?.info, sample: models.engine?.sample, planner: models.planner?.info, downloads: downloads.state }); return; }
  if (msg.type === 'download') { downloads.start(msg.store, msg.url, msg.strict); reply({ ok: true }); return; }
  if (msg.type === 'download-stop') { downloads.stop(msg.store); reply({ ok: true }); return; }
  // Release the devices and all cached plans. Only the panel can delete the files.
  if (msg.type === 'unload') {
    const error = session ? 'a run is active' : loading.engine || loading.planner ? 'The model is loading.' : null;
    if (!error) { unload('engine'); unload('planner'); }
    reply({ ok: !error, error });
  }
});

globalThis.dexterity = { load, get session() { return session; }, get engine() { return models.engine; }, get planner() { return models.planner; } };

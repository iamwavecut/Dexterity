// The Chromium offscreen document owns the engine, the planner and the active session.
import { Session } from './session.js';
import { createEngine, createPlanner } from './engine.js';
import { runGoal } from './task.js';
const api = globalThis.browser ?? globalThis.chrome;
const post = msg => api.runtime.sendMessage(msg).catch(() => {});
const toPanel = (type, data = {}) => post({ to: 'panel', type, ...data });
const log = text => { console.log(text); toPanel('log', { text }); };

// A model on a lost GPU device (driver reset, sleep, no memory) is gone: end the run, load it anew next time.
function watch(model, forget) {
  model.gpu.device.lost.then(({ reason }) => {
    if (reason === 'destroyed') return;
    forget();
    session?.end('failed: the GPU was reset. Start again.');
  });
  return model;
}

let engine = null; // { gpu, model, builder, loadMs }
let loading = null;
let session = null;

async function loadEngine() {
  if (engine) return engine;
  loading ??= createEngine(toPanel);
  try { return engine = watch(await loading, () => { engine = null; }); } finally { loading = null; }
}

let planner = null, plannerLoading = null; // { gpu, ask, info }
async function loadPlanner() {
  if (planner) return planner;
  plannerLoading ??= createPlanner(toPanel);
  try { return planner = watch(await plannerLoading, () => { planner = null; }); } finally { plannerLoading = null; }
}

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
async function pursue(session, { goal, limit, lock }, ask, signal) {
  let end;
  try {
    end = await runGoal({
      goal, limit, ask, page, signal, emit: (type, data) => toPanel(type, data), settle: () => call('settle'),
      perform: (line, target, shown) => session.perform(line, { target, shown }),
      pressed: () => { const p = press; press = null; return p; },
      person: (op, data) => person(op, data, lock, signal),
    });
  } catch (e) {
    if (signal.aborted) return; // stopped: the session has said why
    end = { done: false, reason: e.message || String(e) };
  }
  session.end(end.done ? end.reason : `goal not reached: ${end.reason}`);
}

api.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'load') { loadEngine().then(e => reply({ ok: true, ms: e.loadMs }), e => reply({ ok: false, error: String(e.message || e) })); return true; }
  if (msg.type === 'load-planner') { loadPlanner().then(p => reply({ ok: true, info: p.info }), e => reply({ ok: false, error: String(e.message || e) })); return true; }
  if (msg.type === 'press') { press = msg; return; }
  if (msg.type === 'run') {
    (async () => {
      const eng = msg.capture === 'none' ? null : await loadEngine();
      const brain = msg.goal ? await loadPlanner() : null, over = new AbortController();
      if (session) throw new Error('a session is already running');
      session = new Session({ preview: true, open: !!brain, ...msg }, eng, event => {
        if (event.type === 'ended') { session = null; over.abort(); }
        return post(event);
      });
      await session.start();
      if (brain && session) pursue(session, msg, brain.ask, over.signal);
    })().then(() => reply({ ok: true }), e => { log(`run failed: ${e.message || e}`); session?.end(`failed: ${e.message || e}`); post({ to: 'background', type: 'ended', reason: String(e.message || e) }); reply({ ok: false, error: String(e.message || e) }); });
    return true;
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
  if (msg.type === 'view') { session?.setView(msg); return; }
  if (msg.type === 'stop') { session?.end(msg.reason || 'stopped'); return; }
  if (msg.type === 'status') { reply({ loaded: !!engine, running: !!session, info: engine?.info, sample: engine?.sample, planner: planner?.info }); return; }
  // Release the device and all cached plans. Only the panel can delete the file.
  if (msg.type === 'unload') {
    if (session) { reply({ ok: false, error: 'a run is active' }); return; }
    if (loading || plannerLoading) { reply({ ok: false, error: 'The model is loading.' }); return; }
    try { engine?.gpu.device.destroy(); planner?.gpu.device.destroy(); }
    catch (e) { reply({ ok: false, error: String(e.message || e) }); return; }
    engine = planner = null;
    toPanel('unloaded');
    reply({ ok: true });
    return;
  }
});

globalThis.dexterity = { loadEngine, get session() { return session; }, get engine() { return engine; } };

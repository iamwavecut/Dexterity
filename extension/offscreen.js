// The Chromium offscreen document owns the engine and the active session.
import { Session } from './session.js';
import { createEngine } from './engine.js';
const api = globalThis.browser ?? globalThis.chrome;
const post = msg => api.runtime.sendMessage(msg).catch(() => {});
const toPanel = (type, data = {}) => post({ to: 'panel', type, ...data });
const log = text => { console.log(text); toPanel('log', { text }); };

let engine = null; // { gpu, model, builder, loadMs }
let loading = null;
let session = null;

async function loadEngine() {
  if (engine) return engine;
  loading ??= createEngine(toPanel);
  try { engine = await loading; return engine; } finally { loading = null; }
}

api.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'load') { loadEngine().then(e => reply({ ok: true, ms: e.loadMs }), e => reply({ ok: false, error: String(e.message || e) })); return true; }
  if (msg.type === 'run') {
    (async () => {
      const eng = msg.capture === 'none' ? null : await loadEngine();
      if (session) throw new Error('a session is already running');
      session = new Session({ preview: true, ...msg }, eng, event => {
        if (event.type === 'ended') session = null;
        return post(event);
      });
      await session.start();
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
  if (msg.type === 'status') { reply({ loaded: !!engine, running: !!session, info: engine?.info, sample: engine?.sample }); return; }
  // Release the device and all cached plans. Only the panel can delete the file.
  if (msg.type === 'unload') {
    if (session) { reply({ ok: false, error: 'a run is active' }); return; }
    if (loading) { reply({ ok: false, error: 'The model is loading.' }); return; }
    try { engine?.gpu.device.destroy(); }
    catch (e) { reply({ ok: false, error: String(e.message || e) }); return; }
    engine = null;
    toPanel('unloaded');
    reply({ ok: true });
    return;
  }
});

globalThis.dexterity = { loadEngine, get session() { return session; }, get engine() { return engine; } };

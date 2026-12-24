// Service worker: owns the debugger session of the target tab (input, viewport, CDP screencast,
// input lock), the overlay (cursor and edge tint), and the offscreen document that runs the model
// and the 30 Hz play loop. Messages carry `to` ('background' | 'offscreen' | 'panel') and `type`.
// It also keeps the run history and brings the person's synced data in (data.js).

import { HIDDEN, addRun, hideSecrets, pull, onSyncChanged } from './data.js';
import { keysOf, keyEvents, scriptLine, WHEEL_LINE_PX } from './lines.js';
import { pickDance } from './fun.js';
const api = globalThis.browser ?? globalThis.chrome;

const LINE_PX = 40; // CSS pixels per scroll tick (one wheel line)
// the reasons with which the last line of a run ends done; the ends that make the mouse facepalm
const LINE_DONE = /^(goal reached|clicked|complete|typed|key pressed|scrolled|waited|danced|model status: complete)/;
const LINE_FAILED = /^(goal not reached|time limit|failed|line \d+ failed|model status: impossible)/;
// the content scripts of the overlay, in order (one file per executeScript call: with two files in
// one call Chrome ran only the last one)
const OVERLAY_FILES = ['mouse.js', 'mascot.js', 'overlay.js'];
// at the end of a run the mouse stands up at the last pointer: a dance when every line went through,
// a facepalm when a line failed; then the overlay fades out
const END_DANCE_MS = 2200, END_FACEPALM_MS = 1600;
const DOUBLE_CLICK_MS = 500, DOUBLE_CLICK_PX = 4;
// cursor modes (see overlay.js): what the person sees; the model sees the standard arrow in all of them
const CURSORS = ['dexter', 'arrow', 'hidden'];
// Edge tint of a locked tab: one colour, alpha falls from the edge to 0 over the last stop (CSS px).
// The offscreen document removes it from the model frames with the same numbers.
const TINT = { color: [232, 80, 143], stops: [[0, 0.38], [6, 0.24], [14, 0.1], [24, 0.03], [32, 0]] };
let run = null; // { tabId, capture, cursor, lock, mouse, queue, record, show, pointer }

if (api.sidePanel?.setPanelBehavior) {
  api.runtime.onInstalled.addListener(() => api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}));
  api.runtime.onStartup.addListener(() => api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}));
} else if (api.sidebarAction) {
  api.action.onClicked.addListener(() => { api.sidebarAction.open(); });
}
api.runtime.onStartup.addListener(() => pull().catch(() => {}));
api.storage.onChanged.addListener((changes, area) => { if (area === 'sync') onSyncChanged(changes).catch(() => {}); });

const post = msg => api.runtime.sendMessage(msg).catch(() => {});
const log = text => post({ to: 'panel', type: 'log', text });

// The toolbar icon blinks now and then while a run goes on, as the mouse does (icons/: made by
// tools/make_brand.mjs).
const ICON = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' }, ICON_BLINK = { 16: 'icons/blink-16.png', 32: 'icons/blink-32.png' };
let blinkTimer = 0;
function blinkIcon(on) {
  clearTimeout(blinkTimer); blinkTimer = 0;
  if (!on) { api.action.setIcon({ path: ICON }).catch(() => {}); return; }
  const next = () => {
    blinkTimer = setTimeout(() => {
      api.action.setIcon({ path: ICON_BLINK }).catch(() => {});
      blinkTimer = setTimeout(() => { api.action.setIcon({ path: ICON }).catch(() => {}); next(); }, 160);
    }, 2500 + Math.random() * 2500);
  };
  next();
}

async function ensureOffscreen() {
  if (!api.offscreen?.createDocument) throw new Error('This browser cannot create an offscreen document.');
  if (await api.offscreen.hasDocument?.()) return;
  await api.offscreen.createDocument({
    url: 'offscreen.html', reasons: ['USER_MEDIA', 'WORKERS'],
    justification: 'Runs the Dexter-1 model on WebGPU and reads the captured tab video.',
  });
}

const cdp = (method, params = {}) => api.debugger.sendCommand({ tabId: run.tabId }, method, params);

// A locked tab ignores all input, the person's and ours (Input.setIgnoreInputEvents), so the lock
// opens only while our events go out.
async function dispatch(events, method = 'Input.dispatchMouseEvent') {
  if (run.lock) await cdp('Input.setIgnoreInputEvents', { ignore: false });
  try { for (const e of events) await cdp(method, e); }
  finally { if (run.lock) await cdp('Input.setIgnoreInputEvents', { ignore: true }); }
}

// Lines without the model (lines.js): typing and keys into the focused element, wheel at the pointer.
// They wait in the queue of the mouse commands, so the events keep their order. A key goes every
// KEY_GAP_MS, a wheel line every WHEEL_GAP_MS, so that the person sees the page follow.
const KEY_GAP_MS = 45, WHEEL_GAP_MS = 35;
const pause = ms => new Promise(r => setTimeout(r, ms));
function runLine(action) {
  const r = run;
  const job = r.queue.then(async () => {
    if (action.kind === 'scroll') {
      const [x, y] = r.pointer ?? [0, 0];
      let left = Math.abs(action.dx || action.dy);
      const sign = Math.sign(action.dx || action.dy);
      while (left > 0 && run === r) {
        const d = sign * Math.min(WHEEL_LINE_PX, left);
        left -= Math.abs(d);
        await dispatch([{ type: 'mouseWheel', x, y, deltaX: action.dx ? d : 0, deltaY: action.dy ? d : 0 }]);
        await pause(WHEEL_GAP_MS);
      }
      return;
    }
    for (const key of keysOf(action)) {
      if (run !== r) throw new Error('the run ended');
      await dispatch(keyEvents(key), 'Input.dispatchKeyEvent');
      await pause(KEY_GAP_MS);
    }
  });
  r.queue = job.catch(e => log(`keys failed: ${e.message || e}`));
  return job;
}

// Ordered dispatch of one mouse command (see player.js MousePolicy): move, button edges, scroll.
// The overlay hears of it first, so that the cursor starts to move with the page. In smooth motion
// (`glide`) the overlay already glides along the path and takes only the button changes.
function applyMouse(c) {
  const m = run.mouse;
  run.queue = run.queue.then(async () => {
    if (run.cursor !== 'hidden') {
      const press = c.left && !m.left ? 'left' : c.right && !m.right ? 'right' : null;
      const release = !c.left && m.left ? 'left' : !c.right && m.right ? 'right' : null;
      api.tabs.sendMessage(run.tabId, { type: 'dexter-cursor', x: c.x, y: c.y, until: c.until, rest: c.rest, popUntil: c.popUntil, burstUntil: c.burstUntil, press, release, glide: !!c.glide }).catch(() => {});
    }
    run.pointer = [c.x, c.y];
    const held = m.left ? 'left' : m.right ? 'right' : 'none';
    const events = [{ type: 'mouseMoved', x: c.x, y: c.y, button: held, buttons: (m.left ? 1 : 0) | (m.right ? 2 : 0) }];
    for (const [key, name] of [['left', 'left'], ['right', 'right']]) {
      if (c[key] === m[key]) continue;
      if (c[key]) {
        const now = performance.now(), p = m.lastPress;
        const count = p && p.button === name && now - p.t < DOUBLE_CLICK_MS && Math.hypot(c.x - p.x, c.y - p.y) <= DOUBLE_CLICK_PX ? p.count + 1 : 1;
        m.lastPress = { button: name, t: now, x: c.x, y: c.y, count };
        m[key] = true;
        events.push({ type: 'mousePressed', x: c.x, y: c.y, button: name, buttons: (m.left ? 1 : 0) | (m.right ? 2 : 0), clickCount: count });
      } else {
        m[key] = false;
        events.push({ type: 'mouseReleased', x: c.x, y: c.y, button: name, buttons: (m.left ? 1 : 0) | (m.right ? 2 : 0), clickCount: m.lastPress?.count ?? 1 });
      }
    }
    if (c.scrollTicks) events.push({ type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY: -c.scrollTicks * LINE_PX });
    await dispatch(events);
  }).catch(e => log(`input failed: ${e.message || e}`));
}

// Screencast frame formats (the fallback when tab video is not allowed): JPEG q50 is what the
// reference Dexter client sends to its server.
const FRAME_FORMATS = { jpeg50: { format: 'jpeg', quality: 50, mime: 'image/jpeg' }, webp100: { format: 'webp', quality: 100, mime: 'image/webp' }, png: { format: 'png', mime: 'image/png' } };

// instructions: [{ text, endRule }] to run one after another (or one instruction with endRule).
// cursor: see CURSORS. theme, size: the colour and size multiplier of the Dexterity mouse (THEMES and
// SIZES in mouse.js).
// motion: 'smooth' (the Dexterity mouse glides; the model's clock runs slower, see offscreen.js) or
// 'real' (the model's clock is the wall clock; the mouse runs between the rows).
// lock: tint the tab edges and ignore the person's input during the run.
// target: [x, y, width, height] in CSS px of the control that the line is about, when the caller
// knows it (the planner). A press outside it moves to its nearest inside point.
// goal: a task in the person's words instead of lines. The offscreen document runs the planner (task.js),
// which looks at the page through the 'page' message and performs its lines one by one, for at most
// `limit` actions.
// debugFrames: send the model's input frames of every step to the panel (tests).
async function start({ tabId, instruction, instructions = null, capture = 'tab', frames = 'jpeg50', endRule = 'release', maxSeconds = 60, cursor = 'dexter', theme = 'pink', size = 2.5, motion = 'smooth', inference = 'full', lock = true, debugFrames = false, target = null, goal = null, limit = 20 }) {
  // Reject unsupported runs before touching the tab or setting any run state.
  if (!api.debugger?.attach) throw new Error('Tab control requires trusted input. This browser has no debugger API. See issue #7.');
  if (run) throw new Error('a run is already active');
  if (!CURSORS.includes(cursor)) throw new Error(`cursor must be one of ${CURSORS.join(', ')}`);
  const tab = await api.tabs.get(tabId);
  const fmt = FRAME_FORMATS[frames] || FRAME_FORMATS.jpeg50;
  const lines = goal ? [] : (instructions?.length ? instructions.map(i => i.text) : [instruction]).filter(Boolean);
  if (lines.length && lines.every(line => scriptLine(line))) capture = 'none';
  // the entry of the run history (data.js); the offscreen document's messages fill in the rest
  const record = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, at: Date.now(), url: tab.url || '', title: tab.title || '', lines, done: 0, ...(goal && { goal: hideSecrets(goal) }) };
  run = { tabId, capture, cursor, lock, mime: fmt.mime, mouse: { left: false, right: false }, queue: Promise.resolve(), record };
  try {
    await api.debugger.attach({ tabId }, '1.3');
    // attaching shows the "started debugging" bar, which shrinks the view: wait until the size holds
    if (lock) await cdp('Input.setIgnoreInputEvents', { ignore: true });
    const measure = async () => JSON.parse((await cdp('Runtime.evaluate', { expression: 'JSON.stringify([innerWidth, innerHeight, devicePixelRatio])', returnByValue: true })).result.value);
    const attachedAt = performance.now();
    let [width, height, dpr] = await measure();
    for (let same = 0; same < 2 || performance.now() - attachedAt < 400;) {
      if (performance.now() - attachedAt > 2000) break;
      await new Promise(r => setTimeout(r, 100));
      const [w, h, d] = await measure();
      same = w === width && h === height ? same + 1 : 0;
      [width, height, dpr] = [w, h, d];
    }
    const overlay = cursor !== 'hidden' || lock;
    if (overlay) for (const file of OVERLAY_FILES) await api.scripting.executeScript({ target: { tabId }, files: [file] });
    await ensureOffscreen();
    let streamId = null;
    if (capture === 'tab') {
      // raw frames, nothing encodes or decodes them; needs the extension to be invoked on this tab
      // (the toolbar icon that opens the side panel); fall back to the screencast
      try {
        if (!api.tabCapture?.getMediaStreamId) throw new Error('tabCapture API is not available');
        streamId = await api.tabCapture.getMediaStreamId({ targetTabId: tabId });
      }
      catch (e) { log(`tab video unavailable (${e.message || e}); using the CDP screencast`); capture = run.capture = 'cdp'; }
    }
    // Page events tell when a new document replaces the overlay (see reshow)
    await cdp('Page.enable');
    if (capture === 'cdp') {
      await cdp('Page.startScreencast', { format: fmt.format, ...(fmt.quality ? { quality: fmt.quality } : {}), maxWidth: width, maxHeight: height, everyNthFrame: 1 });
    }
    log(`tab ${tabId} "${tab.title}" ${width}x${height} css px (dpr ${dpr}), capture ${capture}${capture === 'cdp' ? ` ${frames}` : ''}`);
    // The overlay is part of the page and so of the captured frames: in 'arrow' mode its arrow is the
    // cursor that the model sees; otherwise the offscreen document draws the arrow into the frames
    // and removes the tint.
    const startXY = [Math.round(width / 2), Math.round(height / 2)];
    const tint = lock ? TINT : null;
    const shown = overlay ? await api.tabs.sendMessage(tabId, { type: 'dexter-cursor', mode: cursor === 'hidden' ? 'none' : cursor, theme, size, x: startXY[0], y: startXY[1], tint }).catch(() => null) : null;
    if (tint && !shown?.view) log('the tint did not show (no overlay in this page)');
    if (overlay) Object.assign(run, { show: { mode: cursor === 'hidden' ? 'none' : cursor, theme, size, tint: shown?.view ? tint : null }, pointer: startXY });
    const answer = await api.runtime.sendMessage({ to: 'offscreen', type: 'run', runId: record.id, instruction, instructions, goal, limit, lock, width, height, streamId, capture, endRule, maxSeconds, start: startXY, cursor, motion, inference: inference === 'fast' ? 'fast' : 'full', tint: shown?.view ? tint : null, view: shown?.view ?? null, debugFrames, target });
    if (!answer?.ok) throw new Error(answer?.error || 'the offscreen document did not answer');
    blinkIcon(true);
  } catch (e) {
    await cleanup(`start failed: ${e.message || e}`);
    throw e;
  }
}

// ---------- The planner's hands on the page (page.js) ----------
async function pageCall(op, args) {
  const target = { tabId: run.tabId };
  const call = async () => (await api.scripting.executeScript({ target, args: [op, args],
    func: (op, args) => (globalThis.DexterityPage ? { value: globalThis.DexterityPage[op](...args) ?? null } : null) }))[0]?.result;
  const first = await call();
  if (first) return first.value;
  await api.scripting.executeScript({ target, files: ['page.js'] });
  const second = await call();
  if (!second) throw new Error('the page did not answer');
  return second.value;
}
// A click can start a navigation: give it a moment, then wait for the tab to load.
async function settle() {
  const r = run;
  await pause(500);
  for (let i = 0; i < 150 && run === r && (await api.tabs.get(r.tabId)).status !== 'complete'; i++) await pause(100);
  await pause(300);
}
// While a question waits, the page takes the person's input.
async function setLock(on) {
  run.lock = on;
  await cdp('Input.setIgnoreInputEvents', { ignore: on });
}

async function cleanup(reason) {
  if (!run) return;
  const { tabId, capture, lock, cursor } = run;
  blinkIcon(false);
  const ok = LINE_DONE.test(reason), failed = LINE_FAILED.test(reason);
  const dance = ok ? await pickDance({ win: true }).catch(() => 'floss') : null;
  await run.queue.catch(() => {});
  try {
    if (run.record?.goal) await pageCall('arm', [-1]).catch(() => {}); // the next press is the person's
    if (lock) await cdp('Input.setIgnoreInputEvents', { ignore: false }).catch(() => {});
    const m = run.mouse;
    for (const [key, name] of [['left', 'left'], ['right', 'right']]) if (m[key]) await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 0, y: 0, button: name, buttons: 0, clickCount: 1 }).catch(() => {});
    if (capture === 'cdp') await cdp('Page.stopScreencast').catch(() => {});
  } finally {
    // the mouse dances (or facepalms) where it stopped, then fades; an arrow stays a moment after a
    // click, so the person sees where it clicked
    const now = Date.now();
    if (cursor === 'dexter' && (ok || failed)) api.tabs.sendMessage(tabId, { type: 'dexter-cursor', pose: { clip: dance || 'facepalm', from: now, until: now + (ok ? END_DANCE_MS : END_FACEPALM_MS), then: 'hide' } }).catch(() => {});
    else api.tabs.sendMessage(tabId, { type: 'dexter-cursor', hide: true, linger: /^clicked/.test(reason) ? 1500 : 0 }).catch(() => {});
    await api.debugger.detach({ tabId }).catch(() => {});
    const record = run.record;
    run = null;
    if (record) addRun({ ...record, reason, done: LINE_DONE.test(reason) ? record.lines.length : record.done }).catch(e => log(`history: ${e.message || e}`));
    post({ to: 'panel', type: 'ended', reason, dance, failed });
  }
}

// A new document in the tab (a link, a form, a reload) has no overlay. Until it is back, the frames
// have no tint to remove (a 0x0 view for the offscreen document); then the overlay is injected again,
// shows the mouse at the pointer and the tint, and the offscreen document gets the tint's new view.
async function reshow() {
  const r = run;
  if (!r?.show) return;
  try {
    for (const file of OVERLAY_FILES) await api.scripting.executeScript({ target: { tabId: r.tabId }, files: [file] });
    if (run !== r) return;
    const shown = await api.tabs.sendMessage(r.tabId, { type: 'dexter-cursor', ...r.show, x: r.pointer[0], y: r.pointer[1] });
    if (shown?.view) post({ to: 'offscreen', type: 'view', ...shown.view });
    log('new page: the overlay is back');
  } catch (e) { log(`new page: no overlay (${e.message || e})`); }
}

// Acknowledge capture immediately, but never queue a stream of large messages
// in the offscreen document. Keep only the latest image during a decode.
async function forwardFrame(r, params) {
  r.pendingFrame = params;
  if (r.decoding) return;
  r.decoding = true;
  while (run === r && r.pendingFrame) {
    const { data, metadata } = r.pendingFrame;
    r.pendingFrame = null;
    await post({ to: 'offscreen', type: 'frame', runId: r.record.id, data, mime: r.mime, time: metadata?.timestamp });
  }
  r.decoding = false;
}

if (api.debugger?.onEvent) api.debugger.onEvent.addListener((source, method, params) => {
  if (!run || source.tabId !== run.tabId) return;
  if (method === 'Page.screencastFrame' && run.capture === 'cdp') {
    api.debugger.sendCommand(source, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    forwardFrame(run, params);
  } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
    if (run.show?.tint) post({ to: 'offscreen', type: 'view', w: 0, h: 0, at: Date.now() });
    if (params.type === 'BackForwardCacheRestore') reshow(); // the old document, no DOMContentLoaded
  } else if (method === 'Page.domContentEventFired') reshow();
});

if (api.debugger?.onDetach) api.debugger.onDetach.addListener((source, reason) => {
  if (run && source.tabId === run.tabId) {
    blinkIcon(false);
    post({ to: 'offscreen', type: 'stop', reason: `debugger detached: ${reason}` });
    run = null;
    post({ to: 'panel', type: 'ended', reason: `debugger detached: ${reason}` });
  }
});

api.runtime.onMessage.addListener((msg, sender, reply) => {
  // the offscreen document's reports to the panel also fill in the history entry of the run
  if (msg.to === 'panel' && run?.record) {
    if (msg.type === 'instruction') { run.record.done = msg.index; if (run.record.goal) run.record.lines[msg.index] = msg.text; }
    if (msg.type === 'secret' && run.record.goal) { // a text of the goal went into a password field
      run.record.goal = run.record.goal.replaceAll(msg.text, HIDDEN);
      api.storage.local.get('goal').then(({ goal }) => goal && api.storage.local.set({ goal: goal.replaceAll(msg.text, HIDDEN) }));
    }
    if (msg.type === 'summary') Object.assign(run.record, { steps: msg.steps, seconds: msg.seconds, medianMs: msg.medianMs });
  }
  if (msg.to !== 'background') return;
  if (msg.type === 'start') { start(msg).then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e.message || e) })); return true; }
  if (msg.type === 'stop') { post({ to: 'offscreen', type: 'stop', reason: 'stopped by the user' }); return; }
  if (msg.type === 'mouse' && run) { applyMouse(msg.command); return; }
  if (msg.type === 'keys') {
    if (!run) { reply({ ok: false, error: 'no run' }); return; }
    runLine(msg.action).then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e.message || e) }));
    return true;
  }
  if (['page', 'settle', 'lock'].includes(msg.type)) {
    if (!run) { reply({ ok: false, error: 'no run' }); return; }
    const job = msg.type === 'page' ? pageCall(msg.op, msg.args) : msg.type === 'settle' ? settle() : setLock(msg.on);
    job.then(value => reply({ ok: true, value }), e => reply({ ok: false, error: String(e.message || e) }));
    return true;
  }
  // a Wait or Dance line: the mouse stands up at the pointer from `from` to `until` (epoch ms)
  if (msg.type === 'pose' && run) {
    const r = run;
    (msg.clip === 'pick' ? pickDance() : Promise.resolve(msg.clip)).then(clip => {
      if (run !== r) return;
      if (r.cursor === 'dexter') api.tabs.sendMessage(r.tabId, { type: 'dexter-cursor', pose: { clip, from: msg.from, until: msg.until, then: 'cursor' } }).catch(() => {});
      post({ to: 'panel', type: 'pose', clip, ms: msg.until - msg.from });
    });
    return;
  }
  if (msg.type === 'path' && run) { if (run.cursor === 'dexter') api.tabs.sendMessage(run.tabId, { type: 'dexter-cursor', path: msg.path, cut: msg.cut }).catch(() => {}); return; }
  if (msg.type === 'theme') { if (run && run.cursor === 'dexter') api.tabs.sendMessage(run.tabId, { type: 'dexter-cursor', theme: msg.theme, size: msg.size }).catch(() => {}); return; }
  if (msg.type === 'ended') { cleanup(msg.reason); return; }
  if (msg.type === 'ensure-offscreen') { ensureOffscreen().then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e) })); return true; }
  if (msg.type === 'state') { reply({ running: !!run, tabId: run?.tabId ?? null }); return; }
});

// test hook (Playwright drives the worker directly)
globalThis.dexterity = { start, cleanup, ensureOffscreen, get run() { return run; } };

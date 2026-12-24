// Service worker: owns the debugger session of the target tab (input, viewport, CDP screencast,
// input lock), the overlay (cursor and edge tint), and the offscreen document that runs the model
// and the 30 Hz play loop. Messages carry `to` ('background' | 'offscreen' | 'panel') and `type`.
// It also keeps the run history and brings the person's synced data in (data.js).

import { addRun, pull, onSyncChanged } from './data.js';
import { HIDDEN, hideSecrets, leadingAddress } from './goal.js';
import { DONE, keysOf, keyEvents, scriptLine, WHEEL_LINE_PX } from './lines.js';
import { pickDance } from './fun.js';
const api = globalThis.browser ?? globalThis.chrome;

const LINE_PX = 40; // CSS pixels per scroll tick (one wheel line)
// the ends that make the mouse facepalm
const LINE_FAILED = /^(goal not reached|time limit|failed|start failed|step failed|line \d+ failed|model status: impossible)/;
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
// The run, from Start to the end of its cleanup: { tabId, record (data.js), capture, cursor, lock (the
// state of the input lock), mouse, queue, size (the view in CSS px), show, pointer, attached, session (the
// offscreen document has it), asking (a question waits on the page), ui (for a panel that opens later),
// ending (the promise of its cleanup) }
let run = null;

// The click on the icon has to come here: a panel that the browser opens by itself does not count as the
// person's call of the extension on this tab, and without that there is no tab video.
if (api.sidePanel?.setPanelBehavior) {
  const own = () => api.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  api.runtime.onInstalled.addListener(own); api.runtime.onStartup.addListener(own);
  api.action.onClicked.addListener(tab => { api.sidePanel.open({ windowId: tab.windowId }).catch(() => {}); });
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

let opening = null; // the offscreen document while it loads: it exists, but takes no messages yet
async function ensureOffscreen() {
  if (!api.offscreen?.createDocument) throw new Error('This browser cannot create an offscreen document.');
  if (!opening && await api.offscreen.hasDocument?.()) return opening;
  opening ??= api.offscreen.createDocument({
    url: 'offscreen.html', reasons: ['USER_MEDIA', 'WORKERS'],
    justification: 'Runs the models on WebGPU, reads the captured tab video and downloads the weights.',
  }).finally(() => { opening = null; });
  await opening;
}

// What the toolbar icon says to a person who closed the panel: '?' a question waits, then the end of the run.
const badge = text => {
  api.action.setBadgeText({ text });
  if (text) api.action.setBadgeBackgroundColor({ color: text === '!' ? '#b42318' : '#c2417f' });
};

const pause = ms => new Promise(r => setTimeout(r, ms));
// A dialog of the page, or a page that still loads, can hold a call for as long as it likes.
const within = (job, ms) => Promise.race([job.catch(() => {}), pause(ms)]);
const cdp = (r, method, params = {}) => api.debugger.sendCommand({ tabId: r.tabId }, method, params);
const inject = (r, file) => api.scripting.executeScript({ target: { tabId: r.tabId }, injectImmediately: true, files: [file] });

// A locked tab ignores all input, the person's and ours (Input.setIgnoreInputEvents), so the lock
// opens only while our events go out.
async function dispatch(r, events, method = 'Input.dispatchMouseEvent') {
  if (r.lock) await cdp(r, 'Input.setIgnoreInputEvents', { ignore: false });
  try { for (const e of events) await cdp(r, method, e); }
  finally { if (r.lock) await cdp(r, 'Input.setIgnoreInputEvents', { ignore: true }); }
}

// Lines without the model (lines.js): typing and keys into the focused element, wheel at the pointer.
// They wait in the queue of the mouse commands, so the events keep their order. A key goes every
// KEY_GAP_MS, a wheel line every WHEEL_GAP_MS, so that the person sees the page follow.
const KEY_GAP_MS = 45, WHEEL_GAP_MS = 35;
function runLine(action) {
  const r = run;
  const job = r.queue.then(async () => {
    if (action.kind === 'scroll') {
      const [x, y] = r.pointer ?? [0, 0];
      let left = Math.abs(action.dx || action.dy);
      const sign = Math.sign(action.dx || action.dy);
      while (left > 0 && !r.ending) {
        const d = sign * Math.min(WHEEL_LINE_PX, left);
        left -= Math.abs(d);
        await dispatch(r, [{ type: 'mouseWheel', x, y, deltaX: action.dx ? d : 0, deltaY: action.dy ? d : 0 }]);
        await pause(WHEEL_GAP_MS);
      }
      return;
    }
    for (const key of keysOf(action)) {
      if (r.ending) throw new Error('the run ended');
      await dispatch(r, keyEvents(key), 'Input.dispatchKeyEvent');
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
  const r = run, m = r.mouse;
  r.queue = r.queue.then(async () => {
    if (r.cursor !== 'hidden') {
      const press = c.left && !m.left ? 'left' : c.right && !m.right ? 'right' : null;
      const release = !c.left && m.left ? 'left' : !c.right && m.right ? 'right' : null;
      api.tabs.sendMessage(r.tabId, { type: 'dexter-cursor', x: c.x, y: c.y, until: c.until, rest: c.rest, popUntil: c.popUntil, burstUntil: c.burstUntil, press, release, glide: !!c.glide }).catch(() => {});
    }
    r.pointer = [c.x, c.y];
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
    await dispatch(r, events);
  }).catch(e => log(`input failed: ${e.message || e}`));
}

// Screencast frame formats (the fallback when tab video is not allowed): JPEG q50 is what the
// reference Dexter client sends to its server.
const FRAME_FORMATS = { jpeg50: { format: 'jpeg', quality: 50, mime: 'image/jpeg' }, webp100: { format: 'webp', quality: 100, mime: 'image/webp' }, png: { format: 'png', mime: 'image/png' } };

// ---------- The tab ----------
async function attach(r) {
  const target = { tabId: r.tabId };
  try { await api.debugger.attach(target, '1.3'); } catch (e) {
    // our session of an earlier run stays on a tab that went to a page extensions may not use (view-source:)
    if (!/already attached/i.test(e.message)) throw e;
    await api.debugger.detach(target).catch(() => {});
    await api.debugger.attach(target, '1.3');
  }
  r.attached = true;
}
// The view in CSS px and its pixel ratio.
const measure = async r => JSON.parse((await cdp(r, 'Runtime.evaluate', { expression: 'JSON.stringify([innerWidth, innerHeight, devicePixelRatio])', returnByValue: true })).result.value);
// The size after it held for a moment: attaching shows the "started debugging" bar, which shrinks the view.
async function steadySize(r) {
  const t0 = performance.now();
  let size = await measure(r);
  for (let same = 0; (same < 2 || performance.now() - t0 < 400) && performance.now() - t0 < 2000;) {
    await pause(100);
    const now = await measure(r);
    same = String(now) === String(size) ? same + 1 : 0;
    size = now;
  }
  return size;
}
// The view got another size: the side panel closed or opened, the window, the zoom. The session starts a
// new capture for it (session.js).
const SIZE_MS = 200;
function resized(r) {
  clearTimeout(r.resizing);
  r.resizing = setTimeout(async () => {
    const [width, height] = await measure(r).catch(() => []);
    if (!width || r.ending || (Math.abs(width - r.size[0]) <= 2 && Math.abs(height - r.size[1]) <= 2)) return;
    r.size = [width, height];
    post({ to: 'offscreen', type: 'resized', runId: r.record.id, width, height });
  }, SIZE_MS);
}

// Frames of the tab at this size, for the offscreen document: the id of a tab video (raw frames, nothing
// encodes them; the extension must have been invoked on this page: the toolbar icon that opens the side
// panel, and not after a change to another site), else the screencast of the debugger, also when the
// video does not start there (`capture`).
async function openCapture(r, width, height, capture = r.capture) {
  r.capture = capture;
  if (r.capture === 'none') return { capture: 'none', streamId: null };
  for (let tries = 0; r.capture === 'tab'; tries++) {
    try {
      if (!api.tabCapture?.getMediaStreamId) throw new Error('tabCapture API is not available');
      return { capture: 'tab', streamId: await api.tabCapture.getMediaStreamId({ targetTabId: r.tabId }) };
    } catch (e) {
      if (/active stream/i.test(e.message) && tries < 10) { await pause(100); continue; } // the one before still closes
      log(`tab video unavailable (${e.message || e}); using the CDP screencast`);
      r.capture = 'cdp';
    }
  }
  const { format, quality } = r.frames;
  if (r.casting) await cdp(r, 'Page.stopScreencast').catch(() => {});
  r.casting = true;
  await cdp(r, 'Page.startScreencast', { format, ...(quality ? { quality } : {}), maxWidth: width, maxHeight: height, everyNthFrame: 1 });
  return { capture: 'cdp', streamId: null };
}

// The address that a goal starts with. The tab goes there before anything else.
const OPEN_MS = 15000;
// Open the address that a goal starts with. A server that is not there, an answer without a page, a download or
// "Leave site?" can leave the tab on its old page or on an error page: there the goal must not go on.
async function openAddress(r, url) {
  const ask = (func, ...args) => within(api.scripting.executeScript({ target: { tabId: r.tabId }, injectImmediately: true, func, args }).then(([answer]) => answer.result), 3000);
  await ask(() => { globalThis.dexterityLeft = true; return 1; });
  await api.tabs.update(r.tabId, { url });
  const t0 = performance.now();
  await pause(300);
  while (!r.ending && performance.now() - t0 < OPEN_MS) {
    const tab = await api.tabs.get(r.tabId);
    if (tab.status === 'complete' && !tab.pendingUrl) break;
    await pause(100);
  }
  if (!r.ending && await ask(url => !globalThis.dexterityLeft || location.href === url, new URL(url).href) !== true) throw new Error('the address did not open');
}

// ---------- A run ----------
// instructions: [{ text, endRule }] to run one after another (or one instruction with endRule).
// cursor: see CURSORS. theme, size: the colour and size multiplier of the Dexterity mouse (THEMES and
// SIZES in mouse.js).
// motion: 'smooth' (the Dexterity mouse glides; the model's clock runs slower, see session.js) or
// 'real' (the model's clock is the wall clock; the mouse runs between the rows).
// lock: tint the tab edges and ignore the person's input during the run.
// target: [x, y, width, height] in CSS px of the control that the line is about, when the caller
// knows it (the planner). A press outside it moves to its nearest inside point.
// goal: a task in the person's words instead of lines. The offscreen document runs the planner (task.js),
// which looks at the page through the 'page' message and performs its lines one by one, for at most
// `limit` actions. An address that the goal starts with is opened first. each: the person allows every action.
// debugFrames: send the model's input frames of every step to the panel (tests).
async function start({ tabId, instruction, instructions = null, capture = 'tab', frames = 'jpeg50', endRule = 'release', maxSeconds = 60, cursor = 'dexter', theme = 'pink', size = 2.5, motion = 'smooth', inference = 'full', lock = true, debugFrames = false, target = null, goal = null, limit = 20, each = false }) {
  // Reject unsupported runs before touching the tab or setting any run state.
  if (!api.debugger?.attach) throw new Error('Tab control requires trusted input. This browser has no debugger API. See issue #7.');
  if (run) throw new Error('a run is already active');
  if (!CURSORS.includes(cursor)) throw new Error(`cursor must be one of ${CURSORS.join(', ')}`);
  const lines = goal ? [] : (instructions?.length ? instructions.map(i => i.text) : [instruction]).filter(Boolean);
  if (lines.length && lines.every(line => scriptLine(line))) capture = 'none';
  const address = goal ? leadingAddress(goal) : null, rest = address ? address.rest : goal;
  // the entry of the run history (data.js); the offscreen document's messages fill in the rest
  const record = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, at: Date.now(), url: '', title: '', lines, done: 0, ...(goal && { goal: hideSecrets(goal) }) };
  const r = run = { tabId, record, capture, cursor, lock: false, frames: FRAME_FORMATS[frames] || FRAME_FORMATS.jpeg50, mouse: { left: false, right: false }, queue: Promise.resolve(), size: [0, 0], ui: { actions: new Map(), last: null } };
  // Stop, and everything else that ends a run, can come between any two steps of this.
  const go = async job => { const value = await job; if (r.ending) throw new Error('stopped'); return value; };
  const engine = async (type, data = {}) => {
    const answer = await api.runtime.sendMessage({ to: 'offscreen', type, runId: record.id, ...data });
    if (!answer?.ok) throw new Error(answer?.error || 'the offscreen document did not answer');
  };
  badge('');
  try {
    const tab = await go(api.tabs.get(tabId));
    // the browser shows no address of a page that extensions may not use
    if (!address && !tab.url && !tab.pendingUrl) throw new Error('Cannot access this page');
    r.unkept = tab.incognito;
    Object.assign(record, { url: (address?.url ?? tab.url ?? '').split(/[?#]/)[0], title: address ? new URL(address.url).host : tab.title || '' });
    if (address) {
      r.began = true;
      const action = { to: 'panel', type: 'action', n: 0, kind: 'open', label: `Open ${new URL(address.url).host}`, by: 'goal', url: address.url };
      const tell = state => { tellPanel({ ...action, state }); };
      tell('now');
      await go(Promise.all([openAddress(r, address.url), rest && loadModels()]));
      tell('done');
      if (!rest) return void await cleanup('goal reached');
    } else if (capture !== 'none') await go(loadModels());
    // the models first: they take seconds, and until then the tab stays the person's
    async function loadModels() {
      await ensureOffscreen();
      await Promise.all([engine('load'), goal && engine('load-planner')]);
    }

    await go(attach(r));
    r.began = true;
    if (lock) { await go(cdp(r, 'Input.setIgnoreInputEvents', { ignore: true })); r.lock = true; }
    // Page events tell of a new document (see reshow), a dialog, another size, a new tab
    await go(cdp(r, 'Page.enable'));
    // Chrome holds back the pointer and the wheel of a tab that nobody sees, and paints no frames of it. This
    // keeps the page as if it were in front, until the debugger detaches.
    await go(cdp(r, 'Emulation.setFocusEmulationEnabled', { enabled: true }));
    const [width, height, dpr] = await go(steadySize(r));
    r.size = [width, height];
    const overlay = cursor !== 'hidden' || lock;
    if (overlay) for (const file of OVERLAY_FILES) await go(inject(r, file));
    await go(ensureOffscreen());
    const source = await go(openCapture(r, width, height));
    log(`tab ${tabId} "${tab.title}" ${width}x${height} css px (dpr ${dpr}), capture ${r.capture}${r.capture === 'cdp' ? ` ${frames}` : ''}`);
    // The overlay is part of the page and so of the captured frames: in 'arrow' mode its arrow is the
    // cursor that the model sees; otherwise the offscreen document draws the arrow into the frames
    // and removes the tint.
    const startXY = [Math.round(width / 2), Math.round(height / 2)];
    const tint = lock ? TINT : null;
    const shown = overlay ? await go(api.tabs.sendMessage(tabId, { type: 'dexter-cursor', mode: cursor === 'hidden' ? 'none' : cursor, theme, size, x: startXY[0], y: startXY[1], tint }).catch(() => null)) : null;
    if (tint && !shown?.view) log('the tint did not show (no overlay in this page)');
    if (overlay) Object.assign(r, { show: { mode: cursor === 'hidden' ? 'none' : cursor, theme, size, tint: shown?.view ? tint : null }, pointer: startXY });
    r.session = true;
    await go(engine('run', { tabId, instruction, instructions, goal: rest, limit, from: address ? 1 : 0, each, lock, width, height, ...source, endRule, maxSeconds, start: startXY, cursor, motion, inference: inference === 'fast' ? 'fast' : 'full', tint: shown?.view ? tint : null, view: shown?.view ?? null, debugFrames, target }));
    blinkIcon(true);
    resized(r); // it can have changed since it was measured
  } catch (e) {
    const known = !!r.ending, text = e.message || String(e); // Stop, or the session itself, has said why
    await (cleanup(`start failed: ${text}`, r) ?? r.ending);
    if (r.attached) await api.debugger.detach({ tabId }).catch(() => {}); // it attached while the run ended
    throw Object.assign(new Error(known ? 'stopped' : text, { cause: e }), { ended: true });
  }
}

// ---------- The planner's hands on the page (page.js) ----------
async function pageCall(r, op, args) {
  const call = async () => (await api.scripting.executeScript({ target: { tabId: r.tabId }, injectImmediately: true, args: [op, args],
    func: (op, args) => (globalThis.DexterityPage ? { value: globalThis.DexterityPage[op](...args) ?? null } : null) }))[0]?.result;
  const first = await call();
  if (first) return first.value;
  await inject(r, 'page.js');
  const second = await call();
  if (!second) throw new Error('the page did not answer');
  return second.value;
}
// A click can start a navigation: give it a moment, then wait for the tab to load. A page whose text is
// there, but which waits for some last file, gets only SLOW_MS.
const SLOW_MS = 5000, LOAD_MS = 15000;
async function settle(r) {
  await pause(500);
  const t0 = performance.now(), waited = () => performance.now() - t0;
  while (!r.ending && waited() < LOAD_MS && (await api.tabs.get(r.tabId)).status !== 'complete') {
    if (waited() > SLOW_MS) {
      const [state] = await within(api.scripting.executeScript({ target: { tabId: r.tabId }, injectImmediately: true, func: () => document.readyState }), 500) ?? [];
      if (state?.result === 'interactive') break;
    }
    await pause(100);
  }
  await pause(300);
}
// While a question waits, the page takes the person's input.
async function setLock(r, on) {
  r.lock = on;
  await cdp(r, 'Input.setIgnoreInputEvents', { ignore: on });
}

// Ends a run once: whoever asks later waits for the same end.
function cleanup(reason, r = run) {
  if (r && run === r) return r.ending ??= finish(r, reason);
}
// Whether the page has taken all input of a run that ended well: a busy page is late. A message of the page
// holds the last click back until the person answers it. Stop ends this wait.
const TAKEN_MS = 5000;
async function taken(r) {
  let empty = false;
  r.queue.then(() => { empty = true; });
  for (let from = performance.now(); !empty && !r.ending; await pause(25)) {
    if (r.dialog) from = performance.now(); else if (performance.now() - from > TAKEN_MS) return false;
  }
  return true;
}
async function finish(r, reason) {
  const { tabId, record, cursor } = r, message = msg => api.tabs.sendMessage(tabId, { type: 'dexter-cursor', ...msg }).catch(() => {});
  blinkIcon(false);
  clearTimeout(r.resizing);
  const ok = DONE.test(reason), failed = LINE_FAILED.test(reason);
  const dance = ok ? await pickDance({ win: true }).catch(() => 'floss') : null;
  if (r.attached) {
    await within(r.queue, 1000); // the last release of a button
    const locked = r.lock;
    r.lock = false; // what is still in the queue must not lock the tab again
    if (record.goal) await within(pageCall(r, 'arm', [-1, true]), 500); // the next press is the person's
    if (locked) await within(cdp(r, 'Input.setIgnoreInputEvents', { ignore: false }), 500);
    for (const name of ['left', 'right']) if (r.mouse[name]) await within(cdp(r, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: 0, y: 0, button: name, buttons: 0, clickCount: 1 }), 500);
    if (r.casting) await within(cdp(r, 'Page.stopScreencast'), 500);
    // the mouse dances (or facepalms) where it stopped, then fades; an arrow stays a moment after a
    // click, so the person sees where it clicked
    const now = Date.now();
    if (cursor === 'dexter' && (ok || failed)) message({ pose: { clip: dance || 'facepalm', from: now, until: now + (ok ? END_DANCE_MS : END_FACEPALM_MS), then: 'hide' } });
    else message({ hide: true, linger: /^clicked/.test(reason) ? 1500 : 0 });
    await api.debugger.detach({ tabId }).catch(() => {}); // ends a call that a dialog holds
    r.attached = false;
  }
  if (run === r) run = null;
  // '!': a goal is not reached, for any reason but the person's own Stop
  if (record.goal || failed) badge(ok ? '✓' : /^stopped by the user/.test(reason) ? '' : '!');
  // a private window leaves no history
  if (r.began && !r.unkept) addRun({ ...record, reason, done: ok ? record.lines.length : record.done }).catch(e => log(`history: ${e.message || e}`));
  post({ to: 'panel', type: 'ended', reason, dance, failed });
}

// A new document in the tab (a link, a form, a reload) has no overlay. Until it is back, the frames
// have no tint to remove (a 0x0 view for the offscreen document); then the overlay is injected again,
// shows the mouse at the pointer and the tint, and the offscreen document gets the tint's new view.
async function reshow() {
  const r = run;
  if (!r?.show) return;
  try {
    for (const file of OVERLAY_FILES) await inject(r, file);
    if (r.ending) return;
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
  while (!r.ending && r.pendingFrame) {
    const { data, metadata } = r.pendingFrame;
    r.pendingFrame = null;
    await post({ to: 'offscreen', type: 'frame', runId: r.record.id, data, mime: r.frames.mime, time: metadata?.timestamp });
  }
  r.decoding = false;
}

if (api.debugger?.onEvent) api.debugger.onEvent.addListener((source, method, params) => {
  const r = run;
  if (!r || r.ending || source.tabId !== r.tabId) return;
  if (method === 'Page.javascriptDialogOpening') r.dialog = true; else if (method === 'Page.javascriptDialogClosed') r.dialog = false;
  if (method === 'Page.screencastFrame' && r.casting) {
    api.debugger.sendCommand(source, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    forwardFrame(r, params);
  } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
    if (r.show?.tint) post({ to: 'offscreen', type: 'view', w: 0, h: 0, at: Date.now() });
    if (params.type === 'BackForwardCacheRestore') reshow(); // the old document, no DOMContentLoaded
  } else if (method === 'Page.domContentEventFired') reshow();
  else if (method === 'Page.frameResized') resized(r);
  else if (method === 'Inspector.targetCrashed') stop(r, 'the page crashed');
  // confirm(), alert() or "Leave site?" holds the page and the run: only the person answers it
  else if (method === 'Page.javascriptDialogOpening') tellPanel({ to: 'panel', type: 'dialog', open: true });
  else if (method === 'Page.javascriptDialogClosed') tellPanel({ to: 'panel', type: 'dialog', open: false });
  else if (method === 'Page.windowOpen' && r.record.goal && !r.asking && performance.now() - (r.mouse.lastPress?.t ?? -Infinity) < 2000) leftBehind(r);
});
// The run stays on its tab, so a goal ends when its own click brought another tab or window to the front.
async function leftBehind(r) {
  await pause(500);
  const tab = await api.tabs.get(r.tabId).catch(() => null), front = await api.windows.getLastFocused().catch(() => null);
  if (tab && !r.ending && (!tab.active || (front?.type === 'popup' && front.id !== tab.windowId))) stop(r, 'the click opened a new tab. If there is more to do, start again there');
}
api.tabs?.onZoomChange?.addListener(({ tabId }) => { if (run?.attached && run.tabId === tabId) resized(run); });

// Cancel on the debugging bar, the tab closed, or it went to a page that extensions may not use.
if (api.debugger?.onDetach) api.debugger.onDetach.addListener((source, reason) => {
  if (!run?.attached || run.ending || source.tabId !== run.tabId) return;
  stop(run, reason === 'canceled_by_user' ? 'stopped by the user (the debugging bar)' : 'stopped: the tab was closed or went to a page that extensions may not use');
});

const STOP_MS = 1500;
// The session ends the run and says so. When it cannot (it has not started, or it waits for the page), the
// worker does.
function stop(r, reason) {
  if (r.session) post({ to: 'offscreen', type: 'stop', runId: r.record.id, reason });
  if (!r.session) cleanup(reason, r); else setTimeout(() => cleanup(reason, r), STOP_MS);
}

// What the panel shows also fills in the history entry of the run, and a panel that opens later gets it
// with the 'state' answer.
const SHOWN = ['looking', 'question', 'answer', 'action', 'dialog'];
function note(msg) {
  const { record, ui } = run;
  if (msg.type === 'instruction') { record.done = msg.index; if (record.goal) record.lines[msg.index] = msg.text; }
  if (msg.type === 'secret' && record.goal) { // a text of the goal went into a password field
    record.goal = record.goal.replaceAll(msg.text, HIDDEN);
    api.storage.local.get('goal').then(({ goal }) => goal && api.storage.local.set({ goal: goal.replaceAll(msg.text, HIDDEN) }));
  }
  if (msg.type === 'summary') Object.assign(record, { steps: msg.steps, seconds: msg.seconds, medianMs: msg.medianMs });
  if (msg.type === 'action') {
    ui.actions.set(msg.n, msg);
    // An address, an option of a dropdown and a date go in without a line, and a step that failed leaves a
    // line that did nothing: such lines do not repeat the run.
    if (msg.state === 'now') ui.from = record.lines.length;
    else if (msg.state === 'failed' || record.lines.length === ui.from) record.partial = true;
  }
  if (SHOWN.includes(msg.type)) ui.last = msg;
  if (msg.type === 'question' || msg.type === 'answer') { run.asking = msg.type === 'question'; badge(run.asking ? '?' : ''); }
}
// A message to the panel from here: this worker does not hear its own messages.
function tellPanel(msg) { note(msg); post(msg); }

const own = api.runtime.getURL('');
api.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.url && !sender.url.startsWith(own)) return; // the scripts in a page have nothing to say here
  if (msg.to === 'panel' && run) note(msg);
  if (msg.to !== 'background') return;
  const r = run, answer = job => { job.then(value => reply({ ok: true, value }), e => reply({ ok: false, error: String(e.message || e), ended: !!e.ended })); return true; };
  if (msg.type === 'start') return answer(start(msg));
  if (msg.type === 'stop') { if (r && !r.ending) stop(r, 'stopped by the user'); return; }
  if (msg.type === 'mouse' && r) { applyMouse(msg.command); return; }
  if (['keys', 'page', 'settle', 'lock', 'recapture'].includes(msg.type)) {
    if (!r || r.ending) { reply({ ok: false, error: 'no run' }); return; }
    // The page answers after the presses before it: the guard of a press goes only when the press has come.
    return answer(msg.type === 'keys' ? runLine(msg.action) : msg.type === 'page' ? r.queue.then(() => pageCall(r, msg.op, msg.args)) : msg.type === 'settle' ? settle(r)
      : msg.type === 'lock' ? setLock(r, msg.on) : openCapture(r, msg.width, msg.height, msg.capture));
  }
  // a Wait or Dance line: the mouse stands up at the pointer from `from` to `until` (epoch ms)
  if (msg.type === 'pose' && r) {
    (msg.clip === 'pick' ? pickDance() : Promise.resolve(msg.clip)).then(clip => {
      if (r.ending) return;
      if (r.cursor === 'dexter') api.tabs.sendMessage(r.tabId, { type: 'dexter-cursor', pose: { clip, from: msg.from, until: msg.until, then: 'cursor' } }).catch(() => {});
      post({ to: 'panel', type: 'pose', clip, ms: msg.until - msg.from });
    });
    return;
  }
  if (msg.type === 'path' && r) { if (r.cursor === 'dexter') api.tabs.sendMessage(r.tabId, { type: 'dexter-cursor', path: msg.path, cut: msg.cut }).catch(() => {}); return; }
  if (msg.type === 'theme') { if (r?.cursor === 'dexter') api.tabs.sendMessage(r.tabId, { type: 'dexter-cursor', theme: msg.theme, size: msg.size }).catch(() => {}); return; }
  if (msg.type === 'ended') {
    if (!r || (msg.runId && msg.runId !== r.record.id)) return;
    if (DONE.test(msg.reason)) taken(r).then(ok => cleanup(ok ? msg.reason : 'failed: the page did not take the input', r)); else cleanup(msg.reason, r);
    return;
  }
  if (msg.type === 'ensure-offscreen') { ensureOffscreen().then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e) })); return true; }
  if (msg.type === 'state') {
    if (!r) badge(''); // the panel is open: the person sees the end of the run there
    reply(r ? { running: true, tabId: r.tabId, goal: r.record.goal ?? null, lines: r.record.lines, index: r.record.done, shown: [...r.ui.actions.values(), r.ui.last].filter(Boolean) } : { running: false, tabId: null });
    return;
  }
});

// test hook (Playwright drives the worker directly)
globalThis.dexterity = { start, cleanup, ensureOffscreen, get run() { return run; } };

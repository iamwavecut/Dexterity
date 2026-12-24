// Side panel. First run (no weights): the onboarding downloads the models into OPFS. Then three tabs:
// Run (a goal, or commands: templates, scenarios, saved lists; start/stop; live stats and log), History
// (past runs, kept by the service worker), Settings (the mouse, the run, the models, the data). The
// Dexterity mascot (mascot.js) in the header shows what goes on. Runs and downloads go on while the panel
// is closed; Firefox has them in this document, so its sidebar must stay open.
import { setupUpdates } from './updates.js';
import { showPerformance } from './performance.js';
import { TEMPLATES, SCENARIOS, endRuleFor, linesOf } from './scenarios.js';
import { DONE, scriptLine } from './lines.js';
import { DANCES } from './fun.js';
import { DEFAULTS, loadSettings, saveSettings, loadScenarios, saveScenarios, loadHistory, clearHistory, setSync, pull } from './data.js';
import { HIDDEN, hideSecrets, leadingAddress } from './goal.js';
import { ACTIVE, Downloads } from './downloads.js';
import { MODEL, PLANNER, MODELS, isFirstFile, mb, checkDevice, watchDevice, checkStorage, stored, partial, copyFile, finish, remove, sweep } from './weights.js';
const api = globalThis.browser ?? globalThis.chrome;
const sidebar = !!api.runtime.getManifest().sidebar_action;
let engineInfo = null, lastSample = null, plannerInfo = null; // what is in the GPU memory
function renderPerformance() {
  if (!$('settings').hidden) showPerformance(engineInfo, lastSample, running, plannerInfo);
}
let firefoxRun = null;
let localEngine = null; // Firefox keeps the model alive while the sidebar is open.

const GESTURES = ['up', 'hold', 'click', 'double click', 'right click', 'scroll up', 'scroll down'];
const $ = id => document.getElementById(id), $$ = selector => document.querySelectorAll(selector);
const send = msg => api.runtime.sendMessage(msg);
// Something that the offscreen document does (offscreen.js).
async function offscreen(type, data = {}) {
  const ready = await send({ to: 'background', type: 'ensure-offscreen' });
  if (!ready?.ok) throw new Error(ready?.error || 'No offscreen document');
  const answer = await send({ to: 'offscreen', type, ...data });
  if (!answer?.ok) throw new Error(answer?.error || 'The engine did not respond');
}
let running = false, loaded = false;
let isPrivate = false; // a private window: nothing that is typed here is kept
let settings = { ...DEFAULTS };

// A question under `button` before something is deleted. `ask` gives its text, `action` does it.
function confirmed(button, block, action, ask = null) {
  const [yes, no] = block.querySelectorAll('button');
  button.onclick = () => { if (ask) block.querySelector('span').textContent = ask(); block.hidden = false; no.focus(); };
  no.onclick = () => { block.hidden = true; button.focus(); };
  yes.onclick = () => { block.hidden = true; action(); };
}

// What a person reads about an error or the end of a run. The log and the tests keep the text itself.
const READABLE = [
  [/cannot (access|attach|be scripted)|missing host permission|must request permission|extensions gallery/i, 'Dexterity cannot work on this page. Open a web site first, then start.'],
  [/debugging bar/, 'Stopped: the browser\'s "started debugging" bar was closed. Dexterity needs it to move the mouse.'],
  [/another debugger/i, 'Another extension controls this tab with the debugger. Stop it there first.'],
  [/^model status: impossible/, 'The model could not do this line.'],
  [/^time limit/, 'The time limit of the line was reached. You can change it in Settings.'],
  [/failed to fetch|networkerror|^network error/i, 'There is no connection to the server. Try again when you are online.'],
  [/quota/i, 'There is not enough storage.'],
  [/^HTTP \d+$/, 'The server could not send the file. Try again later.'],
  [/^the page changed/, 'The page changed, and Firefox gives access to one page at a time. Click the Dexterity toolbar button, then start the lines that are left.'],
  [/^the page did not respond/, 'The page did not respond. If it shows a message, answer it, then start again.'],
  [/the address did not open/, 'The address did not open. Check it, or open the page yourself.'],
  [/^failed: the page did not take the input/, 'The page did not take the last click or key. Check the page, then start again.'],
];
function readable(reason) {
  const text = READABLE.find(([test]) => test.test(reason))?.[1] ?? String(reason).replace(/^((start|step) )?failed: /, '');
  return text[0].toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? '' : '.');
}

function log(text) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()} ${text}`;
  $('log').prepend(li);
  while ($('log').children.length > 60) $('log').lastChild.remove();
}

// ---------- Tabs ----------
$('model-link').onclick = () => {
  showTab('settings');
  $('tab-settings').focus();
};
const tabs = ['run', 'history', 'settings'];
function showTab(name) {
  for (const t of tabs) {
    const on = t === name;
    $(`tab-${t}`).setAttribute('aria-selected', String(on));
    $(`tab-${t}`).tabIndex = on ? 0 : -1;
    $(t).hidden = !on;
  }
  if (name === 'history') renderHistory();
  if (name === 'settings') { previewGlide(); renderPerformance(); }
}
tabs.forEach((t, i) => {
  $(`tab-${t}`).onclick = () => showTab(t);
  $(`tab-${t}`).onkeydown = e => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
    $(`tab-${next}`).focus(); showTab(next);
  };
});

// ---------- Settings: form fields <-> data.js ----------
const FIELDS = ['endRule', 'cursor', 'motion', 'inference', 'lock', 'askEach', 'capture', 'frames', 'maxSeconds', 'keepHistory'];
const read = el => (el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value);
function applySettings(s) {
  settings = s;
  for (const k of FIELDS) $(k)[$(k).type === 'checkbox' ? 'checked' : 'value'] = s[k];
  $('sync').checked = !!s.sync;
  $('size').value = s.size; $('size-out').textContent = `${s.size}×`;
  setTheme(s.theme, false);
  preview.setSize(s.size);
  dexterOnly();
  previewGlide();
  showMode();
}
for (const k of FIELDS) $(k).addEventListener('change', async () => { settings = await saveSettings({ [k]: read($(k)) }); if (k === 'cursor') dexterOnly(); if (k === 'keepHistory') renderHistory(); });
$('sync').addEventListener('change', async () => {
  $('sync').disabled = true;
  try { applySettings(await setSync($('sync').checked)); log($('sync').checked ? 'sync on: settings, saved commands and history go to your Google account' : 'sync off'); }
  catch (e) { log(`sync: ${e.message || e}`); }
  $('sync').disabled = false;
});
const dexterOnly = () => { const off = $('cursor').value !== 'dexter'; $('theme-field').disabled = off; $('size').disabled = off; $('motion').disabled = off; $('mouse-preview').classList.toggle('off', off); };

// ---------- The mouse: colour, size, a preview that glides and looks at the pointer ----------
const { createMouse, THEMES } = globalThis.DexterityMouse;
const previewSvg = $('mouse-preview');
const preview = createMouse(previewSvg, { size: DEFAULTS.size });
let previewRaf = 0;
const previewTick = () => { previewRaf = preview.frame(Date.now()) ? requestAnimationFrame(previewTick) : 0; };
const kickPreview = () => { previewRaf ||= requestAnimationFrame(previewTick); };
// a short curved glide into the middle of the box, so the tail shows its shape
function previewGlide() {
  const w = previewSvg.clientWidth || 160, h = previewSvg.clientHeight || 110;
  const t = Date.now();
  preview.place(w * 0.1, h * 0.85);
  preview.path([{ x: w * 0.36, y: h * 0.42, at: t + 260 }, { x: w * 0.7, y: h * 0.5, at: t + 620 }], t);
  kickPreview();
}
function setTheme(name, save = true) {
  const theme = THEMES[name] ? name : 'pink';
  $('theme-name').textContent = THEMES[theme].label;
  for (const r of document.querySelectorAll('#themes input')) r.checked = r.value === theme;
  preview.setTheme(theme); kickPreview();
  for (const { m } of Object.values(mascots)) m.setTheme(theme);
  kickMascots();
  if (save) saveSettings({ theme }).then(s => { settings = s; });
  if (save && !sidebar) send({ to: 'background', type: 'theme', theme, size: settings.size }).catch(() => {});
}
for (const [key, t] of Object.entries(THEMES)) {
  const label = document.createElement('label');
  label.title = t.label;
  label.style.setProperty('--c', `rgb(${t.rest.join(' ')})`);
  const radio = Object.assign(document.createElement('input'), { type: 'radio', name: 'theme', value: key });
  radio.setAttribute('aria-label', t.label);
  radio.onchange = () => setTheme(key);
  label.append(radio);
  $('themes').append(label);
}
$('size').addEventListener('input', () => { const k = Number($('size').value); $('size-out').textContent = `${k}×`; preview.setSize(k); kickPreview(); });
$('size').addEventListener('change', async () => {
  settings = await saveSettings({ size: Number($('size').value) });
  if (!sidebar) send({ to: 'background', type: 'theme', theme: settings.theme, size: settings.size }).catch(() => {});
  previewGlide();
});
addEventListener('pointermove', e => {
  const ctm = previewSvg.getScreenCTM();
  if (!ctm) return;
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
  preview.look(p.x, p.y);
  kickPreview();
});
document.addEventListener('mouseout', e => { if (!e.relatedTarget) { preview.look(null); kickPreview(); } });

// ---------- The mascot ----------
// One mood at a time in the header (and in the onboarding): hello, then wait when idle; think while
// the model loads or works on a line; typing for Type and Press lines; the pose of a Wait or Dance
// line; dances while the model downloads; a dance after a run whose lines all went through, a facepalm
// after a failure; asleep after IDLE_MS without input. A click wakes it, or makes it dance. A sleeping
// mascot marks an empty history. Reduced motion: still poses only.
const { createMascot } = globalThis.DexterityMascot;
const IDLE_MS = 120000, FRAME_MS = 33, HELLO_MS = 2600, REACT_MS = 3200;
const still = matchMedia('(prefers-reduced-motion: reduce)');
const mascots = {}; // name -> { m, svg }
let base = 'wait', reactTimer = 0, reacting = false, sleeping = false, lastInput = Date.now(), wokeAt = 0, mRaf = 0, mLast = 0;
function addMascot(name, svg, size, x, y, clip) {
  const m = createMascot(svg, { theme: settings.theme, size });
  m.place(x, y); m.play(clip, Date.now(), true);
  mascots[name] = { m, svg };
  kickMascots();
  return m;
}
const moody = () => [mascots.head, mascots.ob].filter(Boolean).map(x => x.m);
function playMood(clip) { const t = Date.now(); for (const m of moody()) m.play(clip, t); kickMascots(); }
// the clip that the mascot goes back to
function mood(clip) { base = clip; if (!reacting) playMood(clip); }
// a clip for `ms`, then the mood again
function react(clip, ms) {
  clearTimeout(reactTimer); reacting = true; playMood(clip);
  reactTimer = setTimeout(() => { reacting = false; playMood(base); }, ms);
}
function mascotTick() {
  mRaf = 0;
  const t = Date.now();
  if (still.matches || t - mLast >= FRAME_MS) {
    mLast = t;
    // reduced motion: the pose after the blend, without the travel
    for (const { m, svg } of Object.values(mascots)) if (svg.getClientRects().length) m.frame(still.matches ? t + 400 : t);
  }
  if (!still.matches) mRaf = requestAnimationFrame(mascotTick);
}
const kickMascots = () => { mRaf ||= requestAnimationFrame(mascotTick); };
const randomDance = () => DANCES[Math.floor(Math.random() * DANCES.length)];
function wake() {
  lastInput = Date.now();
  if (!sleeping) return;
  sleeping = false; wokeAt = Date.now();
  mood(running ? 'think' : 'wait'); react('hello', HELLO_MS);
}
addEventListener('pointerdown', wake, true);
addEventListener('keydown', wake, true);
setInterval(() => {
  if (sleeping || running || jobs.size || !$('onboarding').hidden || Date.now() - lastInput < IDLE_MS) return;
  sleeping = true; mood('sleep');
}, 5000);
addMascot('head', $('hd-mascot'), 2.75, 17, 37, 'hello');
addMascot('history', $('hist-mascot'), 5.6, 48, 80, 'sleep');
reacting = true; reactTimer = setTimeout(() => { reacting = false; playMood(base); }, HELLO_MS);
$('hd-mascot-btn').onclick = () => { if (Date.now() - wokeAt > 600) react(randomDance(), REACT_MS); };

// ---------- Onboarding ----------
let dancing = 0; // the dances while a model downloads

function check(li, state, text) { $(li).dataset.state = state; $(li).textContent = text; }
const wanted = () => ($('ob-what').querySelector(':checked').value === 'goal' ? [MODEL, PLANNER] : [MODEL]);
const size = models => models.reduce((n, m) => n + m.bytes, 0);
const missing = async models => { const have = await Promise.all(models.map(m => stored(m))); return models.filter((m, i) => !have[i]); };
let device = null; // of checkDevice()
async function showOnboarding() {
  $('onboarding').hidden = false; $('app').hidden = true;
  $('ob-both').textContent = mb(size([MODEL, PLANNER])); $('ob-size').textContent = mb(MODEL.bytes);
  $('hd-mascot-btn').hidden = $('model-link').hidden = true;
  if (!mascots.ob) addMascot('ob', $('ob-mouse'), 7.4, 66, 106, base);
  if (!jobs.size) { mood('wait'); react('hello', HELLO_MS); }
  const { what } = await api.storage.local.get('what');
  if (what) $('ob-what').querySelector(`[value=${what}]`).checked = true;
  await checkMachine();
}
async function checkMachine() {
  device = await checkDevice();
  if (device.ok) check('ob-gpu', 'ok', `WebGPU: ${device.adapter}`); else check('ob-gpu', 'bad', device.why);
  const disk = await checkStorage(), models = await missing(wanted()), parts = await Promise.all(models.map(partial)), part = parts.reduce((a, b) => a + b, 0);
  const free = disk.quota - disk.usage, room = !disk.quota || free >= size(models) - part;
  if (!room) check('ob-disk', 'bad', `Not enough storage: ${mb(free)} free, ${mb(size(models) - part)} needed.`);
  else check('ob-disk', 'ok', part ? `Storage: ready, ${mb(part)} is already here.` : 'Storage: ready.');
  $('ob-download').textContent = `${part ? 'Resume the download' : 'Download'} (${mb(size(models) - part)}${part ? ' left' : ''})`;
  $('ob-download').disabled = !device.ok || !room;
  $('ob-again').hidden = device.ok && room;
  updateControls(); // without WebGPU no other source either
  if (!device.ok || !room) mood('facepalm'); else if (base === 'facepalm') mood('wait');
}
$('ob-again').onclick = checkMachine;
$('ob-what').onchange = e => { api.storage.local.set({ what: e.target.value }); checkMachine(); };
$('ob-download').onclick = async () => {
  const models = wanted();
  // the planner comes second; until it is here, the Run tab shows its progress
  settings = await saveSettings({ mode: models.length > 1 ? 'goal' : null });
  for (const model of await missing(models)) await getFile(model);
};
function showApp() { $('onboarding').hidden = true; $('app').hidden = false; $('hd-mascot-btn').hidden = $('model-link').hidden = false; }
function danceWhileDownloading() {
  const on = !running && jobs.size > 0;
  if (on === !!dancing) return;
  clearInterval(dancing); dancing = 0;
  if (!on) { if (!running) mood('wait'); return; }
  const next = () => mood(DANCES.filter(d => d !== base)[Math.floor(Math.random() * (DANCES.length - 1))]);
  next(); dancing = setInterval(next, 4000);
}

// ---------- The files of the two models ----------
// A file comes from the network (downloads.js; in Chromium the offscreen document does it) or from this
// computer (the panel copies it). Every .progress and .error element with the data-store of a model, on
// the welcome screen, the Run tab and in Settings, shows the same job.
const jobs = new Map(); // store -> the last state of its download or copy
const copies = new Map(); // store -> the AbortController of a copy
const downloads = sidebar ? new Downloads(onWeights) : {
  start: (store, url, strict) => offscreen('download', { store, url, strict }),
  stop: store => offscreen('download-stop', { store }),
};
const errorOf = (store, text) => { for (const el of $$(`.error[data-store="${store}"]`)) { el.textContent = text; el.hidden = !text; } };
const timeLeft = s => (s > 90 ? `${Math.round(s / 60)} min` : `${Math.max(0, Math.round(s))} s`);
const progressText = ({ state, done, total, rate }) => (state === 'wait' ? 'Waits for the other download…' : state === 'check' ? 'Checking the file…'
  : !total ? 'Connecting…' : [`${mb(done)} of ${mb(total)}`, rate && `${(rate / 1e6).toFixed(1)} MB/s`, rate && `${timeLeft((total - done) / rate)} left`].filter(Boolean).join(' · '));

function showJob(store) {
  const job = jobs.get(store);
  for (const el of $$(`.progress[data-store="${store}"]`)) {
    el.hidden = !job;
    if (!job) continue;
    el.querySelector('progress').value = job.state === 'check' ? 1 : job.total ? job.done / job.total : 0;
    el.querySelector('span').textContent = progressText(job);
    el.querySelector('p').textContent = sidebar || copies.has(store) ? 'Keep this panel open until it is done.' : 'You can close this panel. The download goes on.';
  }
}
async function onWeights(state) {
  const { store } = state, model = MODELS[store], first = store === MODEL.store && !$('onboarding').hidden;
  if (ACTIVE.test(state.state)) {
    const known = jobs.has(store);
    jobs.set(store, state);
    showJob(store);
    if (!known) { errorOf(store, ''); updateControls(); }
    return;
  }
  const copied = copies.delete(store);
  if (first && state.state !== 'done') downloads.stop(PLANNER.store); // the welcome screen shows one download
  jobs.delete(store);
  showJob(store);
  if (state.state === 'done') {
    log(`${model.name}: stored ${mb(state.bytes)}${state.verified ? ', SHA-256 checked' : ''}`);
    if (sidebar || copied) await replaced(); // the offscreen document knows of its own downloads
  } else if (state.state === 'failed') {
    log(`${copied ? 'copy' : 'download'} failed: ${state.error}`);
    errorOf(store, `${copied ? 'This file was not copied. ' : 'The download stopped. '}${readable(state.error)}`);
  }
  if (first && state.state === 'done') showApp();
  await weightsInfo();
  if (state.state === 'done') react('dab', 2400); else if (state.state === 'failed') react('facepalm', REACT_MS);
  if (first && state.state === 'done') await loadModel(); else if (first) await checkMachine();
}
// A new file: the next run must not use the old model that is still in memory.
let old = false;
async function replaced() { if (running) old = true; else if (loaded || plannerInfo) await releaseEngine().catch(e => log(e.message)); }

// Why `need` bytes do not fit on the disk, or ''.
async function noRoom(need) {
  const { quota, usage } = await checkStorage(), free = quota - usage;
  return quota && free < need ? `Not enough storage: ${mb(free)} free, ${mb(need)} needed.` : '';
}
// The published file, or the one at another address.
async function getFile(model, url = model.url) {
  const { store } = model;
  if (jobs.has(store)) return;
  errorOf(store, '');
  if (!/^https?:\/\/./i.test(url) || !URL.canParse(url)) { errorOf(store, 'This is not a web address. It starts with https://.'); return; }
  await navigator.storage.persist?.().catch(() => {}); // workers have no persist()
  const full = await noRoom(url === model.url ? model.bytes - await partial(model) : 0);
  if (full) { errorOf(store, full); return; }
  try { await downloads.start(store, url, url === model.url); } catch (e) { errorOf(store, readable(e.message || e)); }
}
async function copy(model, file) {
  const { store } = model, stop = new AbortController();
  if (jobs.has(store)) return;
  copies.set(store, stop);
  const show = state => onWeights({ store, ...state });
  show({ state: 'download', done: 0, total: file.size });
  try {
    await navigator.storage.persist?.().catch(() => {});
    const full = await noRoom(file.size - await partial(model));
    if (full) throw new Error(full);
    await downloads.stop(store); // the file takes the place of a download that failed
    await copyFile(file, { onProgress: (done, total) => show({ state: 'download', done, total }), signal: stop.signal }, model);
    show({ state: 'check' });
    show({ state: 'done', ...(await finish({ strict: false }, model)) });
  } catch (e) { show(stop.signal.aborted ? { state: 'stopped' } : { state: 'failed', error: e.message || String(e) }); }
}
for (const el of $$('.progress')) {
  const { store } = el.dataset;
  el.querySelector('button').onclick = () => (copies.has(store) ? copies.get(store).abort() : downloads.stop(store));
}
for (const el of $$('.source')) {
  const model = MODELS[el.dataset.store], address = el.querySelector('[type=url]'), file = el.querySelector('[type=file]');
  address.value = model.url;
  el.querySelector('button').onclick = () => { const url = address.value.trim(); if (url) getFile(model, url); else address.focus(); };
  file.onchange = () => { const [f] = file.files; if (f) copy(model, f); file.value = ''; };
}
for (const a of $$('[data-base]')) a.href = MODELS[a.dataset.base].base;
$('weights-update').onclick = () => getFile(MODEL);
$('weights-ready').querySelector('button').onclick = () => { showTab('settings'); $('weights-update').focus(); };
// Without a choice the Run tab changes to goals: now, not when the file arrives and the person types there.
for (const b of $$('.planner-download')) b.onclick = () => { if (!settings.mode) setMode('goal'); getFile(PLANNER); };

let changingModel = false, hasWeights = false, hasPlanner = false;
async function weightsInfo() {
  const [w, p] = await Promise.all([stored(), sidebar ? null : stored(PLANNER)]), part = p || sidebar ? 0 : await partial(PLANNER), begun = w ? 0 : await partial();
  hasWeights = !!w; hasPlanner = !!p;
  $('weights').textContent = w ? `${MODEL.name} · ${mb(w.bytes)} on disk` : begun ? `${mb(begun)} of ${mb(MODEL.bytes)} downloaded. The download goes on from there.` : 'No weights stored.';
  $('weights').title = w ? `Stored ${new Date(w.at).toLocaleString()}` : '';
  $('weights-new').hidden = $('weights-ready').hidden = !isFirstFile(w);
  $('weights-update').textContent = `Update the weights (${mb(MODEL.bytes)})`;
  $('planner-weights').textContent = p ? `${PLANNER.name} · ${mb(p.bytes)} on disk` : part ? `${mb(part)} of ${mb(PLANNER.bytes)} downloaded.` : 'Not downloaded.';
  for (const b of $$('.planner-download')) { b.textContent = part ? `Resume the download (${mb(PLANNER.bytes - part)} left)` : `Download the planner (${mb(PLANNER.bytes)})`; }
  $('planner-get').hidden = hasPlanner;
  $('planner-delete').hidden = !hasPlanner && !part;
  showMode();
  return w;
}
function updateControls() {
  const locked = changingModel || running, waits = goalMode() && !hasPlanner;
  danceWhileDownloading();
  $('model-link').classList.toggle('ready', loaded);
  $('load').hidden = loaded;
  $('unload').hidden = !loaded && !plannerInfo; // new weights free only the model that they replace
  $('unload').disabled = locked;
  $('load').disabled = locked || !hasWeights || device?.ok === false;
  $('delete').disabled = locked || !hasWeights || jobs.size > 0;
  $('planner-delete').disabled = locked || jobs.has(PLANNER.store);
  $('weights-update').hidden = jobs.has(MODEL.store); $('weights-update').disabled = locked;
  for (const b of $$('.planner-download')) { b.hidden = hasPlanner || jobs.has(PLANNER.store); b.disabled = locked; }
  for (const el of $$('.source')) for (const x of el.querySelectorAll('button, [type=file]')) x.disabled = locked || jobs.has(el.dataset.store) || device?.ok === false;
  for (const x of $$('#ob-what input')) x.disabled = jobs.size > 0;
  $('ob-download').hidden = jobs.has(MODEL.store);
  $('start').disabled = !running && (changingModel || waits);
  $('start-why').textContent = jobs.has(PLANNER.store) ? 'Goals work when the planner is here. Commands work now.' : '';
  $('start-why').hidden = running || !waits || !$('start-why').textContent;
  for (const b of $$('.run-foot button')) b.disabled = running;
  $('goal-new').hidden = running || sidebar || hasPlanner || jobs.has(PLANNER.store);
  for (const r of $$('#modes input')) r.disabled = running;
  if (locked) $('planner-confirm').hidden = $('delete-confirm').hidden = true;
  $('model-note').textContent = running ? 'Stop the run to manage the model.'
    : loaded ? 'Unload frees memory and keeps the file on this device.'
    : !hasWeights ? 'Download or import weights to load the model.'
    : sidebar ? 'Visual commands load the model automatically. Type and Press work without it.' : 'The model loads automatically when you start a run.';
}
function lockWeights() {
  changingModel = true;
  $('model-error').hidden = true;
  updateControls();
}
function modelError(message) {
  log(message);
  $('model-error').textContent = message;
  $('model-error').hidden = false;
}

async function loadModel() {
  lockWeights();
  $('engine').textContent = 'Loading…';
  mood('think');
  try {
    if (sidebar) {
      const { createEngine } = await import('./engine.js');
      const engine = localEngine = await createEngine((type, data) => onPanelMessage({ to: 'panel', type, ...data })), end = reason => firefoxRun?.abort(new Error(reason));
      watchDevice(engine, reason => { if (localEngine === engine) { localEngine = null; setLoaded(false); end(reason); } }, end);
    } else await offscreen('load');
    // An engine that was there answers without another loaded event.
    if (!loaded) setLoaded(true);
    return true;
  } catch (e) {
    $('engine').textContent = 'Load failed';
    modelError(`The model did not load. ${readable(e.message || e)}`);
    mood('wait'); react('facepalm', REACT_MS);
    return false;
  } finally {
    changingModel = false;
    await weightsInfo();
  }
}
$('load').onclick = loadModel;
const engineIdle = () => { $('engine').textContent = loaded ? 'Model ready' : 'Not loaded'; };
function setLoaded(on) {
  loaded = on;
  if (!on) { engineInfo = null; lastSample = null; }
  renderPerformance();
  engineIdle();
  $('engine').title = '';
  updateControls();
}
async function releaseEngine() {
  if (sidebar) {
    localEngine?.gpu.device.destroy();
    localEngine = null;
  } else await offscreen('unload');
  plannerInfo = null;
  setLoaded(false);
}
// Frees the models; `then` changes the files.
async function manage(what, then) {
  if (running || changingModel) return;
  lockWeights();
  try {
    await releaseEngine();
    await then();
  } catch (e) {
    modelError(`${what} failed. ${readable(e.message || e)}`);
  } finally {
    changingModel = false;
    await weightsInfo();
  }
}
$('unload').onclick = async () => { await manage('Unload', () => log('models unloaded, their files stay on disk')); $('load').focus(); };
confirmed($('delete'), $('delete-confirm'), () => manage('Delete', async () => {
  await remove();
  if (sidebar) { $('model-source').open = true; return; }
  await remove(PLANNER);
  log('models deleted');
  await showOnboarding();
}), () => (hasPlanner ? `Delete both models (${mb(size([MODEL, PLANNER]))}) from this computer? Goals and commands need them again.` : 'Delete the model from this computer? You can download it again.'));
confirmed($('planner-delete'), $('planner-confirm'), () => manage('Delete', async () => { await remove(PLANNER); log('planner deleted'); }));

// ---------- A goal or commands ----------
const goalMode = () => !sidebar && (settings.mode ?? (hasPlanner ? 'goal' : 'lines')) === 'goal';
function showMode() {
  const goal = goalMode();
  for (const r of $$('#modes input')) r.checked = r.value === (goal ? 'goal' : 'lines');
  $('goal-box').hidden = !goal; $('lines-box').hidden = goal;
  updateControls();
}
async function setMode(mode) {
  if (running) return;
  settings = await saveSettings({ mode });
  $('plan').hidden = $('run-error').hidden = true; taskState('');
  showMode();
}
for (const r of $$('#modes input')) r.onchange = () => setMode(r.value);
$('goal-new').querySelector('button').onclick = async () => { await setMode('goal'); $('goal').focus(); };
// The goal is kept without its passwords: those that its words tell, and those that a run typed into a
// password field.
const secrets = new Set();
const kept = goal => [...secrets].reduce((text, secret) => text.replaceAll(secret, HIDDEN), hideSecrets(goal));
const keepGoal = () => { if (!isPrivate) api.storage.local.set({ goal: kept($('goal').value) }); };
$('goal').addEventListener('change', keepGoal);
// Enter starts, Shift+Enter gives a new line.
$('goal').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!running && !$('start').disabled) $('start').click(); } });

// ---------- Commands ----------
const box = $('instruction');
function toggleTemplates(show) {
  $('templates').hidden = !show;
  $('templates-toggle').setAttribute('aria-expanded', String(show));
  $('templates-toggle').textContent = show ? 'Close' : '+ Insert action';
}
$('templates-toggle').onclick = () => toggleTemplates($('templates').hidden);
const saveText = () => { if (!isPrivate) api.storage.local.set({ instruction: box.value }); };
box.addEventListener('change', saveText);
// replace the selection (keeps the textarea's undo history), then select the first "…" after it
function insert(text, from = box.selectionStart, to = box.selectionEnd) {
  box.focus();
  box.setSelectionRange(from, to);
  document.execCommand('insertText', false, text);
  const gap = box.value.indexOf('…', from);
  if (gap >= 0 && gap < from + text.length) box.setSelectionRange(gap, gap + 1);
  saveText();
}
for (const t of TEMPLATES) {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = t.label; b.title = t.text;
  b.onclick = () => {
    toggleTemplates(false);
    // a template becomes a line of its own, after the line with the caret
    const v = box.value, end = v.indexOf('\n', box.selectionEnd);
    const at = end < 0 ? v.length : end;
    insert((at > 0 && v[at - 1] !== '\n' ? '\n' : '') + t.text, at, at);
  };
  $('templates').append(b);
}

let saved = []; // [{ name, lines, updatedAt }]
function fillScenarios() {
  const sel = $('scenario'), keep = sel.value;
  sel.length = 1;
  const groups = saved.length ? [{ group: 'Saved', items: saved, saved: true }, ...SCENARIOS] : SCENARIOS;
  for (const g of groups) {
    const og = document.createElement('optgroup');
    og.label = g.group;
    for (const [i, item] of g.items.entries()) og.append(new Option(`${item.name} (${item.lines.length})`, `${g.saved ? 'saved' : g.group}|${i}`));
    sel.append(og);
  }
  sel.value = keep;
}
const chosen = () => {
  const [group, i] = $('scenario').value.split('|');
  if (!group) return null;
  if (group === 'saved') return saved[+i] ? { item: saved[+i], index: +i, saved: true } : null;
  return { item: SCENARIOS.find(g => g.group === group).items[+i], saved: false };
};
$('scenario').onchange = () => {
  const c = chosen();
  $('forget').hidden = !c?.saved; $('forget-confirm').hidden = true;
  $('task-link').hidden = !c?.item.url;
  if (c?.item.url) { $('task-url').href = c.item.url; $('task-url').title = c.item.task; }
  if (!c) return;
  insert(c.item.lines.join('\n'), 0, box.value.length);
  box.setSelectionRange(box.value.length, box.value.length); // a template goes after the last line
  $('scenario-name').value = c.saved ? c.item.name : '';
};
$('save').onclick = async () => {
  const name = $('scenario-name').value.trim(), lines = linesOf(box.value);
  $('run-error').hidden = true;
  if (!lines.length) { runError('Write at least one command first.'); box.focus(); return; }
  if (!name) { runError('Give the commands a name first.'); $('scenario-name').focus(); return; }
  saved = saved.filter(s => s.name !== name).concat({ name, lines, updatedAt: Date.now() });
  await saveScenarios(saved);
  fillScenarios();
  $('scenario').value = `saved|${saved.length - 1}`; $('forget').hidden = false;
  log(`saved "${name}", ${lines.length} line${lines.length > 1 ? 's' : ''}`);
};
confirmed($('forget'), $('forget-confirm'), async () => {
  const c = chosen();
  if (!c?.saved) return;
  saved.splice(c.index, 1);
  await saveScenarios(saved, [c.item.name]);
  fillScenarios(); $('scenario').value = ''; $('forget').hidden = true;
  log(`deleted "${c.item.name}"`);
}, () => `Delete “${chosen()?.item.name}”? This cannot be undone.`);

// the plan of a run: every line with its state
function showPlan(lines) {
  const ol = $('plan');
  ol.replaceChildren(...lines.map(l => { const li = document.createElement('li'); li.textContent = l.text; if (l.endRule === 'status') li.title = 'ends when the model reports done'; return li; }));
  ol.hidden = false;
}
// a goal: the plan grows by the actions that the planner picks
function showAction({ n, label, state, note, by }) {
  const ol = $('plan'), li = [...ol.children].find(x => x.value === n + 1) ?? ol.appendChild(document.createElement('li'));
  ol.hidden = false;
  li.value = n + 1; // the panel can open in the middle of a run
  li.textContent = `${label}${note ? ` (${note})` : ''}`;
  li.title = by === 'person' ? 'your choice' : '';
  li.className = state;
}
// ask: the page waits for the person; the button brings the tab to the front.
function taskState(text, ask = false) { $('task-state').textContent = text; $('task-state').hidden = !text; $('task-state').classList.toggle('ask', ask); $('show-tab').hidden = !ask; }
$('show-tab').onclick = async () => {
  const state = await send({ to: 'background', type: 'state' }).catch(() => null);
  if (!state?.running) return;
  const tab = await api.tabs.update(state.tabId, { active: true });
  await api.windows.update(tab.windowId, { focused: true });
};

function markPlan(index, state) {
  const items = $('plan').children;
  for (let i = 0; i < items.length; i++) {
    if (i < index) { if (items[i].className !== 'failed') items[i].className = 'done'; }
    else if (i === index) items[i].className = state;
  }
}

function runError(text) { $('run-error').textContent = text; $('run-error').hidden = false; }

let goalRun = false; // the run has a goal
function setRunning(on) {
  running = on;
  renderPerformance();
  updateControls();
  if (on) mood('think'); else if (old) { old = false; replaced(); }
  $('start').textContent = on ? 'Stop' : 'Start on this tab';
  $('start').classList.toggle('stop', on);
}
const NO_PAGE = READABLE[0][1];
let pressed = -Infinity;
$('start').onclick = async e => {
  if (e.detail > 1 && e.timeStamp - pressed < 600) return; // the second half of a double click would stop the run
  pressed = e.timeStamp;
  if (running) {
    if (sidebar) firefoxRun?.abort(); else send({ to: 'background', type: 'stop' });
    return;
  }
  $('run-error').hidden = true;
  const goal = goalMode() ? $('goal').value.trim() : null, field = goal === null ? box : $('goal');
  const refuse = (text, focus = field) => { runError(text); focus?.focus(); };
  if (goal === '') return refuse('Write what to do first.');
  if (field.value.includes(HIDDEN)) return refuse(`The password was not kept. Type it again in place of ${HIDDEN}.`);
  const lines = goal ? [goal] : linesOf(box.value);
  if (!lines.length) return refuse('Write at least one command first, for example: Click "Search"');
  const instructions = lines.map(text => ({ text, endRule: endRuleFor(text, settings.endRule) }));
  const [tab] = await api.tabs.query(sidebar ? { active: true, currentWindow: true } : { active: true, lastFocusedWindow: true });
  if (running || changingModel) return;
  if (!tab) return refuse('Open a web page first.', null);
  const url = tab.url || tab.pendingUrl; // unknown on a page that extensions may not see
  if (url && !/^(https?|file):/.test(url) && !(goal && leadingAddress(goal))) return refuse(NO_PAGE, null);
  lastSample = null; goalRun = !!goal;
  $('preview').removeAttribute('src');
  setRunning(true);
  for (const id of ['s-steps', 's-ms', 's-gesture', 's-status']) $(id).textContent = '–';
  taskState((goal && !(loaded && plannerInfo)) || (!goal && !loaded && !lines.every(scriptLine)) ? 'Loading the model…' : goal ? 'Looking at the page…' : '');
  showPlan(goal ? [] : instructions);
  log(`start: ${goal ? 'a goal' : lines.length > 1 ? `${lines.length} lines` : `"${lines[0]}"`}`); // a goal can hold a password
  if (goal) keepGoal();
  const s = settings;
  const options = { instruction: lines[0], instructions, endRule: instructions[0].endRule, cursor: s.cursor,
    theme: s.theme, size: s.size, motion: s.motion, inference: s.inference, maxSeconds: Number(s.maxSeconds) || 30 };
  const failed = error => onPanelMessage({ to: 'panel', type: 'ended', reason: `start failed: ${error}`, failed: true });
  if (sidebar) {
    firefoxRun = new AbortController();
    try {
      const { runFirefox } = await import('./firefox.js');
      await runFirefox(tab, options, async () => {
        if (!loaded && !hasWeights) throw new Error('Download or import the model in Settings first.');
        if (!loaded && !await loadModel()) throw new Error($('model-error').textContent);
        return localEngine;
      }, onPanelMessage, firefoxRun.signal);
    } catch (e) { failed(e.message || e); } finally { firefoxRun = null; }
    return;
  }
  const answer = await send({ to: 'background', type: 'start', tabId: tab.id, ...options, goal, each: s.askEach, lock: s.lock,
    capture: s.capture, frames: s.frames }).catch(e => ({ error: e.message }));
  if (!answer?.ok && !answer?.ended) failed(answer?.error ?? 'the extension did not answer'); // else the worker has told the end
};

// ---------- History ----------
const host = url => { try { return new URL(url).hostname || url; } catch { return url; } };
async function renderHistory() {
  const off = !settings.keepHistory, all = await loadHistory(), runs = off ? [] : all;
  $('history-off').hidden = !off;
  $('history-empty').hidden = off || runs.length > 0;
  $('clear-history').hidden = !all.length; $('clear-confirm').hidden = true;
  $('runs').replaceChildren(...runs.map(r => {
    const li = document.createElement('li');
    const ok = r.goal ? r.reason === 'goal reached' : r.done >= r.lines.length, stopped = !ok && /^stopped by the user/.test(r.reason);
    const head = document.createElement('div'); head.className = 'run-head';
    const when = document.createElement('time'); when.dateTime = new Date(r.at).toISOString(); when.textContent = new Date(r.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    const web = /^https?:/.test(r.url);
    const site = Object.assign(document.createElement(web ? 'a' : 'span'), web && { href: r.url, target: '_blank', rel: 'noopener noreferrer' }); site.className = 'site'; site.textContent = r.title || host(r.url); site.title = r.url;
    const res = document.createElement('span'); res.className = `result ${ok ? 'ok' : stopped ? '' : 'stopped'}`; res.textContent = r.goal ? (ok ? 'reached' : stopped ? 'stopped' : 'not reached') : `${Math.min(r.done, r.lines.length)}/${r.lines.length}`; res.title = r.reason || '';
    head.append(when, site, res);
    const goal = document.createElement('p'); goal.className = 'run-goal'; goal.textContent = r.goal ?? ''; goal.hidden = !r.goal;
    const lines = document.createElement('ol'); lines.className = 'run-lines';
    for (const [i, l] of r.lines.entries()) { const x = document.createElement('li'); x.textContent = l; if (i < r.done) x.className = 'done'; lines.append(x); }
    const foot = document.createElement('div'); foot.className = 'run-foot';
    const info = document.createElement('span'); info.className = 'muted';
    info.textContent = [r.steps > 0 && `${r.steps} step${r.steps === 1 ? '' : 's'}`, r.seconds != null && `${r.seconds} s`, !ok && r.reason && readable(r.reason.replace(/^goal not reached: /, ''))].filter(Boolean).join(' · ');
    foot.append(info);
    const button = (text, use) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.disabled = running; b.onclick = use; foot.append(b); };
    if (r.goal && !sidebar) button('Use this goal', async () => { showTab('run'); await setMode('goal'); $('goal').value = r.goal; keepGoal(); $('goal').focus(); });
    // the lines of a goal can lack steps that no line can do
    if (r.lines.length && !r.partial) button('Use these lines', async () => { showTab('run'); if (goalMode()) await setMode('lines'); insert(r.lines.join('\n'), 0, box.value.length); $('scenario').value = ''; });
    li.append(head, goal, lines, foot);
    return li;
  }));
}
confirmed($('clear-history'), $('clear-confirm'), async () => { await clearHistory(); renderHistory(); log('history cleared'); });

// ---------- Messages ----------
globalThis.events = []; // read by bench/extension-test.mjs
// again: a panel that opened during the run shows what it missed
function onPanelMessage(msg, again = false) {
  if (msg.to !== 'panel') return;
  if (msg.type === 'weights') { onWeights(msg); return; }
  if (msg.type === 'secret') { secrets.add(msg.text); keepGoal(); return; }
  if (msg.type === 'performance') {
    lastSample = msg.sample;
    if (!running && !lastSample?.final) setRunning(true);
    else renderPerformance();
    return;
  }
  globalThis.events.push(msg.type === 'preview' ? { type: 'preview' } : msg);
  if (msg.type === 'model-frames') return;
  switch (msg.type) {
    case 'log': log(msg.text); break;
    case 'load':
      $('engine').textContent = msg.stage === 'read' ? `reading ${mb(msg.bytes)}…` : `${msg.stage === 'decode' ? 'decoding' : 'uploading'} ${msg.done}/${msg.total}`;
      break;
    case 'loaded':
      engineInfo = msg;
      lastSample = null;
      setLoaded(true);
      mood('wait'); react('hello', HELLO_MS);
      $('engine').title = `ready · ${msg.half ? 'f16' : 'f32'} · ${msg.ms} ms`;
      log(`model loaded in ${msg.ms} ms, GPU ${msg.gpuMB} MB${msg.adapter ? `, ${msg.adapter}` : ''}`);
      weightsInfo();
      break;
    case 'planner-loaded':
      plannerInfo = { ms: msg.ms, gpuMB: msg.gpuMB };
      engineIdle();
      log(`planner loaded in ${msg.ms} ms, GPU ${msg.gpuMB} MB`);
      renderPerformance(); updateControls();
      break;
    case 'looking': taskState('Looking at the page…'); break;
    case 'action':
      showAction(msg); taskState(msg.state === 'now' ? 'Working…' : 'Looking at the page…');
      if (msg.state === 'now' && !again) log(`${msg.label}${msg.by === 'person' ? ' (your choice)' : msg.by === 'model' ? ` (${Math.round(100 * msg.p)}% of ${msg.controls} controls, ${msg.ms} ms)` : ''}`);
      break;
    case 'question': taskState('A question waits for you on the page.', true); mood('wait'); break;
    case 'answer': taskState('Working…'); mood('think'); break;
    case 'dialog': taskState(msg.open ? 'The page shows a message. Answer it in the tab.' : goalRun ? 'Working…' : '', msg.open); break;
    case 'unloaded':
      if (msg.model === 'planner') { plannerInfo = null; renderPerformance(); updateControls(); } else setLoaded(false);
      break;
    case 'step':
      $('activity').hidden = false;
      $('s-steps').textContent = msg.n;
      $('s-ms').textContent = `${msg.ms} ms (median ${msg.medianMs}, host ${msg.hostMs})`;
      $('s-gesture').textContent = `${GESTURES[msg.gesture] ?? msg.gesture} → (${msg.pointer.join(', ')})${msg.usedFovea ? ' fovea' : ''}`;
      $('s-status').textContent = `in progress ${msg.status[0]}, done ${msg.status[1]}, impossible ${msg.status[2]}`;
      break;
    case 'preview': $('preview').src = msg.url; break;
    case 'summary': log(`${msg.steps} steps, median ${msg.medianMs ?? '–'} ms${msg.motion === 'smooth' ? `, smooth (a row takes ${msg.tickMs} ms)` : ''}, ${msg.seconds} s, waits for a clean frame: median ${msg.deferMedianMs ?? '–'} ms, max ${msg.deferMaxMs ?? '–'} ms`); break;
    case 'instruction': {
      if (msg.open) { mood(scriptLine(msg.text)?.kind === 'type' ? 'typing' : 'think'); break; }
      taskState('');
      markPlan(msg.index, 'now'); if (msg.total > 1) log(`line ${msg.index + 1} of ${msg.total}: "${msg.text}"`);
      const kind = scriptLine(msg.text)?.kind;
      mood(kind === 'type' || kind === 'press' ? 'typing' : kind === 'wait' || kind === 'dance' ? 'wait' : 'think');
      break;
    }
    case 'pose': react(msg.clip, msg.ms); break;
    case 'ended': {
      const { reason } = msg, ok = DONE.test(reason), stopped = reason === 'stopped by the user';
      log(`ended: ${reason}`); setRunning(false); engineIdle();
      const now = [...$('plan').children].findIndex(li => li.className === 'now');
      if (now >= 0) markPlan(now, ok ? 'done' : 'failed');
      if (ok || stopped) taskState(!goalRun ? '' : ok ? 'Goal reached.' : 'Stopped.');
      else if (/^the click opened/.test(reason)) taskState(readable(reason));
      else { taskState(''); runError(readable(reason)); }
      mood('wait');
      if (msg.dance) react(msg.dance, REACT_MS); else if (msg.failed) react('facepalm', REACT_MS);
      break;
    }
  }
}
api.runtime.onMessage.addListener(msg => { onPanelMessage(msg); }); // the sender would count as `again`
// the service worker writes the history; another browser's sync may change the data
api.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.history && !$('history').hidden) renderHistory();
  if (changes.scenarios) { saved = changes.scenarios.newValue || []; fillScenarios(); }
  if (changes.settings && JSON.stringify(changes.settings.newValue) !== JSON.stringify(settings)) applySettings({ ...DEFAULTS, ...changes.settings.newValue });
});

// ---------- Start ----------
setupUpdates(api, $('updates'));
(async () => {
  sweep();
  isPrivate = !!(await api.windows.getCurrent().catch(() => null))?.incognito;
  if (!sidebar) await pull().catch(() => {});
  applySettings(await loadSettings());
  saved = await loadScenarios(); fillScenarios();
  const { instruction, goal } = isPrivate ? {} : await api.storage.local.get(['instruction', 'goal']);
  if (instruction != null) box.value = instruction;
  if (sidebar) {
    setLoaded(false);
    for (const section of $$('[data-chromium]')) section.hidden = true;
    $('model-source-label').textContent = 'Download or import weights';
    $('sidebar-note').hidden = false;
    $('model-source').open = !(await weightsInfo());
    showApp();
    device = await checkDevice();
    if (isPrivate && !(await navigator.storage.getDirectory().catch(() => null))) device = { ok: false, why: 'Firefox keeps no files of add-ons in private windows, so the model works only in a normal window.' };
    if (!device.ok) { $('sidebar-note').append(` ${device.why} Without it, only lines such as Type, Press and Scroll work.`); updateControls(); }
    return;
  }
  $('goal').value = goal ?? '';
  const status = await send({ to: 'offscreen', type: 'status' }).catch(() => null);
  setLoaded(!!status?.loaded);
  engineInfo = status?.info; lastSample = status?.sample; plannerInfo = status?.planner ?? null;
  for (const state of status?.downloads ?? []) onWeights(state);
  if (await weightsInfo()) showApp(); else showOnboarding();
  const state = await send({ to: 'background', type: 'state' }).catch(() => null);
  if (!state?.running) return;
  goalRun = state.goal !== null;
  setRunning(true);
  if (goalRun) for (const msg of state.shown) onPanelMessage(msg, true);
  else { showPlan(state.lines.map(text => ({ text }))); markPlan(state.index, 'now'); }
})();

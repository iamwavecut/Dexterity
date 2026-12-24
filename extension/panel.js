// Side panel. First run (no weights): the onboarding downloads the model into OPFS. Then three tabs:
// Run (commands: templates, scenarios, saved lists; start/stop; live stats and log), History (past
// runs, kept by the service worker), Settings (the mouse, the run, the model, the data). The
// Dexterity mascot (mascot.js) in the header shows what goes on.
import { setupUpdates } from './updates.js';
import { showPerformance } from './performance.js';
import { TEMPLATES, SCENARIOS, endRuleFor, linesOf } from './scenarios.js';
import { scriptLine } from './lines.js';
import { DANCES } from './fun.js';
import { DEFAULTS, loadSettings, saveSettings, loadScenarios, saveScenarios, loadHistory, clearHistory, HIDDEN, hideSecrets, setSync, pull } from './data.js';
import { MODEL, PLANNER, isFirstFile, mb, checkDevice, checkStorage, stored, partial, download, copyFile, finish, remove } from './weights.js';
const api = globalThis.browser ?? globalThis.chrome;
const sidebar = !!api.runtime.getManifest().sidebar_action;
let engineInfo = null, lastSample = null, plannerInfo = null;
function renderPerformance() {
  if (!$('settings').hidden) showPerformance(engineInfo, lastSample, running, plannerInfo);
}
let firefoxRun = null;
let localEngine = null; // Firefox keeps the model alive while the sidebar is open.

const GESTURES = ['up', 'hold', 'click', 'double click', 'right click', 'scroll up', 'scroll down'];
const $ = id => document.getElementById(id);
const send = msg => api.runtime.sendMessage(msg);
let running = false, loaded = false, stopped = false;
let settings = { ...DEFAULTS };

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
const FIELDS = ['endRule', 'cursor', 'motion', 'inference', 'lock', 'capture', 'frames', 'maxSeconds', 'keepHistory'];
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
  if (sleeping || running || busy || !$('onboarding').hidden || Date.now() - lastInput < IDLE_MS) return;
  sleeping = true; mood('sleep');
}, 5000);
addMascot('head', $('hd-mascot'), 2.75, 17, 37, 'hello');
addMascot('history', $('hist-mascot'), 5.6, 48, 80, 'sleep');
reacting = true; reactTimer = setTimeout(() => { reacting = false; playMood(base); }, HELLO_MS);
$('hd-mascot-btn').onclick = () => { if (Date.now() - wokeAt > 600) react(randomDance(), REACT_MS); };

// ---------- Onboarding and the weights ----------
let busy = null; // an AbortController while a download runs
let dancing = 0; // the dances while the model downloads

function check(li, state, text) { $(li).dataset.state = state; $(li).textContent = text; }
async function showOnboarding() {
  $('onboarding').hidden = false; $('app').hidden = true;
  $('ob-name').textContent = MODEL.name; $('ob-size').textContent = mb(MODEL.bytes);
  $('ob-base').href = MODEL.base;
  $('ob-url').value = $('ob-url').value || MODEL.url;
  $('ob-download').textContent = `Download the model (${mb(MODEL.bytes)})`;
  $('hd-mascot-btn').hidden = $('model-link').hidden = true;
  if (!mascots.ob) addMascot('ob', $('ob-mouse'), 7.4, 66, 106, base);
  mood('wait'); react('hello', HELLO_MS);
  const dev = await checkDevice();
  if (dev.ok) check('ob-gpu', 'ok', `WebGPU: ${dev.adapter}${dev.f16 ? ', f16' : ' (no f16)'}`);
  else check('ob-gpu', 'bad', `${dev.why} The model cannot run here.`);
  $('ob-download').disabled = !dev.ok;
  const disk = await checkStorage(), part = await partial();
  const room = !(disk.quota && disk.quota - disk.usage < MODEL.bytes - part);
  if (!room) check('ob-disk', 'bad', `Not enough storage: ${mb(disk.quota - disk.usage)} free, the model needs ${mb(MODEL.bytes)}.`);
  else check('ob-disk', 'ok', part ? `Storage: ready; ${mb(part)} of an earlier download will be kept.` : 'Storage: ready.');
  if (!dev.ok || !room) mood('facepalm');
}
function showApp() { $('onboarding').hidden = true; $('app').hidden = false; $('hd-mascot-btn').hidden = $('model-link').hidden = false; }
function danceWhileDownloading(on) {
  clearInterval(dancing); dancing = 0;
  if (!on) { mood('wait'); return; }
  const next = () => mood(DANCES.filter(d => d !== base)[Math.floor(Math.random() * (DANCES.length - 1))]);
  next(); dancing = setInterval(next, 4000);
}

let changingModel = false, hasWeights = false;
function updateControls() {
  const locked = changingModel || !!busy || running;
  $('model-link').classList.toggle('ready', loaded);
  $('load').hidden = loaded;
  $('unload').hidden = !loaded;
  $('unload').disabled = $('file').disabled = $('download').disabled = $('weights-update').disabled = locked;
  $('load').disabled = $('delete').disabled = $('delete-yes').disabled = locked || !hasWeights;
  $('start').disabled = !running && (locked || (goalMode() && !hasPlanner));
  for (const id of ['planner-download', 'planner-download-2', 'planner-delete', 'planner-from-url', 'planner-file', 'planner-delete-yes']) $(id).disabled = locked;
  for (const r of document.querySelectorAll('#modes input')) r.disabled = running;
  if (locked) $('planner-confirm').hidden = true;
  if (locked) $('delete-confirm').hidden = true;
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

const progressText = (done, total, rate) => `${mb(done)} of ${total ? mb(total) : '?'}${rate ? ` · ${(rate / 1e6).toFixed(1)} MB/s` : ''}${rate && total ? ` · ${Math.max(0, Math.round((total - done) / rate))} s left` : ''}`;
async function getWeights(source, strict) {
  if (busy || changingModel || running) return;
  const onboarding = !$('onboarding').hidden;
  const bar = onboarding ? $('ob-progress').querySelector('progress') : $('progress');
  const status = $(onboarding ? 'ob-status' : 'weights-status');
  status.textContent = '';
  $('ob-error').hidden = true;
  if (onboarding) { $('ob-progress').hidden = false; $('ob-download').hidden = true; } else $('weights-progress').hidden = false;
  lockWeights();
  busy = new AbortController();
  danceWhileDownloading(true);
  const show = (done, total, rate) => {
    bar.value = total ? done / total : 0;
    status.textContent = progressText(done, total, rate);
  };
  try {
    if (typeof source === 'string') await download(source, { onProgress: show, signal: busy.signal });
    else await copyFile(source, { onProgress: show });
    status.textContent = 'Checking the file…';
    const got = await finish({ strict, ...(typeof source === 'string' && { url: source }) });
    log(`stored ${mb(got.bytes)}${got.verified ? ', SHA-256 checked' : ''}`);
    danceWhileDownloading(false);
    if (got.verified) react('dab', 2400);
    if (loaded) await releaseEngine();
    showApp();
    await loadModel();
  } catch (e) {
    const msg = e.name === 'AbortError' ? 'Download stopped. Start it again to go on from where it stopped.' : `Download failed: ${e.message || e}`;
    if (onboarding) { $('ob-error').textContent = msg; $('ob-error').hidden = false; } else { modelError(msg); await weightsInfo(); }
    danceWhileDownloading(false);
    if (e.name !== 'AbortError') react('facepalm', REACT_MS);
  } finally {
    busy = null; changingModel = false; updateControls();
    if (onboarding) { $('ob-progress').hidden = true; $('ob-download').hidden = false; } else $('weights-progress').hidden = true;
  }
}
$('ob-download').onclick = () => getWeights(MODEL.url, true);
$('ob-from-url').onclick = () => { const u = $('ob-url').value.trim(); if (u) getWeights(u, u === MODEL.url); };
$('ob-file').onchange = () => { const f = $('ob-file').files[0]; if (f) getWeights(f, false); };
$('ob-cancel').onclick = $('weights-cancel').onclick = () => busy?.abort();
$('download').onclick = () => { const u = $('url').value.trim(); if (!u) { log('Enter the address of a weights file (.bin), or choose a local file.'); $('url').focus(); return; } getWeights(u, u === MODEL.url); };
$('weights-update').onclick = () => getWeights(MODEL.url, true);
$('file').onchange = () => { const f = $('file').files[0]; if (f) getWeights(f, false); };

// ---------- The planner ----------
let hasPlanner = false;
const plannerParts = kind => document.querySelectorAll(`.planner-${kind}`); // on the Run tab and in Settings
async function plannerStored() {
  const w = sidebar ? null : await stored(PLANNER), part = w || sidebar ? 0 : await partial(PLANNER);
  hasPlanner = !!w;
  $('planner-get').hidden = $('planner-download-2').hidden = hasPlanner;
  $('planner-delete').hidden = !hasPlanner;
  $('planner-weights').textContent = w ? `${PLANNER.name} · ${mb(w.bytes)} on disk` : 'Not downloaded.';
  $('planner-download').textContent = $('planner-download-2').textContent = part ? `Go on with the download (${mb(PLANNER.bytes - part)} left)` : `Download the planner (${mb(PLANNER.bytes)})`;
  showMode();
  return w;
}
async function getPlanner(source, strict) {
  if (busy || changingModel || running) return;
  for (const p of plannerParts('error')) p.hidden = true;
  for (const p of plannerParts('progress')) p.hidden = false;
  const status = text => { for (const p of plannerParts('progress')) p.querySelector('span').textContent = text; };
  const show = (done, total, rate) => {
    for (const p of plannerParts('progress')) p.querySelector('progress').value = total ? done / total : 0;
    status(progressText(done, total, rate));
  };
  status('');
  lockWeights();
  busy = new AbortController();
  updateControls();
  danceWhileDownloading(true);
  try {
    if (typeof source === 'string') {
      const disk = await checkStorage(), need = PLANNER.bytes - await partial(PLANNER);
      if (disk.quota && disk.quota - disk.usage < need) throw new Error(`not enough storage: ${mb(disk.quota - disk.usage)} free, the planner needs ${mb(need)}`);
      await download(source, { onProgress: show, signal: busy.signal }, PLANNER);
    } else await copyFile(source, { onProgress: show }, PLANNER);
    status('Checking the file…');
    const got = await finish({ strict, ...(typeof source === 'string' && { url: source }) }, PLANNER);
    log(`planner stored: ${mb(got.bytes)}${got.verified ? ', SHA-256 checked' : ''}`);
    if (plannerInfo) await releaseEngine(); // the next run loads the new file
    danceWhileDownloading(false);
    react('dab', 2400);
  } catch (e) {
    const stopped = e.name === 'AbortError', msg = stopped ? 'Download stopped. Start it again to go on from where it stopped.' : `Download failed: ${e.message || e}`;
    for (const p of plannerParts('error')) { p.textContent = msg; p.hidden = false; }
    log(msg);
    danceWhileDownloading(false);
    if (!stopped) react('facepalm', REACT_MS);
  } finally {
    busy = null; changingModel = false;
    for (const p of plannerParts('progress')) p.hidden = true;
    await plannerStored();
  }
}
$('planner-download').onclick = $('planner-download-2').onclick = () => getPlanner(PLANNER.url, true);
$('planner-from-url').onclick = () => { const u = $('planner-url').value.trim(); if (u) getPlanner(u, u === PLANNER.url); };
$('planner-file').onchange = () => { const f = $('planner-file').files[0]; $('planner-file').value = ''; if (f) getPlanner(f, false); };
for (const p of plannerParts('progress')) p.querySelector('button').onclick = () => busy?.abort();
$('planner-delete').onclick = () => { $('planner-confirm').hidden = false; $('planner-delete-no').focus(); };
$('planner-delete-no').onclick = () => { $('planner-confirm').hidden = true; };
$('planner-delete-yes').onclick = async () => {
  if (running || changingModel || busy) return;
  lockWeights();
  try {
    if (plannerInfo) await releaseEngine();
    await remove(PLANNER);
    log('planner deleted');
  } catch (e) { modelError(`Delete failed. ${e.message || e}`); }
  finally { changingModel = false; await plannerStored(); }
};
$('planner-url').value = PLANNER.url;
$('planner-base').href = PLANNER.base;

// ---------- A goal or commands ----------
const goalMode = () => !sidebar && (settings.mode ?? (hasPlanner ? 'goal' : 'lines')) === 'goal';
function showMode() {
  const goal = goalMode();
  for (const r of document.querySelectorAll('#modes input')) r.checked = r.value === (goal ? 'goal' : 'lines');
  $('goal-box').hidden = !goal; $('lines-box').hidden = goal;
  updateControls();
}
for (const r of document.querySelectorAll('#modes input')) r.onchange = async () => { settings = await saveSettings({ mode: r.value }); $('plan').hidden = $('task-state').hidden = $('run-error').hidden = true; showMode(); };
$('goal').addEventListener('change', () => api.storage.local.set({ goal: hideSecrets($('goal').value) }));
// Enter starts, Shift+Enter gives a new line.
$('goal').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!running && !$('start').disabled) $('start').click(); } });

async function weightsInfo() {
  const w = await stored();
  hasWeights = !!w;
  $('weights').textContent = w ? `${MODEL.name} · ${mb(w.bytes)} on disk` : 'No weights stored.';
  $('weights-new').hidden = !isFirstFile(w);
  $('weights').title = w ? `Stored ${new Date(w.at).toLocaleString()}` : '';
  updateControls();
  return w;
}

async function loadModel() {
  lockWeights();
  $('engine').textContent = 'Loading…';
  mood('think');
  try {
    if (sidebar) {
      const { createEngine } = await import('./engine.js');
      localEngine = await createEngine((type, data) => onPanelMessage({ to: 'panel', type, ...data }));
    } else {
      const ready = await send({ to: 'background', type: 'ensure-offscreen' });
      if (!ready?.ok) throw new Error(ready?.error || 'No offscreen document');
      const answer = await send({ to: 'offscreen', type: 'load' });
      if (!answer?.ok) throw new Error(answer?.error || 'The engine did not respond');
      // An existing offscreen engine answers without another loaded event.
      if (!loaded) setLoaded(true);
    }
    return true;
  } catch (e) {
    $('engine').textContent = 'Load failed';
    modelError(`Load failed. ${e.message || e}`);
    mood('wait'); react('facepalm', REACT_MS);
    return false;
  } finally {
    changingModel = false;
    await weightsInfo();
  }
}
$('load').onclick = loadModel;

$('delete').onclick = () => { $('delete-confirm').hidden = false; $('delete-no').focus(); };
$('delete-no').onclick = () => { $('delete-confirm').hidden = true; };
function setLoaded(on) {
  loaded = on;
  if (!on) { engineInfo = null; lastSample = null; plannerInfo = null; }
  renderPerformance();
  $('engine').textContent = on ? 'Model ready' : 'Not loaded';
  $('engine').title = '';
  updateControls();
}

async function releaseEngine() {
  if (sidebar) {
    localEngine?.gpu.device.destroy();
    localEngine = null;
  } else {
    const ready = await send({ to: 'background', type: 'ensure-offscreen' });
    if (!ready?.ok) throw new Error(ready?.error || 'No offscreen document');
    const answer = await send({ to: 'offscreen', type: 'unload' });
    if (!answer?.ok) throw new Error(answer?.error || 'The engine did not respond');
  }
  setLoaded(false);
}

async function unloadModel(deleteFile) {
  if (running || changingModel || busy) return;
  lockWeights();
  try {
    await releaseEngine();
    if (deleteFile) {
      await remove();
      log('model deleted');
      if (!sidebar) await showOnboarding();
      else $('model-source').open = true;
    } else log('model unloaded, weights kept on disk');
  } catch (e) {
    modelError(`${deleteFile ? 'Delete' : 'Unload'} failed. ${e.message || e}`);
  } finally {
    changingModel = false;
    await weightsInfo();
    if (!loaded && !deleteFile) $('load').focus();
  }
}
$('unload').onclick = () => unloadModel(false);
$('delete-yes').onclick = () => unloadModel(true);

// ---------- Commands ----------
const box = $('instruction');
function toggleTemplates(show) {
  $('templates').hidden = !show;
  $('templates-toggle').setAttribute('aria-expanded', String(show));
  $('templates-toggle').textContent = show ? 'Close' : '+ Insert action';
}
$('templates-toggle').onclick = () => toggleTemplates($('templates').hidden);
const saveText = () => api.storage.local.set({ instruction: box.value });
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
  $('forget').hidden = !c?.saved;
  $('task-link').hidden = !c?.item.url;
  if (c?.item.url) { $('task-url').href = c.item.url; $('task-url').title = c.item.task; }
  if (!c) return;
  insert(c.item.lines.join('\n'), 0, box.value.length);
  box.setSelectionRange(box.value.length, box.value.length); // a template goes after the last line
  $('scenario-name').value = c.saved ? c.item.name : '';
};
$('save').onclick = async () => {
  const name = $('scenario-name').value.trim(), lines = linesOf(box.value);
  if (!name || !lines.length) { log(!name ? 'name the commands first' : 'no commands to save'); return; }
  saved = saved.filter(s => s.name !== name).concat({ name, lines, updatedAt: Date.now() });
  await saveScenarios(saved);
  fillScenarios();
  $('scenario').value = `saved|${saved.length - 1}`; $('forget').hidden = false;
  log(`saved "${name}", ${lines.length} line${lines.length > 1 ? 's' : ''}`);
};
$('forget').onclick = async () => {
  const c = chosen();
  if (!c?.saved) return;
  saved.splice(c.index, 1);
  await saveScenarios(saved, [c.item.name]);
  fillScenarios(); $('scenario').value = ''; $('forget').hidden = true;
  log(`deleted "${c.item.name}"`);
};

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
function taskState(text, ask = false) { $('task-state').textContent = text; $('task-state').hidden = !text; $('task-state').classList.toggle('ask', ask); }

function markPlan(index, state) {
  const items = $('plan').children;
  for (let i = 0; i < items.length; i++) {
    if (i < index) items[i].className = 'done';
    else if (i === index) items[i].className = state;
  }
}

function runError(text) { $('run-error').textContent = text; $('run-error').hidden = false; }

function setRunning(on) {
  running = on;
  renderPerformance();
  updateControls();
  if (on) mood('think');
  $('start').textContent = on ? 'Stop' : 'Start on this tab';
  $('start').classList.toggle('stop', on);
}
$('start').onclick = async () => {
  if (running) {
    if (sidebar) firefoxRun?.abort();
    else { stopped = true; send({ to: 'background', type: 'stop' }); }
    return;
  }
  const goal = goalMode() ? $('goal').value.trim() : null;
  if (goal === '') { $('goal').focus(); return; }
  if (goal?.includes(HIDDEN)) { runError(`The password of this goal was not kept. Type it again in place of ${HIDDEN}.`); $('goal').focus(); return; }
  const lines = goal ? [goal] : linesOf(box.value);
  if (!lines.length) { log('enter a command first'); return; }
  const instructions = lines.map(text => ({ text, endRule: endRuleFor(text, settings.endRule) }));
  const [tab] = await api.tabs.query(sidebar ? { active: true, currentWindow: true } : { active: true, lastFocusedWindow: true });
  if (running || changingModel) return;
  if (!tab) { log('no active tab'); return; }
  lastSample = null; stopped = false;
  setRunning(true);
  for (const id of ['s-steps', 's-ms', 's-gesture', 's-status']) $(id).textContent = '–';
  $('run-error').hidden = true; taskState('');
  showPlan(goal ? [] : instructions);
  log(`start: ${goal ? 'a goal' : lines.length > 1 ? `${lines.length} lines` : `"${lines[0]}"`}`); // a goal can hold a password
  const s = settings;
  const options = { instruction: lines[0], instructions, endRule: instructions[0].endRule, cursor: s.cursor,
    theme: s.theme, size: s.size, motion: s.motion, inference: s.inference, maxSeconds: Number(s.maxSeconds) || 30 };
  if (sidebar) {
    firefoxRun = new AbortController();
    try {
      const { runFirefox } = await import('./firefox.js');
      await runFirefox(tab, options, async () => {
        if (!loaded && !hasWeights) throw new Error('Download or import the model in Settings first.');
        if (!loaded && !await loadModel()) throw new Error($('model-error').textContent);
        return localEngine;
      }, onPanelMessage, firefoxRun.signal);
    } catch (e) {
      onPanelMessage({ to: 'panel', type: 'ended', reason: e.message, failed: true });
    } finally { firefoxRun = null; }
    return;
  }
  if (goal) {
    // both models before the tab is taken: loading them takes seconds
    api.storage.local.set({ goal: hideSecrets(goal) });
    if (!plannerInfo) taskState('Loading the planner…');
    const ready = await send({ to: 'background', type: 'ensure-offscreen' });
    const [dexter, planner] = ready?.ok ? await Promise.all([send({ to: 'offscreen', type: 'load' }), send({ to: 'offscreen', type: 'load-planner' })]) : [ready, ready];
    const error = dexter?.error || planner?.error || (dexter?.ok && planner?.ok ? '' : 'the engine did not answer');
    if (stopped) { taskState('Stopped.'); setRunning(false); return; } // while the models loaded
    if (error) { taskState(''); runError(`Start failed. ${error}`); setRunning(false); return; }
    taskState('Looking at the page…');
  }
  const answer = await send({ to: 'background', type: 'start', tabId: tab.id, ...options, goal, lock: s.lock,
    capture: s.capture, frames: s.frames });
  if (answer?.ok && stopped) send({ to: 'background', type: 'stop' }); // pressed before the run could hear it
  if (!answer?.ok) { log(`start failed: ${answer?.error}`); setRunning(false); markPlan(0, 'failed'); if (goal) { taskState(''); runError(`Start failed. ${answer?.error}`); } }
};

// ---------- History ----------
const host = url => { try { return new URL(url).hostname || url; } catch { return url; } };
async function renderHistory() {
  const off = !settings.keepHistory, runs = off ? [] : await loadHistory();
  $('history-off').hidden = !off;
  $('history-empty').hidden = off || runs.length > 0;
  $('clear-history').hidden = !runs.length;
  $('runs').replaceChildren(...runs.map(r => {
    const li = document.createElement('li');
    const ok = r.goal ? r.reason === 'goal reached' : r.done >= r.lines.length;
    const head = document.createElement('div'); head.className = 'run-head';
    const when = document.createElement('time'); when.dateTime = new Date(r.at).toISOString(); when.textContent = new Date(r.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
    const site = document.createElement('span'); site.className = 'site'; site.textContent = r.title || host(r.url); site.title = r.url;
    const res = document.createElement('span'); res.className = `result ${ok ? 'ok' : 'stopped'}`; res.textContent = r.goal ? (ok ? 'reached' : 'not reached') : `${Math.min(r.done, r.lines.length)}/${r.lines.length}`; res.title = r.reason || '';
    head.append(when, site, res);
    const goal = document.createElement('p'); goal.className = 'run-goal'; goal.textContent = r.goal ?? ''; goal.hidden = !r.goal;
    const lines = document.createElement('ol'); lines.className = 'run-lines';
    for (const [i, l] of r.lines.entries()) { const x = document.createElement('li'); x.textContent = l; if (i < r.done) x.className = 'done'; lines.append(x); }
    const foot = document.createElement('div'); foot.className = 'run-foot';
    const info = document.createElement('span'); info.className = 'muted';
    info.textContent = [r.steps != null && `${r.steps} steps`, r.seconds != null && `${r.seconds} s`, r.reason].filter(Boolean).join(' · ');
    const use = document.createElement('button'); use.type = 'button'; use.textContent = 'Use these lines';
    use.onclick = () => { showTab('run'); insert(r.lines.join('\n'), 0, box.value.length); $('scenario').value = ''; };
    if (!sidebar) use.addEventListener('click', () => $('modes').querySelector('[value=lines]').click());
    use.hidden = !r.lines.length;
    foot.append(info, use);
    if (r.goal && !sidebar) {
      const again = document.createElement('button'); again.type = 'button'; again.textContent = 'Use this goal';
      again.onclick = () => { showTab('run'); $('modes').querySelector('[value=goal]').click(); $('goal').value = r.goal; $('goal').focus(); };
      foot.append(again);
    }
    li.append(head, goal, lines, foot);
    return li;
  }));
}
$('clear-history').onclick = async () => { await clearHistory(); renderHistory(); log('history cleared'); };

// ---------- Messages ----------
globalThis.events = []; // read by bench/extension-test.mjs
function onPanelMessage(msg) {
  if (msg.to !== 'panel') return;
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
      $('engine').textContent = loaded ? 'Model ready' : 'Loading…';
      log(`planner loaded in ${msg.ms} ms, GPU ${msg.gpuMB} MB`);
      renderPerformance();
      break;
    case 'looking': taskState('Looking at the page…'); break;
    case 'action':
      showAction(msg); taskState(msg.state === 'now' ? 'Working…' : 'Looking at the page…');
      if (msg.state === 'now') log(`${msg.label}${msg.by === 'person' ? ' (your choice)' : ` (${Math.round(100 * msg.p)}% of ${msg.controls} controls, ${msg.ms} ms)`}`);
      break;
    case 'question': taskState('A question waits for you on the page.', true); mood('wait'); break;
    case 'answer': taskState('Working…'); mood('think'); break;
    case 'unloaded':
      if (!sidebar) setLoaded(false);
      break;
    case 'step':
      $('s-steps').textContent = msg.n;
      $('s-ms').textContent = `${msg.ms} ms (median ${msg.medianMs}, host ${msg.hostMs})`;
      $('s-gesture').textContent = `${GESTURES[msg.gesture] ?? msg.gesture} → (${msg.pointer.join(', ')})${msg.usedFovea ? ' fovea' : ''}`;
      $('s-status').textContent = `in progress ${msg.status[0]}, done ${msg.status[1]}, impossible ${msg.status[2]}`;
      break;
    case 'preview': $('preview').src = msg.url; break;
    case 'summary': log(`${msg.steps} steps, median ${msg.medianMs ?? '–'} ms${msg.motion === 'smooth' ? `, smooth (a row takes ${msg.tickMs} ms)` : ''}, ${msg.seconds} s, waits for a clean frame: median ${msg.deferMedianMs ?? '–'} ms, max ${msg.deferMaxMs ?? '–'} ms`); break;
    case 'instruction': {
      if (msg.open) { mood(scriptLine(msg.text)?.kind === 'type' ? 'typing' : 'think'); break; }
      markPlan(msg.index, 'now'); if (msg.total > 1) log(`line ${msg.index + 1} of ${msg.total}: "${msg.text}"`);
      const kind = scriptLine(msg.text)?.kind;
      mood(kind === 'type' || kind === 'press' ? 'typing' : kind === 'wait' || kind === 'dance' ? 'wait' : 'think');
      break;
    }
    case 'pose': react(msg.clip, msg.ms); break;
    case 'ended': {
      log(`ended: ${msg.reason}`); setRunning(false);
      if (!$('task-state').hidden) {
        const text = msg.reason.replace(/^goal/, 'Goal');
        if (/^(goal reached|stopped by the user)/.test(msg.reason)) taskState(text === 'Goal reached' ? 'Goal reached.' : 'Stopped.'); else { taskState(''); runError(`${text}.`); }
      }
      const now = [...$('plan').children].findIndex(li => li.className === 'now');
      if (now >= 0) markPlan(now, /^(clicked|complete|typed|key pressed|scrolled|waited|danced|model status: complete)/.test(msg.reason) ? 'done' : 'failed');
      mood('wait');
      if (msg.dance) react(msg.dance, REACT_MS); else if (msg.failed) react('facepalm', REACT_MS);
      break;
    }
  }
}
api.runtime.onMessage.addListener(onPanelMessage);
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
  if (!sidebar) await pull().catch(() => {});
  applySettings(await loadSettings());
  saved = await loadScenarios(); fillScenarios();
  const text = (await api.storage.local.get('instruction')).instruction;
  if (text != null) box.value = text;
  $('url').value = MODEL.url;
  if (sidebar) {
    setLoaded(false);
    $('sidebar-note').hidden = false;
    for (const section of document.querySelectorAll('[data-chromium]')) section.hidden = true;
    $('model-source-label').textContent = 'Download or import weights';
    $('model-source').open = !(await weightsInfo());
    return showApp();
  }
  const status = await send({ to: 'offscreen', type: 'status' }).catch(() => null);
  setLoaded(!!status?.loaded);
  engineInfo = status?.info; lastSample = status?.sample; plannerInfo = status?.planner ?? null;
  $('goal').value = (await api.storage.local.get('goal')).goal ?? '';
  await plannerStored();
  if (await weightsInfo()) showApp(); else showOnboarding();
  send({ to: 'background', type: 'state' }).then(s => setRunning(!!s?.running)).catch(() => {});
})();

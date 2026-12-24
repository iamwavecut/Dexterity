// The person's data: settings, saved command lists and the run history. They live in
// chrome.storage.local. With sync on, they also go to chrome.storage.sync, which Chrome keeps in the
// person's Google account when Chrome sync is on, and other browsers of that account bring them back.
// chrome.storage.sync holds at most 100 KB and 8 KB per item, so it gets one item per setting set,
// per saved list and per run, and only the newest SYNC_RUNS runs.
//
// local: settings { ...DEFAULTS, updatedAt }, scenarios [{ name, lines, updatedAt }],
//        history [run, newest first, at most KEEP_RUNS]
// sync:  'settings', 'list:<name>' { name, lines, updatedAt }, 'run:<id>' run
// run: { id, at (epoch ms), url, title, lines: [text], done (lines finished), reason, steps,
//        seconds, medianMs, goal (the lines are then those that the planner chose),
//        partial (the lines are not all that was done) }
// Runs in private windows are not kept (background.js, firefox.js).

export const DEFAULTS = {
  cursor: 'dexter', theme: 'pink', size: 2.5, motion: 'smooth', inference: 'full', endRule: 'release', lock: true,
  mode: null, // 'goal' or 'lines'; until the person chooses: a goal when the planner is stored
  askEach: false, // a goal: the person allows every action
  capture: 'tab', frames: 'jpeg50', maxSeconds: 30, keepHistory: true, sync: false,
};
const KEEP_RUNS = 300, SYNC_RUNS = 60, MAX_LINE = 300;
const ITEM_BYTES = 7500; // of the 8192 that one synced item may have
const { local, sync } = (globalThis.browser ?? globalThis.chrome).storage;

// settings saved before there was one 'settings' item
const OLD_KEYS = ['endRule', 'cursor', 'motion', 'lock', 'capture', 'frames', 'maxSeconds', 'theme'];

export async function loadSettings() {
  const got = await local.get(['settings', ...OLD_KEYS]);
  if (got.settings) return { ...DEFAULTS, ...got.settings };
  const old = Object.fromEntries(OLD_KEYS.filter(k => got[k] !== undefined).map(k => [k, got[k]]));
  return { ...DEFAULTS, ...old };
}

export async function saveSettings(patch) {
  const settings = { ...(await loadSettings()), ...patch, updatedAt: Date.now() };
  await local.set({ settings });
  if (settings.sync) await toSync({ settings: syncedSettings(settings) });
  return settings;
}
// whether sync is on is a choice of this browser, not of the account
const syncedSettings = s => { const { sync: _, mode: __, ...rest } = s; return rest; }; // nor the mode: the planner can be missing elsewhere

export async function loadScenarios() { return (await local.get('scenarios')).scenarios || []; }

export async function saveScenarios(list, removed = []) {
  const now = Date.now();
  const scenarios = list.map(s => ({ name: s.name, lines: s.lines, updatedAt: s.updatedAt || now }));
  await local.set({ scenarios });
  if ((await loadSettings()).sync) {
    await toSync(syncedLists(scenarios));
    if (removed.length) await sync.remove(removed.map(n => `list:${n}`)).catch(() => {});
  }
}

export async function loadHistory() { return (await local.get('history')).history || []; }

// A run that ended: kept when the person keeps history.
export async function addRun(run) {
  const settings = await loadSettings();
  if (!settings.keepHistory) return;
  const entry = { ...run, lines: run.lines.map(l => l.slice(0, MAX_LINE)) };
  const history = [entry, ...(await loadHistory()).filter(r => r.id !== entry.id)].slice(0, KEEP_RUNS);
  await local.set({ history });
  if (settings.sync) await putRuns([entry]);
}

export async function clearHistory() {
  await local.set({ history: [] });
  const all = await sync.get(null).catch(() => ({}));
  const runs = Object.keys(all).filter(k => k.startsWith('run:'));
  if (runs.length) await sync.remove(runs).catch(() => {});
}

// Sync on: what the account has comes down first (its settings win when they are newer, lists and runs
// are merged), then what this browser has goes up. Sync off: the account keeps its copy; this browser
// stops sending. Turning sync on is no change of the settings: with a new date they would win over
// those of the account.
export async function setSync(on) {
  await local.set({ settings: { ...(await loadSettings()), sync: on } });
  if (on) {
    await pull();
    await toSync({ settings: syncedSettings(await loadSettings()) });
    await toSync(syncedLists(await loadScenarios()));
    await putRuns(await loadHistory());
  }
  return loadSettings();
}

// The account's data into this browser.
export async function pull() {
  const settings = await loadSettings();
  if (!settings.sync) return;
  const all = await sync.get(null).catch(() => ({}));
  const writes = {};
  if (all.settings && (all.settings.updatedAt || 0) > (settings.updatedAt || 0)) writes.settings = { ...settings, ...all.settings, sync: true, mode: settings.mode };
  const remoteLists = Object.entries(all).filter(([k]) => k.startsWith('list:')).map(([, v]) => v);
  if (remoteLists.length) {
    const byName = new Map((await loadScenarios()).map(s => [s.name, s]));
    for (const s of remoteLists) if (!byName.has(s.name) || (s.updatedAt || 0) > (byName.get(s.name).updatedAt || 0)) byName.set(s.name, s);
    writes.scenarios = [...byName.values()];
  }
  const remoteRuns = Object.entries(all).filter(([k]) => k.startsWith('run:')).map(([, v]) => v);
  if (remoteRuns.length && settings.keepHistory) {
    const byId = new Map((await loadHistory()).map(r => [r.id, r]));
    for (const r of remoteRuns) if (!byId.has(r.id)) byId.set(r.id, r); // a synced run can be a shortened one
    writes.history = [...byId.values()].sort((a, b) => b.at - a.at).slice(0, KEEP_RUNS);
  }
  if (Object.keys(writes).length) await local.set(writes);
}

// A change in the account (another browser): lists removed there go here too.
export async function onSyncChanged(changes) {
  if (!(await loadSettings()).sync) return;
  const gone = Object.entries(changes).filter(([k, c]) => k.startsWith('list:') && c.newValue === undefined).map(([k]) => k.slice(5));
  if (gone.length) await local.set({ scenarios: (await loadScenarios()).filter(s => !gone.includes(s.name)) });
  await pull();
}

async function toSync(items) {
  try { await sync.set(items); } catch (e) { console.warn('sync:', e.message || e); }
}
const bytes = run => new TextEncoder().encode(JSON.stringify(run)).length;
// A list that is too long for one item stays here; with it, no list would go up.
const syncedLists = lists => Object.fromEntries(lists.map(s => [`list:${s.name}`, s]).filter(([, s]) => bytes(s) <= ITEM_BYTES));
// A run as it goes to the account: with shorter lines when it is too large for one item.
function syncedRun(run) {
  for (const max of [120, 60, 30, 15]) {
    if (bytes(run) <= ITEM_BYTES) break;
    run = { ...run, partial: true, title: run.title.slice(0, 120), url: run.url.slice(0, 300), ...(run.goal && { goal: run.goal.slice(0, 1000) }), lines: run.lines.map(l => l.slice(0, max)) };
  }
  while (bytes(run) > ITEM_BYTES && run.lines.length) run = { ...run, lines: run.lines.slice(0, run.lines.length * 0.8 | 0) };
  return run;
}
// The runs in the account, newest first.
async function syncRuns() {
  const all = await sync.get(null).catch(() => ({}));
  return Object.entries(all).filter(([k]) => k.startsWith('run:')).map(([, r]) => r).sort((a, b) => b.at - a.at);
}
// Runs (newest first) into the account. When it is full, its oldest runs go.
async function putRuns(runs) {
  let list = runs.slice(0, SYNC_RUNS).map(syncedRun);
  while (list.length) {
    try { await sync.set(Object.fromEntries(list.map(r => [`run:${r.id}`, r]))); break; } catch (e) {
      if (!/quota_?bytes(?!_?per)/i.test(e.message ?? e)) { console.warn('sync:', e.message || e); return; }
      const other = (await syncRuns()).filter(r => !list.some(x => x.id === r.id));
      if (other.length) await sync.remove(other.slice(-5).map(r => `run:${r.id}`)).catch(() => {});
      else list = list.slice(0, list.length >> 1);
    }
  }
  const old = (await syncRuns()).slice(SYNC_RUNS);
  if (old.length) await sync.remove(old.map(r => `run:${r.id}`)).catch(() => {});
}

// The person's data: settings, saved command lists and the run history. They live in
// B.storage.local. With sync on, they also go to B.storage.sync, which Chrome keeps in the
// person's Google account when Chrome sync is on, and other browsers of that account bring them back.
// B.storage.sync holds at most 100 KB and 8 KB per item, so it gets one item per setting set,
// per saved list and per run, and only the newest SYNC_RUNS runs.
//
// local: settings { ...DEFAULTS, updatedAt }, scenarios [{ name, lines, updatedAt }],
//        history [run, newest first, at most KEEP_RUNS]
// sync:  'settings', 'list:<name>' { name, lines, updatedAt }, 'run:<id>' run
// run: { id, at (epoch ms), url, title, lines: [text], done (lines finished), reason, steps,
//        seconds, medianMs }

const B = globalThis.browser ?? globalThis.chrome;
export const DEFAULTS = {
  cursor: 'dexter', theme: 'pink', size: 2.5, motion: 'smooth', inference: 'full', endRule: 'release', lock: true,
  capture: 'tab', frames: 'jpeg50', maxSeconds: 30, keepHistory: true, sync: false,
};
const KEEP_RUNS = 300, SYNC_RUNS = 60, MAX_LINE = 300;
const local = B.storage.local, sync = B.storage.sync;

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
const syncedSettings = s => { const { sync: _, ...rest } = s; return rest; };

export async function loadScenarios() { return (await local.get('scenarios')).scenarios || []; }

export async function saveScenarios(list, removed = []) {
  const now = Date.now();
  const scenarios = list.map(s => ({ name: s.name, lines: s.lines, updatedAt: s.updatedAt || now }));
  await local.set({ scenarios });
  if ((await loadSettings()).sync) {
    await toSync(Object.fromEntries(scenarios.map(s => [`list:${s.name}`, s])));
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
  if (settings.sync) { await toSync({ [`run:${entry.id}`]: entry }); await trimSyncRuns(); }
}

export async function clearHistory() {
  await local.set({ history: [] });
  const all = await sync.get(null).catch(() => ({}));
  const runs = Object.keys(all).filter(k => k.startsWith('run:'));
  if (runs.length) await sync.remove(runs).catch(() => {});
}

// Sync on: what this browser has goes up, what the account has comes down (newer settings win,
// lists and runs are merged). Sync off: the account keeps its copy; this browser stops sending.
export async function setSync(on) {
  const settings = await saveSettings({ sync: on });
  if (!on) return settings;
  await pull();
  const merged = await loadSettings();
  await toSync({ settings: syncedSettings(merged) });
  const scenarios = await loadScenarios();
  await toSync(Object.fromEntries(scenarios.map(s => [`list:${s.name}`, s])));
  const runs = (await loadHistory()).slice(0, SYNC_RUNS);
  await toSync(Object.fromEntries(runs.map(r => [`run:${r.id}`, r])));
  await trimSyncRuns();
  return merged;
}

// The account's data into this browser.
export async function pull() {
  const settings = await loadSettings();
  if (!settings.sync) return;
  const all = await sync.get(null).catch(() => ({}));
  const writes = {};
  if (all.settings && (all.settings.updatedAt || 0) > (settings.updatedAt || 0)) writes.settings = { ...settings, ...all.settings, sync: true };
  const remoteLists = Object.entries(all).filter(([k]) => k.startsWith('list:')).map(([, v]) => v);
  if (remoteLists.length) {
    const byName = new Map((await loadScenarios()).map(s => [s.name, s]));
    for (const s of remoteLists) if (!byName.has(s.name) || (s.updatedAt || 0) > (byName.get(s.name).updatedAt || 0)) byName.set(s.name, s);
    writes.scenarios = [...byName.values()];
  }
  const remoteRuns = Object.entries(all).filter(([k]) => k.startsWith('run:')).map(([, v]) => v);
  if (remoteRuns.length && settings.keepHistory) {
    const byId = new Map((await loadHistory()).map(r => [r.id, r]));
    for (const r of remoteRuns) byId.set(r.id, r);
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
async function trimSyncRuns() {
  const all = await sync.get(null).catch(() => ({}));
  const runs = Object.entries(all).filter(([k]) => k.startsWith('run:')).sort((a, b) => b[1].at - a[1].at);
  if (runs.length > SYNC_RUNS) await sync.remove(runs.slice(SYNC_RUNS).map(([k]) => k)).catch(() => {});
}

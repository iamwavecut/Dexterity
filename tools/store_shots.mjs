// Material for the Chrome Web Store screenshots (tools/store_compose.mjs) and the promo video: real
// runs of the built extension in Chrome for Testing, as bench/extension-test.mjs does them (the bench
// profile holds the weights). The panel page is in a window of its own beside the page; the tool types
// the lines or the goal into the real panel and presses its Start button (in the panel, chrome.tabs.query answers
// with the page's tab, and the start message asks for the route of the mouse).
// For each run, OUT/<name>/: page-<moment>.png and panel-<moment>.png (device pixels, SCALE x), and
// data.json: the lines, the view, the moments (with the boxes of panel parts, CSS px), the route of
// the mouse (CSS px, epoch ms), the clicks; the run starts with the pointer at the view's centre.
//   --record: screencast frames of both windows too (OUT/<name>/page, OUT/<name>/panel)
// Usage: node tools/store_shots.mjs OUT [--only a,b] [--record] [--scale 2]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chromeForTesting, unpackedId } from './chromium.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (name, def) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : def);
const OUT = path.resolve(argv[0] && !argv[0].startsWith('--') ? argv[0] : 'store-shots');
const only = opt('only', null)?.split(',') ?? null, scale = Number(opt('scale', 2)), recording = argv.includes('--record');
const PANEL_W = 360;
const weights = '.cache/model/dexter-tcq3-v2.bin', planner = '.cache/planner/t-decision-1-2b-4bit.bin';

// moments: when to take the pair of screenshots: [name, event test, delay ms]
// Wikipedia keeps the appearance in the profile: back to Light and Standard, so the clicks change it
const WIKI = { url: 'https://en.wikipedia.org/wiki/Computer_mouse', view: [1280, 720], moments: [['end', e => e.type === 'ended', 700]],
  prepare: page => page.evaluate(() => {
    for (const id of ['skin-client-pref-skin-theme-value-day', 'skin-client-pref-vector-feature-custom-font-size-value-1']) {
      const input = document.getElementById(id);
      if (input && !input.checked) input.click();
    }
  }) };
const RUNS = [
  { name: 'wiki', ...WIKI, lines: ['Click "Dark" under "Color" in the Appearance panel', 'Click "Large" under "Text" in the Appearance panel'] },
  { name: 'goal', ...WIKI, goal: 'Make the text large and switch the page to dark' },
  // the planner asks for permission; the picture is of the question, then the run is stopped
  { name: 'ask', scene: 'dialog', view: [1280, 720], goal: 'Delete the project', stop: true,
    moments: [['ask', e => e.type === 'question', 900]] },
  { name: 'shop', scene: 'shop', view: [1280, 800],
    lines: ['Click the "Search products" field', 'Type "trail socks"', 'Add the wool socks to the cart', 'Wait 2 s', 'Open the shopping cart', 'Dance'],
    moments: [['pose', e => e.type === 'instruction' && e.index === 3, 1000], ['done', e => e.type === 'ended', 900]] },
  { name: 'transfer', url: 'https://www.interfacegym.com/task/transfer_list-mui-v2-T10?mode=benchmark&bench=v2', view: [1280, 720],
    lines: ['Click the "Customize columns" button', 'Click the "Profit margin" checkbox', 'Click the ">" button', 'Click the "Notes" checkbox', 'Click the "<" button'],
    moments: [['end', e => e.type === 'ended', 400]] },
  { name: 'onboarding', scene: 'shop', view: [1280, 800], fresh: true },
  { name: 'settings', scene: 'shop', view: [1280, 800], settings: true },
].filter(r => !only || only.includes(r.name));

execFileSync('node', [path.join(root, 'tools/build_extension.mjs')], { stdio: ['ignore', process.stderr, process.stderr] });
const ext = path.join(root, 'dist/extension');
const extId = unpackedId(ext);
const server = http.createServer((req, res) => {
  const file = path.join(root, decodeURIComponent(req.url.split('?')[0]));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Length': fs.statSync(file).size, 'Access-Control-Allow-Origin': '*' });
  const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  if (!req.url.endsWith('?slow')) { stream.pipe(res); return; }
  // the first start: about 20 MB a second, so that the picture shows a download at work
  (async () => { for await (const part of stream) { res.write(part); await new Promise(r => setTimeout(r, 50)); } res.end(); })();
}).listen(0);
const base = `http://localhost:${server.address().port}`;

async function launch(profile, [w, h]) {
  fs.rmSync(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(profile, {
    headless: true, executablePath: chromeForTesting(), viewport: null, locale: 'en-US',
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--allowlisted-extension-id=${extId}`, `--window-size=${w},${h}`,
      '--silent-debugger-extension-api', `--force-device-scale-factor=${scale}`, '--lang=en-US'],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  return { context, worker };
}
async function fit(context, page, w, h) {
  const s = await context.newCDPSession(page);
  const { windowId } = await s.send('Browser.getWindowForTarget');
  for (let i = 0; i < 4; i++) {
    const [iw, ih] = await page.evaluate(() => [innerWidth, innerHeight]);
    if (iw === w && ih === h) break;
    const { bounds } = await s.send('Browser.getWindowBounds', { windowId });
    await s.send('Browser.setWindowBounds', { windowId, bounds: { width: bounds.width + w - iw, height: bounds.height + h - ih } });
    await page.waitForTimeout(200);
  }
  await s.detach();
}
async function openPanel(context, worker, h) {
  await worker.evaluate(url => chrome.windows.create({ url, type: 'normal', width: 400, height: 900 }), `chrome-extension://${extId}/panel.html`);
  let panel; // a new page has its address a little later
  for (const end = Date.now() + 60000; !(panel = context.pages().find(p => p.url().endsWith('/panel.html')));) { if (Date.now() > end) throw new Error('the panel did not open'); await new Promise(r => setTimeout(r, 100)); }
  await panel.waitForLoadState();
  await fit(context, panel, PANEL_W, h);
  // a window is at least 500 px wide: the panel's view is emulated at PANEL_W, as a side panel
  const s = await context.newCDPSession(panel);
  await s.send('Emulation.setDeviceMetricsOverride', { width: PANEL_W, height: h, deviceScaleFactor: scale, mobile: false });
  panel.__emulation = s;
  if (await panel.evaluate(() => innerWidth) !== PANEL_W) throw new Error('the panel view is not PANEL_W wide');
  return panel;
}
// The models of a run, in the extension's storage of this profile.
async function store(panel, files) {
  const list = Object.entries(files).map(([name, file]) => [name, `${base}/${file}`, fs.statSync(path.join(root, file)).size]);
  const changed = await panel.evaluate(async list => {
    const dir = await navigator.storage.getDirectory();
    let changed = false;
    for (const [name, url, size] of list) {
      const handle = await dir.getFileHandle(name, { create: true });
      if ((await handle.getFile()).size === size) continue;
      await (await fetch(url)).body.pipeTo(await handle.createWritable());
      changed = true;
    }
    return changed;
  }, list);
  if (changed) await panel.reload();
}
async function record(context, page, dir, [w, h]) {
  fs.mkdirSync(dir, { recursive: true });
  const s = await context.newCDPSession(page);
  const frames = [];
  s.on('Page.screencastFrame', e => {
    const file = `${String(frames.length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(e.data, 'base64'));
    frames.push({ file, t: e.metadata.timestamp });
    s.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
  });
  await s.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: w * scale, maxHeight: h * scale });
  return async () => { await s.send('Page.stopScreencast').catch(() => {}); fs.writeFileSync(path.join(dir, 'times.json'), JSON.stringify(frames)); await s.detach().catch(() => {}); };
}
const events = (panel, n = 0) => panel.evaluate(n => globalThis.events.slice(n).map(e => (e.type === 'model-frames' || e.type === 'preview' ? { type: e.type } : e)), n);
async function until(panel, test, ms = 90000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await events(panel)).find(test)) return; await panel.waitForTimeout(40); }
  throw new Error('timed out');
}
async function openPage(context, run) {
  const page = context.pages()[0] || await context.newPage();
  if (run.scene) await page.goto(`${base}/tests/scenes/${run.scene}.html`);
  else { await page.goto(run.url, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => {}); await page.waitForTimeout(1500); }
  if (run.prepare) { await run.prepare(page); await page.waitForTimeout(800); }
  await fit(context, page, ...run.view);
  await page.evaluate(() => { window.__clicks = []; document.addEventListener('click', e => window.__clicks.push([e.clientX, e.clientY, Date.now()]), true); });
  return page;
}

for (const run of RUNS) {
  const dir = path.join(OUT, run.name);
  fs.mkdirSync(dir, { recursive: true });
  const profile = run.fresh ? fs.mkdtempSync(path.join(os.tmpdir(), 'dexterity-fresh-')) : path.join(process.env.TMPDIR || '/tmp', 'dexterity-ext-profile');
  const { context, worker } = await launch(profile, run.view);
  const page = await openPage(context, run);
  const panel = await openPanel(context, worker, run.view[1]);
  const data = { name: run.name, view: run.view, panel: [PANEL_W, run.view[1]], scale, url: page.url(), title: await page.title(), lines: run.lines ?? [], goal: run.goal ?? null, moments: [] };
  const PARTS = ['#hd-mascot', '#instruction', '#goal', '#plan', '#start', '#log', '#ob-mouse', '#ob-gpu', '#ob-disk', '#ob-progress', '#themes', '#size-field', '#mouse-preview', '#cursor', '#motion'];
  const pair = async name => {
    const at = Date.now();
    await Promise.all([page.screenshot({ path: path.join(dir, `page-${name}.png`) }), panel.screenshot({ path: path.join(dir, `panel-${name}.png`) })]);
    const boxes = await panel.evaluate(sels => Object.fromEntries(sels.map(s => { const r = document.querySelector(s)?.getBoundingClientRect(); return [s, r && r.width ? [r.x, r.y, r.width, r.height] : null]; })), PARTS);
    data.moments.push({ name, at, boxes });
  };
  if (run.fresh) {
    // the first run: the model downloads (from the local server, slowly)
    await panel.waitForSelector('#onboarding:not([hidden])');
    await panel.waitForSelector('#ob-gpu[data-state="ok"]', { timeout: 20000 });
    const stop = recording ? await record(context, panel, path.join(dir, 'panel'), data.panel) : null;
    await panel.waitForTimeout(1200);
    await panel.evaluate(url => { document.getElementById('ob-url').value = url; document.getElementById('ob-from-url').click(); document.querySelector('details.other').open = false; }, `${base}/${weights}?slow`);
    await panel.waitForTimeout(recording ? 9000 : 6500);
    await pair('download');
    await panel.click('#ob-progress button');
    await panel.waitForTimeout(500);
    if (stop) await stop();
  } else if (run.settings) {
    await panel.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    await panel.click('#tab-settings');
    await panel.evaluate(() => document.querySelector('#themes').closest('section').scrollIntoView());
    await panel.waitForTimeout(1200);
    await pair('settings');
  } else {
    await store(panel, { 'dexter.bin': weights, ...(run.goal && { 'planner.bin': planner }) });
    await panel.waitForSelector('#app:not([hidden])', { timeout: 20000 });
    const loaded = await panel.evaluate(async types => { await chrome.runtime.sendMessage({ to: 'background', type: 'ensure-offscreen' }); return Promise.all(types.map(type => chrome.runtime.sendMessage({ to: 'offscreen', type }))); }, ['load', ...(run.goal ? ['load-planner'] : [])]);
    if (loaded.some(r => !r?.ok)) throw new Error(`the models did not load: ${JSON.stringify(loaded)}`);
    const box = run.goal ? '#goal' : '#instruction';
    await panel.evaluate(mode => document.querySelector(`#modes input[value=${mode}]`).click(), run.goal ? 'goal' : 'lines');
    await panel.waitForSelector(box, { state: 'visible' });
    const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(x => x.url === url)?.id, page.url());
    await panel.evaluate(([id, box]) => {
      chrome.tabs.query = async () => [{ id }];
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg, ...rest) => send(msg?.type === 'start' ? { ...msg, debugFrames: true, maxSeconds: 45 } : msg, ...rest);
      const b = document.querySelector(box); b.value = ''; b.dispatchEvent(new Event('input')); b.dispatchEvent(new Event('change'));
    }, [tabId, box]);
    const stops = recording ? [await record(context, page, path.join(dir, 'page'), run.view), await record(context, panel, path.join(dir, 'panel'), data.panel)] : [];
    await panel.waitForTimeout(500);
    await panel.click(box);
    await panel.keyboard.type(run.goal ?? run.lines.join('\n'), { delay: recording ? 38 : 0 });
    await panel.waitForTimeout(400);
    data.t0 = Date.now();
    await panel.click('#start');
    for (const [name, test, delay] of run.moments) {
      await until(panel, test);
      await panel.waitForTimeout(delay);
      await pair(name);
    }
    if (run.stop) await panel.click('#start');
    await until(panel, e => e.type === 'ended');
    await panel.waitForTimeout(2600);
    for (const stop of stops) await stop();
    const ev = await events(panel);
    data.events = ev.filter(e => ['route', 'step', 'instruction', 'action', 'question', 'ended', 'pose', 'summary'].includes(e.type));
    data.clicks = await page.evaluate(() => window.__clicks ?? null);
  }
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(data));
  await context.close();
  if (run.fresh) fs.rmSync(profile, { recursive: true, force: true });
  const ended = data.events?.find(e => e.type === 'ended');
  console.log(`${run.name}: ${data.moments.map(m => m.name).join(', ')}${ended ? ` · ${ended.reason}` : ''}${data.clicks ? ` · clicks ${JSON.stringify(data.clicks.map(c => c.slice(0, 2)))}` : ''}`);
}
server.close();

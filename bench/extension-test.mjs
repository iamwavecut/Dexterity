// End-to-end test of the unpacked extension (dist/extension) on the synthetic scenes
// (tests/scenes, targets from tools/scenes.mjs): weights into OPFS, model load, then one run per
// task through the service worker; the click target is checked against the scene's target box.
// Usage: node bench/extension-test.mjs [--weights .cache/model/dexter-tcq3-v2.bin] [--tasks 0,5,9 | --chain 6+7,1+0]
//        [--capture cdp|tab] [--frames jpeg50|webp100|png] [--end release|status] [--cursor dexter|arrow|hidden]
//        [--theme pink|blue|green|lilac|yellow] [--size 2.5] [--motion smooth|real] [--inference full|fast] [--lock on|off] [--video DIR]
//        [--video-scale 1|2] [--dump DIR] [--max 30] [--headed] [--profile DIR] [--cb all|NAME,NAME]
// --canvas [rotation] runs visual commands on a WebGL surface at 2015x1599.
// --small reduces the canvas targets to 28 px. Use EXTRA_FLAGS=--force-device-scale-factor=2 for Retina.
// --check-unload unloads and reloads the stored model through the panel before the first task.
// --video records the page as a person sees it; --dump saves the model's two input frames per step.
// --chain runs tasks of one scene as the lines of one run (the panel's multi-line commands): 6+7 is
// task 6, then task 7 on the same stream; each line must click its own target. --text "a|b" gives
// other words for the lines of a one-chain run (the targets stay).
// --cb runs the component demos of extension/scenarios.js (ComponentBench v2 tasks, by name or task
// id) on their live pages at a 1280x720 view, line by line; a task passes when the page shows its
// success banner (#cb-success-banner). --lines "a|b" replaces the lines of a one-task --cb run.
// --page URL --text "a|b" runs free lines on a live site at a 1280x720 view (no targets: the clicks,
// the final address and a screenshot are kept); --clear-cookies first drops the profile's cookies, so
// the site shows its consent dialog again. A URL without a scheme is a file of this repository (for
// example bench/keys-test.html); when the page has window.__report(), its answer goes to the result.
// Env: CFT=browser binary, EXTRA_FLAGS='--flag --flag'.
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { SCENARIOS, endRuleFor } from '../extension/scenarios.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const weights = args.weights || '.cache/model/dexter-tcq3-v2.bin';
const targets = args.canvas ? [] : JSON.parse(fs.readFileSync(path.join(root, '.cache/scenes/targets.json')));
const tasks = (args.tasks ? String(args.tasks).split(',').map(Number) : targets.map((_, i) => i));
// --scene NAME --text "a|b|c": one run of free lines on a scene, without targets (clicks only)
const freeScene = args.scene ? String(args.scene) : null;
const canvas = args.canvas && [
  ['Click the "Sync State" menu row', 'Sync State'],
  ['Click the "Inventry" button', 'Inventory'],
  ['Click the button to see where I am on the map', 'World Map'],
  ['Click the gear menu for changing preferences', 'Settings'],
  ['Click to open the list of items I own', 'Inventory'],
  ['Click the Map button', 'World Map'],
];
const livePage = canvas ? `bench/canvas-test.html?shift=${args.canvas === true ? 0 : Number(args.canvas)}${args.small ? '&small' : ''}`
  : args.page ? String(args.page) : null;
const demos = SCENARIOS.flatMap(g => g.items).filter(i => i.task);
const cbNames = args.cb ? String(args.cb).split(',') : null;
const cbRuns = cbNames && demos.filter(i => cbNames.includes('all') || cbNames.includes(i.name) || cbNames.includes(i.task)).map(cb => ({ cb }));
if (cbNames && !cbRuns.length) throw new Error(`no component demo named ${args.cb}`);
const runs = cbRuns ?? (livePage ? [{ page: livePage }] : freeScene ? [null] : args.chain ? String(args.chain).split(',').map(c => c.split('+').map(Number)) : tasks.map(t => [t]));
for (const r of runs) if (Array.isArray(r) && new Set(r.map(t => targets[t].scene)).size > 1) throw new Error(`chain ${r.join('+')} spans scenes`);
const texts = canvas ? canvas.map(([prompt]) => prompt) : args.text ? String(args.text).split('|') : null;
if ((freeScene || livePage) && !texts) throw new Error('--scene and --page need --text');
if (texts && !freeScene && !livePage && (runs.length !== 1 || texts.length !== runs[0].length)) throw new Error('--text needs one chain with as many lines');
const linesOf = run => (run ? run.map((i, k) => texts?.[k] ?? targets[i].task) : texts);
const capture = args.capture || 'tab', frames = args.frames || 'jpeg50', endRule = args.end || 'release', maxSeconds = Number(args.max || 30);
const inference = args.inference || 'full';
if (!['full', 'fast'].includes(inference)) throw new Error('Invalid inference profile');
const motion = args.motion || 'smooth';
const cursor = args.cursor || 'dexter', theme = args.theme || 'pink', mouseSize = Number(args.size || 2.5), lock = (args.lock || 'on') === 'on', dump = args.dump ? String(args.dump) : null;
// --video-scale 2 records device pixels of a 2x view (EXTRA_FLAGS=--force-device-scale-factor=2)
const videoScale = Number(args['video-scale'] || 1);
const profile = args.profile || path.join(process.env.TMPDIR || '/tmp', 'dexterity-ext-profile');

execFileSync('node', [path.join(root, 'tools/build_extension.mjs')], { stdio: ['ignore', process.stderr, process.stderr] });
const ext = path.join(root, 'dist/extension');
// tab video needs the extension to be invoked on the tab (a click on its icon); the test cannot
// click it, so the extension's id is allowlisted instead (an unpacked id is the hash of its path)
const extId = [...crypto.createHash('sha256').update(fs.realpathSync(ext)).digest('hex').slice(0, 32)].map(h => String.fromCharCode(97 + parseInt(h, 16))).join('');

const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.bin': 'application/octet-stream', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const file = path.join(root, decodeURIComponent(req.url.split('?')[0]));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Content-Length': fs.statSync(file).size, 'Access-Control-Allow-Origin': '*' });
  fs.createReadStream(file).pipe(res);
}).listen(0);
const base = `http://localhost:${server.address().port}`;

// Branded Chrome ignores --load-extension; use Chrome for Testing (CFT=path, else the newest one in
// the Playwright cache).
function chromeForTesting() {
  if (process.env.CFT) return process.env.CFT;
  const cache = path.join(process.env.HOME, process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
  for (const dir of fs.readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1])) {
    const mac = path.join(cache, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    const candidates = [mac, mac.replace('-arm64', '-x64'), path.join(cache, dir, 'chrome-linux/chrome'), path.join(cache, dir, 'chrome-linux64/chrome'), path.join(cache, dir, 'chrome-win/chrome.exe')];
    const found = candidates.find(f => fs.existsSync(f));
    if (found) return found;
  }
  return undefined;
}
// A persistent profile keeps the service worker script of an earlier build and runs it even after
// --load-extension of new files (the extension pages load from disk, the worker does not): its
// store goes before each launch. The weights in OPFS stay.
fs.rmSync(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
const context = await chromium.launchPersistentContext(profile, {
  // no viewport emulation: the CDP screencast and tab capture record the real view, so the window
  // itself must be 1280x800 (headless has no browser frame around the view)
  headless: !args.headed, executablePath: chromeForTesting(), viewport: null,
  // --silent-debugger-extension-api hides the debugging bar, which would shrink the view mid-run
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--allowlisted-extension-id=${extId}`, '--window-size=1280,800', '--silent-debugger-extension-api',
    ...(process.env.EXTRA_FLAGS ? process.env.EXTRA_FLAGS.split(' ') : [])],
});
// The running worker must be this build's (see the profile note above).
async function freshWorker() {
  const w = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const live = await w.evaluate(() => globalThis.dexterity?.start?.toString() ?? '').catch(() => '');
  if (!live || !fs.readFileSync(path.join(ext, 'background.js'), 'utf8').includes(live)) throw new Error('the service worker is older than dist/extension/background.js');
  return w;
}
const worker = await freshWorker();
const id = worker.url().split('/')[2];
const panel = await context.newPage();
panel.on('console', m => process.stderr.write(`[panel] ${m.text()}\n`));
await panel.goto(`chrome-extension://${id}/panel.html`);

const result = { weights, capture, frames, endRule, cursor, theme, size: mouseSize, motion, inference, lock, tasks: [] };
// weights into OPFS (skipped when the same file is stored: two weights files can have the same size)
const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, weights))).digest('hex');
result.store = await panel.evaluate(async ({ url, sha }) => {
  const root = await navigator.storage.getDirectory();
  try {
    const kept = await (await (await root.getFileHandle('dexter.bin')).getFile()).arrayBuffer();
    if (Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', kept)), b => b.toString(16).padStart(2, '0')).join('') === sha) return 'kept';
  } catch {}
  const t0 = performance.now();
  const response = await fetch(url);
  const handle = await root.getFileHandle('dexter.bin', { create: true });
  await response.body.pipeTo(await handle.createWritable());
  return `copied in ${Math.round(performance.now() - t0)} ms`;
}, { url: `${base}/${weights}`, sha });
result.load = await panel.evaluate(async () => {
  await chrome.runtime.sendMessage({ to: 'background', type: 'ensure-offscreen' });
  const t0 = performance.now();
  const answer = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'load' });
  return { ...answer, wallMs: Math.round(performance.now() - t0), event: globalThis.events.find(e => e.type === 'loaded') };
});
console.error(JSON.stringify({ store: result.store, load: result.load }));

if (args['check-unload']) {
  // The panel may have opened before the test stored the weights.
  await panel.reload();
  await panel.click('#model-link');
  const status = () => panel.evaluate(() => chrome.runtime.sendMessage({ to: 'offscreen', type: 'status' }));
  const file = () => panel.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const f = await (await root.getFileHandle('dexter.bin')).getFile();
    return { bytes: f.size, modified: f.lastModified };
  });
  const before = await file();
  await panel.click('#unload');
  await panel.waitForSelector('#load:enabled');
  if ((await status()).loaded !== false) throw new Error('The engine is still loaded.');
  const after = await file();
  if (after.bytes !== before.bytes || after.modified !== before.modified) throw new Error('Unload changed the weights file.');
  await panel.click('#load');
  await panel.waitForSelector('#unload:enabled', { timeout: 60000 });
  if (!(await status()).loaded) throw new Error('Reload failed.');
  result.unload = { bytesKept: after.bytes, reloaded: true };
}

// Resize the window so that the view (innerWidth x innerHeight) is exactly width x height.
async function fitView(page, width, height) {
  const session = await context.newCDPSession(page);
  const { windowId } = await session.send('Browser.getWindowForTarget');
  for (let i = 0; i < 4; i++) {
    const [iw, ih] = await page.evaluate(() => [innerWidth, innerHeight]);
    if (iw === width && ih === height) break;
    const { bounds } = await session.send('Browser.getWindowBounds', { windowId });
    await session.send('Browser.setWindowBounds', { windowId, bounds: { width: bounds.width + width - iw, height: bounds.height + height - ih } });
    await page.waitForTimeout(200);
  }
  await session.detach();
}
// Target box in the live page (same locators as tools/scenes.mjs).
async function targetBox(page, g) {
  const loc = g.role ? page.getByRole(g.role, { name: g.name, exact: true })
    : g.placeholder ? page.getByPlaceholder(g.placeholder)
    : g.label ? page.getByLabel(g.label)
    : g.nth_button ? page.getByRole('button', { name: g.nth_button }).nth(g.index)
    : page.getByText(g.text, { exact: true });
  const b = await loc.first().boundingBox();
  return [b.x, b.y, b.width, b.height];
}
// Frames of the page from a second CDP screencast, saved as NNNNN.jpg plus frames.txt (ffmpeg concat
// list with durations): ffmpeg -f concat -i frames.txt ...
async function record(page, dir, [width, height]) {
  fs.mkdirSync(dir, { recursive: true });
  const session = await context.newCDPSession(page);
  const frames = [];
  session.on('Page.screencastFrame', e => {
    const file = `${String(frames.length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(e.data, 'base64'));
    frames.push({ file, t: e.metadata.timestamp });
    session.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
  });
  await session.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: width * videoScale, maxHeight: height * videoScale });
  return {
    async stop() {
      await session.send('Page.stopScreencast').catch(() => {});
      const end = frames.length ? frames.at(-1).t + 0.5 : 0;
      const list = frames.map((f, i) => `file '${f.file}'\nduration ${((frames[i + 1]?.t ?? end) - f.t).toFixed(3)}`);
      if (frames.length) list.push(`file '${frames.at(-1).file}'`);
      fs.writeFileSync(path.join(dir, 'frames.txt'), list.join('\n') + '\n');
      fs.writeFileSync(path.join(dir, 'times.json'), JSON.stringify(frames)); // screencast swap times, s since the epoch
      await session.detach().catch(() => {});
    },
  };
}
const scene = await context.newPage();
// ComponentBench: the success banner of the task page
const banner = page => page.evaluate(() => {
  const b = document.querySelector('#cb-success-banner');
  return b ? { text: b.textContent.trim().replace(/\s+/g, ' ').slice(0, 120), shown: b.getClientRects().length > 0 && getComputedStyle(b).visibility !== 'hidden' } : null;
});
for (const run of runs) {
  const cb = run?.cb ?? null, live = run?.page ? (/^https?:/.test(run.page) ? run.page : `${base}/${run.page}`) : null, chain = Array.isArray(run) ? run : null;
  const t = cb ? cb.task : chain ? chain.join('+') : live ? 'page' : freeScene, target = chain ? targets[chain[0]] : { scene: cb || live ? null : freeScene };
  const lines = cb ? (args.lines ? String(args.lines).split('|') : cb.lines) : linesOf(chain);
  const view = canvas ? [2015, 1599] : cb || live ? [1280, 720] : [1280, 800];
  if (live && args['clear-cookies']) await context.clearCookies();
  if (cb) await scene.goto(cb.url, { waitUntil: 'networkidle', timeout: 60000 });
  else if (live) { await scene.goto(live, { waitUntil: 'domcontentloaded', timeout: 60000 }); await scene.waitForTimeout(3000); }
  else await scene.goto(`${base}/tests/scenes/${target.scene}.html`);
  await scene.bringToFront();
  await fitView(scene, ...view);
  if (cb) await scene.waitForTimeout(1500);
  const bannerBefore = cb ? await banner(scene) : null;
  const boxes = [];
  for (const i of chain || []) boxes.push(await targetBox(scene, targets[i].target));
  const box = boxes[0] || [0, 0, 0, 0];
  await scene.evaluate(() => { window.__clicks = []; document.addEventListener('click', e => window.__clicks.push([e.clientX, e.clientY, e.detail]), true); });
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(x => x.url === url)?.id, scene.url());
  const recorder = args.video ? await record(scene, path.join(String(args.video), `task-${t}`), view) : null;
  const before = await panel.evaluate(() => globalThis.events.length);
  const started = await worker.evaluate(o => globalThis.dexterity.start(o).then(() => 'ok', e => String(e)), { tabId, instruction: lines[0], instructions: lines.length > 1 ? lines.map(text => ({ text, endRule: cb || live ? endRuleFor(text, endRule) : endRule })) : null, capture, frames, endRule: cb || live ? endRuleFor(lines[0], endRule) : endRule, maxSeconds, cursor, theme, size: mouseSize, motion, inference, lock, debugFrames: !!dump });
  let ended = null;
  const deadline = Date.now() + (maxSeconds + 30) * 1000;
  while (!ended && Date.now() < deadline && started === 'ok') {
    await new Promise(r => setTimeout(r, 250));
    ended = await panel.evaluate(n => globalThis.events.slice(n).find(e => e.type === 'ended') || null, before);
  }
  if (dump) await new Promise(r => setTimeout(r, 500)); // the last frame dump may still be encoding
  if (dump) {
    const dir = path.join(dump, `task-${t}`);
    fs.mkdirSync(dir, { recursive: true });
    const shots = await panel.evaluate(n => globalThis.events.slice(n).filter(e => e.type === 'model-frames'), before);
    for (const m of shots) for (const key of ['earlier', 'newest']) if (m[key]) fs.writeFileSync(path.join(dir, `step-${m.n}-${key}.png`), Buffer.from(m[key].split(',')[1], 'base64'));
    fs.writeFileSync(path.join(dir, 'frames.json'), JSON.stringify(shots.map(({ n, pointer, clean, paint }) => ({ n, pointer, clean, paint }))));
    // the waypoints of smooth motion, the steps and the line starts, for a replay
    const trace = await panel.evaluate(n => globalThis.events.slice(n).filter(e => ['route', 'step', 'instruction'].includes(e.type)), before);
    fs.writeFileSync(path.join(dir, 'trace.json'), JSON.stringify(trace));
    await panel.evaluate(() => { globalThis.events = globalThis.events.map(e => (e.type === 'model-frames' ? { type: e.type, n: e.n } : e)); });
  }
  const events = await panel.evaluate(n => globalThis.events.slice(n), before);
  const steps = events.filter(e => e.type === 'step');
  // steps per line (a step counts for the line that was current when it finished)
  const lineSteps = [];
  for (const e of events) { if (e.type === 'instruction') lineSteps[e.index] = 0; else if (e.type === 'step') lineSteps[lineSteps.length - 1]++; }
  const summary = events.find(e => e.type === 'summary');
  if (cb) await scene.waitForTimeout(1500); // the task page checks its state after the last input
  const bannerAfter = cb ? await banner(scene) : null;
  if (recorder) { await scene.waitForTimeout(800); await recorder.stop(); }
  if (cb && dump) { fs.mkdirSync(path.join(dump, `task-${t}`), { recursive: true }); await scene.screenshot({ path: path.join(dump, `task-${t}`, 'final.png') }); }
  if (live) { await scene.waitForTimeout(1500); if (args.video) await scene.screenshot({ path: path.join(String(args.video), `task-${t}`, 'final.png') }); }
  const clicks = await scene.evaluate(() => window.__clicks ?? null); // null: the run left the first document
  const report = live ? await scene.evaluate(() => window.__report?.() ?? null) : null;
  const inside = (c, [x, y, w, h]) => +(!!c && c[0] >= x && c[0] <= x + w && c[1] >= y && c[1] <= y + h);
  const click = clicks?.[0];
  const row = {
    task: t, scene: target.scene, url: cb?.url ?? live ?? undefined, finalUrl: live ? scene.url() : undefined, report, instruction: lines.join(' / '), box: box.map(v => Math.round(v)), started, reason: ended?.reason ?? 'timeout',
    success: cb ? +!!bannerAfter?.shown : null, bannerBefore, bannerAfter, line: summary?.instruction ?? null, lines: lines.length,
    clicked: clicks ? clicks.length >= lines.length : null, hit: chain ? +boxes.every((b, i) => inside(clicks[i], b)) : null, click, clicks, lineHits: boxes.map((b, i) => inside(clicks[i], b)),
    steps: steps.length,
    frameHits: steps.filter(s => s.visionHits?.[0]).length, cropHits: steps.filter(s => s.visionHits?.[1]).length,
    decoderHits: steps.filter(s => s.decoderHit).length, promptHits: steps.filter(s => s.promptHit).length,
    prefixHits: steps.filter(s => s.prefixHit).length, probes: steps.filter(s => s.refined != null).length, probeHits: steps.filter(s => s.probeHit).length, refined: steps.filter(s => s.refined).length,
    lineSteps, lineTimes: events.filter(e => e.type === 'instruction').map(e => e.at), stepMs: steps.map(s => s.ms), medianMs: summary?.medianMs ?? null, hostMs: steps.map(s => s.hostMs),
    deferMs: steps.map(s => s.deferMs), tickMs: summary?.tickMs ?? null, seconds: summary?.seconds ?? null, dirtyNewest: summary?.dirtyNewest ?? null, dirtyEarlier: summary?.dirtyEarlier ?? null, frameLatencyMs: summary?.frameLatencyMs ?? null,
    lastStatus: steps.at(-1)?.status, gestures: steps.map(s => s.gesture), pointers: steps.map(s => s.pointer),
    logs: events.filter(e => e.type === 'log').map(e => e.text),
  };
  if (canvas) {
    row.lineHits = canvas.map(([, label], i) => {
      const actual = report?.clicks[i];
      return Number(!!actual?.trusted && actual.label === label && lineSteps[i] > 0);
    });
    row.success = row.hit = +(report?.clicks.length === lines.length && row.lineHits.every(Boolean));
    if (!row.success) process.exitCode = 1;
  }
  result.tasks.push(row);
  console.error(JSON.stringify({ task: t, hit: row.hit, ...(report ? { report } : {}), ...(cb ? { success: row.success, line: `${row.line}/${row.lines}`, banner: bannerAfter } : {}), ...(lines.length > 1 ? { lineHits: row.lineHits, clicks } : {}), clicked: row.clicked, steps: row.steps, lineSteps, medianMs: row.medianMs, deferMs: row.deferMs, seconds: row.seconds, tick: row.tickMs, dirty: [row.dirtyNewest, row.dirtyEarlier], latency: row.frameLatencyMs, reason: row.reason, click }));
  if (!ended) await worker.evaluate(() => globalThis.dexterity.cleanup('test timeout'));
}
const done = result.tasks;
const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
result.summary = { tasks: done.length, hit: done.filter(r => r.hit).length, success: done.filter(r => r.success).length, clicked: done.filter(r => r.clicked).length,
  medianStepMs: med(done.flatMap(r => r.stepMs)), medianDeferMs: med(done.flatMap(r => r.deferMs)), maxDeferMs: Math.max(...done.flatMap(r => r.deferMs)),
  dirtyNewest: done.reduce((n, r) => n + (r.dirtyNewest || 0), 0), dirtyEarlier: done.reduce((n, r) => n + (r.dirtyEarlier || 0), 0) };
console.log(JSON.stringify(result, null, 1));
await context.close();
server.close();

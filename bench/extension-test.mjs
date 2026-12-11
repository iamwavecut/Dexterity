// End-to-end test of the unpacked extension (dist/extension) on the synthetic scenes
// (tests/scenes, targets from tools/scenes.mjs): weights into OPFS, model load, then one run per
// task through the service worker; the click target is checked against the scene's target box.
// Usage: node bench/extension-test.mjs [--weights .cache/model/dexter-tcq3.bin] [--tasks 0,5,9]
//        [--capture cdp|tab] [--frames jpeg50|webp100|png] [--end release|status] [--video DIR] [--max 30] [--headed] [--profile DIR]
// Env: CFT=browser binary, EXTRA_FLAGS='--flag --flag'.
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const weights = args.weights || '.cache/model/dexter-tcq3.bin';
const targets = JSON.parse(fs.readFileSync(path.join(root, '.cache/scenes/targets.json')));
const tasks = (args.tasks ? String(args.tasks).split(',').map(Number) : targets.map((_, i) => i));
const capture = args.capture || 'cdp', frames = args.frames || 'jpeg50', endRule = args.end || 'release', maxSeconds = Number(args.max || 30);
const profile = args.profile || path.join(process.env.TMPDIR || '/tmp', 'dexterity-ext-profile');

execFileSync('node', [path.join(root, 'tools/build_extension.mjs')], { stdio: ['ignore', process.stderr, process.stderr] });
const ext = path.join(root, 'dist/extension');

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
const context = await chromium.launchPersistentContext(profile, {
  // no viewport emulation: the CDP screencast and tab capture record the real view, so the window
  // itself must be 1280x800 (headless has no browser frame around the view)
  headless: !args.headed, executablePath: chromeForTesting(), viewport: null,
  // --silent-debugger-extension-api hides the debugging bar, which would shrink the view mid-run
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=1280,800', '--silent-debugger-extension-api',
    ...(process.env.EXTRA_FLAGS ? process.env.EXTRA_FLAGS.split(' ') : [])],
});
const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
const id = worker.url().split('/')[2];
const panel = await context.newPage();
panel.on('console', m => process.stderr.write(`[panel] ${m.text()}\n`));
await panel.goto(`chrome-extension://${id}/panel.html`);

const result = { weights, capture, frames, endRule, tasks: [] };
// weights into OPFS (skipped when the stored file has the same size)
const size = fs.statSync(path.join(root, weights)).size;
result.store = await panel.evaluate(async ({ url, size }) => {
  const root = await navigator.storage.getDirectory();
  try { if ((await (await root.getFileHandle('dexter.bin')).getFile()).size === size) return 'kept'; } catch {}
  const t0 = performance.now();
  const response = await fetch(url);
  const handle = await root.getFileHandle('dexter.bin', { create: true });
  await response.body.pipeTo(await handle.createWritable());
  return `copied in ${Math.round(performance.now() - t0)} ms`;
}, { url: `${base}/${weights}`, size });
result.load = await panel.evaluate(async () => {
  await chrome.runtime.sendMessage({ to: 'background', type: 'ensure-offscreen' });
  const t0 = performance.now();
  const answer = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'load' });
  return { ...answer, wallMs: Math.round(performance.now() - t0), event: globalThis.events.find(e => e.type === 'loaded') };
});
console.error(JSON.stringify({ store: result.store, load: result.load }));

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
async function record(page, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const session = await context.newCDPSession(page);
  const frames = [];
  session.on('Page.screencastFrame', e => {
    const file = `${String(frames.length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, file), Buffer.from(e.data, 'base64'));
    frames.push({ file, t: e.metadata.timestamp });
    session.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
  });
  await session.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: 1280, maxHeight: 800 });
  return {
    async stop() {
      await session.send('Page.stopScreencast').catch(() => {});
      const end = frames.length ? frames.at(-1).t + 0.5 : 0;
      const list = frames.map((f, i) => `file '${f.file}'\nduration ${((frames[i + 1]?.t ?? end) - f.t).toFixed(3)}`);
      if (frames.length) list.push(`file '${frames.at(-1).file}'`);
      fs.writeFileSync(path.join(dir, 'frames.txt'), list.join('\n') + '\n');
      await session.detach().catch(() => {});
    },
  };
}
const scene = await context.newPage();
for (const t of tasks) {
  const target = targets[t];
  await scene.goto(`${base}/tests/scenes/${target.scene}.html`);
  await scene.bringToFront();
  await fitView(scene, 1280, 800);
  const box = await targetBox(scene, target.target);
  await scene.evaluate(() => { window.__clicks = []; document.addEventListener('click', e => window.__clicks.push([e.clientX, e.clientY, e.detail]), true); });
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(x => x.url === url)?.id, scene.url());
  const recorder = args.video ? await record(scene, path.join(String(args.video), `task-${t}`)) : null;
  const before = await panel.evaluate(() => globalThis.events.length);
  const started = await worker.evaluate(o => globalThis.dexterity.start(o).then(() => 'ok', e => String(e)), { tabId, instruction: target.task, capture, frames, endRule, maxSeconds });
  let ended = null;
  const deadline = Date.now() + (maxSeconds + 30) * 1000;
  while (!ended && Date.now() < deadline && started === 'ok') {
    await new Promise(r => setTimeout(r, 250));
    ended = await panel.evaluate(n => globalThis.events.slice(n).find(e => e.type === 'ended') || null, before);
  }
  const events = await panel.evaluate(n => globalThis.events.slice(n), before);
  const steps = events.filter(e => e.type === 'step');
  const summary = events.find(e => e.type === 'summary');
  if (recorder) { await scene.waitForTimeout(800); await recorder.stop(); }
  const clicks = await scene.evaluate(() => window.__clicks);
  const [x, y, w, h] = box;
  const click = clicks[0];
  const row = {
    task: t, scene: target.scene, instruction: target.task, box: box.map(v => Math.round(v)), started, reason: ended?.reason ?? 'timeout',
    clicked: !!click, hit: click ? +(click[0] >= x && click[0] <= x + w && click[1] >= y && click[1] <= y + h) : 0, click,
    steps: steps.length, stepMs: steps.map(s => s.ms), medianMs: summary?.medianMs ?? null, hostMs: steps.map(s => s.hostMs),
    lastStatus: steps.at(-1)?.status, gestures: steps.map(s => s.gesture), pointers: steps.map(s => s.pointer),
    logs: events.filter(e => e.type === 'log').map(e => e.text),
  };
  result.tasks.push(row);
  console.error(JSON.stringify({ task: t, hit: row.hit, clicked: row.clicked, steps: row.steps, medianMs: row.medianMs, reason: row.reason, click }));
  if (!ended) await worker.evaluate(() => globalThis.dexterity.cleanup('test timeout'));
}
const done = result.tasks;
result.summary = { tasks: done.length, hit: done.filter(r => r.hit).length, clicked: done.filter(r => r.clicked).length,
  medianStepMs: (a => a[a.length >> 1])(done.flatMap(r => r.stepMs).sort((a, b) => a - b)) };
console.log(JSON.stringify(result, null, 1));
await context.close();
server.close();

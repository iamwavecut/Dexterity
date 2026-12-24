// One goal on a live page with the built extension, models and all: the planner picks each action, Dexter-1
// moves and clicks the mouse, the extension types.
// Usage: node bench/planner/live.mjs URL "GOAL"       a window opens and you answer the questions
//        node bench/planner/live.mjs TASK[,TASK...] OUT_DIR   checked tasks, no window, a simulated person
//        [--planner FILE] [--weights FILE] [--steps 12] [--inference full|fast] [--profile DIR] [--headed] [--ru]
//        [--tasks FILE]
// --ru takes the Russian goals of the checked tasks.
// --headed shows the window of a checked task. When the site asks to verify that a person is there, the
// run waits up to five minutes for you to do it; without a window it goes on and the task fails.
// TASK is a name from live-tasks.json (or FILE): the page, the goal, the buttons that the simulated person
// approves, the controls they would use in order (right), and what the page must show at the end.
// The simulated person answers by real clicks on the card (extension/page.js) and sees only its options.
// OUT_DIR gets the frames of the page (NNNNN.jpg, times.json), final.png and run.json with every decision;
// with more than one task each has a folder of its own there.
// The browser is Chrome for Testing with its own profile; it holds no sign-ins of the person.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { chromeForTesting, unpackedId } from '../../tools/chromium.mjs';
import { observe } from './planner.mjs';

const argv = process.argv.slice(2).filter(a => !/^--(headed|ru)$/.test(a)), headed = process.argv.includes('--headed'), ru = process.argv.includes('--ru'), opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : argv.splice(i, 2)[1]; };
const root = path.resolve(import.meta.dirname, '../..');
const files = { 'dexter.bin': path.resolve(opt('weights', path.join(root, '.cache/model/dexter-tcq3-v2.bin'))), 'planner.bin': path.resolve(opt('planner', path.join(root, '.cache/planner/t-decision-1-2b-4bit.bin'))) };
const maxSteps = Number(opt('steps', 12)), inference = opt('inference', 'full'), profile = opt('profile', path.join(process.env.TMPDIR || '/tmp', 'dexterity-planner-profile')), list = opt('tasks', new URL('live-tasks.json', import.meta.url));
const free = /^https?:/.test(argv[0] ?? ''), names = free ? ['free'] : (argv[0] ?? '').split(','), base = free ? null : argv[1];
const tasks = free ? { free: { url: argv[0], goal: argv[1] } } : JSON.parse(fs.readFileSync(list));
if (free ? !argv[1] : !base) throw new Error('Usage: live.mjs URL "GOAL" or live.mjs TASK[,TASK...] OUT_DIR');
for (const name of names) if (!tasks[name]?.[ru ? 'ru' : 'goal']) throw new Error(`no ${ru ? 'Russian goal' : 'task'} ${name}`);
const WIDTH = 1280, HEIGHT = 720;
const wait = ms => new Promise(r => setTimeout(r, ms));

// NO_BUILD=1 takes dist/extension as it is: runs that go on at the same time share one build.
if (!process.env.NO_BUILD) execFileSync('node', [path.join(root, 'tools/build_extension.mjs')], { stdio: ['ignore', process.stderr, process.stderr] });
const ext = path.join(root, 'dist/extension');
const extId = unpackedId(ext);
fs.rmSync(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
const context = await chromium.launchPersistentContext(profile, {
  headless: !free && !headed, executablePath: chromeForTesting(), viewport: null,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--allowlisted-extension-id=${extId}`, `--window-size=${WIDTH},${HEIGHT + 80}`, '--silent-debugger-extension-api'],
});
const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
const panel = await context.newPage();
await panel.goto(`chrome-extension://${worker.url().split('/')[2]}/panel.html`);

// The weights go into the extension's storage once per profile.
const server = http.createServer((req, res) => { const file = files[req.url.slice(1)]; res.writeHead(200, { 'content-length': fs.statSync(file).size, 'access-control-allow-origin': '*' }); fs.createReadStream(file).pipe(res); }).listen(0);
for (const [store, file] of Object.entries(files)) {
  const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const stored = await panel.evaluate(async ({ url, store, sha }) => {
    const dir = await navigator.storage.getDirectory(), handle = await dir.getFileHandle(store, { create: true });
    const hash = async () => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await (await handle.getFile()).arrayBuffer())), b => b.toString(16).padStart(2, '0')).join('');
    if (await hash() !== sha) await (await fetch(url)).body.pipeTo(await handle.createWritable());
    return hash();
  }, { url: `http://localhost:${server.address().port}/${store}`, store, sha });
  if (stored !== sha) throw new Error(`${store} in the extension is not ${file}`);
}
server.close();
const loaded = await panel.evaluate(async () => {
  await chrome.runtime.sendMessage({ to: 'background', type: 'ensure-offscreen' });
  return Promise.all(['load', 'load-planner'].map(type => chrome.runtime.sendMessage({ to: 'offscreen', type })));
});
if (loaded.some(r => !r?.ok)) throw new Error(`the models did not load: ${JSON.stringify(loaded)}`);

// ---------- One task ----------
async function one(name) {
  const { url, approve = null, expect = {}, right = [] } = tasks[name], goal = ru ? tasks[name].ru : tasks[name].goal, out = base && (names.length > 1 ? path.join(base, name) : base);
  if (names.length > 1) console.log(`\n${name}: ${goal}`);
  const page = await context.newPage();
  if (!free) { // a task starts without what an earlier run left on the site: a cart, a list of tasks
    const session = await context.newCDPSession(page), { hostname, origin } = new URL(url);
    await session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
    await context.clearCookies({ domain: hostname });
    await session.detach();
  }
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.bringToFront();
  const cdp = await context.newCDPSession(page), { windowId } = await cdp.send('Browser.getWindowForTarget');
  for (let i = 0; i < 4; i++) {
    const [w, h] = await page.evaluate(() => [innerWidth, innerHeight]);
    if (w === WIDTH && h === HEIGHT) break;
    const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId });
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: bounds.width + WIDTH - w, height: bounds.height + HEIGHT - h } });
    await wait(200);
  }
  if (free || headed) {
    const HUMAN = /^(just a moment|один момент|подождите)|verify(ing)? (that )?you are (a )?human|performing security verification|подтвердите, что вы человек/i;
    const blocked = () => page.evaluate(() => `${document.title}\n${document.body?.innerText.slice(0, 500)}`).then(t => HUMAN.test(t), () => true);
    if (await blocked()) console.log('the site asks to verify that you are human: please do it in the window');
    for (let i = 0; i < 300 && await blocked(); i++) await wait(1000);
  }
  const frames = [];
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    cdp.on('Page.screencastFrame', e => {
      const file = `${String(frames.length).padStart(5, '0')}.jpg`;
      fs.writeFileSync(path.join(out, file), Buffer.from(e.data, 'base64'));
      frames.push({ file, t: e.metadata.timestamp });
      cdp.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: WIDTH, maxHeight: HEIGHT });
  }

  // ---------- The simulated person ----------
  const clickAt = async (x, y) => { await page.mouse.move(x, y); await wait(300); await page.mouse.click(x, y); };
  // The buttons of the card. Its shadow root is closed, so only the debugger sees them.
  async function buttons() {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const all = n => [n, ...[...(n.shadowRoots ?? []), ...(n.children ?? [])].flatMap(all)];
    const cards = all(root).filter(n => n.shadowRootType === 'closed').map(s => all(s)).filter(ns => ns.some(n => n.localName === 'section'));
    return (cards.at(-1) ?? []).filter(n => n.localName === 'button');
  }
  const did = []; // the planner's history
  let known = null; // the control to point at: found before the layer that takes the pointer covers the page
  async function answer(q) {
    // The person knows the next right control; they look for it among the options, else on the page.
    const next = right.find(r => !did.some(h => new RegExp(r).test(h)));
    if (q.op === 'point') {
      // Only the key down: after it the tab is locked again, and an ignored event never comes back.
      if (!known) { await page.keyboard.down('Escape'); return 'nothing to show'; }
      const { box: [x, y, w, h] } = await page.evaluate(i => DexterityPage.locate(i, true), known.i);
      await wait(500);
      await clickAt(x + w / 2, y + h / 2);
      return known.name;
    }
    let k;
    if (!q.extra.includes('show')) k = approve && new RegExp(approve, 'i').test(q.about[0]) ? 0 : 1;
    else {
      k = q.about.findIndex(d => (next ? new RegExp(next).test(d) : /^nothing more to do/.test(d)));
      if (k < 0) {
        k = q.options.length + q.extra.indexOf(next ? 'show' : 'stop');
        const { controls } = await observe(page, { whole: true });
        known = next && controls.find(c => new RegExp(next).test(`${c.role} "${c.name}"${c.position ? `, item ${c.position[0]} of ${c.position[1]}` : ''} ${c.around}`));
      }
    }
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: (await buttons())[k].backendNodeId });
    await clickAt((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2);
    return q.options[k] ?? q.extra[k - q.options.length];
  }

  // ---------- The run ----------
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)?.id, page.url());
  const began = Date.now() / 1000, asked = [], log = [];
  let seen = await panel.evaluate(() => globalThis.events.length), ended = null;
  await worker.evaluate(o => globalThis.dexterity.start(o), { tabId, goal, maxSeconds: 25, size: 2.5, inference, limit: maxSteps });
  while (!ended && Date.now() / 1000 - began < (free ? 3600 : 240)) {
    await wait(100);
    const events = await panel.evaluate(n => globalThis.events.slice(n), seen);
    seen += events.length;
    for (const e of events) {
      if (e.type === 'action') {
        if (e.state === 'now') { did.push(e.did); log.push({ ...e, at: Date.now() / 1000, lines: [] }); console.log(`${e.n + 1}. ${e.label} p=${e.p?.toFixed(2)} ${e.ms} ms of ${e.controls} controls`); }
        else { Object.assign(log.at(-1), { state: e.state, note: e.note, until: Date.now() / 1000 }); if (e.note) console.log(`   ${e.note}`); }
      } else if (e.type === 'instruction') log.at(-1)?.lines.push({ text: e.text, steps: 0, aimedPx: 0 });
      else if (e.type === 'step' && log.at(-1)?.lines.length) { const l = log.at(-1).lines.at(-1); l.steps++; l.aimedPx = Math.max(l.aimedPx, e.aimedPx); l.owed ||= e.owed; }
      else if (e.type === 'click') { log.at(-1).click = e; const l = log.at(-1).lines.at(-1); console.log(`   Dexter: ${l.text} -> ${e.hit ? 'hit' : `missed ${e.press ?? ''}`} (${l.steps} steps, moved ${l.aimedPx} px${l.owed ? ', stalled: the extension clicked' : ''}, ${e.reason})`); }
      else if (e.type === 'question') {
        const at = Date.now() / 1000;
        if (!free) await wait(1500);
        const said = free ? null : await answer(e);
        asked.push({ at, until: Date.now() / 1000, title: e.title, options: e.options, answer: said });
        console.log(`   asked: ${e.title} ${e.options.map((o, k) => `${k + 1}) ${o}`).join(' ')} -> ${said ?? '…'}`);
      } else if (e.type === 'ended') ended = e.reason;
    }
  }
  if (!ended) await worker.evaluate(() => globalThis.dexterity.cleanup('test timeout'));
  console.log(ended ?? 'timeout');
  if (free) {
    console.log('Close the window to finish.');
    await new Promise(r => { page.once('close', r); context.once('close', r); if (page.isClosed()) r(); });
    await context.close().catch(() => {});
    process.exit(0);
  }
  await wait(1200);
  await cdp.send('Page.stopScreencast').catch(() => {});
  await page.screenshot({ path: path.join(out, 'final.png') });
  fs.writeFileSync(path.join(out, 'times.json'), JSON.stringify(frames));
  const final = { url: decodeURIComponent(page.url()), text: await page.evaluate(() => document.body.innerText).catch(() => '') };
  // expect: patterns for the final address, the page text and the steps; stop: the goal cannot be reached, so stopping is right
  const passed = expect.stop ? /^goal not reached/.test(ended) : ended === 'goal reached' && Object.entries({ url: final.url, text: final.text, steps: did.join('\n') }).every(([k, v]) => !expect[k] || [expect[k]].flat().every(r => new RegExp(r).test(v)));
  const clicks = log.filter(e => e.click);
  const result = { name, passed, goal, url, end: ended, seconds: +(Date.now() / 1000 - began).toFixed(1), finalUrl: page.url(), finalTitle: await page.title(), asked, history: did, clicks: clicks.length, hits: clicks.filter(e => e.click.hit).length, moved: clicks.filter(e => e.lines.some(l => l.aimedPx > 0)).length, owed: clicks.filter(e => e.lines.some(l => l.owed)).length, actions: log.length, log };
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(result, null, 1));
  const short = { name, passed, end: ended, seconds: result.seconds, finalUrl: final.url, clicks: result.clicks, hits: result.hits, moved: result.moved, owed: result.owed, questions: asked.length, frames: frames.length };
  console.log(JSON.stringify(short));
  await page.close();
  return short;
}

const results = [];
for (const name of names) {
  try { results.push(await one(name)); } catch (e) {
    console.log(`${name}: ${e.message}`);
    results.push({ name, error: e.message });
    await worker.evaluate(() => globalThis.dexterity.cleanup('the test failed')).catch(() => {});
  }
}
if (names.length > 1) {
  const ran = results.filter(r => !r.error), passed = ran.filter(r => r.passed);
  console.log(`\npassed ${passed.length} of ${ran.length}, ${passed.filter(r => !r.questions).length} of them without a question; ${results.length - ran.length} did not run`);
}
await context.close();

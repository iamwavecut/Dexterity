// One goal on a live page with the real extension: the planner picks each action, Dexterity performs
// it as an ordinary line (Dexter-1 moves and clicks the mouse, the extension types).
// Usage: node bench/planner/live.mjs URL "GOAL"       a window opens and you answer the questions
//        node bench/planner/live.mjs TASK OUT_DIR     a checked task, no window, a simulated person
//        [--model FILE|DIR] [--weights FILE] [--steps 12] [--profile DIR] [--headed]
// --headed shows the window of a checked task. When the site asks to verify that a person is there, the
// run waits up to five minutes for you to do it; without a window it goes on and the task fails.
// TASK is a name from live-tasks.json: the page, the goal, the buttons that the simulated person
// approves, the controls they would use in order (right), and what the page must show at the end.
// The simulated person answers by real clicks on the card (ask.mjs) and sees only its options.
// OUT_DIR gets the frames of the page (NNNNN.jpg, times.json), final.png and run.json with every decision.
// The model is .cache/planner/d3.1-nano-4bit.bin (tools/export_planner.py), on WebGPU. --model DIR runs the
// original in PyTorch, with the Python of .cache/planner/venv or PLANNER_PYTHON.
// The browser is Chrome for Testing with its own profile; it holds no sign-ins of the person.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { askPerson, optionFor, pointAt, textFor } from './ask.mjs';
import { Planner, observe, startModel } from './planner.mjs';

const argv = process.argv.slice(2).filter(a => a !== '--headed'), headed = process.argv.includes('--headed'), opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : argv.splice(i, 2)[1]; };
const root = path.resolve(import.meta.dirname, '../..');
const weights = path.resolve(opt('weights', path.join(root, '.cache/model/dexter-tcq3-v2.bin'))), maxSteps = Number(opt('steps', 12)), profile = opt('profile', path.join(process.env.TMPDIR || '/tmp', 'dexterity-planner-profile'));
const modelDir = opt('model', path.join(root, '.cache/planner/d3.1-nano-4bit.bin')), venv = path.join(root, '.cache/planner/venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const free = /^https?:/.test(argv[0] ?? ''), [name, out] = free ? ['free', null] : argv;
const task = free ? { url: argv[0], goal: argv[1] } : JSON.parse(fs.readFileSync(new URL('live-tasks.json', import.meta.url)))[name];
if (!task?.goal || (!free && !out)) throw new Error('Usage: live.mjs URL "GOAL" or live.mjs TASK OUT_DIR');
const { url, goal, approve = null, expect, right = [] } = task;
const WIDTH = 1280, HEIGHT = 720;
const wait = ms => new Promise(r => setTimeout(r, ms));

execFileSync('node', [path.join(root, 'tools/build_extension.mjs')], { stdio: ['ignore', process.stderr, process.stderr] });
const ext = path.join(root, 'dist/extension');
const extId = [...crypto.createHash('sha256').update(fs.realpathSync(ext)).digest('hex').slice(0, 32)].map(h => String.fromCharCode(97 + parseInt(h, 16))).join('');
fs.rmSync(path.join(profile, 'Default', 'Service Worker'), { recursive: true, force: true });
// Branded Chrome ignores --load-extension: CFT, or the newest Chrome for Testing of the Playwright cache.
function chromeForTesting() {
  if (process.env.CFT) return process.env.CFT;
  const cache = path.join(os.homedir(), { darwin: 'Library/Caches/ms-playwright', win32: 'AppData/Local/ms-playwright' }[process.platform] ?? '.cache/ms-playwright');
  const app = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', files = [`chrome-mac-arm64/${app}`, `chrome-mac-x64/${app}`, 'chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-win64/chrome.exe', 'chrome-win/chrome.exe'];
  const found = fs.readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1]).flatMap(d => files.map(f => path.join(cache, d, f))).find(f => fs.existsSync(f));
  if (!found) throw new Error('No Chrome for Testing: npx playwright install chromium, or set CFT');
  return found;
}
const context = await chromium.launchPersistentContext(profile, {
  headless: !free && !headed, executablePath: chromeForTesting(), viewport: null,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--allowlisted-extension-id=${extId}`, `--window-size=${WIDTH},${HEIGHT + 80}`, '--silent-debugger-extension-api'],
});
const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
const panel = await context.newPage();
await panel.goto(`chrome-extension://${worker.url().split('/')[2]}/panel.html`);

// The weights go into the extension's storage once per profile.
const bytes = fs.readFileSync(weights), sha = crypto.createHash('sha256').update(bytes).digest('hex');
const server = http.createServer((_, res) => { res.writeHead(200, { 'content-length': bytes.length, 'access-control-allow-origin': '*' }); res.end(bytes); }).listen(0);
const stored = await panel.evaluate(async ({ url, sha }) => {
  const dir = await navigator.storage.getDirectory(), handle = await dir.getFileHandle('dexter.bin', { create: true });
  const hash = async () => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await (await handle.getFile()).arrayBuffer())), b => b.toString(16).padStart(2, '0')).join('');
  if (await hash() !== sha) await (await fetch(url)).body.pipeTo(await handle.createWritable());
  return hash();
}, { url: `http://localhost:${server.address().port}/`, sha });
if (stored !== sha) throw new Error('the weights in the extension are not those of the file');
server.close();
const model = startModel(modelDir, process.env.PLANNER_PYTHON || venv);
const loaded = await panel.evaluate(async () => { await chrome.runtime.sendMessage({ to: 'background', type: 'ensure-offscreen' }); return chrome.runtime.sendMessage({ to: 'offscreen', type: 'load' }); });
if (!loaded?.ok) throw new Error(`Dexter did not load: ${JSON.stringify(loaded)}`);
await model.ready;

const page = await context.newPage();
// The press, not the click: a page may swap the element between the two (the search field of Wikipedia).
let press = null;
await page.exposeBinding('plannerPress', (_, p) => { press = p; });
await page.addInitScript(() => addEventListener('pointerdown', e => { try { const at = e.composedPath()[0], n = (at.closest?.('[data-planner]') ?? at.closest?.('label')?.control)?.dataset.planner; plannerPress({ x: e.clientX, y: e.clientY, n, trusted: e.isTrusted }); } catch {} }, true));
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
if (out) fs.mkdirSync(out, { recursive: true });
const frames = [];
cdp.on('Page.screencastFrame', e => {
  const file = `${String(frames.length).padStart(5, '0')}.jpg`;
  fs.writeFileSync(path.join(out, file), Buffer.from(e.data, 'base64'));
  frames.push({ file, t: e.metadata.timestamp });
  cdp.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => {});
});
if (out) await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: WIDTH, maxHeight: HEIGHT });

const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)?.id, page.url());
async function line(text, target = null) {
  const before = await panel.evaluate(() => globalThis.events.length), at = Date.now() / 1000;
  await worker.evaluate(o => globalThis.dexterity.start(o), { tabId, instruction: text, maxSeconds: 25, size: 2.5, endRule: 'release', target });
  let ended = null;
  while (!ended && Date.now() / 1000 - at < 40) { await wait(100); ended = await panel.evaluate(n => globalThis.events.slice(n).find(e => e.type === 'ended') || null, before); }
  const made = await panel.evaluate(n => globalThis.events.slice(n).filter(e => e.type === 'step').map(e => e.aimedPx), before), steps = made.length;
  if (!ended) await worker.evaluate(() => globalThis.dexterity.cleanup('planner timeout'));
  while (await worker.evaluate(() => !!globalThis.dexterity.run)) await wait(50);
  return { text, at, until: Date.now() / 1000, steps, aimedPx: Math.max(0, ...made), reason: ended?.reason ?? 'timeout' };
}
const settle = async () => { await wait(500); await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {}); await wait(500); };
// Words for Dexter: what the control is called and, when the name repeats, where it is.
function words(c, controls) {
  const same = controls.filter(o => o.name === c.name && o.role === c.role), kind = { textbox: 'field', checkbox: 'checkbox', radio: 'option', dropdown: 'dropdown' }[c.role] ?? c.role;
  const near = same.length > 1 && c.around ? ` next to "${c.around.replace(c.name, '').trim().slice(0, 40)}"` : '';
  return `Click the "${c.name.slice(0, 60)}" ${kind}${near}`;
}

const log = [], began = Date.now() / 1000;
const asked = [], say = textFor(goal);
// Show the card; the simulated person clicks what `simulate` returns: an option or one of the extra buttons.
async function card(question, simulate) {
  const at = Date.now() / 1000, answered = askPerson(page, question);
  if (!free) { await wait(1500); const pick = simulate(), k = typeof pick === 'number' ? pick : question.options.length + question.extra.findIndex(x => x.answer === pick); await page.locator('#dexterity-ask button').nth(k).click({ timeout: 5000 }); }
  const answer = await answered;
  asked.push({ at, until: Date.now() / 1000, title: question.title, options: question.options.map(o => o.label), answer });
  console.log(`   asked: ${question.title} ${question.options.map((o, k) => `${k + 1}) ${o.label}`).join(' ')} -> ${typeof answer === 'number' ? answer + 1 : answer}`);
  return answer;
}
const planner = new Planner(goal, {
  ask: model.ask, scroll: true,
  approve: async button => await card({ title: `${say.allow} ${say.click} “${button}”`, options: [{ label: say.yes }, { label: say.no }], extra: [] }, () => (approve && new RegExp(approve, 'i').test(button) ? 0 : 1)) === 0,
  choose: async options => {
    // The person knows the next right control; they look for it among the options, else on the page.
    const next = right.find(r => !planner.history.some(h => new RegExp(r).test(h))), fits = c => new RegExp(next).test(`${c.role} "${c.name}"${c.position ? `, item ${c.position[0]} of ${c.position[1]}` : ''} ${c.around}`);
    const answer = await card({ title: say.doubt, options: options.map(a => optionFor(a, say)), extra: [{ answer: 'show', label: say.show }, { answer: 'stop', label: say.stop }] }, () => {
      const wanted = options.findIndex(a => (next ? a.control && fits(a.control) : a.kind === 'done'));
      return wanted >= 0 ? wanted : next ? 'show' : 'stop';
    });
    if (answer !== 'show') return answer;
    const { controls } = await observe(page, { whole: true }), known = !free && controls.find(fits);
    if (!free && !known) return 'stop';
    const pointed = pointAt(page, say.point);
    if (known) {
      const at = page.locator(`[data-planner="${known.i}"]`).first();
      await at.evaluate(e => e.scrollIntoView({ block: 'center' })); await wait(1000);
      const box = await at.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await wait(500);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    const i = await pointed, control = controls.find(c => c.i === i);
    console.log(`   shown: ${control?.name ?? i}`);
    return typeof i === 'number' ? { control } : i;
  },
});
// A page can fire its load event before it draws anything. Give it ten seconds to show a control.
async function look() {
  for (let tries = 20; ; tries--) { const view = await observe(page); if (view.controls.length || !tries) return view; await wait(500); }
}
const HUMAN = /^(just a moment|один момент|подождите)|verify(ing)? (that )?you are (a )?human|performing security verification|подтвердите, что вы человек/i;
async function waitForPerson() {
  const blocked = () => page.evaluate(() => `${document.title}\n${document.body?.innerText.slice(0, 500)}`).then(t => HUMAN.test(t), () => true);
  if (!(free || headed) || !await blocked()) return;
  console.log('   the site asks to verify that you are human: please do it in the window');
  await page.bringToFront();
  for (let i = 0; i < 300 && await blocked(); i++) await wait(1000);
  await settle();
}
let end = 'step limit';
for (let n = 0; n < maxSteps; n++) {
  await waitForPerson();
  const view = await look(), at = Date.now() / 1000, a = await planner.next(view);
  const entry = { at, decided: Date.now() / 1000, kind: a.kind, by: a.by ?? 'model', ms: a.ms, p: a.p, top: a.top, partsDone: planner.parts.map((_, k) => planner.doneParts.has(k)), controls: view.controls.length, url: view.url, lines: [] };
  log.push(entry);
  if (a.kind === 'moved') { await settle(); continue; }
  console.log(`${n + 1}. ${a.kind} ${a.reason ?? ''}${a.control?.name ?? ''}${a.text ? ` <- "${a.text}"` : ''} p=${a.p?.toFixed(2)} ${a.ms} ms of ${view.controls.length} controls`);
  if (a.kind === 'done' || a.kind === 'stop') { end = a.kind; entry.say = a.kind === 'done' ? 'The goal is reached' : a.reason; break; }
  entry.say = a.kind === 'scroll' ? 'Scroll down' : a.kind === 'type' ? `Type "${a.text}" into "${a.control.name}"${a.enter ? ' and press Enter' : ''}` : `Click "${a.control.name}"`;
  if (a.kind === 'scroll') entry.lines.push(await line('Scroll down 1400 px'));
  else {
    // Bring the control into view with the wheel, then measure it again: the page may have moved.
    const measure = () => page.evaluate(i => { const all = r => [...r.querySelectorAll('*')].flatMap(e => (e.shadowRoot ? [e, ...all(e.shadowRoot)] : [e])); const e = all(document).find(e => e.dataset?.planner === String(i)); if (!e) return null; const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }, a.control.i);
    let box = await measure();
    const middle = box && Math.round(box[1] + box[3] / 2);
    if (box && (middle > HEIGHT - 40 || middle < 10)) { entry.lines.push(await line(`Scroll ${middle > HEIGHT / 2 ? 'down' : 'up'} ${Math.abs(middle - Math.round(HEIGHT / 2))} px`)); await wait(400); box = await measure(); }
    if (!box || box[1] + box[3] / 2 > HEIGHT || box[1] + box[3] / 2 < 0) { planner.failed('the control was not reachable'); entry.hit = false; continue; }
    entry.box = a.control.box = box;
    press = null;
    const made = await line(words(a.control, view.controls), box);
    entry.lines.push(made);
    await settle();
    const click = press;
    const [x, y, w, h] = a.control.box;
    entry.click = click;
    entry.hit = !!click && (Number(click.n) === a.control.i || (click.x >= x && click.x < x + w && click.y >= y && click.y < y + h));
    console.log(`   Dexter: ${made.text} -> ${entry.hit ? 'hit' : click ? `missed, clicked ${click.x},${click.y}` : 'no click'} (${made.steps} steps, moved ${made.aimedPx} px, ${made.reason})`);
    if (a.kind === 'type' && entry.hit) { if (a.control.value) entry.lines.push(await line('Press Ctrl+A')); entry.lines.push(await line(`Type "${a.text}"`)); if (a.enter) entry.lines.push(await line('Press Enter')); }
    // The planner believes only what happened. A field can disappear after Enter, so that is not checked.
    if (a.kind === 'type' && entry.hit && !a.enter) {
      entry.typed = await page.evaluate(([i, text]) => { const all = r => [...r.querySelectorAll('*')].flatMap(e => (e.shadowRoot ? [e, ...all(e.shadowRoot)] : [e])), e = all(document).find(e => e.dataset?.planner === String(i)); return !e || (e.value ?? e.innerText ?? '').includes(text); }, [a.control.i, a.text]);
      if (!entry.typed) { planner.failed('the text did not arrive'); console.log('   the text did not arrive'); }
    }
    if (!entry.hit) planner.failed('the click missed');
  }
  await settle();
}
await wait(1200);
if (free) {
  console.log(`${end}: ${log.at(-1)?.say ?? ''}. Close the window to finish.`);
  await new Promise(r => { page.once('close', r); context.once('close', r); if (page.isClosed()) r(); });
  await context.close().catch(() => {}); model.close();
  process.exit(0);
}
await cdp.send('Page.stopScreencast').catch(() => {});
await page.screenshot({ path: path.join(out, 'final.png') });
fs.writeFileSync(path.join(out, 'times.json'), JSON.stringify(frames));
const final = { url: decodeURIComponent(page.url()), text: await page.evaluate(() => document.body.innerText).catch(() => '') };
// expect: patterns for the final address, the page text and the steps; stop: the goal cannot be reached, so stopping is right
const passed = expect.stop ? end === 'stop' : end === 'done' && Object.entries({ url: final.url, text: final.text, steps: planner.history.join('\n') }).every(([k, v]) => !expect[k] || [expect[k]].flat().every(r => new RegExp(r).test(v)));
const result = { name, passed, goal, url, parts: planner.parts, end, seconds: +(Date.now() / 1000 - began).toFixed(1), finalUrl: page.url(), finalTitle: await page.title(), asked, history: planner.history, clicks: log.filter(e => e.box).length, hits: log.filter(e => e.hit).length, log };
fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(result, null, 1));
console.log(JSON.stringify({ name, passed, end, seconds: result.seconds, finalUrl: final.url, finalTitle: result.finalTitle, clicks: result.clicks, hits: result.hits, asked, frames: frames.length }));
await context.close(); model.close();

// The checked live tasks with the planner's model alone: the goal loop of the extension (task.js), but
// Playwright clicks and types in the place of Dexter-1. It shows in minutes what a rule does to all tasks.
// live.mjs runs the real extension and gives the numbers for the reports.
// Usage: node bench/planner/drive.mjs TASK[,TASK...]|all [--ru] [--tasks FILE] [--planner FILE] [--jobs 3]
//        [--steps 12] [--out FILE]
// --out FILE gets every decision as JSON.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { runGoal } from '../../extension/task.js';
import { startModel } from './planner.mjs';

const argv = process.argv.slice(2).filter(a => a !== '--ru'), ru = process.argv.includes('--ru'), opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : argv.splice(i, 2)[1]; };
const root = path.resolve(import.meta.dirname, '../..');
const file = path.resolve(opt('planner', path.join(root, '.cache/planner/t-decision-1-2b-4bit.bin'))), out = opt('out', null), jobs = Number(opt('jobs', 3)), limit = Number(opt('steps', 12));
const tasks = JSON.parse(fs.readFileSync(opt('tasks', new URL('live-tasks.json', import.meta.url)))), lang = ru ? 'ru' : 'goal';
const names = argv[0] === 'all' ? Object.keys(tasks).filter(name => tasks[name][lang]) : (argv[0] ?? '').split(',');
for (const name of names) if (!tasks[name]?.[lang]) throw new Error(`no ${ru ? 'Russian goal' : 'task'} ${name}`);

const PAGE = fs.readFileSync(path.join(root, 'extension/page.js'), 'utf8');
const wait = ms => new Promise(r => setTimeout(r, ms));
const model = startModel(file), browser = await chromium.launch({ channel: 'chrome', headless: true });
await model.ready;
let turn = Promise.resolve(); // one question at a time
const ask = (state, questions) => (turn = turn.catch(() => {}).then(() => model.ask(state, questions)));

async function one(name) {
  const { url, approve = null, expect = {}, right = [] } = tasks[name], goal = tasks[name][lang];
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), tab = await context.newPage(), did = [], log = [], t0 = Date.now();
  tab.on('dialog', d => d.accept().catch(() => {}));
  try {
    await tab.goto(url, { waitUntil: 'load', timeout: 60000 });
    const page = async (op, ...args) => {
      if (!await tab.evaluate(() => !!globalThis.DexterityPage)) {
        await tab.evaluate(() => { globalThis.presses = []; globalThis.browser = { runtime: { sendMessage: async m => { presses.push(m); } } }; });
        await tab.evaluate(PAGE);
      }
      return tab.evaluate(([op, args]) => globalThis.DexterityPage[op](...args) ?? null, [op, args]);
    };
    const settle = async () => { await wait(500); await tab.waitForLoadState('load', { timeout: 8000 }).catch(() => {}); await wait(300); };
    let press = null, about = [];
    const perform = async (line, box) => {
      const [, way, px] = /^Scroll (up|down) (\d+) px$/.exec(line) ?? [];
      if (way) { await tab.mouse.move(640, 360); await tab.mouse.wheel(0, way === 'down' ? +px : -px); await wait(500); return { reason: 'scrolled', press: null }; }
      if (line.startsWith('Press ')) { await tab.keyboard.press(line === 'Press Ctrl+A' ? 'ControlOrMeta+A' : line.slice(6)); return { reason: 'key pressed', press: null }; }
      if (line.startsWith('Type ')) { await tab.keyboard.type(line.slice(6, -1)); return { reason: 'typed', press: null }; }
      const at = [box[0] + box[2] / 2, box[1] + box[3] / 2];
      press = null;
      await tab.mouse.click(...at);
      press = await tab.evaluate(() => globalThis.presses?.pop() ?? null).catch(() => null);
      return { reason: 'clicked (button released)', press: at };
    };
    // The simulated person knows the next right control, as in live.mjs.
    const person = async op => {
      const next = right.find(r => !did.some(h => new RegExp(r).test(h)));
      if (op === 'point') {
        const { controls } = await page('observe', { whole: true });
        return controls.find(c => next && new RegExp(next).test(`${c.role} "${c.name}"${c.position ? `, item ${c.position[0]} of ${c.position[1]}` : ''} ${c.around}`))?.i ?? 'stop';
      }
      if (!about.show) return about.length === 1 ? (approve && new RegExp(approve, 'i').test(about[0]) ? 0 : 1) : 'stop';
      const k = about.findIndex(d => (next ? new RegExp(next).test(d) : /^nothing more to do/.test(d)));
      return k >= 0 ? k : next ? 'show' : 'stop';
    };
    const emit = (type, e) => {
      if (type === 'action' && e.state === 'now') { did.push(e.did); log.push({ label: e.label, by: e.by, p: e.p, top: e.top, parts: e.parts, url: e.url }); }
      if (type === 'action' && e.note) log.at(-1).note = e.note;
      if (type === 'question') { about = Object.assign([...e.about], { show: e.extra.includes('show') }); log.push({ asked: e.title, options: e.options }); }
      if (type === 'answer') log.at(-1).answer = e.answer;
    };
    // The log also says how likely the model found the next right control.
    const asking = async (state, questions) => {
      const reply = await ask(state, questions), next = right.find(r => !did.some(h => new RegExp(r).test(h)));
      for (const [k, a] of Object.entries(reply.answers)) {
        if (a.noul !== undefined) { log.push({ part: +k, p: +a.noul.toFixed(2) }); continue; }
        const [best] = Object.entries(questions[k].criteria).filter(([, d]) => next && new RegExp(next).test(d)).map(([o, d]) => [d, +a.probabilities[o].toFixed(2)]).sort((x, y) => y[1] - x[1]);
        log.push({ right: best ?? next ?? 'the end' });
      }
      return reply;
    };
    const end = await Promise.race([runGoal({ goal, ask: asking, page, perform, person, settle, emit, limit, pressed: () => { const p = press; press = null; return p; }, signal: new AbortController().signal }), wait(180000).then(() => ({ done: false, reason: 'no end after 180 s' }))]);
    await wait(2500); // what the last click has started
    const final = { url: decodeURIComponent(tab.url()), text: await tab.evaluate(() => document.body.innerText).catch(() => ''), steps: did.join('\n') };
    const passed = expect.stop ? !end.done : end.done && Object.entries(final).every(([k, v]) => !expect[k] || [expect[k]].flat().every(r => new RegExp(r).test(v)));
    return { name, goal, passed, end: end.reason, questions: log.filter(e => e.asked).length, seconds: Math.round((Date.now() - t0) / 1000), finalUrl: final.url, log };
  } catch (e) { return { name, goal, error: e.message.split('\n')[0] }; } finally { await context.close().catch(() => {}); }
}

const results = [], queue = [...names];
await Promise.all(Array.from({ length: jobs }, async () => {
  for (let name; (name = queue.shift());) {
    const r = await one(name);
    results.push(r);
    console.log(r.error ? `?    ${name}: ${r.error}` : `${r.passed ? (r.questions ? 'pass ' : 'ALONE') : 'FAIL '} ${name}: ${r.end}, ${r.questions} questions, ${r.seconds} s${r.passed ? '' : ` ${r.finalUrl}`}\n${r.log.map(e => (e.label ? `        ${e.label} ${e.p?.toFixed(2) ?? e.by}${e.note ? ` (${e.note})` : ''}` : e.asked ? `        ? ${e.asked} ${e.options.join(' | ')} -> ${e.answer}` : e.right ? `        right: ${[e.right].flat().join(' ')}` : `        part ${e.part + 1}: ${e.p}`)).join('\n')}`);
  }
}));
const ran = results.filter(r => !r.error), passed = ran.filter(r => r.passed);
console.log(`passed ${passed.length} of ${ran.length}, ${passed.filter(r => !r.questions).length} of them without a question; ${results.length - ran.length} did not run`);
if (out) fs.writeFileSync(out, JSON.stringify(results.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)), null, 1));
await browser.close();
await model.close();
process.exit(0);

// Record the planner's questions on live pages together with the right answers, to compare models on
// the same decisions (decision_models.py answers FILE). An oracle walks each task of live-tasks.json by
// its `right` list, so the path does not depend on a model. Playwright performs the actions.
// Usage: node bench/planner/record.mjs OUT.jsonl [--ru] [task...]
// --ru takes the Russian goals of the tasks that have one.
//
// A line: { task, state, questions, gold }. The gold of a choice is the list of right options, the gold
// of a yes/no question about a part of the goal is whether the walk has done it. A question has a gold
// for a part only where the goal has as many parts as the task has right steps.
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { Planner, controlOf, observe } from './planner.mjs';

const ru = process.argv.includes('--ru'), [out, ...only] = process.argv.slice(2).filter(a => a !== '--ru');
const tasks = Object.entries(JSON.parse(fs.readFileSync(new URL('live-tasks.json', import.meta.url)))).filter(([name, t]) => (!only.length || only.includes(name)) && (!ru || t.ru)).map(([name, t]) => [name, ru ? { ...t, goal: t.ru } : t]);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const lines = [];

async function walk(name, task) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), page = await context.newPage(), right = task.right.map(r => new RegExp(r)), mine = [];
  let step = 0, scrolls = 0;
  const ask = async (state, questions) => {
    const gold = {}, answers = {};
    for (const [key, q] of Object.entries(questions)) {
      if (q.type === 'noul') {
        const done = Number(key) < step;
        if (planner.parts.length === right.length) gold[key] = done;
        answers[key] = { noul: Number(done) };
        continue;
      }
      const options = Object.entries(q.criteria), want = step < right.length ? options.filter(([, d]) => right[step].test(d)) : options.slice(-1), down = options.filter(([, d]) => d.startsWith('scroll down'));
      const good = want.length ? want : down;
      if (!good.length) throw new Error(`no right option for step ${step + 1}`);
      gold[key] = good.map(([k]) => k);
      answers[key] = { probabilities: Object.fromEntries(options.map(([k]) => [k, k === good[0][0] ? 1 : 0])) };
    }
    mine.push({ task: name, state, questions, gold });
    return { ms: 0, answers };
  };
  const planner = new Planner(task.goal, { ask, approve: async () => true, scroll: true });
  try {
    await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    for (;;) {
      await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const a = await planner.next(await observe(page, {}));
      if (a.kind === 'done' || step > right.length) break;
      if (a.kind === 'stop') throw new Error(a.reason);
      if (a.kind === 'scroll') { if (++scrolls > 5) throw new Error('the control is not on the page'); await page.mouse.move(640, 400); await page.mouse.wheel(0, 1400); continue; }
      const at = await controlOf(page, a.control.i);
      await at.evaluate(e => e.closest('a[target]')?.setAttribute('target', '_self'));
      if (a.kind === 'select') await at.selectOption({ label: a.text });
      else if (a.kind === 'type') { await at.click({ timeout: 5000 }); await page.keyboard.press('ControlOrMeta+A'); await page.keyboard.type(a.text); if (a.enter || /to.?do|done\?/i.test(a.control.name)) await page.keyboard.press('Enter'); }
      else await at.click({ timeout: 5000 });
      step++;
    }
    console.log(`${name}: ${mine.length} requests`);
  } catch (e) { console.log(`${name}: stopped after step ${step} of ${right.length}: ${e.message.split('\n')[0].slice(0, 120)}`); }
  lines.push(...mine);
  await context.close();
}
const queue = [...tasks];
await Promise.all(Array.from({ length: 5 }, async () => { for (let t; (t = queue.shift());) await walk(...t); }));
await browser.close();
fs.writeFileSync(out, lines.map(l => JSON.stringify(l) + '\n').join(''));
const golds = lines.flatMap(l => Object.values(l.gold));
console.log(`${lines.length} requests, ${golds.filter(Array.isArray).length} choices, ${golds.filter(g => typeof g === 'boolean').length} yes/no`);

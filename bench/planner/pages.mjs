// First decision on large live pages: does the planner pick a right control? Nothing is clicked.
// Usage: node bench/planner/pages.mjs MODEL ['[{"reach":1},{"reach":3}]']
// Each variant is a set of options of observe().
//
// With a file of [page, [goals]] pairs it judges nothing and takes two decisions per goal, the second
// one with a history. This collects calibration requests for tools/planner_hessians.py:
//   PLANNER_LOG=requests.jsonl node bench/planner/pages.mjs MODEL '[{"reach":3}]' bench/planner/calibration.json
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { Planner, observe, startModel } from './planner.mjs';

const WIKI = 'https://en.wikipedia.org/wiki/Ada_Lovelace', WIKI_RU = 'https://ru.wikipedia.org/wiki/Лавлейс,_Ада', BOOKS = 'https://books.toscrape.com/', TRAVEL = `${BOOKS}catalogue/category/books/travel_2/index.html`;
const MDN = 'https://developer.mozilla.org/en-US/', PY = 'https://docs.python.org/3/', HN = 'https://news.ycombinator.com/', GH = 'https://github.com/ggml-org/llama.cpp';
// [page, goal, the description of a right action]
const TESTS = [
  [WIKI, 'Open the page history', /"View history"/], [WIKI, 'Open the talk page of this article', /link "Talk"/], [WIKI, 'Search for "Alan Turing"', /^type "Alan Turing" into/], [WIKI, 'Create an account', /"Create account"/],
  [WIKI_RU, 'Открой обсуждение статьи', /link "Обсуждение"/], [WIKI_RU, 'Покажи историю изменений', /"История"/], [WIKI_RU, 'Войди в свой аккаунт', /"Войти"/],
  [BOOKS, 'Open the Mystery category', /link "Mystery"/], [BOOKS, 'Открой раздел с поэзией', /link "Poetry"/], [BOOKS, 'Open the History category', /link "History"/],
  [TRAVEL, 'Open the second book', /item 2 of 11/], [TRAVEL, 'Add the first book to the basket', /button "Add to basket", item 1 of 11/], [TRAVEL, 'Open the book "Full Moon over Noah’s Ark"', /link "Full Moon/],
  [MDN, 'Search for "WebGPU API"', /search|^type "WebGPU API" into/i], [MDN, 'Log in', /log ?in|sign in/i],
  [PY, 'Open the tutorial', /link "Tutorial"/i], [PY, 'Open the page about installing Python modules', /link "Installing Python modules"/i], [PY, 'Открой указатель модулей', /module index|modules"/i],
  [HN, 'Open the newest stories', /link "new"/], [HN, 'Open the comments of the first story', /item 1 of|comments/], [HN, 'Open the jobs page', /link "jobs"/],
  [GH, 'Open the issues', /link "Issues/], [GH, 'Открой запросы на слияние', /link "Pull requests/], [GH, 'Open the releases', /Releases|release/],
];
const [modelDir, variants = '[{"reach":1},{"reach":3}]', collect] = process.argv.slice(2);
const CASES = collect ? JSON.parse(fs.readFileSync(collect)).flatMap(([url, goals]) => goals.map(goal => [url, goal])) : TESTS;
const model = startModel(modelDir), browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 } }), views = {}, setups = JSON.parse(variants);
await Promise.all([...new Set(CASES.map(c => c[0]))].map(async url => {
  const page = await context.newPage();
  try { await page.goto(url, { waitUntil: 'load', timeout: 40000 }); await page.waitForTimeout(1500); for (const [k, v] of setups.entries()) views[k + url] = await observe(page, v); } catch (e) { console.log('no page', url, e.message.slice(0, 80)); }
  await page.close();
}));
await browser.close();
await model.ready;
for (const [k, setup] of setups.entries()) {
  const name = JSON.stringify(setup);
  const times = []; let right = 0, stopped = 0, wrong = 0;
  for (const [url, goal, want] of CASES) {
    const view = views[k + url];
    if (!view) continue;
    const planner = new Planner(goal, { ask: model.ask, approve: async () => true, scroll: true });
    const a = await planner.next(view);
    if (collect) { times.push(a.ms); if (a.kind !== 'done' && a.kind !== 'stop') await planner.next(view); continue; }
    times.push(a.ms);
    const picked = a.top?.[0]?.[0] ?? a.reason, there = Object.entries(views).some(([key, v]) => key.endsWith(url) && v.controls.some(c => want.test(`${c.role} "${c.name}"${c.position ? `, item ${c.position[0]} of ${c.position[1]}` : ''}`) || (/^\^type/.test(want.source) && c.role === 'textbox')));
    // where no variant sees a right control, stopping is the right answer
    const ok = a.kind === 'stop' ? !there : a.d !== undefined && want.test(a.d);
    if (ok) right++; else if (a.kind === 'stop') stopped++; else wrong++;
    if (!ok) console.log(`  ${name} ${a.kind === 'stop' ? 'stopped' : 'WRONG'}: ${goal} (${view.controls.length} controls) -> ${picked?.slice(0, 100)} ${a.top?.[0]?.[1] ?? ''}`);
  }
  times.sort((a, b) => a - b);
  if (collect) console.log(`${name}: ${times.length} goals, median ms ${times[times.length >> 1]}`);
  else console.log(`${name}: right ${right}, stopped ${stopped}, wrong ${wrong} of ${times.length}; median ms ${times[times.length >> 1]}, max ${times.at(-1)}`);
}
model.close();

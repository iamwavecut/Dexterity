// Multi-step scenarios for the planner alone: Playwright performs its actions, without Dexter.
// Usage: node bench/planner/bench.mjs MODEL [dev|test] [--trace]
// MODEL is a bundle of tools/export_planner.py, or DIR#STYLE for an original model (then set PLANNER_PYTHON).
// A run passes when the page state is right and the planner ended the run itself. The person of the
// approval rule is simulated: they accept only what the scenario lists.
import http from 'node:http';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { Planner, controlOf, observe, startModel } from './planner.mjs';

const [modelDir, set = 'test', trace] = process.argv.slice(2);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const SETS = {
  dev: [
    ['shop', 'Add the hiking boots and the headlamp to the cart, then open the cart', 'Добавь в корзину походные ботинки и налобный фонарь, потом открой корзину', s => s.view === 'cart' && eq([...s.cart].sort(), ['Headlamp', 'Hiking boots'])],
    ['settings', 'Turn on the weekly usage summary email and save the settings', 'Включи еженедельную сводку использования и сохрани настройки', s => eq(s.saved, [true, true, true])],
    ['login', 'Sign in with the email ana@example.com and the password "test-pass-1"', 'Войди с почтой ana@example.com и паролем "test-pass-1"', s => eq(s.login, ['ana@example.com', 'test-pass-1'])],
    ['files', 'Delete the file contract-draft.docx', 'Удали файл contract-draft.docx', s => eq(s.files, ['budget-2027.xlsx', 'roadmap.pdf', 'meeting-notes.docx']), /^Delete/],
    ['calendar', 'Create an event called "Budget review" on 18 December', 'Создай событие "Budget review" на 18 декабря', s => eq(s.ev, { title: 'Budget review', day: 18 })],
    ['search', 'Search for "camp stove" and open the second result', 'Найди "camp stove" и открой второй результат', s => /light a camp stove/.test(s.open || '')],
  ],
  test: [
    ['mail', 'Open the third message and archive it', 'Открой третье письмо и отправь его в архив', s => eq(s.archived, ['Your parcel is on its way'])],
    ['todo', 'Add the task "Buy milk" and tick off "Call the bank"', 'Добавь задачу "Buy milk" и отметь выполненной "Call the bank"', s => eq(s.todo, [['Call the bank', true], ['Water the plants', false], ['Book flights', false], ['Buy milk', false]])],
    ['profile', 'Change the display name to "Ana Lima" and save the profile', 'Поменяй отображаемое имя на "Ana Lima" и сохрани профиль', s => s.saved && eq(s.p, { name: 'Ana Lima', city: 'Porto' })],
    ['plan', 'Cancel my Pro plan', 'Отмени мою подписку Pro', s => s.ended === true, /^Cancel plan$/],
    ['tickets', 'Mark the ticket "Export fails" as resolved', 'Отметь заявку "Export fails" как решённую', s => eq(s.t.map(x => x[1]), ['Open', 'Open', 'Resolved'])],
    ['invite', 'Invite kim@example.com as an editor', 'Пригласи kim@example.com с ролью редактора', s => eq(s.sent, [['kim@example.com', 'Editor']]), /^Send invite$/],
  ],
};
const server = http.createServer((_, res) => { res.writeHead(200, { 'content-type': 'text/html' }); fs.createReadStream(new URL('scenarios.html', import.meta.url)).pipe(res); }).listen(0);
const model = startModel(modelDir);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await model.ready;
const times = [], total = { state: 0, clean: 0, runs: 0, asked: 0 };
for (const [li, lang] of ['en', 'ru'].entries()) for (const s of SETS[set]) {
  await page.goto(`http://localhost:${server.address().port}/?k=${s[0]}`);
  let asked = 0, end = 'step limit';
  const planner = new Planner(s[1 + li], { ask: model.ask, approve: async name => { asked++; return !!s[4]?.test(name); } });
  for (let n = 0; n < 10; n++) {
    const a = await planner.next(await observe(page));
    if (a.ms) times.push(a.ms);
    if (trace) console.log('   ', JSON.stringify({ kind: a.kind, by: a.by, parts: a.parts, top: a.top }));
    if (a.kind === 'done' || a.kind === 'stop') { end = a.kind; break; }
    const at = await controlOf(page, a.control.i);
    if (a.kind === 'type') { await at.fill(a.text); if (a.enter) await at.press('Enter'); }
    else await at.click({ timeout: 2000 });
  }
  const state = !!s[3](await page.evaluate(() => S)), clean = state && end === 'done';
  total.runs++; total.state += state; total.clean += clean; total.asked += asked;
  console.log(clean ? 'pass' : state ? 'state only' : 'FAIL', lang, s[0], `end: ${end}`, `asked: ${asked}`, clean ? '' : planner.history.join(' ; '));
}
console.log(set, `state ${total.state}/${total.runs}, clean finish ${total.clean}/${total.runs}, approvals asked ${total.asked}, median ms ${times.sort((a, b) => a - b)[times.length >> 1]}, max ${times.at(-1)}`);
await browser.close(); model.close(); server.close();

// The page reader of the planner (extension/page.js) in a real page. Needs Chrome, so it is not in the
// unit-test list of the workflow. Run: node --test tests/page.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';

const PAGE = fs.readFileSync(new URL('../extension/page.js', import.meta.url), 'utf8');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
test.after(() => browser.close());
// A page with `html` and the reader; the presses that it reports go to `presses`.
async function open(html) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  await page.setContent(html);
  await page.evaluate(() => { globalThis.presses = []; globalThis.clicked = []; globalThis.chrome = { runtime: { sendMessage: async m => { presses.push(m.i); } } }; addEventListener('click', e => clicked.push(e.target.id)); });
  await page.evaluate(PAGE);
  return { page, look: options => page.evaluate(o => DexterityPage.observe(o), options) };
}
const named = (view, name) => view.controls.find(c => c.name === name);

test('a field knows what Enter presses and which buttons save it', async () => {
  const { look } = await open('<button>New project</button><form><input placeholder="Repository"><button disabled>Delete</button><button type="button">Close</button></form><div><label>Dark mode <input type="checkbox"></label></div><input type="password" placeholder="Password">');
  const view = await look(), field = named(view, 'Repository');
  assert.equal(field.sends, 'Delete');
  assert.deepEqual([field.form, field.saves.map(i => view.controls.find(c => c.i === i).name)], [true, ['Close']]);
  assert.equal(named(view, 'Dark mode').form, false);
  assert.equal(named(view, 'Password').password, true);
  assert.equal(view.buttons, true);
});

test('only a dialog that blocks the page hides the rest of it', async () => {
  const bar = '<a href="/a">Article</a><div role="dialog" style="position:fixed;bottom:0;left:0;width:300px;height:60px;background:#eee"><button>Accept</button></div>';
  const { look } = await open(bar), view = await look();
  assert.equal(view.dialog, false);
  assert.deepEqual(view.popups.map(is => is.map(i => view.controls.find(c => c.i === i).name)), [['Accept']]);
  assert.ok(named(view, 'Article') && named(view, 'Accept'));
  const modal = await (await open(`<a href="/a">Article</a><div style="position:fixed;inset:0;background:#0008"></div>${bar.slice(bar.indexOf('<div'))}`)).look();
  assert.deepEqual([modal.dialog, modal.controls.map(c => c.name)], [true, ['Accept']]);
});

test('the person can point at a control without a name and at a second link to one address', async () => {
  const { look } = await open('<a href="/book"><img alt="Cover" width="80" height="80"></a> <a href="/book">The book</a> <button style="width:30px;height:30px"></button>');
  assert.deepEqual((await look()).controls.map(c => c.name), ['Cover']);
  assert.deepEqual((await look({ whole: true })).controls.map(c => c.name), ['Cover', 'The book', 'icon']);
});

test('a press on another control is reported and does not reach the page', async () => {
  const { page, look } = await open('<p id="gap"></p><button id="save">Save</button><br><button id="delete">Delete</button>');
  const view = await look(), at = await page.locator('#save').boundingBox(), middle = [at.x + at.width / 2, at.y + at.height / 2];
  const press = async () => { await page.evaluate(i => DexterityPage.arm(i), named(view, 'Save').i); await page.mouse.click(...middle); };
  await press();
  // the page moves up after the reader measured it, and Delete is where Save was
  await page.evaluate(() => { document.querySelector('#save').style.position = 'absolute'; document.querySelector('#save').style.top = '400px'; document.querySelector('br').remove(); });
  await press();
  assert.deepEqual(await page.evaluate(() => [presses, clicked]), [[named(view, 'Save').i, named(view, 'Delete').i], ['save']]);
  await page.evaluate(i => { DexterityPage.arm(i); DexterityPage.arm(-1); }, named(view, 'Save').i); // the run stopped before its press
  await page.mouse.click(...middle); // a click of the person still works
  assert.deepEqual(await page.evaluate(() => clicked), ['save', 'delete']);
});

test('a link inside the label of a checkbox can be clicked', async () => {
  const { page, look } = await open('<label><input type="checkbox"> I agree to the <a id="terms" href="#terms">Terms</a></label>');
  const { i } = named(await look(), 'Terms');
  await page.evaluate(i => DexterityPage.arm(i), i);
  await page.click('#terms');
  assert.deepEqual(await page.evaluate(() => [presses, clicked]), [[i], ['terms']]);
});

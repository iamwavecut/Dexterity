// The page reader of the planner (extension/page.js) in a real page. Needs a browser (tools/chromium.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, describe, it } from 'node:test';
import { chromium } from 'playwright-core';
import { chromeForTesting } from '../tools/chromium.mjs';

const PAGE = fs.readFileSync(new URL('../extension/page.js', import.meta.url), 'utf8');
const browser = await chromium.launch({ executablePath: chromeForTesting(), headless: true });
after(() => browser.close());
// A page with `html` and the reader; the presses that it reports go to `presses`.
async function open(html) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  await page.setContent(html);
  await page.evaluate(() => { globalThis.presses = []; globalThis.clicked = []; globalThis.chrome = { runtime: { sendMessage: async m => { presses.push(m.i); } } }; addEventListener('click', e => clicked.push(e.target.id)); });
  await page.evaluate(PAGE);
  return { page, look: options => page.evaluate(o => DexterityPage.observe(o), options) };
}
const named = (view, name) => view.controls.find(c => c.name === name);

describe('the page reader', { concurrency: process.env.CI ? 2 : 6 }, () => {
it('a field knows what Enter presses and which buttons save it', async () => {
  const { look } = await open('<button>New project</button><form><input placeholder="Repository"><button disabled>Delete</button><button type="button">Close</button></form><div><label>Dark mode <input type="checkbox"></label></div><input type="password" placeholder="Password">');
  const view = await look(), field = named(view, 'Repository');
  assert.equal(field.sends, 'Delete');
  assert.deepEqual([field.form, field.saves.map(i => view.controls.find(c => c.i === i).name)], [true, ['Close']]);
  assert.equal(named(view, 'Dark mode').form, false);
  assert.equal(named(view, 'Password').password, true);
  assert.equal(view.buttons, true);
});

it('only a dialog that blocks the page hides the rest of it', async () => {
  const bar = '<a href="/a">Article</a><div role="dialog" style="position:fixed;bottom:0;left:0;width:300px;height:60px;background:#eee"><button>Accept</button></div>';
  const { look } = await open(bar), view = await look();
  assert.equal(view.dialog, false);
  assert.deepEqual(view.popups.map(is => is.map(i => view.controls.find(c => c.i === i).name)), [['Accept']]);
  assert.ok(named(view, 'Article') && named(view, 'Accept'));
  const modal = await (await open(`<a href="/a">Article</a><div style="position:fixed;inset:0;background:#0008"></div>${bar.slice(bar.indexOf('<div'))}`)).look();
  assert.deepEqual([modal.dialog, modal.controls.map(c => c.name)], [true, ['Accept']]);
});

it('the person can point at a control without a name and at a second link to one address', async () => {
  const { look } = await open('<a href="/book"><img alt="Cover" width="80" height="80"></a> <a href="/book">The book</a> <button style="width:30px;height:30px"></button>');
  assert.deepEqual((await look()).controls.map(c => c.name), ['The book']); // the words, not the picture
  assert.deepEqual((await look({ whole: true })).controls.map(c => c.name), ['Cover', 'The book', 'icon']);
});

it('a press on another control is reported and does not reach the page', async () => {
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

it('a link inside the label of a checkbox can be clicked', async () => {
  const { page, look } = await open('<label><input type="checkbox"> I agree to the <a id="terms" href="#terms">Terms</a></label>');
  const { i } = named(await look(), 'Terms');
  await page.evaluate(i => DexterityPage.arm(i), i);
  await page.click('#terms');
  assert.deepEqual(await page.evaluate(() => [presses, clicked]), [[i], ['terms']]);
});

it('the parts of web components are read as they are drawn', async () => {
  const { page, look } = await open(`<my-button id="save">Save draft</my-button><my-link><span>Open settings</span></my-link><my-dialog></my-dialog><script>
    const part = (name, html) => customElements.define(name, class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = html; } });
    part('my-button', '<button><slot></slot></button>'); part('my-link', '<a href="/s"><slot></slot></a>'); part('my-dialog', '<p>Only in the shadow root</p>');</script>`);
  const view = await look();
  assert.deepEqual(view.controls.map(c => `${c.role} ${c.name}`), ['button Save draft', 'link Open settings']);
  assert.match(view.text, /Only in the shadow root/);
  const { i } = named(view, 'Save draft');
  await page.evaluate(i => DexterityPage.arm(i), i);
  await page.click('#save');
  assert.deepEqual(await page.evaluate(() => [presses, clicked]), [[i], ['save']]);
});

it('controls that nobody can press are not listed, and every usual kind is', async () => {
  const off = await (await open(`<div inert><button>Inert</button></div><button aria-disabled="true">Off</button><fieldset disabled><input placeholder="In a disabled set"></fieldset><button style="pointer-events:none">No pointer</button>
    <div style="max-height:0;overflow:hidden"><a href="/a">Collapsed</a></div><nav style="opacity:0"><a href="/x">Hidden menu</a></nav><input type="file" aria-label="File"><p>Text</p>`)).look();
  assert.deepEqual(off.controls, []);
  const on = await (await open(`<div role="combobox" tabindex="0">Age: ten</div><div role="menuitemradio" aria-checked="true">By date</div><details><summary>More options</summary></details><div contenteditable data-placeholder="Write">x</div>
    <svg width="200" height="40"><a href="/svg"><text y="20">Chart link</text></a></svg><button><svg width="20" height="20"><title>Settings</title><rect width="20" height="20"/></svg></button><span id="q">Your name</span><input aria-labelledby="q"><input readonly aria-label="City" value="Choose">
    <input type="password" readonly value="secret"><form><input name="children" value="2"></form><a href="/c" style="display:contents"><div>Card</div></a>`)).look();
  assert.deepEqual(on.controls.map(c => `${c.role} ${c.name}${c.checked === null ? '' : c.checked ? ' on' : ' off'}`), ['combobox Age: ten', 'menuitem By date on', 'button More options', 'textbox Write', 'link Chart link', 'button Settings', 'textbox Your name', 'button City: Choose', 'button ', 'textbox children', 'link Card'].filter(x => x !== 'button '));
});

it('a full list keeps what the person sees: a cookie bar at the end of the page', async () => {
  const rows = Array.from({ length: 200 }, (_, k) => `<p><a href="/${k}">Row ${k}</a></p>`).join('');
  const view = await (await open(`${rows}<div role="dialog" style="position:fixed;bottom:0;left:0;right:0;background:#eee"><button>Only necessary</button></div>`)).look({ limit: 40 });
  assert.equal(view.controls.length, 40);
  assert.equal(view.controls.at(-1).name, 'Only necessary');
  assert.deepEqual(view.popups, [[view.controls.at(-1).i]]);
  assert.deepEqual([named(view, 'Row 0').far, view.controls.at(-1).far, view.controls.at(-2).far], [false, false, true]);
});

it('links with one address are one choice only when they are one thing', async () => {
  const { look } = await open('<a href="/item">2 hours ago</a> <a href="/item">149 comments</a> <a href="/home">Home</a> <a href="/home">Home</a> <a href="javascript:void(0)">Delete</a> <a href="javascript:void(0)">Delete</a>');
  assert.deepEqual((await look()).controls.map(c => c.name), ['2 hours ago', '149 comments', 'Home', 'Delete', 'Delete']);
});

it('the entries of a list are counted whatever their state', async () => {
  const table = [1, 2, 3, 4].map(k => `<tr class="${k % 2 ? 'odd' : 'even'} row-${k}"><td><a href="/${k}">Row ${k}</a></td></tr>`).join('');
  const { look } = await open(`<table>${table}</table><form><ul><li><button name="children">A</button></li><li class="active"><button>B</button></li></ul><input name="children"></form>`);
  const { controls } = await look();
  assert.deepEqual(controls.filter(c => c.position).map(c => [c.name, ...c.position]), [['Row 1', 1, 4], ['Row 2', 2, 4], ['Row 3', 3, 4], ['Row 4', 4, 4], ['A', 1, 2], ['B', 2, 2]]);
});

it('a dialog counts by its controls, an empty one only while it covers the page', async () => {
  const card = 'style="position:fixed;inset:0;display:grid;place-items:center;background:#fff"';
  const tall = await (await open(`<button>Page</button><p style="height:1000px">long</p><button>Below</button><div role="dialog" aria-modal="true" style="position:relative"><div ${card}><div>Deactivate? <button>Continue</button><button>Cancel</button></div></div></div>`)).look();
  assert.deepEqual([tall.dialog, tall.controls.map(c => c.name)], [true, ['Continue', 'Cancel']]);
  assert.match(tall.text, /^Deactivate/);
  const toast = await (await open('<a href="/a">Article</a><div role="alertdialog" style="position:fixed;bottom:0;width:200px;height:40px">We ship to you</div>')).look();
  assert.deepEqual([toast.dialog, toast.controls.map(c => c.name)], [false, ['Article']]);
  // closed ones that stay in the page: below the view, or under a faded parent
  const parked = await (await open(`<button>Search</button><div role="dialog" aria-modal="true" style="position:fixed;left:0;right:0;bottom:0;height:300px;transform:translateY(100%)"><button>Apply filters</button></div><div style="opacity:0;pointer-events:none"><div role="dialog" aria-modal="true" ${card}><button>Close</button></div></div>`)).look();
  assert.deepEqual([parked.dialog, parked.controls.map(c => c.name)], [false, ['Search']]);
  const wait = await (await open(`<a href="/a">Article</a><div role="dialog" ${card}>Loading</div>`)).look();
  assert.deepEqual([wait.dialog, wait.controls.length], [true, 0]);
});

it('a press on something new, on a part with another name or on a cover does not reach the page', async () => {
  const button = () => { document.body.insertAdjacentHTML('beforeend', '<button id="buy" style="position:fixed;left:0;top:0;width:300px;height:80px">Buy now</button>'); };
  for (const [html, change] of [['<button id="open">Open report</button>', button], ['<div role="button" aria-label="Card" style="width:300px;height:60px;display:grid;place-items:center"><button id="del">Delete</button></div>', () => {}],
    ['<button id="open">Open report</button>', () => { document.body.insertAdjacentHTML('beforeend', '<div id="cover" style="position:fixed;inset:0"></div>'); }]]) {
    const { page, look } = await open(html), { i } = (await look()).controls[0], { box: [x, y, w, h] } = await page.evaluate(i => DexterityPage.locate(i), i);
    await page.evaluate(i => DexterityPage.arm(i), i);
    await page.evaluate(change);
    await page.mouse.click(x + w / 2, y + h / 2);
    const [[press], got] = await page.evaluate(() => [presses, clicked]);
    assert.notEqual(press, i, html);
    assert.deepEqual(got, [], html);
  }
});

it('a press on a part of the control with the same name or none is a press on it', async () => {
  for (const [html, id] of [['<a href="#x"><button id="part">Buy it</button></a>', 'part'], ['<ul><li role="tab"><a id="part" href="#x">Tab one</a></li></ul>', 'part'], ['<div role="option"><input type="checkbox" id="part"> Red</div>', 'part']]) {
    const { page, look } = await open(html), { i } = (await look()).controls[0];
    await page.evaluate(i => DexterityPage.arm(i), i);
    await page.click('#part');
    assert.deepEqual(await page.evaluate(() => [presses, clicked]), [[i], [id]], html);
  }
});

it('a copy that the page puts in the place of the control counts as this control, another row does not', async () => {
  for (const [swap, hit] of [[() => { document.querySelector('input').outerHTML = '<input id="new" placeholder="Search Wikipedia">'; }, true], [() => { document.querySelector('p').outerHTML = '<p>Other row <input id="new" placeholder="Search Wikipedia"></p>'; }, false]]) {
    const { page, look } = await open('<main><p>First row <input placeholder="Search Wikipedia"></p></main>'), { i } = (await look()).controls[0], { box: [x, y, w, h] } = await page.evaluate(i => DexterityPage.locate(i), i);
    await page.evaluate(i => DexterityPage.arm(i), i);
    await page.evaluate(swap);
    await page.mouse.click(x + w / 2, y + h / 2);
    assert.deepEqual(await page.evaluate(() => [presses.at(-1), clicked.length]), hit ? [i, 1] : [-1, 0]);
  }
});

it('a link over two lines is pressed on its words, and a link or a form stays in this tab', async () => {
  const { page, look } = await open('<base target="_blank"><p style="width:300px;font:16px/24px monospace">xxxxxxxxxxxxxxxxxxxxxx <a id="w" href="#w">wrapped link</a> yyyyyyyyyy</p><form target="other"><button id="send">Send it</button></form>'), view = await look();
  for (const [name, id] of [['wrapped link', 'w'], ['Send it', 'send']]) {
    const { i } = named(view, name), { box: [x, y, w, h], same } = await page.evaluate(i => DexterityPage.locate(i), i);
    assert.equal(same, true);
    await page.evaluate(i => { DexterityPage.arm(i); addEventListener('click', e => e.preventDefault(), { once: true }); }, i);
    await page.mouse.click(x + w / 2, y + h / 2);
    assert.equal(await page.evaluate(() => clicked.at(-1)), id);
  }
  assert.deepEqual(await page.evaluate(() => [document.querySelector('a').target, document.querySelector('form').target]), ['_self', '_self']);
  await page.evaluate(() => { document.querySelector('#send').textContent = 'Pay now'; });
  assert.deepEqual(await page.evaluate(i => { const { name, same } = DexterityPage.locate(i); return [name, same]; }, named(view, 'Send it').i), ['Pay now', false]);
});

it('a field holds a text that its page formats', async () => {
  const { page } = await open('<input value="1,000.50"><input type="date" value="2026-12-24"><input value="Ana">');
  await page.evaluate(() => DexterityPage.observe());
  assert.deepEqual(await page.evaluate(() => [DexterityPage.holds(0, '1000.50'), DexterityPage.holds(1, '24.12.2026'), DexterityPage.holds(2, 'Anton')]), [true, true, false]);
});

it('labels, cards and headers that only a script makes controls are listed and can be pressed', async () => {
  const { page, look } = await open(`<style>.h{cursor:pointer}</style><label class="h" for="q">Search</label><input id="q" style="position:absolute;opacity:0"><div class="h" id="card"><b>Boston to Rome</b> from noon</div>
    <div class="h"><a href="/x">Inside</a> with more</div><label class="h"><input type="checkbox"> Agree</label><label class="h">Upload<input type="file" hidden></label><span class="h">12,50 €</span><button class="h"><i>Save</i></button><span class="h" aria-label="Next page"><svg width="20" height="20"></svg></span>
    <table class="tablesorter"><tr><th>Last name</th></tr></table><button data-testid="main-menu-trigger" style="width:30px;height:30px"></button><button id="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1" style="width:30px;height:30px"></button>`);
  const view = await look();
  assert.deepEqual(view.controls.map(c => `${c.role} ${c.name}`), ['button Search', 'button Boston to Rome from noon', 'link Inside', 'checkbox Agree', 'button Save', 'button Next page', 'button Last name', 'button main menu trigger']);
  const { i } = named(view, 'Boston to Rome from noon');
  await page.evaluate(i => DexterityPage.arm(i), i);
  await page.click('#card b');
  assert.deepEqual(await page.evaluate(() => presses), [i]);
  await page.evaluate(i => { document.querySelector('#card').outerHTML = '<div class="h" id="new"><b>Boston to Rome</b> from noon</div>'; DexterityPage.arm(i); }, i); // the page draws it again
  await page.evaluate(() => { document.querySelector('#new').outerHTML = document.querySelector('#new').outerHTML; });
  assert.equal(await page.evaluate(i => DexterityPage.locate(i), i), null);
});

it('a field without a label takes the words next to it, not those of its button', async () => {
  const { look } = await open('<div><div>Select Date</div><div><input id="datePickerInput" value="12/24/2026"></div></div><form><input name="email"><button>Subscribe</button></form><div><p>First name</p><input></div><div>Sort by: <select><option>Name</option><option>Price</option></select></div><div>From <input name="from"> To <input name="to"></div>');
  assert.deepEqual((await look()).controls.filter(c => c.value !== null).map(c => c.name), ['Select Date', 'email', 'First name', 'Sort by:', 'from', 'to']);
});

it('a small box that calls itself modal is not the page', async () => {
  const links = Array.from({ length: 8 }, (_, k) => `<button>Entry ${k}</button>`).join('');
  const { look } = await open(`${links}<div role="dialog" aria-modal="true" style="width:194px;height:34px"><button>#fff</button><button>#000</button></div>`), view = await look();
  assert.deepEqual([view.dialog, view.controls.length], [false, 10]);
});

it('a box over the page is a dialog without its role, a header is none', async () => {
  const page = '<a href="/a">Article</a><a href="/b">Other</a><p style="height:2000px">long</p><a href="/c">Below</a>';
  const wall = await (await open(`${page}<div style="position:fixed;inset:0;background:#fff">We use cookies <button>Reject all</button></div>`)).look();
  assert.deepEqual([wall.dialog, wall.controls.map(c => c.name), wall.text, wall.more], [true, ['Reject all'], 'We use cookies Reject all', false]);
  const head = await (await open(`<div style="position:fixed;top:0;left:0;right:0;height:60px;background:#eee"><button>Menu</button></div>${page}`)).look();
  assert.deepEqual([head.dialog, head.more, head.controls.map(c => c.name)], [false, true, ['Menu', 'Below']]); // the header covers the first two
});

it('a frame over the page is reported, and a control under it is covered', async () => {
  const { page, look } = await open('<button style="width:300px;height:100px">Buy now</button><iframe srcdoc="Cookies?" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>');
  const view = await look();
  assert.deepEqual([view.covered, view.controls.length], [true, 0]);
  await page.evaluate(() => { document.querySelector('iframe').style.display = 'none'; });
  const free = await look(), at = i => page.evaluate(i => DexterityPage.locate(i).covered, i);
  assert.deepEqual([free.covered, free.controls.map(c => c.name), await at(0)], [false, ['Buy now'], false]);
  await page.evaluate(() => { document.querySelector('iframe').style.display = 'block'; });
  assert.equal(await at(0), true);
});

it('a picture and its title are one choice also when they have no address', async () => {
  const card = name => `<div class="item"><div><a href="#"><img alt="${name}" width="60" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a></div><div><div><a href="#">${name}</a></div></div></div>`;
  const { look } = await open(card('Bike light') + card('Bolt T-shirt'));
  assert.deepEqual((await look()).controls.map(c => c.name), ['Bike light', 'Bolt T-shirt']);
});

// The question on the page. The answers go to `answers`.
const ASK = { id: 'x', title: 'Allow this click?', options: [{ label: 'Allow' }, { label: "Don't allow" }], extra: [] };
async function asking(html, question = ASK) {
  const made = await open(html);
  await made.page.evaluate(() => { globalThis.answers = []; chrome.runtime.connect = () => ({ onDisconnect: { addListener() {} }, postMessage: m => answers.push(m.answer) }); DexterityPage.observe(); });
  await made.page.evaluate(q => DexterityPage.ask(q), question);
  return { ...made, answers: () => made.page.evaluate(() => answers) };
}
it('only a plain key answers a question, also when the planner left the focus in a field', async () => {
  const { page, answers } = await asking('<input autofocus>');
  await page.focus('input');
  await page.keyboard.press('Control+1'); await page.keyboard.press('Meta+1');
  assert.deepEqual(await answers(), []);
  await page.keyboard.press('1');
  assert.deepEqual([await answers(), await page.inputValue('input')], [[0], '']);
  await page.evaluate(q => DexterityPage.ask(q), ASK);
  await page.click('input'); await page.keyboard.press('1'); // the person writes into the page
  assert.deepEqual([await answers(), await page.inputValue('input')], [[0], '1']);
});

it('a question stays above dialogs and menus, and Escape answers it instead of closing them', async () => {
  const { page, answers } = await asking('<dialog style="transform:translateY(0);width:200px;height:80px"><input><button>Delete</button></dialog><script>document.querySelector("dialog").showModal();</script>');
  const host = () => page.evaluate(() => { const e = document.querySelector('dialog').lastElementChild, r = e.getBoundingClientRect(); return [e.matches(':popover-open'), r.width, r.height]; });
  assert.deepEqual(await host(), [true, 1000, 700]);
  await page.evaluate(() => document.querySelector('dialog').lastElementChild.remove()); // the page takes it away
  await page.waitForFunction(() => document.querySelector('dialog').lastElementChild.matches(':popover-open'));
  await page.waitForTimeout(700); // it takes no answer before the browser has reported it as visible again
  await page.focus('input');
  await page.keyboard.press('Escape');
  assert.deepEqual([await answers(), await page.evaluate(() => document.querySelector('dialog').open)], [[1], true]);
});

it('a press on the question does not close a menu of the page', async () => {
  const { page, answers } = await asking('<div id="menu" popover><button>Delete</button></div><script>document.querySelector("#menu").showPopover(); globalThis.outside = 0; for (const type of ["pointerdown", "mousedown", "click"]) document.addEventListener(type, () => { outside++; });</script>');
  await page.mouse.click(1000 - 24 - 170, 700 - 24 - 34);
  assert.deepEqual([await answers(), await page.evaluate(() => [document.querySelector('#menu').matches(':popover-open'), outside])], [[1], [true, 0]]);
});

it('the person points at a control in a page that scrolls in a box of its own', async () => {
  const { page, look } = await open('<style>body{margin:0}</style><div id="box" style="height:100vh;overflow:auto"><button style="width:300px;height:200px">First</button><div style="height:2000px"></div></div>');
  await page.evaluate(() => { globalThis.answers = []; chrome.runtime.connect = () => ({ onDisconnect: { addListener() {} }, postMessage: m => answers.push(m.answer) }); });
  await look({ whole: true });
  await page.evaluate(() => DexterityPage.point({ id: 'x', hint: 'Click' }));
  await page.mouse.move(100, 100); await page.mouse.wheel(0, 120);
  await page.waitForFunction(() => document.querySelector('#box').scrollTop === 120);
  await page.mouse.click(100, 40);
  assert.deepEqual(await page.evaluate(() => [answers, clicked]), [[0], []]);
});

it('a question about a window over the page goes with it, and the keys answer also after a click in a frame', async () => {
  const cover = '<iframe srcdoc="<button autofocus>Accept</button>" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>', question = { ...ASK, options: [{ label: 'Go on' }], extra: [{ answer: 'stop', label: 'Stop' }], cover: true };
  const gone = await asking(cover, question);
  await gone.page.waitForTimeout(700);
  assert.deepEqual(await gone.answers(), []);
  await gone.page.evaluate(() => document.querySelector('iframe').remove());
  await gone.page.waitForFunction(() => answers.length);
  assert.deepEqual(await gone.answers(), ['moved']);
  const { page, answers } = await asking(cover, question);
  await page.evaluate(() => { answers.length = 0; });
  await page.keyboard.press('Escape');
  assert.deepEqual(await answers(), ['stop']);
  const inside = await open(cover);
  await inside.page.evaluate(() => { globalThis.answers = []; chrome.runtime.connect = () => ({ onDisconnect: { addListener() {} }, postMessage: m => answers.push(m.answer) }); });
  await inside.page.frameLocator('iframe').locator('button').focus();
  await inside.page.evaluate(q => { DexterityPage.observe(); DexterityPage.ask(q); }, question);
  await inside.page.keyboard.press('1');
  assert.deepEqual(await inside.page.evaluate(() => answers), [0]);
});

it('a question whose controls are gone is asked anew', async () => {
  const { page, answers } = await asking('<dialog><button>Delete</button></dialog><script>document.querySelector("dialog").showModal()</script>', { ...ASK, options: [{ label: 'Allow', i: 0 }, { label: "Don't allow" }] });
  await page.evaluate(() => document.querySelector('dialog').remove());
  await page.waitForFunction(() => answers.length);
  assert.deepEqual(await answers(), ['moved']);
});

it('a note that repeats in a text says what it is about', async () => {
  const note = n => `<sup><a href="/en/${n}">[en]</a></sup>`;
  const { controls } = await (await open(`<p>The summit was reached by <a href="/g">Frederick Gardiner</a>${note(1)} and by Horace Walker${note(2)}.</p><ul><li><a href="/x">File</a></li><li><a href="/y">File</a></li></ul>`)).look();
  assert.deepEqual(controls.filter(c => c.name !== 'Frederick Gardiner').map(c => [c.name, c.around]), [['[en]', 'was reached by Frederick Gardiner'], ['[en]', 'Gardiner[en] and by Horace Walker'], ['File', ''], ['File', '']]);
});

it('the control for the next page is listed, however long the page is', async () => {
  const rows = Array.from({ length: 80 }, (_, i) => `<p style="height:60px"><a href="/${i}">Story ${i}</a></p>`).join('');
  const { controls } = await (await open(`${rows}<a href="/next">More</a> <a href="/about">About</a>`)).look({ limit: 20 });
  assert.deepEqual([controls.length, controls.at(-1).name, controls.at(-1).far], [20, 'More', true]);
});

it('says which page of a list is open, how a table is sorted, and what is beside the content', async () => {
  const { look } = await open(`<nav><ul><li><a href="/a">News</a></li><li><a href="/b">Sport</a></li></ul></nav>
    <table><tr><th aria-sort="ascending"><button>Age</button></th><th class="headerSortDown"><button>Name</button></th><th aria-sort="none"><button>City</button></th></tr></table>
    <ul><li class="page"><a href="?1">1</a></li><li class="page active"><a href="?2">2</a></li><li class="page"><a href="?3" aria-current="false">3</a></li></ul><button role="link" aria-current="page">Home</button><button aria-current="date">24</button>`);
  const { controls } = await look();
  assert.deepEqual(controls.filter(c => c.current).map(c => c.name), ['2', 'Home']);
  assert.deepEqual(controls.filter(c => c.sorted).map(c => [c.name, c.sorted]), [['Age', 'ascending'], ['Name', 'yes']]);
  assert.deepEqual(controls.filter(c => c.aside).map(c => c.name), ['News', 'Sport']);
  assert.deepEqual(named({ controls }, '2').position, [2, 3]);
});

it('an entry and the link in it are one choice', async () => {
  const { controls } = await (await open('<ul role="listbox"><li role="option"><a href="/en">English</a></li><li role="option"><a href="/de">Deutsch</a></li><li role="option">Polski</li></ul>')).look();
  assert.deepEqual(controls.map(c => [c.role, c.name]), [['link', 'English'], ['link', 'Deutsch'], ['option', 'Polski']]);
});

it('controls that look alike take the heading above them', async () => {
  const { controls } = await (await open(`<nav><h3>react@19</h3><ul><li><a href="/r/hooks">Hooks</a></li><li><a href="/r/apis">APIs</a></li></ul><h3>react-dom@19</h3><ul><li><a href="/d/hooks">Hooks</a></li><li><a href="/d/server">Server</a></li></ul></nav>
    <h2>Notes</h2><button>Edit</button> <button>Edit</button>`)).look();
  assert.deepEqual(controls.map(c => [c.name, c.around]), [['Hooks', 'react@19'], ['APIs', ''], ['Hooks', 'react-dom@19'], ['Server', ''], ['Edit', ''], ['Edit', '']]);
});

it('a button without a name takes the words of its id', async () => {
  const { controls } = await (await open('<button data-testid="deleteButton"><svg width="20" height="20"></svg></button><button id="main-menu"><svg width="20" height="20"></svg></button>')).look();
  assert.deepEqual(controls.map(c => c.name), ['delete Button', 'main menu']);
});

it('a date, a time or a number goes in as the text says, and what can be read in two ways stays out', async () => {
  const { page, look } = await open('<label>Date <input type="date"></label><label>Time <input type="time"></label><label>Both <input type="datetime-local"></label><label>Month <input type="month"></label><label>Amount <input type="number" step="any"></label>');
  await look();
  const fill = (i, text) => page.evaluate(([i, text]) => [DexterityPage.fill(i, text), DexterityPage.element(i).value, DexterityPage.holds(i, text)], [i, text]);
  for (const [i, text, value] of [[0, '2027-01-15', '2027-01-15'], [0, '15.01.2027', '2027-01-15'], [0, '1/15/2027', '2027-01-15'], [0, '15 января 2027 г.', '2027-01-15'], [0, 'January 15th, 2027', '2027-01-15'], [0, '15. März 2027', '2027-03-15'],
    [1, '2:30 pm', '14:30'], [1, '12:05 AM', '00:05'], [2, '15 января 2027 в 14:30', '2027-01-15T14:30'], [3, 'март 2027', '2027-03'], [4, '1 250,50', '1250.50'], [4, '1.250,50', '1250.50'], [4, '12,5', '12.5'], [4, '-5', '-5']]) assert.deepEqual([text, ...await fill(i, text)], [text, true, value, true]);
  await page.evaluate(() => { DexterityPage.element(0).value = ''; });
  for (const text of ['01/02/2027', 'tomorrow', '2027-02-30']) assert.deepEqual([text, ...await fill(0, text)], [text, false, '', false]);
  await fill(0, '15.01.2027');
  assert.deepEqual((await look()).controls.map(c => [c.exact, c.filled])[0], ['date', '15.01.2027']); // the planner hears that the text is in it
});

it('a code in boxes of one character is there when all boxes hold it', async () => {
  const { page, look } = await open(`<form>${'<input maxlength="1" aria-label="Digit">'.repeat(6)}</form>`);
  await look();
  const holds = values => page.evaluate(values => { [...document.querySelectorAll('input')].forEach((e, k) => { e.value = values[k] ?? ''; }); return DexterityPage.holds(0, '482-913'); }, values);
  assert.deepEqual([await holds('482913'), await holds('442913'), await holds('4')], [true, false, false]);
});

it('a password reaches only its field, and a text no button, also when the page moves the focus', async () => {
  const { page, look } = await open('<input id="u" aria-label="User"><input id="p" type="password" aria-label="Password"><button id="b">Join</button>');
  await look();
  const type = async (i, secret, focus, text) => {
    await page.evaluate(([i, secret, focus]) => { document.querySelectorAll('input').forEach(e => { e.value = ''; }); DexterityPage.guard(i, secret); document.getElementById(focus).focus(); }, [i, secret, focus]);
    await page.keyboard.type(text);
    return page.evaluate(() => [DexterityPage.guard(-1), u.value, p.value, clicked.length]);
  };
  assert.deepEqual(await type(1, true, 'p', 'hunter2'), [false, '', 'hunter2', 0]);
  assert.deepEqual(await type(1, true, 'u', 'hunter2'), [true, '', '', 0]);
  assert.deepEqual(await type(0, false, 'b', 'a b'), [true, '', '', 0]);
  await page.focus('#u'); await page.keyboard.type('own'); // the person's keys after the run
  assert.equal(await page.evaluate(() => u.value), 'own');
});

it('what the open suggestions of the last field cover is still there for the next text', async () => {
  const { page, look } = await open('<input aria-label="City" aria-controls="list"><ul id="list" role="listbox" style="position:absolute;top:30px;left:0;width:400px;height:200px;background:#fff;margin:0"><li role="option">Paris, France</li></ul><p style="margin-top:60px"><input aria-label="Guests"></p>');
  await page.focus('input');
  assert.ok(named(await look(), 'Guests'));
  await page.evaluate(() => DexterityPage.leave());
  assert.equal(named(await look(), 'Guests'), undefined); // covered by something else
});

it('one entry with a number, a long menu that scrolls and a form without a name do not stop the reader', async () => {
  const rows = Array.from({ length: 40 }, (_, k) => `<li><a href="/${k}">Entry ${k}</a></li>`).join('');
  const { look } = await open(`<nav style="position:fixed;top:0;left:0;width:200px;height:300px;overflow-y:auto"><ul>${rows}</ul></nav><main style="margin-left:220px"><li value="10" style="cursor:pointer">10 rows</li><form>12 roses, 49 € <input type="submit"></form>
    <table><tr><td>Ann</td><td><button name="edit" value="17" title="Edit"></button><button name="delete" value="17" title="Delete"></button></td></tr><tr><td>Bo</td><td><button name="edit" value="18" title="Edit"></button><button name="delete" value="18" title="Delete"></button></td></tr></table></main>`);
  const view = await look();
  assert.equal(view.controls.filter(c => c.name.startsWith('Entry')).length, 40);
  assert.ok(named(view, '10 rows') && named(view, 'Submit'));
  assert.deepEqual(view.controls.filter(c => c.name === 'Delete').map(c => [c.position, c.around]), [[[1, 2], 'Ann'], [[2, 2], 'Bo']]);
});

it('a press outside the box of the run is the person\'s own and goes through', async () => {
  const { page, look } = await open('<button style="position:absolute;left:0;top:0;width:100px;height:40px">Menu</button><button style="position:absolute;left:300px;top:0;width:100px;height:40px">Add</button>');
  await look();
  await page.evaluate(() => DexterityPage.arm(1, false, [300, 0, 100, 40]));
  await page.mouse.click(50, 20); await page.mouse.click(350, 20);
  assert.deepEqual(await page.evaluate(() => [presses, clicked.length]), [[1], 2]);
});

it('what a run has changed on a link or a form goes back at its end, not before Enter', async () => {
  const { page, look } = await open('<a id="a" href="#a" target="_blank">Open</a><form id="f" target="other"><input id="q" aria-label="Query"><button id="s" formtarget="_blank">Send it</button><button id="d" formtarget="_blank">Draft</button></form>'), view = await look();
  const targets = () => page.evaluate(() => { const [a, f, s] = ['a', 'f', 's'].map(id => document.getElementById(id)); return [a.target, f.target, s.getAttribute('formtarget')]; });
  await page.evaluate(() => addEventListener('submit', e => e.preventDefault()));
  for (const [name, id] of [['Open', 'a'], ['Send it', 's'], ['Draft', 'd'], ['Query', 'q']]) { await page.evaluate(i => DexterityPage.arm(i), named(view, name).i); await page.click(`#${id}`); await page.evaluate(() => DexterityPage.arm(-1)); }
  assert.deepEqual(await targets(), ['_self', '_self', null]);
  await page.evaluate(() => DexterityPage.arm(-1, true)); // the end of the run
  assert.deepEqual(await targets(), ['_blank', 'other', '_blank']);
});

it('a question about a window over the page stays while a spinner beside this window changes', async () => {
  const { page, answers } = await asking('<button>Page</button><div id="lid" style="position:fixed;inset:0;background:#fff"></div><div id="spin" style="position:fixed;left:470px;top:320px;width:60px;height:60px;background:#36c"></div>', { ...ASK, options: [{ label: 'Go on' }], cover: true });
  await page.evaluate(() => { const e = document.querySelector('#spin'); e.outerHTML = e.outerHTML; });
  await page.waitForTimeout(700);
  assert.deepEqual(await answers(), []);
  await page.evaluate(() => { document.querySelector('#lid').remove(); document.querySelector('#spin').remove(); });
  await page.waitForFunction(() => answers.length);
  assert.deepEqual(await answers(), ['moved']);
});

it('a list that the page draws around a field that nobody sees is listed and can be pressed', async () => {
  const { page, look } = await open('<label for="city">City</label><div style="position:relative;cursor:pointer;width:200px;height:32px"><input id="city" role="combobox" readonly style="position:absolute;inset:0;width:100%;opacity:0">Rome</div><div style="cursor:pointer">Card <button style="opacity:0">Delete</button></div>');
  const { controls } = await look();
  assert.deepEqual(controls.map(c => `${c.role} ${c.name}`), ['button Rome']);
  await page.evaluate(() => DexterityPage.arm(0));
  await page.click('#city');
  assert.deepEqual(await page.evaluate(() => [presses, clicked]), [[0], ['city']]);
});

it('a box with choices of the browser that nobody sees is no button', async () => {
  const { look } = await open('<div style="position:relative;cursor:pointer;width:200px;height:32px"><select style="position:absolute;inset:0;width:100%;opacity:0"><option>Paris</option><option>Oslo</option></select>Rome</div><div style="cursor:pointer"><input type="radio" name="r" style="position:absolute;left:-9999px">Yes <input type="radio" name="r" style="position:absolute;left:-9999px">No</div><div style="cursor:pointer"><select style="display:none"><option>M</option></select>Choose a size</div>');
  assert.deepEqual((await look()).controls.map(c => `${c.role} ${c.name}`), ['button Choose a size']);
});

it('a field on the edge of a dialog that scrolls is listed', async () => {
  const { page } = await open(`<dialog style="height:300px;overflow:auto">${Array.from({ length: 10 }, (_, k) => `<p style="margin:0;height:60px"><input aria-label="Field ${k}" style="height:30px"></p>`).join('')}</dialog><script>document.querySelector('dialog').showModal()</script>`);
  assert.deepEqual(await page.evaluate(() => Array.from({ length: 60 }, (_, top) => { document.querySelector('dialog').scrollTop = top; return DexterityPage.observe().controls.length; }).filter(n => n !== 10)), []);
});

it('the name of a field does not hold the options of a list in its label', async () => {
  const { look } = await open('<label>Country <select><option>France</option><option>Poland</option></select></label><label for="tel">Phone <select><option>+33</option><option>+48</option></select></label><input id="tel">');
  assert.deepEqual((await look()).controls.map(c => `${c.role} ${c.name}`), ['dropdown Country', 'dropdown Phone', 'textbox Phone']);
});

it('a read-only field with a secret does not show it in its name', async () => {
  const { look } = await open('<label>Card number <input readonly value="4111 1111 1111 1111"></label><input readonly aria-label="Code" autocomplete="one-time-code" value="493817"><label>Date <input readonly value="24 December"></label><form><input type="submit" name="password_reset" value="Reset password"></form>');
  assert.deepEqual((await look()).controls.map(c => c.name), ['Card number', 'Code', 'Date: 24 December', 'Reset password']);
  const { look: bare } = await open('<div>Card number <input readonly value="4111 1111 1111 1111"></div><input readonly name="cardnumber" value="4111 1111 1111 1111">');
  assert.ok(!JSON.stringify((await bare()).controls).includes('4111'));
});

it('words about a password next to a field do not make it a secret one', async () => {
  const { page, look } = await open('<input type="password" aria-label="Password"><div><input id="mail" type="email"> <span>Forgot your password?</span></div>');
  assert.deepEqual((await look()).controls.map(c => c.password), [true, false]);
  const { look: other } = await open('<label>Card number <input value="4111"></label><label>Email for a new password <input type="email" value="a@b.example"></label>');
  assert.deepEqual((await other()).controls.map(c => [c.password, c.value]), [[true, '••••'], [false, 'a@b.example']]);
  const { look: login } = await open('<label>Username <input> <span>Forgot your password?</span></label><label>New password <input></label><label>Password <input> Forgot password?</label><label>Логин <input> Забыли пароль?</label><div role="search"><input aria-label="Search passwords"></div>');
  assert.deepEqual((await login()).controls.map(c => c.password), [false, true, true, false, false]);
  await page.evaluate(() => DexterityPage.guard(0, true));
  await page.focus('#mail'); await page.keyboard.type('hunter2'); // the page moved the focus
  assert.deepEqual(await page.evaluate(() => [DexterityPage.guard(-1), document.querySelector('#mail').value]), [true, '']);
});
});

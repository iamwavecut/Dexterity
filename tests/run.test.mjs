// Runs of the unpacked extension in Chromium: the real worker, debugger, overlay, page reader, session and
// panel, with stand-ins for the two models (tests/fake/engine.js). Needs a browser (tools/chromium.mjs).
// JOBS=n: how many browsers at a time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { chromeForTesting, unpackedId } from '../tools/chromium.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), sleep = ms => new Promise(r => setTimeout(r, ms));
const work = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'dexterity-run-'));
const ext = path.join(work, 'ext');
fs.cpSync(path.join(root, 'extension'), ext, { recursive: true });
fs.cpSync(path.join(root, 'runtime/src'), path.join(ext, 'runtime'), { recursive: true });
fs.cpSync(path.join(root, 'tests/fake/engine.js'), path.join(ext, 'engine.js'));
const id = unpackedId(ext);

const button = (name, at, more = '') => `<button style="position:fixed;${at};width:90px;height:30px" ${more}>${name}</button>`;
const PAGES = {
  '/form': `<textarea autofocus rows=5 cols=60></textarea>${button('One', 'right:20px;top:200px')}${button('Two', 'left:20px;bottom:20px')}${button('Ask', 'left:200px;top:200px', 'onclick="confirm(\'Really?\')"')}
    ${button('Tab', 'left:320px;top:200px', 'onclick="window.open(\'/other\')"')}${button('Slow', 'left:440px;top:200px', 'onclick="location=\'/slow\'"')}${button('Leave', 'left:560px;top:200px', 'onclick="location=\'/other\'"')}`,
  '/other': `${button('Three', 'right:20px;top:20px')}`,
  '/sort': `<select aria-label="Sort by" style="position:fixed;left:20px;top:100px"><option>Name<option>Price</select>${button('One', 'right:20px;top:200px')}`,
};
// Files that look like weights to weights.js. /slow-… sends its second half after the function that hold() gives was called.
const weights = meta => { const head = JSON.stringify({ meta }), size = Buffer.alloc(4); size.writeUInt32LE(head.length); return Buffer.concat([Buffer.from('DXTBNDL1'), size, Buffer.from(head), Buffer.alloc(300000)]); };
const FILES = { '/dexter.bin': weights({}), '/planner.bin': weights({ kind: 'decision' }) };
const gates = new Map(), hold = name => { let go; gates.set(name, new Promise(r => { go = r; })); return go; };
const server = http.createServer(async (req, res) => {
  if (req.url === '/never.js') return;
  if (req.url === '/empty') { res.writeHead(204); res.end(); return; }
  const name = req.url.replace('slow-', ''), file = FILES[name];
  if (file) {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    res.writeHead(from ? 206 : 200, { 'content-type': 'application/octet-stream', 'content-length': file.length - from, 'access-control-allow-origin': '*' });
    if (name !== req.url && !from) { res.write(file.subarray(0, 150000)); await gates.get(req.url); res.end(file.subarray(150000)); } else res.end(file.subarray(from));
    return;
  }
  const slow = req.url === '/slow', body = slow ? button('Three', 'left:20px;top:20px') : PAGES[req.url];
  res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
  const html = `<!doctype html><title>${req.url}</title><body><p id=seen>Clicks:</p><script>hits = []; addEventListener('click', e => { hits.push(e.target.textContent); seen.textContent += ' ' + e.target.textContent; }, true);</script>${body ?? ''}`;
  if (slow) res.write(`${html}${' '.repeat(5000)}<script src="/never.js"></script>`); else res.end(html);
}).listen(0);
const base = `http://localhost:${server.address().port}`;

// A browser of its own for each test: only one run at a time is possible in one.
async function open({ video = true } = {}) {
  const context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(work, 'profile-')), {
    headless: true, viewport: null, executablePath: chromeForTesting(),
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, ...(video ? [`--allowlisted-extension-id=${id}`] : ['--enable-unsafe-extension-debugging']), '--window-size=1000,700', '--silent-debugger-extension-api', '--enable-unsafe-webgpu', ...(process.env.CI ? ['--use-webgpu-adapter=swiftshader'] : [])],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const openPanel = async () => {
    const p = await context.newPage();
    p.on('pageerror', e => errors.push(e.message)); p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await p.goto(`chrome-extension://${id}/panel.html`);
    return p;
  };
  const errors = [];
  let panel = await openPanel();
  const page = await context.newPage();
  await page.goto(`${base}/form`);
  await page.bringToFront();
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url?.startsWith(url)).id, base);
  const t = { context, worker, page, tabId, errors, get panel() { return panel; },
    // the models are here: the panel shows its tabs, and Start takes the tab of the test page
    async ready(files = ['dexter.bin', 'planner.bin']) {
      await panel.evaluate(async ({ files, base }) => {
        const root = await navigator.storage.getDirectory();
        for (const name of files) await (await fetch(`${base}/${name}`)).body.pipeTo(await (await root.getFileHandle(name, { create: true })).createWritable());
      }, { files, base });
      await panel.reload();
      await panel.waitForSelector('#app:not([hidden])');
      await t.aim();
    },
    aim: () => panel.evaluate(id => { chrome.tabs.query = async () => [await chrome.tabs.get(id)]; }, tabId),
    text: id => panel.locator(`#${id}`).innerText(),
    shown: id => panel.locator(`#${id}`).isVisible(),
    async reopen(ms) { await panel.close(); await sleep(ms); panel = await openPanel(); await page.bringToFront(); return panel; },
    send: msg => worker.evaluate(m => { chrome.runtime.sendMessage(m).catch(() => {}); }, msg),
    fake: set => panel.evaluate(async set => {
      await chrome.runtime.sendMessage({ to: 'background', type: 'ensure-offscreen' });
      while (await chrome.runtime.sendMessage({ to: 'fake', set }) !== 'set') await new Promise(r => setTimeout(r, 50));
    }, set),
    start: options => panel.evaluate(o => chrome.runtime.sendMessage(o), { to: 'background', type: 'start', tabId, maxSeconds: 20, ...options }),
    lines: (list, more = {}) => t.start({ instruction: list[0], instructions: list.map(text => ({ text, endRule: 'release' })), ...more }),
    goal: (goal, more = {}) => t.start({ goal, instruction: goal, ...more }),
    stop: () => panel.evaluate(() => { chrome.runtime.sendMessage({ to: 'background', type: 'stop' }); }),
    running: () => worker.evaluate(() => !!dexterity.run),
    // a question takes no answer before the browser has reported it as visible, on a slow machine after seconds
    async answer(key) { while (await worker.evaluate(() => dexterity.run?.asking)) { await page.keyboard.press(key); await sleep(400); } },
    async ended(ms = 15000) { const t0 = performance.now(); while (await t.running()) { if (performance.now() - t0 > ms) throw new Error(`still running after ${ms} ms`); await sleep(25); } return Math.round(performance.now() - t0); },
    async reason() { await t.until(() => events.some(e => e.type === 'ended')); return panel.evaluate(() => events.filter(e => e.type === 'ended').at(-1).reason); },
    until: (f, arg) => panel.waitForFunction(f, arg, { timeout: 10000 }),
    history: () => worker.evaluate(async () => (await chrome.storage.local.get('history')).history ?? []),
    hits: () => page.evaluate(() => hits),
    async resize(width) { const c = await context.newCDPSession(page), { windowId } = await c.send('Browser.getWindowForTarget'); await c.send('Browser.setWindowBounds', { windowId, bounds: { width, height: 700 } }); await c.detach(); },
    close: () => context.close() };
  return t;
}
const run = (name, body, options) => it(name, { timeout: 60000 }, async () => {
  const t = await open(options);
  try { await body(t); } catch (e) { // what the panel heard says why
    const heard = await t.panel.evaluate(() => events.filter(e => e.type !== 'preview').map(({ to, ...e }) => JSON.stringify(e).slice(0, 300))).catch(() => []);
    throw new Error(`${e.message}\n${[...heard, ...t.errors].join('\n')}`, { cause: e });
  } finally { await t.close().catch(() => {}); }
});
after(async () => { server.closeAllConnections(); server.close(); fs.rmSync(work, { recursive: true, force: true }); });

describe('a run of the extension', { concurrency: Number(process.env.JOBS || 4) }, () => {
  run('lines run one after another and go into the history', async t => {
    assert.deepEqual((await t.lines(['Click the "One" button', 'Click the "Two" button', 'Press Tab'])).ok, true);
    await t.ended();
    assert.equal(await t.reason(), 'key pressed');
    assert.deepEqual(await t.hits(), ['One', 'Two']);
    const [entry] = await t.history();
    assert.deepEqual([entry.lines.length, entry.done, entry.url], [3, 3, `${base}/form`]);
  });

  run('Stop ends a run on a page that still loads', async t => {
    await t.goal('press Slow and then press Three');
    await t.page.waitForURL('**/slow', { waitUntil: 'commit' });
    await sleep(300);
    await t.stop();
    assert.ok(await t.ended() < 2500);
    assert.equal(await t.reason(), 'stopped by the user');
    await t.page.mouse.click(60, 35); // the tab is the person's again
    assert.deepEqual(await t.hits(), ['Three']);
  });

  run('a message of the page is announced, and Stop ends the run while it is open', async t => {
    t.page.on('dialog', () => {}); // stays open
    await t.goal('press Ask and then press One');
    await t.until(() => events.some(e => e.type === 'dialog' && e.open));
    await t.stop();
    assert.ok(await t.ended() < 4000);
    assert.equal(await t.reason(), 'stopped by the user');
  });

  run('a click that a message of the page holds back still comes before the run ends', async t => {
    t.page.on('dialog', d => { setTimeout(() => d.accept(), 3000); });
    await t.lines(['Click the "Ask" button', 'Click the "One" button']);
    await t.ended();
    assert.match(await t.reason(), /^clicked/);
    assert.deepEqual(await t.page.evaluate(() => hits), ['Ask', 'One']);
  });

  run('Stop ends a long text at once', async t => {
    await t.page.click('textarea');
    await t.lines([`Type "${'x'.repeat(300)}"`]);
    await t.page.waitForFunction(() => document.querySelector('textarea').value.length > 5);
    await t.stop();
    assert.ok(await t.ended() < 1500);
    const typed = await t.page.evaluate(() => document.querySelector('textarea').value.length);
    await sleep(500);
    assert.equal(await t.page.evaluate(() => document.querySelector('textarea').value.length), typed);
  });

  run('Stop while the models load starts nothing later, and the next run works', async t => {
    await t.fake({ loadMs: 2500 });
    const first = t.goal('press One');
    await t.until(() => chrome.runtime.sendMessage({ to: 'background', type: 'state' }).then(s => s.running));
    await t.stop();
    assert.ok(await t.ended() < 1000);
    assert.equal((await first).error, 'stopped');
    assert.deepEqual(await t.history(), []);
    await t.fake({ loadMs: 0 });
    assert.ok((await t.lines(['Click the "Two" button'])).ok);
    await t.ended();
    assert.deepEqual(await t.hits(), ['Two']);
  });

  run('a goal goes on when the panel closes while the models load', async t => {
    await t.fake({ loadMs: 2000 });
    await t.panel.evaluate(o => { chrome.runtime.sendMessage(o); }, { to: 'background', type: 'start', tabId: t.tabId, goal: 'unsure press One', instruction: '' });
    await sleep(300);
    const panel = await t.reopen(5000);
    assert.deepEqual(await panel.evaluate(async () => { const s = await chrome.runtime.sendMessage({ to: 'background', type: 'state' }); return [s.running, s.goal, s.shown.at(-1).type]; }), [true, 'unsure press One', 'question']);
    assert.equal(await t.worker.evaluate(() => chrome.action.getBadgeText({})), '?');
    await t.answer('1');
    await t.ended();
    assert.deepEqual(await t.hits(), ['One']);
    assert.equal((await t.history())[0].reason, 'goal reached');
    assert.equal(await t.worker.evaluate(() => chrome.action.getBadgeText({})), '✓');
  });

  run('a failed start says why', async t => {
    await t.fake({ error: 'The file of the model is missing.' });
    const answer = await t.lines(['Click the "One" button']);
    assert.deepEqual([answer.ok, answer.error], [false, 'The file of the model is missing.']);
    assert.equal(await t.reason(), 'start failed: The file of the model is missing.');
    assert.equal(await t.running(), false);
  });

  run('Cancel on the debugging bar takes the overlay off and keeps the history', async t => {
    // the tint at the left edge, and the place above the button where the mouse waits
    const look = () => Promise.all([{ x: 0, y: 300, width: 60, height: 200 }, { x: 700, y: 100, width: 280, height: 98 }].map(async clip => (await t.page.screenshot({ clip })).toString('base64')));
    const until = async (ok, what) => { let now; for (const t0 = performance.now(); performance.now() - t0 < 5000; await sleep(100)) { now = await look().catch(() => now); if (now && ok(now)) return; } assert.fail(`${what}: ${now?.map((x, i) => x === before[i])}`); }; // a screenshot can fail while the view changes its size
    const before = await look();
    await t.lines(['Click the "One" button', 'Wait 20 s']);
    await t.page.waitForFunction(() => hits.length === 1);
    await until(now => now.every((x, i) => x !== before[i]), 'the tint and the mouse show');
    await t.worker.evaluate(async tabId => { await chrome.debugger.detach({ tabId }); chrome.debugger.onDetach.dispatch({ tabId }, 'canceled_by_user'); }, t.tabId);
    await t.ended(3000);
    assert.equal(await t.reason(), 'stopped by the user (the debugging bar)');
    assert.deepEqual((await t.history()).map(r => r.done), [1]);
    await until(now => now.every((x, i) => x === before[i]), 'nothing of the overlay is left');
  });

  run('a goal opens the address that it starts with', async t => {
    await t.page.goto('about:blank');
    await t.goal(`Open ${base}/other and press Three`);
    await t.ended();
    assert.equal(await t.reason(), 'goal reached');
    assert.deepEqual(await t.hits(), ['Three']);
    const [entry] = await t.history();
    assert.deepEqual([entry.partial, entry.url, entry.lines], [true, `${base}/other`, ['Click the "Three" button']]);
    await t.goal(`Go to ${base}/form`);
    await t.ended();
    assert.deepEqual([await t.reason(), t.page.url()], ['goal reached', `${base}/form`]);
  });

  run('a goal does not go on when its address does not open', async t => {
    const open = async address => { await t.goal(`Open ${address} and press One`); await t.ended(); return t.reason(); };
    assert.match(await open(`${base}/empty`), /the address did not open/);
    assert.deepEqual(await t.hits(), []);
    assert.match(await open('http://localhost:9/'), /the address did not open/);
  });

  run('a goal ends when its click opens another tab', async t => {
    await t.goal('press Tab and then press One');
    await t.ended();
    assert.match(await t.reason(), /opened a new tab/);
    assert.equal(await t.worker.evaluate(() => chrome.action.getBadgeText({})), '!');
  });

  run('the lines of a goal that chose an option do not repeat it', async t => {
    await t.page.goto(`${base}/sort`);
    await t.goal('choose Price in Sort by and then press One');
    await t.ended();
    assert.deepEqual([await t.reason(), await t.page.evaluate(() => document.querySelector('select').value)], ['goal reached', 'Price']);
    const [entry] = await t.history();
    assert.deepEqual([entry.lines, entry.partial], [['Click the "One" button'], true]);
  });

  for (const video of [true, false]) {
    run(`another size of the view: the clicks follow (${video ? 'tab video' : 'screencast'})`, async t => {
      await t.lines(['Click the "One" button', 'Wait 2 s', 'Click the "One" button', 'Click the "Two" button']);
      await t.page.waitForFunction(() => hits.length === 1);
      await t.resize(1400);
      await t.ended(20000);
      assert.deepEqual([await t.reason(), await t.hits()], ['clicked (button released)', ['One', 'One', 'Two']]);
      await t.goal('unsure press One and then press Two');
      await t.until(() => events.some(e => e.type === 'question'));
      await t.resize(900);
      await sleep(500);
      await t.answer('1');
      await t.ended(20000);
      assert.deepEqual([await t.reason(), (await t.hits()).slice(3)], ['goal reached', ['One', 'Two']]);
      const capture = await t.panel.evaluate(() => events.filter(e => e.type === 'log' && /screencast/.test(e.text)).length);
      assert.equal(capture > 0, !video);
    }, { video });
  }

  run('a size that changes in the middle of a line starts the line again', async t => {
    await t.fake({ hold: true });
    await t.lines(['Click the "One" button'], { motion: 'smooth' });
    await t.until(() => events.some(e => e.type === 'instruction'));
    await t.resize(1400);
    await t.until(() => events.some(e => /^the view is/.test(e.text)));
    await t.fake({ hold: false });
    await t.ended(20000);
    assert.deepEqual([await t.reason(), await t.hits()], ['clicked (button released)', ['One']]);
  });

  run('a click of a goal that the size interrupts stays one line of it', async t => {
    await t.panel.evaluate(() => { globalThis.seen = 0; chrome.runtime.onMessage.addListener(m => { if (m.type === 'instruction') seen++; }); });
    await t.fake({ hold: true });
    await t.goal('press One', { motion: 'smooth' });
    await t.until(() => seen === 1);
    await t.resize(1400);
    await t.until(() => seen === 2);
    await t.fake({ hold: false });
    await t.ended(20000);
    assert.deepEqual([await t.reason(), await t.hits(), await t.panel.evaluate(() => seen)], ['goal reached', ['One'], 2]);
    const [entry] = await t.history();
    assert.deepEqual([entry.lines, entry.partial], [['Click the "One" button'], undefined]);
  });

  for (const noVideo of [false, true]) run(`the frames have the colours of the page${noVideo ? ', also on a GPU that takes no video frame' : ''}`, async t => {
    await t.fake({ draw: true, noVideo });
    await t.page.evaluate(() => { document.documentElement.style.background = 'rgb(60, 120, 180)'; });
    await t.lines(['Click the "One" button']);
    await t.ended(40000);
    assert.deepEqual([await t.reason(), await t.hits()], ['clicked (button released)', ['One']]);
    const color = await t.panel.evaluate(() => events.find(e => e.type === 'step').color);
    assert.ok(color.every((c, k) => Math.abs(c - [60, 120, 180][k]) < 10), String(color));
  });

  run('a click on the icon is enough for the video of the tab', async t => {
    const cdp = await t.context.browser().newBrowserCDPSession(), { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    await cdp.send('Extensions.triggerAction', { id, targetId: targetInfos.find(x => x.url === `${base}/form`).targetId });
    await t.lines(['Click the "One" button']);
    await t.ended();
    assert.deepEqual([await t.reason(), await t.hits()], ['clicked (button released)', ['One']]);
    assert.deepEqual(await t.panel.evaluate(() => events.filter(e => e.type === 'log' && /screencast/.test(e.text))), []);
  }, { video: false });

  run('a tab video that does not start gives way to the screencast', async t => {
    await t.fake({ noTab: true });
    await t.lines(['Click the "One" button', 'Click the "Two" button']);
    await t.ended();
    assert.deepEqual([await t.reason(), await t.hits()], ['clicked (button released)', ['One', 'Two']]);
    assert.ok(await t.panel.evaluate(() => events.some(e => e.type === 'log' && /Timeout starting video source\); using the CDP screencast/.test(e.text))));
  });

  run('a page cannot give orders to the extension', async t => {
    await t.goal('unsure press One');
    await t.until(() => events.some(e => e.type === 'question'));
    const answers = await t.worker.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId }, func: async () => Promise.all(
      [{ to: 'background', type: 'state' }, { to: 'background', type: 'page', op: 'observe', args: [{}] }, { to: 'offscreen', type: 'status' }].map(m => Promise.race([chrome.runtime.sendMessage(m).catch(() => null), new Promise(r => setTimeout(r, 500, null))]))) }))[0].result, t.tabId);
    assert.deepEqual(answers.map(a => a ?? null), [null, null, null]);
    await t.stop();
    await t.ended(3000);
  });
});

describe('the panel', { concurrency: Number(process.env.JOBS || 4) }, () => {
  run('first start: both models come one after the other, also while the panel is closed', async t => {
    const go = hold('/slow-dexter.bin');
    await t.panel.waitForSelector('#ob-gpu[data-state="ok"]');
    assert.match(await t.text('ob-download'), /^Download \(1\.2 GB\)$/);
    await t.panel.click('#ob-what [value=lines]');
    await t.panel.waitForFunction(() => document.getElementById('ob-download').textContent === 'Download (338 MB)');
    // the same way with small files at another address
    await t.panel.evaluate(base => { document.getElementById('ob-url').value = `${base}/slow-dexter.bin`; }, base);
    await t.panel.click('#onboarding summary');
    await t.panel.click('#ob-from-url');
    await t.panel.waitForFunction(() => /^0 MB of 0 MB/.test(document.querySelector('#ob-progress span').textContent));
    await t.panel.evaluate(base => chrome.runtime.sendMessage({ to: 'offscreen', type: 'download', store: 'planner.bin', url: `${base}/planner.bin`, strict: false }), base);
    await t.reopen(500);
    await t.panel.waitForSelector('#ob-progress:not([hidden])');
    assert.deepEqual([await t.shown('onboarding'), await t.shown('ob-progress'), await t.shown('ob-download')], [true, true, false]);
    assert.deepEqual(await t.panel.evaluate(async () => (await chrome.runtime.sendMessage({ to: 'offscreen', type: 'status' })).downloads.map(d => d.state)), ['download', 'wait']);
    go();
    await t.panel.waitForSelector('#app:not([hidden])');
    await t.panel.waitForFunction(() => document.getElementById('engine').textContent === 'Model ready');
    await t.panel.waitForSelector('#goal-box:not([hidden])'); // with a planner, a goal is the first choice
    assert.equal(await t.shown('planner-get'), false);
  });

  run('a download that was cancelled goes on, and its file can be deleted', async t => {
    const go = hold('/slow-planner.bin');
    await t.ready(['dexter.bin']);
    assert.deepEqual([await t.shown('lines-box'), await t.shown('goal-new')], [true, true]);
    await t.panel.click('#goal-new button');
    assert.deepEqual([await t.shown('goal-box'), await t.panel.locator('#start').isDisabled()], [true, true]);
    await t.panel.click('#tab-settings');
    const source = t.panel.locator('.source[data-store="planner.bin"]');
    await source.locator('summary').click();
    await source.locator('[type=url]').fill(`${base}/slow-planner.bin`);
    await source.locator('button').click();
    await t.panel.click('#tab-run');
    await t.panel.waitForSelector('#start-why:not([hidden])');
    // commands work meanwhile
    await t.panel.click('#modes label:has([value=lines])');
    await t.panel.fill('#instruction', 'Click the "One" button');
    await t.panel.click('#start');
    await t.page.waitForFunction(() => hits.length === 1);
    await t.ended();
    await t.panel.click('#modes label:has([value=goal])');
    await t.panel.click('#planner-get .progress button');
    await t.panel.waitForFunction(() => document.querySelector('#planner-get .progress').hidden);
    go();
    await t.panel.click('#tab-settings');
    await source.locator('button').click();
    await t.panel.waitForFunction(() => /T-Decision-1 2B.* on disk/.test(document.getElementById('planner-weights').textContent));
    await t.panel.click('#delete');
    assert.match(await t.text('delete-q'), /^Delete both models \(1\.2 GB\)/);
    await t.panel.click('#delete-confirm .danger');
    await t.panel.waitForSelector('#onboarding:not([hidden])');
    assert.deepEqual(await t.panel.evaluate(async () => Array.fromAsync((await navigator.storage.getDirectory()).keys())), []);
  });

  run('a goal from the box to the history, and back', async t => {
    await t.ready();
    await t.panel.fill('#goal', 'press One and then press Two');
    await t.panel.press('#goal', 'Enter');
    await t.panel.waitForFunction(() => document.getElementById('start').textContent === 'Stop');
    await t.ended();
    await t.panel.waitForFunction(() => document.getElementById('task-state').textContent === 'Goal reached.');
    assert.deepEqual(await t.panel.locator('#plan li').allInnerTexts(), ['Click “One”', 'Click “Two”']);
    assert.deepEqual([await t.shown('run-error'), await t.shown('activity'), await t.text('engine')], [false, true, 'Model ready']);
    assert.match(await t.panel.locator('#log').textContent(), /Click “One” \(90% of \d+ controls, \d+ ms\)/);
    await t.panel.click('#tab-history');
    const card = t.panel.locator('#runs > li');
    assert.deepEqual([await card.locator('.result').innerText(), await card.locator('.run-goal').innerText()], ['reached', 'press One and then press Two']);
    await card.getByText('Use these lines').click();
    assert.deepEqual([await t.shown('lines-box'), await t.panel.inputValue('#instruction')], [true, 'Click the "One" button\nClick the "Two" button']);
    await t.panel.click('#tab-history');
    await card.getByText('Use this goal').click();
    assert.deepEqual([await t.shown('goal-box'), await t.panel.inputValue('#goal')], [true, 'press One and then press Two']);
    await t.panel.click('#tab-settings');
    await t.panel.uncheck('#keepHistory');
    await t.panel.click('#tab-history');
    await t.panel.waitForSelector('#history-off:not([hidden])');
    await t.panel.click('#clear-history'); // what was kept before can go also now
    await t.panel.click('#clear-confirm .danger');
    await t.panel.waitForSelector('#clear-history', { state: 'hidden' });
    assert.deepEqual(await t.history(), []);
    assert.deepEqual(t.errors, []);
  });

  run('a double click on Start starts one run and does not stop it', async t => {
    await t.ready();
    await t.panel.click('#modes label:has([value=lines])');
    await t.panel.fill('#instruction', 'Click the "One" button\nClick the "Two" button');
    const { x, y, height } = await t.panel.locator('#start').boundingBox(), { mouse } = t.panel;
    await mouse.move(x + 20, y + height - 4); // the button moves down a little when the run starts
    for (const clickCount of [1, 2]) { await mouse.down({ clickCount }); await mouse.up({ clickCount }); await sleep(150); }
    await t.until(() => events.some(e => e.type === 'ended'));
    assert.deepEqual([await t.reason(), await t.hits()], ['clicked (button released)', ['One', 'Two']]);
  });

  run('every reason not to start, and every end, is told in words', async t => {
    await t.ready();
    const start = async (id, text, says) => {
      await t.panel.fill(id, text);
      await t.panel.click('#start');
      await t.until(says => { const e = document.getElementById('run-error'); return !e.hidden && e.textContent.startsWith(says); }, says);
      assert.equal(await t.text('start'), 'Start on this tab');
    };
    await start('#goal', '', 'Write what to do first.');
    await start('#goal', 'Sign in as "ana" with "•••"', 'The password was not kept. Type it again in place of •••.');
    await t.panel.click('#modes label:has([value=lines])');
    await start('#instruction', ' ', 'Write at least one command first');
    await t.fake({ loadMs: 60000 }); // no model loads for a page that cannot be used
    await t.page.goto('chrome://version');
    await start('#instruction', 'Click the "One" button', 'Dexterity cannot work on this page. Open a web site first, then start.');
    await t.page.goto(`${base}/form`);
    await t.fake({ loadMs: 0, error: 'The file of the model is missing. Download it in Settings.' });
    await start('#instruction', 'Click the "One" button', 'The file of the model is missing. Download it in Settings.');
    assert.deepEqual([await t.text('start'), await t.text('engine'), await t.shown('task-state')], ['Start on this tab', 'Not loaded', false]);
    // the person's own Stop is no error
    await t.fake({ error: null });
    await t.panel.fill('#instruction', 'Wait 30 s');
    await t.panel.click('#start');
    await t.panel.waitForFunction(() => document.querySelector('#plan .now'));
    await t.panel.click('#start');
    await t.ended();
    await t.panel.waitForFunction(() => document.getElementById('start').textContent === 'Start on this tab');
    assert.equal(await t.shown('run-error'), false);
  });

  run('a panel that opens during a run shows what the page waits for', async t => {
    await t.ready();
    await t.panel.fill('#goal', 'unsure press One and then press Two');
    await t.panel.click('#start');
    await t.panel.waitForSelector('#show-tab:not([hidden])');
    const panel = await t.reopen(300);
    await panel.waitForSelector('#show-tab:not([hidden])');
    assert.deepEqual([await t.text('task-state'), await t.text('start'), await t.shown('goal-box')], ['A question waits for you on the page.', 'Stop', true]);
    await panel.bringToFront();
    await panel.click('#show-tab');
    await t.page.waitForFunction(() => document.visibilityState === 'visible');
    await t.answer('1');
    await t.ended();
    await panel.waitForFunction(() => document.getElementById('task-state').textContent === 'Goal reached.');
    assert.deepEqual(await panel.locator('#plan li').allInnerTexts(), ['Click “One”', 'Click “Two”']);
  });
});

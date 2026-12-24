// Run from the repository root with FIREFOX set to the Firefox executable.
// Pass --model to include a real WebGPU click followed by typing, with the weights of
// --weights FILE or .cache/model/dexter-tcq3-v2.bin. Only the test
// profile uses Marionette, to install the unsigned build and invoke its action.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const model = process.argv.includes('--model');
const weights = process.argv.includes('--weights') ? process.argv[process.argv.indexOf('--weights') + 1] : '.cache/model/dexter-tcq3-v2.bin';
const binary = process.env.FIREFOX || (process.platform === 'darwin' ? '/Applications/Firefox.app/Contents/MacOS/firefox' : 'firefox');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dexterity-ff-'));
const ext = path.join(profile, 'test-addon');
const result = Promise.withResolvers();
const server = http.createServer((req, res) => {
  if (req.method === 'POST') {
    let report = '';
    req.on('data', chunk => { report += chunk; });
    req.on('end', () => { res.end(); result.resolve(report); });
    return;
  }
  if (req.url === '/common.css') {
    res.setHeader('Content-Type', 'text/css');
    res.end(fs.readFileSync('tests/scenes/common.css'));
    return;
  }
  res.setHeader('Content-Type', 'text/html');
  if (!model) {
    res.end(`<!doctype html><meta charset="utf-8">
      <a id="next" href="/next">Next</a><form><input id="email" autofocus><a href="#">Help</a><input type="password"><button>Submit</button></form>
      <div contenteditable id="editor" style="height:30px"></div>
      <div id="box" style="position:fixed;left:40px;top:125px;width:300px;height:125px;overflow:auto">
        <div style="height:1200px">Drag here</div>
      </div>
      <script>
        window.clicks = [];
        const email = document.querySelector('#email');
        email.oninput = () => document.body.dataset.typed = email.value;
        document.querySelector('form').onsubmit = e => { e.preventDefault(); clicks.push('submit'); };
        document.onpointermove = e => { if (e.buttons === 1) document.body.dataset.drag = 'yes'; };
      </script>`);
    return;
  }
  res.end(fs.readFileSync('tests/scenes/login.html', 'utf8') + `<script>
    const email = document.querySelector('[placeholder]');
    email.focus();
    window.clicks = [];
    document.addEventListener('click', e => clicks.push(e.target.placeholder || e.target.textContent));
    document.addEventListener('input', () => document.body.dataset.typed = email.value);
  </script>`);
});

// Append to the temporary copy of panel.js. Use the actual Start and Stop buttons.
async function exercise(url, model) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const results = [], [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const inPage = async func => (await browser.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func }))[0].result;
  async function run(text, interrupt) {
    const n = globalThis.events.length;
    const start = document.querySelector('#start');
    document.querySelector('#instruction').value = text;
    start.click();
    if (interrupt) {
      while (!globalThis.events.slice(n).some(e => ['instruction', 'ended'].includes(e.type))) await wait(25);
      await interrupt(start);
    }
    while (!globalThis.events.slice(n).some(e => e.type === 'ended')) await wait(50);
    const events = globalThis.events.slice(n);
    const { reason, failed } = events.find(e => e.type === 'ended');
    const summary = events.find(e => e.type === 'summary');
    results.push({ reason, steps: summary?.steps, frames: summary?.frames });
    if (failed && !interrupt) throw Error(reason);
  }
  try {
    while (document.querySelector('#app').hidden) await wait(25);
    await wait(500); // let the sidebar finish resizing the page
    await run('Type "abc"\nPress Ctrl+A\nPress Backspace\nType "Привет 😀"\nPress Tab\nPress Tab\nType "testing"');
    await run('Wait 5 s\nType "unexpected"', start => start.click());
    if (model) {
      const file = await (await navigator.storage.getDirectory()).getFileHandle('dexter.bin', { create: true });
      const response = await fetch(browser.runtime.getURL('weights-test.bin'));
      await response.body.pipeTo(await file.createWritable());
      await weightsInfo();
      document.querySelector('#tab-settings').click();
      await run('Click the email address field\nPress Ctrl+A\nType "dexter@example.com"\nWait 5 s');
      const read = id => document.getElementById('perf-' + id).textContent;
      results.push({ gpu: read('gpu'), cpu: read('cpu'), tick: read('tick'), status: read('state'),
        bars: document.querySelectorAll('#perf-bars span').length });
    } else {
      await run('Press Enter\nPress Tab\nPress Tab\nType "Редактор"\nDrag from (75, 150) to (250, 170)\nScroll down 5');
      // another size of the view does not end the run
      await run('Wait 1 s\nPress Tab', () => browser.windows.update(tab.windowId, { height: 800 }));
    }
    await run('Wait 5 s\nType "wrong tab"', () => browser.tabs.create({ url: 'about:blank' }));
    results.push({ page: await inPage(() => [document.body.dataset.typed, document.querySelector('[type=password]').value, clicks,
      document.querySelector('#editor')?.textContent, document.body.dataset.drag, document.querySelector('#box')?.scrollTop, scrollY]) });
    if (!model) { // Enter on a link or in a form ends the last line, though it opens another page
      await browser.tabs.update(tab.id, { active: true });
      await inPage(() => document.querySelector('#next').focus());
      await run('Press Enter');
    }
  } catch (e) { results.push({ error: String(e) }); }
  await fetch(url, { method: 'POST', mode: 'no-cors', body: JSON.stringify(results) });
}

// Marionette frames are length-prefixed UTF-8. Send one request at a time.
async function connect(socket) {
  let buf = Buffer.alloc(0), id = 0;
  const packets = socket[Symbol.asyncIterator]();
  async function read() {
    for (;;) {
      const j = buf.indexOf(58), n = j < 0 ? 0 : Number(buf.subarray(0, j).toString());
      if (j > 0 && buf.length >= j + 1 + n) {
        const packet = JSON.parse(buf.subarray(j + 1, j + 1 + n));
        buf = buf.subarray(j + 1 + n);
        return packet;
      }
      const chunk = await packets.next();
      if (chunk.done) throw Error('Firefox disconnected.');
      buf = Buffer.concat([buf, chunk.value]);
    }
  }
  await read();
  return async (method, params = {}) => {
    const body = JSON.stringify([0, ++id, method, params]);
    socket.write(Buffer.byteLength(body) + ':' + body);
    const [, seq, err, answer] = await read();
    assert.equal(seq, id);
    if (err) throw Error(method + ' ' + err.message);
    return answer;
  };
}

let ff, socket;
try {
  execFileSync(process.execPath, ['tools/build_extension.mjs', ext, '--target', 'firefox']);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json')));
  // Exercise activeTab via the action. Do not grant the test build host permissions.
  manifest.commands = { _execute_action: { suggested_key: { default: 'Alt+Shift+Y' } } };
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest));
  if (model) fs.copyFileSync(weights, path.join(ext, 'weights-test.bin'));
  fs.appendFileSync(path.join(ext, 'panel.js'), '\n(' + exercise.toString() + ')(' + JSON.stringify(url) + ',' + model + ');\n');
  fs.writeFileSync(path.join(profile, 'user.js'), 'user_pref("marionette.port", 0);');
  ff = spawn(binary, ['--width', '1450', '--height', '900', '--no-remote', '--profile', profile, '--marionette', 'about:blank'],
    { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  await once(ff, 'spawn');
  const port = path.join(profile, 'MarionetteActivePort');
  for (let i = 0; i < 150 && !fs.existsSync(port); i++) await pause(100);
  socket = net.createConnection(Number(fs.readFileSync(port, 'utf8')), '127.0.0.1');
  const ask = await connect(socket);
  const exec = async script => (await ask('WebDriver:ExecuteScript', { script, args: [], newSandbox: true })).value;
  const session = await ask('WebDriver:NewSession', { capabilities: { alwaysMatch: {} } });
  console.log('Firefox', session.capabilities.browserVersion);
  await ask('Addon:Install', { path: ext, temporary: true });
  await ask('WebDriver:Navigate', { url });
  await ask('Marionette:SetContext', { value: 'chrome' });
  await exec("document.querySelector('keyset[id*=dexterity] key').doCommand();");
  await ask('Marionette:SetContext', { value: 'content' });
  const report = JSON.parse(await Promise.race([result.promise, pause(55000, null, { ref: false })]));
  console.log(report);
  assert.ok(report, 'No sidebar report within 55 seconds.');
  assert.equal(report[0].reason, 'typed');
  assert.equal(report[0].frames, 0);
  assert.equal(report[1].reason, 'stopped by the user');
  assert.ok(!report.some(r => r.error), report.find(r => r.error)?.error);
  const last = report.findIndex(r => r.page), [email, password, clicks, ...controls] = report[last].page;
  assert.equal(report[last - 1].reason, 'the active tab changed');
  assert.equal(password, 'testing');
  assert.equal(email, model ? 'dexter@example.com' : 'Привет 😀');
  if (model) {
    assert.ok(report[2].steps > 0 && report[2].frames > 0);
    assert.equal(report[3].status, 'Last run');
    assert.match(report[3].gpu, /^[1-9]\d+ MB$/);
    assert.match(report[3].cpu, /^[1-9]\d+ MB$/);
    assert.ok(report[3].bars >= 5 && parseFloat(report[3].tick) > 0);
    assert.deepEqual(clicks, ['you@example.com']);
  } else {
    assert.deepEqual(clicks, ['submit']);
    assert.deepEqual(controls, ['Редактор', 'yes', 200, 0]);
    assert.deepEqual([report[3].reason, report.at(-1).reason], ['key pressed', 'key pressed']);
  }
  console.log('Firefox sidebar passed');
} finally {
  socket?.destroy();
  server.close();
  if (ff?.pid && ff.exitCode === null && ff.signalCode === null) { ff.kill(); await once(ff, 'exit'); }
  fs.rmSync(profile, { recursive: true, force: true });
}

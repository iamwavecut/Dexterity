// The planner outside the extension, for bench.mjs (scenarios) and pages.mjs (live pages): the rules of
// extension/planner.js, the page of extension/page.js, and the model in a page of its own or in MLX.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export { Planner } from '../../extension/planner.js';

// The model behind the planner: { ready, ask(state, questions), close }. `source` is a bundle of
// tools/export_planner.py (*.bin), which runs on the extension's own WebGPU runtime in a page of its
// own, or DIR#STYLE, an original model and its prompt style, which runs in MLX (decision_models.py).
export function startModel(source, python = process.env.PLANNER_PYTHON || 'python3') {
  const model = source.endsWith('.bin') ? webgpuModel(source) : pythonModel(source, python);
  const ask = (state, questions) => {
    if (process.env.PLANNER_LOG) fs.appendFileSync(process.env.PLANNER_LOG, JSON.stringify({ state, questions }) + '\n');
    return model.ask(state, questions);
  };
  return { ready: model.ready.then(() => model.ask('warm-up', { a: { type: 'noul', instructions: 'Is this a warm-up?' } })), ask, close: model.close };
}

function pythonModel(modelDir, python) {
  const [dir, style] = modelDir.split('#');
  if (!style) throw new Error('The model is a bundle (*.bin) or DIR#STYLE');
  const child = spawn(python, [fileURLToPath(new URL('decision_models.py', import.meta.url)), 'serve', dir, style], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => { const { value, done } = await lines.next(); if (done) throw new Error('the planner model stopped'); return JSON.parse(value); };
  const ask = async (state, questions) => {
    child.stdin.write(JSON.stringify({ state, questions }) + '\n');
    const reply = await read();
    if (reply.error) throw new Error(reply.error);
    return reply;
  };
  return { ready: read(), ask, close: () => child.kill() };
}

function webgpuModel(file) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = { '/': [fileURLToPath(new URL('model.html', import.meta.url)), 'text/html'], '/weights.bin': [path.resolve(file), 'application/octet-stream'], '/tokenizer.json': [path.join(root, '.cache/web/tokenizer.json'), 'application/json'] };
  for (const name of fs.readdirSync(path.join(root, 'runtime/src'))) files[`/runtime/src/${name}`] = [path.join(root, 'runtime/src', name), 'text/javascript'];
  const server = http.createServer((req, res) => {
    const [name, type] = files[req.url] ?? [];
    if (!name) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': type, 'content-length': fs.statSync(name).size });
    fs.createReadStream(name).pipe(res);
  });
  const open = (async () => {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const browser = await chromium.launch({ channel: 'chrome', headless: true }), page = await browser.newPage();
    try {
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.waitForFunction(() => window.planner, null, { timeout: 120000 });
      const state = await page.evaluate(() => window.planner.state);
      if (state.error) throw new Error(state.error);
    } catch (e) { await browser.close(); server.close(); throw e; }
    return { browser, page };
  })();
  open.catch(() => {}); // `ready` reports it
  return {
    ready: open,
    ask: async (state, questions) => (await open).page.evaluate(([s, q]) => window.planner.ask(s, q), [state, questions]),
    close: async () => { server.close(); await (await open.catch(() => null))?.browser.close(); },
  };
}

// The list of controls, as the extension makes it.
const PAGE = fs.readFileSync(new URL('../../extension/page.js', import.meta.url), 'utf8');
export async function observe(page, options = {}) {
  await page.evaluate(PAGE);
  return page.evaluate(o => DexterityPage.observe(o), options);
}
// The element of a listed control.
export const controlOf = async (page, i) => (await page.evaluateHandle(i => DexterityPage.element(i), i)).asElement();

// Open a local page in the installed Chrome and print window.__result (or __probe) as JSON.
// Flags pass through to the browser; --headed shows the window; --bundled uses Playwright's own
// Chromium (for Linux containers) instead of the installed Chrome.
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const [,, page_path, timeoutArg, ...flags] = process.argv;
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.onnx': 'application/octet-stream', '.bin': 'application/octet-stream' };
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const file = path.join(root, url);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  const stat = fs.statSync(file);
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Content-Length': stat.size,
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' });
  fs.createReadStream(file).pipe(res);
}).listen(0);
const port = server.address().port;
const headless = !flags.includes('--headed');
const bundled = flags.includes('--bundled');
const browser = await chromium.launch({ ...(bundled ? {} : { channel: 'chrome' }), headless, args: flags.filter(f => f !== '--headed' && f !== '--bundled') });
const page = await browser.newPage();
page.on('console', m => process.stderr.write(`[page] ${m.text()}\n`));
page.on('pageerror', e => process.stderr.write(`[pageerror] ${e}\n`));
await page.goto(`http://localhost:${port}/${page_path}`);
await page.waitForFunction(() => window.__probe || window.__result, null, { timeout: Number(timeoutArg || 60000) });
const result = await page.evaluate(() => window.__probe || window.__result);
console.log(JSON.stringify(result, null, 1));
await browser.close();
server.close();

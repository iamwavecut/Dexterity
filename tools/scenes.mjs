// Render the synthetic UI scenes in tests/scenes at 1280x800 and record the bounding box of each
// task target. Output: OUT_DIR/<scene>.png and OUT_DIR/targets.json.
// Usage: node tools/scenes.mjs [OUT_DIR]
import { chromium } from 'playwright-core';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] || path.join(root, '.cache/scenes'));
await mkdir(out, { recursive: true });
const tasks = JSON.parse(await readFile(path.join(root, 'tests/scenes/tasks.json'), 'utf8'));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
const shot = new Set();
for (const t of tasks) {
  await page.goto(pathToFileURL(path.join(root, `tests/scenes/${t.scene}.html`)).href);
  if (!shot.has(t.scene)) { await page.screenshot({ path: path.join(out, `${t.scene}.png`) }); shot.add(t.scene); }
  const g = t.target;
  const loc = g.role ? page.getByRole(g.role, { name: g.name, exact: true })
    : g.placeholder ? page.getByPlaceholder(g.placeholder)
    : g.label ? page.getByLabel(g.label)
    : g.nth_button ? page.getByRole('button', { name: g.nth_button }).nth(g.index)
    : page.getByText(g.text, { exact: true });
  const box = await loc.first().boundingBox();
  t.box = box && [box.x, box.y, box.width, box.height].map(v => Math.round(v * 10) / 10);
}
await browser.close();
await writeFile(path.join(out, 'targets.json'), JSON.stringify(tasks, null, 1));
console.log(JSON.stringify(tasks.map(t => [t.scene, t.task, t.box])));

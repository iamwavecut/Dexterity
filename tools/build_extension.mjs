// Usage: node tools/build_extension.mjs [OUT_DIR] [--target chrome|firefox]
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values: { target }, positionals } = parseArgs({
  options: { target: { type: 'string', default: 'chrome' } }, allowPositionals: true,
});
if (!['chrome', 'firefox'].includes(target) || positionals.length > 1) {
  throw new Error('Usage: node tools/build_extension.mjs [OUT_DIR] [--target chrome|firefox]');
}
const firefox = target === 'firefox';
const out = resolve(positionals[0] || join(root, firefox ? 'dist/extension-firefox' : 'dist/extension'));
const src = join(root, 'extension');
const tokenizer = join(root, '.cache/web/tokenizer.json');
if (!firefox && !existsSync(tokenizer)) throw new Error(`${tokenizer} is missing: run tools/export_tokenizer.py first`);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const omit = firefox ? ['manifest.firefox.json', 'offscreen.js', 'offscreen.html', 'task.js', 'planner.js', 'risk.js', 'page.js']
  : ['manifest.firefox.json', 'firefox.js', 'firefox-input.js'];
cpSync(src, out, { recursive: true, filter: path => !omit.includes(basename(path)) });
if (firefox) cpSync(join(src, 'manifest.firefox.json'), join(out, 'manifest.json'));
// Goals (the planner) are in the Chromium build only: in Firefox the grant for a page ends when the page
// changes.
cpSync(join(root, 'runtime/src'), join(out, 'runtime'), { recursive: true, filter: path => !firefox || basename(path) !== 'decision.js' });
if (existsSync(tokenizer)) {
  mkdirSync(join(out, 'assets'), { recursive: true });
  const dest = join(out, 'assets/tokenizer.json');
  if (firefox) {
    // AMO validates individual text files up to 5 MB.
    const { merges, ...vocabulary } = JSON.parse(readFileSync(tokenizer, 'utf8'));
    writeFileSync(dest, JSON.stringify(vocabulary));
    writeFileSync(join(out, 'assets/merges.json'), JSON.stringify(merges));
  } else cpSync(tokenizer, dest);
}
for (const name of ['LICENSE', 'NOTICE']) cpSync(join(root, name), join(out, name));
console.log(`built ${out} (${target})`);

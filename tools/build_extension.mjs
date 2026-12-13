// Usage: node tools/build_extension.mjs [OUT_DIR] [--target chrome|firefox]
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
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
if (firefox) {
  // The sidebar preview needs neither the model assets nor Chrome's tab controller.
  cpSync(join(src, 'firefox'), out, { recursive: true });
  for (const file of ['icons', 'panel.html', 'panel.css', 'panel.js', 'data.js', 'fun.js', 'lines.js',
    'mascot.js', 'mouse.js', 'scenarios.js', 'weights.js']) {
    cpSync(join(src, file), join(out, file), { recursive: true });
  }
} else {
  cpSync(src, out, { recursive: true, filter: path => basename(path) !== 'firefox' });
  cpSync(join(root, 'runtime/src'), join(out, 'runtime'), { recursive: true });
  mkdirSync(join(out, 'assets'), { recursive: true });
  cpSync(tokenizer, join(out, 'assets/tokenizer.json'));
}
console.log(`built ${out} (${target})`);

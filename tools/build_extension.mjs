// Assemble the unpacked extension in dist/extension: extension/ sources, runtime/src as runtime/,
// and the tokenizer (tools/export_tokenizer.py) as assets/tokenizer.json.
// Usage: node tools/build_extension.mjs [OUT_DIR] [--target chrome|firefox]
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const targetIdx = argv.indexOf('--target');
const target = targetIdx >= 0 ? argv[targetIdx + 1] : 'chrome';
const positional = argv.filter((a, i) => a !== '--target' && i !== targetIdx + 1);
const out = resolve(positional[0] || join(root, 'dist/extension'));
const tokenizer = join(root, '.cache/web/tokenizer.json');
if (!existsSync(tokenizer)) throw new Error(`${tokenizer} is missing: run tools/export_tokenizer.py first`);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'extension'), out, { recursive: true });
if (target === 'firefox') {
  const mf = join(root, 'extension/manifest.firefox.json');
  if (!existsSync(mf)) throw new Error(`${mf} is missing`);
  cpSync(mf, join(out, 'manifest.json'));
} else {
  // keep the Chrome manifest; drop the firefox-only manifest from the package
  const ff = join(out, 'manifest.firefox.json');
  if (existsSync(ff)) rmSync(ff);
}
cpSync(join(root, 'runtime/src'), join(out, 'runtime'), { recursive: true });
mkdirSync(join(out, 'assets'), { recursive: true });
cpSync(tokenizer, join(out, 'assets/tokenizer.json'));
console.log(`built ${out} (${target})`);

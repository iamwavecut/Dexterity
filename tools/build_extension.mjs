// Assemble the unpacked extension in dist/extension: extension/ sources, runtime/src as runtime/,
// and the tokenizer (tools/export_tokenizer.py) as assets/tokenizer.json.
// Usage: node tools/build_extension.mjs [OUT_DIR]
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] || join(root, 'dist/extension'));
const tokenizer = join(root, '.cache/web/tokenizer.json');
if (!existsSync(tokenizer)) throw new Error(`${tokenizer} is missing: run tools/export_tokenizer.py first`);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'extension'), out, { recursive: true });
cpSync(join(root, 'runtime/src'), join(out, 'runtime'), { recursive: true });
mkdirSync(join(out, 'assets'), { recursive: true });
cpSync(tokenizer, join(out, 'assets/tokenizer.json'));
console.log(`built ${out}`);

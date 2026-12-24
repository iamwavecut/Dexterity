// Compare runtime/src/tokenizer.js with the reference tokenizer on tests/vectors/tokenizer.json.
// Needs .cache/web/tokenizer.json from tools/export_tokenizer.py. Run: node tests/tokenizer.test.mjs
import { readFileSync } from 'node:fs';
import { Tokenizer } from '../runtime/src/tokenizer.js';
import { need } from './files.mjs';

const root = new URL('..', import.meta.url);
const tok = new Tokenizer(JSON.parse(readFileSync(need('.cache/web/tokenizer.json')[0])));
const vectors = JSON.parse(readFileSync(new URL('tests/vectors/tokenizer.json', root)));
let failed = 0;
for (const { text, ids } of vectors) {
  const got = tok.encode(text);
  const same = got.length === ids.length && got.every((v, i) => v === ids[i]);
  if (!same) { failed++; console.log('MISMATCH', JSON.stringify(text), '\n  got ', got.join(','), '\n  want', ids.join(',')); }
}
console.log(`${vectors.length - failed}/${vectors.length} tokenizer vectors match`);
process.exit(failed ? 1 : 0);

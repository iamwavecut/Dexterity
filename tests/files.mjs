// Some tests compare with files that tools/ make in .cache and git does not keep. Without them such a test
// says so and ends.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function need(...files) {
  const paths = files.map(f => (f.startsWith('/') ? f : fileURLToPath(new URL(`../${f}`, import.meta.url))));
  const gone = files.filter((_, i) => !existsSync(paths[i]));
  if (gone.length) { console.log(`skipped: no ${gone.join(', ')}`); process.exit(0); }
  return paths;
}

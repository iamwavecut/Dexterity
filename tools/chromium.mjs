// The browser for everything that runs the unpacked extension: branded Chrome ignores --load-extension,
// so it is Chrome for Testing. CFT=path, or the newest one that `npx playwright install chromium` has
// put into the Playwright cache.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function chromeForTesting() {
  if (process.env.CFT) return process.env.CFT;
  const cache = path.join(os.homedir(), { darwin: 'Library/Caches/ms-playwright', win32: 'AppData/Local/ms-playwright' }[process.platform] ?? '.cache/ms-playwright');
  const app = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', names = [`chrome-mac-arm64/${app}`, `chrome-mac-x64/${app}`, 'chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-win64/chrome.exe', 'chrome-win/chrome.exe'];
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1]) : [];
  const found = dirs.flatMap(d => names.map(f => path.join(cache, d, f))).find(f => fs.existsSync(f));
  if (!found) throw new Error('No Chrome for Testing: run `npx playwright install chromium`, or set CFT');
  return found;
}

// The id that Chromium gives an unpacked extension: a hash of its path, in the characters of the system.
export function unpackedId(dir) {
  const real = fs.realpathSync.native(dir), bytes = process.platform === 'win32' ? Buffer.from(real[0].toUpperCase() + real.slice(1), 'utf16le') : Buffer.from(real);
  return [...crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32)].map(h => String.fromCharCode(97 + parseInt(h, 16))).join('');
}

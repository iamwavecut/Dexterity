// Brand images of Dexterity, drawn by the extension's own mouse.js and mascot.js in Chrome for Testing
// (playwright-core, as bench/extension-test.mjs):
//   extension/icons/  icon-16/32/48/128.png (the face; 128 has the 16 px margin of the Chrome Web Store
//                     icon), blink-16/32.png (eyes shut: the toolbar icon blinks during a run)
//   docs/             favicon.svg, favicon-32.png, apple-touch-icon.png (180, on navy),
//                     img/mascot-facepalm.webp (the 404 page), img/mascot-hello.webp (the feedback block)
//   release/brand/    icon.svg, icon-512/1024.png, lockups (face and name) for light and dark grounds,
//                     mascot poses (transparent PNG)
//   release/cws/      the store icon, the small promo tile (440x280) and the marquee (1400x560)
//   docs/media/       lineup.webm and lineup.webp: five dances in a seamless 8 s loop (with --lineup)
// Usage: node tools/make_brand.mjs [--only icons,site,brand,cws] [--lineup]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { edgeScript } from './mascot_edge.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : ['icons', 'site', 'brand', 'cws'];
const NAVY = '#1a2039', PINK = '#f9a3c0', CREAM = '#f6f1ec';
const TAGLINE = 'Dexter-1 on your GPU: it sees the tab and moves the mouse.';
// the face fills this box (body units); the icons crop to it
const FACE = [-3.35, -3.15, 6.7];

function chromeForTesting() {
  if (process.env.CFT) return process.env.CFT;
  const cache = path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
  for (const dir of fs.readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort((a, b) => b.split('-')[1] - a.split('-')[1])) {
    const mac = path.join(cache, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
    const found = [mac, mac.replace('-arm64', '-x64'), path.join(cache, dir, 'chrome-linux/chrome'), path.join(cache, dir, 'chrome-linux64/chrome'), path.join(cache, dir, 'chrome-win/chrome.exe')].find(f => fs.existsSync(f));
    if (found) return found;
  }
  return undefined;
}

const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const font = fs.readFileSync(path.join(root, 'docs/fonts/hanken-grotesk-latin.woff2')).toString('base64');
const page0 = body => `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: Hanken; src: url(data:font/woff2;base64,${font}) format('woff2'); font-weight: 100 900; }
html, body { margin: 0; background: transparent; } svg { display: block; overflow: visible; }
.word { font: 700 1px Hanken, sans-serif; letter-spacing: -0.015em; }
</style>${body}<script>${read('extension/mouse.js')}</script><script>${read('extension/mascot.js')}</script>
<script>${edgeScript}
const NS = 'http://www.w3.org/2000/svg';
const mk = (tag, a, p) => { const e = document.createElementNS(NS, tag); for (const k in a) e.setAttribute(k, a[k]); p && p.appendChild(e); return e; };
// a mascot at clip time t (ms), after the springs settle; onNavy: with the cream edge (tools/mascot_edge.mjs)
function pose(svg, { clip, t, size, x, y, onNavy = false }) {
  const m = DexterityMascot.createMascot(svg, { size }); m.place(x, y); m.play(clip, 0, true);
  if (onNavy) edge(svg.lastElementChild);
  for (let tt = Math.max(0, t - 2000); tt <= t; tt += 16) m.frame(tt);
  m.frame(t);
  return m;
}
</script>`;

const out = (...p) => { const f = path.resolve(root, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
const browser = await chromium.launch({ executablePath: chromeForTesting(), headless: true });
const made = [];
async function shot(file, { width, height, body, script = '', transparent = true, scale = 1 }) {
  const p = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
  await p.setContent(page0(body) + `<script>${script}</script>`);
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: out(file), omitBackground: transparent, clip: { x: 0, y: 0, width, height } });
  await p.close();
  made.push(file);
}
// the face in a square of px, with `pad` px of margin; closed: eyes shut
const face = (px, pad = 0, closed = false, bg = null) => {
  const u = FACE[2] / (px - 2 * pad), m = pad * u;
  return { width: px, height: px, transparent: !bg,
    body: `<svg id="s" width="${px}" height="${px}" viewBox="${FACE[0] - m} ${FACE[1] - m} ${FACE[2] + 2 * m} ${FACE[2] + 2 * m}" style="${bg ? `background:${bg}` : ''}"></svg>`,
    script: `DexterityMascot.drawFace(document.getElementById('s'), 'pink', { closed: ${closed} });${bg === NAVY ? `edge(document.getElementById('s').lastElementChild);` : ''}` };
};
// the face as a standalone SVG (hidden parts dropped)
async function faceSvg(pad = 0) {
  const p = await browser.newPage();
  await p.setContent(page0(`<svg id="s" xmlns="http://www.w3.org/2000/svg"></svg>`));
  const svg = await p.evaluate(pad => {
    const s = document.getElementById('s'), [x, y, w] = [-3.35, -3.15, 6.7];
    s.setAttribute('viewBox', `${x - pad} ${y - pad} ${w + 2 * pad} ${w + 2 * pad}`);
    DexterityMascot.drawFace(s);
    for (const e of [...s.querySelectorAll('[display="none"]')]) e.remove();
    for (const e of [...s.querySelectorAll('g')]) if (!e.children.length) e.remove();
    return s.outerHTML;
  }, pad);
  await p.close();
  return svg.replace(' id="s"', '') + '\n';
}

if (only.includes('icons')) {
  for (const px of [16, 32, 48]) await shot(`extension/icons/icon-${px}.png`, face(px));
  await shot('extension/icons/icon-128.png', face(128, 16));
  for (const px of [16, 32]) await shot(`extension/icons/blink-${px}.png`, face(px, 0, true));
}
if (only.includes('site')) {
  fs.writeFileSync(out('docs/favicon.svg'), await faceSvg(0.1)); made.push('docs/favicon.svg');
  await shot('docs/favicon-32.png', face(32));
  await shot('docs/apple-touch-icon.png', face(180, 26, false, NAVY));
  // poses on the navy page, with the edge; PNG, then WebP (cwebp):
  // the facepalm for the 404 page, the wave for the feedback block
  for (const [clip, t] of [['facepalm', 1300], ['hello', 520]]) {
    const tmp = path.join(os.tmpdir(), `dexterity-${clip}-${process.pid}.png`);
    await shot(tmp, { width: 420, height: 420, body: `<svg id="s" width="420" height="420"></svg>`,
      script: `pose(document.getElementById('s'), { clip: '${clip}', t: ${t}, size: 26, x: 210, y: 395, onNavy: true });` });
    made.pop();
    const r = spawnSync(process.env.CWEBP || 'cwebp', ['-quiet', '-q', '90', '-alpha_q', '100', tmp, '-o', out(`docs/img/mascot-${clip}.webp`)], { stdio: 'inherit' });
    fs.rmSync(tmp, { force: true });
    if (r.status) throw new Error('cwebp failed');
    made.push(`docs/img/mascot-${clip}.webp`);
  }
}
// the face and the name in one line; ground: the text colour follows it; pink ink is for dark grounds, so the face gets the edge
const lockup = (ink, ground) => ({ width: 1040, height: 260, transparent: !ground,
  body: `<div style="display:flex;align-items:center;gap:36px;height:260px;padding:0 44px;box-sizing:border-box;${ground ? `background:${ground}` : ''}">
    <svg id="s" width="168" height="168" viewBox="${FACE[0]} ${FACE[1]} ${FACE[2]} ${FACE[2]}"></svg>
    <span style="font:700 128px Hanken,sans-serif;letter-spacing:-2px;color:${ink};line-height:1">Dexterity</span></div>`,
  script: `DexterityMascot.drawFace(document.getElementById('s'));${ink === PINK ? `edge(document.getElementById('s').lastElementChild);` : ''}` });
if (only.includes('brand')) {
  fs.writeFileSync(out('release/brand/icon.svg'), await faceSvg(0.1)); made.push('release/brand/icon.svg');
  await shot('release/brand/icon-512.png', face(512, 24));
  await shot('release/brand/icon-1024.png', face(1024, 48));
  await shot('release/brand/lockup-on-light.png', lockup(NAVY));
  await shot('release/brand/lockup-on-dark.png', lockup(PINK));
  await shot('release/brand/lockup-cream.png', lockup(NAVY, CREAM));
  await shot('release/brand/lockup-navy.png', lockup(PINK, NAVY));
  // poses: clip, time (ms) that reads well as a still
  for (const [clip, t] of [['hello', 520], ['wait', 600], ['think', 1200], ['floss', 0], ['dab', 1600], ['facepalm', 1300], ['sleep', 1000], ['chacha', 500]]) {
    await shot(`release/brand/mascot-${clip}.png`, { width: 420, height: 420, body: `<svg id="s" width="420" height="420"></svg>`,
      script: `pose(document.getElementById('s'), { clip: '${clip}', t: ${t}, size: 26, x: 210, y: 395 });` });
  }
}
if (only.includes('cws')) {
  await shot('release/cws/icon-128.png', face(128, 16));
  // the small promo tile: the mascot flossing beside the name
  await shot('release/cws/promo-440x280.png', { width: 440, height: 280, transparent: false,
    body: `<div style="position:relative;width:440px;height:280px;background:${NAVY};overflow:hidden">
      <svg id="s" width="200" height="280" style="position:absolute;left:0;top:0"></svg>
      <div style="position:absolute;left:206px;top:70px;font:700 44px Hanken,sans-serif;letter-spacing:-0.8px;color:${PINK}">Dexterity</div>
      <div style="position:absolute;left:208px;top:128px;width:214px;font:500 17px/1.35 Hanken,sans-serif;color:${CREAM}">${TAGLINE}</div></div>`,
    script: `pose(document.getElementById('s'), { clip: 'floss', t: 0, size: 14.5, x: 104, y: 264, onNavy: true });` });
  // the marquee: five mascots in mid-dance, the name and the line
  const crew = [['chacha', 600], ['floss', 0], ['dab', 1600], ['hype', 400], ['banana', 250]];
  await shot('release/cws/marquee-1400x560.png', { width: 1400, height: 560, transparent: false,
    body: `<div style="position:relative;width:1400px;height:560px;background:${NAVY};overflow:hidden">
      <div style="position:absolute;left:96px;top:150px;font:700 108px Hanken,sans-serif;letter-spacing:-2px;color:${PINK}">Dexterity</div>
      <div style="position:absolute;left:100px;top:290px;width:520px;font:500 30px/1.35 Hanken,sans-serif;color:${CREAM}">${TAGLINE}</div>
      <svg id="s" width="1400" height="560" style="position:absolute;left:0;top:0"></svg></div>`,
    script: `${JSON.stringify(crew)}.forEach(([clip, t], i) => pose(document.getElementById('s'), { clip, t, size: 19, x: 742 + i * 142, y: 520 - (i % 2) * 30, onNavy: true }));` });
}

// The lineup: five dances in one loop of LOOP_MS (each clip's length divides it), drawn frame by frame
// at FPS with a seeded random (the blinks), after one loop to settle the springs; then VP9 and WebP.
if (argv.includes('--lineup')) {
  const LOOP_MS = 8000, FPS = 30, W = 1200, H = 360;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexterity-lineup-'));
  const p = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  await p.setContent(page0(`<svg id="s" width="${W}" height="${H}" style="background:${CREAM}"></svg>`) + `<script>
    let seed = 7; Math.random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const crew = ['chacha', 'floss', 'hype', 'banana', 'takeTheL'];
    const ms = crew.map((clip, i) => { const m = DexterityMascot.createMascot(document.getElementById('s'), { size: 20 }); m.place(${W} / 2 + (i - 2) * 220, ${H} - 22); m.play(clip, 0, true); return m; });
    for (let t = 0; t < ${LOOP_MS}; t += 1000 / ${FPS}) ms.forEach(m => m.frame(t));
    window.at = t => ms.forEach(m => m.frame(${LOOP_MS} + t));
  </script>`);
  const n = LOOP_MS / 1000 * FPS;
  for (let i = 0; i < n; i++) {
    await p.evaluate(t => window.at(t), i * 1000 / FPS);
    await p.screenshot({ path: path.join(dir, `f${String(i).padStart(4, '0')}.png`) });
  }
  await p.close();
  const ffmpeg = process.env.FFMPEG || 'ffmpeg';
  const run = a => { const r = spawnSync(ffmpeg, a, { stdio: 'inherit' }); if (r.status) throw new Error(`ffmpeg failed: ${a.join(' ')}`); };
  run(['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(dir, 'f%04d.png'), '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '34', '-pix_fmt', 'yuv420p', '-row-mt', '1', out('docs/media/lineup.webm')]);
  run(['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(dir, 'f%04d.png'), '-vf', 'scale=900:-1:flags=lanczos', '-c:v', 'libwebp_anim', '-lossless', '0', '-q:v', '70', '-loop', '0', out('docs/media/lineup.webp')]);
  fs.rmSync(dir, { recursive: true, force: true });
  made.push('docs/media/lineup.webm', 'docs/media/lineup.webp');
}
await browser.close();
for (const f of made) console.log(`${f}  ${fs.statSync(path.join(root, f)).size} B`);

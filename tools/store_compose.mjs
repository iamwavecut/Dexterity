// The Chrome Web Store screenshots (release/cws/screenshot-N-name.png, 1280x800), composed from the
// material of tools/store_shots.mjs: a headline, the tab and the side panel in a browser frame, the
// route that the mouse took in the run (from the view's centre through its waypoints) with numbered
// clicks, and notes that point at parts of the page and the panel. The mice and the mascots are drawn
// by the extension's own mouse.js and mascot.js.
// Usage: node tools/store_compose.mjs SHOTS_DIR [--only hero,local,lines,apps,character]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { edgeScript } from './mascot_edge.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const SHOTS = path.resolve(argv[0]);
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1].split(',') : null;
const W = 1280, H = 800;
const NAVY = '#1a2039', PINK = '#f9a3c0', CREAM = '#f6f1ec', DEEP = '#11152a';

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
const data = name => JSON.parse(fs.readFileSync(path.join(SHOTS, name, 'data.json'), 'utf8'));
const img = (name, file) => `file://${path.join(SHOTS, name, file)}`;
const font = `file://${path.join(root, 'docs/fonts/hanken-grotesk-latin.woff2')}`;
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

// ---------- geometry from a run ----------
// the route up to `until` (epoch ms): the view's centre, then the waypoints (repeats dropped)
function route(d, until) {
  const pts = [[d.view[0] / 2, d.view[1] / 2]];
  for (const e of d.events.filter(e => e.type === 'route')) for (const p of e.points) {
    if (p.at > until) continue;
    const last = pts.at(-1);
    if (Math.hypot(p.x - last[0], p.y - last[1]) > 1.5) pts.push([p.x, p.y]);
  }
  return pts;
}
// the clicks up to `until`, one per press (a click on a label also clicks its input: one event)
function clicks(d, until) {
  const out = [];
  for (const [x, y, t] of d.clicks || []) {
    if (t > until) continue;
    const last = out.at(-1);
    if (last && Math.hypot(x - last[0], y - last[1]) < 6 && t - last[2] < 400) continue;
    out.push([x, y, t]);
  }
  return out;
}

// ---------- page parts ----------
const base = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: Hanken; src: url(${font}) format('woff2'); font-weight: 100 900; }
* { box-sizing: border-box; } html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; font-family: Hanken, system-ui, sans-serif; }
.stage { position: relative; width: ${W}px; height: ${H}px; overflow: hidden; }
h1 { margin: 0; font-weight: 800; letter-spacing: -0.02em; line-height: 1.02; }
.sub { font-weight: 500; line-height: 1.35; }
.win { position: absolute; border-radius: 14px; overflow: hidden; box-shadow: 0 28px 70px rgba(5, 8, 20, .45), 0 0 0 1px rgba(255,255,255,.06); background: #fff; }
.bar { height: 38px; background: #dfe1e6; display: flex; align-items: center; gap: 10px; padding: 0 12px; }
.dots { display: flex; gap: 7px; } .dots i { width: 11px; height: 11px; border-radius: 50%; background: #ff5f57; } .dots i:nth-child(2) { background: #febc2e; } .dots i:nth-child(3) { background: #28c840; }
.url { flex: 1; height: 24px; border-radius: 12px; background: #fff; color: #5f6368; font: 500 12.5px Hanken, sans-serif; display: flex; align-items: center; padding: 0 12px; white-space: nowrap; overflow: hidden; }
.url b { color: #202124; font-weight: 600; }
.tool { width: 26px; height: 26px; border-radius: 7px; background: #c9ccd6; display: grid; place-items: center; }
.tool img { width: 18px; height: 18px; }
.content { position: relative; display: flex; }
.content > img { display: block; }
.content .sep { width: 1px; background: #c9ccd6; }
svg.over { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
.note { position: absolute; font: 600 15px/1.25 Hanken, sans-serif; padding: 8px 12px; border-radius: 10px; white-space: nowrap; box-shadow: 0 8px 22px rgba(5,8,20,.25); }
.note.light { background: ${CREAM}; color: ${NAVY}; } .note.dark { background: ${NAVY}; color: ${CREAM}; } .note.pink { background: ${PINK}; color: ${NAVY}; }
.note small { display: block; font-weight: 500; font-size: 13px; opacity: .8; }
.tag { display: inline-block; font: 700 11px Hanken, sans-serif; letter-spacing: .06em; text-transform: uppercase; padding: 3px 8px; border-radius: 6px; margin-right: 8px; vertical-align: 2px; }
</style><div class="stage" id="stage"></div>
<script>${read('extension/mouse.js')}</script><script>${read('extension/mascot.js')}</script>
<script>${edgeScript}
const NS = 'http://www.w3.org/2000/svg';
const NAVY = '${NAVY}', PINK = '${PINK}', CREAM = '${CREAM}';
const stage = document.getElementById('stage');
const mk = (tag, a, p) => { const e = document.createElementNS(NS, tag); for (const k in a) e.setAttribute(k, a[k]); p && p.appendChild(e); return e; };
const html = (s, p = stage) => { const t = document.createElement('template'); t.innerHTML = s.trim(); const e = t.content.firstElementChild; p.appendChild(e); return e; };
// a smooth path through the points (Catmull-Rom as cubic Beziers)
function smooth(pts) {
  if (pts.length < 2) return '';
  let d = 'M' + pts[0].join(' ');
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6], c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += 'C' + [...c1, ...c2, ...p2].map(v => v.toFixed(1)).join(' ');
  }
  return d;
}
// the browser frame with the page and the panel; returns the transform of page and panel px
function windowAt({ x, y, w, page, panel, view, panelW, url, icon }) {
  const k = w / (view[0] + 1 + panelW), h = Math.round(view[1] * k);
  const win = html('<div class="win"></div>');
  Object.assign(win.style, { left: x + 'px', top: y + 'px', width: w + 'px' });
  const u = new URL(url);
  html('<div class="bar"><span class="dots"><i></i><i></i><i></i></span><span class="url"><b>' + u.host + '</b>' + (u.pathname + u.search).slice(0, 70) + '</span><span class="tool"><img src="' + icon + '"></span></div>', win);
  const c = html('<div class="content"></div>', win);
  html('<img src="' + page + '" style="width:' + view[0] * k + 'px;height:' + h + 'px">', c);
  html('<div class="sep"></div>', c);
  html('<img src="' + panel + '" style="width:' + (w - view[0] * k - 1) + 'px;height:' + h + 'px">', c);
  const ox = x, oy = y + 38;
  return { k, page: ([px, py]) => [ox + px * k, oy + py * k], panel: ([px, py]) => [ox + (view[0] + 1) * k + px * k, oy + py * k], h: h + 38 };
}
const svg = mk('svg', { class: 'over', width: ${W}, height: ${H} });
// the route and the numbered clicks, in stage px
// on a dark page: a pink line with light dots; on a light one: a navy line with pink dots
function drawRoute(pts, clicks, dark = false) {
  const d = smooth(pts);
  mk('path', { d, fill: 'none', stroke: dark ? PINK : NAVY, 'stroke-width': dark ? 3.6 : 4.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, svg);
  mk('path', { d, fill: 'none', stroke: dark ? CREAM : PINK, 'stroke-width': dark ? 1.8 : 2.6, 'stroke-dasharray': '0.1 7', 'stroke-linecap': 'round' }, svg);
  const [sx, sy] = pts[0];
  mk('circle', { cx: sx, cy: sy, r: 6, fill: CREAM, stroke: NAVY, 'stroke-width': 2.5 }, svg);
  clicks.forEach(([x, y], i) => {
    mk('circle', { cx: x, cy: y, r: 9, fill: 'none', stroke: PINK, 'stroke-width': 2.5 }, svg);
    mk('circle', { cx: x, cy: y, r: 3, fill: PINK }, svg);
    const bx = x + 17, by = y + 21;
    mk('circle', { cx: bx, cy: by, r: 12.5, fill: NAVY, stroke: PINK, 'stroke-width': 2.5 }, svg);
    const t = mk('text', { x: bx, y: by + 4.8, 'text-anchor': 'middle', fill: '#fff', 'font-family': 'Hanken', 'font-weight': 800, 'font-size': 14 }, svg);
    t.textContent = String(i + 1);
  });
}
// a note at x y (its top left corner), with a line to the point to
function note(text, x, y, to, cls = 'light') {
  const e = html('<div class="note ' + cls + '">' + text + '</div>');
  Object.assign(e.style, { left: x + 'px', top: y + 'px' });
  if (to) {
    const r = e.getBoundingClientRect();
    const from = [Math.min(Math.max(to[0], r.left + 14), r.right - 14), Math.min(Math.max(to[1], r.top), r.bottom)];
    mk('path', { d: 'M' + from.join(' ') + 'L' + to.join(' '), stroke: cls === 'dark' ? NAVY : CREAM, 'stroke-width': 2, fill: 'none', 'stroke-dasharray': '4 4' }, svg);
    mk('circle', { cx: to[0], cy: to[1], r: 4.5, fill: cls === 'dark' ? NAVY : CREAM, stroke: cls === 'dark' ? CREAM : NAVY, 'stroke-width': 1.5 }, svg);
  }
  return e;
}
// onNavy: with the cream edge (tools/mascot_edge.mjs), as the navy outline vanishes on navy
const pose = (s, { clip, t, size, x, y, theme = 'pink', onNavy = false }) => {
  const m = DexterityMascot.createMascot(s, { size, theme }); m.place(x, y); m.play(clip, 0, true);
  if (onNavy) edge(s.lastElementChild);
  for (let tt = Math.max(0, t - 2000); tt <= t; tt += 16) m.frame(tt);
  m.frame(t); return m;
};
</script>`;

const icon = `file://${path.join(root, 'extension/icons/icon-32.png')}`;
const box = (d, moment, sel) => { const b = d.moments.find(m => m.name === moment)?.boxes?.[sel]; return b ? [b[0] + b[2] / 2, b[1] + b[3] / 2, b] : null; };

const SHOTS_DEF = {
  // 1. the idea, on Wikipedia: two lines, two clicks, the dance at the end
  hero() {
    const d = data('wiki'), m = d.moments.find(x => x.name === 'end');
    const pts = route(d, m.at), cl = clicks(d, m.at);
    return `stage.style.background = NAVY;
      html('<h1 style="position:absolute;left:60px;top:42px;font-size:58px;color:${PINK}">Write what to click. It clicks.</h1>');
      html('<div class="sub" style="position:absolute;left:62px;top:116px;width:900px;font-size:22px;color:${CREAM}">Dexter-1 runs on your GPU, looks at the tab and moves the mouse for you.</div>');
      const g = windowAt({ x: 110, y: 172, w: 1060, page: '${img('wiki', 'page-end.png')}', panel: '${img('wiki', 'panel-end.png')}', view: ${JSON.stringify(d.view)}, panelW: ${d.panel[0]}, url: ${JSON.stringify(d.url)}, icon: '${icon}' });
      stage.appendChild(svg);
      drawRoute(${JSON.stringify(pts)}.map(g.page), ${JSON.stringify(cl)}.map(g.page), true);
      const c = ${JSON.stringify(cl)}.map(g.page);
      note('<span class="tag" style="background:${PINK};color:${NAVY}">1</span>Click “Dark” under “Color”', 110, 712, [c[0][0] - 10, c[0][1] + 6], 'light');
      note('<span class="tag" style="background:${PINK};color:${NAVY}">2</span>Click “Large” under “Text”', 420, 712, [c[1][0] - 10, c[1][1] + 6], 'light');
      note('Done: the mouse dances', 735, 712, [c[1][0] + 2, c[1][1] - 30], 'light');
      ${box(d, 'end', '#instruction') ? `const ib = g.panel(${JSON.stringify(box(d, 'end', '#instruction').slice(0, 2))});
      note('One action per line', 1000, 712, [ib[0] + 30, ib[1] + 6], 'pink');` : ''}`;
  },
  // 2. local: the first run downloads the model, the checks
  local() {
    const d = data('onboarding'), m = d.moments[0];
    const gpu = box(d, m.name, '#ob-gpu'), disk = box(d, m.name, '#ob-disk'), prog = box(d, m.name, '#ob-progress');
    const s = 0.98, px = 820, py = 24;
    const at = b => [px + (b[2][0] + 6) * s, py + (b[2][1] + b[2][3] / 2) * s];
    return `stage.style.background = CREAM;
      html('<h1 style="position:absolute;left:64px;top:70px;width:680px;font-size:64px;color:${NAVY}">No cloud.<br>No account.<br>No API key.</h1>');
      html('<div class="sub" style="position:absolute;left:66px;top:300px;width:600px;font-size:22px;color:${NAVY}">The model downloads once, 338 MB, and runs on your GPU through WebGPU. The frames of the tab stay on this computer.</div>');
      const p = html('<img src="${img('onboarding', 'panel-download.png')}" style="position:absolute;left:${px}px;top:${py}px;width:${360 * s}px;height:${800 * s}px;border-radius:16px;box-shadow:0 30px 70px rgba(26,32,57,.28),0 0 0 1px rgba(26,32,57,.08)">');
      stage.appendChild(svg);
      note('Checks WebGPU first<small>an f16 GPU needs about 1.4 GB of its memory</small>', 340, 470, ${JSON.stringify(at(gpu))}, 'dark');
      note('Kept in the extension’s storage<small>delete it in Settings any time</small>', 340, 560, ${JSON.stringify(at(disk))}, 'dark');
      note('Resumes where it stopped<small>and checks the SHA-256</small>', 340, 650, ${JSON.stringify(at(prog))}, 'dark');
      const s = mk('svg', { width: 300, height: 330 }, stage); s.style.cssText = 'position:absolute;left:40px;top:430px;overflow:visible';
      pose(s, { clip: 'floss', t: 1000, size: 18.5, x: 120, y: 330 });`;
  },
  // 3. the lines the extension runs itself, on the shop: Type, Wait, Dance
  lines() {
    const d = data('shop'), m = d.moments.find(x => x.name === 'pose');
    const pts = route(d, m.at), cl = clicks(d, m.at), plan = box(d, 'pose', '#plan');
    return `stage.style.background = PINK;
      html('<h1 style="position:absolute;left:60px;top:42px;font-size:58px;color:${NAVY}">Type, press, wait. Then dance.</h1>');
      html('<div class="sub" style="position:absolute;left:62px;top:116px;width:1000px;font-size:22px;color:${NAVY}">The model handles the clicks. Type, Press, Scroll, Wait and Dance lines run without it.</div>');
      const g = windowAt({ x: 110, y: 172, w: 1060, page: '${img('shop', 'page-pose.png')}', panel: '${img('shop', 'panel-pose.png')}', view: ${JSON.stringify(d.view)}, panelW: ${d.panel[0]}, url: 'https://trailhead.example/shop', icon: '${icon}' });
      stage.appendChild(svg);
      const c = ${JSON.stringify(cl)}.map(g.page);
      drawRoute(${JSON.stringify(pts)}.map(g.page), c);
      note('<span class="tag" style="background:${PINK};color:${NAVY}">1</span>Click the search field', 110, 712, [c[0][0] - 8, c[0][1] + 8], 'dark');
      note('<span class="tag" style="background:${CREAM};color:${NAVY}">Type</span>“trail socks”', c[0][0] + 160, c[0][1] + 40, [c[0][0] + 120, c[0][1] + 2], 'dark');
      note('<span class="tag" style="background:${PINK};color:${NAVY}">2</span>Add the wool socks', 395, 712, [c[1][0] + 30, c[1][1] + 8], 'dark');
      note('<span class="tag" style="background:${CREAM};color:${NAVY}">Wait 2 s</span>it stands by', c[1][0] + 130, c[1][1] - 150, [c[1][0] + 18, c[1][1] - 40], 'dark');
      ${plan ? `const pb = g.panel(${JSON.stringify(plan.slice(0, 2))}); note('The panel marks each line', 900, 712, [pb[0] - 30, pb[1]], 'dark');` : ''}`;
  },
  // 4. a real web app: the transfer list of ComponentBench, five lines, five clicks
  apps() {
    const d = data('transfer'), m = d.moments.find(x => x.name === 'end');
    const pts = route(d, m.at), cl = clicks(d, m.at);
    return `stage.style.background = '${DEEP}';
      html('<h1 style="position:absolute;left:60px;top:42px;font-size:58px;color:${CREAM}">Works in real web apps</h1>');
      html('<div class="sub" style="position:absolute;left:62px;top:116px;width:1000px;font-size:22px;color:${PINK}">Dialogs, checkboxes, transfer lists: five lines, five clicks, the columns move.</div>');
      const g = windowAt({ x: 110, y: 172, w: 1060, page: '${img('transfer', 'page-end.png')}', panel: '${img('transfer', 'panel-end.png')}', view: ${JSON.stringify(d.view)}, panelW: ${d.panel[0]}, url: ${JSON.stringify(d.url)}, icon: '${icon}' });
      stage.appendChild(svg);
      drawRoute(${JSON.stringify(pts)}.map(g.page), ${JSON.stringify(cl)}.map(g.page));
      const c = ${JSON.stringify(cl)}.map(g.page);
      note('<span class="tag" style="background:${PINK};color:${NAVY}">2 3</span>“Profit margin” goes right', 110, 712, [c[2][0] - 6, c[2][1] + 10], 'light');
      note('<span class="tag" style="background:${PINK};color:${NAVY}">4 5</span>“Notes” goes left', 470, 712, [c[4][0] + 4, c[4][1] + 12], 'light');
      note('A ComponentBench task<small>from the Dexter-1 release</small>', 150, 300, null, 'pink');`;
  },
  // 5. the mouse: colours, sizes, and the mascot
  character() {
    const d = data('settings'), m = d.moments[0];
    const themes = box(d, m.name, '#themes'), size = box(d, m.name, '#size-field');
    const s = 0.98, px = 860, py = 24;
    const at = b => [px + (b[2][0] + 4) * s, py + (b[2][1] + b[2][3] / 2) * s];
    return `stage.style.background = NAVY;
      html('<h1 style="position:absolute;left:60px;top:54px;width:760px;font-size:60px;color:${PINK}">A mouse with character</h1>');
      html('<div class="sub" style="position:absolute;left:62px;top:136px;width:720px;font-size:22px;color:${CREAM}">Five colours and sizes from 1× to 4×. It glides, blinks and looks around; when the job is done it dances.</div>');
      html('<img src="${img('settings', 'panel-settings.png')}" style="position:absolute;left:${px}px;top:${py}px;width:${360 * s}px;height:${800 * s}px;border-radius:16px;box-shadow:0 30px 70px rgba(0,0,0,.45)">');
      stage.appendChild(svg);
      // five mice, each a short glide
      const row = mk('svg', { width: 760, height: 150 }, stage); row.style.cssText = 'position:absolute;left:40px;top:220px;overflow:visible';
      ['pink', 'blue', 'green', 'lilac', 'yellow'].forEach((theme, i) => {
        const g = edge(mk('g', {}, row), 2.6); const ms = DexterityMouse.createMouse(g, { theme, size: 7 });
        const x0 = 20 + i * 152, t = 1000; ms.place(x0, 135); ms.frame(t);
        ms.path([{ x: x0 + 60, y: 70, at: t + 300 }, { x: x0 + 110, y: 54, at: t + 600, stop: true }], t, false);
        for (let tt = t; tt <= t + 520; tt += 8) ms.frame(tt);
      });
      // the mascot's moves
      const crew = mk('svg', { width: 780, height: 330 }, stage); crew.style.cssText = 'position:absolute;left:30px;top:420px;overflow:visible';
      [['hello', 520, 'Hello'], ['think', 1200, 'Thinking'], ['floss', 0, 'Floss'], ['dab', 1600, 'Dab'], ['facepalm', 1300, 'Facepalm']].forEach(([clip, t, label], i) => {
        pose(crew, { clip, t, size: 14, x: 80 + i * 152, y: 290, onNavy: true });
        const tx = mk('text', { x: 80 + i * 152, y: 326, 'text-anchor': 'middle', fill: CREAM, 'font-family': 'Hanken', 'font-weight': 600, 'font-size': 17 }, crew); tx.textContent = label;
      });
      note('Five colours', 640, 380, ${JSON.stringify(at(themes))}, 'pink');
      note('Sizes 1× to 4×', 640, 440, ${JSON.stringify(at(size))}, 'pink');`;
  },
};

const order = ['hero', 'lines', 'apps', 'local', 'character'];
const browser = await chromium.launch({ executablePath: chromeForTesting(), headless: true, args: ['--allow-file-access-from-files'] });
const out = path.join(root, 'release/cws');
fs.mkdirSync(out, { recursive: true });
for (const [i, name] of order.entries()) {
  if (only && !only.includes(name)) continue;
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const file = path.join(SHOTS, `compose-${name}.html`);
  fs.writeFileSync(file, base + `<script>${SHOTS_DEF[name]()}</script>`);
  page.on('pageerror', e => console.error(`${name}: ${e.message}`));
  await page.goto(`file://${file}`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  const target = path.join(out, `screenshot-${i + 1}-${name}.png`);
  await page.screenshot({ path: target });
  await page.close();
  console.log(path.relative(root, target));
}
await browser.close();

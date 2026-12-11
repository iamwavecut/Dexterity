// The one-minute promo video: a how-to in four steps, then real runs with the camera on the mouse,
// cut to the bars of the soundtrack (tools/promo-funk.music.js, 115 bpm: a bar is 2.087 s).
// Footage: the screencasts of tools/store_shots.mjs --record (the page and the panel of each run, with
// the run's events and the route of the mouse). Each frame is an HTML stage drawn in Chrome for
// Testing (the mice and mascots by the extension's mouse.js and mascot.js), piped to ffmpeg.
// Usage: node tools/promo_video.mjs SHOTS_DIR MUSIC.wav OUT_BASENAME [--fps 30] [--from S --to S]
//   writes OUT_BASENAME.mp4 (H.264, AAC) and OUT_BASENAME.webm (VP9, Opus)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { edgeScript } from './mascot_edge.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const [SHOTS, MUSIC, OUT] = argv.map(a => path.resolve(a));
const opt = (name, def) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : def);
const FPS = Number(opt('fps', 30)), W = 1920, H = 1080;
const BAR = 4 * 60 / 115, LENGTH = 59.8;
const FFMPEG = process.env.FFMPEG || path.join(root, 'tools/.venv/lib/python3.13/site-packages/imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-v9.0');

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

// ---------- footage ----------
const load = name => {
  const d = JSON.parse(fs.readFileSync(path.join(SHOTS, name, 'data.json'), 'utf8'));
  const frames = kind => {
    const f = path.join(SHOTS, name, kind, 'times.json');
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).map(x => [x.t * 1000, `file://${path.join(SHOTS, name, kind, x.file)}`]) : [];
  };
  const route = [[d.t0 ?? 0, d.view[0] / 2, d.view[1] / 2]];
  for (const e of (d.events || []).filter(e => e.type === 'route')) for (const p of e.points) route.push([p.at, p.x, p.y]);
  route.sort((a, b) => a[0] - b[0]);
  // the mouse's moves: [start, end] of each route
  const moves = (d.events || []).filter(e => e.type === 'route' && e.points.length).map(e => [e.points[0].at, e.points.at(-1).at]);
  const lines = (d.events || []).filter(e => e.type === 'instruction').map(e => ({ at: e.at, index: e.index, text: e.text }));
  const ended = (d.events || []).find(e => e.type === 'ended');
  const page = frames('page'), panelFrames = frames('panel');
  // what plays at the glide's speed, not the idle one: the moves, the dances of Dance lines (to the next
  // line) and the dance or facepalm at the end of a run; a Wait line's pose plays at the idle speed
  const last = (page.at(-1) ?? panelFrames.at(-1) ?? [0])[0];
  const poses = lines.map((l, i) => (/^Dance\b/.test(l.text) ? [l.at, lines[i + 1]?.at ?? last] : null)).filter(Boolean);
  const active = [...moves, ...poses, [last - 2600, last]];
  return { name, view: d.view, panel: d.panel, url: d.url, t0: d.t0, page, panelFrames, route, lines, endAt: ended ? null : null, clicks: (d.clicks || []).filter((c, i, all) => i === 0 || c[2] - all[i - 1][2] > 50), moments: d.moments, moves, active };
};
const shop = load('shop'), wiki = load('wiki'), transfer = load('transfer'), onboarding = load('onboarding');
// the end of a run: its last line's start plus the frames after it (the dance at the end)
const lastFrame = f => f.page.at(-1)?.[0] ?? f.panelFrames.at(-1)?.[0];

// a segment of footage: video time [v0, v1) shows footage time f0 + (t - v0 - hold) * speed; the first
// `hold` seconds show the frame at f0
const B = n => n * BAR;
function seg(src, v0, v1, f0, f1) { return { src: src.name, v0, v1, f0, hold: 0, speed: (f1 - f0) / ((v1 - v0) * 1000) }; }
// The camera zooms in right after a demo cut (start, length in s), and the mouse starts to move only
// SETTLE s after it is close: if the footage moves sooner, its first frame holds for the difference.
const ZOOM_IN = [0.05, 0.6], SETTLE = 0.25;
// The speed of the footage follows what happens. Slow motion on the clicks, so the whiskers can be seen
// flying apart: from SLOW_PRE ms before a click to SLOW_POST ms after it the footage plays at SLOW, with
// cosine ramps of SLOW_RAMP ms. While the mouse glides it plays at the segment's speed (at most
// MAX_SPEED: a segment with many clicks slows only some of them); while it rests and the model thinks,
// IDLE times faster.
const SLOW = 0.5, SLOW_PRE = 120, SLOW_POST = 420, SLOW_RAMP = 160, MAX_SPEED = 1.8, IDLE = 1.8;
function timeMap(f0, f1, videoMs, clicks, moves) {
  const STEP = 4, F = [];
  for (let f = f0; f < f1; f += STEP) F.push(f);
  F.push(f1);
  const raw = F.map(f => (moves.some(([a, b]) => f > a - 100 && f < b + 100) ? 1 : IDLE));
  const R = 40; // a 160 ms moving average: no jumps in speed
  const base = raw.map((_, i) => { let sum = 0, n = 0; for (let j = Math.max(0, i - R); j <= Math.min(raw.length - 1, i + R); j++) { sum += raw[j]; n++; } return sum / n; });
  const slowness = F.map(f => Math.max(0, ...clicks.map(c => {
    const a = c - SLOW_PRE, b = c + SLOW_POST;
    if (f < a - SLOW_RAMP || f > b + SLOW_RAMP) return 0;
    if (f < a) return 0.5 - 0.5 * Math.cos(Math.PI * (f - a + SLOW_RAMP) / SLOW_RAMP);
    if (f > b) return 0.5 + 0.5 * Math.cos(Math.PI * (f - b) / SLOW_RAMP);
    return 1;
  })));
  const videoOf = normal => { const V = [0]; for (let i = 1; i < F.length; i++) { const w = slowness[i]; V.push(V[i - 1] + (F[i] - F[i - 1]) / (normal * base[i] * (1 - w) + SLOW * w)); } return V; };
  let lo = 0.2, hi = 8;
  for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (videoOf(mid).at(-1) > videoMs) lo = mid; else hi = mid; }
  const V = videoOf(hi);
  return { normal: hi, V: V.filter((_, i) => i % 3 === 0 || i === V.length - 1), F: F.filter((_, i) => i % 3 === 0 || i === F.length - 1) };
}
// the clicks to slow down: all of them if the rest stays under MAX_SPEED, else the first, the last and
// evenly spread ones between
function slowClicks(f0, f1, videoMs, clicks, moves) {
  const all = clicks.filter(c => c > f0 + SLOW_PRE && c < f1 - SLOW_POST);
  for (let k = all.length; k >= 1; k--) {
    const pick = k === 1 ? [all[0]] : Array.from({ length: k }, (_, i) => all[Math.round(i * (all.length - 1) / (k - 1))]);
    const m = timeMap(f0, f1, videoMs, pick, moves);
    if (m.normal <= MAX_SPEED || k === 1) return { map: m, clicks: pick };
  }
  return { map: timeMap(f0, f1, videoMs, [], moves), clicks: [] };
}
const lookup = (X, Y, x) => { let lo = 0, hi = X.length - 1; if (x <= X[0]) return Y[0]; if (x >= X[hi]) return Y[hi]; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (X[m] <= x) lo = m; else hi = m; } const q = (x - X[lo]) / (X[hi] - X[lo]); return Y[lo] + (Y[hi] - Y[lo]) * q; };
function demoSeg(src, v0, v1, f0, f1, { zoomed = false } = {}) {
  let hold = 0, speed = (f1 - f0) / ((v1 - v0) * 1000);
  if (!zoomed) {
    const busy = src.moves.find(([a, b]) => b > f0 + 30);
    const moveAt = busy ? Math.max(busy[0], f0) : f1;
    for (let i = 0; i < 4; i++) {
      speed = (f1 - f0) / ((v1 - v0 - hold) * 1000);
      hold = Math.max(0, ZOOM_IN[0] + ZOOM_IN[1] + SETTLE - (moveAt - f0) / 1000 / speed);
    }
  }
  const { map, clicks } = slowClicks(f0, f1, (v1 - v0 - hold) * 1000, src.clicks.map(c => c[2]), src.active);
  // the clicks in video seconds from v0, for the camera's punch-in
  const clickT = clicks.map(c => hold + lookup(map.F, map.V, c) / 1000);
  return { src: src.name, v0, v1, f0, hold, speed: map.normal, zoomed, map, clickT, slowed: clicks.length, of: src.clicks.length };
}
// typing: the panel's recording from its start (the lines are typed 0.5 s in) to the press of Start
const typeStart = shop.panelFrames[0][0] + 500, typeEnd = shop.t0 - 150;
const shopEnd = lastFrame(shop);
// Step 4 shows the press of Start in the wide window. Before the mouse first moves, the footage holds
// while the camera flies in to the pointer; the shop demo then goes on from that close-up.
function startSeg(src, v0, v1, f0) {
  const freeze = src.moves[0][0] - 120;
  const zoom = [(freeze - f0) / 1000, (freeze - f0) / 1000 + 0.7];
  const resume = zoom[1] + SETTLE;
  return { src: src.name, v0, v1, f0, freeze, zoom, resume, fEnd: freeze + (v1 - v0 - resume) * 1000, speed: 1, hold: 0 };
}
const start = startSeg(shop, B(8), B(10), shop.t0 - 700);
const S = {
  // how-to
  download: seg(onboarding, B(4), B(6), onboarding.panelFrames[0][0] + 1800, onboarding.panelFrames[0][0] + 1800 + B(2) * 1000 * 1.6),
  typing: seg(shop, B(6), B(8), typeStart, typeEnd),
  start,
  // demo: the shop run from where step 4 stopped to its end dance, then the two real sites
  shop: demoSeg(shop, B(10), B(16), start.fEnd, shopEnd - 300, { zoomed: true }),
  wiki: demoSeg(wiki, B(17), B(20), wiki.t0 + 200, lastFrame(wiki) - 400),
  transfer: demoSeg(transfer, B(20), B(24), transfer.t0 + 300, lastFrame(transfer) - 300),
};
for (const [k, s] of Object.entries(S)) console.error(`${k}: ${(s.v1 - s.v0).toFixed(2)} s of video, speed ${s.speed.toFixed(2)}x, hold ${s.hold.toFixed(2)} s` + (s.map ? `, ${s.slowed} of ${s.of} clicks slowed (at ${s.clickT.map(c => (s.v0 + c).toFixed(2)).join(', ')} s)` : ''));

const DATA = { BAR, LENGTH, sources: { shop, wiki, transfer, onboarding }, S, typeStart, ZOOM_IN };

// ---------- the stage ----------
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const font = `file://${path.join(root, 'docs/fonts/hanken-grotesk-latin.woff2')}`;
const icon = `file://${path.join(root, 'extension/icons/icon-32.png')}`;
const stageHtml = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: Hanken; src: url(${font}) format('woff2'); font-weight: 100 900; }
* { box-sizing: border-box; } html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #1a2039; font-family: Hanken, sans-serif; }
#stage { position: relative; width: ${W}px; height: ${H}px; overflow: hidden; }
.layer { position: absolute; inset: 0; display: none; }
.win { position: absolute; border-radius: 18px; overflow: hidden; background: #fff; box-shadow: 0 40px 90px rgba(5,8,20,.5); transform-origin: 0 0; }
.bar { height: 46px; background: #dfe1e6; display: flex; align-items: center; gap: 12px; padding: 0 16px; }
.dots { display: flex; gap: 8px; } .dots i { width: 13px; height: 13px; border-radius: 50%; background: #ff5f57; } .dots i:nth-child(2) { background: #febc2e; } .dots i:nth-child(3) { background: #28c840; }
.url { flex: 1; height: 30px; border-radius: 15px; background: #fff; color: #5f6368; font: 500 16px Hanken; display: flex; align-items: center; padding: 0 16px; white-space: nowrap; overflow: hidden; }
.url b { color: #202124; font-weight: 600; }
.tool { width: 32px; height: 32px; border-radius: 8px; display: grid; place-items: center; }
.tool.on { background: #c9ccd6; } .tool img, .tool svg { width: 22px; height: 22px; }
.content { position: relative; display: flex; background: #fff; }
.content img { display: block; }
.sep { width: 1px; background: #c9ccd6; }
.cap { position: absolute; left: 80px; bottom: 64px; display: flex; align-items: center; gap: 18px; background: #1a2039; color: #f6f1ec; border-radius: 18px; padding: 16px 26px 16px 18px; font: 600 38px Hanken; box-shadow: 0 16px 40px rgba(5,8,20,.45); transform-origin: 0 100%; white-space: nowrap; }
.cap .tag { background: #f9a3c0; color: #1a2039; border-radius: 10px; padding: 4px 14px; font: 800 26px Hanken; letter-spacing: .04em; text-transform: uppercase; }
.step { position: absolute; left: 110px; top: 250px; width: 640px; color: #f6f1ec; }
.step .n { font: 800 200px/1 Hanken; color: #f9a3c0; letter-spacing: -0.04em; }
.step h2 { font: 800 72px/1.02 Hanken; margin: 18px 0 22px; letter-spacing: -0.02em; }
.step p { font: 500 34px/1.3 Hanken; margin: 0; color: #f9a3c0; }
.big { position: absolute; left: 0; right: 0; text-align: center; font: 800 150px/1 Hanken; color: #f9a3c0; letter-spacing: -0.03em; }
.line { position: absolute; left: 0; right: 0; text-align: center; font: 600 44px/1.25 Hanken; color: #f6f1ec; }
.flash { position: absolute; inset: 0; background: #f9a3c0; opacity: 0; pointer-events: none; }
</style><div id="stage">
  <div class="layer" id="intro"><svg id="introSvg" width="${W}" height="${H}"></svg><div class="big" id="word" style="top:640px">Dexterity</div><div class="line" id="tag" style="top:820px">A small AI model in your browser that clicks for you.</div></div>
  <div class="layer" id="howto"><div class="step"><div class="n" id="stepN"></div><h2 id="stepH"></h2><p id="stepP"></p></div><div id="howVis"></div><svg id="howSvg" width="${W}" height="${H}" style="position:absolute;left:0;top:0;overflow:visible"></svg></div>
  <div class="layer" id="demo"><div id="cam" style="position:absolute;left:0;top:0;transform-origin:0 0"></div><div class="cap" id="cap"><span class="tag" id="capTag"></span><span id="capText"></span></div></div>
  <div class="layer" id="brk" style="background:#f9a3c0"><svg id="brkSvg" width="${W}" height="${H}"></svg><div class="big" style="top:330px;color:#1a2039">Real sites too</div><div class="line" style="top:520px;color:#1a2039">Wikipedia, web apps, shops: any tab you open.</div></div>
  <div class="layer" id="outro"><svg id="outroSvg" width="${W}" height="${H}"></svg><div class="big" style="top:120px;font-size:130px">Dexterity</div>
    <div class="line" style="top:300px">Runs locally on WebGPU · free and open source</div>
    <div class="line" style="top:930px;color:#f9a3c0;font-weight:700">Chrome Web Store · github.com/iamwavecut/Dexterity</div></div>
  <div class="flash" id="flash"></div>
</div>
<script>${read('extension/mouse.js')}</script><script>${read('extension/mascot.js')}</script><script>${edgeScript}</script>
<script>
const D = ${JSON.stringify(DATA)};
const NS = 'http://www.w3.org/2000/svg';
const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
const lookup = ${lookup.toString()};
const ease = q => q * q * (3 - 2 * q), backOut = q => 1 + 2.7 * (q - 1) ** 3 + 1.7 * (q - 1) ** 2;
const B = n => n * D.BAR;
const ICON = '${icon}';
let seed = 11; Math.random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

// the frame of a source at footage time f (epoch ms): the last one painted at or before f
function frameAt(list, f) { let lo = 0, hi = list.length - 1; if (!list.length) return null; if (f <= list[0][0]) return list[0][1]; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (list[m][0] <= f) lo = m; else hi = m - 1; } return list[lo][1]; }
// where the pointer is at footage time f: between the waypoints
function pointerAt(src, f) { const r = src.route; if (f <= r[0][0]) return [r[0][1], r[0][2]]; for (let i = 1; i < r.length; i++) if (r[i][0] >= f) { const [t0, x0, y0] = r[i - 1], [t1, x1, y1] = r[i]; const q = t1 > t0 ? ease(clamp((f - t0) / (t1 - t0), 0, 1)) : 1; return [x0 + (x1 - x0) * q, y0 + (y1 - y0) * q]; } return [r.at(-1)[1], r.at(-1)[2]]; }
function lineAt(src, f) { let l = null; for (const x of src.lines) if (x.at <= f) l = x; return l; }
const pending = [];
function setImg(img, url) { if (url && img.dataset.u !== url) { img.dataset.u = url; img.src = url; pending.push(img.decode().catch(() => {})); } }

// a browser window with the page and the panel; k: css px of the page to stage px
function makeWindow(parent, src, w, { panel = true } = {}) {
  const k = w / (src.view[0] + (panel ? 1 + src.panel[0] : 0));
  const win = document.createElement('div'); win.className = 'win'; win.style.width = w + 'px'; parent.appendChild(win);
  const u = new URL(src.url.startsWith('http://localhost') ? 'https://trailhead.example/shop' : src.url);
  win.innerHTML = '<div class="bar"><span class="dots"><i></i><i></i><i></i></span><span class="url"><b>' + u.host + '</b>' + (u.pathname + u.search).slice(0, 70) + '</span><span class="tool">' + puzzle + '</span><span class="tool on"><img src="' + ICON + '"></span></div><div class="content"><img class="pg"><div class="sep"></div><img class="pn"></div>';
  const pg = win.querySelector('.pg'), pn = win.querySelector('.pn');
  pg.style.width = src.view[0] * k + 'px'; pg.style.height = src.view[1] * k + 'px';
  pn.style.width = src.panel[0] * k + 'px'; pn.style.height = src.view[1] * k + 'px';
  if (!panel) { pn.style.display = 'none'; win.querySelector('.sep').style.display = 'none'; }
  return { win, pg, pn, k, h: 46 + src.view[1] * k };
}
const puzzle = '<svg viewBox="0 0 24 24"><path d="M10 3a2 2 0 0 1 4 0v2h4v4h-2a2 2 0 0 0 0 4h2v5H5v-4h2a2 2 0 0 0 0-4H5V5h5z" fill="#5f6368"/></svg>';

// ---------- the intro and the outro: mascots ----------
// on the navy intro and outro the mascots get the cream edge (tools/mascot_edge.mjs); the break is pink
const introM = DexterityMascot.createMascot($('introSvg'), { size: 26 }); introM.place(960, 600); edge($('introSvg').lastElementChild);
const crewNames = ['chacha', 'floss', 'hype', 'banana', 'takeTheL'];
const crew = crewNames.map((c, i) => { const m = DexterityMascot.createMascot($('outroSvg'), { size: 21 }); m.place(960 + (i - 2) * 300, 860); edge($('outroSvg').lastElementChild); return m; });
const brkM = DexterityMascot.createMascot($('brkSvg'), { size: 20 }); brkM.place(1640, 1040);
let introOn = false, outroOn = false, brkOn = false, hit = false;

// ---------- how-to visuals ----------
const how = $('howVis');
const hw = makeWindow(how, D.sources.shop, 1060, { panel: false }); hw.win.style.left = '800px'; hw.win.style.top = '230px';
const hp = document.createElement('img'); hp.style.cssText = 'position:absolute;left:1270px;top:276px;border-radius:0;box-shadow:-10px 0 30px rgba(5,8,20,.25)'; how.appendChild(hp);
const hpScale = 1.6; // the panel in steps 1, 2 and 3
const bigPanel = document.createElement('img'); bigPanel.style.cssText = 'position:absolute;left:1060px;top:70px;border-radius:22px;box-shadow:0 40px 90px rgba(5,8,20,.5)'; how.appendChild(bigPanel);
const howMouse = DexterityMouse.createMouse($('howSvg'), { size: 4 });
let howMouseSet = false;

// ---------- demo ----------
const cam = $('cam');
const demoWins = {};
for (const name of ['shop', 'wiki', 'transfer']) { const src = D.sources[name]; const w = makeWindow(cam, src, 1800); w.win.style.left = '60px'; w.win.style.top = ((${H} - w.h) / 2) + 'px'; w.win.style.display = 'none'; demoWins[name] = w; }
let camState = null;

function show(...ids) { for (const l of document.querySelectorAll('.layer')) l.style.display = ids.includes(l.id) ? 'block' : 'none'; }
const ZMAX = 1.85, PUNCH = 0.55;
// The demo camera at zoom (1: the whole window, ZMAX: close): its centre follows the pointer, smoothed.
// Returns the camera's [tx, ty, zoom] and the pointer in the camera's space.
function camera(src, w, f, T, zoom) {
  const left = 60, top = (${H} - w.h) / 2 + 46;
  const p = pointerAt(src, f), target = [left + p[0] * w.k, top + p[1] * w.k];
  if (!camState || camState.src !== src.name) camState = { src: src.name, c: target.slice(), T };
  const dt = Math.max(0, T - camState.T); camState.T = T;
  const a = 1 - Math.exp(-dt / 0.28);
  camState.c = [camState.c[0] + (target[0] - camState.c[0]) * a, camState.c[1] + (target[1] - camState.c[1]) * a];
  // the camera centre: between the stage centre (wide) and the pointer (close)
  const q = Math.min(1, (zoom - 1) / (ZMAX - 1));
  const cx = ${W} / 2 + (camState.c[0] - ${W} / 2) * q, cy = ${H} / 2 + (camState.c[1] - ${H} / 2) * q;
  const tx = clamp(${W} / 2 - cx * zoom, ${W} - (60 + 1800 + 60) * zoom, 0), ty = clamp(${H} / 2 - cy * zoom, ${H} - ${H} * zoom, 0);
  return { cam: [tx, ty, zoom], at: target };
}
function showDemoWin(src, f) {
  const w = demoWins[src.name];
  for (const [n, x] of Object.entries(demoWins)) x.win.style.display = n === src.name ? 'block' : 'none';
  setImg(w.pg, frameAt(src.page, f)); setImg(w.pn, frameAt(src.panelFrames, f));
  return w;
}
// the caption: the line that runs; it pops in when its line starts
function caption(src, f, speed, on) {
  const l = on && lineAt(src, f);
  $('cap').style.display = l ? 'flex' : 'none';
  if (!l) return;
  const kind = (l.text.match(/^(Type|Press|Scroll|Wait|Dance)\\b/) || [])[1];
  $('capTag').textContent = kind ? kind : 'Line ' + (l.index + 1);
  $('capText').textContent = kind ? l.text.replace(/^(Type|Press|Scroll|Wait|Dance)\\s*/, '') || 'a random move' : l.text;
  const since = (f - l.at) / 1000 / speed;
  $('cap').style.transform = 'scale(' + (0.92 + 0.08 * backOut(clamp(since / 0.25, 0, 1))) + ')';
}

window.render = async T => {
  pending.length = 0;
  const ms = T * 1000;
  $('flash').style.opacity = 0;
  // a short pink flash on the cuts between sections
  for (const b of [2, 16, 17, 24]) { const d = T - B(b); if (d >= 0 && d < 0.12) $('flash').style.opacity = String(0.5 * (1 - d / 0.12)); }
  if (T < B(2)) {
    show('intro');
    const t = T * 1000;
    const k = backOut(clamp((T - 0.1) / 0.45, 0, 1));
    introM.play('hello', 100);
    introM.frame(Math.max(0, t));
    $('introSvg').style.transform = 'translate(960px, 600px) scale(' + Math.max(k, 0.001) + ') translate(-960px, -600px)';
    const w = clamp((T - 0.8) / 0.6, 0, 1); $('word').style.clipPath = 'inset(0 ' + (100 - w * 100) + '% 0 0)';
    $('tag').style.opacity = String(clamp((T - B(1)) / 0.3, 0, 1));
  } else if (T < B(10)) {
    const step = Math.floor((T - B(2)) / B(2)), local = T - B(2 + step * 2);
    if (step === 3) show('howto', 'demo'); else show('howto');
    const texts = [
      ['1', 'Add to Chrome', 'Pin Dexterity and click its icon: the side panel opens.'],
      ['2', 'Download the model once', '338 MB. It stays on this computer.'],
      ['3', 'Write one action per line', 'Click, Type, Press, Scroll, Wait, or Dance.'],
      ['4', 'Press Start on the tab', 'Dexter-1 looks at the tab and moves the mouse.'],
    ][step];
    $('stepN').textContent = texts[0]; $('stepH').textContent = texts[1]; $('stepP').textContent = texts[2];
    const st = D.S.start, fly = step === 3 ? ease(clamp((local - st.zoom[0]) / (st.zoom[1] - st.zoom[0]), 0, 1)) : 0;
    const fade = clamp(local / 0.25, 0, 1) * (1 - fly); document.querySelector('.step').style.opacity = String(fade);
    document.querySelector('.step').style.transform = 'translateY(' + (1 - ease(fade)) * 30 + 'px)';
    hw.win.style.display = step === 0 ? 'block' : 'none'; hp.style.display = step === 0 ? 'block' : 'none';
    bigPanel.style.display = step === 1 || step === 2 ? 'block' : 'none';
    $('howSvg').style.display = step === 0 ? 'block' : 'none';
    if (step === 0) {
      const src = D.sources.shop;
      setImg(hw.pg, frameAt(src.page, src.page[0][0] + 300));
      // the mouse glides to the toolbar icon, clicks it, the panel slides in
      const iconAt = [800 + 1060 - 16 - 16, 230 + 23];
      const t = 1000 + local * 1000;
      if (!howMouseSet) { howMouse.place(1300, 640); howMouse.frame(1000); howMouse.path([{ x: 1600, y: 380, at: 1000 + 700 }, { x: iconAt[0], y: iconAt[1], at: 1000 + 1200, stop: true }], 1000, false); howMouseSet = true; }
      if (local >= 1.45 && !howMouse.__pressed) { howMouse.press(t, t + 120); howMouse.__pressed = true; }
      if (local >= 1.6 && !howMouse.__released) { howMouse.release(t, t + 400, false); howMouse.__released = true; }
      howMouse.frame(t);
      const slide = ease(clamp((local - 1.7) / 0.45, 0, 1));
      const ob = D.sources.onboarding.panelFrames;
      setImg(hp, frameAt(ob, ob[0][0] + 800));
      const ph = (D.sources.onboarding.view[1]) * hw.k, pw = D.sources.onboarding.panel[0] * hw.k;
      hp.style.width = pw + 'px'; hp.style.height = (800 * hw.k) + 'px';
      hp.style.left = (800 + 1060 - pw * slide) + 'px'; hp.style.top = (230 + 46) + 'px';
      hp.style.opacity = slide > 0 ? '1' : '0';
      hp.style.clipPath = 'inset(0 0 ' + Math.max(0, 800 * hw.k - (hw.h - 46)) + 'px 0)';
    } else howMouseSet = false;
    if (step === 1 || step === 2) {
      const s = step === 1 ? D.S.download : D.S.typing, src = D.sources[s.src];
      const f = s.f0 + (T - s.v0) * 1000 * s.speed;
      setImg(bigPanel, frameAt(src.panelFrames, f));
      bigPanel.style.width = src.panel[0] * hpScale + 'px'; bigPanel.style.height = src.view[1] * hpScale + 'px';
      bigPanel.style.top = '0px'; // the panel's top: its header and the part that changes; the bottom is cut
    }
    if (step === 3) {
      // the wide window (1100 px at 780, 250), then the flight to the pointer while the footage holds
      const src = D.sources.shop;
      const f = local < st.zoom[0] ? st.f0 + local * 1000 : local < st.resume ? st.freeze : st.freeze + (local - st.resume) * 1000;
      const w = showDemoWin(src, f);
      const z0 = 1100 / 1800, wide = [780 - 60 * z0, 250 - ((${H} - w.h) / 2) * z0];
      const { cam: close, at } = camera(src, w, f, T, ZMAX);
      const z = z0 * Math.pow(ZMAX / z0, fly);
      const sx = (1 - fly) * (wide[0] + at[0] * z0) + fly * (close[0] + at[0] * ZMAX), sy = (1 - fly) * (wide[1] + at[1] * z0) + fly * (close[1] + at[1] * ZMAX);
      cam.style.transform = 'translate(' + (sx - at[0] * z) + 'px,' + (sy - at[1] * z) + 'px) scale(' + z + ')';
      caption(src, f, 1, fly >= 1);
    }
  } else if (T < B(16) || (T >= B(17) && T < B(24))) {
    show('demo');
    const s = T < B(16) ? D.S.shop : T < D.S.transfer.v0 ? D.S.wiki : D.S.transfer;
    const src = D.sources[s.src];
    const f = lookup(s.map.V, s.map.F, Math.max(0, T - s.v0 - s.hold) * 1000);
    const w = showDemoWin(src, f);
    // the camera: close on the pointer, which it follows (after a cut it zooms in first); wide at the end
    const local = T - s.v0, rest = s.v1 - T;
    const zIn = s.zoomed ? 1 : ease(clamp((local - D.ZOOM_IN[0]) / D.ZOOM_IN[1], 0, 1)), zOut = ease(clamp((1.1 - rest) / 0.8, 0, 1));
    // a punch-in on each slowed click: closer while the whiskers grow and fly
    const punch = Math.max(0, ...s.clickT.map(c => { const d = local - c; return d < -0.45 || d > 0.95 ? 0 : d < -0.05 ? ease((d + 0.45) / 0.4) : d < 0.55 ? 1 : 1 - ease((d - 0.55) / 0.4); }));
    const { cam: c } = camera(src, w, f, T, (1 + (ZMAX - 1) * zIn + PUNCH * punch) * (1 - zOut) + zOut);
    cam.style.transform = 'translate(' + c[0] + 'px,' + c[1] + 'px) scale(' + c[2] + ')';
    caption(src, f, s.speed, true);
  } else if (T < B(17)) {
    show('brk');
    brkM.play('hype', 0); brkM.frame((T - B(16)) * 1000);
  } else {
    show('outro');
    const t = (T - B(24)) * 1000;
    const final = T >= B(28);
    crew.forEach((m, i) => { m.play(final ? 'dab' : crewNames[i], final ? B(28) * 1000 - B(24) * 1000 : 0, !final && t < 40); m.frame(t); });
    const fadeOut = clamp((T - (D.LENGTH - 0.7)) / 0.7, 0, 1);
    $('outro').style.opacity = String(1 - fadeOut);
    if (final && T - B(28) < 0.15) $('flash').style.opacity = String(0.7 * (1 - (T - B(28)) / 0.15));
  }
  await Promise.all(pending);
};
</script>`;

// ---------- render ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dexterity-promo-'));
const stageFile = path.join(tmp, 'stage.html');
fs.writeFileSync(stageFile, stageHtml);
const browser = await chromium.launch({ executablePath: chromeForTesting(), headless: true, args: ['--allow-file-access-from-files'] });
const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
page.on('pageerror', e => console.error(`stage: ${e.message}`));
await page.goto(`file://${stageFile}`);
await page.evaluate(() => document.fonts.ready);
// --stills 1.5,7,22: PNG frames at these seconds into OUT_BASENAME-<s>.png, no video
if (opt('stills', null)) {
  for (const T of opt('stills').split(',').map(Number)) {
    // the camera and the mice follow time: play the second before the still
    for (let t = Math.max(0, T - 1.2); t < T; t += 1 / FPS) await page.evaluate(x => window.render(x), t);
    await page.evaluate(x => window.render(x), T);
    await page.screenshot({ path: `${OUT}-${T}.png` });
    console.error(`${OUT}-${T}.png`);
  }
  await browser.close();
  process.exit(0);
}
const from = Number(opt('from', 0)), to = Number(opt('to', LENGTH));
const n0 = Math.round(from * FPS), n1 = Math.round(to * FPS);
const mp4 = `${OUT}.mp4`;
const ff = spawn(FFMPEG, ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
  '-ss', String(from), '-t', String(to - from), '-i', MUSIC,
  '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18',
  // JPEG frames are full range with the BT.601 matrix; players expect limited range BT.709
  '-vf', 'scale=in_range=pc:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p',
  '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart',
  '-c:a', 'aac', '-b:a', '192k', '-shortest', mp4], { stdio: ['pipe', 'inherit', 'inherit'] });
const t0 = Date.now();
for (let i = n0; i < n1; i++) {
  await page.evaluate(T => window.render(T), i / FPS);
  const jpg = await page.screenshot({ type: 'jpeg', quality: 93 });
  if (!ff.stdin.write(jpg)) await new Promise(r => ff.stdin.once('drain', r));
  if ((i - n0) % (FPS * 5) === 0) console.error(`frame ${i - n0}/${n1 - n0} · ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
ff.stdin.end();
await new Promise((res, rej) => ff.on('close', c => (c ? rej(new Error(`ffmpeg ${c}`)) : res())));
await browser.close();
fs.rmSync(tmp, { recursive: true, force: true });
if (!argv.includes('--no-webm')) {
  const r = spawn(FFMPEG, ['-y', '-loglevel', 'error', '-i', mp4, '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '33', '-row-mt', '1', '-c:a', 'libopus', '-b:a', '128k', `${OUT}.webm`], { stdio: 'inherit' });
  await new Promise((res, rej) => r.on('close', c => (c ? rej(new Error(`ffmpeg webm ${c}`)) : res())));
}
console.error(`${mp4} (${(fs.statSync(mp4).size / 1e6).toFixed(1)} MB) in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

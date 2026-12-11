// The Dexterity mouse: the cursor that a person sees while the agent works. No browser APIs other
// than SVG, so the panel and the project page use the same file (docs/mouse.js is a copy).
//
// The tip of the nose is the pointer. The whole figure scales with `size` (1: about as large as the
// standard arrow), the outlines with it. The nose points where the mouse goes and stays so when it
// stops; the tail lies along the path that the mouse came by and keeps that shape at rest.
//   flight  runs to a new pointer position by `until` (a cubic with continuous velocity), swells a
//           little, the tail swings;
//   settle  shrinks back by `rest`;
//   press   the eyes open wide while the button is down; whiskers, three a side, grow out of the
//           snout, at rest they go back in by `popUntil`, in flight with the button down (a drag)
//           they stay out;
//   release the whiskers come off and fly apart slowly, like a ring, by `burstUntil`.
// Glide (smooth motion, `path`): waypoints with the times when the mouse is there. It passes through
// a waypoint (the velocity there follows the next one), stops at a click (`stop`), and waits `hold`
// ms at a beat; GLIDE_PIN_MS after a stop it is still.
// The eyes look at the person's own pointer when the page knows where it is (`look`), else ahead.
// While the host draws frames the mouse blinks now and then, sometimes twice: the lids close from
// the back of the head toward the nose. The first blink comes soon after it starts to move; none
// while the button is down.
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const NAVY = '#1a2039';
  // Themes: the body at rest, the lighter body while it moves, the inner ears. Every theme keeps the
  // navy outline, so the mouse reads on light and dark pages alike.
  const THEMES = {
    pink: { label: 'Pink', rest: [249, 163, 192], lift: [252, 198, 216], ear: [232, 121, 159] },
    blue: { label: 'Blue', rest: [140, 196, 247], lift: [189, 222, 251], ear: [74, 151, 226] },
    green: { label: 'Light green', rest: [163, 226, 150], lift: [203, 240, 195], ear: [103, 191, 92] },
    lilac: { label: 'Lilac', rest: [196, 176, 245], lift: [222, 210, 250], ear: [150, 120, 228] },
    yellow: { label: 'Yellow', rest: [247, 216, 110], lift: [251, 233, 172], ear: [224, 170, 40] },
  };
  const rgb = c => `rgb(${c.map(Math.round).join(' ')})`;
  const PINK = rgb(THEMES.pink.rest);
  // The size multiplier: the panel offers these steps; 1 is about as large as the standard arrow.
  const SIZES = [1, 1.5, 2, 2.5, 3, 4], DEFAULT_SIZE = 2.5;
  // body units (CSS px at size 1): circles [x, y, r] of the nose and head (their hull is the body),
  // the ears, the root of the tail
  const NOSE = [1.86, 4.49, 0.36], HEAD = [3.6, 8.6, 1.7], EARS = [[2.7, 10.45, 1.2], [5.35, 9.25, 1.2]];
  const TAIL_ROOT = [3.89, 9.9];
  const NODES = 12, TAIL_LEN = 12; // tail points; tail length (body units)
  const TAIL_W = [0.55, 0.18], TAIL_EDGE = 0.4; // tail half-width at the root and the tip; navy rim
  const GROW = 0.35; // size in flight - 1 at full speed
  const TURN_TAU = 30, EXT_TAU = 30; // ms: how fast the nose turns to the travel and the mouse grows
  const WAG = 1.1, WAG_MS = 190; // tail swing in flight (body units at the tip)
  const SETTLE_FILL = 100; // ms of fill change after the mouse stops: the page keeps painting frames
  const WHISKER_IN = 40; // ms to grow the whiskers
  // glide: ms until the mouse is still after a stop (offscreen.js counts on it); speed of the full
  // swell (px/ms); the shortest hop (ms)
  const GLIDE_PIN_MS = 30, GLIDE_FAST = 1.2, MIN_HOP = 40;

  const lerp = (a, b, k) => a + (b - a) * k;
  const easeOut = p => 1 - (1 - p) ** 3;
  const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
  const rot = ([x, y], a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  const f2 = v => v.toFixed(2);
  const hull = (a, b, d) => { // the hull of two circles grown by d, as a polygon path
    const pts = [];
    for (const [x, y, r] of [a, b]) for (let k = 0; k < 48; k++) { const q = k * Math.PI / 24; pts.push([x + (r + d) * Math.cos(q), y + (r + d) * Math.sin(q)]); }
    pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
    const half = list => { const h = []; for (const p of list) { while (h.length > 1 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
    return 'M' + half(pts).concat(half(pts.slice().reverse())).map(p => p.map(f2).join(' ')).join('L') + 'Z';
  };
  // snout geometry: axis from the nose to the head, its normal, the tip of the nose (the pointer),
  // the whisker roots and directions
  const AX = (() => { const d = [HEAD[0] - NOSE[0], HEAD[1] - NOSE[1]], n = Math.hypot(...d); return [d[0] / n, d[1] / n]; })();
  const NORMAL = [AX[1], -AX[0]];
  const TIP = [NOSE[0] - AX[0] * (NOSE[2] + 0.5), NOSE[1] - AX[1] * (NOSE[2] + 0.5)]; // the outline's outer edge
  const HEADING = Math.atan2(-AX[1], -AX[0]); // where the nose points at turn 0
  const BACK = [AX[0], AX[1]]; // the tail leaves the body this way at turn 0
  const SNOUT = [NOSE[0] + AX[0] * 1.6, NOSE[1] + AX[1] * 1.6];
  // Bulging eyes: they stand out of the head; in flight they bulge more.
  const EYE_MID = [NOSE[0] + AX[0] * 3.05, NOSE[1] + AX[1] * 3.05];
  const EYES = [1, -1].map(s => [EYE_MID[0] + s * NORMAL[0] * 1.25, EYE_MID[1] + s * NORMAL[1] * 1.25]);
  const EYE_R = 1.3, PUPIL_R = 0.62, PUPIL_SHIFT = 0.48, BULGE = 0.2, GAZE_TAU = 45; // body units; ms
  // a press makes the eyes this much larger, in about EYES_IN ms; they go back in EYES_OUT ms
  const PRESS_EYES = 0.45, EYES_IN = 35, EYES_OUT = 110;
  // blinks: the pause between them (ms), the chance of a second one, the lid (closing, shut, opening)
  const BLINK_EVERY = [2500, 5000], BLINK_TWICE = 0.2, BLINK_GAP = 230;
  const blinkLid = x => (x < 0 ? 0 : x < 55 ? x / 55 : x < 95 ? 1 : x < 190 ? 1 - (x - 95) / 95 : 0);
  // The lid: the part of an eye beyond a chord, from the back of the head (along AX) to the chord at
  // c (-EYE_R open, EYE_R shut).
  const LID_TURN = Math.atan2(AX[0], -AX[1]);
  const lidPath = (x, y, c) => {
    const cc = Math.min(Math.max(c, -EYE_R), EYE_R * 0.985), w = Math.sqrt(EYE_R * EYE_R - cc * cc);
    const [ax, ay] = rot([-w, cc], LID_TURN), [bx, by] = rot([w, cc], LID_TURN);
    return `M${f2(x + ax)} ${f2(y + ay)}A${EYE_R} ${EYE_R} 0 ${cc > 0 ? 1 : 0} 1 ${f2(x + bx)} ${f2(y + by)}Z`;
  };
  // Lines in body units, so they scale with the mouse: the outline (half of it shows outside the
  // fill), the eye rings.
  const OUTLINE = 1, RING = 0.3;
  const WHISKERS = [];
  for (const s of [1, -1]) for (const a of [-0.5, 0, 0.5]) {
    const root = [SNOUT[0] + s * NORMAL[0] * 0.55, SNOUT[1] + s * NORMAL[1] * 0.55];
    const base = [s * NORMAL[0] - 0.3 * AX[0], s * NORMAL[1] - 0.3 * AX[1]], n = Math.hypot(...base);
    const dir = rot([base[0] / n, base[1] / n], s * a);
    // a release sends the six evenly round the snout, 60 degrees apart
    const fly = rot([s * NORMAL[0], s * NORMAL[1]], s * a * 2.1);
    WHISKERS.push({ root, dir, fly, bend: s * 0.18 });
  }
  // whiskers (body units): length, navy and inner line widths; a release: how far they fly and for how long
  const WHISKER_LEN = 4, WHISKER_LINE = [1.1, 0.5], BURST_FAR = 8, BURST_MS = 600;

  function el(name, attrs, parent) {
    const e = document.createElementNS(NS, name);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    parent?.appendChild(e);
    return e;
  }

  // parent: an SVG element (user units = CSS px of the page); theme: a key of THEMES; size: a
  // multiplier (SIZES). Returns the mouse.
  function createMouse(parent, { theme = 'pink', size = 1 } = {}) {
    let T = THEMES[theme] || THEMES.pink;
    let SZ = size > 0 ? size : 1;
    const g = el('g', { display: 'none' }, parent);
    const tailOut = el('path', { fill: NAVY }, g), tailIn = el('path', {}, g);
    const burstG = el('g', { opacity: '0', 'stroke-linecap': 'round', fill: 'none' }, g);
    const body = el('g', {}, g);
    const whiskG = el('g', { 'stroke-linecap': 'round', fill: 'none' }, body);
    // body and ears: one outline round their union (strokes under the fills)
    const shapes = (parent, attrs) => { el('path', { d: hull(NOSE, HEAD, 0), ...attrs }, parent); EARS.forEach(([x, y, r]) => el('circle', { cx: x, cy: y, r, ...attrs }, parent)); };
    shapes(el('g', { fill: NAVY, stroke: NAVY, 'stroke-width': OUTLINE, 'stroke-linejoin': 'round' }, body), {});
    const fill = el('g', {}, body);
    shapes(fill, {});
    const inner = el('g', {}, body);
    EARS.forEach(([x, y]) => el('circle', { cx: x, cy: y, r: 0.6 }, inner));
    // eyes: white with a thin ring, the pupils turn to the gaze; the tip of the nose
    const eyes = EYES.map(([x, y]) => {
      const e = el('g', {}, body);
      el('circle', { cx: f2(x), cy: f2(y), r: EYE_R, fill: '#fff', stroke: NAVY, 'stroke-width': RING }, e);
      const p = el('g', {}, e);
      el('circle', { cx: f2(x), cy: f2(y), r: PUPIL_R, fill: NAVY }, p);
      el('circle', { cx: f2(x - 0.2), cy: f2(y - 0.22), r: 0.2, fill: '#fff' }, p);
      const lid = el('path', { stroke: NAVY, 'stroke-width': RING, 'stroke-linejoin': 'round', display: 'none' }, e);
      return { e, p, lid, x, y };
    });
    const nose = el('circle', { cx: NOSE[0], cy: NOSE[1], r: 0.5, stroke: NAVY, 'stroke-width': RING }, body);
    // whiskers: pink with a navy edge, as the body, so they show on dark and light pages
    const whiskerSet = group => WHISKERS.map(() => [el('path', { stroke: NAVY, 'stroke-width': WHISKER_LINE[0] }, group), el('path', { 'stroke-width': WHISKER_LINE[1] }, group)]);
    const whiskers = whiskerSet(whiskG), flying = whiskerSet(burstG);
    function paint() {
      inner.setAttribute('fill', rgb(T.ear)); nose.setAttribute('fill', rgb(T.ear));
      for (const [, core] of whiskers.concat(flying)) core.setAttribute('stroke', rgb(T.rest));
    }
    paint();
    const whiskerPath = (root, dir, bend, len) => {
      const b = [root[0] + dir[0] * len, root[1] + dir[1] * len];
      const c = [(root[0] + b[0]) / 2 - dir[1] * bend * len, (root[1] + b[1]) / 2 + dir[0] * bend * len];
      return `M${f2(root[0])} ${f2(root[1])}Q${f2(c[0])} ${f2(c[1])} ${f2(b[0])} ${f2(b[1])}`;
    };

    let from = [0, 0], to = [0, 0], v0 = [0, 0], start = 0, until = 0, rest = 0;
    let phase = 'rest', turn = 0, ext = 0, aim = 0, landed = null, last = 0;
    let pressed = false, pressAt = 0, popUntil = 0, drag = 0, whisk = 0, burst = null, wide = 0;
    // the tail: the path of its root (page px, newest first) and the points drawn along it
    let trail = [], tail = [];
    // glide: the segment that runs now { s0, p0, v0, s1, p1, v1, at (as planned), hold, stop } and the
    // waypoints after it
    let gliding = false, calmGlide = false, seg = null, route = [];
    let gaze = null, pupil = [-AX[0] * PUPIL_SHIFT, -AX[1] * PUPIL_SHIFT]; // gaze: page px; pupil: body units
    let nextBlink = 0, blinkAt = -1e9, twice = false, seen = -1e9; // seen: the last frame drawn
    // body units to page px at the pointer `at`, scale `s` (CSS px per unit), with the nose's turn
    const world = (v, at, s) => { const [a, b] = rot([(v[0] - TIP[0]) * s, (v[1] - TIP[1]) * s], turn); return [at[0] + a, at[1] + b]; };

    // the flight: position and velocity (px/ms) at t
    function motion(t) {
      if (!(until > start) || t >= until) return [to, [0, 0]];
      const T = until - start, u = Math.max(0, (t - start) / T), u2 = u * u, u3 = u2 * u;
      const h = [2 * u3 - 3 * u2 + 1, u3 - 2 * u2 + u, -2 * u3 + 3 * u2], d = [6 * u2 - 6 * u, 3 * u2 - 4 * u + 1, -6 * u2 + 6 * u];
      return [[0, 1].map(k => h[0] * from[k] + h[1] * T * v0[k] + h[2] * to[k]), [0, 1].map(k => (d[0] * from[k] + d[1] * T * v0[k] + d[2] * to[k]) / T)];
    }

    // a glide segment: position and velocity (px/ms) at t (a cubic with both end velocities)
    function hermite(q, t) {
      const T = q.s1 - q.s0;
      if (calmGlide || !(T > 0)) return [t >= q.s1 ? q.p1 : q.p0, [0, 0]];
      const u = Math.min(Math.max((t - q.s0) / T, 0), 1), u2 = u * u, u3 = u2 * u;
      const h = [2 * u3 - 3 * u2 + 1, u3 - 2 * u2 + u, -2 * u3 + 3 * u2, u3 - u2];
      const d = [6 * u2 - 6 * u, 3 * u2 - 4 * u + 1, -6 * u2 + 6 * u, 3 * u2 - 2 * u];
      return [[0, 1].map(k => h[0] * q.p0[k] + h[1] * T * q.v0[k] + h[2] * q.p1[k] + h[3] * T * q.v1[k]),
        [0, 1].map(k => (d[0] * q.p0[k] + d[1] * T * q.v0[k] + d[2] * q.p1[k] + d[3] * T * q.v1[k]) / T)];
    }
    // The velocity at the end of segment q: none at a stop, a beat or the last known waypoint; else
    // the chord from its start to the next waypoint over that time (Catmull-Rom), less at a turn and
    // at most twice the slower of the two chords, so that it does not swing out.
    function arrival(q) {
      const n = route[0];
      if (calmGlide || q.hold > 0 || q.stop || !n) return [0, 0];
      const din = q.s1 - q.s0, dout = n.at - q.s1;
      if (!(din > 0) || !(dout > 0)) return [0, 0];
      const vin = [(q.p1[0] - q.p0[0]) / din, (q.p1[1] - q.p0[1]) / din], vout = [(n.p[0] - q.p1[0]) / dout, (n.p[1] - q.p1[1]) / dout];
      const a = Math.hypot(...vin), b = Math.hypot(...vout);
      if (a < 0.02 || b < 0.02) return [0, 0];
      const cos = (vin[0] * vout[0] + vin[1] * vout[1]) / (a * b);
      if (cos <= 0) return [0, 0];
      const v = [(n.p[0] - q.p0[0]) / (n.at - q.s0) * cos, (n.p[1] - q.p0[1]) / (n.at - q.s0) * cos];
      const cap = 2 * Math.min(a, b) / (Math.hypot(...v) || 1);
      return cap < 1 ? [v[0] * cap, v[1] * cap] : v;
    }
    // on to the next waypoint when the mouse is at the end of its segment and need not wait there
    function advance(t) {
      while (seg && t >= seg.s1 && route.length) {
        const n = route[0];
        // a waypoint where the mouse is already: it waits there
        if (Math.hypot(n.p[0] - seg.p1[0], n.p[1] - seg.p1[1]) < 0.5) { route.shift(); seg.hold = Math.max(seg.hold, n.at + n.hold - seg.s1); continue; }
        const leave = Math.max(seg.s1 + seg.hold, n.recv);
        if (t < leave) break;
        route.shift();
        const still = leave > seg.s1 || (seg.v1[0] === 0 && seg.v1[1] === 0);
        const q = { s0: leave, p0: seg.p1, v0: still ? [0, 0] : seg.v1, s1: Math.max(n.at, leave + MIN_HOP), at: n.at, p1: n.p, hold: n.hold, stop: n.stop };
        q.v1 = arrival(q);
        seg = q;
      }
    }
    // the segment that runs now goes on from where the mouse is, with the end velocity `v1`
    const rebase = (t, v1) => { const [p, v] = hermite(seg, t); seg = { ...seg, s0: t, p0: p, v0: v, v1 }; };

    // The tail follows the path of its root, as a rope that the mouse pulls: the trail keeps the
    // root's recent positions, and the tail's points lie along it at even spacing. At rest the trail
    // does not change, so the tail keeps the shape of the way the mouse came. In flight it swings a
    // little across the trail.
    function moveTail(at, s, swing, t) {
      const root = world(TAIL_ROOT, at, s), len = TAIL_LEN * s;
      if (!trail.length) {
        const back = rot(BACK, turn);
        trail = [root, [root[0] + back[0] * len, root[1] + back[1] * len]];
      } else if (Math.hypot(root[0] - trail[0][0], root[1] - trail[0][1]) >= 0.3) trail.unshift(root);
      else trail[0] = root;
      // keep the trail a little longer than the tail
      let sum = 0;
      for (let i = 1; i < trail.length; i++) {
        sum += Math.hypot(trail[i][0] - trail[i - 1][0], trail[i][1] - trail[i - 1][1]);
        if (sum > len * 1.3 + 4) { trail.length = i + 1; break; }
      }
      tail = [];
      let i = 0, done = 0; // the trail segment i..i+1, the length before it
      for (let k = 0; k < NODES; k++) {
        const want = len * k / (NODES - 1);
        while (i < trail.length - 2 && done + Math.hypot(trail[i + 1][0] - trail[i][0], trail[i + 1][1] - trail[i][1]) < want) {
          done += Math.hypot(trail[i + 1][0] - trail[i][0], trail[i + 1][1] - trail[i][1]); i++;
        }
        const a = trail[i], b = trail[Math.min(i + 1, trail.length - 1)];
        const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, u = (want - done) / d; // u > 1 past the end of the trail
        const dir = [(b[0] - a[0]) / d, (b[1] - a[1]) / d];
        const p = [a[0] + dir[0] * u * d, a[1] + dir[1] * u * d];
        if (swing > 0) {
          const off = WAG * s * swing * Math.sin(t * 2 * Math.PI / WAG_MS - k * 0.7) * (k / (NODES - 1));
          p[0] += -dir[1] * off; p[1] += dir[0] * off;
        }
        tail.push(p);
      }
    }
    // A tapered band along the tail (Catmull-Rom through the points): the body colour with a navy rim.
    function drawTail(s, tone) {
      const c = [];
      for (let i = 0; i < NODES - 1; i++) {
        const p0 = tail[Math.max(0, i - 1)], p1 = tail[i], p2 = tail[i + 1], p3 = tail[Math.min(NODES - 1, i + 2)];
        for (let k = 0; k < 3; k++) {
          const u = k / 3, u2 = u * u, u3 = u2 * u;
          c.push([0, 1].map(j => 0.5 * (2 * p1[j] + (-p0[j] + p2[j]) * u + (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * u2 + (-p0[j] + 3 * p1[j] - 3 * p2[j] + p3[j]) * u3)));
        }
      }
      c.push(tail[NODES - 1]);
      const band = width => {
        const left = [], right = [];
        for (let j = 0; j < c.length; j++) {
          const a = c[Math.max(0, j - 1)], b = c[Math.min(c.length - 1, j + 1)];
          const d = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, nx = -(b[1] - a[1]) / d, ny = (b[0] - a[0]) / d;
          const hw = width(j / (c.length - 1));
          left.push(`${f2(c[j][0] + nx * hw)} ${f2(c[j][1] + ny * hw)}`); right.push(`${f2(c[j][0] - nx * hw)} ${f2(c[j][1] - ny * hw)}`);
        }
        // a round end at the tip: from the left edge round the front to the right edge
        const e = c[c.length - 1], f = c[c.length - 2], hw = width(1);
        const fd = Math.hypot(e[0] - f[0], e[1] - f[1]) || 1, dir = [(e[0] - f[0]) / fd, (e[1] - f[1]) / fd], nrm = [-dir[1], dir[0]];
        const cap = [];
        for (let k = 1; k < 6; k++) { const q = Math.PI / 2 - k * Math.PI / 6; cap.push(`${f2(e[0] + hw * (Math.cos(q) * dir[0] + Math.sin(q) * nrm[0]))} ${f2(e[1] + hw * (Math.cos(q) * dir[1] + Math.sin(q) * nrm[1]))}`); }
        return `M${left.concat(cap).join('L')}L${right.reverse().join('L')}Z`;
      };
      const core = u => lerp(TAIL_W[0], TAIL_W[1], u) * s;
      tailOut.setAttribute('d', band(u => core(u) + TAIL_EDGE * s));
      tailIn.setAttribute('d', band(core));
      tailIn.setAttribute('fill', tone);
    }

    const api = {
      // show at rest at (x, y), everything reset
      place(x, y) {
        gliding = false; seg = null; route = [];
        from = to = [x, y]; v0 = [0, 0]; start = until = rest = 0;
        phase = 'rest'; turn = 0; ext = 0; trail = []; pressed = false; drag = whisk = 0; burst = null; popUntil = 0;
        g.setAttribute('display', 'inline');
      },
      hide() { g.setAttribute('display', 'none'); burst = null; },
      // a new pointer position: run there by `until`, rest by `rest` (epoch ms); calm: no animation
      move(x, y, t, untilT, restT, calm) {
        if (gliding) { gliding = false; seg = null; route = []; }
        if (x === to[0] && y === to[1]) return;
        if (!calm && untilT > t) {
          const [p, v] = motion(t);
          from = p; to = [x, y];
          [start, until, rest] = [t, untilT, Math.max(restT ?? untilT, untilT)];
          // it sets off along the new line at least at a gentle ease-out speed, or faster if it
          // already runs that way; at most at a speed that does not overshoot
          const span = Math.hypot(to[0] - from[0], to[1] - from[1]), T = until - start;
          const dir = span ? [(to[0] - from[0]) / span, (to[1] - from[1]) / span] : [0, 0];
          const speed = Math.min(Math.max(v[0] * dir[0] + v[1] * dir[1], 1.5 * span / T), 2.5 * span / T);
          v0 = [dir[0] * speed, dir[1] * speed];
          if (span >= 3) aim = wrap(Math.atan2(dir[1], dir[0]) - HEADING);
        } else if (phase !== 'rest' && !calm) {
          to = [x, y]; // a short step within a flight: the same landing and rest times
        } else {
          from = to = [x, y]; v0 = [0, 0]; start = until = 0; rest = t;
          phase = 'rest'; ext = 0;
        }
      },
      // Glide through waypoints [{ x, y, at, hold, stop }] (epoch ms). A waypoint for the time of one
      // already planned replaces it. calm: jump to each one at its time.
      path(points, t, calm) {
        calmGlide = !!calm;
        if (!gliding) { gliding = true; route = []; seg = { s0: t, s1: t, at: t, p0: to.slice(), p1: to.slice(), v0: [0, 0], v1: [0, 0], hold: 0, stop: false }; phase = 'rest'; }
        advance(t);
        let current = false;
        for (const q of points) {
          const w = { p: [q.x, q.y], at: q.at, hold: q.hold || 0, stop: !!q.stop, recv: t };
          if (t < seg.s1 && Math.abs(seg.at - w.at) < 1) { Object.assign(seg, { p1: w.p, hold: w.hold, stop: w.stop }); current = true; continue; }
          const i = route.findIndex(r => Math.abs(r.at - w.at) < 1);
          if (i >= 0) route[i] = { ...w, recv: route[i].recv }; else route.push(w);
        }
        route.sort((a, b) => a.at - b.at);
        // the segment that runs now knows where the mouse goes next
        if (t < seg.s1 && (current || route.length)) rebase(t, arrival(seg));
        to = route.length ? route[route.length - 1].p : seg.p1;
      },
      // drop the waypoints after `after` (epoch ms): the line ended there
      cut(after, t) {
        if (!gliding) return;
        route = route.filter(r => r.at <= after);
        if (t < seg.s1 && !route.length) rebase(t, [0, 0]);
        to = route.length ? route[route.length - 1].p : seg.p1;
      },
      press(t, popUntilT) { pressed = true; pressAt = t; popUntil = popUntilT ?? t + 100; burst = null; },
      release(t, burstUntilT, calm) {
        if (!pressed) return;
        pressed = false;
        drag = whisk = 0;
        if (!calm) burst = { t, until: Math.max(burstUntilT ?? t + BURST_MS, t + 1), transform: body.getAttribute('transform') };
      },
      // the person's pointer in page px, or null (the eyes look ahead)
      look(x, y) { gaze = x == null ? null : [x, y]; },
      get to() { return to; },
      // another colour theme (a key of THEMES)
      setTheme(name) { T = THEMES[name] || THEMES.pink; paint(); },
      // another size multiplier; the tail keeps its path
      setSize(k) { if (k > 0) SZ = k; },
      get size() { return SZ; },
      // draw the frame at t (epoch ms); returns whether it changes in the next frames
      frame(t) {
        const dt = Math.min(Math.max(last ? t - last : 16, 1), 50);
        // frames start again after a pause (the host stops them when nothing changes): blink soon
        if (t - seen > 1000 && (nextBlink < t || nextBlink > t + 900)) nextBlink = t + 150 + Math.random() * 750;
        last = seen = t;
        let [at, vel] = motion(t);
        let swing = 0;
        if (gliding) {
          advance(t);
          const moving = t < seg.s1;
          [at, vel] = moving ? hermite(seg, t) : [seg.p1, [0, 0]];
          const speed = Math.hypot(...vel), k = Math.min(1, speed / GLIDE_FAST);
          ext = k * k * (3 - 2 * k); swing = ext;
          // the nose turns to the travel; it stays so when the mouse stops
          if (speed > 0.04) aim = wrap(Math.atan2(vel[1], vel[0]) - HEADING);
          if (moving) turn += wrap(aim - turn) * (1 - Math.exp(-dt / TURN_TAU));
          rest = seg.s1 + GLIDE_PIN_MS;
          phase = moving ? 'fly' : t < rest ? 'settle' : 'rest';
        } else if (t < until) {
          phase = 'fly';
          if (Math.hypot(vel[0], vel[1]) > 0.08) aim = wrap(Math.atan2(vel[1], vel[0]) - HEADING);
          turn += wrap(aim - turn) * (1 - Math.exp(-dt / TURN_TAU));
          ext += (1 - ext) * (1 - Math.exp(-dt / EXT_TAU));
          swing = ext;
        } else if (phase === 'fly') { phase = 'settle'; landed = { ext }; }
        if (phase === 'settle' && !gliding) {
          const q = rest > until ? Math.min(1, (t - until) / (rest - until)) : 1;
          const w = q * q * (3 - 2 * q);
          ext = landed.ext * (1 - w);
          if (q >= 1) { phase = 'rest'; ext = 0; }
        }
        // larger in flight
        const s = SZ * (1 + GROW * ext);
        body.setAttribute('transform', `translate(${f2(at[0])} ${f2(at[1])}) rotate(${f2(turn * 180 / Math.PI)}) scale(${s.toFixed(3)}) translate(${f2(-TIP[0])} ${f2(-TIP[1])})`);
        // a lighter fill while it moves, then the rest colour within SETTLE_FILL ms: the change makes
        // the page paint fresh frames after the mouse stops
        const settle = phase === 'rest' ? Math.min(Math.max((t - rest) / SETTLE_FILL, 0), 1) : 0;
        const tone = T.lift.map((v, i) => lerp(v, T.rest[i], settle));
        moveTail(at, SZ * (1 + GROW * ext), swing, t);
        drawTail(SZ * (1 + GROW * ext), rgb(tone));
        // pupils: to the person's pointer, or ahead (to the nose)
        let want = [-AX[0], -AX[1]];
        if (gaze) {
          const c = world(EYE_MID, at, s), d = rot([gaze[0] - c[0], gaze[1] - c[1]], -turn), n = Math.hypot(d[0], d[1]);
          if (n > 1) want = [d[0] / n, d[1] / n];
        }
        const k = 1 - Math.exp(-dt / GAZE_TAU), goal = [want[0] * PUPIL_SHIFT, want[1] * PUPIL_SHIFT];
        pupil = [lerp(pupil[0], goal[0], k), lerp(pupil[1], goal[1], k)];
        const looking = Math.hypot(goal[0] - pupil[0], goal[1] - pupil[1]) > 0.004;
        // the eyes open wide while the button is down
        wide += ((pressed ? 1 : 0) - wide) * (1 - Math.exp(-dt / (pressed ? EYES_IN : EYES_OUT)));
        const opening = Math.abs((pressed ? 1 : 0) - wide) > 0.005;
        const bulge = (1 + BULGE * ext) * (1 + PRESS_EYES * wide);
        if (pressed || wide > 0.05) { blinkAt = -1e9; nextBlink = Math.max(nextBlink, t + 300 + Math.random() * 900); }
        else if (t >= nextBlink) { blinkAt = t; twice = Math.random() < BLINK_TWICE; nextBlink = t + BLINK_EVERY[0] + Math.random() * (BLINK_EVERY[1] - BLINK_EVERY[0]); }
        const shut = Math.max(blinkLid(t - blinkAt), twice ? blinkLid(t - blinkAt - BLINK_GAP) : 0);
        const blinking = t - blinkAt < (twice ? BLINK_GAP : 0) + 190;
        for (const { e, p, lid, x, y } of eyes) {
          e.setAttribute('transform', bulge > 1.001 ? `translate(${f2(x)} ${f2(y)}) scale(${bulge.toFixed(3)}) translate(${f2(-x)} ${f2(-y)})` : '');
          p.setAttribute('transform', `translate(${pupil[0].toFixed(3)} ${pupil[1].toFixed(3)})`);
          lid.setAttribute('display', shut > 0.01 ? 'inline' : 'none');
          if (shut > 0.01) lid.setAttribute('d', lidPath(x, y, -EYE_R + 2 * EYE_R * shut));
        }
        // whiskers: out for a moment after the press (back in by popUntil), and while the button is
        // down in flight (a drag), back in when it stops
        if (pressed && phase === 'fly') drag = Math.min(1, drag + dt / WHISKER_IN);
        const pop = pressed ? Math.min(Math.max(Math.min(t - pressAt, popUntil - t) / WHISKER_IN, 0), 1) : 0;
        if (pressed && phase === 'rest') drag = Math.max(0, drag - dt / WHISKER_IN);
        whisk = pressed ? Math.max(drag, pop) : 0;
        whiskers.forEach(([under, over], i) => { const w = WHISKERS[i], d = whisk > 0 ? whiskerPath(w.root, w.dir, w.bend, WHISKER_LEN * easeOut(whisk)) : ''; under.setAttribute('d', d); over.setAttribute('d', d); });
        // the whiskers of a release come off and fly apart, evenly round the snout, and fade
        if (burst) {
          const q = (t - burst.t) / (burst.until - burst.t);
          if (q >= 1) { burst = null; burstG.setAttribute('opacity', '0'); }
          else {
            burstG.setAttribute('transform', burst.transform || '');
            const e = easeOut(q), turnIn = Math.min(1, q / 0.3);
            flying.forEach(([under, over], i) => {
              const w = WHISKERS[i], dx = lerp(w.dir[0], w.fly[0], turnIn), dy = lerp(w.dir[1], w.fly[1], turnIn), n = Math.hypot(dx, dy) || 1;
              const dir = [dx / n, dy / n], root = [w.root[0] + w.fly[0] * BURST_FAR * e, w.root[1] + w.fly[1] * BURST_FAR * e];
              const d = whiskerPath(root, dir, w.bend * (1 - e), WHISKER_LEN * (1 - 0.45 * e));
              under.setAttribute('d', d); over.setAttribute('d', d);
            });
            burstG.setAttribute('opacity', ((1 - q) ** 1.3).toFixed(2));
          }
        }
        fill.setAttribute('fill', rgb(tone));
        if (shut > 0.01) for (const { lid } of eyes) lid.setAttribute('fill', rgb(tone));
        const busy = blinking || phase !== 'rest' || settle < 1 || !!burst || whisk > 0 || (pressed && t < popUntil) || looking || opening || (gliding && route.length > 0);
        if (!busy) last = 0;
        return busy;
      },
    };
    return api;
  }

  globalThis.DexterityMouse = { createMouse, THEMES, PINK, NAVY, SIZES, DEFAULT_SIZE };
})();

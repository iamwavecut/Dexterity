// The Dexterity mascot: the mouse of mouse.js standing up, for the panel and the project page. Its
// head is the cursor's head turned nose-down and seen from the front (the snout points at the viewer,
// so it shows shorter: FORE). Same parts, colours and outline as the cursor. No browser APIs other
// than SVG.
//
// Rig. Arms and legs have two bones each (upper arm and forearm, thigh and shin), solved by two-bone
// IK toward a hand or foot target, so elbows and knees are real joints; the bones taper. A hand moves
// on an arc round its shoulder and trails the body by HAND_LAG ms (overlap). Hands are mittens with a
// thumb, fists, a pointing finger, an "L" or a fist with a maraca; feet are long mouse feet. The hips
// can sway under a steady chest. Ears and tail follow on springs (follow-through); the eyes blink at
// random, sometimes twice.
// Clips are pose to pose: keys of a pose with an easing per segment. A hand target is a point or a
// part of the body (a knee, the chin, the forehead, the chest), solved on every frame. play() blends
// from the current pose over BLEND ms.
//
// createMascot(parent, { theme, size }) -> { play(name, t, cut), frame(t), place(x, y), setTheme(name), setSize(k) }
//   place: where the feet stand (the parent's units); size: px per body unit; t in ms. play() blends
//   from the clip before in BLEND ms; with `cut` it starts the clip at once (and again when it plays).
// CLIPS lists the clips. drawFace(parent, theme) draws only the head, for icons.
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const NAVY = '#1a2039';
  const FALLBACK = { pink: { rest: [249, 163, 192], lift: [252, 198, 216], ear: [232, 121, 159] } };
  const themes = () => globalThis.DexterityMouse?.THEMES ?? FALLBACK;
  const rgb = c => `rgb(${c.map(Math.round).join(' ')})`;
  const el = (tag, attrs, parent) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); parent?.appendChild(e); return e; };
  const f2 = v => (Math.round(v * 100) / 100).toString();
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const rotate = ([x, y], a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  const rotAround = (p, c, a) => add(c, rotate(sub(p, c), a));
  const deg = a => (a * 180) / Math.PI;
  const show = (e, on) => e.setAttribute('display', on ? 'inline' : 'none');
  const EASE = {
    io: x => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2), // slow out, slow in
    o: x => 1 - (1 - x) ** 3, // fast out, settles
    i: x => x * x * x, // gathers speed
    back: x => { const c = 1.7; return 1 + (c + 1) * (x - 1) ** 3 + c * (x - 1) ** 2; }, // overshoots, settles
    sine: x => 0.5 - 0.5 * Math.cos(Math.PI * x),
    si: x => 1 - Math.cos((Math.PI * x) / 2), // the first half of a pendulum swing
    so: x => Math.sin((Math.PI * x) / 2), // the second half
    lin: x => x,
  };

  // Head, in body units of mouse.js, y down, the head centre at 0 0.
  const FORE = 0.6;
  const HEAD = [0, 0, 1.7], NOSE = [0, 4.46 * FORE, 0.36];
  const EARS = [[-1.45, -1.3, 1.2], [1.45, -1.3, 1.2]];
  const EAR_PIVOT = [[-0.8, -0.55], [0.8, -0.55]];
  // The springs of the ears and the tail, per ms: stiffness w^2 and damping 2*zeta*w. The ears swing
  // at about 2.2 Hz, the tail at 1.4 Hz, both a little under half damped, so they overshoot once.
  const springOf = (hz, zeta) => { const w = 2 * Math.PI * hz / 1000; return [w * w, 2 * zeta * w]; };
  const [EAR_K, EAR_C] = springOf(2.2, 0.3), [TAIL_K, TAIL_C] = springOf(1.4, 0.35), SPRING_MS = 4;
  const EYES = [[-1.25, 1.41 * FORE], [1.25, 1.41 * FORE]];
  const EYE_R = 1.3, PUPIL_R = 0.62, LOOK = 0.48, OUTLINE = 1, RING = 0.3;

  const hull = (a, b) => {
    const pts = [];
    for (const [x, y, r] of [a, b]) for (let k = 0; k < 48; k++) { const q = k * Math.PI / 24; pts.push([x + r * Math.cos(q), y + r * Math.sin(q)]); }
    pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
    const half = list => { const h = []; for (const p of list) { while (h.length > 1 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
    return 'M' + half(pts).concat(half(pts.slice().reverse())).map(p => p.map(f2).join(' ')).join('L') + 'Z';
  };
  const stroke = w => ({ fill: 'none', stroke: NAVY, 'stroke-width': w, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  // the part of an eye at x y above the chord c below its centre (c from -EYE_R, open, to EYE_R, shut)
  const lid = (x, y, c) => {
    const cc = clamp(c, -EYE_R, EYE_R * 0.985), w = Math.sqrt(EYE_R ** 2 - cc ** 2);
    return `M${f2(x - w)} ${f2(y + cc)}A${EYE_R} ${EYE_R} 0 ${cc > 0 ? 1 : 0} 1 ${f2(x + w)} ${f2(y + cc)}Z`;
  };

  // The head: one outline round the union of head, snout and ears (navy strokes under the fills),
  // inner ears, eyes (white, ring, pupil, highlight), the tip of the nose. For the mascot it also has
  // eye shapes (closed, happy, half-lidded), mouths and sunglasses, all hidden until a pose shows them,
  // so the icon is the bare face; `closed` shuts the eyes (the blink frame of the toolbar icon).
  function drawFace(parent, theme = 'pink', { closed = false } = {}) {
    const T = themes()[theme] || themes().pink;
    const g = el('g', {}, parent);
    const back = el('g', { fill: NAVY, stroke: NAVY, 'stroke-width': OUTLINE, 'stroke-linejoin': 'round' }, g);
    const fill = el('g', { fill: rgb(T.rest) }, g);
    const inner = el('g', { fill: rgb(T.ear) }, g);
    el('path', { d: hull(HEAD, NOSE) }, back);
    const ears = EARS.map(([x, y, r]) => [el('circle', { cx: x, cy: y, r }, back), el('circle', { cx: x, cy: y, r }, fill), el('circle', { cx: x, cy: y, r: 0.6 }, inner)]);
    el('path', { d: hull(HEAD, NOSE) }, fill);
    // Eyes: the white, the pupil, then lids in the fur colour over them, then the ring. The upper lid
    // comes down to a chord (lid()): half-way for a bored look, all the way to close or blink; the lower
    // lid of a smile pushes up in an arch.
    const lids = [];
    const eyes = EYES.map(([x, y]) => {
      const e = el('g', {}, g);
      el('circle', { cx: f2(x), cy: f2(y), r: EYE_R, fill: '#fff' }, e);
      const p = el('g', {}, e);
      el('circle', { cx: f2(x), cy: f2(y), r: PUPIL_R, fill: NAVY }, p);
      el('circle', { cx: f2(x - 0.2), cy: f2(y - 0.22), r: 0.2, fill: '#fff' }, p);
      const w = Math.sqrt(EYE_R ** 2 - 0.3 ** 2);
      const lower = el('path', { d: `M${f2(x - w)} ${f2(y + 0.3)}Q${f2(x)} ${f2(y - 0.75)} ${f2(x + w)} ${f2(y + 0.3)}A${EYE_R} ${EYE_R} 0 0 1 ${f2(x - w)} ${f2(y + 0.3)}Z`, fill: rgb(T.rest), stroke: NAVY, 'stroke-width': 0.26, 'stroke-linejoin': 'round', display: 'none' }, e);
      const upper = el('path', { fill: rgb(T.rest), stroke: NAVY, 'stroke-width': 0.26, 'stroke-linejoin': 'round', display: 'none' }, e);
      const lash = el('path', { d: `M${f2(x - 0.75)} ${f2(y + 0.42)}Q${f2(x)} ${f2(y + 0.9)} ${f2(x + 0.75)} ${f2(y + 0.42)}`, ...stroke(0.3), display: 'none' }, e);
      el('circle', { cx: f2(x), cy: f2(y), r: EYE_R, fill: 'none', stroke: NAVY, 'stroke-width': RING }, e);
      lids.push(lower, upper);
      return { e, p, lower, upper, lash, x, y };
    });
    const nose = el('circle', { cx: NOSE[0], cy: f2(NOSE[1]), r: 0.5, fill: rgb(T.ear), stroke: NAVY, 'stroke-width': RING }, g);
    const my = NOSE[1] + 0.55; // under the nose
    const mouthG = el('g', {}, g);
    const mouths = {
      w: el('path', { d: `M-0.62 ${f2(my - 0.12)}Q-0.31 ${f2(my + 0.32)} 0 ${f2(my - 0.04)}Q0.31 ${f2(my + 0.32)} 0.62 ${f2(my - 0.12)}`, ...stroke(0.26) }, mouthG),
      smile: el('path', { d: `M-0.85 ${f2(my - 0.15)}Q0 ${f2(my + 0.75)} 0.85 ${f2(my - 0.15)}`, ...stroke(0.28) }, mouthG),
      flat: el('path', { d: `M-0.42 ${f2(my + 0.12)}L0.42 ${f2(my + 0.12)}`, ...stroke(0.26) }, mouthG),
      smug: el('path', { d: `M-0.55 ${f2(my + 0.18)}Q0.1 ${f2(my + 0.3)} 0.72 ${f2(my - 0.22)}`, ...stroke(0.28) }, mouthG),
      o: el('ellipse', { cx: 0, cy: f2(my + 0.15), rx: 0.26, ry: 0.32, fill: NAVY }, mouthG),
      open: el('g', {}, mouthG),
    };
    el('path', { d: `M-0.78 ${f2(my - 0.12)}Q0 ${f2(my + 1.45)} 0.78 ${f2(my - 0.12)}Z`, fill: NAVY, stroke: NAVY, 'stroke-width': 0.2, 'stroke-linejoin': 'round' }, mouths.open);
    const tongue = el('ellipse', { cx: 0, cy: f2(my + 0.66), rx: 0.36, ry: 0.2, fill: rgb(T.ear) }, mouths.open);
    for (const m of Object.values(mouths)) show(m, false);
    if (closed) for (const e of eyes) { e.upper.setAttribute('d', lid(e.x, e.y, EYE_R)); show(e.upper, true); show(e.lash, true); }
    // the "deal with it" sunglasses: pixel lenses with a highlight, and a bridge
    const shades = el('g', { display: 'none' }, g);
    const px = 0.42, lens = [[0, 0, 6, 1], [0, 1, 6, 1], [1, 2, 4, 1], [2, 3, 2, 1]];
    for (const s of [-1, 1]) {
      const ox = s < 0 ? -2.75 : 0.25;
      for (const [x, y, w, h] of lens) el('rect', { x: f2(ox + x * px), y: f2(-0.05 + y * px), width: f2(w * px), height: f2(h * px), fill: '#0b0d14' }, shades);
      el('rect', { x: f2(ox + 1 * px), y: f2(-0.05 + 1 * px), width: f2(px), height: f2(px), fill: '#fff' }, shades);
    }
    el('rect', { x: -0.3, y: f2(-0.05), width: 0.6, height: f2(px), fill: '#0b0d14' }, shades);
    return {
      g, ears, eyes, nose, mouths, shades,
      paint(t) { fill.setAttribute('fill', rgb(t.rest)); inner.setAttribute('fill', rgb(t.ear)); nose.setAttribute('fill', rgb(t.ear)); tongue.setAttribute('fill', rgb(t.ear)); for (const l of lids) l.setAttribute('fill', rgb(t.rest)); },
    };
  }

  // Skeleton, in body units; the ground at y 0, up is negative.
  const TORSO = 'M0 -2.05C0.95 -2.05 1.55 -1.25 1.72 -0.1C1.9 1.1 1.2 2 0 2C-1.2 2 -1.9 1.1 -1.72 -0.1C-1.55 -1.25 -0.95 -2.05 0 -2.05Z';
  const HIP_TO_TORSO = 1.55, NECK = 4.15;
  const SHOULDER = [1.25, -1.2], HIP = [0.85, 1.55]; // from the torso centre, right side
  const UPPER = 1.8, FOREARM = 1.7, THIGH = 2.0, SHIN = 1.95;
  const ARM_W = [0.46, 0.38], LEG_W = [0.52, 0.44], RIM = 0.44; // bone widths and the navy rim
  const STAND = 4.05, ANKLE = 0.3; // hip height standing, ankle above the ground
  const HAND_LAG = 45, BLEND = 260;

  // Two-bone IK: the joint between j and e (bone lengths a, b). The joint bends to the side of `out`
  // by k: 1 full to that side, -1 full to the other, 0 toward the viewer, where it shows on the line
  // from j to e. So a knee that turns from out to in passes through the front, without a jump.
  function solve(j, e, a, b, out, k) {
    const v = sub(e, j);
    let d = Math.hypot(...v) || 1e-6;
    const u = [v[0] / d, v[1] / d];
    const reach = (a + b) * 0.999;
    if (d > reach) { d = reach; e = add(j, [u[0] * d, u[1] * d]); }
    d = Math.max(d, Math.abs(a - b) + 1e-3);
    const along = (a * a + d * d - b * b) / (2 * d), h = Math.sqrt(Math.max(0, a * a - along * along));
    let n = [-u[1], u[0]];
    if (n[0] * out[0] + n[1] * out[1] < 0) n = [-n[0], -n[1]];
    const kk = clamp(k, -1, 1);
    return { joint: add(j, [u[0] * along + n[0] * h * kk, u[1] * along + n[1] * h * kk]), end: e };
  }

  // A pose. Numbers blend; the fields in STEP switch at a key.
  //   x, y: shift of the whole figure (y < 0 is a hop); hip: hip height; sway: the hips move aside
  //   under a steady chest; lean: torso rotation about the hips (rad); squash: torso height factor
  //   (the width keeps the area); drop: the head sinks (a nod); turn: -1..1 turns the chest and head aside; head: head tilt (rad);
  //   look: pupils (-1..1); eyes: open | half | wide | happy | closed; mouth: w | smile | open | o |
  //   flat | smug | none; shades: 0..1 (sunglasses on).
  //   footL, footR: [x, y, toe angle] (toe angle > 0 points the toes down); knee: bend side per leg
  //   (1 out, -1 in); handL, handR: [x, y] from the feet's centre, or a part of the body
  //   { at: knee | chin | forehead | chest | shoulder | hip | side | spin, side: 'L' | 'R', d: [dx, dy] }
  //   (the side defaults to the hand's own; spin circles c with radii r once per `period` ms);
  //   elbow: bend side per arm (1 out and down, -1 in); grip: mitt | fist | point | L | maraca per hand;
  //   armZ: front | back per arm; blink: false stops the random blinks.
  const BASE = {
    x: 0, y: 0, hip: STAND, sway: 0, lean: 0, drop: 0, squash: 1, turn: 0, head: 0, look: [0, 0.1], eyes: 'open', mouth: 'w', shades: 0,
    footL: [-1.1, 0, 0], footR: [1.1, 0, 0], knee: [1, 1],
    handL: { at: 'side' }, handR: { at: 'side' }, elbow: [1, 1], grip: ['mitt', 'mitt'], armZ: ['front', 'front'], blink: true,
  };
  const NUM = ['x', 'y', 'hip', 'sway', 'lean', 'drop', 'squash', 'turn', 'head', 'shades'];
  const VEC = ['look', 'footL', 'footR', 'knee', 'elbow'];
  const STEP = ['eyes', 'mouth', 'grip', 'armZ', 'blink'];
  // the same pose seen in a mirror; side(s, p) is p for s > 0 and its mirror image for s < 0
  const flipHand = h => (Array.isArray(h) ? [-h[0], h[1]] : { ...h, side: h.side && (h.side === 'L' ? 'R' : 'L'), d: h.d && [-h.d[0], h.d[1]], c: h.c && [-h.c[0], h.c[1]] });
  const mirror = p => {
    const m = {};
    for (const [k, v] of Object.entries(p)) {
      if (['x', 'sway', 'lean', 'turn', 'head'].includes(k)) m[k] = -v;
      else if (k === 'look') m[k] = [-v[0], v[1]];
      else if (k === 'footL' || k === 'footR') m[k === 'footL' ? 'footR' : 'footL'] = [-v[0], v[1], v[2]];
      else if (k === 'handL' || k === 'handR') m[k === 'handL' ? 'handR' : 'handL'] = flipHand(v);
      else if (['knee', 'elbow', 'grip', 'armZ'].includes(k)) m[k] = [v[1], v[0]];
      else m[k] = v;
    }
    return m;
  };
  const side = (s, p) => (s > 0 ? p : mirror(p));

  // Clips: len (ms of one loop), keys [at (0..1 of the loop), pose, easing to the next key], fx (extra
  // drawings: dots, zz, bubble, keys, notes, lasso, sweat), intro (ms over which the sunglasses come
  // down), next (the clip that follows one loop; without it the clip repeats).
  const C = {};

  // Hello: a dip, the right arm swings up, the forearm waves from the elbow three times.
  C.hello = { len: 2600, keys: [
    [0, { mouth: 'w' }, 'io'],
    [0.07, { squash: 0.93, hip: 3.85, handR: { at: 'side', d: [-0.2, -0.3] }, mouth: 'smile', eyes: 'happy' }, 'back'],
    [0.18, { squash: 1.04, lean: -0.05, head: 0.1, handR: [3.2, -9.2], mouth: 'open', eyes: 'happy', handL: { at: 'side', d: [-0.15, 0] } }, 'sine'],
    [0.28, { lean: -0.05, head: 0.06, handR: [2.1, -9.1], mouth: 'open', look: [0.1, 0] }, 'sine'],
    [0.38, { lean: -0.05, head: 0.1, handR: [3.2, -9.2], mouth: 'smile', look: [0.1, 0] }, 'sine'],
    [0.48, { lean: -0.05, head: 0.06, handR: [2.1, -9.1], mouth: 'smile', look: [0.1, 0] }, 'sine'],
    [0.58, { lean: -0.05, head: 0.1, handR: [3.2, -9.2], mouth: 'smile', look: [0.1, 0] }, 'io'],
    [0.74, { mouth: 'smile' }, 'io'],
    [0.9, { mouth: 'w' }, 'io'],
  ] };

  // Idle: relaxed arms, the weight shifts, a look to each side; then hands on the hips and a toe taps.
  const idle = p => ({ handL: { at: 'side', d: [0.1, 0] }, handR: { at: 'side', d: [-0.1, 0] }, ...p });
  const akimbo = p => ({ handL: { at: 'hip', d: [-0.35, -0.45] }, handR: { at: 'hip', d: [0.35, -0.45] }, elbow: [1, 1], grip: ['fist', 'fist'], ...p });
  C.wait = { len: 7200, keys: [
    [0, idle({ sway: 0.25 }), 'io'],
    [0.12, idle({ sway: 0.25, look: [-0.85, 0], head: -0.06 }), 'io'],
    [0.26, idle({ sway: 0.2, look: [-0.85, 0], head: -0.06 }), 'io'],
    [0.34, idle({ sway: -0.25, look: [0.85, 0], head: 0.06 }), 'io'],
    [0.48, idle({ sway: -0.25, look: [0.85, 0], head: 0.06 }), 'io'],
    [0.52, akimbo({ sway: -0.25, look: [0, 0.15], squash: 1.03 }), 'o'],
    [0.59, akimbo({ sway: -0.25, footR: [1.1, 0, -0.5], mouth: 'flat', eyes: 'half' }), 'i'],
    [0.63, akimbo({ sway: -0.25, eyes: 'half' }), 'o'],
    [0.67, akimbo({ sway: -0.25, footR: [1.1, 0, -0.5], mouth: 'flat', eyes: 'half' }), 'i'],
    [0.71, akimbo({ sway: -0.25, eyes: 'half' }), 'o'],
    [0.75, akimbo({ sway: -0.25, footR: [1.1, 0, -0.5], mouth: 'flat', eyes: 'half' }), 'i'],
    [0.79, akimbo({ sway: -0.25, mouth: 'flat', eyes: 'half' }), 'io'],
    [0.92, idle({ sway: 0.1 }), 'io'],
  ] };

  // Think: the hand under the snout, the other arm holds that elbow, eyes up, dots come and go.
  const think = p => ({ handR: { at: 'chin', d: [0.25, 0.3] }, grip: ['mitt', 'point'], handL: [1.55, -5.1], elbow: [1, 1], look: [-0.55, -0.85], head: -0.12, mouth: 'flat', ...p });
  C.think = { len: 4400, fx: ['dots'], keys: [
    [0, think({}), 'sine'],
    [0.22, think({ head: -0.16, footL: [-1.1, 0, -0.45] }), 'sine'],
    [0.3, think({}), 'sine'],
    [0.5, think({ look: [-0.25, -0.9], head: -0.08, mouth: 'smug' }), 'sine'],
    [0.72, think({ head: -0.16, footL: [-1.1, 0, -0.45], mouth: 'smug' }), 'sine'],
    [0.8, think({}), 'sine'],
  ] };

  // Typing on a keyboard in front of the belly.
  const typing = (l, r) => ({ handL: [-0.8, l ? -4.95 : -4.6], handR: [0.8, r ? -4.95 : -4.6], elbow: [1, 1], look: [0, 0.9], head: 0.05, mouth: 'flat', hip: 3.95 });
  C.typing = { len: 420, fx: ['keys'], keys: [
    [0, typing(true, false), 'o'], [0.25, typing(false, false), 'i'], [0.5, typing(false, true), 'o'], [0.75, typing(false, false), 'i'],
  ] };

  // Sleep: asleep on its feet, slumped, arms limp, the head nods with each breath, a bubble from the
  // nose, z's.
  const doze = p => ({ hip: 3.75, footL: [-1.25, 0, 0], footR: [1.25, 0, 0], handL: { at: 'side', d: [0.45, 0.2] }, handR: { at: 'side', d: [-0.45, 0.2] }, elbow: [1, 1], eyes: 'closed', mouth: 'o', blink: false, lean: 0.04, ...p });
  C.sleep = { len: 4200, fx: ['zz', 'bubble'], keys: [
    [0, doze({ drop: 0.35, head: 0.16, squash: 0.97 }), 'sine'],
    [0.5, doze({ drop: 0.8, head: 0.26, squash: 1.03, hip: 3.7 }), 'sine'],
  ] };

  // Facepalm: a drop in the shoulders, the hand to the forehead, a sigh, a sweat drop.
  C.facepalm = { len: 3000, fx: ['sweat'], keys: [
    [0, { mouth: 'flat', eyes: 'half' }, 'io'],
    [0.08, { squash: 0.92, handR: [2.2, -6.0], mouth: 'flat', eyes: 'half' }, 'back'],
    [0.2, { handR: { at: 'forehead', d: [0.2, 0.75] }, head: 0.22, lean: 0.05, squash: 0.9, hip: 3.85, eyes: 'closed', mouth: 'flat' }, 'lin'],
    [0.42, { handR: { at: 'forehead', d: [0.2, 0.75] }, head: 0.26, lean: 0.06, squash: 0.88, hip: 3.8, eyes: 'closed', mouth: 'o' }, 'sine'],
    [0.66, { handR: { at: 'forehead', d: [0.2, 0.75] }, head: 0.22, lean: 0.05, squash: 0.9, hip: 3.85, eyes: 'closed', mouth: 'flat' }, 'io'],
    [0.82, { head: 0.08, eyes: 'half', look: [0, 0.6], mouth: 'flat' }, 'io'],
  ] };

  // Charleston "bee's knees": hands on the knees; as the knees close the hands swap knees, so when
  // they open again the arms are crossed and the knees seem to have passed through each other.
  const knees = (open, crossed, p = {}) => ({
    hip: open ? 3.0 : 3.2, knee: open ? [1, 1] : [-0.8, -0.8], footL: [-1.35, 0, 0], footR: [1.35, 0, 0],
    handL: { at: 'knee', side: crossed ? 'R' : 'L', d: [0, -0.35] }, handR: { at: 'knee', side: crossed ? 'L' : 'R', d: [0, -0.35] },
    elbow: [1, 1], squash: open ? 0.95 : 1.02, mouth: 'open', ...p,
  });
  const kneesCycle = (at, len, extra = () => ({})) => [
    [at, knees(true, false, { look: [-0.4, 0], head: 0.07, ...extra(0) }), 'sine'],
    [at + len / 4, knees(false, true, { look: [0, 0], ...extra(1) }), 'sine'],
    [at + len / 2, knees(true, true, { look: [0.4, 0], head: -0.07, eyes: 'happy', ...extra(2) }), 'sine'],
    [at + 3 * len / 4, knees(false, false, { look: [0, 0], ...extra(3) }), 'sine'],
  ];
  C.beesKnees = { len: 1300, fx: ['notes'], keys: kneesCycle(0, 1) };

  // The kids' party dance: arms to the left, arms to the right, twice, then hands on your knees.
  const armsTo = s => side(s, { x: 0.35, sway: 0.2, lean: 0.08, head: 0.1, footL: [-0.9, 0, 0], footR: [1.5, 0, 0], handR: [3.75, -6.45], handL: [1.25, -6.05], elbow: [-1, -1], grip: ['point', 'point'], look: [0.9, 0], mouth: 'open' });
  const swing = (at, s, dur) => [[at, armsTo(s), 'lin'], [at + dur * 0.55, armsTo(s), 'back']];
  C.chacha = { len: 4000, fx: ['notes'], keys: [
    [0, { mouth: 'smile', squash: 0.94, hip: 3.85 }, 'back'],
    ...swing(0.05, -1, 0.1), ...swing(0.15, 1, 0.1), ...swing(0.25, -1, 0.1), ...swing(0.35, 1, 0.1),
    ...kneesCycle(0.48, 0.24), ...kneesCycle(0.72, 0.24),
    [0.97, { mouth: 'smile', squash: 0.94, hip: 3.85 }, 'io'],
  ] };

  // Floss, in six swings (wikiHow, after the choreographer Lex Everett). Straight arms swing like a
  // pendulum, the hips swing the other way between them, the chest stays still:
  //   1, 2  left, right: the left arm in front of the hips, the right one behind
  //   3     both arms sweep low in front of the body to the left
  //   4, 5  right, left: the right arm in front, the left one behind
  //   6     both arms sweep in front to the right
  // An arm goes behind the back or comes out only at its own side, where its hand is clear of the hip.
  const flossEnd = (s, armZ) => side(s, { sway: -0.9, turn: -0.15, hip: 3.95, head: -0.04, handL: [1.3, -4.35], handR: [3.75, -4.35], grip: ['fist', 'fist'], eyes: 'half', mouth: 'flat', look: [0, 0.2], armZ: s > 0 ? armZ : [armZ[1], armZ[0]] });
  const flossMid = armZ => ({ hip: 3.8, handL: [-1.15, -3.4], handR: [1.15, -3.4], grip: ['fist', 'fist'], eyes: 'half', mouth: 'flat', look: [0, 0.2], armZ });
  const LEFT_FRONT = ['front', 'back'], RIGHT_FRONT = ['back', 'front'], BOTH = ['front', 'front']; // armZ: [left, right]
  const floss = [];
  [[1, LEFT_FRONT], [-1, LEFT_FRONT], [1, BOTH], [-1, RIGHT_FRONT], [1, RIGHT_FRONT], [-1, BOTH]].forEach(([s, z], i) => {
    floss.push([i / 6, flossEnd(s, z), 'si'], [i / 6 + 1 / 12, flossMid(z), 'so']);
  });
  C.floss = { len: 2000, keys: floss };

  // Horse riding: half squat, fists crossed at the wrists as on the reins, a hop from foot to foot
  // (R R L L); in the second bar the right hand swings a lasso. The sunglasses come down.
  const reins = (down, p = {}) => ({ hip: down ? 3.05 : 3.35, squash: down ? 0.95 : 1.03, footL: [-1.45, 0, 0], footR: [1.45, 0, 0], shades: 1, mouth: 'smug', grip: ['fist', 'fist'], handL: [0.45, down ? -5.0 : -5.3], handR: [-0.45, down ? -5.1 : -5.4], elbow: [1, 1], ...p });
  const lift = s => side(s, { footR: [1.3, -1.1, 0.3], footL: [-1.45, 0, 0], y: -0.35, lean: 0.06 });
  const spin = { handR: { at: 'spin', c: [1.1, -11.2], r: [1.1, 0.4], period: 600 } };
  const ride = [];
  [1, 1, -1, -1, 1, 1, -1, -1].forEach((s, i) => {
    const lasso = i >= 4 ? spin : {};
    ride.push([i / 8, reins(false, { ...lift(s), ...lasso }), 'o'], [i / 8 + 1 / 16, reins(true, lasso), 'i']);
  });
  C.horse = { len: 3200, intro: 900, fx: ['lasso'], keys: ride };

  // Carlton: a step to a side, that arm swings up, the other fist comes to the chest; between the
  // steps both arms swing down across. Big smile.
  const carl = s => side(s, { x: 0.55, sway: 0.15, lean: 0.12, head: 0.16, footL: [-0.7, 0, 0], footR: [1.7, 0, 0], handR: [3.6, -10.2], handL: { at: 'chest', side: 'R', d: [-0.3, 0.2] }, grip: ['mitt', 'fist'], eyes: 'happy', mouth: 'open', look: [0.4, 0] });
  const across = s => side(s, { hip: 3.75, squash: 0.94, handR: [1.9, -4.0], handL: [0.9, -3.9], elbow: [-1, -1], mouth: 'smile', look: [0.3, 0.1], head: 0.06 });
  C.carlton = { len: 1800, fx: ['notes'], keys: [
    [0, carl(1), 'lin'], [0.12, carl(1), 'back'], [0.25, across(-1), 'back'], [0.5, carl(-1), 'lin'], [0.62, carl(-1), 'back'], [0.75, across(1), 'back'],
  ] };

  // Hype: hop on one leg kicking the other out, a fist pumps the air; then both fists pull down like
  // ski poles, on the other leg.
  const hypeUp = { y: -0.75, squash: 1.06, footR: [1.0, -1.6, 0.2], footL: [-0.9, 0, 0], handR: [2.0, -10.6], handL: { at: 'chest', d: [-0.5, 0.5] }, grip: ['fist', 'fist'], mouth: 'open', lean: 0.05 };
  const hypeDown = { y: 0, squash: 0.92, hip: 3.8, footR: [2.1, -0.9, 0.6], footL: [-0.9, 0, 0], handR: [1.6, -7.6], handL: { at: 'chest', d: [-0.5, 0.5] }, grip: ['fist', 'fist'], mouth: 'smile', lean: -0.04 };
  const skiUp = { y: -0.75, squash: 1.06, footL: [-1.0, -1.6, 0.2], footR: [0.9, 0, 0], handL: [-2.4, -9.2], handR: [2.4, -9.2], grip: ['fist', 'fist'], mouth: 'open', eyes: 'happy' };
  const skiDown = { y: 0, squash: 0.92, hip: 3.8, footL: [-2.1, -0.9, 0.6], footR: [0.9, 0, 0], handL: [-2.3, -4.2], handR: [2.3, -4.2], grip: ['fist', 'fist'], mouth: 'smile', eyes: 'happy' };
  C.hype = { len: 1600, fx: ['notes'], keys: [
    [0, hypeUp, 'o'], [0.125, hypeDown, 'i'], [0.25, hypeUp, 'o'], [0.375, hypeDown, 'i'],
    [0.5, skiUp, 'o'], [0.625, skiDown, 'i'], [0.75, skiUp, 'o'], [0.875, skiDown, 'i'],
  ] };

  // Dab: a crouch, then the face goes into the crook of the left elbow while the right arm points up
  // and out; a hold. The sunglasses come down on the first one.
  const dab = { shades: 1, lean: 0.08, drop: 0.9, head: 0.3, x: -0.2, hip: 3.9, handR: [4.8, -10.3], handL: [1.5, -8.2], elbow: [-1, 1], grip: ['mitt', 'mitt'], eyes: 'closed', mouth: 'smug', squash: 1.0 };
  C.dab = { len: 2400, intro: 700, keys: [
    [0, { shades: 1, mouth: 'smug' }, 'io'],
    [0.1, { shades: 1, squash: 0.9, hip: 3.7, handL: [-1.4, -5.3], handR: [1.4, -5.3], elbow: [1, 1], grip: ['fist', 'fist'], mouth: 'smug', head: -0.1 }, 'back'],
    [0.2, dab, 'lin'],
    [0.7, { ...dab, head: 0.46 }, 'io'],
    [0.86, { shades: 1, mouth: 'smug' }, 'io'],
  ] };

  // Maraca hop: side to side with both arms up, the maracas shake on every beat.
  const mar = (s, up) => side(s, { x: up ? 0 : 0.6, y: up ? -0.9 : 0, squash: up ? 1.07 : 0.92, hip: up ? STAND : 3.8, sway: up ? 0 : 0.3, lean: up ? 0 : 0.1,
    handL: up ? [-2.5, -10.2] : [-2.8, -9.4], handR: up ? [2.8, -9.4] : [2.5, -10.2], grip: ['maraca', 'maraca'], elbow: [1, 1], mouth: 'open', eyes: 'happy', footL: [-1.1, up ? -0.3 : 0, 0], footR: [1.1, up ? -0.3 : 0, 0] });
  C.banana = { len: 1000, fx: ['notes'], keys: [
    [0, mar(-1, false), 'o'], [0.25, mar(-1, true), 'i'], [0.5, mar(1, false), 'o'], [0.75, mar(1, true), 'i'],
  ] };

  // Take the L: an "L" on the forehead, a hop from leg to leg kicking out, smug.
  const ell = (kick, up) => ({ handR: { at: 'forehead', d: [0.3, -0.25] }, grip: ['mitt', 'L'], elbow: [1, 1], y: up ? -0.7 : 0, squash: up ? 1.05 : 0.93, hip: up ? STAND : 3.8,
    footL: up && kick < 0 ? [-2.0, -1.0, 0.5] : [-1.1, 0, 0], footR: up && kick > 0 ? [2.0, -1.0, 0.5] : [1.1, 0, 0], mouth: 'smug', eyes: 'half', look: [0.3 * -kick, 0], lean: up ? -0.08 * kick : 0 });
  C.takeTheL = { len: 1000, keys: [[0, ell(-1, true), 'o'], [0.25, ell(-1, false), 'i'], [0.5, ell(1, true), 'o'], [0.75, ell(1, false), 'i']] };

  for (const c of Object.values(C)) c.keys = c.keys.map(([a, p, e]) => [a, { ...BASE, ...p }, e]);

  // a blended pose: numbers mixed, step fields from A until `stepAt`, hand targets as weighted lists
  const wrap = p => ({ ...p, hands: [[{ h: p.handL, w: 1 }], [{ h: p.handR, w: 1 }]] });
  function mixPose(a, b, k, stepAt = 1) {
    const A = a.hands ? a : wrap(a), B = b.hands ? b : wrap(b);
    const P = { hands: [0, 1].map(i => [...A.hands[i].map(h => ({ h: h.h, w: h.w * (1 - k) })), ...B.hands[i].map(h => ({ h: h.h, w: h.w * k }))].filter(h => h.w > 1e-4)) };
    for (const f of NUM) P[f] = lerp(A[f], B[f], k);
    for (const f of VEC) P[f] = A[f].map((v, i) => lerp(v, B[f][i], k));
    for (const f of STEP) P[f] = k < stepAt ? A[f] : B[f];
    return P;
  }
  // the pose of a clip `local` ms in: the two keys round it and the eased position between them
  function clipPose(c, local) {
    const u = (local % c.len) / c.len;
    let i = c.keys.length - 1;
    for (let k = 0; k < c.keys.length; k++) if (c.keys[k][0] <= u) i = k;
    const [a0, p0, ease] = c.keys[i];
    const [a1raw, p1] = c.keys[(i + 1) % c.keys.length];
    const a1 = a1raw <= a0 ? a1raw + 1 : a1raw;
    const uu = u < a0 ? u + 1 : u;
    return mixPose(p0, p1, EASE[ease]((uu - a0) / (a1 - a0)));
  }

  function createMascot(parent, { theme = 'pink', size = 10 } = {}) {
    let T = themes()[theme] || themes().pink;
    let place = [0, 0];
    let cur = { name: 'wait', since: 0 }, prev = null;
    const g = el('g', {}, parent);
    const fills = [], cores = [];
    const F = e => (fills.push(e), e), K = e => (cores.push(e), e);
    const limb = (into, w) => ({
      rims: [0, 1].map(i => el('path', { ...stroke(w[i] + RIM), 'stroke-linejoin': 'miter' }, into)),
      cores: [0, 1].map(i => K(el('path', { fill: 'none', 'stroke-width': w[i], 'stroke-linecap': 'round' }, into))),
    });
    const fxBack = el('g', {}, g);
    const tail = [el('path', stroke(0.42 + RIM), g), K(el('path', { fill: 'none', 'stroke-width': 0.42, 'stroke-linecap': 'round' }, g))];
    const backArms = el('g', {}, g);
    const legsG = el('g', {}, g);
    const legs = [0, 1].map(() => limb(legsG, LEG_W));
    // a long mouse foot, the toes toward +x, the ankle at 0 0
    const feet = [0, 1].map(() => {
      const f = el('g', {}, legsG);
      F(el('path', { d: 'M-0.32 -0.3C0.1 -0.46 0.72 -0.44 1.02 -0.22C1.22 -0.06 1.14 0.22 0.86 0.26L-0.2 0.26C-0.5 0.26 -0.58 -0.18 -0.32 -0.3Z', stroke: NAVY, 'stroke-width': RIM, 'paint-order': 'stroke', 'stroke-linejoin': 'round' }, f));
      el('path', { d: 'M0.72 -0.06L0.98 -0.02M0.7 0.1L0.94 0.14', ...stroke(0.1) }, f);
      return f;
    });
    const torso = F(el('path', { d: TORSO, stroke: NAVY, 'stroke-width': OUTLINE, 'paint-order': 'stroke', 'stroke-linejoin': 'round' }, g));
    const belly = el('ellipse', { rx: 1.05, ry: 1.25 }, g);
    const headG = el('g', {}, g);
    const face = drawFace(headG, theme);
    const bubble = el('circle', { fill: 'rgb(214 236 255 / 0.75)', stroke: NAVY, 'stroke-width': 0.14, display: 'none' }, headG);
    // the keyboard for typing: a navy bar with two rows of keys
    const keyboard = el('g', { display: 'none' }, g);
    el('rect', { x: -2.3, y: -0.45, width: 4.6, height: 0.9, rx: 0.25, fill: NAVY }, keyboard);
    for (let r = 0; r < 2; r++) for (let c = 0; c < 9; c++) el('rect', { x: f2(-2.05 + c * 0.46), y: f2(-0.3 + r * 0.36), width: 0.34, height: 0.24, rx: 0.06, fill: '#f6f1ec' }, keyboard);
    const frontArms = el('g', {}, g);
    const fxFront = el('g', {}, g);
    const hs = { stroke: NAVY, 'stroke-width': RIM, 'paint-order': 'stroke', 'stroke-linejoin': 'round' };
    const fist = into => {
      F(el('path', { d: 'M-0.02 -0.3C0.3 -0.42 0.62 -0.4 0.72 -0.2C0.8 0 0.76 0.24 0.62 0.32C0.42 0.42 0.1 0.38 -0.02 0.3C-0.14 0.15 -0.14 -0.2 -0.02 -0.3Z', ...hs }, into));
      el('path', { d: 'M0.58 -0.12L0.72 -0.1M0.58 0.1L0.72 0.12M0.16 -0.24Q0.42 -0.08 0.34 0.16', ...stroke(0.08) }, into);
    };
    const finger = (into, d) => { el('path', { d, ...stroke(0.24 + RIM) }, into); K(el('path', { d, fill: 'none', 'stroke-width': 0.24, 'stroke-linecap': 'round' }, into)); };
    // an arm: two bones in the arm's layer and a hand. Hand space: the wrist at 0 0, +x toward the
    // fingertips, the thumb at -y.
    const marHeads = [];
    const arms = [0, 1].map(() => {
      const wrap = el('g', {}, frontArms);
      const bones = limb(wrap, ARM_W);
      const hand = el('g', {}, wrap);
      const grips = { mitt: el('g', {}, hand), fist: el('g', {}, hand), point: el('g', {}, hand), L: el('g', {}, hand), maraca: el('g', {}, hand) };
      F(el('ellipse', { cx: 0.34, cy: -0.4, rx: 0.27, ry: 0.15, transform: 'rotate(-38 0.34 -0.4)', ...hs }, grips.mitt));
      F(el('path', { d: 'M0.02 -0.3C0.36 -0.44 0.82 -0.42 0.98 -0.18C1.08 -0.02 1.05 0.17 0.92 0.27C0.7 0.41 0.3 0.39 0.03 0.29C-0.12 0.2 -0.12 -0.22 0.02 -0.3Z', ...hs }, grips.mitt));
      el('path', { d: 'M0.62 -0.12L0.97 -0.1M0.62 0.1L0.94 0.13', ...stroke(0.08) }, grips.mitt);
      finger(grips.point, 'M0.55 -0.18L1.22 -0.2');
      fist(grips.point);
      // L, in screen space: the index finger up, the thumb out to the right
      finger(grips.L, 'M0.22 -0.3L0.22 -1.15M0.6 0.02L1.2 0.02');
      fist(grips.L);
      fist(grips.fist);
      // a maraca: the handle in the fist, the head beyond the knuckles
      el('path', { d: 'M0.5 0L1.25 0', ...stroke(0.22) }, grips.maraca);
      marHeads.push(el('ellipse', { cx: 1.75, cy: 0, rx: 0.58, ry: 0.46, ...hs }, grips.maraca));
      el('path', { d: 'M1.55 -0.42Q1.4 0 1.55 0.42M1.95 -0.42Q2.1 0 1.95 0.42', ...stroke(0.09) }, grips.maraca);
      fist(grips.maraca);
      return { wrap, bones, hand, grips };
    });
    // effects
    const fx = {
      dots: el('g', { display: 'none' }, fxFront),
      zz: el('g', { display: 'none', 'font-family': 'system-ui, sans-serif', 'font-weight': '800', fill: NAVY }, fxFront),
      notes: el('g', { display: 'none', 'font-family': 'system-ui, sans-serif', 'font-weight': '700', fill: NAVY }, fxFront),
      sweat: el('path', { d: 'M0 -0.7C0.35 -0.2 0.5 0.05 0.5 0.25A0.5 0.5 0 0 1 -0.5 0.25C-0.5 0.05 -0.35 -0.2 0 -0.7Z', fill: 'rgb(150 205 255)', stroke: NAVY, 'stroke-width': 0.16, display: 'none' }, fxFront),
      lasso: el('g', { display: 'none' }, fxFront),
    };
    const dots = [0, 1, 2].map(i => el('circle', { r: 0.32 + 0.1 * i, fill: '#fff', stroke: NAVY, 'stroke-width': 0.16 }, fx.dots));
    const zs = [0, 1, 2].map(i => el('text', { 'font-size': f2(0.9 + 0.35 * i) }, fx.zz));
    const notes = [0, 1].map(i => { const n = el('text', { 'font-size': 1.5 }, fx.notes); n.textContent = i ? '♫' : '♪'; return n; });
    zs.forEach(z => { z.textContent = 'z'; });
    const rope = el('ellipse', { rx: 1.6, ry: 0.42, fill: 'none', stroke: NAVY, 'stroke-width': 0.18 }, fx.lasso);
    const ropeLine = el('path', { fill: 'none', stroke: NAVY, 'stroke-width': 0.14 }, fx.lasso);

    function paint() {
      const rest = rgb(T.rest);
      for (const e of fills) e.setAttribute('fill', rest);
      for (const e of cores) e.setAttribute('stroke', rest);
      for (const e of marHeads) e.setAttribute('fill', rgb(T.ear));
      belly.setAttribute('fill', rgb(T.lift ?? T.rest));
      face.paint(T);
    }
    paint();

    // the ears and the tail on springs, and the random blink
    const spring = { ear: [0, 0], earV: [0, 0], tail: 0, tailV: 0, last: null, prevHead: 0, prevX: 0 };
    let nextBlink = 1400, blinkStart = -1e9, double = false;
    const blinkAmount = t => {
      if (t < blinkStart) { nextBlink = t + 800; blinkStart = -1e9; }
      if (t >= nextBlink) { blinkStart = t; double = Math.random() < 0.25; nextBlink = t + 2200 + Math.random() * 2800; }
      const one = x => (x < 0 ? 0 : x < 55 ? x / 55 : x < 95 ? 1 : x < 190 ? 1 - (x - 95) / 95 : 0);
      return Math.max(one(t - blinkStart), double ? one(t - blinkStart - 240) : 0);
    };

    // the pose at t: the current clip, blended from the one before for BLEND ms
    function poseAt(t) {
      const c = C[cur.name];
      const P = clipPose(c, Math.max(0, t - cur.since));
      if (!prev) return P;
      const k = clamp((t - cur.since) / BLEND, 0, 1);
      if (k >= 1) return P;
      return mixPose(clipPose(C[prev.name], Math.max(0, t - prev.since)), P, EASE.io(k), 0.5);
    }

    function frame(t) {
      const c0 = C[cur.name];
      if (c0.next && t - cur.since >= c0.len) { prev = cur; cur = { name: c0.next, since: cur.since + c0.len }; }
      if (prev && t - cur.since >= BLEND + HAND_LAG) prev = null;
      const clip = C[cur.name];
      const P = poseAt(t);
      const H = poseAt(t - HAND_LAG); // the hands trail the body
      const introK = clip.intro ? EASE.o(clamp((t - cur.since) / clip.intro, 0, 1)) : 1;
      const shades = P.shades * introK;
      const squash = P.squash * (1 + 0.012 * Math.sin(t * TAU / 2800)); // breathing
      // torso
      const root = [P.x, P.y];
      const hipC = add(root, [P.sway, -P.hip]);
      const lean = P.lean - 0.3 * P.sway; // the chest stays over the feet
      const sx = (1 / Math.sqrt(squash)) * (1 - 0.1 * Math.abs(P.turn));
      const tc0 = add(hipC, [0, -HIP_TO_TORSO * squash]);
      const local = ([x, y]) => rotAround(add(tc0, [x * sx + 0.35 * P.turn * (y < 0 ? 1 : 0.4), y * squash]), hipC, lean);
      const tc = local([0, 0]);
      const shoulders = [-1, 1].map(s => local([s * SHOULDER[0], SHOULDER[1]]));
      const hips = [-1, 1].map(s => local([s * HIP[0], HIP[1]]));
      const headC = local([0.4 * P.turn, -NECK + P.drop]);
      const headAng = lean + P.head;
      const chest = local([0, -0.5]);
      const bone = (l, pts) => { for (let i = 0; i < 2; i++) { const d = `M${f2(pts[i][0])} ${f2(pts[i][1])}L${f2(pts[i + 1][0])} ${f2(pts[i + 1][1])}`; l.rims[i].setAttribute('d', d); l.cores[i].setAttribute('d', d); } };
      // legs
      const kneesAt = [];
      [P.footL, P.footR].forEach((f, i) => {
        const s = i ? 1 : -1;
        const { joint, end } = solve(hips[i], add(root, [f[0], f[1] - ANKLE]), THIGH, SHIN, [s, -0.35], P.knee[i]);
        bone(legs[i], [hips[i], joint, end]);
        kneesAt.push(joint);
        feet[i].setAttribute('transform', `translate(${f2(end[0])} ${f2(end[1])}) rotate(${f2(s * deg(f[2]))}) scale(${s} 1)`);
      });
      // hands: each target is solved on the body, then the targets blend on arcs round the shoulder
      const target = (h, i) => {
        if (Array.isArray(h)) return add(root, h);
        const si = h.side ? (h.side === 'L' ? 0 : 1) : i, s = si ? 1 : -1, d = h.d || [0, 0];
        if (h.at === 'spin') { const q = TAU * t / h.period; return add(root, [h.c[0] + h.r[0] * Math.cos(q), h.c[1] + h.r[1] * Math.sin(q)]); }
        const base = h.at === 'knee' ? kneesAt[si]
          : h.at === 'chin' ? add(headC, rotate([0, NOSE[1] + 0.5], headAng))
          : h.at === 'forehead' ? add(headC, rotate([0, -1.0], headAng))
          : h.at === 'chest' ? chest
          : h.at === 'shoulder' ? shoulders[si]
          : h.at === 'hip' ? hips[si]
          : add(shoulders[si], [s * 0.6, 3.0]); // side: hanging
        return add(base, d);
      };
      let ropeAt = null;
      arms.forEach((A, i) => {
        const s = i ? 1 : -1, sh = shoulders[i];
        let vx = 0, vy = 0, dist = 0, w = 0;
        for (const { h, w: wi } of H.hands[i]) {
          const v = sub(target(h, i), sh), d = Math.hypot(...v) || 1e-6;
          vx += wi * v[0] / d; vy += wi * v[1] / d; dist += wi * d; w += wi;
        }
        const a = Math.atan2(vy, vx);
        const goal = add(sh, [Math.cos(a) * dist / w, Math.sin(a) * dist / w]);
        const { joint, end } = solve(sh, goal, UPPER, FOREARM, [s, 0.45], H.elbow[i]);
        bone(A.bones, [sh, joint, end]);
        const grip = H.grip[i];
        for (const [name, gEl] of Object.entries(A.grips)) show(gEl, name === grip);
        let ang = Math.atan2(end[1] - joint[1], end[0] - joint[0]), flip = 1;
        if (grip === 'L') ang = 0;
        else {
          const th = [Math.sin(ang), -Math.cos(ang)]; // the thumb toward the body
          flip = th[0] * (chest[0] - end[0]) + th[1] * (chest[1] - end[1]) >= 0 ? 1 : -1;
        }
        A.hand.setAttribute('transform', `translate(${f2(end[0])} ${f2(end[1])}) rotate(${f2(deg(ang))}) scale(1 ${flip})`);
        const layer = H.armZ[i] === 'back' ? backArms : frontArms;
        if (A.wrap.parentNode !== layer) layer.appendChild(A.wrap);
        if (i === 1) ropeAt = end;
      });
      torso.setAttribute('transform', `translate(${f2(tc[0])} ${f2(tc[1])}) rotate(${f2(deg(lean))}) scale(${f2(sx)} ${f2(squash)})`);
      belly.setAttribute('transform', `translate(${f2(tc[0])} ${f2(tc[1])}) rotate(${f2(deg(lean))}) scale(${f2(sx)} ${f2(squash)}) translate(${f2(0.25 * P.turn)} 0.45)`);
      headG.setAttribute('transform', `translate(${f2(headC[0])} ${f2(headC[1])}) rotate(${f2(deg(headAng))})`);
      // springs: the ears lag the head's turn and the hops, the tail lags the hips
      const dt = spring.last == null || t < spring.last ? 16 : Math.min(t - spring.last, 50);
      spring.last = t;
      const kick = (headAng - spring.prevHead) / Math.max(dt, 1) * 16, slide = (hipC[0] - spring.prevX) / Math.max(dt, 1) * 16;
      spring.prevHead = headAng; spring.prevX = hipC[0];
      const earGoal = [0, 1].map(e => -kick * 3.5 + (e ? 1 : -1) * P.y * 0.14);
      const tailGoal = -slide * 2.5 + 0.25 * Math.sin(t / 420);
      // steps of at most SPRING_MS whatever the frame rate: one step per frame flips the springs'
      // velocity every frame at 30 fps and strobes
      for (let n = Math.ceil(dt / SPRING_MS), h = dt / n; n > 0; n--) {
        for (let e = 0; e < 2; e++) {
          spring.earV[e] += ((earGoal[e] - spring.ear[e]) * EAR_K - spring.earV[e] * EAR_C) * h;
          spring.ear[e] = clamp(spring.ear[e] + spring.earV[e] * h, -0.5, 0.5);
        }
        spring.tailV += ((tailGoal - spring.tail) * TAIL_K - spring.tailV * TAIL_C) * h;
        spring.tail = clamp(spring.tail + spring.tailV * h, -1.2, 1.2);
      }
      for (let e = 0; e < 2; e++) {
        const [px, py] = EAR_PIVOT[e];
        for (const part of face.ears[e]) part.setAttribute('transform', `rotate(${f2(deg(spring.ear[e]))} ${px} ${py})`);
      }
      const tr = local([0.7, 1.75]), sw = spring.tail;
      const c1 = add(tr, rotate([2.3, 1.4], 0.3 * sw)), c2 = add(tr, rotate([3.3, -1.6], 0.5 * sw)), te = add(tr, rotate([4.3, -3.3], 0.6 * sw));
      for (const p of tail) p.setAttribute('d', `M${f2(tr[0])} ${f2(tr[1])}C${f2(c1[0])} ${f2(c1[1])} ${f2(c2[0])} ${f2(c2[1])} ${f2(te[0])} ${f2(te[1])}`);
      // face
      const blink = P.blink && P.eyes !== 'closed' ? blinkAmount(t) : 0;
      const lidAt = P.eyes === 'closed' ? EYE_R : lerp(P.eyes === 'half' ? -0.1 : -EYE_R, EYE_R, blink);
      for (const e of face.eyes) {
        e.p.setAttribute('transform', `translate(${f2(P.look[0] * LOOK)} ${f2(P.look[1] * LOOK)})${P.eyes === 'wide' ? ` translate(${f2(e.x)} ${f2(e.y)}) scale(0.65) translate(${f2(-e.x)} ${f2(-e.y)})` : ''}`);
        show(e.e, shades < 0.95);
        show(e.upper, lidAt > -EYE_R + 0.02);
        if (lidAt > -EYE_R + 0.02) e.upper.setAttribute('d', lid(e.x, e.y, lidAt));
        show(e.lash, lidAt > EYE_R * 0.9);
        show(e.lower, P.eyes === 'happy' && lidAt < EYE_R * 0.9);
      }
      for (const [name, m] of Object.entries(face.mouths)) show(m, name === P.mouth);
      show(face.shades, shades > 0.01);
      face.shades.setAttribute('transform', `translate(0 ${f2(-7 * (1 - shades))})`);
      // effects
      const on = new Set(clip.fx || []);
      const q0 = ((t - cur.since) % clip.len) / clip.len;
      show(fx.dots, on.has('dots'));
      if (on.has('dots')) dots.forEach((d, i) => {
        const q = ((t / 1400) % 1) * 4 - i;
        d.setAttribute('cx', f2(headC[0] + 2.2 + i * 0.95)); d.setAttribute('cy', f2(headC[1] - 2.4 - i * 0.75));
        d.setAttribute('opacity', q > 0 && q < 3.2 ? 1 : 0);
      });
      show(fx.zz, on.has('zz'));
      if (on.has('zz')) zs.forEach((z, i) => {
        const q = (t / 1800 + i / 3) % 1;
        z.setAttribute('x', f2(headC[0] + 2.2 + q * 1.8 + i * 0.25)); z.setAttribute('y', f2(headC[1] - 1.8 - q * 3.4));
        z.setAttribute('opacity', f2(Math.sin(Math.PI * q)));
      });
      show(bubble, on.has('bubble'));
      if (on.has('bubble')) {
        const r = 0.25 + 0.75 * (0.5 - 0.5 * Math.cos(TAU * q0));
        bubble.setAttribute('cx', f2(0.35 + r * 0.7)); bubble.setAttribute('cy', f2(NOSE[1] + 0.15 + r * 0.35)); bubble.setAttribute('r', f2(r));
      }
      show(fx.notes, on.has('notes'));
      if (on.has('notes')) notes.forEach((n, i) => {
        const q = (t / 1600 + i / 2) % 1, s = i ? 1 : -1;
        n.setAttribute('x', f2(headC[0] + s * (3.0 + q * 0.8) - 0.5)); n.setAttribute('y', f2(headC[1] - 0.5 - q * 3));
        n.setAttribute('opacity', f2(Math.min(1, Math.sin(Math.PI * q) * 1.6)));
      });
      show(fx.sweat, on.has('sweat') && q0 > 0.25 && q0 < 0.85);
      if (on.has('sweat')) {
        const p = add(headC, rotate([-2.1, -0.6 + Math.max(0, q0 - 0.3) * 2.2], headAng));
        fx.sweat.setAttribute('transform', `translate(${f2(p[0])} ${f2(p[1])})`);
      }
      show(fx.lasso, on.has('lasso') && P.hands[1].some(h => h.h.at === 'spin'));
      if (on.has('lasso') && ropeAt) {
        const q = TAU * t / 600, cx = ropeAt[0] - 0.5 * Math.cos(q), cy = ropeAt[1] - 1.0;
        rope.setAttribute('cx', f2(cx)); rope.setAttribute('cy', f2(cy));
        ropeLine.setAttribute('d', `M${f2(ropeAt[0])} ${f2(ropeAt[1])}L${f2(cx + 1.6 * Math.cos(q))} ${f2(cy + 0.42 * Math.sin(q))}`);
      }
      show(keyboard, on.has('keys'));
      if (on.has('keys')) keyboard.setAttribute('transform', `translate(${f2(root[0])} ${f2(root[1] - 4.35)})`);
      g.setAttribute('transform', `translate(${f2(place[0])} ${f2(place[1])}) scale(${size})`);
    }

    return {
      el: g,
      play(name, t = 0, cut = false) {
        if (!C[name] || (!cut && name === cur.name)) return;
        prev = cut ? null : cur; cur = { name, since: t };
      },
      place(x, y) { place = [x, y]; },
      setSize(k) { if (k > 0) size = k; },
      get size() { return size; },
      frame,
      setTheme(name) { T = themes()[name] || themes().pink; paint(); },
      get clip() { return cur.name; },
    };
  }

  globalThis.DexterityMascot = { createMascot, drawFace, CLIPS: Object.keys(C), lengthOf: name => C[name]?.len };
})();

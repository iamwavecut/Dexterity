// Overlay in the controlled tab (content script, isolated world, after mouse.js): the cursor that a
// person sees and the edge tint that marks the tab as controlled by the agent. Nothing here takes
// pointer events.
// Cursor modes:
//   'arrow'  the standard arrow at the pointer, as the system cursor in the Dexter client's frames.
//   'dexter' the Dexterity mouse (mouse.js), its nose tip at the pointer. The offscreen document
//            draws the standard arrow over every model frame at the pointer. The mouse runs to a new
//            position by the times that the offscreen document gives with each command (`until`,
//            `rest`; `popUntil`, `burstUntil` for the whiskers, epoch ms); the frames painted before
//            it is still do not go to the model. In smooth motion it glides through the waypoints of
//            `path` messages instead, and the commands (`glide`) bring only the button changes.
//   'none'   no cursor (the offscreen document draws the arrow into the model frames).
// Poses (mode 'dexter'): for a Wait or Dance line, and at the end of a run, the mouse stands up at the
// pointer as the Dexterity mascot (mascot.js) and plays a clip from `from` to `until` (epoch ms). The
// cursor shrinks into the pointer and the mascot springs up from it in TURN_MS; at `until` they change
// back (then: 'cursor'), or the mascot goes and the overlay hides (then: 'hide'). The offscreen document
// treats the frames painted meanwhile as dirty. No poses with reduced motion.
// Tint: four edge gradients of one colour with a known alpha profile. The offscreen document removes
// them from the model frames ((frame - colour * a) / (1 - a)); it needs the size of the layout
// viewport that the strips cover, so the overlay reports it.
(() => {
  if (window.__dexterityOverlay) return;
  const api = globalThis.browser ?? globalThis.chrome;
  window.__dexterityOverlay = true;
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    #layer { position: fixed; inset: 0 auto auto 0; pointer-events: none; }
    .strip { position: fixed; pointer-events: none; display: none; }
    #top { left: 0; right: 0; top: 0; } #bottom { left: 0; right: 0; bottom: 0; }
    #left { top: 0; bottom: 0; left: 0; } #right { top: 0; bottom: 0; right: 0; }
    svg { position: fixed; left: 0; top: 0; overflow: visible; pointer-events: none; }
  </style><div id="layer">
    <div class="strip" id="top"></div><div class="strip" id="bottom"></div><div class="strip" id="left"></div><div class="strip" id="right"></div>
    <svg id="svg" width="1" height="1">
      <rect id="nudge" width="1" height="1" fill="#000" fill-opacity="0.01"/>
      <polygon id="arrow" display="none" points="0,0 0,17 4,13 7,20 9,19 6,12 12,12" fill="#000" stroke="#fff" stroke-width="1" stroke-linejoin="miter"/>
      <g id="cur"></g><g id="pose" display="none"></g>
    </svg></div>`;
  const $ = id => root.getElementById(id);
  const layer = $('layer'), arrow = $('arrow');
  const mouse = globalThis.DexterityMouse.createMouse($('cur'));
  // the mascot: MASCOT_K times the cursor's px per body unit; it keeps MARGIN units off the view's edges
  const TURN_MS = 220, MASCOT_K = 2.2, MARGIN = 5.5, HEIGHT = 14;
  const curG = $('cur'), poseG = $('pose');
  const mascot = globalThis.DexterityMascot.createMascot(poseG, { size: MASCOT_K * mouse.size });
  let pose = null; // { clip, from, until, then, x, y }
  const strips = ['top', 'bottom', 'left', 'right'].map($);
  // A static page paints no frame after the tint shows or moves; the offscreen document needs one
  // painted at least 35 ms later. Two changes of one corner pixel by 1% make the page paint them.
  const nudge = () => [45, 90].forEach(ms => setTimeout(() => { const n = $('nudge'); n.setAttribute('fill', n.getAttribute('fill') === '#000' ? '#fff' : '#000'); }, ms));
  const attach = () => (document.documentElement || document).appendChild(host);
  attach();

  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let mode = 'none', tinted = false, fade = null, raf = 0;

  // The mouse looks at the person's pointer. The page hears of it only while the tab takes the
  // person's input (not while it is locked). Our own moves arrive at the agent's pointer positions:
  // they are not the person's.
  const ours = []; // [x, y, t] of recent agent pointer positions
  const mine = (x, y, t) => { ours.push([x, y, t]); if (ours.length > 64) ours.shift(); };
  addEventListener('pointermove', e => {
    if (mode !== 'dexter' || e.pointerType !== 'mouse') return;
    const t = Date.now();
    while (ours.length && t - ours[0][2] > 2000 && ours.length > 1) ours.shift();
    if (ours.some(([x, y]) => Math.abs(e.clientX - x) < 1 && Math.abs(e.clientY - y) < 1)) return;
    mouse.look(e.clientX, e.clientY); kick();
  }, { capture: true, passive: true });
  document.addEventListener('mouseout', e => { if (!e.relatedTarget && mode === 'dexter') { mouse.look(null); kick(); } }, { capture: true, passive: true });

  const backOut = q => 1 + 2.7 * (q - 1) ** 3 + 1.7 * (q - 1) ** 2;
  const smooth = q => q * q * (3 - 2 * q);
  const about = ([x, y], k) => `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${Math.max(k, 0.001).toFixed(3)}) translate(${(-x).toFixed(1)} ${(-y).toFixed(1)})`;
  // the pose at t: whether it holds the frame (the cursor is drawn otherwise)
  function drawPose(t) {
    const p = pose;
    if (!p || t < p.from) { if (p) { curG.removeAttribute('transform'); curG.removeAttribute('opacity'); } return false; }
    if (!p.on) { // it starts: the mascot stands where the mouse is
      const at = mouse.to, s = mascot.size;
      p.at = [Math.min(Math.max(at[0], MARGIN * s), innerWidth - MARGIN * s), Math.min(Math.max(at[1], HEIGHT * s), innerHeight - 0.6 * s)];
      p.pin = at.slice();
      p.on = true;
      mascot.play(p.clip, p.from, true);
      mascot.place(...p.at);
      poseG.removeAttribute('display');
    }
    const end = p.until + TURN_MS;
    if (t >= end) {
      poseG.setAttribute('display', 'none'); poseG.removeAttribute('transform');
      curG.removeAttribute('transform'); curG.removeAttribute('opacity');
      const then = p.then;
      pose = null;
      if (then === 'hide') { hideNow(); return true; }
      return false;
    }
    const into = Math.min(1, (t - p.from) / TURN_MS), out = t > p.until ? (t - p.until) / TURN_MS : 0;
    const k = out ? 1 - smooth(out) : backOut(into);
    poseG.setAttribute('transform', about(p.at, k));
    mascot.frame(t);
    // the cursor: into the pointer at the start, out of it at the end (only when it comes back)
    const c = out ? (p.then === 'cursor' ? smooth(out) : 0) : 1 - smooth(into);
    if (c > 0.001) {
      curG.setAttribute('transform', about(p.pin, c)); curG.setAttribute('opacity', c.toFixed(3));
      mouse.frame(t);
    } else curG.setAttribute('opacity', '0');
    return true;
  }

  function draw() {
    raf = 0;
    const t = Date.now();
    let busy = false;
    if (pose && mode === 'dexter') busy = drawPose(t);
    if (!busy) busy = mode === 'dexter' && mouse.frame(t);
    if (pose) busy = true;
    if (fade) {
      const q = (t - fade.t) / 200;
      if (q >= 1) hideNow();
      else { layer.style.opacity = q > 0 ? String(1 - q) : ''; busy = true; }
    }
    if (busy) raf = requestAnimationFrame(draw);
  }
  const kick = () => { raf ||= requestAnimationFrame(draw); };

  function hideNow() {
    fade = null; layer.style.opacity = '';
    pose = null; poseG.setAttribute('display', 'none'); curG.removeAttribute('transform'); curG.removeAttribute('opacity');
    arrow.setAttribute('display', 'none'); mouse.hide();
    for (const s of strips) s.style.display = 'none';
    tinted = false;
  }

  if (api.runtime.getManifest().sidebar_action) globalThis.dexterityHideCursor = hideNow;

  function showTint({ color, stops }) {
    const width = stops[stops.length - 1][0];
    const grad = dir => `linear-gradient(${dir}, ${stops.map(([d, a]) => `rgba(${color.join(',')},${a}) ${d}px`).join(', ')})`;
    const sides = { top: ['height', 'to bottom'], bottom: ['height', 'to top'], left: ['width', 'to right'], right: ['width', 'to left'] };
    for (const s of strips) {
      const [size, dir] = sides[s.id];
      s.style.cssText = `display:block;${size}:${width}px;background:${grad(dir)}`;
    }
    tinted = true;
    const v = view();
    reported = `${v.w}x${v.h}`;
    nudge();
    return v;
  }

  // The layout viewport that the strips cover (the view without classic scrollbars): the answer to
  // the show message, then a message to the offscreen document on every change.
  let reported = '';
  const view = () => ({ w: Math.round(strips[0].getBoundingClientRect().width), h: Math.round(strips[2].getBoundingClientRect().height), at: Date.now() });
  function report() {
    if (!tinted) return;
    const v = view();
    if (`${v.w}x${v.h}` === reported) return;
    reported = `${v.w}x${v.h}`;
    api.runtime.sendMessage({ to: 'offscreen', type: 'view', ...v }).catch(() => {});
    nudge();
  }
  const sizes = new ResizeObserver(report);
  sizes.observe(strips[0]); sizes.observe(strips[2]);
  addEventListener('pagehide', hideNow); // Back can bring the page as it was left, after the run

  api.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg.type !== 'dexter-cursor') return;
    if (!host.isConnected) attach();
    const t = Date.now();
    if (msg.hide) {
      if (msg.linger) { fade = { t: t + msg.linger }; kick(); } else hideNow();
      return;
    }
    if (msg.theme) { mouse.setTheme(msg.theme); mascot.setTheme(msg.theme); }
    if (msg.size) { mouse.setSize(msg.size); mascot.setSize(MASCOT_K * mouse.size); }
    if (msg.pose) {
      if (mode !== 'dexter' || reduce.matches) { if (msg.pose.then === 'hide') hideNow(); return; }
      // a pose that comes while another one shows (a run that ends during a Dance line): the mascot
      // stays where it stands and blends into the new clip
      if (pose?.on && t < pose.until && msg.pose.from <= t + 50) {
        pose = { ...msg.pose, from: t - TURN_MS, on: true, at: pose.at, pin: pose.pin };
        mascot.play(pose.clip, t);
      } else pose = { ...msg.pose };
      // the end of a run: the agent no longer holds the tab, so the tint goes at once
      if (pose.then === 'hide') { for (const s of strips) s.style.display = 'none'; tinted = false; }
      kick();
      return;
    }
    if (msg.mode) {
      hideNow();
      mode = msg.mode;
      arrow.setAttribute('display', mode === 'arrow' ? 'inline' : 'none');
      arrow.setAttribute('transform', `translate(${msg.x} ${msg.y})`);
      if (mode === 'dexter') mouse.place(msg.x, msg.y);
      ours.length = 0; mine(msg.x, msg.y, t);
      reported = '';
      const shown = msg.tint ? showTint(msg.tint) : null;
      kick();
      reply({ view: shown });
      return;
    }
    if (msg.path || msg.cut !== undefined) { // smooth motion: the route ahead, or its end
      if (mode === 'dexter') {
        if (msg.path) { mouse.path(msg.path, t, reduce.matches); for (const p of msg.path) mine(p.x, p.y, t); }
        if (msg.cut !== undefined) mouse.cut(msg.cut, t);
      }
      kick();
      return;
    }
    if (msg.x === undefined) { kick(); return; } // a theme or size change only
    if (mode === 'arrow') arrow.setAttribute('transform', `translate(${msg.x} ${msg.y})`);
    mine(msg.x, msg.y, t);
    if (mode === 'dexter') {
      const calm = reduce.matches;
      if (!msg.glide) mouse.move(msg.x, msg.y, t, msg.until, msg.rest, calm);
      if (msg.press) mouse.press(t, msg.popUntil);
      if (msg.release) mouse.release(t, msg.burstUntil, calm);
    }
    kick();
  });
})();

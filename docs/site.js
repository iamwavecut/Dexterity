// Dexterity project page. The numbers come from the extension test runs (bench/extension-test.mjs)
// and research/README.md. The hero replays a recorded run with the extension's own mouse
// (mouse.js): the recorded pointer positions and step times; the gaps between steps are rounded.
(function () {
  'use strict';
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var $ = function (id) { return document.getElementById(id); };
  var later = function (fn, ms) { return window.setTimeout(fn, ms); };

  // ---------- Entrances: once per section ----------
  function reveal() {
    var groups = document.querySelectorAll('.hero, main > section, .foot');
    if (!('IntersectionObserver' in window)) { document.documentElement.classList.add('in-all'); return; }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        e.target.classList.add('is-in');
        io.unobserve(e.target);
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -8% 0px' });
    groups.forEach(function (g) { io.observe(g); });
  }

  // ---------- The recorded two-line run on the settings scene (task 6, then task 7) ----------
  // A trace of the run recorded for the site (smooth motion, raw tab frames, 3-bit weights), in ms
  // from its start: the lines and when they start; the steps (time, model ms, wait for a clean frame,
  // gesture, pointer, line); the routes that the offscreen document gave the overlay (time, whether
  // the mouse travels, waypoints [x, y, at, hold, press, release]).
  var HERO = {"lines":["Turn on the weekly usage summary email","Save the notification settings"],"lineAt":[0,2055],"steps":[{"t":520,"ms":519,"wait":0,"click":false,"at":[276,179],"line":0},{"t":1458,"ms":484,"wait":0,"click":true,"at":[264,164],"line":0},{"t":3010,"ms":536,"wait":208,"click":false,"at":[309,333],"line":1},{"t":3963,"ms":485,"wait":0,"click":true,"at":[311,332],"line":1}],"routes":[{"t":520,"moving":true,"points":[[276,179,841,132,0,0],[276,179,1061,0,0,0],[276,179,1281,0,0,0],[276,179,1501,0,0,0]]},{"t":1458,"moving":true,"points":[[264,164,1926,126,1,0],[264,164,2136,0,0,1],[264,164,2346,0,0,0],[264,164,2556,0,0,0]]},{"t":3010,"moving":true,"points":[[309,333,3338,138,0,0],[309,333,3568,0,0,0],[309,333,3798,0,0,0],[309,333,4028,0,0,0]]},{"t":3963,"moving":false,"points":[[311,332,4180,20,1,0],[311,332,4213,0,0,1],[311,332,4246,0,0,0],[311,332,4280,0,0,0]]}],"end":4213};
  var LINES = HERO.lines;
  var STEPS = HERO.steps.map(function (s) { return { ms: s.ms, wait: s.wait, gesture: s.click ? 'click' : 'up', at: s.at, line: s.line }; });
  var timeline = HERO.steps.map(function (s) { return s.t; });
  var START = [640, 400]; // the pointer starts at the page centre
  var ROW = 33; // one row of actions at 30 Hz
  // the extension's timing (extension/offscreen.js, extension/mouse.js)
  var GLIDE_PIN_MS = 30, LAND_MS = 35, POP_MS = 100, BURST_MS = 600, LEAD_MS = 400, SIZE = 2.5;
  // the panel's median: the upper one of an even count (extension/offscreen.js)
  var median = function (xs) { return xs.slice().sort(function (a, b) { return a - b; })[xs.length >> 1]; };

  // ---------- Hero: the live fragment ----------
  var CHECKBOX = [257, 158, 13, 13]; // the weekly summary checkbox, page px
  var ARROW = [[0, 0], [0, 17], [4, 13], [7, 20], [9, 19], [6, 12], [12, 12]];
  function initLive() {
    var live = $('live'), svg = $('live-svg'), on = $('live-on'), read = $('live-read');
    var canvas = $('live-model'), label = $('live-model-label'), inset = canvas && canvas.parentNode;
    if (!live || !svg || !window.DexterityMouse) return;
    // the whole page at 1x, as the model gets it, without and with the weekly summary checked
    var pages = ['img/scene-settings.webp', 'img/scene-settings-on.webp'].map(function (src) { var i = new Image(); i.src = src; return i; });
    var mouse = window.DexterityMouse.createMouse(svg, { size: SIZE });
    var g = canvas.getContext('2d');
    var px = document.createElement('canvas'); px.width = px.height = 40; // the crop at 1x, as the model gets it
    var pg = px.getContext('2d'), drawn = 0;
    var pointer = START.slice(), checked = false, rests = [], raf = 0, timers = [], playing = false, visible = true, idle = 0;

    function fit() { live.style.setProperty('--zoom', String(live.clientWidth / 260)); }
    fit();
    if ('ResizeObserver' in window) new ResizeObserver(fit).observe(live); else window.addEventListener('resize', fit);

    function setChecked(v) { checked = v; on.hidden = !v; }
    function say(text) { read.textContent = text; }

    // The model's frame: 40 x 40 page px round the pointer at 4x: the page with the mouse as it is
    // painted, no tint, and the standard arrow drawn over it at the pointer. It changes only while
    // the mouse is still at the pointer.
    function drawModel() {
      var page = pages[checked ? 1 : 0];
      if (!page.complete || !page.naturalWidth) { page.addEventListener('load', drawModel, { once: true }); return; }
      var x0 = Math.round(pointer[0] - 20), y0 = Math.round(pointer[1] - 20), at = pointer.slice(), token = ++drawn;
      var body = svg.querySelector('g');
      var xml = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="' + x0 + ' ' + y0 + ' 40 40">' + (body ? new XMLSerializer().serializeToString(body) : '') + '</svg>';
      var img = new Image();
      img.onload = function () {
        if (token !== drawn) return;
        pg.setTransform(1, 0, 0, 1, 0, 0);
        pg.fillStyle = '#f8f9fa'; pg.fillRect(0, 0, 40, 40);
        pg.drawImage(page, x0, y0, 40, 40, 0, 0, 40, 40);
        pg.drawImage(img, 0, 0);
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.imageSmoothingEnabled = false;
        g.drawImage(px, 0, 0, 40, 40, 0, 0, 160, 160);
        arrow(x0, y0, at);
      };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
    }
    function arrow(x0, y0, at) {
      g.setTransform(4, 0, 0, 4, -4 * x0 + 4 * at[0], -4 * y0 + 4 * at[1]);
      g.beginPath();
      ARROW.forEach(function (p, i) { if (i) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); });
      g.closePath();
      g.fillStyle = '#000'; g.fill();
      g.strokeStyle = '#fff'; g.lineWidth = 1; g.lineJoin = 'miter'; g.stroke();
    }
    var held = false;
    function hold(v) {
      if (v === held) return;
      held = v;
      inset.classList.toggle('is-held', v);
      label.textContent = v ? 'Held: the mouse moves' : 'Model frame, 4×';
    }

    // clean: the mouse is still at the pointer (its whiskers may be out)
    var resting = function (t) { return rests.some(function (r) { return r.from <= t && t <= r.to; }); };
    function frame() {
      raf = 0;
      var t = Date.now();
      var busy = mouse.frame(t), clean = resting(t);
      if (clean) { if (held) drawModel(); hold(false); } else hold(true);
      if (busy || !clean) raf = window.requestAnimationFrame(frame);
    }
    var kick = function () { raf = raf || window.requestAnimationFrame(frame); };

    function stop() { timers.forEach(window.clearTimeout); timers = []; playing = false; }
    function at(ms, fn) { timers.push(later(fn, Math.max(0, ms))); }

    // a route of the offscreen document (as the overlay gets it); t0: the run's start (epoch ms)
    function route(r, t0) {
      var now = Date.now();
      var pts = r.points.map(function (p) { return { x: p[0], y: p[1], at: t0 + p[2], hold: p[3], stop: !!(p[4] || p[5]), press: !!p[4], release: !!p[5] }; });
      mouse.path(pts, now, false);
      if (r.moving) {
        rests.forEach(function (x) { if (x.to === Infinity) x.to = Math.max(x.from, x.hold || 0, now); });
        rests.push({ from: pts[0].at + GLIDE_PIN_MS + LAND_MS, to: pts[0].at + pts[0].hold });
        var end = pts[pts.length - 1];
        rests.push({ from: end.at + GLIDE_PIN_MS + LAND_MS, to: Infinity, hold: end.at + end.hold });
      }
      pts.forEach(function (p) {
        at(p.at - now, function () {
          pointer = [p.x, p.y];
          if (p.press) press(p, false);
          if (p.release) release(p, false);
        });
      });
      kick();
    }
    // the button changes when the mouse arrives; the model frame shows the press too
    function press(p, calm) {
      var t = Date.now();
      mouse.press(t, t + POP_MS);
      kick(); later(drawModel, 50);
    }
    var released = 0;
    function release(p, calm) {
      var t = Date.now();
      mouse.release(t, t + BURST_MS, calm);
      kick();
      // the line ends with its click: the rows after it do not play
      mouse.cut(t, t);
      rests = rests.filter(function (r) { return r.from <= t; });
      rests.push({ from: t + GLIDE_PIN_MS + LAND_MS, to: Infinity });
      if (!playing) return;
      released++;
      var where = '(' + pointer[0] + ', ' + pointer[1] + ')';
      if (released === 1) { setChecked(true); say('Click at ' + where + ' when the mouse arrives: the checkbox is on, line 1 is done.'); }
      else say('Click at ' + where + ', on “Save changes”. Both lines done in ' + STEPS.length + ' steps, median ' + median(STEPS.map(function (x) { return x.ms; })) + ' ms.');
    }

    function finalState() {
      stop();
      pointer = STEPS[STEPS.length - 1].at.slice();
      mouse.place(pointer[0], pointer[1]);
      setChecked(true);
      rests = [{ from: -Infinity, to: Infinity }]; drawModel(); hold(false); kick();
      say('Both lines done in ' + STEPS.length + ' steps: the checkbox is on and the settings are saved. Its eyes follow your pointer; click the page to send it there.');
    }

    function play() {
      stop();
      playing = true; released = 0;
      svg.style.opacity = '';
      pointer = START.slice();
      mouse.place(pointer[0], pointer[1]);
      setChecked(false);
      rests = [{ from: -Infinity, to: Infinity }]; drawModel(); hold(false); kick();
      say('Line 1 of 2: “' + LINES[0] + '”. The pointer starts at the page centre, off this crop.');
      var t0 = Date.now() + LEAD_MS;
      HERO.routes.forEach(function (r) { at(LEAD_MS + r.t, function () { route(r, t0); }); });
      STEPS.forEach(function (s, k) {
        at(LEAD_MS + timeline[k], function () {
          var head = 'Step ' + (k + 1) + ': ' + s.ms + ' ms' + (s.wait ? ', after a ' + s.wait + ' ms wait for a clean frame' : '') + '. ';
          var where = '(' + s.at[0] + ', ' + s.at[1] + ')';
          say(head + (s.gesture === 'click' ? 'A click at ' + where + '; it lands when the mouse arrives.' : 'The mouse glides to ' + where + '.'));
        });
      });
      at(LEAD_MS + HERO.lineAt[1] + 300, function () { say('Line 2 of 2: “' + LINES[1] + '”.'); });
      var end = LEAD_MS + HERO.end + BURST_MS;
      // the extension keeps the mouse a moment after the last click, then hides it
      at(end + 2600, function () { svg.style.opacity = '0'; });
      at(end + 3000, function () { if (visible) play(); else playing = false; });
    }

    // The visitor: the eyes follow the pointer; a click or tap sends the mouse there.
    function toScene(e) {
      var m = svg.getScreenCTM();
      if (!m) return null;
      var p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
      return [p.x, p.y];
    }
    window.addEventListener('pointermove', function (e) {
      if (e.pointerType !== 'mouse') return;
      var p = toScene(e);
      if (p) { mouse.look(p[0], p[1]); kick(); }
    }, { passive: true });
    document.addEventListener('mouseout', function (e) { if (!e.relatedTarget) { mouse.look(null); kick(); } });
    live.addEventListener('click', function (e) {
      var p = toScene(e);
      if (!p) return;
      stop();
      svg.style.opacity = '';
      var x = Math.round(p[0]), y = Math.round(p[1]), calm = reduced, now = Date.now();
      // a glide there and a click on arrival, as a step that travels
      var arrive = now + (calm ? 0 : Math.round(Math.min(Math.max(140 + 0.6 * Math.hypot(x - pointer[0], y - pointer[1]), 180), 450)));
      mouse.cut(now, now);
      rests.forEach(function (r) { if (r.to === Infinity) r.to = now; });
      mouse.path([{ x: x, y: y, at: arrive, hold: 0, stop: true }], now, calm);
      rests.push({ from: arrive + GLIDE_PIN_MS + LAND_MS, to: Infinity });
      kick();
      var inBox = x >= CHECKBOX[0] && x < CHECKBOX[0] + CHECKBOX[2] && y >= CHECKBOX[1] && y < CHECKBOX[1] + CHECKBOX[3];
      at(arrive - now, function () { pointer = [x, y]; press({ hold: 0 }, calm); });
      at(arrive - now + 2 * ROW, function () {
        release({ hold: 0 }, calm);
        if (inBox) setChecked(!checked);
        say('Click at (' + x + ', ' + y + ')' + (inBox ? ': the checkbox is ' + (checked ? 'on' : 'off') : '') + '. The model frame shows the arrow there once the mouse stops.');
      });
      window.clearTimeout(idle);
      if (!reduced) idle = later(function () { if (visible) play(); }, 7000);
    });

    // run only while the hero is on screen
    if ('IntersectionObserver' in window && !reduced) {
      new IntersectionObserver(function (entries) {
        visible = entries[0].isIntersecting;
        if (visible && !playing && !timers.length) play();
        if (!visible) { stop(); window.clearTimeout(idle); }
      }, { threshold: 0.2 }).observe(live);
    }
    if (reduced) finalState(); else if (visible) play();
  }

  // ---------- Exchange 2: the panel during the same run ----------
  function initPanel() {
    var lines = $('p-lines'), btn = $('p-start');
    if (!lines || reduced || !('IntersectionObserver' in window)) return;
    var items = lines.children;
    var mark = function (index, done) { for (var i = 0; i < items.length; i++) items[i].className = i < done ? 'is-done' : i === index ? 'is-now' : ''; };
    function play() {
      mark(0, 0);
      $('p-line').textContent = '1 of 2'; $('p-steps').textContent = '–'; $('p-ms').textContent = '–'; $('p-gesture').textContent = '–';
      btn.textContent = 'Stop'; btn.classList.add('is-stop');
      var times = [];
      STEPS.forEach(function (s, k) {
        times.push(s.ms);
        var med = median(times), t = timeline[k] + 300;
        later(function () {
          $('p-steps').textContent = String(k + 1);
          $('p-ms').textContent = s.ms + ' (median ' + med + ')';
          $('p-gesture').textContent = s.gesture + ' at (' + s.at[0] + ', ' + s.at[1] + ')';
          if (k === 1) later(function () { mark(1, 1); $('p-line').textContent = '2 of 2'; }, 2 * ROW);
          if (k === 3) later(function () { mark(-1, 2); btn.textContent = 'Start on this tab'; btn.classList.remove('is-stop'); }, 2 * ROW);
        }, t);
      });
    }
    var io = new IntersectionObserver(function (entries) {
      if (!entries[0].isIntersecting) return;
      io.disconnect();
      later(play, 500);
    }, { threshold: 0.6 });
    io.observe(lines.parentNode);
  }

  function initCopy() {
    document.querySelectorAll('[data-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        var text = $(b.getAttribute('data-copy')).textContent;
        var done = function (ok) { b.textContent = ok ? 'Copied' : 'Select and copy'; later(function () { b.textContent = 'Copy'; }, 1600); };
        if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
        else done(false);
      });
    });
  }

  // ---------- Recorded runs: four ComponentBench tasks in one video ----------
  // From tools/demo_video.py --chapters: when each task and each of its lines starts in the video
  // (s), the steps of each line, and whether the model ran it (a drag by pixels runs without it).
  var CHAPTERS = [{"start":0.0,"lines":[{"start":2.662,"steps":1,"model":true,"text":"Click the \"Customize columns\" button"},{"start":4.041,"steps":2,"model":true,"text":"Click the \"Profit margin\" checkbox"},{"start":6.337,"steps":2,"model":true,"text":"Click the \">\" button"},{"start":8.23,"steps":2,"model":true,"text":"Click the \"Notes\" checkbox"},{"start":9.931,"steps":3,"model":true,"text":"Click the \"<\" button"},{"start":11.986,"steps":3,"model":true,"text":"Click the \"Save columns\" button"}]},{"start":15.845,"lines":[{"start":18.501,"steps":1,"model":true,"text":"Click the \"Pick dates range\" button under \"Outage window\""},{"start":19.876,"steps":2,"model":true,"text":"Click the date \"12\" in the \"We\" column of the May 2027 calendar"},{"start":22.193,"steps":3,"model":true,"text":"Click the date \"12\" in the \"We\" column of the May 2027 calendar"},{"start":24.042,"steps":2,"model":true,"text":"Click the \"Save maintenance\" button"}]},{"start":27.524,"lines":[{"start":30.184,"steps":1,"model":true,"text":"Click the \"Edit integrations\" button"},{"start":31.558,"steps":0,"model":false,"text":"Drag from (378, 382) to (785, 410)"},{"start":34.199,"steps":0,"model":false,"text":"Drag from (679, 382) to (490, 410)"},{"start":36.179,"steps":2,"model":true,"text":"Click the \"Cancel\" button"},{"start":38.472,"steps":3,"model":true,"text":"Click \"Discard changes\""}]},{"start":42.047,"lines":[{"start":44.706,"steps":3,"model":true,"text":"Drag the left handle of the \"Release window\" slider to the 35 mark"},{"start":48.314,"steps":0,"model":false,"text":"Drag from (603, 296) to (593, 296)"}]}];
  function initRuns() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('.run-tabs [role="tab"]'));
    var video = $('run-video'), list = $('bands');
    if (!video || !list) return;
    // It loads and plays while it is in view; with reduced motion only when the visitor starts it.
    if (reduced || !('IntersectionObserver' in window)) video.controls = true;
    else new IntersectionObserver(function (entries) { if (entries[0].isIntersecting) video.play().catch(function () { video.controls = true; }); else video.pause(); }, { threshold: 0.25 }).observe(video);
    var shown = -1, now = -2;
    var lastAt = function (times, t) { var k = -1; times.forEach(function (x, i) { if (x <= t) k = i; }); return k; };
    function show(c) {
      shown = c; now = -2;
      tabs.forEach(function (o, i) { o.setAttribute('aria-selected', String(i === c)); o.tabIndex = i === c ? 0 : -1; });
      list.textContent = '';
      CHAPTERS[c].lines.forEach(function (l, k) {
        var li = document.createElement('li');
        var t = document.createElement('span'); t.className = 'b-t'; t.textContent = l.model ? l.steps + (l.steps === 1 ? ' step' : ' steps') : 'no model';
        var w = document.createElement('span'); w.className = 'b-w'; w.textContent = l.text;
        li.append(t, w);
        if (!reduced && li.animate) li.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: k * 70, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' });
        list.appendChild(li);
      });
    }
    // the tab and the line that the video shows now
    function sync() {
      var t = video.currentTime;
      var c = Math.max(0, lastAt(CHAPTERS.map(function (ch) { return ch.start; }), t + 0.05));
      if (c !== shown) show(c);
      var k = lastAt(CHAPTERS[c].lines.map(function (l) { return l.start; }), t);
      if (k === now) return;
      now = k;
      Array.prototype.forEach.call(list.children, function (li, i) { li.classList.toggle('is-now', i === k); li.classList.toggle('is-done', i < k); });
    }
    if ('requestVideoFrameCallback' in video) {
      var onFrame = function () { sync(); video.requestVideoFrameCallback(onFrame); };
      video.requestVideoFrameCallback(onFrame);
    }
    video.addEventListener('timeupdate', sync);
    video.addEventListener('seeked', sync);
    tabs.forEach(function (tab, i) {
      tab.addEventListener('click', function () {
        video.currentTime = CHAPTERS[i].start + 0.01;
        show(i); sync();
        if (!reduced) video.play().catch(function () {});
      });
      tab.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        var next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        next.focus(); next.click();
      });
    });
  }

  // ---------- Sixteen tasks, three runs ----------
  // [scene, instruction, target box [x, y, w, h]]
  var TASKS = [
    ['login', 'Click the Sign in button', [487, 368, 306, 31]],
    ['login', 'Click the email address field', [487, 219, 306, 31]],
    ['dialog', 'Cancel the deletion', [648, 426, 74, 31]],
    ['dialog', 'Delete the project', [732, 426, 121, 31]],
    ['menu', 'Switch to full screen', [113, 209, 186, 29]],
    ['menu', 'Open the Help menu', [333, 2, 50, 25]],
    ['settings', 'Turn on the weekly usage summary email', [257, 158, 13, 13]],
    ['settings', 'Save the notification settings', [253, 315, 120, 31]],
    ['shop', 'Add the hiking boots to the cart', [352, 290, 102, 31]],
    ['shop', 'Open the shopping cart', [1214, 16, 50, 17]],
    ['files', 'Open roadmap.pdf', [16, 215, 644, 39]],
    ['files', 'Create a new folder', [1070, 9, 100, 31]],
    ['calendar', 'Go to the next month', [245, 9, 36, 31]],
    ['calendar', 'Open the Dentist appointment', [18, 329, 167, 19]],
    ['search', 'Open the Greenway del Lago di Como result', [160, 204, 225, 21]],
    ['search', 'Go to the next page of results', [160, 308, 76, 17]]
  ];
  // [click or last pointer, steps, clicked] per task. tab: raw tab frames, mouse and lock on;
  // jpeg: the CDP screencast at JPEG q50, mouse and lock on; ref: the MLX fp32 reference on stills.
  var RESULTS = {
    tab: [[[640, 384], 1], [[636, 235], 1], [[684, 442], 1], [[789, 442], 1], [[201, 222], 2], [[352, 29], 2], [[264, 164], 2], [[312, 334], 1],
      [[402, 309], 1], [[1235, 26], 3], [[79, 236], 3], [[1122, 33], 2], [[253, 29], 2], [[102, 339], 3], [[289, 222], 2], [[197, 317], 2]],
    jpeg: [[[640, 384], 1], [[635, 235], 1], [[684, 442], 1], [[789, 442], 1], [[201, 222], 2], [[352, 29], 2], [[263, 164], 2], [[312, 333], 1],
      [[402, 309], 1], [[1235, 26], 3], [[79, 237], 3], [[1122, 33], 2], [[252, 29], 2], [[102, 339], 3], [[282, 218], 2], [[196, 317], 2]],
    ref: [[[640, 386], 1], [[632, 240], 1], [[684, 442], 2], [[791, 442], 2], [[204, 233], 2], [[355, 30], 2], [[389, 166], 3], [[312, 331], 2],
      [[399, 308], 1], [[1236, 26], 3], [[80, 237], 3], [[651, 412], 16, false], [[256, 29], 2], [[98, 339], 2], [[287, 217], 2], [[197, 318], 2]]
  };
  var ALT = {
    login: 'a sign-in form with email and password fields',
    dialog: 'a dialog that asks whether to delete a project',
    menu: 'an application window with an open View menu',
    settings: 'a notification settings page with checkboxes',
    shop: 'a store page with a cart link at the top right',
    files: 'a file list with a New folder button',
    calendar: 'a month calendar with appointments',
    search: 'a page of search results'
  };
  var SRC = 500; // the plate shows a 500 x 500 crop of the 1280 x 800 page round the target
  function outside(p, b) {
    var dx = Math.max(b[0] - p[0], 0, p[0] - (b[0] + b[2]));
    var dy = Math.max(b[1] - p[1], 0, p[1] - (b[1] + b[3]));
    return Math.round(Math.hypot(dx, dy));
  }
  function initTasks() {
    if (!$('plate-img')) return;
    var state = { task: 9, variant: 'tab' };
    var seg = document.querySelectorAll('.seg [data-variant]');
    function show(fromCentre) {
      var i = state.task, t = TASKS[i], box = t[2], r = RESULTS[state.variant][i];
      var point = r[0], clicked = r[2] !== false, gap = outside(point, box);
      var clamp = function (v, lo, hi) { return Math.min(Math.max(v, lo), hi); };
      // centre between the target and the point, the point at least 40 px inside the crop
      var fit = function (centre, p, size) { return clamp(clamp(centre - SRC / 2, p + 40 - SRC, p - 40), 0, size - SRC); };
      var cx = fit((box[0] + box[2] / 2 + point[0]) / 2, point[0], 1280);
      var cy = fit((box[1] + box[3] / 2 + point[1]) / 2, point[1], 800);
      var pct = function (v) { return (v / SRC * 100) + '%'; };
      var img = $('plate-img'), src = 'img/scene-' + t[0] + '.webp';
      if (img.getAttribute('src') !== src) img.setAttribute('src', src);
      img.alt = 'Test scene “' + t[0] + '”: ' + ALT[t[0]] + '.';
      img.style.left = pct(-cx); img.style.top = pct(-cy);
      var target = $('plate-target');
      target.style.left = pct(box[0] - cx); target.style.top = pct(box[1] - cy);
      target.style.width = pct(Math.max(box[2], 6)); target.style.height = pct(Math.max(box[3], 6));
      var marker = $('plate-marker');
      marker.classList.toggle('is-ref', state.variant === 'ref');
      if (fromCentre && !reduced) {
        marker.style.transition = 'none';
        marker.style.left = pct(START[0] - cx); marker.style.top = pct(START[1] - cy);
        void marker.getBoundingClientRect();
        marker.style.transition = '';
      }
      marker.style.left = pct(point[0] - cx); marker.style.top = pct(point[1] - cy);
      $('task-n').textContent = (i + 1) + ' of 16';
      $('task-title').textContent = t[1];
      $('task-scene').textContent = t[0];
      $('task-steps').textContent = String(r[1]);
      $('task-click').textContent = clicked ? point[0] + ', ' + point[1] : 'none; the pointer stopped at ' + point[0] + ', ' + point[1];
      $('task-box').textContent = box[2] + ' × ' + box[3] + ' px';
      $('task-result').textContent = !clicked ? 'no click in 16 steps' : gap ? gap + ' px outside the target' : 'inside the target';
      $('task-result').classList.toggle('is-miss', !clicked || gap > 0);
    }
    seg.forEach(function (b) {
      b.addEventListener('click', function () {
        seg.forEach(function (o) { o.setAttribute('aria-checked', String(o === b)); });
        state.variant = b.getAttribute('data-variant');
        show(false);
      });
    });
    $('task-prev').addEventListener('click', function () { state.task = (state.task + 15) % 16; show(true); });
    $('task-next').addEventListener('click', function () { state.task = (state.task + 1) % 16; show(true); });
    show(false);
  }

  // ---------- Size set by the slider ----------
  var LINEAR = 594.542592, FIXED = 111.031296; // millions of linear weights; MB of everything else in the file
  var CONFIGS = [
    { bpw: 2.052, bits: '2', config: '2 bits in every layer.', px: '6.11 px', changed: '4 of 32 closed-loop episodes end differently from fp32, all four as failures.' },
    { bpw: 2.216, bits: '2.2', config: '2 bits in the language model, 3 in vision and merger.', px: '5.98 px', changed: '3 of 32 closed-loop episodes end differently from fp32.' },
    { bpw: 2.379, bits: '2.4', config: '2 bits in the language model, 4 in vision and merger.', px: '5.57 px', changed: '3 of 32 closed-loop episodes end differently from fp32.' },
    { bpw: 3.048, bits: '3', config: '3 bits in every layer: the file the extension loads.', px: '1.64 px', changed: '4 of 32 closed-loop episodes end differently from fp32: two hits became misses, one miss a hit, and one without a click a miss.' },
    { bpw: 4.044, bits: '4', config: '4 bits in every layer.', px: '0.68 px', changed: '2 of 32 closed-loop episodes end differently from fp32, both as successes.' }
  ];
  function initSize() {
    var input = $('bits');
    if (!input) return;
    function update() {
      var c = CONFIGS[Number(input.value)];
      var mb = Math.round(LINEAR * c.bpw / 8 + FIXED);
      $('bits-out').textContent = c.bpw.toFixed(2);
      input.setAttribute('aria-valuetext', c.bpw.toFixed(2) + ' bits, ' + mb + ' MB');
      $('bits-config').textContent = c.config;
      $('bits-px').textContent = c.px;
      $('bits-changed').textContent = c.changed;
      $('bits-h').textContent = c.bits;
      var el = $('mb');
      if (el.textContent !== String(mb)) {
        el.textContent = String(mb);
        if (!reduced) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
      }
    }
    input.addEventListener('input', update);
    update();
  }

  // ---------- Links into a closed panel (#zip): open the panel ----------
  // A fragment that names a <details>, or an element inside one, opens it, so that a shared
  // link such as /#zip lands on the open ZIP instructions.
  function initPanelLinks() {
    function open(hash, scroll) {
      var id = hash.charAt(0) === '#' ? decodeURIComponent(hash.slice(1)) : '';
      var el = id && $(id);
      var box = el && (el.tagName === 'DETAILS' ? el : el.closest('details'));
      if (!box) return;
      box.open = true;
      if (scroll) el.scrollIntoView({ block: 'start' });
    }
    open(location.hash, true);
    window.addEventListener('hashchange', function () { open(location.hash, false); });
    // a click on the link when the URL already has its fragment fires no hashchange
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href^="#"]');
      if (a) open(a.getAttribute('href'), false);
    });
  }

  function init() {
    initPanelLinks();
    reveal();
    initLive();
    initPanel();
    initCopy();
    initRuns();
    initTasks();
    initSize();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

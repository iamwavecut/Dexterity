// Dexterity project page. All numbers come from the measurements in research/README.md and the
// extension test runs (bench/extension-test.mjs); nothing here is simulated.
(function () {
  'use strict';
  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var $ = function (id) { return document.getElementById(id); };

  // ---------- Entrances ----------
  function reveal() {
    var groups = document.querySelectorAll('.hero, main > section, .mark-row, .foot');
    if (!('IntersectionObserver' in window)) { document.documentElement.classList.add('in-all'); return; }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        e.target.classList.add('is-in');
        e.target.querySelectorAll('[data-shutter]').forEach(function (s) { s.classList.add('is-in'); });
        io.unobserve(e.target);
      });
    }, { threshold: 0.18 });
    groups.forEach(function (g) { io.observe(g); });
  }

  // ---------- Showcase: 16 tasks, three runs ----------
  // [scene, instruction, target box [x, y, w, h], extension click, steps, WebP click, steps, fp32 point, steps, fp32 clicked]
  var TASKS = [
    ['login', 'Click the Sign in button', [487, 368, 306, 31], [640, 384], 1, [640, 384], 1, [640, 386], 1, true],
    ['login', 'Click the email address field', [487, 219, 306, 31], [635, 235], 1, [635, 235], 1, [632, 240], 1, true],
    ['dialog', 'Cancel the deletion', [648, 426, 74, 31], [684, 442], 1, [684, 442], 1, [684, 442], 2, true],
    ['dialog', 'Delete the project', [732, 426, 121, 31], [789, 442], 1, [789, 442], 1, [791, 442], 2, true],
    ['menu', 'Switch to full screen', [113, 209, 186, 29], [201, 222], 2, [202, 222], 2, [204, 233], 2, true],
    ['menu', 'Open the Help menu', [333, 2, 50, 25], [353, 30], 2, [356, 33], 2, [355, 30], 2, true],
    ['settings', 'Turn on the weekly usage summary email', [257, 158, 13, 13], [264, 164], 2, [264, 164], 2, [389, 166], 3, true],
    ['settings', 'Save the notification settings', [253, 315, 120, 31], [312, 333], 1, [312, 333], 1, [312, 331], 2, true],
    ['shop', 'Add the hiking boots to the cart', [352, 290, 102, 31], [402, 309], 1, [402, 309], 1, [399, 308], 1, true],
    ['shop', 'Open the shopping cart', [1214, 16, 50, 17], [1235, 26], 3, [1235, 26], 3, [1236, 26], 3, true],
    ['files', 'Open roadmap.pdf', [16, 215, 644, 39], [80, 237], 3, [84, 240], 2, [80, 237], 3, true],
    ['files', 'Create a new folder', [1070, 9, 100, 31], [1119, 36], 2, [1120, 35], 2, [651, 412], 16, false],
    ['calendar', 'Go to the next month', [245, 9, 36, 31], [255, 30], 2, [261, 25], 3, [256, 29], 2, true],
    ['calendar', 'Open the Dentist appointment', [18, 329, 167, 19], [102, 338], 3, [102, 339], 3, [98, 339], 2, true],
    ['search', 'Open the Greenway del Lago di Como result', [160, 204, 225, 21], [288, 219], 2, [288, 219], 2, [287, 217], 2, true],
    ['search', 'Go to the next page of results', [160, 308, 76, 17], [197, 317], 2, [197, 317], 2, [197, 318], 2, true]
  ];
  // hits as recorded by the test runs (the boxes above are rounded)
  var MISSES = { ext: [5], webp: [5], ref: [5, 6, 11] };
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
  var SRC = 500; // the plate shows a 500 x 500 crop of the 1280 x 800 frame around the target
  var state = { task: 9, variant: 'ext', point: null };

  function outside(p, b) {
    var dx = Math.max(b[0] - p[0], 0, p[0] - (b[0] + b[2]));
    var dy = Math.max(b[1] - p[1], 0, p[1] - (b[1] + b[3]));
    return Math.round(Math.hypot(dx, dy));
  }

  function describe(i, variant) {
    var t = TASKS[i], box = t[2];
    var point = variant === 'ext' ? t[3] : variant === 'webp' ? t[5] : t[7];
    var steps = variant === 'ext' ? t[4] : variant === 'webp' ? t[6] : t[8];
    var clicked = variant === 'ref' ? t[9] : true;
    var miss = MISSES[variant].indexOf(i) >= 0;
    var who = variant === 'ext' ? 'The extension' : variant === 'webp' ? 'With WebP q100 frames, the extension' : 'The fp32 reference';
    var stepWord = steps === 1 ? '1 step' : steps + ' steps';
    var xy = '(' + point[0] + ', ' + point[1] + ')';
    var text;
    if (!clicked) text = who + ' did not click within ' + stepWord + '; its pointer stopped at ' + xy + '.';
    else if (miss) text = who + ' clicked at ' + xy + ' after ' + stepWord + ', ' + Math.max(1, outside(point, box)) + ' px outside the ' + box[2] + ' × ' + box[3] + ' px target.';
    else text = who + ' clicked at ' + xy + ' after ' + stepWord + ', inside the target: ' + box[2] + ' × ' + box[3] + ' px.';
    return { point: point, text: text, miss: miss || !clicked };
  }

  function showTask(animateFromCentre) {
    var i = state.task, t = TASKS[i], box = t[2];
    var d = describe(i, state.variant);
    var cx = box[0] + box[2] / 2, cy = box[1] + box[3] / 2;
    var cropX = Math.min(Math.max(cx - SRC / 2, 0), 1280 - SRC);
    var cropY = Math.min(Math.max(cy - SRC / 2, 0), 800 - SRC);
    var pct = function (v) { return (v / SRC * 100) + '%'; };
    var img = $('plate-img');
    var src = 'img/scene-' + t[0] + '.webp';
    if (img.getAttribute('src') !== src) img.setAttribute('src', src);
    img.alt = 'Test scene “' + t[0] + '”: ' + ALT[t[0]] + '.';
    img.style.left = pct(-cropX); img.style.top = pct(-cropY);
    var target = $('plate-target');
    target.style.left = pct(box[0] - cropX); target.style.top = pct(box[1] - cropY);
    target.style.width = pct(Math.max(box[2], 6)); target.style.height = pct(Math.max(box[3], 6));
    var marker = $('plate-marker');
    marker.classList.toggle('is-ref', state.variant === 'ref');
    if (animateFromCentre && !reduced) {
      marker.style.transition = 'none';
      marker.style.left = pct(640 - cropX); marker.style.top = pct(400 - cropY);
      void marker.getBoundingClientRect();
      marker.style.transition = '';
    }
    marker.style.left = pct(d.point[0] - cropX); marker.style.top = pct(d.point[1] - cropY);
    $('task-title').textContent = t[1];
    $('task-desc').textContent = d.text;
    $('task-meta').textContent = 'Task ' + (i + 1) + ' of 16 · scene “' + t[0] + '” · the cursor starts at the centre of the page' +
      (state.variant === 'ref' ? ' · Python (MLX) on still screenshots' : ' · live page, 3-bit weights');
  }

  function initShowcase() {
    var tabs = document.querySelectorAll('.tabs [role="tab"]');
    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        tabs.forEach(function (o) { o.setAttribute('aria-selected', String(o === tab)); });
        state.variant = tab.getAttribute('data-variant');
        showTask(false);
      });
    });
    $('task-prev').addEventListener('click', function () { state.task = (state.task + 15) % 16; showTask(true); });
    $('task-next').addEventListener('click', function () { state.task = (state.task + 1) % 16; showTask(true); });
    showTask(false);
  }

  // ---------- Size set by the slider ----------
  var LINEAR = 594.542592, FIXED = 111.031296; // millions of linear weights; MB of everything else in the bundle
  var CONFIGS = [
    { bpw: 2.052, config: '2 bits in every layer.', px: '6.11 px', changed: '4 of 32 closed-loop episodes end differently from fp32, all four as failures' },
    { bpw: 2.216, config: '2 bits in the language model, 3 in vision and merger.', px: '5.98 px', changed: '3 of 32 closed-loop episodes end differently from fp32' },
    { bpw: 2.379, config: '2 bits in the language model, 4 in vision and merger.', px: '5.57 px', changed: '3 of 32 closed-loop episodes end differently from fp32' },
    { bpw: 3.048, config: '3 bits in every layer: the file the extension loads.', px: '2.24 px', changed: '0 of 32 closed-loop episodes end differently from fp32' },
    { bpw: 4.044, config: '4 bits in every layer.', px: '0.68 px', changed: '2 of 32 closed-loop episodes end differently from fp32, both as successes' }
  ];
  function initSize() {
    var input = $('bits'), figure = document.querySelector('.figure');
    function update() {
      var c = CONFIGS[Number(input.value)];
      var mb = Math.round(LINEAR * c.bpw / 8 + FIXED);
      var label = c.bpw.toFixed(2) + ' bits';
      $('bits-out').textContent = label;
      input.setAttribute('aria-valuetext', label + ', ' + mb + ' MB');
      $('bits-config').textContent = c.config;
      $('bits-px').textContent = c.px;
      $('bits-changed').textContent = c.changed;
      if ($('mb').textContent !== String(mb)) {
        $('mb').textContent = mb;
        if (!reduced) { figure.classList.remove('bump'); void figure.offsetWidth; figure.classList.add('bump'); }
      }
    }
    input.addEventListener('input', update);
    update();
  }

  // ---------- Two recorded runs ----------
  var RUNS = [
    {
      video: 'media/run-shop.webm', poster: 'media/run-shop.webp',
      label: 'Recording of the run: the black arrow moves to the cart link and clicks it.',
      bands: [
        ['761 ms', 'Pointer to (937, 198)', 'Buttons up, 348 px from the cart link.', 'up'],
        ['716 ms', 'Pointer to (1235, 30)', 'Buttons up, 7 px from the link centre.', 'up'],
        ['643 ms', 'Click at (1235, 26)', 'Inside the 50 × 17 px link; the run ends.', 'click']
      ]
    },
    {
      video: 'media/run-task6.webm', poster: 'media/run-task6.webp',
      label: 'Recording of the run: the black arrow moves to the weekly summary checkbox and clicks it.',
      bands: [
        ['527 ms', 'Pointer to (276, 180)', 'Buttons up, 20 px from the checkbox.', 'up'],
        ['483 ms', 'Click at (263, 164)', 'Inside the 13 × 13 px checkbox; the run ends.', 'click']
      ]
    }
  ];
  function initRuns() {
    var tabs = document.querySelectorAll('.day-tabs [role="tab"]');
    var video = $('run-video');
    if (reduced) { video.removeAttribute('autoplay'); video.pause(); video.controls = true; }
    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        tabs.forEach(function (o) { o.setAttribute('aria-selected', String(o === tab)); });
        var run = RUNS[Number(tab.getAttribute('data-run'))];
        video.poster = run.poster; video.src = run.video; video.setAttribute('aria-label', run.label);
        if (!reduced) video.play().catch(function () {});
        var list = $('bands');
        list.textContent = '';
        run.bands.forEach(function (b, k) {
          var li = document.createElement('li');
          li.innerHTML = '<span class="b-time"></span><span class="b-what"><b></b><small></small></span><span class="b-gesture"></span>';
          li.querySelector('.b-time').textContent = b[0];
          li.querySelector('b').textContent = b[1];
          li.querySelector('small').textContent = b[2];
          li.querySelector('.b-gesture').textContent = b[3];
          if (!reduced && li.animate) li.animate([{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: k * 70, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' });
          list.appendChild(li);
        });
      });
    });
  }

  // ---------- Hero: replay the recorded panel events at their recorded times ----------
  function replayPanel() {
    if (reduced) return;
    var steps = [
      [761, '761 (host 18.7)', 'up at (937, 198)'],
      [716, '716 (host 4.2)', 'up at (1235, 30)'],
      [643, '643 (median 716, host 2.1)', 'click at (1235, 26)']
    ];
    var log = $('p-log'), start = $('p-start');
    var final = log.innerHTML;
    var line = function (text) { var li = document.createElement('li'); li.textContent = text; log.prepend(li); while (log.children.length > 4) log.lastChild.remove(); };
    log.innerHTML = '<li>model loaded in 1443 ms, GPU 1431 MB</li>';
    $('p-steps').textContent = '–'; $('p-ms').textContent = '–'; $('p-gesture').textContent = '–'; $('p-status').textContent = '–';
    start.textContent = 'Stop'; start.classList.add('is-stop');
    line('start: "Open the shopping cart"');
    var t = 600;
    steps.forEach(function (s, k) {
      t += s[0];
      setTimeout(function () {
        $('p-steps').textContent = String(k + 1);
        $('p-ms').textContent = s[1];
        $('p-gesture').textContent = s[2];
      }, t);
    });
    setTimeout(function () {
      $('p-status').textContent = 'in progress 0.64, done 0.36';
      start.textContent = 'Start on this tab'; start.classList.remove('is-stop');
      log.innerHTML = final;
    }, t + 300);
  }

  document.addEventListener('DOMContentLoaded', function () {
    reveal();
    initShowcase();
    initSize();
    initRuns();
    setTimeout(replayPanel, 500);
  });
})();

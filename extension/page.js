// The page as the planner sees it, and the questions to the person on it (content script, isolated
// world; background.js calls DexterityPage[op]). The listed controls stay here as elements, so the page
// gets no marks. The planner names a control by its index in the last list.
(() => {
  if (globalThis.DexterityPage) return;
  const api = globalThis.browser ?? globalThis.chrome;
  const QUERY = 'button,a[href],input:not([type=hidden]),select,textarea,[contenteditable=true],[role=button],[role=link],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=option]';
  let nodes = [], armed = null, astray = false;

  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  // Elements in page order, with those inside open shadow roots.
  const deep = root => [...root.querySelectorAll('*')].flatMap(e => (e.shadowRoot ? [e, ...deep(e.shadowRoot)] : [e]));
  const listed = e => nodes.findIndex(n => n === e || n.contains(e) || [...(n.labels ?? [])].some(l => l.contains(e)));

  const shown = (e, clear) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 3 && r.height > 3 && s.visibility !== 'hidden' && (clear || s.opacity !== '0'); };
  // A checkbox drawn by its page: the input itself is transparent, or hidden under its label, which then takes the click.
  const TICK = 'input[type=checkbox],input[type=radio]';
  const BUTTON = 'button,[role=button],input[type=submit],input[type=button],input[type=image]', FORM = 'form,dialog,[role=dialog],[role=alertdialog]';
  // What belongs to a field: its form or dialog, or the nearest box around it that has a button.
  const around = e => { let n = e.closest(FORM) ?? e.parentElement; while (n && !n.matches(FORM) && !n.querySelector(BUTTON)) n = n.parentElement; return n ?? document.body; };
  const nameOf = e => clean(e.getAttribute('aria-label') || e.innerText || e.value || e.title || e.querySelector('img')?.alt);
  // The button that Enter in a field presses, also while it is disabled: its name, or null.
  const sends = e => { const b = [...(e.form?.elements ?? [])].find(x => x.matches('button:not([type=button],[type=reset]),input[type=submit]')) ?? e.form?.querySelector('input[type=image]'); return b ? nameOf(b) : null; };
  const face = e => (e.matches(TICK) && !shown(e, true) && [...(e.labels ?? [])].find(l => shown(l))) || e;

  // Controls of the page in order, from the top of the view to `reach` views below it, then those above
  // it while there is room (the caller scrolls to a control that is not in view); or the whole page.
  function observe({ reach = 3, limit = 120, whole = false } = {}) {
    const visible = e => { const f = face(e), r = f.getBoundingClientRect(); return shown(f, f.matches(TICK)) && r.left < innerWidth && r.right > 0; };
    const below = e => { const r = face(e).getBoundingClientRect(); return whole || (r.top < innerHeight * reach - 4 && r.bottom > 4); };
    const above = e => { const r = face(e).getBoundingClientRect(); return r.bottom <= 4 && r.bottom > -innerHeight * (reach - 1); };
    const onTop = e => {
      const f = face(e), r = f.getClientRects()[0] ?? f.getBoundingClientRect();
      if (r.top > innerHeight - 4 || r.bottom < 4) return true;
      const x = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)), y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2)), hit = e.getRootNode().elementFromPoint(x, y);
      return !!hit && (e.contains(hit) || hit.contains(e) || e.labels?.[0]?.contains(hit));
    };
    const page = deep(document.body);
    const all = page.filter(e => e.matches(QUERY) && !e.disabled && visible(e) && onTop(e));
    // An open dialog is the page while the rest cannot be used. A cookie bar or a chat may call itself a
    // dialog too, but the controls outside it still take clicks.
    const inView = e => { const r = face(e).getBoundingClientRect(); return r.top < innerHeight - 4 && r.bottom > 4; };
    const alone = d => d.matches('dialog:modal,[aria-modal=true],[role=alertdialog]') || !all.some(e => inView(e) && !d.contains(e) && !deep(d).includes(e));
    const dialogs = page.filter(e => e.matches('dialog[open],[role=dialog],[role=alertdialog]') && visible(e) && below(e)), dialog = dialogs.findLast(alone);
    const inside = dialog && new Set(deep(dialog)), usable = inside ? all.filter(e => inside.has(e)) : all;
    nodes = usable.filter(below);
    if (!whole) {
      nodes = nodes.slice(0, limit);
      const room = limit - nodes.length;
      if (room) nodes = [...usable.filter(above).slice(-room), ...nodes];
    }
    // Position in a list: the nearest ancestor that has two or more siblings of the same tag and class with a control.
    const position = e => {
      for (let n = e; n && n !== document.body; n = n.parentElement) {
        const same = [...(n.parentElement?.children ?? [])].filter(s => s.tagName === n.tagName && s.className === n.className && (s.matches(QUERY) || s.querySelector(QUERY)));
        if (same.length > 1 && (n !== e || /^(A|LI)$/.test(n.tagName))) return [same.indexOf(n) + 1, same.length, n];
      }
      return null;
    };
    let controls = nodes.map((e, i) => {
      const type = e.tagName === 'INPUT' ? e.type : '';
      const role = e.tagName === 'SELECT' ? 'dropdown' : (e.getAttribute('role') || ({ BUTTON: 'button', A: 'link', TEXTAREA: 'textbox', INPUT: /^(checkbox|radio)$/.test(type) ? type : /^(submit|button|image|reset)$/.test(type) ? 'button' : 'textbox' }[e.tagName] ?? 'textbox')).replace(/^(searchbox|combobox)$/, m => (e.matches('input,textarea') ? 'textbox' : m));
      const name = clean(e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.placeholder || (role !== 'dropdown' && e.innerText) || (role === 'button' && e.value) || e.title || e.querySelector('img')?.alt || (role === 'dropdown' && (e.name || e.id)) || (e.matches(TICK) && (e.nextSibling?.textContent || e.parentElement?.innerText))).slice(0, 80);
      const at = position(e), near = clean(at?.[2].innerText).slice(0, 70);
      const options = role === 'dropdown' ? [...e.options].filter(o => !o.disabled).map(o => clean(o.text)) : null;
      const value = options ? clean(e.selectedOptions[0]?.text) : role === 'textbox' ? (type === 'password' ? '•'.repeat(e.value.length) : clean(e.value ?? e.innerText)) : null;
      const checked = /checkbox|radio|switch/.test(role) ? e.checked ?? e.getAttribute('aria-checked') === 'true' : null;
      const r = face(e).getBoundingClientRect();
      return { i, role, name, href: e.href || '', line: e.tagName === 'INPUT', password: type === 'password', sends: role === 'textbox' ? sends(e) : null, search: type === 'search' || role === 'searchbox', below: r.top > innerHeight - 8, value, options, checked, position: at && [at[0], at[1]], around: near === name ? '' : near, box: [r.x, r.y, r.width, r.height].map(Math.round) };
    });
    if (whole) for (const c of controls) c.name ||= 'icon'; // the person can point at any control
    else controls = controls.filter(c => c.name || /^(textbox|dropdown)$/.test(c.role));
    for (const c of controls) if (c.value !== null || c.checked !== null) {
      const box = around(nodes[c.i]);
      Object.assign(c, { form: box.matches(FORM), saves: controls.filter(b => b.role === 'button' && box.contains(nodes[b.i])).map(b => b.i) });
    }
    // Two links to one address (a picture and its title) are one choice, or they split its probability.
    const seen = new Set();
    if (!whole) controls = controls.filter(c => { const key = c.role === 'link' && c.href && !c.href.endsWith('#') && c.name ? c.href : null; if (key && seen.has(key)) return false; if (key) seen.add(key); return true; });
    // The text around a link tells apart links of one name; elsewhere it is noise.
    const count = {};
    for (const c of controls) count[c.role + c.name] = (count[c.role + c.name] ?? 0) + 1;
    for (const c of controls) if (c.role === 'link' && count[c.role + c.name] === 1) c.around = '';
    return { title: clean(document.title).slice(0, 100), url: location.href, dialog: !!dialog, popups: dialog ? [] : dialogs.map(d => controls.filter(c => d.contains(nodes[c.i])).map(c => c.i)), buttons: (dialog ? [...inside] : page).some(e => e.matches(BUTTON) && shown(e)), text: clean((dialog || document.querySelector('main') || document.body).innerText).slice(0, 500), controls };
  }

  // Where a control is now: { box: [x, y, width, height], view: [width, height] }, or null when it is gone.
  // center: move it to the middle of the view first.
  function locate(i, center = false) {
    const e = nodes[i];
    if (!e?.isConnected) return null;
    if (center) e.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = face(e).getBoundingClientRect();
    return { box: [r.x, r.y, r.width, r.height], view: [innerWidth, innerHeight] };
  }

  // Before a click: report which control the next press hits (-1: none; arm(-1) takes that back), and keep a link in this tab (the run controls only this tab).
  function arm(i) {
    armed = nodes[i];
    const link = nodes[i]?.closest?.('a[target],area[target]');
    if (link && !/^_(self|parent|top)$/i.test(link.target)) link.target = '_self';
  }
  // The press, not the click: a page may swap the element between the two (the search field of Wikipedia).
  // A press on another control than the armed one (the layout moved meanwhile) does not reach the page.
  addEventListener('pointerdown', e => {
    if (!e.isTrusted) return;
    const target = armed;
    armed = null; astray = false;
    if (!target) return;
    const r = face(target).getBoundingClientRect(), own = nodes.indexOf(target);
    const at = e.composedPath()[0];
    let i = target.contains(at) ? own : listed(at);
    if (i < 0 ? !target.isConnected || (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) : nodes[i].contains(target) || target.contains(nodes[i])) i = own;
    astray = i >= 0 && i !== own;
    api?.runtime?.sendMessage({ to: 'offscreen', type: 'press', x: e.clientX, y: e.clientY, i }).catch(() => {});
  }, true);
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) addEventListener(type, e => {
    if (!astray || !e.isTrusted) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (type === 'click') astray = false;
  }, true);

  // Whether a field holds a text. A field that is gone did take it.
  const holds = (i, text) => { const e = nodes[i]; return !e?.isConnected || (e.value ?? e.innerText ?? '').includes(text); };

  // Choose an option of a native dropdown, with the events that a person's choice gives.
  function select(i, text) {
    const e = nodes[i], o = e?.isConnected && [...e.options].find(x => !x.disabled && clean(x.text) === text);
    if (!o) return false;
    o.selected = true;
    for (const type of ['input', 'change']) e.dispatchEvent(new Event(type, { bubbles: true }));
    return e.selectedOptions[0] === o || !e.isConnected;
  }

  // ---------- The person ----------
  // Both exist only while they wait, so neither the planner nor Dexter sees them. Only trusted input
  // counts, and the shadow root is closed: a script of the page can neither answer nor change the words.
  // The answer goes through a port to the document that asked. When either side goes (the page leaves,
  // the run stops), the other one hears of it.
  function open(id, css) {
    const port = api.runtime.connect({ name: `dexterity-ask:${id}` }), host = document.createElement('div'), root = host.attachShadow({ mode: 'closed' }), sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    const keys = [];
    const close = () => { for (const k of keys) removeEventListener('keydown', k, true); host.remove(); };
    port.onDisconnect.addListener(close);
    return {
      host, root,
      onKey(f) { const k = e => { if (e.isTrusted) f(e); }; keys.push(k); addEventListener('keydown', k, true); },
      // Outside an open modal dialog everything is inert, so the host goes into it.
      show() { (deep(document).filter(e => e.matches('dialog:modal')).at(-1) ?? document.documentElement).append(host); },
      finish(answer) { close(); port.postMessage({ answer }); },
    };
  }

  // Up to three numbered options, marked on the page, and extra buttons. The answer is the index of the
  // option or the answer of the button.
  function ask({ id, title, options, extra }) {
    const ui = open(id, `
      :host { all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; }
      section { position: fixed; width: 340px; max-width: calc(100vw - 32px); box-sizing: border-box; padding: 14px; border-radius: 12px; background: #1a2039; color: #f0f2fa; box-shadow: 0 8px 30px #0008; pointer-events: auto; font: 15px/1.35 system-ui, sans-serif; }
      h2 { margin: 0 0 10px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
      button { display: flex; gap: 10px; width: 100%; box-sizing: border-box; margin: 0 0 6px; padding: 9px 10px; border: 1px solid #ffffff2e; border-radius: 8px; background: #232b4b; color: inherit; font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
      button:hover, button:focus-visible { border-color: #f9a3c0; background: #2d3760; outline: none; }
      small { display: block; color: #a9b2cd; font-size: 12.5px; }
      b { flex: none; width: 22px; height: 22px; border-radius: 11px; background: #f9a3c0; color: #1a2039; font: 700 13px/22px system-ui, sans-serif; text-align: center; }
      footer { display: flex; gap: 6px; } footer button { justify-content: center; margin: 0; background: none; font-size: 13.5px; }
      i { position: fixed; box-sizing: border-box; border: 3px solid #f9a3c0; border-radius: 6px; box-shadow: 0 0 0 1px #1a2039; }
      i b { position: absolute; left: -11px; top: -11px; font-style: normal; }`);
    const make = (tag, text, parent) => { const e = document.createElement(tag); if (text) e.textContent = text; parent.append(e); return e; };
    const button = (parent, answer) => { const e = make('button', '', parent); e.addEventListener('pointerdown', v => v.preventDefault()); e.addEventListener('click', v => { v.stopPropagation(); if (v.isTrusted) ui.finish(answer); }); return e; };
    ui.onKey(e => {
      const at = e.composedPath()[0];
      if (at.isContentEditable || at.matches?.('input,textarea,select')) return;
      const n = Number(e.key) - 1, answer = e.key === 'Escape' && extra.some(x => x.answer === 'stop') ? 'stop' : options[n] ? n : null;
      if (answer === null) return;
      e.preventDefault(); e.stopImmediatePropagation(); ui.finish(answer);
    });
    const card = make('section', '', ui.root), boxes = [];
    card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', title);
    make('h2', title, card);
    options.forEach((o, k) => {
      const e = button(card, k), body = (make('b', String(k + 1), e), make('span', o.label, e));
      if (o.note) make('small', o.note, body);
      const r = o.i != null && nodes[o.i]?.isConnected ? nodes[o.i].getBoundingClientRect() : null;
      if (!r || r.top > innerHeight || r.bottom < 0) return;
      boxes.push(r);
      const mark = make('i', '', ui.root);
      Object.assign(mark.style, { left: `${r.x - 4}px`, top: `${r.y - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` });
      make('b', String(k + 1), mark);
    });
    const footer = make('footer', '', card);
    for (const x of extra) button(footer, x.answer).textContent = x.label;
    ui.show();
    // The corner that hides the fewest options.
    const { width, height } = card.getBoundingClientRect(), corners = [[innerWidth - width - 24, innerHeight - height - 24], [24, innerHeight - height - 24], [innerWidth - width - 24, 24], [24, 24]];
    const hides = ([x, y]) => boxes.filter(r => r.left < x + width + 16 && r.right > x - 16 && r.top < y + height + 16 && r.bottom > y - 16).length;
    const [x, y] = corners.reduce((a, b) => (hides(b) < hides(a) ? b : a));
    Object.assign(card.style, { left: `${Math.max(8, x)}px`, top: `${Math.max(8, y)}px` });
  }

  // The person points at a listed control: the answer is its index, or 'stop'. The page does not get
  // this click; the wheel still scrolls it.
  function point({ id, hint }) {
    const ui = open(id, `
      :host { all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; cursor: crosshair !important; }
      p { position: fixed; left: 50%; top: 16px; transform: translateX(-50%); margin: 0; padding: 10px 16px; border-radius: 10px; background: #1a2039; color: #f0f2fa; font: 15px/1.35 system-ui, sans-serif; pointer-events: none; }
      i { position: fixed; box-sizing: border-box; border: 3px solid #f9a3c0; border-radius: 6px; pointer-events: none; display: none; }`);
    const mark = document.createElement('i'), text = document.createElement('p');
    text.textContent = hint; ui.root.append(mark, text);
    // The smallest listed control under the point, or the one whose label is there.
    const at = e => nodes.map((x, i) => ({ i, r: [x, ...(x.labels ?? [])].map(y => y.getBoundingClientRect()).find(r => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) })).filter(o => o.r).sort((a, b) => a.r.width * a.r.height - b.r.width * b.r.height)[0];
    ui.onKey(e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); ui.finish('stop'); } });
    ui.host.addEventListener('pointermove', e => { const o = at(e); mark.style.display = o ? 'block' : 'none'; if (o) Object.assign(mark.style, { left: `${o.r.x - 4}px`, top: `${o.r.y - 4}px`, width: `${o.r.width + 8}px`, height: `${o.r.height + 8}px` }); });
    ui.host.addEventListener('click', e => { e.stopPropagation(); const o = e.isTrusted && at(e); if (o) ui.finish(o.i); });
    ui.show();
  }

  globalThis.DexterityPage = { observe, locate, arm, holds, select, ask, point, element: i => nodes[i] };
})();

// The page as the planner sees it, and the questions to the person on it (content script, isolated
// world; background.js calls DexterityPage[op]). The listed controls stay here as elements, so the page
// gets no marks. The planner names a control by its index in the last list.
(() => {
  if (globalThis.DexterityPage) return;
  const api = globalThis.browser ?? globalThis.chrome;
  const ROLES = ['button', 'link', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'checkbox', 'radio', 'switch', 'tab', 'option', 'treeitem', 'textbox', 'searchbox', 'combobox'];
  const QUERY = `button,a[href],input:not([type=hidden],[type=file],[type=range],[type=color]),select,textarea,summary,[contenteditable]:not([contenteditable=false]),${ROLES.map(r => `[role=${r}]`)}`;
  const BUTTON = 'button,[role=button],input[type=submit],input[type=button],input[type=image]', FORM = 'form,dialog,[role=dialog],[role=alertdialog]';
  const TICK = 'input[type=checkbox],input[type=radio]', OFF = ':disabled,[aria-disabled=true]';
  // Sortable headers are often no more than table cells with a script.
  const SORTED = 'table[class*=sort] th:not([scope=row]),th[aria-sort],[role=columnheader][aria-sort]';
  let nodes = [], names = [], armed = null, astray = false;
  // What only a script and the cursor make a control: a label, a card, a cell of a calendar.
  let loose = new Set();

  // ---------- The page as it is drawn ----------
  // The flat tree: the contents of open shadow roots, with what the page puts into their slots. A form
  // gives its fields as properties (a field named "children"), so the elements are walked one by one.
  const childrenOf = box => { const list = []; for (let e = box?.firstElementChild; e; e = e.nextElementSibling) list.push(e); return list; };
  const kids = e => { const given = e.localName === 'slot' ? e.assignedElements() : []; return given.length ? given : childrenOf(e.shadowRoot ?? e); };
  const deep = (root, out = []) => { for (const e of kids(root)) { out.push(e); deep(e, out); } return out; };
  const up = e => e.assignedSlot ?? e.parentElement ?? e.getRootNode().host ?? null;
  const within = (box, e) => { for (let n = e; n; n = up(n)) if (n === box) return true; return false; };

  const clean = s => (typeof s === 'string' ? s : '').replace(/\s+/g, ' ').trim();
  function flatText(root, limit = 600, skip = null) {
    const out = []; let size = 0;
    const walk = n => {
      if (size > limit) return;
      if (n.nodeType === Node.TEXT_NODE) { const text = clean(n.data); if (text) { out.push(text); size += text.length; } return; }
      if (n.nodeType !== Node.ELEMENT_NODE || /^(script|style|template|noscript|title)$/.test(n.localName) || (skip && n !== root && n.matches(skip))) return;
      const s = getComputedStyle(n);
      if (s.display === 'none' || s.visibility === 'hidden') return;
      const given = n.localName === 'slot' ? n.assignedNodes() : [];
      for (const c of given.length ? given : (n.shadowRoot ?? n).childNodes) walk(c);
    };
    walk(root);
    return out.join(' ');
  }
  // innerText leaves out what stands in shadow roots and slots.
  const textOf = e => clean(e.innerText) || flatText(e);

  const shown = (e, clear) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 3 && r.height > 3 && s.visibility !== 'hidden' && (clear || s.opacity !== '0'); };
  // What the person sees of a control. A checkbox drawn by its page is transparent, or hidden under its
  // label, which then takes the click. A link can have no box of its own around its picture.
  const face = e => {
    if (e.matches(TICK)) return (!shown(e, true) && [...(e.labels ?? [])].find(l => shown(l))) || e;
    return (e.matches('a,button') && !shown(e) && [...e.querySelectorAll('*')].find(c => shown(c))) || e;
  };
  // Its place. A link that goes on in the next line has two boxes, with other text between them.
  const boxOf = e => { const f = face(e), lines = [...f.getClientRects()]; return lines.length > 1 ? lines.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a)) : f.getBoundingClientRect(); };
  const at = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  // Whether a click at a point reaches a control: nothing covers it, clips it or makes it inert.
  function takes(e, x, y) {
    let hit = document.elementFromPoint(x, y);
    for (let n; (n = hit?.shadowRoot?.elementFromPoint(x, y)) && n !== hit;) hit = n;
    const f = face(e);
    return !!hit && (within(e, hit) || within(f, hit) || [...(e.labels ?? [])].some(l => within(l, hit)) || (within(hit, e) && e.getRootNode().elementsFromPoint(x, y).some(h => within(f, h))));
  }

  // ---------- What a control is and what it is called ----------
  const raw = e => (e.getAttribute('role') ?? '').trim().toLowerCase().split(/\s+/)[0];
  function roleOf(e) {
    if (loose.has(e)) return 'button';
    const tag = e.tagName.toUpperCase(), role = raw(e), field = tag === 'INPUT' || tag === 'TEXTAREA'; // the tag of a link in an SVG is in lower case
    if (tag === 'SELECT') return 'dropdown';
    if (ROLES.includes(role) && !(field && /box$/.test(role) && role !== 'checkbox')) return { menuitemradio: 'menuitem', menuitemcheckbox: 'menuitem', treeitem: 'link', searchbox: 'textbox' }[role] ?? role;
    if (tag === 'INPUT' && /^(checkbox|radio)$/.test(e.type)) return e.type;
    // a field that cannot be typed into opens something: a calendar, a list
    if (field) return e.readOnly || /^(submit|button|image|reset)$/.test(e.type) ? 'button' : 'textbox';
    return { BUTTON: 'button', SUMMARY: 'button', A: 'link' }[tag] ?? 'textbox';
  }
  const hrefOf = e => e.href?.baseVal ?? e.href ?? '';
  // The text of a <label> holds the options of a list in it too.
  const labelOf = e => { const l = e.labels?.[0]; return l?.querySelector('select') ? flatText(l, 100, 'select') : clean(l?.innerText); };
  const labelledBy = e => clean((e.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => (id && e.getRootNode().getElementById?.(id)?.textContent) || '').join(' '));
  // The words next to a field that has no label: of the nearest box around it without another field.
  const beside = e => { for (let n = up(e), k = 0; n && k < 4 && n.querySelectorAll(`${TEXT},select`).length < 2; n = up(n), k++) { const text = flatText(n, 100, QUERY); if (text) return text.length <= 60 ? text : ''; } return ''; };
  const wordsOf = id => (id?.length > 2 && id.length < 40 && /^[a-z]+(?:[ _-][a-z]+)*$/i.test(id) ? id.replace(/[ _-]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2') : ''); // "main-menu-trigger", "deleteButton"
  const ownLabel = e => labelledBy(e) || clean(e.getAttribute('aria-label')) || labelOf(e) || clean(e.placeholder);
  function nameOf(e) {
    const role = roleOf(e), label = ownLabel(e);
    if (role === 'textbox') return (label || clean(e.getAttribute('aria-placeholder') || e.querySelector('[data-placeholder]')?.dataset.placeholder || e.dataset.placeholder || e.title) || (e.matches(TEXT) && beside(e)) || clean([e.name, e.id].find(n => /^[a-z][a-z _-]{1,30}$/i.test(n ?? '')))).slice(0, 80);
    if (role === 'dropdown') return (label || clean(e.title) || beside(e) || clean(e.name || e.id)).slice(0, 80);
    // The value of a <button> is not on the page. What a read-only field shows is its name, but not a code or a card number.
    const value = role === 'button' && e.tagName === 'INPUT' && e.type !== 'password' && !(e.readOnly && (isSecret(e, label || clean(e.title || e.name)) || secretName(beside(e)))) ? clean(e.value) : '';
    if (e.readOnly) return [label || clean(e.title || e.name), value].filter(Boolean).join(': ').slice(0, 80);
    return (label || textOf(e) || value || clean(e.title || e.querySelector('img[alt]')?.alt || e.querySelector('svg title')?.textContent || e.querySelector('[aria-label]')?.getAttribute('aria-label') || e.alt)
      || (e.matches(TICK) ? clean(e.nextSibling?.textContent || e.parentElement?.innerText) : '') || (e.matches('input[type=submit],input[type=image]') ? (e.parentElement.matches('form,fieldset,td,body') || e.parentElement.querySelector(`${TEXT},select`) ? '' : textOf(e.parentElement)) || 'Submit' : '') || (role === 'button' ? wordsOf(e.dataset.testid) || wordsOf(e.id) || wordsOf(e.tagName === 'BUTTON' ? e.value : '') : '')).slice(0, 80);
  }
  // A field whose text nobody should see: by its type, its autocomplete word or its name. Not by help in its
  // label ("Username Forgot your password?") or next to it, and never one for an address or a search.
  const CODE = /\bpin\b|пин.?код|\bcv[vc]2?\b|card.?number|номер карты|one.time code/i, PASSWORD = /passw|passcode|passphrase|парол/i, HELP = /\b(forgot|lost|reset|no|without)\b.*|(забыли|сброс|без ).*/i;
  const secretName = name => CODE.test(name) || PASSWORD.test(name.replace(HELP, ''));
  const isSecret = (e, name) => e.type === 'password' || /password|one-time-code|cc-(number|csc)/.test(e.autocomplete ?? '')
    || (secretName(name) && !/^(email|url)$/.test(e.type) && !searches(e) && (ownLabel(e) !== '' || name !== beside(e)));
  // The button that Enter in a field presses, also while it is disabled: its name, or null.
  const sends = e => { const b = [...(e.form?.elements ?? [])].find(x => x.matches('button:not([type=button],[type=reset]),input[type=submit]')) ?? e.form?.querySelector('input[type=image]'); return b ? nameOf(b) : null; };
  // A field for a search, also when only the box around it says so.
  const TEXT = 'input:not([type=hidden],[type=checkbox],[type=radio],[type=submit],[type=button],[type=image],[type=reset]),textarea';
  const searches = e => e.type === 'search' || raw(e) === 'searchbox' || e.closest('search,[role=search]')?.querySelectorAll(TEXT).length === 1;
  // The words right before an entry in its line of text: what a note such as "[en]" is about.
  const NOTE = /^[[(].*[\])]$/;
  const before = e => {
    let text = '';
    for (let n = e; n && text.length < 40;) {
      if (!n.previousSibling) { n = up(n); if (n && !/^inline/.test(getComputedStyle(n).display)) break; continue; }
      n = n.previousSibling;
      if (n.nodeType === Node.TEXT_NODE) text = n.data + text;
      else if (n.nodeType === Node.ELEMENT_NODE) { if (n.localName === 'br' || !/^inline/.test(getComputedStyle(n).display)) break; text = `${n.innerText ?? ''}${text}`; }
    }
    text = clean(text);
    if (text.length > 40) text = text.slice(-40).replace(/^\S*\s/, '');
    return /\p{L}/u.test(text) ? text : '';
  };
  const HEAD = 'h1,h2,h3,h4,h5,h6,[role=heading],legend,caption,dt';
  // Menus and columns beside the content.
  const ASIDE = 'nav,aside,header,footer,[role=navigation],[role=complementary],[role=banner],[role=contentinfo],[role=menubar]';
  // How the page says that a table is sorted by this header: "ascending", "descending" or, by a class only, "yes".
  function sortOf(e) {
    const head = e.closest('th,[role=columnheader]'), way = head?.getAttribute('aria-sort');
    return /^(asc|desc)ending$/.test(way) ? way : head && [...head.classList].some(c => /sort(ed)?[-_]?(asc|desc|up|down)/i.test(c)) ? 'yes' : null;
  }
  // The entry of a menu, of tabs or of a list of pages that is open now. Page numbers often say it by a class.
  const isOpen = (e, name) => e.matches('[aria-current]:not([aria-current=false],[aria-current=date],[aria-current=time]),[aria-selected=true]')
    || (/^\d{1,4}$/.test(name) && [e, up(e)].some(n => [...n.classList].some(c => /(^|[-_])(active|current|selected)$/i.test(c))));
  // Entries of one list have the same tag and classes, but for their number and state ("odd", "active").
  const kindOf = e => `${e.tagName} ${[...e.classList].filter(c => !/(^|[-_])(odd|even|first|last|active|selected|current|alt|open|closed|read|unread|visited|checked|done|completed?|finished|resolved|focus(ed)?|hover|\d+)$/i.test(c)).join(' ')}`;

  // Elements with the hand cursor that their parents do not have, a name, and no listed control in, around
  // or behind them (the label of a checkbox). Prices often have the hand too. A field that nobody sees does
  // not count: a list that the page draws itself has one in its box. A clear <select> over the box does: it
  // takes the press and opens a list of the browser.
  const PRICE = /^[^\p{L}]*[$€£₽¥][^\p{L}]*$|^[\d\s.,]+\s?(руб|zł|usd|eur)\.?$/iu;
  function looseOf(page, real, visible) {
    const around = new Set(), found = new Set();
    for (const e of real) if (visible(e) || !(e.matches(TEXT) || (e.localName === 'select' && boxOf(e).width < 8))) for (let n = up(e); n && !around.has(n); n = up(n)) around.add(n);
    const hands = new Set(page.filter(e => getComputedStyle(e).cursor === 'pointer')), covers = l => l?.type === 'file' || (real.has(l) && visible(l));
    for (const e of page) {
      if (around.has(e) || !(e.matches(SORTED) || (hands.has(e) && !hands.has(up(e)))) || e.matches(OFF) || (e.localName === 'label' && covers(e.control))) continue;
      let n = e;
      while (n && !real.has(n) && !found.has(n)) n = up(n);
      const name = n ? '' : textOf(e) || clean(e.getAttribute('aria-label') || e.title);
      if (name && name.length <= 80 && !PRICE.test(name) && visible(e)) found.add(e);
    }
    return found;
  }
  // The control for the next page of a list: in a long page it is the last of hundreds.
  const NEXT = /^\W*(next|more|older|load more|show more|see more|view more|далее|ещё|еще|следующ\p{L}*|показать ещё|показать еще|загрузить ещё)( (page|pages|posts|results|items|stories|страниц\p{L}*))?\W*$/iu;
  const isNext = (e, name) => e.matches('[rel~=next]') || NEXT.test(name);
  const fixedBox = e => { let box = null; for (let n = e; n; n = up(n)) if (getComputedStyle(n).position === 'fixed') box = n; return box; };
  const front = () => document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  // A box over the page that is no dialog by its role: all that takes a click is in it, and it covers the rest.
  function sheetOver(here, drawn) {
    const e = front(), box = here.length && e ? fixedBox(here[0]) : null;
    return box && within(box, e) && here.every(c => within(box, c)) && drawn.some(c => !within(box, c)) ? box : null;
  }
  // Whether a frame or a fixed box lies over the middle of the view.
  const veiled = () => { const e = front(); return !!e && (/^(iframe|frame|object|embed)$/.test(e.localName) || !!fixedBox(e)); };

  // Controls of the page in order: those in the view, then those of `reach` views below it, then those
  // above it, `limit` in all (the caller scrolls to a control that is not in view); or the whole page.
  function observe({ reach = 3, limit = 120, whole = false } = {}) {
    const memo = f => { const known = new Map(); return e => { if (!known.has(e)) known.set(e, f(e)); return known.get(e); }; };
    const box = memo(boxOf), name = memo(nameOf), role = memo(roleOf);
    // A box that scrolls by itself (a long menu): what is out of its view comes with the wheel, as the page does.
    const turns = memo(n => { if (n.scrollHeight <= n.clientHeight + 8 || !/auto|scroll|overlay/.test(getComputedStyle(n).overflowY)) return false; const r = n.getBoundingClientRect(); return r.top < innerHeight - 4 && r.bottom > 4; });
    const roller = memo(n => (!n || n === document.body || n === document.documentElement ? null : turns(n) ? n : roller(up(n))));
    // Its border and its scroll bar are no part of its view, and a point on the very edge hits what is behind it.
    const cut = e => { const n = roller(up(e)), r = n?.getBoundingClientRect(), y = box(e).top + box(e).height / 2; return !!n && (y < r.top + n.clientTop + 1 || y > r.bottom - (n.offsetHeight - n.clientTop - n.clientHeight) - 1); };
    const inView = memo(e => box(e).top < innerHeight - 4 && box(e).bottom > 4 && !cut(e));
    const below = e => whole || (box(e).top < innerHeight * reach - 4 && box(e).bottom > 4);
    const above = e => box(e).bottom <= 4 && box(e).bottom > -innerHeight * (reach - 1);
    const visible = memo(e => { const f = face(e), r = box(e); return shown(f, f.matches(TICK)) && r.left < innerWidth && r.right > 0; });
    const middle = r => [Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)), Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2))];
    // what is fixed out of the view (a closed sheet) does not come with the page
    const pinned = memo(n => !!n && !turns(n) && (getComputedStyle(n).position === 'fixed' || pinned(up(n))));
    // the open suggestions of the field with the focus go away when it loses the focus (`leave`)
    const now = document.activeElement, drops = !now?.matches(`${TEXT},[role=combobox]`) ? [] : ['aria-controls', 'aria-owns'].flatMap(k => (now.getAttribute(k) ?? '').split(/\s+/)).map(id => id && document.getElementById(id)).filter(Boolean);
    const under = (x, y) => drops.length > 0 && drops.some(l => within(l, document.elementFromPoint(x, y)));
    // Buttons that fade in under the mouse do take a click; links like that are mostly the anchors of headings.
    const faded = memo(e => !e.matches(TICK) && !face(e).checkVisibility({ opacityProperty: true }));
    const free = e => (inView(e) ? (takes(e, ...middle(box(e))) || under(...middle(box(e)))) && !(faded(e) && role(e) === 'link') : !pinned(e));
    const page = deep(document.body);
    // the outer one of two nested controls is left out when it only holds the inner one
    const real = new Set(page.filter(e => e.matches(QUERY) && !(e.matches('[role=combobox]') && e.querySelector(TEXT)) && !(e.matches('[role=treeitem]') && e.querySelector('[role=treeitem]'))));
    loose = looseOf(page, real, visible);
    const every = page.filter(e => real.has(e) || loose.has(e));
    const seen = every.filter(e => !e.matches(OFF) && visible(e)), all = seen.filter(free);

    // An open dialog is the page while the rest cannot be used. A cookie bar or a chat may call itself a
    // dialog too, but the controls outside it still take clicks. Its own box can be empty, with the
    // contents placed elsewhere, and a closed one can wait below the view, so its controls in the view
    // count; without any it only counts while it covers all.
    const here = all.filter(inView), holds = memo(d => here.some(e => within(d, e)));
    const blocked = !here.length && seen.some(inView);
    // A page can call a small box modal while everything else still works.
    const outside = d => here.filter(e => !within(d, e)).length, covers = d => within(d, front()) || seen.some(e => inView(e) && !within(d, e) && !free(e)), modal = d => d.matches('dialog:modal') || (d.matches('[aria-modal=true]') ? outside(d) <= Math.max(3, here.length - outside(d)) : !outside(d) && covers(d));
    const dialogs = page.filter(e => e.matches('dialog[open],[role=dialog],[role=alertdialog]') && (holds(e) || (blocked && shown(e))));
    const dialog = dialogs.findLast(d => (holds(d) ? modal(d) : true)) ?? sheetOver(here, seen.filter(inView));
    const popups = dialog ? [] : dialogs.filter(holds);
    let list = (dialog ? all.filter(e => within(dialog, e)) : all).filter(e => below(e) || above(e) || isNext(e, name(e)));

    if (!whole) {
      list = list.filter(e => name(e) || /^(textbox|dropdown)$/.test(role(e)));
      // Two links to one address (a picture and its title) are one choice, or they split its probability.
      const first = new Map(), drop = new Set(), titles = new Map(); // the links with words, by their address and name
      for (const e of list) if (role(e) === 'link' && textOf(e)) { const key = `${hrefOf(e)} ${name(e)}`; if (!titles.has(key)) titles.set(key, []); titles.get(key).push(e); }
      for (const e of list) {
        const to = hrefOf(e), other = first.get(to);
        if (role(e) !== 'link' || !to) continue;
        if (/^javascript:|#!?$/i.test(to) || to === location.href) { // no address: only a picture right beside its title
          const near = up(up(up(e) ?? e) ?? e) ?? e;
          if (!textOf(e) && titles.get(`${to} ${name(e)}`)?.some(o => !drop.has(o) && within(near, o))) drop.add(e);
          continue;
        }
        if (!other) first.set(to, e);
        else if (name(e) === name(other) ? inView(e) && !inView(other) : textOf(e) && !textOf(other)) { drop.add(other); first.set(to, e); }
        else if (name(e) === name(other) || !textOf(e)) drop.add(e);
      }
      // So are an entry and the only control in it, when both have one name.
      for (const e of list) if (/^(option|menuitem|treeitem|tab|link|button)$/.test(raw(e))) { const inner = [...e.querySelectorAll(QUERY)].filter(o => real.has(o)); if (inner.length === 1 && name(inner[0]) === name(e)) drop.add(e); }
      // What the person sees comes first: a dialog, then the view. A cookie bar is often the last in the page.
      const rank = e => (popups.some(d => within(d, e)) || isNext(e, name(e)) ? 0 : faded(e) ? 4 : inView(e) ? 1 : below(e) ? 2 : 3);
      const order = list.filter(e => !drop.has(e)).map((e, k) => ({ e, k, r: rank(e) })).sort((a, b) => a.r - b.r || loose.has(a.e) - loose.has(b.e) || (a.r === 3 ? b.k - a.k : a.k - b.k)), keep = new Set(order.slice(0, limit).map(x => x.e));
      list = list.filter(e => keep.has(e));
    }
    nodes = list; names = list.map(name);

    // The place in a list: the nearest ancestor with siblings of its kind that hold a control.
    const listsOf = controls => {
      const held = new Set(), lists = new Map();
      for (const e of controls) for (let n = e; n && !held.has(n); n = up(n)) held.add(n);
      return parent => {
        if (lists.has(parent)) return lists.get(parent);
        const kinds = new Map(), places = new Map();
        for (const e of childrenOf(parent)) if (held.has(e)) { const kind = kindOf(e); if (!kinds.has(kind)) kinds.set(kind, []); kinds.get(kind).push(e); }
        for (const like of kinds.values()) like.forEach((x, k) => places.set(x, [k + 1, like.length]));
        lists.set(parent, places);
        return places;
      };
    };
    // the words that only a script makes controls do not count for the others: "Share" in a card is no list
    const realLists = listsOf(real), allLists = listsOf(every);
    const position = e => {
      const lists = loose.has(e) ? allLists : realLists;
      let pair = null; // two of a kind are often the parts of one entry: its title and its buttons
      for (let n = e; n && n !== document.body; n = up(n)) {
        const place = lists(n.parentNode).get(n);
        if (!(place?.[1] > 1) || /^T[DH]$/.test(n.tagName) || !(n !== e || /^(A|LI)$/.test(n.tagName) || raw(n) === 'link')) continue;
        if (place[1] > 2) return [...place, n];
        pair ??= [...place, n];
      }
      return pair;
    };
    const near = memo(n => textOf(n).slice(0, 70));
    const controls = nodes.map((e, i) => {
      const r = box(e), place = position(e), text = place ? near(place[2]) : '', ticks = /checkbox|radio|switch/.test(raw(e) || role(e));
      const options = role(e) === 'dropdown' ? [...e.options].filter(o => !o.disabled).map(o => clean(o.text)) : null, password = role(e) === 'textbox' && isSecret(e, name(e));
      const value = options ? clean(e.selectedOptions[0]?.text) : role(e) !== 'textbox' ? null : password ? '•'.repeat((e.value ?? e.innerText).length) : clean(e.value ?? e.innerText);
      return { i, role: role(e), name: name(e) || (whole ? 'icon' : ''), loose: loose.has(e) || e.localName === 'summary', href: hrefOf(e), line: e.tagName === 'INPUT', password, sends: role(e) === 'textbox' ? sends(e) : null, search: role(e) === 'textbox' && searches(e), below: r.top > innerHeight - 8, far: !inView(e) && !popups.some(d => within(d, e)),
        exact: role(e) === 'textbox' && EXACT.test(e.type) ? e.type : null, filled: filled.get(e)?.value === e.value ? filled.get(e)?.text : null,
        value, options, checked: ticks ? e.checked ?? e.getAttribute('aria-checked') === 'true' : null, position: place && [place[0], place[1]], around: text === name(e) || NOTE.test(name(e)) ? before(e) : text, current: !ticks && isOpen(e, name(e)), aside: !!e.closest(ASIDE), next: isNext(e, name(e)), sorted: sortOf(e), box: [r.x, r.y, r.width, r.height].map(Math.round) };
    });

    // What belongs to a field: its form or dialog, or the nearest box around it that has a button.
    const groups = new Set();
    for (const b of page) if (b.matches(BUTTON)) for (let n = up(b); n && !groups.has(n); n = up(n)) groups.add(n);
    const climb = (e, stop) => { let n = up(e); while (n && !stop(n)) n = up(n); return n; };
    for (const c of controls) if (c.value !== null || c.checked !== null) {
      const own = climb(nodes[c.i], n => n.matches(FORM)), group = own ?? climb(nodes[c.i], n => groups.has(n)) ?? document.body;
      Object.assign(c, { form: !!own, saves: controls.filter(b => b.role === 'button' && within(group, nodes[b.i])).map(b => b.i) });
    }
    // The text around a link tells apart links of one name, and says what a note ("[en]") is about; elsewhere
    // it is noise.
    const count = {};
    let heads = null;
    for (const c of controls) count[c.role + c.name] = (count[c.role + c.name] ?? 0) + 1;
    for (const c of controls) if (c.role === 'link' && count[c.role + c.name] === 1 && !NOTE.test(c.name)) c.around = '';
    // What still looks alike ("Hooks" twice in a menu) takes the heading above it.
    const alike = {};
    for (const c of controls) (alike[c.role + c.name + c.around] ??= []).push(c);
    for (const same of Object.values(alike)) {
      if (same.length < 2 || whole) continue;
      heads ??= page.map((e, k) => [e, k]).filter(([e]) => e.matches(HEAD) && shown(e));
      const titles = same.map(({ i }) => { const k = page.indexOf(nodes[i]), h = heads.findLast(([e, n]) => n < k && !within(nodes[i], e) && !within(e, nodes[i])); return h ? clean(textOf(h[0])).slice(0, 40) : ''; });
      if (new Set(titles).size > 1) same.forEach((c, k) => { c.around = titles[k] || c.around; });
    }
    const words = e => { const plain = clean(e.innerText); return plain.length > 40 ? plain : flatText(e) || plain; };
    const rolls = n => n.scrollHeight - n.clientHeight - n.scrollTop > 8 && n.clientHeight > 80 && /auto|scroll|overlay/.test(getComputedStyle(n).overflowY), root = document.scrollingElement;
    // covered: nothing in the view takes a click, and no dialog here says why (a frame of another site).
    // more: whether the page, or the dialog, scrolls further down.
    return { title: clean(document.title).slice(0, 100), url: location.href, dialog: !!dialog, covered: blocked && veiled(), more: dialog ? page.some(n => (within(dialog, n) || within(n, dialog)) && rolls(n)) : (!!root && root.scrollHeight - root.clientHeight - root.scrollTop > 8) || [document.body, ...page].some(rolls), popups: popups.map(d => controls.filter(c => within(d, nodes[c.i])).map(c => c.i)), buttons: page.some(e => e.matches(BUTTON) && shown(e) && (!dialog || within(dialog, e))),
      text: ([dialog, document.querySelector('main'), document.body].filter(Boolean).map(words).find(Boolean) ?? '').slice(0, 500), controls };
  }

  // Where a control is now: { box: [x, y, width, height], view: [width, height], name, same: it is called as
  // in the list, covered: something else would get the click }, or null when it is gone. center: move it to
  // the middle of the view first.
  function locate(i, center = false) {
    const e = nodes[i];
    if (!e?.isConnected) return null;
    if (center) e.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = boxOf(e), name = nameOf(e), x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!r.width || !r.height) return null; // hidden meanwhile: a menu that has closed
    return { box: [r.x, r.y, r.width, r.height], view: [innerWidth, innerHeight], name, same: name === names[i], covered: x > 0 && y > 0 && x < innerWidth && y < innerHeight && !takes(e, x, y) };
  }

  const leave = () => document.activeElement?.blur();

  // ---------- The keys ----------
  // While a text is typed: a password reaches only its field, or the next box of a code; any other text only a
  // field, not a button that a new dialog has focused. guard(i) before the keys, guard(-1) after them: whether
  // a key went astray.
  let keyed = null, lost = false;
  function guard(i, secret = false) { const was = lost; keyed = nodes[i] ? { e: nodes[i], secret } : null; lost = false; return was; }
  for (const type of ['keydown', 'keypress', 'keyup']) addEventListener(type, e => {
    if (!keyed || !e.isTrusted) return;
    const to = e.composedPath()[0], field = to.isContentEditable || to.matches?.(TEXT);
    if (within(keyed.e, to) || (field && (keyed.secret ? isSecret(to, nameOf(to)) : true))) return;
    lost = true; e.preventDefault(); e.stopImmediatePropagation();
  }, true);

  // ---------- The press ----------
  // Before a click: report which control the next press hits (-1: none; arm(-1) takes that back), and keep
  // a link or a form in this tab (the run controls only this tab). strict: the person allowed this very
  // control, so it must still have its name when it is pressed.
  const textNear = e => clean(up(up(e) ?? e)?.innerText).slice(0, 200);
  // What a run has changed on links and forms goes back at its end, by arm(-1, true). After a press it is too
  // early: Enter can still send the form.
  const changed = [];
  const change = (e, key, value) => { const old = e.getAttribute(key), put = v => (v === null ? e.removeAttribute(key) : e.setAttribute(key, v)); changed.push(() => put(old)); put(value); };
  // aim: the box that the run presses in; a press outside it is the person's own (the tab may be unlocked).
  function arm(i, strict = false, aim = null) {
    const e = nodes[i];
    keyed = null;
    astray = false; // a wrong press without a click (a disabled button) must not swallow the person's next key
    armed = e ? { e, box: boxOf(e), tag: e.tagName, name: nameOf(e), near: textNear(e), strict, aim } : null;
    if (!e && strict) for (const back of changed.splice(0).reverse()) back();
    if (!e) return;
    const base = document.querySelector('base[target]')?.target, frames = [...document.querySelectorAll('iframe,frame')].map(f => f.name);
    const leaves = target => !!target && !/^_(self|parent|top)$/i.test(target) && !frames.includes(target);
    const link = e.closest('a[href],area[href]'), form = e.form;
    if (link && leaves(link.getAttribute('target') || base)) change(link, 'target', '_self');
    if (form && leaves(e.getAttribute('formtarget') || form.getAttribute('target') || base)) { change(e, 'formtarget', null); change(form, 'target', '_self'); }
  }
  // The control that a press at (x, y) uses: the armed one, another one or none (-1). It is the armed one
  // when the innermost control there is this one, or a part of it (its checkbox, a button in a link) that
  // has no other name. A page may put
  // a copy in its place (the search field of Wikipedia): the same tag, name and text around it.
  function pressedBy(target, path, x, y) {
    const { e, box, tag, name, near, strict } = target, own = nodes.indexOf(e), copy = n => !e.isConnected && loose.has(e) && n.tagName === tag && textOf(n) === name;
    const inner = path.find(n => n.matches?.(QUERY) || loose.has(n) || copy(n));
    if (!e.isConnected) return inner && inner.tagName === tag && (copy(inner) || nameOf(inner) === name) && textNear(inner) === near && at(box, x, y) ? own : nodes.indexOf(inner);
    const part = inner && inner !== e && within(e, inner) && (inner.matches(TICK) || (loose.has(e) && inner.matches(`${TEXT},select`) && !shown(inner)) || ['', name].includes(nameOf(inner)));
    if ((!inner || inner === e || part || within(inner, e)) && takes(e, x, y) && !(strict && nameOf(e) !== name)) return own;
    return inner === e ? -1 : nodes.indexOf(inner);
  }
  // The press, not the click: a page may swap the element between the two. A press on anything else than
  // the armed control (the layout moved, or something new covers it) does not reach the page.
  addEventListener('pointerdown', e => {
    if (!e.isTrusted) return;
    const target = armed, [ax, ay, aw, ah] = target?.aim ?? [];
    astray = false;
    if (target?.aim && !at({ left: ax - 1, top: ay - 1, right: ax + aw + 1, bottom: ay + ah + 1 }, e.clientX, e.clientY)) return;
    armed = null;
    if (!target) return;
    const i = pressedBy(target, e.composedPath(), e.clientX, e.clientY);
    astray = i !== nodes.indexOf(target.e);
    api?.runtime?.sendMessage({ to: 'offscreen', type: 'press', x: e.clientX, y: e.clientY, i }).catch(() => {});
  }, true);
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) addEventListener(type, e => {
    if (!astray || !e.isTrusted) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (type === 'click') astray = false;
  }, true);

  // ---------- Fields with parts (date, time) and number fields ----------
  // Keys go into the part of a date field that the click has hit, in the order of the browser's language, so
  // these fields get their value from here. null: the text can be read in more than one way (01/02/2027).
  const EXACT = /^(date|time|month|week|datetime-local|number)$/, two = n => String(n).padStart(2, '0');
  const MONTHS = ['jan', 'feb', 'mar|mär|mae', 'apr', 'ma[iy]', 'jun', 'jul', 'aug', 'sep', 'o[ck]t', 'nov', 'de[cz]'].map((m, i) => new RegExp(`^(${m}|${['янв', 'фев', 'мар', 'апр', 'ма[йя]', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'][i]})`, 'i'));
  const monthOf = word => MONTHS.findIndex(m => m.test(word)) + 1;
  function dayOf(s) {
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
    if (m) return m.slice(1).map(Number);
    if ((m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s))) return [+m[3], +m[2], +m[1]];
    if ((m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s))) { const [a, b, y] = m.slice(1).map(Number); return a > 12 || a === b ? [y, b, a] : b > 12 ? [y, a, b] : null; }
    if ((m = /^(\d{1,2})(?:st|nd|rd|th|\.)?\s+(?:of\s+|de\s+)?(\p{L}+)\.?,?\s+(?:de\s+)?(\d{4})(?:\s*г(?:\.|ода)?)?$/iu.exec(s))) return [+m[3], monthOf(m[2]), +m[1]];
    if ((m = /^(\p{L}+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/iu.exec(s))) return [+m[3], monthOf(m[1]), +m[2]];
    return null;
  }
  function clockOf(s) {
    const m = /^(\d{1,2})(?:[:.](\d{2})(?::(\d{2}))?)?\s*([ap])?\.?(?:m\.?)?$/i.exec(s);
    if (!m || (!m[2] && !m[4]) || (m[4] && (m[1] < 1 || m[1] > 12))) return null;
    return `${two(m[4] ? (m[1] % 12) + (/p/i.test(m[4]) ? 12 : 0) : +m[1])}:${m[2] ?? '00'}${m[3] ? `:${m[3]}` : ''}`;
  }
  // "1 250,50" and "1,250.50" -> "1250.50"
  function numberOf(s) {
    const m = /^([-+−]?)(\d{1,3}(?:[\s,'’]\d{3})+|\d{1,3}(?:\.\d{3}){2,}|\d{1,3}(?:\.\d{3})+(?=,)|\d+)(?:[.,](\d+))?$/.exec(s);
    return m && `${/[-−]/.test(m[1]) ? '-' : ''}${m[2].replace(/\D/g, '')}${m[3] ? `.${m[3]}` : ''}`;
  }
  function exact(type, text) {
    const s = clean(text), date = x => { const d = dayOf(x); return d && d[1] ? `${d[0]}-${two(d[1])}-${two(d[2])}` : null; };
    if (type === 'number') return numberOf(s);
    if (type === 'date') return date(s);
    if (type === 'time') return clockOf(s);
    if (type === 'week') { const m = /^(\d{4})-?W(\d{1,2})$/i.exec(s); return m && `${m[1]}-W${two(m[2])}`; }
    if (type === 'month') {
      const m = /^(\d{4})[-/.](\d{1,2})$/.exec(s), n = /^(\d{1,2})[-/.](\d{4})$/.exec(s), w = /^(\p{L}+)\.?,?\s+(\d{4})(?:\s*г(?:\.|ода)?)?$/iu.exec(s), k = w && monthOf(w[1]);
      return m ? `${m[1]}-${two(m[2])}` : n ? `${n[2]}-${two(n[1])}` : k ? `${w[2]}-${two(k)}` : null;
    }
    const m = /^(.+?)(?:T|,?\s+(?:(?:at|в|um)\s+)?)(\d{1,2}(?:[:.]\d{2}(?::\d{2})?)?(?:\s*[ap]\.?m\.?)?)$/i.exec(s), d = m && date(m[1]), c = m && clockOf(m[2]);
    return d && c ? `${d}T${c}` : null;
  }
  // Put a text into such a field, with the events of a person's entry. What the field cannot hold stays out.
  const filled = new WeakMap(); // field -> { text, value }: the planner hears that the text is in it
  function fill(i, text) {
    const e = nodes[i], value = e?.isConnected ? exact(e.type, text) : null, old = e?.value;
    if (!value) return false;
    e.focus({ preventScroll: true });
    e.value = value;
    if (!e.value) { e.value = old; return false; } // 30 February
    for (const type of ['input', 'change']) e.dispatchEvent(new Event(type, { bubbles: true }));
    if (e.isConnected && e.value !== value && !(e.type === 'number' && +e.value === +value)) return false;
    filled.set(e, { text, value: e.value });
    return true;
  }

  // Whether a field holds a text. A field that is gone did take it, and a page may format it ("1,000").
  const letters = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  function holds(i, text) {
    const e = nodes[i], value = e?.value ?? e?.innerText ?? '';
    if (!e?.isConnected || value.includes(text)) return true;
    if (e.maxLength === 1 && text.length > 1) { // a code with a box for each character
      const row = [...(e.form ?? document).querySelectorAll('input[maxlength="1"]')], all = row.slice(row.indexOf(e)).map(x => x.value).join('') === text.replace(/[\s-]/g, '');
      if (all) filled.set(e, { text, value: e.value });
      return all;
    }
    if (EXACT.test(e.type)) { const want = exact(e.type, text); return want !== null && (value === want || (e.type === 'number' && +value === +want)); }
    const number = numberOf(clean(text));
    if (/[.-]/.test(number ?? '')) return +number === +(numberOf(clean(value.replace(/[^\d\s.,'’+−-]/g, ''))) ?? NaN); // a mask can drop the point or the minus
    return !!letters(text) && letters(value).includes(letters(text));
  }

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
  const HOST = ':host { all: initial !important; display: block !important; position: fixed !important; inset: 0 !important; width: auto !important; height: auto !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: none !important; overflow: visible !important; direction: ltr !important; z-index: 2147483647 !important;';
  const WATCH_MS = 300;
  function open(id, css, mine = true) {
    const port = api.runtime.connect({ name: `dexterity-ask:${id}` }), host = document.createElement('div'), root = host.attachShadow({ mode: 'closed' }), sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    const undo = [], on = (type, f, options = true) => { addEventListener(type, f, options); undo.push(() => removeEventListener(type, f, options)); };
    on('pointerdown', e => { if (!e.composedPath().includes(host)) mine = false; });
    const close = () => { for (const f of undo.splice(0)) f(); host.remove(); };
    // Outside an open modal dialog everything is inert, and a press outside a menu closes it, so the host
    // goes into the last one that is open, and above it as a popover.
    const homes = () => [...deep(document.body).filter(e => e !== host && e.matches('dialog:modal,[popover]:popover-open')).reverse(), document.documentElement];
    const usable = () => { const r = (root.querySelector('section') ?? host).getBoundingClientRect(); return host.isConnected && host.checkVisibility() && host.getRootNode().elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === host; };
    // a layer outside the modal dialog on top is inert, wherever it stands in the page
    const show = () => { for (const home of homes()) { home.append(host); host.popover = 'manual'; if (!host.matches(':popover-open')) host.showPopover(); if (usable()) return; } };
    // In a frame the keys would not come here.
    const focused = document.activeElement;
    const keys = () => { if (!focused?.matches('iframe,frame,object,embed')) return; host.tabIndex = -1; host.focus({ preventScroll: true }); undo.push(() => focused.focus({ preventScroll: true })); };
    // The page hears nothing of a press on the question, not in its capture phase either: it would close its
    // menu. So the press ends here, and `pressed` gets the element of the question (with a key: the focused one).
    let pressed = null;
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) on(type, e => {
      if (!e.composedPath().includes(host)) return;
      e.stopImmediatePropagation();
      if (type === 'pointerdown') e.preventDefault();
      if (type === 'click' && e.isTrusted && !hidden) pressed(e, e.detail ? root.elementFromPoint(e.clientX, e.clientY) : root.activeElement);
    });
    port.onDisconnect.addListener(close); on('pagehide', close);
    const finish = answer => { close(); port.postMessage({ answer }); };
    // Something lies over the question, also a layer that lets the clicks through: then no answer counts, and
    // the question comes to the top again.
    let hidden = false;
    const eye = new IntersectionObserver(seen => { hidden = !seen.at(-1).isVisible; }, { trackVisibility: true, delay: 100 });
    undo.push(() => eye.disconnect());
    return {
      host, root, finish, on, onPress(f) { pressed = f; }, watch: e => eye.observe(e),
      // A shortcut of the browser (Ctrl+1) or a held key is no answer. Escape counts in a field too, or it
      // would close the dialog of the page with the question in it.
      onKey(f) { on('keydown', e => { if (hidden) return; const at = e.composedPath()[0], typing = !mine && (at.isContentEditable || at.matches?.('input,textarea,select')); if (e.isTrusted && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && !e.isComposing && (e.key === 'Escape' || !typing)) f(e); }); },
      // The page can remove the question, hide it or open something above it. It comes back while `valid()`.
      show(valid, update = () => {}) {
        show(); keys();
        const timer = setInterval(() => {
          if (!hidden && usable()) { update(); return; }
          if (!valid()) { finish('moved'); return; }
          try { host.remove(); show(); update(); } catch { finish('moved'); }
        }, WATCH_MS);
        undo.push(() => clearInterval(timer));
      },
    };
  }

  // Up to three numbered options, marked on the page, and extra buttons. The answer is the index of the
  // option or the answer of the button. Escape is Stop, or the last option when there is no Stop.
  // cover: the question is about a window over the page, and goes with it.
  function ask({ id, title, options, extra, note = '', cover = false, locked = true }) {
    const ui = open(id, `
      ${HOST} pointer-events: none !important; }
      section { position: fixed; z-index: 1; width: 340px; max-width: calc(100vw - 32px); max-height: calc(100vh - 16px); overflow: auto; box-sizing: border-box; padding: 14px; border-radius: 12px; background: #1a2039; color: #f0f2fa; box-shadow: 0 8px 30px #0008; pointer-events: auto; font: 15px/1.35 system-ui, sans-serif; }
      h2 { margin: 0 0 10px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
      h3 { margin: 0 0 4px; color: #f9a3c0; font-size: 12.5px; font-weight: 600; }
      button { display: flex; gap: 10px; width: 100%; box-sizing: border-box; margin: 0 0 6px; padding: 9px 10px; border: 1px solid #ffffff2e; border-radius: 8px; background: #232b4b; color: inherit; font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
      button:hover, button:focus-visible { border-color: #f9a3c0; background: #2d3760; outline: none; }
      small { display: block; color: #a9b2cd; font-size: 12.5px; }
      b { flex: none; width: 22px; height: 22px; border-radius: 11px; background: #f9a3c0; color: #1a2039; font: 700 13px/22px system-ui, sans-serif; text-align: center; }
      footer { display: flex; gap: 6px; } footer button { justify-content: center; margin: 0; background: none; font-size: 13.5px; }
      footer + small { margin-top: 8px; text-align: center; }
      i { position: fixed; box-sizing: border-box; border: 3px solid #f9a3c0; border-radius: 6px; box-shadow: 0 0 0 1px #1a2039; }
      i b { position: absolute; left: -11px; top: -11px; font-style: normal; }`, locked);
    const make = (tag, text, parent) => { const e = document.createElement(tag); if (text) e.textContent = text; parent.append(e); return e; };
    const answers = new Map(), button = (parent, answer) => { const e = make('button', '', parent); e.type = 'button'; answers.set(e, answer); return e; };
    ui.onPress((e, at) => { const b = at?.closest('button'); if (answers.has(b)) ui.finish(answers.get(b)); });
    ui.onKey(e => {
      const n = Number(e.key) - 1, answer = e.key === 'Escape' ? extra.find(x => x.answer === 'stop')?.answer ?? options.length - 1 : options[n] ? n : null;
      if (answer === null) return;
      e.preventDefault(); e.stopImmediatePropagation(); ui.finish(answer);
    });
    const card = make('section', '', ui.root), marks = []; ui.watch(card);
    card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', title);
    make('h3', 'Dexterity', card);
    make('h2', title, card).setAttribute('role', 'alert');
    options.forEach((o, k) => {
      const e = button(card, k), body = (make('b', String(k + 1), e), make('span', o.label, e));
      if (o.note) make('small', o.note, body);
      if (o.i == null || !nodes[o.i]) return;
      const mark = make('i', '', ui.root);
      make('b', String(k + 1), mark);
      marks.push({ mark, e: nodes[o.i] });
    });
    const footer = make('footer', '', card);
    for (const x of extra) button(footer, x.answer).textContent = x.label;
    if (note) make('small', note, card);
    // The marks stay on their controls when the page scrolls or changes.
    const place = () => marks.map(({ mark, e }) => {
      const r = boxOf(e), seen = e.isConnected && r.width > 0 && r.top < innerHeight && r.bottom > 0;
      Object.assign(mark.style, { display: seen ? 'block' : 'none', left: `${r.x - 4}px`, top: `${r.y - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` });
      return seen ? r : null;
    }).filter(Boolean);
    ui.on('scroll', place, { capture: true, passive: true });
    const middle = () => { const e = document.elementsFromPoint(innerWidth / 2, innerHeight / 2).find(e => e !== ui.host); return e && (fixedBox(e) ?? e); }, lid = middle(); // the box, not a turning spinner in it
    ui.show(() => !marks.length || marks.some(m => m.e.isConnected), () => { if (cover && middle() !== lid && !observe().covered) ui.finish('moved'); else place(); }); // a spinner beside the window changes too
    // The corner that hides the fewest options, again when the view changes its size (the side panel opens).
    const put = () => {
      const boxes = place(), { width, height } = card.getBoundingClientRect(), corners = [[innerWidth - width - 24, innerHeight - height - 24], [24, innerHeight - height - 24], [innerWidth - width - 24, 24], [24, 24]];
      const hides = ([x, y]) => boxes.filter(r => r.left < x + width + 16 && r.right > x - 16 && r.top < y + height + 16 && r.bottom > y - 16).length;
      const [x, y] = corners.reduce((a, b) => (hides(b) < hides(a) ? b : a));
      Object.assign(card.style, { left: `${Math.max(8, x)}px`, top: `${Math.max(8, y)}px` });
    };
    put(); ui.on('resize', put);
  }

  // The person points at a listed control: the answer is its index, or 'stop'. The page does not get
  // this click; the wheel still scrolls it.
  function point({ id, hint }) {
    const ui = open(id, `
      ${HOST} cursor: crosshair !important; }
      p { position: fixed; left: 50%; top: 16px; transform: translateX(-50%); margin: 0; padding: 10px 16px; border-radius: 10px; background: #1a2039; color: #f0f2fa; font: 15px/1.35 system-ui, sans-serif; pointer-events: none; }
      i { position: fixed; box-sizing: border-box; border: 3px solid #f9a3c0; border-radius: 6px; pointer-events: none; display: none; }`);
    const mark = document.createElement('i'), text = document.createElement('p');
    text.textContent = hint; text.setAttribute('role', 'alert'); ui.root.append(mark, text);
    // The smallest listed control under the point, or the one whose label is there.
    const under = e => nodes.map((x, i) => ({ i, r: [x, ...(x.labels ?? [])].map(y => y.getBoundingClientRect()).find(r => at(r, e.clientX, e.clientY)) })).filter(o => o.r).sort((a, b) => a.r.width * a.r.height - b.r.width * b.r.height)[0];
    ui.onKey(e => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); ui.finish('stop'); } });
    ui.host.addEventListener('pointermove', e => { const o = under(e); mark.style.display = o ? 'block' : 'none'; if (o) Object.assign(mark.style, { left: `${o.r.x - 4}px`, top: `${o.r.y - 4}px`, width: `${o.r.width + 8}px`, height: `${o.r.height + 8}px` }); });
    ui.onPress(e => { const o = under(e); if (o) ui.finish(o.i); });
    // Many pages scroll in a box of their own, which does not get the wheel through the host.
    ui.host.addEventListener('wheel', e => {
      const scrolls = n => n.scrollHeight > n.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(n).overflowY);
      let box = document.elementsFromPoint(e.clientX, e.clientY).find(n => n !== ui.host);
      while (box && !(scrolls(box) && box !== document.body && box !== document.documentElement)) box = up(box);
      mark.style.display = 'none';
      if (box) { e.preventDefault(); box.scrollBy(e.deltaX, e.deltaY); }
    }, { passive: false });
    ui.show(() => true);
  }

  globalThis.DexterityPage = { observe, locate, arm, holds, select, fill, guard, leave, ask, point, element: i => nodes[i] };
})();

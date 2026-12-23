// The card that asks the person on the page: up to three numbered options, "I'll show you" (the
// person points at the right control) and "stop". It exists only while it waits, so neither the planner nor Dexter sees it.
// Only trusted input counts: a script of the page cannot answer for the person.
const TEXT = {
  en: { doubt: 'What should I do next?', click: 'Click', type: 'Type', into: 'into', scroll: 'Scroll down', done: 'The goal is reached', show: "I'll show you", point: 'Click the right place on the page. Esc stops.', stop: 'Stop', below: 'further down', allow: 'Allow this click?', yes: 'Allow', no: "Don't allow", roles: {} },
  ru: { doubt: 'Что делать дальше?', click: 'Нажать', type: 'Ввести', into: 'в', scroll: 'Прокрутить вниз', done: 'Задание выполнено', show: 'Покажу сам', point: 'Нажмите нужное место на странице. Esc — остановить.', stop: 'Остановить', below: 'ниже на странице', allow: 'Разрешить это нажатие?', yes: 'Разрешить', no: 'Не разрешать', roles: { link: 'ссылка', button: 'кнопка', textbox: 'поле', checkbox: 'флажок', radio: 'вариант', option: 'пункт', dropdown: 'список', tab: 'вкладка' } },
};
export const textFor = goal => (/[а-яё]/i.test(goal.replace(/"[^"]*"/g, '')) ? TEXT.ru : TEXT.en);

const quote = s => `“${s.length > 60 ? `${s.slice(0, 57)}…` : s}”`;
export function optionFor(a, t) {
  if (a.kind === 'done') return { label: t.done };
  if (a.kind === 'scroll') return { label: t.scroll };
  const c = a.control, note = [t.roles[c.role] ?? c.role, c.around && c.around !== c.name ? c.around.slice(0, 60) : '', c.below ? t.below : ''].filter(Boolean).join(' · ');
  return { label: a.kind === 'type' ? `${t.type} ${quote(a.text)} ${t.into} ${quote(c.name)}` : `${t.click} ${quote(c.name)}`, note, i: c.i };
}

const left = page => e => { if (page.isClosed()) return 'stop'; if (/context|navigat/i.test(e.message)) return 'moved'; throw e; };

// Resolves to the index of the option, the answer of an extra button, or 'moved' when the page left meanwhile.
export const askPerson = (page, { title, options, extra }) => page.evaluate(({ title, options, extra }) => new Promise(resolve => {
  const deep = root => [...root.querySelectorAll('*')].flatMap(e => (e.shadowRoot ? [e, ...deep(e.shadowRoot)] : [e]));
  const all = deep(document), host = document.createElement('div'), root = host.attachShadow({ mode: 'open' }), sheet = new CSSStyleSheet();
  host.id = 'dexterity-ask';
  sheet.replaceSync(`
    :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; font: 15px/1.35 system-ui, sans-serif; }
    section { position: fixed; width: 340px; box-sizing: border-box; padding: 14px; border-radius: 12px; background: #1a2039; color: #f0f2fa; box-shadow: 0 8px 30px #0008; pointer-events: auto; }
    h2 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
    button { display: flex; gap: 10px; width: 100%; box-sizing: border-box; margin: 0 0 6px; padding: 9px 10px; border: 1px solid #ffffff2e; border-radius: 8px; background: #232b4b; color: inherit; font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
    button:hover, button:focus-visible { border-color: #f9a3c0; background: #2d3760; outline: none; }
    small { display: block; color: #a9b2cd; font-size: 12.5px; }
    b { flex: none; width: 22px; height: 22px; border-radius: 11px; background: #f9a3c0; color: #1a2039; font-size: 13px; line-height: 22px; text-align: center; }
    footer { display: flex; gap: 6px; } footer button { justify-content: center; margin: 0; background: none; font-size: 13.5px; }
    i { position: fixed; box-sizing: border-box; border: 3px solid #f9a3c0; border-radius: 6px; box-shadow: 0 0 0 1px #1a2039; }
    i b { position: absolute; left: -11px; top: -11px; font-style: normal; }`);
  root.adoptedStyleSheets = [sheet];
  const make = (tag, text, parent) => { const e = document.createElement(tag); if (text) e.textContent = text; parent.append(e); return e; };
  const finish = answer => { removeEventListener('keydown', key, true); host.remove(); resolve(answer); };
  const button = (parent, answer) => { const e = make('button', '', parent); e.addEventListener('pointerdown', v => v.preventDefault()); e.addEventListener('click', v => { v.stopPropagation(); if (v.isTrusted) finish(answer); }); return e; };
  const key = e => {
    const at = e.composedPath()[0];
    if (!e.isTrusted || at.isContentEditable || at.matches?.('input,textarea,select')) return;
    const n = Number(e.key) - 1, answer = e.key === 'Escape' && extra.some(x => x.answer === 'stop') ? 'stop' : options[n] ? n : null;
    if (answer === null) return;
    e.preventDefault(); e.stopImmediatePropagation(); finish(answer);
  };
  const card = make('section', '', root), boxes = [];
  card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', title);
  make('h2', title, card);
  options.forEach((o, k) => {
    const e = button(card, k), body = (make('b', String(k + 1), e), make('span', o.label, e));
    if (o.note) make('small', o.note, body);
    const r = all.find(x => o.i != null && x.dataset?.planner === String(o.i))?.getBoundingClientRect();
    if (!r || r.top > innerHeight || r.bottom < 0) return;
    boxes.push(r);
    const mark = make('i', '', root);
    Object.assign(mark.style, { left: `${r.x - 4}px`, top: `${r.y - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 8}px` });
    make('b', String(k + 1), mark);
  });
  const footer = make('footer', '', card);
  for (const x of extra) button(footer, x.answer).textContent = x.label;
  // Outside an open modal dialog everything is inert, so the card goes into it.
  (all.filter(e => e.matches('dialog:modal')).at(-1) ?? document.documentElement).append(host);
  // The corner that hides the fewest options.
  const { width, height } = card.getBoundingClientRect(), corners = [[innerWidth - width - 24, innerHeight - height - 24], [24, innerHeight - height - 24], [innerWidth - width - 24, 24], [24, 24]];
  const hides = ([x, y]) => boxes.filter(r => r.left < x + width + 16 && r.right > x - 16 && r.top < y + height + 16 && r.bottom > y - 16).length;
  const [x, y] = corners.reduce((a, b) => (hides(b) < hides(a) ? b : a));
  Object.assign(card.style, { left: `${x}px`, top: `${y}px` });
  addEventListener('keydown', key, true);
}), { title, options, extra }).catch(left(page));

// The person points at a control that observe() listed: resolves to its index, 'stop' or 'moved'. The
// page does not get this click; the wheel still scrolls it.
export const pointAt = (page, hint) => page.evaluate(hint => new Promise(resolve => {
  const deep = root => [...root.querySelectorAll('*')].flatMap(e => (e.shadowRoot ? [e, ...deep(e.shadowRoot)] : [e]));
  const host = document.createElement('div'), root = host.attachShadow({ mode: 'open' }), sheet = new CSSStyleSheet();
  host.id = 'dexterity-point';
  sheet.replaceSync(`
    :host { all: initial; position: fixed; inset: 0; z-index: 2147483647; cursor: crosshair; }
    p { position: fixed; left: 50%; top: 16px; transform: translateX(-50%); margin: 0; padding: 10px 16px; border-radius: 10px; background: #1a2039; color: #f0f2fa; font: 15px/1.35 system-ui, sans-serif; pointer-events: none; }
    i { position: fixed; box-sizing: border-box; border: 3px solid #f9a3c0; border-radius: 6px; pointer-events: none; display: none; }`);
  root.adoptedStyleSheets = [sheet];
  const mark = document.createElement('i'), text = document.createElement('p');
  text.textContent = hint; root.append(mark, text);
  // The smallest listed control under the point, or the one whose label is there.
  const at = e => deep(document).filter(x => x.dataset?.planner !== undefined).map(x => ({ x, r: [x, ...(x.labels ?? [])].map(y => y.getBoundingClientRect()).find(r => e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) })).filter(o => o.r).sort((a, b) => a.r.width * a.r.height - b.r.width * b.r.height)[0];
  const finish = answer => { removeEventListener('keydown', key, true); host.remove(); resolve(answer); };
  const key = e => { if (e.isTrusted && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); finish('stop'); } };
  host.addEventListener('pointermove', e => { const o = at(e); mark.style.display = o ? 'block' : 'none'; if (o) Object.assign(mark.style, { left: `${o.r.x - 4}px`, top: `${o.r.y - 4}px`, width: `${o.r.width + 8}px`, height: `${o.r.height + 8}px` }); });
  host.addEventListener('click', e => { e.stopPropagation(); const o = e.isTrusted && at(e); if (o) finish(Number(o.x.dataset.planner)); });
  addEventListener('keydown', key, true);
  (deep(document).filter(e => e.matches('dialog:modal')).at(-1) ?? document.documentElement).append(host);
}), hint).catch(left(page));

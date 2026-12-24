// The planner: a decision model (runtime/decision.js) reads the page as a list of controls (page.js)
// and picks one action per step; task.js performs it. The model answers questions (choice, yes/no) and
// writes no text, so the text to type comes from the goal. No browser API here.
//
// Rules around the model:
//   parts     the goal is cut into parts, done in order; the run ends only when all of them are done,
//             and at once when the model is `certain` of all of them; one action seldom does two parts,
//             so a part after the first open one counts as done only above `leap`
//   commit    a changed form is not the end while its own Save button (or the like) has not been pressed;
//             when it is not clear which button that is, the person is asked
//   enter     a text typed into a search field is followed by Enter, and so is one in the only field of a
//             page without any button, unless the field looks like a message; never when Enter would
//             press a button that needs approval. When a field got a text and nothing would send it, the
//             person says at the end whether to press Enter
//   approval  a confirmation dialog or a risky control goes to the person, never to the model
//   person    a page that asks to verify a person ends the run
//   numbers   the entries of a list carry their position ("item 2 of 3"), and a goal that names a
//             place in a list gets only the entries at that place
//   dropdowns a native dropdown offers only the options that the goal names: its popup is not a part of
//             the page, so nobody could click in it
// In doubt the person picks one of the best three actions (`choose`); without a person the run stops.
// Doubt is a choice below `doubt`, a second action nearly as likely as the first (`tie`), or a model
// that calls the goal reached while a part of it is still open.

const RISKY = /\b(delete|remove|erase|unsubscribe|deactivate|cancel \w+|pay|buy|purchase|donate|withdraw|check ?out|order now|place (your |the |an? )?(order|bid)|complete (your |the )?(order|purchase|booking|payment)|close (my |your |the )?account|book now|send|publish|submit|post|transfer)\b|^(yes|confirm)\b|^да(?!\p{L})|(удалить|стереть|оплатить|купить|заказать|оформить|отправить|опубликовать|отписаться|пожертвовать|подтвердить|подтверждаю)(?!\p{L})/iu;
// These words commit something on a button, but a link with them is mostly a title.
const RISKY_BUTTON = /\b(confirm|accept|agree|subscribe|merge|reply|comment|reserve|register|sign up|create (an? |my )?account|empty \w+|clear all)\b|очист|ответить|перевести|подписаться|комментировать|оставить (заявк|отзыв|коммент|сообщен)|принять|принима|соглас|зарегистр|заброниров/iu;
const COMMIT = /^(save|submit|apply|confirm|done|ok|update|create|add|sign in|log in|search|send|invite|go)\b|^(сохран|примен|подтверд|готово|созда|добав|войти|найти|поиск|отправ)/i;
const SAVE = /^(save|submit|apply|confirm|done|ok|update)\b|^(сохран|примен|подтверд|готово)/i;
// The same deed in the goal and on a button.
const DEEDS = [/\badd\b|добав/i, /\bcreate\b|созда/i, /\binvite\b|приглас/i, /\b(sign|log) in\b|вой(ти|ди)/i, /\b(search|find)\b|поиск|най(ти|ди)/i];
const SEARCH = /(?<!\p{L})(search|поиск\p{L}*)(?!\p{L})|^(find|look up|найти|искать|ищите)(?!\p{L})/iu, GO = /^(go|ok)\b/i;
const MESSAGE = /message|comment|reply|chat|сообщен|коммент|ответ|чат/i;
const DISMISS = /^(cancel|keep\b.*|no\b.*|not now|close|back|go back|dismiss|отмена|нет(?!\p{L}).*|закрыть|назад|оставить(?! (заявк|отзыв|коммент|сообщен)).*)$/iu, BACK = /^(close|back|go back|закрыть|назад)$/i;
const PERSON = /not a robot|(you are|you're|you’re) (a )?human|не робот/i;
// A button or a menu entry is risky by any word of its name, a link only by its first one: links are
// titles too ("How to delete a file").
const risky = c => /^(button|menuitem|option)$/.test(c.role) ? RISKY.test(c.name) || RISKY_BUTTON.test(c.name) : c.role === 'link' && c.name.search(RISKY) === 0;

// Cut the goal at commas and conjunctions outside quotes.
export function splitGoal(goal) {
  const quotes = [];
  const parts = goal.replace(/"[^"]*"/g, q => `\u0001${quotes.push(q) - 1}\u0001`)
    .split(/\s*(?:,\s*(?:and\s+)?(?:then\s+)?|\s+and\s+(?:then\s+)?|\s+then\s+|,?\s+(?:а\s+)?(?:потом|затем)\s+|\s+и\s+)\s*/i)
    .map(p => p.replace(/^(?:потом|затем|then)\s+/i, '').replace(/\u0001(\d+)\u0001/g, (_, i) => quotes[i]).trim()).filter(Boolean);
  return parts.length ? parts : [goal];
}

// The text a goal gives to type: quoted strings and e-mail addresses, and in a part without them what
// follows a word such as "search for" or "type".
const TEXT = /"([^"]+)"|(\S+@\S+\.\w+)/g;
const NAMED = [/^(?:please\s+)?(?:search(?:\s+\S+)?\s+for|look\s+up|find|найди(?:те)?|найти|поищи(?:те)?)\s+(.+)$/i, /^(?:please\s+)?(?:type|enter|write|введи(?:те)?|напиши(?:те)?|впиши(?:те)?)\s+(.+?)(?:\s+(?:in|into|в)\s+.+)?$/i];
export const textsOf = goal => [...new Set(splitGoal(goal).flatMap(part => {
  const given = [...part.matchAll(TEXT)].map(m => m[1] || m[2]);
  return given.length ? given : NAMED.map(r => r.exec(part)?.[1].replace(/[.!?]+$/, '')).filter(Boolean);
}))];
// Typographic quotes are quotes: phones and editors put them in by themselves. A new line starts a new
// part, and inside quotes it is a space.
export const plainQuotes = goal => goal.replace(/[“”„‟«»]/g, '"').replace(/"[^"]*"/g, q => q.replace(/\s+/g, ' ')).trim().replace(/[\s,;]*[\n\r\u2028\u2029]+\s*/g, ', ').replace(/\s+/g, ' ');

// The place in a list that a text names ("the second result", "третье письмо"), or 0.
const ORDINALS = [/\bfirst\b|(^|\s)перв(ый|ая|ое|ую|ого|ой)(?=\s|$)/i, /\bsecond\b|(^|\s)втор(ой|ая|ое|ую|ого)(?=\s|$)/i, /\bthird\b|(^|\s)трет(ий|ья|ье|ью|ьего|ьей)(?=\s|$)/i, /\bfourth\b|(^|\s)четв[её]рт(ый|ая|ое|ую|ого|ой)(?=\s|$)/i, /\bfifth\b|(^|\s)пят(ый|ая|ое|ую|ого|ой)(?=\s|$)/i];
export const ordinalOf = text => ORDINALS.findIndex(r => r.test(text.replace(/"[^"]*"/g, ''))) + 1;

const label = c => `${c.role} "${c.name}"`;
const describe = c => label(c) + (c.position ? `, item ${c.position[0]} of ${c.position[1]}` : '') + (c.around ? ` ("${c.around}")` : '') + (c.checked === null ? '' : c.checked ? ' [on]' : ' [off]') + (c.value === null ? '' : ` [value: "${c.value.length > 100 ? `${c.value.slice(0, 100)}…` : c.value}"]`);
// What the person and the history see of an action: no passwords.
const MASK = '•••';
export const said = a => (a.control?.password && a.text ? a.d.replace(`"${a.text}"`, `"${MASK}"`) : a.d);

const pageOf = view => view.url.split('#')[0];

// Two views with one signature look the same to the model.
export const signatureOf = view => view.url.replace(/[?#]+$/, '') + view.text + view.controls.map(describe).join('|');

export class Planner {
  constructor(goal, { ask, approve, scroll = false, threshold = 0.5, doubt = 0.2, choose = null, tie = 0.6, certain = 0.6, leap = 0.8 }) {
    goal = plainQuotes(goal);
    Object.assign(this, { goal, ask, approve, scroll, threshold, doubt, choose, tie, certain, leap, parts: splitGoal(goal), texts: textsOf(goal), history: [], refused: new Set(), doneParts: new Set(), sureParts: new Set(), seen: new Map(), retried: new Set(), unsaved: [] });
  }

  // The next action for this page: { kind: click|type|select|scroll|done|stop|moved, control?, text?, ... }.
  async next(view) {
    const { controls } = view;
    this.view = view;
    if (controls.some(c => /^(checkbox|button)$/.test(c.role) && PERSON.test(c.name))) return { kind: 'stop', reason: 'the page asks to verify that you are a person' };
    // A confirmation: a way out, one or two other buttons (or links in their place), and nothing to fill
    // in. A small page can be one too, and so can a dialog that leaves the rest of the page usable
    // (`popups`: the controls of each).
    const parts = list => {
      const leaves = c => /^(button|link)$/.test(c.role) && DISMISS.test(c.name) && (c.role === 'button' || !BACK.test(c.name));
      return { out: list.filter(leaves), acts: list.filter(c => /^(button|link)$/.test(c.role) && !DISMISS.test(c.name)), fields: list.some(c => c.value !== null) };
    };
    const boxes = view.dialog ? [controls] : (view.popups ?? []).map(is => controls.filter(c => is.includes(c.i)));
    const confirms = new Set(boxes.map(parts).filter(b => b.out.length && !b.fields).flatMap(({ acts }) => { const buttons = acts.filter(c => c.role === 'button'); return acts.length <= 2 ? acts : buttons.length <= 2 ? buttons : []; }));
    const needsApproval = c => risky(c) || confirms.has(c);
    const { out: dismiss, acts, fields } = parts(controls), dangers = acts.filter(needsApproval);
    if (dismiss.length === 1 && dangers.length === 1 && !fields && (view.dialog || controls.length <= 4)) {
      const yes = await this.approve(dangers[0].name, view.text);
      return this.#take({ kind: 'click', control: yes ? dangers[0] : dismiss[0], by: 'person', approved: yes, ms: 0 });
    }
    const signature = signatureOf(view);
    const actions = controls.flatMap(c => this.#actionsFor(c, view));
    if (this.scroll) actions.push({ kind: 'scroll', d: 'scroll down to see more of the page' });
    // An action that left the page as it was is not offered on the same page again.
    const open = actions.filter(a => !this.refused.has(a.d) && !this.seen.get(signature)?.has(a.d));
    if (!open.length) return { kind: 'stop', reason: 'nothing left to try' };
    const state = `Page: ${view.title}\nPage text: ${view.text}\nForm fields: ${controls.filter(c => c.value !== null || c.checked !== null).map(describe).join('; ') || 'none'}\nActions already done:\n${this.history.map((h, k) => `${k + 1}. ${h}`).join('\n') || 'none'}`;
    // First what is done, then what to do: the choice needs the current list of parts.
    let ms = 0;
    const p = {}, checks = {};
    if (this.parts.length > 1 && this.history.length) for (const [k, part] of this.parts.entries()) if (!this.sureParts.has(k)) checks[k] = { type: 'noul', instructions: `The user's goal: ${this.goal}. One part of it: ${part}. Do the actions already done include this part?` };
    if (Object.keys(checks).length) {
      const reply = await this.ask(state, checks);
      ms += reply.ms;
      const next = this.parts.findIndex((_, k) => !this.doneParts.has(k)); // the last action was for this part
      for (const k of Object.keys(checks).map(Number)) {
        p[k] = reply.answers[k].noul;
        const enough = this.doneParts.has(k) || k === next ? this.threshold : this.leap;
        this.doneParts[p[k] > enough ? 'add' : 'delete'](k);
        if (p[k] > Math.max(enough, this.certain)) this.sureParts.add(k); // the others are asked again after the next action
      }
    }
    const left = this.parts.filter((_, k) => !this.doneParts.has(k));
    const finish = { kind: 'done', d: 'nothing more to do: the goal is already fully reached' };
    // The model judges a part better than it finds the end in a long list of actions.
    const save = this.#saveButtons(view);
    if (this.sureParts.size === this.parts.length && !save.length) return await this.#enterAtEnd(view, signature, { ms, parts: p, top: [] }) ?? { ...finish, by: 'parts', ms, parts: p, top: [] };
    // "The second book": of the lists with three or more entries, only their second entries are offered.
    const ordinal = ordinalOf(this.parts.length > 1 ? left[0] ?? '' : this.goal);
    const inPlace = a => !ordinal || !a.control?.position || a.control.position[1] < 3 || a.control.position[0] === ordinal;
    const placed = open.filter(inPlace), all = [...(placed.length ? placed : open), finish];
    const instructions = `The user's goal: ${this.goal}.${this.parts.length > 1 && left.length ? ` Its parts in order: ${this.parts.map((t, k) => `${k + 1}) ${t} (${this.doneParts.has(k) ? 'done' : t === left[0] ? 'do this now' : 'later'})`).join('; ')}.` : ''} Which action should be done next?`;
    const choice = list => ({ type: 'choice', instructions, criteria: Object.fromEntries(list.map((a, k) => [String(k), a.d])) });
    const rank = (list, answer) => Object.entries(answer.probabilities).map(([k, v]) => ({ ...list[k], p: v })).sort((a, b) => b.p - a.p);
    const reply = await this.ask(state, { next: choice(all) });
    ms += reply.ms;
    const ranked = rank(all, reply.answers.next);
    let best = ranked[0];
    const allParts = this.parts.length === 1 || this.doneParts.size === this.parts.length;
    if (best.kind === 'done' && (!allParts || !this.history.length)) best = ranked.find(a => a.kind !== 'done');
    let sure = Math.min(best.p, ranked[0].p);
    if (best.kind === 'done' && save.length) {
      best = ranked.find(a => a.kind === 'click' && save.some(s => s.button === a.control)) ?? best;
      if (save.length > 1 || !save[0].certain) sure = Math.min(sure, best.p); // the model only guesses here
    }
    const info = { ms, parts: p, top: ranked.slice(0, 3).map(a => [said(a), +a.p.toFixed(2)]) };
    if (this.choose) {
      const others = ranked.filter(a => a !== ranked[0]), vetoed = ranked[0].kind === 'done' && best !== ranked[0] && this.history.length;
      const rivals = vetoed || !this.history.length ? others.filter(a => a.kind !== 'done') : others;
      const tied = (rivals[0]?.p ?? 0) > this.tie * ranked[0].p;
      const missing = vetoed && !allParts;
      if (sure < this.doubt || tied || missing) {
        const pool = this.history.length ? ranked : ranked.filter(a => a.kind !== 'done');
        const shown = [...new Set([...pool.slice(0, 2), best, ...pool])].slice(0, 3), answer = await this.choose(shown, view);
        if (answer === 'moved') return { kind: 'moved', ...info };
        // an index of `shown`, or { control } when the person showed it on the page
        const wanted = answer?.control ? this.#actionsFor(answer.control, view)[0] : shown[answer];
        if (!wanted) return { kind: 'stop', reason: answer === 'stop' ? 'stopped by the person' : 'no action for this control', ...info };
        const picked = { ...wanted, by: 'person', approved: true };
        if (picked.kind === 'done') return { ...picked, ...info };
        return this.#commit(signature, { ...picked, ...info });
      }
    }
    if (best.kind === 'done') return await this.#enterAtEnd(view, signature, info) ?? { ...best, ...info };
    if (sure < this.doubt) return { kind: 'stop', reason: `not sure what to do next (${said(best)}, ${Math.round(best.p * 100)}%)`, ...info };
    if (best.kind === 'click' ? needsApproval(best.control) : best.kind === 'select' && RISKY.test(best.text)) {
      if (!await this.approve(best.kind === 'select' ? best.text : best.control.name, view.text)) { this.refused.add(best.d); return this.next(view); }
      best.approved = true;
    }
    return this.#commit(signature, { ...best, ...info });
  }

  // A field takes each text of the goal that no field holds yet; anything else takes a click.
  #actionsFor(c, view) {
    const { controls } = view;
    if (c.role === 'dropdown') return c.options.filter(o => o !== c.value && this.#names(o)).map(text => ({ kind: 'select', control: c, text, d: `choose "${text}" in ${describe(c)}` }));
    if (c.role !== 'textbox') return [{ kind: 'click', control: c, d: `click ${describe(c)}` }];
    const held = text => controls.some(o => o.role === 'textbox' && (o.value === text || (o.value && /^•+$/.test(o.value) && o.value.length === text.length)));
    return this.texts.filter(t => !held(t)).map(text => ({ kind: 'type', control: c, text, enter: this.#enterAfter(c, view), d: `type "${text}" into ${describe(c)}` }));
  }

  // c.sends: the name of the button that Enter presses in this field, or null when there is none.
  #enterAfter(c, { controls, dialog, buttons }) {
    const sends = c.sends ?? '';
    if (c.search) return !RISKY.test(sends.replace(/^submit$/i, ''));
    if (SEARCH.test(c.name)) return !sends || SEARCH.test(sends) || GO.test(sends) || /^submit$/i.test(sends);
    return !!c.line && c.sends == null && !dialog && !buttons && !MESSAGE.test(c.name) && !controls.some(o => (o !== c && o.role === 'textbox') || o.role === 'button');
  }

  // The changes that are still to be seen on the page, as { u, c }: the change and its field. A change is
  // forgotten when the address changes; while its field is not listed or empty, it does not count.
  #changes(view) {
    this.unsaved = this.unsaved.filter(u => u.url === pageOf(view));
    const same = (u, o) => o.role === u.role && (o.role !== 'textbox' || o.value);
    return this.unsaved.map(u => ({ u, c: view.controls.find(o => same(u, o) && o.name === u.name) ?? view.controls.find(o => u.text && same(u, o) && o.value === u.text) })).filter(x => x.c);
  }

  // The buttons that may save what was changed, as { button, certain }: those of its form, or those next
  // to the field. A button such as Add is certain only in the form of the field or when the goal says add.
  #saveButtons(view) {
    const found = new Map();
    for (const { u, c } of this.#changes(view)) {
      const near = view.controls.filter(b => b.role === 'button' && (c.saves?.includes(b.i) ?? true));
      u.near = near.map(b => b.name);
      for (const button of near) if ((c.form || c.role === 'textbox' ? COMMIT : SAVE).test(button.name)) found.set(button, { button, certain: found.get(button)?.certain || c.form || SAVE.test(button.name) || DEEDS.some(d => d.test(button.name) && d.test(this.goal.replace(/"[^"]*"/g, ''))) });
    }
    return [...found.values()];
  }

  // The goal seems reached, but a field holds a text that nothing has sent: the person decides on Enter.
  async #enterAtEnd(view, signature, info) {
    const x = this.#changes(view).find(({ u, c }) => u.text && c.line && !u.near?.some(name => COMMIT.test(name) || RISKY.test(name)));
    if (!x) return null;
    this.unsaved = this.unsaved.filter(u => u !== x.u);
    if (!await this.approve(x.c.name, view.text, 'enter')) return null;
    return this.#commit(signature, { kind: 'enter', control: x.c, by: 'person', approved: true, d: `press Enter in ${label(x.c)}`, ...info });
  }

  // Whether the goal names an option of a dropdown, as whole words.
  #names(option) {
    const goal = ` ${this.goal.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `, words = option.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return !!words && goal.includes(` ${words} `);
  }

  #commit(signature, action) {
    if (!this.seen.has(signature)) this.seen.set(signature, new Set());
    this.seen.get(signature).add(action.d);
    this.last = { signature, d: action.d };
    return this.#take(action);
  }

  // The caller could not perform the last action: note it in the history and offer the action once more.
  failed(note) {
    this.history[this.history.length - 1] += ` (${note})`;
    const { signature, d } = this.last ?? {};
    if (d === undefined || this.retried.has(signature + d)) return;
    this.retried.add(signature + d);
    this.seen.get(signature).delete(d);
  }

  #take(action) {
    const c = action.control;
    if (action.kind === 'type' || action.kind === 'select' || c?.checked != null) {
      if (!action.enter) this.unsaved.push({ url: pageOf(this.view), role: c.role, name: c.name, text: action.text });
    } else if (c && COMMIT.test(c.name)) this.unsaved = this.unsaved.filter(u => u.near && !u.near.includes(c.name));
    const did = text => (action.kind === 'scroll' ? 'scrolled down' : action.kind === 'enter' ? `pressed Enter in ${label(c)}` : action.kind === 'select' ? `chose "${action.text}" in ${label(c)}` : action.kind === 'type' ? `typed "${text}" into ${label(c)}${action.enter ? ' and pressed Enter' : ''}` : `clicked ${label(c)}${c.position ? `, item ${c.position[0]} of ${c.position[1]}` : ''}${c.around && !c.around.startsWith(c.name) ? ` ("${c.around}")` : ''}`);
    this.history.push(did(action.text));
    action.did = did(c?.password ? MASK : action.text);
    return action;
  }
}

// The words for the person, in the language of the goal.
const SAY = {
  en: { doubt: 'What should I do next?', click: 'Click', type: 'Type', into: 'into', enter: 'and press Enter', select: 'Choose', from: 'in', scroll: 'Scroll down', done: 'The goal is reached', show: "I'll show you", point: 'Click the right place on the page. Esc stops.', stop: 'Stop', below: 'further down', allow: 'Allow this click?', send: 'Press Enter to send this text?', press: 'Press Enter in', yes: 'Allow', no: "Don't allow", roles: {} },
  ru: { doubt: 'Что делать дальше?', click: 'Нажать', type: 'Ввести', into: 'в', enter: 'и нажать Enter', select: 'Выбрать', from: 'в списке', scroll: 'Прокрутить вниз', done: 'Задание выполнено', show: 'Покажу сам', point: 'Нажмите нужное место на странице. Esc — остановить.', stop: 'Остановить', below: 'ниже на странице', allow: 'Разрешить это нажатие?', send: 'Нажать Enter, чтобы отправить этот текст?', press: 'Нажать Enter в', yes: 'Разрешить', no: 'Не разрешать', roles: { link: 'ссылка', button: 'кнопка', textbox: 'поле', checkbox: 'флажок', radio: 'вариант', option: 'пункт', dropdown: 'список', tab: 'вкладка' } },
};
export const textFor = goal => (/[а-яё]/i.test(plainQuotes(goal).replace(/"[^"]*"/g, '')) ? SAY.ru : SAY.en);

const quote = s => `“${s.length > 60 ? `${s.slice(0, 57)}…` : s}”`;
export function optionFor(a, t) {
  if (a.kind === 'done') return { label: t.done };
  if (a.kind === 'scroll') return { label: t.scroll };
  const c = a.control, note = [t.roles[c.role] ?? c.role, c.around && c.around !== c.name ? c.around.slice(0, 60) : '', c.below ? t.below : ''].filter(Boolean).join(' · ');
  if (a.kind === 'enter') return { label: `${t.press} ${quote(c.name)}`, note, i: c.i };
  return { label: a.kind === 'select' ? `${t.select} ${quote(a.text)} ${t.from} ${quote(c.name)}` : a.kind === 'type' ? `${t.type} ${quote(c.password ? MASK : a.text)} ${t.into} ${quote(c.name)}${a.enter ? ` ${t.enter}` : ''}` : `${t.click} ${quote(c.name)}`, note, i: c.i };
}

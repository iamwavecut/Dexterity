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
//   ticks     a box that the planner switched is not offered again while it stays so
//   enter     a text typed into a search field is followed by Enter, and so is one in the only field of a
//             page without any button, unless the field looks like a message; never when Enter would
//             press a button that needs approval. When a field got a text and nothing would send it, the
//             person says at the end whether to press Enter
//   approval  a confirmation dialog or a risky control goes to the person, never to the model
//   passwords a password of the goal goes only into a field for one, and the person allows it on a site
//             other than the one where the goal began
//   person    a check for robots, or a window that covers the page and cannot be read (a frame of another
//             site), waits for the person
//   cookies   a window about cookies in front of the page gets its refusal; without one the person decides
//   numbers   the entries of a list carry their position ("item 2 of 3"), and a goal that names a
//             place in a list gets only the entries at that place, once
//   dropdowns a native dropdown offers the options that the goal names, or a short list all of its
//             options, unless the part has a text to type: its popup is not a part of the page, so nobody
//             could click in it
//   fields    a field gets the texts of the goal; when none is left it can be clicked, for a calendar
// In doubt the person picks one of the best three actions (`choose`); without a person the run stops.
// Doubt is a choice below `doubt`, a second action nearly as likely as the first (`tie`), a model that
// calls the goal reached while a part of it is still open or that sees all parts done but not for certain,
// and an approved click that changed nothing.
// With `each` the person sees every action first.
import { HIDDEN, hideSecrets, ordinalOf, piecesOf, plainQuotes, secretsOf, splitGoal, textsOf } from './goal.js';
import { RISKY, risky } from './risk.js';

const COMMIT = /^(save|submit|apply|confirm|done|ok|update|create|add|sign in|log in|search|send|invite|go)\b|^(сохран|примен|подтверд|готово|созда|добав|войти|найти|поиск|отправ)/i;
// "… but do not save", "without sending", "не сохраняй": the planner then presses no Save button by its own rule.
const KEEP_OFF = /(?<!\p{L})(?:do not|don['’]t|without|never|не|без)\s+(?:the\s+)?(?:sav|submit|send|press|click|post|publish|confirm|сохран|отправ|нажим|публик|подтвержд)/iu;
const SAVE = /^(save|submit|apply|confirm|done|ok|update)\b|^(сохран|примен|подтверд|готово)/i;
// The same deed in the goal and on a button.
const DEEDS = [/\badd\b|добав|полож/i, /\bcreate\b|созда/i, /\binvite\b|приглас/i, /\b(sign|log) in\b|вой(ти|ди)/i, /\b(search|find)\b|поиск|най(ти|ди)/i];
const deed = (goal, name) => DEEDS.some(d => d.test(goal) && d.test(name));
const SEARCH = /(?<!\p{L})(search|поиск\p{L}*)(?!\p{L})|^(find|look up|найти|искать|ищите)(?!\p{L})/iu, GO = /^(go|ok)\b/i;
const MENU = /\b(menu|tab|sidebar|navigation|categor\w*)\b|меню|вкладк|раздел|категори/i; // "the second tab"
// "Open the second book", but not "open the reviews of the second book".
const OPENS = /^(?:(?:please|and|then|пожалуйста|и|потом|затем)\s+)*(?:open|go to|visit|show|view|read|(?:click|tap|press)(?: on)?|select|choose|pick|(?:открой|покажи|прочитай|выбери)(?:те)?|(?:перейди|зайди|нажми)(?:те)?(?: на| к| в)?)\s+(?:the\s+)?(?=(\S+))/iu;
const opens = part => ordinalOf(OPENS.exec(part)?.[1] ?? '') > 0 && !/['’]s\b|\sof\s/.test(part);
// "Add to the basket", of "add the second book to the basket".
const deedOf = part => { const words = part.split(/\s+/), k = words.findIndex(w => ordinalOf(w) > 0); return words.filter((_, i) => k < 0 || (i !== k && i !== k + 1)).join(' '); };
const TYPING = /^(type|enter|write|fill|введи|напиши|впиши|заполни)/i, UNSENT = ', but Enter did not send it';
const MESSAGE = /message|comment|reply|chat|сообщен|коммент|ответ|чат/i;
const CROSS = /^[×✕✖✗✘⨯xх]$/iu, CANCEL = /^[^\p{L}\p{N}]*(cancel|отмена|отменить)$/iu, BACK = /^(close|back|go back|закрыть|назад)$/i;
const DISMISS = /^[^\p{L}\p{N}]*(cancel(?: \(.*\)| and (?:go back|close|return))?|keep\b.*|no\b.*|not now|(?:maybe )?later|never ?mind|stay|close(?: (?:this )?(?:window|dialog|modal|popup))?|back|go back|return|dismiss|(?:don['’]?t|do not) (?:cancel|delete|remove|leave|end|close|unsubscribe)\b.*|abbrechen|zurück|schließen|annuler|retour|fermer|cancelar|volver|voltar|cerrar|annulla|indietro|chiudi|anuluj|wróć|zamknij|annuleren|terug|sluiten|скасувати|закрити|отмена|отменить|нет(?!\p{L}).*|не (?:сейчас|отмен|удал|отключ|закрыв|выход|покид|отпис).*|позже|остаться|вернуться|закрыть(?: окно)?|назад|оставить(?! (заявк|отзыв|коммент|сообщен)).*)$/iu;
const KEEP = /^[^\p{L}\p{N}]*(keep|no|don['’]?t|do not|нет|не|оставить)(?!\p{L})/iu;
const PERSON = /not a robot|(you are|you're|you’re) (a )?human|не робот/i;
// A page that is nothing but such a check.
const CHALLENGE = /client challenge|just a moment|checking your browser|characters (that )?you (see|hear)|verify(ing)? (that )?you are (a )?human|один момент|символы с картинки|подтвердите, что вы (не робот|человек)/i;
const WARNS = /[?？]|(?:can(?:no|')t|cannot) be (?:undone|recovered|restored|reversed|opened again)|permanent|irrevers|нельзя (?:будет )?(?:отменить|вернуть|восстановить)|необратим|безвозвратно|навсегда|rückgängig|unwiderruflich|endgültig|définiti|irréversible|deshacer|definitiv|nieodwracaln|незворотн/iu;
const COOKIES = /cookie|(?<!\p{L})куки/iu;
// The site speaks of its cookies, or of the partners that get the data: no order of cookies, and no terms with a "Cookie Policy".
const USES = /\b(?:us(?:e|es|ing)|need|set|stor(?:e|es|ing|age)|accept|allow|reject|refuse|manage|choose|necessary|essential|optional|consent to|agree to|such as|technologies like)\b[^.!?]{0,120}\bcookies?\b|\bcookies?\b[^.!?]{0,40}\b(?:settings|preferences|consent|help us|are used|on (?:this|our) (?:site|website)|to (?:improve|personali|analy|provide|make))|(?:utilis|utilizz|utiliz|\busa|verwend|nutz|setzen|stock|dépos|używa|korzyst|использ|сохран|собира|принима|разреш|нужн|необходим|обработ|файл)[^.!?]{0,120}(?:cookie|(?<!\p{L})куки|ciastecz)|(?:cookies?|(?<!\p{L})куки)[^.!?]{0,40}(?:помога|нужн|использ|файл)|\bstor(?:e|ing) and(?:\/or)? access|tracking technolog|\d\s+(?:partner|vendors|partenaires|socios)/iu;
const WINDOW = /accept|agree|allow|reject|refus|declin|deny|close|dismiss|setting|preference|banner|window|notice|pop-?up|при(?:м|н)|соглас|отклон|отказ|разреш|закр|настро|окн|баннер/iu; // "Reject the cookies", not "Find a recipe for cookies"
const aboutCookies = view => USES.test(`${view.text} . ${view.controls.map(c => c.name).join(' . ')}`.replace(/cookies? (?:policy|notice|statement)|политик\p{L}* (?:использования )?(?:файлов )?(?:cookie|куки)/giu, ''));
// A refusal that is more than one ("Reject and subscribe", "Decline for 2.99 €") goes to the person.
const PAID = /\d|[$€£₽]|\bpay|\bpaga|su(?:b)?scri|\bab+on|\babo\b|wykup|подпис|оплат|купи|premium|\s(?:and|et|e|y|und|i|и|&)\s+(?!contin|clos|proceed|save|ferm|chiud|cerrar|weiter|schlie|zamk|продолж|закры|сохран)/iu;
const REFUSE = /^(no,? )?(reject|refuse|decline|deny|disagree)\b|^((use|accept|allow|continue with) )?(only |just )?(strictly )?(necessary|essential|required)\b|^continue without\b|^no,? thank|^(отклон|отказ|запретить|не соглас|только (необходим|обязательн))|^(alle )?ablehnen\b|^(tout )?refuser\b|^rechazar\b|^rifiuta\b|^odrzuć/i;
const PROMPT = /^\W*(select|choose|please|pick|any|выбер|укаж|не выбран)/i; // the first entry of many dropdowns

// Words that two texts share, whatever their endings: "Москву" and "Москва", "price" and "Price: Low to High".
const stems = s => (s.toLowerCase().match(/\p{L}{4,}/gu) ?? []).map(w => w.slice(0, Math.max(4, w.length - 2)));
const covers = (words, name) => { const all = stems(words), own = stems(name); return own.length > 0 && own.every(x => all.some(y => x.startsWith(y) || y.startsWith(x))); };
const related = (a, b) => { const other = stems(b); return stems(a).some(x => other.some(y => x.startsWith(y) || y.startsWith(x))); };

// ---------- The page in the words of the model ----------
const label = c => `${c.role} "${c.name}"`;
// A page number says more than its place among the arrows around it.
const NUMBER = /^\d{1,4}$/, nth = c => (NUMBER.test(c.name) ? Number(c.name) : c.position?.[0]);
// A link "More" or "›" at the end of a list does not say what it does.
const turns = c => c.next && c.role === 'link' && !c.aside && !/next|show|see|view|след|показать/i.test(c.name);
const place = c => label(c) + (turns(c) ? ' (next page)' : '') + (c.position && !NUMBER.test(c.name) ? `, item ${c.position[0]} of ${c.position[1]}` : '') + (c.around ? ` ("${c.around}")` : '');
const describe = c => place(c) + (c.current ? ' [current]' : '') + (c.checked === null ? '' : c.checked ? ' [on]' : ' [off]') + (c.value === null ? '' : ` [value: "${c.value.length > 100 ? `${c.value.slice(0, 100)}…` : c.value}"]`);
const clickOn = c => ({ kind: 'click', control: c, d: `click ${describe(c)}` });
const FINISH = { kind: 'done', d: 'nothing more to do: the goal is already fully reached' };
// An action in the history: as done, or (tried = 1) as it was meant.
const VERBS = { scroll: ['scrolled', 'scroll'], enter: ['pressed', 'press'], select: ['chose', 'choose'], type: ['typed', 'type'], click: ['clicked', 'click'] };
function story({ kind, control: c, enter }, text, tried = 0) {
  const what = { scroll: () => 'down', enter: () => `Enter in ${label(c)}`, select: () => `"${text}" in ${label(c)}`, type: () => `"${text}" into ${label(c)}${enter ? ` and ${VERBS.enter[tried]} Enter` : ''}`,
    click: () => `${label(c)}${turns(c) ? ' (next page)' : ''}${c.position && !NUMBER.test(c.name) ? `, item ${c.position[0]} of ${c.position[1]}` : ''}${c.around && !c.around.startsWith(c.name) ? ` ("${c.around}")` : ''}` };
  return `${VERBS[kind][tried]} ${what[kind]()}`;
}
// What the person and the history see of an action: no passwords.
export const said = a => (a.secret ? a.d.replace(`"${a.text}"`, `"${HIDDEN}"`) : a.d);
const pageOf = view => view.url.split('#')[0];
const siteOf = view => { try { const { origin, host } = new URL(view.url); return { origin, host: host || origin }; } catch { return { origin: view.url, host: view.url }; } };

// Two views with one signature look the same to the model.
export const signatureOf = view => view.url.replace(/[?#]+$/, '') + view.text + view.controls.map(describe).join('|');

// A question takes at most 256 options, and its time grows with its text. Of a very long list the controls
// in the view stay first (`far`: the others), and the one for the next page; scrolling brings the rest. The estimate is in tokens.
const MAX_OPTIONS = 250, MAX_TOKENS = 3000;
const tokens = s => 4 + [...s].reduce((n, ch) => n + (/[\u0000-\u024f]/.test(ch) ? 0.3 : /[\u0400-\u04ff]/.test(ch) ? 0.35 : 0.75), 0);
function shorten(list) {
  let sum = 0, count = 0;
  const late = a => !!a.control?.far && !a.control.next, near = [...list].sort((a, b) => late(a) - late(b));
  const keep = new Set(near.filter(a => !a.control || (++count <= MAX_OPTIONS && (sum += tokens(a.d)) <= MAX_TOKENS)));
  return list.filter(a => keep.has(a));
}
const SHORT_LIST = 12; // options of a dropdown that are all offered
const REPEATS = 5, TRIES = 2; // one action on a page that only changes its text; one password in one field

export class Planner {
  constructor(goal, { ask, approve, choose = null, scroll = false, each = false, threshold = 0.5, doubt = 0.25, tie = 0.6, certain = 0.75, ticks = 0.3, clear = 0.7, leap = 0.8 }) {
    goal = plainQuotes(goal);
    Object.assign(this, { goal, ask, approve, choose, scroll, each, threshold, doubt, tie, certain, ticks, clear, leap, parts: splitGoal(goal), secrets: secretsOf(goal), texts: textsOf(hideSecrets(goal)).filter(t => !t.includes(HIDDEN)), pieces: piecesOf(hideSecrets(goal)).map(list => list.filter(t => !t.includes(HIDDEN))).filter(list => list.length) });
    Object.assign(this, { history: [], refused: new Set(), doneParts: new Set(), sureParts: new Set(), seen: new Map(), times: new Map(), retried: new Set(), unsaved: [], typed: new Map(), ticked: new Map(), placed: new Set(), sites: new Set() });
  }

  // The next action for this page: { kind: click|type|select|enter|scroll|done|stop|moved, control?, text?, ... }.
  async next(view) {
    this.view = view;
    if (!this.sites.size) this.sites.add(siteOf(view).origin);
    const { controls } = view, signature = signatureOf(view);
    const verify = controls.some(c => /^(checkbox|button)$/.test(c.role) && c.checked !== true && PERSON.test(c.name)) || (controls.length <= 5 && CHALLENGE.test(`${view.title} ${view.text}`));
    if (verify || view.covered) return await this.#wait(verify ? 'verify' : 'covered', signature, view);
    const notice = await this.#cookies(signature, view);
    if (notice) return notice;
    const { confirms, danger, dismiss } = this.#confirmation(view), needsApproval = c => risky(c) || confirms.has(c);
    // `asked`: the confirmation that the person has just answered; its buttons are not offered again.
    if (this.asked?.signature !== signature) this.asked = null;
    if (danger && !this.asked) {
      const a = await this.#confirm(danger, dismiss, view);
      if (!a.control) return a;
      this.asked = { signature, out: [danger, dismiss].map(c => clickOn(c).d) };
      this.denied = a.control === danger ? null : danger.name;
      this.undone = this.denied && this.last?.approved ? this.denied : null; // the click that opened the dialog has done nothing
      return this.#commit(signature, { ...a, ms: 0 });
    }
    const actions = controls.filter(c => !(c.checked && PERSON.test(c.name))).flatMap(c => this.#actionsFor(c, view));
    if (this.scroll && view.more !== false) actions.push({ kind: 'scroll', d: 'scroll down to see more of the page' });
    // An action that left the page as it was is not offered on the same page again.
    const open = actions.filter(a => !this.refused.has(a.d) && !this.seen.get(signature)?.has(a.d) && !this.asked?.out.includes(a.d) && !this.#isSet(a));
    const stuck = { kind: 'stop', reason: 'nothing left to try' };
    if (!open.length && !this.history.length) return stuck;
    // A search that nothing has sent has found nothing yet, whatever the model says: its part takes one more
    // action, often a button or one of the suggestions below the field. Later the history forgets the hitch.
    const now = this.parts.find((_, k) => !this.doneParts.has(k)) ?? this.goal, waits = this.#changes(view).filter(({ u, c }) => u.text && !u.seen && (c.search || SEARCH.test(c.name)));
    const unsent = TYPING.test(now) ? null : waits[0]?.u;
    if (unsent) unsent.seen = true;
    this.history = this.history.map((h, k) => (h.endsWith(UNSENT) && !this.unsaved.some(u => u.line === k) ? h.slice(0, -UNSENT.length) : h));
    const numbers = controls.filter(c => NUMBER.test(c.name)), paged = numbers.length < 20 && numbers.find(c => c.current), sorted = controls.filter(c => c.sorted); // more of them are a calendar
    const state = `Page: ${view.title}\nPage text: ${view.text}\nForm fields: ${controls.filter(c => c.value !== null || c.checked !== null).map(describe).join('; ') || 'none'}${paged ? `\nNow open: page ${paged.name}` : ''}${sorted.length ? `\nSorted by: ${sorted.map(c => `${c.name}${c.sorted === 'yes' ? '' : ` (${c.sorted})`}`).join(', ')}` : ''}\nActions already done:\n${this.history.map((h, k) => `${k + 1}. ${h}`).join('\n') || 'none'}`;
    // First what is done, then what to do: the choice needs the current list of parts.
    let { ms, p } = await this.#check(state, view, !!unsent);
    const left = this.parts.filter((_, k) => !this.doneParts.has(k));
    if (!open.length) return left.length || this.undone ? { ...stuck, ms, parts: p, top: [] } : { ...FINISH, by: 'parts', ms, parts: p, top: [] }; // "Your order is on its way", and no button
    // The model judges a part better than it finds the end in a long list of actions.
    const save = this.#keepsOff() ? [] : this.#saveButtons(view), complete = this.sureParts.size === this.parts.length;
    const sending = complete ? open.filter(a => a.kind === 'click' && save.some(s => s.button === a.control)) : [];
    if (complete && this.undone) return { kind: 'stop', reason: `“${this.undone}” was not allowed`, ms, parts: p, top: [] };
    if (complete && !sending.length && !unsent) return await this.#enterAtEnd(view, signature, { ms, parts: p, top: [] }) ?? { ...FINISH, by: 'parts', ms, parts: p, top: [] };
    // "The second book": of the lists with three or more entries, only their second entries are offered, and
    // of these the ones in the content, not in a menu beside it, and the ones that say what to do with it
    // ("add the second book to the basket": the button "Add to basket", not the link to the book).
    const part = this.parts.length > 1 ? left[0] ?? '' : this.goal, ordinal = this.placed.has(part) ? 0 : ordinalOf(part), named = c => ordinalOf(c.name) > 0 && this.#names(c.name);
    const listed = a => a.control?.position?.[1] > 2, second = a => listed(a) && nth(a.control) === ordinal;
    const content = ordinal && !MENU.test(part) && open.some(a => second(a) && !a.control.aside);
    const meant = open.filter(a => second(a) && !(content && a.control.aside)), task = deedOf(part), told = meant.filter(a => covers(task, a.control.name) || deed(task, a.control.name));
    const inPlace = a => !ordinal || !listed(a) || named(a.control) || (told.length ? told : meant).includes(a);
    const placed = open.filter(inPlace), all = [...(sending.length ? sending : shorten(placed.length ? placed : open)), ...(unsent ? [] : [FINISH])];
    const instructions = `The user's goal: ${this.goal}.${this.parts.length > 1 && left.length ? ` Its parts in order: ${this.parts.map((t, k) => `${k + 1}) ${t} (${this.doneParts.has(k) ? 'done' : t === left[0] ? 'do this now' : 'later'})`).join('; ')}.` : ''} Which action should be done next?`;
    const reply = await this.ask(state, { next: { type: 'choice', instructions, criteria: Object.fromEntries(all.map((a, k) => [String(k), a.d])) } });
    ms += reply.ms;
    const ranked = Object.entries(reply.answers.next.probabilities).map(([k, v]) => ({ ...all[k], p: v })).sort((a, b) => b.p - a.p);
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
      const tied = (rivals[0]?.p ?? 0) > this.tie * ranked[0].p, missing = vetoed && !allParts;
      const idle = this.last?.approved && this.last.signature === signature, over = this.times.get(this.#look(view))?.get(best.d) >= REPEATS;
      // every part is rather done than not, but not for certain, and nothing else is clear
      const nearly = allParts && !complete && this.doneParts.size > 0 && ranked[0].kind !== 'done' && ranked[0].p < this.clear;
      // a form is not sent with a text that did not arrive
      const gap = this.unfilled && best.kind === 'click' && COMMIT.test(best.control.name);
      if (sure < this.doubt || tied || missing || idle || over || nearly || gap || (this.each && best.kind !== 'done')) {
        const pool = this.history.length || ranked[0].kind === 'done' ? ranked : ranked.filter(a => a.kind !== 'done');
        const picked = await this.#person([...new Set([...(nearly ? pool.filter(a => a.kind === 'done') : []), ...pool.slice(0, 2), best, ...pool])].slice(0, 3), view);
        if (!picked.control && picked.kind !== 'scroll') return { ...picked, ...info };
        return await this.#mayType(picked, view) ? this.#commit(signature, { ...picked, ...info }) : this.next(view);
      }
    }
    if (best.kind === 'done') return this.denied && (this.undone || left.length) ? { kind: 'stop', reason: `“${this.denied}” was not allowed`, ...info } : await this.#enterAtEnd(view, signature, info) ?? { ...best, ...info };
    if (sure < this.doubt) return { kind: 'stop', reason: `not sure what to do next (${said(best)}, ${Math.round(best.p * 100)}%)`, ...info };
    if (best.kind === 'enter' || (best.kind === 'click' ? needsApproval(best.control) : best.kind === 'select' && RISKY.test(best.text))) {
      const name = best.kind === 'select' ? best.text : best.control.name;
      if (!await this.approve(name, view, best.kind, best.control)) { this.refused.add(best.d); this.denied = name; return this.next(view); }
      best.approved = true; this.denied = null;
    }
    return await this.#mayType(best, view) ? this.#commit(signature, { ...best, ...info }) : this.next(view);
  }

  // What the page asks to confirm. `confirms`: the buttons that go on in a dialog with a way out, one or two
  // other buttons (or links in their place), and nothing to fill in. A small page can be one too, and so can
  // a dialog that leaves the rest of the page usable (`popups`: the controls of each). `danger`, `dismiss`:
  // the two buttons of a confirmation that has nothing else to decide. Text that only a script makes a button
  // (`loose`) counts, but does not hide a real one in a crowd.
  #confirmation(view) {
    const { controls } = view;
    const buttonsOf = list => {
      const presses = list.filter(c => /^(button|link)$/.test(c.role)), exit = c => CROSS.test(c.name) || DISMISS.test(c.name);
      let out = presses.filter(c => exit(c) && (c.role === 'button' || !BACK.test(c.name))), acts = presses.filter(c => !exit(c));
      // "Cancel the subscription?": beside "Keep it", "No" or nothing but another way out, Cancel is the button that does it.
      const does = out.find(c => CANCEL.test(c.name)), others = out.filter(c => c !== does && !CROSS.test(c.name));
      if (does && (others.some(c => KEEP.test(c.name)) || (others.length && !acts.some(c => c.role === 'button' && !c.loose)))) { out = out.filter(c => c !== does); acts = [does, ...acts]; }
      return { out, acts, fields: list.some(c => c.value !== null) };
    };
    const boxes = view.dialog ? [controls] : (view.popups ?? []).map(is => controls.filter(c => is.includes(c.i)));
    const confirms = new Set(boxes.map(buttonsOf).filter(b => !b.fields).flatMap(({ out, acts }) => {
      // what is only drawn as a button ("Learn more") does not hide that the dialog has one or two real ones
      const real = acts.filter(c => !c.loose), buttons = list => list.filter(c => c.role === 'button'), asks = buttons(real);
      if (out.length) return [acts, buttons(acts), real, asks].filter(list => list.length <= 2).flat();
      return view.dialog && WARNS.test(view.text) && (asks.length === 2 || asks.length === 3) ? asks : []; // a way out in other words: "Return", "I've changed my mind"
    }));
    const { out: ways, acts, fields } = buttonsOf(controls), named = ways.filter(c => !CROSS.test(c.name)), out = named.length ? named : ways; // "Cancel" is offered before a cross
    const dangers = acts.filter(c => risky(c) || confirms.has(c));
    // a box in the dialog that the goal names is ticked first: the model does that
    const tick = controls.some(c => c.checked === false && related(c.name, this.goal));
    const alone = out.length === 1 && dangers.length === 1 && !fields && !tick && (view.dialog || controls.length <= 4);
    return { confirms, ...(alone && { danger: dangers[0], dismiss: out[0] }) };
  }

  // The person does what the planner must not or cannot do, and the page is looked at again.
  async #wait(what, signature, view) {
    const reason = what === 'verify' ? 'the page asks to verify that you are a person' : 'a window in front of the page cannot be read, often a cookie notice: answer it and start again';
    if (!this.choose || this.waited === signature) return { kind: 'stop', reason };
    this.waited = signature;
    return await this.choose([], view, what) === 'stop' ? { kind: 'stop', reason: 'stopped by the person' } : { kind: 'moved' };
  }

  // A window about cookies in front of the page. A goal that says what to do with it is the model's.
  async #cookies(signature, view) {
    const over = c => this.seen.get(signature)?.has(clickOn(c).d) || this.times.get(this.#look(view))?.get(clickOn(c).d) >= TRIES;
    const ours = COOKIES.test(this.goal) && WINDOW.test(this.goal);
    const presses = view.dialog && !ours && aboutCookies(view) ? view.controls.filter(c => /^(button|link)$/.test(c.role) && !over(c)) : [], free = presses.filter(c => c.role === 'button');
    const refuse = [...free, ...presses].find(c => REFUSE.test(c.name) && !PAID.test(c.name) && !RISKY.test(c.name));
    if (!(refuse || free.length) || view.controls.some(c => c.role === 'textbox')) return null;
    if (refuse && !this.each) return this.#commit(signature, { ...clickOn(refuse), by: 'cookies', ms: 0 });
    if (!this.choose) return null;
    const picked = await this.#person([...new Set([refuse, ...free].filter(Boolean))].slice(0, 3).map(clickOn), view, 'cookies');
    return picked.control ? this.#commit(signature, { ...picked, ms: 0 }) : picked;
  }

  // A box that is as the planner has switched it, and a chosen option of a group: nothing to click.
  #isSet({ kind, control: c }) { return kind === 'click' && c.checked !== null && (this.ticked.get(place(c)) === c.checked || (c.role === 'radio' && c.checked)); }

  // A confirmation is the person's decision, never the model's.
  async #confirm(danger, dismiss, view) {
    if (!this.choose) return { ...clickOn(await this.approve(danger.name, view, 'click', danger) ? danger : dismiss), by: 'person', approved: true };
    return this.#person([clickOn(danger), clickOn(dismiss), ...(this.history.length ? [FINISH] : [])], view, 'confirm');
  }

  // The person picks one of `list` or shows a control on the page: an action, or { kind: 'stop' | 'moved' }.
  async #person(list, view, title) {
    const answer = await this.choose(list, view, title), choice = a => ({ ...a, by: 'person', approved: true });
    if (answer === 'moved') return { kind: 'moved' };
    if (answer === 'stop') return { kind: 'stop', reason: 'stopped by the person' };
    if (!answer?.control) return choice(list[answer]);
    const c = answer.control, own = this.#actionsFor(c, view, true);
    if (own.length === 1) return choice(own[0]);
    if (own.length && own.length <= 8) return this.#person(own, view);
    return { kind: 'stop', reason: c.role === 'dropdown' ? `the goal does not name an option of “${c.name}”` : 'the goal gives no password for this field: put it in quotes' };
  }

  // Asks about each part of the goal whether it is done. Of a box that the last action has switched, as the
  // page shows, the model is seldom sure, but it is below `ticks` when more is to be done. The same is true of
  // "open the first book" when the click on that entry has opened another page.
  async #check(state, view, unsent) {
    const p = {}, checks = {};
    if (this.history.length) for (const [k, part] of this.parts.entries()) if (!this.sureParts.has(k)) checks[k] = { type: 'noul', instructions: `The user's goal: ${this.goal}. One part of it: ${part}. Do the actions already done include this part?` };
    if (!Object.keys(checks).length) return { ms: 0, p };
    const reply = await this.ask(state, checks), next = this.parts.findIndex((_, k) => !this.doneParts.has(k)); // the last action was for this part
    const { kind, control, took } = this.last?.action ?? {}, opened = took && opens(took) && this.last.url !== view.url, switched = kind === 'click' && control.checked !== null && view.controls.some(c => place(c) === place(control) && c.checked === !control.checked);
    for (const k of Object.keys(checks).map(Number)) {
      p[k] = reply.answers[k].noul;
      if (k === next && unsent) continue;
      const seen = k === next && (switched || opened), enough = seen ? this.ticks : this.doneParts.has(k) || k === next ? this.threshold : this.leap;
      this.doneParts[p[k] > enough ? 'add' : 'delete'](k);
      if (p[k] > (seen ? enough : Math.max(enough, this.certain))) this.sureParts.add(k); // the others are asked again after the next action
    }
    return { ms: reply.ms, p };
  }

  // Every other field takes each text of the goal that no field holds yet, a password field each password;
  // anything else takes a click. `pointed`: the person showed the control, so the texts are theirs to pick.
  #actionsFor(c, view, pointed = false) {
    if (c.role === 'dropdown') {
      const named = c.options.filter(o => this.#names(o)), near = named.length ? named : c.options.filter(o => related(o, this.goal)).slice(0, 8);
      const part = this.parts.find((_, k) => !this.doneParts.has(k)), untyped = this.texts.some(t => part?.includes(t) && !this.history.some(h => h.startsWith(`typed "${t}"`)));
      const short = c.options.length <= SHORT_LIST && part && !untyped ? c.options.filter(o => /\p{L}/u.test(o) && !PROMPT.test(o)) : [];
      return (near.length ? near : pointed ? c.options : short).filter(o => o !== c.value).map(text => ({ kind: 'select', control: c, text, d: `choose "${text}" in ${describe(c)}` }));
    }
    if (c.role !== 'textbox') return [clickOn(c)];
    const type = text => ({ kind: 'type', control: c, text, secret: c.password || this.secrets.includes(text), enter: this.#enterAfter(c, view), d: `type "${text}" into ${describe(c)}` });
    const fields = view.controls.filter(o => o.role === 'textbox'), mentions = text => Math.max(1, this.goal.split(`"${text}"`).length - 1);
    const held = text => fields.filter(o => this.#holds(o, text)).length;
    // a search field gets the pieces of a phrase too, until a field holds one of them
    const seeks = c.search || SEARCH.test(c.name) || fields.length === 1, groups = this.pieces.filter(list => !list.some(held)), gone = this.pieces.filter(list => list.some(held)).flat();
    const texts = [...new Set([...this.texts.filter(t => !gone.includes(t)), ...(seeks || pointed ? groups.flat() : [])])];
    const own = c.password && this.secrets.length ? this.secrets : pointed ? [...texts, ...this.secrets] : texts;
    const list = own.filter(t => !this.#holds(c, t) && (c.password ? pointed || !(this.typed.get(this.#field(c))?.times >= TRIES) : pointed || held(t) < mentions(t))).map(type);
    // "… and press Enter": in the field that got a text which nothing has sent
    const mine = this.unsaved.find(u => u.text && u.name === c.name && u.url === pageOf(view) && this.#holds(c, u.text));
    if (mine && ENTER.test(this.goal.replace(/"[^"]*"/g, ''))) list.push({ kind: 'enter', control: c, d: `press Enter in ${label(c)}` });
    if (!list.length && !c.password && (pointed || ![...this.texts, ...gone].some(t => this.#holds(c, t)))) list.push(clickOn(c));
    return list;
  }

  // Whether a field holds a text. A page may format it ("1000" becomes "1,000"). A password field shows only
  // its length, so the planner remembers what it typed there.
  #holds(c, text) {
    if (!c.value) return false;
    if (c.filled === text) return true; // a date in the form that the field keeps
    if (c.password) return this.typed.get(this.#field(c))?.text === text && c.value.length === text.length;
    return bare(c.value) === bare(text);
  }
  #field(c) { return `${pageOf(this.view)} ${c.name}`; }

  // A password goes to another site than the one where the goal began only when the person allows it.
  async #mayType(action, view) {
    const { origin, host } = siteOf(view);
    if (!action.secret || this.sites.has(origin)) return true;
    if (await this.approve(host, view, 'password', action.control)) { this.sites.add(origin); return true; }
    this.refused.add(action.d); this.denied = host;
    return false;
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
      for (const button of near) if ((c.form || c.role === 'textbox' ? COMMIT : SAVE).test(button.name)) found.set(button, { button, certain: found.get(button)?.certain || c.form || SAVE.test(button.name) || deed(this.goal.replace(/"[^"]*"/g, ''), button.name) });
    }
    return [...found.values()];
  }

  // The goal seems reached, but a field holds a text that nothing has sent: the person decides on Enter.
  #keepsOff() { return KEEP_OFF.test(this.goal.replace(/"[^"]*"/g, '')); }
  async #enterAtEnd(view, signature, info) {
    if (this.#keepsOff()) return null;
    const x = this.#changes(view).find(({ u, c }) => u.text && c.line && !u.near?.some(name => COMMIT.test(name) || RISKY.test(name)));
    if (!x) return null;
    const yes = await this.approve(x.c.name, view, 'enter', x.c); // it throws when the page has moved, and the question comes again
    this.unsaved = this.unsaved.filter(u => u !== x.u);
    if (!yes) return null;
    return this.#commit(signature, { kind: 'enter', control: x.c, by: 'person', approved: true, d: `press Enter in ${label(x.c)}`, ...info });
  }

  // Whether the goal names a text, for example an option of a dropdown, as whole words.
  #names(name) {
    const goal = ` ${this.goal.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `, words = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return !!words && goal.includes(` ${words} `);
  }

  // The page without its text: a clock or a counter in it does not make it another page.
  #look(view) { return signatureOf({ ...view, text: '' }); }

  #commit(signature, action) {
    if (!this.seen.has(signature)) this.seen.set(signature, new Set());
    this.seen.get(signature).add(action.d);
    const look = this.#look(this.view), times = this.times.get(look) ?? new Map();
    this.times.set(look, times.set(action.d, (times.get(action.d) ?? 0) + 1));
    // A click that misses has saved nothing (failed).
    this.last = { signature, url: this.view.url, d: action.d, approved: action.approved, unsaved: action.kind === 'click' ? this.unsaved : null, action };
    return this.#take(action);
  }

  // The caller could not perform the last action: note it in the history and offer the action once more.
  // "clicked … (the click missed)" would still sound done to the model.
  failed(note) {
    if (!this.last) return;
    const { signature, d, unsaved, action } = this.last;
    this.history[this.history.length - 1] = /^Enter did/.test(note) ? story({ ...action, enter: false }, action.text) + UNSENT : `tried to ${story(action, action.text, 1)}, but ${note}`;
    this.last.approved = false; this.asked = null;
    if (action.took) this.placed.delete(action.took);
    if (unsaved) this.unsaved = unsaved;
    if (action.kind === 'type') { // typed, but not sent; or not even there
      if (action.enter) { this.#change(action); this.unsaved.at(-1).line = this.history.length - 1; } else this.unfilled = true;
    }
    if (this.retried.has(signature + d)) return;
    this.retried.add(signature + d);
    this.seen.get(signature).delete(d);
  }

  #change({ control: c, text }) { this.unsaved = [...this.unsaved, { url: pageOf(this.view), role: c.role, name: c.name, text }]; }

  #take(action) {
    if (action.kind === 'type' || action.by === 'person') this.unfilled = false;
    const c = action.control, part = this.parts.length > 1 ? this.parts.find((_, k) => !this.doneParts.has(k)) ?? '' : this.goal;
    if (action.kind === 'click' && c.checked !== null) this.ticked.set(place(c), !c.checked);
    // "the second book" is found: on its own page the place means nothing more
    if (action.kind === 'click' && (!c.aside || MENU.test(part)) && c.position?.[1] > 2 && nth(c) === ordinalOf(part) && !this.placed.has(part)) { this.placed.add(part); action.took = part; }
    if (action.kind === 'enter') this.unsaved = this.unsaved.filter(u => u.name !== c.name);
    else if (action.kind === 'type' || action.kind === 'select' || c?.checked != null) {
      if (!action.enter) this.#change(action);
      if (action.secret) this.typed.set(this.#field(c), { text: action.text, times: (this.typed.get(this.#field(c))?.times ?? 0) + 1 });
    } else if (c && COMMIT.test(c.name)) this.unsaved = this.unsaved.filter(u => u.near && !u.near.includes(c.name));
    this.history.push(story(action, action.text));
    action.did = story(action, action.secret ? HIDDEN : action.text);
    return action;
  }
}
const ENTER = /\b(press|hit) (the )?(enter|return)\b|наж(ми|мите|ать)\s(на\s)?(enter|энтер|ввод)/i;
const bare = s => s.replace(/(?<=[\d+(])[\s,()/-]+(?=[\d(])/g, '').trim();

// The words for the person, in the language of the goal.
const SAY = {
  en: { doubt: 'What should I do next?', confirm: 'The page asks to confirm. What should I click?', cookies: 'The page asks about cookies. What should I click?', covered: 'A window covers the page, and I cannot read it. Often it is a cookie notice. Please answer it.', verify: 'The page asks to verify that you are a person. Please do it yourself.', on: 'Go on', click: 'Click', type: 'Type', into: 'into', enter: 'and press Enter', select: 'Choose', from: 'in', scroll: 'Scroll down', done: 'The goal is reached', show: "I'll show you", point: 'Click the right place on the page. Esc stops.', stop: 'Stop', below: 'further down', allow: { click: 'Allow this click?', select: 'Allow this choice?', enter: 'Press Enter to send this text?', password: 'Type your password on this site?' }, press: 'Press Enter in', yes: 'Allow', no: "Don't allow", keys: 'Keys: numbers choose, Esc stops', roles: { textbox: 'field', dropdown: 'list', radio: 'option', menuitem: 'menu entry' } },
  ru: { doubt: 'Что делать дальше?', confirm: 'Страница просит подтверждения. Что нажать?', cookies: 'Страница спрашивает о cookie. Что нажать?', covered: 'Страницу закрывает окно, которое я не могу прочитать. Часто это запрос о cookie. Ответьте на него сами.', verify: 'Страница просит подтвердить, что вы человек. Сделайте это сами.', on: 'Продолжить', click: 'Нажать', type: 'Ввести', into: 'в', enter: 'и нажать Enter', select: 'Выбрать', from: 'в списке', scroll: 'Прокрутить вниз', done: 'Задание выполнено', show: 'Покажу сам', point: 'Нажмите нужное место на странице. Esc — остановить.', stop: 'Остановить', below: 'ниже на странице', allow: { click: 'Разрешить это нажатие?', select: 'Разрешить этот выбор?', enter: 'Нажать Enter, чтобы отправить этот текст?', password: 'Ввести пароль на этом сайте?' }, press: 'Нажать Enter в', yes: 'Разрешить', no: 'Не разрешать', keys: 'Клавиши: цифры — выбор, Esc — остановить', roles: { link: 'ссылка', button: 'кнопка', textbox: 'поле', checkbox: 'флажок', radio: 'вариант', option: 'пункт', menuitem: 'пункт меню', dropdown: 'список', tab: 'вкладка', switch: 'переключатель' } },
};
export const textFor = goal => (/[а-яё]/i.test(plainQuotes(goal).replace(/"[^"]*"/g, '')) ? SAY.ru : SAY.en);

const quote = s => `“${s.length > 60 ? `${s.slice(0, 57)}…` : s}”`;
export function optionFor(a, t) {
  if (a.kind === 'done') return { label: t.done };
  if (a.kind === 'scroll') return { label: t.scroll };
  const c = a.control, note = [t.roles[c.role] ?? c.role, c.around && c.around !== c.name ? c.around.slice(0, 60) : '', c.below ? t.below : ''].filter(Boolean).join(' · ');
  if (a.kind === 'enter') return { label: `${t.press} ${quote(c.name)}`, note, i: c.i };
  return { label: a.kind === 'select' ? `${t.select} ${quote(a.text)} ${t.from} ${quote(c.name)}` : a.kind === 'type' ? `${t.type} ${quote(a.secret ? HIDDEN : a.text)} ${t.into} ${quote(c.name)}${a.enter ? ` ${t.enter}` : ''}` : `${t.click} ${quote(c.name)}`, note, i: c.i };
}

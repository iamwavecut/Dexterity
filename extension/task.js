// A goal on the page: look, let the planner pick an action, perform it, check that it happened, again.
// Dexter-1 moves and clicks the mouse; the extension types and scrolls. No browser API here:
//   ask(state, questions)     the decision model
//   page(op, ...args)         an operation of page.js in the tab
//   perform(line, target, shown, again)  one line: { reason, press: [x, y] or null }; shown: the line
//                             without a password; again: the line before once more
//   pressed()                 the press that the page reported since the last call, or null
//   person(op, question)      a question on the page (`ask` or `point` of page.js); 'moved' when the page left
//   settle()                  waits until the tab has loaded
//   emit(type, data)          what the panel shows
import { Planner, optionFor, said, signatureOf, textFor } from './planner.js';
import { HIDDEN } from './goal.js';

const LOOK_TRIES = 20, LOOK_MS = 500; // a page can fire its load event before it draws anything
const CHANGE_MS = 2000, APPROVED_MS = 10000; // how long an action may take to show on the page; an order takes longer
const BUSY_MS = 5000, COVER_MS = 1500; // how long to wait for a page that says it loads or is covered, and for one control
const LOADING = /(?:loading|загрузк[аи]|загружа\p{L}*)\s*(?:…|\.{2,})/iu;
// On a Mac, Ctrl+A is the start of the line in many editors (CodeMirror, ProseMirror).
const SELECT_ALL = /mac/i.test(globalThis.navigator?.platform ?? '') ? 'Press Cmd+A' : 'Press Ctrl+A';
const pause = ms => new Promise(r => setTimeout(r, ms));
const wordsOnly = name => name.replace(/\d+/g, '');

// Words for Dexter: what the control is called and, when the name repeats, where it is.
export function words(c, controls) {
  const same = controls.filter(o => o.name === c.name && o.role === c.role), kind = { textbox: 'field', checkbox: 'checkbox', radio: 'option' }[c.role] ?? c.role;
  const near = same.length > 1 && c.around ? ` next to "${c.around.replace(c.name, '').trim().slice(0, 40)}"` : '';
  return `Click the "${c.name.slice(0, 60)}" ${kind}${near}`;
}

// Resolves to { done, reason }. The signal ends the run at the next step. each: the person allows every
// action. from: the actions already done (background.js opened an address).
export async function runGoal({ goal, ask, page, perform, pressed, person, settle, emit, signal, limit = 20, from = 0, each = false }) {
  const say = textFor(goal);
  // Every wait ends the run when the signal came meanwhile.
  const guard = async promise => { const value = await promise; signal.throwIfAborted(); return value; };
  // The page can leave in the middle of any operation on it.
  const onPage = (...args) => guard(page(...args).catch(e => { signal.throwIfAborted(); throw new Gone(e.message ?? e); }));
  const question = async (op, data, about = []) => {
    emit('question', { op, title: data.title ?? data.hint, options: data.options?.map(o => o.label) ?? [], extra: data.extra?.map(x => x.answer) ?? [], about });
    const answer = await guard(person(op, data));
    emit('answer', { answer });
    return answer;
  };
  const stop = { answer: 'stop', label: say.stop }, note = say.keys;
  // Before the first question about an action the page is read again: it may have been half loaded.
  let fresh = false;
  const moved = async view => {
    if (fresh) return false;
    fresh = true;
    await guard(pause(LOOK_MS));
    return signatureOf(await onPage('observe', {})) !== signatureOf(view);
  };
  const planner = new Planner(goal, {
    ask: (state, questions) => guard(ask(state, questions)), scroll: true, each,
    // Permission for one action on `control`: its row is marked on the page, or the person cannot know which one.
    approve: async (name, view, kind = 'click', control = null) => {
      if (await moved(view)) throw new Moved();
      const what = kind === 'click' ? ` ${say.click}` : kind === 'select' ? ` ${say.select}` : '';
      const mark = control && { i: control.i, note: optionFor({ kind: 'click', control }, say).note };
      const answer = await question('ask', { title: `${say.allow[kind]}${what} “${name}”`, options: [{ label: say.yes, ...mark }, { label: say.no }], extra: [stop], note }, [name]);
      if (answer === 'moved') throw new Moved();
      if (answer === 'stop') throw new Stopped();
      return answer === 0;
    },
    choose: async (options, view, title = 'doubt') => {
      if (!options.length) return await question('ask', { title: say[title], options: [{ label: say.on }], extra: [stop], note, cover: title === 'covered' });
      if (await moved(view)) return 'moved';
      const answer = await question('ask', { title: say[title], options: options.map(a => optionFor(a, say)), extra: [{ answer: 'show', label: say.show }, stop], note }, options.map(said));
      if (answer !== 'show') return answer;
      const { controls } = await onPage('observe', { whole: true });
      const i = await question('point', { hint: say.point }), control = controls.find(c => c.i === i);
      return typeof i === 'number' ? { control } : i;
    },
  });

  // The page after an action: at least one control (or only text, after a while), and if the page looks as
  // before, a little time to change.
  let before = null, patience = CHANGE_MS;
  const slow = new Set();
  async function look() {
    const at = performance.now();
    for (let tries = LOOK_TRIES; ; tries--) {
      const view = await onPage('observe', {}).catch(e => { if (!(e instanceof Gone) || !tries || /cannot (access|be scripted)|permission/i.test(e.message)) throw e; return null; });
      if (!view) { await guard(pause(LOOK_MS)); continue; }
      const waited = performance.now() - at, same = before !== null && signatureOf(view) === before && waited < patience;
      const busy = (view.covered || (LOADING.test(view.text) && !slow.has(view.url))) && waited < BUSY_MS;
      if (((view.controls.length || view.covered || (view.text && waited >= BUSY_MS)) && !same && !busy) || !tries) {
        if (waited >= BUSY_MS) slow.add(view.url); // it always says so
        return view;
      }
      await guard(pause(LOOK_MS));
    }
  }

  // Whether Enter did something: more has changed on the page than its fields.
  const rest = view => signatureOf({ ...view, controls: view.controls.filter(c => c.role !== 'textbox') });
  async function sent(was) {
    await guard(settle());
    for (const at = performance.now(); ;) {
      const now = await onPage('observe', {}).then(rest, e => { if (e instanceof Gone) return null; throw e; });
      if (now !== was) return true;
      if (performance.now() - at > CHANGE_MS) return false;
      await guard(pause(LOOK_MS));
    }
  }

  // Performs an action. Resolves to null, or to a note when it did not happen.
  async function act(a, view) {
    if (a.kind === 'scroll') { await guard(perform('Scroll down 1400 px')); return null; }
    const c = a.control, { controls } = view;
    // A page can give its button another name after the look ("Next" becomes "Place order"). What the
    // person allowed must still be called the same; for the rest a counter in the name may run on.
    const changed = at => at.same === false && (a.approved || wordsOnly(at.name) !== wordsOnly(c.name));
    // Bring the control into view with the wheel, then measure it again: the page may have moved.
    const inView = at => { const bottom = at.box[1] + at.box[3], y = at.box[1] + at.box[3] / 2; return y >= 10 && (y <= at.view[1] - 40 || bottom <= at.view[1]); };
    let at = await onPage('locate', c.i);
    if (a.kind === 'select') return !at ? 'the option was not there' : changed(at) ? 'the control changed' : await onPage('select', c.i, a.text) ? null : 'the option was not there';
    if (a.kind === 'type' && c.exact && !(c.exact === 'number' && /^\d+$/.test(a.text))) return !at ? 'the control was not reachable' : changed(at) ? 'the control changed' : await onPage('fill', c.i, a.text) ? null : 'the field did not take this text: it may be unclear, such as 01/02/2027';
    if (at && !inView(at)) {
      const off = Math.round(at.box[1] + at.box[3] / 2 - at.view[1] / 2);
      await guard(perform(`Scroll ${off > 0 ? 'down' : 'up'} ${Math.abs(off)} px`));
      await guard(pause(400));
      at = await onPage('locate', c.i);
      if (at && !inView(at)) { at = await onPage('locate', c.i, true); await guard(pause(300)); } // the wheel turned another box
    }
    // Something can lie over it for a moment (a menu that closes, the suggestions of the last field), or for good
    // (a window of another site); or a box that scrolls by itself has it out of its view.
    if (at?.covered) { await onPage('leave'); at = await onPage('locate', c.i, true); await guard(pause(300)); }
    for (const from = performance.now(); at?.covered && performance.now() - from < COVER_MS;) { await guard(pause(250)); at = await onPage('locate', c.i); }
    if (!at) return 'the control was not reachable';
    if (changed(at)) return 'the control changed';
    if (at.covered) return 'something covers the control';
    let made, press;
    for (let tries = 3; ; tries--) {
      await onPage('arm', c.i, !!a.approved, at.box);
      pressed();
      made = await guard(perform(words(c, controls), at.box, undefined, made?.reason === RESIZED));
      await onPage('arm', -1).catch(e => { if (!(e instanceof Gone)) throw e; }); // the next press can be the person's
      await guard(settle());
      press = pressed();
      // the side panel closed or the window changed: the control is somewhere else now
      if (made.reason !== RESIZED || press || !tries) break;
      const now = await onPage('locate', c.i, true);
      if (!now) return 'the control was not reachable';
      if (changed(now)) return 'the control changed';
      at = now;
    }
    const [x, y, w, h] = at.box, inside = (px, py) => px >= x && px < x + w && py >= y && py < y + h;
    // A page that leaves at once may not report the press; then the pointer's own place counts. A window of
    // another site that came in between has taken it without a word.
    let hit = press ? press.i === c.i : !!made.press && inside(...made.press);
    if (hit && !press) hit = !(await onPage('locate', c.i).catch(e => { if (e instanceof Gone) return null; throw e; }))?.covered;
    emit('click', { hit, press: press ? [press.x, press.y] : made.press, box: at.box, reason: made.reason });
    if (!hit) return 'the click missed';
    if (a.kind === 'enter') { await guard(perform('Press Enter')); return null; }
    if (a.kind !== 'type') return null;
    if (a.secret) emit('secret', { text: a.text });
    await onPage('guard', c.i, !!a.secret);
    if (c.value) await guard(perform(SELECT_ALL));
    await guard(perform(`Type "${a.text}"`, null, a.secret ? `Type "${HIDDEN}"` : undefined));
    if (a.enter) await guard(perform('Press Enter'));
    if (await onPage('guard', -1).catch(e => { if (e instanceof Gone) return false; throw e; })) return 'the page moved the focus out of the field';
    if (a.enter) return await sent(rest(view)) ? null : 'Enter did nothing: the text is typed but not sent';
    return await onPage('holds', c.i, a.text).catch(e => { if (e instanceof Gone) return true; throw e; }) ? null : 'the text did not arrive';
  }

  let moves = 0;
  for (let n = from; n < limit;) {
    emit('looking', { n });
    let view, a;
    try {
      view = await look();
      a = await planner.next(view);
    } catch (e) {
      if (e instanceof Stopped) return { done: false, reason: STOPPED };
      if (!(e instanceof Moved)) throw e;
      a = { kind: 'moved' };
    }
    if (a.kind === 'moved') {
      if (++moves > limit) return { done: false, reason: 'the page keeps changing' };
      before = null; await guard(settle()); continue;
    }
    if (a.kind === 'done') return { done: true, reason: 'goal reached' };
    if (a.kind === 'stop') return { done: false, reason: a.reason };
    before = signatureOf(view); fresh = false; patience = a.approved && a.kind === 'click' ? APPROVED_MS : CHANGE_MS;
    const info = { n, kind: a.kind, label: optionFor(a, say).label, by: a.by ?? 'model', ms: a.ms, p: a.p, top: a.top, parts: a.parts, did: a.did, controls: view.controls.length, url: view.url };
    emit('action', { ...info, state: 'now' });
    const failure = await act(a, view).catch(e => { if (e instanceof Gone) return 'the page changed'; throw e; });
    if (failure) { planner.failed(failure); before = null; }
    emit('action', { ...info, state: failure ? 'failed' : 'done', note: failure });
    if (failure || a.kind !== 'click') await guard(settle()); // act() has waited after a click
    n++;
  }
  return { done: false, reason: `no end after ${limit} actions` };
}

export const STOPPED = 'stopped by the person';
const RESIZED = 'the view changed its size'; // session.js
class Moved extends Error {} // the page left while the person looked at a question
class Stopped extends Error {} // the person answered Stop
class Gone extends Error {}

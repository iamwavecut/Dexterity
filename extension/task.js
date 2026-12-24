// A goal on the page: look, let the planner pick an action, perform it, check that it happened, again.
// Dexter-1 moves and clicks the mouse; the extension types and scrolls. No browser API here:
//   ask(state, questions)     the decision model
//   page(op, ...args)         an operation of page.js in the tab
//   perform(line, target, shown)  one line: { reason, press: [x, y] or null }; shown: the line without a password
//   pressed()                 the press that the page reported since the last call, or null
//   person(op, question)      a question on the page (`ask` or `point` of page.js); 'moved' when the page left
//   settle()                  waits until the tab has loaded
//   emit(type, data)          what the panel shows
import { Planner, optionFor, said, signatureOf, textFor } from './planner.js';

const LOOK_TRIES = 20, LOOK_MS = 500; // a page can fire its load event before it draws anything
const CHANGE_MS = 2000; // how long an action may take to show on the page
const pause = ms => new Promise(r => setTimeout(r, ms));

// Words for Dexter: what the control is called and, when the name repeats, where it is.
export function words(c, controls) {
  const same = controls.filter(o => o.name === c.name && o.role === c.role), kind = { textbox: 'field', checkbox: 'checkbox', radio: 'option' }[c.role] ?? c.role;
  const near = same.length > 1 && c.around ? ` next to "${c.around.replace(c.name, '').trim().slice(0, 40)}"` : '';
  return `Click the "${c.name.slice(0, 60)}" ${kind}${near}`;
}

// Resolves to { done, reason }. The signal ends the run at the next step.
export async function runGoal({ goal, ask, page, perform, pressed, person, settle, emit, signal, limit = 20 }) {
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
  const planner = new Planner(goal, {
    ask: (state, questions) => guard(ask(state, questions)), scroll: true,
    approve: async (name, _, kind) => {
      const answer = await question('ask', { title: kind === 'enter' ? `${say.send} “${name}”` : `${say.allow} ${say.click} “${name}”`, options: [{ label: say.yes }, { label: say.no }], extra: [] }, [name]);
      if (answer === 'moved') throw new Moved();
      return answer === 0;
    },
    choose: async options => {
      const answer = await question('ask', { title: say.doubt, options: options.map(a => optionFor(a, say)), extra: [{ answer: 'show', label: say.show }, { answer: 'stop', label: say.stop }] }, options.map(said));
      if (answer !== 'show') return answer;
      const { controls } = await onPage('observe', { whole: true });
      const i = await question('point', { hint: say.point }), control = controls.find(c => c.i === i);
      return typeof i === 'number' ? { control } : i;
    },
  });

  // The page after an action: at least one control, and if the page looks as before, a little time to change.
  let before = null;
  async function look() {
    const at = performance.now();
    for (let tries = LOOK_TRIES; ; tries--) {
      const view = await onPage('observe', {}).catch(e => { if (!(e instanceof Gone) || !tries || /cannot (access|be scripted)|permission/i.test(e.message)) throw e; return null; });
      if (!view) { await guard(pause(LOOK_MS)); continue; }
      const same = before !== null && signatureOf(view) === before && performance.now() - at < CHANGE_MS;
      if ((view.controls.length && !same) || !tries) return view;
      await guard(pause(LOOK_MS));
    }
  }

  // Performs an action. Resolves to null, or to a note when it did not happen.
  async function act(a, controls) {
    if (a.kind === 'scroll') { await guard(perform('Scroll down 1400 px')); return null; }
    const c = a.control;
    if (a.kind === 'select') return await onPage('select', c.i, a.text) ? null : 'the option was not there';
    // Bring the control into view with the wheel, then measure it again: the page may have moved.
    const inView = at => { const y = at.box[1] + at.box[3] / 2; return y >= 10 && y <= at.view[1] - 40; };
    let at = await onPage('locate', c.i);
    if (at && !inView(at)) {
      const off = Math.round(at.box[1] + at.box[3] / 2 - at.view[1] / 2);
      await guard(perform(`Scroll ${off > 0 ? 'down' : 'up'} ${Math.abs(off)} px`));
      await guard(pause(400));
      at = await onPage('locate', c.i);
      if (at && !inView(at)) { at = await onPage('locate', c.i, true); await guard(pause(300)); } // the wheel turned another box
    }
    if (!at) return 'the control was not reachable';
    await onPage('arm', c.i);
    pressed();
    const made = await guard(perform(words(c, controls), at.box));
    await onPage('arm', -1).catch(e => { if (!(e instanceof Gone)) throw e; }); // the next press can be the person's
    await guard(settle());
    const [x, y, w, h] = at.box, inside = (px, py) => px >= x && px < x + w && py >= y && py < y + h, press = pressed();
    // A page that leaves at once may not report the press; then the pointer's own place counts.
    const hit = press ? press.i === c.i : !!made.press && inside(...made.press);
    emit('click', { hit, press: press ? [press.x, press.y] : made.press, box: at.box, reason: made.reason });
    if (!hit) return 'the click missed';
    if (a.kind === 'enter') { await guard(perform('Press Enter')); return null; }
    if (a.kind !== 'type') return null;
    if (c.password) emit('secret', { text: a.text });
    if (c.value) await guard(perform('Press Ctrl+A'));
    await guard(perform(`Type "${a.text}"`, null, c.password ? 'Type "•••"' : undefined));
    if (a.enter) { await guard(perform('Press Enter')); return null; } // the field can go after Enter
    return await onPage('holds', c.i, a.text).catch(e => { if (e instanceof Gone) return true; throw e; }) ? null : 'the text did not arrive';
  }

  let moves = 0;
  for (let n = 0; n < limit;) {
    emit('looking', { n });
    let view, a;
    try {
      view = await look();
      a = await planner.next(view);
    } catch (e) {
      if (!(e instanceof Moved)) throw e;
      a = { kind: 'moved' };
    }
    if (a.kind === 'moved') {
      if (++moves > limit) return { done: false, reason: 'the page keeps changing' };
      before = null; await guard(settle()); continue;
    }
    if (a.kind === 'done') return { done: true, reason: 'goal reached' };
    if (a.kind === 'stop') return { done: false, reason: a.reason };
    before = signatureOf(view);
    const info = { n, kind: a.kind, label: optionFor(a, say).label, by: a.by ?? 'model', ms: a.ms, p: a.p, top: a.top, parts: a.parts, did: a.did, controls: view.controls.length, url: view.url };
    emit('action', { ...info, state: 'now' });
    const note = await act(a, view.controls).catch(e => { if (e instanceof Gone) return 'the page changed'; throw e; });
    if (note) { planner.failed(note); before = null; }
    emit('action', { ...info, state: note ? 'failed' : 'done', note });
    await guard(settle());
    n++;
  }
  return { done: false, reason: `no end after ${limit} actions` };
}

class Moved extends Error {} // the page left while the person looked at a question
class Gone extends Error {}

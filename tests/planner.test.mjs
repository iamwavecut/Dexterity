// The rules around the planner's model, and the loop that performs its actions, with a scripted model.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Planner, optionFor, plainQuotes, said, splitGoal, textFor, textsOf } from '../extension/planner.js';
import { runGoal } from '../extension/task.js';

const control = (role, name, more = {}) => ({ role, name, value: role === 'textbox' ? '' : null, options: null, checked: null, position: null, around: '', search: false, ...more });
const view = (controls, more = {}) => ({ title: 'Page', url: 'https://a.test/', text: 'Text', dialog: false, controls: controls.map((c, i) => ({ i, ...c })), ...more });
// Chooses the first option that contains `want`; a part of the goal is done when `done(part)` says so.
const model = (want, done = () => false) => async (_, questions) => ({
  ms: 1,
  answers: Object.fromEntries(Object.entries(questions).map(([k, q]) => {
    if (q.type === 'noul') return [k, { noul: done(/One part of it: (.*)\. Do the/.exec(q.instructions)[1]) ? 1 : 0 }];
    const keys = Object.keys(q.criteria), pick = keys.find(x => q.criteria[x].includes(want())) ?? keys.at(-1);
    return [k, { probabilities: Object.fromEntries(keys.map(x => [x, x === pick ? 0.9 : 0.1 / keys.length])) }];
  })),
});

test('the text to type comes from quotes, addresses, or the words after a search', () => {
  assert.equal(plainQuotes('Найди «Байкал» и открой “Обсуждение”'), 'Найди "Байкал" и открой "Обсуждение"');
  assert.deepEqual(textsOf('Search for "salt and pepper" and write to ana@example.com'), ['salt and pepper', 'ana@example.com']);
  assert.deepEqual(textsOf('Search Wikipedia for Ada Lovelace and open the page history'), ['Ada Lovelace']);
  assert.deepEqual(textsOf('Найди озеро Байкал, потом открой обсуждение'), ['озеро Байкал']);
  assert.equal(plainQuotes('Type "Dear team,\nthanks"\nopen the inbox'), 'Type "Dear team, thanks", open the inbox');
  assert.deepEqual(textsOf('Enter Ana Lima into the name field.'), ['Ana Lima']);
  assert.deepEqual(textsOf('Open the newest stories and go to the next page'), []);
  assert.deepEqual(splitGoal('Search for "a, b and c", then open it'), ['Search for "a, b and c"', 'open it']);
});

test('a native dropdown offers only the options that the goal names', async () => {
  let offered;
  const planner = new Planner('Choose Large and save', { approve: () => true, ask: async (s, q) => { offered = Object.values(q.next.criteria); return model(() => 'Large')(s, q); } });
  const action = await planner.next(view([control('dropdown', 'Size', { options: ['Small', 'Large', 'Extra large'], value: 'Small' }), control('button', 'Save')]));
  assert.equal(action.kind, 'select');
  assert.equal(action.text, 'Large');
  assert.ok(!offered.some(d => /Small" in|Extra/.test(d) || /click dropdown/.test(d)));
});

test('risky buttons, menu entries and links wait for the person; titles do not', async () => {
  for (const [role, name, asks] of [['button', 'Buy now', true], ['menuitem', 'Delete', true], ['link', 'Checkout', true], ['link', 'How to delete a file', false], ['button', 'Next', false],
    ['button', 'Place your order', true], ['button', 'Merge pull request', true], ['link', 'Merge sort', false], ['link', 'Yes, delete it', true], ['button', 'Подтвердить', true], ['button', 'Перевести', true], ['link', 'Данные', false], ['option', 'Delete all', true]]) {
    let asked = 0;
    const planner = new Planner('Go on', { ask: model(() => name), approve: async () => { asked++; return true; } });
    const action = await planner.next(view([control(role, name), control('link', 'A'), control('link', 'B'), control('link', 'C'), control('link', 'D')]));
    assert.equal(action.control.name, name);
    assert.equal(asked, asks ? 1 : 0, name);
  }
});

test('a confirmation goes to the person, whatever its button says', async () => {
  const links = ['A', 'B', 'C', 'D'].map(x => control('link', x));
  for (const [controls, page, asks] of [[[control('button', 'OK'), control('button', 'Cancel')], { dialog: true }, true], [[control('button', "Yes, I'm sure"), control('link', 'No, take me back')], {}, true], [[control('button', 'Proceed'), control('button', 'Close'), ...links], { dialog: true }, true],
    [[control('link', 'OK'), control('link', 'Cancel'), control('checkbox', 'Do not ask again', { checked: false })], { dialog: true }, true],
    [[control('button', 'OK'), control('button', 'Cancel'), ...links], { popups: [[0, 1]] }, true], [[control('button', 'OK'), control('button', 'Cancel'), ...links], {}, false],
    [[control('button', 'Next month'), control('button', 'Previous month'), control('button', '1'), control('button', 'Close')], { dialog: true }, false],
    [[control('textbox', 'Title', { value: 'x' }), control('button', 'OK'), control('button', 'Cancel')], { dialog: true }, false],
    [[control('button', 'Оставить заявку'), control('button', 'Отмена'), ...links], {}, true], [[control('link', 'Отправленные'), ...links], {}, false]]) {
    const asked = [], first = controls.find(c => /^(button|link)$/.test(c.role)).name;
    const action = await new Planner('Go on', { ask: model(() => first), approve: async name => { asked.push(name); return true; } }).next(view(controls, page));
    assert.equal(action.control.name, first);
    assert.deepEqual(asked, asks ? [first] : [], first);
  }
});

test('only the button of the changed form is pressed at the end', async () => {
  const run = async (goal, first, then) => {
    let step = 0;
    const shown = [], planner = new Planner(goal, { ask: async (s, q) => model(() => (step ? 'nothing more' : 'click checkbox'))(s, q), approve: () => true, choose: async options => { shown.push(options.length); return 'stop'; } });
    if (/^Type/.test(goal)) planner.ask = async (s, q) => model(() => (step ? 'nothing more' : 'type'))(s, q);
    await planner.next(first); step++;
    return { action: await planner.next(then), shown };
  };
  const tick = (on, more) => control('checkbox', 'Dark mode', { checked: on, ...more });
  // a page that saves by itself, with a button for something else
  const other = await run('Turn on dark mode', view([tick(false), control('button', 'Create new project')]), view([tick(true), control('button', 'Create new project')]));
  assert.equal(other.action.kind, 'done');
  const own = await run('Turn on dark mode', view([tick(false), control('button', 'Save')]), view([tick(true), control('button', 'Save')]));
  assert.equal(own.action.control.name, 'Save');
  // the form counts, not the page; two candidates in it: the person says which
  const fields = [control('textbox', 'Name', { form: true, saves: [1] }), control('button', 'Add'), control('button', 'Update')];
  assert.equal((await run('Type "Ana"', view(fields), view(fields.map(c => (c.name === 'Name' ? { ...c, value: 'Ana' } : c))))).action.control.name, 'Add');
  const two = await run('Type "Ana"', view(fields), view(fields.map(c => (c.name === 'Name' ? { ...c, value: 'Ana', saves: [1, 2] } : c))));
  assert.equal(two.shown.length, 1);
  // a tick after the text does not hide that the text is still to be added
  const page = on => view([control('textbox', 'New task', { value: on ? 'Milk' : '' }), control('button', 'Add task'), control('checkbox', 'Call the bank', { checked: on })]);
  let step = 0;
  const both = new Planner('Note "Milk" and tick the bank', { approve: () => true, ask: async (s, q) => model(() => ['type', 'click checkbox', 'nothing more'][step])(s, q) });
  let offered;
  both.choose = async options => { offered = options.map(o => o.d); return 0; };
  await both.next(page(false)); step++; await both.next(page(false)); step++;
  both.parts = [both.goal];
  await both.next(page(true)); // no form says that Add belongs to the field, so the person is asked
  assert.ok(offered.includes('click button "Add task"'), offered);
  const saying = new Planner('Добавь задачу "Milk"', { ask: async (s, q) => model(() => (saying.history.length ? 'nothing more' : 'type'))(s, q), approve: () => true });
  await saying.next(page(false));
  assert.equal((await saying.next(page(true))).control.name, 'Add task'); // the goal says add
  // another page: nothing to save there
  const left = await run('Type "Ana"', view(fields), view([control('button', 'Add to cart')], { url: 'https://a.test/product' }));
  assert.equal(left.action.kind, 'done');
});

test('a password stays out of the history and of what the person sees, a check for robots ends the run', async () => {
  const planner = new Planner('Type "hunter2" into the password field', { ask: model(() => 'type'), approve: () => true });
  const action = await planner.next(view([control('textbox', 'Password', { password: true }), control('button', 'Sign in')]));
  assert.equal(action.text, 'hunter2');
  assert.ok(![action.did, said(action), JSON.stringify(action.top), optionFor(action, textFor('')).label].some(x => x.includes('hunter2')));
  assert.equal((await planner.next(view([control('checkbox', "I'm not a robot", { checked: false })]))).kind, 'stop');
  assert.equal((await new Planner('Go on', { ask: model(() => 'link'), approve: () => true }).next(view([control('link', 'Prove you are human, says a startup')]))).kind, 'click');
});

test('a run ends without another question when the last part is certainly done, but not on an unsaved form', async () => {
  for (const [part, page, kind] of [['open B', [control('link', 'C')], 'done'], ['tick B', [control('checkbox', 'B', { checked: false }), control('button', 'Save')], 'click']]) {
    let asked = 0;
    const answer = model(() => (asked === 1 ? 'click link "A"' : asked === 2 ? '"B"' : 'nothing more'), p => (p === 'Open A' ? asked > 0 : asked > 1));
    const planner = new Planner(`Open A and ${part}`, { approve: () => true, ask: async (s, q) => { if (q.next) asked++; return answer(s, q); } });
    await planner.next(view([control('link', 'A'), control('link', 'B')]));
    await planner.next(view(part === 'open B' ? [control('link', 'B')] : page));
    const last = await planner.next(view(page));
    assert.equal(last.kind, kind, part);
    assert.equal(asked, kind === 'done' ? 2 : 3, part);
  }
});

test('a dialog with a field gets its text before anything is sent', async () => {
  const asked = [], fields = value => view([control('textbox', 'Message', { value }), control('button', 'Send'), control('button', 'Cancel')], { dialog: true });
  let step = 0;
  const planner = new Planner('Type "hello" and send', { ask: async (s, q) => model(() => ['type', 'Send'][step])(s, q), approve: async name => { asked.push(name); return true; } });
  assert.equal((await planner.next(fields(''))).kind, 'type');
  assert.deepEqual(asked, []);
  step++;
  assert.equal((await planner.next(fields('hello'))).control.name, 'Send');
  assert.deepEqual(asked, ['Send']);
});

test('a text that nothing has sent is not the end: the person decides on Enter', async () => {
  for (const [answer, kind] of [[true, 'enter'], [false, 'done']]) {
    let step = 0;
    const kinds = [], page = value => view([control('button', 'Menu'), control('textbox', 'What needs to be done?', { line: true, value, saves: [0] })], { buttons: true });
    const planner = new Planner('Type "Milk"', { ask: async (s, q) => model(() => ['type', 'nothing more'][step])(s, q), approve: async (name, text, k) => { kinds.push(k); return answer; } });
    assert.equal((await planner.next(page(''))).enter, false);
    step++;
    assert.equal((await planner.next(page('Milk'))).kind, kind);
    assert.deepEqual(kinds, ['enter']);
    assert.equal((await planner.next(page(''))).kind, 'done');
  }
});

test('a dialog in between does not make the planner forget what is unsaved', async () => {
  let step = 0;
  const form = value => view([control('textbox', 'Name', { value, form: true, saves: [1] }), control('button', 'Save')]);
  const planner = new Planner('Type "Ana"', { ask: async (s, q) => model(() => ['type', 'Later', 'nothing more'][step])(s, q), approve: () => true });
  await planner.next(form('')); step++;
  await planner.next(view([control('button', 'Later'), control('link', 'News')], { dialog: true })); step++;
  assert.equal((await planner.next(form('Ana'))).control.name, 'Save');
  assert.equal((await planner.next(view([...form('Ana').controls, control('link', 'Saved')]))).kind, 'done');
});

test('a place in a list that has no action left does not leave the planner without a choice', async () => {
  const planner = new Planner('Open the third message and archive it', { ask: model(() => 'nothing more'), approve: () => true, choose: async () => 'stop' });
  const list = ['A', 'B', 'C', 'D'].map((x, i) => control('link', x, { position: [i + 1, 4] }));
  planner.refused.add('click link "C", item 3 of 4');
  assert.equal((await planner.next(view(list))).kind, 'stop');
});

test('one action does one part of the goal unless the model is quite sure', async () => {
  for (const [p, wanted] of [[0.7, '(done); 2) open B (do this now)'], [0.9, '(done); 2) open B (done)']]) {
    let said;
    const planner = new Planner('Find A, open B, open C', { approve: () => true, ask: async (s, q) => {
      if (q.next) { said = q.next.instructions; return model(() => 'link')(s, q); }
      return { ms: 1, answers: Object.fromEntries(Object.keys(q).map(k => [k, { noul: [0.9, p, 0][k] }])) };
    } });
    await planner.next(view([control('link', 'A')]));
    await planner.next(view([control('link', 'B')]));
    assert.ok(said.includes(wanted), said);
  }
});

test('Enter follows a text in a search field and in the only field of a page without a button', async () => {
  const field = (name, more) => control('textbox', name, { line: true, ...more });
  for (const [controls, enter, page] of [[[field('Search')], true], [[field('What needs to be done?'), control('link', 'About')], true], [[field('Title'), control('button', 'Save')], false], [[field('Title'), field('Date')], false], [[field('Message')], false], [[field('Note', { line: false })], false],
    [[field('Search books', { sends: 'Go!' })], true], [[field('Поисковый запрос', { sends: 'Найти' })], true], [[field('Query', { search: true, sends: 'Submit' })], true],
    // Enter would press a button that the person has to allow, or one that is only disabled now
    [[field('Amount', { sends: 'Donate' })], false], [[field('Amount'), control('button', 'Donate')], false], [[field('Name of the repository')], false, { buttons: true }], [[field('Name of the repository')], false, { dialog: true }],
    [[field('How did you find us?', { sends: 'Submit' })], false], [[field('Research topic', { sends: 'Submit' })], false], [[field('Search', { search: true, sends: 'Delete' })], false]]) {
    const action = await new Planner('Type "Milk"', { ask: model(() => 'type'), approve: () => true }).next(view(controls, page));
    assert.equal(!!action.enter, enter, controls[0].name);
  }
});

test('the person sees the question in the language of the goal', () => {
  const say = textFor('Найди "Ada Lovelace"');
  assert.equal(optionFor({ kind: 'type', text: 'Ada Lovelace', control: control('textbox', 'Поиск') }, say).label, 'Ввести “Ada Lovelace” в “Поиск”');
  assert.equal(optionFor({ kind: 'type', text: 'tea', enter: true, control: control('textbox', 'Search') }, textFor('')).label, 'Type “tea” into “Search” and press Enter');
  assert.equal(textFor('Search for "Байкал"').stop, 'Stop');
});

// A page with a search field and a result; every press lands unless `miss` says otherwise.
function world({ miss = () => false } = {}) {
  const w = { lines: [], events: [], typed: '', open: false, focus: false, pressed: null };
  w.view = () => (w.open ? view([control('link', 'Back')], { url: 'https://a.test/result' })
    : view([control('textbox', 'Search', { value: w.typed }), ...(w.found ? [control('link', 'Result')] : [])]));
  w.deps = {
    page: async (op, ...args) => {
      if (op === 'observe') return w.view();
      if (op === 'locate') return { box: [100, 100, 50, 20], view: [800, 600] };
      if (op === 'holds') return w.typed.includes(args[1]);
      return null;
    },
    perform: async line => {
      w.lines.push(line);
      if (/^Click/.test(line)) {
        if (miss(line)) { w.pressed = { i: -1, x: 5, y: 5 }; return { reason: 'clicked', press: [5, 5] }; }
        w.pressed = { i: /Result/.test(line) ? 1 : 0, x: 110, y: 110 };
        if (/Result/.test(line)) w.open = true;
        return { reason: 'clicked', press: [110, 110] };
      }
      if (/^Type/.test(line)) w.typed = /"(.*)"/.exec(line)[1];
      if (line === 'Press Enter') w.found = true;
      return { reason: 'typed', press: null };
    },
    pressed: () => { const p = w.pressed; w.pressed = null; return p; },
    settle: async () => {}, emit: (type, data) => w.events.push({ type, ...data }), person: async () => 'stop',
    ask: model(() => (w.open ? 'nothing more' : w.found ? 'Result' : 'type'), part => (/Search/.test(part) ? w.found : w.open)),
  };
  return w;
}

test('a goal runs to its end, one line after another', async () => {
  const w = world();
  assert.deepEqual(await runGoal({ goal: 'Search for "tea" and open the result', signal: new AbortController().signal, ...w.deps }), { done: true, reason: 'goal reached' });
  assert.deepEqual(w.lines, ['Click the "Search" field', 'Type "tea"', 'Press Enter', 'Click the "Result" link']);
  assert.deepEqual(w.events.filter(e => e.type === 'action').map(e => e.state), ['now', 'done', 'now', 'done']);
});

test('a missed click is offered once more, and nothing is typed after it', async () => {
  let misses = 1;
  const w = world({ miss: () => misses-- > 0 });
  const end = await runGoal({ goal: 'Search for "tea" and open the result', signal: new AbortController().signal, ...w.deps });
  assert.ok(end.done);
  assert.deepEqual(w.lines.slice(0, 3), ['Click the "Search" field', 'Click the "Search" field', 'Type "tea"']);
  assert.equal(w.events.find(e => e.note)?.note, 'the click missed');
});

test('a press on another control is a miss', async () => {
  const w = world(), { pressed } = w.deps;
  let first = true;
  w.deps.pressed = () => { const p = pressed(); if (p && first) { first = false; return { ...p, i: 7 }; } return p; };
  assert.ok((await runGoal({ goal: 'Search for "tea" and open the result', signal: new AbortController().signal, ...w.deps })).done);
  assert.equal(w.events.find(e => e.note)?.note, 'the click missed');
});

test('a stored goal keeps no password', async () => {
  globalThis.chrome ??= { storage: {} };
  const { hideSecrets } = await import('../extension/data.js');
  assert.equal(hideSecrets('Sign in as "ana" with the password “hunter2”'), 'Sign in as "•••" with the password “•••”');
  assert.equal(hideSecrets('Введи hunter2 в поле пароля'), 'Введи •••');
  assert.equal(hideSecrets('Введи пароль hunter2 и войди'), 'Введи ••• и войди');
  assert.equal(hideSecrets('Sign in with the password hunter2'), 'Sign in with the password •••');
  for (const goal of ['Search for "password manager" and open the first result', 'Pin "Work" to the top', 'Open the password settings']) assert.equal(hideSecrets(goal), goal);
});

test('a stop ends the run before the next line', async () => {
  const w = world(), stop = new AbortController(), { perform } = w.deps;
  w.deps.perform = async line => { const made = await perform(line); if (/^Type/.test(line)) stop.abort(); return made; };
  await assert.rejects(runGoal({ goal: 'Search for "tea" and open the result', signal: stop.signal, ...w.deps }), { name: 'AbortError' });
  assert.equal(w.lines.at(-1), 'Type "tea"');
});

test('a page that leaves during a click counts as a click there', async () => {
  const w = world(), { page, perform } = w.deps;
  let gone = false;
  w.deps.perform = async line => { const made = await perform(line); if (/Result/.test(line)) { w.pressed = null; gone = true; } return made; };
  w.deps.page = async (...a) => { if (gone) { gone = false; throw new Error('Frame with ID 0 was removed.'); } return page(...a); };
  assert.ok((await runGoal({ goal: 'Search for "tea" and open the result', signal: new AbortController().signal, ...w.deps })).done);
});

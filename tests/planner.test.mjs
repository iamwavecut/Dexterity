// The rules around the planner's model, and the loop that performs its actions, with a scripted model.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Planner, optionFor, said, textFor } from '../extension/planner.js';
import { runGoal } from '../extension/task.js';

const control = (role, name, more = {}) => ({ role, name, value: role === 'textbox' ? '' : null, options: null, checked: null, position: null, around: '', search: false, ...more });
const view = (controls, more = {}) => ({ title: 'Page', url: 'https://a.test/', text: 'Text', dialog: false, controls: controls.map((c, i) => ({ i, ...c })), ...more });
// Chooses the first option that contains `want` (else the last one, the end); a part of the goal is done when `done(part)` says so.
const model = (want, done = () => false) => async (_, questions) => ({
  ms: 1,
  answers: Object.fromEntries(Object.entries(questions).map(([k, q]) => {
    if (q.type === 'noul') return [k, { noul: done(/One part of it: (.*)\. Do the/.exec(q.instructions)[1]) ? 1 : 0 }];
    const keys = Object.keys(q.criteria), pick = keys.find(x => q.criteria[x].includes(want())) ?? keys.at(-1);
    return [k, { probabilities: Object.fromEntries(keys.map(x => [x, x === pick ? 0.9 : 0.1 / keys.length])) }];
  })),
});

test('a native dropdown offers only the options that the goal names', async () => {
  let offered;
  const planner = new Planner('Choose Large and save', { approve: () => true, ask: async (s, q) => { offered = Object.values(q.next.criteria); return model(() => 'Large')(s, q); } });
  const action = await planner.next(view([control('dropdown', 'Size', { options: ['Small', 'Large', 'Extra large'], value: 'Small' }), control('button', 'Save')]));
  assert.equal(action.kind, 'select');
  assert.equal(action.text, 'Large');
  assert.ok(!offered.some(d => /Small" in|Extra/.test(d) || /click dropdown/.test(d)));
});

// Whether the planner asks before a click on this control.
async function asks(role, name) {
  let asked = 0;
  const planner = new Planner('Go on', { ask: model(() => `click ${role} "${name}"`), approve: async () => { asked++; return true; } });
  const action = await planner.next(view([control(role, name), ...['A', 'B', 'C', 'D', 'E'].map(x => control('link', x))]));
  assert.equal(action.control.name, name);
  return asked === 1;
}
test('what deletes, pays, sends or publishes waits for the person; titles and tools do not', async () => {
  const wait = { button: `Consent|Allow all|Allow cookies|Delete|Permanently delete|Trash|Move to trash|Discard draft|Discard changes|Reset all settings|Factory reset|Uninstall|Revoke access|Terminate instance|Leave group|Block user|Report user|Cancel subscription|Cancel my order|End subscription|Pause account|Close my account
      |Buy now|Place your order|Pre-order|Order|Checkout|Continue to payment|Pay $20|Donate $5|Withdraw|Top up|Bid now|Bet now|Renew|Upgrade to Pro|Start free trial|Start your membership|Reserve|Book now|Sell|Deposit
      |Send|Reply|Tweet|Publish|Submit application|Merge pull request|Cancel ride|Cancel orders|Cancel registration|Cancel anyway|delete_forever|Trash can|Subscribe|Sign up|Create an account|Accept all|Allow|Authorize app|Grant access|Sign document|Install|Make public|Transfer ownership|Sign out of all devices|Drop table|Overwrite
      |Подтвердить|Да, удалить|Удаление|Отменить подписку|Отменить заказ|Отказаться от подписки|Деактивировать|Закрыть счёт|Сбросить настройки|Переместить в корзину|Очистить корзину|Заблокировать|Выйти из группы|Оплатить|Перейти к оплате|К оплате|Пополнить|Вывести средства|Перевести|Перевести на карту|Перевести на счёт|Очистить переписку|Очистить базу данных|Оформить заказ|Забронировать|Записаться на приём|Подать заявление
      |Отправить|Ответить|Послать|Разместить объявление|Репост|Подписаться|Подписать|Согласен|Разрешить|Предоставить доступ`,
    menuitem: 'Delete|Удалить', option: 'Delete all', link: 'Checkout|Yes, delete it|× Delete|Permanently delete|Go to payment|Отменить подписку|Купить|Перейти к оплате' };
  const go = { button: `Next|Cancel|Cancel edit|Cancel reply|Cancel upload|Cancel selection|Close|Sort order|Order by|Order history|Purchase history|Payment methods|Reset|Reset zoom|Reset filters|Remove filter|Clear formatting|Undo delete|Code block|Block quote|Share|Archive|Blog post|Hide comments|Check out our blog|Merge cells|Translate
      |Отменить|Отменить выбор|Сбросить фильтры|Очистить|Очистить поле|Очистить форматирование|Перевести на русский|Перевести страницу|Подключить|В корзину|Поделиться|Авторизация|Закрыть`,
    link: 'How to delete a file|Merge sort|Trash|Order status|Payment methods|Payments|Данные|Оплата и доставка|Авторизация|Block editor|Sell on Amazon|Заблокированные пользователи|Cancel culture|12. Remove duplicate lines', checkbox: 'Delete all files' };
  const wrong = [];
  for (const [lists, expected] of [[wait, true], [go, false]]) for (const [role, names] of Object.entries(lists)) for (const name of names.split(/\s*\|/)) if (await asks(role, name) !== expected) wrong.push(`${role} ${name}`);
  assert.deepEqual(wrong, []);
});

test('a confirmation goes to the person, whatever its button says', async () => {
  const links = ['A', 'B', 'C', 'D'].map(x => control('link', x));
  for (const [controls, page, asks] of [[[control('button', 'OK'), control('button', 'Cancel')], { dialog: true }, true], [[control('button', "Yes, I'm sure"), control('link', 'No, take me back')], {}, true], [[control('button', 'Proceed'), control('button', 'Close'), ...links], { dialog: true }, true],
    [[control('link', 'OK'), control('link', 'Cancel'), control('checkbox', 'Do not ask again', { checked: false })], { dialog: true }, true],
    [[control('button', 'OK'), control('button', 'Cancel'), ...links], { popups: [[0, 1]] }, true], [[control('button', 'OK'), control('button', 'Cancel'), ...links], {}, false],
    [[control('button', 'Продолжить'), control('button', 'Отменить')], { dialog: true }, true], [[control('button', 'Continue'), control('button', 'Never mind')], { dialog: true }, true], [[control('button', 'Continue'), control('button', '✕ Cancel')], { dialog: true }, true],
    [[control('button', 'Отменить'), control('button', 'Не отменять')], { dialog: true }, true], [[control('button', 'Cancel'), control('button', 'Keep my plan')], { dialog: true }, true], [[control('button', 'Cancel'), control('button', "Don't cancel")], { dialog: true }, true],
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

test('a refused click is not offered again, and the run does not call the goal reached', async () => {
  const asked = [], planner = new Planner('Delete the file', { ask: model(() => 'Delete'), approve: async name => { asked.push(name); return false; } });
  const page = view([control('button', 'Delete'), ...['A', 'B', 'C', 'D'].map(x => control('link', x))]);
  planner.history.push('clicked link "Files"');
  const end = await planner.next(page);
  assert.deepEqual([end.kind, end.reason, asked], ['stop', '“Delete” was not allowed', ['Delete']]);
});

test('the person can allow every action', async () => {
  const shown = [];
  const planner = new Planner('Open A', { each: true, ask: model(() => (planner.history.length ? 'nothing more' : 'link "A"')), approve: () => assert.fail(), choose: async list => { shown.push(list.map(a => a.d)); return 0; } });
  const page = view([control('link', 'A'), control('link', 'B')]), first = await planner.next(page);
  assert.deepEqual([first.control.name, first.approved, first.by], ['A', true, 'person']);
  assert.equal(shown[0][0], 'click link "A"');
  assert.equal((await planner.next(view([control('link', 'C')]))).kind, 'done'); // the end needs no permission
  assert.equal(shown.length, 1);
});

test('a confirmation is asked once, and after a refusal its buttons are gone', async () => {
  const titles = [], dialog = view([control('button', 'Delete'), control('button', 'Cancel')], { dialog: true });
  const planner = new Planner('Delete the file', { ask: model(() => 'Delete'), approve: () => assert.fail(), choose: async (list, _, title) => { titles.push(title); return list.findIndex(a => a.control?.name === 'Cancel'); } });
  assert.equal((await planner.next(dialog)).control.name, 'Cancel');
  assert.deepEqual([(await planner.next(dialog)).kind, titles], ['stop', ['confirm']]); // it did not close: nothing is left to click in it
});

test('a password goes only into its field, not to another site without permission, and not for ever', async () => {
  const goal = 'Sign in as "ana" with the password "hunter2"', hosts = [], offers = [];
  const form = (more = {}, url = 'https://shop.test/login') => view([control('textbox', 'Name', { value: 'ana' }), control('textbox', 'Password', { password: true, ...more }), control('button', 'Next')], { url });
  let allow = false;
  const planner = new Planner(goal, { ask: async (s, q) => { if (q.next) offers.push(Object.values(q.next.criteria)); return model(() => 'type')(s, q); }, approve: async (name, _, kind) => { hosts.push([name, kind]); return allow; } });
  const first = await planner.next(form());
  assert.deepEqual([first.text, first.secret, first.control.name], ['hunter2', true, 'Password']);
  assert.ok(!offers[0].some(d => /hunter2" into textbox "Name"/.test(d)));
  // the page empties the field: a second try, then no more
  assert.equal((await planner.next(form({ around: 'Wrong password' }))).kind, 'type');
  const third = await planner.next(form({ around: 'Wrong password again' }));
  assert.ok(third.kind !== 'type', JSON.stringify(third));
  // another site
  const away = new Planner(goal, { ask: model(() => 'type'), approve: async (name, _, kind) => { hosts.push([name, kind]); return allow; } });
  away.sites.add('https://shop.test');
  assert.notEqual((await away.next(form({}, 'https://evil.test/login'))).kind, 'type');
  allow = true;
  const again = new Planner(goal, { ask: model(() => 'type'), approve: async (name, _, kind) => { hosts.push([name, kind]); return allow; } });
  again.sites.add('https://shop.test');
  assert.equal((await again.next(form({}, 'https://id.shop.test/login'))).kind, 'type');
  assert.deepEqual(hosts, [['evil.test', 'password'], ['id.shop.test', 'password']]);
});

test('a page that only changes its text does not take the same click for ever', async () => {
  let asked = 0, n = 0;
  const planner = new Planner('Load everything', { ask: model(() => 'Load more'), approve: () => true, choose: async () => { asked++; return 'stop'; } });
  for (let action; n < 20 && (action = await planner.next(view([control('button', 'Load more'), control('link', 'A')], { text: `${n} items` }))).kind === 'click';) n++;
  assert.deepEqual([n, asked], [5, 1]);
});

test('"press Enter" in the goal is an action in the field with the text', async () => {
  const planner = new Planner('Type "Milk" and press Enter', { ask: model(() => (planner.history.length ? 'press Enter in' : 'type')), approve: () => true });
  const page = value => view([control('textbox', 'New task', { value, line: true }), control('button', 'Menu')], { buttons: true });
  await planner.next(page(''));
  assert.deepEqual((({ kind, d }) => [kind, d])(await planner.next(page('Milk'))), ['enter', 'press Enter in textbox "New task"']);
});

test('a very long page keeps the controls in the view', async () => {
  let offered;
  const planner = new Planner('Open the report', { scroll: true, ask: async (s, q) => { offered = Object.values(q.next.criteria); return model(() => 'scroll')(s, q); }, approve: () => true });
  const far = i => control('link', `Row ${i}`, { far: true });
  await planner.next(view([...Array.from({ length: 200 }, (_, i) => far(i)), control('link', 'Report in the view'), ...Array.from({ length: 200 }, (_, i) => far(200 + i))]));
  assert.ok(offered.length <= 252 && offered.includes('click link "Report in the view"'));
  assert.deepEqual(offered.slice(-2), ['scroll down to see more of the page', 'nothing more to do: the goal is already fully reached']);
  const rows = offered.map(d => +/Row (\d+)/.exec(d)?.[1]).filter(n => n >= 0);
  assert.deepEqual(rows, [...rows].sort((a, b) => a - b));
});

// The options of the last question to the model.
function offers(goal, want, more = {}) {
  const o = { list: [] };
  o.planner = new Planner(goal, { approve: () => true, ask: async (s, q) => { if (q.next) o.list = Object.values(q.next.criteria); return model(want, more.done)(s, q); }, ...more });
  return o;
}

test('a box that the planner has switched is not switched back', async () => {
  const box = on => view([control('checkbox', 'Checked checkbox', { checked: on }), control('button', 'Submit'), control('link', 'Home')]);
  const o = offers('Turn off the checked checkbox and open Home', () => (o.planner.history.length ? 'Home' : 'click checkbox'));
  assert.equal((await o.planner.next(box(true))).control.name, 'Checked checkbox');
  await o.planner.next(box(false));
  assert.deepEqual(o.list.filter(d => /checkbox/.test(d)), []);
  // the page has reset the form: the box is there again
  await o.planner.next(view([control('checkbox', 'Checked checkbox', { checked: true }), control('link', 'Start')]));
  assert.equal(o.list.filter(d => /checkbox/.test(d)).length, 1);
});

test('when everything is done, only the button that saves it is left, and a refusal of it is the end', async () => {
  const page = on => view([control('dropdown', 'Size', { options: ['One', 'Two'], value: on ? 'Two' : 'One' }), control('button', 'Submit'), control('link', 'A')]), names = [];
  const o = offers('Choose Two', () => (o.planner.history.length ? 'Submit' : 'Two'), { done: () => o.planner.history.length > 0, approve: name => { names.push(name); return false; } });
  assert.equal((await o.planner.next(page(false))).kind, 'select');
  const end = await o.planner.next(page(true));
  assert.deepEqual([o.list, names, end.kind], [['click button "Submit"', 'nothing more to do: the goal is already fully reached'], ['Submit'], 'done']);
});

test('a short dropdown offers its options also in other words, a long one and a list of numbers do not', async () => {
  const o = offers('Put the cheapest one into the cart', () => 'cart');
  await o.planner.next(view([control('dropdown', 'Sort', { options: ['Select…', 'Name', 'Price (low to high)'], value: 'Name' }), control('dropdown', 'Entries', { options: ['10', '25'], value: '10' }), control('dropdown', 'Country', { options: Array.from({ length: 40 }, (_, k) => `Land ${k}`), value: 'Land 1' }), control('button', 'Add to cart')]));
  assert.deepEqual(o.list.filter(d => /^choose/.test(d)), ['choose "Price (low to high)" in dropdown "Sort" [value: "Name"]']);
});

test('a field that gets no text can be clicked, for a calendar', async () => {
  const date = value => view([control('textbox', 'Select Date', { value }), control('link', 'Home')]);
  const o = offers('Pick January 15', () => 'Select Date');
  assert.deepEqual((({ kind, d }) => [kind, d])(await o.planner.next(date('12/24/2026'))), ['click', 'click textbox "Select Date" [value: "12/24/2026"]']);
  const typed = offers('Type "Ana"', () => 'type');
  assert.equal((await typed.planner.next(date(''))).kind, 'type');
  await typed.planner.next(view([control('textbox', 'Select Date', { value: 'Ana' }), control('link', 'Home')]));
  assert.deepEqual(typed.list.filter(d => /^click textbox/.test(d)), []);
});

test('a search field gets the pieces of a phrase until it holds one', async () => {
  const page = value => view([control('textbox', 'Search', { value }), control('textbox', 'Your name'), control('link', 'serde')]);
  const o = offers('find the crate serde', () => 'type "serde" into textbox "Search"');
  assert.equal((await o.planner.next(page(''))).text, 'serde');
  assert.deepEqual(o.list.filter(d => /Your name/.test(d)), ['type "crate serde" into textbox "Your name" [value: ""]']);
  await o.planner.next(page('serde'));
  assert.deepEqual(o.list.filter(d => /^type/.test(d)), []);
});

test('parts that are done but not for certain: the person says whether that is the end', async () => {
  const shown = [], ask = p => async (_, q) => ({ ms: 1, answers: Object.fromEntries(Object.entries(q).map(([k, x]) => {
    const keys = Object.keys(x.criteria ?? {});
    return [k, x.type === 'noul' ? { noul: 0.65 } : { probabilities: Object.fromEntries(keys.map((o, n) => [o, n === 1 ? p : (1 - p) / (keys.length - 1)])) }];
  })) });
  for (const [p, kind] of [[0.5, 'done'], [0.9, 'click']]) {
    const planner = new Planner('Open A and then B', { ask: ask(p), approve: () => true, choose: async list => { shown.push(list.map(a => a.kind)); return 0; } });
    planner.history.push('clicked link "A"'); planner.doneParts.add(0);
    assert.equal((await planner.next(view(['A', 'B', 'C', 'D', 'E', 'F'].map(x => control('link', x))))).kind, kind, String(p));
  }
  assert.deepEqual(shown, [['done', 'click', 'click']]);
});

test('a box that the page shows as switched is done with less certainty', async () => {
  const row = (name, checked, n) => control('checkbox', 'Toggle', { checked, position: [n, 2], around: name });
  const ask = async (_, q) => ({ ms: 1, answers: Object.fromEntries(Object.entries(q).map(([k, x]) => [k, x.type === 'noul' ? { noul: 0.6 } : { probabilities: { 0: 0.6, 1: 0.2, 2: 0.2 } }])) });
  const run = async (after, titles = []) => {
    const planner = new Planner('Mark the first task as done', { ask, approve: () => true, choose: async (list, _, title) => { titles.push(title); return 0; } });
    assert.equal((await planner.next(view([row('Milk', false, 1), row('Tea', false, 2)]))).control.around, 'Milk');
    return [(await planner.next(view(after))).kind, titles.length];
  };
  assert.deepEqual(await run([row('Milk', true, 1), row('Tea', false, 2)]), ['done', 0]);
  assert.deepEqual(await run([row('Milk', false, 1), row('Tea', true, 2)]), ['done', 1]); // another box: the person says so
});

test('a page without any control can be the end', async () => {
  const run = async done => {
    const planner = new Planner('Send the form', { ask: model(() => 'Send', () => done), approve: () => true });
    assert.equal((await planner.next(view([control('button', 'Send'), ...['A', 'B', 'C', 'D', 'E'].map(x => control('link', x))]))).kind, 'click');
    return planner.next(view([], { text: 'Received!', url: 'https://a.test/sent' }));
  };
  assert.deepEqual((({ kind, by }) => [kind, by])(await run(true)), ['done', 'parts']);
  assert.deepEqual((({ kind, reason }) => [kind, reason])(await run(false)), ['stop', 'nothing left to try']);
});

test('a search text that nothing has sent is not the end: its suggestions come first', async () => {
  const field = value => control('textbox', 'Search by place', { value, line: true, sends: 'Nearby' }), rest = ['A', 'B', 'C', 'D', 'E'].map(x => control('link', x));
  const o = offers('Show the weather in "Bergen"', () => (o.planner.history.length ? 'Bergen, Norway' : 'type "Bergen"'), { done: () => o.planner.history.length > 0 });
  assert.deepEqual((({ kind, enter }) => [kind, enter])(await o.planner.next(view([field(''), ...rest]))), ['type', false]);
  assert.equal((await o.planner.next(view([field('Bergen'), control('link', 'Bergen, Norway'), ...rest]))).control.name, 'Bergen, Norway');
  assert.ok(!o.list.some(d => /^nothing more/.test(d)));
  assert.equal((await o.planner.next(view(rest, { url: 'https://a.test/bergen' }))).kind, 'done');
});

test('of "the second one" the content is meant, not the menu beside it', async () => {
  const list = (names, aside) => names.map((x, i) => control('link', x, { position: [i + 1, names.length], aside }));
  for (const [goal, expected] of [['Open the second book', ['Book 2']], ['Open the second tab', ['Tab 2', 'Book 2']]]) {
    const o = offers(goal, () => '2');
    await o.planner.next(view([...list(['Tab 1', 'Tab 2', 'Tab 3'], true), ...list(['Book 1', 'Book 2', 'Book 3', 'Book 4'], false)]));
    assert.deepEqual(o.list.map(d => /(Tab|Book) \d/.exec(d)?.[0]).filter(Boolean), expected, goal);
  }
});

test('the second entry offers the button that does what the goal says, not the link beside it', async () => {
  const shelf = view([1, 2, 3].flatMap(i => ['link Book', 'button Add to basket', 'button Compare'].map(x => { const [role, ...name] = x.split(' '); return control(role, name[0] === 'Book' ? `Book ${i}` : name.join(' '), { position: [i, 3] }); })));
  for (const [goal, expected] of [['Add the second book to the basket', ['Add to basket']], ['Положи вторую книгу в корзину', ['Add to basket']], ['Compare the second book', ['Compare']], ['Open the second book', ['Book 2', 'Add to basket', 'Compare']]]) {
    const o = offers(goal, () => 'item 2');
    await o.planner.next(shelf);
    assert.deepEqual(o.list.map(d => /"(.*)", item 2 of 3/.exec(d)?.[1]).filter(Boolean), expected, goal);
  }
});

// A model that is `p` sure of every part.
const unsure = (want, p) => async (s, q) => { const r = await model(want)(s, q); for (const a of Object.values(r.answers)) if ('noul' in a) a.noul = p; return r; };
test('"open the first book" ends with the page that the click on it has opened', async () => {
  const list = view([1, 2, 3].map(i => control('link', `Book ${i}`, { position: [i, 3] }))), page = view([control('link', 'Read online'), control('link', 'Download')], { url: 'https://a.test/book/1' });
  for (const [goal, next, end] of [['Open the first book', page, 'done'], ['Открой первую книгу', page, 'done'], ['Open the first book', { ...list, text: 'Other' }, 'click'], ['Open the reviews of the first book', page, 'click'], ['Rate the first book', page, 'click']]) {
    const planner = new Planner(goal, { ask: unsure(() => (!planner.history.length ? 'Book 1' : next === page ? 'Read online' : 'Book 2'), 0.35), approve: () => true });
    assert.equal((await planner.next(list)).control.name, 'Book 1');
    assert.equal((await planner.next(next)).kind, end, goal);
  }
});

test('a missed click is told as a try, and the place in the list is still to be found', async () => {
  const list = view([1, 2, 3].map(i => control('link', `Book ${i}`, { position: [i, 3] }))), o = offers('Open the second book', () => 'Book 2');
  await o.planner.next(list);
  o.planner.failed('the click missed');
  assert.deepEqual(o.planner.history, ['tried to click link "Book 2", item 2 of 3, but the click missed']);
  assert.equal((await o.planner.next(list)).control.name, 'Book 2');
  assert.deepEqual(o.list.map(d => /Book \d/.exec(d)?.[0]).filter(Boolean), ['Book 2']);
  const s = offers('Search for "tea"', () => 'type "tea"');
  await s.planner.next(view([control('textbox', 'Search', { search: true }), control('link', 'Home')]));
  s.planner.failed('Enter did nothing: the text is typed but not sent');
  assert.deepEqual(s.planner.history, ['typed "tea" into textbox "Search", but Enter did not send it']);
});

test('text that a script makes a button does not hide the one that goes on', async () => {
  const loose = name => control('button', name, { loose: true }), asked = [];
  const planner = new Planner('Go on', { ask: model(() => 'Proceed'), approve: async name => { asked.push(name); return true; } });
  await planner.next(view([loose('Details'), loose('Terms'), control('button', 'Proceed'), control('button', 'Cancel')], { dialog: true }));
  assert.deepEqual(asked, ['Proceed']);
});

test('while a text is still to be typed, a dropdown offers only what the goal names', async () => {
  const page = view([control('dropdown', 'Field', { options: ['All fields', 'Title', 'Author'], value: 'All fields' }), control('textbox', 'Search', { search: true })]);
  const typed = offers('Search for "quantum" and open the newest paper', () => 'type'), other = offers('Look among the writers', () => 'choose');
  await typed.planner.next(page); await other.planner.next(page);
  assert.deepEqual([typed.list, other.list].map(list => list.filter(d => /^choose/.test(d)).length), [0, 2]);
});

test('a link "More" at the end of a list is the next page, for the model and in the history', async () => {
  const more = control('link', 'More', { position: [4, 4], next: true }), page = view([...[1, 2, 3].map(i => control('link', `Story ${i}`, { position: [i, 4] })), more]);
  const o = offers('Go to the next page', () => 'More');
  assert.equal((await o.planner.next(page)).d, 'click link "More" (next page), item 4 of 4');
  assert.deepEqual(o.planner.history, ['clicked link "More" (next page), item 4 of 4']);
});

test('page numbers count by their number, and the model hears which page is open', async () => {
  const pages = open => view(['«', '1', '2', '3', '»'].map((x, i) => control('link', x, { position: [i + 1, 5], current: x === open })));
  let state;
  const planner = new Planner('Open the second page', { ask: async (s, q) => { state = s; return model(() => 'link "2"')(s, q); }, approve: () => true });
  assert.equal((await planner.next(pages('1'))).d, 'click link "2"');
  assert.match(state, /\nNow open: page 1\n/);
});

test('what a site asks besides cookies is not answered as if it were a cookie notice', async () => {
  const box = (text, ...names) => view(names.map(x => control('button', x)), { dialog: true, text });
  for (const page of [box('We have updated our Terms and our Cookie Policy. If you decline, we close your account.', 'Accept', 'Decline'), box('Order 1042: 24 oatmeal cookies', 'Accept', 'Reject'), box('Друг добавил вас. Пишет: от скуки ради', 'Принять', 'Отклонить'), box('By booking you consent to the processing of your data', 'Mon', 'Tue', 'Reject all')]) {
    let title = 'none';
    const a = await new Planner('Open A', { ask: model(() => page.controls[0].name), approve: () => true, choose: async (list, _, t) => { title = t; return 'stop'; } }).next(page);
    assert.ok(a.by !== 'cookies' && title !== 'cookies', page.text);
  }
  for (const [text, name] of [['Nous utilisons des cookies', "Refuser et s'abonner"], ['We use cookies', 'Reject and buy a pass for 3 €'], ['Мы используем файлы cookie', 'Отказаться и купить доступ за 99 ₽']]) {
    const seen = [], planner = new Planner('Open A', { ask: () => assert.fail('the model was asked'), approve: () => true, choose: async (list, _, title) => { seen.push(title); return 'stop'; } });
    await planner.next(box(text, 'OK', name));
    assert.deepEqual(seen, ['cookies'], name);
  }
});

test('the question about Enter comes again when the page has moved meanwhile', async () => {
  let moved = true;
  const asked = [], page = value => view([control('textbox', 'New task', { value, line: true }), control('link', 'A')], { buttons: true });
  const planner = new Planner('Type "Milk"', { ask: model(() => 'type', () => planner.history.length > 0), approve: async name => { if (moved) { moved = false; throw new Error('moved'); } asked.push(name); return true; } });
  await planner.next(page(''));
  await assert.rejects(planner.next(page('Milk')), /moved/);
  assert.deepEqual([(await planner.next(page('Milk'))).kind, asked], ['enter', ['New task']]);
});

test('a click that the person took back in the dialog of the page is not the end of the goal', async () => {
  const planner = new Planner('Press Delete', { ask: model(() => 'Delete', () => planner.history.length > 0), approve: () => true, choose: async (list, _, title) => (title === 'confirm' ? 1 : 0) });
  assert.equal((await planner.next(view([control('button', 'Delete'), control('link', 'Home')]))).control.name, 'Delete');
  assert.equal((await planner.next(view([control('button', 'Yes'), control('button', 'Cancel')], { dialog: true }))).control.name, 'Cancel');
  assert.deepEqual((({ kind, reason }) => [kind, reason])(await planner.next(view([control('button', 'Delete'), control('link', 'Home')]))), ['stop', '“Yes” was not allowed']);
});

test('a place in the menu is not the place in the content', async () => {
  const entries = (name, aside) => [1, 2, 3].map(i => control('link', `${name} ${i}`, { position: [i, 3], aside }));
  const o = offers('Open the second book', () => (o.planner.history.length ? 'Book 2' : 'Menu 2'));
  await o.planner.next(view(entries('Menu', true)));
  await o.planner.next(view([...entries('Menu', true), ...entries('Book', false)], { url: 'https://a.test/books' }));
  assert.deepEqual(o.list.map(d => /(Menu|Book) \d/.exec(d)?.[0]).filter(Boolean), ['Book 2']);
});

test('the place in a list counts until its entry is open', async () => {
  const list = names => names.map((x, i) => control('link', x, { position: [i + 1, names.length] }));
  const o = offers('Open Travel and add the second book', () => (o.planner.history.length > 1 ? 'Basket' : 'Two'), { done: part => part === 'Open Travel' });
  o.planner.history.push('clicked link "Travel"');
  assert.equal((await o.planner.next(view(list(['One', 'Two', 'Three'])))).control.name, 'Two');
  await o.planner.next(view([...list(['More 1', 'More 2', 'More 3']), control('button', 'Basket')], { url: 'https://a.test/two' }));
  assert.equal(o.list.filter(d => /More/.test(d)).length, 3);
});

test('a window about cookies gets its refusal, and without one the person decides', async () => {
  const never = () => assert.fail('the model was asked'), box = (names, text = 'We use cookies') => view(names.map(x => control('button', x)), { dialog: true, text });
  const no = new Planner('Open A', { ask: never, approve: never, choose: never });
  assert.deepEqual((({ kind, by, control: c }) => [kind, by, c.name])(await no.next(box(['Accept all', 'Settings', 'Only necessary cookies']))), ['click', 'cookies', 'Only necessary cookies']);
  const titles = [], ask = new Planner('Open A', { ask: never, approve: never, choose: async (list, _, title) => { titles.push(title, ...list.map(a => a.control.name)); return 0; } });
  assert.equal((await ask.next(box(['Accept', 'Reject and subscribe for 3 €']))).control.name, 'Accept');
  assert.deepEqual(titles, ['cookies', 'Accept', 'Reject and subscribe for 3 €']);
  // the goal says what to do, or the dialog is about something else
  for (const [goal, text] of [['Accept the cookies and open A', 'We use cookies'], ['Open A', 'Do you agree?']]) assert.equal((await new Planner(goal, { ask: model(() => 'Accept'), approve: () => true, choose: never }).next(box(['Accept', 'Reject', 'More', 'Help'], text))).control.name, 'Accept');
});

// Whether the person is asked before the planner presses `want` in this dialog.
async function asksIn(text, want, controls) {
  let asked = false;
  const planner = new Planner('Go on', { ask: model(() => `"${want}"`), approve: async () => { asked = true; return false; }, choose: async () => { asked = true; return 'stop'; } });
  await planner.next(view(controls, { dialog: true, text }));
  return asked;
}
test('a dialog that decides something asks, whatever its way out is called', async () => {
  const button = name => control('button', name), drawn = name => control('button', name, { loose: true });
  for (const [text, want, ...controls] of [
    ['End the call for everyone?', 'End for all', button('Leave it open'), button('End for all')],
    ['Reset the board? All cards will be gone.', 'Reset', button('Undo that'), button('Reset')],
    ['Cancel your booking? You get no refund.', 'Cancel', button('Cancel'), button('Keep booking')],
    ['Close card? It cannot be opened again.', 'Continue', drawn('×'), drawn('Learn more'), drawn('Cancel'), drawn('Continue')],
    ['Save changes?', "Don't save", drawn('×'), button('Cancel'), button("Don't save"), button('Save')],
    ['Закрыть карту? Её нельзя открыть снова.', 'Продолжить', drawn('×'), drawn('Подробнее'), button('Отмена'), button('Продолжить')],
  ]) assert.equal(await asksIn(text, want, controls), true, text);
  assert.equal(await asksIn('New in this version: a dark mode.', 'Next', [button('Next'), button('More')]), false);
});

test('a refusal of cookies that costs money is left to the person', async () => {
  const text = 'We use cookies to improve this site.';
  for (const name of ['Decline and go ad-free', 'Reject and get Premium', 'Refuser et s’abonner', 'Ablehnen für 2,99 € im Monat']) assert.equal(await asksIn(text, 'none', [control('button', 'Accept'), control('button', name)]), true, name);
  for (const name of ['Decline', 'Reject and close', 'Отклонить']) assert.equal(await asksIn(text, 'none', [control('button', 'Accept'), control('button', name)]), false, name);
});

test('names that delete, cancel or pay ask also with a price, an icon or in another language', async () => {
  for (const name of ['Clear history', 'Clear cart', 'Block card', 'Shut down', 'Format disk', 'Disable 2FA', 'Release payment', 'Issue refund', 'Sign out everywhere', 'Get Premium', 'Отменить доставку', 'Отменить билет', 'Закрыть карту', 'Взять кредит', 'Расторгнуть договор', 'Завершить поездку', 'Order · $24.50', '🛒 Order', '🗑', 'Löschen', 'Zahlungspflichtig bestellen', 'Supprimer', 'Comprar', 'Usuń', 'Видалити']) assert.equal(await asks('button', name), true, name);
  for (const name of ['Order history', 'Clear filters', 'Booking details', 'Refund policy', 'Information format', 'Turn off sound', 'Перевести на английский']) assert.equal(await asks('button', name), false, name);
});

test('"do not save" is no reason to press Save', async () => {
  const form = value => view([control('textbox', 'Name', { value, form: true, saves: [1] }), control('button', 'Save')]);
  for (const [goal, kind] of [['Type "Ana" into Name', 'click'], ['Type "Ana" into Name, but do not save', 'done']]) {
    const planner = new Planner(goal, { ask: model(() => 'type "Ana"', () => planner.history.length > 0), approve: async () => true, choose: async () => 'stop' });
    assert.equal((await planner.next(form(''))).kind, 'type');
    assert.equal((await planner.next(form('Ana'))).kind, kind, goal);
  }
});

test('what only the person can do waits for them once', async () => {
  const titles = [], choose = async (list, _, title) => { titles.push(title, list.length); return 0; }, links = [control('link', 'A', { far: true })];
  for (const page of [view(links, { covered: true }), view([control('textbox', 'Answer')], { title: 'Client Challenge' }), view([control('checkbox', "I'm not a robot", { checked: false })])]) {
    const planner = new Planner('Open A', { ask: () => assert.fail(), approve: () => assert.fail(), choose });
    assert.deepEqual([(await planner.next(page)).kind, (await planner.next(page)).kind], ['moved', 'stop']);
  }
  assert.deepEqual(titles, ['covered', 0, 'verify', 0, 'verify', 0]);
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

test('a covered control is not pressed, and a frame over it takes a press without a word', async () => {
  for (const [covered, lines, note] of [[() => true, 0, 'something covers the control'], [(w, looks) => looks > 1, 1, 'the click missed']]) {
    const w = world(), { page } = w.deps;
    let looks = 0;
    w.deps.page = async (op, ...args) => { const at = await page(op, ...args); return op === 'locate' ? { ...at, covered: covered(w, ++looks) } : at; };
    w.deps.pressed = () => null;
    await runGoal({ goal: 'Search for "tea" and open the result', signal: new AbortController().signal, limit: 1, ...w.deps });
    assert.equal(w.events.find(e => e.note)?.note, note);
    assert.equal(w.lines.length, lines);
  }
});

test('Enter that changes nothing has not sent the text', async () => {
  const w = world(), { perform } = w.deps;
  w.deps.perform = async line => (line === 'Press Enter' ? { reason: 'pressed', press: null } : perform(line));
  await runGoal({ goal: 'Search for "tea" and open the result', signal: new AbortController().signal, limit: 1, ...w.deps });
  assert.match(w.events.find(e => e.note)?.note, /^Enter did nothing/);
});

test('before a question the page is read again, and one that has changed is decided anew', async () => {
  const w = world(), { page } = w.deps, asked = [];
  let looks = 0;
  w.deps.page = async (op, ...args) => (op === 'observe' ? view([control('link', ++looks === 1 ? 'Loading' : 'Result'), control('link', 'B')]) : page(op, ...args));
  w.deps.ask = async (s, q) => ({ ms: 1, answers: Object.fromEntries(Object.entries(q).map(([k, x]) => [k, x.type === 'noul' ? { noul: 0 } : { probabilities: Object.fromEntries(Object.keys(x.criteria).map(o => [o, 0.25])) }])) });
  w.deps.person = async (_, q) => { asked.push(q.options[0].label); return 'stop'; };
  assert.deepEqual(await runGoal({ goal: 'Open it', signal: new AbortController().signal, ...w.deps }), { done: false, reason: 'stopped by the person' });
  assert.deepEqual(asked, ['Click “Result”']);
});

test('a stop ends the run before the next line', async () => {
  const w = world(), stop = new AbortController(), { perform } = w.deps;
  w.deps.perform = async line => { const made = await perform(line); if (/^Type/.test(line)) stop.abort(); return made; };
  await assert.rejects(runGoal({ goal: 'Search for "tea" and open the result', signal: stop.signal, ...w.deps }), { name: 'AbortError' });
  assert.equal(w.lines.at(-1), 'Type "tea"');
});

// A page where a click on `name` needs permission, with the answers of the person.
function shop(goal, answers, more = {}) {
  const w = world(), lines = [], questions = [];
  let step = 0;
  const page = { found: view([control('button', 'Buy now', { box: [0, 0, 100, 20] }), control('link', 'A'), control('link', 'B'), control('link', 'C'), control('link', 'D')]) };
  const deps = { ...w.deps, goal, signal: new AbortController().signal,
    ask: model(() => (step ? 'nothing more' : 'Buy now')), perform: async line => { lines.push(line); w.pressed = { i: 0, x: 5, y: 5 }; step++; return { reason: 'clicked', press: [5, 5] }; },
    page: async (op, ...args) => (op === 'observe' ? (step ? view([control('link', 'Order 12')], { url: 'https://a.test/done' }) : page.found) : op === 'locate' ? { box: [0, 0, 100, 20], view: [800, 600], name: 'Buy now', same: true, ...more.locate } : op === 'arm' ? lines.push(['arm', ...args]) : null),
    person: async (op, q) => { questions.push(q); return answers.shift(); } };
  return { deps, lines, questions };
}
test('what costs money is asked with its name and its place on the page, and its press must keep the name', async () => {
  const yes = shop('Buy it', [0]);
  assert.deepEqual(await runGoal(yes.deps), { done: true, reason: 'goal reached' });
  assert.equal(yes.questions[0].title, 'Allow this click? Click “Buy now”');
  assert.deepEqual(yes.questions[0].options.map(o => [o.label, o.i]), [['Allow', 0], ["Don't allow", undefined]]);
  assert.deepEqual(yes.lines.map(l => (l[0] === 'arm' ? l.slice(0, 3) : l)), [['arm', 0, true], 'Click the "Buy now" button', ['arm', -1]]);
  const no = shop('Buy it', [1, 'stop']);
  assert.equal((await runGoal(no.deps)).done, false);
  assert.deepEqual(no.lines, []);
  assert.deepEqual(await runGoal(shop('Buy it', ['stop']).deps), { done: false, reason: 'stopped by the person' });
  // the button got another name while the question was open
  const other = shop('Buy it', [0, 'stop'], { locate: { name: 'Buy 100', same: false } });
  assert.equal((await runGoal(other.deps)).done, false);
  assert.deepEqual(other.lines, []);
});

test('a click that the view interrupted is made again at the new place', async () => {
  const s = shop('Buy it', [0]), { perform } = s.deps, boxes = [], repeats = [];
  let first = true;
  s.deps.pressed = (() => { const p = s.deps.pressed; return () => (first ? null : p()); })();
  s.deps.perform = async (line, box, shown, again) => { boxes.push(box); repeats.push(again); if (boxes.length === 1) return { reason: 'the view changed its size', press: null }; first = false; return perform(line, box); };
  assert.ok((await runGoal(s.deps)).done);
  assert.deepEqual([boxes.length, repeats], [2, [false, true]]);
});

test('a page that leaves during a click counts as a click there', async () => {
  const w = world(), { page, perform } = w.deps;
  let gone = false;
  w.deps.perform = async line => { const made = await perform(line); if (/Result/.test(line)) { w.pressed = null; gone = true; } return made; };
  w.deps.page = async (...a) => { if (gone) { gone = false; throw new Error('Frame with ID 0 was removed.'); } return page(...a); };
  assert.ok((await runGoal({ goal: 'Search for "tea" and open the result', signal: new AbortController().signal, ...w.deps })).done);
});

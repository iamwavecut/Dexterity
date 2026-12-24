// What a goal in plain words says (extension/goal.js): its parts, the texts to type, the place in a list,
// the address, the passwords.
import assert from 'node:assert/strict';
import test from 'node:test';
import { hideSecrets, leadingAddress, ordinalOf, piecesOf, plainQuotes, secretsOf, splitGoal, textsOf } from '../extension/goal.js';

const table = (rows, f) => { for (const [goal, ...expected] of rows) assert.deepEqual([f(plainQuotes(goal))].flat(), expected, goal); };

test('quotes of any kind and new lines', () => {
  assert.equal(plainQuotes('Найди «Байкал» и открой “Обсуждение”'), 'Найди "Байкал" и открой "Обсуждение"');
  assert.equal(plainQuotes('Type "Dear team,\nthanks"\nopen the inbox'), 'Type "Dear team, thanks"; open the inbox');
  assert.equal(plainQuotes("Search for 'usb hub', but don't buy it"), 'Search for "usb hub", but don\'t buy it');
});

test('a goal is cut into parts, and a name or a text stays whole', () => table([
  ['Search for "a, b and c", then open it', 'Search for "a, b and c"', 'open it'],
  ['Search for Paris, France and open the first result', 'Search for Paris, France', 'open the first result'],
  ['Open Terms and Conditions', 'Open Terms and Conditions'],
  ['Open St. Petersburg page', 'Open St. Petersburg page'],
  ['Open Settings\nTurn on Dark mode\nSave', 'Open Settings', 'Turn on Dark mode', 'Save'],
  ['Закажи пиццу. Потом закрой вкладку.', 'Закажи пиццу', 'закрой вкладку.'],
  ['Найди озеро Байкал, потом открой обсуждение', 'Найди озеро Байкал', 'открой обсуждение'],
  ['Can you find cats, and then please open the first one?', 'Can you find cats', 'please open the first one?'],
  ['Transfer 1,000 to savings', 'Transfer 1,000 to savings'],
  ['Найди, как пишется "инициатива"', 'Найди, как пишется "инициатива"'],
  ['Scroll, then open the last link', 'Scroll', 'open the last link'],
], splitGoal));

test('the text to type comes from quotes, addresses, or the words after a search, a type or a field', () => table([
  ['Search for "salt and pepper" and write to ana@example.com', 'salt and pepper', 'ana@example.com'],
  ['Search Wikipedia for Ada Lovelace and open the page history', 'Ada Lovelace'],
  ['Search cats for sale', 'cats for sale'],
  ['Can you search for cats?', 'cats'],
  ['Find out who wrote it'],
  ['find the crate serde and show me its versions', 'crate serde'],
  ['Find The Beatles', 'The Beatles'],
  ['Найди озеро Байкал, потом открой обсуждение', 'озеро Байкал'],
  ['Найди в Википедии Байкал', 'Байкал'],
  ['Enter Ana Lima into the name field.', 'Ana Lima'],
  ['Type Ana into the "Name" field', 'Ana'],
  ['Введи в поле "Имя" текст "Ана"', 'Ана'],
  ['Fill in the name field with Ana', 'Ana'],
  ['Change "Name" to Ana', 'Ana'],
  ['Rename "Old" to "New"', 'New'],
  ['Rename the file to notes', 'notes'],
  ['Set quantity to 5 and add to cart', '5'],
  ['Set the theme to dark'],
  ['Create a task called Buy milk', 'Buy milk'],
  ['Добавь задачу Купить молоко', 'Купить молоко'],
  ['Click "Save" and close the window'],
  ['Open the newest stories and go to the next page'],
  ['Write a review'],
  ['Write to Ana'],
], textsOf));

test('a search field may get a piece of the phrase', () => table([
  ['find the crate serde and show me its versions', ['crate serde', 'serde']],
  ['Find the meaning of ubiquitous', ['meaning of ubiquitous', 'meaning', 'ubiquitous']],
  ['Show the weather in Bergen', ['Bergen']],
  ['Покажи погоду в Казани на 10 дней', ['Казани на 10 дней', 'Казани', '10 дней']],
  ['Search for "tea" and open the first result'],
  ['Open the newest stories in the list'],
], piecesOf));

test('a place in a list', () => table([['Open the third result', 3], ['Открой второе письмо', 2], ['Open the 7th message', 7], ['Открой 3-й результат', 3], ['Open "The First Man"', 0], ['Open the 2nd floor plan', 0], ['Open the news', 0]], ordinalOf));

test('a password or a card number is found, and hidden where the goal is kept', () => {
  for (const [goal, hidden] of [
    ['Sign in as "ana" with the password “hunter2”', 'Sign in as "ana" with the password “•••”'],
    ['Введи hunter2 в поле пароля', 'Введи ••• в поле пароля'],
    ['Введи пароль hunter2 и войди', 'Введи пароль ••• и войди'],
    ['Log in as "admin" with password "admin"', 'Log in as "admin" with password "•••"'],
    ['my password is hunter2, log in', 'my password is •••, log in'],
    ['логин ana пароль qwerty123', 'логин ana пароль •••'],
    ['Sign in with ana@example.com and "hunter2"', 'Sign in with ana@example.com and "•••"'],
    ['Type "Ana" into "Name" and "hunter2" into "Password"', 'Type "Ana" into "Name" and "•••" into "Password"'],
    ['Fill the password field with hunter2', 'Fill the password field with •••'],
    ['Change the password to "new1" and confirm the password "new1"', 'Change the password to "•••" and confirm the password "•••"'],
    ['Enter PIN 1234', 'Enter PIN •••'],
    ['Pay with 4111 1111 1111 1111', 'Pay with •••'],
    ['Войди, пароль — «кот»', 'Войди, пароль — «•••»'],
    ...['Search for "password manager" and open the first result', 'Pin "Work" to the top', 'Open the password settings', 'Reset my password', 'Click "Forgot password?"', 'Найди "генератор паролей"', 'Order 1234 5678 9012 3456 7',
      'Type "x" into the field after the password', 'Log in with password'].map(g => [g, g])]) {
    assert.equal(hideSecrets(goal), hidden, goal);
    assert.equal(secretsOf(goal).length > 0, goal !== hidden, goal);
  }
});

test('an address at the start of a goal is opened first, a file name is none', () => {
  for (const [goal, url, rest] of [
    ['Open wikipedia.org and find Lake Baikal', 'https://wikipedia.org/', 'find Lake Baikal'],
    ['open https://example.com/a?b=1, then click More', 'https://example.com/a?b=1', 'click More'],
    ['Открой ru.wikipedia.org и найди «Байкал»', 'https://ru.wikipedia.org/', 'найди «Байкал»'],
    ['Зайди на яндекс.рф, потом нажми Войти', 'https://xn--d1acpjx3f.xn--p1ai/', 'нажми Войти'],
    ['Open google.com. Search for cats.', 'https://google.com/', 'Search for cats.'],
    ['Open example.com\nSearch for cats', 'https://example.com/', 'Search for cats'],
    ['Visit "news.ycombinator.com". Open the first story', 'https://news.ycombinator.com/', 'Open the first story'],
    ['Open the site example.com', 'https://example.com/', '']]) assert.deepEqual(leadingAddress(goal), { url, rest }, goal);
  for (const goal of ['Open README.md and read it', 'open example.com in a new tab', 'Open github.com settings', 'Open ana@example.com', 'Open main.py', 'Open St. Petersburg', 'Find example.com', 'open index.html']) assert.equal(leadingAddress(goal), null, goal);
});

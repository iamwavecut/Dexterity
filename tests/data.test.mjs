// The person's data (extension/data.js) on an in-memory chrome.storage with the limits of Chrome.
import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

const size = (k, v) => k.length + Buffer.byteLength(JSON.stringify(v));
function area(max = Infinity, perItem = Infinity) {
  let data = {};
  return {
    get: async keys => structuredClone(keys == null ? data : Object.fromEntries([keys].flat().filter(k => k in data).map(k => [k, data[k]]))),
    async set(items) {
      const next = { ...data, ...structuredClone(items) };
      for (const [k, v] of Object.entries(items)) if (size(k, v) > perItem) throw new Error('Resource::kQuotaBytesPerItem quota exceeded');
      if (Object.entries(next).reduce((n, [k, v]) => n + size(k, v), 0) > max) throw new Error('Resource::kQuotaBytes quota exceeded');
      data = next;
    },
    remove: async keys => { for (const k of [keys].flat()) delete data[k]; },
    clear() { data = {}; },
  };
}
const local = area(), sync = area(102400, 8192);
globalThis.chrome = { storage: { local, sync } };
const { addRun, clearHistory, loadHistory, loadScenarios, loadSettings, pull, saveScenarios, saveSettings, setSync } = await import('../extension/data.js');
beforeEach(() => { local.clear(); sync.clear(); });

const run = (n, line = 'Click the "Далее" button', count = 12) => ({ id: `r${n}`, at: n, url: 'https://example.com/', title: 'Example', lines: Array(count).fill(line), done: count, reason: 'goal reached' });

test('the settings of the account win over a browser that joins', async () => {
  await sync.set({ settings: { theme: 'blue', size: 4, updatedAt: 1000 } });
  const s = await setSync(true);
  assert.deepEqual([s.theme, s.size, s.sync], ['blue', 4, true]);
  assert.equal((await sync.get('settings')).settings.theme, 'blue');
  await saveSettings({ theme: 'green' }); // a later change of the person goes up
  assert.equal((await sync.get('settings')).settings.theme, 'green');
  assert.equal((await setSync(false)).sync, false);
});

test('new runs go to a full account: its oldest ones make room', async () => {
  await setSync(true);
  for (let n = 1; n <= 70; n++) await addRun(run(n, 'Нажми на кнопку "Далее" рядом с "Способ доставки и оплаты", пожалуйста, один раз', 20));
  const kept = Object.values(await sync.get(null)).filter(r => r.lines).map(r => r.at).sort((a, b) => a - b);
  assert.equal(kept.at(-1), 70);
  assert.ok(kept.length > 20 && kept[0] === 71 - kept.length, 'the newest runs without gaps');
  assert.equal((await loadHistory()).length, 70);
});

test('a long run goes up shortened, and does not come back over the full one', async () => {
  await setSync(true);
  await addRun(run(1, 'Кликни на строку "Отчёт о продажах за третий квартал" в большой таблице слева', 200));
  const there = (await sync.get('run:r1'))['run:r1'];
  assert.ok(there.partial && Buffer.byteLength(JSON.stringify(there)) <= 7500);
  await pull();
  const [here] = await loadHistory();
  assert.deepEqual([here.lines.length, here.partial], [200, undefined]);
  await clearHistory();
  assert.deepEqual([await loadHistory(), Object.keys(await sync.get(null)).filter(k => k.startsWith('run:'))], [[], []]);
});
test('a list that is too long for the account stays here and does not hold back the others', async () => {
  const lists = [{ name: 'long', lines: Array(300).fill('Click the "Next page" button at the bottom') }, { name: 'short', lines: ['Press Tab'] }];
  await saveScenarios(lists);
  await setSync(true);
  assert.deepEqual(Object.keys(await sync.get(null)).filter(k => k.startsWith('list:')), ['list:short']);
  await saveScenarios([...lists, { name: 'new', lines: ['Press Enter'] }]);
  assert.deepEqual(Object.keys(await sync.get(null)).filter(k => k.startsWith('list:')), ['list:short', 'list:new']);
  await pull();
  assert.deepEqual((await loadScenarios()).map(s => s.name), ['long', 'short', 'new']);
});
test('without history nothing is kept', async () => {
  await saveSettings({ keepHistory: false });
  await addRun(run(1));
  assert.equal((await loadHistory()).length, 0);
  assert.equal((await loadSettings()).askEach, false);
});

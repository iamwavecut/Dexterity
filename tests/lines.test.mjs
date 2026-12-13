// Which lines the extension runs itself (extension/lines.js) and the key events it sends for them.
// Run: node --test tests/lines.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { scriptLine, keyEvents, keysOf, CTRL, META, SHIFT, DANCE_MS } from '../extension/lines.js';

test('lines for the model stay with the model', () => {
  for (const line of ['Click the "Sync State" menu row', 'Click “Item”', 'Click the "Sync" button',
    'Click the "Reject all" button', 'Press the "Reject all" button', 'Press Enter to search',
    'Scroll down until "Next" is visible', 'Scroll down', 'Type the name into the search box', 'Drag "Slack" into "Connected"',
    'Dance with the "Settings" dialog', 'Dance floss on the button']) {
    assert.equal(scriptLine(line), null, line);
  }
});

test('drags, typing, keys and scrolls', () => {
  assert.deepEqual(scriptLine('Drag from (10, 20) to (300, 40)'), { kind: 'drag', from: [10, 20], to: [300, 40] });
  assert.deepEqual(scriptLine('Type "mother of all demos"'), { kind: 'type', text: 'mother of all demos' });
  assert.deepEqual(scriptLine('type “He said "hi"”.'), { kind: 'type', text: 'He said "hi"' });
  assert.deepEqual(scriptLine('Scroll down 5'), { kind: 'scroll', dx: 0, dy: 200 });
  assert.deepEqual(scriptLine('Scroll up 300 px'), { kind: 'scroll', dx: 0, dy: -300 });
  assert.deepEqual(scriptLine('scroll left by 2 lines'), { kind: 'scroll', dx: -80, dy: 0 });
  assert.deepEqual(scriptLine('Wait 2 s'), { kind: 'wait', ms: 2000 });
  assert.deepEqual(scriptLine('wait for 1.5 seconds'), { kind: 'wait', ms: 1500 });
  assert.deepEqual(scriptLine('Wait 300 ms'), { kind: 'wait', ms: 300 });
  assert.equal(scriptLine('Wait until the page loads'), null);
  assert.equal(scriptLine('Press Enter').key.key, 'Enter');
  assert.equal(scriptLine('Press page down').key.key, 'PageDown');
  const tab = scriptLine('Press Shift+Tab').key;
  assert.equal(tab.key, 'Tab'); assert.equal(tab.modifiers, SHIFT);
});

test('characters become key presses with text', () => {
  const [down, up] = keyEvents(keysOf({ kind: 'type', text: 'A' })[0]);
  assert.deepEqual(down, { type: 'keyDown', key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: SHIFT, text: 'A', unmodifiedText: 'A' });
  assert.equal(up.type, 'keyUp');
  const keys = keysOf({ kind: 'type', text: 'ж?😀' });
  assert.equal(keys.length, 3);
  assert.deepEqual([keys[0].text, keys[0].code], ['ж', '']);
  assert.deepEqual([keys[1].code, keys[1].modifiers], ['Slash', SHIFT]);
  assert.equal(keys[2].text, '😀');
  assert.equal(keyEvents(scriptLine('Press Enter').key)[0].text, '\r');
});

test('shortcuts carry the editing command and no text', () => {
  for (const [line, mod] of [['Press Ctrl+A', CTRL], ['Press Cmd+A', META]]) {
    const [down] = keyEvents(scriptLine(line).key);
    assert.equal(down.type, 'rawKeyDown');
    assert.equal(down.text, undefined);
    assert.equal(down.modifiers, mod);
    assert.deepEqual(down.commands, ['selectAll']);
  }
  assert.deepEqual(keyEvents(scriptLine('Press Ctrl+Shift+Z').key)[0].commands, ['redo']);
});

test('dances: a named clip or one the extension picks, for a while', () => {
  assert.deepEqual(scriptLine('Dance'), { kind: 'dance', clip: null, ms: DANCE_MS });
  assert.deepEqual(scriptLine('Dance floss'), { kind: 'dance', clip: 'floss', ms: DANCE_MS });
  assert.deepEqual(scriptLine("dance the bee's knees for 5 s!"), { kind: 'dance', clip: 'beesKnees', ms: 5000 });
  assert.deepEqual(scriptLine('Dance Take the L 2 seconds'), { kind: 'dance', clip: 'takeTheL', ms: 2000 });
  assert.deepEqual(scriptLine('Dance 500 ms'), { kind: 'dance', clip: null, ms: 1000 });
  assert.deepEqual(scriptLine('Dance 60 s'), { kind: 'dance', clip: null, ms: 20000 });
});

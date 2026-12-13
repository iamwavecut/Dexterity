import test from 'node:test';
import assert from 'node:assert/strict';
import { namedClick } from '../extension/target.js';

test('a quoted control name selects an exact Chromium click', () => {
  for (const [command, label, role] of [
    ['Click the "Sync State" nav menu row', 'Sync State', 'menu'],
    ['Click “Item”', 'Item', undefined],
    ['Click on the «Auto Sync» button.', 'Auto Sync', 'button'],
    ['Click the "Sync" button', 'Sync', 'button'],
  ]) assert.deepEqual(namedClick(command), { kind: 'click', label, role });
});

test('other gestures and qualified targets still require vision', () => {
  for (const command of [
    'Double-click "Item"', 'Right-click "Sync"', 'Click the "Sync" button in the header',
    'Click "Item" in the "File" menu', 'Click the Sync button', 'Click " "',
  ]) assert.equal(namedClick(command), null);
});

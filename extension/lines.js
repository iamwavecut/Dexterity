// Lines that the extension runs itself, without the model. The planner of the Dexter-1 release ran
// its pixel drags itself too; the model has no keyboard.
//   Drag from (x1, y1) to (x2, y2)    a drag by CSS pixels of the view
//   Type "text"                       key presses into the focused element, as a keyboard sends them:
//                                     keydown, keypress, beforeinput, input, keyup for each character
//   Press Enter, Press Ctrl+A         one key with its modifiers
//   Scroll down 5, Scroll up 300 px   wheel events at the pointer: the element under the mouse
//                                     scrolls (a number alone counts wheel lines of 40 px)
//   Wait 2 s                          a pause, so that the page can load or react before the next line
//   Dance, Dance floss, Dance 5 s     a pause in which the Dexterity mouse stands up and dances (a
//                                     named dance of DANCE_NAMES, else one the extension picks)
// Key events go out through Input.dispatchKeyEvent of the debugger: the page gets trusted events and
// the browser inserts the text, as with a real keyboard. A KeyboardEvent made in the page's script
// inserts nothing.

// The ends of a run whose last line went through (session.js, task.js).
export const DONE = /^(goal reached|clicked|complete|typed|key pressed|scrolled|waited|danced|model status: complete)/;

export const WHEEL_LINE_PX = 40;
export const ALT = 1, CTRL = 2, META = 4, SHIFT = 8;

const DRAG = /^\s*drag from \(\s*(\d+)\s*,\s*(\d+)\s*\) to \(\s*(\d+)\s*,\s*(\d+)\s*\)\s*\.?\s*$/i;
const TYPE = /^\s*type\s+["“”'«](.*)["“”'»]\s*\.?\s*$/i;
const PRESS = /^\s*press\s+(.+?)\s*\.?\s*$/i;
const WAIT = /^\s*wait\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?)?\s*\.?\s*$/i;
const DANCE = /^\s*dance(?:\s+(?:the\s+)?([a-z'][a-z' -]*?))?(?:\s+(?:for\s+)?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?))?\s*[.!]?\s*$/i;
const SCROLL = /^\s*scroll\s+(up|down|left|right)\s+(?:by\s+)?(\d+)\s*(px|pixels?|lines?|ticks?|times?|notch(?:es)?)?\s*\.?\s*$/i;

// The dances of a Dance line: words -> clips of mascot.js. DANCE_MS: the length without a number.
export const DANCE_NAMES = {
  floss: 'floss', knees: 'beesKnees', "bee's knees": 'beesKnees', 'bees knees': 'beesKnees', charleston: 'beesKnees',
  'cha cha': 'chacha', 'cha-cha': 'chacha', kids: 'chacha', 'left right': 'chacha', carlton: 'carlton', hype: 'hype', dab: 'dab',
  horse: 'horse', gallop: 'horse', lasso: 'horse', maracas: 'banana', banana: 'banana', l: 'takeTheL', 'take the l': 'takeTheL',
};
export const DANCE_MS = 3000;
const ms = (n, unit) => Math.round(Number(n) * (/^m/i.test(unit || '') ? 1 : 1000));

const MODIFIERS = { ctrl: CTRL, control: CTRL, alt: ALT, option: ALT, opt: ALT, shift: SHIFT, cmd: META, command: META, meta: META, win: META, super: META };
// name: [key, code, Windows key code, text]
const NAMED = {
  enter: ['Enter', 'Enter', 13, '\r'], return: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9],
  escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], backspace: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46], del: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '], spacebar: [' ', 'Space', 32, ' '],
  up: ['ArrowUp', 'ArrowUp', 38], arrowup: ['ArrowUp', 'ArrowUp', 38], down: ['ArrowDown', 'ArrowDown', 40], arrowdown: ['ArrowDown', 'ArrowDown', 40],
  left: ['ArrowLeft', 'ArrowLeft', 37], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], right: ['ArrowRight', 'ArrowRight', 39], arrowright: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];
// US layout: the code and key code of punctuation, and the unshifted key of shifted characters
const PUNCT = { '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220], ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192] };
const SHIFTED = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`' };
// Editing shortcuts as browser commands: on macOS the system key bindings do not apply to events of
// the debugger, so Ctrl+A or Cmd+A would not select anything without them.
const COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' };

const named = name => { const [key, code, keyCode, text] = NAMED[name]; return { key, code, keyCode, text: text ?? '', modifiers: 0 }; };

// The key of one character, on a US layout; other characters go as their own text.
export function charKey(ch) {
  if (ch === '\n' || ch === '\r') return named('enter');
  if (ch === '\t') return named('tab');
  if (ch === ' ') return named('space');
  if (/^[a-z]$/.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0), text: ch, modifiers: 0 };
  if (/^[A-Z]$/.test(ch)) return { key: ch, code: `Key${ch}`, keyCode: ch.charCodeAt(0), text: ch, modifiers: SHIFT };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch, modifiers: 0 };
  if (PUNCT[ch]) return { key: ch, code: PUNCT[ch][0], keyCode: PUNCT[ch][1], text: ch, modifiers: 0 };
  const base = SHIFTED[ch];
  if (base) {
    const [code, keyCode] = /\d/.test(base) ? [`Digit${base}`, base.charCodeAt(0)] : PUNCT[base];
    return { key: ch, code, keyCode, text: ch, modifiers: SHIFT };
  }
  return { key: ch, code: '', keyCode: 0, text: ch, modifiers: 0 };
}

// "Ctrl+Shift+Tab" -> a key with modifiers, or null when it names no key.
function parseKeys(spec) {
  const parts = spec.split('+').map(p => p.trim().toLowerCase().replace(/[\s-]+/g, ''));
  if (parts.some(p => !p)) return null;
  let modifiers = 0;
  for (const p of parts.slice(0, -1)) { if (!MODIFIERS[p]) return null; modifiers |= MODIFIERS[p]; }
  const last = parts.at(-1);
  const k = NAMED[last] ? named(last) : /^[a-z0-9]$/.test(last) ? charKey(last) : null;
  if (!k) return null;
  const command = modifiers & (CTRL | META) ? (last === 'z' && modifiers & SHIFT ? 'redo' : COMMANDS[last]) : null;
  return { ...k, modifiers: k.modifiers | modifiers, command };
}

// What the extension does for a line, or null when the model runs it.
export function scriptLine(text) {
  let m = DRAG.exec(text);
  if (m) { const [x1, y1, x2, y2] = m.slice(1).map(Number); return { kind: 'drag', from: [x1, y1], to: [x2, y2] }; }
  m = TYPE.exec(text);
  if (m) return { kind: 'type', text: m[1] };
  m = SCROLL.exec(text);
  if (m) {
    const px = /^(px|pixel)/i.test(m[3] || '') ? Number(m[2]) : Number(m[2]) * WHEEL_LINE_PX;
    const sign = /down|right/i.test(m[1]) ? 1 : -1;
    return /up|down/i.test(m[1]) ? { kind: 'scroll', dx: 0, dy: sign * px } : { kind: 'scroll', dx: sign * px, dy: 0 };
  }
  m = WAIT.exec(text);
  if (m) return { kind: 'wait', ms: ms(m[1], m[2]) };
  m = DANCE.exec(text);
  if (m) {
    const name = m[1]?.trim().toLowerCase().replace(/\s+/g, ' ');
    if (name && !DANCE_NAMES[name]) return null;
    return { kind: 'dance', clip: name ? DANCE_NAMES[name] : null, ms: m[2] ? Math.min(20000, Math.max(1000, ms(m[2], m[3]))) : DANCE_MS };
  }
  m = PRESS.exec(text);
  if (m) { const key = parseKeys(m[1]); if (key) return { kind: 'press', key }; }
  return null;
}

// The debugger's key events (Input.dispatchKeyEvent) for one key: down, then up.
export function keyEvents(k) {
  const typing = k.text && !(k.modifiers & (CTRL | META | ALT));
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
  return [
    { type: typing ? 'keyDown' : 'rawKeyDown', ...base, ...(typing ? { text: k.text, unmodifiedText: k.text } : {}), ...(k.command ? { commands: [k.command] } : {}) },
    { type: 'keyUp', ...base },
  ];
}

// The keys of a line: each character of a typed text (by code point), or the one pressed key.
export const keysOf = action => (action.kind === 'type' ? [...action.text].map(charKey) : [action.key]);

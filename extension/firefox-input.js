// Isolated content script. Only the extension's connection to this document can send input.
(() => {
  if (globalThis.dexterityInput) return;
  globalThis.dexterityInput = true;

  function hit(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function control(x, y) {
    const el = hit(x, y);
    if (!el || el.matches('iframe, frame')) throw new Error('Cannot control this part of the page.');
    return el;
  }

  function scroll(x, y, dx, dy) {
    const target = control(x, y);
    const wheel = new WheelEvent('wheel', { clientX: x, clientY: y, deltaX: dx, deltaY: dy, bubbles: true, cancelable: true, composed: true });
    if (!target.dispatchEvent(wheel)) return;
    for (let el = target; el; el = el.parentElement || el.getRootNode().host) {
      const style = getComputedStyle(el);
      const overflow = dy ? style.overflowY : style.overflowX;
      if (el !== document.scrollingElement && !/auto|scroll|overlay/.test(overflow)) continue;
      const before = dy ? el.scrollTop : el.scrollLeft;
      el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      if ((dy ? el.scrollTop : el.scrollLeft) !== before) return;
    }
  }

  function pointer(state, cmd) {
    const { x, y, scrollTicks } = cmd;
    // The pointer can pass over an embedded frame. It cannot press there.
    const target = (cmd.left && !state.left) || (cmd.right && !state.right) ? control(x, y) : hit(x, y) ?? document.documentElement;
    const send = (type, button, detail = 0, el = target) => {
      const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      return el.dispatchEvent(new EventType(type, {
        bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y,
        pointerId: 1, pointerType: 'mouse', isPrimary: true, button, buttons: state.buttons, detail,
      }));
    };
    if (target !== state.over) {
      if (state.over) { send('pointerout', -1, 0, state.over); send('mouseout', 0, 0, state.over); }
      send('pointerover', -1); send('mouseover', 0);
      state.over = target;
    }
    send('pointermove', -1); send('mousemove', 0);
    for (const [name, button, bit] of [['left', 0, 1], ['right', 2, 2]]) {
      const down = state[name];
      if (!!cmd[name] === !!down) continue;
      if (cmd[name]) {
        const last = state.last;
        const count = last?.el === target && last.button === button && performance.now() - last.at < 500 &&
          Math.hypot(x - last.x, y - last.y) <= 4 ? last.count + 1 : 1;
        state[name] = { el: target, count, button, x, y };
        state.buttons |= bit;
        if (send('pointerdown', button) && send('mousedown', button, count) && !button) {
          const field = target.closest('input,textarea,button,select,a[href],[tabindex],[contenteditable]');
          field?.focus({ preventScroll: true });
          if (field?.isContentEditable && !field.contains(getSelection().anchorNode)) getSelection().collapse(field, field.childNodes.length);
        }
      } else {
        state[name] = null;
        state.buttons &= ~bit;
        send('pointerup', button); send('mouseup', button, down.count);
        if (target !== down.el || Math.hypot(x - down.x, y - down.y) > 5) continue;
        state.last = { ...down, at: performance.now() };
        send(button ? 'contextmenu' : 'click', button, down.count);
        if (!button && down.count === 2) send('dblclick', button, 2);
      }
    }
    if (scrollTicks) scroll(x, y, 0, -scrollTicks * 40);
  }

  function tab(el, backwards) {
    const order = [...document.querySelectorAll('input,textarea,button,select,a[href],[tabindex],[contenteditable]')]
      .filter(e => (e.tabIndex >= 0 || (e.isContentEditable && !e.hasAttribute('tabindex'))) && !e.matches(':disabled') && !e.closest('[inert]') &&
        e.getClientRects().length && getComputedStyle(e).visibility === 'visible')
      .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
    const i = order.indexOf(el);
    if (order.length) order[((i < 0 && backwards ? 0 : i) + (backwards ? -1 : 1) + order.length) % order.length].focus();
  }

  function edit(el, command, text = '') {
    if (el.readOnly || el.disabled) throw new Error('The field is read-only.');
    const field = el.matches('textarea,input');
    if (!field && !el.isContentEditable) throw new Error('Focus an editable field first.');
    // Firefox can leave the selection in the sidebar. Set a range before editing rich text.
    if (!field && !el.contains(getSelection().anchorNode)) getSelection().collapse(el, el.childNodes.length);
    if (document.execCommand(command, false, text)) return;
    // Some inputs lack an editor command when focus is in the sidebar.
    if (!field || el.selectionStart == null) throw new Error('The editor did not accept the command.');
    let start = el.selectionStart, end = el.selectionEnd;
    if (start === end && command === 'delete') start -= [...el.value.slice(0, start)].at(-1)?.length || 0;
    if (start === end && command === 'forwardDelete') end += [...el.value.slice(end)][0]?.length || 0;
    const inputType = command === 'delete' ? 'deleteContentBackward' : command === 'forwardDelete' ? 'deleteContentForward' : 'insertText';
    const init = { data: text || null, inputType, bubbles: true, composed: true };
    if (!el.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) return;
    el.setRangeText(text, start, end, 'end');
    el.dispatchEvent(new InputEvent('input', init));
  }

  function navigate(el, key, extend) {
    if (el.matches('select')) {
      const options = [...el.options].filter(o => !o.matches(':disabled'));
      if (!options.length) return;
      const i = options.indexOf(el.selectedOptions[0]);
      const next = key === 'Home' ? 0 : key === 'End' ? options.length - 1
        : Math.max(0, Math.min(options.length - 1, i + (/Left|Up/.test(key) ? -1 : 1)));
      if (i !== next) {
        el.selectedIndex = options[next].index;
        for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
      }
    } else if (el.selectionStart != null && !/Up|Down/.test(key)) {
      const a = el.selectionStart, b = el.selectionEnd;
      const anchor = el.selectionDirection === 'backward' ? b : a;
      const head = el.selectionDirection === 'backward' ? a : b;
      const pos = key === 'Home' ? 0 : key === 'End' ? el.value.length
        : !extend && a !== b ? (key === 'ArrowLeft' ? a : b)
        : key === 'ArrowLeft' ? head - ([...el.value.slice(0, head)].at(-1)?.length || 0)
        : head + ([...el.value.slice(head)][0]?.length || 0);
      if (extend) el.setSelectionRange(Math.min(pos, anchor), Math.max(pos, anchor), pos < anchor ? 'backward' : 'forward');
      else el.setSelectionRange(pos, pos);
    }
  }

  function keypress(k) {
    let el = document.activeElement;
    while (el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (el.matches('iframe, frame')) throw new Error('Cannot type in an embedded frame.');
    const { key, code, modifiers, command, text } = k;
    const init = { key, code, keyCode: k.keyCode, altKey: !!(modifiers & 1), ctrlKey: !!(modifiers & 2),
      metaKey: !!(modifiers & 4), shiftKey: !!(modifiers & 8), bubbles: true, cancelable: true, composed: true };
    const emit = type => el.dispatchEvent(new KeyboardEvent(type, init));
    try {
      if (!emit('keydown')) return;
      if (command === 'selectAll' && el.matches('input,textarea')) return el.select();
      if (command) {
        if (!['undo', 'redo', 'selectAll'].includes(command) || !document.execCommand(command)) throw new Error('This shortcut requires native input.');
        return;
      }
      if (init.ctrlKey || init.metaKey || init.altKey) return;
      if (/^(Arrow(Left|Right|Up|Down)|Home|End)$/.test(key)) return navigate(el, key, init.shiftKey);
      if (key === 'Tab') return tab(el, init.shiftKey);
      if (key === 'Backspace' || key === 'Delete') return edit(el, key === 'Backspace' ? 'delete' : 'forwardDelete');
      if (text && !emit('keypress')) return;
      if (key === 'Enter') {
        if (el.isContentEditable) return edit(el, 'insertParagraph');
        if (el.matches('textarea')) return edit(el, 'insertText', '\n');
        if (el.matches('button,a[href],input[type=submit]')) return el.click();
        if (el.form) {
          const submit = [...el.form.elements].find(e => e.type === 'submit');
          if (submit) submit.click(); else el.form.requestSubmit();
        }
      } else if (key === ' ' && el.matches('button,input[type=checkbox],input[type=radio]')) el.click();
      else if (text) edit(el, 'insertText', text);
    } finally { emit('keyup'); }
  }

  browser.runtime.onConnect.addListener(port => {
    if (port.name !== 'dexterity-input') return;
    const state = { buttons: 0 };
    const resize = () => port.postMessage({ view: [innerWidth, innerHeight] });
    addEventListener('resize', resize);
    port.onMessage.addListener(msg => {
      try {
        if (document.hidden) throw new Error('The active tab changed.');
        // A press that was meant for another size of the view goes nowhere: the session gives the line again.
        const stale = msg.size && (msg.size[0] !== innerWidth || msg.size[1] !== innerHeight);
        if (msg.kind === 'mouse') { if (!stale || !(msg.command.left || msg.command.right)) pointer(state, msg.command); }
        else if (msg.kind === 'scroll') scroll(msg.x, msg.y, msg.dx, msg.dy);
        else if (msg.kind === 'key') keypress(msg.key);
        port.postMessage({ ok: true, width: innerWidth, height: innerHeight });
      } catch (e) { port.postMessage({ error: e.message }); }
    });
    port.onDisconnect.addListener(() => {
      removeEventListener('resize', resize);
      if (state.buttons && state.over?.isConnected) {
        state.over.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, pointerType: 'mouse' }));
      }
      globalThis.dexterityHideCursor?.();
    });
  });
})();

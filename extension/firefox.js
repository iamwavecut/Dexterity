// The Firefox sidebar owns the engine, capture and input queue for one visible tab.
// The port pins commands to the original document, even across same-origin navigation.
import { Session } from './session.js';
import { DONE, scriptLine, keysOf } from './lines.js';
import { pickDance } from './fun.js';
import { addRun } from './data.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function capture(tab, session, signal) {
  // One snapshot in flight. Drop it if the tab changed during capture.
  while (!signal.aborted && !session.endedReason) {
    const start = performance.now(), paint = Date.now();
    const url = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 85 });
    if (signal.aborted || session.endedReason) return;
    if (!(await browser.tabs.get(tab.id)).active) throw new Error('The active tab changed.');
    const blob = await (await fetch(url)).blob();
    session.source.pushBitmap(await createImageBitmap(blob), paint / 1000);
    await pause(Math.max(0, 50 - (performance.now() - start)));
  }
}

export async function runFirefox(tab, opts, getEngine, panel, signal) {
  const { instructions, cursor, theme, size } = opts;
  const controller = new AbortController();
  const stopped = controller.signal;
  const stop = reason => controller.abort(new Error(reason));
  const cancel = () => stop(signal.reason instanceof DOMException ? 'stopped by the user' : signal.reason.message);
  const activate = info => {
    if (info.windowId === tab.windowId && info.tabId !== tab.id) stop('the active tab changed');
  };
  const change = (id, info) => {
    if (id === tab.id && info.status === 'loading') stop('the page changed');
  };
  const remove = id => { if (id === tab.id) stop('the tab closed'); };
  const overlay = msg => {
    if (cursor !== 'hidden') browser.tabs.sendMessage(tab.id, { type: 'dexter-cursor', ...msg }, { frameId: 0 }).catch(() => {});
  };
  let port, session, pending, pointer, held = {}, queue = Promise.resolve();
  const request = msg => new Promise((resolve, reject) => {
    stopped.throwIfAborted();
    const timeout = setTimeout(() => stop('the page did not respond'), 5000);
    pending = { resolve, reject, timeout };
    port.postMessage(msg);
  });
  const enqueue = task => {
    const job = queue.then(() => { stopped.throwIfAborted(); return task(); });
    queue = job.catch(e => stop('failed: ' + e.message));
    return job;
  };
  const record = { at: Date.now(), id: crypto.randomUUID(), title: tab.title, url: tab.url?.split(/[?#]/)[0] ?? '', lines: instructions.map(i => i.text), done: 0 };
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  function send(msg) {
    if (msg.to === 'panel') {
      if (msg.type === 'instruction') record.done = msg.index;
      if (msg.type === 'summary') Object.assign(record, { steps: msg.steps, seconds: msg.seconds, medianMs: msg.medianMs });
      panel(msg);
    } else if (msg.type === 'ended') {
      finish(msg.reason);
    } else if (msg.type === 'mouse') {
      const c = msg.command;
      enqueue(async () => {
        const press = c.left && !held.left ? 'left' : c.right && !held.right ? 'right' : null;
        const release = !c.left && held.left ? 'left' : !c.right && held.right ? 'right' : null;
        held = c;
        pointer = [c.x, c.y];
        overlay({ ...c, press, release });
        await request({ kind: 'mouse', command: c, size: [session.width, session.height] });
      });
    } else if (msg.type === 'keys') {
      return enqueue(async () => {
        if (msg.action.kind === 'scroll') return request({ ...msg.action, x: pointer[0], y: pointer[1] });
        for (const [i, key] of keysOf(msg.action).entries()) {
          if (i) await pause(20);
          await request({ kind: 'key', key });
        }
        return { ok: true };
      });
    } else if (msg.type === 'path') overlay({ path: msg.path, cut: msg.cut });
    else if (msg.type === 'pose') {
      const clip = msg.clip === 'pick' ? 'floss' : msg.clip;
      overlay({ pose: { clip, from: msg.from, until: msg.until, then: 'cursor' } });
      panel({ to: 'panel', type: 'pose', clip, ms: msg.until - msg.from });
    }
  }

  const aborted = new Promise((_, reject) => stopped.addEventListener('abort', () => reject(stopped.reason)));
  aborted.catch(() => {});
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel);
  stopped.addEventListener('abort', () => {
    clearTimeout(pending?.timeout);
    pending?.reject(stopped.reason);
    session?.end(stopped.reason.message);
  });
  browser.tabs.onActivated.addListener(activate);
  browser.tabs.onUpdated.addListener(change);
  browser.tabs.onRemoved.addListener(remove);
  let reason;
  try {
    try {
      const files = cursor === 'hidden' ? [] : ['mouse.js', 'mascot.js', 'overlay.js'];
      await browser.scripting.executeScript({ target: { tabId: tab.id }, files: [...files, 'firefox-input.js'] });
    } catch {
      throw new Error('Click the Dexterity toolbar button on this tab and retry. Firefox restricts access to some pages.');
    }
    stopped.throwIfAborted();
    port = browser.tabs.connect(tab.id, { name: 'dexterity-input', frameId: 0 });
    port.onDisconnect.addListener(() => stop('the page disconnected'));
    let view = null; // the newest size of the page, when it changed
    port.onMessage.addListener(reply => {
      if (reply.view) { view = reply.view; session?.resized(...view); return; }
      clearTimeout(pending?.timeout);
      if (reply.error) pending?.reject(new Error(reply.error));
      else pending?.resolve(reply);
      pending = null;
    });
    let { width, height } = await request({ kind: 'view' });
    const needsModel = instructions.some(i => !scriptLine(i.text));
    const engine = needsModel ? await Promise.race([getEngine(), aborted]) : null;
    stopped.throwIfAborted();
    if (view) [width, height] = view;
    pointer = [Math.round(width / 2), Math.round(height / 2)];
    overlay({ mode: cursor, x: pointer[0], y: pointer[1], theme, size });
    session = new Session({ ...opts, capture: 'snapshot', width, height, start: pointer, preview: true }, engine, send);
    if (engine) capture(tab, session, stopped).catch(e => stop('capture failed: ' + e.message));
    await session.start();
    reason = await done;
    // The last release may still be in the port queue. Stop must cancel queued typing.
    if (!DONE.test(reason)) stop(reason);
    await queue;
    if (stopped.aborted) reason = stopped.reason.message;
  } catch (e) {
    reason = stopped.reason?.message ?? 'failed: ' + e.message;
    stop(reason);
  } finally {
    signal.removeEventListener('abort', cancel);
    browser.tabs.onActivated.removeListener(activate);
    browser.tabs.onUpdated.removeListener(change);
    browser.tabs.onRemoved.removeListener(remove);
    clearTimeout(pending?.timeout);
    port?.disconnect();
  }
  const ok = DONE.test(reason);
  const dance = ok ? await pickDance({ win: true }).catch(() => null) : null;
  if (session && !tab.incognito) await addRun({ ...record, reason, done: ok ? record.lines.length : record.done }).catch(e => panel({ to: 'panel', type: 'log', text: e.message }));
  panel({ to: 'panel', type: 'ended', reason, dance, failed: !ok });
}

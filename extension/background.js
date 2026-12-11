// Service worker: owns the debugger session of the target tab (input, viewport, CDP screencast),
// the cursor overlay, and the offscreen document that runs the model and the 30 Hz play loop.
// Messages carry `to` ('background' | 'offscreen' | 'panel') and `type`.

const LINE_PX = 40; // CSS pixels per scroll tick (one wheel line)
const DOUBLE_CLICK_MS = 500, DOUBLE_CLICK_PX = 4;
let run = null; // { tabId, capture, mouse, queue }

chrome.runtime.onInstalled.addListener(() => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}));
chrome.runtime.onStartup.addListener(() => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}));

const post = msg => chrome.runtime.sendMessage(msg).catch(() => {});
const log = text => post({ to: 'panel', type: 'log', text });

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html', reasons: ['USER_MEDIA', 'WORKERS'],
    justification: 'Runs the Dexter-1 model on WebGPU and reads the captured tab video.',
  });
}

const cdp = (method, params = {}) => chrome.debugger.sendCommand({ tabId: run.tabId }, method, params);

// Ordered dispatch of one mouse command (see player.js MousePolicy): move, button edges, scroll.
function applyMouse(c) {
  const m = run.mouse;
  run.queue = run.queue.then(async () => {
    const held = m.left ? 'left' : m.right ? 'right' : 'none';
    const buttons = (m.left ? 1 : 0) | (m.right ? 2 : 0);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y, button: held, buttons });
    for (const [key, name] of [['left', 'left'], ['right', 'right']]) {
      if (c[key] === m[key]) continue;
      if (c[key]) {
        const now = performance.now(), p = m.lastPress;
        const count = p && p.button === name && now - p.t < DOUBLE_CLICK_MS && Math.hypot(c.x - p.x, c.y - p.y) <= DOUBLE_CLICK_PX ? p.count + 1 : 1;
        m.lastPress = { button: name, t: now, x: c.x, y: c.y, count };
        m[key] = true;
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: name, buttons: (m.left ? 1 : 0) | (m.right ? 2 : 0), clickCount: count });
      } else {
        m[key] = false;
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: name, buttons: (m.left ? 1 : 0) | (m.right ? 2 : 0), clickCount: m.lastPress?.count ?? 1 });
      }
    }
    if (c.scrollTicks) await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY: -c.scrollTicks * LINE_PX });
    chrome.tabs.sendMessage(run.tabId, { type: 'dexter-cursor', x: c.x, y: c.y, down: c.left || c.right }).catch(() => {});
  }).catch(e => log(`input failed: ${e.message || e}`));
}

// Screencast frame formats: JPEG q50 is what the reference Dexter client sends to its server.
const FRAME_FORMATS = { jpeg50: { format: 'jpeg', quality: 50, mime: 'image/jpeg' }, webp100: { format: 'webp', quality: 100, mime: 'image/webp' }, png: { format: 'png', mime: 'image/png' } };

async function start({ tabId, instruction, capture = 'cdp', frames = 'jpeg50', endRule = 'release', maxSeconds = 60, cursor = 'dom' }) {
  if (run) throw new Error('a run is already active');
  const tab = await chrome.tabs.get(tabId);
  const fmt = FRAME_FORMATS[frames] || FRAME_FORMATS.jpeg50;
  run = { tabId, capture, mime: fmt.mime, mouse: { left: false, right: false }, queue: Promise.resolve() };
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    // attaching shows the "started debugging" bar, which shrinks the view: wait until the size holds
    const measure = async () => JSON.parse((await cdp('Runtime.evaluate', { expression: 'JSON.stringify([innerWidth, innerHeight, devicePixelRatio])', returnByValue: true })).result.value);
    const attachedAt = performance.now();
    let [width, height, dpr] = await measure();
    for (let same = 0; same < 2 || performance.now() - attachedAt < 400;) {
      if (performance.now() - attachedAt > 2000) break;
      await new Promise(r => setTimeout(r, 100));
      const [w, h, d] = await measure();
      same = w === width && h === height ? same + 1 : 0;
      [width, height, dpr] = [w, h, d];
    }
    if (cursor === 'dom') await chrome.scripting.executeScript({ target: { tabId }, files: ['overlay.js'] });
    await ensureOffscreen();
    let streamId = null;
    if (capture === 'tab') {
      // needs the extension to be invoked on this tab (toolbar icon); fall back to the screencast
      try { streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }); }
      catch (e) { log(`tab video unavailable (${e.message || e}); using the CDP screencast`); capture = run.capture = 'cdp'; }
    }
    if (capture === 'cdp') {
      await cdp('Page.enable');
      await cdp('Page.startScreencast', { format: fmt.format, ...(fmt.quality ? { quality: fmt.quality } : {}), maxWidth: width, maxHeight: height, everyNthFrame: 1 });
    }
    log(`tab ${tabId} "${tab.title}" ${width}x${height} css px (dpr ${dpr}), capture ${capture}${capture === 'cdp' ? ` ${frames}` : ''}`);
    // the overlay draws the cursor into the page, and so into the captured frames
    const startXY = [Math.round(width / 2), Math.round(height / 2)];
    if (cursor === 'dom') chrome.tabs.sendMessage(tabId, { type: 'dexter-cursor', x: startXY[0], y: startXY[1], down: false }).catch(() => {});
    const answer = await chrome.runtime.sendMessage({ to: 'offscreen', type: 'run', instruction, width, height, streamId, capture, endRule, maxSeconds, start: startXY, drawCursor: cursor !== 'dom' });
    if (!answer?.ok) throw new Error(answer?.error || 'the offscreen document did not answer');
  } catch (e) {
    await cleanup(`start failed: ${e.message || e}`);
    throw e;
  }
}

async function cleanup(reason) {
  if (!run) return;
  const { tabId, capture } = run;
  await run.queue.catch(() => {});
  try {
    const m = run.mouse;
    for (const [key, name] of [['left', 'left'], ['right', 'right']]) if (m[key]) await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 0, y: 0, button: name, buttons: 0, clickCount: 1 }).catch(() => {});
    if (capture === 'cdp') await cdp('Page.stopScreencast').catch(() => {});
  } finally {
    chrome.tabs.sendMessage(tabId, { type: 'dexter-cursor', hide: true }).catch(() => {});
    await chrome.debugger.detach({ tabId }).catch(() => {});
    run = null;
    post({ to: 'panel', type: 'ended', reason });
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!run || source.tabId !== run.tabId || method !== 'Page.screencastFrame') return;
  chrome.debugger.sendCommand(source, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
  post({ to: 'offscreen', type: 'frame', data: params.data, mime: run.mime, time: params.metadata?.timestamp });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (run && source.tabId === run.tabId) {
    post({ to: 'offscreen', type: 'stop', reason: `debugger detached: ${reason}` });
    run = null;
    post({ to: 'panel', type: 'ended', reason: `debugger detached: ${reason}` });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.to !== 'background') return;
  if (msg.type === 'start') { start(msg).then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e.message || e) })); return true; }
  if (msg.type === 'stop') { post({ to: 'offscreen', type: 'stop', reason: 'stopped by the user' }); return; }
  if (msg.type === 'mouse' && run) { applyMouse(msg.command); return; }
  if (msg.type === 'ended') { cleanup(msg.reason); return; }
  if (msg.type === 'ensure-offscreen') { ensureOffscreen().then(() => reply({ ok: true }), e => reply({ ok: false, error: String(e) })); return true; }
  if (msg.type === 'state') { reply({ running: !!run, tabId: run?.tabId ?? null }); return; }
});

// test hook (Playwright drives the worker directly)
globalThis.dexterity = { start, cleanup, ensureOffscreen, get run() { return run; } };

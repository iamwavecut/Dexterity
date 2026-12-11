// Side panel: weights in OPFS (download or local file), model load, task start/stop, live stats.
const WEIGHTS_FILE = 'dexter.bin';
const GESTURES = ['up', 'hold', 'click', 'double click', 'right click', 'scroll up', 'scroll down'];
const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);
let running = false;

const settings = ['url', 'instruction', 'endRule', 'capture', 'frames', 'maxSeconds'];
chrome.storage.local.get(settings).then(saved => { for (const k of settings) if (saved[k] !== undefined) $(k).value = saved[k]; });
for (const k of settings) $(k).addEventListener('change', () => chrome.storage.local.set({ [k]: $(k).value }));

function log(text) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()} ${text}`;
  $('log').prepend(li);
  while ($('log').children.length > 60) $('log').lastChild.remove();
}

const mb = bytes => `${(bytes / 1e6).toFixed(0)} MB`;
async function weightsInfo() {
  try {
    const root = await navigator.storage.getDirectory();
    const file = await (await root.getFileHandle(WEIGHTS_FILE)).getFile();
    $('weights').textContent = `Stored: ${mb(file.size)}, ${new Date(file.lastModified).toLocaleString()}`;
    return file.size;
  } catch {
    $('weights').textContent = 'No weights stored. Download them or choose a local file.';
    return 0;
  }
}

async function store(stream, total) {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(WEIGHTS_FILE + '.part', { create: true });
  const writable = await handle.createWritable();
  const bar = $('progress');
  bar.hidden = false; bar.value = 0;
  let done = 0;
  const counter = new TransformStream({ transform(chunk, ctl) { done += chunk.byteLength; if (total) bar.value = done / total; ctl.enqueue(chunk); } });
  await stream.pipeThrough(counter).pipeTo(writable);
  await handle.move(WEIGHTS_FILE);
  bar.hidden = true;
  log(`stored ${mb(done)}`);
  await weightsInfo();
}

$('download').onclick = async () => {
  const url = $('url').value.trim();
  if (!url) return;
  $('download').disabled = true;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await store(response.body, Number(response.headers.get('content-length')) || 0);
  } catch (e) { log(`download failed: ${e.message}`); }
  $('download').disabled = false;
};

$('file').onchange = async () => {
  const file = $('file').files[0];
  if (!file) return;
  try { await store(file.stream(), file.size); } catch (e) { log(`copy failed: ${e.message}`); }
};

async function loadModel() {
  $('load').disabled = true;
  $('engine').textContent = 'loading…';
  await send({ to: 'background', type: 'ensure-offscreen' });
  const answer = await send({ to: 'offscreen', type: 'load' });
  if (!answer?.ok) { $('engine').textContent = 'load failed'; log(`load failed: ${answer?.error}`); }
  $('load').disabled = false;
  return answer?.ok;
}
$('load').onclick = loadModel;

function setRunning(on) {
  running = on;
  $('start').textContent = on ? 'Stop' : 'Start on this tab';
  $('start').classList.toggle('stop', on);
}

$('start').onclick = async () => {
  if (running) { send({ to: 'background', type: 'stop' }); return; }
  const instruction = $('instruction').value.trim();
  if (!instruction) { log('enter an instruction first'); return; }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) { log('no active tab'); return; }
  setRunning(true);
  for (const id of ['s-steps', 's-ms', 's-gesture', 's-status']) $(id).textContent = '–';
  log(`start: "${instruction}"`);
  const answer = await send({ to: 'background', type: 'start', tabId: tab.id, instruction, endRule: $('endRule').value, capture: $('capture').value, frames: $('frames').value, maxSeconds: Number($('maxSeconds').value) || 30 });
  if (!answer?.ok) { log(`start failed: ${answer?.error}`); setRunning(false); }
};

globalThis.events = []; // read by bench/extension-test.mjs
chrome.runtime.onMessage.addListener(msg => {
  if (msg.to !== 'panel') return;
  globalThis.events.push(msg.type === 'preview' ? { type: 'preview' } : msg);
  switch (msg.type) {
    case 'log': log(msg.text); break;
    case 'load':
      $('engine').textContent = msg.stage === 'read' ? `reading ${mb(msg.bytes)}…` : `uploading ${msg.done}/${msg.total}`;
      break;
    case 'loaded':
      $('engine').textContent = `ready · ${msg.half ? 'f16' : 'f32'} · ${msg.ms} ms`;
      log(`model loaded in ${msg.ms} ms, GPU ${msg.gpuMB} MB${msg.adapter ? `, ${msg.adapter}` : ''}`);
      break;
    case 'step':
      $('s-steps').textContent = msg.n;
      $('s-ms').textContent = `${msg.ms} (median ${msg.medianMs}, host ${msg.hostMs})`;
      $('s-gesture').textContent = `${GESTURES[msg.gesture] ?? msg.gesture} → (${msg.pointer.join(', ')})${msg.usedFovea ? ' fovea' : ''}`;
      $('s-status').textContent = `in progress ${msg.status[0]}, done ${msg.status[1]}, impossible ${msg.status[2]}`;
      break;
    case 'preview': $('preview').src = msg.url; break;
    case 'summary': log(`${msg.steps} steps, median ${msg.medianMs ?? '–'} ms, ${msg.seconds} s`); break;
    case 'ended': log(`ended: ${msg.reason}`); setRunning(false); break;
  }
});

weightsInfo();
send({ to: 'background', type: 'state' }).then(s => setRunning(!!s?.running)).catch(() => {});

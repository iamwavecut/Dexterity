// Cursor overlay injected into the target tab: an arrow (the training-data cursor shape) at the
// position of the virtual pointer. The tab capture records it, so the model sees the cursor the same
// way the reference client's screen capture shows the system cursor.
(() => {
  if (window.__dexterityOverlay) return;
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<svg width="14" height="22" viewBox="-1 -1 14 22" style="position:fixed;left:0;top:0;pointer-events:none;display:none;overflow:visible">
    <polygon points="0,0 0,17 4,13 7,20 9,19 6,12 12,12" fill="#000" stroke="#fff" stroke-width="1" stroke-linejoin="miter"/></svg>`;
  const arrow = root.querySelector('svg');
  const attach = () => (document.documentElement || document).appendChild(host);
  attach();
  window.__dexterityOverlay = true;
  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type !== 'dexter-cursor') return;
    if (!host.isConnected) attach();
    if (msg.hide) { arrow.style.display = 'none'; return; }
    arrow.style.display = 'block';
    arrow.style.transform = `translate(${msg.x - 1}px, ${msg.y - 1}px)`;
  });
})();

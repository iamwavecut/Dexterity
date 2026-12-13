// Only a complete, quoted click command has an exact target. Leave gestures,
// spatial descriptions and commands with additional qualifiers to the model.
export function namedClick(text) {
  const match = /^\s*click\s+(?:on\s+)?(?:the\s+)?(?:"([^"]+)"|“([^”]+)”|«([^»]+)»)(?:\s+(button|link|(?:nav(?:igation)?\s+)?menu(?:\s+(?:row|item))?))?\s*\.?\s*$/i.exec(text);
  if (!match) return null;
  const label = (match[1] || match[2] || match[3]).trim();
  const role = match[4]?.toLowerCase();
  return label ? { kind: 'click', label, role: role?.includes('menu') ? 'menu' : role } : null;
}

// Runs in the isolated world of the top frame. Only coordinates leave the tab.
export function findTarget({ label, role }) {
  const normalize = s => s?.trim().replace(/\s+/g, ' ').toLowerCase();
  const expected = normalize(label);
  const buttons = 'button, input[type=button], input[type=submit], [role=button]';
  const links = 'a[href], [role=link]';
  // Component libraries also render navigation as a class on a generic container.
  const menus = 'nav, aside, menu, [role=navigation], [role=menu], [role=menubar], .nav, .navbar, .navigation, .menu, .sidebar';
  const controls = buttons + ', ' + links + ', [role=menuitem], [role=tab], [onclick]';
  const candidates = new Set(document.querySelectorAll(controls));
  // Custom menu rows often have a click listener on a div and a nested label.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    if (normalize(node.data) !== expected) continue;
    const el = node.parentElement;
    if (!el || el.closest(controls) || getComputedStyle(el).cursor !== 'pointer') continue;
    // Do not match the inner word in a label such as Auto <span>Sync</span>.
    let owner = el;
    while (owner.parentElement && getComputedStyle(owner.parentElement).cursor === 'pointer') owner = owner.parentElement;
    candidates.add(owner);
  }
  let match;
  for (const el of candidates) {
    if (role === 'link' && !el.matches(links)) continue;
    if (role === 'button' && el.matches(links) && !el.matches(buttons)) continue;
    if (role === 'menu' && el.matches(buttons) && !el.closest(menus)) continue;
    const text = el instanceof HTMLInputElement ? el.value : el.innerText;
    if (normalize(text) !== expected && normalize(el.getAttribute('aria-label')) !== expected) continue;
    if (el.closest('[inert], [aria-disabled=true], [aria-hidden=true]') || el.matches(':disabled')) continue;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const box = el.getBoundingClientRect();
    const x = Math.floor(box.left + box.width / 2), y = Math.floor(box.top + box.height / 2);
    const hit = document.elementFromPoint(x, y);
    if (!hit || !el.contains(hit)) continue;
    const owner = hit.closest(controls);
    if (owner && owner !== el) continue;
    if (match) return { error: 'Multiple visible controls match the label.' };
    match = { x, y };
  }
  return match || { error: 'No visible, enabled control matches the label.' };
}

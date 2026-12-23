// Experimental planner for Dexterity: d3.1-nano reads the page as a list of controls and picks one
// action per step. The model answers questions (choice, yes/no) and writes no text, so the text to
// type comes from the goal. Used by bench.mjs (scenarios) and live.mjs (the real extension).
//
// Five rules around the model:
//   parts     the goal is cut into parts, done in order; the run ends only when all of them are done
//   commit    a filled form is not the end while its Save button (or the like) has not been pressed
//   search    a text typed into a search field is followed by Enter
//   approval  a confirmation dialog or a risky button goes to the person, never to the model
//   numbers   the entries of a list carry their position ("item 2 of 3"), and a goal that names a
//             place in a list gets only the entries at that place
// In doubt the person picks one of the best three actions (`choose`); without a person the run stops.
// Doubt is a choice below `doubt`, a second action nearly as likely as the first (`tie`), or a model
// that calls the goal reached while a part of it is still open.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export const RISKY = /\b(delete|remove|erase|unsubscribe|cancel \w+|pay|buy|purchase|check ?out|place (the )?order|send|publish|submit|post|transfer)\b|удал|оплат|купить|оформить|отправ|опублик|отписа/i;
const COMMIT = /^(save|submit|apply|confirm|done|ok|update|create|add|sign in|log in|search|send|invite|go)\b|^(сохран|примен|подтверд|готово|созда|добав|войти|найти|поиск|отправ)/i;
const SEARCH = /search|find|поиск|найти/i;
const DISMISS = /^(cancel|keep\b.*|no|not now|close|back|go back|dismiss|отмена|нет|закрыть|назад|оставить.*)$/i;

// The model behind the planner: { ready, ask(state, questions), close }. `source` is a bundle of
// tools/export_planner.py (*.bin), which runs on the extension's own WebGPU runtime in a page of its
// own, or a directory of the original model, which runs in PyTorch (d3_server.py).
export function startModel(source, python = process.env.PLANNER_PYTHON || 'python3') {
  const model = source.endsWith('.bin') ? webgpuModel(source) : pythonModel(source, python);
  const ask = (state, questions) => {
    if (process.env.PLANNER_LOG) fs.appendFileSync(process.env.PLANNER_LOG, JSON.stringify({ state, questions }) + '\n');
    return model.ask(state, questions);
  };
  return { ready: model.ready.then(() => model.ask('warm-up', { a: { type: 'noul', instructions: 'Is this a warm-up?' } })), ask, close: model.close };
}

function pythonModel(modelDir, python) {
  const child = spawn(python, [fileURLToPath(new URL('d3_server.py', import.meta.url)), modelDir], { stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => { const { value, done } = await lines.next(); if (done) throw new Error('the planner model stopped'); return JSON.parse(value); };
  const ask = async (state, questions) => {
    child.stdin.write(JSON.stringify({ state, questions }) + '\n');
    const reply = await read();
    if (reply.error) throw new Error(reply.error);
    return reply;
  };
  return { ready: read(), ask, close: () => child.kill() };
}

function webgpuModel(file) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const files = { '/': [fileURLToPath(new URL('model.html', import.meta.url)), 'text/html'], '/weights.bin': [path.resolve(file), 'application/octet-stream'], '/tokenizer.json': [path.join(root, '.cache/web/tokenizer.json'), 'application/json'] };
  for (const name of fs.readdirSync(path.join(root, 'runtime/src'))) files[`/runtime/src/${name}`] = [path.join(root, 'runtime/src', name), 'text/javascript'];
  const server = http.createServer((req, res) => {
    const [name, type] = files[req.url] ?? [];
    if (!name) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': type, 'content-length': fs.statSync(name).size });
    fs.createReadStream(name).pipe(res);
  });
  const open = (async () => {
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const browser = await chromium.launch({ channel: 'chrome', headless: true }), page = await browser.newPage();
    try {
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.waitForFunction(() => window.planner, null, { timeout: 120000 });
      const state = await page.evaluate(() => window.planner.state);
      if (state.error) throw new Error(state.error);
    } catch (e) { await browser.close(); server.close(); throw e; }
    return { browser, page };
  })();
  open.catch(() => {}); // `ready` reports it
  return {
    ready: open,
    ask: async (state, questions) => (await open).page.evaluate(([s, q]) => window.planner.ask(s, q), [state, questions]),
    close: async () => { server.close(); await (await open.catch(() => null))?.browser.close(); },
  };
}

// Cut the goal at commas and conjunctions outside quotes.
export function splitGoal(goal) {
  const quotes = [];
  const parts = goal.replace(/"[^"]*"/g, q => `\u0001${quotes.push(q) - 1}\u0001`)
    .split(/\s*(?:,\s*(?:and\s+)?(?:then\s+)?|\s+and\s+(?:then\s+)?|\s+then\s+|,?\s+(?:а\s+)?(?:потом|затем)\s+|\s+и\s+)\s*/i)
    .map(p => p.replace(/^(?:потом|затем|then)\s+/i, '').replace(/\u0001(\d+)\u0001/g, (_, i) => quotes[i]).trim()).filter(Boolean);
  return parts.length ? parts : [goal];
}

// The text a goal gives to type: quoted strings, e-mail addresses, web addresses.
export const textsOf = goal => [...new Set([...goal.matchAll(/"([^"]+)"|(\S+@\S+\.\w+)/g)].map(m => m[1] || m[2]))];

// The place in a list that a text names ("the second result", "третье письмо"), or 0.
const ORDINALS = [/\bfirst\b|(^|\s)перв(ый|ая|ое|ую|ого|ой)(?=\s|$)/i, /\bsecond\b|(^|\s)втор(ой|ая|ое|ую|ого)(?=\s|$)/i, /\bthird\b|(^|\s)трет(ий|ья|ье|ью|ьего|ьей)(?=\s|$)/i, /\bfourth\b|(^|\s)четв[её]рт(ый|ая|ое|ую|ого|ой)(?=\s|$)/i, /\bfifth\b|(^|\s)пят(ый|ая|ое|ую|ого|ой)(?=\s|$)/i];
export const ordinalOf = text => ORDINALS.findIndex(r => r.test(text.replace(/"[^"]*"/g, ''))) + 1;

// Controls of the page in order, from the top of the view to `reach` views below it (the caller
// scrolls to a control that is not in view), or the whole page. Each gets data-planner=<index> for the caller.
export const observe = (page, { reach = 3, limit = 120, whole = false } = {}) => page.evaluate(({ reach, limit, whole }) => {
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const shown = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 3 && r.height > 3 && (whole || (r.top < innerHeight * reach - 4 && r.bottom > 4)) && r.left < innerWidth && r.right > 0 && s.visibility !== 'hidden' && s.opacity !== '0'; };
  const onTop = e => { const r = e.getClientRects()[0] ?? e.getBoundingClientRect(); if (r.top > innerHeight - 4 || r.bottom < 4) return true; const x = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)), y = Math.min(innerHeight - 1, Math.max(0, r.top + r.height / 2)), hit = e.getRootNode().elementFromPoint(x, y); return !!hit && (e.contains(hit) || hit.contains(e) || e.labels?.[0]?.contains(hit)); };
  const query = 'button,a[href],input:not([type=hidden]),select,textarea,[contenteditable=true],[role=button],[role=link],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=option]';
  // Elements of the page in order, with those inside open shadow roots.
  const all = root => [...root.querySelectorAll('*')].flatMap(e => (e.shadowRoot ? [e, ...all(e.shadowRoot)] : [e]));
  const page = all(document.body);
  page.forEach(e => e.removeAttribute('data-planner'));
  const dialog = page.filter(e => e.matches('dialog[open],[role=dialog],[role=alertdialog]') && shown(e)).at(-1);
  const nodes = (dialog ? all(dialog) : page).filter(e => e.matches(query)).filter(e => !e.disabled && shown(e) && onTop(e)).slice(0, whole ? undefined : limit);
  // Position in a list: the nearest ancestor that has two or more siblings of the same tag and class with a control.
  const position = e => { for (let n = e; n && n !== document.body; n = n.parentElement) { const same = [...(n.parentElement?.children ?? [])].filter(s => s.tagName === n.tagName && s.className === n.className && (s.matches(query) || s.querySelector(query))); if (same.length > 1 && (n !== e || /^(A|LI)$/.test(n.tagName))) return [same.indexOf(n) + 1, same.length, n]; } return null; };
  const list = {
    title: clean(document.title).slice(0, 100), url: location.href, dialog: !!dialog,
    text: clean((dialog || document.querySelector('main') || document.body).innerText).slice(0, 500),
    controls: nodes.map((e, i) => {
      e.dataset.planner = i;
      const type = e.tagName === 'INPUT' ? e.type : '', role = (e.getAttribute('role') || ({ BUTTON: 'button', A: 'link', SELECT: 'dropdown', TEXTAREA: 'textbox', INPUT: /^(checkbox|radio)$/.test(type) ? type : /^(submit|button|image|reset)$/.test(type) ? 'button' : 'textbox' }[e.tagName] ?? 'textbox')).replace(/^(searchbox|combobox)$/, m => (e.matches('input,textarea') ? 'textbox' : m));
      const name = clean(e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.placeholder || e.innerText || (role === 'button' && e.value) || e.title || e.querySelector('img')?.alt).slice(0, 80);
      const at = position(e), around = clean(at?.[2].innerText).slice(0, 70);
      const value = role === 'textbox' ? (type === 'password' ? '•'.repeat(e.value.length) : clean(e.value ?? e.innerText)) : null, checked = /checkbox|radio|switch/.test(role) ? e.checked ?? e.getAttribute('aria-checked') === 'true' : null;
      const r = e.getBoundingClientRect();
      return { i, role, name, href: e.href || '', search: type === 'search' || role === 'searchbox', below: r.top > innerHeight - 8, value, checked, position: at && [at[0], at[1]], around: around === name ? '' : around, box: [r.x, r.y, r.width, r.height].map(Math.round) };
    }).filter(c => c.name || c.role === 'textbox'),
  };
  // Two links to one address (a picture and its title) are one choice, or they split its probability.
  const seen = new Set();
  list.controls = list.controls.filter(c => { const key = c.role === 'link' && c.href && !c.href.endsWith('#') && c.name ? c.href : null; if (key && seen.has(key)) return false; if (key) seen.add(key); return true; });
  // The text around a link tells apart links of one name; elsewhere it is noise.
  const count = {};
  for (const c of list.controls) count[c.role + c.name] = (count[c.role + c.name] ?? 0) + 1;
  for (const c of list.controls) if (c.role === 'link' && count[c.role + c.name] === 1) c.around = '';
  return list;
}, { reach, limit, whole });

const label = c => `${c.role} "${c.name}"`;
const describe = c => label(c) + (c.position ? `, item ${c.position[0]} of ${c.position[1]}` : '') + (c.around ? ` ("${c.around}")` : '') + (c.checked === null ? '' : c.checked ? ' [on]' : ' [off]') + (c.value === null ? '' : ` [value: "${c.value}"]`);

export class Planner {
  constructor(goal, { ask, approve, scroll = false, threshold = 0.5, doubt = 0.2, choose = null, tie = 0.6 }) {
    Object.assign(this, { goal, ask, approve, scroll, threshold, doubt, choose, tie, parts: splitGoal(goal), texts: textsOf(goal), history: [], refused: new Set(), doneParts: new Set(), seen: new Map(), retried: new Set(), unsaved: false });
  }

  // The next action for this page: { kind: click|type|scroll|done|stop|moved, control?, text?, ... }.
  async next(view) {
    const { controls } = view;
    const dismiss = controls.filter(c => c.role === 'button' && DISMISS.test(c.name)), risky = controls.filter(c => c.role === 'button' && RISKY.test(c.name) && !DISMISS.test(c.name));
    if (dismiss.length === 1 && risky.length === 1 && (view.dialog || controls.length <= 4)) {
      const yes = await this.approve(risky[0].name, view.text);
      return this.#take({ kind: 'click', control: yes ? risky[0] : dismiss[0], by: 'person', approved: yes, ms: 0 });
    }
    const signature = view.url.replace(/[?#]+$/, '') + view.text + controls.map(describe).join('|');
    const actions = controls.flatMap(c => this.#actionsFor(c, controls));
    if (this.scroll) actions.push({ kind: 'scroll', d: 'scroll down to see more of the page' });
    // An action that left the page as it was is not offered on the same page again.
    const open = actions.filter(a => !this.refused.has(a.d) && !this.seen.get(signature)?.has(a.d));
    if (!open.length) return { kind: 'stop', reason: 'nothing left to try' };
    const state = `Page: ${view.title}\nPage text: ${view.text}\nForm fields: ${controls.filter(c => c.value !== null || c.checked !== null).map(describe).join('; ') || 'none'}\nActions already done:\n${this.history.map((h, k) => `${k + 1}. ${h}`).join('\n') || 'none'}`;
    // First what is done, then what to do: the choice needs the current list of parts.
    let ms = 0;
    const p = {}, checks = {};
    if (this.parts.length > 1 && this.history.length) for (const [k, part] of this.parts.entries()) if (!this.doneParts.has(k)) checks[k] = { type: 'noul', instructions: `The user's goal: ${this.goal}. One part of it: ${part}. Do the actions already done include this part?` };
    if (Object.keys(checks).length) {
      const reply = await this.ask(state, checks);
      ms += reply.ms;
      for (const k of Object.keys(checks)) { p[k] = reply.answers[k].noul; if (p[k] > this.threshold) this.doneParts.add(Number(k)); }
    }
    const left = this.parts.filter((_, k) => !this.doneParts.has(k));
    const finish = { kind: 'done', d: 'nothing more to do: the goal is already fully reached' };
    // "The second book": of the lists with three or more entries, only their second entries are offered.
    const ordinal = ordinalOf(this.parts.length > 1 ? left[0] ?? '' : this.goal);
    const inPlace = a => !ordinal || !a.control?.position || a.control.position[1] < 3 || a.control.position[0] === ordinal;
    const all = [...open.filter(inPlace), finish];
    const instructions = `The user's goal: ${this.goal}.${this.parts.length > 1 && left.length ? ` Its parts in order: ${this.parts.map((t, k) => `${k + 1}) ${t} (${this.doneParts.has(k) ? 'done' : t === left[0] ? 'do this now' : 'later'})`).join('; ')}.` : ''} Which action should be done next?`;
    const choice = list => ({ type: 'choice', instructions, criteria: Object.fromEntries(list.map((a, k) => [String(k), a.d])) });
    const rank = (list, answer) => Object.entries(answer.probabilities).map(([k, v]) => ({ ...list[k], p: v })).sort((a, b) => b.p - a.p);
    const reply = await this.ask(state, { next: choice(all) });
    ms += reply.ms;
    const ranked = rank(all, reply.answers.next);
    let best = ranked[0];
    const allParts = this.parts.length === 1 || this.doneParts.size === this.parts.length;
    if (best.kind === 'done' && (!allParts || !this.history.length)) best = ranked.find(a => a.kind !== 'done');
    const sure = Math.min(best.p, ranked[0].p);
    if (best.kind === 'done' && this.unsaved) best = ranked.find(a => a.kind === 'click' && a.control.role === 'button' && COMMIT.test(a.control.name)) ?? best;
    const info = { ms, parts: p, top: ranked.slice(0, 3).map(a => [a.d, +a.p.toFixed(2)]) };
    if (this.choose) {
      const others = ranked.filter(a => a !== ranked[0]), vetoed = ranked[0].kind === 'done' && best !== ranked[0] && this.history.length;
      const rivals = vetoed || !this.history.length ? others.filter(a => a.kind !== 'done') : others;
      const tied = (rivals[0]?.p ?? 0) > this.tie * ranked[0].p;
      const missing = vetoed && !allParts;
      if (sure < this.doubt || tied || missing) {
        const pool = this.history.length ? ranked : ranked.filter(a => a.kind !== 'done');
        const shown = pool.slice(0, 3), answer = await this.choose(shown, view);
        if (answer === 'moved') return { kind: 'moved', ...info };
        // an index of `shown`, or { control } when the person showed it on the page
        const wanted = answer?.control ? this.#actionsFor(answer.control, controls)[0] : shown[answer];
        if (!wanted) return { kind: 'stop', reason: answer === 'stop' ? 'stopped by the person' : 'no action for this control', ...info };
        const picked = { ...wanted, by: 'person', approved: true };
        if (picked.kind === 'done') return { ...picked, ...info };
        return this.#commit(signature, { ...picked, ...info });
      }
    }
    if (best.kind === 'done') return { ...best, ...info };
    if (sure < this.doubt) return { kind: 'stop', reason: `not sure what to do next (${best.d}, ${Math.round(best.p * 100)}%)`, ...info };
    if (best.kind === 'click' && best.control.role === 'button' && RISKY.test(best.control.name)) {
      if (!await this.approve(best.control.name, view.text)) { this.refused.add(best.d); return this.next(view); }
      best.approved = true;
    }
    return this.#commit(signature, { ...best, ...info });
  }

  // A field takes each text of the goal that no field holds yet; anything else takes a click.
  #actionsFor(c, controls) {
    if (c.role !== 'textbox') return [{ kind: 'click', control: c, d: `click ${describe(c)}` }];
    const held = text => controls.some(o => o.value === text || (o.value && /^•+$/.test(o.value) && o.value.length === text.length));
    return this.texts.filter(t => !held(t)).map(text => ({ kind: 'type', control: c, text, enter: SEARCH.test(c.name) || c.search, d: `type "${text}" into ${describe(c)}` }));
  }

  #commit(signature, action) {
    if (!this.seen.has(signature)) this.seen.set(signature, new Set());
    this.seen.get(signature).add(action.d);
    this.last = { signature, d: action.d };
    return this.#take(action);
  }

  // The caller could not perform the last action: note it in the history and offer the action once more.
  failed(note) {
    this.history[this.history.length - 1] += ` (${note})`;
    const { signature, d } = this.last ?? {};
    if (d === undefined || this.retried.has(signature + d)) return;
    this.retried.add(signature + d);
    this.seen.get(signature).delete(d);
  }

  #take(action) {
    const c = action.control;
    if (action.enter) this.unsaved = false;
    else if (action.kind === 'type' || c?.checked != null) this.unsaved = true;
    else if (c && COMMIT.test(c.name)) this.unsaved = false;
    this.history.push(action.kind === 'scroll' ? 'scrolled down' : action.kind === 'type' ? `typed "${action.text}" into ${label(c)}${action.enter ? ' and pressed Enter' : ''}` : `clicked ${label(c)}${c.position ? `, item ${c.position[0]} of ${c.position[1]}` : ''}${c.around && !c.around.startsWith(c.name) ? ` ("${c.around}")` : ''}`);
    return action;
  }
}

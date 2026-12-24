// Byte-level BPE tokenizer for the Qwen3.5 vocabulary (tokenizer.json of the Dexter processor):
// NFC normalization, the Qwen pre-tokenizer split, GPT-2 byte-to-unicode mapping, ranked merges.
// Data comes from tools/export_tokenizer.py: { vocab: [token strings by id], merges: ["a b", ...],
// added: [[id, content], ...] }.

const SPLIT = /(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\r\n\p{L}\p{N}]?[\p{L}\p{M}]+|\p{N}| ?[^\s\p{L}\p{M}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu;

function byteToUnicode() {
  const bs = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!bs.includes(b)) { bs.push(b); cs.push(256 + n); n++; }
  }
  const map = new Array(256);
  bs.forEach((b, i) => { map[b] = String.fromCodePoint(cs[i]); });
  return map;
}

// Text from outside (a page, a command): the special tokens of a prompt that are written in it stay text.
export const plainText = s => s.replace(/<(?=\|\w+\|>|\/?(?:think|tool_call|tool_response)>)/g, '< ');

export class Tokenizer {
  constructor({ vocab, merges, added = [] }) {
    this.ids = new Map(vocab.map((t, i) => [t, i]));
    this.ranks = new Map(merges.map((m, i) => [m, i]));
    this.added = added.slice().sort((a, b) => b[1].length - a[1].length);
    this.bytes = byteToUnicode();
    this.encoder = new TextEncoder();
    this.cache = new Map();
  }

  static async fetch(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return new Tokenizer(await response.json());
  }

  bpe(word) {
    const hit = this.cache.get(word);
    if (hit) return hit;
    let parts = Array.from(word);
    while (parts.length > 1) {
      let best = -1, bestRank = Infinity;
      for (let i = 0; i < parts.length - 1; i++) {
        const r = this.ranks.get(parts[i] + ' ' + parts[i + 1]);
        if (r !== undefined && r < bestRank) { bestRank = r; best = i; }
      }
      if (best < 0) break;
      const a = parts[best], b = parts[best + 1];
      const next = [];
      for (let i = 0; i < parts.length; i++) {
        if (i < parts.length - 1 && parts[i] === a && parts[i + 1] === b) { next.push(a + b); i++; }
        else next.push(parts[i]);
      }
      parts = next;
    }
    const ids = parts.map(p => {
      const id = this.ids.get(p);
      if (id === undefined) throw new Error(`token ${JSON.stringify(p)} is not in the vocabulary`);
      return id;
    });
    this.cache.set(word, ids);
    return ids;
  }

  encodePlain(text, out) {
    for (const m of text.matchAll(SPLIT)) {
      const mapped = Array.from(this.encoder.encode(m[0]), b => this.bytes[b]).join('');
      out.push(...this.bpe(mapped));
    }
  }

  // Token ids without special tokens; added tokens written literally in the text are matched.
  encode(text) {
    const out = [];
    let rest = text.normalize('NFC');
    while (rest.length) {
      let at = -1, hit = null;
      for (const [id, content] of this.added) {
        const i = rest.indexOf(content);
        if (i >= 0 && (at < 0 || i < at)) { at = i; hit = [id, content]; }
      }
      if (!hit) { this.encodePlain(rest, out); break; }
      if (at > 0) this.encodePlain(rest.slice(0, at), out);
      out.push(hit[0]);
      rest = rest.slice(at + hit[1].length);
    }
    return out;
  }

  // Token ids, and how many of the first tokens lie before character `end` of the text as a whole. A
  // token across that position does not count.
  encodeSplit(text, end) {
    const ids = this.encode(text), limit = this.encoder.encode(text.slice(0, end).normalize('NFC')).length;
    const special = new Map(this.added);
    this.tokens ??= new Map(Array.from(this.ids, ([token, id]) => [id, token]));
    // A character of a vocabulary token stands for one byte.
    let bytes = 0, count = 0;
    for (const id of ids) {
      bytes += special.has(id) ? this.encoder.encode(special.get(id)).length : this.tokens.get(id).length;
      if (bytes > limit) break;
      count++;
    }
    return { ids, count };
  }
}

// Reader for the tensor bundle format written by tools/bundle.py.
// Layout: "DXTBNDL1", uint32 header length, JSON header, padding to 64, arrays at header offsets.

const MAGIC = 'DXTBNDL1';
const ALIGN = 64;
const ARRAYS = { f32: Float32Array, f16: Uint16Array, i32: Int32Array, u32: Uint32Array, u8: Uint8Array, i8: Int8Array, u16: Uint16Array };

export function parseBundleHeader(bytes) {
  const magic = new TextDecoder().decode(bytes.subarray(0, 8));
  if (magic !== MAGIC) throw new Error('not a tensor bundle');
  const length = new DataView(bytes.buffer, bytes.byteOffset + 8, 4).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + length)));
  const start = Math.ceil((12 + length) / ALIGN) * ALIGN;
  return { ...header, start };
}

export class Bundle {
  constructor(buffer) {
    this.bytes = new Uint8Array(buffer);
    const header = parseBundleHeader(this.bytes);
    this.tensors = header.tensors;
    this.meta = header.meta;
    this.start = header.start;
  }

  // The exporter puts the long-lived embedding table last. Read those
  // tensors separately so the rest of the file can be collected after upload.
  static async fromFile(file) {
    const head = await file.slice(0, 256 * 1024).arrayBuffer();
    const length = 12 + new DataView(head).getUint32(8, true);
    if (length > head.byteLength) return new Bundle(await file.arrayBuffer());
    const header = new Bundle(head);
    const data = header.meta.codec?.embedding?.data;
    if (!data) return new Bundle(await file.arrayBuffer());
    const names = new Set([data.bits, data.scale]);
    const start = Math.min(...Array.from(names, n => header.entry(n).offset));
    if (Object.entries(header.tensors).some(([n, e]) => !names.has(n) && e.offset + e.nbytes > start)) {
      return new Bundle(await file.arrayBuffer());
    }
    const [main, ...tables] = await Promise.all([
      file.slice(0, header.start + start).arrayBuffer(),
      ...Array.from(names, n => {
        const { offset, nbytes } = header.entry(n);
        const begin = header.start + offset;
        return file.slice(begin, begin + nbytes).arrayBuffer();
      }),
    ]);
    header.bytes = new Uint8Array(main);
    header.separate = new Map(Array.from(names, (n, i) => {
      if (tables[i].byteLength !== header.entry(n).nbytes) throw new Error(`truncated tensor: ${n}`);
      return [n, new Uint8Array(tables[i])];
    }));
    return header;
  }

  static async fetch(url, onProgress) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    if (!onProgress || !response.body) return new Bundle(await response.arrayBuffer());
    const total = Number(response.headers.get('content-length')) || 0;
    const reader = response.body.getReader();
    const out = new Uint8Array(total || 0);
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total) out.set(value, received); else chunks.push(value);
      received += value.byteLength;
      onProgress(received, total);
    }
    if (total) return new Bundle(out.buffer);
    const joined = new Uint8Array(received);
    let at = 0;
    for (const c of chunks) { joined.set(c, at); at += c.byteLength; }
    return new Bundle(joined.buffer);
  }

  has(name) { return name in this.tensors; }

  entry(name) {
    const e = this.tensors[name];
    if (!e) throw new Error(`bundle has no tensor ${name}`);
    return e;
  }

  // Raw bytes of a tensor (no copy).
  bytesOf(name) {
    if (this.separate?.has(name)) return this.separate.get(name);
    const e = this.entry(name);
    return this.bytes.subarray(this.start + e.offset, this.start + e.offset + e.nbytes);
  }

  // Typed view of a tensor; copies when the offset is not aligned for the element size.
  get(name) {
    const e = this.entry(name);
    const Ctor = ARRAYS[e.dtype];
    const bytes = this.bytesOf(name);
    if (bytes.byteLength !== e.nbytes) throw new Error(`truncated tensor: ${name}`);
    if (bytes.byteOffset % Ctor.BYTES_PER_ELEMENT === 0) return new Ctor(bytes.buffer, bytes.byteOffset, e.nbytes / Ctor.BYTES_PER_ELEMENT);
    return new Ctor(bytes.slice().buffer);
  }

  shape(name) { return this.entry(name).shape; }
  dtype(name) { return this.entry(name).dtype; }
}

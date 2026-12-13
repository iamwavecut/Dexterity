import assert from 'node:assert/strict';
import test from 'node:test';
import { Bundle } from '../runtime/src/bundle.js';
import { RowTable } from '../runtime/src/codec.js';

function fixture(trailingTensor) {
  const embedding = { rows: 1, cols: 256, bits: 3, L: 2, seed: 0, lut: 'lut', data: { bits: 'tokens', scale: 'scale' } };
  const tensors = {
    lut: { dtype: 'f32', offset: 0, nbytes: 16 },
    tokens: { dtype: 'u32', offset: 64, nbytes: 96 },
    scale: { dtype: 'f16', offset: 192, nbytes: 2 },
  };
  if (trailingTensor) tensors.extra = { dtype: 'u8', offset: 256, nbytes: 1 };
  const header = new TextEncoder().encode(JSON.stringify({ tensors, meta: { codec: { embedding } } }));
  const prefix = new Uint8Array(Math.ceil((12 + header.length) / 64) * 64);
  prefix.set(new TextEncoder().encode('DXTBNDL1'));
  new DataView(prefix.buffer).setUint32(8, header.length, true);
  prefix.set(header, 12);
  const bytes = new Uint8Array(trailingTensor ? 257 : 194);
  new Float32Array(bytes.buffer, 0, 4).set([1, 2, 3, 4]);
  bytes.fill(19, 64, 160);
  new DataView(bytes.buffer).setUint16(192, 0x3c00, true);
  if (trailingTensor) bytes[256] = 42;
  return new Blob([prefix, bytes]);
}

for (const trailing of [false, true]) {
  test(trailing ? 'a tensor after the table keeps the contiguous layout' : 'the embedding table loads separately', async () => {
    const file = fixture(trailing);
    const original = new Bundle(await file.arrayBuffer());
    const loaded = await Bundle.fromFile(file);
    for (const name of Object.keys(original.tensors)) assert.deepEqual(loaded.get(name), original.get(name));
    const spec = loaded.meta.codec.embedding;
    assert.equal(loaded.bytes.buffer === loaded.get(spec.data.bits).buffer, trailing);
    const table = new RowTable(loaded, spec);
    assert.deepEqual(table.row(0), new RowTable(original, spec).row(0));
    for (const view of [table.words, table.scale, table.lut]) assert.notEqual(view.buffer, loaded.bytes.buffer);
    if (!trailing) assert.equal(table.words.buffer, loaded.get(spec.data.bits).buffer);
  });
}

test('a short embedding file fails before any row lookup', async () => {
  const file = fixture(false);
  await assert.rejects(Bundle.fromFile(file.slice(0, -1)), /truncated tensor/);
});

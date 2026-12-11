// Seeded randomized permuted block-Hadamard rotation (RPBH); the same tables as tools/rotation.py.
// One round: y = FWHT_blocks(signs * x[perm]) / sqrt(block). A second round runs first when the
// block (largest power of two dividing dim) is below 512 and below dim.

const TWO_ROUNDS_BELOW = 512;
const SECOND_ROUND_SEED = 0x5BD1E995;

export function seedState(seed, dim) {
  return ((Math.imul(seed, 0x9E3779B1) ^ Math.imul(dim, 0x85EBCA77) ^ 0x6A09E667) >>> 0) || 1;
}

export function blockSize(dim) { return dim & -dim; }

export function roundTables(dim, seed) {
  let x = seedState(seed, dim);
  const next = () => {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    return x;
  };
  const perm = new Uint32Array(dim);
  for (let i = 0; i < dim; i++) perm[i] = i;
  for (let i = dim - 1; i > 0; i--) {
    const j = next() % (i + 1);
    const t = perm[i]; perm[i] = perm[j]; perm[j] = t;
  }
  const signs = new Float32Array(dim);
  for (let i = 0; i < dim; i++) signs[i] = next() & 1 ? 1 : -1;
  const inverse = new Uint32Array(dim);
  for (let k = 0; k < dim; k++) inverse[perm[k]] = k;
  return { dim, seed, block: blockSize(dim), perm, signs, inverse };
}

// Rounds in application order (x -> x R applies rounds[0] first).
export function rotationRounds(dim, seed) {
  const block = blockSize(dim);
  const rounds = [roundTables(dim, seed)];
  if (block < Math.min(dim, TWO_ROUNDS_BELOW)) rounds.unshift(roundTables(dim, seed + SECOND_ROUND_SEED));
  return rounds;
}

function fwhtInPlace(v, offset, n) {
  for (let h = 1; h < n; h *= 2) {
    for (let i = 0; i < n; i += 2 * h) {
      for (let j = i; j < i + h; j++) {
        const a = v[offset + j], b = v[offset + j + h];
        v[offset + j] = a + b; v[offset + j + h] = a - b;
      }
    }
  }
}

// Inverse rotation of one vector (CPU; used for embedding rows).
export function rotateBack(x, rounds) {
  let v = Float32Array.from(x);
  for (let r = rounds.length - 1; r >= 0; r--) {
    const { dim, block, signs, inverse } = rounds[r];
    const norm = 1 / Math.sqrt(block);
    for (let b = 0; b < dim; b += block) fwhtInPlace(v, b, block);
    const out = new Float32Array(dim);
    for (let k = 0; k < dim; k++) { const i = inverse[k]; out[k] = v[i] * signs[i] * norm; }
    v = out;
  }
  return v;
}

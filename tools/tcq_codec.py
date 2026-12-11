"""Trellis-coded weight codec: encoder, bit packing, and a reference decoder.

Encoding of a weight W [rows, cols]:
  1. rotate:  Wr = Uout^T W Vin with seeded RPBH rotations (tools/rotation.py); one-sided coding
     (embeddings) skips Uout so rows stay independent;
  2. scale:   s[r] = RMS of row r of Wr, rounded to float16; X = Wr / s;
  3. code:    X is cut into blocks of 16 columns and each block into 16x16 tiles; every tile, read
     row-major, is one trellis sequence of 256 values (tools/trellis.py, LUT of 2^L Gaussian
     values). With a Hessian the blocks are coded left to right and each block's error is fed into
     the remaining columns (LDLQ / GPTQ order with the upper Cholesky factor of H^-1).

Bitstream: sequences in block-major order (block b, then tile i), each L bits of the first state
followed by K bits per later value (the bits shifted into the state), packed without padding,
least significant bit first, into little-endian uint32 words.
Decoding: s = first L bits; s_t = ((s_{t-1} << K) | next K bits) mod 2^L; value = lut[s_t] * s[row].
"""

from __future__ import annotations

import numpy as np
import torch

import trellis
from rotation import Rotation
from trellis import gaussian_lut

try:  # Metal kernel on Apple silicon; torch (CUDA or CPU) elsewhere
    import trellis_mlx
except ImportError:
    trellis_mlx = None

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"


def viterbi_rows(X: np.ndarray, lut: np.ndarray, L: int, K: int) -> tuple[np.ndarray, np.ndarray]:
    if trellis_mlx is not None:
        return trellis_mlx.quantize_rows(X, lut, L, K)
    deq, states = trellis.quantize_rows(torch.from_numpy(X).to(DEVICE), torch.from_numpy(lut).to(DEVICE), L, K)
    return deq.cpu().numpy(), states.cpu().numpy().astype(np.uint32)

TILE = 16
SEQ = TILE * TILE


class Identity:
    def to(self, W):
        return W

    def back(self, W):
        return W


def damped_inverse_factor(H: torch.Tensor, damp: float = 0.01) -> torch.Tensor:
    """Upper Cholesky factor of the damped inverse Hessian."""
    cols = H.shape[0]
    mean = torch.diagonal(H).mean()
    eye = torch.eye(cols, dtype=H.dtype)
    for level in (damp, damp * 10, damp * 100, 1.0):
        L, info = torch.linalg.cholesky_ex(H + level * mean * eye)
        if info == 0:
            U, info = torch.linalg.cholesky_ex(torch.cholesky_inverse(L), upper=True)
            if info == 0:
                return U
    raise torch.linalg.LinAlgError("Hessian not positive definite")


def encode(W: torch.Tensor, H: torch.Tensor | None, bits: int, L: int = 12, two_sided: bool = True,
           seed_in: int = 0, seed_out: int = 1, lut: np.ndarray | None = None) -> dict:
    """Codes and the dequantized weight (original basis) of W [rows, cols]."""
    rows, cols = W.shape
    if rows % TILE or cols % TILE:
        raise ValueError(f"shape {tuple(W.shape)} is not a multiple of {TILE}")
    vin = Rotation(cols, seed_in)
    vout = Rotation(rows, seed_out) if two_sided else Identity()
    Wr = vout.to(vin.to(W.float()).T.contiguous()).T.contiguous()
    scale = Wr.square().mean(dim=1).sqrt().to(torch.float16).to(torch.float32).clamp_min(1e-8)
    X = Wr / scale[:, None]
    lut = gaussian_lut(L).numpy() if lut is None else lut
    states = []

    def code(block: torch.Tensor) -> torch.Tensor:
        tiles = block.reshape(rows // TILE, TILE, TILE).reshape(rows // TILE, SEQ).numpy()
        deq, s = viterbi_rows(tiles, lut, L, bits)
        states.append(s)
        return torch.from_numpy(deq).reshape(rows, TILE)

    if H is None:
        Q = torch.cat([code(X[:, b:b + TILE]) for b in range(0, cols, TILE)], dim=1)
    else:
        Hr = vin.hessian(H.float())
        dead = torch.diagonal(Hr) <= 0
        Hr[dead, dead] = 1
        U = damped_inverse_factor(Hr)
        X = X.clone()
        Q = torch.empty_like(X)
        for b in range(0, cols, TILE):
            e = b + TILE
            Q[:, b:e] = code(X[:, b:e])
            if e < cols:
                E = torch.linalg.solve_triangular(U[b:e, b:e], X[:, b:e] - Q[:, b:e], upper=True, left=False)
                X[:, e:] -= E @ U[b:e, e:]
    deq = vin.back(vout.back((Q * scale[:, None]).T.contiguous()).T.contiguous())
    return {
        "deq": deq,
        "states": np.concatenate(states, axis=0).astype(np.uint32),  # [blocks * rows/16, 256]
        "scale": scale.numpy().astype(np.float16),
        "rows": rows, "cols": cols, "bits": bits, "L": L,
        "seed_in": seed_in, "seed_out": seed_out if two_sided else None,
    }


def bits_per_sequence(L: int, K: int) -> int:
    return L + (SEQ - 1) * K


def pack(states: np.ndarray, L: int, K: int) -> np.ndarray:
    """uint32 words of the bitstream for states [n, 256]."""
    n = states.shape[0]
    per = bits_per_sequence(L, K)
    fields = np.concatenate([states[:, :1], states[:, 1:] & ((1 << K) - 1)], axis=1).astype(np.uint64)
    widths = np.array([L] + [K] * (SEQ - 1), dtype=np.int64)
    starts = (np.arange(n, dtype=np.int64)[:, None] * per + np.concatenate([[0], np.cumsum(widths)[:-1]])[None, :]).ravel()
    values = fields.ravel()
    nbits = n * per
    words = np.zeros((nbits + 63) // 32 + 1, dtype=np.uint64)
    word, shift = starts >> 5, (starts & 31).astype(np.uint64)
    shifted = values << shift
    np.add.at(words, word, shifted & 0xFFFFFFFF)
    np.add.at(words, word + 1, shifted >> np.uint64(32))
    return words[: (nbits + 31) // 32].astype(np.uint32)


def unpack(words: np.ndarray, n: int, L: int, K: int) -> np.ndarray:
    per = bits_per_sequence(L, K)
    w = np.concatenate([words.astype(np.uint64), np.zeros(2, dtype=np.uint64)])
    widths = np.array([L] + [K] * (SEQ - 1), dtype=np.int64)
    starts = np.arange(n, dtype=np.int64)[:, None] * per + np.concatenate([[0], np.cumsum(widths)[:-1]])[None, :]
    word, shift = starts >> 5, (starts & 31).astype(np.uint64)
    pair = w[word] | (w[word + 1] << np.uint64(32))
    fields = (pair >> shift) & ((np.uint64(1) << widths.astype(np.uint64)[None, :]) - np.uint64(1))
    states = np.empty((n, SEQ), dtype=np.uint64)
    mask = np.uint64((1 << L) - 1)
    states[:, 0] = fields[:, 0]
    for t in range(1, SEQ):
        states[:, t] = ((states[:, t - 1] << np.uint64(K)) | fields[:, t]) & mask
    return states.astype(np.uint32)


def decode(words: np.ndarray, scale: np.ndarray, rows: int, cols: int, bits: int, L: int,
           seed_in: int, seed_out: int | None, lut: np.ndarray) -> torch.Tensor:
    """Reference decoder: weight [rows, cols] float32 in the original basis."""
    n = rows * cols // SEQ
    states = unpack(words, n, L, bits)
    vals = lut[states].reshape(cols // TILE, rows // TILE, TILE, TILE)  # [block, tile, r, c]
    Q = torch.from_numpy(vals.transpose(1, 2, 0, 3).reshape(rows, cols).astype(np.float32))
    Q = Q * torch.from_numpy(scale.astype(np.float32))[:, None]
    vin = Rotation(cols, seed_in)
    vout = Rotation(rows, seed_out) if seed_out is not None else Identity()
    return vin.back(vout.back(Q.T.contiguous()).T.contiguous())


def encode_rows(E: torch.Tensor, bits: int, L: int = 12, seed: int = 0, lut: np.ndarray | None = None) -> dict:
    """Row-independent coding of a lookup table E [n, dim] (token embeddings): rotate each row
    (input-side RPBH), scale it by its RMS, and code it as dim/256 contiguous sequences, so one row
    decodes from its own dim/256 sequences (sequence index = row * dim/256 + chunk)."""
    n, dim = E.shape
    if dim % SEQ:
        raise ValueError(f"row length {dim} is not a multiple of {SEQ}")
    rot = Rotation(dim, seed)
    lut = gaussian_lut(L).numpy() if lut is None else lut
    states = np.empty((n * dim // SEQ, SEQ), dtype=np.uint32)
    scales = np.empty(n, dtype=np.float16)
    err = total = 0.0
    step = 16384
    for i in range(0, n, step):
        R = rot.to(E[i:i + step].float())
        s = R.square().mean(dim=1).sqrt().to(torch.float16).to(torch.float32).clamp_min(1e-8)
        X = (R / s[:, None]).reshape(-1, SEQ).numpy()
        deq, st = viterbi_rows(X, lut, L, bits)
        states[i * dim // SEQ:(i + R.shape[0]) * dim // SEQ] = st
        scales[i:i + R.shape[0]] = s.numpy().astype(np.float16)
        D = torch.from_numpy(deq).reshape(R.shape) * s[:, None] - R
        err += float(D.square().sum())
        total += float(R.square().sum())
    return {"states": states, "scale": scales, "rows": n, "cols": dim, "bits": bits, "L": L, "seed": seed,
            "rel_mse": err / total}


def decode_rows(words: np.ndarray, scale: np.ndarray, rows: list[int], dim: int, bits: int, L: int, seed: int,
                lut: np.ndarray) -> torch.Tensor:
    """Reference decode of selected rows of an encode_rows table."""
    per = bits_per_sequence(L, bits)
    chunks = dim // SEQ
    out = []
    for r in rows:
        first = r * chunks
        start_bit = first * per
        w0 = start_bit // 32
        sub = words[w0:w0 + (chunks * per + 64) // 32 + 2]
        # re-base the bitstream at the row's first sequence
        shift = start_bit - w0 * 32
        big = int.from_bytes(sub.astype("<u4").tobytes(), "little") >> shift
        seg = np.frombuffer((big & ((1 << (chunks * per + 32)) - 1)).to_bytes((chunks * per + 32 + 7) // 8 + 4, "little")[: ((chunks * per + 31) // 32) * 4], dtype="<u4")
        st = unpack(seg, chunks, L, bits)
        out.append(lut[st].reshape(dim) * float(scale[r]))
    R = torch.from_numpy(np.stack(out).astype(np.float32))
    return Rotation(dim, seed).back(R)

"""Seeded randomized permuted block-Hadamard rotation (RPBH), reproducible in JavaScript.

For a row vector x of length dim, one round computes y = FWHT_blocks(signs * x[perm]) / sqrt(block),
where block is the largest power of two that divides dim. When that block is smaller than 512 and
smaller than dim, a second round with another seed runs first, so the rotation mixes across blocks.
The permutation and signs come from xorshift32 (runtime/src/rotation.js has the same generator), so
an artifact stores only the seed.
"""

from __future__ import annotations

import numpy as np
import torch

TWO_ROUNDS_BELOW = 512


def xorshift32(state: int):
    state &= 0xFFFFFFFF
    while True:
        state ^= (state << 13) & 0xFFFFFFFF
        state ^= state >> 17
        state ^= (state << 5) & 0xFFFFFFFF
        yield state


def seed_state(seed: int, dim: int) -> int:
    return ((seed * 0x9E3779B1) ^ (dim * 0x85EBCA77) ^ 0x6A09E667) & 0xFFFFFFFF or 1


def round_tables(dim: int, seed: int) -> tuple[np.ndarray, np.ndarray]:
    gen = xorshift32(seed_state(seed, dim))
    perm = np.arange(dim, dtype=np.int64)
    for i in range(dim - 1, 0, -1):
        j = next(gen) % (i + 1)
        perm[i], perm[j] = perm[j], perm[i]
    signs = np.array([1.0 if next(gen) & 1 else -1.0 for _ in range(dim)], dtype=np.float32)
    return perm, signs


def block_size(dim: int) -> int:
    return dim & -dim


def fwht(x: torch.Tensor) -> torch.Tensor:
    """Unnormalized Walsh-Hadamard transform over the last dimension (a power of two)."""
    n = x.shape[-1]
    shape = x.shape
    h = 1
    y = x.reshape(-1, n)
    while h < n:
        y = y.reshape(-1, n // (2 * h), 2, h)
        a, b = y[:, :, 0, :], y[:, :, 1, :]
        y = torch.stack((a + b, a - b), dim=2)
        h *= 2
    return y.reshape(shape)


class Round:
    def __init__(self, dim: int, seed: int):
        perm, signs = round_tables(dim, seed)
        self.dim, self.block = dim, block_size(dim)
        self.perm = torch.from_numpy(perm)
        self.inverse = torch.empty_like(self.perm)
        self.inverse[self.perm] = torch.arange(dim)
        self.signs = torch.from_numpy(signs)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        y = x.index_select(-1, self.perm) * self.signs.to(x.dtype)
        y = fwht(y.reshape(*x.shape[:-1], self.dim // self.block, self.block)) / self.block**0.5
        return y.reshape(x.shape)

    def inverse_(self, x: torch.Tensor) -> torch.Tensor:
        y = fwht(x.reshape(*x.shape[:-1], self.dim // self.block, self.block)) / self.block**0.5
        y = y.reshape(x.shape) * self.signs.to(x.dtype)
        return y.index_select(-1, self.inverse)


class Rotation:
    """x -> x R over the last dimension; `to(W)` rotates the input side of a [out, in] weight."""

    def __init__(self, dim: int, seed: int = 0):
        self.dim, self.seed = dim, seed
        block = block_size(dim)
        self.rounds = [Round(dim, seed)]
        if block < min(dim, TWO_ROUNDS_BELOW):
            self.rounds.insert(0, Round(dim, seed + 0x5BD1E995))

    def to(self, x: torch.Tensor) -> torch.Tensor:
        for r in self.rounds:
            x = r.forward(x)
        return x

    def back(self, x: torch.Tensor) -> torch.Tensor:
        for r in reversed(self.rounds):
            x = r.inverse_(x)
        return x

    def hessian(self, H: torch.Tensor) -> torch.Tensor:
        """R^T H R for the rotated input x R."""
        return self.to(self.to(H).T.contiguous())

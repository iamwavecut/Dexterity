"""Bitshift trellis-coded quantization (TCQ) of weight sequences, in the spirit of QTIP
(Tseng et al., NeurIPS 2024). Independent implementation.

A sequence of T values is coded by a walk over 2^L states. Each step shifts K new bits into the
state: next = ((state << K) | bits) mod 2^L, and the reconstruction of the value is lut[state].
The first state costs L bits, every later value K bits, so a sequence takes L + (T - 1) K bits.
The Viterbi search finds the walk with the least squared error.

The LUT is a fixed table of 2^L standard-normal values (Gaussian quantiles in a pseudo-random
order); weights are coded after a random Hadamard rotation and per-row scaling, which makes them
close to Gaussian. `fit_lut` refines the table toward the mean of the values each state codes.
"""

from __future__ import annotations

import math

import torch


def gaussian_lut(L: int, seed: int = 0) -> torch.Tensor:
    n = 1 << L
    q = torch.erfinv((torch.arange(n, dtype=torch.float64) + 0.5) / n * 2 - 1) * math.sqrt(2)
    g = torch.Generator().manual_seed(seed)
    return q[torch.randperm(n, generator=g)].float()


@torch.no_grad()
def viterbi(X: torch.Tensor, lut: torch.Tensor, L: int, K: int) -> torch.Tensor:
    """States [B, T] (int32) of the least-error walk for each row of X [B, T]."""
    B, T = X.shape
    S, R = 1 << L, 1 << (L - K)
    lut = lut.to(X.device)
    cost = (X[:, :1] - lut[None, :]).square()
    back = torch.empty(T, B, R, dtype=torch.uint8, device=X.device)
    for t in range(1, T):
        best, arg = cost.view(B, 1 << K, R).min(dim=1)
        back[t] = arg.to(torch.uint8)
        cost = best.repeat_interleave(1 << K, dim=1) + (X[:, t:t + 1] - lut[None, :]).square()
    states = torch.empty(B, T, dtype=torch.int64, device=X.device)
    s = cost.argmin(dim=1)
    states[:, T - 1] = s
    for t in range(T - 1, 0, -1):
        r = s >> K
        j = back[t].gather(1, r[:, None])[:, 0].to(torch.int64)
        s = j * R + r
        states[:, t - 1] = s
    return states.to(torch.int32)


def quantize_rows(X: torch.Tensor, lut: torch.Tensor, L: int, K: int, batch: int = 4096) -> tuple[torch.Tensor, torch.Tensor]:
    """Dequantized values and states of X [B, T], in batches of rows."""
    out = torch.empty_like(X)
    states = torch.empty(X.shape, dtype=torch.int32, device=X.device)
    for i in range(0, X.shape[0], batch):
        s = viterbi(X[i:i + batch], lut, L, K)
        states[i:i + batch] = s
        out[i:i + batch] = lut.to(X.device)[s.long()]
    return out, states


def bits_per_value(L: int, K: int, T: int) -> float:
    return (L + (T - 1) * K) / T


def fit_lut(values: torch.Tensor, states: torch.Tensor, lut: torch.Tensor) -> torch.Tensor:
    """Mean of the values coded by each state; states never used keep their entry."""
    n = lut.numel()
    total = torch.zeros(n, dtype=torch.float64).index_add_(0, states.flatten().long().cpu(), values.flatten().double().cpu())
    count = torch.zeros(n, dtype=torch.float64).index_add_(0, states.flatten().long().cpu(), torch.ones(values.numel(), dtype=torch.float64))
    return torch.where(count > 0, total / count.clamp_min(1), lut.double()).float()

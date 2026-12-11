"""Viterbi search of the bitshift trellis (tools/trellis.py) as an MLX Metal kernel.

One threadgroup codes one sequence of T values. Thread r owns the 2^K states r*2^K + b; each step
it picks the best of its 2^K predecessors j*2^(L-K) + r, stores the choice, and writes the costs of
its states. The cost array (2^L floats) lives in threadgroup memory, so L is at most 12.
"""

from __future__ import annotations

import mlx.core as mx
import numpy as np

_SOURCE = """
    const uint S = 1u << L;
    const uint R = 1u << (L - K);
    const uint NB = 1u << K;
    uint seq = threadgroup_position_in_grid.x;
    uint r = thread_position_in_threadgroup.x;
    threadgroup float cost[1u << L];
    threadgroup uint final_state;
    const device float* x = X + (size_t)seq * T;
    device uchar* bp = back + (size_t)seq * T * R;
    float x0 = x[0];
    for (uint b = 0; b < NB; b++) {
        uint s = r * NB + b;
        float d = x0 - lut[s];
        cost[s] = d * d;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    for (uint t = 1; t < T; t++) {
        float best = cost[r];
        uint arg = 0;
        for (uint j = 1; j < NB; j++) {
            float c = cost[j * R + r];
            if (c < best) { best = c; arg = j; }
        }
        bp[t * R + r] = (uchar)arg;
        threadgroup_barrier(mem_flags::mem_threadgroup);
        float xt = x[t];
        for (uint b = 0; b < NB; b++) {
            uint s = r * NB + b;
            float d = xt - lut[s];
            cost[s] = best + d * d;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    if (r == 0) {
        float m = cost[0];
        uint ms = 0;
        for (uint s = 1; s < S; s++) {
            if (cost[s] < m) { m = cost[s]; ms = s; }
        }
        final_state = ms;
    }
    threadgroup_barrier(mem_flags::mem_device | mem_flags::mem_threadgroup);
    if (r == 0) {
        uint s = final_state;
        states[(size_t)seq * T + T - 1] = s;
        for (uint t = T - 1; t > 0; t--) {
            uint rr = s >> K;
            uint j = bp[t * R + rr];
            s = j * R + rr;
            states[(size_t)seq * T + t - 1] = s;
        }
    }
"""

_kernel = mx.fast.metal_kernel(
    name="trellis_viterbi",
    input_names=["X", "lut"],
    output_names=["states", "back"],
    source=_SOURCE,
)


def viterbi(X: mx.array, lut: mx.array, L: int, K: int, batch: int = 2048) -> mx.array:
    """States [B, T] (uint32) of the least-error walk for each row of X [B, T] (float32)."""
    if L > 12:
        raise ValueError("L must be at most 12: the cost array lives in threadgroup memory")
    B, T = X.shape
    R = 1 << (L - K)
    out = []
    for i in range(0, B, batch):
        x = X[i:i + batch]
        n = x.shape[0]
        states, _ = _kernel(
            inputs=[x, lut],
            template=[("L", L), ("K", K), ("T", T)],
            grid=(n * R, 1, 1),
            threadgroup=(R, 1, 1),
            output_shapes=[(n, T), (n, T, R)],
            output_dtypes=[mx.uint32, mx.uint8],
        )
        mx.eval(states)
        out.append(states)
    return mx.concatenate(out, axis=0) if len(out) > 1 else out[0]


def quantize_rows(X: np.ndarray, lut: np.ndarray, L: int, K: int) -> tuple[np.ndarray, np.ndarray]:
    lut_mx = mx.array(lut.astype(np.float32))
    states = viterbi(mx.array(X.astype(np.float32)), lut_mx, L, K)
    deq = lut_mx[states]
    mx.eval(deq)
    return np.asarray(deq), np.asarray(states)

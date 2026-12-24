"""Export Dexter-1 with trellis-coded linear weights (tools/tcq_codec.py).

The bundle holds every runtime tensor of tools/export_weights.py except the coded matrices; those
are described in meta.codec.tensors as parts (bitstream, row scales, rotation seed, bits, and the
row offset inside the runtime matrix). A fused runtime matrix (gate and up, or q, k and v) is coded
whole: its rows read the same input. Only the input side is rotated, so runtime/src/packed.js can
multiply by the coded matrix directly.

Bits per module come from --bits, e.g. "lm=2,vision=4,merger=3,re:layers\\.0\\.=3" (later entries
win; "re:" entries match the MLX module name). LDLQ uses Hessians of the module inputs collected on
the scene fires (tools/make_fires.py) and the parity fires.

Usage: python tools/export_tcq.py OUT.bin --bits lm=2,vision=4,merger=4 [--check CHECK.bin]
"""

import argparse
import json
import re
import time
from pathlib import Path

import mlx.core as mx
import numpy as np
import torch

import quant_eval as qe
import tcq_codec
from bundle import write_bundle
from export_weights import load_checkpoint, runtime_tensors
from trellis import gaussian_lut

L_STATE = 12


def destination(name: str) -> tuple[str, int, int]:
    """Runtime matrix, row offset and row stride of an MLX linear module."""
    m = re.match(r"language\.layers\.(\d+)\.(.+)$", name)
    if m:
        i, rest = m.group(1), m.group(2)
        table = {
            "mlp.gate_proj": ("gate_up.w", 0, 2), "mlp.up_proj": ("gate_up.w", 1, 2),
            "mlp.down_proj": ("down.w", 0, 1),
            "linear_attn.in_proj_qkv": ("in_proj.w", 0, 1), "linear_attn.in_proj_z": ("in_proj.w", 6144, 1),
            "linear_attn.in_proj_b": ("in_proj.w", 8192, 1), "linear_attn.in_proj_a": ("in_proj.w", 8208, 1),
            "linear_attn.out_proj": ("out_proj.w", 0, 1),
            "self_attn.q_proj": ("qkv.w", 0, 1), "self_attn.k_proj": ("qkv.w", 4096, 1),
            "self_attn.v_proj": ("qkv.w", 4608, 1), "self_attn.o_proj": ("o_proj.w", 0, 1),
        }
        target, offset, stride = table[rest]
        return f"l{i}.{target}", offset, stride
    m = re.match(r"visual\.blocks\.(\d+)\.(.+)$", name)
    if m:
        target = {"attn.qkv": "qkv.w", "attn.proj": "proj.w", "mlp.linear_fc1": "fc1.w", "mlp.linear_fc2": "fc2.w"}[m.group(2)]
        return f"v{m.group(1)}.{target}", 0, 1
    m = re.match(r"visual\.merger\.linear_(fc\d)$", name)
    if m:
        return f"v.merger.{m.group(1)}.w", 0, 1
    raise KeyError(name)


def bits_table(spec: str):
    rules = []
    for item in spec.split(","):
        key, value = item.rsplit("=", 1)
        rules.append((key, int(value)))

    def bits(name: str) -> int:
        part = "lm" if name.startswith("language.") else "vision" if name.startswith("visual.blocks.") else "merger"
        chosen = None
        for key, value in rules:
            if key == part or (key.startswith("re:") and re.search(key[3:], name)):
                chosen = value
        if chosen is None:
            raise ValueError(f"no bit width for {name}")
        return chosen

    return bits


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    parser.add_argument("--bits", required=True)
    parser.add_argument("--check", type=Path, help="also write the float16 reference decode of a few parts")
    parser.add_argument("--profiles", default="full,fast", help="input profiles of the calibration: full, fast or full,fast")
    parser.add_argument("--embed-bits", type=int, default=0, help="also code the token embedding table row-wise")
    args = parser.parse_args()
    bits = bits_table(args.bits)

    runner = qe.MlxRunner.load(qe.MODEL_DIR, mx.float32, qe.CAPTURE_SIZES)
    modules = qe.target_linears(runner.backbone, {"lm", "vision", "merger"})
    hessian = qe.collect_hessians(runner, modules, [f["path"] for f in qe.load_fires(None)], args.profiles)

    tensors, meta = runtime_tensors(load_checkpoint())
    lut = gaussian_lut(L_STATE).numpy()
    codec = {"lut": "tcq.lut", "tensors": {}}
    tensors["tcq.lut"] = lut.astype(np.float32)
    check = {}
    total_bits = total_weights = 0
    started = time.perf_counter()
    all_linears = {n: m for n, m in runner.backbone.named_modules() if isinstance(m, qe.nn.Linear)}
    fused = {}  # runtime matrix -> its coded modules
    for name, module in sorted(all_linears.items()):
        if not name.startswith(("language.", "visual.blocks.", "visual.merger.")):
            continue
        target, offset, stride = destination(name)
        W = torch.from_numpy(np.asarray(module.weight)).float()
        entry = codec["tensors"].setdefault(target, {"rows": int(tensors[target].shape[0]), "cols": int(tensors[target].shape[1]), "parts": []})
        if name in modules:
            fused.setdefault(target, []).append((name, W, offset, stride))
            continue
        # The projections with a few rows stay float16, next to each other in one part.
        plain = next((p for p in entry["parts"] if p["codec"] == "f16"), None)
        if plain is None:
            plain = {"codec": "f16", "rows": 0, "cols": W.shape[1], "rowOffset": offset, "rowStride": stride, "data": {"w": f"{target}.plain"}}
            entry["parts"].append(plain)
            tensors[f"{target}.plain"] = {}
        tensors[f"{target}.plain"][offset] = W.numpy().astype(np.float16)
        plain["rows"] += W.shape[0]
        plain["rowOffset"] = min(plain["rowOffset"], offset)
    for target, rows in tensors.items():
        if isinstance(rows, dict):
            tensors[target] = np.concatenate([rows[k] for k in sorted(rows)])
    for target, parts in fused.items():
        rows, cols = sum(W.shape[0] for _, W, _, _ in parts), parts[0][1].shape[1]
        W = torch.empty(rows, cols)
        for _, part, offset, stride in parts:
            W[offset:offset + part.shape[0] * stride:stride] = part
        widths = {bits(name) for name, _, _, _ in parts}
        if len(widths) > 1:
            raise ValueError(f"{target}: the fused modules need one bit width, got {sorted(widths)}")
        k = widths.pop()
        # The modules of a fused matrix read the same activations, so any of their Hessians serves.
        coded = tcq_codec.encode(W, hessian(parts[0][0]), k, L_STATE, False, 0, 1, lut)
        words = tcq_codec.pack(coded["states"], L_STATE, k)
        tensors[f"{target}.bits"] = words
        tensors[f"{target}.scale"] = coded["scale"]
        codec["tensors"][target]["parts"].append({
            "codec": "tcq", "rows": rows, "cols": cols, "bits": k, "L": L_STATE, "seedIn": 0, "seedOut": None, "rowOffset": 0, "rowStride": 1,
            "data": {"bits": f"{target}.bits", "scale": f"{target}.scale"}})
        total_bits += words.size * 32 + coded["scale"].size * 16
        total_weights += W.numel()
        for name, part, offset, stride in parts:
            if args.check and name in ("language.layers.0.mlp.gate_proj", "language.layers.3.self_attn.k_proj", "visual.blocks.0.attn.qkv", "visual.merger.linear_fc1"):
                check[name] = coded["deq"][offset:offset + part.shape[0] * stride:stride].numpy().astype(np.float16)
    for target in codec["tensors"]:
        del tensors[target]
    if args.embed_bits:
        E = torch.from_numpy(np.asarray(runner.backbone.embed_tokens.weight)).float()
        coded = tcq_codec.encode_rows(E, args.embed_bits, L_STATE, 0, lut)
        tensors["emb.bits"] = tcq_codec.pack(coded["states"], L_STATE, args.embed_bits)
        tensors["emb.scale"] = coded["scale"]
        codec["embedding"] = {"rows": int(E.shape[0]), "cols": int(E.shape[1]), "bits": args.embed_bits, "L": L_STATE, "seed": 0,
                              "lut": "tcq.lut", "data": {"bits": "emb.bits", "scale": "emb.scale"}}
        print(f"embedding {tuple(E.shape)} at {args.embed_bits} bits, relative MSE {coded['rel_mse']:.4f}", flush=True)
    meta["codec"] = codec
    meta["codec_bits"] = args.bits
    size = write_bundle(args.out, tensors, meta)
    print(f"coded {total_weights / 1e6:.1f}M weights at {total_bits / total_weights:.3f} bits in {time.perf_counter() - started:.0f}s; "
          f"wrote {args.out} {size / 1e6:.1f} MB", flush=True)
    if args.check:
        write_bundle(args.check, check, {"parts": {n: destination(n) for n in check}})


if __name__ == "__main__":
    main()

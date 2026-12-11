"""Export Dexter-1 with trellis-coded linear weights (tools/tcq_codec.py) for decode-at-load.

The bundle holds every runtime tensor of tools/export_weights.py except the coded matrices; those
are described in meta.codec.tensors as parts (bitstream, row scales, rotation seeds, bits, and the
row offset/stride inside the fused runtime matrix). runtime/src/codec.js rebuilds them as float16.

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
    parser.add_argument("--embed-bits", type=int, default=0, help="also code the token embedding table row-wise")
    args = parser.parse_args()
    bits = bits_table(args.bits)

    runner = qe.MlxRunner.load(qe.MODEL_DIR, mx.float32, qe.CAPTURE_SIZES)
    modules = qe.target_linears(runner.backbone, {"lm", "vision", "merger"})
    fires = qe.load_fires(None)
    collector = qe.HessianCollector(modules)
    started = time.perf_counter()
    with collector:
        for f in fires:
            qe.outputs(runner, runner.prepare(qe.load_fire(f["path"])))
            collector.flush()
    print(f"hessians from {len(fires)} fires in {time.perf_counter() - started:.0f}s", flush=True)

    tensors, meta = runtime_tensors(load_checkpoint())
    lut = gaussian_lut(L_STATE).numpy()
    codec = {"lut": "tcq.lut", "tensors": {}}
    tensors["tcq.lut"] = lut.astype(np.float32)
    check = {}
    total_bits = total_weights = 0
    started = time.perf_counter()
    all_linears = {n: m for n, m in runner.backbone.named_modules() if isinstance(m, qe.nn.Linear)}
    for name, module in sorted(all_linears.items()):
        if not name.startswith(("language.", "visual.blocks.", "visual.merger.")):
            continue
        target, offset, stride = destination(name)
        W = torch.from_numpy(np.asarray(module.weight)).float()
        entry = codec["tensors"].setdefault(target, {"rows": int(tensors[target].shape[0]), "cols": int(tensors[target].shape[1]), "parts": []})
        part = name.replace(".", "_")
        if name not in modules:  # tiny projections stay float16
            tensors[f"{part}.w"] = W.numpy().astype(np.float16)
            entry["parts"].append({"module": name, "codec": "f16", "rows": W.shape[0], "cols": W.shape[1],
                                   "rowOffset": offset, "rowStride": stride, "data": {"w": f"{part}.w"}})
            continue
        k = bits(name)
        coded = tcq_codec.encode(W, collector.torch(name), k, L_STATE, True, 0, 1, lut)
        words = tcq_codec.pack(coded["states"], L_STATE, k)
        tensors[f"{part}.bits"] = words
        tensors[f"{part}.scale"] = coded["scale"]
        entry["parts"].append({"module": name, "codec": "tcq", "rows": W.shape[0], "cols": W.shape[1], "bits": k, "L": L_STATE,
                               "seedIn": 0, "seedOut": 1, "rowOffset": offset, "rowStride": stride,
                               "data": {"bits": f"{part}.bits", "scale": f"{part}.scale"}})
        total_bits += words.size * 32 + coded["scale"].size * 16
        total_weights += W.numel()
        if args.check and name in ("language.layers.0.mlp.gate_proj", "language.layers.3.self_attn.k_proj", "visual.blocks.0.attn.qkv", "visual.merger.linear_fc1"):
            check[name] = coded["deq"].numpy().astype(np.float16)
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

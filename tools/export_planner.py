"""Export the text part of a decision model for the browser runtime (runtime/src/decision.js): T-Decision-1, Saif or d3.1-nano.

The matrices are trellis-coded like those of Dexter-1 (tools/export_tcq.py): input side rotated, each
fused runtime matrix coded whole. The embedding table is coded by rows. The bundle also holds the
readout of the answer codes; the vision tower of the model is left out.

Bits come from --bits, e.g. "3" or "3,re:^l3\\.=4,re:out_proj=4" (later entries win).
The Hessians come from tools/planner_hessians.py.

Usage: python tools/export_planner.py MODEL_DIR HESSIANS.safetensors OUT.bin --bits 3 [--embed-bits 3]
"""

import argparse
import json
import re
import time
from pathlib import Path

import numpy as np
import torch
from safetensors import safe_open

import tcq_codec
from bundle import write_bundle
from trellis import gaussian_lut

L_STATE = 12
PLAIN_ROWS = 512  # matrices with fewer rows stay float16


def runtime_matrices(kind: str) -> dict[str, list[tuple[str, int]]]:
    """Runtime matrix -> its modules and the row stride (gate and up alternate)."""
    out = {"gate_up": [("mlp.gate_proj", 2), ("mlp.up_proj", 2)], "down": [("mlp.down_proj", 1)]}
    if kind == "linear_attention":
        return out | {"in_proj": [(f"linear_attn.in_proj_{p}", 1) for p in ("qkv", "z", "b", "a")], "out_proj": [("linear_attn.out_proj", 1)]}
    return out | {"qkv": [(f"self_attn.{p}_proj", 1) for p in "qkv"], "o_proj": [("self_attn.o_proj", 1)]}


def bits_rule(spec: str):
    default, *rules = spec.split(",")
    rules = [(re.compile(key.removeprefix("re:")), int(value)) for key, value in (r.rsplit("=", 1) for r in rules)]
    return lambda name: next((b for pattern, b in reversed(rules) if pattern.search(name)), int(default))


def decision_model(root: Path, get) -> tuple[dict, np.ndarray]:
    """What the runtime must know about the model, and the readout of its answer codes."""
    read = lambda name: json.loads((root / name).read_text())  # noqa: E731
    if (root / "new256-profile.json").exists():
        profile = read("new256-profile.json")
        meta = {"prompt": "tdecision", "attention": "bidir", "codes": profile["labels"], "temperature": 1,
                "source": {"model": "t-tech/T-Decision-1-2B", "base": profile["model_id"]}}
        return meta, get("lm_head.weight")[profile["token_ids"]].numpy()
    if not (root / "decision_config.json").exists():  # Saif: the codes are the letters and pairs that are one token
        from transformers import AutoTokenizer
        tok = AutoTokenizer.from_pretrained(root)
        letters = [chr(65 + i) for i in range(26)]
        coded = [(n, i[0]) for n in letters + [a + b for a in letters for b in letters] if len(i := tok(n, add_special_tokens=False)["input_ids"]) == 1][:255]
        meta = {"prompt": "saif", "attention": "bidir", "codes": [c for c, _ in coded], "temperature": 1, "source": {"model": "GyrTech/saif-0.8b-r3", "base": "Qwen/Qwen3.5-0.8B"}}
        return meta, get("embed_tokens.weight")[[i for _, i in coded]].numpy()
    decision = read("decision_config.json")
    if decision["attention_mode"] != "prefix_bidir" or decision["prompt"] != "d3":
        raise ValueError("the runtime does not support this model")
    meta = {"prompt": "d3", "attention": "prefix_bidir", "codes": decision["codes"], "temperature": decision["temperature"],
            "source": {"model": "vllm-sr/d3.1-nano", "base": decision["base_model"]}}
    return meta, safe_open(root / "readout.safetensors", "pt").get_tensor("weight").float().numpy()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("model", type=Path)
    parser.add_argument("hessians", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--bits", required=True)
    parser.add_argument("--embed-bits", type=int, default=3)
    args = parser.parse_args()
    bits_of = bits_rule(args.bits)
    text = json.loads((args.model / "config.json").read_text())
    text = text.get("text_config", text)
    files = [safe_open(f, "pt") for f in sorted(args.model.glob("model*.safetensors"))]
    where = {key.split("language_model.")[-1].removeprefix("model."): (f, key) for f in files for key in f.keys()}
    get = lambda name: where[name][0].get_tensor(where[name][1]).float()  # noqa: E731
    model, readout = decision_model(args.model, get)
    hessians = safe_open(args.hessians, "pt")
    vec = lambda name: get(name).numpy().astype(np.float32)  # noqa: E731
    lut = gaussian_lut(L_STATE).numpy()
    tensors, coded = {"tcq.lut": lut.astype(np.float32)}, {}
    total_bits = total = 0
    started = time.perf_counter()
    for i, kind in enumerate(text["layer_types"]):
        p = f"layers.{i}."
        tensors[f"l{i}.in_norm"] = vec(p + "input_layernorm.weight")
        tensors[f"l{i}.post_norm"] = vec(p + "post_attention_layernorm.weight")
        if kind == "linear_attention":
            a = p + "linear_attn."
            tensors |= {f"l{i}.conv.w": vec(a + "conv1d.weight")[:, 0, :], f"l{i}.A_log": vec(a + "A_log"), f"l{i}.dt_bias": vec(a + "dt_bias"), f"l{i}.gdn_norm": vec(a + "norm.weight")}
        else:
            tensors |= {f"l{i}.q_norm": vec(p + "self_attn.q_norm.weight"), f"l{i}.k_norm": vec(p + "self_attn.k_norm.weight")}
        for short, modules in runtime_matrices(kind).items():
            name, parts = f"l{i}.{short}.w", [(get(f"{p}{m}.weight"), stride) for m, stride in modules]
            large, small = [x for x in parts if x[0].shape[0] >= PLAIN_ROWS], [x[0] for x in parts if x[0].shape[0] < PLAIN_ROWS]
            rows, cols = sum(w.shape[0] for w, _ in large), large[0][0].shape[1]
            W = torch.stack([w for w, _ in large], 1).reshape(rows, cols) if large[0][1] == 2 else torch.cat([w for w, _ in large])
            k = bits_of(name)
            r = tcq_codec.encode(W, hessians.get_tensor(name), k, L_STATE, False, 0, 1, lut)
            words = tcq_codec.pack(r["states"], L_STATE, k)
            tensors |= {f"{name}.bits": words, f"{name}.scale": r["scale"]}
            entry = {"rows": rows + sum(w.shape[0] for w in small), "cols": cols, "parts": [{
                "codec": "tcq", "rows": rows, "cols": cols, "bits": k, "L": L_STATE, "seedIn": 0, "seedOut": None, "rowOffset": 0, "rowStride": 1,
                "data": {"bits": f"{name}.bits", "scale": f"{name}.scale"}}]}
            if small:
                tensors[f"{name}.plain"] = torch.cat(small).numpy().astype(np.float16)
                entry["parts"].append({"codec": "f16", "rows": entry["rows"] - rows, "cols": cols, "rowOffset": rows, "rowStride": 1, "data": {"w": f"{name}.plain"}})
            coded[name] = entry
            total_bits += words.size * 32 + r["scale"].size * 16
            total += W.numel()
            print(f"{time.perf_counter() - started:5.0f}s {name} {k} bits, relative error {float((r['deq'] - W).norm() / W.norm()):.3f}", flush=True)
    tensors["norm"] = vec("norm.weight")
    tensors["readout"] = readout
    E = get("embed_tokens.weight")
    r = tcq_codec.encode_rows(E, args.embed_bits, L_STATE, 0, lut)
    # bundle.js reads the last two tensors apart from the rest, which can be freed after the upload.
    tensors |= {"emb.bits": tcq_codec.pack(r["states"], L_STATE, args.embed_bits), "emb.scale": r["scale"]}
    codec = {"lut": "tcq.lut", "tensors": coded, "embedding": {"rows": E.shape[0], "cols": E.shape[1], "bits": args.embed_bits, "L": L_STATE, "seed": 0,
             "lut": "tcq.lut", "data": {"bits": "emb.bits", "scale": "emb.scale"}}}
    meta = {"kind": "decision", "text_config": text, **model, "codec": codec, "codec_bits": args.bits}
    size = write_bundle(args.out, tensors, meta)
    print(f"coded {total / 1e6:.1f}M weights at {total_bits / total:.3f} bits, embeddings at {args.embed_bits} (relative MSE {r['rel_mse']:.4f}); wrote {args.out} {size / 1e6:.1f} MB in {time.perf_counter() - started:.0f}s")


if __name__ == "__main__":
    main()

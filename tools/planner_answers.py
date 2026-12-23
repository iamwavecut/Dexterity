"""Answers of d3.1-nano in PyTorch to recorded planner requests, for comparison with the browser runtime.

With --bundle the text matrices and the embeddings come from a coded bundle (tools/export_planner.py),
decoded by the reference decoder, so the answers must match those of runtime/src/decision.js.

With --tokens the output holds the token ids of each prompt and the length of its state block instead.

Usage: python tools/planner_answers.py MODEL_DIR REQUESTS.jsonl OUT.json [--bundle FILE] [--float32]
       python tools/planner_answers.py MODEL_DIR REQUESTS.jsonl OUT.jsonl --tokens
       python tools/planner_answers.py compare A.json B.json
Run it in the environment of the model (torch, transformers).
"""

import json
import os
import statistics
import sys
from pathlib import Path


def compare(a_path: str, b_path: str) -> None:
    same = choices = nouls = agree = 0
    top, yes, flips = [], [], []
    # The result of bench/decision-test.html holds its answers in a field.
    load = lambda path: (lambda d: d["answers"] if isinstance(d, dict) else d)(json.load(open(path)))  # noqa: E731
    for i, (p, q) in enumerate(zip(load(a_path), load(b_path), strict=True)):
        for key, x in p.items():
            y = q[key]
            if x["type"] == "noul":
                nouls += 1
                agree += (x["noul"] >= 0.5) == (y["noul"] >= 0.5)
                yes.append(abs(x["noul"] - y["noul"]))
                continue
            a, b = x["probabilities"], y["probabilities"]
            best, other = max(a, key=a.get), max(b, key=b.get)
            choices += 1
            same += best == other
            top.append(max(abs(a[k] - b[k]) for k in a))
            if best != other:
                flips.append(f"  request {i}: {best} ({a[best]:.2f}) -> {other} ({b[other]:.2f}, the first choice now {b[best]:.2f})")
    for name, values, n, count in (("choices", top, same, choices), ("yes/no", yes, agree, nouls)):
        if values:
            print(f"{name}: {n} of {count} same; probability difference median {statistics.median(values):.4f}, p90 {sorted(values)[int(0.9 * len(values))]:.4f}, max {max(values):.4f}")
    print("\n".join(flips))


def main() -> None:
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
    args = sys.argv[1:]
    bundle_path = args.pop(args.index("--bundle") + 1) if "--bundle" in args else None
    args = [a for a in args if a != "--bundle"]
    single, tokens = "--float32" in args, "--tokens" in args
    model_dir, requests, out = [a for a in args if not a.startswith("--")]
    sys.path[:0] = [model_dir, str(Path(__file__).parent)]
    if tokens:
        write_tokens(model_dir, requests, out)
        return
    import torch
    from d3_runtime import D3

    device = "mps" if torch.backends.mps.is_available() else "cuda:0" if torch.cuda.is_available() else "cpu"
    model = D3.from_pretrained(model_dir, device=device)
    lm = model.backbone.language_model
    if single:
        model.backbone.float()
    if bundle_path:
        load_bundle(lm, bundle_path)
    answers = []
    for line in open(requests, encoding="utf-8"):
        request = json.loads(line)
        answers.append(model.system_one(state=request["state"], questions=request["questions"])["answers"])
    json.dump(answers, open(out, "w"))
    print(f"{len(answers)} requests")


def write_tokens(model_dir: str, requests: str, out: str) -> None:
    import d3_format
    from transformers import AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(model_dir)
    codes = json.loads((Path(model_dir) / "decision_config.json").read_text())["codes"]
    with open(out, "w", encoding="utf-8") as f:
        for line in open(requests, encoding="utf-8"):
            r, row = json.loads(line), {}
            for name, question in r["questions"].items():
                ids, count = d3_format.encode_split(tokenizer, d3_format.render(tokenizer, r["state"], question, codes), r["state"])
                row[name] = {"ids": ids, "count": count}
            f.write(json.dumps(row) + "\n")


def load_bundle(lm, path: str) -> None:
    import numpy as np
    import torch

    import tcq_codec
    from bundle import read_bundle
    from export_planner import runtime_matrices

    tensors, meta = read_bundle(Path(path))
    codec, lut = meta["codec"], tensors[meta["codec"]["lut"]]
    put = lambda module, value: module.weight.data.copy_(value.to(module.weight.dtype))  # noqa: E731
    for i, kind in enumerate(meta["text_config"]["layer_types"]):
        for short, modules in runtime_matrices(kind).items():
            parts = []
            for p in codec["tensors"][f"l{i}.{short}.w"]["parts"]:
                d = p["data"]
                parts.append(torch.from_numpy(tensors[d["w"]].astype(np.float32)) if p["codec"] == "f16" else
                             tcq_codec.decode(tensors[d["bits"]], tensors[d["scale"]], p["rows"], p["cols"], p["bits"], p["L"], 0, None, lut))
            W, at = torch.cat(parts), 0
            for k, (name, stride) in enumerate(modules):
                module = lm.get_submodule(f"layers.{i}.{name}")
                n = module.weight.shape[0]
                put(module, W[k::2] if stride == 2 else W[at:at + n])
                at += n
    e = codec["embedding"]
    per = e["cols"] // 256
    for start in range(0, e["rows"], 8192):
        n = min(8192, e["rows"] - start)
        first = start * per * tcq_codec.bits_per_sequence(e["L"], e["bits"])
        if first % 32:
            raise ValueError("embedding rows are not word-aligned at this step")
        states = tcq_codec.unpack(tensors["emb.bits"][first // 32:first // 32 + (n * per * tcq_codec.bits_per_sequence(e["L"], e["bits"]) + 31) // 32], n * per, e["L"], e["bits"])
        rows = torch.from_numpy(lut[states].reshape(n, e["cols"]) * tensors["emb.scale"][start:start + n].astype(np.float32)[:, None])
        lm.embed_tokens.weight.data[start:start + n] = tcq_codec.Rotation(e["cols"], e["seed"]).back(rows).to(lm.embed_tokens.weight.dtype)


if __name__ == "__main__":
    compare(*sys.argv[2:]) if sys.argv[1] == "compare" else main()

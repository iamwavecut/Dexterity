"""Reference answers of the planner model to recorded planner requests, for comparison with the browser runtime.

With --bundle the text matrices and the embeddings come from a coded bundle (tools/export_planner.py),
decoded by the reference decoder, so the answers must match those of runtime/src/decision.js.

With --tokens the output holds the token ids of each prompt and the length of its state block instead.

Usage: python tools/planner_answers.py MODEL_DIR STYLE REQUESTS.jsonl OUT.json [--bundle FILE] [--float32]
       python tools/planner_answers.py MODEL_DIR STYLE REQUESTS.jsonl OUT.jsonl --tokens
       python tools/planner_answers.py compare A.json B.json
STYLE is a style of bench/planner/decision_models.py. Run it in the environment of that file.
"""

import json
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
    args = sys.argv[1:]
    bundle_path = args.pop(args.index("--bundle") + 1) if "--bundle" in args else None
    model_dir, style, requests, out = [a for a in args if not a.startswith("--")]
    sys.path[:0] = [str(Path(__file__).parents[1] / "bench/planner"), str(Path(__file__).parent)]
    import mlx.core as mx
    from decision_models import Model
    from mlx.utils import tree_map

    lines = [json.loads(line) for line in open(requests, encoding="utf-8")]
    if "--tokens" in args:
        model = Model(model_dir, style, weights=False)
        rows = [{name: dict(zip(("ids", "count"), model.prompt(r["state"], q))) for name, q in r["questions"].items()} for r in lines]
        Path(out).write_text("".join(json.dumps(row) + "\n" for row in rows))
        return
    model = Model(model_dir, style)
    if "--float32" in args:
        model.lm.update(tree_map(lambda x: x.astype(mx.float32), model.lm.parameters()))
    if bundle_path:
        load_bundle(model.lm, bundle_path)
    answers = [model.ask(r["state"], r["questions"]) for r in lines]
    json.dump(answers, open(out, "w"))
    print(f"{len(answers)} requests")


def load_bundle(lm, path: str) -> None:
    import mlx.core as mx
    import numpy as np
    import torch

    import tcq_codec
    from bundle import read_bundle
    from export_planner import runtime_matrices

    tensors, meta = read_bundle(Path(path))
    codec, lut = meta["codec"], tensors[meta["codec"]["lut"]]
    for i, kind in enumerate(meta["text_config"]["layer_types"]):
        for short, modules in runtime_matrices(kind).items():
            parts = []
            for p in codec["tensors"][f"l{i}.{short}.w"]["parts"]:
                d = p["data"]
                parts.append(torch.from_numpy(tensors[d["w"]].astype(np.float32)) if p["codec"] == "f16" else
                             tcq_codec.decode(tensors[d["bits"]], tensors[d["scale"]], p["rows"], p["cols"], p["bits"], p["L"], 0, None, lut))
            W, at = torch.cat(parts), 0
            for k, (name, stride) in enumerate(modules):
                block, linear = name.split(".")
                module = getattr(getattr(lm.layers[i], block), linear)
                n = module.weight.shape[0]
                module.weight = mx.array((W[k::2] if stride == 2 else W[at:at + n]).contiguous().numpy()).astype(module.weight.dtype)
                at += n
    e = codec["embedding"]
    per, table = e["cols"] // 256, []
    for start in range(0, e["rows"], 8192):
        n = min(8192, e["rows"] - start)
        first = start * per * tcq_codec.bits_per_sequence(e["L"], e["bits"])
        if first % 32:
            raise ValueError("embedding rows are not word-aligned at this step")
        states = tcq_codec.unpack(tensors["emb.bits"][first // 32:first // 32 + (n * per * tcq_codec.bits_per_sequence(e["L"], e["bits"]) + 31) // 32], n * per, e["L"], e["bits"])
        rows = torch.from_numpy(lut[states].reshape(n, e["cols"]) * tensors["emb.scale"][start:start + n].astype(np.float32)[:, None])
        table.append(tcq_codec.Rotation(e["cols"], e["seed"]).back(rows).numpy())
    lm.embed_tokens.weight = mx.array(np.concatenate(table)).astype(lm.embed_tokens.weight.dtype)
    mx.eval(lm.parameters())


if __name__ == "__main__":
    compare(*sys.argv[2:]) if sys.argv[1] == "compare" else main()

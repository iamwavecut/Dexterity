"""Collect the Hessians (mean of x x^T) of the text matrices of a decision model over recorded planner requests.

The requests come from bench/planner (PLANNER_LOG=FILE), one JSON object per line. Matrices that read
the same input share a Hessian: q, k and v; the four input projections of Gated DeltaNet; gate and up.

Usage: python tools/planner_hessians.py MODEL_DIR STYLE OUT.safetensors REQUESTS.jsonl...
STYLE is a style of bench/planner/decision_models.py. Run it in the environment of that file.
"""

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "bench/planner"))
import mlx.core as mx  # noqa: E402
import mlx.nn as nn  # noqa: E402
from decision_models import Model  # noqa: E402

INPUTS = {"linear_attn.in_proj_qkv": "in_proj", "linear_attn.out_proj": "out_proj", "self_attn.q_proj": "qkv",
          "self_attn.o_proj": "o_proj", "mlp.gate_proj": "gate_up", "mlp.down_proj": "down"}
sums, rows = {}, {}


class Recorded(nn.Module):
    """A linear layer that adds its input to the Hessian."""

    def __init__(self, layer, name):
        super().__init__()
        self.layer, self.name = layer, name

    def __call__(self, x):
        flat = x.reshape(-1, x.shape[-1]).astype(mx.float32)
        h = flat.T @ flat
        sums[self.name] = sums[self.name] + h if self.name in sums else h
        rows[self.name] = rows.get(self.name, 0) + flat.shape[0]
        return self.layer(x)


def main() -> None:
    model_dir, style, out, *logs = sys.argv[1:]
    model = Model(model_dir, style)
    for i, layer in enumerate(model.lm.layers):
        for path, short in INPUTS.items():
            block, name = path.split(".")
            if hasattr(layer, block):
                parent = getattr(layer, block)
                setattr(parent, name, Recorded(getattr(parent, name), f"l{i}.{short}.w"))
    requests = list(dict.fromkeys(line for log in logs for line in open(log, encoding="utf-8")))
    started = time.perf_counter()
    for line in requests:
        request = json.loads(line)
        for question in request["questions"].values():
            model.answer(request["state"], question)
            mx.eval(*sums.values())
    print(f"{len(requests)} requests, {len(sums)} inputs, {min(rows.values())} to {max(rows.values())} rows each, {time.perf_counter() - started:.0f}s")
    mx.save_safetensors(out, {name: h / rows[name] for name, h in sums.items()})


if __name__ == "__main__":
    main()

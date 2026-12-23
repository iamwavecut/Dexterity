"""Collect the Hessians (mean of x x^T) of the text matrices of d3.1-nano over recorded planner requests.

The requests come from bench/planner (PLANNER_LOG=FILE), one JSON object per line. Matrices that read
the same input share a Hessian: q, k and v; the four input projections of Gated DeltaNet; gate and up.

Usage: python tools/planner_hessians.py MODEL_DIR OUT.safetensors REQUESTS.jsonl...
Run it in the environment of the model (torch, transformers).
"""

import json
import os
import re
import sys
import time

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
model_dir, out, *logs = sys.argv[1:]
sys.path.insert(0, model_dir)
import torch  # noqa: E402
from d3_runtime import D3  # noqa: E402
from safetensors.torch import save_file  # noqa: E402

INPUTS = {"linear_attn.in_proj_qkv": "in_proj", "linear_attn.out_proj": "out_proj", "self_attn.q_proj": "qkv",
          "self_attn.o_proj": "o_proj", "mlp.gate_proj": "gate_up", "mlp.down_proj": "down"}
device = "mps" if torch.backends.mps.is_available() else "cuda:0" if torch.cuda.is_available() else "cpu"
model = D3.from_pretrained(model_dir, device=device)
sums, rows = {}, {}


def hook(name):
    def add(_, args):
        x = args[0].detach().reshape(-1, args[0].shape[-1]).float()
        h = x.T @ x
        sums[name] = sums[name].add_(h) if name in sums else h
        rows[name] = rows.get(name, 0) + x.shape[0]
    return add


for name, module in model.backbone.language_model.named_modules():
    m = re.match(r"layers\.(\d+)\.(.+)$", name)
    if m and m.group(2) in INPUTS:
        module.register_forward_pre_hook(hook(f"l{m.group(1)}.{INPUTS[m.group(2)]}.w"))
requests = list(dict.fromkeys(line for log in logs for line in open(log, encoding="utf-8")))
started = time.perf_counter()
for line in requests:
    request = json.loads(line)
    for name, question in request["questions"].items():  # one per call: a batch would add padding rows
        model.system_one(state=request["state"], questions={name: question})
print(f"{len(requests)} requests, {len(sums)} inputs, {min(rows.values())} to {max(rows.values())} rows each, {time.perf_counter() - started:.0f}s")
save_file({name: (h / rows[name]).cpu().contiguous() for name, h in sums.items()}, out)

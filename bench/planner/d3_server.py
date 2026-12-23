"""Answer planner questions with a local copy of vllm-sr/d3.1-nano, one JSON request per input line.

Usage: python d3_server.py MODEL_DIR [cpu|mps|cuda:0]
Request: {"state": "...", "questions": {...}}. Reply: {"answers": {...}, "ms": n} or {"error": "..."}.
The model directory holds the repository's own runtime (d3_runtime.py); nothing is downloaded here.
"""

import json
import os
import sys
import time

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
sys.path.insert(0, sys.argv[1])
import torch  # noqa: E402
from d3_runtime import D3  # noqa: E402

device = sys.argv[2] if len(sys.argv) > 2 else "mps" if torch.backends.mps.is_available() else "cuda:0" if torch.cuda.is_available() else "cpu"
out, sys.stdout = sys.stdout, sys.stderr  # the protocol owns stdout


def say(message):
    out.write(json.dumps(message) + "\n")
    out.flush()


model = D3.from_pretrained(sys.argv[1], device=device)
say({"ready": True, "device": device})
for line in sys.stdin:
    request, start = json.loads(line), time.perf_counter()
    try:
        answers = model.system_one(state=request["state"], questions=request["questions"])["answers"]
        say({"answers": answers, "ms": round((time.perf_counter() - start) * 1000)})
    except Exception as error:  # noqa: BLE001 - the caller decides what to do with a failed request
        say({"error": f"{type(error).__name__}: {error}"[:300]})

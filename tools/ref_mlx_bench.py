"""Run the reference MLX runner on the parity fires and time each step."""
import asyncio, sys, time, json
from pathlib import Path

import mlx.core as mx
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".cache/dexter-ref/server"))
from tests.support import load_parity_fire  # noqa: E402
from dexter_server.config import CAPTURE_SIZES  # noqa: E402
from dexter_server.mlx_runner import MlxRunner  # noqa: E402

MODEL_DIR = Path(__file__).resolve().parents[1] / ".cache/dexter-hf"


def main() -> None:
    dtype = mx.bfloat16 if (len(sys.argv) < 2 or sys.argv[1] == "bf16") else mx.float32
    t0 = time.perf_counter()
    runner = MlxRunner.load(MODEL_DIR, dtype, CAPTURE_SIZES)
    print(f"load {time.perf_counter() - t0:.1f}s dtype={dtype}")
    want = json.loads((MODEL_DIR.parent / "dexter-ref/server/tests/fixtures/parity/results_mlx.json").read_text())
    for index in range(3):
        fire = load_parity_fire(index)
        times = []
        for _ in range(6):
            t = time.perf_counter()
            result = runner.run(fire)
            times.append((time.perf_counter() - t) * 1000)
        prepared = runner.prepare(fire)
        print(
            f"fire {index}: tokens={prepared.layout.token_ids.shape} seq={prepared.layout.segment.shape[1]} "
            f"frame={prepared.inputs.frame.height}x{prepared.inputs.frame.width} "
            f"ms first={times[0]:.0f} median={np.median(times[1:]):.0f} "
            f"xy={np.round(result.pointer_xy, 4).tolist()} want={np.round(want[index]['pointer_xy'], 4).tolist()} "
            f"status={np.round(result.task_status, 4).tolist()}"
        )


if __name__ == "__main__":
    main()

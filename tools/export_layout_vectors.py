"""Write layout test vectors (inputs and the reference prefix layout) for tests/layout.test.mjs.

Usage: python tools/export_layout_vectors.py OUT.json FIRE.npz [FIRE.npz ...]
"""

import json
import sys
from pathlib import Path

import mlx.core as mx
import numpy as np
from dexter_server.config import CAPTURE_SIZES
from dexter_server.mlx_runner import MlxRunner

from golden import MODEL_DIR, load_fire


def main() -> None:
    runner = MlxRunner.load(MODEL_DIR, mx.float32, CAPTURE_SIZES)
    out = []
    for path in sys.argv[2:]:
        fire = load_fire(Path(path))
        p = runner.prepare(fire)
        layout, inputs = p.layout, p.inputs
        out.append({
            "fire": Path(path).stem,
            "task": fire.task,
            "states": np.asarray(fire.states, dtype=np.float64).tolist(),
            "times": list(fire.times),
            "source_wh": p.batch["observation.source_screen_wh"][0].tolist(),
            "frame_patches": [inputs.frame.height, inputs.frame.width],
            "fovea_patches": [inputs.fovea.height, inputs.fovea.width],
            "fovea_box": p.batch["fovea_box"][0].tolist(),
            "projection_state": inputs.projection_state[0].tolist(),
            "token_ids": inputs.token_ids[0].tolist(),
            "segment": inputs.segment[0].tolist(),
            "index": inputs.index[0].tolist(),
            "positions": inputs.positions[:, 0].tolist(),
            "image_positions": layout.image_positions[0].tolist(),
            "image_sizes": layout.image_sizes[0].tolist(),
            "prompt_length": int(layout.prompt_lengths[0]),
        })
    Path(sys.argv[1]).write_text(json.dumps(out))


if __name__ == "__main__":
    main()

"""Write pixel test vectors for tests/preprocess.test.mjs: decoded RGB source frames of a fire and
the reference frame/fovea patches. Output is a tensor bundle (large; keep it under .cache).

Usage: python tools/export_pixel_vectors.py OUT.bin FIRE.npz
"""

import io
import sys
from pathlib import Path

import mlx.core as mx
import numpy as np
from dexter_server.config import CAPTURE_SIZES
from dexter_server.mlx_runner import MlxRunner
from PIL import Image

from bundle import write_bundle
from golden import MODEL_DIR, load_fire


def main() -> None:
    runner = MlxRunner.load(MODEL_DIR, mx.float32, CAPTURE_SIZES)
    fire = load_fire(Path(sys.argv[2]))
    p = runner.prepare(fire)
    frames = [np.array(Image.open(io.BytesIO(j)).convert("RGB")) for j in fire.jpegs]
    arrays = {
        "earlier": frames[0], "newest": frames[1],
        "frame_patches": p.inputs.frame.patches.astype(np.float32),
        "fovea_patches": p.inputs.fovea.patches.astype(np.float32),
    }
    meta = {"cursor": list(fire.states[-1][:2]), "frame_grid": [p.inputs.frame.height, p.inputs.frame.width],
            "fovea_grid": [p.inputs.fovea.height, p.inputs.fovea.width], "fovea_box": p.batch["fovea_box"][0].tolist()}
    write_bundle(Path(sys.argv[1]), arrays, meta)


if __name__ == "__main__":
    main()

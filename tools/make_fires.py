"""Build evaluation fires from the rendered scenes (tools/scenes.mjs).

Each task gets three cursor histories of 60 states at 30 Hz:
  far   - the cursor rests at a fixed point far from the target;
  mid   - the cursor moves toward the target and is halfway there;
  near  - the cursor arrived on the target 0.3 s ago and rests on it.
The newest frame shows the cursor at the newest state, the earlier frame at the state 0.2 s before.
Frames are JPEG quality 50, as the reference client sends them.

Usage: python tools/make_fires.py SCENES_DIR OUT_DIR
"""

import io
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

HZ = 30
ROWS = 60
FRAME_GAP = 6  # 0.2 s at 30 Hz
ARROW = [(0, 0), (0, 17), (4, 13), (7, 20), (9, 19), (6, 12), (12, 12)]


def draw_cursor(image: Image.Image, x: float, y: float) -> Image.Image:
    out = image.copy()
    points = [(x + px, y + py) for px, py in ARROW]
    ImageDraw.Draw(out).polygon(points, fill=(0, 0, 0), outline=(255, 255, 255), width=1)
    return out


def jpeg(image: Image.Image) -> bytes:
    buffer = io.BytesIO()
    image.convert("RGB").save(buffer, format="JPEG", quality=50)
    return buffer.getvalue()


def ease(t: np.ndarray) -> np.ndarray:
    return t * t * (3 - 2 * t)


def path_states(start, end, arrive_row: int, progress: float) -> np.ndarray:
    """Positions for ROWS states: move from start toward end; `progress` of the path is done at the
    newest row, or the cursor arrives at `arrive_row` and rests."""
    rows = np.arange(ROWS)
    if progress < 1.0:
        move_rows = 24
        t = np.clip((rows - (ROWS - 1 - move_rows)) / move_rows, 0, 1) * progress
    else:
        t = np.clip((rows - (arrive_row - 24)) / 24, 0, 1)
    t = ease(t)
    return np.stack([start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t], axis=1)


def main() -> None:
    scenes, out = Path(sys.argv[1]), Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    tasks = json.loads((scenes / "targets.json").read_text())
    rng = np.random.default_rng(7)
    index = []
    for i, task in enumerate(tasks):
        image = Image.open(scenes / f"{task['scene']}.png").convert("RGB")
        w, h = image.size
        bx, by, bw, bh = task["box"]
        target = np.array([bx + bw / 2, by + bh / 2])
        while True:
            far = rng.uniform([0.1 * w, 0.15 * h], [0.9 * w, 0.9 * h])
            if np.linalg.norm(far - target) > 0.35 * w:
                break
        variants = {
            "far": np.repeat(far[None], ROWS, axis=0),
            "mid": path_states(far, target, 0, 0.5),
            "near": path_states(far, target, ROWS - 1 - 9, 1.0),
        }
        for name, xy in variants.items():
            states = np.zeros((ROWS, 5), dtype=np.float32)
            states[:, 0] = xy[:, 0] / w
            states[:, 1] = xy[:, 1] / h
            frames = [draw_cursor(image, *xy[-1 - FRAME_GAP]), draw_cursor(image, *xy[-1])]
            prompt = f"Device: pc. Screen: {w}x{h}. Task: {task['task']}"
            stem = f"scene_{i:02d}_{name}"
            jpegs = np.empty((1, 2), dtype=object)
            jpegs[0, 0], jpegs[0, 1] = jpeg(frames[0]), jpeg(frames[1])
            np.savez(
                out / f"{stem}.npz",
                JPEGS=jpegs,
                STATES=states[None],
                OBS_TIMES=(np.arange(ROWS, dtype=np.float64) / HZ)[None],
                INSTRUCTION_START=np.zeros((1, 1)),
                TASK=np.array([[prompt.encode()]], dtype=object),
            )
            index.append({"fire": stem, "scene": task["scene"], "task": task["task"], "variant": name,
                          "box": [bx / w, by / h, bw / w, bh / h], "cursor": [float(xy[-1, 0] / w), float(xy[-1, 1] / h)]})
    (out / "index.json").write_text(json.dumps(index, indent=1))
    print(len(index), "fires")


if __name__ == "__main__":
    main()

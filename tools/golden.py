"""Dump reference tensors for one or more fires, for validating the browser runtime.

The reference is the MLX backbone of Steelman-Labs/dexter (the same code path as its Mac server)
in float32, with the PyTorch heads it ships. For each fire the bundle holds the prepared inputs
(token ids, layout, patches, projected cursor states), intermediate activations, and the head
outputs.

Usage: python tools/golden.py OUT_DIR FIRE.npz [FIRE.npz ...] [--dtype f32|bf16]
"""

import argparse
import json
import time
from pathlib import Path

import mlx.core as mx
import numpy as np
import torch
from dexter_mlx.backbone import gather_slots
from dexter_mlx.decoder import centred_rms_norm, text_rotary_tables
from dexter_model.prefix import assemble_prefix_batch, count_head_slots, count_layout_tokens
from dexter_server.config import CAPTURE_SIZES
from dexter_server.mlx_runner import MlxRunner
from dexter_server.runner import Fire

from bundle import write_bundle

ROOT = Path(__file__).resolve().parents[1]
MODEL_DIR = ROOT / ".cache/dexter-hf"
LAYERS_KEPT = (0, 3, 12, 23)


def load_fire(path: Path) -> Fire:
    raw = np.load(path, allow_pickle=True)
    return Fire(
        list(raw["JPEGS"][0]),
        raw["STATES"][0].tolist(),
        raw["OBS_TIMES"][0].tolist(),
        float(raw["INSTRUCTION_START"][0, 0]),
        raw["TASK"][0, 0].decode() if isinstance(raw["TASK"][0, 0], bytes) else str(raw["TASK"][0, 0]),
    )


def to_np(array: mx.array) -> np.ndarray:
    return np.asarray(array.astype(mx.float32))


def dump(runner: MlxRunner, fire: Fire, out: Path) -> dict:
    prepared = runner.prepare(fire)
    inputs, layout = prepared.inputs, prepared.layout
    backbone = runner.backbone
    started = time.perf_counter()
    frame = backbone.encode_image(inputs.frame)
    fovea = backbone.encode_image(inputs.fovea)
    dtype = backbone.embed_tokens.weight.dtype
    text = backbone.embed_tokens(mx.array(inputs.token_ids))
    state = backbone.state_proj(mx.array(inputs.projection_state).astype(dtype))
    sources = {
        inputs.segments["TEXT"]: text,
        inputs.segments["STATE"]: state,
        inputs.segments["FOVEA"]: fovea[None],
        inputs.segments["HEAD"]: backbone.head_tokens.weight[None],
        inputs.segments["FRAME"]: frame[None],
    }
    embeds = gather_slots(inputs, sources)
    language = backbone.language
    cos, sin = text_rotary_tables(language.shape, inputs.positions)
    hidden = embeds
    kept = {}
    for index, layer in enumerate(language.layers):
        hidden = layer(hidden, cos, sin)
        if index in LAYERS_KEPT:
            kept[f"layer{index}"] = to_np(hidden[0])
    final = centred_rms_norm(hidden, language.norm.weight, language.shape.eps)
    mx.eval(final)
    elapsed = time.perf_counter() - started
    final_np = to_np(final)
    prefix = assemble_prefix_batch(
        layout, torch.from_numpy(to_np(embeds)), count_layout_tokens(layout), count_head_slots(layout)
    )
    with torch.inference_mode():
        heads = runner.heads.predict_heads(torch.from_numpy(final_np), prefix)
    actions, raw, pointer, status = runner.read_heads(prepared, to_np(embeds), final_np)
    arrays = {
        "token_ids": np.asarray(inputs.token_ids[0], dtype=np.int32),
        "segment": np.asarray(inputs.segment[0], dtype=np.int32),
        "index": np.asarray(inputs.index[0], dtype=np.int32),
        "positions": np.asarray(inputs.positions[:, 0], dtype=np.int32),
        "image_positions": layout.image_positions[0].numpy().astype(np.float32),
        "image_sizes": layout.image_sizes[0].numpy().astype(np.float32),
        "frame_patches": inputs.frame.patches.astype(np.float32),
        "fovea_patches": inputs.fovea.patches.astype(np.float32),
        "projection_state": inputs.projection_state[0].astype(np.float32),
        "frame_features": to_np(frame),
        "fovea_features": to_np(fovea),
        "embeds": to_np(embeds[0]),
        **kept,
        "hidden": final_np[0],
        "heatmap": heads.pointer.heatmap[0].float().numpy(),
        "status_logits": heads.status[0].float().numpy(),
        "gesture_logits": heads.gesture[0].float().numpy(),
        "pointer_xy": pointer[0].astype(np.float32),
        "status": status[0].astype(np.float32),
        "actions": actions[0].astype(np.float32),
        "rope_cos": np.asarray(cos[0]),
        "rope_sin": np.asarray(sin[0]),
    }
    meta = {
        "task": fire.task,
        "frame_grid": [inputs.frame.height, inputs.frame.width],
        "fovea_grid": [inputs.fovea.height, inputs.fovea.width],
        "prompt_length": int(layout.prompt_lengths[0]),
        "seq_len": int(layout.segment.shape[1]),
        "backbone_seconds": elapsed,
        "fovea_box": prepared.batch["fovea_box"][0].tolist(),
        "source_wh": prepared.batch["observation.source_screen_wh"][0].tolist(),
    }
    size = write_bundle(out, arrays, meta)
    return {"file": out.name, "bytes": size, **meta, "pointer_xy": pointer[0].tolist(), "status": status[0].tolist()}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("fires", nargs="+", type=Path)
    parser.add_argument("--dtype", choices=("f32", "bf16"), default="f32")
    args = parser.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)
    runner = MlxRunner.load(MODEL_DIR, mx.float32 if args.dtype == "f32" else mx.bfloat16, CAPTURE_SIZES)
    summary = []
    for path in args.fires:
        summary.append(dump(runner, load_fire(path), args.out_dir / f"{path.stem}.{args.dtype}.bin"))
        print(json.dumps(summary[-1]))
    (args.out_dir / f"index.{args.dtype}.json").write_text(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()

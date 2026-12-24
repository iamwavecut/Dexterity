"""Fake-quantization study of Dexter-1 weights.

Each configuration replaces the selected linear weights with their dequantized values (any rotation
folded back, as a decode-at-load runtime would see them) and runs the MLX float32 reference on
real inputs. The head outputs are compared with the unquantized float32 model:
  pointer  - distance of the chosen point in screen pixels (1280x800 inputs);
  gesture  - argmax agreement of the 7 step gestures;
  status   - argmax agreement of the task status and the largest probability change;
  hit      - share of scene fires whose pointer falls inside the target element box.
Calibration statistics (Hessians X^T X of each linear input) come from the scene fires of tasks
0-7; tasks 8-15 and the parity fires are held out.

Configuration grammar: METHOD-bBITS[-gGROUP], comma separated. Methods:
  rtn     groupwise asymmetric min-max rounding with an MSE clip search (no data)
  hqq     half-quadratic optimized zero points (no data)
  gptq    GPTQ, act-order, static groups, same grid as rtn
  hgptq   GPTQ after a randomized block-Hadamard rotation of the input dimension
  orbit   OrbitQuant: RPBH rotation, BF16 row norm, unit-sphere Lloyd-Max codes (no data)
  orbitg  OrbitQuant codes chosen with its GPTQ rounding
  tcqh    trellis codes (tools/tcq_codec.py) with LDLQ, both sides rotated
  tcqo    the same with only the input side rotated
  f16     no quantization (reference check)

Usage:
  python tools/quant_eval.py --configs rtn-b4-g128,orbit-b3 [--scope lm,vision,merger]
                             [--embed rtn-b4-g128] [--out research/raw/quant.json]
"""

import argparse
import contextlib
import dataclasses
import json
import math
import re
import os
import sys
import time
from pathlib import Path

import mlx.core as mx
import mlx.nn as nn
import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, os.environ.get("ORBITQUANT_SRC", str(ROOT.parent / "OrbitQuant/src")))

from dexter_model.prefix import assemble_prefix_batch, count_head_slots, count_layout_tokens  # noqa: E402
from dexter_server.config import CAPTURE_SIZES  # noqa: E402
from dexter_server.mlx_runner import MlxRunner  # noqa: E402
from orbitquant.codebooks.lloyd_max import get_codebook  # noqa: E402
from orbitquant.gptq import gptq_round  # noqa: E402
from orbitquant.rotations.rpbh import get_pre_rotation, get_rpbh_rotation  # noqa: E402

from dexter_server.runner import Fire, ServedSizes  # noqa: E402
from golden import MODEL_DIR, load_fire  # noqa: E402
import tcq_codec  # noqa: E402
from tcq_codec import SEQ as TILE_VALUES  # noqa: E402
from make_fires import FRAME_GAP, ROWS, draw_cursor, jpeg  # noqa: E402
from PIL import Image  # noqa: E402

PARITY = sorted((ROOT / "tests/fixtures/parity").glob("fire_*.npz"))
SCENE_DIR = ROOT / ".cache/fires"
SCENE_IMAGES = ROOT / ".cache/scenes"
CALIBRATION_TASKS = range(0, 8)
FAST_ROWS = 8
SKIP_SUFFIXES = ("in_proj_b", "in_proj_a")
torch.set_num_threads(max(1, os.cpu_count() - 2))


# ----------------------------------------------------------------------------- quantizers

def minmax(Wg: torch.Tensor, bits: int, shrink: float):
    qmax = 2**bits - 1
    lo, hi = Wg.amin(-1, keepdim=True) * shrink, Wg.amax(-1, keepdim=True) * shrink
    lo, hi = lo.clamp(max=0), hi.clamp(min=0)
    scale = ((hi - lo) / qmax).clamp_min(1e-10)
    return scale, torch.round(-lo / scale)


def fake(W: torch.Tensor, scale: torch.Tensor, zero: torch.Tensor, bits: int) -> torch.Tensor:
    q = torch.clamp(torch.round(W / scale) + zero, 0, 2**bits - 1)
    return (q - zero) * scale


def grid(W: torch.Tensor, bits: int, group: int, clip: bool = True):
    """Per-group scale and zero [rows, groups, 1] chosen by an MSE search over clip ratios."""
    rows, cols = W.shape
    Wg = W.reshape(rows, cols // group, group)
    best_err = best_scale = best_zero = None
    for shrink in np.linspace(1.0, 0.55, 10) if clip else [1.0]:
        scale, zero = minmax(Wg, bits, float(shrink))
        err = (fake(Wg, scale, zero, bits) - Wg).pow(2).sum(-1, keepdim=True)
        if best_err is None:
            best_err, best_scale, best_zero = err, scale, zero
        else:
            better = err < best_err
            best_err = torch.where(better, err, best_err)
            best_scale = torch.where(better, scale, best_scale)
            best_zero = torch.where(better, zero, best_zero)
    return best_scale, best_zero


def rtn(W, bits, group):
    rows, cols = W.shape
    scale, zero = grid(W, bits, group)
    return fake(W.reshape(rows, cols // group, group), scale, zero, bits).reshape(rows, cols)


def hqq(W, bits, group, iters=20, p=0.7, beta=10.0, kappa=1.01):
    """Half-quadratic quantization (Badri & Shaji, 2023): optimizes the zero point against an
    l_p<1 error with a fixed min-max scale."""
    rows, cols = W.shape
    Wg = W.reshape(rows, cols // group, group)
    qmax = 2**bits - 1
    lo, hi = Wg.amin(-1, keepdim=True), Wg.amax(-1, keepdim=True)
    scale = ((hi - lo) / qmax).clamp_min(1e-10)
    zero = -lo / scale
    best, best_err = None, None
    for _ in range(iters):
        q = torch.clamp(torch.round(Wg / scale + zero), 0, qmax)
        r = (q - zero) * scale
        e = Wg - r
        e = torch.sign(e) * torch.relu(e.abs() - e.abs().clamp_min(1e-12).pow(p - 1) / beta)
        zero = (q - (Wg - e) / scale).mean(-1, keepdim=True)
        beta *= kappa
        q = torch.clamp(torch.round(Wg / scale + zero), 0, qmax)
        r = (q - zero) * scale
        err = (Wg - r).abs().mean()
        if best_err is None or err < best_err:
            best, best_err = r, err
    return best.reshape(rows, cols)


def damped_inverse_factor(H: torch.Tensor, damp: float = 0.01):
    cols = H.shape[0]
    mean = torch.diagonal(H).mean()
    eye = torch.eye(cols, dtype=H.dtype)
    for level in (damp, damp * 10, damp * 100, 1.0):
        L, info = torch.linalg.cholesky_ex(H + level * mean * eye)
        if info == 0:
            U, info = torch.linalg.cholesky_ex(torch.cholesky_inverse(L), upper=True)
            if info == 0:
                return U
    raise torch.linalg.LinAlgError("Hessian not positive definite")


def gptq(W, H, bits, group, block=128, act_order=True):
    W = W.clone()
    rows, cols = W.shape
    scale, zero = (t.squeeze(-1) for t in grid(W, bits, group))
    H = H.clone()
    dead = torch.diagonal(H) == 0
    H[dead, dead] = 1
    W[:, dead] = 0
    perm = torch.argsort(torch.diagonal(H), descending=True) if act_order else torch.arange(cols)
    W, H = W[:, perm], H[perm][:, perm]
    groups = perm // group
    Hinv = damped_inverse_factor(H)
    Q = torch.zeros_like(W)
    for i1 in range(0, cols, block):
        i2 = min(i1 + block, cols)
        W1 = W[:, i1:i2].clone()
        E1 = torch.zeros_like(W1)
        Hinv1 = Hinv[i1:i2, i1:i2]
        for i in range(i2 - i1):
            g = groups[i1 + i]
            w = W1[:, i]
            q = fake(w, scale[:, g], zero[:, g], bits)
            Q[:, i1 + i] = q
            err = (w - q) / Hinv1[i, i]
            W1[:, i:] -= err[:, None] * Hinv1[i, i:][None, :]
            E1[:, i] = err
        W[:, i2:] -= E1 @ Hinv[i1:i2, i2:]
    out = torch.empty_like(Q)
    out[:, perm] = Q
    return out


class Rotation:
    """OrbitQuant's RPBH rotation (one or two rounds) of the input dimension."""

    def __init__(self, dim: int, seed: int = 0):
        self.rot = get_rpbh_rotation(dim, seed, "paper")
        self.pre = get_pre_rotation(dim, seed=seed, block_size="paper", rotation_rounds="auto")

    def to(self, W):
        return self.rot.apply_to_weight(self.pre.apply_to_weight(W) if self.pre else W)

    def back(self, W):
        W = self.rot.apply_inverse_to_weight(W)
        return self.pre.apply_inverse_to_weight(W) if self.pre else W

    def hessian(self, H):
        return self.to(self.to(H).T.contiguous())


def orbit(W, H, bits, use_gptq):
    rotation = Rotation(W.shape[1])
    Wr = rotation.to(W)
    codebook = get_codebook(W.shape[1], bits, 3)
    if use_gptq:
        codes, scale = gptq_round(Wr, rotation.hessian(H), bits=bits)
    else:
        scale = Wr.norm(dim=1).to(torch.bfloat16).to(torch.float32).clamp_min(1e-10)
        codes = torch.bucketize(Wr / scale[:, None], codebook.boundaries)
    deq = codebook.centroids[codes.long()] * scale[:, None]
    return rotation.back(deq)


def tcq(W, H, bits, L=12, two_sided=True):
    """Trellis-coded quantization (tools/tcq_codec.py), dequantized in the original basis."""
    return tcq_codec.encode(W, H, bits, L, two_sided)["deq"]


def parse(config: str) -> dict:
    """METHOD-bBITS[-gGROUP][-lL][~PART=BITS ...]: PART is lm, vision, merger or a regex on the
    module name; it overrides the bit width of the matching modules (later entries win)."""
    base, *overrides = config.split("~")
    parts = base.split("-")
    out = {"method": parts[0], "bits": 16, "group": 128, "L": 12, "overrides": []}
    keys = {"b": "bits", "g": "group", "l": "L"}
    for part in parts[1:]:
        out[keys[part[0]]] = int(part[1:])
    for item in overrides:
        key, value = item.rsplit("=", 1)
        out["overrides"].append((key, int(value)))
    return out


def module_spec(spec: dict, name: str) -> dict:
    part = "lm" if name.startswith("language.") else "vision" if name.startswith("visual.blocks.") else "merger"
    bits = spec["bits"]
    for key, value in spec.get("overrides", []):
        if key == part or (key not in ("lm", "vision", "merger") and re.search(key, name)):
            bits = value
    return {**spec, "bits": bits}


def bits_per_weight(spec: dict, cols: int) -> float:
    method, bits, group = spec["method"], spec["bits"], spec["group"]
    if method == "f16":
        return 16.0
    if method in ("orbit", "orbitg"):
        return bits + 16 / cols
    if method in ("tcq", "tcqh", "tcqo", "tcqr"):
        return bits + (spec["L"] - bits) / TILE_VALUES + 16 / cols
    if method == "hqq":
        return bits + 32 / group
    return bits + (16 + bits) / group


def quantize(spec: dict, W: torch.Tensor, H: torch.Tensor | None) -> torch.Tensor:
    method, bits, group = spec["method"], spec["bits"], spec["group"]
    if method == "f16":
        return W.to(torch.float16).to(torch.float32)
    if method == "rtn":
        return rtn(W, bits, group)
    if method == "hqq":
        return hqq(W, bits, group)
    if method == "gptq":
        return gptq(W, H, bits, group)
    if method == "hgptq":
        rotation = Rotation(W.shape[1])
        return rotation.back(gptq(rotation.to(W), rotation.hessian(H), bits, group))
    if method == "orbit":
        return orbit(W, None, bits, False)
    if method == "orbitg":
        return orbit(W, H, bits, True)
    if method == "tcq":
        return tcq(W, None, bits, spec["L"])
    if method == "tcqh":
        return tcq(W, H, bits, spec["L"])
    if method == "tcqo":
        return tcq(W, H, bits, spec["L"], two_sided=False)
    if method == "tcqr":
        return tcq(W, None, bits, spec["L"], two_sided=False)
    raise ValueError(f"unknown method {method}")


# ----------------------------------------------------------------------------- harness

def target_linears(backbone, scope: set[str]) -> dict[str, nn.Linear]:
    out = {}
    for name, module in backbone.named_modules():
        if not isinstance(module, nn.Linear) or name.endswith(SKIP_SUFFIXES):
            continue
        part = "lm" if name.startswith("language.") else "vision" if name.startswith("visual.blocks.") else (
            "merger" if name.startswith("visual.merger.") else None)
        if part in scope:
            out[name] = module
    return dict(sorted(out.items()))


@contextlib.contextmanager
def fast_profile(runner: MlxRunner):
    """The runner reads its inputs at the sizes of the Fast profile (PROFILES in runtime/src/preprocess.js)
    and takes 8 cursor states: pass it fires cut with short_history()."""
    pipeline, config = runner.rows.image_pipeline, runner.model_config
    spec = runner.layout_spec
    targets = [(pipeline, {"native": dataclasses.replace(pipeline.native, max_pixels=262144, fovea_crop_px=128, fovea_render_px=192)}),
               (runner, {"max_image_pixels": 262144})]
    targets += [(c, {"fovea_crop_px": 128, "fovea_render_px": 192, "n_history_cursor_states": FAST_ROWS})
                for c in {id(c): c for c in (config, spec.config)}.values()]
    kept = [(obj, key, getattr(obj, key)) for obj, values in targets for key in values] + [(runner, "sizes", runner.sizes)]
    try:
        for obj, values in targets:
            for key, value in values.items():
                object.__setattr__(obj, key, value)
        runner.sizes = ServedSizes(pipeline, CAPTURE_SIZES)
        yield
    finally:
        for obj, key, value in kept:
            object.__setattr__(obj, key, value)


def short_history(fire: Fire) -> Fire:
    return dataclasses.replace(fire, states=fire.states[-FAST_ROWS:], times=fire.times[-FAST_ROWS:])


class HessianCollector:
    """Accumulates X^T X of the input of every target linear while the model runs."""

    def __init__(self, modules: dict[str, nn.Linear]):
        self.names = {id(m): n for n, m in modules.items()}
        self.H: dict[str, mx.array] = {}
        self.rows: dict[str, int] = {}

    def __enter__(self):
        self.original = nn.Linear.__call__
        collector = self

        def call(module, x):
            name = collector.names.get(id(module))
            if name is not None:
                x2 = x.reshape(-1, x.shape[-1]).astype(mx.float32)
                h = x2.T @ x2
                collector.H[name] = collector.H[name] + h if name in collector.H else h
                collector.rows[name] = collector.rows.get(name, 0) + x2.shape[0]
            return collector.original(module, x)

        nn.Linear.__call__ = call
        return self

    def flush(self):
        mx.eval(list(self.H.values()))

    def __exit__(self, *exc):
        nn.Linear.__call__ = self.original

    def torch(self, name: str) -> torch.Tensor:
        return torch.from_numpy(np.asarray(self.H[name] / self.rows[name])).to(torch.float64).float()


def collect_hessians(runner: MlxRunner, modules: dict[str, nn.Linear], paths: list[Path], profiles: str):
    """Hessian of each module by name, from the fires read in the given input profiles ("full", "fast" or
    "full,fast"). Every profile has the same weight, although Fast has fewer rows."""
    collectors = []
    for profile in profiles.split(","):
        fast = {"full": False, "fast": True}[profile]
        started = time.perf_counter()
        collector = HessianCollector(modules)
        with fast_profile(runner) if fast else contextlib.nullcontext(), collector:
            for path in paths:
                fire = load_fire(path)
                outputs(runner, runner.prepare(short_history(fire) if fast else fire))
                collector.flush()
        collectors.append(collector)
        print(f"{profile} hessians from {len(paths)} fires in {time.perf_counter() - started:.0f}s", flush=True)
    return lambda name: sum(c.torch(name) for c in collectors) / len(collectors)


def outputs(runner: MlxRunner, prepared) -> dict:
    out = runner.backbone.encode_prefix(prepared.inputs)
    actions, _, pointer, status = runner.read_heads(prepared, out.embeds, out.hidden)
    layout = prepared.layout
    prefix = assemble_prefix_batch(layout, torch.from_numpy(out.embeds), count_layout_tokens(layout), count_head_slots(layout))
    with torch.inference_mode():
        aux = runner.heads.predict_heads(torch.from_numpy(out.hidden), prefix)
    return {
        "pointer": pointer[0].astype(np.float64),
        "status": status[0].astype(np.float64),
        "gesture": aux.gesture[0].float().numpy().astype(np.float64),
        "actions": actions[0],
        "heads": out.hidden[0, -4:].astype(np.float64),
    }


def compare(ref: list[dict], got: list[dict], fires: list[dict]) -> dict:
    rows = []
    for r, g, f in zip(ref, got, fires):
        wh = np.array(f["wh"], dtype=np.float64)
        gap = float(np.linalg.norm((g["pointer"] - r["pointer"]) * wh))
        jump = float(np.linalg.norm((r["pointer"] - np.asarray(f["cursor"])) * wh))
        cos = float(np.mean(np.sum(g["heads"] * r["heads"], -1) / (np.linalg.norm(g["heads"], axis=-1) * np.linalg.norm(r["heads"], axis=-1))))
        row = {
            "fire": f["name"], "held_out": f["held_out"], "gap_px": gap, "jump_px": jump,
            "rel_gap": gap / max(jump, 16.0),
            "gesture_same": int(np.argmax(g["gesture"]) == np.argmax(r["gesture"])),
            "status_same": int(np.argmax(g["status"]) == np.argmax(r["status"])),
            "status_dp": float(np.abs(g["status"] - r["status"]).max()),
            "actions_same": int(np.array_equal(g["actions"][:, 2:], r["actions"][:, 2:])),
            "head_cos": cos,
        }
        if f.get("box"):
            x, y, w, h = f["box"]
            px, py = g["pointer"]
            row["hit"] = int(x <= px <= x + w and y <= py <= y + h)
        rows.append(row)
    return rows


def summarize(rows: list[dict]) -> dict:
    if not rows:
        return {}
    gaps = np.array([r["gap_px"] for r in rows])
    hits = [r["hit"] for r in rows if "hit" in r]
    return {
        "n": len(rows),
        "gap_px_median": round(float(np.median(gaps)), 2),
        "gap_px_p90": round(float(np.quantile(gaps, 0.9)), 2),
        "gap_px_max": round(float(gaps.max()), 2),
        "within_5px": round(float(np.mean(gaps <= 5)), 3),
        "rel_gap_median": round(float(np.median([r["rel_gap"] for r in rows])), 3),
        "rel_gap_p90": round(float(np.quantile([r["rel_gap"] for r in rows], 0.9)), 3),
        "gesture_agree": round(float(np.mean([r["gesture_same"] for r in rows])), 3),
        "status_agree": round(float(np.mean([r["status_same"] for r in rows])), 3),
        "status_dp_max": round(float(max(r["status_dp"] for r in rows)), 4),
        "actions_agree": round(float(np.mean([r["actions_same"] for r in rows])), 3),
        "head_cos_min": round(float(min(r["head_cos"] for r in rows)), 5),
        "hit": round(float(np.mean(hits)), 3) if hits else None,
    }


def episodes() -> list[dict]:
    """Two closed-loop episodes per scene task: start from the 'far' cursor of the fire set and from
    its point mirrored through the screen centre."""
    tasks = json.loads((SCENE_IMAGES / "targets.json").read_text())
    index = {item["fire"]: item for item in json.loads((SCENE_DIR / "index.json").read_text())}
    out = []
    for i, task in enumerate(tasks):
        far = index[f"scene_{i:02d}_far"]["cursor"]
        for start in (far, [1 - far[0], 1 - far[1]]):
            out.append({"task_index": i, "scene": task["scene"], "task": task["task"], "start": start,
                        "box": index[f"scene_{i:02d}_far"]["box"]})
    return out


def rollout(runner: MlxRunner, episode: dict, images: dict, max_steps: int = 16) -> dict:
    """Run the model in closed loop on a static screenshot until the first left press.

    The model reads frame f and returns rows for frames f+2..f+5; the next request is at f+4, as in
    the reference client's StepPlayer when inference keeps up. A frame with no planned row keeps the
    previous position with the buttons up."""
    image = images[episode["scene"]]
    w, h = image.size
    states = [[episode["start"][0], episode["start"][1], 0.0, 0.0, 0.0] for _ in range(ROWS)]
    planned: dict[int, list[float]] = {}
    prompt = f"Device: pc. Screen: {w}x{h}. Task: {episode['task']}"
    f = ROWS - 1
    for step in range(max_steps):
        history = states[f - ROWS + 1:f + 1]
        frames = [draw_cursor(image, history[-1 - FRAME_GAP][0] * w, history[-1 - FRAME_GAP][1] * h),
                  draw_cursor(image, history[-1][0] * w, history[-1][1] * h)]
        fire = Fire([jpeg(frames[0]), jpeg(frames[1])], history, [g / 30 for g in range(f - ROWS + 1, f + 1)], 0.0, prompt)
        result = runner.run(fire)
        for k, row in enumerate(result.actions.tolist()):
            planned[f + 2 + k] = row
        for g in range(f + 1, f + 5):
            row = planned.get(g) or [states[g - 1][0], states[g - 1][1], 0.0, 0.0, 0.0]
            states.append([float(v) for v in row])
            if row[2] >= 0.5 and states[g - 1][2] < 0.5:
                x, y, bw, bh = episode["box"]
                px, py = row[0], row[1]
                return {"clicked": True, "steps": step + 1, "xy": [px, py],
                        "hit": int(x <= px <= x + bw and y <= py <= y + bh)}
        f += 4
    return {"clicked": False, "steps": max_steps, "xy": states[-1][:2], "hit": 0}


def run_episodes(runner, eps, images) -> list[dict]:
    return [rollout(runner, e, images) for e in eps]


def summarize_episodes(runs: list[dict], ref: list[dict]) -> dict:
    same = [np.hypot((r["xy"][0] - q["xy"][0]) * 1280, (r["xy"][1] - q["xy"][1]) * 800)
            for r, q in zip(runs, ref) if r["clicked"] and q["clicked"]]
    return {
        "episodes": len(runs),
        "success": round(float(np.mean([r["hit"] for r in runs])), 3),
        "clicked": round(float(np.mean([r["clicked"] for r in runs])), 3),
        "steps_mean": round(float(np.mean([r["steps"] for r in runs])), 2),
        "click_gap_px_median": round(float(np.median(same)), 1) if same else None,
    }


def load_fires(limit: int | None) -> list[dict]:
    fires = [{"name": p.stem, "path": p, "held_out": True, "box": None, "task_index": None} for p in PARITY]
    index = json.loads((SCENE_DIR / "index.json").read_text())
    for item in index:
        task_index = int(item["fire"].split("_")[1])
        fires.append({"name": item["fire"], "path": SCENE_DIR / f"{item['fire']}.npz", "box": item["box"],
                      "held_out": task_index not in CALIBRATION_TASKS, "task_index": task_index})
    return fires[:limit] if limit else fires


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--configs", required=True)
    parser.add_argument("--scope", default="lm,vision,merger")
    parser.add_argument("--embed", default="", help="quantizer for the token embedding table, e.g. rtn-b4-g128")
    parser.add_argument("--profiles", default="full", help="input profiles of the calibration: full, fast or full,fast")
    parser.add_argument("--limit", type=int)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--rollouts", action="store_true", help="also run closed-loop click episodes")
    parser.add_argument("--skip-open-loop", action="store_true")
    args = parser.parse_args()
    scope = set(args.scope.split(","))

    runner = MlxRunner.load(MODEL_DIR, mx.float32, CAPTURE_SIZES)
    fires = load_fires(args.limit)
    prepared = []
    for f in fires:
        fire = load_fire(f["path"])
        p = runner.prepare(fire)
        f["wh"] = p.batch["observation.source_screen_wh"][0].tolist()
        f["cursor"] = list(fire.states[-1][:2])
        if f["box"]:
            f["box"] = [f["box"][0], f["box"][1], f["box"][2], f["box"][3]]
        prepared.append(p)
    modules = target_linears(runner.backbone, scope)
    originals = {n: m.weight for n, m in modules.items()}
    embed_original = runner.backbone.embed_tokens.weight
    n_params = sum(int(np.prod(w.shape)) for w in originals.values())
    print(f"{len(modules)} linears, {n_params / 1e6:.1f}M weights; {len(fires)} fires", flush=True)

    needs_data = any(parse(c)["method"] in ("gptq", "hgptq", "orbitg", "tcqh", "tcqo") for c in args.configs.split(","))
    if needs_data:
        hessian = collect_hessians(runner, modules, [f["path"] for f in fires if not f["held_out"]], args.profiles)
    started = time.perf_counter()
    reference = [outputs(runner, p) for p in prepared]
    step = (time.perf_counter() - started) / len(prepared)
    print(f"reference pass {step * 1e3:.0f} ms/fire", flush=True)
    base = compare(reference, reference, fires)
    results = {"fires": [f["name"] for f in fires], "linears": len(modules), "weights": n_params,
               "scope": sorted(scope), "reference_hit": summarize(base)["hit"], "runs": []}
    if args.rollouts:
        eps = episodes()
        images = {e["scene"]: Image.open(SCENE_IMAGES / f"{e['scene']}.png").convert("RGB") for e in eps}
        started = time.perf_counter()
        ref_eps = run_episodes(runner, eps, images)
        results["reference_episodes"] = {"summary": summarize_episodes(ref_eps, ref_eps), "runs": ref_eps}
        print(json.dumps({"reference_episodes": results["reference_episodes"]["summary"],
                          "seconds": round(time.perf_counter() - started, 1)}), flush=True)

    for config in args.configs.split(","):
        spec = parse(config)
        started = time.perf_counter()
        total_bits = 0.0
        for name, module in modules.items():
            W = torch.from_numpy(np.asarray(originals[name])).float()
            H = hessian(name) if spec["method"] in ("gptq", "hgptq", "orbitg", "tcqh", "tcqo") else None
            mspec = module_spec(spec, name)
            W_hat = quantize(mspec, W, H)
            module.weight = mx.array(W_hat.numpy().astype(np.float32))
            total_bits += bits_per_weight(mspec, W.shape[1]) * W.numel()
        embed_bits = None
        if args.embed:
            espec = parse(args.embed)
            E = torch.from_numpy(np.asarray(embed_original)).float()
            runner.backbone.embed_tokens.weight = mx.array(quantize(espec, E, None).numpy())
            embed_bits = bits_per_weight(espec, E.shape[1])
        quant_s = time.perf_counter() - started
        run = {"config": config, "embed": args.embed or None, "bpw": round(total_bits / n_params, 3),
               "embed_bpw": embed_bits, "quant_seconds": round(quant_s, 1)}
        if not args.skip_open_loop:
            got = [outputs(runner, p) for p in prepared]
            rows = compare(reference, got, fires)
            run.update({
                "held_out": summarize([r for r in rows if r["held_out"]]),
                "calibration": summarize([r for r in rows if not r["held_out"]]),
                "all": summarize(rows), "rows": rows,
            })
        if args.rollouts:
            got_eps = run_episodes(runner, eps, images)
            run["episodes"] = summarize_episodes(got_eps, ref_eps)
            run["episode_runs"] = got_eps
        results["runs"].append(run)
        print(json.dumps({k: v for k, v in run.items() if k not in ("rows", "episode_runs")}), flush=True)
        for name, module in modules.items():
            module.weight = originals[name]
        runner.backbone.embed_tokens.weight = embed_original
        if args.out:
            args.out.write_text(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()

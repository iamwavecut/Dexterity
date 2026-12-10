"""Convert the Dexter-1 checkpoint into the tensor layout the WGSL runtime reads.

Large matrices become float16 [out, in] (PyTorch Linear layout), with these fusions:
  - Gated DeltaNet input projections: rows [qkv (6144); z (2048); b (16); a (16)] -> [8224, 1024]
  - full attention q/k/v: rows [q+gate (4096); k (512); v (512)] -> [5120, 1024]
  - MLP gate/up: rows interleaved g0, u0, g1, u1, ... -> [7168, 1024] (the matmul epilogue pairs them)
Norm weights, gates, heads, and small projections stay float32. lm_head is dropped (the policy
never produces text). The token embedding table goes to a separate file (see export_embeddings).

Usage: python tools/export_weights.py OUT.bin
"""

import argparse
import json
from pathlib import Path

import numpy as np
from safetensors.numpy import load_file

from bundle import write_bundle

ROOT = Path(__file__).resolve().parents[1]
CHECKPOINT = ROOT / ".cache/dexter-hf/pretrained_model/model.safetensors"
VLM = "model.vlm_with_expert.vlm.model."
LM = VLM + "language_model."
VIS = VLM + "visual."


def load_checkpoint() -> dict[str, np.ndarray]:
    return load_file(str(CHECKPOINT))


def runtime_tensors(w: dict[str, np.ndarray], *, matrix_dtype=np.float16) -> tuple[dict[str, np.ndarray], dict]:
    config = json.loads((CHECKPOINT.parent.parent / "processor/config.json").read_text())
    text, vision = config["text_config"], config["vision_config"]
    out: dict[str, np.ndarray] = {}

    def mat(name: str, value: np.ndarray) -> None:
        out[name] = value.astype(matrix_dtype)

    def vec(name: str, value: np.ndarray) -> None:
        out[name] = value.astype(np.float32)

    # vision tower
    mat("v.patch.w", w[VIS + "patch_embed.proj.weight"].reshape(vision["hidden_size"], -1))
    vec("v.patch.b", w[VIS + "patch_embed.proj.bias"])
    mat("v.pos", w[VIS + "pos_embed.weight"])
    for i in range(vision["depth"]):
        p = f"{VIS}blocks.{i}."
        for norm in ("norm1", "norm2"):
            vec(f"v{i}.{norm}.w", w[p + norm + ".weight"])
            vec(f"v{i}.{norm}.b", w[p + norm + ".bias"])
        mat(f"v{i}.qkv.w", w[p + "attn.qkv.weight"])
        vec(f"v{i}.qkv.b", w[p + "attn.qkv.bias"])
        mat(f"v{i}.proj.w", w[p + "attn.proj.weight"])
        vec(f"v{i}.proj.b", w[p + "attn.proj.bias"])
        mat(f"v{i}.fc1.w", w[p + "mlp.linear_fc1.weight"])
        vec(f"v{i}.fc1.b", w[p + "mlp.linear_fc1.bias"])
        mat(f"v{i}.fc2.w", w[p + "mlp.linear_fc2.weight"])
        vec(f"v{i}.fc2.b", w[p + "mlp.linear_fc2.bias"])
    vec("v.merger.norm.w", w[VIS + "merger.norm.weight"])
    vec("v.merger.norm.b", w[VIS + "merger.norm.bias"])
    mat("v.merger.fc1.w", w[VIS + "merger.linear_fc1.weight"])
    vec("v.merger.fc1.b", w[VIS + "merger.linear_fc1.bias"])
    mat("v.merger.fc2.w", w[VIS + "merger.linear_fc2.weight"])
    vec("v.merger.fc2.b", w[VIS + "merger.linear_fc2.bias"])

    # language model
    for i, kind in enumerate(text["layer_types"]):
        p = f"{LM}layers.{i}."
        vec(f"l{i}.in_norm", w[p + "input_layernorm.weight"])
        vec(f"l{i}.post_norm", w[p + "post_attention_layernorm.weight"])
        gate, up = w[p + "mlp.gate_proj.weight"], w[p + "mlp.up_proj.weight"]
        mat(f"l{i}.gate_up.w", np.stack([gate, up], axis=1).reshape(-1, gate.shape[1]))
        mat(f"l{i}.down.w", w[p + "mlp.down_proj.weight"])
        if kind == "linear_attention":
            a = p + "linear_attn."
            mat(f"l{i}.in_proj.w", np.concatenate([w[a + "in_proj_qkv.weight"], w[a + "in_proj_z.weight"], w[a + "in_proj_b.weight"], w[a + "in_proj_a.weight"]]))
            vec(f"l{i}.conv.w", w[a + "conv1d.weight"][:, 0, :])
            vec(f"l{i}.A_log", w[a + "A_log"])
            vec(f"l{i}.dt_bias", w[a + "dt_bias"])
            vec(f"l{i}.gdn_norm", w[a + "norm.weight"])
            mat(f"l{i}.out_proj.w", w[a + "out_proj.weight"])
        else:
            a = p + "self_attn."
            mat(f"l{i}.qkv.w", np.concatenate([w[a + "q_proj.weight"], w[a + "k_proj.weight"], w[a + "v_proj.weight"]]))
            vec(f"l{i}.q_norm", w[a + "q_norm.weight"])
            vec(f"l{i}.k_norm", w[a + "k_norm.weight"])
            mat(f"l{i}.o_proj.w", w[a + "o_proj.weight"])
    vec("norm", w[LM + "norm.weight"])

    # policy parts
    for name in ("state_proj.weight", "state_proj.bias", "head_tokens.weight",
                 "pointer_head.query.weight", "pointer_head.query.bias",
                 "pointer_head.key.weight", "pointer_head.key.bias",
                 "pointer_head.prompt_query.weight", "pointer_head.prompt_query.bias",
                 "task_status_head.projection.weight", "task_status_head.projection.bias",
                 "step_expert.projection.weight", "step_expert.projection.bias"):
        vec("h." + name.replace(".weight", ".w").replace(".bias", ".b"), w["model." + name])
    meta = {"text_config": text, "vision_config": vision, "vision_start_token_id": config["vision_start_token_id"], "vision_end_token_id": config["vision_end_token_id"]}
    return out, meta


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    weights = load_checkpoint()
    tensors, meta = runtime_tensors(weights)
    size = write_bundle(args.out, tensors, meta)
    params = sum(t.size for t in tensors.values())
    print(f"wrote {args.out} {size / 1e6:.1f} MB, {len(tensors)} tensors, {params / 1e6:.1f}M parameters")


if __name__ == "__main__":
    main()

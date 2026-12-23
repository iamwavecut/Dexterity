"""Float32 token embeddings of the prompts in tests/scenes, for bench/profile-test.html.

The f16 weights bundle has no embedding table, so the page reads the rows it needs from this file.

Usage: python tools/embedding_rows.py OUT.bin
"""

import json
import sys
from pathlib import Path

import numpy as np
from tokenizers import Tokenizer

from bundle import write_bundle
from export_weights import load_checkpoint

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    tokenizer = Tokenizer.from_file(str(ROOT / ".cache/dexter-hf/processor/tokenizer.json"))
    tasks = json.loads((ROOT / ".cache/scenes/targets.json").read_text())
    texts = [f"Device: pc. Screen: 1280x800. Task: {t['task']}\n" for t in tasks]
    texts += [f"<{i / 100:.2f} seconds>" for i in range(250)]
    ids = {i for text in texts for i in tokenizer.encode(text, add_special_tokens=False).ids}
    ids |= {tokenizer.token_to_id("<|vision_start|>"), tokenizer.token_to_id("<|vision_end|>")}
    ids = np.array(sorted(ids), dtype=np.int32)
    checkpoint = load_checkpoint()
    [name] = [n for n in checkpoint if n.endswith("embed_tokens.weight")]
    write_bundle(Path(sys.argv[1]), {"ids": ids, "rows": np.asarray(checkpoint[name][ids], dtype=np.float32)}, {})
    print(len(ids), "rows of", name)


if __name__ == "__main__":
    main()

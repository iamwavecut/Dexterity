"""Write the compact tokenizer data runtime/src/tokenizer.js reads: vocabulary strings by id, merge
rules by rank, and the added (special) tokens. Also writes test vectors from the reference
tokenizer for tests/tokenizer.test.mjs.

Usage: python tools/export_tokenizer.py OUT.json [VECTORS.json]
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / ".cache/dexter-hf/processor/tokenizer.json"

SAMPLES = [
    "Device: pc. Screen: 1280x800. Task: Click the blue Submit button\n",
    "Device: pc. Screen: 1512x982. Task: Open the File menu\n",
    "<0.40 seconds>", "<12.07 seconds>", "<0.00 seconds>",
    "Найди кнопку «Сохранить» и нажми её\n",
    "Öffne die Einstellungen, dann klicke auf 'Speichern'. It's done; we'll see.\n",
    "打开设置页面 и 検索 🔍 emoji 👩‍💻 tabs\tand  double  spaces\r\nline",
    "price $1,299.99 — 50% off!!! <|im_start|>user",
]


def main() -> None:
    data = json.loads(SOURCE.read_text())
    vocab = data["model"]["vocab"]
    by_id = [None] * len(vocab)
    for token, i in vocab.items():
        by_id[i] = token
    merges = [m if isinstance(m, str) else " ".join(m) for m in data["model"]["merges"]]
    added = [[t["id"], t["content"]] for t in data["added_tokens"]]
    out = Path(sys.argv[1])
    out.write_text(json.dumps({"vocab": by_id, "merges": merges, "added": added}, ensure_ascii=False, separators=(",", ":")))
    print(f"wrote {out} {out.stat().st_size / 1e6:.1f} MB: {len(by_id)} tokens, {len(merges)} merges, {len(added)} added")
    if len(sys.argv) > 2:
        from transformers import AutoTokenizer
        tok = AutoTokenizer.from_pretrained(str(SOURCE.parent))
        vectors = [{"text": s, "ids": tok(s, add_special_tokens=False).input_ids} for s in SAMPLES]
        Path(sys.argv[2]).write_text(json.dumps(vectors, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()

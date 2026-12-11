#!/bin/sh
# Uploads the Dexterity model repository to the Hugging Face Hub.
# Usage: release/huggingface/upload.sh [owner/name]   (default: WaveCut/Dexterity)
# Needs `hf auth login` with a write token. The first upload creates the repo (public).
# The card links to media/ in the same repo, so it goes up last.
set -eu
REPO=${1:-WaveCut/Dexterity}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WEIGHTS="$ROOT/.cache/model/dexter-tcq3.bin"
SHA=39ee61a9cead3a400c0363b0b78c82ca2f88069c205cd132c3a553798f0ef13d

test "$(shasum -a 256 "$WEIGHTS" | cut -d' ' -f1)" = "$SHA" || { echo "dexter-tcq3.bin: SHA-256 mismatch" >&2; exit 1; }
if [ "$REPO" != WaveCut/Dexterity ]; then
  echo "Change the repo id in release/huggingface/README.md and extension/weights.js to $REPO first." >&2
  exit 1
fi

hf upload "$REPO" "$WEIGHTS" dexter-tcq3.bin --commit-message "3-bit TCQ weights"
hf upload "$REPO" "$ROOT/docs/media/bench-tasks.webm" media/bench-tasks.webm --commit-message "Demo video"
hf upload "$REPO" "$ROOT/docs/media/bench-tasks.webp" media/bench-tasks.webp --commit-message "Demo poster"
hf upload "$REPO" "$ROOT/release/media/promo.mp4" media/promo.mp4 --commit-message "Promo video"
hf upload "$REPO" "$ROOT/docs/media/promo.webp" media/promo.webp --commit-message "Promo poster"
hf upload "$REPO" "$ROOT/release/huggingface/NOTICE" NOTICE --commit-message "Notice"
hf upload "$REPO" "$ROOT/release/huggingface/README.md" README.md --commit-message "Model card"

curl -sfIL "https://huggingface.co/$REPO/resolve/main/dexter-tcq3.bin" | grep -i '^content-length' | tail -1

#!/bin/sh
# Uploads the Dexterity model repository to the Hugging Face Hub.
# Usage: release/huggingface/upload.sh [owner/name]   (default: WaveCut/Dexterity)
# Needs `hf auth login` with a write token. The first upload creates the repo (public).
# The card links to media/ in the same repo, so it goes up last.
set -eu
REPO=${1:-WaveCut/Dexterity}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
FILE=dexter-tcq3-v2.bin
WEIGHTS="$ROOT/.cache/model/$FILE"
SHA=bff861655154cd05ce25fca114bb241a93ee7e334de3ab94256af7a2a943f88b

test "$(shasum -a 256 "$WEIGHTS" | cut -d' ' -f1)" = "$SHA" || { echo "$FILE: SHA-256 mismatch" >&2; exit 1; }
# Before the first upload: a missing file must not leave new weights with the old card.
for f in docs/media/bench-tasks.webm docs/media/bench-tasks.webp release/media/promo.mp4 docs/media/promo.webp; do
  test -f "$ROOT/$f" || { echo "$f is missing" >&2; exit 1; }
done
if [ "$REPO" != WaveCut/Dexterity ]; then
  echo "Change the repo id in release/huggingface/README.md and extension/weights.js to $REPO first." >&2
  exit 1
fi

# dexter-tcq3.bin stays in the repository: releases up to 0.2.1 download it.
hf upload "$REPO" "$WEIGHTS" "$FILE" --commit-message "3-bit TCQ weights, input side rotated"
hf upload "$REPO" "$ROOT/docs/media/bench-tasks.webm" media/bench-tasks.webm --commit-message "Demo video"
hf upload "$REPO" "$ROOT/docs/media/bench-tasks.webp" media/bench-tasks.webp --commit-message "Demo poster"
hf upload "$REPO" "$ROOT/release/media/promo.mp4" media/promo.mp4 --commit-message "Promo video"
hf upload "$REPO" "$ROOT/docs/media/promo.webp" media/promo.webp --commit-message "Promo poster"
hf upload "$REPO" "$ROOT/release/huggingface/NOTICE" NOTICE --commit-message "Notice"
hf upload "$REPO" "$ROOT/release/huggingface/README.md" README.md --commit-message "Model card"

curl -sfIL "https://huggingface.co/$REPO/resolve/main/$FILE" | grep -i '^content-length' | tail -1

#!/bin/sh
# Uploads the Dexterity model repository to the Hugging Face Hub.
# Usage: release/huggingface/upload.sh [owner/name]   (default: WaveCut/Dexterity)
# Needs `hf auth login` with a write token. The first upload creates the repo (public).
# The card links to media/ in the same repo, so it goes up last. release/media/promo.mp4 is not in git: without
# it the video that is already in the repository stays.
set -eu
REPO=${1:-WaveCut/Dexterity}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
FILE=dexter-tcq3-v2.bin
WEIGHTS="$ROOT/.cache/model/$FILE"
SHA=bff861655154cd05ce25fca114bb241a93ee7e334de3ab94256af7a2a943f88b
PLANNER=t-decision-1-2b-tcq4.bin
PLANNER_FILE="$ROOT/.cache/planner/t-decision-1-2b-4bit.bin"
PLANNER_SHA=f6a5a34105c8ce101c013b287dcded2b24582279833be292479b5c5f79a67686

check() { test "$(shasum -a 256 "$2" | cut -d' ' -f1)" = "$3" || { echo "$1: SHA-256 mismatch" >&2; exit 1; }; }
check "$FILE" "$WEIGHTS" "$SHA"
check "$PLANNER" "$PLANNER_FILE" "$PLANNER_SHA"
# Before the first upload: a missing file must not leave new weights with the old card.
for f in LICENSE docs/media/bench-tasks.webm docs/media/bench-tasks.webp docs/media/promo.webp; do
  test -f "$ROOT/$f" || { echo "$f is missing" >&2; exit 1; }
done
if [ "$REPO" != WaveCut/Dexterity ]; then
  echo "Change the repo id in release/huggingface/README.md and extension/weights.js to $REPO first." >&2
  exit 1
fi

# dexter-tcq3.bin stays in the repository: releases up to 0.2.1 download it.
hf upload "$REPO" "$WEIGHTS" "$FILE" --commit-message "3-bit TCQ weights, input side rotated"
hf upload "$REPO" "$PLANNER_FILE" "$PLANNER" --commit-message "Planner: T-Decision-1-2B in 4 bits"
hf upload "$REPO" "$ROOT/docs/media/bench-tasks.webm" media/bench-tasks.webm --commit-message "Demo video"
hf upload "$REPO" "$ROOT/docs/media/bench-tasks.webp" media/bench-tasks.webp --commit-message "Demo poster"
if [ -f "$ROOT/release/media/promo.mp4" ]; then hf upload "$REPO" "$ROOT/release/media/promo.mp4" media/promo.mp4 --commit-message "Promo video"; fi
hf upload "$REPO" "$ROOT/docs/media/promo.webp" media/promo.webp --commit-message "Promo poster"
hf upload "$REPO" "$ROOT/LICENSE" LICENSE --commit-message "License"
hf upload "$REPO" "$ROOT/release/huggingface/NOTICE" NOTICE --commit-message "Notice"
hf upload "$REPO" "$ROOT/release/huggingface/README.md" README.md --commit-message "Model card"

for f in "$FILE" "$PLANNER"; do curl -sfIL "https://huggingface.co/$REPO/resolve/main/$f" | grep -i '^content-length' | tail -1; done

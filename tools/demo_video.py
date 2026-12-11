"""Join recorded extension runs into one video for the project page.

Usage: tools/.venv/bin/python tools/demo_video.py SPEC.json OUT.webm [--poster OUT.webp] [--chapters OUT.json]
SPEC: [{"title": "...", "note": "...", "frames": "DIR", "result": "run.json"}, ...]
  frames  a folder that bench/extension-test.mjs --video wrote (NNNNN.jpg, times.json), from a run at
          a 2x view (--video-scale 2) or 1x
  result  that run's JSON (the stdout of bench/extension-test.mjs): its lines and their start times
Each run gets a title card with its lines, then its frames at 1280x720 with a band below them that
shows the line being run (and when the extension runs a line without the model). The composed frames
go to ffmpeg (FFMPEG, else Playwright's, which reads JPEG from a pipe and writes VP8) at 60 fps. --chapters
writes when each run and each of its lines starts in the video (s), for the project page.
"""

import argparse
import io
import json
import os
import re
import subprocess
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H, BAND, FPS = 1280, 720, 80, 60
NAVY, PANEL, INK, SOFT = (26, 32, 57), (35, 43, 75), (249, 163, 192), (197, 153, 173)
FONT = Path(__file__).resolve().parent.parent / "docs/fonts/hanken-grotesk-latin.woff2"
TITLE_S, LEAD_S, TAIL_S = 2.6, 0.5, 0.4  # title card; frames before the first line; after the last frame
# A line ends at its click, which reaches the page and shows its burst a little after the switch:
# the band names the next line this much later.
CAPTION_LAG_S = 0.4
FOOTER = "Dexter-1 0.8B with 3-bit weights on WebGPU, in the Dexterity extension · smooth motion"
# Lines that the extension runs without the model (extension/lines.js): pixel drags, typing, keys,
# scrolling at the pointer, pauses, dances.
_KEY = r"(?:(?:ctrl|control|alt|option|opt|shift|cmd|command|meta|win|super)\s*\+\s*)*(?:enter|return|tab|escape|esc|backspace|delete|del|space|spacebar|(?:arrow\s*)?(?:up|down|left|right)|home|end|page\s*up|page\s*down|f\d{1,2}|[a-z0-9])"
# the dance names of extension/lines.js (DANCE_NAMES); another name makes it a model line
_DANCE = r"(?:floss|knees|bee'?s\s+knees|charleston|cha[\s-]cha|kids|left\s+right|carlton|hype|dab|horse|gallop|lasso|maracas|banana|take\s+the\s+l|l)"
PIXEL_DRAG = re.compile(
    r"^\s*(?:drag from \(\s*\d+\s*,\s*\d+\s*\) to \(\s*\d+\s*,\s*\d+\s*\)"
    r"|type\s+[\"“”'«].*[\"“”'»]"
    r"|scroll\s+(?:up|down|left|right)\s+(?:by\s+)?\d+\s*(?:px|pixels?|lines?|ticks?|times?|notch(?:es)?)?"
    r"|wait\s+(?:for\s+)?\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?)?"
    r"|dance(?:\s+(?:the\s+)?" + _DANCE + r")?(?:\s+(?:for\s+)?\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?))?\s*!?"
    r"|press\s+" + _KEY + r")\s*\.?\s*$", re.I)


def font(size, weight=400):
    f = ImageFont.truetype(str(FONT), size)
    try:
        f.set_variation_by_axes([weight])
    except OSError:
        pass
    return f


def fit(draw, text, f, width):
    """The text cut with an ellipsis to fit `width` px."""
    if draw.textlength(text, font=f) <= width:
        return text
    while text and draw.textlength(text + "…", font=f) > width:
        text = text[:-1]
    return text + "…"


def title_card(title, note, lines):
    img = Image.new("RGB", (W, H + BAND), NAVY)
    d = ImageDraw.Draw(img)
    x, y = 96, 110
    d.text((x, y), title, font=font(58, 700), fill=INK)
    y += 84
    d.text((x, y), note, font=font(24), fill=SOFT)
    y += 70
    f, fn = font(26), font(26, 600)
    for i, line in enumerate(lines, 1):
        d.text((x, y), f"{i}", font=fn, fill=SOFT)
        text = fit(d, line, f, W - x - 44 - 96)
        d.text((x + 44, y), text, font=f, fill=INK)
        if PIXEL_DRAG.match(line):
            d.text((x + 44 + d.textlength(text + "  ", font=f), y), "run by the extension, no model", font=f, fill=SOFT)
        y += 44
    d.text((x, H + BAND - 96), FOOTER, font=font(22), fill=SOFT)
    return img


def band(img, k, n, line):
    d = ImageDraw.Draw(img)
    d.rectangle([0, H, W, H + BAND], fill=NAVY)
    label = f"Line {k} of {n}"
    fl, ft = font(20, 600), font(28, 500)
    d.text((40, H + 28), label, font=fl, fill=SOFT)
    x = 40 + d.textlength(label, font=fl) + 28
    tag = "run by the extension, no model" if PIXEL_DRAG.match(line) else ""
    right = W - 40
    if tag:
        ftag = font(18, 600)
        tw = d.textlength(tag, font=ftag)
        d.rounded_rectangle([right - tw - 28, H + 24, right, H + 56], radius=16, fill=PANEL)
        d.text((right - tw - 14, H + 29), tag, font=ftag, fill=SOFT)
        right -= tw + 48
    d.text((x, H + 22), fit(d, line, ft, right - x), font=ft, fill=INK)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("spec", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--poster", type=Path)
    ap.add_argument("--chapters", type=Path)
    ap.add_argument("--poster-at", type=float, default=0.5, help="where in the first run the poster frame is (0..1)")
    args = ap.parse_args()
    spec = json.loads(args.spec.read_text())
    ffmpeg = os.environ.get("FFMPEG") or str(Path.home() / "Library/Caches/ms-playwright/ffmpeg-1011/ffmpeg-mac")
    enc = subprocess.Popen([ffmpeg, "-v", "error", "-y", "-f", "image2pipe", "-framerate", str(FPS), "-c:v", "mjpeg", "-i", "pipe:0",
                            "-c:v", "libvpx", "-b:v", "3M", "-crf", "8", "-qmin", "4", "-qmax", "42", "-g", "240", "-deadline", "good",
                            "-cpu-used", "1", "-pix_fmt", "yuv420p", str(args.out)], stdin=subprocess.PIPE)
    sent, total, n = 0, 0.0, 0
    poster = None
    chapters = []
    clock = lambda: total  # noqa: E731 (video time so far, s)

    def put(img, seconds):
        """Show img for `seconds`: the output frames whose times fall in that span."""
        nonlocal sent, total, n
        total += seconds
        count = round(total * FPS) - sent
        if count <= 0:
            return
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=93)
        for _ in range(count):
            enc.stdin.write(buf.getvalue())
        sent += count
        n += 1

    for si, seg in enumerate(spec):
        run = json.loads(Path(seg["result"]).read_text())["tasks"][0]
        lines = run["instruction"].split(" / ")
        starts = [t / 1000 + (CAPTION_LAG_S if i else 0) for i, t in enumerate(run["lineTimes"])]
        chapter = {"title": seg["title"], "task": run["task"], "start": round(clock(), 3), "success": run.get("success"), "seconds": run.get("seconds"), "steps": run.get("steps")}
        put(title_card(seg["title"], seg["note"], lines), TITLE_S)
        folder = Path(seg["frames"])
        frames = json.loads((folder / "times.json").read_text())
        begin = starts[0] - LEAD_S
        frames = [f for f in frames if f["t"] >= begin] or frames[-1:]
        t0, v0 = frames[0]["t"], clock()
        chapter["lines"] = [{"text": line, "start": round(v0 + max(0, s - t0), 3), "steps": (run.get("lineSteps") or [None] * len(lines))[i], "model": not PIXEL_DRAG.match(line)}
                            for i, (line, s) in enumerate(zip(lines, starts))]
        for i, f in enumerate(frames):
            nxt = frames[i + 1]["t"] if i + 1 < len(frames) else f["t"] + TAIL_S
            k = max([j for j, s in enumerate(starts) if s <= f["t"]], default=0)
            img = Image.open(folder / f["file"]).convert("RGB")
            if img.size != (W, H):
                img = img.resize((W, H), Image.LANCZOS)
            canvas = Image.new("RGB", (W, H + BAND), NAVY)
            canvas.paste(img, (0, 0))
            band(canvas, k + 1, len(lines), lines[k])
            put(canvas, max(nxt - f["t"], 1 / 120))
            if si == 0 and poster is None and i >= int(len(frames) * args.poster_at):
                poster = canvas.copy()
        chapter["end"] = round(clock(), 3)
        chapters.append(chapter)
    enc.stdin.close()
    if enc.wait():
        raise SystemExit(f"ffmpeg failed ({enc.returncode})")
    if args.poster and poster is not None:
        poster.save(args.poster, quality=82)
    if args.chapters:
        args.chapters.write_text(json.dumps(chapters, indent=1, ensure_ascii=False) + "\n")
    print(json.dumps({"out": str(args.out), "frames": n, "sent": sent, "seconds": round(total, 2), "bytes": args.out.stat().st_size}))


if __name__ == "__main__":
    main()

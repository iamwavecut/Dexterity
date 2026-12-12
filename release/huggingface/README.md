---
license: apache-2.0
language:
- en
base_model: SteelmanLabs/Dexter-1-0.8B
base_model_relation: quantized
pipeline_tag: robotics
tags:
- computer use
- browser use
- gui agents
- vla
- webgpu
- 3-bit
- chrome extension
---

# Dexterity: Dexter-1 0.8B in 3 bits, for the browser

This repository holds a 3-bit quantization of [SteelmanLabs/Dexter-1-0.8B](https://huggingface.co/SteelmanLabs/Dexter-1-0.8B), the computer-use model by Steelman Labs, made for [Dexterity](https://iamwavecut.github.io/Dexterity/). Dexterity is a Chrome extension that runs the model locally on WebGPU: it watches a tab and moves the mouse there. Typing, keys and scrolling at the pointer (`Type "…"`, `Press Enter`, `Scroll down 5`) the extension does itself, since the model has no keyboard. Frames and weights stay on the machine.

<video src="https://huggingface.co/WaveCut/Dexterity/resolve/main/media/promo.mp4" poster="https://huggingface.co/WaveCut/Dexterity/resolve/main/media/promo.webp" controls playsinline width="100%"></video>

Dexterity in one minute: how to set it up, what to write, and three real runs (a test shop page, Wikipedia and a web app) with these weights. Music: an original track, see the [credits](https://github.com/iamwavecut/Dexterity/blob/main/release/media/CREDITS.md).

<video src="https://huggingface.co/WaveCut/Dexterity/resolve/main/media/bench-tasks.webm" poster="https://huggingface.co/WaveCut/Dexterity/resolve/main/media/bench-tasks.webp" controls autoplay muted loop playsinline width="100%"></video>

Four ComponentBench v2 tasks on their live pages, run by the extension with these weights on an Apple M2 Max. Each line is one mouse action; the pink mouse is what a person sees, and a band under the page names the line being run.

- Install the extension from the [latest ZIP](https://iamwavecut.github.io/Dexterity/#zip). The [Chrome Web Store](https://chromewebstore.google.com/detail/ckcmmndmadbpgfglmnccdbdlhabndoml) is reviewing version 0.1.0.
- Extension, runtime and tools: [github.com/iamwavecut/Dexterity](https://github.com/iamwavecut/Dexterity)
- Project page: [iamwavecut.github.io/Dexterity](https://iamwavecut.github.io/Dexterity/)
- Report, with every measurement: [research/README.md](https://github.com/iamwavecut/Dexterity/blob/main/research/README.md)

## Files

| File | Size | SHA-256 |
|---|---|---|
| `dexter-tcq3.bin` | 337,570,304 bytes (338 MB) | `39ee61a9cead3a400c0363b0b78c82ca2f88069c205cd132c3a553798f0ef13d` |

The file is a weights bundle for the Dexterity WebGPU runtime ([`runtime/src/bundle.js`](https://github.com/iamwavecut/Dexterity/blob/main/runtime/src/bundle.js)), not a `transformers` checkpoint. The extension downloads it on first run, checks the SHA-256 and keeps it in its own storage. [`tools/export_tcq.py`](https://github.com/iamwavecut/Dexterity/blob/main/tools/export_tcq.py) builds it from the original checkpoint:

```sh
tools/.venv/bin/python tools/export_tcq.py .cache/model/dexter-tcq3.bin --bits lm=3,vision=3,merger=3 --embed-bits 3
```

## What changed

Only the weights' precision. Every linear layer of the language model, the vision encoder and the merger is coded with trellis-coded quantization (TCQ, the QTIP scheme, an own implementation) at 3.05 bits per weight, with Hessian-based error correction (LDLQ). The token embedding table is coded row by row at 3 bits. Norms, convolutions and heads stay in f16 or f32. There is no fine-tuning.

At load the GPU decodes the trellis and writes f16 matrices, so a step costs the same as with f16 weights: about 1.43 GB of GPU memory, or 3.1 GB on GPUs without `shader-f16`. The quantization makes the download and the storage smaller.

| Variant | Size |
|---|---|
| float32 checkpoint | 4.4 GB |
| f16 with the embedding table | 1.71 GB |
| **This file, TCQ 3 bits** | **338 MB** |

## Quality

Against the float32 model, in MLX, on 27 held-out inputs (8 synthetic test scenes × 3 pointer positions and the 3 parity frames of the Dexter repository; the LDLQ Hessians come from 8 other scenes). The pointer is measured in a 1280×800 frame.

| Metric | Linear layers at 3 bits | Embedding table at 3 bits |
|---|---|---|
| Pointer distance from float32, median | 2.24 px | 0.17 px |
| Pointer distance, p90 | 8.4 px | 0.81 px |
| Same gesture | 27 of 27 | 27 of 27 |
| Closed-loop episodes with another outcome than float32 | 0 of 32 | 0 of 32 |

Each column quantizes one part and keeps the other in f16. The closed loop runs 32 episodes (16 tasks × 2 start points) on a still screenshot up to the first press, by the protocol of the reference client's `StepPlayer`; float32 and this variant both reach success 0.75, click 0.844, 4.62 steps. The largest pointer distance, 256 px, is one input where the model chooses between two elements.

The following results cover extension 0.1.0 on an Apple M2 Max with Chrome for Testing 151 and tab video. See the [inference report](https://github.com/iamwavecut/Dexterity/blob/main/research/inference.md) for the current ZIP.

- 16 single-action tasks on synthetic pages: 15 hit their target, in every run so far; the miss is a click 2 px below the "Help" menu item. Median step about 505 ms.
- ComponentBench v2, the five component demos of the Dexter-1 release on their live pages: 1 of 5 passes with the release prompts word for word. With lines in the style of the release's planner (the column of a date, pixel drags for the lists and a slider correction, which the planner also ran itself), 4 of 5 pass. The context menu does not: the model stops at the menu's corner and does not scroll it.

The report compares this variant with RTN, HQQ, GPTQ (with and without rotation), OrbitQuant and TCQ at 2 and 4 bits. TCQ at 4 bits is closer to float32 in pixels (median 0.68 px) but changed 2 of the 32 episodes and would take about 410 MB. With the language model at 2 bits, the closed-loop success drops to 0.63–0.72.

## Limitations

- The model does one concrete mouse action per instruction best. Name the visible thing and where it is.
- Tested on macOS arm64 only. The runtime has fallbacks for GPUs without `shader-f16`, but those are not measured.
- The limitations of [Dexter-1-0.8B](https://huggingface.co/SteelmanLabs/Dexter-1-0.8B) apply.

## License

Apache License 2.0, as the original weights. See `NOTICE` for the attribution. Dexter-1-0.8B is by Steelman Labs; this repository is not affiliated with them.

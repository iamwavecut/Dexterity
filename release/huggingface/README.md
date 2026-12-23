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
| `dexter-tcq3-v2.bin` | 337,515,584 bytes (338 MB) | `bff861655154cd05ce25fca114bb241a93ee7e334de3ab94256af7a2a943f88b` |
| `dexter-tcq3.bin`, for releases up to 0.2.1 | 337,570,304 bytes (338 MB) | `39ee61a9cead3a400c0363b0b78c82ca2f88069c205cd132c3a553798f0ef13d` |

`dexter-tcq3-v2.bin` holds the same model in a layout that the runtime after 0.2.1 multiplies with directly: the weights stay in 3 bits in GPU memory. Releases up to 0.2.1 download the first file.

Each file is a weights bundle for the Dexterity WebGPU runtime ([`runtime/src/bundle.js`](https://github.com/iamwavecut/Dexterity/blob/main/runtime/src/bundle.js)), not a `transformers` checkpoint. The extension downloads it on first run, checks the SHA-256 and keeps it in its own storage. [`tools/export_tcq.py`](https://github.com/iamwavecut/Dexterity/blob/main/tools/export_tcq.py) builds it from the original checkpoint:

```sh
tools/.venv/bin/python tools/export_tcq.py .cache/model/dexter-tcq3-v2.bin --bits lm=3,vision=3,merger=3 --embed-bits 3
```

## What changed

Only the weights' precision. Every linear layer of the language model, the vision encoder and the merger is coded with trellis-coded quantization (TCQ, the QTIP scheme, an own implementation) at 3.05 bits per weight, with Hessian-based error correction (LDLQ). The token embedding table is coded row by row at 3 bits. Norms, convolutions and heads stay in f16 or f32. There is no fine-tuning.

With `dexter-tcq3-v2.bin` the kernels decode the weights while they multiply, and the matrices never exist in f16: the weights take 248 MB of GPU memory in the extension instead of 1203 MB. On an Apple M2 Max with `shader-f16` a step takes 18–27% longer than with f16 weights; without `shader-f16` it takes the same time. With `dexter-tcq3.bin` the GPU writes f16 matrices at load: about 1.43 GB of GPU memory, or 3.1 GB without `shader-f16`.

| Variant | Size |
|---|---|
| float32 checkpoint | 4.4 GB |
| f16 with the embedding table | 1.71 GB |
| **Each file here, TCQ 3 bits** | **338 MB** |

## Quality

Against the float32 model, in MLX, on 27 held-out inputs (8 test tasks × 3 pointer positions and the 3 parity frames of the Dexter repository; the LDLQ Hessians of this test come from 8 other tasks). The pointer is measured in a 1280×800 frame.

| Metric | `dexter-tcq3-v2.bin` | `dexter-tcq3.bin`, linear layers |
|---|---|---|
| Pointer distance from float32, median | 1.64 px | 2.24 px |
| Pointer distance, p90 | 10.0 px | 8.4 px |
| Pointer distance, largest | 17.4 px | 256 px |
| Same gesture | 27 of 27 | 27 of 27 |
| Closed-loop episodes with another outcome than float32 | 4 of 32 | 0 of 32 |
| Closed loop: success / click / steps (float32: 0.75 / 0.844 / 4.62) | 0.719 / 0.875 / 4.12 | 0.75 / 0.844 / 4.62 |

The first column includes the 3-bit embedding table; in the second the table is in f16 (alone it adds a median of 0.17 px). The closed loop runs 32 episodes (16 tasks × 2 start points) on a still screenshot up to the first press, by the protocol of the reference client's `StepPlayer`. Two of the changed episodes go from a hit to a miss, one from a miss to a hit, and one from no click to a miss; episodes at that border also change with 4 bits.

`dexter-tcq3-v2.bin` is calibrated on the inputs of both the Full and the Fast profile. In WebGPU, against the f16 weights, on new cursor positions of the same tasks:

| Profile, inputs | | `dexter-tcq3-v2.bin` | `dexter-tcq3.bin` |
|---|---|---|---|
| Full, 160 | Pointer distance, median / p90 | 0.52 / 4.4 px | 0.59 / 10.4 px |
| | Off by more than 20 px | 3 | 13 |
| | On the target (f16: 95) | 94 | 96 |
| Fast, 320 | Pointer distance, median / p90 | 1.40 / 5.6 px | 1.72 / 7.0 px |
| | Off by more than 20 px | 12 | 11 |
| | On the target (f16: 166) | 162 | 163 |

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

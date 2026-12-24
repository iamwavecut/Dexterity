# Inference profiles

These measurements were made with releases up to 0.2.1, which expanded the weights to float16 at load. From 0.3.0 the weights stay packed; see [Products on packed weights](README.md#products-on-packed-weights).

Both profiles run in WebGPU with the same TCQ-3 weights. Full detail remains the default. Select **Settings → Model → Inference → Fast (experimental)** to try the smaller input.

The [browser engine study](browser-engines.md) covers the latest model loader, host memory, input preparation and paired comparisons against `54439a2`.

## Prompt reuse and identical steps

On December 13, 2026, we compared `54439a2` with `267968f` on an Apple M2 Max. Fast can now reuse part of the prompt computation when the screen changes. Both profiles can skip the decoder when every input matches the preceding step. [Raw measurements](raw/webgpu-replay.json) include the timings, buffer requests and click traces.

### Paired WebGPU steps

The table gives median milliseconds from setting the crop and writing the inputs through preprocessing, execution and readback. The two runtimes shared TCQ-3 weights, used separate plans and alternated order on the 1280 × 800 calendar fixture. Each changed frame modified one temporal input and the pointer state. The last two columns each use three pairs with fixed images. Timing excludes plan creation, reshaping and output verification.

| Browser and profile | Frame pairs | Changed frame | Identical inputs | New prompt |
|---|---:|---:|---:|---:|
| Chrome 158 Fast | 7 | 95.92 → 93.18 | 16.16 → 1.75 | 58.26 → 58.20 |
| Chrome for Testing 151 Fast | 9 | 121.29 → 117.45 | 18.61 → 2.04 | 67.38 → 66.67 |
| Chrome 158 Full | 5 | 313.84 → 311.66 | 103.25 → 1.94 | 174.96 → 174.34 |
| Chrome 158 Fast, float32 | 5 | 161.88 → 148.14 | 32.42 → 11.90 | 98.58 → 93.16 |
| Chrome 158 Full, float32 | 3 | 516.91 → 497.89 | 179.56 → 16.62 | 297.34 → 277.63 |
| Firefox 162 Fast | 7 | 200.08 → 200.04 | 99.30 → 99.96 | 97.72 → 99.92 |

Both float32 builds used default WebGPU limits, no optional features and forced indirect dispatch. Firefox selected indirect dispatch automatically. Its timings clustered around multiples of 100 ms and showed no clear improvement. Firefox ran the benchmark page only. These tests cover one GPU and operating system.

All 83,971,300 checked values matched bit for bit across the six comparisons. These include the final hidden rows, heatmaps, status and gesture logits. The benchmark changes state and pointer geometry in place, changes each temporal input separately and checks the primary result after a click probe. Switching between 24 and 43 prompt tokens required no new GPU buffers or bind groups.

### What the runtime reuses

- For plans with up to 512 rows including reserve, attention retains the prompt keys and values. Each Gated DeltaNet layer saves the normalized prompt and vision-start token. When the frame changes, the layer replays those inputs to rebuild its recurrent state. Only the new rows need the output projection and MLP.
- The runtime compares the prompt key, both image patches on the GPU and copies of the input rows, row indices, image positions and rotary tables on the CPU. A complete match lets direct dispatch reuse the previous outputs. Indirect dispatch skips the decoder and runs the heads. A reshape or click probe invalidates the previous result.
- Without 32-lane subgroups, Gated DeltaNet sums the previous output and the current memory lookup together. This reduces workgroup barriers and preserves the order of addition.
- Pixel resizing uses the attention score buffer when it fits. The Fast prompt cache adds 2.10 MB to the plan. With resizing included, initial GPU buffer requests fell from 96.02 to 85.53 MB in Fast and from 201.96 to 182.95 MB in Full. These decimal figures exclude weights, textures, the optional indirect dispatch table and CPU copies. Actual GPU residency can differ.

### Extension clicks

Chrome for Testing 151 ran 16 tasks once per build and profile with smooth motion. The extension timed each step through the optional click check. The totals include capture and pointer motion. The harness uses the upper middle step for the median and nearest rank for p95.

| Profile | Steps | Median step | p95 step | Total task time | First clicks on target |
|---|---:|---:|---:|---:|---:|
| Fast | 30 → 30 | 124 → 120 ms | 196 → 151 ms | 16.6 → 16.2 s | 15/16 → 15/16 |
| Full detail | 27 → 27 | 515 → 442 ms | 831 → 454 ms | 30.2 → 23.7 s | 15/16 → 15/16 |

Fast reused the prompt on 14 of 30 steps. Neither profile repeated the entire input during these tasks. Both builds missed the weekly email checkbox in Fast and Help in Full. Full timing varied widely between runs. The paired test showed little change for a new frame in Full with float16.

The extension now wakes at the 150 ms deadline for a clean capture even if the next motion tick comes later. The reference waited 297 ms once in Fast. The new build waited 151 ms once in Full. With a simulated clock, both 150 and 300 ms ticks triggered one launch at 150 ms. A clean frame at 74 ms triggered a single launch at 74 ms. Browser scheduling can delay a timer.

Use the fixtures under [Reproduce](#reproduce). The commands below run the paired tests in Chrome. For Chrome for Testing, use the Fast path with `&runs=9`. For Firefox, open the Fast path on localhost with WebGPU enabled and read `window.__result`.

```sh
mkdir -p .cache/replay/base
git archive 267968f:runtime/src | tar -xf - -C .cache/replay/base
node bench/run-page.mjs 'bench/inference-ab.html?replay&profile=fast' 90000
node bench/run-page.mjs 'bench/inference-ab.html?replay&profile=full&runs=5' 90000
node bench/run-page.mjs 'bench/inference-ab.html?replay&profile=fast&portable&indirect&runs=5' 90000
node bench/run-page.mjs 'bench/inference-ab.html?replay&profile=full&portable&indirect&runs=3' 90000
```

## Image reuse and weight decoding

On December 13, 2026, we compared `267968f` with `23bca72` on an Apple M2 Max. The largest gains came when the screen stayed still. Changing the frame in Chrome took about as long as before. [Raw measurements](raw/webgpu-reuse.json) include the paired samples, buffer sizes and extension traces.

### Extension

Chrome for Testing 151 ran the same 16 tasks once per build and profile. Each build started with a fresh profile and ran Fast first. The harness measured steps from input construction through readback and any click check. The task totals also include motion and capture waits. All columns show the reference first.

| Profile | Steps | Median step | p95 step | Total task time | First clicks on target |
|---|---:|---:|---:|---:|---:|
| Fast | 30 → 30 | 142 → 121 ms | 178 → 149 ms | 16.7 → 16.4 s | 15/16 → 15/16 |
| Full detail | 27 → 27 | 388 → 380 ms | 411 → 392 ms | 22.6 → 21.2 s | 15/16 → 15/16 |

Both Fast runs missed the weekly email checkbox. Both Full runs missed Help. Fast beat 133 ms at the median, but one step in the editor waited another 294 ms for a clean capture and then used the pending frame. This delay counts toward task time. A single run cannot establish a change in general accuracy or sustained throughput.

The cursor often changed the image. No primary step reused the decoder prefix. Fast reused the global image once and the crop twice. Full reused them twice and three times respectively. All ten Fast click checks reused the prefix on the original textures.

### Paired WebGPU steps

Times are medians in milliseconds before and after the change. The two runtimes shared weights and alternated order on the calendar fixture. The changed-frame test modified each temporal input in turn. The other two tests held both images fixed. Timing includes preprocessing and readback and excludes plan setup, reshaping and verification.

| Browser and profile | Changed frame | Same images and prompt | Same images, new prompt | Initial plan (MB) |
|---|---:|---:|---:|---:|
| Chrome 158 Fast | 95.17 → 94.90 | 21.70 → 15.63 | 96.13 → 56.28 | 106.98 → 83.41 |
| Chrome 158 Full | 311.50 → 309.61 | 310.54 → 102.47 | 314.83 → 173.42 | 199.42 → 182.92 |
| Chrome 158 Full, float32 | 511.16 → 511.58 | 510.94 → 179.43 | 518.60 → 298.39 | 281.01 → 238.32 |
| Firefox 162 Fast | 293.66 → 200.58 | 199.02 → 100.04 | 197.28 → 99.04 | 106.98 → 83.41 |

Fast used seven pairs for changed frames, Full used five and float32 used three. Each fixed-image test used three pairs. A second Fast crop took 21.68 → 21.24 ms in Chrome and 98.16 → 100.00 ms in Firefox. Firefox ran the benchmark page only. These results do not cover tab control, other GPU vendors or other operating systems.

All 55,939,696 values matched bit for bit within their pairs, including the final hidden rows, heatmaps, status and gesture logits. Plan sizes count requested buffers in decimal MB at construction. They exclude weights, textures and any later indirect dispatch table. GPU residency can differ.

- Both profiles compare the global image and crop independently on the GPU. Only identical patch bits allow reuse. A prompt change retains matching image features and resets the decoder prefix. Click checks leave the primary crop cache intact.
- If the first two comparisons each take at least 32 ms including preprocessing and readback, the GPU selects the workgroups for the next steps. It returns the change flags with the logits. Firefox selected this path. Chrome normally skipped unused dispatches on the CPU. The float32 test forced GPU selection with default WebGPU limits and no optional features.
- Vision, attention, the recurrent layers and the MLP share temporary storage when their outputs have separate lifetimes. Switching from 24 to 43 prompt tokens in this fixture allocated no new GPU buffers or bind groups.
- TCQ decoding processes the 16 rows of each tile in parallel. Each row reconstructs its initial state from the preceding codes. A transposed layout keeps the first rotation contiguous. The decoder reuses upload buffers and waits after eight parts. The median for three Chrome decodes fell from 497 to 212 ms, excluding file access and verification. All 595,132,416 decoded values in the first pair matched bit for bit.

Use the fixtures under [Reproduce](#reproduce). The commands below run the paired tests in Chrome. For Firefox, open the Fast benchmark path on localhost with WebGPU enabled and read `window.__result`.

```sh
mkdir -p .cache/throughput/base
git archive 23bca72:runtime/src | tar -xf - -C .cache/throughput/base
node bench/run-page.mjs bench/codec-ab.html 90000
node bench/run-page.mjs 'bench/inference-ab.html?throughput&profile=fast' 90000
node bench/run-page.mjs 'bench/inference-ab.html?throughput&profile=full&runs=5' 90000
node bench/run-page.mjs 'bench/inference-ab.html?throughput&profile=full&portable&runs=3&indirect' 90000
```

## Shared attention buffers

[neolite](https://github.com/neolite) identified a large allocation in vision attention and proposed a fused kernel in [PR #8](https://github.com/iamwavecut/Dexterity/pull/8). With that kernel from `40c6ce7` and the current matrix code on an M2 Max, median Full detail time rose from 309.64 to 324.03 ms across three paired steps. The largest absolute difference in the pointer heatmap was 0.01236. The fused kernel accumulates weighted values before normalization. The original implementation rounds normalized probabilities to float16 before the value product.

We kept the existing kernels and reduced six temporary buffers to two. Vision runs before the decoder. Each decoder layer uses either attention or Gated DeltaNet. This lets vision and decoder attention share their score and probability buffers with the projection and convolution in Gated DeltaNet. The cache keeps keys, values, convolution history and recurrent state separate.

The plan groups vision heads to target 32 MiB for scores, with room for at least one head and the decoder's attention matrix. The crop can use more heads per group when its grid is smaller.

On the same calendar fixture as below, both versions reserved 32 extra rows and used the same crop path. The table shows initial plan allocations in decimal MB, excluding model weights and textures. These are buffer requests, not measured peak GPU residency. Times are median WebGPU steps. Full detail used three pairs per configuration and Fast used seven. All 19,846,032 comparisons matched bit for bit. [Raw measurements](raw/vision-attention.json)

| Profile | Plan before | Plan after | Step before | Step after |
|---|---:|---:|---:|---:|
| Full detail | 519.26 MB | 199.42 MB | 309.34 ms | 315.80 ms |
| Fast | 167.36 MB | 106.98 MB | 96.25 ms | 96.50 ms |
| Full detail, default limits and float32 | 607.89 MB | 281.01 MB | 510.78 ms | 516.83 ms |

The second Fast crop took 22.09 ms, up from 21.83 ms. The sample is too small to establish a speed change. To reproduce the buffer comparison against the previous runtime, use the fixtures listed under [Reproduce](#reproduce).

```sh
mkdir -p .cache/vision-ab/base
git archive f8c9218:runtime/src | tar -xf - -C .cache/vision-ab/base
node bench/run-page.mjs 'bench/inference-ab.html?attention&profile=full&runs=3' 90000
node bench/run-page.mjs 'bench/inference-ab.html?attention&profile=fast' 90000
node bench/run-page.mjs 'bench/inference-ab.html?attention&profile=full&portable&runs=3' 90000
```

## Same inputs, different kernels

On December 12, 2026, Chrome 158 ran the calendar fixture on an Apple M2 Max under macOS arm64. The reference was the previous profile implementation at `f296208`. The two runtimes shared the decoded weights and used separate textures, programs and scratch buffers. The benchmark alternated execution order. Each measured frame changed one of the two temporal inputs. Fast also ran a second crop on the same pair.

| Operation | Previous median | Current median | Reduction |
|---|---:|---:|---:|
| Full detail | 416.09 ms | 309.38 ms | 25.6% |
| Fast, changed frame | 142.29 ms | 95.91 ms | 32.6% |
| Fast, second crop | 43.82 ms | 21.81 ms | 50.2% |
| Full detail, default limits and no optional features | 715.36 ms | 516.01 ms | 27.9% |

Each median uses seven paired trials after warmup, except the last row which uses three. Time runs from setting the crop and writing the inputs through preprocessing, execution and readback. It excludes capture, host input construction, plan creation and the extra readback for verification.

All 24,412,684 comparisons across the three runs matched bit for bit. These include the last hidden layer, pointer heatmaps, status and gesture logits, warmup and two additional changes of prompt length per run. A 43-token prompt exercised a second block of queries and changed the attention stride. The test switched back to the original 24-token prompt and checked both layouts against fresh reference plans. [Raw timings and checks](raw/webgpu-inference.json) include the allocation counters.

In this earlier test, the default-limits run used float32 storage and processed nine vision heads, then three. On SwiftShader, the subgroup size was four. Small float32 kernel tests used the shared-memory fallback. Vectorizing the error function in the merger changed 370 of 3,552 test outputs by up to 2.24 × 10⁻⁸. The scalar implementation matched all 3,552. SwiftShader covered individual kernels only. Physical GPUs from other vendors still need tests.

## How the runtime saves work

- Matrix multiplication now stages four adjacent values per lane, prefetches the next tile and accumulates in float32 in the same order. Workgroups have 64 lanes. Most tiles are 32 × 32. Short residual projections use 16 × 16 to distribute work across more groups.
- Gated DeltaNet shares each query, key, decay and beta across four independent value rows. The subgroup path uses one 32-lane subgroup per workgroup. Other subgroup sizes use shared memory.
- Softmax processes column pairs and combines the even and odd sums last. The pointer head computes query dot products in parallel, then combines them in query order.
- A completed plan can reuse buffers across instructions. It reserves up to 32 extra rows when the device limits permit it. Dispatches use the actual row count. Changing the layout invalidates the checkpoint. Layers with identical parameters share a uniform buffer.
- The second crop owns the original textures until the click check finishes. It only filters the new crop and skips the round trip to compare the frame. Independent steps still compare both temporal slices.
- In smooth motion, a fast reply can otherwise move the pointer off its first waypoint before the next observation is allowed. The player aligns the first hold with the four-frame request interval. The 30 Hz model clock, motion speed settings and click checks stay the same.

## Earlier extension results

Chrome for Testing 151 ran 16 local tasks on the same Mac. Each run used 1280 × 800 tab video, smooth motion, the Dexterity mouse and input lock. Each line ended on button release, with an eight-second limit. Compare the [previous runs](raw/inference-profiles.json) with the [current runs](raw/webgpu-inference.json).

| Extension | Steps | Median step | p95 | Sum of task times | First clicks on target |
|---|---:|---:|---:|---:|---:|
| Original | 27 | 507 ms | 529 ms | 27.5 s | 15/16 |
| Previous Full detail | 27 | 502 ms | 514 ms | 27.3 s | 15/16 |
| Current Full detail | 27 | 410 ms | 422 ms | 22.8 s | 15/16 |
| Previous Fast | 30 | 190 ms | 248 ms | 17.8 s | 15/16 |
| Current Fast | 30 | 148 ms | 179 ms | 16.7 s | 15/16 |

The harness takes the upper middle sample for an even count. The p95 uses the nearest rank. Step time includes input construction, plan setup on a miss, GPU work, readback and any second crop. Task time also includes motion and waits. The initial smooth tick in Fast is 150 ms. The model clock stays at 30 Hz. Model loading is separate.

Both versions of Full detail missed the Help menu. Both versions of Fast missed the weekly email checkbox. Small controls and nearby labels remain a risk. These scenes guided profile selection. One run per build and profile cannot establish general accuracy. Capture timing can change the next observation and the resulting click. These earlier runs missed the 133 ms target.

In a five-line shop run, Fast clicked the four requested product buttons and the cart link. A local test listener recorded the tag and product name or link text for each click. The standard harness records coordinates. The step median fell from 193 to 136 ms. The sequence took 14 steps and 8.5 s, up from 13 steps and 8.2 s. A faster model can still take an extra step to reach a control. Before aligning the first hold, four requests in a trial missed the clean observation window and the final click landed on the header. The final run had no deferred requests.

## Profile behavior

- All profiles skip fully masked causal attention tiles. Convolution computes the Gated DeltaNet decay and beta once per head and token. Each workgroup in the pointer key projection shares a 16 × 64 output tile. The pointer head gets fresh crop coordinates on every step.
- The vision plan chooses the number of concurrent heads from the device buffer limits. The CPU preprocessing path writes float32 patches directly on devices without shader-f16.
- Full detail keeps a global budget of 518400 pixels, a 224 px crop rendered at 672 px, and 60 cursor states. Fast uses 262144 pixels, a 128 px crop rendered at 192 px, and the last eight states. Both use the same pair of temporal frames and screen coordinates.
- Both profiles in the source extension save each layer's convolution history and recurrent state or attention keys and values just before the crop. They also retain the final prefix rows for the pointer head. Prefix reuse requires the same layout, prompt and exact equality of the global patches on the GPU. A change to either temporal slice of the global patches forces a full decoder pass.
- A proposed click outside the current crop triggers another inference on the same pair of textures with the crop centered on the proposed point. The cursor history stays unchanged. The second pass must use the crop, agree on the click type and completion decision, and place the click within 32 CSS pixels of the proposal. Otherwise the player only moves and requests a fresh observation. Held buttons bypass this check.
- No two consecutive live steps reused the prefix in this run. The cursor itself changes the image. All ten second crops reused the prefix. Eight confirmed a click, and two resulted in movement only.

[The faster-dexter verification report](https://github.com/neolite/faster-dexter/blob/main/docs/DEXTER_INFERENCE_VERIFICATION.md) separates the first step from subsequent crops on a fixed screenshot. Its prefix checkpoints and compact inputs informed this experiment. All code here runs in the extension without a native helper. The extra crop makes reuse useful even when live frames change.

## Reproduce

Use the local weights, tokenizer, scene targets and pixel fixture described in the [research report](README.md). Extract the previous runtime under the ignored cache directory for paired testing. Run each command separately so the jobs do not compete for the GPU. The paired test stops on a nonfinite value, a bit difference, or an incorrect cache decision.

The extension harness rebuilds `dist/extension`. Use a separate checkout if a browser loads that directory. For the image reuse comparison, run Fast before Full with the same fresh `--profile DIR` for each pair. Use a separate profile for the reference build.

```sh
mkdir -p .cache/inference-base
git archive f296208:runtime/src | tar -xf - -C .cache/inference-base
node bench/run-page.mjs 'bench/inference-ab.html?profile=fast' 90000
node bench/run-page.mjs 'bench/inference-ab.html?profile=full' 90000
node bench/run-page.mjs 'bench/inference-ab.html?profile=full&portable&runs=3' 90000
node --test tests/inference.test.mjs tests/step.test.mjs
node bench/run-page.mjs bench/prefix-test.html
node bench/run-page.mjs 'bench/prefix-test.html?profile=full&portable' 90000
node bench/extension-test.mjs --max 8 --inference full
node bench/extension-test.mjs --max 8 --inference fast
node bench/extension-test.mjs --max 8 --inference fast --scene shop --text 'Click the "Add to cart" button under "Rain jacket"|Click the "Add to cart" button under "Trekking poles"|Click the "Add to cart" button under "Headlamp"|Click the "Add to cart" button under "Camp stove"|Click "Cart (2)" in the top right corner'
```

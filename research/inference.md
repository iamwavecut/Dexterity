# Inference profiles

Both profiles run in WebGPU with the same TCQ-3 weights. Full detail remains the default. Select **Settings → Model → Inference → Fast (experimental)** in a source build to try the smaller input.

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

## Live extension results

Chrome for Testing 151 ran 16 local tasks on the same Mac. Each run used 1280 × 800 tab video, smooth motion, the Dexterity mouse and input lock. Each line ended on button release, with an eight-second limit. Compare the [previous runs](raw/inference-profiles.json) with the [current runs](raw/webgpu-inference.json).

| Extension | Steps | Median step | p95 | Sum of task times | First clicks on target |
|---|---:|---:|---:|---:|---:|
| Original | 27 | 507 ms | 529 ms | 27.5 s | 15/16 |
| Previous Full detail | 27 | 502 ms | 514 ms | 27.3 s | 15/16 |
| Current Full detail | 27 | 410 ms | 422 ms | 22.8 s | 15/16 |
| Previous Fast | 30 | 190 ms | 248 ms | 17.8 s | 15/16 |
| Current Fast | 30 | 148 ms | 179 ms | 16.7 s | 15/16 |

The harness takes the upper middle sample for an even count. The p95 uses the nearest rank. Step time includes input construction, plan setup on a miss, GPU work, readback and any second crop. Task time also includes motion and waits. The initial smooth tick in Fast is 150 ms. The model clock stays at 30 Hz. Model loading is separate.

Both versions of Full detail missed the Help menu. Both versions of Fast missed the weekly email checkbox. Small controls and nearby labels remain a risk. These scenes guided profile selection. One run per build and profile cannot establish general accuracy. Capture timing can change the next observation and the resulting click. The 133 ms target remains open for the live extension.

In a five-line shop run, Fast clicked the four requested product buttons and the cart link. A local test listener recorded the tag and product name or link text for each click. The standard harness records coordinates. The step median fell from 193 to 136 ms. The sequence took 14 steps and 8.5 s, up from 13 steps and 8.2 s. A faster model can still take an extra step to reach a control. Before aligning the first hold, four requests in a trial missed the clean observation window and the final click landed on the header. The final run had no deferred requests.

## Profile behavior

- All profiles skip fully masked causal attention tiles. Convolution computes the Gated DeltaNet decay and beta once per head and token. Each workgroup in the pointer key projection shares a 16 × 64 output tile. The pointer head gets fresh crop coordinates on every step.
- The vision plan chooses the number of concurrent heads from the device buffer limits. The CPU preprocessing path writes float32 patches directly on devices without shader-f16.
- Full detail keeps a global budget of 518400 pixels, a 224 px crop rendered at 672 px, and 60 cursor states. Fast uses 262144 pixels, a 128 px crop rendered at 192 px, and the last eight states. Both use the same pair of temporal frames and screen coordinates.
- Fast saves each layer's convolution history and recurrent state or attention keys and values just before the crop. It also retains the final prefix rows for the pointer head. Reuse requires the same plan, prompt and exact equality of the global patches on the GPU. A change to either temporal slice forces a full pass.
- A proposed click outside the current crop triggers another inference on the same pair of textures with the crop centered on the proposed point. The cursor history stays unchanged. The second pass must use the crop, agree on the click type and completion decision, and place the click within 32 CSS pixels of the proposal. Otherwise the player only moves and requests a fresh observation. Held buttons bypass this check.
- No two consecutive live steps reused the prefix in this run. The cursor itself changes the image. All ten second crops reused the prefix. Eight confirmed a click, and two resulted in movement only.

[The faster-dexter verification report](https://github.com/neolite/faster-dexter/blob/main/docs/DEXTER_INFERENCE_VERIFICATION.md) separates the first step from subsequent crops on a fixed screenshot. Its prefix checkpoints and compact inputs informed this experiment. All code here runs in the extension without a native helper. The extra crop makes reuse useful even when live frames change.

## Reproduce

Use the local weights, tokenizer, scene targets and pixel fixture described in the [research report](README.md). Extract the previous runtime under the ignored cache directory for paired testing. Run each command separately so the jobs do not compete for the GPU. The paired test stops on a nonfinite value, a bit difference, or an incorrect cache decision.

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

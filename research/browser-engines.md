# Browser inference engines and Dexterity

These measurements were made with releases up to 0.2.1, which expanded the weights to float16 at load. From 0.3.0 the weights stay packed; see [Products on packed weights](README.md#products-on-packed-weights).

On December 13, 2026, we compared Dexterity with `54439a2` on an Apple M2 Max running macOS. The clearest gains were in model loading and memory use. We found no consistent speedup on a changing screen. [Measurements](raw/webgpu-engines.json) include the slower runs.

## What transfers to this model

Each observation includes a frame, a crop and a history of pointer actions. A changed frame requires a forward pass over hundreds of rows. A text generator can often append a single token to a long cache. Its decode throughput gives little information about this workload.

| Source | Technique | Decision for Dexterity |
|---|---|---|
| [WebLLM and MLC](https://arxiv.org/html/2412.15803v1#S2) | Compile specialized kernels and fuse operations across graph boundaries. | Combine the last weight permutation, conversion and interleaved write. This removes one GPU dispatch per coded part. |
| [ONNX Runtime Web](https://onnxruntime.ai/docs/tutorials/web/ep-webgpu.html) | Capture static graphs, bind persistent GPU data and control readback. | Dexterity already records dispatch lists and reuses bindings. Return the change flags and previous outputs in one read when all CPU inputs match. |
| [TensorFlow.js WebGPU](https://github.com/tensorflow/tfjs/blob/master/tfjs-backend-webgpu/src/matmul_packed_webgpu.ts) | Vary the tile depth and work per thread. Check whether each tile fits. | Test multiple shapes from the actual projections, including small crops. Reject changes that lose time at the step level. |
| [LlamaWeb](https://arxiv.org/html/2605.20706v1#S3) and [llama.cpp WebGPU](https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-webgpu/ggml-webgpu.cpp) | Read weights from OPFS, specialize shaders by device capability and batch GPU work. | Separate the embedding table at the file boundary and choose between subgroup and shared-memory transforms. Keep TCQ decoding at load time because these matrices serve many rows per step. (0.3.0 changed this: the weights stay packed.) |
| [TensorFlow.js WASM](https://blog.tensorflow.org/2020/09/supercharging-tensorflowjs-webassembly.html) and [wllama](https://github.com/ngxson/wllama) | Use SIMD and workers to perform CPU inference in the browser. | Host preparation took less than 1 ms in both profiles on this fixture. Remove repeated trigonometry in JS. Moving model layers to a worker would also require transferring intermediate data. |
| [GPU Goldmines](https://arxiv.org/html/2610.17321#S6) | Measure kernel choices across shapes, devices and browsers. | Keep device features optional. A local win on one projection is insufficient evidence to change the universal matrix kernel. |

These are design comparisons. We timed different versions of Dexterity with the same model. We did not benchmark other engines against one another.

## Loading the model

The old host tensors referenced a shared 337,570,304-byte file buffer. The new host tensors keep 97,026,304 bytes of backing buffers. The 240,544,000-byte difference covers the compressed token table, its lookup table and scales, and the state and action tensors. It excludes the tokenizer, JS objects, decoded token cache and GPU memory. Browser process memory and the timing of garbage collection can vary.

The extension reads the tokenizer and the model concurrently. The exporter places the token table at the end of the file. The loader reads its two sections into separate buffers and keeps those buffers after upload. For larger headers or a different tensor order, it reads the whole file and copies the persistent views. The file format stays the same.

The inverse Hadamard transform now processes four values at a time. Two butterfly stages run in registers. On devices with a fixed subgroup width of 32, a single subgroup exchanges values for blocks of 128 to 1024 elements when the grid fits. The other cases use workgroup memory. The transpose writes adjacent columns together. The final permutation stores the converted weights in their destination rows.

| Chrome 158, median time | Reference | Current |
|---|---:|---:|
| Decode to float16 with subgroups | 248 ms | 141 ms |
| Decode to float32 with default limits and no optional features | 271 ms | 194 ms |
| Prepare Fast inputs on the CPU | 0.257 ms | 0.166 ms |
| Prepare Full inputs on the CPU | 0.945 ms | 0.606 ms |

The decode rows use three alternating trials. They exclude file access and verification. Each path compared all 595,132,416 decoded values in the first pair, with no bit differences. Shader and driver caches can affect the first trial. The CPU rows use nine alternating batches of 60 builds after warmup. They include the layout, embeddings, state projection and rotary tables. Each unique position needs only one set of sine and cosine values per build.

## WebGPU step latency

Both runtimes used the same decoded TCQ-3 weights, independent plans and a 1280 × 800 calendar fixture. Each pair alternated order. Timings include input writes, preprocessing, execution and readback. They exclude CPU input construction, setup and verification.

| Browser and profile | Frame pairs | Changed frame, median ms | Identical input, median ms |
|---|---:|---:|---:|
| Chrome 158 Fast, initial | 7 | 98.24 → 97.53 | 1.07 → 1.70 |
| Chrome 158 Full, initial | 5 | 350.15 → 375.54 | 1.95 → 1.50 |
| Chrome 158 Fast, longer run | 12 | 144.24 → 146.52 | 1.47 → 1.19 |
| Chrome 158 Full, longer run | 12 | 355.94 → 354.28 | 1.95 → 1.45 |
| Chrome 158 Fast, default limits, float32, indirect dispatch | 3 | 157.92 → 158.25 | 13.09 → 12.85 |
| Firefox 162 Fast | 7 | 200.02 → 200.06 | 99.26 → 100.06 |

The initial Full result prompted a longer comparison. In the 12-pair tests, the median change within pairs was +1.19 ms in Fast and −2.77 ms in Full. The reference Fast step varied from 94 to 176 ms. The two builds usually moved together. The identical-input tests used 12 pairs in the longer runs and three elsewhere. Direct dispatch now returns a complete match with one GPU readback. Indirect dispatch keeps the existing single submission.

All 121,754,881 comparisons of hidden values, heatmaps and status and gesture logits matched bit for bit. The pointer head now uses two attention buffers after the last decoder layer. Initial GPU buffer requests including pixel processing fell from 85.53 to 84.12 MB in Fast and from 182.95 to 178.26 MB in Full. These decimal figures exclude weights, textures and any later dispatch table.

A double-buffered 32 × 32 matrix kernel with a reduction depth of 16 raised median Chrome step time from 99.20 to 104.59 ms in Fast and from 323.58 to 345.69 ms in Full. We dropped it. We also dropped recurrent prefetch after mixed results and softmax variants that failed bit comparisons.

## Extension

Chrome for Testing 151 ran 16 tasks with tab video and smooth motion once per build and profile. Each build started with a fresh browser profile. Fast ran first, then Full reused the stored weights. The two engine loads took 1447 → 549 ms and 586 → 383 ms respectively. The reference ran first. These single observations cannot isolate driver cache effects.

| Profile | Median step | p95 step | Total for 16 tasks | First clicks on target |
|---|---:|---:|---:|---:|
| Fast | 123 → 122 ms | 154 → 144 ms | 16.5 → 16.2 s | 15/16 → 15/16 |
| Full | 385 → 389 ms | 416 → 413 ms | 22.3 → 21.8 s | 15/16 → 15/16 |

Both Fast runs missed the weekly email checkbox. Both Full runs missed Help. No primary step had identical inputs. The harness uses the upper middle sample for the median and nearest rank for p95. Firefox only ran the inference page. No other physical GPU or OS was tested.

## Reproduce

Use the [fixtures and extension harness](inference.md#reproduce). Run the benchmarks separately. The Firefox run uses the Fast page on localhost with WebGPU enabled. Read `window.__result`.

```sh
mkdir -p .cache/engines/base
git archive 54439a2:runtime/src | tar -xf - -C .cache/engines/base
node bench/run-page.mjs 'bench/codec-ab.html?engines' 120000
node bench/run-page.mjs 'bench/codec-ab.html?engines&portable' 120000
node bench/run-page.mjs 'bench/inference-ab.html?engines&host&profile=fast' 120000
node bench/run-page.mjs 'bench/inference-ab.html?engines&host&profile=full' 120000
node bench/run-page.mjs 'bench/inference-ab.html?engines&profile=fast' 120000
node bench/run-page.mjs 'bench/inference-ab.html?engines&profile=full&runs=5' 120000
node bench/run-page.mjs 'bench/inference-ab.html?engines&profile=fast&runs=12&repeats=12' 120000
node bench/run-page.mjs 'bench/inference-ab.html?engines&profile=full&runs=12&repeats=12' 120000
node bench/run-page.mjs 'bench/inference-ab.html?engines&profile=fast&portable&indirect&runs=3' 120000
```

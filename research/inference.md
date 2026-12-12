# Inference profiles

The extension runs both profiles in WebGPU with the same TCQ-3 weights. Full detail remains the default. Select **Settings → Model → Inference → Fast (experimental)** in a source build to try the smaller input.

## Browser results

On December 12, 2026, Chrome for Testing 151 ran 16 local tasks on an Apple M2 Max under macOS arm64. Each run used 1280 × 800 tab video, smooth motion, the Dexterity mouse and input lock. Each line ended on button release, with an eight-second limit. [Recorded steps and clicks](raw/inference-profiles.json) include the original baseline and the two new profiles.

| Extension | Steps | Median step | p95 | Sum of task times | First clicks on target |
|---|---:|---:|---:|---:|---:|
| Original | 27 | 507 ms | 529 ms | 27.5 s | 15/16 |
| Full detail | 27 | 502 ms | 514 ms | 27.3 s | 15/16 |
| Fast | 30 | 190 ms | 248 ms | 17.8 s | 15/16 |

The harness takes the upper middle sample for an even count. The p95 uses the nearest rank. Step time includes input construction, plan setup on a miss, GPU work, readback and any second crop. Task time also includes motion and waits. The initial smooth tick in Fast is 150 ms. The model clock stays at 30 Hz. Model loading is separate.

The original and Full detail missed the Help menu. Fast hit Help and missed the weekly email checkbox. Small controls and nearby labels remain a risk. These scenes guided profile selection. One run per configuration cannot establish general accuracy or a significant difference between 507 and 502 ms.

In a separate five-line shop run, Fast took 13 steps in 8.2 seconds. Checking the five click positions against the page identified the four requested product buttons and the cart link. One request had to wait for a clean frame.

## What changed

- All profiles skip fully masked causal attention tiles. Convolution computes the Gated DeltaNet decay and beta once per head and token. Each workgroup in the pointer key projection shares a 16 × 64 output tile. The pointer head gets fresh crop coordinates on every step.
- The vision plan chooses the number of concurrent heads from the device buffer limits. The CPU preprocessing path writes float32 patches directly on devices without shader-f16.
- Full detail keeps a global budget of 518400 pixels, a 224 px crop rendered at 672 px, and 60 cursor states. Fast uses 262144 pixels, a 128 px crop rendered at 192 px, and the last eight states. Both use the same pair of temporal frames and screen coordinates.
- Fast saves each layer's convolution history and recurrent state or attention keys and values just before the crop. It also retains the final prefix rows for the pointer head. Reuse requires the same plan, prompt and exact equality of the global patches on the GPU. A change to either temporal slice forces a full pass.
- A proposed click outside the current crop triggers another inference on the same pair of textures with the crop centered on the proposed point. The cursor history stays unchanged. The second pass must use the crop, agree on the click type and completion decision, and place the click within 32 CSS pixels of the proposal. Otherwise the player only moves and requests a fresh observation. Held buttons bypass this check.
- No two consecutive live steps reused the prefix in this run. The cursor itself changes the image. All ten second crops reused the prefix. Eight confirmed a click, and two resulted in movement only.

[The faster-dexter verification report](https://github.com/neolite/faster-dexter/blob/main/docs/DEXTER_INFERENCE_VERIFICATION.md) separates the first step from subsequent crops on a fixed screenshot. Its prefix checkpoints and compact inputs informed this experiment. All code here runs in the extension without a native helper. The extra crop makes reuse useful even when live frames change.

## Controlled checks

Chrome 158 ran the calendar fixture with a fixed frame pair and seven cursor positions. In Fast, the median fell from 143.01 ms for recomputation to 45.09 ms for a prefix hit. This excludes live capture and playback. The heatmap, gesture logits and status logits matched within 0.00001. Changing the instruction to another of the same token count or changing either frame invalidated the cache.

With default WebGPU limits, no optional features and Full detail, the same test used float32 and nine vision heads per batch, then three. It also checked the CPU patch upload. These are compatibility checks on the same Mac. Windows, Linux and other GPU vendors still need hardware tests.

## Reproduce

Use the local weights, tokenizer, scene targets and pixel fixture described in the [research report](README.md). Run each command separately so the jobs do not compete for the GPU.

```sh
node --test tests/inference.test.mjs tests/step.test.mjs
node bench/run-page.mjs bench/prefix-test.html
node bench/run-page.mjs 'bench/prefix-test.html?profile=full&portable' 90000
node bench/extension-test.mjs --max 8 --inference full
node bench/extension-test.mjs --max 8 --inference fast
node bench/extension-test.mjs --max 8 --inference fast --scene shop --text 'Click the "Add to cart" button under "Rain jacket"|Click the "Add to cart" button under "Trekking poles"|Click the "Add to cart" button under "Headlamp"|Click the "Add to cart" button under "Camp stove"|Click "Cart (2)" in the top right corner'
```

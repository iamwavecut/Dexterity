# Dexterity

Dexterity runs [Dexter-1-0.8B](https://huggingface.co/SteelmanLabs/Dexter-1-0.8B), the computer-use model by Steelman Labs, locally in Chrome. A Manifest V3 extension with its own WebGPU runtime watches the tab and moves the mouse. Frames and weights stay on the machine.

- Site: https://iamwavecut.github.io/Dexterity/
- Report (in Russian): [research/README.md](research/README.md). It covers the runtime choice, 3-bit trellis compression, the extension and all measurements.

Status: research prototype. One step takes 437 ms on an Apple M2 Max; the target is 133 ms. Tested on macOS arm64 in Chrome for Testing 151.

## Layout

| Path | Contents |
|---|---|
| `runtime/src` | WebGPU runtime: model, TCQ weight decoder, GPU preprocessing, step layout, real-time player |
| `extension` | MV3 extension: side panel, service worker (`chrome.debugger` input and screencast), offscreen document (model and 30 Hz loop), cursor overlay |
| `tools` | Weight export and quantization (Python, MLX), extension build |
| `bench`, `tests` | Browser benchmarks, end-to-end extension test, Node tests against reference vectors |
| `docs` | Project site (GitHub Pages) |

## Run it

The weights are not published. Export them yourself (Apple silicon, Python 3.13, [uv](https://docs.astral.sh/uv/)):

```sh
hf download SteelmanLabs/Dexter-1-0.8B --local-dir .cache/dexter-hf
cd tools && uv sync && cd ..
tools/.venv/bin/python tools/export_tokenizer.py .cache/web/tokenizer.json
tools/.venv/bin/python tools/export_tcq.py .cache/model/dexter-tcq3.bin --bits lm=3,vision=3,merger=3 --embed-bits 3
```

`export_tcq.py` collects LDLQ Hessians on the evaluation frames; the report describes how to build them (`tools/scenes.mjs`, `tools/make_fires.py`).

Then build and load the extension:

```sh
npm install
node tools/build_extension.mjs
```

1. Open `chrome://extensions`, turn on Developer mode, click "Load unpacked" and choose `dist/extension`.
2. Click the extension icon to open the side panel, choose `dexter-tcq3.bin`, and click "Load model".
3. Type a task and click "Start on this tab".

Chrome 124 or later with WebGPU is required: about 1.5 GB of GPU memory, or 3.1 GB on GPUs without `shader-f16`.

## License

Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).

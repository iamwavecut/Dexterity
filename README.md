# Dexterity

Dexterity runs [Dexter-1-0.8B](https://huggingface.co/SteelmanLabs/Dexter-1-0.8B), the computer-use model by Steelman Labs, locally on WebGPU. The extension watches the tab and moves the mouse. In Chrome it also takes a [goal](#goals) in plain words: a second local model, the planner, picks the actions. The [Firefox sidebar](#firefox-sidebar) controls the active page with simulated input. Frames and weights stay on the machine.

- Site: https://iamwavecut.github.io/Dexterity/
- Report: [research/README.md](research/README.md). It covers the runtime choice, 3-bit trellis compression, the extension, the planner and all measurements.

Research prototype. **Settings → Model → Inference → Fast (experimental)** is quicker; Full detail is the default. On an M2 Max the median extension step took 131 ms in Fast and 428 ms in Full detail. Fast hit 14 of 16 test targets, Full detail 15. The [report](research/README.md#products-on-packed-weights) has the measurements; those of the versions up to 0.2.1 are in [Inference profiles](research/inference.md).

## Install

- [Chrome Web Store](https://chromewebstore.google.com/detail/ckcmmndmadbpgfglmnccdbdlhabndoml) · [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/dexterity-local-browser-agent/). Store versions can differ from the latest ZIP.
- Download [dexterity-0.3.1.zip](https://iamwavecut.github.io/Dexterity/download/dexterity-0.3.1.zip) (3 MB) and follow the [ZIP installation steps](https://iamwavecut.github.io/Dexterity/#zip).
  1. Open `chrome://extensions` and turn on Developer mode.
  2. Drag the ZIP onto that page. Chrome unpacks it and adds Dexterity.

  Another way: unzip the file, click "Load unpacked" and choose the folder with `manifest.json` in it. Keep that folder: Chrome loads the extension from it.

  For an unpacked Chromium extension or temporary Firefox installation, use **Settings → Check for updates**. This requests the public release list from GitHub and links to a newer stable ZIP for your browser. Store installations use browser updates.

  A ZIP install does not update itself. For a new version, remove Dexterity in `chrome://extensions` and drop the new ZIP; the panel then downloads the models again. For an unpacked folder, replace the folder and click the reload arrow on the extension's card. Chrome on Windows and macOS takes extensions from outside the Web Store only unpacked, so there is no `.crx` file.
- From source: see [Run it](#run-it).

## Layout

| Path | Contents |
|---|---|
| `runtime/src` | WebGPU runtime: both models, products on packed weights, GPU preprocessing, step layout, real-time player |
| `extension` | MV3 extension: side panel with goals, commands and scenarios, service worker (`chrome.debugger` input, input lock, capture), offscreen document (models, downloads, 30 Hz loop, model frames composed on the GPU), overlay (the Dexterity mouse and the edge tint), and for goals the planner's rules (`planner.js`, `goal.js`, `risk.js`), the page reader (`page.js`) and the loop (`task.js`) |
| `tools` | Weight export and quantization (Python, MLX), extension build |
| `bench`, `tests` | Browser benchmarks, end-to-end tests with the models, and tests without them: Node tests and runs of the extension in Chromium |
| `docs` | Project site (GitHub Pages) |

## Run it

On first run the panel asks what to download from Hugging Face, [WaveCut/Dexterity](https://huggingface.co/WaveCut/Dexterity): only Dexter-1 for commands (338 MB), or the planner for goals too (892 MB more). To make the weights of Dexter-1 yourself (Apple silicon, Python 3.13, [uv](https://docs.astral.sh/uv/)):

```sh
hf download SteelmanLabs/Dexter-1-0.8B --local-dir .cache/dexter-hf
cd tools && uv sync && cd ..
tools/.venv/bin/python tools/export_tokenizer.py .cache/web/tokenizer.json
tools/.venv/bin/python tools/export_tcq.py .cache/model/dexter-tcq3-v2.bin --bits lm=3,vision=3,merger=3 --embed-bits 3
```

`export_tcq.py` collects LDLQ Hessians on the evaluation frames; the report describes how to build them (`tools/scenes.mjs`, `tools/make_fires.py`). `tools/export_planner.py` builds the planner's file; [planner.md](research/planner.md) has the commands.

Then build and load the extension:

```sh
npm install
node tools/build_extension.mjs
```

1. Open `chrome://extensions`, turn on Developer mode, click "Load unpacked" and choose `dist/extension`.
2. On the tab you want to control, click the extension icon to open the side panel. Tab video needs this click, on another tab or site again; without it the extension falls back to the CDP screencast.
3. The first time, the panel checks WebGPU and storage and offers the downloads. They go on when you close the panel, and one that stops continues later from where it stopped. Each file is checked against its SHA-256. "Other source" takes another address or a local file, such as your own `.cache/model/dexter-tcq3-v2.bin`.
4. On the Run tab, write a goal, or one mouse action per line, or pick a scenario, and click "Start on this tab".

Select the model status in the header to open **Settings → Model**. **Unload models** releases GPU resources and keeps the files on disk. Chrome loads them again when you start a run. **Delete model** and **Delete planner** also remove a file after confirmation.

**Settings → Performance** shows the last minute of inference activity. Each bar covers one second. The chart updates every five seconds during a run and once when it ends. Busy time includes input preparation, inference and waiting for results. Rates count actual control ticks, captured frames and completed steps per second over the run. The GPU and CPU values count retained model weights. They exclude working buffers, textures and browser overhead.

The panel has three tabs. Run: a goal or commands, scenarios, saved lists, the run's steps, stats and log. History: past runs with their goal, their lines and the result; "Use this goal" and "Use these lines" put them back into the editor. Settings: the mouse (cursor, colour, size, motion), the run (how a line ends, time limit, tab lock, capture, a question before every action of a goal), the models (load, unload, delete, replace) and the data. The history stays on the computer by default. With sync on, the settings, saved lists and the newest 60 runs go through `chrome.storage.sync` to the Google account that Chrome syncs with.

The model does one concrete action per instruction best, so a task is a list of lines that run in order on one stream. Name the visible thing and where it is: "Click "Cart (2)" in the top right corner" works where "Open the shopping cart" can fail. The panel has a template for each gesture and 17 scenarios, 10 of them from the Dexter-1 demos, and saves your own lists. The 5 component demos link to their live ComponentBench pages. Some lines run without the model, and the panel's templates show them:

| Line | What the extension does |
|---|---|
| `Drag from (x1, y1) to (x2, y2)` | A drag by CSS pixels of the tab. In the release episodes the planner made such drags itself. |
| `Type "text"` | Types into the focused element, key by key: keydown, keypress, input, keyup, as from a keyboard. |
| `Press Enter`, `Press Ctrl+A`, `Press Shift+Tab` | Presses one key with its modifiers. |
| `Scroll down 5`, `Scroll up 300 px` | Turns the wheel at the pointer, so the element under the mouse scrolls. A number alone counts wheel lines of 40 px. |
| `Wait 2 s` | Pauses, so that the page can load before the next line. From 1.5 s on, the Dexterity mouse stands up as the mascot and waits. |
| `Dance`, `Dance floss`, `Dance the carlton for 5 s` | The mascot dances for 3 s, or as long as the line says: floss, bee's knees, cha-cha, carlton, hype, dab, horse, banana, take the L. Without a name it picks one. |

### Goals

In the Chromium build the Run tab also takes a goal in plain words, such as `Search for "Ada Lovelace" and open the page history`, in English or Russian. A second model, the planner, turns the goal into actions one at a time. It reads the page as a list of controls with their names, picks the next one, and Dexter-1 moves the mouse to it and clicks. Both models run on this device. The planner is [T-Decision-1-2B](https://huggingface.co/t-tech/T-Decision-1-2B) by T-Tech in 4 bits: a download of 892 MB and about 1 GB of GPU memory. [planner.md](research/planner.md) says how we chose it and how often it is right.

- Start on the page where the work begins, or name its address first: `Open wikipedia.org and find "Lake Baikal"`.
- Give the exact text to type in quotes. The planner picks from a list and writes no text of its own. Without quotes it takes words of the goal.
- When the planner is in doubt, a card on the page shows its best three actions. Pick one, or show the right place on the page.
- A click on a control such as Delete, Pay or Send needs your permission every time, and so does a confirmation dialog. Dexterity knows such controls by their names: in English and Russian by a long list, in German, French, Spanish, Italian, Portuguese, Polish, Dutch and Ukrainian by the main words. Outside a dialog, a name that is not on the list does not ask. **Settings → Run → Goals: ask me before every action** asks for all of them.
- A password goes only into a field for passwords. On another site than the one where the goal began it needs your permission. The history and the panel show dots in its place.
- A cookie window that covers the page gets its button for refusal. When there is none, you decide.
- When a check for robots or a window from another site covers the page, the run waits until you have answered it.
- When nothing on the page would send a typed text, the planner asks before it presses Enter.
- The run ends when the planner finds that every part of the goal is done, or after 20 actions. Check the result on the page.
- A run stays in one tab. The planner does not see canvas content, embedded frames or closed shadow roots.

Click commands use the captured pixels, including commands such as `Click the "Sync" button`. Quotes are part of the model prompt. The model also sees canvas and WebGL content. You can describe an action without the exact label, for example `Click to open the list of items I own`. Each new line starts with fresh pointer history. In Fast mode, three idle predictions on a release-ended command switch the rest of the run to Full detail. It can miss small or similar targets. A button release ends the line with the default settings. It does not confirm that the intended action succeeded.

In Chromium, keys go through the debugger (`Input.dispatchKeyEvent`), so the page gets trusted events and the browser inserts the text itself; a `KeyboardEvent` made by a script inserts nothing. Click a field first, for example with a model line "Click the "Search" box".

In Chromium, when tab lock is on, the tab's edges are tinted and the page ignores your mouse and keyboard; the side panel's Stop button ends the run. The tip of the Dexterity mouse's nose is the pointer. The nose points where it goes and stays so when it stops, and the tail keeps the shape of the path it came by. On a press its eyes open wide and its whiskers come out; on the release the whiskers fly apart in a ring. Its eyes follow your pointer when the tab is not locked. Pick its colour and size in Settings. When a run ends well the mouse stands up and dances (the first win is a dab); when it fails, it facepalms. The same mascot lives in the side panel: it waves when the panel opens, thinks while the model works, types with the Type lines, dances during the download and falls asleep after two idle minutes; click it for a dance. While a run goes on, the toolbar icon blinks. Before a frame goes to the model, the extension removes the tint and draws the standard arrow at the pointer, as the Dexter client's frames show the system cursor. The mouse is larger than the arrow, so the model sees it beside the arrow; on the 16 test tasks this changed no hit and no step count.

Motion is "Smooth" by default. The model's actions are rows of 33 ms; in real time the four rows of a step move the pointer in 133 ms, however far it goes, and the mouse jumps. In smooth mode the extension slows its frame clock while the mouse travels: each row of a step that moves takes about 210 ms on an M2 Max (the time follows the step time), the mouse glides through the rows' points, and a click lands when the mouse arrives. Idle and in-place rows keep 33 ms. The model gets the same input as in real time: the history keeps the 30 Hz times of the rows, and each frame is captured when the mouse is still at the pointer. "Real time" runs the rows at 30 Hz, as the Dexter client does.

Chrome 135 or later with WebGPU is required, and about 0.5 GB of GPU memory. Goals need about 1 GB more for the planner. With the first weights file (`dexter-tcq3.bin`) the model takes 1.5 GB, or 3.1 GB on GPUs without `shader-f16`; **Settings → Model** offers the new file. On Linux, Chrome may need start options for WebGPU, such as `--enable-unsafe-webgpu --ozone-platform=x11 --use-angle=vulkan --enable-features=Vulkan,VulkanFromANGLE`.

## Firefox sidebar

Install [Dexterity from Firefox Add-ons](https://addons.mozilla.org/firefox/addon/dexterity-local-browser-agent/) in Firefox 140 or later on desktop, or load the [0.3.1 ZIP](https://iamwavecut.github.io/Dexterity/download/dexterity-firefox-0.3.1.zip) temporarily. Goals are not in this build: the access to a page ends when the page changes. The model needs WebGPU: Firefox 141 on Windows, or Firefox 147 on a Mac with Apple silicon (145 on macOS 26).

The Firefox sidebar uses the same WebGPU runtime and action player as Chromium. It captures the visible tab and sends simulated input to its main document. The toolbar button grants temporary access with `activeTab`. The `scripting` permission lets the extension run the cursor and input scripts on that page. It does not lock the tab or attach a debugger.

To build from source, export the tokenizer before you package the extension. The Firefox build copies the JavaScript unchanged and splits the vocabulary and merge rules into two JSON files. You can omit the tokenizer for explicit commands only.

```sh
mkdir -p .cache/web
hf download SteelmanLabs/Dexter-1-0.8B processor/tokenizer.json --local-dir .cache/dexter-hf
python3 tools/export_tokenizer.py .cache/web/tokenizer.json
node tools/build_extension.mjs --target firefox
```

1. In Firefox, open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select the downloaded ZIP or `dist/extension-firefox/manifest.json`.
3. Open a regular web page. Click the Dexterity toolbar button on that tab.
4. For visual commands, download or import weights in **Settings → Model**. You need WebGPU. A list made entirely of `Type`, `Press`, `Scroll`, pixel drags, `Wait` and `Dance` works without weights or screenshots.
5. Enter commands in **Run** and select **Start on this tab**. Keep the sidebar open and the target tab active. Select **Stop** to cancel. A tab switch or a new document ends the run.

Select **Unload model** or close the sidebar to release the model. The next visual command loads the saved weights automatically.

Firefox restrictions apply. A site can reject simulated clicks and keys. Browser shortcuts, protected pages, embedded frames and native drag and drop are unsupported. Rich text editors and custom controls vary by site. Check the result on the page.

Run `node bench/firefox-test.mjs --model` to test the sidebar with a temporary profile and the local login scene. Set `FIREFOX` to the browser executable if needed. The test uses Marionette to install the unsigned build and invoke its toolbar action. The extension sends all page input.

The Chrome build still goes to `dist/extension`. For either target, you can pass an output directory before `--target`. The build replaces the contents of that directory.

## Test it

`npm test` runs everything that needs no weights: the rules, the runtime's layout and data, the page reader, and whole runs of the extension in Chromium with stand-ins for the models (`npx playwright-core install chromium` first). The [workflow](.github/workflows/extension.yml) runs them on Linux, Windows and macOS.

`node bench/planner/live.mjs URL "GOAL"` opens a window and runs one goal on a live page with both models. With the name of a task from `bench/planner/live-tasks.json` in place of the address, a simulated person answers the questions and the result is checked. `node bench/planner/drive.mjs all` does all these tasks faster, with the planner alone.

`EXTRA_FLAGS=--force-device-scale-factor=2 node bench/extension-test.mjs --canvas 2 --capture cdp --frames png` tests six clicks on one WebGL canvas. The number rotates the targets. The test checks the actual hit and model steps for each line. Add `--small` for 28 px rows.

In 0.2.1, Full detail can inspect a region again at native resolution when a new instruction predicts a click near the previous target on a downscaled frame. This costs one extra inference step when triggered. On the small WebGL test with rotations 1, 3 and 0, the model hit 17 of 18 targets with this check and 15 of 18 without it. It still clicked Inventory instead of World Map once. This test measures clicks on a synthetic canvas. It does not predict accuracy on other pages.

`node bench/extension-test.mjs` runs the built extension in Chrome for Testing (`CFT=<binary>`): 16 tasks on synthetic scenes by default, or `--cb all` for the component demos on their live ComponentBench v2 pages, where a task passes when the page shows its "Task completed" banner. On an Apple M2 Max, with the 3-bit weights and smooth motion, 15 of the 16 scene tasks hit their target in Full detail and 14 in Fast. With the release prompts, 1 of the 5 component demos passes. With lines in the planner's style (a column name for a date, pixel drags for the lists and for a slider correction), 4 of 5 pass, as in the [site's recording](https://iamwavecut.github.io/Dexterity/#how); the context menu does not.

`--page URL --text "line|line"` runs lines on a live site, and `--page bench/keys-test.html` checks typing, keys and scrolling at the pointer. On Wikipedia the extension switched the theme, followed a link to a new page, opened a photo and closed the viewer: 4 lines, 15 steps in 13.2 s. On YouTube it scrolled the consent dialog, rejected the cookies, typed a search and opened the first video: 8 lines, 9 model steps in 13.8 s. A link that loads a new page drops the overlay; the extension injects it again when the page's DOM is ready.

## License

Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).

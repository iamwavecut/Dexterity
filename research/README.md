# Dexterity: runtime choice and compression of Dexter-1

A report on the first two stages: measurements of runtimes in the browser and compression of the weights. Raw results are in `research/raw/`, scripts in `bench/` and `tools/`.

For the subsequent WebGPU changes, prefix cache and optional Fast profile, see [Inference profiles](inference.md).

## Summary

- **Runtime:** our own, in WGSL on WebGPU (`runtime/src/`). It matches the MLX float32 reference: the pointer differs by 0.02 px, the status and the gesture agree to the third decimal place. A step on the M2 Max takes 437 ms (median). ORT-web, the best ready-made runtime, takes 910–926 ms for the same step.
- **Compression:** trellis quantization with LDLQ, 3 bits per weight for the linear layers and the embeddings. The bundle is 338 MB instead of 4.4 GB in float32 and 1.7 GB in f16. The current weights file has a median pointer deviation of 1.6 px from float32 on held-out inputs, and stays at 3 bits in GPU memory. Details are in "Weight compression".
- **Extension:** the MV3 prototype in `extension/` clicks the tasks of the synthetic scenes: 15 of 16 hits with the TCQ weights on a live page (tab video, mouse and lock, median step 428 ms). Commands come as a list, one action per line, or from a second model, the planner, that turns a goal in plain words into actions. Loading the model from OPFS takes 1.8–2.2 s. Details are in "MV3 extension".
- **The original full step exceeded the 133 ms target.** A step is a prefill of about 1100 tokens plus vision on 3668 patches, about 1.9 TFLOP. The MLX bf16 reference in native code on the same Mac takes 330 ms.

## Test setup

- MacBook Pro, M2 Max (38-core GPU), 64 GB.
- Chrome 158 headless through Playwright, no flags. Adapter features: `shader-f16`, `subgroups` (size 32), `timestamp-query`; `maxBufferSize` 4 GB.
- Input: synthetic 1280×800 frames from the Dexter repository (`tests/fixtures/parity`), a sequence of 1114 tokens, a frame grid of 34×56 patches.

## Runtimes

| Runtime | Measured | Result |
|---|---|---|
| MLX bf16 (native reference, not a browser) | whole step | 330 ms |
| ORT-web 1.33-dev, WebGPU, vision fp16 + decoder q4f16 | vision + decoder | 503 + 423 = 926 ms |
| ORT-web, vision q4f16 + decoder fp16 | vision + decoder | 537 + 373 = 910 ms |
| ORT-web, JSPI build | step | 922 ms |
| WebLLM 0.2.89, Qwen3.5-0.8B q4f16_1 | prefill of 1211 tokens (text only) | 2102 ms; load 11 s |
| wllama 4.0 (llama.cpp WebGPU), Q8_0 | prefill of 1192 tokens (text only) | 1166 ms |
| wllama, BF16 | prefill of 1192 tokens | 1210 ms; flash attention falls back to the CPU |
| **Own WGSL** | whole step, f16 | **437 ms**; GPU 425 ms; GPU memory 1.7 GB |

WebLLM and wllama were measured on the base Qwen3.5-0.8B, without vision and without the Dexter heads. Even this reduced prefill is slower than a full step of our runtime.

The other options were ruled out on their capabilities, without measurements:
- TF.js: no Qwen3.5 and no Gated DeltaNet; the last release is from 2024.
- LiteRT.js / MediaPipe: only experimental qwen3_5 builds; custom heads cannot be attached.
- WebNN: only behind the `WebMachineLearningNeuralNetwork` flag; the origin trial has not started.
- Chrome's built-in AI: cannot load a custom model.
- MLC: has a text-only qwen35, no Qwen3.5 vision.

Profile of our runtime (ms per step): mlp.up 65.4; gdn.proj 55.1; mlp.down 36.1; GDN recurrence 31.8; vision fc2 36.6; vision fc1 33.2; vision attention (scores + softmax + pv) about 67; heads 10.0. The f16 matrix multiply reaches about 6 TFLOPS. `subgroup-matrix` on the M2 does not support mixed f16→f32 precision and is available only behind a flag.

## MV3 extension

Prototype: `extension/`, built with `node tools/build_extension.mjs` → `dist/extension` (copies `runtime/src` and the tokenizer).

- **Side panel** (`panel.html`, `panel.js`, `weights.js`, `downloads.js`, `data.js`). The first run shows onboarding: a check of WebGPU (adapter, `shader-f16`) and of storage space, a choice between commands only and goals too, then the download into OPFS with progress, speed and time left. The offscreen document downloads, one model after the other, so it goes on when the panel closes. The download is saved every 32 MB and resumes with a Range request after a break; the published file is checked against its SHA-256, and `navigator.storage.persist()` asks the browser not to evict it. Another address or a local file also works. Then come three tabs. Run: commands, scenarios, saved lists, start and stop, step statistics, a frame preview, the log. History: past runs (page, lines, how many ran, steps, time, why the run ended); the service worker writes the record, so it exists even when the panel is closed. Settings: the cursor, colour and size of the mouse with a live preview, motion, the line-end rule, the time limit, the lock, capture, loading, deleting and replacing the model, history and sync. Sync goes through `chrome.storage.sync` (the Google account, if sync is on in Chrome): settings, saved lists and the 60 newest runs, one item each, because an item is limited to 8 KB and the whole storage to 100 KB.
- **Commands** (`scenarios.js`): one line is one mouse action. The model does one concrete instruction best (the Limitations section of the release post), so a scenario is a list of such lines, and they run in turn. The panel has 14 templates (click, menu item, checkbox, date, right-click, double-click, drag, slider, scroll; without the model: drag by pixels, typing, a key, scroll under the pointer, a pause; the panel selects the `…` to replace) and 17 scenarios: 7 everyday ones and 10 from the Dexter-1 demos (5 components, 5 sites). The demo lines are the verbatim prompts of the web episodes from the release post (`episodes.json` of the replayer), without the planner's retries and pixel corrections; games are not included. Your own lists are saved in `chrome.storage.local`. A line ends at the first button release or on the model's status (a choice in the panel); lines that start with Scroll, Double-click, Hover or Move always end on the status. The time limit applies to each line. The `impossible` status stops the whole run.
- **Service worker** (`background.js`): attaches `chrome.debugger`, measures the viewport in CSS pixels, starts the capture, injects `mouse.js` and `overlay.js`, and sends the mouse through `Input.dispatchMouseEvent` (moves, presses with `clickCount` for a double click, the wheel at 40 px per line).
- **Offscreen document** (`offscreen.js`): WebGPU, the model, the 30 Hz loop. Each captured frame is composed on the GPU at the viewport size (the tint is subtracted, the standard arrow is drawn at the pointer) and written to a ring of 12 textures. A step is built from the history: `StepBuilder` (prompt, layout, states, RoPE) and `GpuPixels` (resize and patches on the GPU), then the model and `StepPlayer`. The lines of one run share one stream: frames and mouse history continue, and `StepPlayer.next(endRule)` resets the steps and requests but keeps the buttons and the frame clock. A step result carries its line number; an answer for an earlier line is dropped. At most one step runs on the GPU, because the plan's readback buffer is shared.
- **Model frames**: the tab has no system cursor, and CDP events do not move it. The Dexter client records the system cursor in the frame, so the model expects an arrow at the pointer. Capture records everything in the DOM; the DevTools overlay (`Overlay.highlightQuad`) also gets into both `Page.captureScreenshot` and the screencast. So the offscreen document draws the arrow, at the place where the pointer was when the frame was painted. Canvas 2D draws the arrow sprite once, and the sprite is placed at integer offsets, so it matches an arrow drawn straight into the frame.
- **The mouse for people** (`mouse.js`, mode `cursor: dexter` by default): an SVG mouse with a tail. The tip of the nose is the pointer. The size multiplies the whole figure (1 is about the size of the arrow, the default is 2.5, the panel offers 1 to 4), and the outlines scale with it. The nose points along the motion and stays so after a stop. The tail is a band in the body colour with a navy edge; it lies along the path of the tail's root (like a rope the mouse pulls) and keeps the shape of that path at rest. In flight the mouse grows by up to 35% and sways its tail. On a press the eyes widen 1.45 times, and three whiskers come out of the snout on each side; during a drag the whiskers stay. On the release the whiskers come off, slowly fly apart in a ring over 600 ms, one every 60°, and fade. The eyes are large and bulging and look at the person's pointer if the page knows where it is. A locked tab gets no events from the person; the agent's own moves also reach the page, and the overlay filters them out by position. Colours: Pink, Blue, Light green, Lilac, Yellow; the outline is always navy. Colour and size are chosen in the panel and change during a run. In real-time mode (`motion: real`) the pointer jumps, as in the authors' client: the request pace and the `StepPlayer` protocol do not change. The first version of the mouse rested inside the arrow's silhouette and was covered by it to the pixel; the new one is larger than the arrow, and the model sees it beside the arrow (see the check below).
- **Smooth motion** (`motion: smooth`, the default with the Dexterity mouse). A model step is 4 rows of 33 ms, and in real time the pointer covers any distance in 133 ms. In smooth mode the offscreen document stretches the frame clock (the "elastic clock"). The rows of a step that moves the pointer by 8 px or more run at a tick T = (median of the last 8 steps + 40 ms) / 2.5, within 160–400 ms; on the M2 Max that is 210–220 ms. Other frames (rest, hover, a click in place) run at 33 ms. If no step comes before a moving step, a lead tick is added before it, and the first flight lasts about 320 ms. The model gets the same input as in real time: a row's time in the history is its frame number / 30, and a frame goes to the model only when the mouse is at rest. The request goes out 1 frame after the step starts (action offset 3 instead of 2), and the answer is taken as soon as it arrives. `StepPlayer.preview` gives the points of the step's rows in advance. The overlay moves the mouse through them on Hermite segments: the velocity at a node is the Catmull–Rom chord times the cosine of the turn; at a press, at a release and at the end of the known route the velocity is zero. The CDP event goes out when the mouse reaches the row's point (0.4 tick after the row starts), so a click shows at the moment of contact. On the first row of each moving step the mouse rests for about 130 ms, and the next request takes the frame of this pause.
- **Drag by pixels**: the extension runs the line "Drag from (x1, y1) to (x2, y2)" (CSS pixels of the tab) without the model: hover, press, intermediate points every 40 px (from 2 to 8 of them), release. In the release episodes such moves are marked `"reconstructed": true` and were done by the planner in 0.11–0.17 s; their y coordinates include 40–87 px of browser interface, so they cannot be repeated verbatim.
- **Keyboard, scrolling and pauses without the model** (`lines.js`): the model has no keyboard, so the extension runs these lines.
  - `Type "text"` types into the focused element one key at a time through the debugger's `Input.dispatchKeyEvent`: keydown, keypress, beforeinput, input, keyup. The page gets trusted events (`isTrusted`), and the browser itself inserts the text. A `KeyboardEvent` made by a page script inserts no text. Characters outside the Latin alphabet go as their own text.
  - `Press Enter`, `Press Ctrl+A`, `Press Shift+Tab` press one key with modifiers. Ctrl/Cmd+A, C, V, X and Z also send an editor command (`selectAll` and others): on macOS the system shortcuts do not apply to debugger events.
  - `Scroll down 5`, `Scroll up 300 px` turn the wheel at the pointer, and the element under the mouse scrolls. A number without a unit counts wheel lines of 40 px.
  - `Wait 2 s` is a pause that gives the page time to load or respond.
  - Check with `bench/keys-test.html`: 30 characters (Cyrillic included) and 3 keys gave 33 keydowns, and all events were trusted. The string "Привет, мир! 😀 #1" (Russian for "Hello, world!") reached the field intact. Ctrl+A with Backspace cleared the field, and Enter submitted the form. `Scroll down 5` scrolled the list under the cursor by 200 px; the page stayed in place.
- **Dirty frames**: a frame painted while the mouse is not at the pointer is dirty. The dirty windows are flights, until the stop and 35 ms more (in smooth mode, everything outside the rest intervals of the route). The whiskers of a press or a release do not make a frame dirty: the mouse stands at the pointer then. A request with a dirty new frame waits for the first clean one (150 ms at most); a dirty early frame is replaced by the previous clean one. Other cursor modes: `arrow`, an arrow in the DOM; `hidden`, no cursor on the page.
- **Tab lock** (`lock`, on by default): `Input.setIgnoreInputEvents` drops all input, including the events of CDP itself (checked). So the worker lifts the lock only while it sends the agent's events. A hover from an agent event persists after the lock returns, and input comes back by itself when the debugger detaches. The tab's edges are tinted with four gradients of one colour with a known alpha profile. The offscreen document subtracts them from the model frame: `(frame − c·(1 − k)) / k`, where `k` is the product of `(1 − α)` of the four bands. The overlay reports the size of the area under the bands (the viewport without classic scroll bars) when it shows and on every change.
- **A tab that is not in front**: Chrome holds back the pointer moves and the wheel of a page that nobody sees and paints no frames of it. A goal in such a tab ended as reached without one click. `Emulation.setFocusEmulationEnabled` keeps the page as if it were in front until the debugger detaches. A run also ends well only when the page has taken all its input, for which it has 5 s; while the page shows a message, the run waits for the answer.
- **Protocol**: it follows `StepPlayer` of the reference client (`runtime/src/player.js`). An answer plays from the frame it arrives on, the next request goes out 2 frames after the step starts, the history of 60 states is padded by repeating the first observation, and the early frame is the latest frame at least 200 ms older. A known difference: the server normalizes the duration of short clicks in the history; with one row per frame this is an identity transform, so the step is skipped.

Capture:
- The default is tab video (`tabCapture`): raw frames, no encoding or decoding. It works only after the extension is invoked on that tab (a click on its icon). A panel that the browser opens by itself on that click (`openPanelOnActionClick`) does not count, so up to 0.2.1 a run always used the screencast; since 0.3.0 the extension opens the panel in `action.onClicked`. Without the click, or on another site after it, Chrome answers "Extension has not been invoked for the current page", and the run falls back to the screencast. It also does so when the video does not start or its frames do not cover the viewport. Where a video frame cannot be copied to a WebGPU texture (Chromium on Linux without a GPU), its pixels go through a canvas on the CPU. The test replaces the click with the `--allowlisted-extension-id` flag.
- CDP screencast (`Page.startScreencast`): the debugger is already attached for input, so no permissions are needed. Frame formats: JPEG q50 (the reference client sends frames this way), WebP q100 or PNG. On the float32 reference, JPEG q50 and near-lossless JPEG q100 4:4:4 give the same result: 24 and 23 hits of 32, 13 and 13 of the 16 episodes from the centre, clicks 0.6 px apart in the median.
- `captureVisibleTab` is limited to two calls per second and is not used.

Bugs found and fixed:
- When the debugger attaches, Chrome shows the "extension is debugging this browser" bar, and the viewport shrinks by about 56 px. The size measured right after attaching went stale, a 1280×744 frame was stretched to 1280×800, and the clicks landed 29–38 px too low. Now the worker waits until the viewport size stops changing, and the offscreen document takes no frame whose aspect ratio differs from the viewport's by more than 2%.
- `chrome.scripting.executeScript({ files: [a, b] })` in Chrome for Testing 151 ran only the last file. The overlay crashed at start because `mouse.js` did not load. Now each file is injected in its own call.
- A persistent test profile kept an old service worker script while the extension pages loaded fresh from disk. The old worker lost the list of lines and did not inject `mouse.js`. The test deletes `<profile>/Default/Service Worker` before launch and checks that the running worker's code is in `dist/extension/background.js`.

Test (`bench/extension-test.mjs`): Chrome for Testing 151 headless, viewport 1280×800, 16 tasks of the synthetic scenes, the cursor starts at the centre, a task ends at the first click, 3-bit TCQ weights. Raw results are in `research/raw/`.

| Run | Hits | Clicks | Steps to the click | Median step |
|---|---|---|---|---|
| Tab video, mouse and lock (`extension-tab.json`) | 15 of 16 | 16 of 16 | 1–3 | 505 ms |
| Screencast JPEG q50, mouse and lock (`extension-cdp-jpeg50-mouse.json`) | 15 of 16 | 16 of 16 | 1–3 | 497 ms |
| Screencast JPEG q50, arrow in the DOM, first build (`extension-jpeg50.json`) | 15 of 16 | 16 of 16 | 1–3 | 0.9–1.7 s* |
| Screencast WebP q100, first build (`extension-webp100.json`) | 15 of 16 | 16 of 16 | 1–3 | 0.9–1.7 s* |
| float32 reference, static screenshot (`quant_eval.rollout`) | 13 of 16 | 15 of 16 | 1–3 (one task has no click in 16 steps) | — |

\* The Mac was in Low Power mode, and an MLX quantization evaluation ran on the same GPU at the same time. These are not speed measurements; the clean measurement is 437 ms (see "Runtimes").

- Tab video and the JPEG q50 screencast give the same number of steps in every task. The clicks agree within 1 px in 15 tasks of 16; in task 14 they are 7 px apart inside the same target. Both runs miss task 5: the click lands 2 px below the Help menu item.
- No model frame was painted before the mouse was back at rest: 0 of 58 (29 steps, 2 frames per step). The longest wait for a clean frame was 126 ms.
- (First version of the mouse.) The mouse at rest leaves no pixels around the arrow. Check in headless Chrome: white, black, grey and pink backgrounds, scale 1× and 2×; the mouse at rest, with the button pressed, after the release and with the eyes at their extreme positions. In all 16 combinations of background, scale and position the frame matches the bare arrow.

Several lines (`extension-chains.json`): the lines are tasks of one scene on one stream, and each line must click its own target.
- 6+7 (settings) and 1+0 (login): both lines hit, in 4 and 3 steps. With the blue mouse, 6+7 also hit in 4 steps.
- 8+9 (shop) with the test wording: the line "Open the shopping cart" did not click in 30 s; the pointer stayed at the boots after the click of line 1. With visible names ("Click "Cart (2)" in the top right corner") both lines hit in 4 steps. This is the same sensitivity to wording that the authors describe: the model needs concrete instructions.
- Five lines in the shop (`extension-long-shop.json`): "Add to cart" under four products, then the cart. 15 steps in 10 s, median step 479 ms, wait for a clean frame 98–115 ms, all five clicks inside their buttons.
- The recordings for the site were made with the screencast at 2× scale (the first recordings: `extension-video.json`; the recording of four ComponentBench tasks: `extension-cb-planner.json`). Screencast frames arrive on every repaint: median interval 8.7 ms, 95% of the intervals no longer than 20 ms. The intervals longer than 40 ms (4%) fall on pauses when the page does not change, so the motion is recorded at about 60 frames per second.

Smooth motion (`extension-smooth.json`): the same 16 tasks, tab video, the Dexterity mouse, the elastic clock and the lead tick.
- 15 of 16 hits, 16 clicks, 1–3 steps, median step 504 ms. The miss is task 5 again.
- The model gets no dirty frames, and the wait for a clean frame is 0 ms in every step: the next request takes the frame of the pause on the step's first row.
- A task lasts 1.0–2.7 s; all 16 take 27.6 s. In real time (`extension-tab.json`): 0.6–1.9 s and 18.0 s. Smooth motion costs about 0.6 s per task.
- The first version kept the slow tick (356 ms) on all frames. Before a click the model hovers for about 12 frames, and each of them took 356 ms: on the transfer list, 21 steps in 33.6 s (in that run another process loaded the CPU; median step 869 ms). With the elastic clock: 11 steps in 9.2 s; in real time, 12 steps in 8.0 s.

The mouse that the model sees (`extension-mouse-visible.json`): the same 16 tasks, smooth motion, a size-2.5 mouse with the nose along the motion and the tail along the path; frames with whiskers count as clean.
- 15 of 16 hits, as with the first mouse (`extension-smooth.json`); the number of steps matched in every task; the miss is task 5 again.
- The clicks moved by 0–5.7 px, median 1.4 px. The 16 tasks took 27.4 s against 27.6 s, median step 507 ms against 504 ms, and there was no wait for a clean frame.
- All 4 ComponentBench tasks with planner-style lines passed on the first try (`extension-cb-planner.json`); the recording is `docs/media/bench-tasks.webm`.
- Worst case: a size-4 mouse (`extension-mouse-size4.json`) against the standard arrow without the mouse (`extension-arrow-tab.json`), same build, tab video. Both runs hit 15 of 16 and miss task 5. The clicks with the size-4 mouse differ from the clicks with the arrow by 0–4.2 px (median 1.4 px); with the size-2.5 mouse, by 0–4.5 px. The first version of the mouse hid under the arrow at rest; its clicks differ from the arrow's by 0–4 px (median 0).
- The number of steps with the arrow matched the mice everywhere except task 10: 3 steps against 2. With the arrow the clock does not slow down (33 ms tick), and task 10 takes 3 steps in every real-time run and 2 in every smooth run, with any cursor. The clock mode makes the difference, not the picture.
- Conclusion on this sample: a mouse beside the arrow does not change the model's behaviour, even at size 4, so it need not be cut out of the frame. The sample is small (16 tasks at three sizes and 4 ComponentBench tasks); pages where the mouse covers small text near the target were not tested.

Live sites (`--page URL`, `extension-real-sites.json`, recording `release/media/real-sites.webm`): viewport 1280×720 at 2× scale, smooth motion, a size-2.5 mouse.
- Wikipedia, the article "Computer mouse": dark theme, the "Douglas Engelbart" link in the text, the photo in the infobox, the close button of the viewer. 4 lines, 15 steps in 13.2 s, all clicks in their targets. The line "Click the photo of Douglas Engelbart in the infobox" did not work in 60 s: the model does not know the word infobox. With the line "Click the black-and-white photo of Douglas Engelbart on the right" the model clicked the name in the infobox under the photo. Anchoring to the visible caption worked: "Click the photo above the caption "Engelbart in 1968"".
- A link opens a new document, and the overlay used to disappear with it: no mouse and no tint until the end of the run, although the model kept working. Now the service worker listens to the debugger's `Page.frameNavigated` and `Page.domContentEventFired`. After a navigation the offscreen document gets an empty tint area (0×0); after DOMContentLoaded the overlay is injected again and shows the mouse at the pointer.
- YouTube: the profile has no cookies, so a Polish consent dialog comes first, and its buttons do not fit in 720 px. Lines: `Scroll down 5` (no model; it scrolls the dialog under the cursor), "Reject all", the search box, `Type "mother of all demos 1968"`, `Press Enter`, `Wait 2 s`, the title of the first video, `Wait 3 s`. 8 lines, 9 model steps in 13.8 s, and the 1968 SRI video opened. Without the `Wait` line the model clicked a stale frame with search suggestions before the results appeared.
- Google answers headless Chrome with a captcha (`/sorry`); it was not bypassed.

ComponentBench v2 (`--cb`): the 5 component demos of the release post on their live pages `interfacegym.com/task/<id>?mode=benchmark&bench=v2`, viewport 1280×720, 3 bits. A task passes if the page shows the `#cb-success-banner` banner ("✅ Task completed"); before the start there is no banner.

| Lines | Motion | Passed | File |
|---|---|---|---|
| Verbatim release prompts | real time | 1 of 5 | `extension-cb-release.json` |
| Verbatim release prompts | smooth, constant tick of ~360 ms (first version) | 1 of 5 | `extension-cb-release-smooth.json` |
| Planner-style lines | smooth, elastic clock | 4 of 5 | `extension-cb-planner.json` |

- Transfer list (MUI, 6 lines) passes in every mode; the recording shows 13 steps in 11.6 s.
- Date range (Mantine): on the line "Click the date "12"" the model clicks 19. With the line "Click the date "12" in the "We" column of the May 2027 calendar" the task passes: 10 steps in 8.4 s.
- Two lists (Mantine): on the line "Drag Slack into Connected integrations" the model does not move. In the release episode the planner also did these drags. With two "Drag from …" lines the task passes: 6 model steps in 10.3 s.
- Range slider (Mantine): the model puts the left handle at 35 in 3 steps, but on the line for the right handle it moves the left one (result 70–80). In the recording the line "Drag from (603, 296) to (593, 296)" corrects the right handle, as the planner corrected it: 4.5 s.
- Context menu (Ant Design) does not pass. The model opens the menu with a right-click and stops in its corner, 4 px from the edge. With the line "Scroll down in the context menu …" the model outputs a scroll, but the wheel reaches the table cell under the pointer, and the menu does not scroll. In the release episode the model first moved into the menu, scrolled it 3 times and clicked.

First version of the cursor, without whiskers and eyes (`research/raw/extension-cursor-*.json`; JPEG q50, runs one after another on one GPU):

| Run | Hits | Clicks | Median step | Wait for a clean frame | Time for 16 tasks |
|---|---|---|---|---|---|
| A: Dexterity cursor and lock, frames dumped | 15 of 16 | 16 of 16 | 549 ms | median 32 ms, max 46 ms | 20.6 s |
| B: arrow in the DOM, no lock (the earlier scheme) | 15 of 16 | 16 of 16 | 536 ms | — | 18.1 s |
| C: cursor hidden, no lock, frames dumped | 15 of 16 | 16 of 16 | 530 ms | — | 19.0 s |

- All three runs have the same number of steps in every task; the clicks of A and B match or are 1 px apart (5 tasks). All three miss task 5, as before.
- In A the model got no dirty frame (58 frames dumped), and there are no pink pixels at the pointer.
- Tint residue in the model frame (pairs of A and C frames of the first step, pointer at the centre): 1.75 levels of 255 on average in the 32 px band along the edges, signed R −0.75, G −0.47, B +1.25. Without the subtraction the tint gives about 11.6 levels (a separate measurement on PNG). Outside the band the A and C frames match byte for byte.
- Trace of the Dexterity cursor in the JPEG around the arrow: 0.17 levels on average (the same patch 100 px from the pointer: 0.02).
- The cursor change costs about 8% of the time: 20.6 s against 19.0 s for C, where frames are also dumped.
- Clickable areas were not marked in the model frame: according to the release post ([Dexter-1 0.8B](https://steelmanlabs.com/blog/dexter-1-08b)), the model was trained on raw human trajectories and works from pixels without privileged state, so its training had no such marks.

JPEG q50 and WebP q100 in the extension give the same clicks in 9 tasks of 16; in the others the clicks are up to 8 px apart. In the 14 tasks where the extension and the reference clicked the same element, the click positions are 0–11 px apart (median 2 px). Tasks 6 and 11 differ because of the protocol: in real time the answer arrives after 0.9–1.7 s, while the reference run assumes that inference fits in 133 ms.

Not checked:
- Branded Chrome 158 ignores `--load-extension`, also with `--disable-features=DisableLoadExtensionCommandLineSwitch`. There the extension must be loaded by hand: `chrome://extensions` → Developer mode → "Load unpacked".
- Invoking the extension with a click on its icon before tab video capture: the test replaces the click with the `--allowlisted-extension-id` flag.
- Several agents with different mice on one GPU. Estimate: the weights are shared and the steps run in turn, so a step of each of N agents takes about N times longer.

## Cross-platform support

Requirement: macOS, Linux, Windows, any CPU architecture.

- WebGPU in Chrome: Windows, macOS and ChromeOS since version 113. On Linux it is on by default only for Intel Gen12+ (Chrome 144) and for NVIDIA with drivers from 2024-05 on Wayland (Chrome 147–148). `shader-f16` for NVIDIA on Linux arrived in Chrome 155–156. Source: [What's New in WebGPU](https://developer.chrome.com/docs/web-platform/webgpu/news).
- The runtime does not need `shader-f16`. Without it the kernels are rewritten to store f32. Checked on the M2 Max with f32 forced: the pointer differs from the reference by 0.01 px, GPU memory 3.1 GB with the first weights file and 446 MB with packed weights.
- The runtime needs `Float16Array`: Chrome 135 or Firefox 129.
- `tests/run.test.mjs` starts the built extension in Chromium with stand-ins for the models, on Linux, Windows and macOS (`.github/workflows/extension.yml`).
- Kernels with `subgroupAdd` are enabled only for a subgroup size of 32. For other sizes (Mali 4–16, Intel 8–16, AMD and Adreno 64) the sum goes through workgroup memory. A test in a Linux container found this bug: SwiftShader gives subgroups of 4 threads.
- The trellis encoder works without a Mac: an MLX kernel on Apple silicon and torch (CUDA or CPU) on other platforms, and the codes match bit for bit. The full export (`tools/export_tcq.py`) still needs Apple silicon: the Hessians for LDLQ are collected on the reference model in MLX.

## Weight compression

The choice is trellis-coded quantization (TCQ, the QTIP scheme, our own implementation) with Hessian-based error compensation (LDLQ): 3 bits per weight in all linear layers of the LM, vision and merger, and in the embedding table. In the first weights file the median pointer deviation from float32 is 2.2 px, and the gesture matches on all held-out inputs. In the closed loop none of the 32 episodes changed its outcome: success 0.75, click 0.844, 4.62 steps, as with float32. The current file has a median of 1.6 px, and 4 of 32 episodes changed: see "Calibration on both profiles". The weights also stay at 3 bits in GPU memory: see "Products on packed weights".

### How it was evaluated

- 51 model inputs: 48 frames of the synthetic scenes (`tests/scenes`, 16 tasks × 3 cursor positions) and 3 frames from `tests/fixtures/parity` of the Dexter repository. The Hessians for GPTQ and LDLQ are collected on tasks 0–7. Held-out set: tasks 8–15 and parity, 27 inputs. All figures in the table below are on the held-out set.
- Open loop: the pointer distance from float32 in pixels of the 1280×800 frame (median, p90, maximum), gesture agreement, the largest difference of the status probabilities.
- Closed loop: 32 episodes (16 tasks × 2 cursor start points) on a static screenshot until the first press, with the `StepPlayer` protocol of the reference client. float32 reference: success 0.75, click 0.844, 4.62 steps.
- Script: `tools/quant_eval.py` (fake-quant in MLX float32); raw logs: `.cache/quant/sweep*.log`.

### Results

| Method | Bits/weight | Median, px | p90, px | Max, px | Gesture | Δ status | Closed loop: success / click / steps |
|---|---|---|---|---|---|---|---|
| RTN, group 128 | 8.19 | 0.17 | 0.4 | 0.7 | 1.0 | 0.017 | 0.75 / 0.844 / 4.62 |
| RTN, group 128 | 4.16 | 4.0 | 13.1 | 33.4 | 1.0 | 0.175 | — |
| HQQ, group 64 | 4.5 | 1.98 | 10.7 | 256 | 1.0 | 0.220 | — |
| GPTQ, group 128 | 4.16 | 1.30 | 4.1 | 15.0 | 1.0 | 0.082 | — |
| Rotation + GPTQ, group 128 | 4.16 | 1.12 | 5.1 | 16.5 | 1.0 | 0.041 | — |
| OrbitQuant + GPTQ | 4.01 | 1.73 | 9.6 | 30.9 | 1.0 | 0.062 | — |
| RTN, group 64 | 3.30 | 17.0 | 299 | 385 | 1.0 | 0.423 | — |
| HQQ, group 64 | 3.5 | 14.3 | 262 | 386 | 0.963 | 0.472 | — |
| GPTQ, group 64 | 3.30 | 3.64 | 20.5 | 50.9 | 1.0 | 0.121 | — |
| Rotation + GPTQ, group 64 | 3.30 | 2.85 | 12.8 | 48.1 | 1.0 | 0.072 | 0.812 / 0.875 / 4.31 |
| OrbitQuant | 3.01 | 7.98 | 37.9 | 119 | 1.0 | 0.338 | — |
| OrbitQuant + GPTQ | 3.01 | 2.50 | 26.5 | 66.2 | 1.0 | 0.092 | 0.812 / 0.906 / 3.66 |
| TCQ + LDLQ | 4.04 | 0.68 | 7.5 | 18.1 | 1.0 | 0.073 | 0.812 / 0.875 / 4.44 |
| **TCQ + LDLQ** | **3.05** | **2.24** | **8.4** | 256 | **1.0** | 0.082 | **0.75 / 0.844 / 4.62** |
| **TCQ + LDLQ, input side rotated only** (with 3-bit embeddings) | **3.05** | **1.44** | **7.9** | 19.6 | **1.0** | 0.069 | 0.812 / 0.906 / 3.78 |
| **The same, calibrated on both profiles** (`dexter-tcq3-v2.bin`) | **3.05** | **1.64** | **10.0** | 17.4 | **1.0** | 0.050 | 0.719 / 0.875 / 4.12 |
| TCQ + LDLQ, LM 2 bits, vision and merger 4 | 2.38 | 5.57 | 25.5 | 255 | 0.963 | 0.343 | 0.688 / 0.844 / 4.62 |
| TCQ + LDLQ, LM 2 bits, vision and merger 3 | 2.22 | 5.98 | 25.6 | 255 | 1.0 | 0.318 | 0.719 / 0.844 / 4.75 |
| TCQ + LDLQ | 2.05 | 6.11 | 57.9 | 290 | 0.963 | 0.488 | 0.625 / 0.75 / 5.88 |
| TCQ without Hessian | 2.05 | 36.0 | 337 | 386 | 0.815 | 0.724 | 0.281 / 0.562 / 8.59 |
| Rotation + GPTQ, group 64 | 2.28 | 21.2 | 323 | 385 | 0.889 | 0.685 | — |
| OrbitQuant + GPTQ | 2.01 | 9.95 | 294 | 385 | 0.889 | 0.393 | — |

The bits per weight include the overhead: group scales, row scales, the initial state of the trellis. The token embeddings are not quantized in this table (see below).

Observations:
- Scalar methods without error compensation (RTN, HQQ) fall apart already at 3 bits: p90 is about 260–300 px, so the pointer goes to another element.
- Sensitivity by part with RTN at 3 bits, group 64 (one part quantized at a time, all 51 inputs): LM, median 2.45 px and p90 35 px; vision, 5.5 and 110 px; merger, 0.67 and 2.4 px. Vision with 85M parameters is more sensitive than the LM with 498M.
- TCQ at 3 bits is more accurate than GPTQ with rotation at 3.3 bits (p90 8.4 against 12.8 px) and in the first layout does not change the closed-loop behaviour. The maximum of 256 px on one held-out input, at a median of 2.2 px, comes from an input where the model chooses between two elements.
- Closed-loop episodes whose outcome (hit or click) differs from float32: TCQ 3 bits, 0 of 32; TCQ 4 bits, 2; OrbitQuant + GPTQ 3 bits, 3; GPTQ with rotation 3.3 bits, 4; TCQ 2 bits, 4; TCQ without Hessian, 21. The success of 0.81 of several variants against 0.75 of float32 comes from the same 2–3 switched episodes, not from an improvement.
- 2–4 episodes of 32 are borderline: any small perturbation of the weights changes their outcome. TCQ at 4 bits is more accurate than TCQ at 3 bits in the open loop but changed 2 outcomes, so the zero at 3 bits is partly chance. The open loop is the more reliable comparison: there TCQ at 3 bits lies between GPTQ at 4.2 and at 3.3 bits.
- At 2 bits the LM causes most of the loss: success drops to 0.63–0.72. Vision and merger at 3-bit TCQ work as well as at 4 bits.

### Token embeddings

The embedding table, 248320 × 1024 (254M parameters), is needed only to read the rows of the prompt and of the timestamps, about 40 rows per step. It is TCQ-coded row by row (`tcq_codec.encode_rows`): each row is rotated, normalized by its own f16 scale and decoded separately on the CPU (`RowTable` in `runtime/src/codec.js`, 0.05 ms per row).

| Embeddings | Bits/weight | Median, px | p90, px | Max, px | Gesture | Δ status | Episodes changed |
|---|---|---|---|---|---|---|---|
| TCQ 3 bits, linear layers f16 | 3.05 | 0.17 | 0.81 | 1.71 | 1.0 | 0.020 | 0 of 32 |
| TCQ 2 bits, linear layers f16 | 2.05 | 0.45 | 3.29 | 15.3 | 1.0 | 0.046 | 1 of 32 |

2 bits would save 32 MB (65 MB instead of 97) at the cost of a p90 three times larger and one changed episode, so 3 bits were chosen. The relative error of a row at 3 bits is 0.139 (`tests/rowtable.test.mjs` against the float32 rows).

### Sizes and loading

| Variant | Size |
|---|---|
| float32 checkpoint (1.108B parameters) | 4.4 GB |
| f16: linear layers and small tensors | 1.20 GB |
| f16 with the embedding table | 1.71 GB |
| **TCQ 3 bits** (`tools/export_tcq.py --bits lm=3,vision=3,merger=3 --embed-bits 3`) | **338 MB** |

Of the 338 MB, the 594.5M linear-layer weights at 3.048 bits take 226 MB, the embeddings 97 MB, and the norms, GDN convolutions and heads in f16/f32 about 15 MB.

For bundles of the first layout, the GPU decodes the trellis at load, applies the inverse rotation and writes f16 matrices: 146 tensors in 1.2 s on the M2 Max in Low Power mode (`bench/codec-test.html`). The result matches the Python decoder up to f16 rounding (3·10⁻⁵ at most). In the extension, loading from OPFS together with decoding takes 1.8–2.2 s, and the GPU memory is 1.43 GB.

An end-to-end check of a step in the browser from raw frames (`bench/step-test.html`, scene 12): with the TCQ weights the pointer differs from float32 by 0.16 px, the gesture is the same, and the status probability differs by 0.04.

### Products on packed weights

The runtime no longer expands the weights. `runtime/src/packed.js` keeps the codes in GPU memory, and the matrix kernel decodes a tile, multiplies and drops it.

How a weight is decoded without a walk:
- A trellis state holds the last L / K = 4 codes. A window of the stream gives any weight directly, and four adjacent weights are four overlapping 12-bit fields of one 32-bit window. Two words give eight weights.
- At load a small pass moves each 16 × 16 tile to a word boundary, with the oldest bit first: 25 words, 3.125 bits per weight.
- The values come from the same table of 4096 numbers, 8 KB in float16.

The rotation moves to the activations. The codes describe W V, so the kernel computes y = (W V)(Vᵀ x). The first version rotated the outputs too, as QTIP does, and needed one more pass per matrix, about 38 ms per step. Rotating the input side only gives the same weight error in every layer that was compared (0.17–0.20 for the planner model below) and a better pointer on the held-out inputs: median 1.44 against 2.24 px, maximum 19.6 against 256 px. In the closed loop 2 of 32 episodes changed, both from no click to a click. These figures are with a calibration on full inputs; the next section has those of the released file.

`tools/export_tcq.py` therefore writes a new layout: input rotation only, and each fused runtime matrix (gate and up; q, k and v) coded as a whole. The size stays at 338 MB. Bundles of the first layout still load: `codec.js` expands them to float16 as before.

Measured on the M2 Max, packed and expanded in turn on the same weights (`bench/runtime-test.html`, scene 12, 1114 rows; `bench/prefix-test.html`, fast profile, 330 rows):

| | Packed, 3 bits | Expanded, f16 | Ratio |
|---|---|---|---|
| Full step, 1114 rows | 381 ms | 323 ms | 118% |
| Full step, without `shader-f16` | 489 ms | 496 ms | 99% |
| Fast profile, full step | 117 ms | 98 ms | 120% |
| Fast profile, prefix reused | 30.0 ms | 23.6 ms | 127% |
| Fast profile, default WebGPU limits and no optional features, full step | 150 ms | 151 ms | 99% |
| The same, prefix reused | 35.9 ms | 34.2 ms | 105% |
| GPU memory, model and buffers of the full step | 394 MB | 1331 MB | 30% |
| The same without `shader-f16` | 446 MB | 2558 MB | 17% |

In the extension the weights take 248 MB of GPU memory instead of 1203 MB.

- On this GPU the packed step takes 18–27% longer with `shader-f16`. The M2 Max has 400 GB/s of memory bandwidth, so expanded weights are not limited by memory here. GPUs with less bandwidth were not measured.
- Without `shader-f16` both are about equally fast. The size of the workgroup memory decides how many workgroups run at once: with float32 tiles the kernel was more than twice as slow as with packed pairs of float16.
- Tiles of 64 rows are the fastest on long inputs, 48 rows on 330 rows, 32 rows below 192. On short inputs the narrow projections split their columns between four workgroups. A step that reuses the prefix still gives the same bits as a full step (`bench/prefix-test.html`).
- `bench/packed-test.html` compares single layers with expanded weights for 2, 3 and 4 bits, short and long inputs and every activation: the relative error is at most 6·10⁻⁴, the size of the float16 rounding of the expanded weights. It also checks that rows computed in a short input have the same bits as in a long one. It passes in Chrome (Metal, with and without `shader-f16`), in Firefox 162 and on SwiftShader (Vulkan, subgroups of 4).
- Extension test, 16 tasks with smooth motion, the same day: with full inference 15 hits and a median step of 428 ms, against 15 hits and 381 ms for the first file; the same task misses. With fast inference 14 hits and 131 ms, against 15 hits and 121 ms. Raw files: `raw/extension-packed-*.json` and `raw/extension-first-file-*.json`.
- The same test with the final build on 24 December: 15 hits with full inference and 15 with fast. Other programs kept the Mac busy, so the times of that run are not usable.

### Calibration on both profiles

With the Hessians of full inputs only, an earlier, unreleased version of the new file hit 12–13 of 16 tasks in the extension test with fast inference, the first layout 15. Fast has other image sizes (a 192 px crop instead of 672 px) and 8 cursor states instead of 60, and its inputs were not in the calibration. `tools/export_tcq.py --profiles full,fast` now collects the Hessians of both and gives them the same weight.

`bench/profile-test.html` runs the 16 tasks from many cursor positions, half of them within 60 px of the target, and `tools/profile_compare.py` compares the pointer with the f16 weights. The positions below are not those on which the difference was first looked at. The rule was set before: the new calibration is taken if it is significantly closer to f16 with fast inference and not worse with full.

| Inputs | Weights | Median, px | p90, px | Over 20 px | On the target |
|---|---|---|---|---|---|
| Fast, 320 | f16 | | | | 166 |
| | First layout | 1.72 | 7.0 | 11 | 163 |
| | New layout, full calibration | 1.77 | 6.8 | 11 | 163 |
| | **New layout, both profiles** | **1.40** | **5.6** | 12 | 162 |
| Full, 160 | f16 | | | | 95 |
| | First layout | 0.59 | 10.4 | 13 | 96 |
| | New layout, full calibration | 0.63 | 3.9 | 4 | 93 |
| | **New layout, both profiles** | **0.52** | **4.4** | 3 | 94 |

- With both profiles the pointer is closer to f16 than with the full calibration on 191 of 320 fast inputs (sign test, z = 3.5) and on 88 of 160 full ones (z = 1.3).
- The new layout with the full calibration was level with the first layout on fast inputs (156 of 320), so the difference in the extension test probably comes from a few tasks at the border between two targets. Sixteen tasks are too few to compare weights.
- The float32 test above, repeated with both profiles on tasks 0–7: median 1.64 px, p90 10.0 px, maximum 17.4 px. In the closed loop 4 of 32 episodes changed: two from a hit to a miss, one from a miss to a hit, one from no click to a miss.

### Planner model on the same runtime

[T-Decision-1-2B](https://huggingface.co/t-tech/T-Decision-1-2B) (2.2B parameters, a decision model on the Qwen3.5 decoder, Apache 2.0) is the planner: it reads a list of the page's controls and picks the next action. `runtime/src/decision.js` runs its text part on the same kernels and the same packed weights as Dexter-1. [planner.md](planner.md) says how we chose it.

- The model answers typed questions about a state. Its attention shows the whole prompt to every token, so each question is one pass over the state and the question. The runtime also runs Saif 0.8B and d3.1-nano; the attention of the latter lets several questions share one pass over the state (`meta.attention` of the bundle).
- `tools/planner_hessians.py` collects the Hessians, `tools/export_planner.py` codes the text layers, the embeddings and the rows of the vocabulary head for the answer codes. `tools/planner_answers.py` gives reference answers in MLX from the original weights or from a coded bundle.
- Calibration: 185 planner requests in English and Russian, from the development scenarios and from two decisions for each of 59 goals on 18 pages of 16 sites (`bench/planner/calibration.json`). The recorded test requests and the test scenarios use other pages. Six of the live tasks start on a page that is also in the calibration, with other goals or close variants of them.
- Check of the port: on 77 recorded test requests (83 questions) the tokens are the same, and the browser and MLX in float32 with the same 4-bit weights choose the same answer every time. The probabilities differ by 0.009 at most.

| T-Decision-1-2B | Original | 4 bits |
|---|---|---|
| Bundle | 6.5 GB (float32, with the vision tower) | 892 MB |
| GPU memory, weights and buffers | | 1008 MB |
| Choices, same as float32 | | 62 of 64 |
| Yes/no answers, same as float32 | | 19 of 19 |
| Probability of a choice, median / largest difference from float32 | | 0.013 / 0.164 |
| One request on the M2 Max, median / longest | | 152 / 1034 ms |
| One question over a page of 1950 tokens | | 963 ms |
| Development scenarios, right final state / clean finish | | 12 / 12 of 12 |
| Test scenarios, right final state / clean finish | | 11 / 11 of 12 |

In both choices that differ, the first option of the original has a probability of 0.55 and 0.56, so the planner asks the person there. The embeddings have 3 bits. We did not make a 3-bit variant of this model: with d3.1-nano 3 bits saved 170 MB, changed 4 of 64 choices and were not faster, because the products and not the memory limit the speed here.

### Goals in the extension

`extension/task.js` runs in the offscreen document next to the pointer model. `extension/page.js` lists the controls of the page, `extension/planner.js` turns the list and the goal into questions, and the pointer model clicks the chosen control. The live tasks showed faults outside the model, now fixed:

- A checkbox that the page draws itself is transparent, so the list missed it. It is now listed through itself or its label. A dropdown without a label is listed by its name attribute, its id or its options.
- A text field without a button next to it needs Enter. The planner presses it when the page has no button and no other field, and the field does not look like a message. In a search field it presses Enter too, unless that would press a button that needs permission.
- One action seldom does two parts of a goal. A part after the first open one counts as done only above a probability of 0.8; in a Russian Wikipedia task the planner skipped the talk page before that.
- The run ends when the model is sure of every part. It asks again after the next action about a part that it was not sure of.
- A press on the outermost pixel of a control passed as inside, but the rounding to whole pixels put it next to the control. The outermost pixel now counts as outside (`aimPress`).

A review of the rules found cases where a goal could commit something without permission. They are now closed, each with a test in `tests/planner.test.mjs` or `tests/page.test.mjs`:

- Enter in a form with a Donate or a disabled Delete button. The page reader now names the button that Enter presses.
- Confirmations with other words ("Yes, I'm sure", "Proceed"). In a dialog with a way out and no field, every other button needs permission.
- A press on the wrong control after the layout moved. The page reader keeps it from the page, and the action counts as missed.
- "Create" or "Add" buttons that have nothing to do with the changed field, pressed at the end as if they saved it.

Then we wrote 24 tasks for sites that the rules had not met (`wild-*` in `bench/planner/live-tasks.json`). They led to these rules of 0.3.0:

- Controls that only a script makes clickable are listed: things with a hand cursor, sortable column headers, labels of hidden fields. A field without a label takes the words beside it, and a button without a name its test id or id. A picture and its title that lead to one place are one choice.
- A box that covers the page is a dialog, also when it does not say so. In a cookie window the button for refusal is clicked without a question. When there is none, the person decides.
- When a window from another site or a check for robots covers the page, the run waits and asks the person to answer it.
- A goal without quotes gives its words to a search field: "find the crate serde" types `serde`.
- When every part of the goal is probably done, but not for certain, and no next action stands out, the question to the person has "The goal is reached" as its first answer.
- A checkbox that the run has switched is not offered again while it stays so, and an ordinal ("the second book") counts only until its entry is open.
- Before the first question about an action the page is read once more, because it may have been half loaded.
- After Enter the extension looks whether anything has changed. If not, the typed text counts as not sent.
- A search text that nothing has sent is not the end, even when the model says so: the suggestions below the field come first.
- "The second book" means the list in the content, not the menu beside it, and a page number counts by its number, not by its place among the arrows.
- The model reads which page of a list is open and how a table is sorted. On a table with six pages, "open the second page" got a probability of 0.56 after the right click, and 0.98 with the line "Now open: page 2".
- The model is seldom sure that a switched box completes a part. In 20 made-up cases it stayed at or below 0.22 while more boxes were to be ticked, so above 0.3 the part counts as done when the page shows the box switched.
- Below a probability of 0.25 the person is asked. In our 158 recorded choices 22 of the 26 below that limit were wrong, and 4 of the 132 above it.
- The control for the next page is listed however long the page is. A small note such as "[en]" comes with the words before it.
- A page without any control can be the end: "Your order is on its way".

Two more reviews followed. Each finding was tried in a browser first, and most have a test in `tests/` now:

- Dates, times and numbers with a comma are set as a value. Keys go into the part of a date field that the click has hit, in the order of the system's language: "2027-01-15" gave the year 70115. A text that can be read in two ways (01/02/2027) is refused, and the person is asked before a form goes out without it.
- While a text is typed, keys that would go elsewhere are stopped. A password reaches only its own field when the page moves the focus, and a space does not press the button of a new dialog.
- On a Mac the old text of a field is selected with Cmd+A. Ctrl+A goes to the start of the line in CodeMirror and ProseMirror.
- The guard against a wrong press stays until the press has come. On a page that was busy for 700 ms the press came 88 ms after the guard had gone, and another button got the click.
- What a box that scrolls by itself has out of its view (a long menu, a tall dialog) is listed. So are buttons that fade in under the mouse. In a table, "Delete" comes with the words of its row.
- The question on the page takes an answer only while it is visible, and a press on it no longer closes a menu of the page.
- A goal ends when its address does not open. Before, it went on in the old page.
- A number or a word that the goal calls so can be typed without quotes: "the status of order 204815". This came from the tasks that the rules had not seen ([planner.md](planner.md#goals-that-the-rules-had-not-seen)).

A last check, with pages that the rules had not seen, led to version 0.3.1:

- Confirmations whose way out has a name of its own ("Leave it open", "Undo that"), or whose buttons are only drawn. Of 24 dialogs that decide something, 0.3.0 asks in 5 and 0.3.1 in 21. Of 22 harmless dialogs 0.3.1 asks in 4, 0.3.0 in none.
- Names that were not on the list ("Clear history", "Block card", "Отменить доставку"), and names with a price, a count or an icon ("Order · $24.50"). The main words are now also there in German, French, Spanish, Italian, Portuguese, Polish, Dutch and Ukrainian.
- A refusal of cookies that costs money ("Reject and get Premium") goes to the person.
- "Change my password to Summer2026! and save" lost the exclamation mark.
- "Do not save" in a goal now keeps the planner from pressing Save by its own rule.
- A numbered list on one line, and an address after a greeting, are read as such.
- In 20,000 random runs with a scripted model, no risky button and no dialog went without a question. This test knows only the names that were put into it.

Version 0.3.2 fixes the small errors that the same check found:

- A double click on Start stopped the run that it had started.
- The history offered "Use these lines" for goals whose lines do not repeat the run: an option of a dropdown and a date go in without a line, and a click that a new window size had interrupted stood there twice.
- The log had lost the steps of a goal.
- The icon says "!" for every goal that ends early, also when its click opened a new tab.
- A download goes on after an answer 429 or 5xx, as after a broken connection. One saved list above 8 KB no longer keeps the other lists from the account.
- The planner did not see a dropdown that the page draws around an invisible field, and at 31 of 261 scroll positions of a tall dialog it missed the field at the edge. The name of a field in a label with a list held all options of the list.
- A card number stood in the list of controls when the field was read-only or had its label around it. It is hidden there now, as in other fields for secrets. Help in a label ("Username. Forgot your password?") does not make a field a secret one.
- A link that a run keeps in its tab gets its own target back at the end of the run.
- The Chrome package no longer asks for `activeTab`. With access to all sites the click on the icon is enough for the video of the tab; `tests/run.test.mjs` checks it.

`node bench/planner/drive.mjs all` runs the goal loop on all live tasks with the planner alone: Playwright clicks and types in the place of Dexter-1. It shows in a few minutes what a rule does to all tasks.

npm shows a page that asks to verify that a person is there when the browser has no window. The planner answers no such page: it waits for the person, then ends the run. `live.mjs --headed` opens a window and waits for you.

### Literature (December 2026)

A search for recent PTQ methods gave this picture:
- Scalar PTQ below 4 bits loses quality; the options that work are vector codebooks, calibration on a mix of data, and distillation of the codebooks only (arXiv 2610.28537, November 2026). In the same survey YAQA beats VPTQ by +5.7 and +1.8 AvgQA points.
- QTIP trellis quantization and its successors give the best distortion per bit among the methods that decode without large tables. CurveTQ (arXiv 2610.09212) removes the rotation and beats QTIP and Proteus by 1–3 points at 2 bits.
- SAGE (arXiv 2610.14745): 2-bit VQ, 95.3% of the BF16 quality on Qwen3-30B-A3B.
- UniSVQ (arXiv 2606.10520): lattice codes, aimed at decoding speed.
- ActQuant (arXiv 2605.24011): made for VLA models; Fisher-based bit allocation over the actions only, and HSIC; about 2.7 bits per weight.

The QTIP code is under GPL-3.0, so the project has its own implementation (`tools/trellis.py`, `tools/trellis_mlx.py`, `tools/tcq_codec.py`). Parameters: a trellis with L = 12 state bits, K bits per weight, a Gaussian table of 4096 values, sequences of 256 weights, a two-sided RPBH rotation with fixed seeds, an f16 scale per row, LDLQ in blocks of 16 columns. Mean squared error on a Gaussian source at 2 bits: 0.0709 for TCQ, 0.1175 for the optimal Lloyd–Max scalar quantizer, 0.0625 for the theoretical D(R) bound. At 3 bits: 0.0198, 0.0345 and 0.0156.

### OrbitQuant

[OrbitQuant](https://github.com/iamwavecut/OrbitQuant) rotates the weights with the RPBH transform and quantizes them with a scalar codebook fitted to the Gaussian distribution; the "OrbitQuant + GPTQ" variant rounds with GPTQ.
- At 4 and 3 bits OrbitQuant + GPTQ is close to GPTQ with rotation in the median but worse in the tail: p90 26.5 against 12.8 px at 3 bits.
- At 2 bits it keeps the median better than GPTQ (9.95 against 21.2 px), but the tail is just as bad: p90 294 px.
- TCQ uses its RPBH rotation without changes (`tools/rotation.py`, `runtime/src/rotation.js`). A deterministic seed means that the rotation matrix need not be stored and that the rotation runs on the GPU: on the weights at load in the first layout, on the activations now.
- What OrbitQuant lacks for 2–3 bits: a scalar codebook hits the Lloyd–Max limit. A trellis code with the same normalization in its place gives the gain measured above. This is the most useful direction for OrbitQuant.

## Project site

`docs/` is a static page for GitHub Pages (Settings → Pages → branch `main`, folder `/docs`). The Hanken Grotesk font is served from the site itself; the page makes no external requests. The first screen is a fragment of the settings scene with the extension's mouse (`docs/mouse.js` is a copy of `extension/mouse.js`): it replays a recorded two-line run with the same points and step times. The mouse's eyes follow the visitor's pointer, a click sends the mouse to the clicked point, and the inset shows the 4× model frame (the page with the mouse and the arrow on top) and holds it while the mouse moves. Then come: the panel during the same run, the recording of four ComponentBench v2 tasks on their live pages (`docs/media/bench-tasks.webm`, made by `tools/demo_video.py` from the frames of `bench/extension-test.mjs --video`; the tabs and the list of lines follow the video), two views of one frame, 16 tasks with the clicks for tab video, the JPEG q50 screencast and the float32 reference, the weight size by bit width, the step breakdown, and the table of checks.

# Chrome Web Store listing: Dexterity 0.1.0

Package: `release/cws/dexterity-0.1.0.zip` (the contents of `dist/extension`, made by `node tools/build_extension.mjs`).

## Store listing

**Name:** Dexterity

**Summary** (124 of 132 characters):

> Write what to click, one action per line: Dexter-1 runs on your GPU, sees the tab and moves the mouse. No cloud, no account.

**Description:**

```text
Dexterity runs Steelman Labs' Dexter-1, a 0.8B computer-use model, on your own GPU through WebGPU. Open the side panel on a tab, write what to do, one action per line, and press Start. The model looks at the tab and moves a mouse in it: it clicks, right-clicks, double-clicks and drags.

  Click "Dark" under "Color" in the Appearance panel
  Add the wool socks to the cart
  Open the shopping cart

Some lines run without the model: Type "text", Press Enter, Scroll down 5, Wait 2 s, and Dance.

Everything stays on your computer
- The model (338 MB, 3-bit weights) downloads once from Hugging Face into the extension's own storage. A download that stops goes on from where it stopped, and the file is checked against its SHA-256.
- The tab's frames go to the model on your GPU and nowhere else. There is no server, no account, no API key and no analytics.

A mouse you can watch
- The pointer is a pink mouse that glides to each target; on a click its whiskers fly apart. While it works, the tab's edges are tinted and the page ignores your own mouse and keyboard. The Stop button ends the run.
- When a run ends well, the mouse stands up and dances. When it fails, it facepalms.
- Five colours and sizes from 1x to 4x, in Settings.

What it needs
- Chrome 124 or later with WebGPU, and about 1.5 GB of GPU memory (3.1 GB on GPUs without shader-f16).

Good to know
- The model does one concrete action per line best. Name the visible thing and where it is: "Click "Cart (2)" in the top right corner" works where "Open the shopping cart" can fail.
- Dexterity is a research prototype, free and open source (Apache 2.0): https://github.com/iamwavecut/Dexterity
- Not affiliated with Steelman Labs. Dexter-1 is their model, released under Apache 2.0.
```

**Category:** Productivity → Tools
**Language:** English

**Graphics** (all in `release/cws/`):

| Asset | File |
|---|---|
| Store icon, 128×128 | `icon-128.png` |
| Screenshots, 1280×800 | `screenshot-1-hero.png` … `screenshot-5-character.png`, in that order |
| Small promo tile, 440×280 | `promo-440x280.png` |
| Marquee promo tile, 1400×560 | `marquee-1400x560.png` |
| Promo video | a YouTube link to `release/media/promo.mp4`, after it is uploaded |

**Links:**

- Homepage: https://iamwavecut.github.io/Dexterity/
- Support: https://github.com/iamwavecut/Dexterity/issues

## Privacy practices

**Single purpose:**

> Dexterity carries out the user's written instructions in the current tab: a computer-use model that runs locally on the GPU looks at the tab and moves, clicks and types with the mouse and the keyboard.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `debugger` | Sends the mouse, keyboard and wheel events of each action to the tab the user started the run on (Input.dispatchMouseEvent, Input.dispatchKeyEvent), so the page gets real input events. It also captures the tab's frames when tab video is not available. It attaches only while a run goes on and detaches when it ends. |
| `tabCapture` | Captures the frames of the tab the user started the run on; the model looks at them to decide where to click. The frames stay on the computer. |
| `offscreen` | Runs the model with WebGPU in an offscreen document, which keeps the tab capture and the GPU work out of the page. |
| `scripting` | Draws the Dexterity mouse and the tinted edges over the page during a run, and draws them again after the page navigates. |
| `activeTab` | Starts a run only on the tab where the user opened the side panel and pressed Start. |
| `tabs` | Reads the address and the title of the tab a run is on, for the run history in the browser, and tells the side panel which tab it controls. |
| `sidePanel` | The extension's interface is a side panel: the instructions, the run, the history and the settings. |
| `storage` | Keeps the settings, the saved command lists and the run history in the browser. |
| `unlimitedStorage` | Keeps the 338 MB model in the extension's own storage, so it downloads once. |
| Host permission `<all_urls>` | The user chooses the tab to control, on any site; the extension must capture that tab, send input to it and draw the mouse over it. It does nothing on a site until the user starts a run there. |

**Remote code:** No, I am not using remote code. (All code, including the WebGPU shaders, is in the package. The model file it downloads holds weights only.)

**Data usage:** the extension collects none of the listed types of data: the tab's frames, the instructions and the history stay on the user's computer, and nothing is sent to the developer.
Certify all three statements: the data is not sold to third parties, not used or transferred for purposes unrelated to the single purpose, and not used to determine creditworthiness or for lending.

**Privacy policy URL:** https://iamwavecut.github.io/Dexterity/privacy.html

## Distribution

Public, all regions. Free.

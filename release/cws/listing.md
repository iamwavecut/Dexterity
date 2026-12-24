# Chrome Web Store listing: Dexterity 0.3.0

Package: `docs/download/dexterity-0.3.0.zip` (the contents of `dist/extension`, made by `node tools/build_extension.mjs`), the same file as in the GitHub release.

The package changes only the summary. Enter the description, the screenshots and the privacy practices by hand in the developer dashboard, or the store keeps the old ones.

## Store listing

**Name:** Dexterity

**Summary** (the `description` of `extension/manifest.json`, 116 of 132 characters):

> Give a goal or write what to click: AI models on your own GPU read the tab and move the mouse. No cloud, no account.

**Description:**

```text
Dexterity works in your current tab with two small AI models that run on your own GPU through WebGPU. Open the side panel, write a goal in plain words or one action per line, and press Start.

A goal
  Search for "Ada Lovelace" and open the page history
The planner, T-Decision-1-2B, reads the controls of the page and picks one action at a time. Dexter-1, a 0.8B computer-use model by Steelman Labs, moves the mouse there and clicks. When the planner is in doubt, a card on the page asks you. Before a click on a control such as Delete, Pay or Send it asks for your permission. Goals work in English and Russian.

Commands, one action per line
  Click "Dark" under "Color" in the Appearance panel
  Add the wool socks to the cart
Some lines run without a model: Type "text", Press Enter, Scroll down 5, Wait 2 s, and Dance.

The models run on your computer
- The models download once from Hugging Face into the extension's own storage: 338 MB for commands and 892 MB more for goals. A download that stops goes on from where it stopped, and each file is checked against its SHA-256.
- The models on your GPU read the tab's frames and text, and the extension sends them to no server. There is no account, no API key and no analytics.
- Sync is off by default. If you turn it on, Chrome copies the settings, the lists and the newest runs, with page titles, addresses and typed text, to your own Google account.

A mouse you can watch
- The pointer is a pink mouse that glides to each target; on a click its whiskers fly apart. While it works, the tab's edges are tinted and the page ignores your own mouse and keyboard. The Stop button ends the run.
- When a run ends well, the mouse stands up and dances. When it fails, it facepalms.
- Five colours and sizes from 1x to 4x, in Settings.

What it needs
- Chrome 135 or later with WebGPU, and about 0.5 GB of GPU memory. Goals need about 1 GB more.

Good to know
- Put the text to type in quotes, and check the result on the page. The models can pick the wrong control.
- A goal stays in one tab and ends after 20 actions at most. The planner does not see embedded frames and canvas content.
- In a command, name the visible thing and where it is: "Click "Cart (2)" in the top right corner" works where "Open the shopping cart" can fail.
- Dexterity is a research prototype, free and open source (Apache 2.0): https://github.com/iamwavecut/Dexterity
- Not affiliated with Steelman Labs or T-Tech. Their models are released under Apache 2.0.
```

**Category:** Productivity → Tools
**Language:** English

**Graphics** (all in `release/cws/`):

| Asset | File |
|---|---|
| Store icon, 128×128 | `icon-128.png` |
| Screenshots, 1280×800 | `screenshot-1-goal.png` … `screenshot-5-character.png`, in that order |
| Small promo tile, 440×280 | `promo-440x280.png` |
| Marquee promo tile, 1400×560 | `marquee-1400x560.png` |
| Promo video | a YouTube link to `release/media/promo.mp4`, after it is uploaded |

**Links:**

- Homepage: https://iamwavecut.github.io/Dexterity/
- Support: https://github.com/iamwavecut/Dexterity/issues

## Privacy practices

**Single purpose:**

> Dexterity carries out the user's written goal or commands in the current tab: models that run locally on the GPU look at the tab, choose the actions, and move, click and type with the mouse and the keyboard.

**Permission justifications:**

| Permission | Justification |
|---|---|
| `debugger` | Sends the mouse, keyboard and wheel events of each action to the tab the user started the run on (Input.dispatchMouseEvent, Input.dispatchKeyEvent), so the page gets real input events. During a run it makes that tab ignore the user's own mouse and keyboard if the tab lock is on (Input.setIgnoreInputEvents), keeps the tab painted when the user looks at another tab (Emulation.setFocusEmulationEnabled), reads the size of the view (Runtime.evaluate), and learns of new pages and dialogs (Page events). It also captures the tab's frames when tab video is not available. It attaches only while a run goes on and detaches when it ends. Goals use the same events. |
| `tabCapture` | Captures the frames of the tab the user started the run on; the model looks at them to decide where to click. The frames stay on the computer. |
| `offscreen` | Runs the models with WebGPU in an offscreen document, which keeps the tab capture and the GPU work out of the page. It also downloads the models, so that a download goes on when the side panel closes. |
| `scripting` | Draws the Dexterity mouse and the tinted edges over the page during a run, and draws them again after the page navigates. For a goal it also reads the page's buttons, links and fields, so that the local planner can choose one, chooses an option of a dropdown, and shows the user a question on the page. |
| `activeTab` | The click on the toolbar icon opens the side panel and gives the extension the video of that tab, for a run that the user starts there. |
| `sidePanel` | The extension's interface is a side panel: the instructions, the run, the history and the settings. |
| `storage` | Keeps the settings, the saved command lists and the run history in the browser. |
| `unlimitedStorage` | Keeps the models (338 MB and, for goals, 892 MB) in the extension's own storage, so each downloads once. |
| Host permission `<all_urls>` | The user chooses the tab to control, on any site; the extension must capture that tab, send input to it, read its address, its title and, for a goal, its controls, and draw the mouse over it. It does nothing on a site until the user starts a run there. |

**Remote code:** No, I am not using remote code. (All code, including the WebGPU shaders, is in the package. The model files it downloads hold weights only.)

**Data usage:** tick the four types below. The store asks for the data that an extension handles, also when it stays on the user's computer ([User Data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), question 3).

| Type | What the extension handles |
|---|---|
| Website content | The frames of the tab and, for a goal, its text and its controls. The models read them on the user's GPU. |
| Web history | The address without its query and the title of the tab of each run, in the run history. |
| User activity | The control that the user clicks to answer a question with "I'll show you". |
| Authentication information | A password that the user writes in a goal or a command. Dots replace it in the history of a goal. |

Nothing is sent to the developer. If the user turns on sync, Chrome copies the settings, the lists and the newest 60 runs to the user's own Google account.

Certify all three statements: the data is not sold to third parties, not used or transferred for purposes unrelated to the single purpose, and not used to determine creditworthiness or for lending.

**Privacy policy URL:** https://iamwavecut.github.io/Dexterity/privacy.html

## Distribution

Public, all regions. Free.

# Firefox Add-ons listing: Dexterity 0.3.0

Version 0.3.1 changes only the rules for goals, which are not in the Firefox build, so Firefox Add-ons keeps 0.3.0.

Page: https://addons.mozilla.org/firefox/addon/dexterity-local-browser-agent/
Package: `docs/download/dexterity-firefox-0.3.0.zip` (the contents of `dist/extension-firefox`, made by `node tools/build_extension.mjs --target firefox`), the same file as in the GitHub release.

The package does not change the texts below. Enter them on the add-on's edit page.

**Summary:**

> Write what to click, one action per line: Dexter-1 runs on your own GPU, looks at the tab and moves the mouse. No cloud, no account.

**Description:**

```text
Dexterity runs browser actions from a list. Open the sidebar on a regular web page, write one action per line and select Start.

  Click the "Search" field
  Type "Ada Lovelace"
  Press Enter

Visual commands use Steelman Labs' Dexter-1 model. In Settings, download the 338 MB model from Hugging Face or import a local weights file. You need desktop Firefox with WebGPU (Windows, or a Mac with Apple silicon) and around 0.5 GB of GPU memory. You can unload the model and keep the file for later. Type, Press, Scroll, Wait and pixel drags work without the model.

Everything stays on your computer. The tab's frames go to the model on your GPU and nowhere else. There is no server, no account, no API key and no analytics.

Firefox uses simulated input, and some sites ignore it. Keep the sidebar open and the tab active: a tab switch or a new document ends the run. Goals in plain words are in the Chrome version only.

Dexterity is a research prototype, free and open source (Apache 2.0): https://github.com/iamwavecut/Dexterity
Not affiliated with Steelman Labs or Mozilla. Dexter-1 is released under Apache 2.0.
```

**Homepage:** https://iamwavecut.github.io/Dexterity/
**Support:** https://github.com/iamwavecut/Dexterity/issues
**Privacy policy:** https://iamwavecut.github.io/Dexterity/privacy.html

**Release notes, 0.3.0:**

```text
The weights now stay packed in GPU memory: 248 MB instead of 1203 MB. Settings → Model offers the new file; with the first file the old memory use stays.
A step takes somewhat longer on GPUs with shader-f16.
A change of the view size no longer ends a run, and Stop works while the model loads.
A stopped download continues only into the same file.
The sidebar says in words why a run did not start or why it ended.
The history does not keep runs in private windows.
```

**Notes to the reviewer:**

```text
Source code: https://github.com/iamwavecut/Dexterity, tag v0.3.0. The JavaScript is not minified or bundled; the build copies it.
Build: Python 3.10 or later, Node 22 or later.
1. Download processor/tokenizer.json from https://huggingface.co/SteelmanLabs/Dexter-1-0.8B into .cache/dexter-hf/processor/
2. mkdir -p .cache/web && python3 tools/export_tokenizer.py .cache/web/tokenizer.json
3. node tools/build_extension.mjs --target firefox
The result is dist/extension-firefox. assets/tokenizer.json and assets/merges.json come from the tokenizer of the model.
The model file that the user downloads holds weights only, no code.
```

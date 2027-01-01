# Colab Mode for Kaggle

A Chromium browser extension (Manifest V3) that acts as a compatibility layer to make **Kaggle Notebooks** look and behave like **Google Colab**.

It replaces Kaggle's notebook chrome with a Colab-style workspace — header and toolbar, left activity rail, rounded notebook card with status bar, cell gutters/toolbars, add-cell bar, table of contents, command palette, keyboard shortcuts, themes and settings — while your notebook keeps running on Kaggle's own JupyterLab runtime.

> **Unofficial project.** Not affiliated with, endorsed by, or sponsored by Google or Kaggle. Google Colab and Kaggle are trademarks of their respective owners. No code, notebook, or data leaves your browser.
>
> **Created by OpenCode using DeepSeek V4.1 Flash 1214 Free set on max.**
>
> "I'm using this as is and I'll tell the Ai to add/fix stuff only if it's missing or not working in my personal usage, if you want something to be added or fixed then fork it and do it yourself."

---

## Screenshots

![Colab-style notebook workspace in dark theme](docs/screenshots/notebook-dark.png)

![Colab form cells with the code pane and generated form controls](docs/screenshots/forms.png)

| Options page | Popup |
| --- | --- |
| ![Options page in dark theme](docs/screenshots/options-dark.png) | ![Extension popup](docs/screenshots/popup-light.png) |

---

## Features

### Colab-style workspace
- **Colab-style shell.** Kaggle's editor CSS grid is detected at runtime and rewritten into the Colab layout: a 64px header, a 40px rounded command toolbar, a left activity rail, a rounded notebook card centred in the page (1360×744 at 1440×900) and a bottom Variables/Terminal status bar. The shell is themed with Colab's light/dark palette and native dialogs, menus and portals are preserved.
- **Header bar** with the Colab Mode logo, an editable notebook title (writes through to Kaggle's own title field), `File`, `Edit`, `View`, `Insert`, `Runtime`, `Tools` and `Help` menus, the runtime pill, table-of-contents/palette shortcuts and a settings button.
- **Runtime pill** that mirrors Colab's status: `Connect`, `Starting…`, `Connected`, `Running…`, `Restarting…`, `Stopping…`. Clicking it when connected opens the runtime menu.
- **Runtime controls** — Connect, Run all, Run cells above/below, Interrupt execution, Restart session, Restart session and run all, Stop session. Destructive actions ask for confirmation first.
- **Automatic session start + queued actions.** Running a cell while the Kaggle session is disconnected starts the session through Kaggle's native **Start session** control and queues the action; it runs as soon as the kernel is ready. If the action originated inside the notebook iframe, the iframe delegates it to the outer page, which performs the connect/queue; once the kernel is connected, actions go straight to the notebook.
- **Full screen** toggle, which hides the outer chrome so the notebook fills the screen.
- **Files drawer (`/kaggle/working`).** The **Files** button in the left rail opens a Colab-style side panel listing the notebook's `/kaggle/working` output folder. Folders can be opened from the list or with the breadcrumb and **Up** controls; files show their size and modification time and download directly from the panel. Loading, empty and error (with **Try again**) states are handled in place, stale list responses are ignored, and the drawer closes when Colab Mode is disabled or the outer chrome is collapsed. Requests go through a kernel helper by default, fall back to JupyterLab's contents service and then to `/api/contents`; virtual notebook-root listings that only contain `__notebook_source__.ipynb` are rejected so they are never shown as `/kaggle/working`. File downloads are capped at 200 MB.
- **Fallback native controls.** When the Jupyter bridge is unavailable, runtime actions fall back to Kaggle's own buttons (`Run current cell`, `Run All`, `Start session`, etc.).

### Notebook tools inside the iframe
- **Colab cell cards & typography.** Cells render as Colab-style rounded cards with a 40px left gutter and execution counts. Edit boxes, 19px code line height, markdown headings (h1 26px, h3 20px, regular weight), underlined links and compact outputs follow the spacing measured from a real Colab notebook. Kaggle's injected “Open in Colab” badge markdown cell is hidden so the cell list matches Colab's.
- **Section-collapse chevrons.** Rendered markdown headings get Colab's transparent 28×28 chevron 36px left of the cell, vertically centred on the heading. Clicking it collapses or expands the cells under that heading (down to the next heading of the same or higher level); Shift-clicking also toggles sibling sections at the same level.
- **Colab form cells (`#@title` / `#@param`).** Code cells containing `#@title` and/or `#@param` comments render a Colab-style form view: a title row above the cell with a chevron toggle to hide/show the code, and a form pane beside the code with labeled controls for `string`, `number`, `integer`, `boolean`, `slider`, `raw` and numeric or string dropdown lists (`[...]`). Edits write back to the cell source after a short debounce for text/number/raw fields and immediately for checkboxes, sliders, selects and committed changes, preserving the original quote, boolean, numeric and raw-expression style. Forms stay editable while the code editor is hidden, and all injected form DOM is removed on teardown.
- **Notebook downloads & `google.colab` compatibility.** Notebook code using `google.colab.files.download(...)` works with the standard Colab JavaScript outputs: the bridge installs `window.download(id, filename, size)` (a shim that never overwrites a page-supplied `window.download`) and `google.colab.kernel.accessAllowed = true`, and `google.colab.kernel.comms.open(target, data)` returns a channel with `send`, `close` and an async-iterable `messages` stream (including binary buffers). Comm downloads stream chunks from the kernel into a browser download; when the comm is unavailable, fails, times out (60 s) or returns no data, the bridge falls back to reading the file from `/kaggle/working`. Downloads are capped at 200 MB and errors are shown as a toast in the notebook. The bridge listens to both JupyterLab 4 callback properties (`future.onIOPub`, `comm.onMsg`, `comm.onClose`) and older Lumino signals.
- **Run button gutter** beside every code cell: the play button appears on hover/selection (and next to running cells) and runs the cell; while that cell is running it turns into a stop button. Form cells keep the execution count and use the cell toolbar or `Ctrl/Cmd+Enter` to run, because the title toggle occupies the gutter spot.
- **Cell toolbar** above the hovered or selected cell: add a code cell above/below, move up/down, change cell type (code ↔ text), copy, delete. The `Edit` menu and command palette cover cut, paste above/below, duplicate, select all, clear cell/all outputs and undo/redo.
- **Add-cell bar** at the end of the notebook with `+ Code` and `+ Text`; it fades in while the notebook is hovered or focused.
- **Table of contents** built from Markdown headings (code fences are ignored), with nesting levels, click-to-jump and active-cell highlighting.
- **Line numbers** toggle for code cells, **compact cells** density mode, and **cell outputs** clear/toggle actions.
- **Custom CSS** injected into the notebook iframe only, using the shared `--cm-*` design tokens so it follows the active theme. Because the built-in Colab styles are intentionally forceful, custom rules that override them should use a notebook selector with `!important`, for example `html[data-colab-mode="jupyter"] .jp-Notebook .jp-Cell::before { border-radius: 14px !important; border-color: var(--cm-blue) !important; }`.

### Command palette & shortcuts
- **Command palette** (`Ctrl/Cmd+Shift+P`) with fuzzy search over every action: run, save, download, insert, edit cells, runtime controls, theme, TOC, line numbers, etc. Navigate with arrow keys, run with Enter.
- **Colab keyboard shortcuts** handled by the extension (see the table below), plus a keyboard reference dialog (`Tools → Keyboard shortcuts` or `H` in command mode).
- **File export**: `File → Download .ipynb` downloads the notebook JSON, and `Download .py` converts the notebook to a percent-format Python script (`# %%` blocks, Markdown/raw commented).

### Appearance & settings
- **Light, dark and system themes** for both the outer page and the notebook iframe, driven by shared design tokens (`--cm-*`). System mode follows `prefers-color-scheme` live.
- **Font size** 11–18 px for the notebook, **compact cells**, and independent toggles for every notebook tool.
- **Popup** (toolbar icon) for quick access to the master switch, theme, font size and the most-used toggles, with a hint about whether the current tab is a Kaggle Notebook.
- **Options page** with all settings, a keyboard-shortcut reference, custom CSS editor with a 6,000-character limit and a two-click "Reset all settings".
- Settings are stored in `chrome.storage.sync` and apply instantly to open tabs, the popup and the options page.

---

## Installation (unpacked)

1. Download or clone this repository.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`, …) in a Chromium-based browser (Chrome/Chromium/Edge/Brave/Opera, version 111 or newer).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select this project folder — or run `python3 tools/package.py` and unzip `dist/colab-mode-for-kaggle-1.0.0.zip` into a folder, then load that folder.
5. Open any Kaggle Notebook, for example `https://www.kaggle.com/code/<user>/<notebook>`.
6. Pin the **Colab Mode** extension to the toolbar to reach the popup quickly. If a tab was already open when you installed or updated the extension, reload it.

To disable, either flip the switch in the popup/options or toggle the extension off in `chrome://extensions`. Every DOM change is gated behind `html[data-colab-mode]` / `html[data-colab-layout]` attributes and is reverted on teardown, so Kaggle returns to normal.

---

## Usage

- **Runtime pill**: when it reads `Connect`, click it (or use `Runtime → Run all` / any run action) to start a Kaggle session. Once connected it shows `Connected` or `Running…`; click it for runtime actions.
- **Title**: click the title in the header, type a new name and press Enter. Escape cancels. This edits Kaggle's own title input, so the real notebook name is updated.
- **Menus**: `File`, `Edit`, `View`, `Insert`, `Runtime`, `Tools` and `Help` mirror Colab's menu structure. All commands are also available in the command palette.
- **Cell tools**: select a cell and use the gutter play/stop button, the floating toolbar at the top of the cell, or the `+ Code` / `+ Text` bar at the bottom of the notebook.
- **Form cells**: cells with `#@title` / `#@param` show the form panel automatically; use the title chevron or **Hide code** / **Show code** to switch between form-only and split views.
- **Files drawer**: click the folder icon in the left rail to browse `/kaggle/working`, open subfolders and download output files.
- **Table of contents**: toggle with the TOC button in the header or `View → Show table of contents`.
- **Command palette**: `Ctrl+Shift+P` (Windows/Linux) or `⌘+Shift+P` (macOS), or `Tools → Command palette`.

### Keyboard shortcuts

`Mod` means **Ctrl** on Windows/Linux and **⌘ Command** on macOS. These are the shortcuts added or handled by Colab Mode (controlled by the **Colab shortcuts** switch on the options page):

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Run the current cell | `Ctrl+Enter` | `⌘+Enter` |
| Run the current cell and select the next one | `Shift+Enter` | `⇧+Enter` |
| Run the current cell and insert a new one below | `Alt+Enter` | `⌥+Enter` |
| Run all cells | `Ctrl+F9` | `⌘+F9` |
| Save the notebook | `Ctrl+S` | `⌘+S` |
| Open the command palette | `Ctrl+Shift+P` | `⌘+Shift+P` |
| Close menus, dialogs and the palette | `Escape` | `Escape` |

Run shortcuts fire while editing a code cell. The save, run-all and command-palette shortcuts also work when focus is on the header or cell list, and the **command palette** stays available even when **Colab shortcuts** is switched off. In the UI the shortcuts are shown with compact symbols on macOS (for example `⌘↩` for `⌘+Enter`).

In **command mode** (a cell is selected but not being edited), Colab Mode also handles:

| Key | Action |
| --- | --- |
| `L` | Toggle line numbers |
| `H` or `?` | Open the keyboard shortcut reference |
| `↑` / `↓` | Move between cells (JupyterLab default) |
| `Enter` | Enter edit mode (JupyterLab default) |
| `Escape` | Return to command mode (JupyterLab default) |
| `/` | Open JupyterLab's own command palette (JupyterLab default) |

JupyterLab's built-in command-mode and editing shortcuts keep working as usual while Colab Mode is active, for example: `A`/`B` insert a cell above/below, `D D` deletes a cell, `M`/`Y` switch between Markdown and code, `C`/`X`/`V` copy/cut/paste a cell, `Z`/`Shift+Z` undo/redo, `O` toggle output, `I I` interrupt the kernel, `0 0` restart the kernel, and arrow keys navigate cells.

---

## Settings

All settings live in `chrome.storage.sync` under these keys and are validated/sanitized on every read and write (`src/shared/utils.js`):

| Key | Default | Where | Description |
| --- | --- | --- | --- |
| `enabled` | `true` | Popup, Options | Master switch for Colab Mode. Off restores Kaggle untouched. |
| `theme` | `system` | Popup, Options, View menu | `system`, `light` or `dark`. |
| `colabShortcuts` | `true` | Popup, Options | Enables the Colab run/save shortcuts and command-mode keys `L`/`H`. |
| `commandPalette` | `true` | Popup, Options | Enables the command palette and its shortcut. |
| `showRunButtons` | `true` | Popup, Options, View menu | Play/stop button beside each cell. |
| `showCellToolbar` | `true` | Popup, Options, View menu | Floating toolbar on the selected cell. |
| `showAddBar` | `true` | Popup, Options, View menu | `+ Code` / `+ Text` bar at the end of the notebook. |
| `tocOpen` | `false` | Popup, Options, View menu, header button | Show the table-of-contents sidebar. |
| `lineNumbers` | `false` | Popup, Options, View menu, `L` | Line numbers in code cells. |
| `compact` | `false` | Popup, Options, View menu | Tighter cell spacing. |
| `fontSize` | `14` | Popup, Options | Notebook font size in px, clamped to 11–18. |
| `customCss` | `''` | Options | Extra CSS for the notebook iframe only, max 6,000 characters. |

The background service worker seeds any missing defaults on install, update and browser startup.

---

## How it works

```
kaggle.com notebook page (tab)
│
├── outer content script  (ISOLATED world)        src/outer/outer.js + outer.css
│     · detects editor routes  (/code/…, /notebooks/…)
│     · renders the Colab-style header, menus, palette, modals, toasts and Files drawer
│     · tags Kaggle's CSS grid and rewrites it so the notebook fills the viewport
│     · auto-connects the session and queues runtime actions
│     · relays RPC to the iframe over  postMessage  channel "colab-mode:frame"
│
└── <iframe>  *.jupyter-proxy.kaggle.net  (the notebook)
      ├── jupyter content script (ISOLATED world)  src/jupyter/jupyter.js + jupyter.css
      │     · applies theme, font size, compact mode and custom CSS
      │     · restyles JupyterLab into a Colab-style cell list
      │     · injects gutters, section-collapse chevrons, cell toolbars, add-cell bar, TOC, form views and toasts
      │     · owns keyboard shortcuts and UI actions
      │     · relays RPC over  postMessage  channel "colab-mode:bridge"
      │
      └── bridge script (MAIN world)               src/page/jupyter-bridge.js
            · self-contained; talks to `window.jupyterapp`
            · drives JupyterLab commands / notebook model / kernel
            · serves /kaggle/working file RPCs and download / google.colab shims
```

### Messaging
- **Bridge protocol** (`colab-mode:bridge`, JupyterLab iframe only): the isolated content script sends `{ action, payload }` requests to the MAIN-world bridge, which executes them against JupyterLab's `jupyterapp` (notebook commands, cell model edits, kernel actions, `/kaggle/working` file listing/downloads, `export-json`, line numbers) and posts structured results back. Actions include `ping`, `get-state`, `get-cell-source`, `set-cell-source`, `list-files`, `download-file`, `focus-cell`, `run-cell`, `run-cell-advance`, `run-cell-insert`, `run-all` (+ above/below), `interrupt`, `restart`, `restart-run-all`, `shutdown`, cell edit/move/type/delete, clipboard-backed copy/cut/paste, output clearing/toggling, `undo`/`redo`, `select-all`, `save`, `export-json` and `set-line-numbers`.
- **Frame protocol** (`colab-mode:frame`, outer page ↔ iframe): the outer page can request `ping`, `get-info` and `rpc`; the iframe posts `hello`, `state`, `error`, `open-palette`, `open-shortcuts` and `command-request`. On `command-request` the outer page decides whether to start the session and queue the action, then answers with a `command-decision` event; the iframe falls back to a direct bridge call if the outer page rejects or does not answer within 350 ms.
- **Layout tagging**: the outer script scores ancestor grids by their computed `grid-template-areas`, tags the best grid (`data-colab-shell="grid"`), its editor slot, optional banner and iframe wrapper chain, hides non-editor siblings while preserving portals/dialogs, and adds `html[data-colab-layout="on"]` for the CSS rewrite. A validity check re-runs on the 500 ms heartbeat and re-tags if React re-renders the tree.

### Extension pages
- **Popup** (`popup/`): master switch, active-tab hint (uses `activeTab`, no `tabs` permission), theme, font size and quick toggles.
- **Options page** (`options/`): full settings, custom CSS, keyboard reference and reset.
- **Background service worker** (`src/background.js`): seeds default settings and answers `ping` / `open-options` messages.

### Project structure

```
manifest.json                 Manifest V3 definition
LICENSE                       GNU General Public License v3.0 (GPL-3.0-or-later)
.github/
  workflows/ci.yml            CI: validation, unit tests and package build
docs/
  screenshots/                README screenshots (mock notebook data)
src/
  background.js               Service worker (defaults, ping, open options)
  shared/
    constants.js              Namespace, settings, channels, actions, shortcuts
    utils.js                  DOM/chrome helpers + pure logic (settings, shortcuts, TOC, exports)
    tokens.css                Shared design tokens (light/dark themes)
    ui.css                    Shared UI primitives (switches, buttons, cards, fields)
  page/
    jupyter-bridge.js         MAIN-world JupyterLab RPC bridge
  jupyter/
    jupyter.js                Iframe content script (Colabify JupyterLab, shortcuts, UI)
    jupyter.css               Iframe styles
  outer/
    outer.js                  Kaggle page content script (header, menus, layout, runtime)
    outer.css                 Kaggle page / header / overlay styles
popup/
  popup.html, popup.css, popup.js
options/
  options.html, options.css, options.js
icons/
  icon16.png, icon32.png, icon48.png, icon128.png
tools/
  make_icons.py               Regenerates the PNG icons (pure Python, no dependencies)
  validate.py                 Static validation (manifest, license, JS, CSS, HTML, icons)
  package.py                  Builds dist/colab-mode-for-kaggle-<version>.zip
tests/
  run.js                      Unit tests for the shared pure helpers (23 tests)
```

---

## Privacy & permissions

- **No third-party requests, no analytics, no telemetry, no remote code.** Nothing in the extension sends notebook content, code, kernel output or settings to an external server; the only network traffic is the Kaggle notebook page and its JupyterLab iframe doing what they normally do (including same-origin `/api/contents` requests when the Files drawer falls back to JupyterLab's contents API).
- **No code evaluation**: runtime scripts never use `eval` or `new Function`.
- **Data stays in the browser**: settings live in `chrome.storage.sync` (synced by the browser profile if the user has Chrome sync enabled). Notebook content is only read transiently to build the table of contents, render `#@title`/`#@param` form cells, list and download `/kaggle/working` files when you open the Files drawer, and export `.ipynb` / `.py` files when you ask for a download.

| Permission | Why it is needed |
| --- | --- |
| `storage` | Save and sync Colab Mode settings. |
| `activeTab` | Show whether the current tab is a Kaggle Notebook in the popup. |
| `clipboardWrite` | Clipboard helper for Colab-style copy actions when a page gesture allows it. |
| `https://www.kaggle.com/*`, `https://kaggle.com/*` | Inject the outer content script/styles on Kaggle pages. |
| `https://*.jupyter-proxy.kaggle.net/*` | Inject the iframe content script and MAIN-world bridge into Kaggle's notebook iframe. |

All DOM changes are scoped behind attributes set by the extension (`html[data-colab-mode]`, `html[data-colab-layout]`, `#colab-mode-root`, etc.) so disabling Colab Mode restores the original Kaggle page.

---

## Development

Requirements: Python 3.9+ (standard library only) for validation, packaging and icon generation. For JavaScript syntax checks and tests, either [QuickJS](https://bellard.org/quickjs/) (`qjs`) or Node.js is needed. `tools/validate.py` looks for QuickJS in the `QJS` environment variable or on `PATH`, and otherwise falls back to `node`.

```bash
# Static validation: manifest, referenced files, PNG icons, JS syntax, CSS balance, HTML refs/CSP
python3 tools/validate.py

# Unit tests (pure helpers: settings, shortcuts, fuzzy search, kernel phases, TOC, exports)
qjs --std tests/run.js          # or: node tests/run.js

# Regenerate icons (optional)
python3 tools/make_icons.py

# Build the unpacked-ready zip (manifest.json, LICENSE, icons/, src/, popup/, options/)
python3 tools/package.py
```

The packaged archive is written to `dist/colab-mode-for-kaggle-1.0.0.zip` and includes `LICENSE` alongside the runtime files; it excludes `tools/`, `tests/`, `docs/`, `README.md` and `dist/` itself. `dist/` is git-ignored: attach the built zip to a GitHub Release instead of committing it.

GitHub Actions (`.github/workflows/ci.yml`) runs the static validation, the unit tests and the package build on pushes to `main` and on pull requests, and uploads the packed zip as a build artifact.

### Notes on the implementation
- `src/shared/constants.js` and `src/shared/utils.js` are classic scripts that attach to `globalThis.ColabMode`; the same files are loaded by content scripts, the popup, the options page and the service worker.
- Runtime code follows the Manifest V3 CSP: no inline scripts, no inline event handlers, no remotely hosted code, and the MAIN-world bridge is a static file declared in `manifest.json`.
- The outer layout rewrite relies on Kaggle's editor grid exposing `grid-template-areas`; if Kaggle changes its DOM, the script falls back to framing the notebook iframe as the card (`data-colab-fallback="1"`) instead of rewriting the grid, and the extension can always be switched off to restore the native UI.
- **Known differences from Colab:** `#@title`/`#@param` form views cover the common `string`, `number`, `integer`, `boolean`, `slider`, `raw` and `[...]` list parameter types; less common Colab form features outside those types are not emulated. The Files drawer lists `/kaggle/working` only, while Kaggle's own controls remain available for other file roots. Files drawer and `google.colab.files.download` transfers are limited to 200 MB per file (use Kaggle's native download controls for larger outputs); the extension provides the browser-side `window.download` / `google.colab.kernel` compatibility layer, while Python's `google.colab` package itself comes from the notebook's kernel environment. Colab's syntax-highlighting palette is not injected; code colouring follows Kaggle's own editor theme. Heading weights, sizes, spacing, card layout, gutters, section-collapse chevrons (with click to collapse/expand child cells and Shift-click for sibling sections), form views and outputs match the Colab reference.
- The Jupyter bridge looks for `window.jupyterapp` / Notebook 7 & JupyterLab 4 panels; if Kaggle changes its JupyterLab internals, bridge calls return structured errors that the UI surfaces as toasts, and the outer script falls back to native Kaggle controls where possible.

---

## Troubleshooting

- **Header doesn't appear**: make sure the URL is a notebook editor (`https://www.kaggle.com/code/<user>/<notebook>` or `/notebooks/...`), Colab Mode is enabled in the popup, and the tab was reloaded after installing/updating the extension.
- **Pill stays on "Connect"**: click it; if the session still doesn't start, use Kaggle's native session controls (Colab Mode falls back to them) and check that third-party cookies/iframes aren't blocked for `kaggle.com`.
- **A command is greyed out**: it depends on the notebook being loaded (`Restart session`, `Save`), the session being connected (`Interrupt execution`, `Stop session`), or the notebook having cells (`Run all`, run above/below).
- **A download says the file is too large**: Files drawer and `google.colab.files.download` downloads are capped at 200 MB per file to avoid exhausting browser memory; use Kaggle's native file browser for larger outputs.
- **Files shows a virtual notebook root error**: the kernel helper did not run (usually the session is still starting or disconnected). Connect the runtime and press **Try again** / refresh; the fallback contents and HTTP requests intentionally reject Kaggle's virtual `__notebook_source__.ipynb` root listing instead of showing it as `/kaggle/working`.
- **Something looks off after a Kaggle update**: toggle Colab Mode off in the popup to restore Kaggle's native UI, and check the browser console for `Colab Mode` messages.

---

## Disclaimer

This is a community compatibility layer and is not affiliated with, endorsed by, or sponsored by Google LLC or Kaggle, Inc. "Google Colab" and "Kaggle" are trademarks of their respective owners. Use at your own discretion; your notebooks continue to run on Kaggle's infrastructure under Kaggle's terms of service.

---

## License

Colab Mode for Kaggle is free software: you can redistribute it and/or modify it under the terms of the **GNU General Public License** as published by the Free Software Foundation, **either version 3 of the License, or (at your option) any later version**.

This program is distributed in the hope that it will be useful, but **WITHOUT ANY WARRANTY**; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the [GNU General Public License](LICENSE) for the full terms, or <https://www.gnu.org/licenses/gpl-3.0.html>.

SPDX identifier: `GPL-3.0-or-later`. Copyright (C) 2026 Colab Mode for Kaggle contributors.

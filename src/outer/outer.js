/*
 * Colab Mode for Kaggle — outer page content script.
 *
 * Runs in the isolated world on kaggle.com. When the page is a notebook
 * editor (and Colab Mode is enabled) it:
 *   - renders a Colab-style header bar (logo, editable title, menus, runtime
 *     pill, memory meter, settings shortcuts),
 *   - hides Kaggle's own editor chrome by tagging its CSS-grid areas and
 *     rewriting the grid so the notebook iframe fills the viewport,
 *   - talks to the JupyterLab iframe content script over the frame protocol
 *     (src/jupyter/jupyter.js) and exposes runtime controls, palette, etc.
 *
 * Every DOM/visual change is gated behind html[data-colab-mode="outer"] and
 * reverted on teardown, so disabling the extension restores Kaggle untouched.
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (root) {
  'use strict';

  if (!root || root.__colabModeOuterLoaded) return;
  root.__colabModeOuterLoaded = true;

  const CM = root.ColabMode || {};
  const C = CM.constants;
  const U = CM.util;
  if (!C || !U) return;

  const IS_MAC = U.isMacPlatform();
  const HTML = document.documentElement;
  const NATIVE = C.NATIVE_TITLES;
  const RUNTIME_ACTIONS = C.RUNTIME_ACTIONS;
  const TIMING = C.TIMING;
  const PHASES = C.PHASES;
  const MENU_IDS = ['file', 'edit', 'view', 'insert', 'runtime', 'tools', 'help'];
  const MENU_LABELS = { file: 'File', edit: 'Edit', view: 'View', insert: 'Insert', runtime: 'Runtime', tools: 'Tools', help: 'Help' };
  const MENU_DEFAULT_ICON = { file: 'code', edit: 'copy', view: 'settings', insert: 'add', runtime: 'play', tools: 'search', help: 'info' };
  const KNOWN_AREAS = { header: true, toolbar: true, banner: true, editor: true, console: true, 'info-bar': true, sidebar: true };
  const UNSUPPORTED_RUN_ALL_TITLE = 'This language cannot run on Kaggle';
  const TITLE_MIN_LENGTH = 5;
  const MAX_QUEUE_WAIT_MS = 120000;
  const FOCUSABLE_SELECTOR = 'button:not([disabled]):not([hidden]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const FILES_ROOT = '/kaggle/working';
  const FILES_LIST_TIMEOUT_MS = 65000;
  const FILES_DOWNLOAD_TIMEOUT_MS = 130000;
  const FILES_MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;

  const LOGO_SVG =
    '<svg viewBox="0 0 24 24" width="40" height="40" aria-hidden="true" focusable="false">' +
    '<g>' +
    '<path d="M4.54,9.46,2.19,7.1a6.93,6.93,0,0,0,0,9.79l2.36-2.36A3.59,3.59,0,0,1,4.54,9.46Z" style="fill:var(--colab-logo-dark,#e8710a)"></path>' +
    '<path d="M2.19,7.1,4.54,9.46a3.59,3.59,0,0,1,5.08,0l1.71-2.93h0l-.1-.08h0A6.93,6.93,0,0,0,2.19,7.1Z" style="fill:var(--colab-logo-light,#f9ab00)"></path>' +
    '<path d="M11.34,17.46h0L9.62,14.54a3.59,3.59,0,0,1-5.08,0L2.19,16.9a6.93,6.93,0,0,0,9,.65l.11-.09" style="fill:var(--colab-logo-light,#f9ab00)"></path>' +
    '<path d="M12,7.1a6.93,6.93,0,0,0,0,9.79l2.36-2.36a3.59,3.59,0,1,1,5.08-5.08L21.81,7.1A6.93,6.93,0,0,0,12,7.1Z" style="fill:var(--colab-logo-light,#f9ab00)"></path>' +
    '<path d="M21.81,7.1,19.46,9.46a3.59,3.59,0,0,1-5.08,5.08L12,16.9A6.93,6.93,0,0,0,21.81,7.1Z" style="fill:var(--colab-logo-dark,#e8710a)"></path>' +
    '</g></svg>';

  const AVATAR_SVG =
    '<svg viewBox="0 0 8 8" width="32" height="32" aria-hidden="true" focusable="false" shape-rendering="crispEdges">' +
    '<rect width="8" height="8" fill="#7a4a22"/>' +
    '<rect x="1" y="0" width="6" height="1" fill="#3b2414"/>' +
    '<rect x="0" y="1" width="8" height="2" fill="#3b2414"/>' +
    '<rect x="2" y="2" width="4" height="3" fill="#c98a55"/>' +
    '<rect x="2" y="2" width="1" height="1" fill="#f1c27d"/>' +
    '<rect x="5" y="2" width="1" height="1" fill="#f1c27d"/>' +
    '<rect x="3" y="3" width="1" height="1" fill="#2b1a0e"/>' +
    '<rect x="4" y="3" width="1" height="1" fill="#2b1a0e"/>' +
    '<rect x="3" y="4" width="2" height="1" fill="#6b3f1d"/>' +
    '<rect x="1" y="5" width="6" height="1" fill="#b5651d"/>' +
    '<rect x="0" y="6" width="8" height="2" fill="#8a4b16"/>' +
    '<rect x="1" y="6" width="2" height="1" fill="#e09a4b"/>' +
    '<rect x="5" y="7" width="2" height="1" fill="#d48536"/>' +
    '</svg>';

  /* ------------------------------------------------------------------ *
   * State
   * ------------------------------------------------------------------ */

  const state = {
    settings: U.sanitizeSettings({}),
    active: false,
    layoutReady: false,
    gridEl: null,
    frame: null,
    frameReady: false,
    frameInfo: null,
    iframeState: defaultFrameState(),
    optimisticUntil: 0,
    pending: null,
    flushing: false,
    openMenu: null,
    modal: null,
    palette: null,
    memory: null,
    files: defaultFilesState()
  };

  let ui = null;
  let heartTimer = null;
  let helloTimer = null;
  let helloAttempts = 0;
  let tickCount = 0;
  let lastPathname = null;
  let rpcSeq = 0;
  let filesDownloadSeq = 0;
  const rpcPending = new Map();
  let systemThemeUnwatch = null;
  let iframeLoadHandler = null;

  function defaultKernel() {
    return { status: '', connection: 'disconnected', phase: 'disconnected', name: '', displayName: '', language: '', hasKernel: false };
  }

  function defaultFrameState() {
    return { bridgeReady: false, kernel: defaultKernel(), cellCount: 0, activeIndex: -1, lineNumbers: false };
  }

  function defaultFilesState() {
    return { open: false, loading: false, error: '', path: FILES_ROOT, entries: [], requestSeq: 0, downloadingPath: '' };
  }

  function normalizeKernel(raw) {
    const k = raw && typeof raw === 'object' ? raw : {};
    const kernel = {
      status: typeof k.status === 'string' ? k.status : '',
      connection: typeof k.connection === 'string' ? k.connection : 'disconnected',
      phase: typeof k.phase === 'string' && k.phase ? k.phase : '',
      name: typeof k.name === 'string' ? k.name : '',
      displayName: typeof k.displayName === 'string' ? k.displayName : '',
      language: typeof k.language === 'string' ? k.language : '',
      hasKernel: !!k.hasKernel
    };
    if (!kernel.phase) kernel.phase = U.kernelStatusToPhase(kernel.status, kernel.connection);
    return kernel;
  }

  /* ------------------------------------------------------------------ *
   * Small predicates & error messages
   * ------------------------------------------------------------------ */

  function isActive() {
    return !!state.active;
  }

  function hasKernel() {
    const k = state.iframeState.kernel;
    return !!(k && k.hasKernel);
  }

  function bridgeReady() {
    return !!(state.frame && state.iframeState.bridgeReady);
  }

  function hasCells() {
    return bridgeReady() && state.iframeState.cellCount > 0;
  }

  function basePhase() {
    const k = state.iframeState.kernel;
    if (!k || !k.hasKernel) return PHASES.DISCONNECTED;
    const p = k.phase || U.kernelStatusToPhase(k.status, k.connection);
    return p || PHASES.DISCONNECTED;
  }

  function currentPhase() {
    const base = basePhase();
    if (state.optimisticUntil) {
      if (Date.now() < state.optimisticUntil) {
        if (base === PHASES.DISCONNECTED || base === PHASES.CONNECTING) return PHASES.CONNECTING;
        state.optimisticUntil = 0;
        return base;
      }
      state.optimisticUntil = 0;
    }
    return base;
  }

  function statusWord(phase) {
    switch (phase) {
      case PHASES.DISCONNECTED: return 'Not connected';
      case PHASES.CONNECTING: return 'Starting…';
      case PHASES.IDLE: return 'Connected';
      case PHASES.BUSY: return 'Running…';
      case PHASES.RESTARTING: return 'Restarting…';
      case PHASES.STOPPING: return 'Stopping…';
      default: return U.kernelPhaseLabel(phase);
    }
  }

  function phaseAccent(phase) {
    switch (phase) {
      case PHASES.IDLE: return 'green';
      case PHASES.BUSY: return 'amber';
      case PHASES.CONNECTING:
      case PHASES.RESTARTING:
      case PHASES.STOPPING: return 'blue';
      default: return 'grey';
    }
  }

  function mapErrorMessage(raw) {
    const msg = String(raw == null ? '' : raw).trim();
    if (!msg) return 'Something went wrong.';
    if (msg === 'bridge-not-ready') return 'The notebook is still loading. Try again in a moment.';
    if (msg === 'frame-not-found') return 'The notebook editor is not available yet.';
    if (msg === 'frame-timeout' || msg === 'timeout') return 'The notebook didn’t respond in time. Try again.';
    if (msg === 'Colab Mode is turned off.') return 'Colab Mode is turned off.';
    if (msg === 'No runtime is connected.') return 'No runtime is connected. Click Connect to start a session.';
    return msg;
  }

  function errorMessage(err) {
    return mapErrorMessage(err && err.message ? err.message : String(err == null ? '' : err));
  }

  function isEditorRoute() {
    const path = location.pathname || '';
    if (!C.OUTER_EDITOR_PATH.test(path)) return false;
    if (/^\/(code|notebooks)\/?$/.test(path)) return false;
    return true;
  }

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function titleFromLocation() {
    try {
      const parts = location.pathname.split('/').filter(Boolean);
      const last = parts.length ? decodeURIComponent(parts[parts.length - 1]) : '';
      if (last && last !== 'code' && last !== 'notebooks') return last.replace(/[-_]+/g, ' ');
    } catch (err) { /* ignore */ }
    return 'Notebook';
  }

  /* ------------------------------------------------------------------ *
   * Toasts
   * ------------------------------------------------------------------ */

  function showToast(message, kind, duration) {
    if (!state.active || !ui || !ui.toasts) return;
    const text = String(message == null ? '' : message).trim();
    if (!text) return;
    const type = kind === 'success' || kind === 'error' ? kind : 'info';
    const layer = ui.toasts;
    while (layer.children.length >= 4) layer.removeChild(layer.firstElementChild);
    const closeBtn = U.el('button', { type: 'button', className: 'colab-toast-close', 'aria-label': 'Dismiss notification', title: 'Dismiss' }, [U.icon('close', 15)]);
    const toastEl = U.el('div', { className: 'colab-toast colab-toast-' + type, role: type === 'error' ? 'alert' : 'status' }, [
      U.el('span', { className: 'colab-toast-text', text: text }),
      closeBtn
    ]);
    let timer = null;
    const dismiss = function () {
      if (!toastEl.isConnected) return;
      if (timer) { clearTimeout(timer); timer = null; }
      toastEl.classList.add('colab-toast-out');
      setTimeout(function () { if (toastEl.parentNode) toastEl.parentNode.removeChild(toastEl); }, 190);
    };
    closeBtn.addEventListener('click', dismiss);
    layer.appendChild(toastEl);
    const ms = typeof duration === 'number' ? duration : (type === 'error' ? 5000 : 3600);
    timer = setTimeout(dismiss, ms);
  }

  /* ------------------------------------------------------------------ *
   * Command definitions
   * ------------------------------------------------------------------ */

  function toggleSetting(key) {
    const patch = {};
    patch[key] = !state.settings[key];
    setSetting(key, patch[key]);
  }

  function setSetting(key, value) {
    const patch = {};
    patch[key] = value;
    const next = U.sanitizeSettings(Object.assign({}, state.settings, patch));
    applySettings(next);
    const clean = U.pickSettingKeys(patch);
    if (typeof clean[key] === 'number') clean[key] = next[key];
    U.saveSettings(clean, function (ok) {
      if (!ok) showToast('The setting could not be saved.', 'error');
    });
  }

  function confirmRestart() {
    openConfirm({
      title: 'Restart session?',
      message: hasKernel()
        ? 'Restarting interrupts running cells and clears all variables. Outputs already in the notebook are kept.'
        : 'A new runtime will be started and then restarted.',
      confirmLabel: 'Restart session',
      onConfirm: function () { return performAction('restart', {}); }
    });
  }

  function confirmRestartRunAll() {
    openConfirm({
      title: 'Restart and run all?',
      message: 'The runtime restarts from a clean state and every cell in the notebook runs again. Outputs are replaced as cells run.',
      confirmLabel: 'Restart and run all',
      onConfirm: function () { return performAction('restart-run-all', {}); }
    });
  }

  function confirmShutdown() {
    openConfirm({
      title: 'Stop session?',
      message: 'Running cells are interrupted and in-memory variables, installed packages and temporary files are lost.',
      confirmLabel: 'Stop session',
      danger: true,
      onConfirm: function () {
        return executeRpc('shutdown', {}).then(function (res) {
          if (res.ok) showToast('Stopping the session…', 'info', 2400);
          return res;
        });
      }
    });
  }

  function rpcCommand(action, payload) {
    return function () { return executeRpc(action, payload || {}); };
  }

  const COMMANDS = [
    /* File */
    { id: 'save', menu: 'file', label: 'Save notebook', keywords: 'save write persist checkpoint', shortcut: 'Mod+S', icon: 'download', enabled: bridgeReady, run: rpcCommand('save') },
    { id: 'download-ipynb', menu: 'file', label: 'Download .ipynb', keywords: 'download export save notebook file ipynb json', separatorBefore: true, icon: 'download', enabled: bridgeReady, run: function () { return downloadNotebook('ipynb'); } },
    { id: 'download-py', menu: 'file', label: 'Download .py', keywords: 'download export python script file py', icon: 'download', enabled: bridgeReady, run: function () { return downloadNotebook('py'); } },
    { id: 'open-settings-file', menu: 'file', label: 'Colab Mode settings…', keywords: 'settings options preferences configure', separatorBefore: true, icon: 'settings', run: function () { openSettingsPage(); } },

    /* Edit */
    { id: 'undo', menu: 'edit', label: 'Undo cell action', keywords: 'undo revert', shortcut: 'Z', enabled: bridgeReady, run: rpcCommand('undo') },
    { id: 'redo', menu: 'edit', label: 'Redo cell action', keywords: 'redo repeat', shortcut: 'Shift+Z', enabled: bridgeReady, run: rpcCommand('redo') },
    { id: 'cut-cell', menu: 'edit', label: 'Cut cell', keywords: 'cut move clipboard', shortcut: 'Mod+X', separatorBefore: true, enabled: bridgeReady, run: rpcCommand('cut-cell') },
    { id: 'copy-cell', menu: 'edit', label: 'Copy cell', keywords: 'copy clone clipboard', shortcut: 'Mod+C', enabled: bridgeReady, run: rpcCommand('copy-cell') },
    { id: 'paste-cell-above', menu: 'edit', label: 'Paste cell above', keywords: 'paste insert clipboard', enabled: bridgeReady, run: rpcCommand('paste-cell-above') },
    { id: 'paste-cell-below', menu: 'edit', label: 'Paste cell below', keywords: 'paste insert clipboard', shortcut: 'Mod+V', enabled: bridgeReady, run: rpcCommand('paste-cell-below') },
    { id: 'duplicate-cell', menu: 'edit', label: 'Duplicate cell', keywords: 'duplicate clone copy', enabled: bridgeReady, run: rpcCommand('duplicate-cell') },
    { id: 'delete-cell', menu: 'edit', label: 'Delete cell', keywords: 'delete remove', shortcut: 'D, D', enabled: bridgeReady, run: rpcCommand('delete-cell') },
    { id: 'select-all-cells', menu: 'edit', label: 'Select all cells', keywords: 'select all', shortcut: 'Mod+A', separatorBefore: true, enabled: bridgeReady, run: rpcCommand('select-all') },
    { id: 'clear-cell-output', menu: 'edit', label: 'Clear cell output', keywords: 'clear output', separatorBefore: true, enabled: bridgeReady, run: rpcCommand('clear-cell-output') },
    { id: 'clear-all-outputs', menu: 'edit', label: 'Clear all outputs', keywords: 'clear output all', enabled: bridgeReady, run: rpcCommand('clear-all-outputs') },

    /* View */
    { id: 'toggle-toc', menu: 'view', label: function () { return state.settings.tocOpen ? 'Hide table of contents' : 'Show table of contents'; }, keywords: 'toc table contents outline sidebar navigation panel', icon: 'toc', checked: function () { return !!state.settings.tocOpen; }, run: function () { toggleSetting('tocOpen'); } },
    { id: 'toggle-line-numbers', menu: 'view', label: function () { return state.settings.lineNumbers ? 'Hide line numbers' : 'Show line numbers'; }, keywords: 'line numbers gutter code', shortcut: 'L', checked: function () { return !!state.settings.lineNumbers; }, run: function () { toggleSetting('lineNumbers'); } },
    { id: 'toggle-compact', menu: 'view', label: 'Compact cells', keywords: 'compact dense spacing tight', checked: function () { return !!state.settings.compact; }, run: function () { toggleSetting('compact'); } },
    { id: 'theme-light', menu: 'view', label: 'Light theme', keywords: 'theme appearance light mode settings', separatorBefore: true, checked: function () { return state.settings.theme === 'light'; }, run: function () { setSetting('theme', 'light'); } },
    { id: 'theme-dark', menu: 'view', label: 'Dark theme', keywords: 'theme appearance dark mode settings', checked: function () { return state.settings.theme === 'dark'; }, run: function () { setSetting('theme', 'dark'); } },
    { id: 'theme-system', menu: 'view', label: 'System theme', keywords: 'theme appearance system auto settings', checked: function () { return state.settings.theme === 'system'; }, run: function () { setSetting('theme', 'system'); } },
    { id: 'toggle-run-buttons', menu: 'view', label: 'Show run buttons', keywords: 'run button gutter play', separatorBefore: true, checked: function () { return !!state.settings.showRunButtons; }, run: function () { toggleSetting('showRunButtons'); } },
    { id: 'toggle-cell-toolbar', menu: 'view', label: 'Show cell toolbar', keywords: 'cell toolbar actions buttons', checked: function () { return !!state.settings.showCellToolbar; }, run: function () { toggleSetting('showCellToolbar'); } },
    { id: 'toggle-add-bar', menu: 'view', label: 'Show add-cell bar', keywords: 'add cell bar bottom buttons', checked: function () { return !!state.settings.showAddBar; }, run: function () { toggleSetting('showAddBar'); } },
    { id: 'toggle-fullscreen', menu: 'view', label: function () { return isFullscreen() ? 'Exit full screen' : 'Enter full screen'; }, keywords: 'fullscreen full screen presentation view', icon: 'fullscreen', separatorBefore: true, run: function () { toggleFullscreen(); } },

    /* Insert */
    { id: 'insert-code', menu: 'insert', label: 'Code cell', keywords: 'insert add new code cell below', icon: 'code', enabled: bridgeReady, run: function () { return addCell('code', 'below'); } },
    { id: 'insert-text', menu: 'insert', label: 'Text cell', keywords: 'insert add new markdown text cell below', icon: 'text', enabled: bridgeReady, run: function () { return addCell('markdown', 'below'); } },
    { id: 'insert-code-above', menu: 'insert', label: 'Code cell above', keywords: 'insert add new code cell above', separatorBefore: true, enabled: bridgeReady, run: function () { return addCell('code', 'above'); } },
    { id: 'insert-text-above', menu: 'insert', label: 'Text cell above', keywords: 'insert add new markdown text cell above', enabled: bridgeReady, run: function () { return addCell('markdown', 'above'); } },

    /* Runtime */
    { id: 'run-all', menu: 'runtime', label: 'Run all', keywords: 'run all cells execute notebook', shortcut: 'Mod+F9', icon: 'play', enabled: hasCells, run: function () { return performAction('run-all', {}); } },
    { id: 'run-above', menu: 'runtime', label: 'Run cells above', keywords: 'run before above previous cells', enabled: hasCells, run: function () { return performAction('run-all-above', {}); } },
    { id: 'run-below', menu: 'runtime', label: 'Run cells below', keywords: 'run after below next cells', enabled: hasCells, run: function () { return performAction('run-all-below', {}); } },
    { id: 'interrupt', menu: 'runtime', label: 'Interrupt execution', keywords: 'interrupt stop cancel execution kernel', icon: 'stop', separatorBefore: true, enabled: function () { return bridgeReady() && hasKernel(); }, run: rpcCommand('interrupt') },
    { id: 'restart', menu: 'runtime', label: 'Restart session', keywords: 'restart reset kernel runtime session', icon: 'restart', enabled: bridgeReady, run: confirmRestart },
    { id: 'restart-run-all', menu: 'runtime', label: 'Restart session and run all', keywords: 'restart reset rerun run all cells runtime', enabled: hasCells, run: confirmRestartRunAll },
    { id: 'shutdown', menu: 'runtime', label: 'Stop session', keywords: 'stop shutdown disconnect delete runtime session', icon: 'power', danger: true, separatorBefore: true, enabled: function () { return bridgeReady() && hasKernel(); }, run: confirmShutdown },

    /* Tools */
    { id: 'command-palette', menu: 'tools', label: 'Command palette', keywords: 'command palette search actions find run', shortcut: 'Mod+Shift+P', icon: 'search', run: function () { openPalette(); } },
    { id: 'shortcuts', menu: 'tools', label: 'Keyboard shortcuts', keywords: 'keyboard shortcuts keys hotkeys help reference', icon: 'keyboard', run: function () { openShortcuts(); } },
    { id: 'open-settings-tools', menu: 'tools', label: 'Colab Mode settings…', keywords: 'settings options preferences configure', separatorBefore: true, icon: 'settings', palette: false, run: function () { openSettingsPage(); } },

    /* Help */
    { id: 'help-shortcuts', menu: 'help', label: 'Keyboard shortcuts', keywords: 'keyboard shortcuts keys help', icon: 'keyboard', palette: false, run: function () { openShortcuts(); } },
    { id: 'about', menu: 'help', label: 'About Colab Mode', keywords: 'about version info help credits', icon: 'info', run: function () { openAbout(); } },
    { id: 'help-settings', menu: 'help', label: 'Colab Mode settings…', keywords: 'settings options preferences', separatorBefore: true, icon: 'settings', palette: false, run: function () { openSettingsPage(); } }
  ];

  function shortcutSpec(cmd) {
    if (!cmd || !cmd.shortcut) return '';
    const spec = typeof cmd.shortcut === 'function' ? cmd.shortcut() : cmd.shortcut;
    return typeof spec === 'string' ? spec : '';
  }

  function resolveCommand(cmd) {
    const label = typeof cmd.label === 'function' ? cmd.label() : cmd.label;
    const shortcut = shortcutSpec(cmd);
    const menuLabel = MENU_LABELS[cmd.menu] || '';
    const keywords = cmd.keywords || '';
    const shortcutText = shortcut ? U.formatShortcutList(shortcut, IS_MAC) : '';
    return {
      cmd: cmd,
      id: cmd.id,
      label: String(label || cmd.id),
      menu: cmd.menu,
      menuLabel: menuLabel,
      keywords: keywords,
      shortcut: shortcut,
      shortcutText: shortcutText,
      icon: cmd.icon || '',
      searchText: [label, keywords, menuLabel, shortcutText].join(' ')
    };
  }

  function commandEnabled(cmd) {
    try {
      return typeof cmd.enabled === 'function' ? !!cmd.enabled() : true;
    } catch (err) {
      return true;
    }
  }

  function commandVisible(cmd) {
    try {
      return typeof cmd.visible === 'function' ? !!cmd.visible() : true;
    } catch (err) {
      return true;
    }
  }

  function runCommand(cmd) {
    if (!cmd || typeof cmd.run !== 'function') return;
    try {
      const result = cmd.run();
      if (result && typeof result.catch === 'function') {
        result.catch(function (err) { showToast(errorMessage(err), 'error'); });
      }
    } catch (err) {
      showToast(errorMessage(err), 'error');
    }
  }

  /* ------------------------------------------------------------------ *
   * UI construction
   * ------------------------------------------------------------------ */

  function ensureUi() {
    if (ui) return;
    const root = U.el('div', { id: 'colab-mode-root', 'data-colab-owned': '1' });

    /* Header */
    const logo = U.el('span', { className: 'colab-logo', 'aria-hidden': 'true', html: LOGO_SVG });
    const titleInput = U.el('input', {
      id: 'colab-title-input',
      className: 'colab-title-input',
      type: 'text',
      maxlength: '259',
      spellcheck: 'false',
      autocomplete: 'off',
      placeholder: 'Untitled notebook',
      'aria-label': 'Notebook title'
    });
    titleInput.addEventListener('keydown', onTitleKeydown);
    titleInput.addEventListener('blur', function () { commitTitle(); });
    const fileIcon = U.el('span', { className: 'colab-file-icon', 'aria-hidden': 'true' }, [U.icon('github', 18)]);
    const docInfo = U.el('div', { className: 'colab-document-info' }, [fileIcon, titleInput]);

    const menuButtons = {};
    const menubar = U.el('div', { className: 'colab-menubar', role: 'menubar', 'aria-label': 'Notebook menu' });
    MENU_IDS.forEach(function (id) {
      const btn = U.el('button', {
        type: 'button',
        className: 'colab-menu-btn',
        role: 'menuitem',
        'aria-haspopup': 'menu',
        'aria-expanded': 'false',
        'data-colab-menu': id,
        text: MENU_LABELS[id]
      });
      btn.addEventListener('click', function (event) {
        event.preventDefault();
        event.stopPropagation();
        toggleMenu(id, btn);
      });
      btn.addEventListener('mouseenter', function () {
        if (state.openMenu && state.openMenu.source === 'menubar' && state.openMenu.id !== id) openMenuFor(id, btn, { source: 'menubar', focusFirst: false });
      });
      btn.addEventListener('keydown', onMenuButtonKeydown);
      menuButtons[id] = btn;
      menubar.appendChild(btn);
    });
    const docToolbar = U.el('div', { className: 'colab-doc-toolbar' }, [docInfo, menubar]);

    function iconButton(action, iconName, label, extraClass, iconSize) {
      const btn = U.el('button', {
        type: 'button',
        className: 'colab-icon-btn' + (extraClass ? ' ' + extraClass : ''),
        'data-colab-outer-action': action,
        'aria-label': label,
        title: label
      }, [U.icon(iconName, iconSize || 20)]);
      return btn;
    }

    const settingsBtn = iconButton('open-settings', 'settings', 'Colab Mode settings', 'colab-settings-btn', 24);
    const shareBtn = U.el('button', {
      type: 'button',
      className: 'colab-share-btn',
      'data-colab-outer-action': 'share',
      'aria-label': 'Share notebook',
      title: 'Share notebook'
    }, [U.icon('link', 20), U.el('span', { className: 'colab-share-label', text: 'Share' })]);
    const avatarBtn = U.el('button', {
      type: 'button',
      className: 'colab-avatar',
      'data-colab-outer-action': 'avatar',
      'aria-label': 'Google Account',
      title: 'Google Account',
      html: AVATAR_SVG
    });

    const header = U.el('header', { className: 'colab-header', role: 'banner' }, [
      logo,
      docToolbar,
      U.el('div', { className: 'colab-header-right' }, [settingsBtn, shareBtn, avatarBtn])
    ]);

    /* Toolbar */
    function makeToolbarBtn(action, iconName, text, title, extraClass) {
      const children = [];
      if (iconName) children.push(U.icon(iconName, 18));
      children.push(U.el('span', { className: 'colab-toolbar-text', text: text }));
      return U.el('button', {
        type: 'button',
        className: 'colab-toolbar-btn' + (extraClass ? ' ' + extraClass : ''),
        'data-colab-outer-action': action,
        title: title || text,
        'aria-label': title || text
      }, children);
    }

    function makeSplit(menuId, mainAction, iconName, mainText, mainTitle, caretAction, caretTitle) {
      const mainBtn = makeToolbarBtn(mainAction, iconName, mainText, mainTitle);
      const caret = U.el('button', {
        type: 'button',
        className: 'colab-toolbar-caret',
        'data-colab-outer-action': caretAction,
        'data-colab-menu-anchor': menuId,
        'aria-haspopup': 'menu',
        'aria-expanded': 'false',
        'aria-label': caretTitle,
        title: caretTitle
      }, [U.icon('arrowDropDown', 20)]);
      caret.addEventListener('keydown', onMenuButtonKeydown);
      return U.el('span', { className: 'colab-split' }, [mainBtn, caret]);
    }

    const commandsBtn = makeToolbarBtn('open-palette', 'search', 'Commands', 'Commands (' + U.formatShortcut(C.SHORTCUTS.PALETTE, IS_MAC) + ')', 'colab-commands-btn');
    const codeSplit = makeSplit('insert', 'add-code', 'add', 'Code', 'Insert code cell below', 'open-insert-menu', 'Insert code cell options');
    const textBtn = makeToolbarBtn('add-text', 'add', 'Text', 'Insert text cell below');
    const runSplit = makeSplit('runtime', 'run-all', 'play', 'Run all', 'Run all cells (' + U.formatShortcut(C.SHORTCUTS.RUN_ALL, IS_MAC) + ')', 'open-runtime-menu', 'Runtime options');
    const copyDriveBtn = makeToolbarBtn('copy-drive', null, 'Copy to Drive', 'Copy to Drive (download .ipynb)');
    const toolbarSep = U.el('span', { className: 'colab-toolbar-sep', 'aria-hidden': 'true' });
    const toolbarSpacer = U.el('span', { className: 'colab-toolbar-spacer', 'aria-hidden': 'true' });

    const meterText = U.el('span', { className: 'colab-meter-text', text: 'RAM –' });
    const meterFill = U.el('span', { className: 'colab-meter-fill' });
    const meter = U.el('div', { className: 'colab-meter', hidden: true, title: 'Page memory usage' }, [
      U.icon('memory', 16),
      meterText,
      U.el('span', { className: 'colab-meter-bar', 'aria-hidden': 'true' }, [meterFill])
    ]);

    const pillLabel = U.el('span', { className: 'colab-runtime-label', text: 'Connect' });
    const pill = U.el('button', {
      type: 'button',
      id: 'colab-runtime-pill',
      className: 'colab-runtime-pill',
      'data-phase': PHASES.DISCONNECTED,
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      title: 'Connect to the Kaggle runtime'
    }, [
      U.el('span', { className: 'colab-runtime-indicator', 'aria-hidden': 'true' }),
      pillLabel,
      U.el('span', { className: 'colab-runtime-chevron', 'aria-hidden': 'true' }, [U.icon('arrowDropDown', 20)])
    ]);
    pill.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      onPillClick();
    });
    pill.addEventListener('keydown', onMenuButtonKeydown);

    const collapseBtn = iconButton('collapse-chrome', 'expandLess', 'Collapse header and sidebar', 'colab-collapse-btn', 20);

    const toolbar = U.el('div', {
      className: 'colab-toolbar',
      role: 'toolbar',
      'aria-label': 'Notebook toolbar'
    }, [
      commandsBtn,
      codeSplit,
      textBtn,
      toolbarSep,
      runSplit,
      copyDriveBtn,
      toolbarSpacer,
      meter,
      pill,
      collapseBtn
    ]);

    /* Left rail */
    function railButton(action, iconName, label, id) {
      const btn = U.el('button', {
        type: 'button',
        className: 'colab-rail-btn',
        'data-colab-outer-action': action,
        'aria-label': label,
        title: label
      }, [U.icon(iconName, 20)]);
      if (id) btn.id = id;
      return btn;
    }
    const tocBtn = railButton('toggle-toc', 'toc', 'Table of contents', 'colab-toc-toggle');
    tocBtn.setAttribute('aria-pressed', 'false');
    const filesBtn = railButton('files', 'folder', 'Files');
    filesBtn.setAttribute('aria-pressed', 'false');
    const rail = U.el('nav', { className: 'colab-rail', role: 'complementary', 'aria-label': 'Colab tools' }, [
      tocBtn,
      railButton('find', 'findInPage', 'Find and replace'),
      railButton('snippets', 'code', 'Code snippets'),
      railButton('data-inspector', 'eye', 'Data inspector'),
      railButton('secrets', 'key', 'Secrets'),
      filesBtn,
      railButton('data-explorer', 'table', 'Data explorer')
    ]);

    /* Status bar */
    function statusButton(action, iconName, label) {
      return U.el('button', {
        type: 'button',
        className: 'colab-status-btn',
        'data-colab-outer-action': action,
        title: label,
        'aria-label': label
      }, [U.icon(iconName, 18), U.el('span', { className: 'colab-status-text', text: label })]);
    }
    const variablesBtn = statusButton('variables', 'dataObject', 'Variables');
    const terminalBtn = statusButton('terminal', 'terminal', 'Terminal');
    const geminiBtn = U.el('button', {
      type: 'button',
      className: 'colab-gemini-btn',
      'data-colab-outer-action': 'gemini',
      title: 'Ask Gemini',
      'aria-label': 'Ask Gemini'
    }, [U.icon('autoAwesome', 16)]);
    const statusBar = U.el('div', {
      className: 'colab-statusbar colab-status-bar',
      role: 'region',
      'aria-label': 'Runtime status bar'
    }, [
      U.el('div', { className: 'colab-status-left' }, [variablesBtn, terminalBtn]),
      geminiBtn,
      U.el('div', { className: 'colab-status-right', 'aria-hidden': 'true' })
    ]);

    const restoreBtn = U.el('button', {
      type: 'button',
      className: 'colab-restore-chrome',
      'data-colab-outer-action': 'toggle-chrome',
      title: 'Show header and toolbar',
      'aria-label': 'Show header and toolbar'
    }, [U.icon('expandMore', 20)]);

    /* Files drawer */
    const filesRefreshBtn = U.el('button', {
      type: 'button',
      className: 'colab-files-icon-btn',
      'data-colab-outer-action': 'files-refresh',
      'aria-label': 'Refresh files',
      title: 'Refresh files'
    }, [U.icon('refresh', 18)]);
    const filesCloseBtn = U.el('button', {
      type: 'button',
      className: 'colab-files-icon-btn',
      'data-colab-outer-action': 'files-close',
      'aria-label': 'Close files',
      title: 'Close files'
    }, [U.icon('close', 18)]);
    const filesHeader = U.el('div', { className: 'colab-files-header' }, [
      U.el('div', { className: 'colab-files-heading' }, [
        U.el('span', { className: 'colab-files-title', text: 'Files' }),
        U.el('div', { className: 'colab-files-actions' }, [filesRefreshBtn, filesCloseBtn])
      ])
    ]);
    const filesUpBtn = U.el('button', {
      type: 'button',
      className: 'colab-files-up',
      'data-colab-outer-action': 'files-up',
      'aria-label': 'Up one folder',
      title: 'Up one folder'
    }, [U.icon('arrowBack', 18)]);
    const filesBreadcrumb = U.el('nav', { className: 'colab-files-breadcrumb', 'aria-label': 'Current folder' });
    const filesNav = U.el('div', { className: 'colab-files-nav' }, [filesUpBtn, filesBreadcrumb]);
    const filesBody = U.el('div', { className: 'colab-files-body', 'aria-live': 'polite' });
    const filesDrawer = U.el('aside', {
      className: 'colab-files-drawer',
      'aria-label': 'Working files',
      hidden: true
    }, [filesHeader, filesNav, filesBody]);

    /* Menus layer */
    const menuBackdrop = U.el('div', { className: 'colab-menu-backdrop' });
    menuBackdrop.addEventListener('click', function () { closeMenu(false); });
    menuBackdrop.addEventListener('contextmenu', function (event) { event.preventDefault(); });
    const menuPanel = U.el('div', { className: 'colab-menu', role: 'menu', hidden: true });
    menuPanel.addEventListener('click', onMenuPanelClick);
    menuPanel.addEventListener('keydown', onMenuPanelKeydown);
    const menuLayer = U.el('div', { id: 'colab-mode-menu-layer', className: 'colab-menu-layer', hidden: true }, [menuBackdrop, menuPanel]);

    /* Overlay + toasts */
    const overlayLayer = U.el('div', { id: 'colab-mode-overlay-layer', className: 'colab-overlay-layer' });
    const toasts = U.el('div', { id: 'colab-mode-toasts', className: 'colab-outer-toasts', 'aria-live': 'polite', 'aria-atomic': 'false' });

    root.appendChild(header);
    root.appendChild(toolbar);
    root.appendChild(rail);
    root.appendChild(statusBar);
    root.appendChild(restoreBtn);
    root.appendChild(filesDrawer);
    root.appendChild(menuLayer);
    root.appendChild(overlayLayer);
    root.appendChild(toasts);
    (document.body || HTML).appendChild(root);

    /* Root-level delegated clicks */
    root.addEventListener('click', onRootClick);
    root.addEventListener('contextmenu', function (event) { event.stopPropagation(); });
    root.addEventListener('mousedown', function (event) { event.stopPropagation(); });
    root.addEventListener('keydown', function (event) { event.stopPropagation(); });
    root.addEventListener('keyup', function (event) { event.stopPropagation(); });

    ui = {
      root: root,
      header: header,
      logo: logo,
      titleInput: titleInput,
      menubar: menubar,
      menuButtons: menuButtons,
      toolbar: toolbar,
      rail: rail,
      tocBtn: tocBtn,
      filesBtn: filesBtn,
      commandsBtn: commandsBtn,
      collapseBtn: collapseBtn,
      settingsBtn: settingsBtn,
      shareBtn: shareBtn,
      avatarBtn: avatarBtn,
      meter: meter,
      meterText: meterText,
      meterFill: meterFill,
      pill: pill,
      pillLabel: pillLabel,
      statusBar: statusBar,
      restoreBtn: restoreBtn,
      filesDrawer: filesDrawer,
      filesBreadcrumb: filesBreadcrumb,
      filesBody: filesBody,
      filesUpBtn: filesUpBtn,
      menuLayer: menuLayer,
      menuBackdrop: menuBackdrop,
      menuPanel: menuPanel,
      overlayLayer: overlayLayer,
      toasts: toasts
    };
    renderFiles();
  }

  function destroyUi() {
    if (!ui) return;
    if (state.modal) closeOverlay({ restoreFocus: false });
    closeMenu(false);
    resetFilesState();
    if (ui.root && ui.root.parentNode) ui.root.parentNode.removeChild(ui.root);
    ui = null;
    state.palette = null;
    state.modal = null;
    state.openMenu = null;
  }

  /* ------------------------------------------------------------------ *
   * Root click delegation / title editing / fullscreen / settings page
   * ------------------------------------------------------------------ */

  function isChromeCollapsed() {
    return HTML.getAttribute('data-colab-chrome') === 'collapsed';
  }

  function setChromeCollapsed(collapsed) {
    if (!isActive()) return;
    if (state.openMenu) closeMenu(false);
    if (collapsed) {
      if (state.files.open) closeFilesDrawer();
      HTML.setAttribute('data-colab-chrome', 'collapsed');
    } else {
      HTML.removeAttribute('data-colab-chrome');
    }
  }

  function toggleChromeCollapsed() {
    setChromeCollapsed(!isChromeCollapsed());
  }

  function shareNotebook() {
    const url = location.href;
    const done = function (ok) {
      if (ok) showToast('Link copied to clipboard', 'success', 2400);
      else showToast('Couldn’t copy the link. You can copy it from the address bar.', 'error', 4200);
    };
    const fallback = function () {
      try {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        (document.body || HTML).appendChild(ta);
        ta.select();
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
        if (ta.parentNode) ta.parentNode.removeChild(ta);
        done(!!ok);
      } catch (err) {
        done(false);
      }
    };
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(url).then(function () { done(true); }, fallback);
      } else {
        fallback();
      }
    } catch (err) {
      fallback();
    }
  }

  function findInPage() {
    if (!bridgeReady()) {
      showToast('Find and replace is available once the notebook finishes loading.', 'info', 2800);
      return;
    }
    executeRpc('ui-command', { command: 'documentsearch:start' }, 6000).then(function (res) {
      if (res.ok && (!res.result || res.result.unavailable)) {
        showToast('Find and replace isn’t available in this notebook yet. Use your browser’s find (Ctrl+F).', 'info', 3600);
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * Working files drawer (/kaggle/working)
   * ------------------------------------------------------------------ */

  function normalizeClientWorkingPath(input) {
    let raw = input == null ? '' : String(input);
    if (raw.indexOf('\0') !== -1) return null;
    let value = raw.trim();
    if (!value || value === '.' || value === './') return FILES_ROOT;
    value = value.replace(/\\/g, '/');
    if (value.charAt(0) !== '/') value = '/' + value;
    if (value === FILES_ROOT || value === FILES_ROOT + '/') return FILES_ROOT;
    const parts = value.split('/');
    const segments = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') return null;
      segments.push(part);
    }
    if (segments.length < 2 || segments[0] !== 'kaggle' || segments[1] !== 'working') return null;
    return '/' + segments.join('/');
  }

  function filesParentPath(path) {
    if (!path || path === FILES_ROOT) return FILES_ROOT;
    const idx = path.lastIndexOf('/');
    if (idx <= FILES_ROOT.length) return FILES_ROOT;
    const parent = path.slice(0, idx);
    return parent.indexOf(FILES_ROOT + '/') === 0 ? parent : FILES_ROOT;
  }

  function normalizeFilesEntries(rawEntries, parentPath) {
    const list = Array.isArray(rawEntries) ? rawEntries : [];
    const out = [];
    const seen = Object.create(null);
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      if (!raw || typeof raw !== 'object') continue;
      let name = raw.name != null ? String(raw.name) : '';
      if (!name && raw.path != null) {
        name = String(raw.path).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
      }
      if (!name || name === '.' || name === '..' || /[\/\\\u0000]/.test(name)) continue;
      if (seen[name]) continue;
      seen[name] = true;
      const isDir = raw.type === 'directory' || raw.type === 'dir' || raw.isDir === true;
      const size = isDir ? 0 : Math.max(0, Math.round(Number(raw.size) || 0));
      let mtime = Number(raw.mtime);
      if (!Number.isFinite(mtime) || mtime < 0) mtime = 0;
      else if (mtime > 0 && mtime < 1e12) mtime *= 1000;
      const base = parentPath || FILES_ROOT;
      const childPath = base === '/' ? '/' + name : base + '/' + name;
      out.push({
        name: name,
        path: childPath,
        type: isDir ? 'directory' : 'file',
        size: size,
        mtime: mtime
      });
    }
    out.sort(function (a, b) {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      if (an < bn) return -1;
      if (an > bn) return 1;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });
    return out;
  }

  function formatFileSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return Math.round(n) + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = n / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    const rounded = Math.round(value * 100) / 100;
    return rounded + ' ' + units[unit];
  }

  function formatFileMtime(mtime) {
    const n = Number(mtime);
    if (!Number.isFinite(n) || n <= 0) return '';
    let ms = n;
    if (ms < 1e12) ms *= 1000;
    try {
      const date = new Date(ms);
      if (isNaN(date.getTime())) return '';
      return date.toLocaleString();
    } catch (err) {
      return '';
    }
  }

  function sanitizeDownloadFilename(name, fallback) {
    function clean(value) {
      return String(value == null ? '' : value)
        .replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+/, '');
    }
    let value = clean(name);
    if (!value) value = clean(fallback);
    if (!value) value = 'download';
    return value.slice(0, 200);
  }

  function base64ToBytes(b64) {
    const clean = String(b64 == null ? '' : b64).replace(/\s+/g, '');
    if (!clean) return new Uint8Array(0);
    let binary;
    try {
      binary = window.atob(clean);
    } catch (err) {
      throw new Error('The file data is not valid base64.');
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function filesRpc(action, payload, timeoutMs) {
    const limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : FILES_LIST_TIMEOUT_MS;
    return frameRequest('rpc', {
      action: action,
      payload: payload || {},
      timeoutMs: limit
    }, limit + 2500).then(function (result) {
      return result == null ? {} : result;
    }, function (err) {
      throw new Error(err && err.message ? err.message : String(err));
    });
  }

  function renderFiles() {
    if (!ui || !ui.filesDrawer) return;
    const f = state.files;
    if (ui.filesBtn) {
      const on = !!f.open;
      ui.filesBtn.classList.toggle('is-active', on);
      ui.filesBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    ui.filesDrawer.hidden = !f.open;
    if (!f.open) return;
    renderFilesBreadcrumb();
    if (ui.filesUpBtn) {
      const atRoot = !f.path || f.path === FILES_ROOT;
      ui.filesUpBtn.disabled = atRoot;
    }
    renderFilesBody();
  }

  function renderFilesBreadcrumb() {
    if (!ui || !ui.filesBreadcrumb) return;
    const nav = ui.filesBreadcrumb;
    nav.textContent = '';
    const current = state.files.path || FILES_ROOT;
    const rel = current === FILES_ROOT ? '' : current.slice(FILES_ROOT.length + 1);
    const segments = [{ label: FILES_ROOT, path: FILES_ROOT }];
    if (rel) {
      let acc = FILES_ROOT;
      const parts = rel.split('/');
      for (let i = 0; i < parts.length; i++) {
        acc += '/' + parts[i];
        segments.push({ label: parts[i], path: acc });
      }
    }
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (i > 0) {
        nav.appendChild(U.el('span', { className: 'colab-files-crumb-sep', 'aria-hidden': 'true' }, [U.icon('chevronRight', 14)]));
      }
      const isCurrent = i === segments.length - 1;
      const btn = U.el('button', {
        type: 'button',
        className: 'colab-files-crumb' + (isCurrent ? ' is-current' : ''),
        'data-colab-outer-action': 'files-nav',
        'data-colab-path': seg.path,
        title: seg.path,
        text: seg.label
      });
      if (isCurrent) btn.setAttribute('aria-current', 'page');
      nav.appendChild(btn);
    }
  }

  function renderFilesEntry(entry) {
    if (entry.type === 'directory') {
      return U.el('div', { className: 'colab-files-row colab-files-row-dir', role: 'listitem' }, [
        U.el('button', {
          type: 'button',
          className: 'colab-files-main',
          'data-colab-outer-action': 'files-open-folder',
          'data-colab-path': entry.path,
          title: entry.path,
          'aria-label': 'Open folder ' + entry.name
        }, [
          U.el('span', { className: 'colab-files-entry-icon', 'aria-hidden': 'true' }, [U.icon('folder', 20)]),
          U.el('span', { className: 'colab-files-name', text: entry.name }),
          U.el('span', { className: 'colab-files-chevron', 'aria-hidden': 'true' }, [U.icon('chevronRight', 18)])
        ])
      ]);
    }
    const downloading = state.files.downloadingPath === entry.path;
    const busy = !!state.files.downloadingPath;
    const metaParts = [formatFileSize(entry.size)];
    const when = formatFileMtime(entry.mtime);
    if (when) metaParts.push(when);
    const btnChildren = downloading
      ? [U.el('span', { className: 'colab-files-spinner', 'aria-hidden': 'true' })]
      : [U.icon('download', 18)];
    return U.el('div', {
      className: 'colab-files-row colab-files-row-file' + (downloading ? ' is-downloading' : ''),
      role: 'listitem',
      'data-colab-path': entry.path
    }, [
      U.el('span', { className: 'colab-files-entry-icon', 'aria-hidden': 'true' }, [U.icon('file', 20)]),
      U.el('div', { className: 'colab-files-entry-meta' }, [
        U.el('span', { className: 'colab-files-name', text: entry.name, title: entry.name }),
        U.el('span', { className: 'colab-files-sub', text: metaParts.join(' \u00b7 ') })
      ]),
      U.el('button', {
        type: 'button',
        className: 'colab-files-download',
        'data-colab-outer-action': 'files-download',
        'data-colab-path': entry.path,
        disabled: busy,
        'aria-label': downloading ? 'Downloading ' + entry.name : 'Download ' + entry.name,
        title: downloading ? 'Downloading…' : 'Download ' + entry.name
      }, btnChildren)
    ]);
  }

  function renderFilesBody() {
    if (!ui || !ui.filesBody) return;
    const body = ui.filesBody;
    body.textContent = '';
    const f = state.files;
    if (f.loading) {
      body.appendChild(U.el('div', { className: 'colab-files-state colab-files-loading', role: 'status' }, [
        U.el('span', { className: 'colab-files-spinner', 'aria-hidden': 'true' }),
        U.el('span', { className: 'colab-files-state-text', text: 'Loading files…' })
      ]));
      return;
    }
    if (f.error) {
      body.appendChild(U.el('div', { className: 'colab-files-state colab-files-error', role: 'alert' }, [
        U.el('span', { className: 'colab-files-state-icon', 'aria-hidden': 'true' }, [U.icon('info', 22)]),
        U.el('div', { className: 'colab-files-state-text', text: f.error }),
        U.el('button', {
          type: 'button',
          className: 'colab-files-retry',
          'data-colab-outer-action': 'files-refresh',
          text: 'Try again'
        })
      ]));
      return;
    }
    if (!f.entries.length) {
      body.appendChild(U.el('div', { className: 'colab-files-state colab-files-empty', role: 'status' }, [
        U.el('span', { className: 'colab-files-state-icon', 'aria-hidden': 'true' }, [U.icon('folder', 22)]),
        U.el('span', {
          className: 'colab-files-state-text',
          text: f.path === FILES_ROOT ? 'No files in /kaggle/working yet.' : 'This folder is empty.'
        })
      ]));
      return;
    }
    const list = U.el('div', { className: 'colab-files-list', role: 'list' });
    for (let i = 0; i < f.entries.length; i++) list.appendChild(renderFilesEntry(f.entries[i]));
    body.appendChild(list);
  }

  function refreshFiles(pathArg) {
    if (!isActive() || !ui) return;
    const raw = pathArg == null ? state.files.path : pathArg;
    const normalized = normalizeClientWorkingPath(raw);
    const seq = ++state.files.requestSeq;
    if (!normalized) {
      state.files.loading = false;
      state.files.entries = [];
      state.files.error = 'That folder is outside /kaggle/working.';
      renderFiles();
      return;
    }
    state.files.path = normalized;
    state.files.loading = true;
    state.files.error = '';
    state.files.entries = [];
    renderFiles();
    filesRpc('list-files', { path: normalized }, FILES_LIST_TIMEOUT_MS).then(function (res) {
      if (seq !== state.files.requestSeq || !state.files.open || !isActive()) return;
      const payload = res && typeof res === 'object' ? res : {};
      const responsePath = normalizeClientWorkingPath(payload.path) || normalized;
      state.files.path = responsePath;
      state.files.entries = normalizeFilesEntries(payload.entries, responsePath);
      state.files.loading = false;
      state.files.error = '';
      renderFiles();
    }).catch(function (err) {
      if (seq !== state.files.requestSeq || !state.files.open || !isActive()) return;
      state.files.loading = false;
      state.files.entries = [];
      state.files.error = errorMessage(err);
      renderFiles();
    });
  }

  function openFilesDrawer() {
    if (!isActive() || !ui) return;
    state.files.open = true;
    state.files.error = '';
    state.files.path = normalizeClientWorkingPath(state.files.path) || FILES_ROOT;
    refreshFiles(state.files.path);
  }

  function closeFilesDrawer() {
    const hadFocus = !!(ui && ui.filesDrawer && ui.filesDrawer.contains(document.activeElement));
    state.files.requestSeq += 1;
    state.files.open = false;
    state.files.loading = false;
    state.files.error = '';
    renderFiles();
    if (hadFocus && ui && ui.filesBtn && typeof ui.filesBtn.focus === 'function') {
      try { ui.filesBtn.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
    }
  }

  function toggleFilesDrawer() {
    if (state.files.open) closeFilesDrawer();
    else openFilesDrawer();
  }

  function goUpFiles() {
    const current = normalizeClientWorkingPath(state.files.path) || FILES_ROOT;
    if (current === FILES_ROOT) return;
    refreshFiles(filesParentPath(current));
  }

  function downloadFileEntry(pathArg) {
    if (!isActive() || !ui) return;
    if (state.files.downloadingPath) return;
    const path = normalizeClientWorkingPath(pathArg);
    if (!path || path === FILES_ROOT) {
      showToast('That file can’t be downloaded.', 'error');
      return;
    }
    const entry = state.files.entries.filter(function (e) { return e.path === path; })[0] || null;
    const seq = ++filesDownloadSeq;
    state.files.downloadingPath = path;
    renderFiles();
    filesRpc('download-file', { path: path }, FILES_DOWNLOAD_TIMEOUT_MS).then(function (res) {
      if (seq !== filesDownloadSeq || !isActive()) return;
      const payload = res && typeof res === 'object' ? res : {};
      if (typeof payload.data !== 'string') throw new Error('The file data is unavailable.');
      const declaredSize = Number(payload.size);
      if (Number.isFinite(declaredSize) && declaredSize > FILES_MAX_DOWNLOAD_BYTES) {
        throw new Error('File is too large to download (limit 200 MB).');
      }
      const bytes = base64ToBytes(payload.data);
      if (bytes.length > FILES_MAX_DOWNLOAD_BYTES) {
        throw new Error('File is too large to download (limit 200 MB).');
      }
      const fallbackName = entry ? entry.name : path.split('/').pop();
      const filename = sanitizeDownloadFilename(payload.name, fallbackName);
      const mime = payload.mime ? String(payload.mime) : 'application/octet-stream';
      const blob = new Blob([bytes], { type: mime });
      if (!triggerBlobDownload(filename, blob)) throw new Error('The download could not be started.');
      state.files.downloadingPath = '';
      renderFiles();
      showToast('Downloaded ' + filename, 'success', 3000);
    }).catch(function (err) {
      if (seq !== filesDownloadSeq || !isActive()) return;
      state.files.downloadingPath = '';
      renderFiles();
      showToast(errorMessage(err), 'error');
    });
  }

  function resetFilesState() {
    const seq = (state.files ? state.files.requestSeq : 0) + 1;
    filesDownloadSeq += 1;
    state.files = defaultFilesState();
    state.files.requestSeq = seq;
  }

  function onRootClick(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const actionEl = target.closest('[data-colab-outer-action]');
    if (!actionEl) return;
    const action = actionEl.getAttribute('data-colab-outer-action');
    if (action === 'toggle-toc') {
      event.preventDefault();
      toggleSetting('tocOpen');
    } else if (action === 'open-palette') {
      event.preventDefault();
      openPalette();
    } else if (action === 'open-settings') {
      event.preventDefault();
      openSettingsPage();
    } else if (action === 'close-overlay') {
      event.preventDefault();
      closeOverlay();
    } else if (action === 'collapse-chrome' || action === 'toggle-chrome') {
      event.preventDefault();
      toggleChromeCollapsed();
    } else if (action === 'add-code') {
      event.preventDefault();
      addCell('code', 'below');
    } else if (action === 'add-text') {
      event.preventDefault();
      addCell('markdown', 'below');
    } else if (action === 'open-insert-menu') {
      event.preventDefault();
      if (state.openMenu && state.openMenu.source === 'toolbar' && state.openMenu.id === 'insert' && state.openMenu.anchorEl === actionEl) {
        closeMenu(true);
      } else {
        openMenuFor('insert', actionEl, { source: 'toolbar', focusFirst: false });
      }
    } else if (action === 'run-all') {
      event.preventDefault();
      if (!bridgeReady()) showToast('The notebook is still loading.', 'info', 2400);
      else if (!hasCells()) showToast('The notebook has no cells to run.', 'info', 2400);
      else performAction('run-all', {});
    } else if (action === 'open-runtime-menu') {
      event.preventDefault();
      if (state.openMenu && state.openMenu.source === 'toolbar' && state.openMenu.id === 'runtime' && state.openMenu.anchorEl === actionEl) {
        closeMenu(true);
      } else {
        openMenuFor('runtime', actionEl, { source: 'toolbar', focusFirst: false });
      }
    } else if (action === 'copy-drive') {
      event.preventDefault();
      downloadNotebook('ipynb');
    } else if (action === 'share') {
      event.preventDefault();
      shareNotebook();
    } else if (action === 'avatar') {
      event.preventDefault();
      showToast('Account settings are managed by Kaggle.', 'info', 2800);
    } else if (action === 'find') {
      event.preventDefault();
      findInPage();
    } else if (action === 'snippets') {
      event.preventDefault();
      showToast('Code snippets aren’t available in Kaggle notebooks yet.', 'info', 2800);
    } else if (action === 'data-inspector') {
      event.preventDefault();
      showToast('The data inspector isn’t available in Kaggle notebooks yet.', 'info', 2800);
    } else if (action === 'secrets') {
      event.preventDefault();
      showToast('Secrets are managed in the Kaggle notebook settings.', 'info', 2800);
    } else if (action === 'files') {
      event.preventDefault();
      toggleFilesDrawer();
    } else if (action === 'files-refresh') {
      event.preventDefault();
      refreshFiles(state.files.path);
    } else if (action === 'files-close') {
      event.preventDefault();
      closeFilesDrawer();
    } else if (action === 'files-download') {
      event.preventDefault();
      downloadFileEntry(actionEl.getAttribute('data-colab-path'));
    } else if (action === 'files-open-folder' || action === 'files-nav') {
      event.preventDefault();
      const folderPath = normalizeClientWorkingPath(actionEl.getAttribute('data-colab-path'));
      if (folderPath) refreshFiles(folderPath);
      else refreshFiles(FILES_ROOT);
    } else if (action === 'files-up') {
      event.preventDefault();
      goUpFiles();
    } else if (action === 'data-explorer') {
      event.preventDefault();
      showToast('Data explorer isn’t available in Kaggle notebooks yet.', 'info', 2800);
    } else if (action === 'variables') {
      event.preventDefault();
      showToast('The variables inspector isn’t available in Kaggle notebooks yet.', 'info', 2800);
    } else if (action === 'terminal') {
      event.preventDefault();
      showToast('Kaggle notebooks don’t include an interactive terminal.', 'info', 2800);
    } else if (action === 'gemini') {
      event.preventDefault();
      showToast('Gemini isn’t available in Colab Mode for Kaggle yet.', 'info', 2800);
    }
  }

  function getNativeTitleInput() {
    return document.getElementById('notebook-title-input');
  }

  function readNativeTitle(native) {
    if (!native) return '';
    if (typeof native.value === 'string') return native.value.trim();
    return String(native.textContent || '').trim();
  }

  function syncTitleFromNative(force) {
    if (!ui || !ui.titleInput) return;
    if (!force && document.activeElement === ui.titleInput) return;
    const native = getNativeTitleInput();
    if (native) {
      const value = readNativeTitle(native);
      if (ui.titleInput.value !== value) ui.titleInput.value = value;
      ui.titleInput.disabled = false;
      ui.titleInput.title = 'Rename notebook';
      ui.titleInput.placeholder = 'Untitled notebook';
    } else {
      const fallback = titleFromLocation();
      if (ui.titleInput.value !== fallback) ui.titleInput.value = fallback;
      ui.titleInput.disabled = true;
      ui.titleInput.title = 'The notebook title is available once Kaggle finishes loading.';
    }
  }

  function onTitleKeydown(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitTitle();
      if (ui && ui.titleInput) ui.titleInput.blur();
      if (state.frame) { try { state.frame.focus(); } catch (err) { /* ignore */ } }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      syncTitleFromNative(true);
      if (ui && ui.titleInput) ui.titleInput.blur();
    }
  }

  function commitTitle() {
    if (!ui || !ui.titleInput) return;
    const native = getNativeTitleInput();
    const input = ui.titleInput;
    const value = input.value.replace(/\s+/g, ' ').trim();
    if (!native) {
      syncTitleFromNative(true);
      return;
    }
    const current = readNativeTitle(native);
    if (value === current) {
      if (input.value !== current) input.value = current;
      return;
    }
    if (value.length < TITLE_MIN_LENGTH) {
      showToast('Notebook titles must be at least ' + TITLE_MIN_LENGTH + ' characters long.', 'error');
      input.value = current;
      return;
    }
    try {
      const tag = native.tagName;
      let proto = null;
      if (tag === 'INPUT') proto = HTMLInputElement.prototype;
      else if (tag === 'TEXTAREA') proto = HTMLTextAreaElement.prototype;
      if (proto) {
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(native, value);
        else native.value = value;
      } else {
        native.textContent = value;
      }
      native.dispatchEvent(new Event('input', { bubbles: true }));
      native.dispatchEvent(new Event('change', { bubbles: true }));
      input.value = value;
    } catch (err) {
      showToast('The notebook title could not be changed.', 'error');
      syncTitleFromNative(true);
    }
  }

  function getNotebookTitle() {
    const native = getNativeTitleInput();
    const nativeTitle = readNativeTitle(native);
    if (nativeTitle) return nativeTitle;
    if (ui && ui.titleInput && ui.titleInput.value.trim()) return ui.titleInput.value.trim();
    return titleFromLocation();
  }

  function openSettingsPage() {
    const fallback = function () {
      try {
        window.open(chrome.runtime.getURL('options/options.html'), '_blank', 'noopener');
      } catch (err) {
        showToast('Couldn’t open the settings page.', 'error');
      }
    };
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
        fallback();
        return;
      }
      chrome.runtime.sendMessage({ type: 'open-options' }, function (response) {
        const err = chrome.runtime.lastError;
        if (err || !response || !response.ok) fallback();
      });
    } catch (err) {
      fallback();
    }
  }

  function toggleFullscreen() {
    try {
      if (isFullscreen()) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) {
          const res = exit.call(document);
          if (res && res.catch) res.catch(function () {});
        }
      } else {
        const req = HTML.requestFullscreen || HTML.webkitRequestFullscreen;
        if (req) {
          const res = req.call(HTML);
          if (res && res.catch) res.catch(function () { showToast('Full screen is not available here.', 'error'); });
        } else {
          showToast('Full screen is not available here.', 'error');
        }
      }
    } catch (err) {
      showToast('Full screen is not available here.', 'error');
    }
  }

  function onDocumentFullscreenChange() {
    if (!state.active) return;
    refreshOpenMenu();
    render();
  }

  /* ------------------------------------------------------------------ *
   * Menus
   * ------------------------------------------------------------------ */

  function runtimeHeadingTitle() {
    const k = state.iframeState.kernel;
    if (k && k.hasKernel) return k.displayName || k.name || 'Kaggle runtime';
    return 'No runtime connected';
  }

  function runtimeHeadingSub() {
    const phase = currentPhase();
    let text = statusWord(phase);
    if (phase === PHASES.CONNECTING && !hasKernel()) text = 'Starting the Kaggle session…';
    if (state.pending) text += ' · 1 action queued';
    return text;
  }

  function buildMenuModel(menuId) {
    const model = [];
    if (menuId === 'runtime') {
      model.push({ kind: 'heading', label: runtimeHeadingTitle(), sub: runtimeHeadingSub() });
    }
    let prevIsSep = true;
    for (let i = 0; i < COMMANDS.length; i++) {
      const cmd = COMMANDS[i];
      if (cmd.menu !== menuId) continue;
      if (!commandVisible(cmd)) continue;
      if (cmd.separatorBefore && !prevIsSep) {
        model.push({ kind: 'separator' });
        prevIsSep = true;
      }
      model.push({ kind: 'item', item: resolveCommand(cmd), enabled: commandEnabled(cmd) });
      prevIsSep = false;
    }
    while (model.length && model[model.length - 1].kind === 'separator') model.pop();
    return model;
  }

  function renderMenuPanel(menuId, focusFirst) {
    if (!ui) return;
    const panel = ui.menuPanel;
    panel.innerHTML = '';
    panel.setAttribute('aria-label', MENU_LABELS[menuId] || menuId);
    const model = buildMenuModel(menuId);
    for (let i = 0; i < model.length; i++) {
      const entry = model[i];
      if (entry.kind === 'separator') {
        panel.appendChild(U.el('div', { className: 'colab-menu-sep', role: 'separator' }));
        continue;
      }
      if (entry.kind === 'heading') {
        panel.appendChild(U.el('div', { className: 'colab-menu-heading' }, [
          U.el('div', { className: 'colab-menu-heading-title', text: entry.label }),
          entry.sub ? U.el('div', { className: 'colab-menu-heading-sub', text: entry.sub }) : null
        ]));
        continue;
      }
      const item = entry.item;
      const cmd = item.cmd;
      let checked;
      try {
        checked = typeof cmd.checked === 'function' ? !!cmd.checked() : undefined;
      } catch (err) {
        checked = undefined;
      }
      const isCheck = typeof checked === 'boolean';
      const btn = U.el('button', {
        type: 'button',
        className: 'colab-menu-item' + (cmd.danger ? ' colab-menu-item-danger' : ''),
        role: isCheck ? 'menuitemcheckbox' : 'menuitem',
        'data-colab-command': item.id,
        disabled: !entry.enabled,
        'aria-checked': isCheck ? (checked ? 'true' : 'false') : null
      });
      const iconWrap = U.el('span', { className: 'colab-menu-item-icon', 'aria-hidden': 'true' });
      if (isCheck) {
        if (checked) iconWrap.appendChild(U.icon('check', 16));
      } else if (cmd.icon) {
        iconWrap.appendChild(U.icon(cmd.icon, 17));
      }
      btn.appendChild(iconWrap);
      btn.appendChild(U.el('span', { className: 'colab-menu-item-label', text: item.label }));
      if (item.shortcutText) btn.appendChild(U.el('span', { className: 'colab-menu-item-shortcut', text: item.shortcutText }));
      panel.appendChild(btn);
    }
    if (focusFirst) {
      const first = panel.querySelector('.colab-menu-item:not([disabled])');
      if (first) {
        try { first.focus({ preventScroll: true }); } catch (err) { first.focus(); }
      }
    }
  }

  function positionMenu(anchorEl) {
    if (!ui || !ui.menuPanel) return;
    const panel = ui.menuPanel;
    const rect = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : { left: 12, bottom: 44, top: 44 };
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    panel.style.left = '0px';
    panel.style.top = '0px';
    const pw = panel.offsetWidth || 260;
    const ph = panel.offsetHeight || 0;
    let left = Math.round(rect.left);
    left = Math.max(8, Math.min(left, vw - pw - 8));
    let top = Math.round(rect.bottom + 6);
    if (top + ph > vh - 8) top = Math.max(8, Math.round(rect.top - ph - 6));
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  function openMenuFor(menuId, anchorEl, opts) {
    if (!ui || !isActive()) return;
    opts = opts || {};
    if (state.modal) closeOverlay({ restoreFocus: false });
    const source = opts.source || 'menubar';
    if (state.openMenu) {
      const prev = state.openMenu;
      if (prev.source === 'menubar' && ui.menuButtons[prev.id]) ui.menuButtons[prev.id].setAttribute('aria-expanded', 'false');
      else if (prev.source === 'pill' && ui.pill) ui.pill.setAttribute('aria-expanded', 'false');
      else if (prev.source === 'toolbar' && prev.anchorEl && prev.anchorEl.setAttribute) prev.anchorEl.setAttribute('aria-expanded', 'false');
    }
    state.openMenu = { id: menuId, source: source, anchorEl: anchorEl };
    if (source === 'pill') state.openMenu.signature = runtimeMenuSignature();
    ui.menuBackdrop.hidden = false;
    ui.menuLayer.hidden = false;
    ui.menuPanel.hidden = false;
    if (source === 'menubar' && ui.menuButtons[menuId]) ui.menuButtons[menuId].setAttribute('aria-expanded', 'true');
    if (source === 'pill' && ui.pill) ui.pill.setAttribute('aria-expanded', 'true');
    if (source === 'toolbar' && anchorEl && anchorEl.setAttribute) anchorEl.setAttribute('aria-expanded', 'true');
    renderMenuPanel(menuId, !!opts.focusFirst);
    positionMenu(anchorEl);
  }

  function toggleMenu(menuId, anchorEl) {
    if (state.openMenu && state.openMenu.id === menuId && state.openMenu.source === 'menubar') closeMenu(true);
    else openMenuFor(menuId, anchorEl, { source: 'menubar', focusFirst: true });
  }

  function closeMenu(restoreFocus) {
    if (!state.openMenu) return;
    const open = state.openMenu;
    state.openMenu = null;
    if (ui) {
      if (ui.menuPanel) {
        ui.menuPanel.hidden = true;
        ui.menuPanel.innerHTML = '';
      }
      if (ui.menuLayer) {
        ui.menuLayer.hidden = true;
        if (ui.menuBackdrop) ui.menuBackdrop.hidden = true;
      }
      if (ui.menuButtons) {
        for (let i = 0; i < MENU_IDS.length; i++) {
          const btn = ui.menuButtons[MENU_IDS[i]];
          if (btn) btn.setAttribute('aria-expanded', 'false');
        }
      }
      if (ui.pill) ui.pill.setAttribute('aria-expanded', 'false');
      if (open.source === 'toolbar' && open.anchorEl && open.anchorEl.setAttribute) open.anchorEl.setAttribute('aria-expanded', 'false');
    }
    if (restoreFocus && open.anchorEl && open.anchorEl.isConnected && typeof open.anchorEl.focus === 'function') {
      try { open.anchorEl.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
    }
  }

  function refreshOpenMenu() {
    if (!state.openMenu || !ui || !ui.menuPanel) return;
    const panel = ui.menuPanel;
    const hadFocus = panel.contains(document.activeElement);
    const focusedCmd = hadFocus && document.activeElement.getAttribute ? document.activeElement.getAttribute('data-colab-command') : null;
    renderMenuPanel(state.openMenu.id, false);
    if (hadFocus) {
      let target = focusedCmd ? panel.querySelector('[data-colab-command="' + focusedCmd + '"]:not([disabled])') : null;
      if (!target) target = panel.querySelector('.colab-menu-item:not([disabled])');
      if (target) {
        try { target.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
      }
    }
    positionMenu(state.openMenu.anchorEl);
  }

  function enabledMenuItems() {
    if (!ui || !ui.menuPanel) return [];
    return Array.prototype.slice.call(ui.menuPanel.querySelectorAll('.colab-menu-item:not([disabled])'));
  }

  function onMenuPanelClick(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    const itemBtn = target.closest('[data-colab-command]');
    if (!itemBtn || itemBtn.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const id = itemBtn.getAttribute('data-colab-command');
    const cmd = COMMANDS.find(function (c) { return c.id === id; });
    closeMenu(false);
    if (cmd) runCommand(cmd);
  }

  function onMenuButtonKeydown(event) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const isPill = this === (ui && ui.pill);
      const isToolbar = !!(this.hasAttribute && this.hasAttribute('data-colab-menu-anchor'));
      const id = this.getAttribute('data-colab-menu') || this.getAttribute('data-colab-menu-anchor') || (isPill ? 'runtime' : '');
      if (!id) return;
      openMenuFor(id, this, { source: isPill ? 'pill' : (isToolbar ? 'toolbar' : 'menubar'), focusFirst: true });
    } else if (event.key === 'Escape' && state.openMenu) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    }
  }

  function onMenuPanelKeydown(event) {
    if (!state.openMenu || !ui) return;
    const items = enabledMenuItems();
    const currentIndex = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (items.length) items[(currentIndex + 1 + items.length) % items.length].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length) items[(currentIndex - 1 + items.length) % items.length].focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (items.length) items[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      if (items.length) items[items.length - 1].focus();
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      if (state.openMenu.source !== 'menubar') return;
      event.preventDefault();
      const idx = MENU_IDS.indexOf(state.openMenu.id);
      if (idx < 0) return;
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const nextId = MENU_IDS[(idx + step + MENU_IDS.length) % MENU_IDS.length];
      const nextBtn = ui.menuButtons[nextId];
      if (nextBtn) openMenuFor(nextId, nextBtn, { source: 'menubar', focusFirst: true });
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'Tab') {
      closeMenu(false);
    }
  }

  /* ------------------------------------------------------------------ *
   * Overlays (palette, shortcuts, about, confirm)
   * ------------------------------------------------------------------ */

  function captureFocus() {
    const active = document.activeElement;
    if (!active) return { none: true };
    if (state.frame && active === state.frame) return { frame: true };
    if (active === document.body || active === HTML) return { none: true };
    return { el: active };
  }

  function restoreFocus(prev) {
    if (!prev) return;
    if (prev.frame) {
      if (state.frame) {
        try { state.frame.focus({ preventScroll: true }); } catch (err) { try { state.frame.focus(); } catch (e2) { /* ignore */ } }
      }
      return;
    }
    if (prev.el && prev.el.isConnected && typeof prev.el.focus === 'function') {
      try { prev.el.focus({ preventScroll: true }); } catch (err) { try { prev.el.focus(); } catch (e2) { /* ignore */ } }
    }
  }

  function focusableIn(panel) {
    if (!panel) return [];
    return Array.prototype.filter.call(panel.querySelectorAll(FOCUSABLE_SELECTOR), function (el) {
      return el.getClientRects().length > 0;
    });
  }

  function focusPanelInitial(panel) {
    const target = panel.querySelector('[data-colab-autofocus]') || focusableIn(panel)[0];
    if (target) {
      try { target.focus({ preventScroll: true }); } catch (err) { try { target.focus(); } catch (e2) { /* ignore */ } }
    }
  }

  function onOverlayKeydown(event) {
    if (event.key !== 'Tab' || !state.modal) return;
    const panel = state.modal.panel;
    const items = focusableIn(panel);
    if (!items.length) {
      event.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !panel.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function openOverlay(config) {
    if (!ui) return null;
    if (state.modal) closeOverlay({ restoreFocus: false });
    closeMenu(false);
    const layer = U.el('div', { className: 'colab-overlay ' + (config.className || 'colab-overlay-center') });
    layer.appendChild(config.panel);
    ui.overlayLayer.appendChild(layer);
    const modal = {
      type: config.type,
      layer: layer,
      panel: config.panel,
      previous: captureFocus(),
      dismissible: config.dismissible !== false,
      onClose: config.onClose || null
    };
    state.modal = modal;
    layer.addEventListener('click', function (event) {
      if (event.target === layer && modal.dismissible) closeOverlay();
    });
    layer.addEventListener('keydown', onOverlayKeydown);
    if (config.initialFocus) {
      try { config.initialFocus.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
    } else {
      focusPanelInitial(config.panel);
    }
    return modal;
  }

  function closeOverlay(opts) {
    const modal = state.modal;
    if (!modal) return false;
    state.modal = null;
    if (modal.panel && modal.panel.parentNode) modal.panel.parentNode.removeChild(modal.panel);
    if (modal.layer && modal.layer.parentNode) modal.layer.parentNode.removeChild(modal.layer);
    if (typeof modal.onClose === 'function') {
      try { modal.onClose(); } catch (err) { /* ignore */ }
    }
    if (!opts || opts.restoreFocus !== false) restoreFocus(modal.previous);
    return true;
  }

  function modalCloseButton(label) {
    return U.el('button', {
      type: 'button',
      className: 'colab-icon-btn colab-modal-close',
      'data-colab-outer-action': 'close-overlay',
      'aria-label': label || 'Close',
      title: label || 'Close'
    }, [U.icon('close', 20)]);
  }

  /* ----------------------------- palette ---------------------------- */

  function collectPaletteItems() {
    const out = [];
    for (let i = 0; i < COMMANDS.length; i++) {
      const cmd = COMMANDS[i];
      if (cmd.palette === false) continue;
      if (!commandVisible(cmd)) continue;
      if (!commandEnabled(cmd)) continue;
      const resolved = resolveCommand(cmd);
      if (!resolved.icon) resolved.icon = MENU_DEFAULT_ICON[cmd.menu] || 'chevronRight';
      out.push(resolved);
    }
    return out;
  }

  function openPalette() {
    if (!isActive() || !ui) return;
    if (state.modal && state.modal.type === 'palette') {
      if (state.palette && state.palette.input) state.palette.input.focus();
      return;
    }
    if (!state.settings.commandPalette) return;
    const snapshot = collectPaletteItems();
    const input = U.el('input', {
      type: 'text',
      className: 'colab-palette-input',
      placeholder: 'Search commands…',
      spellcheck: 'false',
      autocomplete: 'off',
      role: 'combobox',
      'aria-expanded': 'true',
      'aria-controls': 'colab-palette-list',
      'aria-autocomplete': 'list',
      'aria-label': 'Search commands'
    });
    const list = U.el('div', { className: 'colab-palette-list', id: 'colab-palette-list', role: 'listbox', 'aria-label': 'Commands' });
    const count = U.el('span', { className: 'colab-palette-count', text: '' });
    const hint = function (keys, label) {
      const wrap = U.el('span', { className: 'colab-palette-hint' });
      keys.forEach(function (k) { wrap.appendChild(U.el('span', { className: 'colab-kbd', text: k })); });
      wrap.appendChild(U.el('span', { text: label }));
      return wrap;
    };
    const panel = U.el('div', { className: 'colab-palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' }, [
      U.el('div', { className: 'colab-palette-search' }, [
        U.icon('search', 20),
        input,
        U.el('span', { className: 'colab-kbd colab-palette-esc', text: 'Esc' })
      ]),
      list,
      U.el('div', { className: 'colab-palette-footer' }, [
        U.el('span', { className: 'colab-palette-hints' }, [hint(['↑', '↓'], 'navigate'), hint(['Enter'], 'run'), hint(['Esc'], 'close')]),
        count
      ])
    ]);

    const pal = { snapshot: snapshot, results: [], active: 0, input: input, list: list, count: count };
    state.palette = pal;

    input.addEventListener('input', function () { filterPalette(pal, input.value); });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (pal.results.length) setPaletteActive((pal.active + 1) % pal.results.length, true);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (pal.results.length) setPaletteActive((pal.active - 1 + pal.results.length) % pal.results.length, true);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        runPaletteIndex(pal.active);
      }
    });
    list.addEventListener('mousedown', function (event) { event.preventDefault(); });
    list.addEventListener('click', function (event) {
      const target = event.target && event.target.closest ? event.target.closest('.colab-palette-item') : null;
      if (!target) return;
      const idx = parseInt(target.getAttribute('data-index'), 10);
      if (!isNaN(idx)) runPaletteIndex(idx);
    });
    list.addEventListener('mousemove', function (event) {
      const target = event.target && event.target.closest ? event.target.closest('.colab-palette-item') : null;
      if (!target) return;
      const idx = parseInt(target.getAttribute('data-index'), 10);
      if (!isNaN(idx) && idx !== pal.active) setPaletteActive(idx, false);
    });

    openOverlay({
      type: 'palette',
      panel: panel,
      className: 'colab-overlay-top',
      initialFocus: input,
      onClose: function () {
        if (state.palette === pal) state.palette = null;
      }
    });
    filterPalette(pal, '');
  }

  function filterPalette(pal, query) {
    if (!pal) return;
    const matched = U.filterCommands(pal.snapshot, query, function (item) { return item.searchText; });
    pal.results = matched.slice(0, 60);
    pal.active = 0;
    renderPaletteList(pal, matched.length);
  }

  function renderPaletteList(pal, totalMatches) {
    const list = pal.list;
    list.innerHTML = '';
    if (!pal.results.length) {
      list.appendChild(U.el('div', { className: 'colab-palette-empty', text: 'No matching commands' }));
      pal.count.textContent = '0 commands';
      pal.input.removeAttribute('aria-activedescendant');
      return;
    }
    for (let i = 0; i < pal.results.length; i++) {
      const item = pal.results[i];
      const active = i === pal.active;
      const btn = U.el('button', {
        type: 'button',
        className: 'colab-palette-item' + (active ? ' is-active' : ''),
        id: 'colab-palette-option-' + i,
        role: 'option',
        'aria-selected': active ? 'true' : 'false',
        'data-index': i,
        tabindex: '-1'
      });
      btn.appendChild(U.el('span', { className: 'colab-palette-item-icon', 'aria-hidden': 'true' }, [U.icon(item.icon, 18)]));
      btn.appendChild(U.el('span', { className: 'colab-palette-item-label', text: item.label }));
      btn.appendChild(U.el('span', { className: 'colab-palette-item-hint', text: item.menuLabel }));
      if (item.shortcutText) btn.appendChild(U.el('span', { className: 'colab-kbd colab-palette-item-kbd', text: item.shortcutText }));
      list.appendChild(btn);
    }
    pal.input.setAttribute('aria-activedescendant', 'colab-palette-option-0');
    const total = typeof totalMatches === 'number' ? totalMatches : pal.results.length;
    pal.count.textContent = total > pal.results.length
      ? pal.results.length + ' of ' + total + ' commands'
      : total + (total === 1 ? ' command' : ' commands');
  }

  function setPaletteActive(index, scroll) {
    const pal = state.palette;
    if (!pal || !pal.results.length) return;
    pal.active = Math.max(0, Math.min(index, pal.results.length - 1));
    const items = pal.list.querySelectorAll('.colab-palette-item');
    for (let i = 0; i < items.length; i++) {
      const active = i === pal.active;
      items[i].classList.toggle('is-active', active);
      items[i].setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) {
        pal.input.setAttribute('aria-activedescendant', items[i].id);
        if (scroll && items[i].scrollIntoView) items[i].scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function runPaletteIndex(index) {
    const pal = state.palette;
    if (!pal) return;
    const item = pal.results[index];
    if (!item) return;
    closeOverlay();
    runCommand(item.cmd);
  }

  /* --------------------------- shortcuts ---------------------------- */

  function formatKeyChips(spec) {
    return U.formatShortcutList(spec, IS_MAC).split(' / ').map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; });
  }

  function openShortcuts() {
    if (!isActive() || !ui) return;
    const grid = U.el('div', { className: 'colab-shortcuts-grid' });
    (C.KEYBOARD_REFERENCE || []).forEach(function (group) {
      const ul = U.el('ul', { className: 'colab-shortcuts-list' });
      (group.items || []).forEach(function (item) {
        const keys = U.el('span', { className: 'colab-shortcut-keys' });
        formatKeyChips(item.keys).forEach(function (chip) {
          keys.appendChild(U.el('span', { className: 'colab-kbd', text: chip }));
        });
        ul.appendChild(U.el('li', null, [
          U.el('span', { className: 'colab-shortcut-label', text: item.label }),
          keys
        ]));
      });
      grid.appendChild(U.el('section', { className: 'colab-shortcuts-group' }, [
        U.el('h3', { text: group.group }),
        ul
      ]));
    });
    const panel = U.el('div', { className: 'colab-modal colab-modal-lg', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'colab-shortcuts-title' }, [
      U.el('div', { className: 'colab-modal-header' }, [
        U.el('h2', { className: 'colab-modal-title', id: 'colab-shortcuts-title', text: 'Keyboard shortcuts' }),
        modalCloseButton('Close keyboard shortcuts')
      ]),
      U.el('div', { className: 'colab-modal-body' }, [grid])
    ]);
    openOverlay({ type: 'shortcuts', panel: panel, className: 'colab-overlay-center' });
  }

  /* ------------------------------ about ----------------------------- */

  function openAbout() {
    if (!isActive() || !ui) return;
    const closeBtn = U.el('button', { type: 'button', className: 'colab-btn colab-btn-primary', text: 'Close' });
    const settingsBtn = U.el('button', { type: 'button', className: 'colab-btn', text: 'Open settings' });
    closeBtn.addEventListener('click', function () { closeOverlay(); });
    settingsBtn.addEventListener('click', function () { closeOverlay({ restoreFocus: false }); openSettingsPage(); });

    const highlights = [
      'Colab-style header, menus, runtime pill and cell tools around Kaggle Notebooks.',
      'Command palette, keyboard shortcuts, table of contents, light and dark themes.',
      'Your notebook still runs on Kaggle’s own JupyterLab runtime — no code leaves your browser.'
    ];
    const list = U.el('ul', { className: 'colab-about-list' });
    highlights.forEach(function (text) { list.appendChild(U.el('li', { text: text })); });

    const panel = U.el('div', { className: 'colab-modal colab-modal-md', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'colab-about-title' }, [
      U.el('div', { className: 'colab-modal-header' }, [
        U.el('h2', { className: 'colab-modal-title', id: 'colab-about-title', text: 'About' }),
        modalCloseButton('Close about dialog')
      ]),
      U.el('div', { className: 'colab-modal-body' }, [
        U.el('div', { className: 'colab-about-hero' }, [
          U.el('span', { className: 'colab-logo colab-logo-lg', 'aria-hidden': 'true', html: LOGO_SVG }),
          U.el('div', null, [
            U.el('div', { className: 'colab-about-name', text: C.NAME }),
            U.el('div', { className: 'colab-about-version', text: 'Version ' + C.VERSION })
          ])
        ]),
        U.el('p', { className: 'colab-about-desc', text: 'A compatibility layer that makes Kaggle Notebooks look and behave like Google Colab. It restyles the notebook editor inside the Kaggle page and adds Colab’s workflow around it.' }),
        list,
        U.el('p', { className: 'colab-about-license', text: 'Free software licensed under the GNU General Public License, version 3 or later (GPL-3.0-or-later).' }),
        U.el('p', { className: 'colab-about-disclaimer', text: 'Not affiliated with, endorsed by, or sponsored by Google or Kaggle. Google Colab and Kaggle are trademarks of their respective owners.' })
      ]),
      U.el('div', { className: 'colab-modal-footer' }, [
        U.el('span', { className: 'colab-about-footer-note', text: 'Settings sync with your Chromium profile.' }),
        U.el('span', { className: 'colab-about-footer-actions' }, [settingsBtn, closeBtn])
      ])
    ]);
    openOverlay({ type: 'about', panel: panel, className: 'colab-overlay-center' });
  }

  /* ----------------------------- confirm ---------------------------- */

  function openConfirm(config) {
    if (!isActive() || !ui) return;
    const cancelBtn = U.el('button', { type: 'button', className: 'colab-btn', text: config.cancelLabel || 'Cancel' });
    const okBtn = U.el('button', {
      type: 'button',
      className: 'colab-btn ' + (config.danger ? 'colab-btn-danger' : 'colab-btn-primary'),
      text: config.confirmLabel || 'OK'
    });
    cancelBtn.addEventListener('click', function () { closeOverlay(); });
    okBtn.addEventListener('click', function () {
      closeOverlay();
      if (typeof config.onConfirm === 'function') {
        try {
          const result = config.onConfirm();
          if (result && typeof result.catch === 'function') result.catch(function (err) { showToast(errorMessage(err), 'error'); });
        } catch (err) {
          showToast(errorMessage(err), 'error');
        }
      }
    });
    const panel = U.el('div', { className: 'colab-modal colab-modal-sm colab-confirm', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'colab-confirm-title', 'aria-describedby': 'colab-confirm-message' }, [
      U.el('div', { className: 'colab-modal-header' }, [
        U.el('h2', { className: 'colab-modal-title', id: 'colab-confirm-title', text: config.title || 'Are you sure?' }),
        modalCloseButton('Cancel')
      ]),
      U.el('div', { className: 'colab-modal-body' }, [
        U.el('p', { className: 'colab-confirm-message', id: 'colab-confirm-message', text: config.message || '' })
      ]),
      U.el('div', { className: 'colab-modal-footer' }, [cancelBtn, okBtn])
    ]);
    openOverlay({
      type: 'confirm',
      panel: panel,
      className: 'colab-overlay-center',
      initialFocus: config.danger ? cancelBtn : okBtn
    });
  }

  /* ------------------------------------------------------------------ *
   * Frame client (outer <-> jupyter iframe content script)
   * ------------------------------------------------------------------ */

  const scheduleRender = U.debounce(function () {
    if (isActive()) render();
  }, TIMING.stateDebounceMs);

  function isEditorIframe(el) {
    if (!el || el.tagName !== 'IFRAME') return false;
    if ((el.getAttribute('title') || '') === 'Notebook editor cells') return true;
    return /jupyter-proxy\.kaggle\.net/i.test(el.getAttribute('src') || '');
  }

  function findEditorIframe() {
    const exact = document.querySelector('iframe[title="Notebook editor cells"]');
    if (exact) return exact;
    return document.querySelector('iframe[src*="jupyter-proxy.kaggle.net"]');
  }

  function frameEvent(name, payload) {
    const frame = state.frame;
    if (!frame || !frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage({
        channel: C.CHANNELS.FRAME,
        source: C.SOURCES.OUTER,
        type: 'event',
        event: name,
        payload: payload === undefined ? null : payload
      }, '*');
    } catch (err) {
      /* ignore */
    }
  }

  function stopHello() {
    if (helloTimer) {
      clearInterval(helloTimer);
      helloTimer = null;
    }
  }

  function startHello() {
    stopHello();
    helloAttempts = 0;
    const send = function () {
      if (!isActive() || !state.frame || state.frameReady) {
        stopHello();
        return;
      }
      helloAttempts += 1;
      if (helloAttempts > 40) {
        stopHello();
        return;
      }
      frameEvent('request-hello');
    };
    send();
    helloTimer = setInterval(send, 450);
  }

  function attachFrame(frame) {
    state.frame = frame;
    state.frameReady = false;
    state.frameInfo = null;
    state.iframeState = defaultFrameState();
    state.optimisticUntil = 0;
    state.pending = null;
    state.flushing = false;
    stopHello();
    iframeLoadHandler = function () {
      if (state.frame !== frame) return;
      state.frameReady = false;
      state.frameInfo = null;
      startHello();
    };
    frame.addEventListener('load', iframeLoadHandler);
    startHello();
    scheduleRender();
  }

  function detachFrame() {
    stopHello();
    const frame = state.frame;
    if (frame && iframeLoadHandler) {
      try { frame.removeEventListener('load', iframeLoadHandler); } catch (err) { /* ignore */ }
    }
    iframeLoadHandler = null;
    rejectAllRpc('frame-not-found');
    resetFilesState();
    if (ui) renderFiles();
    state.frame = null;
    state.frameReady = false;
    state.frameInfo = null;
    state.iframeState = defaultFrameState();
    state.optimisticUntil = 0;
    state.pending = null;
    state.flushing = false;
  }

  function rejectAllRpc(reason) {
    const entries = Array.from(rpcPending.values());
    rpcPending.clear();
    entries.forEach(function (entry) {
      clearTimeout(entry.timer);
      try { entry.reject(new Error(reason)); } catch (err) { /* ignore */ }
    });
  }

  function frameRequest(action, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      const frame = state.frame;
      if (!frame || !frame.contentWindow) {
        reject(new Error('frame-not-found'));
        return;
      }
      const id = 'o' + (++rpcSeq) + '-' + Date.now().toString(36);
      const limit = timeoutMs || 10000;
      const timer = setTimeout(function () {
        rpcPending.delete(id);
        reject(new Error('frame-timeout'));
      }, limit);
      rpcPending.set(id, { resolve: resolve, reject: reject, timer: timer });
      try {
        frame.contentWindow.postMessage({
          channel: C.CHANNELS.FRAME,
          source: C.SOURCES.OUTER,
          type: 'request',
          id: id,
          action: action,
          payload: payload || {}
        }, '*');
      } catch (err) {
        clearTimeout(timer);
        rpcPending.delete(id);
        reject(new Error('frame-not-found'));
      }
    });
  }

  function settleFrameResponse(data) {
    const entry = rpcPending.get(data.id);
    if (!entry) return;
    rpcPending.delete(data.id);
    clearTimeout(entry.timer);
    if (data.ok) entry.resolve(data.result === undefined ? null : data.result);
    else entry.reject(new Error(data.error || 'Request failed.'));
  }

  function onWindowMessage(event) {
    if (!isActive()) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.channel !== C.CHANNELS.FRAME || data.source !== C.SOURCES.JUPYTER) return;
    if (!state.frame || event.source !== state.frame.contentWindow) return;
    if (data.type === 'response') {
      settleFrameResponse(data);
    } else if (data.type === 'event') {
      onFrameEvent(data.event, data.payload && typeof data.payload === 'object' ? data.payload : {});
    }
  }

  function onFrameEvent(name, payload) {
    if (name === 'hello') {
      state.frameReady = true;
      state.frameInfo = payload;
      stopHello();
      scheduleRender();
    } else if (name === 'state') {
      const wasOptimistic = !!state.optimisticUntil;
      state.frameReady = true;
      state.iframeState = {
        bridgeReady: !!payload.bridgeReady,
        kernel: normalizeKernel(payload.kernel),
        cellCount: typeof payload.cellCount === 'number' && payload.cellCount >= 0 ? payload.cellCount : 0,
        activeIndex: typeof payload.activeIndex === 'number' ? payload.activeIndex : -1,
        lineNumbers: !!payload.lineNumbers
      };
      if (wasOptimistic && state.optimisticUntil) {
        const base = basePhase();
        if (base !== PHASES.DISCONNECTED) {
          // Real kernel information arrived from the frame; the optimistic
          // window is no longer needed unless the kernel is still connecting.
          if (base !== PHASES.CONNECTING) state.optimisticUntil = 0;
        }
      }
      runtimeTick();
      scheduleRender();
    } else if (name === 'error') {
      const msg = mapErrorMessage(payload && payload.message);
      showToast(msg, 'error');
    } else if (name === 'open-palette') {
      if (state.settings.commandPalette) openPalette();
    } else if (name === 'open-shortcuts') {
      openShortcuts();
    } else if (name === 'command-request') {
      onCommandRequest(payload);
    }
  }

  /* ------------------------------------------------------------------ *
   * Native Kaggle controls (fallback clicks in the parent document)
   * ------------------------------------------------------------------ */

  function attrEscape(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function findNativeControls(titles) {
    const out = [];
    if (!titles || !titles.length) return out;
    const selector = titles.map(function (title) {
      const esc = attrEscape(title);
      return '[title="' + esc + '"], [aria-label="' + esc + '"]';
    }).join(', ');
    let nodes;
    try {
      nodes = document.querySelectorAll(selector);
    } catch (err) {
      return out;
    }
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!el || !el.closest) continue;
      if (el.closest('#colab-mode-root')) continue;
      if ((el.getAttribute('title') || '') === UNSUPPORTED_RUN_ALL_TITLE) continue;
      out.push(el);
    }
    return out;
  }

  function resolveClickable(el) {
    if (!el) return null;
    const interactive = 'button, [role="button"], a[href], input[type="button"], input[type="submit"]';
    try {
      if (el.matches && el.matches(interactive)) return el;
      const child = el.querySelector ? el.querySelector(interactive) : null;
      if (child) return child;
      const parent = el.closest ? el.closest(interactive) : null;
      if (parent) return parent;
    } catch (err) { /* ignore */ }
    return el;
  }

  function controlDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.hasAttribute && el.hasAttribute('disabled')) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    try {
      if (el.closest && el.closest('[aria-disabled="true"]')) return true;
    } catch (err) { /* ignore */ }
    return false;
  }

  function pickEnabledControl(titles) {
    const controls = findNativeControls(titles);
    for (let i = 0; i < controls.length; i++) {
      const target = resolveClickable(controls[i]);
      if (target && !controlDisabled(target) && !controlDisabled(controls[i])) return target;
    }
    return null;
  }

  function hasNativeControl(titles) {
    const controls = findNativeControls(titles);
    return controls.length > 0;
  }

  function clickNativeControl(target) {
    if (!target) return false;
    try {
      if (typeof target.focus === 'function') target.focus({ preventScroll: true });
    } catch (err) { /* ignore */ }
    try {
      if (typeof target.click === 'function') {
        target.click();
        return true;
      }
    } catch (err) { /* fall through */ }
    try {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    } catch (err) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   * Runtime state machine
   * ------------------------------------------------------------------ */

  function connect() {
    if (!isActive()) return false;
    const phase = currentPhase();
    if (phase !== PHASES.DISCONNECTED && !(phase === PHASES.CONNECTING && !hasKernel())) {
      return true;
    }
    const startTarget = pickEnabledControl([NATIVE.START_SESSION]);
    if (startTarget) {
      clickNativeControl(startTarget);
      state.optimisticUntil = Date.now() + TIMING.optimisticConnectMs;
      showToast('Starting the Kaggle session…', 'info', 2800);
      runtimeTick();
      return true;
    }
    if (hasNativeControl([NATIVE.START_SESSION])) {
      // Kaggle is already provisioning the session (the button is disabled).
      state.optimisticUntil = Date.now() + TIMING.optimisticConnectMs;
      showToast('Waiting for Kaggle to finish starting the session…', 'info', 2800);
      runtimeTick();
      return true;
    }
    if (hasNativeControl([NATIVE.STOP_SESSION])) {
      state.optimisticUntil = Date.now() + 12000;
      showToast('Waiting for the runtime to report ready…', 'info', 2500);
      runtimeTick();
      return true;
    }
    showToast('Couldn’t find Kaggle’s “Start session” button. Start the session with Kaggle’s controls, then try again.', 'error', 5600);
    return false;
  }

  function queuePending(action, payload, silent) {
    state.pending = {
      action: action,
      payload: payload || {},
      deadline: Date.now() + MAX_QUEUE_WAIT_MS
    };
    if (!silent) showToast('The action will run as soon as the runtime is ready.', 'info', 2800);
    runtimeTick();
  }

  function runtimeTick() {
    if (!isActive()) return;
    const now = Date.now();
    if (state.optimisticUntil && now >= state.optimisticUntil) {
      state.optimisticUntil = 0;
      if (basePhase() === PHASES.DISCONNECTED) {
        showToast('The Kaggle session didn’t start in time. Check Kaggle’s controls or try Connect again.', 'error', 5400);
        if (state.pending) {
          state.pending = null;
          showToast('The queued action was cancelled.', 'info', 3000);
        }
      }
    }
    if (state.pending) {
      const phase = currentPhase();
      if (phase === PHASES.IDLE || phase === PHASES.BUSY) {
        if (state.iframeState.bridgeReady) flushPending();
      } else if (phase === PHASES.DISCONNECTED && !state.optimisticUntil) {
        state.pending = null;
        showToast('The runtime was disconnected, so the queued action was cancelled.', 'error', 4200);
      } else if (now >= state.pending.deadline) {
        state.pending = null;
        showToast('Timed out waiting for the runtime. The queued action was cancelled.', 'error', 4800);
      }
    }
    updateRuntimeUi();
  }

  function flushPending() {
    if (!state.pending || state.flushing) return;
    const pending = state.pending;
    state.pending = null;
    state.flushing = true;
    executeRpc(pending.action, pending.payload, 20000).then(function () {
      state.flushing = false;
      runtimeTick();
      scheduleRender();
    }, function () {
      state.flushing = false;
    });
  }

  function performAction(action, payload) {
    if (!isActive()) return Promise.resolve({ ok: false });
    const data = payload || {};
    const needsRuntime = RUNTIME_ACTIONS.indexOf(action) !== -1;
    if (needsRuntime) {
      const phase = currentPhase();
      if (phase === PHASES.DISCONNECTED) {
        const started = connect();
        if (!started) return Promise.resolve({ ok: false });
        queuePending(action, data, true);
        updateRuntimeUi();
        return Promise.resolve({ ok: true, queued: true });
      }
      if (phase === PHASES.CONNECTING || phase === PHASES.RESTARTING || phase === PHASES.STOPPING) {
        queuePending(action, data, false);
        updateRuntimeUi();
        return Promise.resolve({ ok: true, queued: true });
      }
    }
    return executeRpc(action, data);
  }

  function executeRpc(action, payload, timeoutMs) {
    if (!isActive() || !state.frame) {
      showToast('The notebook editor is not available yet.', 'error');
      return Promise.resolve({ ok: false, error: 'frame-not-found' });
    }
    const limit = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 12000;
    return frameRequest('rpc', { action: action, payload: payload || {}, timeoutMs: limit }, limit + 2500).then(function (result) {
      return { ok: true, result: result == null ? {} : result };
    }, function (err) {
      const msg = mapErrorMessage(err && err.message ? err.message : String(err));
      showToast(msg, 'error');
      return { ok: false, error: msg };
    });
  }

  function addCell(type, where) {
    return executeRpc('add-cell', { type: type, where: where });
  }

  function onCommandRequest(payload) {
    const id = payload && payload.id;
    const action = payload && payload.action;
    const data = payload && payload.payload && typeof payload.payload === 'object' ? payload.payload : {};
    if (!id || !action) return;
    const accept = function (accepted) { frameEvent('command-decision', { id: id, accepted: !!accepted }); };
    if (!isActive() || RUNTIME_ACTIONS.indexOf(action) === -1) {
      accept(false);
      return;
    }
    const phase = currentPhase();
    if (phase === PHASES.IDLE || phase === PHASES.BUSY) {
      // Let the frame execute directly so there is no extra round trip.
      accept(false);
      return;
    }
    if (phase === PHASES.DISCONNECTED) {
      const started = connect();
      accept(started);
      if (started) queuePending(action, data, true);
      updateRuntimeUi();
      return;
    }
    accept(true);
    queuePending(action, data, false);
    updateRuntimeUi();
  }

  function onPillClick() {
    if (!isActive()) return;
    const phase = currentPhase();
    if (phase === PHASES.DISCONNECTED) {
      connect();
      return;
    }
    if (phase === PHASES.CONNECTING && !hasKernel()) {
      showToast('The Kaggle session is still starting…', 'info', 2200);
      return;
    }
    if (state.openMenu && state.openMenu.source === 'pill') closeMenu(true);
    else openMenuFor('runtime', ui.pill, { source: 'pill', focusFirst: false });
  }

  /*
   * Everything the runtime menu renders from. The heartbeat calls
   * updateRuntimeUi() every 500ms, so the open pill menu is only rebuilt
   * when this signature actually changes (phase, queue, kernel, bridge).
   */
  function runtimeMenuSignature() {
    const k = state.iframeState.kernel || {};
    return [
      currentPhase(),
      state.pending ? '1' : '0',
      hasKernel() ? '1' : '0',
      bridgeReady() ? '1' : '0',
      hasCells() ? '1' : '0',
      k.displayName || k.name || '',
      runtimeHeadingTitle(),
      runtimeHeadingSub()
    ].join('|');
  }

  function updateRuntimeUi() {
    if (!ui || !ui.pill) return;
    const phase = currentPhase();
    const pill = ui.pill;
    const label = C.KERNEL_LABELS[phase] || U.kernelPhaseLabel(phase) || 'Connect';
    pill.setAttribute('data-phase', phase);
    pill.setAttribute('data-queued', state.pending ? '1' : '0');
    ui.pillLabel.textContent = label;
    const queuedNote = state.pending ? ' · 1 action waiting' : '';
    const kernel = state.iframeState.kernel || {};
    const kernelName = kernel.displayName || kernel.name || '';
    let tip;
    if (phase === PHASES.DISCONNECTED) {
      tip = 'Connect to the Kaggle runtime';
    } else if (phase === PHASES.CONNECTING && !hasKernel()) {
      tip = 'Starting the Kaggle session…' + queuedNote;
    } else if (phase === PHASES.IDLE) {
      tip = 'Runtime connected' + (kernelName ? ' · ' + kernelName : '') + queuedNote + ' — click for runtime options';
    } else if (phase === PHASES.BUSY) {
      tip = 'Runtime running' + (kernelName ? ' · ' + kernelName : '') + queuedNote + ' — click for runtime options';
    } else {
      tip = statusWord(phase) + queuedNote + ' — click for runtime options';
    }
    pill.title = tip;
    pill.setAttribute('aria-label', 'Runtime: ' + statusWord(phase) + (state.pending ? ', 1 action queued' : '') + '. ' + label);

    if (ui.tocBtn) {
      const on = !!state.settings.tocOpen;
      ui.tocBtn.classList.toggle('is-active', on);
      ui.tocBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (state.openMenu && state.openMenu.source === 'pill') {
      const signature = runtimeMenuSignature();
      if (state.openMenu.signature !== signature) {
        state.openMenu.signature = signature;
        refreshOpenMenu();
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * Export / download
   * ------------------------------------------------------------------ */

  function triggerBlobDownload(filename, blob) {
    try {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      (document.body || HTML).appendChild(a);
      a.click();
      setTimeout(function () {
        try { if (a.parentNode) a.parentNode.removeChild(a); } catch (err) { /* ignore */ }
        try { URL.revokeObjectURL(url); } catch (err2) { /* ignore */ }
      }, 4000);
      return true;
    } catch (err) {
      return false;
    }
  }

  function triggerDownload(filename, content, mime) {
    try {
      const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      return triggerBlobDownload(filename, blob);
    } catch (err) {
      return false;
    }
  }

  function downloadNotebook(kind) {
    return executeRpc('export-json', {}, 9000).then(function (res) {
      if (!res.ok) return;
      const payload = res.result || {};
      const notebook = payload.json;
      if (!notebook || typeof notebook !== 'object') {
        showToast('The notebook could not be exported.', 'error');
        return;
      }
      const base = U.buildNotebookFilename(getNotebookTitle());
      if (kind === 'py') {
        const filename = base.replace(/\.ipynb$/i, '.py');
        const content = U.notebookToPython(notebook);
        if (!triggerDownload(filename, content, 'text/x-python;charset=utf-8')) {
          showToast('The download could not be started.', 'error');
          return;
        }
        showToast('Downloaded ' + filename, 'success', 3000);
      } else {
        const content = JSON.stringify(notebook, null, 1) + '\n';
        if (!triggerDownload(base, content, 'application/x-ipynb+json;charset=utf-8')) {
          showToast('The download could not be started.', 'error');
          return;
        }
        showToast('Downloaded ' + base, 'success', 3000);
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * Layout: turn Kaggle's editor grid into a full-viewport notebook
   * ------------------------------------------------------------------ */

  const IGNORED_TAGS = { SCRIPT: true, STYLE: true, LINK: true, TEMPLATE: true, NOSCRIPT: true, META: true };
  const PORTAL_ROLES = { dialog: true, alertdialog: true, tooltip: true, menu: true, listbox: true, status: true, alert: true };

  function parseGridAreas(value) {
    const rows = [];
    if (!value || value === 'none') return rows;
    const re = /"([^"]*)"|'([^']*)'/g;
    let match;
    while ((match = re.exec(value))) {
      const inner = match[1] !== undefined ? match[1] : match[2];
      const names = String(inner || '').trim().split(/\s+/).filter(function (n) { return n.length > 0; });
      if (names.length) rows.push(names);
    }
    return rows;
  }

  function childAreaName(child, rows, nameMap) {
    if (!child || child.nodeType !== 1) return '';
    let cs;
    try { cs = getComputedStyle(child); } catch (err) { return ''; }
    if (!cs) return '';
    const candidates = [cs.gridArea, cs.gridRowStart, cs.gridColumnStart];
    for (let i = 0; i < candidates.length; i++) {
      const raw = candidates[i];
      if (!raw || raw === 'auto' || raw === 'none') continue;
      const tokens = String(raw).split(/[\s/]+/);
      for (let j = 0; j < tokens.length; j++) {
        const token = tokens[j].trim();
        if (token && nameMap[token]) return token;
      }
    }
    const rowStart = parseInt(cs.gridRowStart, 10);
    const colStart = parseInt(cs.gridColumnStart, 10);
    if (rowStart >= 1 && colStart >= 1) {
      const row = rows[rowStart - 1];
      if (row && row[colStart - 1] && row[colStart - 1] !== '.') return row[colStart - 1];
    }
    return '';
  }

  function findBestLayoutGrid(frame) {
    let best = null;
    let node = frame;
    while (node && node !== document.body && node !== HTML) {
      const parent = node.parentElement;
      if (!parent) break;
      let cs = null;
      try { cs = getComputedStyle(parent); } catch (err) { break; }
      if (cs && cs.display && cs.display.indexOf('grid') !== -1) {
        const rows = parseGridAreas(cs.gridTemplateAreas);
        if (rows.length) {
          const nameMap = {};
          rows.forEach(function (row) {
            row.forEach(function (n) { if (n && n !== '.') nameMap[n] = true; });
          });
          const names = Object.keys(nameMap);
          let knownCount = 0;
          names.forEach(function (n) { if (KNOWN_AREAS[n]) knownCount++; });
          if (knownCount >= 2 || names.length >= 3) {
            let frameChild = null;
            let bannerChild = null;
            const kids = parent.children;
            for (let i = 0; i < kids.length; i++) {
              const child = kids[i];
              const mapped = childAreaName(child, rows, nameMap);
              if (mapped === 'banner' && !bannerChild) bannerChild = child;
              if (child === frame || (child.contains && child.contains(frame))) frameChild = child;
            }
            if (frameChild) {
              const frameArea = childAreaName(frameChild, rows, nameMap);
              if (frameArea !== 'banner') {
                const score = knownCount * 10 + names.length;
                if (!best || score >= best.score) {
                  best = {
                    grid: parent,
                    editorEl: frameChild,
                    bannerEl: bannerChild && bannerChild !== frameChild ? bannerChild : null,
                    score: score
                  };
                }
              }
            }
          }
        }
      }
      node = parent;
    }
    return best;
  }

  function isPortalLike(el) {
    if (!el || !el.getAttribute) return false;
    const role = el.getAttribute('role') || '';
    if (PORTAL_ROLES[role]) return true;
    if (el.getAttribute('aria-modal') === 'true') return true;
    if (ui && ui.root && (el === ui.root || el.contains(ui.root))) return true;
    try {
      if (el.querySelector && el.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) return true;
    } catch (err) { /* ignore */ }
    return false;
  }

  function clearLayoutDom() {
    const nodes = document.querySelectorAll('[data-colab-shell], [data-colab-area], [data-colab-banner], [data-colab-hidden], [data-colab-frame], [data-colab-card]');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      el.removeAttribute('data-colab-shell');
      el.removeAttribute('data-colab-area');
      el.removeAttribute('data-colab-banner');
      el.removeAttribute('data-colab-hidden');
      el.removeAttribute('data-colab-frame');
      el.removeAttribute('data-colab-card');
    }
  }

  function clearLayout() {
    clearLayoutDom();
    HTML.removeAttribute('data-colab-layout');
    HTML.removeAttribute('data-colab-fallback');
    HTML.removeAttribute('data-colab-chrome');
    state.layout = null;
    state.gridEl = null;
    state.layoutReady = false;
  }

  function tagFallbackLayout(frame) {
    state.layout = null;
    state.gridEl = null;
    state.layoutReady = false;
    frame.setAttribute('data-colab-frame', '1');
    frame.setAttribute('data-colab-card', '1');
    let pathNode = frame;
    let p = frame.parentElement;
    while (p && p !== HTML) {
      if (p !== document.body) p.setAttribute('data-colab-shell', 'fill');
      const sibs = p.children;
      for (let i = 0; i < sibs.length; i++) {
        const sib = sibs[i];
        if (sib === pathNode) continue;
        if (IGNORED_TAGS[sib.tagName]) continue;
        if (isPortalLike(sib)) continue;
        sib.setAttribute('data-colab-hidden', '1');
      }
      if (p === document.body) break;
      pathNode = p;
      p = p.parentElement;
    }
    state.layout = { grid: null, editorEl: null, bannerEl: null, cardEl: frame, fallback: true, frame: frame };
    state.layoutReady = true;
    HTML.setAttribute('data-colab-layout', 'on');
    HTML.setAttribute('data-colab-fallback', '1');
    return true;
  }

  function tagLayout(frameArg) {
    if (!isActive()) return false;
    const frame = frameArg || state.frame || findEditorIframe();
    if (!frame) {
      clearLayout();
      return false;
    }
    const found = findBestLayoutGrid(frame);
    clearLayoutDom();
    HTML.removeAttribute('data-colab-fallback');
    if (!found) return tagFallbackLayout(frame);

    const grid = found.grid;
    const editorEl = found.editorEl;
    const bannerEl = found.bannerEl;

    grid.setAttribute('data-colab-shell', 'grid');
    editorEl.setAttribute('data-colab-area', 'editor');
    if (bannerEl && bannerEl !== editorEl) {
      grid.setAttribute('data-colab-banner', '1');
      bannerEl.setAttribute('data-colab-area', 'banner');
    }

    const kids = grid.children;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child === editorEl || child === bannerEl) continue;
      if (IGNORED_TAGS[child.tagName]) continue;
      if (isPortalLike(child)) continue;
      child.setAttribute('data-colab-hidden', '1');
    }

    // Every wrapper between the editor slot and the iframe fills its parent.
    let cur = frame;
    while (cur && cur !== grid) {
      cur.setAttribute('data-colab-shell', 'fill');
      if (cur === editorEl) break;
      cur = cur.parentElement;
    }
    frame.setAttribute('data-colab-frame', '1');

    // Ancestors up to the body fill the card; their non-path children are chrome.
    const ancestors = [];
    let p = grid.parentElement;
    while (p && p !== document.body && p !== HTML) {
      ancestors.push(p);
      if (p.id === 'root') break;
      p = p.parentElement;
    }
    let pathNode = grid;
    for (let i = 0; i < ancestors.length; i++) {
      const anc = ancestors[i];
      anc.setAttribute('data-colab-shell', 'fill');
      const sibs = anc.children;
      for (let j = 0; j < sibs.length; j++) {
        const sib = sibs[j];
        if (sib === pathNode) continue;
        if (IGNORED_TAGS[sib.tagName]) continue;
        if (isPortalLike(sib)) continue;
        sib.setAttribute('data-colab-hidden', '1');
      }
      pathNode = anc;
    }
    const cardEl = ancestors.length ? ancestors[ancestors.length - 1] : grid;
    cardEl.setAttribute('data-colab-card', '1');

    state.layout = { grid: grid, editorEl: editorEl, bannerEl: bannerEl, cardEl: cardEl, fallback: false };
    state.gridEl = grid;
    state.layoutReady = true;
    HTML.setAttribute('data-colab-layout', 'on');
    return true;
  }

  function layoutValid(frame) {
    const L = state.layout;
    if (!L) return false;
    if (!HTML.hasAttribute('data-colab-layout')) return false;
    if (!frame || !frame.isConnected) return false;
    if (L.fallback) {
      if (HTML.getAttribute('data-colab-fallback') !== '1') return false;
      if (L.cardEl !== frame) return false;
      if (frame.getAttribute('data-colab-frame') !== '1') return false;
      if (frame.getAttribute('data-colab-card') !== '1') return false;
      return true;
    }
    if (!L.grid || !L.editorEl) return false;
    if (!L.grid.isConnected || !L.editorEl.isConnected) return false;
    if (state.gridEl !== L.grid) return false;
    if (HTML.hasAttribute('data-colab-fallback')) return false;
    if (!L.editorEl.contains(frame)) return false;
    if (L.editorEl.getAttribute('data-colab-area') !== 'editor') return false;
    if (L.grid.getAttribute('data-colab-shell') !== 'grid') return false;
    if (!L.cardEl || !L.cardEl.isConnected || L.cardEl.getAttribute('data-colab-card') !== '1') return false;
    if (frame.getAttribute('data-colab-frame') !== '1') return false;
    if (L.bannerEl && (!L.bannerEl.isConnected || L.bannerEl.parentElement !== L.grid)) return false;
    const kids = L.grid.children;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child === L.editorEl || child === L.bannerEl) continue;
      if (IGNORED_TAGS[child.tagName]) continue;
      if (isPortalLike(child)) continue;
      if (!child.hasAttribute('data-colab-hidden')) return false;
    }
    return true;
  }

  function syncFrame() {
    if (!isActive()) return;
    const found = findEditorIframe();
    if (!found) {
      if (state.frame) detachFrame();
      if (state.layout) clearLayout();
      return;
    }
    if (found !== state.frame) {
      if (state.frame) detachFrame();
      attachFrame(found);
    }
    if (!layoutValid(found)) tagLayout(found);
  }

  /* ------------------------------------------------------------------ *
   * Memory meter
   * ------------------------------------------------------------------ */

  function updateMeter() {
    /* Colab's toolbar has no page memory meter; keep ours hidden. */
    if (ui && ui.meter) ui.meter.hidden = true;
  }

  /* ------------------------------------------------------------------ *
   * Render & lifecycle
   * ------------------------------------------------------------------ */

  function applyTheme() {
    try {
      HTML.setAttribute('data-colab-theme', U.resolveTheme(state.settings.theme));
    } catch (err) { /* ignore */ }
  }

  function render() {
    if (!state.active || !ui) return;
    updateRuntimeUi();
    syncTitleFromNative(false);
    if (state.openMenu && state.openMenu.source !== 'pill') refreshOpenMenu();
  }

  function applySettings(next) {
    state.settings = next;
    if (!next.enabled) {
      if (state.active) deactivate();
      return;
    }
    applyTheme();
    if (state.active) {
      if (!next.commandPalette && state.modal && state.modal.type === 'palette') closeOverlay();
      render();
      runtimeTick();
    } else {
      evaluateRoute();
    }
  }

  function activate() {
    if (state.active) return;
    if (!state.settings.enabled || !isEditorRoute()) return;
    state.active = true;
    lastPathname = location.pathname || '';
    HTML.setAttribute('data-colab-mode', 'outer');
    applyTheme();
    ensureUi();
    syncFrame();
    render();
    updateMeter();
    runtimeTick();
  }

  function deactivate() {
    if (state.modal) closeOverlay({ restoreFocus: false });
    if (state.openMenu) closeMenu(false);
    state.active = false;
    detachFrame();
    clearLayout();
    destroyUi();
    HTML.removeAttribute('data-colab-layout');
    HTML.removeAttribute('data-colab-fallback');
    HTML.removeAttribute('data-colab-chrome');
    HTML.removeAttribute('data-colab-mode');
    HTML.removeAttribute('data-colab-theme');
  }

  function evaluateRoute() {
    const should = state.settings.enabled && isEditorRoute();
    if (should && !state.active) activate();
    else if (!should && state.active) deactivate();
  }

  /* ------------------------------------------------------------------ *
   * Keyboard, resize & route watching
   * ------------------------------------------------------------------ */

  function onOuterKeydown(event) {
    if (!state.active) return;
    if (event.defaultPrevented || event.isComposing) return;

    if (state.modal) {
      if (event.key === 'Escape' && state.modal.dismissible) {
        event.preventDefault();
        event.stopPropagation();
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
        closeOverlay();
      }
      return;
    }

    if (state.openMenu && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }

    const target = event.target;
    const editable = U.isEditableTarget(target);

    if (state.settings.commandPalette && U.matchShortcut(event, C.SHORTCUTS.PALETTE, IS_MAC)) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      openPalette();
      return;
    }

    if (editable) return;

    if (state.settings.colabShortcuts && U.matchShortcut(event, C.SHORTCUTS.RUN_ALL, IS_MAC)) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      if (hasCells()) performAction('run-all', {});
      else showToast('The notebook is still loading.', 'info', 2400);
      return;
    }

    if (state.settings.colabShortcuts && U.matchShortcut(event, C.SHORTCUTS.SAVE, IS_MAC)) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
      if (!bridgeReady()) {
        showToast('The notebook is still loading.', 'info', 2400);
        return;
      }
      executeRpc('save', {}, 9000).then(function (res) {
        if (res && res.ok) showToast('Notebook saved', 'success', 2200);
      });
    }
  }

  function onWindowResize() {
    if (!state.active) return;
    if (state.openMenu) positionMenu(state.openMenu.anchorEl);
  }

  function handleLocationChange() {
    const path = location.pathname || '';
    if (path === lastPathname) return;
    lastPathname = path;
    evaluateRoute();
  }

  function heartbeat() {
    handleLocationChange();
    if (!state.active) return;
    tickCount += 1;
    syncFrame();
    runtimeTick();
    if (tickCount % 2 === 0) syncTitleFromNative(false);
    if (tickCount % 4 === 0) updateMeter();
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */

  function boot() {
    U.loadSettings(function (loaded) {
      state.settings = loaded;
      systemThemeUnwatch = U.watchSystemTheme(function () {
        if (state.settings.theme === 'system') applyTheme();
      });
      U.onSettingsChanged(function (patch) {
        if (!patch || typeof patch !== 'object') return;
        const next = U.sanitizeSettings(Object.assign({}, state.settings, patch));
        applySettings(next);
      });
      window.addEventListener('message', onWindowMessage);
      window.addEventListener('keydown', onOuterKeydown, true);
      window.addEventListener('resize', onWindowResize);
      window.addEventListener('popstate', handleLocationChange);
      window.addEventListener('hashchange', handleLocationChange);
      document.addEventListener('fullscreenchange', onDocumentFullscreenChange);
      document.addEventListener('webkitfullscreenchange', onDocumentFullscreenChange);
      lastPathname = location.pathname || '';
      evaluateRoute();
      heartTimer = setInterval(heartbeat, 500);
    });
  }

  boot();
})(typeof globalThis !== 'undefined' ? globalThis : this);

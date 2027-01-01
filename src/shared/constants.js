/*
 * Colab Mode for Kaggle — shared constants.
 *
 * Loaded as a classic content script (isolated world) before utils.js and the
 * page-specific scripts. Everything hangs off a single global namespace,
 * `ColabMode`, and never touches the page's MAIN world.
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (root) {
  'use strict';

  const ColabMode = (root.ColabMode = root.ColabMode || {});

  const SETTINGS = Object.freeze({
    enabled: true,
    theme: 'system',
    colabShortcuts: true,
    commandPalette: true,
    showRunButtons: true,
    showCellToolbar: true,
    showAddBar: true,
    tocOpen: false,
    lineNumbers: false,
    compact: false,
    fontSize: 14,
    customCss: ''
  });

  const LIMITS = Object.freeze({
    fontSizeMin: 11,
    fontSizeMax: 18,
    fontSizeDefault: 14,
    customCssMax: 6000
  });

  const THEMES = Object.freeze(['system', 'light', 'dark']);
  const CELL_TYPES = Object.freeze(['code', 'markdown']);

  const SETTING_KEYS = Object.freeze(Object.keys(SETTINGS));

  const CHANNELS = Object.freeze({
    BRIDGE: 'colab-mode:bridge',
    FRAME: 'colab-mode:frame'
  });

  const SOURCES = Object.freeze({
    CONTENT: 'colab-mode-content',
    PAGE: 'colab-mode-page',
    OUTER: 'colab-mode-outer',
    JUPYTER: 'colab-mode-jupyter'
  });

  const PHASES = Object.freeze({
    DISCONNECTED: 'disconnected',
    CONNECTING: 'connecting',
    IDLE: 'idle',
    BUSY: 'busy',
    RESTARTING: 'restarting',
    STOPPING: 'stopping'
  });

  /* Actions the Jupyter bridge understands (MAIN world, RPC). */
  const BRIDGE_ACTIONS = Object.freeze([
    'ping',
    'get-state',
    'get-cell-source',
    'set-cell-source',
    'list-files',
    'download-file',
    'focus-cell',
    'run-cell',
    'run-cell-advance',
    'run-cell-insert',
    'run-all',
    'run-all-above',
    'run-all-below',
    'interrupt',
    'restart',
    'restart-run-all',
    'shutdown',
    'add-cell',
    'delete-cell',
    'move-cell-up',
    'move-cell-down',
    'duplicate-cell',
    'copy-cell',
    'cut-cell',
    'paste-cell-above',
    'paste-cell-below',
    'change-cell-type',
    'clear-cell-output',
    'clear-all-outputs',
    'toggle-cell-output',
    'undo',
    'redo',
    'select-all',
    'save',
    'export-json',
    'set-line-numbers'
  ]);

  /* Runtime controls that should automatically connect a stopped session. */
  const RUNTIME_ACTIONS = Object.freeze([
    'run-cell',
    'run-cell-advance',
    'run-cell-insert',
    'run-all',
    'run-all-above',
    'run-all-below',
    'restart',
    'restart-run-all'
  ]);

  /* Native Kaggle controls used as a fallback when the bridge is unavailable. */
  const NATIVE_TITLES = Object.freeze({
    RUN_CELL: 'Run current cell',
    RUN_ALL: 'Run All',
    STOP_EXECUTION: 'Stop execution',
    ADD_CELL: 'Add cell',
    START_SESSION: 'Start session',
    STOP_SESSION: 'Stop session',
    CUT_CELL: 'Cut cell',
    COPY_CELL: 'Copy cell',
    PASTE_CELL: 'Paste cell'
  });

  const TIMING = Object.freeze({
    optimisticConnectMs: 45000,
    kernelPollMs: 1500,
    iframeScanMs: 1000,
    memoryPollMs: 2000,
    bridgeReadyPollMs: 150,
    bridgeReadyTimeoutMs: 60000,
    toastMs: 3600,
    stateDebounceMs: 120
  });

  /* Colab-style shortcuts handled by the extension itself. */
  const SHORTCUTS = Object.freeze({
    RUN_CELL: 'Mod+Enter',
    RUN_AND_ADVANCE: 'Shift+Enter',
    RUN_AND_INSERT: 'Alt+Enter',
    RUN_ALL: 'Mod+F9',
    PALETTE: 'Mod+Shift+P',
    SAVE: 'Mod+S'
  });

  const KEYBOARD_REFERENCE = Object.freeze([
    {
      group: 'Colab Mode',
      items: [
        { keys: 'Mod+Enter', label: 'Run the current cell' },
        { keys: 'Shift+Enter', label: 'Run the current cell and select the next one' },
        { keys: 'Alt+Enter', label: 'Run the current cell and insert a new one below' },
        { keys: 'Mod+F9', label: 'Run all cells' },
        { keys: 'Mod+Shift+P', label: 'Open the command palette' },
        { keys: 'Mod+S', label: 'Save the notebook' },
        { keys: 'Escape', label: 'Close menus, dialogs and the command palette' }
      ]
    },
    {
      group: 'Cell actions (command mode)',
      items: [
        { keys: 'L', label: 'Toggle line numbers' },
        { keys: 'A / B', label: 'Insert a cell above / below' },
        { keys: 'D, D', label: 'Delete the selected cell' },
        { keys: 'M / Y', label: 'Change the cell to text (Markdown) / code' },
        { keys: 'C / X / V', label: 'Copy / cut / paste the selected cell' },
        { keys: 'Z / Shift+Z', label: 'Undo / redo the last cell action' },
        { keys: 'O', label: 'Toggle the selected cell output' },
        { keys: 'I, I', label: 'Interrupt the kernel' },
        { keys: '0, 0', label: 'Restart the kernel' },
        { keys: 'Arrow keys', label: 'Move between cells' },
        { keys: 'H', label: 'Show the keyboard shortcut reference' }
      ]
    },
    {
      group: 'Editing',
      items: [
        { keys: 'Enter', label: 'Enter edit mode for the selected cell' },
        { keys: 'Escape', label: 'Leave edit mode and return to command mode' },
        { keys: '/', label: 'Open the JupyterLab command palette inside the notebook' }
      ]
    }
  ]);

  const KERNEL_LABELS = Object.freeze({
    disconnected: 'Connect',
    connecting: 'Starting…',
    idle: 'Connected',
    busy: 'Running…',
    restarting: 'Restarting…',
    stopping: 'Stopping…'
  });

  ColabMode.constants = {
    VERSION: '1.0.0',
    NAME: 'Colab Mode for Kaggle',
    SETTINGS,
    LIMITS,
    THEMES,
    CELL_TYPES,
    SETTING_KEYS,
    CHANNELS,
    SOURCES,
    PHASES,
    BRIDGE_ACTIONS,
    RUNTIME_ACTIONS,
    NATIVE_TITLES,
    TIMING,
    SHORTCUTS,
    KEYBOARD_REFERENCE,
    KERNEL_LABELS,
    STORAGE_KEYS: SETTING_KEYS,
    /* Editor routes look like /code/<owner>/<notebook> or /notebooks/<owner>/<notebook>; listing pages such as /code or /code/<owner> are excluded. */
    OUTER_EDITOR_PATH: /^\/(code|notebooks)\/[^/]+\/[^/]+/,
    JUPYTER_HOST: /(^|\.)jupyter-proxy\.kaggle\.net$/i
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);

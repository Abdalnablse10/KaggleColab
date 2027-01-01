/*
 * Colab Mode for Kaggle — JupyterLab bridge (MAIN world).
 *
 * Runs inside the cross-origin JupyterLab iframe on
 * *.jupyter-proxy.kaggle.net where Kaggle exposes `window.jupyterapp`.
 * It speaks a tiny RPC protocol with the isolated-world content script
 * (src/jupyter/jupyter.js) over window.postMessage and drives JupyterLab's
 * own commands / notebook model so that cell tools, shortcuts and the outer
 * Colab-style header behave exactly like JupyterLab.
 *
 * This file is intentionally self-contained: MAIN-world scripts must not leak
 * shared globals into the page, and they cannot see content-script globals.
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function () {
  'use strict';

  if (window.__colabModeBridge) return;
  window.__colabModeBridge = { version: '1.0.0' };

  var CHANNEL = 'colab-mode:bridge';
  var SRC_CONTENT = 'colab-mode-content';
  var SRC_PAGE = 'colab-mode-page';
  var VERSION = '1.0.0';

  var READY_POLL_MS = 150;
  var KERNEL_POLL_MS = 1500;
  var STATE_DEBOUNCE_MS = 120;
  var TOC_DEBOUNCE_MS = 200;

  /* ------------------------------------------------------------------ *
   * State
   * ------------------------------------------------------------------ */

  var app = null; // cached window.jupyterapp
  var boundPanel = null;
  var notebook = null;
  var model = null;
  var sessionContext = null;

  var panelWired = [];
  var modelWired = [];
  var sessionWired = [];

  var readyTimer = null;
  var kernelTimer = null;
  var stateTimer = null;
  var tocTimer = null;
  var lastStateKey = '';
  var lastTocKey = '';
  var disposedPanels = typeof WeakSet === 'function' ? new WeakSet() : null;

  /* ------------------------------------------------------------------ *
   * Messaging
   * ------------------------------------------------------------------ */

  function post(message) {
    try {
      window.postMessage(message, '*');
    } catch (err) {
      /* ignore */
    }
  }

  function emit(event, payload) {
    post({ channel: CHANNEL, source: SRC_PAGE, type: 'event', event: event, payload: payload });
  }

  function respond(id, ok, result, error) {
    post({
      channel: CHANNEL,
      source: SRC_PAGE,
      type: 'response',
      id: id,
      ok: !!ok,
      result: ok ? (result === undefined ? null : result) : null,
      error: ok ? null : (error || 'Unknown bridge error')
    });
  }

  function errorMessage(err) {
    if (!err) return 'Unknown error';
    if (typeof err === 'string') return err;
    if (err.message) return String(err.message);
    try {
      return String(err);
    } catch (e) {
      return 'Unknown error';
    }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.channel !== CHANNEL || data.source !== SRC_CONTENT) return;
    if (data.type === 'request') handleRequest(data);
  });

  function handleRequest(request) {
    var id = request.id;
    var action = request.action;
    var payload = request.payload && typeof request.payload === 'object' ? request.payload : {};
    Promise.resolve()
      .then(function () {
        var handler = handlers[action];
        if (!handler) throw new Error('Unknown bridge action: ' + String(action));
        return handler(payload);
      })
      .then(
        function (result) {
          respond(id, true, result === undefined ? null : result, null);
        },
        function (err) {
          respond(id, false, null, errorMessage(err));
        }
      );
  }

  /* ------------------------------------------------------------------ *
   * JupyterLab discovery
   * ------------------------------------------------------------------ */

  function looksLikeApp(candidate) {
    if (!candidate || typeof candidate !== 'object') return false;
    try {
      return !!(candidate.shell && typeof candidate.shell === 'object' &&
        candidate.commands && typeof candidate.commands === 'object');
    } catch (err) {
      return false;
    }
  }

  function getApp() {
    if (app) {
      try {
        if (looksLikeApp(app)) return app;
      } catch (err) {
        app = null;
      }
    }
    // Notebook 7 / JupyterLab builds expose the application under different
    // globals; probe the known names and accept the first usable shape.
    var names = ['jupyterapp', 'jupyterlab', 'jupyter', '__jupyterapp__', 'jupyterApp'];
    var fallback = null;
    for (var i = 0; i < names.length; i++) {
      var candidate = null;
      try {
        candidate = window[names[i]] || null;
      } catch (err) {
        candidate = null;
      }
      if (!candidate || typeof candidate !== 'object') continue;
      if (looksLikeApp(candidate)) {
        app = candidate;
        return app;
      }
      if (!fallback) {
        try {
          if (candidate.shell) fallback = candidate;
        } catch (err) { /* ignore */ }
      }
    }
    app = fallback;
    return app;
  }

  function isDisposed(widget) {
    if (!widget) return true;
    try {
      if (typeof widget.isDisposed === 'function') return !!widget.isDisposed();
      return !!widget.isDisposed;
    } catch (err) {
      return true;
    }
  }

  function isNotebookPanel(widget) {
    if (!widget || isDisposed(widget)) return false;
    try {
      var content = widget.content;
      return !!(content && content.model && content.model.cells && typeof content.activeCellIndex === 'number' && typeof content.select === 'function');
    } catch (err) {
      return false;
    }
  }

  function findNotebookPanel() {
    var lab = getApp();
    if (!lab || !lab.shell) return null;

    var current = null;
    try {
      current = lab.shell.currentWidget;
    } catch (err) {
      current = null;
    }
    if (isNotebookPanel(current)) return current;

    try {
      var iterator = lab.shell.widgets('main');
      if (iterator) {
        for (var step = iterator.next(); !step.done; step = iterator.next()) {
          if (isNotebookPanel(step.value)) return step.value;
        }
      }
    } catch (err) {
      /* ignore */
    }

    // Last resort: scan every widget attached to the application shell.
    try {
      var all = lab.shell.widgets ? lab.shell.widgets() : null;
      if (all) {
        for (var any = all.next(); !any.done; any = all.next()) {
          if (isNotebookPanel(any.value)) return any.value;
        }
      }
    } catch (err) {
      /* ignore */
    }
    return null;
  }

  function activatePanel() {
    var lab = getApp();
    if (!lab || !lab.shell || !boundPanel) return;
    try {
      if (lab.shell.currentWidget !== boundPanel && typeof lab.shell.activateById === 'function') {
        lab.shell.activateById(boundPanel.id);
      }
    } catch (err) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------------ *
   * Signal wiring
   * ------------------------------------------------------------------ */

  function wire(bucket, signal, handler) {
    if (!signal || typeof signal.connect !== 'function') return false;
    try {
      signal.connect(handler);
      bucket.push([signal, handler]);
      return true;
    } catch (err) {
      return false;
    }
  }

  // Listen to either a Lumino signal (JupyterLab 3-style `.connect`) or a
  // callback property (JupyterLab 4+: `future.onIOPub = fn`,
  // `comm.onMsg = fn`, `comm.onClose = fn`). The callback properties are plain
  // functions on the instance/prototype, not signals, so `wire()` alone never
  // receives kernel IOPub or comm messages on current JupyterLab.
  function listen(bucket, target, prop, handler) {
    if (!target || !prop) return false;
    var current;
    try {
      current = target[prop];
    } catch (err) {
      return false;
    }
    if (current && typeof current.connect === 'function') {
      return wire(bucket, current, handler);
    }
    // JupyterLab 4 comm handlers start with `onMsg`/`onClose` === undefined
    // (the instance has getters/setters backed by private fields), so accept
    // nullish callback properties as well. Only reject values that are neither
    // nullish nor callable.
    if (current != null && typeof current !== 'function') return false;
    try {
      var previous = current;
      var wrapper = function () {
        var args = arguments;
        var result;
        if (typeof previous === 'function') {
          try {
            result = previous.apply(this, args);
          } catch (err) {
            /* keep our listener running even if an earlier callback fails */
          }
        }
        try {
          handler.apply(this, args);
        } catch (err) {
          /* ignore */
        }
        return result;
      };
      target[prop] = wrapper;
      if (target[prop] !== wrapper) return false;
      bucket.push({ target: target, prop: prop, previous: previous, wrapper: wrapper });
      return true;
    } catch (err) {
      return false;
    }
  }

  function unwire(bucket) {
    for (var i = 0; i < bucket.length; i++) {
      var entry = bucket[i];
      try {
        if (Array.isArray(entry)) {
          entry[0].disconnect(entry[1]);
        } else if (entry && entry.target) {
          if (entry.target[entry.prop] === entry.wrapper) {
            entry.target[entry.prop] = entry.previous;
          }
        }
      } catch (err) {
        /* ignore */
      }
    }
    bucket.length = 0;
  }

  function wireModel() {
    unwire(modelWired);
    if (!model) return;
    wire(modelWired, model.contentChanged, onModelChanged);
    try {
      if (model.cells && model.cells.changed) wire(modelWired, model.cells.changed, onModelChanged);
    } catch (err) {
      /* ignore */
    }
  }

  function wireSession() {
    unwire(sessionWired);
    if (!sessionContext) return;
    wire(sessionWired, sessionContext.kernelChanged, onKernelSignal);
    wire(sessionWired, sessionContext.statusChanged, onKernelSignal);
    wire(sessionWired, sessionContext.connectionStatusChanged, onKernelSignal);
    wire(sessionWired, sessionContext.sessionChanged, onKernelSignal);
    wire(sessionWired, sessionContext.propertyChanged, onKernelSignal);
  }

  function onKernelSignal() {
    scheduleState(0);
  }

  function onModelChanged() {
    scheduleState(STATE_DEBOUNCE_MS);
    scheduleToc();
  }

  function onActiveCellChanged() {
    scheduleState(0);
  }

  function onModelReplaced() {
    try {
      model = notebook.model;
    } catch (err) {
      model = null;
    }
    wireModel();
    scheduleState(STATE_DEBOUNCE_MS);
    scheduleToc();
  }

  function onPanelDisposed() {
    if (boundPanel && disposedPanels) {
      try {
        disposedPanels.add(boundPanel);
      } catch (err) {
        /* ignore */
      }
    }
    detachPanel();
    ensureReadyTimer();
  }

  /* ------------------------------------------------------------------ *
   * Panel lifecycle
   * ------------------------------------------------------------------ */

  function ensureReadyTimer() {
    if (readyTimer) return;
    readyTimer = setInterval(tickReady, READY_POLL_MS);
  }

  function ensureKernelTimer() {
    if (kernelTimer) return;
    kernelTimer = setInterval(tickKernel, KERNEL_POLL_MS);
  }

  function tickReady() {
    var lab = getApp();
    if (!lab) return;
    var panel = findNotebookPanel();
    if (!panel) return;
    if (panel !== boundPanel) bindPanel(panel);
    if (readyTimer) {
      clearInterval(readyTimer);
      readyTimer = null;
    }
    ensureKernelTimer();
  }

  function tickKernel() {
    installDownloadCompat();
    if (!boundPanel || isDisposed(boundPanel) || isDisposed(notebook)) {
      detachPanel();
      ensureReadyTimer();
      return;
    }
    var panel = findNotebookPanel();
    if (panel && panel !== boundPanel) {
      bindPanel(panel);
      return;
    }
    scheduleState(0);
  }

  function bindPanel(panel) {
    detachPanel(true);

    boundPanel = panel;
    notebook = panel.content;
    try {
      model = notebook.model;
    } catch (err) {
      model = null;
    }
    try {
      sessionContext = panel.sessionContext || notebook.sessionContext || null;
    } catch (err) {
      sessionContext = null;
    }

    wire(panelWired, notebook.activeCellChanged, onActiveCellChanged);
    wire(panelWired, notebook.modelChanged, onModelReplaced);
    wire(panelWired, notebook.selectionChanged, onActiveCellChanged);
    try {
      if (panel.disposed) wire(panelWired, panel.disposed, onPanelDisposed);
    } catch (err) {
      /* ignore */
    }
    wireModel();
    wireSession();

    lastStateKey = '';
    lastTocKey = '';
    installDownloadCompat();

    var state = buildState();
    emit('ready', { ready: true, version: VERSION, state: state });
    emit('state', state);
    emitToc(true);
  }

  function detachPanel(silent) {
    var wasBound = !!boundPanel;
    unwire(panelWired);
    unwire(modelWired);
    unwire(sessionWired);
    boundPanel = null;
    notebook = null;
    model = null;
    sessionContext = null;
    lastStateKey = '';
    lastTocKey = '';
    if (stateTimer) {
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    if (tocTimer) {
      clearTimeout(tocTimer);
      tocTimer = null;
    }
    if (wasBound && !silent) {
      emit('ready', { ready: false, version: VERSION });
      emit('state', {
        ready: false,
        kernel: { status: '', connection: 'disconnected', phase: 'disconnected', name: '', displayName: '', language: '', hasKernel: false },
        cellCount: 0,
        activeIndex: -1,
        cells: [],
        lineNumbers: false
      });
    }
  }

  /* ------------------------------------------------------------------ *
   * State snapshots
   * ------------------------------------------------------------------ */

  function cellCount() {
    try {
      return notebook && notebook.model && notebook.model.cells ? notebook.model.cells.length : 0;
    } catch (err) {
      return 0;
    }
  }

  function safeActiveIndex() {
    try {
      var idx = notebook ? notebook.activeCellIndex : -1;
      return typeof idx === 'number' ? idx : -1;
    } catch (err) {
      return -1;
    }
  }

  function getCellModel(index) {
    try {
      return notebook.model.cells.get(index) || null;
    } catch (err) {
      return null;
    }
  }

  function cellSource(cellModel) {
    if (!cellModel) return '';
    try {
      var shared = cellModel.sharedModel;
      if (shared) {
        if (typeof shared.getSource === 'function') return String(shared.getSource() || '');
        if (typeof shared.source === 'string') return shared.source;
      }
      if (typeof cellModel.source === 'string') return cellModel.source;
      var json = typeof cellModel.toJSON === 'function' ? cellModel.toJSON() : null;
      if (json && json.source != null) return Array.isArray(json.source) ? json.source.join('') : String(json.source);
    } catch (err) {
      /* ignore */
    }
    return '';
  }

  function summarizeCells() {
    var out = [];
    var total = cellCount();
    for (var i = 0; i < total; i++) {
      var cell = getCellModel(i);
      if (!cell) continue;
      var type = '';
      var executionCount = null;
      var executionState = '';
      try {
        type = cell.type || '';
        if (type === 'code') {
          executionCount = typeof cell.executionCount === 'number' ? cell.executionCount : null;
          executionState = cell.executionState || '';
        }
      } catch (err) {
        /* ignore */
      }
      out.push({
        index: i,
        type: type,
        executionCount: executionCount,
        executionState: executionState,
        source: type === 'code' ? cellSource(cell) : ''
      });
    }
    return out;
  }

  function getKernelInfo() {
    var status = '';
    var connection = 'disconnected';
    var name = '';
    var displayName = '';
    var language = '';
    var hasKernel = false;

    try {
      if (sessionContext) {
        var session = sessionContext.session || null;
        var kernel = session && session.kernel ? session.kernel : null;
        if (kernel) {
          hasKernel = true;
          status = kernel.status || '';
          connection = kernel.connectionStatus || 'connecting';
          name = kernel.name || '';
          try {
            var info = kernel.info;
            language = (info && info.language_info && info.language_info.name) || '';
          } catch (err) {
            language = '';
          }
        }
        displayName = sessionContext.kernelDisplayName || '';
      }
    } catch (err) {
      /* ignore */
    }

    var phase;
    if (!hasKernel) {
      phase = 'disconnected';
    } else {
      phase = phaseFromKernel(status, connection);
    }
    try {
      if (sessionContext && hasKernel) {
        if (sessionContext.isRestarting) phase = 'restarting';
        else if (sessionContext.isTerminating) phase = 'stopping';
      }
    } catch (err) {
      /* ignore */
    }

    return {
      status: status,
      connection: connection,
      phase: phase,
      name: name,
      displayName: displayName || name,
      language: language,
      hasKernel: hasKernel
    };
  }

  function phaseFromKernel(status, connection) {
    var s = String(status || '').toLowerCase();
    var c = String(connection || '').toLowerCase();
    if (c === 'disconnected') return 'disconnected';
    switch (s) {
      case 'idle':
        return 'idle';
      case 'busy':
        return 'busy';
      case 'starting':
        return 'connecting';
      case 'autorestarting':
      case 'restarting':
        return 'restarting';
      case 'stopping':
      case 'terminating':
        return 'stopping';
      case 'dead':
        return 'disconnected';
      case '':
        return c === 'connected' ? 'idle' : 'connecting';
      default:
        return c === 'connected' ? 'idle' : 'connecting';
    }
  }

  function isLineNumbersOn() {
    var lab = getApp();
    try {
      if (lab && lab.commands && typeof lab.commands.isToggled === 'function') {
        return !!lab.commands.isToggled('notebook:toggle-all-cell-line-numbers');
      }
    } catch (err) {
      /* ignore */
    }
    return false;
  }

  function buildState() {
    var kernel = getKernelInfo();
    var cells = summarizeCells();
    var path = '';
    try {
      if (boundPanel && boundPanel.context && boundPanel.context.path) path = String(boundPanel.context.path);
    } catch (err) {
      path = '';
    }
    return {
      ready: !!notebook,
      path: path,
      kernel: kernel,
      cellCount: cells.length,
      activeIndex: safeActiveIndex(),
      cells: cells,
      lineNumbers: isLineNumbersOn()
    };
  }

  function scheduleState(delay) {
    if (stateTimer) {
      if (delay > 0) return; // keep the pending (debounced) emission
      clearTimeout(stateTimer);
      stateTimer = null;
    }
    if (!delay) {
      emitState(false);
      return;
    }
    stateTimer = setTimeout(function () {
      stateTimer = null;
      emitState(false);
    }, delay);
  }

  function emitState(force) {
    if (!notebook) return;
    var state = buildState();
    var key;
    try {
      key = JSON.stringify(state);
    } catch (err) {
      key = '';
    }
    if (!force && key && key === lastStateKey) return;
    lastStateKey = key;
    emit('state', state);
  }

  /* ------------------------------------------------------------------ *
   * Table of contents
   * ------------------------------------------------------------------ */

  function stripInline(text) {
    var s = String(text == null ? '' : text);
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    s = s.replace(/`([^`]*)`/g, '$1');
    s = s.replace(/(\*\*|__)(.*?)\1/g, '$2');
    s = s.replace(/(\*|_)(.*?)\1/g, '$2');
    s = s.replace(/~~(.*?)~~/g, '$1');
    s = s.replace(/<[^>]+>/g, '');
    s = s.replace(/\\([\\`*_{}\[\]()#+\-.!])/g, '$1');
    return s.replace(/\s+/g, ' ').trim();
  }

  function extractHeadings(cells) {
    var out = [];
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i];
      if (!cell || cell.type !== 'markdown') continue;
      var lines = String(cell.source || '').replace(/\r\n?/g, '\n').split('\n');
      var inFence = false;
      var fenceChar = '';
      var fenceLen = 0;
      for (var li = 0; li < lines.length; li++) {
        var line = lines[li];
        var fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fence) {
          var ch = fence[1].charAt(0);
          if (!inFence) {
            inFence = true;
            fenceChar = ch;
            fenceLen = fence[1].length;
          } else if (ch === fenceChar && fence[1].length >= fenceLen) {
            inFence = false;
          }
          continue;
        }
        if (inFence) continue;
        var m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (!m) continue;
        var text = stripInline(m[2]);
        if (!text) continue;
        out.push({ cellIndex: i, line: li, level: m[1].length, text: text });
      }
    }
    return out;
  }

  function buildToc() {
    var cells = [];
    var total = cellCount();
    for (var i = 0; i < total; i++) {
      var cell = getCellModel(i);
      if (!cell) continue;
      var type = '';
      try {
        type = cell.type || '';
      } catch (err) {
        type = '';
      }
      cells.push({ type: type, source: type === 'markdown' ? cellSource(cell) : '' });
    }
    return extractHeadings(cells);
  }

  function scheduleToc() {
    if (tocTimer) clearTimeout(tocTimer);
    tocTimer = setTimeout(function () {
      tocTimer = null;
      emitToc(false);
    }, TOC_DEBOUNCE_MS);
  }

  function emitToc(force) {
    if (!notebook) return;
    var items = buildToc();
    var key;
    try {
      key = JSON.stringify(items);
    } catch (err) {
      key = '';
    }
    if (!force && key && key === lastTocKey) return;
    lastTocKey = key;
    emit('toc', { items: items });
  }

  /* ------------------------------------------------------------------ *
   * Command helpers
   * ------------------------------------------------------------------ */

  function execCommand(id, args) {
    var lab = getApp();
    if (!lab || !lab.commands) return Promise.reject(new Error('JupyterLab is not ready yet.'));
    try {
      var result = lab.commands.execute(id, args || {});
      return Promise.resolve(result);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** Start a command and return immediately; failures surface as error events. */
  function fire(id, args) {
    execCommand(id, args).catch(function (err) {
      emit('error', { action: id, message: errorMessage(err) });
    });
  }

  function hasKernel() {
    var info = getKernelInfo();
    return !!(info.hasKernel && info.connection !== 'disconnected');
  }

  /**
   * Resolve an explicit cell index, or the active cell when omitted.
   * Returns -1 when the index does not exist / the notebook is empty.
   */
  function pickIndex(payload) {
    var total = cellCount();
    if (total <= 0) return -1;
    var value = payload ? payload.index : undefined;
    if (typeof value === 'number' && isFinite(value)) {
      var idx = Math.trunc(value);
      if (idx < 0 || idx >= total) return -1;
      return idx;
    }
    var active = safeActiveIndex();
    if (active < 0 || active >= total) return 0;
    return active;
  }

  function requireIndex(payload) {
    var idx = pickIndex(payload);
    if (idx < 0) throw new Error('That cell no longer exists.');
    return idx;
  }

  /** Make `index` the single active + selected cell. */
  function selectCell(index) {
    if (!notebook) return false;
    var total = cellCount();
    if (index < 0 || index >= total) return false;
    activatePanel();
    try {
      if (typeof notebook.deselectAll === 'function') notebook.deselectAll();
      if (notebook.activeCellIndex !== index) notebook.activeCellIndex = index;
      var widget = notebook.widgets ? notebook.widgets[index] : null;
      if (widget && typeof notebook.select === 'function') notebook.select(widget);
      return true;
    } catch (err) {
      return false;
    }
  }

  function requireCell(payload) {
    var idx = requireIndex(payload);
    selectCell(idx);
    return idx;
  }

  /**
   * Resolve an explicit cell index without changing focus/selection.
   * Used by source synchronisation so typing into a form never steals focus.
   */
  function explicitIndex(payload) {
    var value = payload ? payload.index : undefined;
    if (typeof value !== 'number' || !isFinite(value)) return -1;
    var idx = Math.trunc(value);
    var total = cellCount();
    if (idx < 0 || idx >= total) return -1;
    return idx;
  }

  function setCellSource(index, source) {
    var cell = getCellModel(index);
    if (!cell) throw new Error('That cell no longer exists.');
    var text = String(source == null ? '' : source);
    try {
      if (cell.sharedModel && typeof cell.sharedModel.setSource === 'function') {
        cell.sharedModel.setSource(text);
        return;
      }
    } catch (err) {
      /* try the next strategy */
    }
    try {
      if (typeof cell.setSource === 'function') {
        cell.setSource(text);
        return;
      }
    } catch (err) {
      /* try the next strategy */
    }
    try {
      if (cell.sharedModel) cell.sharedModel.source = text;
      else cell.source = text;
      return;
    } catch (err) {
      /* fall through */
    }
    try {
      if (typeof cell.source === 'string') {
        cell.source = text;
        return;
      }
    } catch (err) {
      /* ignore */
    }
    throw new Error('Could not update the cell source.');
  }

  function cellTypeAt(index) {
    var cell = getCellModel(index);
    try {
      return cell ? cell.type || '' : '';
    } catch (err) {
      return '';
    }
  }

  function delay(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  /* ------------------------------------------------------------------ *
   * RPC handlers
   * ------------------------------------------------------------------ */

  var handlers = {
    ping: function () {
      return { ready: !!notebook, version: VERSION, panelFound: !!notebook };
    },

    'get-state': function () {
      if (!notebook) throw new Error('The notebook is still loading.');
      return Object.assign(buildState(), { toc: buildToc() });
    },

    'get-cell-source': function (payload) {
      if (!notebook) throw new Error('The notebook is still loading.');
      var idx = explicitIndex(payload);
      if (idx < 0) throw new Error('That cell no longer exists.');
      var cell = getCellModel(idx);
      if (!cell) throw new Error('That cell no longer exists.');
      return { index: idx, type: cellTypeAt(idx), source: cellSource(cell) };
    },

    'set-cell-source': function (payload) {
      if (!notebook) throw new Error('The notebook is still loading.');
      var idx = explicitIndex(payload);
      if (idx < 0) throw new Error('That cell no longer exists.');
      if (!payload || typeof payload.source !== 'string') throw new Error('Missing cell source.');
      var cell = getCellModel(idx);
      if (!cell) throw new Error('That cell no longer exists.');
      if (cellSource(cell) !== payload.source) {
        setCellSource(idx, payload.source);
      }
      scheduleState(0);
      return { index: idx, source: cellSource(getCellModel(idx)) };
    },

    'focus-cell': function (payload) {
      var idx = requireIndex(payload);
      focusCell(idx);
      return { focused: true, index: idx };
    },

    'run-cell': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:run-cell');
      return { queued: true, index: idx };
    },

    'run-cell-advance': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:run-cell-and-select-next');
      return { queued: true, index: idx };
    },

    'run-cell-insert': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:run-cell-and-insert-below');
      return { queued: true, index: idx };
    },

    'run-all': function () {
      if (cellCount() <= 0) throw new Error('The notebook has no cells to run.');
      activatePanel();
      fire('notebook:run-all-cells');
      return { queued: true };
    },

    'run-all-above': function (payload) {
      requireCell(payload);
      fire('notebook:run-all-above');
      return { queued: true };
    },

    'run-all-below': function (payload) {
      requireCell(payload);
      fire('notebook:run-all-below');
      return { queued: true };
    },

    interrupt: function () {
      if (!hasKernel()) throw new Error('No runtime is connected.');
      activatePanel();
      fire('notebook:interrupt-kernel');
      return { queued: true };
    },

    restart: function () {
      if (!getKernelInfo().hasKernel) throw new Error('No runtime is connected.');
      activatePanel();
      fire('notebook:restart-kernel');
      return { queued: true };
    },

    'restart-run-all': function () {
      if (!getKernelInfo().hasKernel) throw new Error('No runtime is connected.');
      if (cellCount() <= 0) throw new Error('The notebook has no cells to run.');
      activatePanel();
      fire('notebook:restart-run-all');
      return { queued: true };
    },

    shutdown: function () {
      if (!getKernelInfo().hasKernel) throw new Error('No runtime is connected.');
      activatePanel();
      fire('notebook:shutdown-kernel');
      return { queued: true };
    },

    'add-cell': function (payload) {
      return addCell(payload);
    },

    'delete-cell': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:delete-cell');
      return { queued: true, index: idx };
    },

    'move-cell-up': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:move-cell-up');
      return { queued: true, index: idx };
    },

    'move-cell-down': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:move-cell-down');
      return { queued: true, index: idx };
    },

    'duplicate-cell': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:duplicate-below');
      return { queued: true, index: idx };
    },

    'copy-cell': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:copy-cell');
      return { queued: true, index: idx };
    },

    'cut-cell': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:cut-cell');
      return { queued: true, index: idx };
    },

    'paste-cell-above': function (payload) {
      if (cellCount() <= 0) throw new Error('Add a cell before pasting.');
      requireCell(payload);
      fire('notebook:paste-cell-above');
      return { queued: true };
    },

    'paste-cell-below': function (payload) {
      if (cellCount() <= 0) throw new Error('Add a cell before pasting.');
      requireCell(payload);
      fire('notebook:paste-cell-below');
      return { queued: true };
    },

    'change-cell-type': function (payload) {
      var type = payload.type === 'markdown' ? 'markdown' : (payload.type === 'code' ? 'code' : null);
      if (!type) throw new Error('Unsupported cell type.');
      var idx = requireCell(payload);
      var before = cellTypeAt(idx);
      if (before === type) return { changed: false, index: idx, type: type };
      var command = type === 'markdown' ? 'notebook:change-cell-to-markdown' : 'notebook:change-cell-to-code';
      return execCommand(command).then(function () {
        return { changed: true, index: idx, type: type };
      });
    },

    'clear-cell-output': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:clear-cell-output');
      return { queued: true, index: idx };
    },

    'clear-all-outputs': function () {
      activatePanel();
      fire('notebook:clear-all-cell-outputs');
      return { queued: true };
    },

    'toggle-cell-output': function (payload) {
      var idx = requireCell(payload);
      fire('notebook:toggle-cell-outputs');
      return { queued: true, index: idx };
    },

    undo: function () {
      activatePanel();
      fire('notebook:undo-cell-action');
      return { queued: true };
    },

    redo: function () {
      activatePanel();
      fire('notebook:redo-cell-action');
      return { queued: true };
    },

    'select-all': function () {
      activatePanel();
      fire('notebook:select-all');
      return { queued: true };
    },

    save: function () {
      fire('docmanager:save');
      return { queued: true };
    },

    'export-json': function () {
      if (!notebook || !model) throw new Error('The notebook is still loading.');
      var json;
      try {
        json = typeof model.toJSON === 'function' ? model.toJSON() : null;
      } catch (err) {
        json = null;
      }
      if (!json) throw new Error('The notebook could not be exported.');
      var path = '';
      try {
        path = boundPanel && boundPanel.context ? String(boundPanel.context.path || '') : '';
      } catch (err) {
        path = '';
      }
      return { json: json, path: path };
    },

    'ui-command': function (payload) {
      var id = payload && typeof payload.command === 'string' ? payload.command : '';
      var allowed = { 'documentsearch:start': true };
      if (!id || !allowed[id]) return { queued: false, unavailable: true };
      var lab = getApp();
      if (!lab || !lab.commands || typeof lab.commands.execute !== 'function') {
        return { queued: false, unavailable: true, command: id };
      }
      try {
        var args = payload && payload.args && typeof payload.args === 'object' ? payload.args : {};
        return Promise.resolve(lab.commands.execute(id, args)).then(
          function () { return { queued: true, command: id }; },
          function () { return { queued: false, unavailable: true, command: id }; }
        );
      } catch (err) {
        return { queued: false, unavailable: true, command: id };
      }
    },

    'set-line-numbers': function (payload) {
      var wanted = !!payload.enabled;
      var lab = getApp();
      activatePanel();
      var current = isLineNumbersOn();
      if (current === wanted) {
        return { lineNumbers: current, changed: false };
      }
      if (!lab || !lab.commands) throw new Error('JupyterLab is not ready yet.');
      return execCommand('notebook:toggle-all-cell-line-numbers').then(function () {
        return { lineNumbers: isLineNumbersOn(), changed: true };
      });
    },

    'list-files': function (payload) {
      return listWorkingFiles(payload ? payload.path : '');
    },

    'download-file': function (payload) {
      return downloadWorkingFile(payload ? payload.path : '');
    }
  };

  function focusCell(index) {
    if (!selectCell(index)) throw new Error('That cell no longer exists.');
    try {
      if (typeof notebook.scrollToItem === 'function') {
        Promise.resolve(notebook.scrollToItem(index)).catch(function () {});
      }
    } catch (err) {
      /* ignore */
    }
    try {
      var widget = notebook.widgets ? notebook.widgets[index] : null;
      if (widget && widget.node && typeof widget.node.scrollIntoView === 'function') {
        widget.node.scrollIntoView({ block: 'nearest' });
      }
    } catch (err) {
      /* ignore */
    }
  }

  async function addCell(payload) {
    if (!notebook) throw new Error('The notebook is still loading.');
    var type = payload.type === 'markdown' ? 'markdown' : 'code';
    var where = payload.where === 'above' ? 'above' : 'below';
    activatePanel();

    var total = cellCount();
    if (total === 0) {
      var shared = model && model.sharedModel;
      if (!shared || typeof shared.insertCell !== 'function') throw new Error('Could not add a cell to this notebook.');
      shared.insertCell(0, {
        cell_type: type === 'markdown' ? 'markdown' : 'code',
        source: '',
        metadata: type === 'code' ? { trusted: true } : {}
      });
      await delay(40);
      selectCell(0);
      if (type === 'markdown') {
        try {
          await execCommand('notebook:enter-edit-mode');
        } catch (err) {
          /* optional */
        }
      }
      return { index: 0, type: type, where: where };
    }

    var anchor = pickIndex(payload);
    if (anchor < 0) anchor = where === 'above' ? 0 : total - 1;
    selectCell(anchor);
    await execCommand(where === 'above' ? 'notebook:insert-cell-above' : 'notebook:insert-cell-below');
    var inserted = where === 'above' ? anchor : anchor + 1;
    var maxIndex = cellCount() - 1;
    if (inserted > maxIndex) inserted = Math.max(0, maxIndex);

    if (type === 'markdown') {
      selectCell(inserted);
      try {
        await execCommand('notebook:change-cell-to-markdown');
      } catch (err) {
        /* ignore: cell stays code */
      }
      // Colab drops you straight into typing in new text cells.
      try {
        await execCommand('notebook:enter-edit-mode');
      } catch (err) {
        /* optional */
      }
    } else {
      try {
        await execCommand('notebook:enter-edit-mode');
      } catch (err) {
        /* optional */
      }
    }
    return { index: inserted, type: type, where: where };
  }

  /* ------------------------------------------------------------------ *
   * Working directory files (/kaggle/working)
   * ------------------------------------------------------------------ */

  var WORKING_ROOT = '/kaggle/working';
  var MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
  var LIST_HELPER_TIMEOUT_MS = 60000;
  var READ_HELPER_TIMEOUT_MS = 120000;
  var DOWNLOAD_COMM_TIMEOUT_MS = 60000;

  function normalizeWorkingPath(input) {
    var raw = input == null ? '' : String(input);
    if (raw.indexOf('\0') !== -1) throw new Error('Invalid path.');
    var value = raw.trim();
    if (!value || value === '.' || value === './') return WORKING_ROOT;
    value = value.replace(/\\/g, '/');
    if (value.charAt(0) !== '/') value = '/' + value;
    if (value === WORKING_ROOT || value === WORKING_ROOT + '/') return WORKING_ROOT;
    var parts = value.split('/');
    var segments = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') throw new Error('Path escapes /kaggle/working.');
      segments.push(part);
    }
    if (segments.length < 2 || segments[0] !== 'kaggle' || segments[1] !== 'working') {
      throw new Error('Path is outside /kaggle/working.');
    }
    return '/' + segments.join('/');
  }

  function workingRelative(path) {
    if (path === WORKING_ROOT) return '';
    return path.slice(WORKING_ROOT.length + 1);
  }

  function basenameOf(path) {
    var rel = workingRelative(path);
    if (!rel) return 'working';
    var idx = rel.lastIndexOf('/');
    return idx >= 0 ? rel.slice(idx + 1) : rel;
  }

  function sanitizeDownloadName(name, fallback) {
    var raw = name == null ? '' : String(name);
    raw = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return raw || fallback || 'download';
  }

  function downloadNameFor(name, path) {
    var fallback = basenameOf(path);
    var raw = name == null ? '' : String(name).replace(/\\/g, '/');
    var idx = raw.lastIndexOf('/');
    if (idx >= 0) raw = raw.slice(idx + 1);
    return sanitizeDownloadName(raw, fallback);
  }

  function toEpochMs(value) {
    if (value == null || value === '') return 0;
    if (typeof value === 'number' && isFinite(value)) {
      if (value <= 0) return 0;
      return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
    }
    var str = String(value).trim();
    if (!str) return 0;
    if (/^\d+(\.\d+)?$/.test(str)) return toEpochMs(Number(str));
    var parsed = Date.parse(str);
    return isFinite(parsed) ? parsed : 0;
  }

  var MIME_TYPES = {
    torrent: 'application/x-bittorrent',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json',
    ipynb: 'application/x-ipynb+json',
    html: 'text/html',
    htm: 'text/html',
    css: 'text/css',
    js: 'text/javascript',
    py: 'text/x-python',
    zip: 'application/zip',
    gz: 'application/gzip',
    tar: 'application/x-tar',
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    bin: 'application/octet-stream',
    pt: 'application/octet-stream',
    pth: 'application/octet-stream',
    onnx: 'application/octet-stream'
  };

  function guessMime(name) {
    var m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    if (!m) return 'application/octet-stream';
    return MIME_TYPES[m[1].toLowerCase()] || 'application/octet-stream';
  }

  function bytesToBase64(bytes) {
    var chunk = 0x8000;
    var binary = '';
    for (var i = 0; i < bytes.length; i += chunk) {
      var slice = bytes.subarray ? bytes.subarray(i, i + chunk) : bytes.slice(i, i + chunk);
      binary += String.fromCharCode.apply(null, slice);
    }
    return window.btoa(binary);
  }

  function textToBase64(text) {
    var str = String(text == null ? '' : text);
    if (typeof TextEncoder === 'function') return bytesToBase64(new TextEncoder().encode(str));
    return window.btoa(unescape(encodeURIComponent(str)));
  }

  function base64ByteLength(b64) {
    var clean = String(b64 || '').replace(/\s+/g, '');
    if (!clean) return 0;
    var padding = 0;
    if (clean.charAt(clean.length - 1) === '=') padding++;
    if (clean.length > 1 && clean.charAt(clean.length - 2) === '=') padding++;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  }

  function base64ToBytes(b64) {
    var clean = String(b64 || '').replace(/\s+/g, '');
    var binary;
    try {
      binary = window.atob(clean);
    } catch (err) {
      throw new Error('The file data is not valid base64.');
    }
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function cleanBase64(data) {
    var clean = String(data == null ? '' : data).replace(/\s+/g, '');
    if (clean && (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1)) {
      throw new Error('The file data is not valid base64.');
    }
    return clean;
  }

  function childWorkingPath(parentPath, name) {
    if (!name || name === '.' || name === '..') return '';
    if (name.indexOf('/') !== -1 || name.indexOf('\\') !== -1) return '';
    return parentPath === WORKING_ROOT ? WORKING_ROOT + '/' + name : parentPath + '/' + name;
  }

  function normalizeEntries(rawEntries, parentPath) {
    var out = [];
    var list = Array.isArray(rawEntries) ? rawEntries : [];
    for (var i = 0; i < list.length; i++) {
      var raw = list[i];
      if (!raw || typeof raw !== 'object') continue;
      var name = raw.name != null ? String(raw.name) : '';
      if (!name && raw.path != null) {
        name = String(raw.path).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
      }
      var childPath = childWorkingPath(parentPath, name);
      if (!childPath) continue;
      var isDir = raw.type === 'directory';
      var size = isDir ? 0 : Math.max(0, Math.round(Number(raw.size) || 0));
      var mtimeRaw = raw.mtime;
      if (mtimeRaw == null) mtimeRaw = raw.last_modified;
      if (mtimeRaw == null) mtimeRaw = raw.modified;
      if (mtimeRaw == null) mtimeRaw = raw.created;
      out.push({
        name: name,
        path: childPath,
        type: isDir ? 'directory' : 'file',
        size: size,
        mtime: toEpochMs(mtimeRaw)
      });
    }
    out.sort(function (a, b) {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      var an = a.name.toLowerCase();
      var bn = b.name.toLowerCase();
      if (an < bn) return -1;
      if (an > bn) return 1;
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      return 0;
    });
    return out;
  }

  function getKernelObject() {
    try {
      if (sessionContext && sessionContext.session && sessionContext.session.kernel) {
        return sessionContext.session.kernel;
      }
    } catch (err) {
      /* ignore */
    }
    return null;
  }

  function listHelperBody() {
    return [
      'import os, json',
      'root = "/kaggle/working"',
      'target = CM_PATH',
      'root_real = os.path.realpath(root)',
      'target_real = os.path.realpath(target)',
      'if not (target_real == root_real or target_real.startswith(root_real + os.sep)) or not os.path.isdir(target_real):',
      '    raise FileNotFoundError(target)',
      'rel = os.path.relpath(target_real, root_real)',
      'target_path = root if rel == "." else root + "/" + rel.replace(os.sep, "/")',
      'entries = []',
      'for name in os.listdir(target_real):',
      '    full = os.path.join(target_real, name)',
      '    try:',
      '        st = os.lstat(full)',
      '        is_dir = os.path.isdir(full)',
      '        full_real = os.path.realpath(full)',
      '        if not (full_real == root_real or full_real.startswith(root_real + os.sep)):',
      '            continue',
      '        rel_entry = os.path.relpath(full_real, root_real)',
      '        entries.append({',
      '            "name": name,',
      '            "path": root + "/" + rel_entry.replace(os.sep, "/"),',
      '            "type": "directory" if is_dir else "file",',
      '            "size": 0 if is_dir else int(st.st_size),',
      '            "mtime": int(st.st_mtime * 1000),',
      '        })',
      '    except OSError:',
      '        continue',
      'print("__COLAB_MODE_LIST_FILES__" + json.dumps({"path": target_path, "entries": entries}), flush=True)'
    ].join('\n');
  }

  function readHelperBody() {
    return [
      'import os, json, base64, mimetypes',
      'root = "/kaggle/working"',
      'target = CM_PATH',
      'root_real = os.path.realpath(root)',
      'target_real = os.path.realpath(target)',
      'if not (target_real == root_real or target_real.startswith(root_real + os.sep)):',
      '    raise ValueError("Path is outside /kaggle/working.")',
      'if os.path.isdir(target_real):',
      '    raise ValueError("Folders cannot be downloaded.")',
      'if not os.path.isfile(target_real):',
      '    raise FileNotFoundError(target)',
      'size = int(os.path.getsize(target_real))',
      'if size > 209715200:',
      '    raise ValueError("File is too large to download (limit 200 MB).")',
      'with open(target_real, "rb") as fh:',
      '    data = fh.read()',
      'rel = os.path.relpath(target_real, root_real)',
      'path = root if rel == "." else root + "/" + rel.replace(os.sep, "/")',
      'mime = mimetypes.guess_type(target_real)[0] or "application/octet-stream"',
      'payload = {"path": path, "name": os.path.basename(target_real), "size": size, "mtime": int(os.path.getmtime(target_real) * 1000), "mime": mime, "data": base64.b64encode(data).decode("ascii")}',
      'print("__COLAB_MODE_READ_FILE__" + json.dumps(payload), flush=True)'
    ].join('\n');
  }

  function runKernelHelper(kind, path) {
    return new Promise(function (resolve, reject) {
      var kernel = getKernelObject();
      if (!kernel || typeof kernel.requestExecute !== 'function') {
        reject(new Error('Kernel execution is unavailable.'));
        return;
      }
      var marker = kind === 'list' ? '__COLAB_MODE_LIST_FILES__' : '__COLAB_MODE_READ_FILE__';
      var body = kind === 'list' ? listHelperBody() : readHelperBody();
      var code = 'exec(' + JSON.stringify(body) + ', {"__name__": "__colab_mode_helper__", "CM_PATH": ' + JSON.stringify(path) + '})';
      var future;
      try {
        future = kernel.requestExecute({
          code: code,
          silent: false,
          store_history: false,
          allow_stdin: false,
          stop_on_error: true
        });
      } catch (err) {
        reject(err);
        return;
      }
      if (!future) {
        reject(new Error('Kernel execution is unavailable.'));
        return;
      }

      var wired = [];
      var settled = false;
      var stdout = '';
      var kernelError = '';
      var timer = null;
      var timeoutMs = kind === 'list' ? LIST_HELPER_TIMEOUT_MS : READ_HELPER_TIMEOUT_MS;

      function cleanup() {
        unwire(wired);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      }

      function finish(err, result) {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(result);
      }

      function handleMessage(sender, msg) {
        var m = (msg && typeof msg === 'object') ? msg : sender;
        if (!m || typeof m !== 'object') return;
        var header = m.header || {};
        var content = m.content || {};
        var type = header.msg_type || m.msg_type || '';
        if (type === 'stream') {
          if (content.name === 'stdout' || !content.name) stdout += String(content.text || '');
        } else if (type === 'execute_result' || type === 'display_data') {
          var data = content.data || {};
          if (typeof data['text/plain'] === 'string') stdout += data['text/plain'];
        } else if (type === 'error') {
          if (!kernelError) kernelError = String(content.evalue || content.ename || 'Kernel helper failed.');
        }
      }

      function complete() {
        if (settled) return;
        if (kernelError) {
          finish(new Error(kernelError));
          return;
        }
        var lines = stdout.replace(/\r\n?/g, '\n').split('\n');
        var payloadLine = null;
        for (var i = lines.length - 1; i >= 0; i--) {
          var line = lines[i];
          if (line.indexOf(marker) === 0) {
            payloadLine = line.slice(marker.length);
            break;
          }
        }
        if (payloadLine == null) {
          finish(new Error('The runtime did not return file data.'));
          return;
        }
        try {
          finish(null, JSON.parse(payloadLine));
        } catch (err) {
          finish(new Error('The runtime returned invalid file data.'));
        }
      }

      listen(wired, future, 'onIOPub', handleMessage);
      if (future.onDone != null) listen(wired, future, 'onDone', complete);
      if (future.done && typeof future.done.then === 'function') {
        try {
          future.done.then(complete, function (err) {
            if (!settled) finish(new Error(errorMessage(err) || 'Kernel helper failed.'));
          });
        } catch (err) {
          /* ignore */
        }
      }
      timer = setTimeout(function () {
        timer = null;
        finish(new Error(kind === 'list' ? 'Listing files timed out.' : 'Reading the file timed out.'));
      }, timeoutMs);
    });
  }

  function normalizeKernelListPayload(payload, normalizedPath) {
    if (!payload || !Array.isArray(payload.entries)) {
      throw new Error('The runtime returned an invalid file listing.');
    }
    return { path: normalizedPath, entries: normalizeEntries(payload.entries, normalizedPath) };
  }

  function normalizeKernelDownloadPayload(payload, normalizedPath) {
    if (!payload || typeof payload.data !== 'string') {
      throw new Error('The runtime returned invalid file data.');
    }
    var data = cleanBase64(payload.data);
    var size = Number(payload.size);
    if (!isFinite(size) || size < 0) size = base64ByteLength(data);
    if (size > MAX_DOWNLOAD_BYTES) throw new Error('File is too large to download (limit 200 MB).');
    var name = downloadNameFor(payload.name, normalizedPath);
    return {
      path: normalizedPath,
      name: name,
      size: Math.round(size),
      mtime: toEpochMs(payload.mtime),
      mime: payload.mime ? String(payload.mime) : guessMime(name),
      data: data
    };
  }

  function getContents() {
    var lab = getApp();
    try {
      if (lab && lab.serviceManager && lab.serviceManager.contents) return lab.serviceManager.contents;
    } catch (err) {
      /* ignore */
    }
    return null;
  }

  function contentsCandidates(normalizedPath) {
    var out = [];
    function add(p) {
      if (out.indexOf(p) === -1) out.push(p);
    }
    add(normalizedPath);
    add(normalizedPath.replace(/^\//, ''));
    var rel = workingRelative(normalizedPath);
    if (rel) {
      add(rel);
    } else {
      add('');
      add('.');
      add('/');
    }
    return out;
  }

  var VIRTUAL_NOTEBOOK_NAME = '__notebook_source__.ipynb';

  function entryBasename(entry) {
    var raw = '';
    if (typeof entry === 'string') raw = entry;
    else if (entry && typeof entry === 'object') {
      if (entry.name != null) raw = String(entry.name);
      else if (entry.path != null) raw = String(entry.path);
    }
    raw = raw.replace(/\\/g, '/').replace(/\/+$/, '');
    var slash = raw.lastIndexOf('/');
    return slash === -1 ? raw : raw.slice(slash + 1);
  }

  function contentsDirectoryResult(model, candidate, normalizedPath) {
    if (!model || typeof model !== 'object') return null;
    if (model.type !== 'directory' || !Array.isArray(model.content)) return null;
    var raw = model.content;
    var kept = [];
    var hasVirtual = false;
    for (var i = 0; i < raw.length; i++) {
      if (entryBasename(raw[i]) === VIRTUAL_NOTEBOOK_NAME) {
        hasVirtual = true;
        continue;
      }
      kept.push(raw[i]);
    }
    if (hasVirtual) {
      // Kaggle's contents root is the virtual notebook source (`/` exposes
      // `__notebook_source__.ipynb`), not the kernel's `/kaggle/working`. Never
      // report that virtual listing as the working directory; and skip an
      // explicit candidate that only yields the virtual notebook entry.
      var rootFallback = candidate === '' || candidate === '.' || candidate === '/';
      if (rootFallback || kept.length === 0) {
        throw new Error('The runtime returned the virtual notebook root instead of ' + normalizedPath);
      }
    }
    return { path: normalizedPath, entries: normalizeEntries(kept, normalizedPath) };
  }

  function contentsGet(candidate) {
    var contents = getContents();
    if (!contents || typeof contents.get !== 'function') {
      return Promise.reject(new Error('Jupyter contents is unavailable.'));
    }
    try {
      return Promise.resolve(contents.get(candidate, { content: true }));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function listViaContents(normalizedPath) {
    if (!getContents()) return Promise.reject(new Error('Jupyter contents is unavailable.'));
    var candidates = contentsCandidates(normalizedPath);
    var lastErr = null;
    var chain = Promise.resolve(null);
    candidates.forEach(function (candidate) {
      chain = chain.then(function (found) {
        if (found) return found;
        return contentsGet(candidate).then(function (model) {
          return contentsDirectoryResult(model, candidate, normalizedPath);
        }).catch(function (err) {
          lastErr = err;
          return null;
        });
      });
    });
    return chain.then(function (result) {
      if (result) return result;
      throw lastErr || new Error('Could not list ' + normalizedPath + '.');
    });
  }

  function httpContentsGet(candidate) {
    var clean = String(candidate || '').replace(/^\/+/, '').replace(/\/+$/, '');
    var encoded = '';
    if (clean && clean !== '.') {
      encoded = clean.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    }
    var url = '/api/contents' + (encoded ? '/' + encoded : '') + '?content=1';
    if (typeof window.fetch !== 'function') {
      return Promise.reject(new Error('Fetch is unavailable.'));
    }
    return window.fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    }).then(function (response) {
      if (!response.ok) throw new Error('Request failed (' + response.status + ').');
      return response.json();
    });
  }

  function listViaHttp(normalizedPath) {
    var candidates = contentsCandidates(normalizedPath);
    var lastErr = null;
    var chain = Promise.resolve(null);
    candidates.forEach(function (candidate) {
      chain = chain.then(function (found) {
        if (found) return found;
        return httpContentsGet(candidate).then(function (model) {
          return contentsDirectoryResult(model, candidate, normalizedPath);
        }).catch(function (err) {
          lastErr = err;
          return null;
        });
      });
    });
    return chain.then(function (result) {
      if (result) return result;
      throw lastErr || new Error('Could not list ' + normalizedPath + '.');
    });
  }

  function downloadFromContentsModel(model, normalizedPath) {
    if (!model || typeof model !== 'object') throw new Error('Invalid file response.');
    if (model.type === 'directory') throw new Error('Folders cannot be downloaded.');
    var content = model.content;
    if (content == null) throw new Error('The file contents are unavailable.');
    var format = typeof model.format === 'string' ? model.format.toLowerCase() : '';
    var data;
    if (format === 'base64') {
      if (typeof content !== 'string') throw new Error('Invalid base64 file contents.');
      data = cleanBase64(content);
    } else if (format === 'text' || typeof content === 'string' || Array.isArray(content)) {
      var text = Array.isArray(content) ? content.join('') : String(content);
      data = textToBase64(text);
    } else {
      data = textToBase64(JSON.stringify(content));
    }
    var size = base64ByteLength(data);
    if (size > MAX_DOWNLOAD_BYTES) throw new Error('File is too large to download (limit 200 MB).');
    var name = downloadNameFor(model.name, normalizedPath);
    var mtimeRaw = model.mtime;
    if (mtimeRaw == null) mtimeRaw = model.last_modified;
    if (mtimeRaw == null) mtimeRaw = model.modified;
    if (mtimeRaw == null) mtimeRaw = model.created;
    return {
      path: normalizedPath,
      name: name,
      size: size,
      mtime: toEpochMs(mtimeRaw),
      mime: model.mimetype ? String(model.mimetype) : guessMime(name),
      data: data
    };
  }

  function downloadViaContents(normalizedPath) {
    if (!getContents()) return Promise.reject(new Error('Jupyter contents is unavailable.'));
    var candidates = contentsCandidates(normalizedPath);
    var lastErr = null;
    var chain = Promise.resolve(null);
    candidates.forEach(function (candidate) {
      chain = chain.then(function (found) {
        if (found) return found;
        return contentsGet(candidate).then(function (model) {
          if (!model || typeof model !== 'object' || model.type === 'directory') return null;
          return downloadFromContentsModel(model, normalizedPath);
        }).catch(function (err) {
          lastErr = err;
          return null;
        });
      });
    });
    return chain.then(function (result) {
      if (result) return result;
      throw lastErr || new Error('Could not read ' + normalizedPath + '.');
    });
  }

  function downloadViaHttp(normalizedPath) {
    var candidates = contentsCandidates(normalizedPath);
    var lastErr = null;
    var chain = Promise.resolve(null);
    candidates.forEach(function (candidate) {
      chain = chain.then(function (found) {
        if (found) return found;
        return httpContentsGet(candidate).then(function (model) {
          if (!model || typeof model !== 'object' || model.type === 'directory') return null;
          return downloadFromContentsModel(model, normalizedPath);
        }).catch(function (err) {
          lastErr = err;
          return null;
        });
      });
    });
    return chain.then(function (result) {
      if (result) return result;
      throw lastErr || new Error('Could not read ' + normalizedPath + '.');
    });
  }

  function listWorkingFiles(inputPath) {
    var normalized;
    try {
      normalized = normalizeWorkingPath(inputPath);
    } catch (err) {
      return Promise.reject(err);
    }
    var kernel = getKernelObject();
    var canKernel = !!(kernel && typeof kernel.requestExecute === 'function');
    var first;
    if (canKernel) {
      first = runKernelHelper('list', normalized).then(function (payload) {
        return normalizeKernelListPayload(payload, normalized);
      }).catch(function () {
        return listViaContents(normalized);
      });
    } else {
      first = listViaContents(normalized);
    }
    return first.catch(function (contentsErr) {
      return listViaHttp(normalized).catch(function (httpErr) {
        var detail = errorMessage(httpErr) || errorMessage(contentsErr);
        throw new Error('Could not list ' + normalized + (detail ? ' (' + detail + ')' : '') + '.');
      });
    });
  }

  function downloadWorkingFile(inputPath) {
    var normalized;
    try {
      normalized = normalizeWorkingPath(inputPath);
    } catch (err) {
      return Promise.reject(err);
    }
    if (normalized === WORKING_ROOT) return Promise.reject(new Error('Folders cannot be downloaded.'));
    var kernel = getKernelObject();
    var canKernel = !!(kernel && typeof kernel.requestExecute === 'function');
    var first;
    if (canKernel) {
      first = runKernelHelper('read', normalized).then(function (payload) {
        return normalizeKernelDownloadPayload(payload, normalized);
      }).catch(function () {
        return downloadViaContents(normalized);
      });
    } else {
      first = downloadViaContents(normalized);
    }
    return first.catch(function (contentsErr) {
      return downloadViaHttp(normalized).catch(function (httpErr) {
        var detail = errorMessage(httpErr) || errorMessage(contentsErr);
        throw new Error('Could not download ' + basenameOf(normalized) + (detail ? ' (' + detail + ')' : '') + '.');
      });
    });
  }

  function readWorkingFile(filename) {
    var raw = filename == null ? '' : String(filename);
    var normalized;
    try {
      if (raw && raw.charAt(0) === '/') normalized = normalizeWorkingPath(raw);
      else normalized = normalizeWorkingPath(WORKING_ROOT + (raw ? '/' + raw.replace(/\\/g, '/') : ''));
    } catch (err) {
      return Promise.reject(err);
    }
    return downloadWorkingFile(normalized);
  }

  /* ------------------------------------------------------------------ *
   * Colab download / google.colab compatibility
   * ------------------------------------------------------------------ */

  function toArrayBuffer(value) {
    if (value == null) return null;
    try {
      if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
        return typeof value.slice === 'function' ? value.slice(0) : value;
      }
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value)) {
        var view = new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
        var copy = new Uint8Array(view.length);
        copy.set(view);
        return copy.buffer;
      }
      if (Array.isArray(value)) return new Uint8Array(value).buffer;
      if (typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
        return new Uint8Array(value.data).buffer;
      }
    } catch (err) {
      /* ignore */
    }
    return null;
  }

  function extractBuffers(msg) {
    if (!msg || typeof msg !== 'object') return [];
    var raw = msg.buffers || (msg.content && msg.content.buffers) || null;
    if (raw == null) return [];
    var list;
    if (Array.isArray(raw)) {
      list = (raw.length && typeof raw[0] === 'number') ? [raw] : raw;
    } else if (Object.prototype.toString.call(raw) === '[object ArrayBuffer]' ||
      (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(raw))) {
      list = [raw];
    } else if (typeof raw === 'object' && typeof raw.length === 'number') {
      list = [];
      for (var i = 0; i < raw.length; i++) list.push(raw[i]);
    } else {
      list = [raw];
    }
    var out = [];
    for (var j = 0; j < list.length; j++) {
      var converted = toArrayBuffer(list[j]);
      if (converted && converted.byteLength > 0) out.push(converted);
    }
    return out;
  }

  function signalMessageArg(sender, msg) {
    if (msg && typeof msg === 'object') return msg;
    if (sender && typeof sender === 'object') return sender;
    return {};
  }

  function openColabComm(target) {
    return new Promise(function (resolve, reject) {
      var kernel = getKernelObject();
      if (!kernel) {
        reject(new Error('No runtime is connected.'));
        return;
      }
      var comm = null;
      try {
        if (typeof kernel.createComm === 'function') comm = kernel.createComm(String(target));
        else if (typeof kernel.connectToComm === 'function') comm = kernel.connectToComm(String(target));
      } catch (err) {
        comm = null;
      }
      if (!comm) {
        reject(new Error('Could not open the kernel comm target.'));
        return;
      }

      var queue = [];
      var waiters = [];
      var ended = false;
      var wired = [];

      function end() {
        if (ended) return;
        ended = true;
        unwire(wired);
        while (waiters.length) {
          var w = waiters.shift();
          w.resolve({ value: undefined, done: true });
        }
      }

      function onMsg(sender, msg) {
        if (ended) return;
        var m = signalMessageArg(sender, msg);
        var content = (m.content && typeof m.content === 'object') ? m.content : {};
        var item = {
          content: content,
          buffers: extractBuffers(m)
        };
        var waiter = waiters.shift();
        if (waiter) waiter.resolve({ value: item, done: false });
        else queue.push(item);
      }

      function onClose() {
        if (ended) return;
        end();
      }

      listen(wired, comm, 'onMsg', onMsg);
      listen(wired, comm, 'onClose', onClose);
      try {
        if (comm.closed && typeof comm.closed.then === 'function') {
          comm.closed.then(onClose, onClose);
        }
      } catch (err) {
        /* ignore */
      }

      var channel = {
        send: function (data) {
          if (typeof comm.send === 'function') comm.send(data == null ? {} : data);
        },
        close: function () {
          try {
            if (!ended && typeof comm.close === 'function') comm.close();
          } catch (err) {
            /* ignore */
          }
          if (!ended) end();
        },
        messages: {
          __colabModeShim: true
        }
      };
      channel.messages[Symbol.asyncIterator] = function () {
        return {
          next: function () {
            if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
            if (ended) return Promise.resolve({ value: undefined, done: true });
            return new Promise(function (resolveNext, rejectNext) {
              waiters.push({ resolve: resolveNext, reject: rejectNext });
            });
          },
          return: function () {
            try {
              if (!ended && typeof comm.close === 'function') comm.close();
            } catch (err) {
              /* ignore */
            }
            if (!ended) end();
            return Promise.resolve({ value: undefined, done: true });
          }
        };
      };

      try {
        if (typeof comm.open === 'function') comm.open({});
      } catch (err) {
        unwire(wired);
        reject(err);
        return;
      }
      resolve(channel);
    });
  }

  function ensureColabNamespace() {
    try {
      var g = window.google;
      if (!g || (typeof g !== 'object' && typeof g !== 'function')) {
        g = {};
        window.google = g;
      }
      var colab = g.colab;
      if (!colab || (typeof colab !== 'object' && typeof colab !== 'function')) {
        colab = {};
        g.colab = colab;
      }
      var kern = colab.kernel;
      if (!kern || (typeof kern !== 'object' && typeof kern !== 'function')) {
        kern = {};
        colab.kernel = kern;
      }
      kern.accessAllowed = true;
      var comms = kern.comms;
      if (!comms || (typeof comms !== 'object' && typeof comms !== 'function')) {
        comms = {};
        kern.comms = comms;
      }
      if (typeof comms.open !== 'function' || comms.open.__colabModeShim) {
        var open = function (target) {
          return openColabComm(target);
        };
        open.__colabModeShim = true;
        comms.open = open;
      }
    } catch (err) {
      /* ignore */
    }
  }

  function saveBlob(blob, filename) {
    try {
      var url = window.URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = sanitizeDownloadName(filename, 'download');
      a.style.display = 'none';
      a.setAttribute('data-colab-download', '1');
      (document.body || document.documentElement).appendChild(a);
      a.click();
      if (a.parentNode) a.parentNode.removeChild(a);
      setTimeout(function () {
        try { window.URL.revokeObjectURL(url); } catch (err) { /* ignore */ }
      }, 4000);
    } catch (err) {
      /* ignore */
    }
  }

  function colabDownloadFallback(filename) {
    return readWorkingFile(filename).then(function (result) {
      if (!result || typeof result.data !== 'string') {
        throw new Error('No file data was returned.');
      }
      var bytes = base64ToBytes(result.data);
      if (bytes.length > MAX_DOWNLOAD_BYTES) {
        throw new Error('File is too large to download (limit 200 MB).');
      }
      var blob = new Blob([bytes], { type: result.mime || 'application/octet-stream' });
      saveBlob(blob, result.name || filename || 'download');
    }).catch(function (err) {
      emit('error', { action: 'download', message: errorMessage(err) });
    });
  }

  function colabDownloadShim(id, filename, size) {
    var name = sanitizeDownloadName(filename, 'download');
    var kernel = getKernelObject();
    var comm = null;
    if (kernel) {
      try {
        if (typeof kernel.createComm === 'function') comm = kernel.createComm(String(id));
        else if (typeof kernel.connectToComm === 'function') comm = kernel.connectToComm(String(id));
      } catch (err) {
        comm = null;
      }
    }
    if (!comm) {
      colabDownloadFallback(name);
      return;
    }

    var buffers = [];
    var total = 0;
    var finished = false;
    var wired = [];
    var timer = null;

    function disconnect() {
      unwire(wired);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }

    function abortToFallback() {
      if (finished) return;
      finished = true;
      disconnect();
      buffers = [];
      total = 0;
      colabDownloadFallback(name);
    }

    function finishOnClose() {
      if (finished) return;
      finished = true;
      disconnect();
      if (buffers.length > 0) {
        saveBlob(new Blob(buffers, { type: 'application/octet-stream' }), name);
      } else {
        buffers = [];
        total = 0;
        colabDownloadFallback(name);
      }
    }

    function onMsg(sender, msg) {
      if (finished) return;
      var m = signalMessageArg(sender, msg);
      var incoming = extractBuffers(m);
      for (var i = 0; i < incoming.length; i++) {
        var buf = incoming[i];
        if (total + buf.byteLength > MAX_DOWNLOAD_BYTES) {
          abortToFallback();
          return;
        }
        buffers.push(buf);
        total += buf.byteLength;
      }
      try {
        if (typeof comm.send === 'function') comm.send({});
      } catch (err) {
        abortToFallback();
      }
    }

    function onClose() {
      finishOnClose();
    }

    listen(wired, comm, 'onMsg', onMsg);
    listen(wired, comm, 'onClose', onClose);
    try {
      if (comm.closed && typeof comm.closed.then === 'function') {
        comm.closed.then(onClose, abortToFallback);
      }
    } catch (err) {
      /* ignore */
    }
    try {
      if (typeof comm.open === 'function') comm.open({});
    } catch (err) {
      disconnect();
      colabDownloadFallback(name);
      return;
    }
    if (finished) return;
    timer = setTimeout(function () {
      timer = null;
      abortToFallback();
    }, DOWNLOAD_COMM_TIMEOUT_MS);
    try {
      if (typeof comm.send === 'function') comm.send({});
    } catch (err) {
      abortToFallback();
    }
  }

  function installDownloadCompat() {
    ensureColabNamespace();
    try {
      var current = window.download;
      if (current != null && !current.__colabModeShim) return;
      if (typeof current === 'function' && current.__colabModeShim) return;
      var shim = function download(id, filename, size) {
        try {
          colabDownloadShim(id, filename, size);
        } catch (err) {
          colabDownloadFallback(filename);
        }
      };
      shim.__colabModeShim = true;
      window.download = shim;
    } catch (err) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */

  installDownloadCompat();
  ensureReadyTimer();
})();

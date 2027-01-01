/*
 * Colab Mode for Kaggle — JupyterLab content script (isolated world).
 *
 * Runs inside the cross-origin notebook iframe on *.jupyter-proxy.kaggle.net.
 * Restyles JupyterLab to look and feel like Google Colab, injects Colab-style
 * cell gutters/toolbars/add-cell bar/table of contents, owns the Colab
 * keyboard shortcuts, and relays RPC calls between the outer Kaggle page and
 * the MAIN-world bridge (src/page/jupyter-bridge.js).
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function () {
  'use strict';

  const CM = globalThis.ColabMode;
  if (!CM || !CM.constants || !CM.util) return;
  if (globalThis.__colabModeJupyterLoaded) return;
  globalThis.__colabModeJupyterLoaded = true;

  const C = CM.constants;
  const U = CM.util;

  const CHANNEL_BRIDGE = C.CHANNELS.BRIDGE;
  const CHANNEL_FRAME = C.CHANNELS.FRAME;
  const SRC_CONTENT = C.SOURCES.CONTENT;
  const SRC_PAGE = C.SOURCES.PAGE;
  const SRC_OUTER = C.SOURCES.OUTER;
  const SRC_JUPYTER = C.SOURCES.JUPYTER;

  const IS_MAC = U.isMacPlatform();

  /* ------------------------------------------------------------------ *
   * Local state
   * ------------------------------------------------------------------ */

  let settings = U.sanitizeSettings({});
  let active = false;
  let observer = null;
  let fallbackTimer = null;
  let syncTimer = null;
  let probeTimer = null;
  let probing = false;
  let systemThemeUnwatch = null;

  const bridge = {
    ready: false,
    state: null,
    toc: [],
    infoByIndex: new Map(),
    lastError: ''
  };

  let pending = new Map();
  let reqSeq = 0;
  let delegateSeq = 0;
  const delegatePending = new Map();
  const DELEGATE_TIMEOUT_MS = 350;

  const ui = {
    toasts: null,
    toc: null,
    tocList: null,
    tocEmpty: null,
    addBar: null,
    style: null
  };

  let pendingLineNumbers = null; // { value, at }
  let lineNumbersReady = false;
  let tocDirty = true;

  /* ------------------------------------------------------------------ *
   * Bridge RPC client (content <-> MAIN world)
   * ------------------------------------------------------------------ */

  function bridgeRequest(action, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      const id = 'c' + (++reqSeq) + '-' + Date.now().toString(36);
      const timer = setTimeout(function () {
        pending.delete(id);
        reject(new Error('The notebook runtime did not respond in time.'));
      }, timeoutMs || 12000);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      window.postMessage({
        channel: CHANNEL_BRIDGE,
        source: SRC_CONTENT,
        type: 'request',
        id: id,
        action: action,
        payload: payload || {}
      }, '*');
    });
  }

  function settlePending(id, ok, result, error) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error || 'Bridge request failed.'));
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.channel !== CHANNEL_BRIDGE || data.source !== SRC_PAGE) return;
    if (data.type === 'response') {
      settlePending(data.id, !!data.ok, data.result, data.error);
    } else if (data.type === 'event') {
      onBridgeEvent(data.event, data.payload || {});
    }
  });

  function onBridgeEvent(name, payload) {
    if (name === 'ready') {
      if (payload.ready) {
        markBridgeReady();
      } else {
        markBridgeDown();
      }
    } else if (name === 'state') {
      onBridgeState(payload);
    } else if (name === 'toc') {
      bridge.toc = Array.isArray(payload.items) ? payload.items : [];
      tocDirty = true;
      if (active && settings.tocOpen) renderToc();
    } else if (name === 'error') {
      const message = friendlyError(payload && payload.message);
      if (message) toast(message, 'error');
    }
  }

  function markBridgeReady() {
    if (bridge.ready) return;
    bridge.ready = true;
    lineNumbersReady = false;
    // Pull a full snapshot in case we missed earlier events.
    bridgeRequest('get-state', {}, 8000).then(function (state) {
      if (!state) return;
      if (Array.isArray(state.toc)) {
        bridge.toc = state.toc;
        tocDirty = true;
        if (active && settings.tocOpen) renderToc();
      }
      onBridgeState(state);
      // Bring JupyterLab's line-number state in line with the saved setting.
      applyLineNumbers(settings.lineNumbers, true);
      postEvent('hello', helloPayload());
    }).catch(function () {
      // Even if the snapshot failed, the bridge is alive.
      applyLineNumbers(settings.lineNumbers, true);
      postEvent('hello', helloPayload());
    });
    postStateToParent();
  }

  function markBridgeDown() {
    if (!bridge.ready && !bridge.state) return;
    bridge.ready = false;
    bridge.state = null;
    bridge.toc = [];
    bridge.infoByIndex = new Map();
    tocDirty = true;
    if (active) {
      renderToc();
      postStateToParent();
    }
  }

  function onBridgeState(state) {
    if (!state || typeof state !== 'object') return;
    if (state.ready === false && !state.kernel) {
      markBridgeDown();
      return;
    }
    bridge.state = state;
    bridge.infoByIndex = new Map();
    if (Array.isArray(state.cells)) {
      for (let i = 0; i < state.cells.length; i++) {
        const c = state.cells[i];
        if (c && typeof c.index === 'number') bridge.infoByIndex.set(c.index, c);
      }
    }
    reconcileFormState(state);
    reconcileLineNumbers(state);
    if (!bridge.ready) {
      bridge.ready = true;
      applyLineNumbers(settings.lineNumbers, true);
      postEvent('hello', helloPayload());
    }
    if (active) {
      scheduleSync();
      updateTocActive();
      syncAddBarPosition();
    }
    postStateToParent();
  }

  function startBridgeProbe(immediate) {
    if (probeTimer) return;
    const run = function () {
      if (probing || !settings.enabled) return;
      probing = true;
      bridgeRequest('ping', {}, 1500).then(function (res) {
        probing = false;
        if (!settings.enabled) return;
        if (res && res.ready) {
          markBridgeReady();
          stopBridgeProbe();
        }
      }).catch(function () {
        probing = false;
      });
    };
    probeTimer = setInterval(run, bridge.ready ? 4000 : 1200);
    if (immediate !== false) run();
  }

  function stopBridgeProbe() {
    if (probeTimer) {
      clearInterval(probeTimer);
      probeTimer = null;
    }
  }

  /* ------------------------------------------------------------------ *
   * Parent frame messaging (outer <-> jupyter content)
   * ------------------------------------------------------------------ */

  function postEvent(name, payload) {
    try {
      window.parent.postMessage({
        channel: CHANNEL_FRAME,
        source: SRC_JUPYTER,
        type: 'event',
        event: name,
        payload: payload || null
      }, '*');
    } catch (err) {
      /* ignore */
    }
  }

  function helloPayload() {
    return {
      version: C.VERSION,
      bridgeReady: bridge.ready,
      enabled: !!settings.enabled
    };
  }

  function postStateToParent() {
    const st = bridge.state;
    const kernel = st && st.kernel ? st.kernel : { phase: 'disconnected', status: '', connection: 'disconnected', name: '', displayName: '', language: '', hasKernel: false };
    postEvent('state', {
      bridgeReady: !!bridge.ready && !!(st && st.ready),
      enabled: !!settings.enabled,
      kernel: kernel,
      cellCount: st && typeof st.cellCount === 'number' ? st.cellCount : 0,
      activeIndex: st && typeof st.activeIndex === 'number' ? st.activeIndex : -1,
      lineNumbers: st ? !!st.lineNumbers : false
    });
  }

  function respondToParent(id, ok, result, error) {
    try {
      window.parent.postMessage({
        channel: CHANNEL_FRAME,
        source: SRC_JUPYTER,
        type: 'response',
        id: id,
        ok: !!ok,
        result: ok ? (result === undefined ? null : result) : null,
        error: ok ? null : (error || 'Request failed')
      }, '*');
    } catch (err) {
      /* ignore */
    }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent || window.parent === window) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.channel !== CHANNEL_FRAME || data.source !== SRC_OUTER) return;

    if (data.type === 'request') {
      handleParentRequest(data);
    } else if (data.type === 'event') {
      if (data.event === 'request-hello') {
        postEvent('hello', helloPayload());
        postStateToParent();
      } else if (data.event === 'command-decision') {
        settleDelegation(data.payload && typeof data.payload === 'object' ? data.payload : {});
      }
    }
  });

  /*
   * When the Kaggle session is not connected yet, runtime actions triggered
   * inside the notebook (run button, Shift+Enter, ...) ask the outer page to
   * start the session and queue the action instead. The outer page replies
   * with a `command-decision` event; no reply (or a rejection) falls back to
   * a direct bridge request.
   */
  function requestParentDelegation(action, payload) {
    return new Promise(function (resolve) {
      if (window.parent === window) {
        resolve({ accepted: false });
        return;
      }
      const id = 'd' + (++delegateSeq) + '-' + Date.now().toString(36);
      const timer = setTimeout(function () {
        delegatePending.delete(id);
        resolve({ accepted: false, timedOut: true });
      }, DELEGATE_TIMEOUT_MS);
      delegatePending.set(id, { resolve: resolve, timer: timer });
      try {
        window.parent.postMessage({
          channel: CHANNEL_FRAME,
          source: SRC_JUPYTER,
          type: 'event',
          event: 'command-request',
          payload: { id: id, action: action, payload: payload || {} }
        }, '*');
      } catch (err) {
        clearTimeout(timer);
        delegatePending.delete(id);
        resolve({ accepted: false });
      }
    });
  }

  function settleDelegation(payload) {
    if (!payload || !payload.id) return;
    const entry = delegatePending.get(payload.id);
    if (!entry) return;
    delegatePending.delete(payload.id);
    clearTimeout(entry.timer);
    entry.resolve({ accepted: !!payload.accepted });
  }

  function shouldDelegateRuntimeAction(action) {
    if (C.RUNTIME_ACTIONS.indexOf(action) === -1) return false;
    if (window.parent === window) return false;
    const st = bridge.state;
    const kernel = st && st.kernel;
    if (!kernel || !kernel.hasKernel) return true;
    const phase = kernel.phase || U.kernelStatusToPhase(kernel.status, kernel.connection);
    return phase !== 'idle' && phase !== 'busy';
  }

  function handleParentRequest(request) {
    const id = request.id;
    const action = request.action;
    const payload = request.payload && typeof request.payload === 'object' ? request.payload : {};

    if (action === 'ping') {
      respondToParent(id, true, { bridgeReady: !!bridge.ready && !!(bridge.state && bridge.state.ready), enabled: !!settings.enabled, version: C.VERSION });
      return;
    }
    if (action === 'get-info') {
      respondToParent(id, true, {
        bridgeReady: !!bridge.ready,
        enabled: !!settings.enabled,
        state: bridge.state ? {
          ready: !!bridge.state.ready,
          cellCount: bridge.state.cellCount || 0,
          activeIndex: typeof bridge.state.activeIndex === 'number' ? bridge.state.activeIndex : -1,
          kernel: bridge.state.kernel || null,
          lineNumbers: !!bridge.state.lineNumbers
        } : null
      });
      return;
    }
    if (action === 'rpc') {
      if (!settings.enabled) {
        respondToParent(id, false, null, 'Colab Mode is turned off.');
        return;
      }
      if (!bridge.ready) {
        respondToParent(id, false, null, 'bridge-not-ready');
        return;
      }
      bridgeRequest(payload.action, payload.payload || {}, payload.timeoutMs || 12000).then(function (result) {
        respondToParent(id, true, result, null);
      }, function (err) {
        respondToParent(id, false, null, err && err.message ? err.message : String(err));
      });
      return;
    }
    respondToParent(id, false, null, 'Unknown frame action: ' + String(action));
  }

  /* ------------------------------------------------------------------ *
   * Settings application
   * ------------------------------------------------------------------ */

  function applyTheme() {
    document.documentElement.setAttribute('data-colab-theme', U.resolveTheme(settings.theme));
  }

  function applyCustomCss() {
    if (ui.style) {
      ui.style.textContent = settings.customCss || '';
    }
  }

  function applySettings(next) {
    const prev = settings;
    settings = next;
    if (!settings.enabled) {
      teardown();
      postEvent('hello', helloPayload());
      postStateToParent();
      return;
    }
    ensureActive();
    applyTheme();
    applyCustomCss();
    if (!systemThemeUnwatch) {
      systemThemeUnwatch = U.watchSystemTheme(function () {
        if (settings.enabled) applyTheme();
      });
    }

    const root = document.documentElement;
    root.setAttribute('data-colab-compact', settings.compact ? 'on' : 'off');
    root.setAttribute('data-colab-run-buttons', settings.showRunButtons ? 'on' : 'off');
    root.setAttribute('data-colab-cell-toolbar', settings.showCellToolbar ? 'on' : 'off');
    root.setAttribute('data-colab-add-bar', settings.showAddBar ? 'on' : 'off');
    root.setAttribute('data-colab-toc', settings.tocOpen ? 'open' : 'closed');
    root.setAttribute('data-colab-shortcuts', settings.colabShortcuts ? 'on' : 'off');
    root.style.setProperty('--colab-font-size', String(settings.fontSize) + 'px');

    if (settings.tocOpen && bridge.toc.length >= 0 && (tocDirty || !ui.tocList || !ui.tocList.childElementCount)) renderToc();
    if (ui.addBar) ui.addBar.style.visibility = settings.showAddBar ? '' : 'hidden';

    if (bridge.ready && prev.lineNumbers !== settings.lineNumbers) {
      applyLineNumbers(settings.lineNumbers, false);
    }
    if (prev.colabShortcuts !== settings.colabShortcuts || prev.commandPalette !== settings.commandPalette) {
      /* shortcut handler reads `settings` live */
    }
    syncAddBarPosition();
    if (prev.theme !== settings.theme) applyTheme();
  }

  function ensureActive() {
    if (active) return;
    active = true;
    const root = document.documentElement;
    root.setAttribute('data-colab-mode', 'jupyter');
    ensureStaticUi();
    document.addEventListener('mousedown', onDocMouseDown, true);
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('input', onFormInput, true);
    document.addEventListener('change', onFormChange, true);
    window.addEventListener('keydown', onKeydownCapture, true);

    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(onMutations);
      const target = document.body || document.documentElement;
      observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'data-windowed-list-index'],
        characterData: true
      });
    }
    if (fallbackTimer) clearInterval(fallbackTimer);
    fallbackTimer = setInterval(function () {
      if (active) syncAll();
    }, 650);

    syncAll();
  }

  function teardown() {
    if (!active) return;
    active = false;
    const root = document.documentElement;
    ['data-colab-mode', 'data-colab-theme', 'data-colab-compact', 'data-colab-run-buttons',
      'data-colab-cell-toolbar', 'data-colab-add-bar', 'data-colab-toc', 'data-colab-shortcuts'
    ].forEach(function (attr) { root.removeAttribute(attr); });
    root.style.removeProperty('--colab-font-size');

    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    document.removeEventListener('mousedown', onDocMouseDown, true);
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('input', onFormInput, true);
    document.removeEventListener('change', onFormChange, true);
    window.removeEventListener('keydown', onKeydownCapture, true);

    flushFormWrites();
    formState.hidden.clear();
    formState.render = new WeakMap();
    formState.lastCellCount = -1;

    document.querySelectorAll('.colab-gutter, .colab-section-toggle, .colab-cell-toolbar, .colab-add-bar, .colab-toc, #colab-toasts, #colab-mode-custom-css, .colab-form-title, .colab-form-pane').forEach(function (n) { n.remove(); });
    document.querySelectorAll('.jp-Cell').forEach(function (cell) {
      cell.classList.remove('colab-cell', 'colab-kaggle-badge', 'colab-section-hidden', 'colab-form-cell', 'colab-form-code-hidden');
      cell.removeAttribute('data-colab-cell-type');
      cell.removeAttribute('data-colab-index');
      cell.removeAttribute('data-colab-section-collapsed');
      cell.style.removeProperty('--colab-section-toggle-top');
    });
    if (ui.style) ui.style = null;
    ui.toasts = null;
    ui.toc = null;
    ui.tocList = null;
    ui.tocEmpty = null;
    ui.addBar = null;
    lineNumbersReady = false;
    pendingLineNumbers = null;
  }

  /* ------------------------------------------------------------------ *
   * Line numbers sync
   * ------------------------------------------------------------------ */

  function applyLineNumbers(wanted, initial) {
    if (!bridge.ready) return;
    const want = !!wanted;
    if (initial) {
      lineNumbersReady = false;
      pendingLineNumbers = { value: want, at: Date.now() };
    } else {
      pendingLineNumbers = { value: want, at: Date.now() };
    }
    bridgeRequest('set-line-numbers', { enabled: want }, 6000).then(function (res) {
      if (!res) return;
      if (initial || (pendingLineNumbers && pendingLineNumbers.value === want)) lineNumbersReady = true;
      if (typeof res.lineNumbers === 'boolean' && res.lineNumbers !== settings.lineNumbers) {
        // Actual state differs from what we asked for; adopt the real state.
        updateSettings({ lineNumbers: res.lineNumbers });
      }
      if (res.lineNumbers === want && pendingLineNumbers && pendingLineNumbers.value === want) {
        pendingLineNumbers = null;
      }
    }, function () {
      if (initial) lineNumbersReady = false;
      pendingLineNumbers = null;
    });
  }

  function reconcileLineNumbers(state) {
    if (!lineNumbersReady || typeof state.lineNumbers !== 'boolean') return;
    if (pendingLineNumbers) {
      if (state.lineNumbers !== pendingLineNumbers.value) return; // still transitioning
      if (Date.now() - pendingLineNumbers.at > 3000) pendingLineNumbers = null;
      else return;
    }
    if (state.lineNumbers !== settings.lineNumbers) {
      updateSettings({ lineNumbers: state.lineNumbers });
    }
  }

  function toggleLineNumbers() {
    updateSettings({ lineNumbers: !settings.lineNumbers });
  }

  function updateSettings(patch) {
    const merged = Object.assign({}, settings, U.pickSettingKeys(patch));
    applySettings(U.sanitizeSettings(merged));
    U.saveSettings(patch);
  }

  /* ------------------------------------------------------------------ *
   * Toasts
   * ------------------------------------------------------------------ */

  function ensureToasts() {
    if (ui.toasts && ui.toasts.isConnected) return ui.toasts;
    let host = document.getElementById('colab-toasts');
    if (!host) {
      host = document.createElement('div');
      host.id = 'colab-toasts';
      host.className = 'colab-toasts';
      host.setAttribute('role', 'status');
      host.setAttribute('aria-live', 'polite');
      (document.body || document.documentElement).appendChild(host);
    }
    ui.toasts = host;
    return host;
  }

  function toast(message, kind, duration) {
    if (!active || !message) return;
    const host = ensureToasts();
    while (host.children.length >= 3) host.removeChild(host.firstChild);
    const node = document.createElement('div');
    node.className = 'colab-toast colab-toast-' + (kind || 'info');
    const text = document.createElement('span');
    text.className = 'colab-toast-text';
    text.textContent = String(message);
    node.appendChild(text);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'colab-toast-close';
    close.setAttribute('aria-label', 'Dismiss');
    close.appendChild(U.icon('close', 14));
    close.addEventListener('click', function () { dismissToast(node); });
    node.appendChild(close);
    host.appendChild(node);
    setTimeout(function () { dismissToast(node); }, duration || C.TIMING.toastMs);
  }

  function dismissToast(node) {
    if (!node || !node.parentNode) return;
    node.classList.add('colab-toast-out');
    setTimeout(function () {
      if (node.parentNode) node.parentNode.removeChild(node);
    }, 180);
  }

  function friendlyError(message) {
    const text = String(message == null ? '' : message).trim();
    if (!text) return '';
    if (/command .+ is not enabled/i.test(text) || /is not enabled/i.test(text)) {
      return 'That action is not available right now.';
    }
    if (/not found/i.test(text) && /command/i.test(text)) {
      return 'That action is not available in this notebook.';
    }
    return text;
  }

  /* ------------------------------------------------------------------ *
   * Static UI: TOC, add bar, toasts, custom CSS
   * ------------------------------------------------------------------ */

  function ensureStaticUi() {
    if (!ui.style || !ui.style.isConnected) {
      let style = document.getElementById('colab-mode-custom-css');
      if (!style) {
        style = document.createElement('style');
        style.id = 'colab-mode-custom-css';
        style.setAttribute('data-colab-owned', 'true');
        (document.head || document.documentElement).appendChild(style);
      }
      ui.style = style;
    }
    ensureToasts();
    ensureToc();
    ensureAddBar();
  }

  function ensureToc() {
    if (ui.toc && ui.toc.isConnected) return ui.toc;
    let existing = document.getElementById('colab-toc');
    if (existing) existing.remove();

    const aside = document.createElement('aside');
    aside.id = 'colab-toc';
    aside.className = 'colab-toc';
    aside.setAttribute('aria-label', 'Table of contents');
    aside.setAttribute('data-colab-owned', 'true');

    const header = document.createElement('div');
    header.className = 'colab-toc-header';
    const title = document.createElement('span');
    title.className = 'colab-toc-title';
    title.textContent = 'Table of contents';
    header.appendChild(title);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'colab-icon-btn colab-toc-close';
    closeBtn.setAttribute('data-colab-action', 'close-toc');
    closeBtn.title = 'Hide table of contents';
    closeBtn.setAttribute('aria-label', 'Hide table of contents');
    closeBtn.appendChild(U.icon('close', 16));
    header.appendChild(closeBtn);
    aside.appendChild(header);

    const list = document.createElement('nav');
    list.className = 'colab-toc-list colab-scroll';
    list.setAttribute('aria-label', 'Headings');
    aside.appendChild(list);

    const empty = document.createElement('div');
    empty.className = 'colab-toc-empty';
    empty.textContent = 'No headings yet. Add a text cell that starts with # to build an outline.';
    aside.appendChild(empty);

    const footer = document.createElement('div');
    footer.className = 'colab-toc-footer';
    footer.textContent = 'Outline updates as you edit text cells.';
    aside.appendChild(footer);

    (document.body || document.documentElement).appendChild(aside);
    ui.toc = aside;
    ui.tocList = list;
    ui.tocEmpty = empty;
    return aside;
  }

  function renderToc() {
    if (!active) return;
    const toc = ensureToc();
    const list = ui.tocList;
    const empty = ui.tocEmpty;
    const items = Array.isArray(bridge.toc) ? bridge.toc : [];
    tocDirty = false;
    list.textContent = '';
    if (!items.length) {
      list.style.display = 'none';
      empty.style.display = '';
      return;
    }
    list.style.display = '';
    empty.style.display = 'none';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'colab-toc-item colab-toc-level-' + Math.max(1, Math.min(6, item.level || 1));
      btn.setAttribute('data-cell-index', String(item.cellIndex));
      btn.setAttribute('data-colab-action', 'toc-item');
      btn.title = item.text;
      const label = document.createElement('span');
      label.className = 'colab-toc-item-text';
      label.textContent = item.text;
      btn.appendChild(label);
      frag.appendChild(btn);
    }
    list.appendChild(frag);
    updateTocActive();
  }

  function updateTocActive() {
    if (!ui.tocList) return;
    const activeIndex = bridge.state && typeof bridge.state.activeIndex === 'number' ? bridge.state.activeIndex : -1;
    const nodes = ui.tocList.children;
    for (let i = 0; i < nodes.length; i++) {
      const idx = parseInt(nodes[i].getAttribute('data-cell-index'), 10);
      nodes[i].classList.toggle('colab-toc-item-active', idx === activeIndex);
    }
  }

  function ensureAddBar() {
    const panel = document.querySelector('.jp-NotebookPanel');
    if (!panel) return null;
    if (ui.addBar && ui.addBar.isConnected && ui.addBar.parentElement === panel) return ui.addBar;
    let bar = document.getElementById('colab-add-bar');
    if (bar) bar.remove();
    bar = document.createElement('div');
    bar.id = 'colab-add-bar';
    bar.className = 'colab-add-bar';
    bar.setAttribute('data-colab-owned', 'true');

    const codeBtn = document.createElement('button');
    codeBtn.type = 'button';
    codeBtn.className = 'colab-add-btn';
    codeBtn.setAttribute('data-colab-action', 'add-code');
    codeBtn.title = 'Add a code cell below the active cell';
    codeBtn.appendChild(U.icon('add', 20));
    const codeLabel = document.createElement('span');
    codeLabel.textContent = 'Code';
    codeBtn.appendChild(codeLabel);

    const textBtn = document.createElement('button');
    textBtn.type = 'button';
    textBtn.className = 'colab-add-btn';
    textBtn.setAttribute('data-colab-action', 'add-text');
    textBtn.title = 'Add a text cell below the active cell';
    textBtn.appendChild(U.icon('add', 20));
    const textLabel = document.createElement('span');
    textLabel.textContent = 'Text';
    textBtn.appendChild(textLabel);

    bar.appendChild(codeBtn);
    bar.appendChild(textBtn);
    panel.appendChild(bar);
    ui.addBar = bar;
    syncAddBarPosition();
    return bar;
  }

  function syncAddBarPosition() {
    const bar = ui.addBar;
    if (!bar) return;
    const tocOpen = settings.tocOpen;
    bar.classList.toggle('colab-add-bar-shifted', !!tocOpen);
  }

  /* ------------------------------------------------------------------ *
   * Cell augmentation
   * ------------------------------------------------------------------ */

  function scheduleSync() {
    if (syncTimer || !active) return;
    syncTimer = setTimeout(function () {
      syncTimer = null;
      if (active) syncAll();
    }, 50);
  }

  function syncAll() {
    if (!active) return;
    ensureStaticUi();
    syncCells();
  }

  function cellIndexOf(cell) {
    const raw = cell.getAttribute('data-windowed-list-index');
    if (raw != null && /^\d+$/.test(raw)) return parseInt(raw, 10);
    const parent = cell.parentElement;
    if (parent) return Array.prototype.indexOf.call(parent.children, cell);
    return -1;
  }

  function cellTypeOf(cell) {
    if (cell.classList.contains('jp-MarkdownCell')) return 'markdown';
    if (cell.classList.contains('jp-RawCell')) return 'raw';
    return 'code';
  }

  function makeToolButton(action, iconName, title) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'colab-tool-btn';
    btn.setAttribute('data-colab-action', action);
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.appendChild(U.icon(iconName, 20));
    return btn;
  }

  function buildGutter() {
    const gutter = document.createElement('div');
    gutter.className = 'colab-gutter';
    const count = document.createElement('span');
    count.className = 'colab-exec-count';
    count.textContent = '';
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'colab-run-btn';
    run.setAttribute('data-colab-action', 'run-cell');
    run.title = 'Run cell';
    run.setAttribute('aria-label', 'Run cell');
    gutter.appendChild(count);
    gutter.appendChild(run);
    return gutter;
  }

  function buildToolbar() {
    const bar = document.createElement('div');
    bar.className = 'colab-cell-toolbar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Cell actions');
    bar.appendChild(makeToolButton('add-above', 'arrowUp', 'Add code cell above'));
    bar.appendChild(makeToolButton('add-below', 'arrowDown', 'Add code cell below'));
    bar.appendChild(makeToolButton('move-up', 'chevronLeft', 'Move cell up'));
    bar.appendChild(makeToolButton('move-down', 'chevronRight', 'Move cell down'));
    const typeBtn = makeToolButton('change-type', 'text', 'Change cell type');
    typeBtn.classList.add('colab-tool-type');
    bar.appendChild(typeBtn);
    bar.appendChild(makeToolButton('copy-cell', 'copy', 'Copy cell'));
    const del = makeToolButton('delete-cell', 'trash', 'Delete cell');
    del.classList.add('colab-tool-danger');
    bar.appendChild(del);
    return bar;
  }

  function ensureCellUi(cell, index, type) {
    cell.classList.add('colab-cell');
    if (cell.getAttribute('data-colab-index') !== String(index)) cell.setAttribute('data-colab-index', String(index));
    if (cell.getAttribute('data-colab-cell-type') !== type) cell.setAttribute('data-colab-cell-type', type);

    let gutter = cell.querySelector(':scope > .colab-gutter');
    if (!gutter) {
      gutter = buildGutter();
      cell.appendChild(gutter);
    }
    let toolbar = cell.querySelector(':scope > .colab-cell-toolbar');
    if (!toolbar) {
      toolbar = buildToolbar();
      cell.appendChild(toolbar);
    }
    return { gutter: gutter, toolbar: toolbar };
  }

  function updateCellUi(cell, gutter, index, type) {
    const info = bridge.infoByIndex.get(index) || null;
    const prompt = cell.querySelector('.jp-InputArea-prompt');
    const promptText = prompt ? (prompt.textContent || '').trim() : '';

    const isRunning = /^\[\*\]/.test(promptText) ||
      !!(info && (info.executionState === 'running' || info.executionState === 'queued' || info.executionState === 'executing'));

    let badge = '';
    if (type === 'code') {
      if (isRunning) badge = '[*]';
      else if (/^\[[!0-9 ]+\]:?$/.test(promptText)) badge = '[' + promptText.replace(/^\[|\]:?$/g, '') + ']';
      else if (info && typeof info.executionCount === 'number') badge = '[' + info.executionCount + ']';
      else badge = '[ ]';
    }

    const countNode = gutter.querySelector('.colab-exec-count');
    if (countNode && countNode.textContent !== badge) countNode.textContent = badge;

    const runBtn = gutter.querySelector('.colab-run-btn');
    if (runBtn) {
      const mode = isRunning ? 'stop' : 'run';
      if (runBtn.getAttribute('data-mode') !== mode) {
        runBtn.setAttribute('data-mode', mode);
        runBtn.textContent = '';
        runBtn.appendChild(U.icon(isRunning ? 'stop' : 'runCircle', isRunning ? 16 : 28));
        const tip = isRunning ? 'Stop execution' : 'Run cell (' + U.formatShortcut('Mod+Enter', IS_MAC) + ')';
        runBtn.title = tip;
        runBtn.setAttribute('aria-label', tip);
      }
      gutter.setAttribute('data-running', isRunning ? '1' : '0');
    }

    if (gutter.getAttribute('data-cell-type') !== type) gutter.setAttribute('data-cell-type', type);

    const typeBtn = cell.querySelector(':scope > .colab-cell-toolbar .colab-tool-type');
    if (typeBtn) {
      const wanted = type === 'code' ? 'markdown' : 'code';
      if (typeBtn.getAttribute('data-target-type') !== wanted) {
        typeBtn.setAttribute('data-target-type', wanted);
        typeBtn.textContent = '';
        typeBtn.appendChild(U.icon(wanted === 'markdown' ? 'text' : 'code', 20));
        const tip = wanted === 'markdown' ? 'Change to text cell' : 'Change to code cell';
        typeBtn.title = tip;
        typeBtn.setAttribute('aria-label', tip);
      }
    }
  }

  /* Kaggle notebooks viewed on kaggle.com start with an injected
     "Open in Colab" badge markdown cell: an image link inside an otherwise
     empty paragraph. Real Colab notebooks don't have it, so hide it while
     Colab Mode is active so cell positions match the Colab reference. */
  function isKaggleBadgeCell(cell) {
    if (!cell.classList.contains('jp-MarkdownCell')) return false;
    const md = cell.querySelector('.jp-RenderedMarkdown');
    if (!md) return false;
    if ((md.textContent || '').trim() !== '') return false;
    const anchors = md.querySelectorAll('a');
    if (anchors.length !== 1) return false;
    const anchor = anchors[0];
    const href = anchor.getAttribute('href') || '';
    if (!/^https?:\/\/([^/]+\.)?colab\.research\.google\.com(\/|$)/i.test(href)) return false;
    if (!anchor.querySelector('img')) return false;
    if (md.querySelectorAll('img').length !== 1) return false;
    return true;
  }

  /* ------------------------------------------------------------------ *
   * Heading section collapse (Colab-style chevrons + hide child cells)
   * ------------------------------------------------------------------ */

  const SECTION_HEADINGS = 'h1, h2, h3, h4, h5, h6';

  function sectionInfoForCell(cell) {
    if (!cell.classList.contains('jp-MarkdownCell')) return null;
    if (!cell.classList.contains('jp-mod-rendered')) return null;
    if (cell.classList.contains('colab-kaggle-badge')) return null;
    const md = cell.querySelector('.jp-RenderedMarkdown');
    if (!md) return null;
    const heading = md.querySelector(SECTION_HEADINGS);
    if (!heading) return null;
    const level = parseInt(heading.tagName.slice(1), 10);
    if (!(level >= 1 && level <= 6)) return null;
    return { heading: heading, level: level };
  }

  function sectionHeadingText(heading) {
    let text = '';
    if (heading) {
      const clone = heading.cloneNode(true);
      clone.querySelectorAll('.jp-InternalAnchorLink, .anchor-link, .numbering-entry').forEach(function (n) { n.remove(); });
      text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
    }
    return text || 'section';
  }

  function collectSections(cells) {
    const sections = [];
    for (let i = 0; i < cells.length; i++) {
      const info = sectionInfoForCell(cells[i]);
      if (!info) continue;
      sections.push({
        cell: cells[i],
        index: i,
        heading: info.heading,
        level: info.level,
        title: '',
        childCount: 0,
        endIndex: cells.length,
        parent: null
      });
    }
    for (let s = 0; s < sections.length; s++) {
      const sec = sections[s];
      for (let t = s + 1; t < sections.length; t++) {
        if (sections[t].level <= sec.level) {
          sec.endIndex = sections[t].index;
          break;
        }
      }
      sec.childCount = Math.max(0, sec.endIndex - sec.index - 1);
      sec.title = sectionHeadingText(sec.heading);
    }
    for (let s = 0; s < sections.length; s++) {
      const sec = sections[s];
      for (let t = s - 1; t >= 0; t--) {
        if (sections[t].level < sec.level) {
          sec.parent = sections[t];
          break;
        }
      }
    }
    return sections;
  }

  function buildSectionToggle() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'colab-section-toggle';
    btn.setAttribute('data-colab-action', 'toggle-section');
    btn.appendChild(U.icon('chevronDown', 20));
    return btn;
  }

  function measureSectionToggleTop(cell, heading) {
    const cellRect = cell.getBoundingClientRect();
    const headingRect = heading.getBoundingClientRect();
    if (!(cellRect.height > 0) || !(headingRect.height > 0)) return null;
    const top = (headingRect.top - cellRect.top) + headingRect.height / 2 - 14;
    return Math.max(0, Math.round(top * 100) / 100);
  }

  function syncSectionUi(cells) {
    const sections = collectSections(cells);
    const sectionCells = new Set();
    for (let s = 0; s < sections.length; s++) sectionCells.add(sections[s].cell);

    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      if (sectionCells.has(cell)) continue;
      const stale = cell.querySelector(':scope > .colab-section-toggle');
      if (stale) stale.remove();
      if (cell.hasAttribute('data-colab-section-collapsed')) cell.removeAttribute('data-colab-section-collapsed');
      if (cell.style.getPropertyValue('--colab-section-toggle-top')) cell.style.removeProperty('--colab-section-toggle-top');
    }

    const hidden = new Array(cells.length);
    for (let i = 0; i < cells.length; i++) hidden[i] = false;
    for (let s = 0; s < sections.length; s++) {
      const sec = sections[s];
      if (sec.cell.getAttribute('data-colab-section-collapsed') !== '1') continue;
      for (let j = sec.index + 1; j < sec.endIndex; j++) hidden[j] = true;
    }
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      if (cell.classList.contains('colab-section-hidden') !== hidden[i]) {
        cell.classList.toggle('colab-section-hidden', hidden[i]);
      }
    }

    for (let s = 0; s < sections.length; s++) {
      const sec = sections[s];
      const cell = sec.cell;
      const collapsed = cell.getAttribute('data-colab-section-collapsed') === '1';
      let btn = cell.querySelector(':scope > .colab-section-toggle');
      if (!btn) {
        btn = buildSectionToggle();
        cell.appendChild(btn);
      }
      const level = String(sec.level);
      if (btn.getAttribute('data-heading-level') !== level) btn.setAttribute('data-heading-level', level);
      const expanded = collapsed ? 'false' : 'true';
      if (btn.getAttribute('aria-expanded') !== expanded) btn.setAttribute('aria-expanded', expanded);
      const count = sec.childCount;
      const noun = count === 1 ? 'child cell' : 'child cells';
      const label = collapsed
        ? 'Expand ' + count + ' ' + noun + ' under ' + sec.title
        : 'Collapse ' + count + ' ' + noun + ' under ' + sec.title + ' (Press <Shift> to also collapse sibling sections)';
      if (btn.getAttribute('aria-label') !== label) btn.setAttribute('aria-label', label);
      if (btn.title !== label) btn.title = label;

      if (!hidden[sec.index]) {
        const top = measureSectionToggleTop(cell, sec.heading);
        if (top != null) {
          const topValue = top + 'px';
          if (cell.style.getPropertyValue('--colab-section-toggle-top') !== topValue) {
            cell.style.setProperty('--colab-section-toggle-top', topValue);
          }
        }
      }
    }
  }

  function toggleSection(cell, alsoSiblings) {
    const cells = document.querySelectorAll('.jp-Notebook .jp-Cell');
    const sections = collectSections(cells);
    let target = null;
    for (let s = 0; s < sections.length; s++) {
      if (sections[s].cell === cell) { target = sections[s]; break; }
    }
    if (!target) return;
    const collapse = cell.getAttribute('data-colab-section-collapsed') !== '1';
    let targets = [target];
    if (alsoSiblings) {
      targets = sections.filter(function (sec) {
        return sec.level === target.level && sec.parent === target.parent;
      });
    }
    for (let i = 0; i < targets.length; i++) {
      const targetCell = targets[i].cell;
      if (collapse) {
        if (targetCell.getAttribute('data-colab-section-collapsed') !== '1') {
          targetCell.setAttribute('data-colab-section-collapsed', '1');
        }
      } else if (targetCell.hasAttribute('data-colab-section-collapsed')) {
        targetCell.removeAttribute('data-colab-section-collapsed');
      }
    }
    syncCells();
  }

  /* ------------------------------------------------------------------ *
   * Colab form views (#@title / #@param)
   * ------------------------------------------------------------------ */

  const FORM_DEBOUNCE_MS = 220;
  const FORM_WRITE_TIMEOUT_MS = 15000;
  const formState = {
    localSources: new Map(),
    writes: new Map(),
    hidden: new Set(),
    render: new WeakMap(),
    lastCellCount: -1
  };

  function decodeEscapes(str) {
    let out = '';
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (ch !== '\\') { out += ch; continue; }
      i++;
      if (i >= str.length) { out += '\\'; break; }
      const next = str[i];
      switch (next) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'v': out += '\v'; break;
        case '0': out += '\0'; break;
        case '\\': out += '\\'; break;
        case "'": out += "'"; break;
        case '"': out += '"'; break;
        case '\n': break;
        case '\r': if (str[i + 1] === '\n') i++; break;
        case 'x': {
          const hex = str.slice(i + 1, i + 3);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 2;
          } else {
            out += 'x';
          }
          break;
        }
        case 'u': {
          if (str[i + 1] === '{') {
            const end = str.indexOf('}', i + 2);
            const hex = end !== -1 ? str.slice(i + 2, end) : '';
            if (end !== -1 && /^[0-9a-fA-F]+$/.test(hex)) {
              try { out += String.fromCodePoint(parseInt(hex, 16)); } catch (err) { /* ignore */ }
              i = end;
            } else {
              out += 'u';
            }
          } else {
            const hex = str.slice(i + 1, i + 5);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              i += 4;
            } else {
              out += 'u';
            }
          }
          break;
        }
        case 'U': {
          const hex = str.slice(i + 1, i + 9);
          if (/^[0-9a-fA-F]{8}$/.test(hex)) {
            try { out += String.fromCodePoint(parseInt(hex, 16)); } catch (err) { /* ignore */ }
            i += 8;
          } else {
            out += 'U';
          }
          break;
        }
        default: out += next; break;
      }
    }
    return out;
  }

  function encodeStringLiteral(value, quote) {
    const q = quote === '"' ? '"' : "'";
    const text = String(value == null ? '' : value);
    let out = q;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\\') out += '\\\\';
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else if (ch === '\b') out += '\\b';
      else if (ch === '\f') out += '\\f';
      else if (ch === q) out += '\\' + q;
      else if (ch.charCodeAt(0) < 0x20) {
        out += '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
      } else {
        out += ch;
      }
    }
    return out + q;
  }

  function readQuotedSpec(text, start) {
    const quote = text.charAt(start);
    let i = start + 1;
    let body = '';
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        if (i + 1 < text.length) {
          body += ch + text[i + 1];
          i += 2;
        } else {
          body += ch;
          i++;
        }
        continue;
      }
      if (ch === quote) {
        return { value: decodeEscapes(body), end: i + 1, quote: quote };
      }
      body += ch;
      i++;
    }
    return { value: decodeEscapes(body), end: i, quote: quote, unterminated: true };
  }

  function skipSpecWs(text, index) {
    let i = index;
    while (i < text.length && /\s/.test(text[i])) i++;
    return i;
  }

  function parseSpecValue(text, start) {
    let i = skipSpecWs(text, start);
    if (i >= text.length) return { value: undefined, end: i, empty: true };
    const ch = text[i];
    if (ch === '}' || ch === ']' || ch === ',') return { value: undefined, end: i, empty: true };
    if (ch === '"' || ch === "'") {
      const q = readQuotedSpec(text, i);
      return { value: q.value, end: q.end, empty: false };
    }
    if (ch === '[') {
      i++;
      const arr = [];
      let guard = 0;
      while (i < text.length && guard++ < 10000) {
        i = skipSpecWs(text, i);
        if (i >= text.length) break;
        if (text[i] === ']') { i++; break; }
        if (text[i] === ',') { i++; continue; }
        const before = i;
        const item = parseSpecValue(text, i);
        if (item.end <= before) { i++; continue; }
        if (!item.empty) arr.push(item.value);
        i = item.end;
      }
      return { value: arr, end: i, empty: false };
    }
    if (ch === '{') {
      i++;
      const obj = {};
      let guard = 0;
      while (i < text.length && guard++ < 10000) {
        i = skipSpecWs(text, i);
        if (i >= text.length) break;
        if (text[i] === '}') { i++; break; }
        if (text[i] === ',') { i++; continue; }
        let key = '';
        if (text[i] === '"' || text[i] === "'") {
          const kq = readQuotedSpec(text, i);
          key = kq.value;
          i = kq.end;
        } else {
          const keyStart = i;
          while (i < text.length && !/[\s:,{}\[\]]/.test(text[i])) i++;
          if (i === keyStart) { i++; continue; }
          key = text.slice(keyStart, i);
        }
        i = skipSpecWs(text, i);
        if (text[i] === ':') {
          i++;
          const valStart = i;
          const val = parseSpecValue(text, i);
          if (!val.empty) {
            obj[key] = val.value;
            i = val.end;
          } else {
            obj[key] = undefined;
            i = valStart;
            if (text[i] === ',') i++;
          }
        } else if (!(key in obj)) {
          obj[key] = true;
        }
      }
      return { value: obj, end: i, empty: false };
    }
    const tokenStart = i;
    while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
    const token = text.slice(tokenStart, i);
    if (!token) return { value: undefined, end: i, empty: true };
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) {
      return { value: Number(token), end: i, empty: false };
    }
    if (token === 'true' || token === 'True') return { value: true, end: i, empty: false };
    if (token === 'false' || token === 'False') return { value: false, end: i, empty: false };
    if (token === 'null' || token === 'None') return { value: null, end: i, empty: false };
    return { value: token, end: i, empty: false };
  }

  function finiteNumber(value, fallback) {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && isFinite(Number(value))) return Number(value);
    return fallback;
  }

  function normalizeDropdownOptions(values) {
    const out = [];
    const list = Array.isArray(values) ? values : [];
    for (let i = 0; i < list.length; i++) {
      const value = list[i];
      if (typeof value === 'string') out.push({ label: value, kind: 'string', value: value });
      else if (typeof value === 'number' && isFinite(value)) out.push({ label: String(value), kind: 'number', value: value });
      else if (typeof value === 'boolean') out.push({ label: value ? 'True' : 'False', kind: 'boolean', value: value });
      else if (value == null) out.push({ label: 'None', kind: 'raw', value: 'None' });
      else out.push({ label: String(value), kind: 'raw', value: String(value) });
    }
    return out;
  }

  function specFromObject(obj) {
    let typeRaw = obj && obj.type != null ? obj.type : '';
    let type = typeof typeRaw === 'string' ? typeRaw.trim().toLowerCase() : '';
    if (!type && obj && Array.isArray(obj.options)) type = 'dropdown';
    let kind = '';
    if (type === 'string' || type === 'str') kind = 'string';
    else if (type === 'number' || type === 'float') kind = 'number';
    else if (type === 'integer' || type === 'int') kind = 'integer';
    else if (type === 'boolean' || type === 'bool') kind = 'boolean';
    else if (type === 'slider') kind = 'slider';
    else if (type === 'raw') kind = 'raw';
    else if (type === 'dropdown' || type === 'select') kind = 'dropdown';
    const result = { kind: kind, spec: obj || {} };
    if (kind === 'slider') {
      let min = finiteNumber(obj.min, 0);
      let max = finiteNumber(obj.max, 100);
      if (max < min) { const tmp = min; min = max; max = tmp; }
      if (max === min) max = min + 1;
      let step = finiteNumber(obj.step, 1);
      if (!(step > 0)) step = 1;
      result.min = min;
      result.max = max;
      result.step = step;
    } else if (kind === 'dropdown') {
      result.options = normalizeDropdownOptions(Array.isArray(obj.options) ? obj.options : []);
    }
    return result;
  }

  function parseParamSpec(specText) {
    const raw = String(specText == null ? '' : specText).trim();
    if (!raw) return { kind: 'raw', spec: {} };
    const first = raw.charAt(0);
    if (first === '[') {
      const parsed = parseSpecValue(raw, 0);
      const options = Array.isArray(parsed.value) ? parsed.value : [];
      return { kind: 'dropdown', options: normalizeDropdownOptions(options), spec: {} };
    }
    if (first === '{') {
      const parsed = parseSpecValue(raw, 0);
      const obj = parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : {};
      return specFromObject(obj);
    }
    return { kind: 'raw', spec: {} };
  }

  function isNumericLiteral(text) {
    return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(String(text == null ? '' : text).trim());
  }

  function parseNumericValue(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (isNumericLiteral(text)) return Number(text);
    if (text.length >= 2 && (text[0] === '"' || text[0] === "'")) {
      const q = readQuotedSpec(text, 0);
      if (isNumericLiteral(q.value)) return Number(q.value);
    }
    return null;
  }

  function classifyLiteral(rawLiteral) {
    const t = String(rawLiteral == null ? '' : rawLiteral).trim();
    if (t.length >= 1 && (t[0] === '"' || t[0] === "'")) {
      const q = readQuotedSpec(t, 0);
      return { kind: 'string', value: q.value, quote: q.quote, raw: t };
    }
    if (t === 'True' || t === 'False' || t === 'true' || t === 'false') {
      return {
        kind: 'boolean',
        value: t === 'True' || t === 'true',
        style: t === 'true' || t === 'false' ? 'lower' : 'capital',
        raw: t
      };
    }
    if (/^[+-]?\d+$/.test(t)) return { kind: 'integer', value: Number(t), raw: t };
    if (isNumericLiteral(t)) return { kind: 'number', value: Number(t), raw: t };
    return { kind: 'raw', value: t, raw: t };
  }


  function buildParam(name, rawLiteral, spec, lineIndex, start, end) {
    const lit = classifyLiteral(rawLiteral);
    let kind = spec && spec.kind ? spec.kind : '';
    if (!kind) {
      if (lit.kind === 'string') kind = 'string';
      else if (lit.kind === 'integer') kind = 'integer';
      else if (lit.kind === 'number') kind = 'number';
      else if (lit.kind === 'boolean') kind = 'boolean';
      else kind = 'raw';
    }
    const param = {
      name: name,
      line: lineIndex,
      start: start,
      end: end,
      rawLiteral: rawLiteral,
      kind: kind,
      spec: spec && spec.spec ? spec.spec : {},
      value: '',
      quote: "'",
      boolStyle: 'capital',
      min: spec && spec.min,
      max: spec && spec.max,
      step: spec && spec.step,
      options: spec && spec.options ? spec.options : null
    };
    if (kind === 'string') {
      if (lit.kind === 'string') {
        param.value = lit.value;
        param.quote = lit.quote || "'";
      } else {
        param.value = rawLiteral.trim();
        param.quote = "'";
      }
    } else if (kind === 'raw') {
      param.value = rawLiteral;
    } else if (kind === 'integer') {
      const t = rawLiteral.trim();
      if (/^[+-]?\d+$/.test(t)) {
        param.value = String(parseInt(t, 10));
      } else {
        const n = Number(t);
        param.value = isFinite(n) ? String(Math.trunc(n)) : '0';
      }
    } else if (kind === 'number') {
      const t = rawLiteral.trim();
      if (isNumericLiteral(t)) {
        param.value = t;
      } else {
        const n = Number(t);
        param.value = isFinite(n) ? String(n) : '0';
      }
    } else if (kind === 'boolean') {
      const t = rawLiteral.trim();
      param.boolStyle = t === 'true' || t === 'false' ? 'lower' : 'capital';
      if (t === 'True' || t === 'true' || t === '1') param.value = true;
      else param.value = false;
    } else if (kind === 'slider') {
      const min = spec && typeof spec.min === 'number' ? spec.min : 0;
      const max = spec && typeof spec.max === 'number' ? spec.max : 100;
      let value = parseNumericValue(rawLiteral);
      if (value == null) value = min;
      if (value < min) value = min;
      if (value > max) value = max;
      param.min = min;
      param.max = max;
      param.step = spec && typeof spec.step === 'number' ? spec.step : 1;
      param.value = value;
      param.integerStyle = /^[+-]?\d+$/.test(rawLiteral.trim());
    } else if (kind === 'dropdown') {
      let currentLabel = '';
      if (lit.kind === 'string') {
        currentLabel = lit.value;
        param.quote = lit.quote || "'";
      } else if (lit.kind === 'boolean') {
        currentLabel = lit.style === 'lower' ? (lit.value ? 'true' : 'false') : (lit.value ? 'True' : 'False');
      } else if (lit.kind === 'integer' || lit.kind === 'number') {
        currentLabel = String(lit.value);
      } else {
        currentLabel = rawLiteral.trim();
      }
      param.value = currentLabel;
      const options = param.options || [];
      const found = options.some(function (opt) { return opt.label === currentLabel; });
      if (!found && currentLabel !== '') {
        param.options = options.concat([{ label: currentLabel, kind: 'string', value: currentLabel }]);
      }
    }
    return param;
  }

  function parseParamLine(line, lineIndex, lineStart) {
    if (!line || line.indexOf('#@param') === -1) return null;
    let searchEnd = line.length;
    while (searchEnd > 0) {
      const idx = line.lastIndexOf('#@param', searchEnd - 1);
      if (idx < 0) break;
      searchEnd = idx;
      if (idx === 0) continue;
      if (!/\s/.test(line.charAt(idx - 1))) continue;
      const prefix = line.slice(0, idx);
      const m = /^\s*([A-Za-z_]\w*)(\s*=)(.*)$/.exec(prefix);
      if (!m) continue;
      const group3 = m[3];
      const leadMatch = /^\s*/.exec(group3)[0];
      const literalRaw = group3.slice(leadMatch.length).replace(/\s+$/, '');
      const base = prefix.length - group3.length;
      let literalStart;
      let literalEnd;
      if (literalRaw) {
        literalStart = base + leadMatch.length;
        literalEnd = literalStart + literalRaw.length;
      } else {
        literalStart = base;
        literalEnd = base;
      }
      const spec = parseParamSpec(line.slice(idx + 7));
      return buildParam(
        m[1],
        literalRaw,
        spec,
        lineIndex,
        lineStart + literalStart,
        lineStart + literalEnd
      );
    }
    return null;
  }

  function parseFormSource(source) {
    const text = String(source == null ? '' : source);
    const lines = text.split('\n');
    let offset = 0;
    let hasTitleLine = false;
    let title = '';
    const params = [];
    for (let li = 0; li < lines.length; li++) {
      const rawLine = lines[li];
      const lineStart = offset;
      offset += rawLine.length + 1;
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!hasTitleLine) {
        const tm = /^\s*#@title(?:\s+(.*?))?\s*$/.exec(line);
        if (tm) {
          hasTitleLine = true;
          let t = tm[1] || '';
          t = t.replace(/\s*\{\s*display-mode\s*:\s*[^}]*\}\s*$/i, '').trim();
          title = t;
          continue;
        }
      }
      const param = parseParamLine(line, li, lineStart);
      if (param) params.push(param);
    }
    if (!hasTitleLine && params.length === 0) return null;
    return {
      title: title || 'Form',
      params: params,
      hasTitleLine: hasTitleLine
    };
  }

  function formSignature(form) {
    return JSON.stringify({
      title: form.title,
      params: form.params.map(function (p) {
        return {
          name: p.name,
          kind: p.kind,
          options: p.kind === 'dropdown' && p.options
            ? p.options.map(function (o) { return o.label + '|' + o.kind + '|' + String(o.value); })
            : null,
          min: p.kind === 'slider' ? p.min : null,
          max: p.kind === 'slider' ? p.max : null,
          step: p.kind === 'slider' ? p.step : null
        };
      })
    });
  }

  function formatSliderValue(param) {
    const n = Number(param.value);
    if (!isFinite(n)) return String(param.value);
    return String(n);
  }

  function encodeDropdownLiteral(param, label) {
    const options = Array.isArray(param.options) ? param.options : [];
    let option = null;
    for (let i = 0; i < options.length; i++) {
      if (options[i].label === label) { option = options[i]; break; }
    }
    if (!option) return encodeStringLiteral(label, param.quote || "'");
    if (option.kind === 'string') return encodeStringLiteral(option.value, param.quote || "'");
    if (option.kind === 'number') {
      const n = Number(option.value);
      return isFinite(n) ? String(n) : String(option.value);
    }
    if (option.kind === 'boolean') {
      return param.boolStyle === 'lower'
        ? (option.value ? 'true' : 'false')
        : (option.value ? 'True' : 'False');
    }
    return String(option.value);
  }

  function encodeControlLiteral(param, control) {
    if (!param || !control) return null;
    if (param.kind === 'boolean') {
      const checked = !!control.checked;
      if (param.boolStyle === 'lower') return checked ? 'true' : 'false';
      return checked ? 'True' : 'False';
    }
    if (param.kind === 'dropdown') {
      return encodeDropdownLiteral(param, String(control.value));
    }
    if (param.kind === 'slider') {
      const t = String(control.value == null ? '' : control.value).trim();
      if (!isNumericLiteral(t)) return null;
      return t;
    }
    if (param.kind === 'integer') {
      const t = String(control.value == null ? '' : control.value).trim();
      if (/^[+-]?\d+$/.test(t)) return t;
      if (isNumericLiteral(t) && Number.isInteger(Number(t))) return String(Number(t));
      return null;
    }
    if (param.kind === 'number') {
      const t = String(control.value == null ? '' : control.value).trim();
      if (!isNumericLiteral(t)) return null;
      return t;
    }
    if (param.kind === 'raw') {
      return String(control.value == null ? '' : control.value);
    }
    return encodeStringLiteral(String(control.value == null ? '' : control.value), param.quote || "'");
  }


  function formSourceFor(index, cell) {
    if (formState.localSources.has(index)) return formState.localSources.get(index);
    const info = bridge.infoByIndex.get(index);
    if (info && info.type === 'code' && typeof info.source === 'string') return info.source;
    return cell ? domCellSource(cell) : '';
  }

  function domCellSource(cell) {
    if (!cell) return '';
    const lines = cell.querySelectorAll('.jp-InputArea-editor .cm-line');
    if (lines.length) {
      return Array.prototype.map.call(lines, function (line) {
        return line.textContent || '';
      }).join('\n');
    }
    const content = cell.querySelector('.jp-InputArea-editor .cm-content');
    return content ? (content.textContent || '') : '';
  }

  function populateFormSelect(control, param) {
    const options = Array.isArray(param.options) ? param.options : [];
    const labels = options.map(function (opt) { return opt.label; });
    const current = typeof param.value === 'string' ? param.value : String(param.value == null ? '' : param.value);
    if (current !== '' && labels.indexOf(current) === -1) labels.push(current);
    const existing = Array.prototype.map.call(control.options || [], function (opt) { return opt.value; });
    let same = existing.length === labels.length;
    if (same) {
      for (let i = 0; i < labels.length; i++) {
        if (existing[i] !== labels[i]) { same = false; break; }
      }
    }
    if (!same) {
      while (control.firstChild) control.removeChild(control.firstChild);
      for (let i = 0; i < labels.length; i++) {
        const opt = document.createElement('option');
        opt.value = labels[i];
        opt.textContent = labels[i];
        control.appendChild(opt);
      }
    }
    if (current !== '' && labels.indexOf(current) !== -1) control.value = current;
    else if (control.options.length) control.selectedIndex = 0;
  }

  function syncFormControlValue(item, param, skipControl) {
    const control = item.control;
    if (!control || control === skipControl) return;
    if (param.kind === 'boolean') {
      control.checked = !!param.value;
    } else if (param.kind === 'dropdown') {
      populateFormSelect(control, param);
    } else if (param.kind === 'slider') {
      const min = String(param.min);
      const max = String(param.max);
      const step = String(param.step);
      if (control.min !== min) control.min = min;
      if (control.max !== max) control.max = max;
      if (control.step !== step) control.step = step;
      const wanted = String(param.value);
      if (control.value !== wanted) control.value = wanted;
      if (item.valueEl) item.valueEl.textContent = formatSliderValue(param);
    } else {
      const wanted = param.value == null ? '' : String(param.value);
      if (control.value !== wanted) control.value = wanted;
    }
  }

  function buildFormWidget(param, index, fieldIndex, hidden) {
    const widget = document.createElement('div');
    widget.className = 'colab-form-widget';
    widget.setAttribute('data-colab-param', param.name);
    widget.setAttribute('data-colab-kind', param.kind);
    widget.setAttribute('data-colab-field-index', String(fieldIndex));

    const label = document.createElement('label');
    label.className = 'colab-form-label';
    const controlId = 'colab-form-' + index + '-' + fieldIndex + '-' + param.name;
    label.setAttribute('for', controlId);
    label.textContent = param.name;
    widget.appendChild(label);

    let control;
    let valueEl = null;
    if (param.kind === 'boolean') {
      control = document.createElement('input');
      control.type = 'checkbox';
      control.className = 'colab-form-control colab-form-checkbox';
      control.id = controlId;
      control.checked = !!param.value;
      widget.appendChild(control);
    } else if (param.kind === 'dropdown') {
      control = document.createElement('select');
      control.className = 'colab-form-control colab-form-select';
      control.id = controlId;
      populateFormSelect(control, param);
      widget.appendChild(control);
    } else if (param.kind === 'slider') {
      const row = document.createElement('div');
      row.className = 'colab-form-slider-row';
      control = document.createElement('input');
      control.type = 'range';
      control.className = 'colab-form-control colab-form-range';
      control.id = controlId;
      control.min = String(param.min);
      control.max = String(param.max);
      control.step = String(param.step);
      control.value = String(param.value);
      valueEl = document.createElement('span');
      valueEl.className = 'colab-form-slider-value';
      valueEl.textContent = formatSliderValue(param);
      row.appendChild(control);
      row.appendChild(valueEl);
      widget.appendChild(row);
    } else {
      control = document.createElement('input');
      control.className = 'colab-form-control colab-form-input';
      control.id = controlId;
      if (param.kind === 'number') {
        control.type = 'number';
        control.step = 'any';
        control.value = param.value == null ? '' : String(param.value);
      } else if (param.kind === 'integer') {
        control.type = 'number';
        control.step = '1';
        control.value = param.value == null ? '' : String(param.value);
      } else {
        control.type = 'text';
        control.value = param.value == null ? '' : String(param.value);
      }
      widget.appendChild(control);
    }
    control.setAttribute('data-colab-field-index', String(fieldIndex));
    void hidden;
    return { widget: widget, control: control, valueEl: valueEl, fieldIndex: fieldIndex };
  }

  function shieldFormKeydown(event) {
    event.stopPropagation();
  }

  function updateFormHiddenState(cell, index) {
    const rendered = formState.render.get(cell);
    const hidden = formState.hidden.has(index);
    cell.classList.toggle('colab-form-code-hidden', hidden);
    if (!rendered) return;
    const label = hidden ? 'Show code' : 'Hide code';
    const toggle = rendered.toggleBtn;
    if (toggle) {
      if (toggle.title !== label) toggle.title = label;
      if (toggle.getAttribute('aria-label') !== label) toggle.setAttribute('aria-label', label);
      const expanded = hidden ? 'false' : 'true';
      if (toggle.getAttribute('aria-expanded') !== expanded) toggle.setAttribute('aria-expanded', expanded);
    }
    const codeBtn = rendered.codeBtn;
    if (codeBtn) {
      if (codeBtn.textContent !== label) codeBtn.textContent = label;
      if (codeBtn.getAttribute('aria-label') !== label) codeBtn.setAttribute('aria-label', label);
      const expanded = hidden ? 'false' : 'true';
      if (codeBtn.getAttribute('aria-expanded') !== expanded) codeBtn.setAttribute('aria-expanded', expanded);
    }
  }

  function cleanupFormCell(cell) {
    formState.render.delete(cell);
    cell.classList.remove('colab-form-cell', 'colab-form-code-hidden');
    const stale = cell.querySelectorAll('.colab-form-title, .colab-form-pane');
    for (let i = 0; i < stale.length; i++) stale[i].remove();
  }

  function applyFormCell(cell, index, form) {
    const signature = formSignature(form);
    let rendered = formState.render.get(cell);
    const wrapper = cell.querySelector(':scope > .jp-Cell-inputWrapper') || cell.querySelector('.jp-Cell-inputWrapper');
    if (!wrapper) {
      cleanupFormCell(cell);
      return;
    }
    const valid = !!(rendered &&
      rendered.signature === signature &&
      rendered.titleEl && rendered.titleEl.parentNode === cell &&
      rendered.paneEl && rendered.paneEl.parentNode === wrapper &&
      rendered.titleEl.isConnected && rendered.paneEl.isConnected);
    if (valid) {
      rendered.form = form;
      for (let i = 0; i < rendered.controls.length && i < form.params.length; i++) {
        syncFormControlValue(rendered.controls[i], form.params[i], document.activeElement);
      }
      cell.classList.add('colab-form-cell');
      updateFormHiddenState(cell, index);
      return;
    }

    cleanupFormCell(cell);

    const titleEl = document.createElement('div');
    titleEl.className = 'colab-form-title';
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'colab-form-toggle';
    toggleBtn.setAttribute('data-colab-action', 'toggle-form-code');
    toggleBtn.appendChild(U.icon('expandMore', 20));
    const heading = document.createElement('h3');
    heading.textContent = form.title;
    titleEl.appendChild(toggleBtn);
    titleEl.appendChild(heading);
    titleEl.addEventListener('keydown', shieldFormKeydown);

    const paneEl = document.createElement('div');
    paneEl.className = 'colab-form-pane';
    paneEl.addEventListener('keydown', shieldFormKeydown);
    const grid = document.createElement('div');
    grid.className = 'colab-form-grid';
    const controls = [];
    for (let i = 0; i < form.params.length; i++) {
      const item = buildFormWidget(form.params[i], index, i, formState.hidden.has(index));
      controls.push(item);
      grid.appendChild(item.widget);
    }
    paneEl.appendChild(grid);
    const footer = document.createElement('div');
    footer.className = 'colab-form-footer';
    const codeBtn = document.createElement('button');
    codeBtn.type = 'button';
    codeBtn.className = 'colab-form-code-btn';
    codeBtn.setAttribute('data-colab-action', 'toggle-form-code');
    codeBtn.textContent = 'Hide code';
    footer.appendChild(codeBtn);
    paneEl.appendChild(footer);

    wrapper.parentNode.insertBefore(titleEl, wrapper);
    wrapper.appendChild(paneEl);

    const state = {
      signature: signature,
      form: form,
      titleEl: titleEl,
      paneEl: paneEl,
      grid: grid,
      toggleBtn: toggleBtn,
      codeBtn: codeBtn,
      heading: heading,
      controls: controls
    };
    formState.render.set(cell, state);
    cell.classList.add('colab-form-cell');
    updateFormHiddenState(cell, index);
  }

  function syncForms(cells) {
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const index = cellIndexOf(cell);
      if (index < 0 || cellTypeOf(cell) !== 'code') {
        cleanupFormCell(cell);
        if (index >= 0) formState.hidden.delete(index);
        continue;
      }
      const source = formSourceFor(index, cell);
      const form = parseFormSource(source);
      if (!form) {
        cleanupFormCell(cell);
        formState.hidden.delete(index);
        continue;
      }
      applyFormCell(cell, index, form);
    }
  }


  function dropFormWrite(index) {
    const entry = formState.writes.get(index);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.inFlight = false;
      entry.queued = false;
      entry.seq = (entry.seq || 0) + 1;
    }
    formState.writes.delete(index);
  }

  function sendSourceWrite(index) {
    const entry = formState.writes.get(index);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!formState.localSources.has(index)) {
      formState.writes.delete(index);
      return;
    }
    if (entry.inFlight) {
      entry.queued = true;
      return;
    }
    if (!bridge.ready) {
      entry.timer = setTimeout(function () {
        entry.timer = null;
        sendSourceWrite(index);
      }, 600);
      return;
    }
    const source = formState.localSources.get(index);
    entry.inFlight = true;
    entry.queued = false;
    entry.seq = (entry.seq || 0) + 1;
    const seq = entry.seq;
    bridgeRequest('set-cell-source', { index: index, source: source }, FORM_WRITE_TIMEOUT_MS).then(function () {
      if (formState.writes.get(index) !== entry || entry.seq !== seq) return;
      entry.inFlight = false;
      if (entry.queued) {
        entry.queued = false;
        if (!entry.timer) sendSourceWrite(index);
      } else if (!entry.timer && !formState.localSources.has(index) && formState.writes.get(index) === entry) {
        formState.writes.delete(index);
      }
    }, function (err) {
      if (formState.writes.get(index) !== entry || entry.seq !== seq) return;
      entry.inFlight = false;
      entry.queued = false;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      const message = err && err.message ? err.message : String(err || '');
      const stale = /no longer exists|still loading|Unknown bridge action/i.test(message);
      const local = formState.localSources.get(index);
      const info = bridge.infoByIndex.get(index);
      if (!stale && local !== undefined && info && typeof info.source === 'string' && info.source === local) {
        formState.localSources.delete(index);
        formState.writes.delete(index);
        return;
      }
      const cellExists = !!document.querySelector('.jp-Notebook .jp-Cell[data-colab-index="' + index + '"]');
      formState.localSources.delete(index);
      dropFormWrite(index);
      if (cellExists && !stale) {
        const msg = friendlyError(message);
        if (msg) toast(msg, 'error');
        scheduleSync();
      }
    });
  }

  function queueSourceWrite(index, source, immediate) {
    formState.localSources.set(index, source);
    let entry = formState.writes.get(index);
    if (!entry) {
      entry = { timer: null, inFlight: false, queued: false, seq: 0 };
      formState.writes.set(index, entry);
    }
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (immediate) {
      sendSourceWrite(index);
      return;
    }
    entry.timer = setTimeout(function () {
      entry.timer = null;
      sendSourceWrite(index);
    }, FORM_DEBOUNCE_MS);
  }

  function cancelAllFormWrites() {
    formState.writes.forEach(function (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
      entry.inFlight = false;
      entry.queued = false;
      entry.seq = (entry.seq || 0) + 1;
    });
    formState.writes.clear();
  }

  function flushFormWrites() {
    const pendingWrites = [];
    formState.localSources.forEach(function (source, index) {
      pendingWrites.push({ index: index, source: source });
    });
    cancelAllFormWrites();
    formState.localSources.clear();
    if (!bridge.ready) return;
    for (let i = 0; i < pendingWrites.length; i++) {
      bridgeRequest('set-cell-source', {
        index: pendingWrites[i].index,
        source: pendingWrites[i].source
      }, 3000).catch(function () {});
    }
  }

  function reconcileFormState(state) {
    const cells = Array.isArray(state.cells) ? state.cells : [];
    const count = typeof state.cellCount === 'number' ? state.cellCount : cells.length;
    if (formState.lastCellCount !== -1 && formState.lastCellCount !== count) {
      cancelAllFormWrites();
      formState.localSources.clear();
      Array.from(formState.hidden).forEach(function (idx) {
        if (idx >= count) formState.hidden.delete(idx);
      });
    }
    formState.lastCellCount = count;
    const byIndex = new Map();
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] && typeof cells[i].index === 'number') byIndex.set(cells[i].index, cells[i]);
    }
    formState.localSources.forEach(function (source, index) {
      const c = byIndex.get(index);
      if (!c || c.type !== 'code') {
        dropFormWrite(index);
        formState.localSources.delete(index);
        return;
      }
      if (typeof c.source !== 'string' || c.source !== source) {
        const entry = formState.writes.get(index);
        const busy = !!(entry && (entry.timer || entry.inFlight || entry.queued));
        if (!busy) {
          dropFormWrite(index);
          formState.localSources.delete(index);
        }
        return;
      }
      formState.localSources.delete(index);
      const entry = formState.writes.get(index);
      if (entry) {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        entry.queued = false;
        if (!entry.inFlight) formState.writes.delete(index);
      }
    });
    Array.from(formState.writes.keys()).forEach(function (index) {
      if (!byIndex.has(index)) {
        dropFormWrite(index);
        formState.localSources.delete(index);
      }
    });
  }

  function applyFormControl(control, immediate) {
    if (!control || !control.closest) return;
    const pane = control.closest('.colab-form-pane');
    if (!pane) return;
    const cell = control.closest('.jp-Cell');
    if (!cell) return;
    const index = parseInt(cell.getAttribute('data-colab-index'), 10);
    if (isNaN(index)) return;
    const rendered = formState.render.get(cell);
    if (!rendered) return;
    const widget = control.closest('.colab-form-widget');
    if (!widget) return;
    const fieldIndex = parseInt(widget.getAttribute('data-colab-field-index'), 10);
    if (isNaN(fieldIndex)) return;
    const source = formSourceFor(index, cell);
    const parsed = parseFormSource(source);
    if (!parsed) return;
    const param = parsed.params[fieldIndex];
    if (!param) return;
    const expectedName = widget.getAttribute('data-colab-param');
    if (expectedName && param.name !== expectedName) return;
    const literal = encodeControlLiteral(param, control);
    if (literal == null) return;
    const nextSource = source.slice(0, param.start) + literal + source.slice(param.end);
    if (param.kind === 'slider') {
      const valueEl = widget.querySelector('.colab-form-slider-value');
      if (valueEl) {
        const nextParsed = parseFormSource(nextSource);
        if (nextParsed && nextParsed.params[fieldIndex]) {
          valueEl.textContent = formatSliderValue(nextParsed.params[fieldIndex]);
        }
      }
    }
    if (nextSource === source) {
      // A debounced input edit already stored this value locally; a change
      // event (blur/Enter) must flush it immediately instead of waiting.
      if (immediate && formState.localSources.has(index)) {
        const pending = formState.writes.get(index);
        if (pending && (pending.timer || pending.queued)) sendSourceWrite(index);
      }
      return;
    }
    const nextForm = parseFormSource(nextSource);
    if (nextForm) {
      rendered.form = nextForm;
      for (let i = 0; i < rendered.controls.length && i < nextForm.params.length; i++) {
        syncFormControlValue(rendered.controls[i], nextForm.params[i], document.activeElement);
      }
    }
    queueSourceWrite(index, nextSource, immediate);
  }

  function isFormControlTarget(target) {
    return !!(target && target.closest && target.classList &&
      target.classList.contains('colab-form-control') &&
      target.closest('.colab-form-pane'));
  }

  function onFormInput(event) {
    if (!active) return;
    const target = event.target;
    if (!isFormControlTarget(target)) return;
    if (target.tagName === 'SELECT') return;
    const type = (target.getAttribute('type') || '').toLowerCase();
    if (target.tagName === 'INPUT' && (type === 'checkbox' || type === 'range')) return;
    applyFormControl(target, false);
  }

  function onFormChange(event) {
    if (!active) return;
    const target = event.target;
    if (!isFormControlTarget(target)) return;
    applyFormControl(target, true);
  }

  function toggleFormCode(cell, index) {
    if (!cell || isNaN(index)) return;
    if (formState.hidden.has(index)) formState.hidden.delete(index);
    else formState.hidden.add(index);
    updateFormHiddenState(cell, index);
  }


  function syncCells() {
    const cells = document.querySelectorAll('.jp-Notebook .jp-Cell');
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const badge = isKaggleBadgeCell(cell);
      if (cell.classList.contains('colab-kaggle-badge') !== badge) {
        cell.classList.toggle('colab-kaggle-badge', badge);
      }
      const index = cellIndexOf(cell);
      if (index < 0) continue;
      const type = cellTypeOf(cell);
      const parts = ensureCellUi(cell, index, type);
      updateCellUi(cell, parts.gutter, index, type);
    }
    syncForms(cells);
    syncSectionUi(cells);
  }

  /* ------------------------------------------------------------------ *
   * Mutation observer (filters out CodeMirror / output noise)
   * ------------------------------------------------------------------ */

  function onMutations(mutations) {
    if (!active) return;
    let relevant = false;
    for (let i = 0; i < mutations.length && !relevant; i++) {
      const m = mutations[i];
      const target = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!target || !target.closest) continue;
      if (target.closest('.cm-editor, .colab-gutter, .colab-cell-toolbar, .colab-add-bar, .colab-toc, #colab-toasts, .jp-OutputArea-output, .colab-form-title, .colab-form-pane')) continue;

      if (m.type === 'attributes') {
        if (m.attributeName === 'class' && target.classList &&
          (target.classList.contains('jp-Cell') || target.classList.contains('jp-Notebook') || target.classList.contains('jp-NotebookPanel'))) {
          relevant = true;
        } else if (m.attributeName === 'data-windowed-list-index') {
          relevant = true;
        }
        continue;
      }
      if (m.type === 'characterData') {
        if (target.closest('.jp-InputArea-prompt')) relevant = true;
        continue;
      }
      if (m.type === 'childList') {
        if (target.classList && (target.classList.contains('jp-WindowedPanel-viewport') || target.classList.contains('jp-Notebook') || target.classList.contains('jp-NotebookPanel') || target.classList.contains('jp-NotebookPanel-notebook') || target.id === 'main-panel')) {
          relevant = true;
          break;
        }
        for (let j = 0; j < m.addedNodes.length && !relevant; j++) {
          const n = m.addedNodes[j];
          if (n.nodeType !== 1) continue;
          if ((n.classList && (n.classList.contains('jp-NotebookPanel') || n.classList.contains('jp-Notebook') || n.classList.contains('jp-Cell') || n.classList.contains('jp-WindowedPanel-viewport'))) ||
            (n.querySelector && n.querySelector('.jp-NotebookPanel, .jp-Notebook, .jp-Cell'))) {
            relevant = true;
          }
        }
      }
    }
    if (relevant) scheduleSync();
  }

  /* ------------------------------------------------------------------ *
   * Delegated UI events
   * ------------------------------------------------------------------ */

  const OWN_UI_SELECTOR = '.colab-gutter, .colab-section-toggle, .colab-cell-toolbar, .colab-add-bar, .colab-toc, #colab-toasts, .colab-form-title, .colab-form-pane';

  function onDocMouseDown(event) {
    if (!active) return;
    const target = event.target;
    if (target && target.closest && target.closest(OWN_UI_SELECTOR)) {
      // Keep notebook selection / cell focus untouched while using our controls.
      event.stopPropagation();
    }
  }

  function onDocClick(event) {
    if (!active) return;
    const target = event.target;
    if (!target || !target.closest) return;
    const actionEl = target.closest('[data-colab-action]');
    if (actionEl) {
      event.preventDefault();
      event.stopPropagation();
      handleUiAction(actionEl, event);
      return;
    }
    const tocItem = target.closest('.colab-toc-item[data-cell-index]');
    if (tocItem) {
      event.preventDefault();
      event.stopPropagation();
      const idx = parseInt(tocItem.getAttribute('data-cell-index'), 10);
      if (!isNaN(idx)) doAction('focus-cell', { index: idx });
    }
  }

  function handleUiAction(actionEl, event) {
    const action = actionEl.getAttribute('data-colab-action');
    const cell = actionEl.closest('.jp-Cell');
    const index = cell ? parseInt(cell.getAttribute('data-colab-index'), 10) : NaN;
    const hasIndex = !isNaN(index);
    const type = cell ? cell.getAttribute('data-colab-cell-type') : 'code';

    switch (action) {
      case 'run-cell': {
        // The gutter's button doubles as a stop button while the cell runs.
        if (actionEl.getAttribute('data-mode') === 'stop') {
          doAction('interrupt');
        } else {
          doAction('run-cell', hasIndex ? { index: index } : {});
        }
        break;
      }
      case 'add-above':
        doAction('add-cell', hasIndex ? { type: 'code', where: 'above', index: index } : { type: 'code', where: 'above' });
        break;
      case 'add-below':
        doAction('add-cell', hasIndex ? { type: 'code', where: 'below', index: index } : { type: 'code', where: 'below' });
        break;
      case 'move-up':
        if (hasIndex) doAction('move-cell-up', { index: index });
        break;
      case 'move-down':
        if (hasIndex) doAction('move-cell-down', { index: index });
        break;
      case 'change-type': {
        const targetType = type === 'code' ? 'markdown' : 'code';
        if (hasIndex) doAction('change-cell-type', { index: index, type: targetType });
        break;
      }
      case 'copy-cell':
        if (hasIndex) {
          doAction('copy-cell', { index: index }).then(function (res) {
            if (res) toast('Cell copied. Use Edit → Paste cell to place it.', 'success', 2600);
          });
        }
        break;
      case 'delete-cell':
        if (hasIndex) doAction('delete-cell', { index: index });
        break;
      case 'toggle-section':
        if (cell) toggleSection(cell, !!event.shiftKey);
        break;
      case 'toggle-form-code':
        if (cell && hasIndex) toggleFormCode(cell, index);
        break;
      case 'add-code':
        doAction('add-cell', { type: 'code', where: 'below' });
        break;
      case 'add-text':
        doAction('add-cell', { type: 'markdown', where: 'below' });
        break;
      case 'toc-item': {
        const tocIndex = parseInt(actionEl.getAttribute('data-cell-index'), 10);
        if (!isNaN(tocIndex)) doAction('focus-cell', { index: tocIndex });
        break;
      }
      case 'close-toc':
        updateSettings({ tocOpen: false });
        break;
      default:
        break;
    }
    void event;
  }

  function doAction(action, payload) {
    if (!bridge.ready) {
      toast('The notebook is still loading. Try again in a moment.');
      return Promise.resolve(null);
    }
    const data = payload || {};
    const runDirect = function () {
      return bridgeRequest(action, data, 10000).then(function (result) {
        return result == null ? {} : result;
      }, function (err) {
        const msg = friendlyError(err && err.message ? err.message : String(err));
        if (msg) toast(msg, 'error');
        return null;
      });
    };
    if (shouldDelegateRuntimeAction(action)) {
      return requestParentDelegation(action, data).then(function (decision) {
        if (decision && decision.accepted) return { delegated: true };
        return runDirect();
      });
    }
    return runDirect();
  }

  /* ------------------------------------------------------------------ *
   * Keyboard shortcuts (capture phase on window, before JupyterLab)
   * ------------------------------------------------------------------ */

  function isPlainEditable(target) {
    if (!target || !target.tagName) return false;
    const tag = target.tagName.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable && !(target.closest && target.closest('.cm-editor'))) return true;
    return false;
  }

  function shortcutBlocked(target) {
    if (target && target.closest) {
      if (target.closest('.jp-Dialog, .lm-Dialog, .lm-Menu, .lm-CommandPalette, .colab-toc, #colab-toasts, .jp-Notification, .colab-form-title, .colab-form-pane')) return true;
    }
    if (document.querySelector('.jp-Dialog, .lm-Dialog, .lm-CommandPalette')) return true;
    return false;
  }

  function inCommandMode(target) {
    if (isPlainEditable(target)) return false;
    if (target && target.closest && target.closest('.cm-editor')) return false;
    const notebook = document.querySelector('.jp-Notebook');
    if (!notebook) return false;
    if (notebook.classList.contains('jp-mod-editMode')) return false;
    return true;
  }

  function isJupyterModalOpen() {
    return !!document.querySelector('.jp-Dialog, .lm-Dialog, .lm-CommandPalette');
  }

  function consumeEvent(event) {
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
  }

  function onKeydownCapture(event) {
    if (!active || !settings.enabled) return;
    if (event.defaultPrevented || event.isComposing) return;
    if (shortcutBlocked(event.target)) return;

    const target = event.target;
    if (!bridge.ready && !/^f9$/i.test(String(event.key)) && !event.ctrlKey && !event.metaKey) return;

    const mods = event.ctrlKey || event.metaKey;
    const plain = !mods && !event.altKey && !event.shiftKey;

    // Command-mode single-key shortcuts added by Colab Mode.
    if (settings.colabShortcuts && plain && inCommandMode(target)) {
      const key = String(event.key || '').toLowerCase();
      if (key === 'l') {
        consumeEvent(event);
        toggleLineNumbers();
        return;
      }
      if (key === 'h' || event.key === '?') {
        consumeEvent(event);
        postEvent('open-shortcuts');
        return;
      }
    }

    if (isJupyterModalOpen()) return;
    if (isPlainEditable(target)) return;

    // The palette has its own switch and also works when Colab shortcuts are off.
    if (U.matchShortcut(event, C.SHORTCUTS.PALETTE, IS_MAC)) {
      if (!settings.commandPalette) return;
      consumeEvent(event);
      postEvent('open-palette');
      return;
    }

    if (!settings.colabShortcuts) return;

    const run = function (action) {
      consumeEvent(event);
      if (!bridge.ready) {
        toast('The notebook is still loading. Try again in a moment.');
        return;
      }
      doAction(action);
    };

    if (U.matchShortcut(event, C.SHORTCUTS.RUN_ALL, IS_MAC)) {
      run('run-all');
      return;
    }
    if (U.matchShortcut(event, C.SHORTCUTS.SAVE, IS_MAC)) {
      consumeEvent(event);
      if (bridge.ready) {
        bridgeRequest('save', {}, 6000).catch(function () {});
      }
      return;
    }
    if (U.matchShortcut(event, C.SHORTCUTS.RUN_CELL, IS_MAC)) {
      run('run-cell');
      return;
    }
    if (U.matchShortcut(event, C.SHORTCUTS.RUN_AND_ADVANCE, IS_MAC)) {
      run('run-cell-advance');
      return;
    }
    if (U.matchShortcut(event, C.SHORTCUTS.RUN_AND_INSERT, IS_MAC)) {
      run('run-cell-insert');
      return;
    }
    void mods;
  }

  /* ------------------------------------------------------------------ *
   * Storage + boot
   * ------------------------------------------------------------------ */

  function boot() {
    U.onSettingsChanged(function (patch) {
      const merged = Object.assign({}, settings, U.pickSettingKeys(patch));
      applySettings(U.sanitizeSettings(merged));
    });

    U.loadSettings(function (loaded) {
      applySettings(loaded);
      if (loaded.enabled) startBridgeProbe(true);
    });

    // Always announce ourselves; the outer page may have loaded first.
    postEvent('hello', helloPayload());

    // If the bridge was ready before the content script attached, grab state.
    startBridgeProbe(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();

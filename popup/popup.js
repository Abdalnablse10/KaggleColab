/*
 * Colab Mode for Kaggle — action popup controller.
 *
 * Reads and writes the same chrome.storage.sync keys as the content scripts,
 * so every control here takes effect immediately on open Kaggle tabs.
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function () {
  'use strict';

  const CM = globalThis.ColabMode;
  if (!CM || !CM.constants || !CM.util) return;
  const U = CM.util;

  const SWITCHES = {
    'pop-enabled': 'enabled',
    'pop-compact': 'compact',
    'pop-toc-open': 'tocOpen',
    'pop-line-numbers': 'lineNumbers',
    'pop-run-buttons': 'showRunButtons',
    'pop-toolbar': 'showCellToolbar',
    'pop-add-bar': 'showAddBar',
    'pop-palette': 'commandPalette',
    'pop-shortcuts': 'colabShortcuts'
  };

  let settings = U.sanitizeSettings({});

  function $(id) {
    return document.getElementById(id);
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-colab-theme', U.resolveTheme(settings.theme));
  }

  function updateRangeFill(input) {
    if (!input) return;
    const min = Number(input.min);
    const max = Number(input.max);
    const val = Number(input.value);
    const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    input.style.setProperty('--cm-fill', pct + '%');
  }

  function render() {
    applyTheme();
    Object.keys(SWITCHES).forEach(function (id) {
      const input = $(id);
      if (input) input.checked = !!settings[SWITCHES[id]];
    });

    const themeButtons = document.querySelectorAll('[data-theme-option]');
    Array.prototype.forEach.call(themeButtons, function (btn) {
      const active = btn.getAttribute('data-theme-option') === settings.theme;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
    });

    const range = $('pop-font-size');
    if (range) {
      range.value = String(settings.fontSize);
      updateRangeFill(range);
    }
    const sizeLabel = $('pop-font-size-value');
    if (sizeLabel) sizeLabel.textContent = settings.fontSize + 'px';

    const body = $('pop-body');
    if (body) body.classList.toggle('is-disabled', !settings.enabled);
  }

  function save(patch) {
    settings = U.sanitizeSettings(Object.assign({}, settings, patch));
    render();
    U.saveSettings(patch, function (ok) {
      if (!ok) setHint('error', 'Settings could not be saved. Try again.');
    });
  }

  function setHint(state, message) {
    const box = $('pop-page-hint');
    const text = $('pop-page-hint-text');
    if (!box || !text) return;
    box.setAttribute('data-state', state);
    text.textContent = message;
  }

  function updatePageHint() {
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.query) {
      setHint('unknown', 'Open a Kaggle Notebook (kaggle.com/code) to use Colab Mode.');
      return;
    }
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        void (chrome.runtime && chrome.runtime.lastError);
        const tab = tabs && tabs[0];
        if (!tab || !tab.url) {
          setHint('unknown', 'Open a Kaggle Notebook (kaggle.com/code) to use Colab Mode.');
          return;
        }
        let url;
        try {
          url = new URL(tab.url);
        } catch (err) {
          setHint('unknown', 'Open a Kaggle Notebook (kaggle.com/code) to use Colab Mode.');
          return;
        }
        const host = url.hostname.toLowerCase();
        const onKaggle = host === 'kaggle.com' || host.endsWith('.kaggle.com');
        if (!onKaggle) {
          setHint('other', 'Open a Kaggle Notebook (kaggle.com/code) to use Colab Mode.');
          return;
        }
        const path = url.pathname || '';
        if (/^\/(code|notebooks)\/?$/.test(path)) {
          setHint('kaggle', 'Pick a notebook on Kaggle to open the Colab-style editor.');
        } else if (/^\/(code|notebooks)\/[^/]+\/[^/]+/.test(path)) {
          setHint('editor', 'Kaggle Notebook detected — Colab Mode applies to this tab.');
        } else {
          setHint('kaggle', 'Open a Kaggle Notebook to use Colab Mode.');
        }
      });
    } catch (err) {
      setHint('unknown', 'Open a Kaggle Notebook (kaggle.com/code) to use Colab Mode.');
    }
  }

  function wireSwitches() {
    Object.keys(SWITCHES).forEach(function (id) {
      const input = $(id);
      if (!input) return;
      input.addEventListener('change', function () {
        const patch = {};
        patch[SWITCHES[id]] = !!input.checked;
        save(patch);
      });
    });
  }

  function wireTheme() {
    const buttons = Array.prototype.slice.call(document.querySelectorAll('[data-theme-option]'));
    buttons.forEach(function (btn, index) {
      btn.addEventListener('click', function () {
        save({ theme: btn.getAttribute('data-theme-option') });
      });
      btn.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        const step = (event.key === 'ArrowRight' || event.key === 'ArrowDown') ? 1 : -1;
        const next = buttons[(index + step + buttons.length) % buttons.length];
        save({ theme: next.getAttribute('data-theme-option') });
        next.focus();
      });
    });
  }

  function wireRange() {
    const range = $('pop-font-size');
    if (!range) return;
    range.addEventListener('input', function () {
      const next = U.sanitizeSettings(Object.assign({}, settings, { fontSize: Number(range.value) }));
      const label = $('pop-font-size-value');
      if (label) label.textContent = next.fontSize + 'px';
      updateRangeFill(range);
    });
    range.addEventListener('change', function () {
      const next = U.sanitizeSettings(Object.assign({}, settings, { fontSize: Number(range.value) }));
      save({ fontSize: next.fontSize });
    });
  }

  function wireOptionsButton() {
    const btn = $('pop-open-options');
    if (!btn) return;
    btn.addEventListener('click', function () {
      try {
        const res = chrome.runtime.openOptionsPage();
        if (res && typeof res.then === 'function') res.catch(function () {});
        window.setTimeout(function () {
          try { window.close(); } catch (err) { /* ignore */ }
        }, 60);
      } catch (err) {
        try {
          window.open(chrome.runtime.getURL('options/options.html'), '_blank', 'noopener');
        } catch (e2) { /* ignore */ }
      }
    });
  }

  function init() {
    wireSwitches();
    wireTheme();
    wireRange();
    wireOptionsButton();

    U.watchSystemTheme(function () {
      if (settings.theme === 'system') applyTheme();
    });

    U.onSettingsChanged(function (patch) {
      if (!patch || typeof patch !== 'object') return;
      settings = U.sanitizeSettings(Object.assign({}, settings, patch));
      render();
    });

    U.loadSettings(function (loaded) {
      settings = loaded;
      render();
    });

    updatePageHint();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

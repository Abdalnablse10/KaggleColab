/*
 * Colab Mode for Kaggle — options page controller.
 *
 * Every control saves immediately to chrome.storage.sync (custom CSS is
 * debounced while typing). Storage change events keep multiple open settings
 * pages and the popup in sync.
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function () {
  'use strict';

  const CM = globalThis.ColabMode;
  if (!CM || !CM.constants || !CM.util) return;
  const C = CM.constants;
  const U = CM.util;
  const IS_MAC = U.isMacPlatform();

  const SWITCHES = {
    'opt-enabled': 'enabled',
    'opt-compact': 'compact',
    'opt-toc-open': 'tocOpen',
    'opt-line-numbers': 'lineNumbers',
    'opt-run-buttons': 'showRunButtons',
    'opt-toolbar': 'showCellToolbar',
    'opt-add-bar': 'showAddBar',
    'opt-palette': 'commandPalette',
    'opt-shortcuts': 'colabShortcuts'
  };

  let settings = U.sanitizeSettings({});
  let cssTimer = null;
  let savedTimer = null;
  let resetTimer = null;

  function $(id) {
    return document.getElementById(id);
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-colab-theme', U.resolveTheme(settings.theme));
  }

  function setSavedState(message, kind) {
    const el = $('opt-saved');
    if (!el) return;
    if (savedTimer) {
      clearTimeout(savedTimer);
      savedTimer = null;
    }
    el.textContent = message;
    el.classList.toggle('is-visible', kind === 'saved');
    el.classList.toggle('is-error', kind === 'error');
    if (kind !== 'static') {
      savedTimer = setTimeout(function () {
        savedTimer = null;
        el.classList.remove('is-visible', 'is-error');
        el.textContent = 'Changes save automatically';
      }, 1900);
    }
  }

  function updateRangeFill(input) {
    if (!input) return;
    const min = Number(input.min);
    const max = Number(input.max);
    const val = Number(input.value);
    const pct = max > min ? Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100)) : 0;
    input.style.setProperty('--cm-fill', pct + '%');
  }

  function updateCssCount() {
    const textarea = $('opt-custom-css');
    const count = $('opt-css-count');
    if (!textarea || !count) return;
    const max = C.LIMITS.customCssMax || 6000;
    count.textContent = textarea.value.length + ' / ' + max;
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

    const range = $('opt-font-size');
    if (range) {
      range.value = String(settings.fontSize);
      updateRangeFill(range);
    }
    const sizeLabel = $('opt-font-size-value');
    if (sizeLabel) sizeLabel.textContent = settings.fontSize + 'px';

    const textarea = $('opt-custom-css');
    if (textarea) {
      const max = C.LIMITS.customCssMax || 6000;
      if (textarea.maxLength !== max) textarea.maxLength = max;
      if (textarea.value !== settings.customCss && document.activeElement !== textarea) {
        textarea.value = settings.customCss;
      }
      updateCssCount();
    }
  }

  function save(patch) {
    settings = U.sanitizeSettings(Object.assign({}, settings, patch));
    render();
    U.saveSettings(patch, function (ok) {
      if (ok) setSavedState('Saved', 'saved');
      else setSavedState('Could not save settings', 'error');
    });
  }

  function renderShortcuts() {
    const wrap = $('opt-shortcuts');
    if (!wrap) return;
    wrap.innerHTML = '';
    (C.KEYBOARD_REFERENCE || []).forEach(function (group) {
      const list = U.el('ul', { className: 'cm-shortcuts-list' });
      (group.items || []).forEach(function (item) {
        const keys = U.el('span', { className: 'cm-shortcut-keys' });
        U.formatShortcutList(item.keys, IS_MAC).split(' / ').forEach(function (alternative) {
          alternative.split(', ').forEach(function (part) {
            const label = part.trim();
            if (label) keys.appendChild(U.el('span', { className: 'colab-kbd', text: label }));
          });
        });
        list.appendChild(U.el('li', null, [
          U.el('span', { className: 'cm-shortcut-label', text: item.label }),
          keys
        ]));
      });
      wrap.appendChild(U.el('section', { className: 'cm-shortcuts-group' }, [
        U.el('h3', { text: group.group }),
        list
      ]));
    });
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
    const range = $('opt-font-size');
    if (!range) return;
    range.addEventListener('input', function () {
      const next = U.sanitizeSettings(Object.assign({}, settings, { fontSize: Number(range.value) }));
      const label = $('opt-font-size-value');
      if (label) label.textContent = next.fontSize + 'px';
      updateRangeFill(range);
    });
    range.addEventListener('change', function () {
      const next = U.sanitizeSettings(Object.assign({}, settings, { fontSize: Number(range.value) }));
      save({ fontSize: next.fontSize });
    });
  }

  function wireCustomCss() {
    const textarea = $('opt-custom-css');
    if (!textarea) return;
    textarea.addEventListener('input', function () {
      const max = C.LIMITS.customCssMax || 6000;
      if (textarea.value.length > max) {
        textarea.value = textarea.value.slice(0, max);
      }
      updateCssCount();
      if (cssTimer) clearTimeout(cssTimer);
      cssTimer = setTimeout(function () {
        cssTimer = null;
        save({ customCss: textarea.value });
      }, 400);
    });

    const clearBtn = $('opt-css-reset');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        if (cssTimer) {
          clearTimeout(cssTimer);
          cssTimer = null;
        }
        textarea.value = '';
        updateCssCount();
        save({ customCss: '' });
        if (document.activeElement !== textarea) {
          try { textarea.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
        }
      });
    }
  }

  function disarmReset() {
    const btn = $('opt-reset-all');
    if (resetTimer) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
    if (!btn) return;
    btn.classList.remove('is-confirming');
    btn.textContent = 'Reset all settings';
  }

  function wireReset() {
    const btn = $('opt-reset-all');
    if (!btn) return;
    btn.addEventListener('click', function () {
      if (!btn.classList.contains('is-confirming')) {
        btn.classList.add('is-confirming');
        btn.textContent = 'Click again to reset everything';
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(disarmReset, 3200);
        return;
      }
      disarmReset();
      if (cssTimer) {
        clearTimeout(cssTimer);
        cssTimer = null;
      }
      const defaults = U.sanitizeSettings(C.SETTINGS || {});
      settings = defaults;
      render();
      U.saveSettings(defaults, function (ok) {
        if (ok) setSavedState('Defaults restored', 'saved');
        else setSavedState('Could not reset settings', 'error');
      });
    });
  }

  function init() {
    const versionEl = $('opt-version');
    if (versionEl) versionEl.textContent = (C.NAME || 'Colab Mode for Kaggle') + ' v' + (C.VERSION || '');

    renderShortcuts();
    wireSwitches();
    wireTheme();
    wireRange();
    wireCustomCss();
    wireReset();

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
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();

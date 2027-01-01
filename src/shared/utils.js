/*
 * Colab Mode for Kaggle — shared helpers.
 *
 * Pure helpers (settings sanitation, shortcut matching, fuzzy search, TOC
 * extraction, formatting) live at the top and are unit-tested in tests/.
 * DOM and chrome.* helpers below are only touched by the content scripts.
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function (root) {
  'use strict';

  const ColabMode = (root.ColabMode = root.ColabMode || {});
  const C = ColabMode.constants || {};

  /* ------------------------------------------------------------------ *
   * Pure helpers
   * ------------------------------------------------------------------ */

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function toInt(value, fallback) {
    const n = typeof value === 'number' ? value : parseInt(value, 10);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function uid(prefix) {
    return (prefix || 'id') + '-' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function debounce(fn, wait) {
    let timer = null;
    function debounced() {
      const args = arguments;
      const self = this;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        timer = null;
        fn.apply(self, args);
      }, wait);
    }
    debounced.cancel = function () {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    debounced.flush = function () {
      if (timer) {
        clearTimeout(timer);
        timer = null;
        fn.apply(this, arguments);
      }
    };
    return debounced;
  }

  function asBool(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
  }

  /** Merge raw storage data over the defaults, validating every field. */
  function sanitizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const D = C.SETTINGS || {};
    const L = C.LIMITS || { fontSizeMin: 11, fontSizeMax: 18, fontSizeDefault: 14, customCssMax: 6000 };
    const themes = C.THEMES || ['system', 'light', 'dark'];

    const theme = themes.indexOf(src.theme) !== -1 ? src.theme : (D.theme || 'system');
    let fontSize = toInt(src.fontSize, D.fontSize || L.fontSizeDefault);
    fontSize = clamp(fontSize, L.fontSizeMin, L.fontSizeMax);

    let customCss = typeof src.customCss === 'string' ? src.customCss : (D.customCss || '');
    if (customCss.length > L.customCssMax) customCss = customCss.slice(0, L.customCssMax);

    return {
      enabled: asBool(src.enabled, asBool(D.enabled, true)),
      theme: theme,
      colabShortcuts: asBool(src.colabShortcuts, asBool(D.colabShortcuts, true)),
      commandPalette: asBool(src.commandPalette, asBool(D.commandPalette, true)),
      showRunButtons: asBool(src.showRunButtons, asBool(D.showRunButtons, true)),
      showCellToolbar: asBool(src.showCellToolbar, asBool(D.showCellToolbar, true)),
      showAddBar: asBool(src.showAddBar, asBool(D.showAddBar, true)),
      tocOpen: asBool(src.tocOpen, asBool(D.tocOpen, false)),
      lineNumbers: asBool(src.lineNumbers, asBool(D.lineNumbers, false)),
      compact: asBool(src.compact, asBool(D.compact, false)),
      fontSize: fontSize,
      customCss: customCss
    };
  }

  /** Pick only known setting keys from a patch (used before chrome.storage.set). */
  function pickSettingKeys(patch) {
    const out = {};
    if (!patch || typeof patch !== 'object') return out;
    const keys = C.SETTING_KEYS || [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (Object.prototype.hasOwnProperty.call(patch, key)) out[key] = patch[key];
    }
    return out;
  }

  function isMacPlatform(nav) {
    const n = nav || (typeof navigator !== 'undefined' ? navigator : null);
    if (!n) return false;
    const platform = (n.userAgentData && n.userAgentData.platform) || n.platform || '';
    if (/mac|iphone|ipad|ipod/i.test(platform)) return true;
    if (platform) return false;
    return /mac os x|macintosh/i.test(n.userAgent || '');
  }

  /* ---------------------------- shortcuts --------------------------- */

  function normalizeEventKey(key) {
    const k = String(key == null ? '' : key);
    if (k === ' ' || k === 'Spacebar') return 'space';
    if (k === 'Esc') return 'escape';
    return k.toLowerCase();
  }

  function parseShortcut(spec) {
    const parts = String(spec || '').split('+').map(function (p) { return p.trim(); }).filter(function (p) { return p.length > 0; });
    const key = parts.length ? parts.pop() : '';
    const mods = { mod: false, ctrl: false, meta: false, shift: false, alt: false };
    for (let i = 0; i < parts.length; i++) {
      switch (parts[i].toLowerCase()) {
        case 'mod': mods.mod = true; break;
        case 'ctrl': case 'control': mods.ctrl = true; break;
        case 'meta': case 'cmd': case 'command': mods.meta = true; break;
        case 'shift': mods.shift = true; break;
        case 'alt': case 'option': mods.alt = true; break;
        default: break;
      }
    }
    return { key: key, mods: mods };
  }

  /** Exact keyboard-event match for a spec such as "Mod+Shift+P". */
  function matchShortcut(event, spec, isMac) {
    if (!event) return false;
    const parsed = parseShortcut(spec);
    if (!parsed.key) return false;
    const m = parsed.mods;
    const wantCtrl = m.ctrl || (m.mod && !isMac);
    const wantMeta = m.meta || (m.mod && !!isMac);
    if (!!event.ctrlKey !== wantCtrl) return false;
    if (!!event.metaKey !== wantMeta) return false;
    if (!!event.shiftKey !== !!m.shift) return false;
    if (!!event.altKey !== !!m.alt) return false;
    return normalizeEventKey(event.key) === normalizeEventKey(parsed.key);
  }

  function formatShortcut(spec, isMac) {
    const parsed = parseShortcut(spec);
    const parts = [];
    const m = parsed.mods;
    if (m.ctrl) parts.push(isMac ? '⌃' : 'Ctrl');
    if (m.mod) parts.push(isMac ? '⌘' : 'Ctrl');
    if (m.alt) parts.push(isMac ? '⌥' : 'Alt');
    if (m.shift) parts.push(isMac ? '⇧' : 'Shift');
    if (m.meta && !m.mod) parts.push(isMac ? '⌘' : 'Meta');
    const lower = parsed.key.toLowerCase();
    const special = {
      enter: isMac ? '↩' : 'Enter',
      escape: 'Esc',
      arrowup: '↑',
      arrowdown: '↓',
      arrowleft: '←',
      arrowright: '→',
      space: 'Space',
      backspace: isMac ? '⌫' : 'Backspace',
      delete: isMac ? '⌦' : 'Del',
      tab: 'Tab'
    };
    let keyLabel = special[lower];
    if (!keyLabel) keyLabel = parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key;
    parts.push(keyLabel);
    return parts.join(isMac ? '' : '+');
  }

  /** Render a "Mod+Enter" style spec for display (handles "A / B" lists). */
  function formatShortcutList(spec, isMac) {
    return String(spec || '').split(' / ').map(function (piece) {
      const comma = piece.split(', ');
      return comma.map(function (p) { return formatShortcut(p, isMac); }).join(isMac ? ', ' : ', ');
    }).join(' / ');
  }

  /* --------------------------- fuzzy search ------------------------- */

  /** Subsequence fuzzy score; 0 means "no match". Higher is better. */
  function fuzzyScore(query, text) {
    const q = String(query == null ? '' : query).trim().toLowerCase();
    const t = String(text == null ? '' : text).toLowerCase();
    if (!q) return 1;
    if (!t) return 0;

    let qi = 0;
    let score = 0;
    let prev = -2;
    let streak = 0;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t.charAt(ti) !== q.charAt(qi)) continue;
      let bonus = 2;
      if (ti === prev + 1) {
        streak += 1;
        bonus += Math.min(streak, 6) * 2;
      } else {
        streak = 0;
        if (ti === 0) bonus += 6;
        else if (/[\s\-_/.:>|]/.test(t.charAt(ti - 1))) bonus += 4;
      }
      score += bonus;
      prev = ti;
      qi += 1;
    }
    if (qi < q.length) return 0;

    const sub = t.indexOf(q);
    if (sub !== -1) score += 10 - Math.min(sub, 8);
    score -= Math.min(Math.floor(t.length / 16), 4);
    return Math.max(score, 1);
  }

  /**
   * Filter + rank items by a query.
   * `getText(item)` returns the searchable string. Empty query keeps order.
   */
  function filterCommands(items, query, getText) {
    const list = Array.isArray(items) ? items.slice() : [];
    const q = String(query == null ? '' : query).trim();
    if (!q) return list;
    const textOf = typeof getText === 'function' ? getText : function (item) { return item && item.label ? item.label : String(item); };
    const scored = [];
    for (let i = 0; i < list.length; i++) {
      const s = fuzzyScore(q, textOf(list[i]));
      if (s > 0) scored.push({ item: list[i], score: s, idx: i });
    }
    scored.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      return a.idx - b.idx;
    });
    return scored.map(function (entry) { return entry.item; });
  }

  /* ----------------------------- runtime ---------------------------- */

  function kernelStatusToPhase(status, connection) {
    const s = String(status || '').toLowerCase();
    const conn = String(connection || '').toLowerCase();
    if (conn === 'disconnected') return 'disconnected';
    if (!s && !conn) return 'disconnected';
    switch (s) {
      case 'idle': return 'idle';
      case 'busy': return 'busy';
      case 'starting': return 'connecting';
      case 'autorestarting':
      case 'restarting': return 'restarting';
      case 'stopping':
      case 'terminating': return 'stopping';
      case 'dead':
      case 'dead-kernel': return 'disconnected';
      case 'connecting':
      case 'initializing':
      case 'pending': return 'connecting';
      case '':
        if (conn === 'connecting') return 'connecting';
        if (conn === 'connected') return 'idle';
        return 'disconnected';
      default: return conn === 'connected' ? 'idle' : 'connecting';
    }
  }

  function kernelPhaseLabel(phase) {
    const labels = C.KERNEL_LABELS || {};
    return labels[phase] || (phase ? phase.charAt(0).toUpperCase() + phase.slice(1) : '');
  }

  /* --------------------------- formatting --------------------------- */

  function formatClock(totalSeconds) {
    let s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(s / 3600);
    s -= h * 3600;
    const m = Math.floor(s / 60);
    s -= m * 60;
    return h > 0 ? h + ':' + pad2(m) + ':' + pad2(s) : pad2(m) + ':' + pad2(s);
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 GB';
    const gb = n / (1024 * 1024 * 1024);
    if (gb >= 1) return gb.toFixed(1) + ' GB';
    const mb = n / (1024 * 1024);
    if (mb >= 1) return Math.round(mb) + ' MB';
    return Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  function buildNotebookFilename(title) {
    let base = String(title == null ? '' : title).replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim();
    base = base.replace(/\.ipynb$/i, '').slice(0, 80).trim();
    if (!base) base = 'notebook';
    return base + '.ipynb';
  }

  /**
   * Convert an .ipynb notebook (nbformat 4) into a percent-format Python
   * script: code cells become `# %%` blocks, Markdown and raw cells become
   * commented `# %% [markdown]` / `# %% [raw]` blocks. Code is left untouched
   * apart from trailing whitespace. Returns '' when there are no cells.
   */
  function notebookToPython(notebook) {
    const cells = Array.isArray(notebook)
      ? notebook
      : (notebook && Array.isArray(notebook.cells) ? notebook.cells : []);
    const blocks = [];
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i] || {};
      const rawSource = typeof cell.source === 'string'
        ? cell.source
        : (Array.isArray(cell.source) ? cell.source.join('') : '');
      const source = String(rawSource == null ? '' : rawSource).replace(/\r\n?/g, '\n');
      const type = cell.cell_type || cell.type || 'code';
      if (type === 'markdown' || type === 'raw') {
        const header = type === 'markdown' ? '# %% [markdown]' : '# %% [raw]';
        const text = source.replace(/\n+$/, '');
        if (!text.length) {
          blocks.push(header);
        } else {
          const lines = text.split('\n').map(function (line) {
            return line.length ? '# ' + line : '#';
          });
          blocks.push(header + '\n' + lines.join('\n'));
        }
      } else {
        const code = source.replace(/\s+$/, '');
        blocks.push(code ? '# %%\n' + code : '# %%');
      }
    }
    if (!blocks.length) return '';
    return blocks.join('\n\n') + '\n';
  }

  /* --------------------------- table of contents -------------------- */

  function stripMarkdownInline(text) {
    let s = String(text == null ? '' : text);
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

  /**
   * Build a table-of-contents outline from notebook cells.
   * `cells` = [{ type, source }] in notebook order (index may be supplied).
   * ATX headings inside fenced code blocks are ignored.
   */
  function extractHeadings(cells) {
    const out = [];
    if (!Array.isArray(cells)) return out;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i] || {};
      const type = cell.type || cell.cell_type || '';
      if (type !== 'markdown') continue;
      const raw = typeof cell.source === 'string' ? cell.source : (Array.isArray(cell.source) ? cell.source.join('') : '');
      const lines = raw.replace(/\r\n?/g, '\n').split('\n');
      let inFence = false;
      let fenceChar = '';
      let fenceLen = 0;
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fence) {
          const ch = fence[1].charAt(0);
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
        const m = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (!m) continue;
        const text = stripMarkdownInline(m[2]);
        if (!text) continue;
        out.push({
          cellIndex: typeof cell.index === 'number' ? cell.index : i,
          line: li,
          level: m[1].length,
          text: text
        });
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * DOM / extension helpers (not used by pure logic tests)
   * ------------------------------------------------------------------ */

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
        const value = attrs[key];
        if (value == null || value === false) continue;
        if (key === 'className' || key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'html') node.innerHTML = value;
        else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
        else if (key === 'dataset' && typeof value === 'object') Object.assign(node.dataset, value);
        else if (key.slice(0, 2) === 'on' && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(value));
      }
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(node, children) {
    if (children == null) return node;
    if (!Array.isArray(children)) children = [children];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child == null || child === false || child === true) continue;
      node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
    return node;
  }

  const ICONS = {
    play: 'M8 5v14l11-7z',
    /* Colab's run indicator: filled circle (r=7.8 in a 24 viewBox) with the
       play triangle cut out (even-odd fill, set in icon()). */
    runCircle: 'M12 4.2a7.8 7.8 0 1 0 0 15.6 7.8 7.8 0 0 0 0-15.6zm-2 3.8l7 4-7 4V8z',
    stop: 'M6 6h12v12H6z',
    restart: 'M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
    add: 'M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z',
    arrowUp: 'M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z',
    arrowDown: 'M20 12l-1.41-1.41L13 16.17V4h-2v12.17l-5.58-5.59L4 12l8 8 8-8z',
    arrowBack: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
    refresh: 'M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
    trash: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
    copy: 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z',
    code: 'M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z',
    text: 'M5 4v3h5.5v12h3V7H19V4z',
    settings: 'M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z',
    search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    toc: 'M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z',
    close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    chevronDown: 'M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z',
    chevronRight: 'M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41 1.41z',
    check: 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    clock: 'M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z',
    memory: 'M15 9H9v6h6V9zm-2 4h-2v-2h2v2zm8-2V9h-2V7c0-1.1-.9-2-2-2h-2V3h-2v2h-2V3H9v2H7c-1.1 0-2 .9-2 2v2H3v2h2v2H3v2h2v2c0 1.1.9 2 2 2h2v2h2v-2h2v2h2v-2h2c1.1 0 2-.9 2-2v-2h2v-2h-2v-2h2zm-4 6H7V7h10v10z',
    fullscreen: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
    download: 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z',
    undo: 'M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z',
    redo: 'M18.4 10.6A9.95 9.95 0 0 0 12.5 8c-4.65 0-8.58 3.03-9.96 7.22L4.9 16c1.05-3.19 4.05-5.5 7.6-5.5 1.95 0 3.73.72 5.12 1.88L14 16h9V7l-4.6 3.6z',
    terminal: 'M20 4H4c-1.11 0-2 .9-2 2v12c0 1.1.89 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.89-2-2-2zm0 14H4V8h16v10zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z',
    keyboard: 'M20 5H4c-1.1 0-1.99.9-1.99 2L2 17c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm-9 3h2v2h-2V8zm0 3h2v2h-2v-2zM8 8h2v2H8V8zm0 3h2v2H8v-2zm-1 2H5v-2h2v2zm0-3H5V8h2v2zm9 7H8v-2h8v2zm0-4h-2v-2h2v2zm0-3h-2V8h2v2zm3 3h-2v-2h2v2zm0-3h-2V8h2v2z',
    info: 'M11 7h2v2h-2V7zm0 4h2v6h-2v-6zm1-9C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.41 0-8-3.59-8-8s3.59-8 8-8 8 3.59 8 8-3.59 8-8 8z',
    power: 'M13 3h-2v10h2V3zm4.83 2.17l-1.42 1.42A6.92 6.92 0 0 1 19 12c0 3.87-3.13 7-7 7A6.995 6.995 0 0 1 7.58 6.58L6.17 5.17A8.932 8.932 0 0 0 3 12a9 9 0 0 0 18 0c0-2.74-1.23-5.18-3.17-6.83z',
    more: 'M6 10c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm12 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm-6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z',
    cut: 'M9.64 7.64c.23-.5.36-1.05.36-1.64 0-2.21-1.79-4-4-4S2 3.79 2 6s1.79 4 4 4c.59 0 1.14-.13 1.64-.36L10 12l-2.36 2.36C7.14 14.13 6.59 14 6 14c-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4c0-.59-.13-1.14-.36-1.64L12 14l7 7h3v-1L9.64 7.64zM6 8c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm0 12c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm6-7.5c-.28 0-.5-.22-.5-.5s.22-.5.5-.5.5.22.5.5-.22.5-.5.5zM19 3l-6 6 2 2 7-7V3z',
    paste: 'M19 2h-4.18C14.4.84 13.3 0 12 0c-1.3 0-2.4.84-2.82 2H5c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-7 0c.55 0 1 .45 1 1s-.45 1-1 1-1-.45-1-1 .45-1 1-1zm7 18H5V4h2v3h10V4h2v16z',
    duplicate: 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm-1 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V9l-6-4zm4 16H8V7h7v4h4v10z',
    eraser: 'M15.14 3c-.51 0-1.02.2-1.41.59L2.59 14.73c-.78.78-.78 2.05 0 2.83L5.03 20h6.31l10.07-10.07c.78-.78.78-2.05 0-2.83l-4.86-4.86c-.39-.39-.9-.59-1.41-.59zM7.03 18l-2.03-2.03 4.5-4.5 3.53 3.53L10.03 18H7.03zm4.5-4.5l-3.53-3.53 5.14-5.14L17.67 9.36 11.53 13.5z',
    chevronLeft: 'M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z',
    sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zm0 8a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm0-11l2-4h-4l2 4zm0 16l-2 4h4l-2-4zm9-7l4-2v4l-4-2zM3 12l-4 2v-4l4 2zm15.36-6.36l2.83-2.83-2.83-2.83-2.83 2.83 2.83 2.83zM5.64 18.36l-2.83 2.83 2.83 2.83 2.83-2.83-2.83-2.83zm12.72 0l2.83 2.83 2.83 2.83-2.83-2.83 2.83-2.83zM8.46 3.64L5.64.81 2.81 3.64l2.83 2.83 2.82-2.83z',
    arrowDropDown: 'M7 10l5 5 5-5z',
    expandLess: 'M12 8l-6 6 1.41 1.41L12 10.83l4.59 4.58L18 14z',
    expandMore: 'M16.59 8.59L12 13.17 7.41 8.59 6 10l6 6 6-6z',
    link: 'M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z',
    person: 'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
    file: 'M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z',
    github: 'M12 2C6.48 2 2 6.48 2 12c0 4.42 2.87 8.17 6.84 9.5.5.09.68-.22.68-.48 0-.24-.01-.87-.01-1.7-2.78.6-3.37-1.34-3.37-1.34-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.89 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.56-1.11-4.56-4.94 0-1.09.39-1.98 1.03-2.68-.1-.25-.45-1.27.1-2.64 0 0 .84-.27 2.75 1.02.8-.22 1.65-.33 2.5-.33.85 0 1.7.11 2.5.33 1.91-1.29 2.75-1.02 2.75-1.02.55 1.37.2 2.39.1 2.64.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.68-4.57 4.93.36.31.68.92.68 1.85 0 1.34-.01 2.42-.01 2.75 0 .27.18.58.69.48A10.01 10.01 0 0 0 22 12c0-5.52-4.48-10-10-10z',
    edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
    moreVert: 'M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z',
    findInPage: 'M20 19.59V8l-6-6H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c.45 0 .85-.15 1.19-.4l-4.43-4.43c-.8.52-1.74.83-2.76.83-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5c0 1.02-.31 1.96-.83 2.75L20 19.59zM9 13c0 1.66 1.34 3 3 3s3-1.34 3-3-1.34-3-3-3-3 1.34-3 3z',
    eye: 'M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z',
    key: 'M12.65 10C11.83 7.67 9.61 6 7 6c-3.31 0-6 2.69-6 6s2.69 6 6 6c2.61 0 4.83-1.67 5.65-4H17v4h4v-4h2v-4H12.65zM7 14c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z',
    folder: 'M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z',
    table: 'M20 3H4c-1.1 0-2 .9-2 2v14c0 1.1.89 2 1.99 2H20c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 4H4V5h16v2zm0 4H4V9h16v2zm0 6H4v-4h16v4z',
    dataObject: 'M4 7v2c0 .55-.45 1-1 1H2v4h1c.55 0 1 .45 1 1v2c0 1.65 1.35 3 3 3h3v-2H7c-.55 0-1-.45-1-1v-2c0-1.3-.84-2.42-2-2.83v-.34C5.16 11.42 6 10.3 6 9V7c0-.55.45-1 1-1h3V4H7C5.35 4 4 5.35 4 7zm17 3c-.55 0-1-.45-1-1V7c0-1.65-1.35-3-3-3h-3v2h3c.55 0 1 .45 1 1v2c0 1.3.84 2.42 2 2.83v.34c-1.16.41-2 1.52-2 2.83v2c0 .55-.45 1-1 1h-3v2h3c1.65 0 3-1.35 3-3v-2c0-.55.45-1 1-1h1v-4h-1z',
    autoAwesome: 'M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z',
    share: 'M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92 1.61 0 2.92-1.31 2.92-2.92s-1.31-2.92-2.92-2.92z'
  };

  function icon(name, size) {
    const px = size || 18;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(px));
    svg.setAttribute('height', String(px));
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.classList.add('colab-icon');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name] || ICONS.info);
    if (name === 'runCircle') path.setAttribute('fill-rule', 'evenodd');
    svg.appendChild(path);
    return svg;
  }

  function isEditableTarget(target) {
    if (!target || !target.tagName) return false;
    const tag = target.tagName.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable) return true;
    if (typeof target.closest === 'function' && target.closest('.cm-editor, [contenteditable="true"], [contenteditable=""]')) return true;
    return false;
  }

  /* --------------------------- storage ------------------------------ */

  function storageArea() {
    return (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) ? chrome.storage.sync : null;
  }

  function loadSettings(callback) {
    const area = storageArea();
    if (!area) {
      callback(sanitizeSettings({}));
      return;
    }
    try {
      area.get(C.SETTINGS || {}, function (result) {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.lastError) {
          callback(sanitizeSettings({}));
          return;
        }
        callback(sanitizeSettings(result || {}));
      });
    } catch (err) {
      callback(sanitizeSettings({}));
    }
  }

  function saveSettings(patch, callback) {
    const clean = pickSettingKeys(patch);
    const area = storageArea();
    if (!area) {
      if (callback) callback(false);
      return;
    }
    try {
      area.set(clean, function () {
        void (typeof chrome !== 'undefined' && chrome.runtime ? chrome.runtime.lastError : null);
        if (callback) callback(true);
      });
    } catch (err) {
      if (callback) callback(false);
    }
  }

  function onSettingsChanged(handler) {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return function () {};
    const listener = function (changes, areaName) {
      if (areaName !== 'sync') return;
      const keys = Object.keys(changes);
      const relevant = keys.some(function (k) { return (C.SETTING_KEYS || []).indexOf(k) !== -1; });
      if (!relevant) return;
      const patch = {};
      keys.forEach(function (k) { patch[k] = changes[k].newValue; });
      handler(patch);
    };
    chrome.storage.onChanged.addListener(listener);
    return function () { chrome.storage.onChanged.removeListener(listener); };
  }

  /* --------------------------- theming ------------------------------ */

  function systemPrefersDark() {
    return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function resolveTheme(pref) {
    if (pref === 'dark') return 'dark';
    if (pref === 'light') return 'light';
    return systemPrefersDark() ? 'dark' : 'light';
  }

  function watchSystemTheme(handler) {
    if (typeof matchMedia !== 'function') return function () {};
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const listener = function () { handler(mq.matches ? 'dark' : 'light'); };
    if (mq.addEventListener) mq.addEventListener('change', listener);
    else if (mq.addListener) mq.addListener(listener);
    return function () {
      if (mq.removeEventListener) mq.removeEventListener('change', listener);
      else if (mq.removeListener) mq.removeListener(listener);
    };
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(String(text));
        return true;
      }
    } catch (err) {
      /* fall through to the legacy path */
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (err) {
      return false;
    }
  }

  ColabMode.util = {
    clamp: clamp,
    toInt: toInt,
    pad2: pad2,
    uid: uid,
    escapeHtml: escapeHtml,
    debounce: debounce,
    sanitizeSettings: sanitizeSettings,
    pickSettingKeys: pickSettingKeys,
    isMacPlatform: isMacPlatform,
    normalizeEventKey: normalizeEventKey,
    parseShortcut: parseShortcut,
    matchShortcut: matchShortcut,
    formatShortcut: formatShortcut,
    formatShortcutList: formatShortcutList,
    fuzzyScore: fuzzyScore,
    filterCommands: filterCommands,
    kernelStatusToPhase: kernelStatusToPhase,
    kernelPhaseLabel: kernelPhaseLabel,
    formatClock: formatClock,
    formatBytes: formatBytes,
    buildNotebookFilename: buildNotebookFilename,
    notebookToPython: notebookToPython,
    stripMarkdownInline: stripMarkdownInline,
    extractHeadings: extractHeadings,
    el: el,
    appendChildren: appendChildren,
    icon: icon,
    isEditableTarget: isEditableTarget,
    loadSettings: loadSettings,
    saveSettings: saveSettings,
    onSettingsChanged: onSettingsChanged,
    resolveTheme: resolveTheme,
    watchSystemTheme: watchSystemTheme,
    copyText: copyText
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);

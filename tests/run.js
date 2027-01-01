/*
 * Colab Mode for Kaggle — unit tests for shared pure helpers.
 *
 * Run from the repository root with QuickJS:
 *   qjs --std tests/run.js
 * or with Node.js:
 *   node tests/run.js
 *
 * Copyright (C) 2026 Colab Mode for Kaggle contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
(function () {
  'use strict';

  const IS_QJS = typeof std !== 'undefined' && typeof std.loadFile === 'function';
  let fs = null;
  if (!IS_QJS) {
    try {
      fs = require('fs');
    } catch (err) {
      fs = null;
    }
  }

  function readText(relPath) {
    if (IS_QJS) return std.loadFile(relPath);
    if (!fs) throw new Error('No file loader available (need QuickJS std.loadFile or Node fs)');
    return fs.readFileSync(relPath, 'utf8');
  }

  function loadScript(relPath) {
    // Scripts are classic IIFEs that attach to globalThis; evaluating them via
    // Function keeps top-level declarations out of this test file's scope.
    new Function(readText(relPath))();
  }

  loadScript('src/shared/constants.js');
  loadScript('src/shared/utils.js');

  const C = globalThis.ColabMode.constants;
  const U = globalThis.ColabMode.util;

  let passed = 0;
  const failures = [];

  function test(name, fn) {
    try {
      fn();
      passed += 1;
    } catch (err) {
      failures.push({ name: name, message: err && err.message ? err.message : String(err) });
    }
  }

  function stringify(value) {
    if (value === undefined) return 'undefined';
    try {
      return JSON.stringify(value);
    } catch (err) {
      return String(value);
    }
  }

  function eq(actual, expected, message) {
    if (stringify(actual) !== stringify(expected)) {
      throw new Error((message ? message + ': ' : '') + 'expected ' + stringify(expected) + ', got ' + stringify(actual));
    }
  }

  function ok(value, message) {
    if (!value) throw new Error(message || 'expected a truthy value');
  }

  function includes(list, value, message) {
    if (!Array.isArray(list) || list.indexOf(value) === -1) {
      throw new Error(message || 'expected list to include ' + stringify(value));
    }
  }

  function event(key, mods) {
    const m = mods || {};
    return {
      key: key,
      ctrlKey: !!m.ctrl,
      metaKey: !!m.meta,
      shiftKey: !!m.shift,
      altKey: !!m.alt
    };
  }

  /* ----------------------------- constants ----------------------------- */

  test('constants expose identity and defaults', function () {
    eq(C.VERSION, '1.0.0');
    eq(C.NAME, 'Colab Mode for Kaggle');
    eq(C.THEMES, ['system', 'light', 'dark']);
    eq(C.SETTINGS.enabled, true);
    eq(C.SETTINGS.theme, 'system');
    eq(C.SETTINGS.fontSize, 14);
    eq(C.SETTINGS.tocOpen, false);
    eq(C.SETTINGS.lineNumbers, false);
    eq(C.SETTINGS.showRunButtons, true);
    eq(C.SETTINGS.commandPalette, true);
    eq(C.SETTINGS.colabShortcuts, true);
    eq(C.SETTINGS.customCss, '');
    includes(C.RUNTIME_ACTIONS, 'run-cell');
    includes(C.RUNTIME_ACTIONS, 'run-cell-insert');
    includes(C.RUNTIME_ACTIONS, 'restart-run-all');
    eq(C.RUNTIME_ACTIONS.indexOf('save'), -1);
    ok(C.PHASES.DISCONNECTED === 'disconnected' && C.PHASES.IDLE === 'idle' && C.PHASES.BUSY === 'busy');
  });

  test('editor route pattern', function () {
    ok(C.OUTER_EDITOR_PATH.test('/code/user/notebook-slug'));
    ok(C.OUTER_EDITOR_PATH.test('/notebooks/user/notebook-slug'));
    ok(C.OUTER_EDITOR_PATH.test('/code/user/notebook/edit'));
    eq(C.OUTER_EDITOR_PATH.test('/competitions/titanic'), false);
    eq(C.OUTER_EDITOR_PATH.test('/datasets'), false);
    eq(C.OUTER_EDITOR_PATH.test('/'), false);
    eq(C.OUTER_EDITOR_PATH.test('/code'), false);
    eq(C.OUTER_EDITOR_PATH.test('/code/'), false);
    eq(C.OUTER_EDITOR_PATH.test('/code/some-user'), false);
    eq(C.OUTER_EDITOR_PATH.test('/notebooks/some-user'), false);
  });

  test('jupyter host pattern', function () {
    ok(C.JUPYTER_HOST.test('abc123.jupyter-proxy.kaggle.net'));
    ok(C.JUPYTER_HOST.test('jupyter-proxy.kaggle.net'));
    eq(C.JUPYTER_HOST.test('evil-jupyter-proxy.kaggle.net.example.com'), false);
    eq(C.JUPYTER_HOST.test('jupyter-proxy.kaggle.net.evil.com'), false);
    eq(C.JUPYTER_HOST.test('www.kaggle.com'), false);
  });

  /* ----------------------------- settings ------------------------------ */

  test('sanitizeSettings fills defaults', function () {
    eq(U.sanitizeSettings({}), U.sanitizeSettings(null));
    eq(U.sanitizeSettings(undefined), U.sanitizeSettings(C.SETTINGS));
    eq(U.sanitizeSettings({}).theme, 'system');
    eq(U.sanitizeSettings({}).fontSize, 14);
  });

  test('sanitizeSettings validates theme and clamps font size', function () {
    eq(U.sanitizeSettings({ theme: 'dark' }).theme, 'dark');
    eq(U.sanitizeSettings({ theme: 'light' }).theme, 'light');
    eq(U.sanitizeSettings({ theme: 'neon' }).theme, 'system');
    eq(U.sanitizeSettings({ fontSize: 5 }).fontSize, 11);
    eq(U.sanitizeSettings({ fontSize: 99 }).fontSize, 18);
    eq(U.sanitizeSettings({ fontSize: '16' }).fontSize, 16);
    eq(U.sanitizeSettings({ fontSize: 'nope' }).fontSize, 14);
    eq(U.sanitizeSettings({ fontSize: 13.9 }).fontSize, 13);
  });

  test('sanitizeSettings booleans and custom CSS', function () {
    eq(U.sanitizeSettings({ enabled: false }).enabled, false);
    eq(U.sanitizeSettings({ compact: true }).compact, true);
    eq(U.sanitizeSettings({ compact: false }).compact, false);
    eq(U.sanitizeSettings({ compact: 'yes' }).compact, false);
    eq(U.sanitizeSettings({ enabled: 'no' }).enabled, true);
    eq(U.sanitizeSettings({ customCss: '.jp-Cell { color: red; }' }).customCss, '.jp-Cell { color: red; }');
    eq(U.sanitizeSettings({ customCss: 42 }).customCss, '');
    const longCss = new Array(7001).join('x');
    eq(U.sanitizeSettings({ customCss: longCss }).customCss.length, 6000);
  });

  test('pickSettingKeys only keeps known keys', function () {
    const picked = U.pickSettingKeys({ theme: 'dark', bogus: 1, fontSize: 15, __proto__: null });
    eq(Object.keys(picked).sort(), ['fontSize', 'theme']);
    eq(picked.theme, 'dark');
    eq(U.pickSettingKeys(null).theme, undefined);
  });

  /* -------------------------- small utilities -------------------------- */

  test('clamp, toInt, pad2, uid, escapeHtml', function () {
    eq(U.clamp(5, 1, 10), 5);
    eq(U.clamp(-3, 1, 10), 1);
    eq(U.clamp(99, 1, 10), 10);
    eq(U.toInt('12px', 0), 12);
    eq(U.toInt('abc', 7), 7);
    eq(U.toInt(4.8, 0), 4);
    eq(U.pad2(3), '03');
    eq(U.pad2(12), '12');
    const id = U.uid('cell');
    eq(id.indexOf('cell-'), 0);
    ok(id.length > 8);
    eq(U.escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  });

  test('formatClock and formatBytes', function () {
    eq(U.formatClock(0), '00:00');
    eq(U.formatClock(65), '01:05');
    eq(U.formatClock(3661), '1:01:01');
    eq(U.formatClock(-4), '00:00');
    eq(U.formatBytes(0), '0 GB');
    eq(U.formatBytes(2048), '2 KB');
    eq(U.formatBytes(1024 * 1024 * 1.5), '2 MB');
    eq(U.formatBytes(1024 * 1024 * 1024 * 2.5), '2.5 GB');
  });

  test('buildNotebookFilename sanitizes titles', function () {
    eq(U.buildNotebookFilename('  My Notebook  '), 'My Notebook.ipynb');
    eq(U.buildNotebookFilename('a/b:c'), 'a-b-c.ipynb');
    eq(U.buildNotebookFilename('already.ipynb'), 'already.ipynb');
    eq(U.buildNotebookFilename(''), 'notebook.ipynb');
    eq(U.buildNotebookFilename(null), 'notebook.ipynb');
    const longName = U.buildNotebookFilename(new Array(200).join('a'));
    eq(longName.length, 80 + '.ipynb'.length);
  });

  /* ------------------------------ shortcuts ---------------------------- */

  test('parseShortcut', function () {
    const parsed = U.parseShortcut('Mod+Shift+P');
    eq(parsed.key, 'P');
    eq(parsed.mods, { mod: true, ctrl: false, meta: false, shift: true, alt: false });
    eq(U.parseShortcut('').key, '');
    eq(U.parseShortcut('Enter').mods, { mod: false, ctrl: false, meta: false, shift: false, alt: false });
  });

  test('formatShortcut and formatShortcutList', function () {
    eq(U.formatShortcut('Mod+Enter', false), 'Ctrl+Enter');
    eq(U.formatShortcut('Mod+Enter', true), '⌘↩');
    eq(U.formatShortcut('Shift+Enter', false), 'Shift+Enter');
    eq(U.formatShortcut('Shift+Enter', true), '⇧↩');
    eq(U.formatShortcut('Alt+Enter', false), 'Alt+Enter');
    eq(U.formatShortcut('Mod+Shift+P', false), 'Ctrl+Shift+P');
    eq(U.formatShortcut('Mod+S', true), '⌘S');
    eq(U.formatShortcutList('Mod+Enter / Shift+Enter', false), 'Ctrl+Enter / Shift+Enter');
    eq(U.formatShortcutList('A / B', false), 'A / B');
    eq(U.formatShortcutList('D, D', false), 'D, D');
  });

  test('matchShortcut respects platform modifier and exact modifiers', function () {
    ok(U.matchShortcut(event('Enter', { ctrl: true }), 'Mod+Enter', false));
    eq(U.matchShortcut(event('Enter', { meta: true }), 'Mod+Enter', false), false);
    eq(U.matchShortcut(event('Enter', { ctrl: true }), 'Mod+Enter', true), false);
    ok(U.matchShortcut(event('Enter', { meta: true }), 'Mod+Enter', true));
    ok(U.matchShortcut(event('Enter', { shift: true }), 'Shift+Enter', false));
    eq(U.matchShortcut(event('Enter', { ctrl: true, shift: true }), 'Shift+Enter', false), false);
    ok(U.matchShortcut(event('P', { ctrl: true, shift: true }), 'Mod+Shift+P', false));
    eq(U.matchShortcut(event('p', { ctrl: true }), 'Mod+Shift+P', false), false);
    ok(U.matchShortcut(event('F9', { ctrl: true }), 'Mod+F9', false));
    ok(U.matchShortcut(event('s', { ctrl: true }), 'Mod+S', false));
    ok(U.matchShortcut(event('Escape'), 'Escape', false));
    eq(U.matchShortcut(event('Esc'), 'Escape', false), true);
    eq(U.matchShortcut(event('Enter'), 'Mod+Enter', false), false);
    eq(U.matchShortcut(event('Enter', { alt: true }), 'Alt+Enter', false), true);
  });

  /* ------------------------- palette fuzzy search ---------------------- */

  test('fuzzyScore and filterCommands', function () {
    const items = [
      { id: 'run', searchText: 'Run all cells execute notebook' },
      { id: 'save', searchText: 'Save notebook' },
      { id: 'restart', searchText: 'Restart session' },
      { id: 'download', searchText: 'Download .ipynb file' }
    ];
    const get = function (item) { return item.searchText; };
    eq(U.fuzzyScore('', 'anything'), 1);
    eq(U.fuzzyScore('zzz', 'Run all cells'), 0);
    ok(U.fuzzyScore('run', 'Run all cells') > 0);
    eq(U.filterCommands(items, '', get).map(function (i) { return i.id; }), ['run', 'save', 'restart', 'download']);
    const runResults = U.filterCommands(items, 'run all', get);
    eq(runResults[0].id, 'run');
    const saveResults = U.filterCommands(items, 'save', get);
    eq(saveResults[0].id, 'save');
    eq(U.filterCommands(items, 'ipynb', get)[0].id, 'download');
    eq(U.filterCommands(items, 'rst', get)[0].id, 'restart');
    eq(U.filterCommands(items, 'qqqq', get), []);
    eq(U.filterCommands(items, 'a', get).length > 0, true);
  });

  /* ----------------------------- kernel -------------------------------- */

  test('kernelStatusToPhase', function () {
    eq(U.kernelStatusToPhase('idle', 'connected'), 'idle');
    eq(U.kernelStatusToPhase('busy', 'connected'), 'busy');
    eq(U.kernelStatusToPhase('starting', 'connecting'), 'connecting');
    eq(U.kernelStatusToPhase('restarting', 'connected'), 'restarting');
    eq(U.kernelStatusToPhase('autorestarting', 'connected'), 'restarting');
    eq(U.kernelStatusToPhase('stopping', 'connected'), 'stopping');
    eq(U.kernelStatusToPhase('dead', 'connected'), 'disconnected');
    eq(U.kernelStatusToPhase('', 'disconnected'), 'disconnected');
    eq(U.kernelStatusToPhase('', 'connecting'), 'connecting');
    eq(U.kernelStatusToPhase('', 'connected'), 'idle');
    eq(U.kernelStatusToPhase('', ''), 'disconnected');
    eq(U.kernelStatusToPhase('initializing', 'connecting'), 'connecting');
  });

  test('kernelPhaseLabel', function () {
    eq(U.kernelPhaseLabel('idle'), 'Connected');
    eq(U.kernelPhaseLabel('disconnected'), 'Connect');
    eq(U.kernelPhaseLabel('busy'), 'Running…');
    eq(U.kernelPhaseLabel('mystery'), 'Mystery');
    eq(U.kernelPhaseLabel(''), '');
  });

  /* ------------------------------ markdown ----------------------------- */

  test('stripMarkdownInline', function () {
    eq(U.stripMarkdownInline('**Bold** and `code` [link](https://example.com)'), 'Bold and code link');
    eq(U.stripMarkdownInline('![alt](img.png) ~~gone~~ _em_'), 'alt gone em');
    eq(U.stripMarkdownInline('not a *heading*'), 'not a heading');
    eq(U.stripMarkdownInline('<span>hi</span>'), 'hi');
  });

  test('extractHeadings ignores code fences and keeps indexes', function () {
    const cells = [
      { type: 'code', source: '# code comment' },
      {
        type: 'markdown',
        index: 10,
        source: '# Title\n\nSome text\n## Sub *em*\n```python\n# not a heading\n```\n### Third `code`\n'
      },
      { type: 'markdown', source: 'No heading here' }
    ];
    const headings = U.extractHeadings(cells);
    eq(headings.length, 3);
    eq(headings[0].text, 'Title');
    eq(headings[0].level, 1);
    eq(headings[0].cellIndex, 10);
    eq(headings[0].line, 0);
    eq(headings[1].text, 'Sub em');
    eq(headings[1].level, 2);
    eq(headings[1].line, 3);
    eq(headings[2].text, 'Third code');
    eq(headings[2].level, 3);
    eq(headings[2].line, 7);
    eq(U.extractHeadings(null), []);
  });

  /* --------------------------- notebookToPython ------------------------ */

  test('notebookToPython handles empty input', function () {
    eq(U.notebookToPython({}), '');
    eq(U.notebookToPython({ cells: [] }), '');
    eq(U.notebookToPython(null), '');
    eq(U.notebookToPython({ cells: 'nope' }), '');
  });

  test('notebookToPython single code cell', function () {
    eq(U.notebookToPython({ cells: [{ cell_type: 'code', source: 'print(1)' }] }), '# %%\nprint(1)\n');
    eq(U.notebookToPython([{ cell_type: 'code', source: ['a = 1\n', 'b = 2'] }]), '# %%\na = 1\nb = 2\n');
  });

  test('notebookToPython preserves code and trims trailing whitespace', function () {
    const nb = {
      cells: [{
        cell_type: 'code',
        source: 'def f():\n    # comment\n    return "  spaced  "   \n\n\n'
      }]
    };
    eq(U.notebookToPython(nb), '# %%\ndef f():\n    # comment\n    return "  spaced  "\n');
  });

  test('notebookToPython formats markdown and raw cells', function () {
    const nb = {
      cells: [
        { cell_type: 'markdown', source: ['# Title\n', 'Some **text**'] },
        { cell_type: 'raw', source: 'raw line\n\nsecond' },
        { cell_type: 'markdown', source: '' },
        { cell_type: 'code', source: '' }
      ]
    };
    const expected =
      '# %% [markdown]\n# # Title\n# Some **text**\n\n' +
      '# %% [raw]\n# raw line\n#\n# second\n\n' +
      '# %% [markdown]\n\n' +
      '# %%\n';
    eq(U.notebookToPython(nb), expected);
  });

  test('notebookToPython normalizes CRLF and joins blocks with a blank line', function () {
    const nb = {
      cells: [
        { cell_type: 'markdown', source: 'Line 1\r\nLine 2\r\n' },
        { cell_type: 'code', source: 'x = 1\r\ny = 2\r\n' }
      ]
    };
    eq(U.notebookToPython(nb), '# %% [markdown]\n# Line 1\n# Line 2\n\n# %%\nx = 1\ny = 2\n');
  });

  /* ------------------------------- report ------------------------------ */

  const log = typeof print === 'function' ? print : function (line) { console.log(line); };

  function report() {
    if (failures.length) {
      log('');
      log('FAILURES:');
      failures.forEach(function (f) {
        log('  ✗ ' + f.name + ' — ' + f.message);
      });
    }
    log('');
    log(passed + ' passed, ' + failures.length + ' failed');
    if (typeof std !== 'undefined' && typeof std.exit === 'function') {
      std.exit(failures.length ? 1 : 0);
    } else if (typeof process !== 'undefined' && typeof process.exit === 'function') {
      process.exit(failures.length ? 1 : 0);
    } else if (failures.length) {
      throw new Error(passed + ' passed, ' + failures.length + ' failed');
    }
  }

  report();
})();

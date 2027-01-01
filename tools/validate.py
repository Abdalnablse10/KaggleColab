#!/usr/bin/env python3
# Colab Mode for Kaggle
# Copyright (C) 2026 Colab Mode for Kaggle contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Static validation for the Colab Mode for Kaggle extension.

Checks, without a browser:
  * manifest.json structure and every file it references,
  * the GPL-3.0-or-later LICENSE file and SPDX headers in project sources,
  * PNG icon headers/dimensions,
  * JavaScript syntax for every JS file (QuickJS or Node, whichever exists),
  * CSS delimiter balance for every stylesheet,
  * local href/src references and inline-script rules in HTML pages.

Exit code 0 when everything passes, 1 otherwise.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path
from typing import Iterable

ROOT = Path(__file__).resolve().parent.parent
SKIP_DIRS = {'.git', 'node_modules', 'dist', '__pycache__'}


class Report:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.checked = 0

    def error(self, message: str) -> None:
        self.errors.append(message)

    def ok(self) -> None:
        self.checked += 1


def rel(path: Path) -> str:
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def project_files(suffixes: Iterable[str]) -> list[Path]:
    wanted = {s.lower() for s in suffixes}
    out: list[Path] = []
    for path in ROOT.rglob('*'):
        if not path.is_file():
            continue
        if any(part in SKIP_DIRS for part in path.relative_to(ROOT).parts):
            continue
        if path.suffix.lower() in wanted:
            out.append(path)
    return sorted(out)


# --------------------------------------------------------------------------- #
# JavaScript
# --------------------------------------------------------------------------- #

def find_js_checker() -> tuple[str | None, str | None]:
    env_qjs = os.environ.get('QJS')
    candidates = [env_qjs, shutil.which('qjs')]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return 'qjs', str(Path(candidate))
    node = shutil.which('node')
    if node:
        return 'node', node
    return None, None


def check_js(path: Path, kind: str | None, exe: str | None) -> list[str]:
    if kind == 'qjs' and exe:
        code = 'var s = std.loadFile(' + json.dumps(str(path)) + '); new Function(s);'
        proc = subprocess.run([exe, '--std', '-e', code], capture_output=True, text=True, timeout=40)
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or '').strip().splitlines()
            return [f'{rel(path)}: JavaScript syntax error: ' + (detail[0] if detail else 'unknown error')]
        return []
    if kind == 'node' and exe:
        proc = subprocess.run([exe, '--check', str(path)], capture_output=True, text=True, timeout=40)
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or '').strip().splitlines()
            return [f'{rel(path)}: JavaScript syntax error: ' + (detail[0] if detail else 'unknown error')]
        return []
    return [f'{rel(path)}: no JavaScript checker found (install QuickJS or Node.js, or set QJS)']


# --------------------------------------------------------------------------- #
# CSS
# --------------------------------------------------------------------------- #

def check_css(path: Path) -> list[str]:
    text = path.read_text(encoding='utf-8')
    errors: list[str] = []
    stack: list[tuple[str, int]] = []
    pairs = {'}': '{', ')': '(', ']': '['}
    i = 0
    n = len(text)
    line = 1
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ''
        if ch == '\n':
            line += 1
            i += 1
            continue
        if ch == '/' and nxt == '*':
            end = text.find('*/', i + 2)
            if end == -1:
                errors.append(f'{rel(path)}:{line}: unclosed comment')
                break
            line += text.count('\n', i, end + 2)
            i = end + 2
            continue
        if ch in ('"', "'"):
            quote = ch
            start_line = line
            i += 1
            closed = False
            while i < n:
                c = text[i]
                if c == '\\':
                    i += 2
                    continue
                if c == '\n':
                    line += 1
                    i += 1
                    continue
                if c == quote:
                    closed = True
                    i += 1
                    break
                i += 1
            if not closed:
                errors.append(f'{rel(path)}:{start_line}: unclosed string')
            continue
        if ch in '{([':
            stack.append((ch, line))
        elif ch in '})]':
            if not stack or stack[-1][0] != pairs[ch]:
                errors.append(f'{rel(path)}:{line}: unmatched "{ch}"')
            else:
                stack.pop()
        i += 1
    for opener, opener_line in stack:
        errors.append(f'{rel(path)}:{opener_line}: unclosed "{opener}"')
    return errors


# --------------------------------------------------------------------------- #
# HTML
# --------------------------------------------------------------------------- #

SKIP_SCHEMES = ('http://', 'https://', '//', 'data:', 'blob:', 'mailto:', 'tel:', '#', 'about:')


class HtmlAudit(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.refs: list[tuple[str, str, str, int]] = []
        self.inline_scripts: list[tuple[int, str]] = []
        self.inline_handlers: list[tuple[int, str, str]] = []
        self._script_attrs: dict[str, str | None] | None = None
        self._script_buf: list[str] = []
        self._script_line = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        line = self.getpos()[0]
        attr_map = {k.lower(): v for k, v in attrs}
        for attr in ('href', 'src'):
            value = attr_map.get(attr)
            if value:
                self.refs.append((tag, attr, value, line))
        for name, value in attrs:
            if name.lower().startswith('on'):
                self.inline_handlers.append((line, tag, name.lower()))
        if tag.lower() == 'script':
            self._script_attrs = attr_map
            self._script_buf = []
            self._script_line = line

    def handle_data(self, data: str) -> None:
        if self._script_attrs is not None:
            self._script_buf.append(data)

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == 'script' and self._script_attrs is not None:
            has_src = 'src' in self._script_attrs and bool(self._script_attrs.get('src'))
            body = ''.join(self._script_buf).strip()
            if not has_src and body:
                self.inline_scripts.append((self._script_line, body[:60]))
            self._script_attrs = None
            self._script_buf = []


def check_html(path: Path) -> list[str]:
    errors: list[str] = []
    audit = HtmlAudit()
    audit.feed(path.read_text(encoding='utf-8'))
    audit.close()
    for line, tag, attr in audit.inline_handlers:
        errors.append(f'{rel(path)}:{line}: inline event handler "{attr}" on <{tag}> violates MV3 CSP')
    for line, snippet in audit.inline_scripts:
        errors.append(f'{rel(path)}:{line}: inline <script> violates MV3 CSP ({snippet!r})')
    for tag, attr, value, line in audit.refs:
        if value.startswith(SKIP_SCHEMES):
            continue
        if value.lower().startswith('javascript:'):
            errors.append(f'{rel(path)}:{line}: javascript: URL in <{tag} {attr}>')
            continue
        clean = value.split('#', 1)[0].split('?', 1)[0]
        if not clean:
            continue
        target = (path.parent / clean).resolve()
        if not target.is_file():
            errors.append(f'{rel(path)}:{line}: <{tag} {attr}="{value}"> does not exist ({rel(target)})')
        try:
            target.relative_to(ROOT)
        except ValueError:
            errors.append(f'{rel(path)}:{line}: <{tag} {attr}="{value}"> escapes the project root')
    return errors


# --------------------------------------------------------------------------- #
# Manifest & PNG icons
# --------------------------------------------------------------------------- #

def png_size(path: Path) -> tuple[int, int]:
    data = path.read_bytes()
    if len(data) < 24 or data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('not a PNG file')
    width = int.from_bytes(data[16:20], 'big')
    height = int.from_bytes(data[20:24], 'big')
    return width, height


def check_icon(report: Report, value: str, expected: int | None, label: str) -> None:
    path = (ROOT / value).resolve()
    if not path.is_file():
        report.error(f'manifest.json: {label} icon "{value}" does not exist')
        return
    try:
        width, height = png_size(path)
    except ValueError as exc:
        report.error(f'{rel(path)}: invalid PNG icon ({exc})')
        return
    if width != height:
        report.error(f'{rel(path)}: icon is not square ({width}x{height})')
    if expected is not None and (width != expected or height != expected):
        report.error(f'{rel(path)}: icon should be {expected}x{expected}, found {width}x{height}')
    report.ok()


def check_manifest(report: Report) -> dict:
    manifest_path = ROOT / 'manifest.json'
    try:
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    except Exception as exc:  # noqa: BLE001
        report.error(f'manifest.json: could not be parsed ({exc})')
        return {}
    if manifest.get('manifest_version') != 3:
        report.error('manifest.json: manifest_version must be 3')
    for field in ('name', 'version', 'description'):
        value = manifest.get(field)
        if not isinstance(value, str) or not value.strip():
            report.error(f'manifest.json: missing required field "{field}"')
    report.ok()

    def require_file(value: object, label: str) -> Path | None:
        if not isinstance(value, str) or not value:
            report.error(f'manifest.json: missing {label}')
            return None
        path = (ROOT / value).resolve()
        if not path.is_file():
            report.error(f'manifest.json: {label} "{value}" does not exist')
            return None
        report.ok()
        return path

    icons = manifest.get('icons') or {}
    for size_key, value in icons.items():
        expected = int(size_key) if str(size_key).isdigit() else None
        check_icon(report, value, expected, f'icons[{size_key}]')

    action = manifest.get('action') or {}
    require_file(action.get('default_popup'), 'action.default_popup')
    for size_key, value in (action.get('default_icon') or {}).items():
        expected = int(size_key) if str(size_key).isdigit() else None
        check_icon(report, value, expected, f'action.default_icon[{size_key}]')

    options_ui = manifest.get('options_ui') or {}
    require_file(options_ui.get('page'), 'options_ui.page')

    background = manifest.get('background') or {}
    require_file(background.get('service_worker'), 'background.service_worker')

    content_scripts = manifest.get('content_scripts') or []
    if not content_scripts:
        report.error('manifest.json: no content_scripts declared')
    for index, entry in enumerate(content_scripts):
        if not entry.get('matches'):
            report.error(f'manifest.json: content_scripts[{index}] has no matches')
        for js in entry.get('js') or []:
            require_file(js, f'content_scripts[{index}].js')
        for css in entry.get('css') or []:
            require_file(css, f'content_scripts[{index}].css')
        run_at = entry.get('run_at')
        if run_at and run_at not in ('document_start', 'document_end', 'document_idle'):
            report.error(f'manifest.json: content_scripts[{index}] has invalid run_at "{run_at}"')
        world = entry.get('world')
        if world and world not in ('ISOLATED', 'MAIN'):
            report.error(f'manifest.json: content_scripts[{index}] has invalid world "{world}"')
        report.ok()

    for index, group in enumerate(manifest.get('web_accessible_resources') or []):
        for resource in group.get('resources') or []:
            if '*' in resource or '?' in resource:
                continue
            require_file(resource, f'web_accessible_resources[{index}]')

    # Content scripts that share a frame must list shared files in dependency order.
    for index, entry in enumerate(content_scripts):
        names = [Path(p).name for p in entry.get('js') or []]
        if 'utils.js' in names and 'constants.js' in names and names.index('constants.js') > names.index('utils.js'):
            report.error(f'manifest.json: content_scripts[{index}] loads utils.js before constants.js')
    return manifest


# --------------------------------------------------------------------------- #
# License
# --------------------------------------------------------------------------- #

def check_license(report: Report) -> None:
    spdx = 'SPDX-License-Identifier: GPL-3.0-or-later'
    path = ROOT / 'LICENSE'
    if not path.is_file():
        report.error('LICENSE: file is missing')
    else:
        text = path.read_text(encoding='utf-8')
        if 'GNU GENERAL PUBLIC LICENSE' not in text or 'Version 3, 29 June 2007' not in text:
            report.error('LICENSE: does not contain the GNU General Public License v3 text')
        else:
            report.ok()
    missing: list[str] = []
    for source in project_files({'.js', '.css', '.html', '.py'}):
        if spdx not in source.read_text(encoding='utf-8'):
            missing.append(rel(source))
    if missing:
        report.error('SPDX license header missing in: ' + ', '.join(missing))
    else:
        report.ok()


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #

def main() -> int:
    report = Report()

    manifest = check_manifest(report)
    print(f'Manifest: {manifest.get("name", "?")} v{manifest.get("version", "?")} (MV{manifest.get("manifest_version", "?")})')
    check_license(report)
    print('License: GPL-3.0-or-later (LICENSE + SPDX headers)')

    js_files = project_files({'.js'})
    kind, exe = find_js_checker()
    if kind:
        print(f'JavaScript: checking {len(js_files)} files with {kind}')
    else:
        print('JavaScript: no checker available')
    for path in js_files:
        errors = check_js(path, kind, exe)
        if errors:
            report.errors.extend(errors)
        else:
            report.ok()

    css_files = project_files({'.css'})
    print(f'CSS: checking delimiter balance in {len(css_files)} files')
    for path in css_files:
        errors = check_css(path)
        if errors:
            report.errors.extend(errors)
        else:
            report.ok()

    html_files = project_files({'.html'})
    print(f'HTML: checking references in {len(html_files)} files')
    for path in html_files:
        errors = check_html(path)
        if errors:
            report.errors.extend(errors)
        else:
            report.ok()

    if report.errors:
        print()
        print(f'FAILED with {len(report.errors)} error(s):')
        for error in report.errors:
            print(f'  - {error}')
        return 1
    print(f'OK — {report.checked} checks passed.')
    return 0


if __name__ == '__main__':
    sys.exit(main())

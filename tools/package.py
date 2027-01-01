#!/usr/bin/env python3
# Colab Mode for Kaggle
# Copyright (C) 2026 Colab Mode for Kaggle contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Package the extension into dist/colab-mode-for-kaggle-<version>.zip.

Only runtime files are included (manifest.json, LICENSE, icons/, src/, popup/,
options/); development files such as tools/, tests/, README.md and dist/ are
left out. Run tools/validate.py first for best results.
"""
from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / 'dist'
INCLUDE_FILES = ['manifest.json', 'LICENSE']
INCLUDE_DIRS = ['icons', 'src', 'popup', 'options']
EXCLUDED_NAMES = {'.DS_Store', 'Thumbs.db'}


def collect_files() -> list[Path]:
    files: list[Path] = []
    for name in INCLUDE_FILES:
        path = ROOT / name
        if not path.is_file():
            raise FileNotFoundError(f'Required file missing: {name}')
        files.append(path)
    for directory in INCLUDE_DIRS:
        base = ROOT / directory
        if not base.is_dir():
            raise FileNotFoundError(f'Required directory missing: {directory}')
        for path in sorted(base.rglob('*')):
            if not path.is_file():
                continue
            if path.name in EXCLUDED_NAMES or path.name.startswith('.'):
                continue
            if any(part == '__pycache__' for part in path.parts):
                continue
            files.append(path)
    return sorted(set(files), key=lambda p: p.relative_to(ROOT).as_posix())


def main() -> int:
    manifest = json.loads((ROOT / 'manifest.json').read_text(encoding='utf-8'))
    version = manifest.get('version', '0.0.0')
    DIST.mkdir(exist_ok=True)
    target = DIST / f'colab-mode-for-kaggle-{version}.zip'

    files = collect_files()
    with zipfile.ZipFile(target, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in files:
            archive.write(path, path.relative_to(ROOT).as_posix())

    print(f'Packaged {len(files)} files -> {target.relative_to(ROOT)} ({target.stat().st_size:,} bytes)')
    for path in files:
        print('  ' + path.relative_to(ROOT).as_posix())
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f'packaging failed: {exc}', file=sys.stderr)
        sys.exit(1)

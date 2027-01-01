#!/usr/bin/env python3
# Colab Mode for Kaggle
# Copyright (C) 2026 Colab Mode for Kaggle contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Generate the Colab Mode for Kaggle icon set (pure Python, no dependencies).

The mark is a rounded orange gradient tile with a white "C" ring that opens to
the right around a blue play triangle. It is rendered from signed-distance
functions with supersampling so it stays crisp at 16, 32, 48 and 128 px.

Usage: python3 tools/make_icons.py
"""

from __future__ import annotations

import math
import os
import struct
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "icons")
SIZES = (16, 32, 48, 128)
SUPERSAMPLE = 5


def clamp(value: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if value < lo else hi if value > hi else value


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def mix(c1, c2, t):
    return tuple(lerp(c1[i], c2[i], t) for i in range(3))


def sd_rounded_rect(px: float, py: float, cx: float, cy: float, hx: float, hy: float, r: float) -> float:
    qx = abs(px - cx) - (hx - r)
    qy = abs(py - cy) - (hy - r)
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - r


def sd_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    pax, pay = px - ax, py - ay
    bax, bay = bx - ax, by - ay
    denom = bax * bax + bay * bay
    h = clamp((pax * bax + pay * bay) / denom) if denom else 0.0
    return math.hypot(pax - bax * h, pay - bay * h)


def sd_triangle(px: float, py: float, ax: float, ay: float, bx: float, by: float, cx: float, cy: float) -> float:
    """Signed distance to a triangle (negative inside), Inigo Quilez style."""
    def edge(x1, y1, x2, y2):
        ex, ey = x2 - x1, y2 - y1
        wx, wy = px - x1, py - y1
        t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey))
        dx, dy = wx - ex * t, wy - ey * t
        return dx * dx + dy * dy, ex * wy - ey * wx

    d1, s1 = edge(ax, ay, bx, by)
    d2, s2 = edge(bx, by, cx, cy)
    d3, s3 = edge(cx, cy, ax, ay)
    # Orientation: make inside test independent of winding order.
    if s1 < 0 and s2 < 0 and s3 < 0:
        inside = True
    else:
        inside = s1 >= 0 and s2 >= 0 and s3 >= 0
    dist = math.sqrt(min(d1, d2, d3))
    return -dist if inside else dist


# --- Logo geometry in normalised 0..1 coordinates -------------------------
CX = CY = 0.5
RING_MID = 0.232
RING_HALF = 0.068
OPEN_DEG = 37.0  # half-angle of the "C" opening on the right

CAP_A = (CX + RING_MID * math.cos(math.radians(OPEN_DEG)), CY - RING_MID * math.sin(math.radians(OPEN_DEG)))
CAP_B = (CX + RING_MID * math.cos(math.radians(OPEN_DEG)), CY + RING_MID * math.sin(math.radians(OPEN_DEG)))

TRI_A = (0.428, 0.378)
TRI_B = (0.428, 0.622)
TRI_C = (0.638, 0.500)
TRI_ROUND = 0.024

TILE_A = (0.03, 0.03)
TILE_B = (0.97, 0.97)
TILE_RADIUS = 0.225

TOP_COLOR = (255, 196, 28)
BOTTOM_COLOR = (232, 113, 10)
BLUE_TOP = (66, 133, 244)
BLUE_BOTTOM = (26, 115, 232)


def sample(px: float, py: float, px_per_unit: float):
    """Return (r, g, b, a) in 0..255 / 0..1 for a point in normalised space."""
    # Tile.
    d_tile = sd_rounded_rect(px, py, 0.5, 0.5, 0.47, 0.47, TILE_RADIUS)
    a_tile = clamp(0.5 - d_tile * px_per_unit)
    if a_tile <= 0:
        return (0, 0, 0, 0.0)
    t = clamp((px * 0.32 + py * 0.68 - 0.16) / 0.68)
    rgb = mix(TOP_COLOR, BOTTOM_COLOR, t)

    # "C" ring: annulus minus the right-hand wedge, then add rounded caps.
    dx, dy = px - CX, py - CY
    radial = math.hypot(dx, dy)
    d_ring = abs(radial - RING_MID) - RING_HALF
    angle = math.degrees(math.atan2(dy, dx))  # -180..180, 0 = right
    in_wedge = dx > 0 and abs(angle) < OPEN_DEG
    if in_wedge:
        d_caps = min(math.hypot(px - CAP_A[0], py - CAP_A[1]), math.hypot(px - CAP_B[0], py - CAP_B[1])) - RING_HALF
        # Inside the wedge only the two round caps survive.
        d_c = max(d_ring, d_caps)
    else:
        d_c = d_ring
    a_c = clamp(0.5 - d_c * px_per_unit)
    if a_c > 0:
        rgb = mix(rgb, (255, 255, 255), a_c)

    # Blue play triangle inside the "C".
    d_tri = sd_triangle(px, py, TRI_A[0], TRI_A[1], TRI_B[0], TRI_B[1], TRI_C[0], TRI_C[1]) - TRI_ROUND
    a_tri = clamp(0.5 - d_tri * px_per_unit)
    if a_tri > 0:
        tt = clamp((py - TRI_A[1]) / (TRI_B[1] - TRI_A[1]))
        rgb = mix(rgb, mix(BLUE_TOP, BLUE_BOTTOM, tt), a_tri)

    return (rgb[0], rgb[1], rgb[2], a_tile)


def render(size: int) -> bytes:
    """Render one icon, returning raw RGBA rows (size * size * 4 bytes)."""
    ss = SUPERSAMPLE
    hi = size * ss
    px_per_unit = float(hi)
    # Pre-sample the supersampled grid once, then box-filter down to size.
    out = bytearray()
    for y in range(size):
        for x in range(size):
            r = g = b = a = 0.0
            for sy in range(ss):
                py = (y * ss + sy + 0.5) / hi
                for sx in range(ss):
                    px = (x * ss + sx + 0.5) / hi
                    sr, sg, sb, sa = sample(px, py, px_per_unit)
                    r += sr * sa
                    g += sg * sa
                    b += sb * sa
                    a += sa
            if a > 0:
                rr, gg, bb = r / a, g / a, b / a
            else:
                rr = gg = bb = 0.0
            aa = a / (ss * ss)
            out += bytes((int(clamp(rr, 0, 255) + 0.5), int(clamp(gg, 0, 255) + 0.5), int(clamp(bb, 0, 255) + 0.5), int(clamp(aa) * 255 + 0.5)))
    return bytes(out)


def write_png(path: str, size: int, rgba: bytes) -> None:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)  # filter type 0 (None)
        raw += rgba[y * stride:(y + 1) * stride]
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as fh:
        fh.write(png)


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in SIZES:
        rgba = render(size)
        path = os.path.join(OUT_DIR, f"icon{size}.png")
        write_png(path, size, rgba)
        print(f"wrote {os.path.relpath(path, ROOT)} ({size}x{size}, {os.path.getsize(path)} bytes)")


if __name__ == "__main__":
    main()

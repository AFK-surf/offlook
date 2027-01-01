#!/usr/bin/env python3
"""Deterministic vector-to-raster Offlook app icon generator (zero external dependencies).

Uses exact analytic signed-distance-field (SDF) anti-aliasing matching the in-app
`packages/mail_ui/src/icons.pion::draw_offlook_mark` geometry so macOS `.icns`,
Windows `.ico`, and the in-app onboarding icon share a single visual source.

Usage:
  python3 scripts/generate-app-icon.py --png out/offlook-app-icon-512.png --size 512
  python3 scripts/generate-app-icon.py --icns out/build/Offlook.app/Contents/Resources/AppIcon.icns
  python3 scripts/generate-app-icon.py --ico out/Release/offlook.ico
"""

import argparse
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


def _sdf_round_rect(px: float, py: float, cx: float, cy: float, hx: float, hy: float, r: float) -> float:
    dx = abs(px - cx) - (hx - r)
    dy = abs(py - cy) - (hy - r)
    ox = dx if dx > 0.0 else 0.0
    oy = dy if dy > 0.0 else 0.0
    inside = dx if dx > dy else dy
    if inside > 0.0:
        inside = 0.0
    return math.hypot(ox, oy) + inside - r


def _dist_seg(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    abx = bx - ax
    aby = by - ay
    ab2 = abx * abx + aby * aby
    if ab2 <= 1e-12:
        return math.hypot(px - ax, py - ay)
    t = ((px - ax) * abx + (py - ay) * aby) / ab2
    if t < 0.0:
        t = 0.0
    elif t > 1.0:
        t = 1.0
    return math.hypot(px - (ax + t * abx), py - (ay + t * aby))


def _encode_png(width: int, height: int, rows: list[bytes]) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = b"".join(b"\x00" + r for r in rows)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, level=6))
        + chunk(b"IEND", b"")
    )


def render_offlook_png(size: int, mac_inset: bool = False) -> bytes:
    """Renders the Offlook geometric icon at `size x size` RGBA PNG.

    When `mac_inset=True`, applies standard macOS icon-grid breathing room (~8.5% per side)
    so the squircle sits visually balanced alongside Apple system icons in Dock & Finder.
    """
    pad = size * 0.085 if mac_inset else 0.0
    s = size - 2.0 * pad
    cx = size * 0.5
    cy = size * 0.5
    tile_h = s * 0.5
    tile_r = s * 0.225

    # Subtle hairline inner rim matching icons.pion
    rim_w = max(0.75, s * 0.008)
    rim_h = tile_h - rim_w * 0.7
    rim_r = max(1.0, tile_r - rim_w * 0.7)

    # Centered geometric white envelope (56% x 40%, r = 6.5%)
    ew = s * 0.56
    eh = s * 0.40
    ex = pad + (s - ew) * 0.5
    ey = pad + (s - eh) * 0.5
    ehx = ew * 0.5
    ehy = eh * 0.5
    er = s * 0.065

    # Precision V-fold incision cleanly exiting the upper corners (matches draw_offlook_mark)
    fold_half = s * 0.028
    fold_x0 = ex - fold_half * 0.5
    fold_x1 = ex + ew + fold_half * 0.5
    fold_y0 = ey + eh * 0.06
    fold_tip_y = ey + eh * 0.54

    # Envelope bounding box for fast-path skipping on outer tile pixels
    env_min_x = ex - 2.0
    env_max_x = ex + ew + 2.0
    env_min_y = ey - 2.0
    env_max_y = ey + eh + 2.0

    # Tile top/bottom gradient (#1E2229 -> #111318)
    top_r, top_g, top_b = 0x1E, 0x22, 0x29
    bot_r, bot_g, bot_b = 0x11, 0x13, 0x18
    # White envelope (#F8FAFC)
    env_r, env_g, env_b = 0xF8, 0xFA, 0xFC
    # Fold incision (#161920)
    fld_r, fld_g, fld_b = 0x16, 0x19, 0x20

    # Fast interior bounds for solid tile rows (strictly inside rounded rect & rim)
    inner_x0 = pad + tile_r + 2.0
    inner_x1 = pad + s - tile_r - 2.0
    inner_y0 = pad + rim_w * 2.5 + 2.0
    inner_y1 = pad + s - rim_w * 2.5 - 2.0

    rows: list[bytes] = []
    for y in range(size):
        py = y + 0.5
        t = _clamp((py - pad) / s, 0.0, 1.0)
        bg_r = top_r + (bot_r - top_r) * t
        bg_g = top_g + (bot_g - top_g) * t
        bg_b = top_b + (bot_b - top_b) * t

        # Fast-path full transparent row outside mac_inset tile
        if py < pad - 1.5 or py > pad + s + 1.5:
            rows.append(bytes(size * 4))
            continue

        row = bytearray(size * 4)
        in_env_y = env_min_y <= py <= env_max_y
        in_inner_y = inner_y0 <= py <= inner_y1
        bg_px = bytes((int(round(bg_r)), int(round(bg_g)), int(round(bg_b)), 255))

        for x in range(size):
            px = x + 0.5
            # Fast-path interior tile pixel outside envelope
            if in_inner_y and inner_x0 <= px <= inner_x1 and not (in_env_y and env_min_x <= px <= env_max_x):
                off = x * 4
                row[off : off + 4] = bg_px
                continue

            d_tile = _sdf_round_rect(px, py, cx, cy, tile_h, tile_h, tile_r)
            tile_cov = _clamp(0.5 - d_tile, 0.0, 1.0)
            if tile_cov <= 0.0:
                continue

            r_col = bg_r
            g_col = bg_g
            b_col = bg_b

            # Subtle inner rim highlight along tile edge
            if not (in_inner_y and inner_x0 <= px <= inner_x1):
                d_rim = abs(_sdf_round_rect(px, py, cx, cy, rim_h, rim_h, rim_r)) - (rim_w * 0.5)
                rim_cov = _clamp(0.5 - d_rim, 0.0, 1.0) * 0.10
                if rim_cov > 0.0:
                    inv = 1.0 - rim_cov
                    r_col = r_col * inv + 255.0 * rim_cov
                    g_col = g_col * inv + 255.0 * rim_cov
                    b_col = b_col * inv + 255.0 * rim_cov

            # Envelope + V-fold incision
            if in_env_y and env_min_x <= px <= env_max_x:
                d_env = _sdf_round_rect(px, py, cx, cy, ehx, ehy, er)
                env_cov = _clamp(0.5 - d_env, 0.0, 1.0)
                if env_cov > 0.0:
                    # Distance to V-fold segments
                    d1 = _dist_seg(px, py, fold_x0, fold_y0, cx, fold_tip_y)
                    d2 = _dist_seg(px, py, cx, fold_tip_y, fold_x1, fold_y0)
                    d_fold = (d1 if d1 < d2 else d2) - fold_half
                    fold_cov = _clamp(0.5 - d_fold, 0.0, 1.0)

                    # Blend fold over white envelope, then composite over tile
                    inv_f = 1.0 - fold_cov
                    er_c = env_r * inv_f + fld_r * fold_cov
                    eg_c = env_g * inv_f + fld_g * fold_cov
                    eb_c = env_b * inv_f + fld_b * fold_cov

                    inv_e = 1.0 - env_cov
                    r_col = r_col * inv_e + er_c * env_cov
                    g_col = g_col * inv_e + eg_c * env_cov
                    b_col = b_col * inv_e + eb_c * env_cov

            off = x * 4
            row[off] = int(round(_clamp(r_col, 0.0, 255.0)))
            row[off + 1] = int(round(_clamp(g_col, 0.0, 255.0)))
            row[off + 2] = int(round(_clamp(b_col, 0.0, 255.0)))
            row[off + 3] = int(round(tile_cov * 255.0))

        rows.append(bytes(row))
    return _encode_png(size, size, rows)


def write_icns(out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="offlook-iconset-"))
    try:
        iconset = tmp_dir / "AppIcon.iconset"
        iconset.mkdir()
        # Standard macOS iconset sizes; render unique pixel resolutions once and copy duplicates
        cache: dict[int, bytes] = {}
        suffix_2x = "@" + "2x"
        for pt in (16, 32, 128, 256, 512):
            for scale in (1, 2):
                px = pt * scale
                if px not in cache:
                    cache[px] = render_offlook_png(px, mac_inset=True)
                fname = f"icon_{pt}x{pt}{suffix_2x if scale == 2 else ''}.png"
                (iconset / fname).write_bytes(cache[px])
        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset), "-o", str(out_path)],
            check=True,
        )
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def write_ico(out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sizes = [16, 32, 48, 256]
    images = [(sz, render_offlook_png(sz, mac_inset=False)) for sz in sizes]
    header = struct.pack("<HHH", 0, 1, len(images))
    dir_entries = bytearray()
    offset = 6 + 16 * len(images)
    for sz, png in images:
        dim = 0 if sz >= 256 else sz
        dir_entries += struct.pack(
            "<BBBBHHII",
            dim,        # bWidth (0 means 256)
            dim,        # bHeight (0 means 256)
            0,          # bColorCount
            0,          # bReserved
            1,          # wPlanes
            32,         # wBitCount
            len(png),   # dwBytesInRes
            offset,     # dwImageOffset
        )
        offset += len(png)
    out_path.write_bytes(header + bytes(dir_entries) + b"".join(png for _, png in images))


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate Offlook app icon (.png, .icns, .ico)")
    parser.add_argument("--png", type=Path, help="Output PNG path")
    parser.add_argument("--size", type=int, default=512, help="PNG pixel size (default: 512)")
    parser.add_argument("--mac-inset", action="store_true", help="Apply macOS Dock icon grid inset for --png")
    parser.add_argument("--icns", type=Path, help="Output macOS .icns path")
    parser.add_argument("--ico", type=Path, help="Output Windows .ico path")
    args = parser.parse_args()

    if not args.png and not args.icns and not args.ico:
        parser.error("specify at least one of --png, --icns, or --ico")

    if args.png:
        args.png.parent.mkdir(parents=True, exist_ok=True)
        args.png.write_bytes(render_offlook_png(args.size, mac_inset=args.mac_inset))
    if args.icns:
        write_icns(args.icns)
    if args.ico:
        write_ico(args.ico)
    return 0


if __name__ == "__main__":
    sys.exit(main())

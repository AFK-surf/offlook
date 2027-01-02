#!/usr/bin/env python3
"""Deterministic vector-to-raster Offlook F1 app icon generator (zero external dependencies).

Uses exact analytic signed-distance-field (SDF) anti-aliasing matching the in-app
`packages/mail_ui/src/icons.pion::draw_offlook_mark` F1 layered-stack geometry so macOS
`.icns`, Windows `.ico`, and the in-app onboarding icon share a single visual source.

Usage:
  python3 scripts/generate-app-icon.py --png out/offlook-app-icon-512.png --size 512
  python3 scripts/generate-app-icon.py --icns out/build/Offlook.app/Contents/Resources/AppIcon.icns
  python3 scripts/generate-app-icon.py --ico out/Release/offlook.ico
"""

from __future__ import annotations

import argparse
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

_INV_SQRT2 = 0.7071067811865475


def _clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


def _sdf_round_rect(
    px: float, py: float, cx: float, cy: float, hx: float, hy: float, r: float
) -> float:
    dx = abs(px - cx) - (hx - r)
    dy = abs(py - cy) - (hy - r)
    ox = dx if dx > 0.0 else 0.0
    oy = dy if dy > 0.0 else 0.0
    inside = dx if dx > dy else dy
    if inside > 0.0:
        inside = 0.0
    return math.hypot(ox, oy) + inside - r


def _sdf_trapezoid_round(
    px: float,
    py: float,
    cx: float,
    y_top: float,
    y_bot: float,
    hw_top: float,
    hw_bot: float,
    r: float,
) -> float:
    """Analytic SDF for a symmetric vertical trapezoid with rounded corners of radius `r`."""
    # Compute the exact outward normal from the full unrounded trapezoid height so the
    # rounded outer boundary passes through (hw_top, y_top) and (hw_bot, y_bot) with 0 offset.
    full_h = y_bot - y_top
    yt = y_top + r
    yb = y_bot - r
    h = yb - yt
    if h <= 1e-6 or full_h <= 1e-6:
        return _sdf_round_rect(px, py, cx, (y_top + y_bot) * 0.5, hw_bot, max(0.0, full_h * 0.5), r)
    dhw = hw_bot - hw_top
    edge_len = math.hypot(dhw, full_h)
    nx = full_h / edge_len
    ny = -dhw / edge_len
    r1 = max(0.0, hw_top - (r * (1.0 + ny) / nx if nx > 1e-6 else r))
    r2 = max(0.0, hw_bot - (r * (1.0 - ny) / nx if nx > 1e-6 else r))

    ax = abs(px - cx)
    # Distance to top segment (0..r1, yt)
    dx_t = ax - r1 if ax > r1 else 0.0
    dy_t = py - yt
    d2_t = dx_t * dx_t + dy_t * dy_t

    # Distance to bottom segment (0..r2, yb)
    dx_b = ax - r2 if ax > r2 else 0.0
    dy_b = py - yb
    d2_b = dx_b * dx_b + dy_b * dy_b

    # Distance to slanted side segment (r1, yt) -> (r2, yb)
    ex = r2 - r1
    ey = yb - yt
    e2 = ex * ex + ey * ey
    if e2 > 1e-12:
        t = ((ax - r1) * ex + (py - yt) * ey) / e2
        t = 0.0 if t < 0.0 else (1.0 if t > 1.0 else t)
        sx = r1 + t * ex
        sy = yt + t * ey
    else:
        sx, sy = r1, yt
    dx_s = ax - sx
    dy_s = py - sy
    d2_s = dx_s * dx_s + dy_s * dy_s

    d2 = d2_t if d2_t < d2_b else d2_b
    if d2_s < d2:
        d2 = d2_s
    dist = math.sqrt(d2)

    # Inside test for inner trapezoid
    inside = (yt <= py <= yb) and (ax <= r1 + (r2 - r1) * ((py - yt) / h))
    return (-dist if inside else dist) - r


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


def _encode_ico_dib(size: int, rows: list[bytes]) -> bytes:
    """Encodes top-down RGBA rows into a standard Windows 32-bit BGRA ICO DIB + 1-bpp AND mask."""
    xor_buf = bytearray(size * size * 4)
    and_stride = ((size + 31) // 32) * 4
    and_buf = bytearray(and_stride * size)
    for out_y, src_y in enumerate(range(size - 1, -1, -1)):
        row = rows[src_y]
        xor_row_off = out_y * size * 4
        and_row_off = out_y * and_stride
        for x in range(size):
            so = x * 4
            r, g, b, a = row[so], row[so + 1], row[so + 2], row[so + 3]
            do = xor_row_off + so
            xor_buf[do] = b
            xor_buf[do + 1] = g
            xor_buf[do + 2] = r
            xor_buf[do + 3] = a
            if a == 0:
                and_buf[and_row_off + (x >> 3)] |= 0x80 >> (x & 7)
    header = struct.pack(
        "<IIIHHIIIIII",
        40,                         # biSize
        size,                       # biWidth
        size * 2,                   # biHeight (XOR + AND)
        1,                          # biPlanes
        32,                         # biBitCount
        0,                          # biCompression (BI_RGB)
        len(xor_buf) + len(and_buf),# biSizeImage
        0,                          # biXPelsPerMeter
        0,                          # biYPelsPerMeter
        0,                          # biClrUsed
        0,                          # biClrImportant
    )
    return header + bytes(xor_buf) + bytes(and_buf)


def _render_offlook_rgba(size: int, mac_inset: bool = False, no_tile: bool = False) -> list[bytes]:
    """Renders the Offlook F1 layered-stack icon as top-down `size x size` RGBA rows.

    When `mac_inset=True`, applies standard macOS icon-grid breathing room (~8.5% per side)
    so the squircle sits visually balanced alongside Apple system icons in Dock & Finder.
    When `no_tile=True`, omits the warm-alabaster squircle tile and scales the tray + stationery
    cards to fill the transparent canvas cleanly for Windows taskbar & Start icons.
    """
    if size <= 0:
        raise ValueError(f"size must be positive, got {size}")
    if no_tile:
        s = size * 1.15
        pad = (size - s) * 0.5
        pad_y = pad - s * 0.020
    else:
        pad = size * 0.085 if mac_inset else 0.0
        pad_y = pad
        s = size - 2.0 * pad
    cx = size * 0.5
    cy = size * 0.5
    tile_h = s * 0.5
    tile_r = s * 0.225

    # Subtle hairline rim around the warm alabaster tile
    rim_w = max(0.75, s * 0.0045)
    rim_h = tile_h - rim_w * 0.65
    rim_r = max(1.0, tile_r - rim_w * 0.65)

    # --- Geometry in tile-local pixels (origin = (pad, pad_y), size = s) ---
    # 1. Back tray perspective shell & inner dark cavity
    tray_hw_bot = s * 0.388          # front tray x = [0.112, 0.888]
    tray_y_front_top = pad_y + s * 0.588
    tray_y_bot = pad_y + s * 0.888
    tray_r_bot = s * 0.095

    back_y_top = pad_y + s * 0.365
    back_hw_top = s * 0.320          # top-back corners at x = [0.180, 0.820]
    back_r = s * 0.034
    # Extend bottom of trapezoid below tray_y_front_top so the slanted wall hits tray_hw_bot
    # right at y = tray_y_front_top (zero gap or step at the outer shoulder corner).
    back_ext_y = back_r * 1.6
    back_slope = (tray_hw_bot - back_hw_top) / max(1.0, tray_y_front_top - back_y_top)
    back_hw_bot_ext = tray_hw_bot + back_slope * back_ext_y
    wall_thick = s * 0.034           # slanted side-wall thickness

    # Inner cavity bounds (inset from outer back shell)
    cav_y_top = back_y_top + s * 0.016
    cav_hw_top = back_hw_top - wall_thick * 0.86
    cav_hw_bot = tray_hw_bot - wall_thick
    cav_r = s * 0.022

    # 2. Back stationery card (warm cream, counter-clockwise -6.4 deg)
    bc_cx = pad + s * 0.466
    bc_cy = pad_y + s * 0.432
    bc_hx = s * 0.296
    bc_hy = s * 0.262
    bc_r = s * 0.036
    bc_ang = -0.112                  # ~ -6.4 deg
    bc_cos = math.cos(-bc_ang)       # inverse rotation for SDF lookup
    bc_sin = math.sin(-bc_ang)

    # 3. Main front white stationery card (upright, pure warm white)
    mc_x0 = pad + s * 0.208
    mc_x1 = pad + s * 0.804
    mc_y0 = pad_y + s * 0.172
    mc_y1 = pad_y + s * 0.695
    mc_cx = (mc_x0 + mc_x1) * 0.5
    mc_cy = (mc_y0 + mc_y1) * 0.5
    mc_hx = (mc_x1 - mc_x0) * 0.5
    mc_hy = (mc_y1 - mc_y0) * 0.5
    mc_r = s * 0.036

    # Signature International Orange top-right corner accent (concentric with mc_r)
    ora_leg = s * 0.074
    ora_x_cut = mc_x1 - ora_leg
    ora_y_cut = mc_y0

    # 4. Front charcoal tray body + smooth U-notch
    notch_depth = s * 0.087          # dips from 0.588 down to 0.675
    notch_x_out = s * 0.172          # shoulder transition begins at |x - cx| = 0.172
    notch_x_in = s * 0.068           # flat bottom spans |x - cx| <= 0.068
    notch_span = notch_x_out - notch_x_in
    inv_notch_span = 1.0 / notch_span
    lip_thick = max(1.0, s * 0.018)  # machined top bevel thickness
    tray_top_r = s * 0.006           # crisp outer shoulder corner joining slanted wall seamlessly

    # Bounding boxes for fast-path row/pixel skipping
    art_min_x = cx - tray_hw_bot - s * 0.045
    art_max_x = cx + tray_hw_bot + s * 0.045
    art_min_y = pad_y + s * 0.125
    art_max_y = tray_y_bot + s * 0.055

    # Fast interior bounds for solid alabaster tile rows
    inner_x0 = pad + tile_r + 2.0
    inner_x1 = pad + s - tile_r - 2.0
    inner_y0 = pad + rim_w * 2.5 + 2.0
    inner_y1 = pad + s - rim_w * 2.5 - 2.0

    # Shadow falloff scales (in pixels)
    tray_sh_blur = max(1.5, s * 0.024)
    tray_sh_dy = s * 0.016
    card_sh_blur = max(1.0, s * 0.014)

    # Precompute U-notch lip y(x) and 1/sqrt(1 + slope^2) per x column for speed!
    lip_y_arr = [0.0] * size
    lip_inv_norm_arr = [1.0] * size
    for x in range(size):
        px = x + 0.5
        adx = abs(px - cx)
        if adx >= notch_x_out:
            # Gentle shoulder corner fillet near outer tray edge
            edge_dist = tray_hw_bot - adx
            if 0.0 <= edge_dist < tray_top_r:
                rem = tray_top_r - edge_dist
                dy_c = tray_top_r - math.sqrt(max(0.0, tray_top_r * tray_top_r - rem * rem))
                lip_y_arr[x] = tray_y_front_top + dy_c
                slope = rem / max(1e-4, math.sqrt(max(0.0, tray_top_r * tray_top_r - rem * rem)))
                lip_inv_norm_arr[x] = 1.0 / math.hypot(1.0, slope)
            else:
                lip_y_arr[x] = tray_y_front_top
                lip_inv_norm_arr[x] = 1.0
        elif adx <= notch_x_in:
            lip_y_arr[x] = tray_y_front_top + notch_depth
            lip_inv_norm_arr[x] = 1.0
        else:
            u = (notch_x_out - adx) * inv_notch_span
            lip_y_arr[x] = tray_y_front_top + notch_depth * (u * u * (3.0 - 2.0 * u))
            du_dx = inv_notch_span
            slope = notch_depth * (6.0 * u * (1.0 - u)) * du_dx
            lip_inv_norm_arr[x] = 1.0 / math.hypot(1.0, slope)

    # Precompute horizontal specular profile for the anodized front tray body
    side_spec_arr = [0.0] * size
    for x in range(size):
        px = x + 0.5
        # Normalized position across tray [-1, 1]
        u = (px - cx) / tray_hw_bot
        au = abs(u)
        # Subtle curved cylindrical sheen near left/right flanks (~0.82..0.94) + soft center fill
        flank = math.exp(-((au - 0.87) / 0.095) ** 2) * 0.16
        center = math.exp(-(au / 0.55) ** 2) * 0.05
        # Slight edge darkening right at the outer silhouette
        edge_ao = max(0.0, (au - 0.93) / 0.07) * 0.14
        side_spec_arr[x] = flank + center - edge_ao

    # Color endpoints
    # Base tile: Warm Alabaster (#FAF9F5 -> #ECEAE3)
    bg_top_r, bg_top_g, bg_top_b = 250.0, 249.0, 245.0
    bg_bot_r, bg_bot_g, bg_bot_b = 236.0, 234.0, 227.0

    rows: list[bytes] = []
    for y in range(size):
        py = y + 0.5
        if no_tile:
            if py < art_min_y - 2.0 or py > art_max_y + 2.0:
                rows.append(bytes(size * 4))
                continue
        elif py < pad - 1.5 or py > pad + s + 1.5:
            rows.append(bytes(size * 4))
            continue

        ty = _clamp((py - pad) / s, 0.0, 1.0)
        bg_r = bg_top_r + (bg_bot_r - bg_top_r) * ty
        bg_g = bg_top_g + (bg_bot_g - bg_top_g) * ty
        bg_b = bg_top_b + (bg_bot_b - bg_top_b) * ty
        bg_px = bytes((int(round(bg_r)), int(round(bg_g)), int(round(bg_b)), 255))

        row = bytearray(size * 4)
        in_art_y = art_min_y <= py <= art_max_y
        in_inner_y = (not no_tile) and (inner_y0 <= py <= inner_y1)

        # Precompute vertical gradients for cards & tray
        # Main white card: #FFFFFF top -> #F3F2EE bottom
        mc_ty = _clamp((py - mc_y0) / (mc_y1 - mc_y0), 0.0, 1.0)
        mc_r_base = 255.0 - 11.0 * mc_ty
        mc_g_base = 255.0 - 12.0 * mc_ty
        mc_b_base = 254.0 - 14.0 * mc_ty

        # Back cream card: #F3F0E6 top -> #E6E1D3 bottom
        bc_ty = _clamp((py - (bc_cy - bc_hy)) / (2.0 * bc_hy), 0.0, 1.0)
        bc_r_base = 243.0 - 13.0 * bc_ty
        bc_g_base = 240.0 - 15.0 * bc_ty
        bc_b_base = 230.0 - 19.0 * bc_ty

        # Front tray charcoal vertical gradient: #373D47 top -> #282D36 mid -> #1D2129 bottom
        tr_ty = _clamp((py - tray_y_front_top) / (tray_y_bot - tray_y_front_top), 0.0, 1.0)
        tr_r_base = 55.0 - 26.0 * tr_ty
        tr_g_base = 61.0 - 28.0 * tr_ty
        tr_b_base = 71.0 - 30.0 * tr_ty

        # Back tray wall gradient: #3E4552 top -> #2A2F3A bottom
        bk_ty = _clamp((py - back_y_top) / (tray_y_front_top - back_y_top), 0.0, 1.0)
        bk_r_base = 62.0 - 20.0 * bk_ty
        bk_g_base = 69.0 - 22.0 * bk_ty
        bk_b_base = 82.0 - 24.0 * bk_ty

        in_back_y = back_y_top - 2.0 <= py <= tray_y_bot + 2.0
        in_front_y = tray_y_front_top - 2.0 <= py <= tray_y_bot + 2.0
        in_cards_y = art_min_y <= py <= tray_y_front_top + notch_depth + 4.0

        for x in range(size):
            px = x + 0.5
            if no_tile:
                if not (in_art_y and art_min_x <= px <= art_max_x):
                    continue
                # Premultiplied RGBA accumulator over transparent canvas
                r_col = 0.0
                g_col = 0.0
                b_col = 0.0
                a_col = 0.0
                tile_cov = 1.0
            else:
                # Fast-path interior solid alabaster pixel outside artwork
                if in_inner_y and inner_x0 <= px <= inner_x1 and not (in_art_y and art_min_x <= px <= art_max_x):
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
                a_col = 1.0

                # Subtle outer hairline border on tile edge so warm alabaster stays crisp on white
                if not (in_inner_y and inner_x0 <= px <= inner_x1):
                    d_rim = abs(_sdf_round_rect(px, py, cx, cy, rim_h, rim_h, rim_r)) - (rim_w * 0.5)
                    rim_cov = _clamp(0.5 - d_rim, 0.0, 1.0) * 0.09
                    if rim_cov > 0.0:
                        inv = 1.0 - rim_cov
                        r_col *= inv
                        g_col *= inv
                        b_col *= inv

            if in_art_y and art_min_x <= px <= art_max_x:
                # --- Layer 1: Soft contact shadow under the tray ---
                if py >= tray_y_front_top:
                    d_sh = _sdf_round_rect(
                        px,
                        py - tray_sh_dy,
                        cx,
                        (tray_y_front_top + tray_y_bot) * 0.5,
                        tray_hw_bot - s * 0.008,
                        (tray_y_bot - tray_y_front_top) * 0.5,
                        tray_r_bot,
                    )
                    if d_sh < tray_sh_blur * 2.2:
                        sh_a = _clamp(1.0 - d_sh / (tray_sh_blur * 2.0), 0.0, 1.0)
                        sh_a = sh_a * sh_a * (0.18 if no_tile else 0.16)
                        inv = 1.0 - sh_a
                        r_col = r_col * inv + 18.0 * sh_a
                        g_col = g_col * inv + 20.0 * sh_a
                        b_col = b_col * inv + 26.0 * sh_a
                        a_col = sh_a + a_col * inv

                # --- Layer 2: Back perspective tray shell & dark interior cavity ---
                if in_back_y:
                    # Upper slanted shell reaches exact tray_hw_bot at y = tray_y_front_top
                    # and hands off cleanly to the vertical front box with 0px seam offset.
                    if py <= tray_y_front_top:
                        d_back = _sdf_trapezoid_round(
                            px, py, cx, back_y_top, tray_y_front_top + back_ext_y,
                            back_hw_top, back_hw_bot_ext, back_r,
                        )
                    else:
                        d_back = _sdf_round_rect(
                            px, py, cx, (tray_y_front_top + tray_y_bot) * 0.5,
                            tray_hw_bot, (tray_y_bot - tray_y_front_top) * 0.5, tray_r_bot,
                        )
                    back_cov = _clamp(0.5 - d_back, 0.0, 1.0)
                    if back_cov > 0.0:
                        # Compute inner cavity SDF
                        d_cav = _sdf_trapezoid_round(
                            px, py, cx, cav_y_top, tray_y_front_top + notch_depth + s * 0.02,
                            cav_hw_top, cav_hw_bot, cav_r,
                        )
                        cav_cov = _clamp(0.5 - d_cav, 0.0, 1.0)

                        # Side-wall machined bevel highlight flowing along slanted outer rim
                        rim_mid = s * 0.013
                        bevel_hi = _clamp(1.0 - abs(d_back + rim_mid) / max(1.0, s * 0.013), 0.0, 1.0) * 0.42
                        w_r = bk_r_base + 42.0 * bevel_hi
                        w_g = bk_g_base + 46.0 * bevel_hi
                        w_b = bk_b_base + 52.0 * bevel_hi

                        # Cavity dark interior (#171A21 -> #222630)
                        c_r = 22.0 + 11.0 * bk_ty
                        c_g = 25.0 + 13.0 * bk_ty
                        c_b = 32.0 + 15.0 * bk_ty

                        inv_c = 1.0 - cav_cov
                        sh_r = w_r * inv_c + c_r * cav_cov
                        sh_g = w_g * inv_c + c_g * cav_cov
                        sh_b = w_b * inv_c + c_b * cav_cov

                        inv_b = 1.0 - back_cov
                        r_col = r_col * inv_b + sh_r * back_cov
                        g_col = g_col * inv_b + sh_g * back_cov
                        b_col = b_col * inv_b + sh_b * back_cov
                        a_col = back_cov + a_col * inv_b

                # --- Layer 3: Layered Stationery Cards (seated inside the cavity) ---
                if in_cards_y:
                    # 3a. Back cream card (rotated counter-clockwise)
                    dx_b = px - bc_cx
                    dy_b = py - bc_cy
                    rx_b = dx_b * bc_cos - dy_b * bc_sin
                    ry_b = dx_b * bc_sin + dy_b * bc_cos
                    d_bc = _sdf_round_rect(rx_b, ry_b, 0.0, 0.0, bc_hx, bc_hy, bc_r)
                    # Subtle shadow under back card
                    if 0.0 < d_bc < card_sh_blur:
                        bsh = (1.0 - d_bc / card_sh_blur) ** 2 * 0.07
                        inv = 1.0 - bsh
                        r_col *= inv
                        g_col *= inv
                        b_col *= inv
                        if no_tile:
                            a_col = bsh + a_col * inv
                    bc_cov = _clamp(0.5 - d_bc, 0.0, 1.0)
                    if bc_cov > 0.0:
                        # Subtle edge definition on cream card (crisper on transparent Windows taskbar)
                        edge_str = 0.18 if no_tile else 0.06
                        edge_t = _clamp(1.0 - abs(d_bc) / max(0.8, s * (0.006 if no_tile else 0.004)), 0.0, 1.0) * edge_str
                        cr = bc_r_base * (1.0 - edge_t) + 170.0 * edge_t
                        cg = bc_g_base * (1.0 - edge_t) + 164.0 * edge_t
                        cb = bc_b_base * (1.0 - edge_t) + 154.0 * edge_t
                        inv = 1.0 - bc_cov
                        r_col = r_col * inv + cr * bc_cov
                        g_col = g_col * inv + cg * bc_cov
                        b_col = b_col * inv + cb * bc_cov
                        a_col = bc_cov + a_col * inv

                    # 3b. Soft drop shadow from front main card onto back card / base
                    d_mc_sh = _sdf_round_rect(
                        px + s * 0.004, py - s * 0.003, mc_cx, mc_cy, mc_hx, mc_hy, mc_r
                    )
                    if 0.0 < d_mc_sh < card_sh_blur * 1.4:
                        msh = (1.0 - d_mc_sh / (card_sh_blur * 1.4)) ** 2 * 0.11
                        inv = 1.0 - msh
                        r_col *= inv
                        g_col *= inv
                        b_col *= inv
                        if no_tile:
                            a_col = msh + a_col * inv

                    # 3c. Front pure white main card + concentric International Orange corner fold
                    d_mc = _sdf_round_rect(px, py, mc_cx, mc_cy, mc_hx, mc_hy, mc_r)
                    mc_cov = _clamp(0.5 - d_mc, 0.0, 1.0)
                    if mc_cov > 0.0:
                        # Subtle warm hairline edge around white card so it stays legible on light Windows taskbars
                        m_edge_str = 0.22 if no_tile else 0.07
                        m_edge = _clamp(1.0 - abs(d_mc) / max(0.8, s * (0.006 if no_tile else 0.004)), 0.0, 1.0) * m_edge_str
                        mr = mc_r_base * (1.0 - m_edge) + 172.0 * m_edge
                        mg = mc_g_base * (1.0 - m_edge) + 168.0 * m_edge
                        mb = mc_b_base * (1.0 - m_edge) + 162.0 * m_edge

                        # Signature International Orange top-right corner accent (#EB5A34 -> #E04D28)
                        if px >= ora_x_cut - 2.0 and py <= ora_y_cut + ora_leg + 2.0:
                            d_diag = ((py - ora_y_cut) - (px - ora_x_cut)) * _INV_SQRT2
                            d_ora = d_mc if d_mc > d_diag else d_diag
                            ora_cov = _clamp(0.5 - d_ora, 0.0, 1.0)
                            if ora_cov > 0.0:
                                ot = _clamp((py - ora_y_cut) / ora_leg, 0.0, 1.0)
                                or_r = 238.0 - 14.0 * ot
                                or_g = 94.0 - 14.0 * ot
                                or_b = 54.0 - 10.0 * ot
                                inv_o = 1.0 - ora_cov
                                mr = mr * inv_o + or_r * ora_cov
                                mg = mg * inv_o + or_g * ora_cov
                                mb = mb * inv_o + or_b * ora_cov

                        inv = 1.0 - mc_cov
                        r_col = r_col * inv + mr * mc_cov
                        g_col = g_col * inv + mg * mc_cov
                        b_col = b_col * inv + mb * mc_cov
                        a_col = mc_cov + a_col * inv

                # --- Layer 4: Foreground Charcoal Tray Body + Smooth U-Notch + Machined Lip ---
                if in_front_y:
                    # Outer lower rounded box (extend top upward so only lip_y cuts the top)
                    box_cy = (tray_y_front_top - s * 0.10 + tray_y_bot) * 0.5
                    box_hy = (tray_y_bot - (tray_y_front_top - s * 0.10)) * 0.5
                    d_box = _sdf_round_rect(px, py, cx, box_cy, tray_hw_bot, box_hy, tray_r_bot)
                    d_top = (lip_y_arr[x] - py) * lip_inv_norm_arr[x]
                    d_front = d_box if d_box > d_top else d_top

                    # Subtle ambient occlusion shadow just above the U-notch onto the white card
                    if 0.0 < d_top < s * 0.016 and d_box < 0.0:
                        ao = (1.0 - d_top / (s * 0.016)) ** 2 * 0.10
                        inv = 1.0 - ao
                        r_col *= inv
                        g_col *= inv
                        b_col *= inv

                    front_cov = _clamp(0.5 - d_front, 0.0, 1.0)
                    if front_cov > 0.0:
                        spec = side_spec_arr[x]
                        fr = tr_r_base + spec * 48.0
                        fg = tr_g_base + spec * 52.0
                        fb = tr_b_base + spec * 58.0

                        # Machined top chamfer lip along top edge & U-notch
                        # d_top is <= 0 inside the tray; near 0 it's right along the top rim
                        dist_from_lip = -d_top
                        if dist_from_lip < lip_thick * 1.4:
                            # Soft bevel band (#545C6A) peaking near the top crest
                            lip_band = _clamp(1.0 - dist_from_lip / lip_thick, 0.0, 1.0)
                            # Crisp specular crest right along the rim
                            crest = _clamp(1.0 - abs(dist_from_lip - lip_thick * 0.28) / max(0.8, lip_thick * 0.42), 0.0, 1.0)
                            boost = lip_band * 0.55 + crest * 0.45
                            fr += boost * 36.0
                            fg += boost * 39.0
                            fb += boost * 44.0

                        # Subtle bottom rim bounce light
                        dist_from_bot = tray_y_bot - py
                        if 0.0 <= dist_from_bot < s * 0.020:
                            b_ao = (1.0 - dist_from_bot / (s * 0.020)) * 0.18
                            fr *= 1.0 - b_ao
                            fg *= 1.0 - b_ao
                            fb *= 1.0 - b_ao

                        inv = 1.0 - front_cov
                        r_col = r_col * inv + fr * front_cov
                        g_col = g_col * inv + fg * front_cov
                        b_col = b_col * inv + fb * front_cov
                        a_col = front_cov + a_col * inv

            off = x * 4
            if no_tile:
                if a_col <= 1e-6:
                    continue
                inv_a = 1.0 / a_col
                row[off] = int(round(_clamp(r_col * inv_a, 0.0, 255.0)))
                row[off + 1] = int(round(_clamp(g_col * inv_a, 0.0, 255.0)))
                row[off + 2] = int(round(_clamp(b_col * inv_a, 0.0, 255.0)))
                row[off + 3] = int(round(_clamp(a_col, 0.0, 1.0) * 255.0))
            else:
                row[off] = int(round(_clamp(r_col, 0.0, 255.0)))
                row[off + 1] = int(round(_clamp(g_col, 0.0, 255.0)))
                row[off + 2] = int(round(_clamp(b_col, 0.0, 255.0)))
                row[off + 3] = int(round(tile_cov * 255.0))

        rows.append(bytes(row))
    return rows


def render_offlook_png(size: int, mac_inset: bool = False, no_tile: bool = False) -> bytes:
    """Renders the Offlook F1 layered-stack icon at `size x size` RGBA PNG."""
    return _encode_png(size, size, _render_offlook_rgba(size, mac_inset=mac_inset, no_tile=no_tile))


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
    sizes = [16, 24, 32, 48, 64, 128, 256]
    images = [(sz, _encode_ico_dib(sz, _render_offlook_rgba(sz, mac_inset=False, no_tile=True))) for sz in sizes]
    header = struct.pack("<HHH", 0, 1, len(images))
    dir_entries = bytearray()
    offset = 6 + 16 * len(images)
    for sz, dib in images:
        dim = 0 if sz >= 256 else sz
        dir_entries += struct.pack(
            "<BBBBHHII",
            dim,        # bWidth (0 means 256)
            dim,        # bHeight (0 means 256)
            0,          # bColorCount
            0,          # bReserved
            1,          # wPlanes
            32,         # wBitCount
            len(dib),   # dwBytesInRes
            offset,     # dwImageOffset
        )
        offset += len(dib)
    out_path.write_bytes(header + bytes(dir_entries) + b"".join(dib for _, dib in images))


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate Offlook app icon (.png, .icns, .ico)")
    parser.add_argument("--png", type=Path, help="Output PNG path")
    parser.add_argument("--size", type=int, default=512, help="PNG pixel size (default: 512)")
    parser.add_argument("--mac-inset", action="store_true", help="Apply macOS Dock icon grid inset for --png")
    parser.add_argument("--no-tile", action="store_true", help="Render transparent Windows silhouette without background tile for --png")
    parser.add_argument("--icns", type=Path, help="Output macOS .icns path")
    parser.add_argument("--ico", type=Path, help="Output Windows .ico path")
    args = parser.parse_args()

    if not args.png and not args.icns and not args.ico:
        parser.error("specify at least one of --png, --icns, or --ico")
    if args.png and args.size <= 0:
        parser.error("--size must be a positive integer")

    if args.png:
        args.png.parent.mkdir(parents=True, exist_ok=True)
        args.png.write_bytes(render_offlook_png(args.size, mac_inset=args.mac_inset, no_tile=args.no_tile))
    if args.icns:
        write_icns(args.icns)
    if args.ico:
        write_ico(args.ico)
    return 0


if __name__ == "__main__":
    sys.exit(main())

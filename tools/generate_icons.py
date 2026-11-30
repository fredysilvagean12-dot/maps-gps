#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
generate_icons.py — Genera los iconos de la app SIN dependencias externas.

Produce PNGs (RGBA) con escritor PNG puro-Python (zlib+struct):

  ÍCONO CUADRADO:
    - fondo BLANCO (#FFFFFF)
    - pin de ubicación estilo Google Maps en CELESTE (#00B4D8)
    - punto blanco interior en la cabeza del pin

  Salidas en icons/:
    icon-512.png, icon-192.png, icon-180.png (apple-touch-icon),
    favicon-32.png, favicon-16.png
"""
from __future__ import annotations

import os
import struct
import zlib

BLANCO = (255, 255, 255, 255)
CELESTE = (0x00, 0xB4, 0xD8, 255)   # #00B4D8

AQUI = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.normpath(os.path.join(AQUI, "..", "icons"))


def escribir_png(path: str, ancho: int, alto: int, pixeles: bytearray) -> None:
    """Escribe un PNG RGBA8 válido sin librerías externas."""
    def chunk(tipo: bytes, datos: bytes) -> bytes:
        c = struct.pack(">I", len(datos)) + tipo + datos
        c += struct.pack(">I", zlib.crc32(tipo + datos) & 0xFFFFFFFF)
        return c

    firma = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", ancho, alto, 8, 6, 0, 0, 0)  # 8-bit, color type 6 (RGBA)
    stride = ancho * 4
    crudo = bytearray()
    for y in range(alto):
        crudo.append(0)  # filtro None por scanline
        crudo += pixeles[y * stride:(y + 1) * stride]
    idat = zlib.compress(bytes(crudo), 9)
    png = firma + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def _en_pin(x: float, y: float, cx: float, cy: float, r: float,
            tip_y: float, cola_half: float) -> bool:
    """¿Está (x,y) dentro del pin (cabeza circular + cola triangular)?"""
    if (x - cx) ** 2 + (y - cy) ** 2 <= r * r:
        return True
    y0 = cy + r * 0.30
    if y0 <= y <= tip_y:
        f = (y - y0) / (tip_y - y0) if tip_y > y0 else 1.0
        half = cola_half * (1.0 - f)
        if abs(x - cx) <= half:
            return True
    return False


def render_icono(size: int, ss: int = 4) -> bytearray:
    """Renderiza icono cuadrado blanco con pin celeste, con supersampling AA."""
    W = size * ss
    px = bytearray(BLANCO * (W * W))

    cx = W / 2.0
    cy = W * 0.40
    r = W * 0.30
    tip_y = W * 0.88
    cola_half = r * 0.55
    r_in = r * 0.42

    def set_px(x: int, y: int, color) -> None:
        i = (y * W + x) * 4
        px[i:i + 4] = bytes(color)

    # pin celeste
    for y in range(W):
        for x in range(W):
            if _en_pin(x + 0.5, y + 0.5, cx, cy, r, tip_y, cola_half):
                set_px(x, y, CELESTE)
    # punto blanco interior
    for y in range(W):
        for x in range(W):
            if (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r_in * r_in:
                set_px(x, y, BLANCO)

    # downsample ss×ss (box) -> antialias
    out = bytearray(size * size * 4)
    for oy in range(size):
        for ox in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    i = ((oy * ss + sy) * W + (ox * ss + sx)) * 4
                    for c in range(4):
                        acc[c] += px[i + c]
            base = (oy * size + ox) * 4
            for c in range(4):
                out[base + c] = acc[c] // (ss * ss)
    return out


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    objetivos = {
        "icon-512.png": 512,
        "icon-192.png": 192,
        "icon-180.png": 180,   # apple-touch-icon
        "favicon-32.png": 32,
        "favicon-16.png": 16,
    }
    for nombre, tam in objetivos.items():
        datos = render_icono(tam, ss=4 if tam >= 32 else 8)
        escribir_png(os.path.join(OUT_DIR, nombre), tam, tam, datos)
        print("generado", nombre, tam, "x", tam)

    # copia apple-touch-icon con nombre estándar
    apple = os.path.join(OUT_DIR, "apple-touch-icon.png")
    escribir_png(apple, 180, 180, render_icono(180, ss=4))
    print("generado apple-touch-icon.png 180 x 180")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Draws the extension icon (media/icon.png, 128 x 128, as the VS Code Marketplace asks): an antenna on a workbench sending out
radio waves, in the nightfire palette. Drawn at 8x and downsampled so the edges are smooth. Needs Pillow.

    python3 tools/make_icon.py [size]      # default 128
"""
import math
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

S = 1024  # drawing canvas
OUT = Path(__file__).resolve().parent.parent / "media" / "icon.png"

NAVY_TOP, NAVY_BOTTOM = (0x14, 0x0B, 0x80), (0x05, 0x03, 0x1F)
WAVES = [(0xF0, 0xC0, 0x20), (0xE0, 0x90, 0x1C), (0xD1, 0x29, 0x15)]  # inner to outer: gold, orange, crimson
WOOD, WOOD_DARK, WOOD_EDGE = (0xC8, 0x7A, 0x3C), (0x8A, 0x4B, 0x22), (0xE6, 0xA2, 0x5E)
STEEL, STEEL_DARK = (0xD8, 0xDC, 0xE8), (0x8C, 0x92, 0xA8)
TRACE = (0x4D, 0xD8, 0xFF)


def lerp(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def main():
    size = int(sys.argv[1]) if len(sys.argv) > 1 else 128
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # background: rounded square, vertical navy gradient
    grad = Image.new("RGBA", (S, S))
    gd = ImageDraw.Draw(grad)
    for y in range(S):
        gd.line([(0, y), (S, y)], fill=lerp(NAVY_TOP, NAVY_BOTTOM, y / S) + (255,))
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=200, fill=255)
    img.paste(grad, (0, 0), mask)
    d = ImageDraw.Draw(img)

    # faint spectrum trace across the background, like the viewer's live line
    pts = []
    for i in range(0, S + 1, 8):
        x = i / S
        bump = 150 * math.exp(-((x - 0.5) / 0.06) ** 2) + 45 * math.exp(-((x - 0.2) / 0.03) ** 2) + 60 * math.exp(-((x - 0.8) / 0.035) ** 2)
        pts.append((i, 610 - bump + 10 * math.sin(i * 0.21) * math.cos(i * 0.057)))
    trace = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(trace).line(pts, fill=TRACE + (110,), width=10, joint="curve")
    img.alpha_composite(trace.filter(ImageFilter.GaussianBlur(1.5)))
    d = ImageDraw.Draw(img)

    # radio waves: arcs either side of the antenna tip, with a soft glow
    tip = (512, 300)
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    waves = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    for layer, width in ((glow, 64), (waves, 34)):
        ld = ImageDraw.Draw(layer)
        for k, colour in enumerate(WAVES):
            r = 110 + 95 * k
            box = [tip[0] - r, tip[1] - r, tip[0] + r, tip[1] + r]
            alpha = 120 if layer is glow else 255
            ld.arc(box, start=-42, end=42, fill=colour + (alpha,), width=width)
            ld.arc(box, start=138, end=222, fill=colour + (alpha,), width=width)
    img.alpha_composite(glow.filter(ImageFilter.GaussianBlur(22)))
    img.alpha_composite(waves)
    d = ImageDraw.Draw(img)

    # workbench: legs, stretcher, top
    for x0 in (210, 754):
        d.rounded_rectangle([x0, 690, x0 + 60, 900], radius=14, fill=WOOD_DARK)
    d.rounded_rectangle([240, 810, 784, 846], radius=12, fill=WOOD_DARK)
    d.rounded_rectangle([150, 620, 874, 706], radius=22, fill=WOOD)
    d.rounded_rectangle([150, 620, 874, 642], radius=12, fill=WOOD_EDGE)

    # antenna: base on the bench, mast, tip
    d.rounded_rectangle([440, 560, 584, 622], radius=18, fill=STEEL_DARK)
    d.rounded_rectangle([462, 540, 562, 580], radius=14, fill=STEEL)
    d.polygon([(497, 548), (527, 548), (520, 320), (504, 320)], fill=STEEL)
    d.ellipse([tip[0] - 34, tip[1] - 34, tip[0] + 34, tip[1] + 34], fill=WAVES[0])
    d.ellipse([tip[0] - 14, tip[1] - 22, tip[0] + 6, tip[1] - 2], fill=(255, 0xF2, 0x7A))

    # a wrench lying on the bench
    wrench = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    wd = ImageDraw.Draw(wrench)
    wd.rounded_rectangle([640, 586, 830, 606], radius=10, fill=STEEL)
    wd.ellipse([800, 566, 860, 626], fill=STEEL)
    wd.ellipse([826, 581, 866, 611], fill=(0, 0, 0, 0))
    wd.ellipse([610, 576, 660, 616], fill=STEEL)
    img.alpha_composite(wrench)

    OUT.parent.mkdir(exist_ok=True)
    img.resize((size, size), Image.LANCZOS).save(OUT)
    print(f"{OUT} ({size} x {size})")


if __name__ == "__main__":
    main()

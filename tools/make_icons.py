#!/usr/bin/env python3
"""
Make every size of the app icon from the three pictures in tools/icon/. Needs Pillow (pip install pillow).

  python tools/make_icons.py

The pictures (a green felt Bible with a lamb asleep on it, made with the Ming-Image model on 23 December 2026):
  comfy.png        the icon, 2048 px, square. Phones round the corners themselves.
  comfy-wide.png   the same with more cover around it, so Android phones that cut icons to a circle keep the flowers.
  comfy-small.png  only the cross and the lamb, larger: the name can't be read at the size of a browser tab.

What it makes in bible-reader/static/icons/:
  comfy-180.png            iPhone home screen (square)
  comfy-192/512.png        web manifest and lock screen (round corners)
  comfy-maskable-512.png   Android home screen
  comfy-link.jpg           the picture beside a shared link
  comfy-small-96.png       sharp browser tabs, and the mark on shared verse pictures
  favicon.ico              browser tab, 16, 32 and 48 px, served at /favicon.ico
and tools/icon/app-store-1024.png, the size the App Store asks for.

The browser keeps icons for a long time: after a change, raise the ?v= behind them in static/index.html,
static/manifest.webmanifest and static/app.js.
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent
ICONS = HERE.parent / "bible-reader" / "static" / "icons"
FULL, WIDE, SMALL = (Image.open(HERE / "icon" / f"{name}.png").convert("RGB") for name in ("comfy", "comfy-wide", "comfy-small"))
CORNER = 0.2266     # of the width


def square(picture, size):
    small = picture.resize((size, size), Image.LANCZOS)
    return small.filter(ImageFilter.UnsharpMask(0.6, 60, 0)) if size <= 48 else small


def rounded(picture, size):
    mask = Image.new("L", (size * 8, size * 8))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size * 8 - 1, size * 8 - 1), size * 8 * CORNER, fill=255)
    out = square(picture, size)
    out.putalpha(mask.resize((size, size), Image.LANCZOS))
    return out


def save(picture, path, **options):
    picture.save(path, optimize=True, **options)
    print("made", path.name, f"{path.stat().st_size / 1024:.0f} KB")


save(square(FULL, 180), ICONS / "comfy-180.png")
save(rounded(FULL, 192), ICONS / "comfy-192.png")
save(rounded(FULL, 512), ICONS / "comfy-512.png")
save(square(WIDE, 512), ICONS / "comfy-maskable-512.png")
save(square(FULL, 800), ICONS / "comfy-link.jpg", quality=86, progressive=True)
save(rounded(SMALL, 96), ICONS / "comfy-small-96.png")
save(square(FULL, 1024), HERE / "icon" / "app-store-1024.png")

tabs = [rounded(SMALL, size) for size in (48, 32, 16)]
tabs[0].save(ICONS / "favicon.ico", sizes=[(t.width, t.height) for t in tabs], append_images=tabs[1:])
print("made favicon.ico", f"{(ICONS / 'favicon.ico').stat().st_size / 1024:.0f} KB")

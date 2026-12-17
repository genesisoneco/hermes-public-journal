"""Turn a generated image into the two files the site uses.

  page image : 1600 px wide JPEG (what the post and the email show)
  og image   : 1200x630 JPEG, centre-cropped (what link previews show)
"""
from __future__ import annotations

from pathlib import Path

PAGE_WIDTH = 1600
OG_SIZE = (1200, 630)
MAX_BYTES = 450_000


def _save_jpeg(img, dest: Path, quality: int) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    q = quality
    while True:
        img.save(dest, "JPEG", quality=q, optimize=True, progressive=True)
        if dest.stat().st_size <= MAX_BYTES or q <= 55:
            return
        q -= 7


def process(src: Path, page_dest: Path, og_dest: Path) -> dict:
    from PIL import Image, ImageOps  # imported here so tests without Pillow still load the module

    with Image.open(src) as raw:
        img = ImageOps.exif_transpose(raw).convert("RGB")
    w, h = img.size
    if w < 600 or h < 315:
        raise ValueError(f"image too small: {w}x{h}")

    page = img
    if w > PAGE_WIDTH:
        page = img.resize((PAGE_WIDTH, round(h * PAGE_WIDTH / w)), Image.LANCZOS)
    _save_jpeg(page, page_dest, 84)

    og = ImageOps.fit(img, OG_SIZE, Image.LANCZOS, centering=(0.5, 0.45))
    _save_jpeg(og, og_dest, 82)
    return {"width": page.size[0], "height": page.size[1],
            "page_bytes": page_dest.stat().st_size, "og_bytes": og_dest.stat().st_size}

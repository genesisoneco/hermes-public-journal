"""Turn a generated image into the files the site uses, and sign it.

  page image : 1600 px wide JPEG (what the post and the email show), signed
  og image   : 1200x630 JPEG, centre-cropped (what link previews show), signed
  clean copy : the page image without the signature (kept privately, so a
               later redesign of the signature can re-stamp from it)

The signature ("Trinity" over "doaia.com", bottom-right) is drawn here by
code, never by the image model: models garble lettering. Each output is
signed after its own crop, because the og crop trims the bottom edge. Every
signed file carries the JPEG comment STAMP_MARK, so nothing is signed twice.
"""
from __future__ import annotations

from pathlib import Path

PAGE_WIDTH = 1600
OG_SIZE = (1200, 630)
MAX_BYTES = 450_000
STAMP_MARK = "doaia-stamp:v2"  # v1 had a leading em dash; v2 is the plain name (2026-12-21)
STAMP_PREFIX = "doaia-stamp:"
SIGNATURE = "Trinity"
SITE = "doaia.com"
PAGE_SCALE = 1.0
OG_SCALE = 1.3  # link previews are shown small; keep the mark readable there

FONT_DIR = Path(__file__).resolve().parents[1] / "assets" / "fonts"
ITALIC_FONTS = [FONT_DIR / "Lora-Italic-Variable.ttf",
                Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf"),
                Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf")]
REGULAR_FONTS = [FONT_DIR / "Lora-Variable.ttf",
                 Path("/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf")]


def _font(candidates: list[Path], size: int, weight: int | None = None):
    from PIL import ImageFont
    for p in candidates:
        if not p.exists():
            continue
        f = ImageFont.truetype(str(p), size)
        if weight:
            try:
                f.set_variation_by_axes([weight])
            except Exception:  # noqa: BLE001 — static fonts have no axes
                pass
        return f
    return ImageFont.load_default(size=size)


def _save_jpeg(img, dest: Path, quality: int, *, mark: bool = False) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    extra = {"comment": STAMP_MARK.encode("ascii")} if mark else {}
    q = quality
    while True:
        img.save(dest, "JPEG", quality=q, optimize=True, progressive=True, **extra)
        if dest.stat().st_size <= MAX_BYTES or q <= 55:
            return
        q -= 7


def is_stamped(path: Path) -> bool:
    from PIL import Image
    with Image.open(path) as im:
        c = im.info.get("comment") or b""
    if isinstance(c, str):
        c = c.encode("latin-1", "replace")
    return STAMP_PREFIX.encode("ascii") in c


def stamp(img, *, scale: float = PAGE_SCALE):
    """Return a signed copy of img (RGB): bottom-right, ink chosen from the corner's brightness."""
    from PIL import Image, ImageDraw, ImageFilter, ImageStat

    base = img.convert("RGB")
    w, h = base.size
    name_px = max(12, round(h * 0.034 * scale))
    url_px = max(9, round(name_px * 0.56))
    margin = max(8, round(min(w, h) * 0.035))
    gap = round(name_px * 0.18)
    f_name = _font(ITALIC_FONTS, name_px, weight=500)
    f_url = _font(REGULAR_FONTS, url_px, weight=500)

    probe = ImageDraw.Draw(base)
    nb = probe.textbbox((0, 0), SIGNATURE, font=f_name)
    ub = probe.textbbox((0, 0), SITE, font=f_url)
    nw, nh = nb[2] - nb[0], nb[3] - nb[1]
    uw, uh = ub[2] - ub[0], ub[3] - ub[1]
    right, bottom = w - margin, h - margin
    url_xy = (right - uw - ub[0], bottom - uh - ub[1])
    name_xy = (right - nw - nb[0], bottom - uh - gap - nh - nb[1])

    pad = round(name_px * 0.6)
    region = (max(0, right - max(nw, uw) - pad), max(0, bottom - uh - gap - nh - pad),
              min(w, right + pad), min(h, bottom + pad))
    stat = ImageStat.Stat(base.crop(region).convert("L"))
    # Median, not mean: the background colour decides the ink, not a few dark marks crossing it.
    lum, busy = stat.median[0], stat.stddev[0]
    if lum >= 150:
        ink, ink_a, halo, halo_a = (26, 22, 28), 215, (255, 250, 240), 150 if busy > 28 else 70
    else:
        ink, ink_a, halo, halo_a = (252, 250, 245), 230, (8, 8, 12), 140 if busy > 28 else 95

    def layer(fill, alpha):
        lay = Image.new("L", (w, h), 0)
        d = ImageDraw.Draw(lay)
        d.text(name_xy, SIGNATURE, font=f_name, fill=alpha)
        d.text(url_xy, SITE, font=f_url, fill=alpha)
        return lay

    out = base.copy()
    glow = layer(None, halo_a).filter(ImageFilter.GaussianBlur(max(1.0, name_px * 0.08)))
    out.paste(Image.new("RGB", (w, h), halo), (0, 0), glow)
    out.paste(Image.new("RGB", (w, h), ink), (0, 0), layer(None, ink_a))
    return out


def process(src: Path, page_dest: Path, og_dest: Path, clean_dest: Path | None = None,
            sign: bool = True) -> dict:
    from PIL import Image, ImageOps  # imported here so tests without Pillow still load the module

    with Image.open(src) as raw:
        img = ImageOps.exif_transpose(raw).convert("RGB")
    w, h = img.size
    if w < 600 or h < 315:
        raise ValueError(f"image too small: {w}x{h}")

    page = img
    if w > PAGE_WIDTH:
        page = img.resize((PAGE_WIDTH, round(h * PAGE_WIDTH / w)), Image.LANCZOS)
    og = ImageOps.fit(img, OG_SIZE, Image.LANCZOS, centering=(0.5, 0.45))
    if clean_dest:
        _save_jpeg(page, clean_dest, 88)

    signed, stamp_error = False, ""
    if sign:
        try:
            page, og = stamp(page, scale=PAGE_SCALE), stamp(og, scale=OG_SCALE)
            signed = True
        except Exception as e:  # noqa: BLE001 — an unsigned cover is better than no entry
            stamp_error = f"{type(e).__name__}: {e}"
    _save_jpeg(page, page_dest, 84, mark=signed)
    _save_jpeg(og, og_dest, 82, mark=signed)
    return {"width": page.size[0], "height": page.size[1], "signed": signed, "stamp_error": stamp_error,
            "page_bytes": page_dest.stat().st_size, "og_bytes": og_dest.stat().st_size}


def stamp_file(path: Path) -> bool:
    """Sign an existing JPEG in place. Returns False (and changes nothing) if it is already signed."""
    from PIL import Image
    if is_stamped(path):
        return False
    with Image.open(path) as im:
        img = im.convert("RGB")
    scale = OG_SCALE if img.size == OG_SIZE else PAGE_SCALE
    _save_jpeg(stamp(img, scale=scale), path, 86, mark=True)
    return True


def thumbnail(src: Path, dest: Path, width: int = 360) -> Path:
    """A small JPEG, the size a post card shows, so a reviewer can judge legibility."""
    from PIL import Image
    with Image.open(src) as im:
        img = im.convert("RGB")
    img = img.resize((width, max(1, round(img.height * width / img.width))), Image.LANCZOS)
    _save_jpeg(img, dest, 85)
    return dest


def contact_sheet(paths: list[Path], dest: Path, *, labels: list[str] | None = None,
                  cols: int = 3, tile_w: int = 480) -> Path | None:
    """Covers side by side (16:9 tiles, oldest first) so sameness is visible at a glance."""
    from PIL import Image, ImageDraw, ImageOps
    paths = [p for p in paths if p.exists()]
    if not paths:
        return None
    tile_h = round(tile_w * 9 / 16)
    gap, label_h = 12, 26 if labels else 0
    rows = (len(paths) + cols - 1) // cols
    ncols = min(cols, len(paths))
    sheet = Image.new("RGB", (ncols * tile_w + (ncols + 1) * gap,
                              rows * (tile_h + label_h) + (rows + 1) * gap), (18, 19, 24))
    draw = ImageDraw.Draw(sheet)
    font = _font(REGULAR_FONTS, 16)
    for i, p in enumerate(paths):
        with Image.open(p) as im:
            tile = ImageOps.fit(im.convert("RGB"), (tile_w, tile_h), Image.LANCZOS)
        x = gap + (i % cols) * (tile_w + gap)
        y = gap + (i // cols) * (tile_h + label_h + gap)
        sheet.paste(tile, (x, y))
        if labels and i < len(labels):
            draw.text((x, y + tile_h + 4), labels[i][:60], font=font, fill=(200, 204, 214))
    _save_jpeg(sheet, dest, 85)
    return dest

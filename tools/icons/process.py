#!/usr/bin/env python3
"""Turn raw Codex icon images into the habitat's icons (run on the PC).

  python process.py sheet raw/sheet-....png          slice a 5x2 sheet into all ten icons
  python process.py sheet raw/sheet.png --only ball  take only some icons from a sheet
  python process.py icon ball raw/ball-....png       one icon from a single-icon image
  python process.py preview                          contact sheets in out/ (dark + light)

Uses tools/sprites/.venv (Pillow, numpy, OpenCV). Alpha comes from the image
when it has real transparency; otherwise the flat background (sampled from the
border, normally the #0000FF fallback from prompts.json) is keyed out, only
where it is connected to the border, and its colour is removed from the edges.
Output: assets/habitat/icons/<name>.webp, square, sized per prompts.json.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
DEST = REPO / "assets" / "habitat" / "icons"
OUT = HERE / "out"
CFG = json.loads((HERE / "prompts.json").read_text(encoding="utf-8"))
MARGIN = 0.06
OVERRIDES = HERE / "overrides.json"  # optional {"name": [x0, y0, x1, y1]} crop boxes in sheet pixels


def alpha_of(img: Image.Image) -> np.ndarray:
    """RGBA float array (0..1) with background removed."""
    rgba = np.asarray(img.convert("RGBA")).astype(np.float32) / 255
    a = rgba[..., 3]
    if (a < 0.98).mean() > 0.05:  # real transparency
        return rgba
    rgb = rgba[..., :3] * 255
    h, w = a.shape
    b = 6
    border = np.concatenate([rgb[:b].reshape(-1, 3), rgb[-b:].reshape(-1, 3),
                             rgb[:, :b].reshape(-1, 3), rgb[:, -b:].reshape(-1, 3)])
    # Up to two dominant border colours (a flat key, or a fake checkerboard).
    q = (border // 24).astype(int)
    keys, counts = np.unique(q, axis=0, return_counts=True)
    order = np.argsort(-counts)
    bgs = []
    for k in order[:2]:
        if counts[k] / len(q) >= 0.15:
            bgs.append(border[(q == keys[k]).all(1)].mean(0))
    d = np.min([np.linalg.norm(rgb - c, axis=2) for c in bgs], axis=0)
    hard = (d < 48).astype(np.uint8)
    n, lab = cv2.connectedComponents(hard, connectivity=4)
    edge = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
    bgconn = np.isin(lab, list(edge)) & (hard > 0)
    near = cv2.dilate(bgconn.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
    alpha = np.clip((d - 48) / 72, 0, 1)
    alpha[~near] = 1
    alpha[bgconn] = 0
    # Remove the key colour from semi-transparent edge pixels.
    B = bgs[0]
    safe = np.maximum(alpha, 1e-3)[..., None]
    col = np.clip((rgb - (1 - alpha[..., None]) * B) / safe, 0, 255) / 255
    return np.dstack([col, alpha]).astype(np.float32)


def square(rgba: np.ndarray, size: int) -> Image.Image:
    a = rgba[..., 3]
    ys, xs = np.where(a > 0.03)
    if not len(xs):
        raise ValueError("empty icon")
    crop = rgba[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    ch, cw = crop.shape[:2]
    side = int(round(max(ch, cw) / (1 - 2 * MARGIN)))
    canvas = np.zeros((side, side, 4), np.float32)
    oy, ox = (side - ch) // 2, (side - cw) // 2
    canvas[oy:oy + ch, ox:ox + cw] = crop
    im = Image.fromarray((canvas * 255 + 0.5).astype(np.uint8), "RGBA")
    return im.convert("RGBa").resize((size, size), Image.LANCZOS).convert("RGBA")


def save(name: str, im: Image.Image) -> None:
    DEST.mkdir(parents=True, exist_ok=True)
    p = DEST / f"{name}.webp"
    im.save(p, "WEBP", quality=92, method=6, alpha_quality=100)
    print(f"{name}: {im.size[0]}px, {p.stat().st_size / 1024:.1f} KB -> {p.relative_to(REPO)}")


def slice_sheet(path: Path, only: list[str] | None) -> None:
    rgba = alpha_of(Image.open(path))
    h, w = rgba.shape[:2]
    cols, rows, order = CFG["cols"], CFG["rows"], CFG["order"]
    over = json.loads(OVERRIDES.read_text()) if OVERRIDES.exists() else {}
    solid = (rgba[..., 3] > 0.5).astype(np.uint8)
    n, lab, stats, cent = cv2.connectedComponentsWithStats(solid, connectivity=8)
    cell_of = {}
    for k in range(1, n):
        if stats[k, cv2.CC_STAT_AREA] < 30:
            continue
        cx, cy = cent[k]
        cell_of[k] = min(rows - 1, int(cy / h * rows)) * cols + min(cols - 1, int(cx / w * cols))
    for idx, name in enumerate(order):
        if only and name not in only:
            continue
        if name in over:
            x0, y0, x1, y1 = over[name]
            part = rgba[y0:y1, x0:x1]
        else:
            ids = [k for k, c in cell_of.items() if c == idx]
            if not ids:
                print(f"{name}: nothing found in its cell", file=sys.stderr)
                continue
            m = np.isin(lab, ids).astype(np.uint8)
            m = cv2.dilate(m, np.ones((9, 9), np.uint8)) > 0  # keep the soft edge around each piece
            part = rgba.copy()
            part[..., 3] = np.where(m, part[..., 3], 0)
        save(name, square(part, CFG["icons"][name]["size"]))


def preview() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    names = [n for n in CFG["order"] if (DEST / f"{n}.webp").exists()]
    sizes = [22, 32, 48, 96]
    for theme, bg, chip in (("dark", (8, 9, 13), (17, 19, 28)), ("light", (250, 251, 255), (255, 255, 255))):
        cell = 120
        sheet = Image.new("RGBA", (cell * len(names) + 20, sum(s + 24 for s in sizes) + 20), bg + (255,))
        for i, n in enumerate(names):
            icon = Image.open(DEST / f"{n}.webp").convert("RGBA")
            y = 10
            for s in sizes:
                x = 10 + i * cell + (cell - s) // 2
                Image.Image.paste(sheet, Image.new("RGBA", (s + 12, s + 12), chip + (255,)), (x - 6, y - 6))
                sheet.alpha_composite(icon.convert("RGBa").resize((s, s), Image.LANCZOS).convert("RGBA"), (x, y))
                y += s + 24
        sheet = sheet.resize((sheet.width * 2, sheet.height * 2), Image.NEAREST)
        p = OUT / f"preview-{theme}.png"
        sheet.convert("RGB").save(p)
        print(f"wrote {p}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["sheet", "icon", "preview"])
    ap.add_argument("args", nargs="*")
    ap.add_argument("--only", default="")
    a = ap.parse_args()
    if a.what == "sheet":
        slice_sheet(Path(a.args[0]), [s for s in a.only.split(",") if s] or None)
    elif a.what == "icon":
        name, path = a.args
        save(name, square(alpha_of(Image.open(path)), CFG["icons"][name]["size"]))
    preview()  # after any change, so the contact sheets always match the icons
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Draw the habitat toolbar icons with Codex image generation (run on the mini).

  python3 tools/icons/generate.py sheet [--n 2]
      Draw the whole set as one 5x2 sheet, N times (one Codex call each).
  python3 tools/icons/generate.py icon wave poke --sheet ~/.trinity/icons/raw/sheet-....png
      Re-draw single icons, with a chosen sheet attached as the style to match.

Every call goes through tools/trinity/lib/codex_runner.run(), so it holds the
shared Codex lock (never overlaps the diary jobs) and runs read-only with only
image generation and image viewing allowed. Raw images are copied to
~/.trinity/icons/raw/; process.py (on the PC) turns them into the site's icons.
The reference picture is cropped from the habitat's own UI atlas so the icons
match Trinity's art.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = Path.home() / ".trinity" / "icons" / "raw"

# Frames from assets/habitat/atlas/atlas.json (@1x coords on the "ui" page).
REF_FRAMES = ["portraits_0", "portraits_1", "obj_carrot_0", "obj_box_0", "obj_battery_0", "ui_heart_0", "ui_star_0"]


def build_ref(repo: Path, dest: Path) -> Path:
    from PIL import Image
    atlas = json.loads((repo / "assets/habitat/atlas/atlas.json").read_text())
    page = Image.open(repo / "assets/habitat/atlas/ui@2x.png").convert("RGBA")
    crops = []
    for k in REF_FRAMES:
        f = atlas["frames"][k]
        crops.append(page.crop((f["x"] * 2, f["y"] * 2, (f["x"] + f["w"]) * 2, (f["y"] + f["h"]) * 2)))
    h = max(c.height for c in crops)
    sheet = Image.new("RGBA", (sum(c.width for c in crops) + 24 * (len(crops) + 1), h + 48), (40, 26, 70, 255))
    x = 24
    for c in crops:
        sheet.alpha_composite(c, (x, 24 + (h - c.height) // 2))
        x += c.width + 24
    dest.parent.mkdir(parents=True, exist_ok=True)
    sheet.convert("RGB").save(dest)
    return dest


def bg_rule(cfg: dict) -> str:
    return (f"Background: fully transparent. If a transparent background is not possible, use a perfectly flat, "
            f"solid pure blue {cfg['key']} background everywhere instead (no gradient, no vignette, no texture, "
            f"no floor, no shadows on it), and never use that blue inside any icon.")


def sheet_prompt(cfg: dict) -> str:
    order, cols = cfg["order"], cfg["cols"]
    rows = [order[r * cols:(r + 1) * cols] for r in range(cfg["rows"])]
    lines = []
    for r, names in enumerate(rows):
        for c, n in enumerate(names):
            lines.append(f"  row {r + 1}, column {c + 1}: {cfg['icons'][n]['subject']}")
    return "\n".join([
        "You are making UI icons for a cosy website where visitors play with Trinity, a small pink 3D bunny robot.",
        "First open style.png in the working directory with your image viewer: it shows Trinity and some of her",
        "existing props. Match that art style exactly.",
        "",
        "Then generate ONE image, landscape 1536x1024: an icon set laid out as a strict grid of "
        f"{cols} columns by {cfg['rows']} rows. Each icon sits centred in its own cell, fills about 70% of the cell, "
        "and has generous empty space around it. Icons never touch, overlap or cross into another cell.",
        "",
        "Style: " + cfg["style"],
        bg_rule(cfg),
        "",
        "Cells:",
        *lines,
        "",
        "Generate exactly one image. Then reply with one short sentence saying what you drew. Do not do anything else.",
    ])


def icon_prompt(cfg: dict, name: str) -> str:
    return "\n".join([
        "You are making one UI icon for a cosy website where visitors play with Trinity, a small pink 3D bunny robot.",
        "First open style.png (Trinity's art) and sheet.png (the icon set this icon belongs to) in the working",
        "directory with your image viewer. Match the icons in sheet.png exactly in style, lighting, colour and detail.",
        "",
        f"Then generate ONE square image, 1024x1024, of a single centred icon filling about 75% of the canvas: "
        f"{cfg['icons'][name]['subject']}.",
        "",
        "Style: " + cfg["style"],
        bg_rule(cfg),
        "",
        "Generate exactly one image. Then reply with one short sentence saying what you drew. Do not do anything else.",
    ])


def run_one(codex_runner, prompt: str, ref_dir: Path, tag: str) -> list[Path]:
    t0 = time.time()
    res = codex_runner.run(prompt, image_gen=True, view_image=True, attach_dir=ref_dir, reasoning="medium", timeout=900)
    print(f"[{tag}] ok={res.ok} kind={res.error_kind or '-'} {time.time() - t0:.0f}s tools={res.tools_used} "
          f"images={len(res.images)} :: {(res.text or res.error).strip()[:300]}", flush=True)
    saved = []
    OUT.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    for k, p in enumerate(res.images):
        dest = OUT / f"{tag}-{stamp}-{k}{p.suffix.lower()}"
        shutil.copy2(p, dest)
        saved.append(dest)
        print(f"  saved {dest}", flush=True)
    return saved


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["sheet", "icon"])
    ap.add_argument("names", nargs="*")
    ap.add_argument("--n", type=int, default=1)
    ap.add_argument("--sheet", type=Path, help="chosen sheet to match (icon mode)")
    ap.add_argument("--repo", type=Path, default=HERE.parents[1])
    a = ap.parse_args()

    repo = a.repo.expanduser().resolve()
    sys.path.insert(0, str(repo / "tools" / "trinity"))
    from lib import codex_runner, common  # noqa: E402
    common.setup_logging("icons")
    cfg = json.loads((HERE / "prompts.json").read_text())

    ref_dir = Path(tempfile.mkdtemp(prefix="trinity-icons-"))
    try:
        build_ref(repo, ref_dir / "style.png")
        if a.what == "sheet":
            for k in range(a.n):
                run_one(codex_runner, sheet_prompt(cfg), ref_dir, "sheet")
        else:
            if not a.sheet or not a.names:
                ap.error("icon mode needs names and --sheet")
            shutil.copy2(a.sheet.expanduser(), ref_dir / "sheet.png")
            for n in a.names:
                if n not in cfg["icons"]:
                    ap.error(f"unknown icon {n}")
                run_one(codex_runner, icon_prompt(cfg, n), ref_dir, n)
    finally:
        shutil.rmtree(ref_dir, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())

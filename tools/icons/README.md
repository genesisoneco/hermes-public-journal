# Habitat toolbar icons

The ten icons under Trinity's room (Wave, Poke, Pet, Tickle, Push; the carrot, battery, ball and box in the tray; the
Donate heart) are drawn by Codex image generation in the style of Trinity's own art. They are served from
`assets/habitat/icons/<name>.webp`.

- **Toolbar:** `_includes/habitat.html` references them, with the usual `?v=` stamp.
- **Room:** the item art is also drawn when a visitor drops an item (`ITEM_ART` in `assets/js/habitat/render/scene.js`).
  If you redraw an item, re-measure its base: `foot` is where the object's lowest pixel sits, as a fraction of the square.

| File | What it is |
|---|---|
| `prompts.json` | The icon list, the sheet grid (5×2), the shared style text, one subject line per icon and each output size (96 px for gestures and Donate, 128 px for items). |
| `generate.py` | Runs **on the mini**. Every call goes through `tools/trinity/lib/codex_runner.run()` with only image generation and image viewing allowed, under the shared Codex lock. It attaches a style reference cropped from `assets/habitat/atlas/ui@2x.png` and copies the results to `~/.trinity/icons/raw/`. |
| `process.py` | Runs **on the PC** with `tools/sprites/.venv`. It takes alpha from the image (or keys out a flat background), slices the sheet by cell, trims, pads, resizes and writes the WebP files, plus `out/preview-{dark,light}.png` contact sheets at 22/32/48/96 px. |

`out/` (previews) is gitignored; raw images stay on the mini.

## Redrawing

Avoid the diary's window (18:00–20:00 KST), so the icons don't use the quota the daily entry needs. The lock keeps the
two from overlapping either way.

```sh
# on the mini (ssh yoonhub, WSL), from the repo checkout:
python3 tools/icons/generate.py sheet --n 2                      # two full sheets, one Codex call each
python3 tools/icons/generate.py icon ball box --sheet ~/.trinity/icons/raw/sheet-<stamp>-0.png   # re-roll some icons

# on the PC, after copying the chosen sheet over (base64 through ssh is safest):
cd tools/icons
../sprites/.venv/Scripts/python process.py sheet path/to/sheet.png              # all ten
../sprites/.venv/Scripts/python process.py sheet path/to/sheet.png --only ball  # just some
../sprites/.venv/Scripts/python process.py icon ball path/to/ball.png           # a single-icon image
```

Check both previews before committing: every icon must read at 22 px on the dark and the light panel. If a sheet
comes back with a semi-transparent haze instead of clean alpha (alpha mostly between 0.1 and 0.4), draw another one
rather than keying it. The current set is sheet `20261217-194651`, round 1.

If a cell holds a stray piece from its neighbour, put a manual crop box in `overrides.json`:
`{"push": [1220, 160, 1520, 460]}` (sheet pixels).

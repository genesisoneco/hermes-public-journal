"""Cover images: the signature stamp, cover candidates and the cover history.

    python3 -m unittest discover -s tools/trinity/tests -v
"""
from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve()
TRINITY = HERE.parents[1]
sys.path.insert(0, str(TRINITY))  # tools/trinity -> `lib`

from lib import context, images, schemas  # noqa: E402

try:
    from PIL import Image, ImageChops
except ImportError:  # pragma: no cover
    Image = None

spec = importlib.util.spec_from_file_location("trinity_daily", TRINITY / "daily.py")
daily = importlib.util.module_from_spec(spec)
spec.loader.exec_module(daily)


def solid(size, rgb):
    return Image.new("RGB", size, rgb)


@unittest.skipIf(Image is None, "Pillow not installed")
class Stamp(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def changed_box(self, a, b):
        return ImageChops.difference(a, b).getbbox()

    def test_only_bottom_right_changes(self):
        base = solid((1600, 900), (120, 140, 160))
        box = self.changed_box(base, images.stamp(base))
        self.assertIsNotNone(box)
        left, top, right, bottom = box
        self.assertGreater(left, 1600 * 0.7)
        self.assertGreater(top, 900 * 0.8)
        self.assertLessEqual(right, 1600)
        self.assertLessEqual(bottom, 900)

    def ink(self, rgb):
        out = images.stamp(solid((1600, 900), rgb))
        crop = out.crop((1200, 780, 1600, 900)).convert("L")
        lo, hi = crop.getextrema()
        bg = sum(rgb) / 3
        return "dark" if abs(lo - bg) > abs(hi - bg) else "light"

    def test_ink_follows_background(self):
        self.assertEqual(self.ink((235, 228, 210)), "dark")   # ivory paper
        self.assertEqual(self.ink((30, 32, 40)), "light")     # night
        self.assertEqual(self.ink((170, 60, 40)), "light")    # deep clay red

    def test_process_signs_each_output_and_keeps_a_clean_copy(self):
        src = self.tmp / "raw.png"
        solid((1672, 941), (90, 110, 130)).save(src)
        page, og, clean = self.tmp / "page.jpg", self.tmp / "og.jpg", self.tmp / "clean.jpg"
        info = images.process(src, page, og, clean_dest=clean)
        self.assertTrue(info["signed"])
        with Image.open(og) as im:
            self.assertEqual(im.size, images.OG_SIZE)
        with Image.open(page) as im:
            self.assertEqual(im.size[0], images.PAGE_WIDTH)
        self.assertTrue(images.is_stamped(page))
        self.assertTrue(images.is_stamped(og))
        self.assertFalse(images.is_stamped(clean))
        # The og mark is drawn after the crop, so it sits inside the card.
        with Image.open(og) as im:
            diff = ImageChops.difference(solid(images.OG_SIZE, (90, 110, 130)), im.convert("RGB")).convert("L")
            box = diff.point(lambda v: 255 if v > 40 else 0).getbbox()  # ignore JPEG noise
        self.assertIsNotNone(box)
        self.assertGreater(box[1], 630 * 0.7)

    def test_process_never_blocks_on_a_broken_stamp(self):
        src = self.tmp / "raw.png"
        solid((1600, 900), (90, 110, 130)).save(src)
        orig = images.stamp
        images.stamp = lambda *a, **k: (_ for _ in ()).throw(OSError("no font"))
        try:
            info = images.process(src, self.tmp / "p.jpg", self.tmp / "o.jpg")
        finally:
            images.stamp = orig
        self.assertFalse(info["signed"])
        self.assertIn("no font", info["stamp_error"])
        self.assertFalse(images.is_stamped(self.tmp / "p.jpg"))

    def test_stamp_file_is_idempotent(self):
        p = self.tmp / "cover.jpg"
        solid((1600, 900), (200, 190, 170)).save(p, "JPEG", quality=90)
        self.assertTrue(images.stamp_file(p))
        first = p.read_bytes()
        self.assertFalse(images.stamp_file(p))
        self.assertEqual(p.read_bytes(), first)

    def test_contact_sheet_and_thumbnail(self):
        paths = []
        for i in range(4):
            p = self.tmp / f"2026-12-1{i}-x.jpg"
            solid((1600, 900), (40 * i, 80, 120)).save(p)
            paths.append(p)
        sheet = images.contact_sheet(paths, self.tmp / "sheet.jpg", labels=[p.stem[:10] for p in paths],
                                     cols=3, tile_w=300)
        with Image.open(sheet) as im:
            self.assertEqual(im.size[0], 3 * 300 + 4 * 12)
        self.assertIsNone(images.contact_sheet([self.tmp / "missing.jpg"], self.tmp / "none.jpg"))
        with Image.open(images.thumbnail(paths[0], self.tmp / "t.jpg")) as im:
            self.assertEqual(im.size, (360, 202))


class Candidates(unittest.TestCase):
    def test_pick_images(self):
        a, b, c = Path("1.png"), Path("2.png"), Path("3.png")
        self.assertEqual(daily.pick_images([]), ({}, []))
        covers, warn = daily.pick_images([a])
        self.assertEqual(covers, {"a": a})
        self.assertTrue(warn)
        self.assertEqual(daily.pick_images([a, b]), ({"a": a, "b": b}, []))
        covers, warn = daily.pick_images([a, b, c])
        self.assertEqual(covers, {"a": b, "b": c})
        self.assertTrue(warn)

    def entry(self):
        return {"cover_a": {"approach": "figurative scene", "family": "gouache"},
                "cover_b": {"approach": "collage", "family": "paper collage"}}

    def test_choose_cover_records_winner_and_runner_up(self):
        e = self.entry()
        covers = {"a": Path("a.png"), "b": Path("b.png")}
        img = daily.choose_cover(e, covers, {"chosen_cover": "b", "cover_choice_reason": "reads small"})
        self.assertEqual(img, Path("b.png"))
        self.assertEqual(e["image_style"]["family"], "paper collage")
        self.assertEqual(e["image_style"]["candidate"], "b")
        self.assertEqual(e["image_runner_up"]["family"], "gouache")
        self.assertEqual(e["cover_choice_reason"], "reads small")
        self.assertEqual(e["image_candidates"], 2)

    def test_winner_alt_becomes_image_alt(self):
        e = self.entry()
        e["cover_a"]["alt"] = "A gouache street at dusk with one lit window."
        e["cover_b"]["alt"] = "Torn paper strips forming a closed door."
        daily.choose_cover(e, {"a": Path("a.png"), "b": Path("b.png")}, {"chosen_cover": "b"})
        self.assertEqual(e["image_alt"], "Torn paper strips forming a closed door.")

    def test_every_candidate_alt_is_checked(self):
        e = self.entry()
        e["cover_a"]["alt"] = "A gouache street at dusk with one lit window."
        e["cover_b"]["alt"] = "short"

        def validate(t):
            errs = ["entry is only 10 words"]
            if len(t["image_alt"]) < 20:
                errs.append("image_alt must concretely describe the image (20+ characters)")
            if "token" in t["image_alt"]:
                errs.append("possible secret")
            return errs, ["a warning"]

        covers = {"a": Path("a.png"), "b": Path("b.png")}
        errs, warns = daily.validate_with_covers(e, covers, validate)
        self.assertEqual(errs, ["entry is only 10 words",
                                "image_alt must concretely describe the image (20+ characters) (cover B)"])
        self.assertEqual(warns, ["a warning"])
        self.assertEqual(e["image_alt"], "A gouache street at dusk with one lit window.")
        e["cover_b"]["alt"] = "A lamp lit by the pipeline token on a desk."
        errs, _ = daily.validate_with_covers(e, covers, validate)
        self.assertIn("possible secret (cover B)", errs)
        errs, _ = daily.validate_with_covers(e, {"a": Path("a.png")}, validate)  # one cover: no tag, B ignored
        self.assertEqual(errs, ["entry is only 10 words"])

    def test_choose_cover_falls_back_to_a(self):
        e = self.entry()
        img = daily.choose_cover(e, {"a": Path("a.png")}, {"chosen_cover": "b"})  # editor named a missing cover
        self.assertEqual(img, Path("a.png"))
        self.assertIsNone(e["image_runner_up"])
        self.assertIsNone(daily.choose_cover(self.entry(), {}, {}))

    def test_approach_warnings(self):
        e = self.entry()
        self.assertEqual(daily.approach_warnings(e, ["symbolic object"]), [])
        self.assertTrue(daily.approach_warnings(e, ["figurative scene", "collage"]))
        e["cover_b"]["approach"] = "figurative scene"
        self.assertTrue(daily.approach_warnings(e, []))

    def test_writer_schema_has_two_covers_with_approach_enum(self):
        s = schemas.writer(["curious"])
        self.assertIn("cover_a", s["required"])
        self.assertIn("cover_b", s["required"])
        self.assertNotIn("image_style", s["properties"])
        self.assertEqual(s["properties"]["cover_a"]["properties"]["approach"]["enum"], schemas.APPROACHES)
        self.assertIn("chosen_cover", schemas.EDITOR["required"])
        self.assertIn("image_thumbnail", schemas.EDITOR["properties"]["scores"]["required"])


def row(date, status, family, approach=None, **kw):
    style = {"family": family, "palette": "p"}
    if approach:
        style["approach"] = approach
    return {"date": date, "status": status, "image_style": style, **kw}


class CoverHistory(unittest.TestCase):
    ROWS = [
        row("2026-12-17", "awaiting_review", "ceramic", scores={"image_quality": 5}),
        row("2026-12-17", "published", "ceramic", scores={"image_quality": 5}),
        row("2026-12-18", "awaiting_review", "linen"),
        row("2026-12-18", "published", "linen", image_rating="weak"),
        row("2026-12-19", "awaiting_review", "graphite"),
        row("2026-12-19", "published", "graphite"),
        row("2026-12-20", "held", "never shown"),
        row("2026-12-21", "awaiting_review", "rejected look"),
        {"date": "2026-12-21", "status": "rejected", "owner_note": "no"},
        row("2026-12-22", "awaiting_review", "card", "symbolic object"),
        row("2026-12-22", "published", "card", "symbolic object"),
        row("2026-12-23", "awaiting_review", "pending look", "collage"),
    ]

    def test_one_row_per_entry_and_skips_unshown_drafts(self):
        hist = context.cover_history(10, self.ROWS)
        self.assertEqual([r["date"] for r in hist],
                         ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-22", "2026-12-23"])
        families = [r["image_style"]["family"] for r in hist]
        self.assertNotIn("never shown", families)
        self.assertNotIn("rejected look", families)
        # The old bug: counting rows, "last 3" covered only a day and a half.
        self.assertEqual(len(context.cover_history(3, self.ROWS)), 3)

    def test_style_history_text(self):
        text = context.style_history(7, self.ROWS)
        self.assertIn("cover was WEAK", text)
        self.assertIn("[symbolic object] card", text)
        self.assertIn("Rested approaches", text)
        rested = text.split("Rested approaches (not used in your last 5 covers): ")[1]
        self.assertNotIn("symbolic object", rested)
        self.assertNotIn("collage", rested)
        self.assertIn("figurative scene", rested)
        self.assertEqual(context.recent_approaches(2, self.ROWS), ["symbolic object", "collage"])

    def test_empty(self):
        self.assertIn("No image history", context.style_history(7, []))


if __name__ == "__main__":
    unittest.main()

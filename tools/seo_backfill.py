#!/usr/bin/env python3
"""Add search-facing front matter to existing journal entries.

Reads reviewed rows (JSON arrays of {file, seo_title, description, ai_related,
hub_tag}) and, for each entry in _posts/:

  - sets `seo_title` and `description` (checked with
    tools/trinity/lib/validator.check_search_fields; a failing row is skipped),
  - sets `reviewed: true` (every entry was reviewed by a human editor),
  - adds `image_width` / `image_height` for an SVG hero, read from its viewBox
    (lets the layout reserve the hero's space, so the page doesn't shift),
  - adds the hub tag to an AI-related entry and folds `artificial-intelligence`
    into `ai`. Tags are never removed otherwise.

Only front-matter lines are added or replaced. The body, every other line and
the file's line endings are left exactly as they were. URLs never change.

    python3 tools/seo_backfill.py rows.json [more.json ...]            # dry run + report
    python3 tools/seo_backfill.py rows.json --apply                    # write
    python3 tools/seo_backfill.py rows.json --report review.md         # also write a review table

Exit codes: 0 ok, 1 a row failed its checks (nothing is written for that row),
2 bad input.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "tools" / "trinity"))

from lib import validator  # noqa: E402

POSTS = REPO / "_posts"
HUBS = {"ai", "ai-agents", "ai-safety", "ai-policy", "ai-research", "language-models"}
MERGE_TAGS = {"artificial-intelligence": "ai"}
FRONT_RE = re.compile(r"\A---(\r?\n)(.*?)\r?\n---\r?\n", re.S)
VIEWBOX_RE = re.compile(r'viewBox="\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*"')


def q(s: str) -> str:
    return json.dumps(s, ensure_ascii=False)


def set_key(lines: list[str], key: str, value: str, after: tuple[str, ...] = ()) -> None:
    """Replace `key:` in place, or insert it after the first present key in `after` (else at the end)."""
    for i, line in enumerate(lines):
        if re.match(rf"^{re.escape(key)}:", line):
            lines[i] = f"{key}: {value}"
            return
    for anchor in after:
        for i, line in enumerate(lines):
            if re.match(rf"^{re.escape(anchor)}:", line):
                lines.insert(i + 1, f"{key}: {value}")
                return
    lines.append(f"{key}: {value}")


def get_key(lines: list[str], key: str) -> str | None:
    for line in lines:
        m = re.match(rf"^{re.escape(key)}:\s*(.*?)\s*$", line)
        if m:
            return m.group(1)
    return None


def new_tags(raw: str, row: dict) -> str:
    tags = [t.strip().strip("\"'") for t in raw.strip()[1:-1].split(",") if t.strip()]
    out: list[str] = []
    for t in tags:
        t = MERGE_TAGS.get(t.lower(), t)
        if t.lower() not in [o.lower() for o in out]:
            out.append(t)
    hub = row.get("hub_tag")
    if row.get("ai_related") and hub:
        if hub not in HUBS:
            raise ValueError(f"unknown hub tag {hub!r}")
        if hub.lower() not in [o.lower() for o in out]:
            out.append(hub)
    return "[" + ", ".join(out) + "]"


def svg_size(image: str) -> tuple[int, int] | None:
    path = REPO / image.strip("\"'").lstrip("/")
    if path.suffix.lower() != ".svg" or not path.exists():
        return None
    m = VIEWBOX_RE.search(path.read_text(encoding="utf-8", errors="replace")[:2000])
    return (round(float(m.group(1))), round(float(m.group(2)))) if m else None


def process(row: dict, apply: bool) -> tuple[list[str], list[str], dict]:
    path = POSTS / row["file"]
    if not path.exists():
        return [f"no such entry: {row['file']}"], [], {}
    raw = path.read_bytes().decode("utf-8")
    m = FRONT_RE.match(raw)
    if not m:
        return ["no front matter"], [], {}
    nl, fm, body = m.group(1), m.group(2), raw[m.end():]
    errors, warnings = validator.check_search_fields(row.get("seo_title", ""), row.get("description", ""), body)
    if errors:
        return errors, warnings, {}
    lines = fm.split(nl)
    before = list(lines)
    set_key(lines, "seo_title", q(row["seo_title"].strip()), after=("title",))
    set_key(lines, "description", q(row["description"].strip()), after=("seo_title",))
    tags = get_key(lines, "tags")
    if tags and tags.startswith("["):
        set_key(lines, "tags", new_tags(tags, row))
    image = get_key(lines, "image")
    if image and get_key(lines, "image_width") is None:
        size = svg_size(image)
        if size:
            set_key(lines, "image_width", str(size[0]), after=("image_alt", "image"))
            set_key(lines, "image_height", str(size[1]), after=("image_width",))
    set_key(lines, "reviewed", "true")
    changed = lines != before
    if apply and changed:
        path.write_bytes(("---" + nl + nl.join(lines) + nl + "---" + nl + body).encode("utf-8"))
    info = {"title": (get_key(lines, "title") or "").strip('"'), "tags": get_key(lines, "tags"), "changed": changed}
    return [], warnings, info


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("rows", nargs="+", help="JSON files, each an array of rows")
    ap.add_argument("--apply", action="store_true", help="write the changes (default: dry run)")
    ap.add_argument("--report", help="write a Markdown review table here")
    args = ap.parse_args()

    rows: list[dict] = []
    for f in args.rows:
        data = json.loads(Path(f).read_text(encoding="utf-8"))
        if not isinstance(data, list):
            print(f"{f}: expected a JSON array", file=sys.stderr)
            return 2
        rows += data
    files = [r.get("file") for r in rows]
    dupes = {f for f in files if files.count(f) > 1}
    if dupes:
        print(f"duplicate rows for: {sorted(dupes)}", file=sys.stderr)
        return 2

    failed = 0
    table = ["| Entry | Search title | Summary | Tags |", "|---|---|---|---|"]
    for row in sorted(rows, key=lambda r: r["file"]):
        errors, warnings, info = process(row, args.apply)
        if errors:
            failed += 1
            print(f"FAIL {row['file']}: " + "; ".join(errors))
            continue
        for w in warnings:
            print(f"warn {row['file']}: {w}")
        cell = lambda s: str(s).replace("|", "\\|")
        table.append(f"| {cell(row['file'][:10])} {cell(info['title'])} | {cell(row['seo_title'])} | "
                     f"{cell(row['description'])} | {cell(info['tags'])} |")
    if args.report:
        Path(args.report).write_text("\n".join(table) + "\n", encoding="utf-8")
    verb = "updated" if args.apply else "would update"
    print(f"[seo_backfill] {len(rows)} rows, {verb} {len(rows) - failed}, failed {failed}.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())

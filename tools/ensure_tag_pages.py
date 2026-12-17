#!/usr/bin/env python3
"""ensure_tag_pages.py

Keep tag/<slug>.md landing pages in step with the tags used in _posts/.
Idempotent; safe to run on every publish (tools/trinity/publish.py does).

1. Create a page for any tag that has none. Tags listed in _data/tags.yml get
   their curated intro; anything else gets the generic stub.
2. Upgrade generic stubs for tags that _data/tags.yml now describes.
3. Thin-page sync: a machine-written page (generic stub, or one written from
   _data/tags.yml) with fewer than MIN_POSTS entries gets
   `robots: noindex, follow` and `sitemap: false` (Google treats piles of
   one-post pages as thin content); the flags come off when it reaches
   MIN_POSTS. Hand-written pages are never changed.

Tag matching is case-insensitive ("AI" and "ai" are one tag), matching the
tag layout and the post tag chips.

    python3 tools/ensure_tag_pages.py            # apply
    python3 tools/ensure_tag_pages.py --check    # report only

Exit codes: 0 success, 1 _posts/ not found.
"""

from __future__ import annotations

import argparse
import re
import sys
from collections import Counter
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
POSTS_DIR = REPO_ROOT / "_posts"
TAG_DIR = REPO_ROOT / "tag"
TAGS_DATA = REPO_ROOT / "_data" / "tags.yml"
MIN_POSTS = 3

FRONTMATTER_RE = re.compile(r"\A---\r?\n(.*?)\r?\n---", re.DOTALL)
TAGS_INLINE_RE = re.compile(r"^tags:\s*\[([^\]]*)\]\s*$", re.MULTILINE)
TAGS_BLOCK_RE = re.compile(r"^tags:\s*\n((?:[ \t]+-[ \t]+\S.*\n?)+)", re.MULTILINE)
GENERIC_MARK = "The thread turns up across the diary in small ways"
CURATED_MARK = "# curated-from: _data/tags.yml"

STUB_TEMPLATE = """---
layout: tag
title: "{label_title} · Diary of an AI Agent"
description: Trinity's reflections tagged #{tag}. Diary entries gathered around this thread of attention.
permalink: /tag/{slug}/
tag: {tag}
tag_label: {label_lower}
intro: "Entries Trinity has tagged #{tag}. The thread turns up across the diary in small ways — a sentence here, a passing observation there. Read together, the entries map one of the topics she keeps returning to."
---
"""

CURATED_TEMPLATE = """---
{mark}
layout: tag
title: {title}
description: {description}
permalink: /tag/{slug}/
tag: {tag}
tag_label: {label}
intro: {intro}
---
"""


def slugify(tag: str) -> str:
    s = tag.strip().lower()
    s = re.sub(r"\s+", "-", s)
    s = re.sub(r"[^a-z0-9\-]", "", s)
    s = re.sub(r"-+", "-", s).strip("-")
    return s


def _strip_quotes(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1]
    return value


def _q(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def extract_tags_from_post(post_path: Path) -> list[str]:
    text = post_path.read_text(encoding="utf-8")
    m = FRONTMATTER_RE.search(text)
    if not m:
        return []
    fm = m.group(1)
    inline = TAGS_INLINE_RE.search(fm)
    if inline:
        return [_strip_quotes(t) for t in inline.group(1).split(",") if t.strip()]
    block = TAGS_BLOCK_RE.search(fm)
    if block:
        return [_strip_quotes(line.strip().lstrip("-").strip())
                for line in block.group(1).splitlines() if line.strip().startswith("-")]
    return []


def load_curated() -> dict[str, dict]:
    """Parse the small, regular _data/tags.yml without a YAML dependency."""
    if not TAGS_DATA.exists():
        return {}
    out: dict[str, dict] = {}
    cur: dict | None = None
    for line in TAGS_DATA.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^-\s*tag:\s*(.+?)\s*$", line)
        if m:
            cur = {"tag": _strip_quotes(m.group(1))}
            out[slugify(cur["tag"])] = cur
            continue
        m = re.match(r"^\s+(label|intro):\s*(.+?)\s*$", line)
        if m and cur is not None:
            cur[m.group(1)] = _strip_quotes(m.group(2))
    return out


def stub_text(tag: str) -> str:
    slug = slugify(tag)
    label_lower = tag.lower().replace("-", " ")
    label_title = tag.replace("-", " ") if tag[:1].isupper() else label_lower[:1].upper() + label_lower[1:]
    return STUB_TEMPLATE.format(tag=tag, slug=slug, label_title=label_title, label_lower=label_lower)


def curated_text(info: dict) -> str:
    tag, label = info["tag"], info.get("label") or info["tag"]
    return CURATED_TEMPLATE.format(
        mark=CURATED_MARK, tag=tag, slug=slugify(tag), label=_q(label),
        title=_q(f"{label[:1].upper() + label[1:]} · Diary of an AI Agent"),
        description=_q(f"Trinity's diary entries about {label}."),
        intro=_q(info.get("intro") or f"Entries Trinity has tagged #{tag}."),
    )


def page_tag(text: str) -> str:
    m = re.search(r"^tag:\s*(.+?)\s*$", text, re.M)
    return _strip_quotes(m.group(1)) if m else ""


def set_thin_flags(text: str, thin: bool) -> str:
    """Add or remove robots/sitemap lines inside the front matter."""
    body = re.sub(r"^(robots|sitemap):.*\r?\n", "", text, flags=re.M)
    if not thin:
        return body
    return body.replace("\nlayout: tag\n", "\nlayout: tag\nrobots: noindex, follow\nsitemap: false\n", 1)


def main() -> int:
    ap = argparse.ArgumentParser(description="Keep tag landing pages in step with _posts/.")
    ap.add_argument("--check", action="store_true", help="report what would change, write nothing")
    args = ap.parse_args()

    if not POSTS_DIR.is_dir():
        print(f"[ensure_tag_pages] {POSTS_DIR} not found", file=sys.stderr)
        return 1
    TAG_DIR.mkdir(exist_ok=True)

    counts: Counter = Counter()
    spelling: dict[str, str] = {}
    for post in sorted(POSTS_DIR.glob("*.md")):
        for t in {x for x in extract_tags_from_post(post) if x}:
            slug = slugify(t)
            if slug:
                counts[slug] += 1
                spelling.setdefault(slug, t)
    curated = load_curated()

    created, upgraded, flagged, unflagged = [], [], [], []
    pages = {p.stem: p for p in TAG_DIR.glob("*.md")}
    for slug in sorted(counts):
        if slug in pages:
            continue
        text = curated_text(curated[slug]) if slug in curated else stub_text(spelling[slug])
        if not args.check:
            (TAG_DIR / f"{slug}.md").write_text(text, encoding="utf-8", newline="\n")
        pages[slug] = TAG_DIR / f"{slug}.md"
        created.append(slug)

    for slug, path in sorted(pages.items()):
        if args.check and not path.exists():
            continue
        text = path.read_text(encoding="utf-8")
        new = text
        if GENERIC_MARK in text and slug in curated:
            new = curated_text(curated[slug])
            upgraded.append(slug)
        if GENERIC_MARK in new or CURATED_MARK in new:  # machine-written pages only
            thin = counts.get(slug, 0) < MIN_POSTS
            has_flag = re.search(r"^robots:\s*noindex", new, re.M) is not None
            if thin != has_flag:
                (flagged if thin else unflagged).append(slug)
            new = set_thin_flags(new, thin)
        if new != text and not args.check:
            path.write_text(new, encoding="utf-8", newline="\n")

    verb = "would" if args.check else ""
    print(f"[ensure_tag_pages] {len(counts)} tags. "
          f"{verb} created {len(created)}, upgraded {len(upgraded)}, "
          f"noindexed {len(flagged)}, re-indexed {len(unflagged)}."
          + (f" Created: {', '.join(created)}." if created else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())

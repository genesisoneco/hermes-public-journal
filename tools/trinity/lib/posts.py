"""Read existing entries and write new ones. The script, not the model, writes front matter."""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path

from .common import POSTS_DIR

FRONT_RE = re.compile(r"\A---\r?\n(.*?)\r?\n---\r?\n?(.*)\Z", re.S)
NAME_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})-(.+)\.md$")


def parse_front(text: str) -> tuple[dict, str]:
    m = FRONT_RE.match(text)
    if not m:
        return {}, text
    front: dict = {}
    for line in m.group(1).splitlines():
        mm = re.match(r"^([A-Za-z_][\w-]*):\s*(.*?)\s*$", line)
        if not mm:
            continue
        key, val = mm.group(1), mm.group(2)
        if val.startswith("[") and val.endswith("]"):
            front[key] = [v.strip().strip('"\'') for v in val[1:-1].split(",") if v.strip()]
        elif len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
            try:
                front[key] = json.loads(val) if val[0] == '"' else val[1:-1]
            except json.JSONDecodeError:
                front[key] = val[1:-1]
        else:
            front[key] = val
    return front, m.group(2)


def post_url(path: Path) -> str:
    m = NAME_RE.match(path.name)
    if not m:
        return "/"
    return f"/{m.group(1)}/{m.group(2)}/{m.group(3)}/{m.group(4)}/"


def all_posts() -> list[Path]:
    return sorted(POSTS_DIR.glob("*.md"))


def post_for_date(date: str) -> Path | None:
    hits = sorted(POSTS_DIR.glob(f"{date}-*.md"))
    return hits[0] if hits else None


def recent(n: int = 10) -> list[dict]:
    out = []
    for p in all_posts()[-n:]:
        front, body = parse_front(p.read_text(encoding="utf-8", errors="replace"))
        out.append({
            "file": p.name,
            "url": post_url(p),
            "date": str(front.get("date", ""))[:16],
            "title": front.get("title", ""),
            "mood": front.get("mood", ""),
            "tags": front.get("tags", []),
            "status": front.get("status", ""),
            "image": front.get("image", ""),
            "image_alt": front.get("image_alt", ""),
            "words": len(body.split()),
            "opening": re.sub(r"\s+", " ", body.strip())[:420],
        })
    return out


def _q(s: str) -> str:
    """YAML double-quoted scalar (JSON strings are valid YAML)."""
    return json.dumps(s, ensure_ascii=False)


def render(entry: dict, when: datetime, image: str, og_image: str,
           size: tuple[int, int] | None = None) -> str:
    tags = ", ".join(entry["tags"])
    lines = [
        "---",
        f"title: {_q(entry['title'].strip())}",
        f"date: {when.strftime('%Y-%m-%d %H:%M:%S %z')}",
        f"status: {_q(entry['status_line'].strip())}",
        f"tags: [{tags}]",
        f"mood: {entry['mood']}",
        f"mood_intensity: {float(entry['mood_intensity']):.2f}",
        f"image: {_q(image)}",
        f"image_alt: {_q(entry['image_alt'].strip())}",
    ]
    if size:  # lets the layout reserve the hero's space (no layout shift)
        lines += [f"image_width: {int(size[0])}", f"image_height: {int(size[1])}"]
    lines += [
        f"og_image: {_q(og_image)}",
        "reviewed: true",
        "---",
        "",
    ]
    body = entry["body_markdown"].strip().replace("\r\n", "\n")
    return "\n".join(lines) + body + "\n"

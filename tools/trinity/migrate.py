#!/usr/bin/env python3
"""One-time: condense Trinity's old memory into the new living files.

    python3 tools/trinity/migrate.py --dry-run
    python3 tools/trinity/migrate.py

Reads the tail of her old notes (craft, follows, scratch, threads, proposal
reviews, art studies) and her last 25 entries, asks her to distil them into
lessons / opinions / vocabulary / threads / style book, then moves the old
files to _private/archive/<YYYY-MM>/. Nothing is deleted.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import codex_runner, posts, schemas, validator  # noqa: E402
from lib.common import PRIVATE, fill, now_kst, prompt_file, read_text, setup_logging, write_atomic  # noqa: E402

OLD = [("craft.md", 90000), ("follows.md", 30000), ("scratch.md", 40000), ("threads.md", 27000),
       ("proposal-review.md", 8000), ("art-style-studies.md", 2000)]
NEW = {"lessons_md": "lessons.md", "opinions_md": "opinions.md", "vocabulary_md": "vocabulary.md",
       "threads_md": "threads.md", "style_book_md": "style-book.md"}


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    log = setup_logging("migrate")

    old_notes = "\n\n".join(f"### {name} (most recent part)\n{read_text(PRIVATE / name, limit=lim, tail=True)}"
                            for name, lim in OLD if (PRIVATE / name).exists())
    entries = "\n\n".join(f"## {r['date']} — {r['title']} (mood {r['mood']})\n{r['opening']}" for r in posts.recent(25))
    prompt = fill(prompt_file("migrate.md"), persona=read_text(PRIVATE / "persona.md", limit=12000),
                  old_notes=old_notes, entries=entries)
    res = codex_runner.run(prompt, schema=schemas.MIGRATE, reasoning="high", timeout=1800)
    if not res.ok:
        log.error("migration failed (%s): %s", res.error_kind, res.error[-800:])
        return 1
    result = res.json()
    if args.dry_run:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    archive = PRIVATE / "archive" / now_kst().strftime("%Y-%m")
    archive.mkdir(parents=True, exist_ok=True)
    for name, _ in OLD:
        src = PRIVATE / name
        if src.exists():
            shutil.move(str(src), str(archive / name))
    secrets = validator.known_secrets()
    for key, name in NEW.items():
        text = (result.get(key) or "").strip()
        hard, _ = validator.scan_text(text, secrets)
        if [h for h in hard if "secret" in h or "token" in h]:
            log.warning("%s skipped: %s", name, hard)
            continue
        write_atomic(PRIVATE / name, text + "\n")
    if result.get("voice_notes", "").strip():
        write_atomic(PRIVATE / "voice-notes.md", result["voice_notes"].strip() + "\n")
    log.info("migrated; old files archived in %s", archive)
    return 0


if __name__ == "__main__":
    sys.exit(main())

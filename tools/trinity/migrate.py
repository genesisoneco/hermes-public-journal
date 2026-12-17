#!/usr/bin/env python3
"""One-time: condense Trinity's old memory into the new living files.

    python3 tools/trinity/migrate.py --dry-run          # writes ~/.trinity/migrate-preview.json
    python3 tools/trinity/migrate.py --use-preview      # apply exactly that reviewed result
    python3 tools/trinity/migrate.py                    # fresh run, applied directly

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
from lib.common import PRIVATE, STATE_DIR, fill, now_kst, prompt_file, read_text, setup_logging, write_atomic  # noqa: E402

OLD = [("craft.md", 90000), ("follows.md", 30000), ("scratch.md", 40000), ("threads.md", 27000),
       ("proposal-review.md", 8000), ("art-style-studies.md", 2000)]
NEW = {"lessons_md": "lessons.md", "opinions_md": "opinions.md", "vocabulary_md": "vocabulary.md",
       "threads_md": "threads.md", "style_book_md": "style-book.md"}
PREVIEW = STATE_DIR / "migrate-preview.json"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true", help=f"distil and save to {PREVIEW}, change nothing")
    ap.add_argument("--use-preview", action="store_true", help="apply the saved dry-run result instead of a new run")
    args = ap.parse_args()
    log = setup_logging("migrate")

    if args.use_preview:
        if not PREVIEW.exists():
            log.error("no preview at %s; run --dry-run first", PREVIEW)
            return 1
        return apply(json.loads(PREVIEW.read_text(encoding="utf-8")), log)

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
        PREVIEW.parent.mkdir(parents=True, exist_ok=True)
        write_atomic(PREVIEW, json.dumps(result, ensure_ascii=False, indent=2))
        PREVIEW.chmod(0o600)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        log.info("preview saved to %s; apply it with --use-preview", PREVIEW)
        return 0
    return apply(result, log)


def apply(result: dict, log) -> int:
    texts = {name: (result.get(key) or "").strip() for key, name in NEW.items()}
    voice = (result.get("voice_notes") or "").strip()
    if voice:
        texts["voice-notes.md"] = voice
    missing = [name for name, t in texts.items() if not t]
    if missing:
        log.error("result is missing %s; nothing changed", ", ".join(missing))
        return 1
    secrets = validator.known_secrets()
    for name, text in texts.items():
        hard, _ = validator.scan_text(text, secrets)
        leaks = [h for h in hard if "secret" in h or "token" in h]
        if leaks:
            log.error("%s would contain %s; nothing changed", name, leaks)
            return 1

    # Everything checked: archive the originals (never overwriting an earlier
    # archive), then write the new files.
    stamp = now_kst()
    archive = PRIVATE / "archive" / stamp.strftime("%Y-%m")
    archive.mkdir(parents=True, exist_ok=True)
    for name, _ in OLD:
        src = PRIVATE / name
        if src.exists():
            dest = archive / name
            if dest.exists():
                dest = archive / f"{src.stem}-{stamp:%d%H%M%S}{src.suffix}"
            shutil.move(str(src), str(dest))
    for name, text in texts.items():
        write_atomic(PRIVATE / name, text + "\n")
    log.info("migrated; old files archived in %s", archive)
    if PREVIEW.exists():
        PREVIEW.unlink()
    return 0

if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Trinity's weekly review: she rereads her week and rewrites her living memory.

    python3 tools/trinity/weekly.py           # Sundays (Task Scheduler)
    python3 tools/trinity/weekly.py --dry-run # show the result, change nothing

Inputs: this week's entries, editor scores, the publisher's notes, reader
activity, page views and newsletter growth (lib/signals.py), image results,
and her current living files. Output: rewritten lessons / opinions /
vocabulary / threads / style book (old versions kept in _private/history/),
optional proposals, and a report emailed to the publisher.
persona.md is never touched here: only the publisher edits it.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import codex_runner, context, images, posts, schemas, signals, validator  # noqa: E402
from lib.common import (ASSETS_DIR, PRIVATE, LockBusy, backup_private, file_lock, fill, load_state, log,  # noqa: E402
                        notify_owner, now_kst, prompt_file, read_jsonl, read_text, save_state,
                        setup_logging, write_atomic)

FILES = {
    "lessons_md": ("lessons.md", 40 * 160, 40),
    "opinions_md": ("opinions.md", 9000, None),
    "vocabulary_md": ("vocabulary.md", 6000, None),
    "threads_md": ("threads.md", 9000, None),
    "style_book_md": ("style-book.md", 9000, None),
}


def week_entries(days: int = 7) -> str:
    since = (now_kst() - timedelta(days=days)).strftime("%Y-%m-%d")
    out = []
    for p in posts.all_posts():
        if p.name[:10] < since:
            continue
        front, body = posts.parse_front(p.read_text(encoding="utf-8", errors="replace"))
        out.append(f"## {p.name[:10]} — {front.get('title')} (mood {front.get('mood')}, tags {', '.join(front.get('tags', []))})\n{body.strip()[:3500]}")
    return "\n\n".join(out) or "(No entries were published this week.)"


def week_covers(since: str, work: Path) -> str:
    """A contact sheet of this week's published covers, for her to look at side by side."""
    paths = sorted(p for p in ASSETS_DIR.glob("*.jpg") if p.name[:10] >= since and not p.stem.endswith("-og"))
    if not paths:
        return "(No covers were published this week.)"
    try:
        sheet = images.contact_sheet(paths, work / "week-covers.jpg", labels=[p.stem[:10] for p in paths])
    except Exception as e:  # noqa: BLE001 — the review still works without it
        log.warning("week covers sheet failed: %s", e)
        sheet = None
    if not sheet:
        return "(The contact sheet of this week's covers could not be made.)"
    return (f"File in your working directory: week-covers.jpg, your {len(paths)} published covers this week, "
            f"oldest first, labelled by date. Open it with your image viewing tool before you write the style book.")


def check_files(result: dict, secrets: set[str]) -> list[str]:
    problems = []
    for key, (name, max_chars, max_lines) in FILES.items():
        text = (result.get(key) or "").strip()
        if not text:
            problems.append(f"{name} came back empty")
            continue
        if len(text) > max_chars:
            problems.append(f"{name} is too long ({len(text)} chars)")
        if max_lines and len(text.splitlines()) > max_lines:
            problems.append(f"{name} has {len(text.splitlines())} lines (max {max_lines})")
        hard, _ = validator.scan_text(text, secrets)
        problems += [f"{name}: {h}" for h in hard if "news outlet" not in h and "implementation detail" not in h]
    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    setup_logging("weekly")
    state = load_state()
    try:
        with file_lock("weekly"):
            return review(args, state)
    except LockBusy:
        return 0


def review(args, state: dict) -> int:
    since = (now_kst() - timedelta(days=7)).strftime("%Y-%m-%d")
    runs = [r for r in read_jsonl(PRIVATE / "runlog.jsonl", limit=200) if str(r.get("date", "")) >= since]
    notes = [r for r in read_jsonl(PRIVATE / "feedback.jsonl", limit=60) if str(r.get("date", "")) >= since]
    current = {key: read_text(PRIVATE / name) for key, (name, _, _) in FILES.items()}
    signals_prompt, signals_owner = signals.build()
    work = Path(tempfile.mkdtemp(prefix="trinity-weekly-"))
    covers_text = week_covers(since, work)
    prompt = fill(
        prompt_file("weekly.md"),
        today=now_kst().strftime("%Y-%m-%d"),
        persona=read_text(PRIVATE / "persona.md", limit=12000),
        entries=week_entries(),
        runs=json.dumps(runs, ensure_ascii=False, indent=1)[:20000],
        feedback=json.dumps(notes, ensure_ascii=False, indent=1)[:8000],
        readers=context.reader_block(),
        signals=signals_prompt,
        lessons=current["lessons_md"] or "(empty)",
        opinions=current["opinions_md"] or "(empty)",
        vocabulary=current["vocabulary_md"] or "(empty)",
        threads=current["threads_md"] or "(empty)",
        style_book=current["style_book_md"] or "(empty)",
        covers=covers_text,
    )
    # Live search: the visual scouting needs this month's work, not a cached index.
    # The image viewer is only for the contact sheet of her own covers.
    try:
        res = codex_runner.run(prompt, schema=schemas.WEEKLY, web_search="live", view_image=covers_text.startswith("File"),
                               attach_dir=work, reasoning="high", timeout=1800)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    if not res.ok:
        notify_owner(f"Weekly review failed ({res.error_kind})", res.error[-1500:], kind="weekly", state=state)
        save_state(state)
        return 1
    result = res.json()
    problems = check_files(result, validator.known_secrets())
    if args.dry_run:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        print("problems:", problems)
        return 0

    stamp = now_kst().strftime("%G-W%V")
    hist = PRIVATE / "history" / stamp
    written = []
    for key, (name, _, _) in FILES.items():
        if any(p.startswith(name) for p in problems):
            continue  # keep the old file if the new one is bad
        old = read_text(PRIVATE / name)
        if old:
            write_atomic(hist / name, old)
        write_atomic(PRIVATE / name, result[key].strip() + "\n")
        written.append(name)
    (PRIVATE / "experiments.md").open("a", encoding="utf-8").write(
        f"\n## {stamp}\n{result.get('next_experiment', '').strip()}\n")

    proposals = []
    for p in result.get("proposals") or []:
        title = (p.get("title") or "").strip()
        if not title:
            continue
        path = PRIVATE / "proposals" / f"{now_kst():%Y-%m-%d}-{validator.slugify(title, 40)}.md"
        write_atomic(path, f"# {title}\n\n{p.get('body', '').strip()}\n")
        proposals.append(f"• {title}\n{p.get('body', '').strip()}")

    published = sum(1 for r in runs if r.get("status") == "published")
    rejected = sum(1 for n in notes if n.get("decision") == "rejected")
    body = "\n\n".join(filter(None, [
        f"Week {stamp}: {published} entries published, {rejected} rejected.",
        result.get("report_for_owner", "").strip(),
        "Next week's experiment:\n" + result.get("next_experiment", "").strip(),
        ("Predictions check:\n" + result["predictions_report"].strip()) if result.get("predictions_report", "").strip() else "",
        ("Proposals for you (reply to approve; nothing changes until you do):\n\n" + "\n\n".join(proposals)) if proposals else "",
        "Reader signals (real browsers; test bots removed):\n" + signals_owner,
        f"Files rewritten: {', '.join(written) or 'none'}" + (f"\nKept old versions because: {'; '.join(problems)}" if problems else ""),
    ]))
    notify_owner(f"Weekly report {stamp}", body)
    backup_private(f"weekly review {stamp}")
    log.info("weekly review done: %s", ", ".join(written))
    return 0


if __name__ == "__main__":
    sys.exit(main())

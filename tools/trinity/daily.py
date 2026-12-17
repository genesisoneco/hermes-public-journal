#!/usr/bin/env python3
"""Draft today's entry and send it to the publisher for review.

    python3 tools/trinity/daily.py            # normal run (Task Scheduler, evenings)
    python3 tools/trinity/daily.py --dry-run  # write + edit, but don't upload a draft
    python3 tools/trinity/daily.py --reset    # clear a failure pause
    python3 tools/trinity/daily.py --kind return|daily

Flow: context pack -> writer (web search + one image) -> editor (scores,
looks at the image) -> at most one revision -> deterministic validator ->
image processing -> upload draft -> the publisher gets an email.
Nothing is published here; publish.py does that after approval.
Prompts live in _private/prompts/ (not in this public repo).
"""
from __future__ import annotations

import argparse
import base64
import html
import json
import re
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import codex_runner, context, images, posts, schemas, validator  # noqa: E402
from lib.common import (PRIVATE, WORK_DIR, ApiError, LockBusy, api, append_jsonl,  # noqa: E402
                        backup_private, file_lock, fill, git, load_state, log, notify_owner,
                        now_kst, prompt_file, read_text, save_state, setup_logging, today_kst)

MAX_ATTEMPTS_PER_DAY = 2
MAX_FAILURES = 3
PASS_MIN = {"specificity": 3, "novelty": 3, "opinion": 3, "voice": 3, "ai_focus": 3, "accuracy": 4, "image_quality": 3}


def markdown_to_html(md: str) -> str:
    try:
        import markdown as md_lib  # type: ignore
        return md_lib.markdown(md, extensions=["extra", "sane_lists"], output_format="html")
    except ImportError:
        paras = [p.strip() for p in re.split(r"\n\s*\n", md) if p.strip()]
        return "\n".join(f"<p>{html.escape(p)}</p>" for p in paras)


def record_failure(state: dict, kind: str, detail: str) -> None:
    state["consecutive_failures"] = int(state.get("consecutive_failures", 0)) + 1
    if state["consecutive_failures"] >= MAX_FAILURES:
        state["paused"] = True
    hint = {
        "usage_limit": "The ChatGPT usage limit was reached. Trinity stopped instead of retrying; she'll try again at the next scheduled run.",
        "auth": "Codex is not signed in (or the sign-in expired). On the mini computer run: codex login --device-auth",
        "model_unsupported": "The model was rejected even on the account default.",
        "timeout": "The model run timed out.",
        "policy": "The model tried to use a tool it is not given (something it read may have been a prompt-injection "
                  "attempt). Its output was thrown away and nothing was run.",
    }.get(kind, "Unexpected failure.")
    paused = "\n\nShe has failed 3 runs in a row and is now PAUSED. To resume: python3 tools/trinity/daily.py --reset" if state.get("paused") else ""
    notify_owner(f"Daily entry failed ({kind})", f"{hint}\n\nDetail:\n{detail[-1500:]}{paused}",
                 kind=f"daily-{kind}", state=state, cooldown_sec=12 * 3600)
    save_state(state)


def writer_prompt(kind: str, today: str, extra: str = "") -> str:
    tpl = prompt_file("writer.md")
    brief = prompt_file("return.md") if kind == "return" else ""
    return fill(
        tpl,
        today=today,
        weekday=now_kst().strftime("%A"),
        memory=context.memory_block(),
        recent=context.recent_block(10),
        styles=context.style_history(7),
        feedback=context.feedback_block(10),
        readers=context.reader_block(),
        news=context.news_block(context.fetch_news()),
        tags=", ".join(validator.load_tag_allowlist()),
        moods=", ".join(validator.load_moods()),
        special_brief=brief,
        revision=extra,
    )


def editor_prompt(entry: dict, image_name: str | None, checks: tuple[list, list]) -> str:
    errors, warnings = checks
    return fill(
        prompt_file("editor.md"),
        entry=json.dumps({k: entry.get(k) for k in ("title", "status_line", "mood", "tags", "form", "topic",
                                                    "body_markdown", "image_alt", "image_style", "new_thing")},
                         ensure_ascii=False, indent=2),
        image=image_name or "(no image was generated)",
        recent=context.recent_block(7),
        styles=context.style_history(7),
        persona=read_text(PRIVATE / "persona.md", limit=6000),
        lessons=read_text(PRIVATE / "lessons.md", limit=4000),
        checks="\n".join([f"ERROR: {e}" for e in errors] + [f"warning: {w}" for w in warnings]) or "(all automatic checks passed)",
    )


def run_writer(prompt: str, state: dict, image: bool = True) -> tuple[dict, Path | None] | None:
    res = codex_runner.run(prompt, schema=schemas.writer(validator.load_moods()), web_search="live",
                           image_gen=image, reasoning="high", timeout=1800)
    if not res.ok:
        record_failure(state, res.error_kind, res.error)
        return None
    try:
        entry = res.json()
    except (ValueError, json.JSONDecodeError) as e:
        record_failure(state, "other", f"writer output was not JSON: {e}\n{res.text[:800]}")
        return None
    if isinstance(entry.get("tags"), list):
        entry["tags"] = validator.normalize_tags(entry["tags"])
    img = res.images[-1] if res.images else None
    log.info("writer: %r (%s words, image=%s, %.0fs%s)", entry.get("title"),
             validator.count_words(entry.get("body_markdown", "")), bool(img), res.duration,
             ", fallback model" if res.fallback_model else "")
    return entry, img


def run_editor(entry: dict, img: Path | None, work: Path, checks) -> dict:
    name = None
    if img:
        name = "draft-image" + img.suffix.lower()
        shutil.copy2(img, work / name)
    # Live search so the editor can verify facts; it still has no shell and no write access.
    res = codex_runner.run(editor_prompt(entry, name, checks), schema=schemas.EDITOR, view_image=bool(img),
                           web_search="live", attach_dir=work, reasoning="medium", timeout=1200)
    if not res.ok and res.error_kind == "policy":
        # Something in the draft or a page it checked pushed the editor toward
        # a tool it isn't given. Don't send that draft on; hold it.
        log.error("editor stopped by the tool guard: %s", res.error)
        return {"scores": {}, "problems": [f"editor run stopped by the tool guard ({res.error})"], "verdict": "hold",
                "revision_notes": "", "regenerate_image": False, "guard": True,
                "summary_for_editor": "The AI editor tried to use a tool it is not given while reading this draft."}
    if not res.ok:
        log.warning("editor failed (%s); continuing with automatic checks only", res.error_kind)
        return {"scores": {}, "problems": [f"editor unavailable: {res.error_kind}"], "verdict": "pass",
                "revision_notes": "", "regenerate_image": False, "summary_for_editor": "The AI editor pass failed; read carefully."}
    try:
        return res.json()
    except (ValueError, json.JSONDecodeError):
        return {"scores": {}, "problems": ["editor output unreadable"], "verdict": "pass", "revision_notes": "",
                "regenerate_image": False, "summary_for_editor": "The AI editor output was unreadable; read carefully."}


def below_bar(review: dict) -> list[str]:
    scores = review.get("scores") or {}
    return [f"{k} {scores.get(k)}/5" for k, v in PASS_MIN.items() if isinstance(scores.get(k), int) and scores[k] < v]


def summary_text(entry: dict, review: dict, warnings: list[str], revised: bool) -> str:
    scores = review.get("scores") or {}
    lines = []
    if scores:
        lines.append("Scores: " + ", ".join(f"{k.replace('_', ' ')} {v}/5" for k, v in scores.items()))
    if review.get("summary_for_editor"):
        lines.append("Editor: " + review["summary_for_editor"])
    if review.get("problems"):
        lines.append("Open problems: " + "; ".join(review["problems"][:6]))
    if warnings:
        lines.append("Checks to look at: " + "; ".join(warnings[:8]))
    lines.append(f"Form: {entry.get('form')} · Topic: {entry.get('topic')}")
    if entry.get("new_thing"):
        lines.append(f"New in this entry: {entry['new_thing']}")
    src = entry.get("sources") or []
    if src:
        lines.append("Sources she used (private, for fact-checking): " +
                     "; ".join(f"{s.get('name')} {s.get('url')}" for s in src[:8]))
    if revised:
        lines.append("This is the revised draft (one revision pass).")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--reset", action="store_true", help="clear the failure pause and exit")
    ap.add_argument("--kind", choices=["daily", "return"])
    ap.add_argument("--force", action="store_true", help="ignore the per-day attempt limit")
    args = ap.parse_args()

    setup_logging("daily")
    state = load_state()
    if args.reset:
        state["paused"] = False
        state["consecutive_failures"] = 0
        save_state(state)
        log.info("pause cleared")
        return 0
    if state.get("paused"):
        log.info("paused after repeated failures; run with --reset to resume")
        return 0

    try:
        with file_lock("daily"):
            return draft(args, state)
    except LockBusy:
        log.info("another daily run is in progress")
        return 0


def draft(args, state: dict) -> int:
    today = today_kst()
    try:
        git("pull", "--ff-only", "-q", "origin", "main", timeout=180)
    except Exception as e:  # noqa: BLE001
        notify_owner("Daily entry: git pull failed", str(e)[-1500:], kind="daily-git", state=state)
        save_state(state)
        return 1
    if posts.post_for_date(today):
        log.info("an entry for %s already exists", today)
        return 0
    if not args.dry_run:
        try:
            cur = api("GET", "/api/admin/drafts/current").get("draft")
        except ApiError as e:
            notify_owner("Daily entry: API unreachable", str(e), kind="daily-api", state=state)
            save_state(state)
            return 1
        if cur and cur.get("status") in ("pending", "approved"):
            log.info("draft %s is %s; not drafting another", cur.get("id"), cur.get("status"))
            return 0
    attempts = state.setdefault("attempts", {})
    if attempts.get(today, 0) >= MAX_ATTEMPTS_PER_DAY and not args.force:
        log.info("already made %s drafts today", attempts[today])
        return 0

    kind = args.kind or ("daily" if state.get("return_post_done") else "return")
    work = WORK_DIR / f"{today}-{now_kst():%H%M%S}"
    work.mkdir(parents=True, exist_ok=True)
    secrets = validator.known_secrets()

    base_prompt = writer_prompt(kind, today, extra="{{revision}}")  # news fetched once
    prompt = base_prompt.replace("{{revision}}", "")
    (work / "writer-prompt.md").write_text(prompt, encoding="utf-8")
    got = run_writer(prompt, state)
    if not got:
        return 1
    entry, img = got
    checks = validator.validate_entry(entry, kind=kind, state=state, today=today, secrets=secrets)
    if not img:
        checks[0].append("no image was generated")
    review = run_editor(entry, img, work, checks)

    revised = False
    weak = below_bar(review)
    if checks[0] or review.get("verdict") in ("revise", "hold") or weak:
        notes = "\n".join(
            ["## Revision request", "Your previous draft (JSON):", json.dumps(entry, ensure_ascii=False, indent=2),
             "", "Automatic checks that FAILED (must fix):"] + [f"- {e}" for e in checks[0]] +
            ["", "Your editor's notes:", review.get("revision_notes") or "(none)"] +
            ([f"Scores below the bar: {', '.join(weak)}"] if weak else []) +
            ["", "Rewrite the entry so every failed check passes and the editor's notes are addressed. "
             "Keep what was strong. Return the full JSON again."] +
            (["Generate ONE new image; the last one did not work."] if (review.get("regenerate_image") or not img)
             else ["Do NOT generate a new image; the current one stays."]))
        prompt2 = base_prompt.replace("{{revision}}", notes)
        got2 = run_writer(prompt2, state, image=bool(review.get("regenerate_image") or not img))
        if not got2:
            return 1
        entry2, img2 = got2
        entry, img = entry2, (img2 or img)
        checks = validator.validate_entry(entry, kind=kind, state=state, today=today, secrets=secrets)
        if not img:
            checks[0].append("no image was generated")
        review = run_editor(entry, img, work, checks)
        revised = True

    errors, warnings = checks
    if review.get("guard"):
        errors.append("the AI editor was stopped by the tool guard while reading this draft")
    slug = validator.slugify(entry.get("slug") or entry.get("title", ""))
    record = {"date": today, "kind": kind, "slug": slug, "title": entry.get("title"),
              "form": entry.get("form"), "mood": entry.get("mood"), "tags": entry.get("tags"),
              "words": validator.count_words(entry.get("body_markdown", "")), "topic": entry.get("topic"),
              "image_style": entry.get("image_style"), "scores": review.get("scores"), "verdict": review.get("verdict"),
              "new_thing": entry.get("new_thing"), "craft_upgrade": entry.get("craft_upgrade"),
              "sources": entry.get("sources"), "revised": revised}
    attempts[today] = attempts.get(today, 0) + 1

    if errors:
        record["status"] = "held"
        record["errors"] = errors
        append_jsonl(PRIVATE / "runlog.jsonl", record)
        (work / "held-entry.json").write_text(json.dumps(entry, ensure_ascii=False, indent=2), encoding="utf-8")
        state["consecutive_failures"] = 0
        save_state(state)
        notify_owner("Today's draft was held back",
                     "The draft still failed automatic checks after one revision, so it was not sent for review:\n- "
                     + "\n- ".join(errors) + f"\n\nTitle: {entry.get('title')}\nSaved on the mini computer: {work}",
                     kind="daily-held", state=state, cooldown_sec=3600)
        save_state(state)
        return 0

    page_jpg, og_jpg = work / "page.jpg", work / "og.jpg"
    try:
        info = images.process(img, page_jpg, og_jpg)
    except Exception as e:  # noqa: BLE001
        record_failure(state, "other", f"image processing failed: {e}")
        return 1
    log.info("image: %sx%s, %s KB page, %s KB og", info["width"], info["height"],
             info["page_bytes"] // 1024, info["og_bytes"] // 1024)

    draft_dir = PRIVATE / "drafts" / today
    draft_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(page_jpg, draft_dir / "page.jpg")
    shutil.copy2(og_jpg, draft_dir / "og.jpg")
    summary = summary_text(entry, review, warnings, revised)
    local = {"kind": kind, "date": today, "slug": slug, "entry": entry, "review": review,
             "warnings": warnings, "summary": summary, "draft_id": None}

    if args.dry_run:
        (draft_dir / "draft.json").write_text(json.dumps(local, ensure_ascii=False, indent=2), encoding="utf-8")
        log.info("dry run: draft saved to %s\n%s", draft_dir, summary)
        return 0

    payload = {
        "date": today, "title": entry["title"], "kind": kind,
        "body_html": markdown_to_html(entry["body_markdown"]),
        "summary": summary,
        "meta": {"mood": entry["mood"], "tags": entry["tags"], "status_line": entry["status_line"],
                 "image_alt": entry["image_alt"], "word_count": record["words"]},
        "image_b64": base64.b64encode(page_jpg.read_bytes()).decode("ascii"),
        "image_type": "image/jpeg",
    }
    try:
        resp = api("POST", "/api/admin/drafts", payload, timeout=60)
    except ApiError as e:
        record_failure(state, "other", f"draft upload failed: {e}")
        return 1
    local["draft_id"] = resp.get("id")
    (draft_dir / "draft.json").write_text(json.dumps(local, ensure_ascii=False, indent=2), encoding="utf-8")
    if not resp.get("emailed"):
        log.warning("draft stored but the review email failed: %s", resp.get("email_error"))
    record["status"] = "awaiting_review"
    record["draft_id"] = resp.get("id")
    append_jsonl(PRIVATE / "runlog.jsonl", record)
    if entry.get("private_note"):
        with (PRIVATE / "scratch.md").open("a", encoding="utf-8") as f:
            f.write(f"\n- {today}: {entry['private_note'].strip()}\n")
    state["consecutive_failures"] = 0
    save_state(state)
    backup_private(f"draft {today}: {entry.get('title')}")
    log.info("draft %s sent for review: %s", resp.get("id"), entry.get("title"))
    return 0


if __name__ == "__main__":
    sys.exit(main())

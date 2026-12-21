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
from lib.common import (ASSETS_DIR, PRIVATE, WORK_DIR, ApiError, LockBusy, api, append_jsonl,  # noqa: E402
                        backup_private, file_lock, fill, git, load_state, log, notify_owner,
                        now_kst, prompt_file, read_text, save_state, setup_logging, today_kst)

MAX_ATTEMPTS_PER_DAY = 2
MAX_FAILURES = 3
PASS_MIN = {"specificity": 3, "novelty": 3, "opinion": 3, "voice": 3, "ai_focus": 3, "accuracy": 4, "image_quality": 3,
            "image_thumbnail": 3}
RECENT_COVERS = 6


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


def pick_images(imgs: list[Path]) -> tuple[dict[str, Path], list[str]]:
    """Map the images a writer run produced (oldest first) to cover letters."""
    if not imgs:
        return {}, []
    if len(imgs) == 1:
        return {"a": imgs[0]}, ["only one cover candidate was generated (asked for two)"]
    warn = [f"{len(imgs)} images were generated; the last two were taken as covers A and B"] if len(imgs) > 2 else []
    return {"a": imgs[-2], "b": imgs[-1]}, warn


def approach_warnings(entry: dict, recent: list[str]) -> list[str]:
    a = (entry.get("cover_a") or {}).get("approach")
    b = (entry.get("cover_b") or {}).get("approach")
    out = []
    if a and a == b:
        out.append(f"both cover candidates use the same approach ({a})")
    if a and b and a in recent and b in recent:
        out.append(f"both cover approaches ({a}; {b}) were used in her last {len(recent)} covers")
    return out


def prepare_covers(covers: dict[str, Path], entry: dict, work: Path) -> str:
    """Put the candidates, their thumbnails and a sheet of recent covers where the editor can look."""
    if not covers:
        return "(no image was generated)"
    lines = []
    for letter, path in covers.items():
        name = f"cover-{letter}{path.suffix.lower()}"
        shutil.copy2(path, work / name)
        thumb = f"cover-{letter}-thumb.jpg"
        try:
            images.thumbnail(path, work / thumb)
        except Exception as e:  # noqa: BLE001
            log.warning("thumbnail for cover %s failed: %s", letter, e)
            thumb = "(no thumbnail)"
        brief = json.dumps(entry.get(f"cover_{letter}") or {}, ensure_ascii=False)
        lines.append(f"- Cover {letter.upper()}: {name} (post-card size: {thumb}). Its brief: {brief}")
    if len(covers) == 1:
        lines.append("Only one candidate exists: set chosen_cover to \"a\".")
    recent = sorted(p for p in ASSETS_DIR.glob("*.jpg") if not p.stem.endswith("-og"))[-RECENT_COVERS:]
    try:
        if images.contact_sheet(recent, work / "recent-covers.jpg", labels=[p.stem[:10] for p in recent]):
            lines.append(f"- Her last {len(recent)} published covers, oldest first: recent-covers.jpg")
    except Exception as e:  # noqa: BLE001
        log.warning("recent covers sheet failed: %s", e)
    return "\n".join(lines)


def choose_cover(entry: dict, covers: dict[str, Path], review: dict) -> Path | None:
    """Apply the editor's choice: the winner becomes image_style, the other is kept as the runner-up."""
    if not covers:
        return None
    letter = review.get("chosen_cover")
    if letter not in covers:
        letter = "a" if "a" in covers else next(iter(covers))
    other = next((x for x in covers if x != letter), None)
    entry["image_style"] = dict(entry.get(f"cover_{letter}") or {}, candidate=letter)
    entry["image_runner_up"] = dict(entry.get(f"cover_{other}") or {}, candidate=other) if other else None
    entry["cover_choice_reason"] = review.get("cover_choice_reason") or ""
    entry["image_candidates"] = len(covers)
    entry["image_alt"] = (entry["image_style"].get("alt") or entry.get("image_alt") or "").strip()
    return covers[letter]


def validate_with_covers(entry: dict, covers: dict, validate) -> tuple[list, list]:
    """Run the entry checks once per candidate's alt text: whichever cover wins, its alt is public."""
    letters = list(covers) or ["a"]
    tagged = len(letters) > 1
    first: list[str] = []
    errors: list[str] = []
    warnings: list[str] = []
    for i, letter in enumerate(letters):
        trial = dict(entry, image_alt=((entry.get(f"cover_{letter}") or {}).get("alt") or "").strip())
        errs, warns = validate(trial)
        tag = f" (cover {letter.upper()})" if tagged else ""
        if i == 0:
            first = errs
            errors += [e + (tag if "image_alt" in e else "") for e in errs]
        else:  # the rest of the entry is identical, so anything new came from this cover's alt text
            errors += [e + tag for e in errs if e not in first or "image_alt" in e]
        warnings += [w for w in warns if w not in warnings]
    entry["image_alt"] = ((entry.get(f"cover_{letters[0]}") or {}).get("alt") or "").strip()
    return errors, warnings


def editor_prompt(entry: dict, covers_text: str, checks: tuple[list, list]) -> str:
    errors, warnings = checks
    return fill(
        prompt_file("editor.md"),
        entry=json.dumps({k: entry.get(k) for k in ("title", "status_line", "mood", "tags", "form", "topic",
                                                    "body_markdown", "new_thing")},
                         ensure_ascii=False, indent=2),
        covers=covers_text,
        recent=context.recent_block(7),
        styles=context.style_history(7),
        persona=read_text(PRIVATE / "persona.md", limit=6000),
        lessons=read_text(PRIVATE / "lessons.md", limit=4000),
        checks="\n".join([f"ERROR: {e}" for e in errors] + [f"warning: {w}" for w in warnings]) or "(all automatic checks passed)",
    )


def run_writer(prompt: str, state: dict, image: bool = True) -> tuple[dict, list[Path]] | None:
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
    log.info("writer: %r (%s words, images=%s, %.0fs%s)", entry.get("title"),
             validator.count_words(entry.get("body_markdown", "")), len(res.images), res.duration,
             ", fallback model" if res.fallback_model else "")
    return entry, list(res.images)


def run_editor(entry: dict, covers: dict[str, Path], work: Path, checks) -> dict:
    covers_text = prepare_covers(covers, entry, work)
    # Live search so the editor can verify facts; it still has no shell and no write access.
    res = codex_runner.run(editor_prompt(entry, covers_text, checks), schema=schemas.EDITOR, view_image=bool(covers),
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
    style = entry.get("image_style") or {}
    if style:
        n = entry.get("image_candidates") or 1
        cover = f"Cover: {style.get('approach', '?')} / {style.get('family', '?')}"
        if n > 1:
            runner = entry.get("image_runner_up") or {}
            cover += (f" (chosen over {runner.get('approach', '?')} / {runner.get('family', '?')}"
                      + (f": {entry['cover_choice_reason']}" if entry.get("cover_choice_reason") else "") + ")")
        lines.append(cover + ". Rate the cover on the review page; it teaches her more than anything else.")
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
    entry, imgs = got
    covers, cover_warn = pick_images(imgs)
    recent3 = context.recent_approaches(3)

    def checks_for(e: dict, cv: dict) -> tuple[list, list]:
        c = validate_with_covers(e, cv, lambda t: validator.validate_entry(
            t, kind=kind, state=state, today=today, secrets=secrets))
        if not cv:
            c[0].append("no image was generated")
        c[1].extend(cover_warn + approach_warnings(e, recent3))
        return c

    checks = checks_for(entry, covers)
    review = run_editor(entry, covers, work, checks)

    revised = False
    weak = below_bar(review)
    if checks[0] or review.get("verdict") in ("revise", "hold") or weak:
        new_images = bool(review.get("regenerate_image") or not covers)
        notes = "\n".join(
            ["## Revision request", "Your previous draft (JSON):", json.dumps(entry, ensure_ascii=False, indent=2),
             "", "Automatic checks that FAILED (must fix):"] + [f"- {e}" for e in checks[0]] +
            ["", "Your editor's notes:", review.get("revision_notes") or "(none)"] +
            ([f"Scores below the bar: {', '.join(weak)}"] if weak else []) +
            ["", "Rewrite the entry so every failed check passes and the editor's notes are addressed. "
             "Keep what was strong. Return the full JSON again."] +
            (["Generate TWO new covers (cover_a, then cover_b) as in step 4; the last ones did not work."]
             if new_images else
             ["Do NOT generate any new image; return cover_a and cover_b exactly as before."]))
        prompt2 = base_prompt.replace("{{revision}}", notes)
        got2 = run_writer(prompt2, state, image=new_images)
        if not got2:
            return 1
        entry2, imgs2 = got2
        if new_images and imgs2:
            covers, cover_warn = pick_images(imgs2)
        else:
            # The old covers stay, so their briefs must too, whatever the rewrite returned.
            entry2["cover_a"], entry2["cover_b"] = entry.get("cover_a"), entry.get("cover_b")
            cover_warn = []
        entry = entry2
        checks = checks_for(entry, covers)
        review = run_editor(entry, covers, work, checks)
        revised = True

    img = choose_cover(entry, covers, review)
    errors, warnings = checks
    if any(e.startswith(validator.DASH_ERROR) for e in errors):
        # Still there after the revision: replace them mechanically rather than lose the day.
        n = validator.scrub_entry(entry)
        errors = [e for e in errors if not e.startswith(validator.DASH_ERROR)]
        warnings.append(f"{n} em dash(es) survived the revision and were replaced automatically; "
                        "check the punctuation")
    if review.get("guard"):
        errors.append("the AI editor was stopped by the tool guard while reading this draft")
    slug = validator.slugify(entry.get("slug") or entry.get("title", ""))
    record = {"date": today, "kind": kind, "slug": slug, "title": entry.get("title"),
              "form": entry.get("form"), "mood": entry.get("mood"), "tags": entry.get("tags"),
              "words": validator.count_words(entry.get("body_markdown", "")), "topic": entry.get("topic"),
              "image_style": entry.get("image_style"), "image_runner_up": entry.get("image_runner_up"),
              "cover_choice_reason": entry.get("cover_choice_reason"), "image_candidates": entry.get("image_candidates"),
              "scores": review.get("scores"), "verdict": review.get("verdict"),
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

    page_jpg, og_jpg, clean_jpg = work / "page.jpg", work / "og.jpg", work / "page-clean.jpg"
    try:
        info = images.process(img, page_jpg, og_jpg, clean_dest=clean_jpg)
    except Exception as e:  # noqa: BLE001
        record_failure(state, "other", f"image processing failed: {e}")
        return 1
    log.info("image: %sx%s, %s KB page, %s KB og, signed=%s", info["width"], info["height"],
             info["page_bytes"] // 1024, info["og_bytes"] // 1024, info["signed"])
    if not info["signed"]:
        log.warning("cover not signed: %s", info["stamp_error"])
        warnings.append(f"cover not signed ({info['stamp_error']})")

    draft_dir = PRIVATE / "drafts" / today
    draft_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(page_jpg, draft_dir / "page.jpg")
    shutil.copy2(og_jpg, draft_dir / "og.jpg")
    shutil.copy2(clean_jpg, draft_dir / "page-clean.jpg")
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

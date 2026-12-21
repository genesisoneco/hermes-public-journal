#!/usr/bin/env python3
"""Publish the draft the publisher approved. No model calls here.

    python3 tools/trinity/publish.py        # every 30 minutes (Task Scheduler)
    python3 tools/trinity/publish.py --dry-run

approved  -> re-validate, write the post + images, commit only those paths, push,
             email subscribers, send the room brief, record the editor's note.
rejected  -> record the note (it shapes her next draft); redraft once if it's early enough.
expired   -> record it and free the slot; tomorrow's run drafts again.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import posts, validator  # noqa: E402
from lib.common import (ASSETS_DIR, POSTS_DIR, PRIVATE, REPO, SITE_BASE, ApiError, LockBusy, api,  # noqa: E402
                        append_jsonl, backup_private, file_lock, git, load_state, log, notify_owner,
                        now_kst, save_state, setup_logging)

TOOLS = REPO / "tools"


def find_local(draft_id: str) -> tuple[Path, dict] | None:
    for p in sorted((PRIVATE / "drafts").glob("*/draft.json"), reverse=True):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if d.get("draft_id") == draft_id:
            return p.parent, d
    return None


def close(draft_id: str, action: str, **body) -> None:
    try:
        api("POST", f"/api/admin/drafts/{draft_id}/{action}", body)
    except ApiError as e:
        log.warning("could not close draft %s: %s", draft_id, e)


IMAGE_RATINGS = {"love", "fine", "weak"}


def image_rating(cur: dict) -> str:
    """The publisher's optional cover rating from the review page ('' when not given)."""
    r = str(cur.get("image_rating") or "").strip().lower()
    return r if r in IMAGE_RATINGS else ""


def feedback(local: dict, decision: str, note: str, rating: str = "") -> None:
    entry = local.get("entry", {})
    append_jsonl(PRIVATE / "feedback.jsonl", {
        "date": local.get("date"), "decision": decision, "title": entry.get("title"),
        "note": note, "image_rating": rating, "image_style": entry.get("image_style"),
        "scores": local.get("review", {}).get("scores"), "recorded_at": now_kst().isoformat(),
    })


STEP_IMPACT = {
    "tools/notify_subscribers.py": "Subscribers may not have been emailed about this entry. If the output says "
                                   "failed=N, those N didn't get it. The send is recorded per entry, so a plain rerun "
                                   "sends nothing more, and adding --force resends to every subscriber, including "
                                   "those who already have it. If the request never reached the API, a plain rerun "
                                   "sends it: python3 tools/notify_subscribers.py --post {post}",
    "tools/habitat_brief.py": "The room may not show today's mood and thoughts. Rerun: python3 tools/habitat_brief.py --post {post}",
    "tools/ensure_tag_pages.py": "A new tag may be missing its page. Rerun: python3 tools/ensure_tag_pages.py",
}


def run_tool(args: list[str], timeout: int = 300, *, alert: bool = True, post: str = "") -> None:
    """Run a follow-up step. It never undoes a published post, but a failure is
    emailed to the publisher (alert=False when the step emails for itself)."""
    problem = ""
    try:
        r = subprocess.run([sys.executable, *args], cwd=str(REPO), capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout)
        output = (r.stdout + r.stderr).strip()
        log.info("%s -> exit %s\n%s", args[0], r.returncode, output[-1200:])
        if r.returncode != 0:
            problem = f"exited with code {r.returncode}.\n\nLast output:\n{output[-2500:]}"
    except subprocess.TimeoutExpired:
        problem = f"did not finish within {timeout} seconds and was stopped."
        log.warning("%s timed out after %ss", args[0], timeout)
    except Exception as e:  # noqa: BLE001 — follow-up steps never undo a published post
        problem = f"could not run: {type(e).__name__}: {e}"
        log.warning("%s failed: %s", args[0], e)
    if problem and alert:
        hint = STEP_IMPACT.get(args[0], "").format(post=post or "<post path>")
        notify_owner(f"Publish step failed: {Path(args[0]).name}",
                     f"While publishing, {args[0]} {problem}\n\n{hint}".strip())


def publish(cur: dict, local_dir: Path, local: dict, state: dict, dry_run: bool) -> int:
    entry = local["entry"]
    kind = local.get("kind", "daily")
    try:
        git("pull", "--ff-only", "-q", "origin", "main", timeout=180)
    except subprocess.CalledProcessError as e:
        notify_owner("Publish: git pull failed", (e.stderr or "")[-1500:], kind="publish-pull", state=state)
        save_state(state)
        return 1

    when = validator.post_date(now_kst())
    date = when.strftime("%Y-%m-%d")
    existing = posts.post_for_date(date)
    if existing:
        msg = f"An entry for {date} already exists ({existing.name}); the approved draft was not published."
        log.warning(msg)
        notify_owner("Approved draft not published", msg, kind="publish-dup", state=state)
        if not dry_run:
            close(cur["id"], "cancel", reason="date already has an entry")
        return 0

    errors, _warn = validator.validate_entry(entry, kind=kind, state=state, today=date,
                                             secrets=validator.known_secrets())
    if errors:
        notify_owner("Approved draft failed final checks", "Not published:\n- " + "\n- ".join(errors),
                     kind="publish-invalid", state=state)
        if not dry_run:
            close(cur["id"], "cancel", reason="; ".join(errors)[:400])
        return 1

    slug = local["slug"]
    stem = f"{date}-{slug}"
    page_rel = f"assets/journal/{stem}.jpg"
    og_rel = f"assets/journal/{stem}-og.jpg"
    post_rel = f"_posts/{stem}.md"
    try:
        from PIL import Image
        with Image.open(local_dir / "page.jpg") as im:
            size = im.size
    except Exception:  # dimensions are a nicety; never block a publish on them
        size = None
    text = posts.render(entry, when, "/" + page_rel, "/" + og_rel, size=size)
    if dry_run:
        log.info("dry run: would write %s\n%s", post_rel, text[:1200])
        return 0

    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    (REPO / page_rel).write_bytes((local_dir / "page.jpg").read_bytes())
    (REPO / og_rel).write_bytes((local_dir / "og.jpg").read_bytes())
    (REPO / post_rel).write_text(text, encoding="utf-8", newline="\n")
    run_tool(["tools/ensure_tag_pages.py"], timeout=120)

    porcelain = git("status", "--porcelain", "--untracked-files=all").stdout
    problems = validator.check_staged(porcelain, {post_rel, page_rel, og_rel})
    if problems:
        # Leave our files in place for inspection, but commit nothing.
        notify_owner("Publish aborted: unexpected changes in the repo", "\n".join(problems),
                     kind="publish-staged", state=state)
        return 1
    git("add", "--", post_rel, page_rel, og_rel, "tag/")
    staged = git("diff", "--cached", "--name-only").stdout.split()
    if any(p.startswith("_private") for p in staged):
        git("reset", "-q")
        notify_owner("Publish aborted", "A private path was staged; nothing was committed.", kind="publish-private", state=state)
        return 1
    title = entry["title"].strip()
    git("commit", "-q", "-m", f"Add journal entry for {date}: {title}")
    try:
        git("push", "-q", "origin", "main", timeout=180)
    except subprocess.CalledProcessError:
        try:
            git("pull", "--rebase", "-q", "origin", "main", timeout=180)
            git("push", "-q", "origin", "main", timeout=180)
        except subprocess.CalledProcessError as e:
            notify_owner("Publish: git push failed", (e.stderr or "")[-1500:], kind="publish-push", state=state)
            return 1

    url = f"{SITE_BASE}{posts.post_url(POSTS_DIR / f'{stem}.md')}"
    log.info("published %s", url)
    close(cur["id"], "published", url=url)
    run_tool(["tools/notify_subscribers.py", "--post", post_rel], post=post_rel)
    run_tool(["tools/habitat_brief.py", "--post", post_rel], post=post_rel)

    note = cur.get("decision_note") or ""
    rating = image_rating(cur)
    feedback(local, "approved", note, rating)
    append_jsonl(PRIVATE / "runlog.jsonl", {"date": date, "slug": slug, "status": "published", "url": url,
                                            "title": title, "form": entry.get("form"),
                                            "image_style": entry.get("image_style"),
                                            "image_runner_up": entry.get("image_runner_up"),
                                            "cover_choice_reason": entry.get("cover_choice_reason"),
                                            "image_rating": rating,
                                            "scores": local.get("review", {}).get("scores"),
                                            "owner_note": note, "kind": kind})
    words = validator.count_words(entry["body_markdown"])
    if words < validator.WORDS_MIN and kind != "return":
        state["last_short_form"] = date
    allow = {t.lower() for t in validator.load_tag_allowlist()}
    if any(t.lower() not in allow for t in entry.get("tags", [])):
        state["last_new_tag"] = date
    if kind == "return":
        state["return_post_done"] = True
    save_state(state)
    backup_private(f"published {date}: {title}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    setup_logging("publish")
    state = load_state()
    try:
        with file_lock("publish"):
            try:
                cur = api("GET", "/api/admin/drafts/current").get("draft")
            except ApiError as e:
                log.warning("API unreachable: %s", e)
                return 0
            if not cur or cur.get("status") == "pending":
                return 0
            found = find_local(cur["id"])
            if not found:
                notify_owner("Draft missing on the mini computer",
                             f"Draft {cur['id']} ({cur.get('title')}) is {cur.get('status')}, but its files are gone.",
                             kind="publish-missing", state=state)
                save_state(state)
                if not args.dry_run:
                    close(cur["id"], "cancel", reason="local files missing")
                return 1
            local_dir, local = found
            status = cur.get("status")
            if status == "approved":
                return publish(cur, local_dir, local, state, args.dry_run)
            if args.dry_run:
                log.info("dry run: draft is %s", status)
                return 0
            feedback(local, status, cur.get("decision_note") or "", image_rating(cur))
            append_jsonl(PRIVATE / "runlog.jsonl", {"date": local.get("date"), "slug": local.get("slug"),
                                                    "status": status, "owner_note": cur.get("decision_note") or "",
                                                    "image_rating": image_rating(cur)})
            close(cur["id"], "cancel", reason=status)
            backup_private(f"draft {status}: {local.get('entry', {}).get('title')}")
            redraft = status == "rejected" and now_kst().hour < 22
    except LockBusy:
        return 0
    if redraft:
        log.info("draft rejected; drafting once more with the editor's note")
        # Through the launcher, so a crash in the redraft is emailed too; daily
        # emails its own handled failures, so no second alert from here.
        run_tool(["tools/trinity/run.py", "daily"], timeout=3600, alert=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Trinity's decision tick: she wakes up, looks at where things stand, and
chooses what to do next.

    python3 tools/trinity/tick.py                 # one wake-up (Task Scheduler: every 2 h, 08:00 to 24:00 KST)
    python3 tools/trinity/tick.py --dry-run       # decide and print; write nothing, send nothing
    python3 tools/trinity/tick.py --force         # decide even if nothing changed (the budget still applies)
    python3 tools/trinity/tick.py --print-digest  # print the digest she would send; send nothing

SHADOW MODE (since 2026-12-24). Her choices are checked against the hard rules
and logged to _private/decisions.jsonl, and the publisher gets one digest a
night. Nothing she chooses is acted on: the fixed timetable (daily.py,
publish.py, the responder, weekly.py) still does all the real work.
TRINITY_TICK_MODE accepts only "shadow" until live mode is built.

Safety: the decision call has no tools and sees no reader text, only counts.
The tick only ever GETs from the API; the digest is its one email.
Its own bookkeeping lives in ~/.trinity/tick.json, not state.json, because
the daily job saves the whole state.json at the end of a long run.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from lib import codex_runner, context, posts, schemas, validator  # noqa: E402
from lib.common import (PRIVATE, STATE_DIR, ApiError, LockBusy, api, append_jsonl, file_lock,  # noqa: E402
                        fill, load_state, log, notify_owner, now_kst, prompt_file, read_jsonl,
                        read_text, setup_logging, write_atomic)

MODE = os.environ.get("TRINITY_TICK_MODE", "shadow")
ACTIONS = schemas.DECIDE_ACTIONS
MAX_ACTIONS = 3
MAX_DECISIONS_PER_DAY = 8
MAX_ATTEMPTS_PER_DAY = 2          # must equal daily.MAX_ATTEMPTS_PER_DAY (a test checks)
DAILY_CAPS = {"research": 2, "update_notes": 1, "ask_publisher": 1}
RECHECK = timedelta(hours=6)      # decide again after this long even if nothing changed
DAY_START_HOUR = 8                # a waking day runs 08:00 to 08:00, so the 00:00 wake-up belongs to the day before
WAKE_HOURS = [8, 10, 12, 14, 16, 18, 20, 22, 24]
TEXT_LIMIT = 500

DECISIONS = PRIVATE / "decisions.jsonl"
TICK_STATE = STATE_DIR / "tick.json"
DEFAULT_TICK = {"fingerprint": "", "last_decision_at": "", "calls": {}, "digested": ""}


class ModeError(RuntimeError):
    pass


# ---------- time ----------

def waking_day(now: datetime) -> str:
    return (now - timedelta(hours=DAY_START_HOUR)).date().isoformat()


def wakeups_left(now: datetime) -> int:
    """Scheduled wake-ups still to come in this waking day, after this one."""
    start = datetime.combine(date.fromisoformat(waking_day(now)), datetime.min.time(), tzinfo=now.tzinfo)
    return sum(1 for h in WAKE_HOURS if start + timedelta(hours=h) > now + timedelta(minutes=30))


# ---------- tick bookkeeping (~/.trinity/tick.json) ----------

def load_tick() -> dict:
    try:
        data = json.loads(TICK_STATE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        data = {}
    out = json.loads(json.dumps(DEFAULT_TICK))
    if isinstance(data, dict):
        out.update(data)
    return out


def save_tick(t: dict) -> None:
    keep = sorted(t.get("calls", {}))[-14:]
    t["calls"] = {k: t["calls"][k] for k in keep}
    write_atomic(TICK_STATE, json.dumps(t, indent=2, sort_keys=True, ensure_ascii=False))


# ---------- facts (script only, no model) ----------

def _entry_dates() -> list[tuple[str, Path]]:
    out = []
    for p in posts.all_posts():
        d = p.name[:10]
        try:
            date.fromisoformat(d)
        except ValueError:
            continue
        out.append((d, p))
    return out


def _title(path: Path) -> str:
    front, _ = posts.parse_front(path.read_text(encoding="utf-8", errors="replace"))
    return str(front.get("title") or path.stem[11:])


def gather(now: datetime, state: dict) -> dict:
    today = now.strftime("%Y-%m-%d")
    td = date.fromisoformat(today)
    entries = _entry_dates()
    last = entries[-1] if entries else None
    facts: dict = {
        "today": today,
        "weekday": now.strftime("%A"),
        "time": now.strftime("%H:%M"),
        "wakeups_left": wakeups_left(now),
        "today_entry": bool(posts.post_for_date(today)),
        "last_entry_date": last[0] if last else None,
        "last_entry_title": _title(last[1]) if last else None,
        "days_since_entry": (td - date.fromisoformat(last[0])).days if last else None,
        "entries_7d": sum(1 for d, _ in entries if 0 <= (td - date.fromisoformat(d)).days < 7),
        "entries_30d": sum(1 for d, _ in entries if 0 <= (td - date.fromisoformat(d)).days < 30),
        "attempts": int((state.get("attempts") or {}).get(today, 0) or 0),
        "paused": bool(state.get("paused")),
        "failures": int(state.get("consecutive_failures", 0) or 0),
    }
    try:
        d = api("GET", "/api/admin/drafts/current").get("draft")
        facts["draft"] = ({"id": d.get("id"), "status": d.get("status"), "date": d.get("date"),
                           "title": d.get("title")} if d else None)
    except (ApiError, AttributeError) as e:
        log.info("draft status unavailable: %s", e)
        facts["draft"] = "unknown"
    try:
        held = set(state.get("held_replies") or [])
        pending = api("GET", "/api/admin/prompts/pending").get("prompts") or []
        facts["questions"] = sum(1 for p in pending if p.get("id") not in held)
    except (ApiError, AttributeError) as e:
        log.info("question queue unavailable: %s", e)
        facts["questions"] = None
    try:
        held_c = set(state.get("held_comments") or [])
        pending_c = api("GET", "/api/admin/comments/pending").get("comments") or []
        facts["comments"] = sum(1 for c in pending_c if c.get("id") not in held_c)
    except (ApiError, AttributeError) as e:
        log.info("comment queue unavailable: %s", e)
        facts["comments"] = None
    facts["feedback"] = context.feedback_block(3)
    return facts


def fingerprint(f: dict) -> str:
    draft = f["draft"] if not isinstance(f["draft"], dict) else [f["draft"].get("id"), f["draft"].get("status")]
    key = [f["today"], f["today_entry"], draft, f["attempts"], f["questions"], f["comments"],
           f["feedback"], f["paused"], f["failures"]]
    return hashlib.sha256(json.dumps(key, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:16]


def brief(f: dict) -> dict:
    d = f["draft"]
    return {"entry_today": f["today_entry"], "days_since_entry": f["days_since_entry"],
            "draft": d if not isinstance(d, dict) else f"{d.get('status')} ({d.get('date')})",
            "attempts": f["attempts"], "questions": f["questions"], "comments": f["comments"]}


# ---------- hard rules ----------

def _draft_block(f: dict) -> str | None:
    if f["paused"]:
        return "paused after repeated failures"
    if f["draft"] == "unknown":
        return "draft status unknown (the API did not answer)"
    if f["attempts"] >= MAX_ATTEMPTS_PER_DAY:
        return f"already made {MAX_ATTEMPTS_PER_DAY} drafts today"
    return None


def verdict_for(action: str, detail: str, f: dict, used: dict, drafted: bool) -> str:
    if action not in ACTIONS:
        return "blocked: unknown action"
    draft = f["draft"] if isinstance(f["draft"], dict) else None
    if action == "write_entry":
        if f["today_entry"]:
            return "blocked: today's entry is already published"
        why = _draft_block(f)
        if why:
            return f"blocked: {why}"
        if draft and draft.get("status") in ("pending", "approved"):
            return f"blocked: a draft is {draft.get('status')} with the publisher"
        if drafted:
            return "blocked: only one draft per wake-up"
        return "allowed"
    if action == "revise_draft":
        why = _draft_block(f)
        if why:
            return f"blocked: {why}"
        if not (draft and draft.get("status") == "rejected" and draft.get("date") == f["today"]):
            return "blocked: no draft was rejected today"
        if f["today_entry"]:
            return "blocked: today's entry is already published"
        if drafted:
            return "blocked: only one draft per wake-up"
        return "allowed"
    if action in DAILY_CAPS:
        if action == "ask_publisher" and not detail:
            return "blocked: no question given"
        cap = DAILY_CAPS[action]
        if used.get(action, 0) >= cap:
            return f"blocked: already {cap} today"
        return "allowed"
    return "allowed"  # rest


def _clean(text) -> str:
    return validator.scrub_dashes(" ".join(str(text or "").split()))[:TEXT_LIMIT]


def judge(raw: list, f: dict, used: dict) -> tuple[list[dict], int]:
    """Check each chosen action against the hard rules. Returns (actions, how many were dropped)."""
    items = [a for a in (raw or []) if isinstance(a, dict)]
    dropped = max(0, len(items) - MAX_ACTIONS)
    items = items[:MAX_ACTIONS] or [{"action": "rest", "detail": "", "reason": "(no action given)"}]
    used = dict(used)
    drafted = False
    out = []
    for a in items:
        action = str(a.get("action") or "")
        detail, reason = _clean(a.get("detail")), _clean(a.get("reason"))
        v = verdict_for(action, detail, f, used, drafted)
        if v == "allowed":
            used[action] = used.get(action, 0) + 1
            drafted = drafted or action in ("write_entry", "revise_draft")
        out.append({"action": action, "detail": detail, "reason": reason, "verdict": v})
    return out, dropped


def used_today(rows: list[dict], wday: str) -> dict:
    used: dict = {}
    for r in rows:
        if r.get("waking_day") != wday:
            continue
        for a in r.get("actions") or []:
            if a.get("verdict") == "allowed":
                used[a.get("action")] = used.get(a.get("action"), 0) + 1
    return used


# ---------- the prompt ----------

def render_decisions(rows: list[dict], n: int = 8) -> str:
    lines = []
    for r in [r for r in rows if r.get("actions") or r.get("error_kind")][-n:]:
        when = str(r.get("at", ""))[:16].replace("T", " ")
        if r.get("error_kind"):
            lines.append(f"- {when}: no decision ({r['error_kind']})")
            continue
        parts = [f"{a.get('action')} ({a.get('verdict')}): {a.get('reason')}" for a in r["actions"]]
        lines.append(f"- {when}: " + "; ".join(parts))
    return "\n".join(lines) or "(This is your first wake-up.)"


def build_prompt(f: dict, rows: list[dict], calls_left: int) -> str:
    if f["last_entry_date"]:
        diary = (f"Your last entry: {f['last_entry_date']}, \"{f['last_entry_title']}\" "
                 f"({f['days_since_entry']} day(s) ago).")
    else:
        diary = "You have no entries yet."
    diary += (f"\nEntries in the last 7 days: {f['entries_7d']}. In the last 30 days: {f['entries_30d']}."
              f"\nToday's entry ({f['today']}): {'published' if f['today_entry'] else 'not written'}.")
    d = f["draft"]
    if d == "unknown":
        draft = "Unknown: the site's API did not answer."
    elif not d:
        draft = "No draft is with your publisher."
    else:
        draft = f"Your draft \"{d.get('title')}\" for {d.get('date')} is {d.get('status')}."
    draft += f"\nDrafts made today: {f['attempts']} of {MAX_ATTEMPTS_PER_DAY}."
    q = "unknown" if f["questions"] is None else f["questions"]
    c = "unknown" if f["comments"] is None else f["comments"]
    readers = (f"Reader questions waiting: {q}. Comments waiting for moderation: {c}. "
               "Your hourly replies handle both on their own.")
    health = (f"Paused after repeated failures: {'yes' if f['paused'] else 'no'}. "
              f"Failed runs in a row: {f['failures']}.")
    now = (f"{f['weekday']} {f['today']}, {f['time']} Korean time. Wake-ups left today after this one: "
           f"{f['wakeups_left']} (you wake every two hours from 08:00 to midnight).")
    budget = (f"Decisions left today after this one: {max(0, calls_left - 1)}. "
              "Per day: research at most 2, update_notes at most 1, ask_publisher at most 1.")
    return fill(
        prompt_file("decide.md"),
        now=now, diary=diary, draft=draft, notes_from_publisher=f["feedback"], readers=readers,
        health=health, persona=read_text(PRIVATE / "persona.md", limit=3000),
        lessons=read_text(PRIVATE / "lessons.md", limit=2500) or "(empty)",
        threads=read_text(PRIVATE / "threads.md", limit=2500) or "(empty)",
        recent_decisions=render_decisions(rows), budget=budget,
    )


# ---------- digest ----------

def pending_days(rows: list[dict], t: dict, now: datetime) -> list[str]:
    cur = waking_day(now)
    days = sorted({r.get("waking_day") for r in rows if r.get("waking_day")})
    return [d for d in days if d > (t.get("digested") or "")
            and (d < cur or (d == cur and now.hour < DAY_START_HOUR))]


def digest(day: str, rows: list[dict]) -> tuple[str, str]:
    rows = [r for r in rows if r.get("waking_day") == day]
    decided = [r for r in rows if r.get("actions")]
    errors = [r for r in rows if r.get("error_kind") and r["error_kind"] != "busy"]
    busy = [r for r in rows if r.get("error_kind") == "busy"]
    same = [r for r in rows if r.get("skipped") == "nothing changed"]
    budget = [r for r in rows if r.get("skipped") == "budget"]
    weekday = date.fromisoformat(day).strftime("%A")
    real = posts.post_for_date(day)
    lines = [
        f"Shadow week: these are the choices Trinity made on {weekday} {day}. Nothing she chose was acted on; "
        "the usual timetable did the real work.",
        "",
        "What actually happened: " + (f"the entry \"{_title(real)}\" was published for {day}." if real
                                      else f"no entry was published for {day}."),
        f"Wake-ups: {len(decided)} decided, {len(same)} skipped because nothing had changed, "
        f"{len(budget)} skipped for budget, {len(busy)} skipped because another model run was busy, "
        f"{len(errors)} failed.",
        "",
    ]
    for r in rows:
        when = str(r.get("at", ""))[11:16]
        if r.get("actions"):
            for i, a in enumerate(r["actions"]):
                lines.append(f"{when if i == 0 else '     '}  {a.get('action')} ({a.get('verdict')})")
                lines.append(f"       Why: {a.get('reason') or '(none given)'}")
                if a.get("detail"):
                    lines.append(f"       Detail: {a['detail']}")
            if r.get("dropped"):
                lines.append(f"       ({r['dropped']} more action(s) were dropped: the limit is {MAX_ACTIONS})")
        elif r.get("error_kind"):
            what = "another model run was busy" if r["error_kind"] == "busy" else f"no decision ({r['error_kind']})"
            lines.append(f"{when}  {what}")
        elif r.get("skipped"):
            lines.append(f"{when}  skipped: {r['skipped']}")
    lines += ["", "Full log: _private/decisions.jsonl on the mini computer."]
    text = validator.scrub_dashes("\n".join(lines))
    return f"Trinity's choices for {day} (shadow week)", text


def send_digests(rows: list[dict], t: dict, now: datetime) -> None:
    for day in pending_days(rows, t, now):
        subject, text = digest(day, rows)
        if not notify_owner(subject, text):
            log.warning("digest for %s not sent; will retry at the next wake-up", day)
            return
        t["digested"] = day
        log.info("digest for %s sent", day)


# ---------- one wake-up ----------

def tick(args, now: datetime | None = None) -> int:
    if MODE != "shadow":
        raise ModeError(f"TRINITY_TICK_MODE={MODE!r}: live mode is not built yet; only 'shadow' runs")
    now = now or now_kst()
    state = load_state()      # read only: the tick never writes state.json
    t = load_tick()
    rows = read_jsonl(DECISIONS)
    wday = waking_day(now)

    if args.print_digest:
        days = pending_days(rows, t, now) or [wday]
        subject, text = digest(days[-1], rows)
        print(f"Subject: {subject}\n\n{text}")
        return 0

    def record(row: dict) -> None:
        row = {"at": now.isoformat(timespec="seconds"), "waking_day": wday, "mode": MODE, **row}
        rows.append(row)
        if args.dry_run:
            print(json.dumps(row, ensure_ascii=False, indent=2))
        else:
            append_jsonl(DECISIONS, row)

    facts = gather(now, state)
    fp = fingerprint(facts)
    calls = int(t["calls"].get(wday, 0))
    last = t.get("last_decision_at") or ""
    recent = False
    if last:
        try:
            recent = now - datetime.fromisoformat(last) < RECHECK
        except ValueError:
            recent = False

    if fp == t.get("fingerprint") and recent and not args.force:
        log.info("nothing changed since the last decision; no model call")
        record({"skipped": "nothing changed", "fingerprint": fp})
    elif calls >= MAX_DECISIONS_PER_DAY:
        log.info("decision budget used up for %s (%d calls)", wday, calls)
        record({"skipped": "budget", "fingerprint": fp})
    else:
        prompt = build_prompt(facts, rows, MAX_DECISIONS_PER_DAY - calls)
        res = codex_runner.run(prompt, schema=schemas.DECIDE, reasoning="medium", timeout=300, lock_wait=600)
        if not res.ok and res.error == codex_runner.LOCK_BUSY_ERROR:
            log.info("another model run held the lock; no decision this time")
            record({"error_kind": "busy", "fingerprint": fp})
        elif not res.ok:
            t["calls"][wday] = calls + 1
            log.warning("decision failed (%s): %s", res.error_kind, res.error[-300:])
            record({"error_kind": res.error_kind or "other", "error": res.error[-300:], "fingerprint": fp})
        else:
            t["calls"][wday] = calls + 1
            try:
                raw = res.json().get("actions")
                readable = True
            except (ValueError, json.JSONDecodeError) as e:
                log.warning("decision output unreadable: %s", e)
                record({"error_kind": "unreadable", "error": str(e)[:300], "fingerprint": fp})
                readable = False
            if readable:
                actions, dropped = judge(raw if isinstance(raw, list) else [], facts, used_today(rows, wday))
                row = {"fingerprint": fp, "facts": brief(facts), "actions": actions,
                       "duration": round(res.duration, 1)}
                if dropped:
                    row["dropped"] = dropped
                record(row)
                t["fingerprint"] = fp
                t["last_decision_at"] = now.isoformat(timespec="seconds")
                log.info("decided: %s", "; ".join(f"{a['action']} ({a['verdict']})" for a in actions))

    if not args.dry_run:
        send_digests(rows, t, now)
        save_tick(t)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--print-digest", action="store_true")
    args = ap.parse_args()
    setup_logging("tick")
    try:
        with file_lock("tick"):
            return tick(args)
    except LockBusy:
        log.info("another tick is running")
        return 0
    except ModeError as e:
        log.error("%s", e)
        return 2


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Launcher for Trinity's scheduled jobs, with crash alerts.

    python3 tools/trinity/run.py daily|publish|responder|weekly|tick [job args...]

Task Scheduler runs every job through this file. It runs the job script just
as `python3 <script>` would. If the job dies with an error it did not handle
(a bug, an unexpected failure, or a broken import after a bad update), this
file emails the publisher the error and where it happened, then exits 1.

Failures the jobs already handle (usage limit, sign-in, held drafts...) email
from inside the job and end with a normal exit code. Those pass through here
untouched, so nothing is reported twice.

This file uses only the standard library and does not import tools/trinity/lib,
so it still works when that code is what broke.

The same crash (job + error type + line) is emailed at most once every 6 hours;
the cooldown is kept in ~/.trinity/crash-alerts.json.

Self-test (sends one real alert, runs no job):
    TRINITY_CRASH_TEST=1 python3 tools/trinity/run.py responder
"""
from __future__ import annotations

import json
import os
import re
import runpy
import sys
import traceback
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
JOBS = {
    "daily": REPO / "tools" / "trinity" / "daily.py",
    "publish": REPO / "tools" / "trinity" / "publish.py",
    "responder": REPO / "tools" / "respond_to_prompts.py",
    "weekly": REPO / "tools" / "trinity" / "weekly.py",
    "tick": REPO / "tools" / "trinity" / "tick.py",
}
IMPACT = {
    "daily": "Today's draft may not have been sent to you. The job runs again at its next scheduled time "
             "(about 18:00 KST), or run it by hand once the problem is fixed.",
    "publish": "If you approved a draft, it may still be waiting. Publish tries again every 30 minutes, "
               "so if this keeps happening it will not go out until the problem is fixed.",
    "responder": "Questions and comments stay pending; nothing was skipped. It tries again next hour.",
    "weekly": "This week's review and report did not happen. It runs again next Sunday.",
    "tick": "A wake-up was missed. During the shadow week nothing depends on it; the next one is in 2 hours.",
}
STATE_DIR = Path(os.environ.get("TRINITY_STATE", str(Path.home() / ".trinity")))
COOLDOWN_FILE = STATE_DIR / "crash-alerts.json"
COOLDOWN = timedelta(hours=6)
API_BASE = os.environ.get("DOAIA_API_BASE", "https://api.doaia.com").rstrip("/")
KST = timezone(timedelta(hours=9))
USER_AGENT = "doaia-trinity-pipeline/3.0"
TRACEBACK_CHARS = 3500


def load_token() -> str | None:
    env_val = os.environ.get("PIPELINE_TOKEN", "").strip()
    if env_val:
        return env_val
    for candidate in (REPO / "tools" / ".pipeline-token", REPO / ".pipeline-token"):
        try:
            lines = candidate.read_text(encoding="utf-8").strip().splitlines()
        except OSError:
            continue
        if lines and lines[0].strip():
            return lines[0].strip()
    return None


def redact(text: str, secrets: list[str]) -> str:
    for s in secrets:
        if s and len(s) >= 8:
            text = text.replace(s, "[redacted]")
    return re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{8,}", r"\1[redacted]", text)


def crash_site(tb) -> tuple[str, int, str]:
    """The innermost frame in our own code (else the innermost frame at all)."""
    frames = traceback.extract_tb(tb)
    if not frames:
        return "?", 0, "?"
    ours = [f for f in frames if Path(f.filename).resolve().is_relative_to(REPO)]
    f = (ours or frames)[-1]
    try:
        name = Path(f.filename).resolve().relative_to(REPO).as_posix()
    except ValueError:
        name = Path(f.filename).name
    return name, f.lineno or 0, f.name


def _load_cooldowns() -> dict:
    try:
        data = json.loads(COOLDOWN_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def should_send(sig: str, now: datetime) -> bool:
    last = _load_cooldowns().get(sig)
    if not last:
        return True
    try:
        return now - datetime.fromisoformat(last) >= COOLDOWN
    except (TypeError, ValueError):
        return True


def record_sent(sig: str, now: datetime) -> None:
    data = {k: v for k, v in _load_cooldowns().items()
            if isinstance(v, str) and _age_ok(v, now)}
    data[sig] = now.isoformat()
    try:
        COOLDOWN_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = COOLDOWN_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1), encoding="utf-8")
        os.replace(tmp, COOLDOWN_FILE)
    except OSError as e:
        print(f"[run.py] could not save crash-alert cooldown: {e}", file=sys.stderr)


def _age_ok(stamp: str, now: datetime) -> bool:
    try:
        return now - datetime.fromisoformat(stamp) < timedelta(days=7)
    except (TypeError, ValueError):
        return False


def send_alert(subject: str, text: str) -> bool:
    """POST to the Worker's owner-alert endpoint. Never raises."""
    token = load_token()
    if not token:
        print("[run.py] no pipeline token; cannot send the crash alert", file=sys.stderr)
        return False
    req = urllib.request.Request(
        f"{API_BASE}/api/admin/notify-owner",
        data=json.dumps({"subject": subject, "text": text}).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/json", "Accept": "application/json",
                 "User-Agent": USER_AGENT, "Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return 200 <= r.status < 300
    except (urllib.error.URLError, OSError, ValueError) as e:
        print(f"[run.py] crash alert not sent: {e}", file=sys.stderr)
        return False


def alert(job: str, exc: BaseException, tb_text: str, now: datetime | None = None) -> bool:
    now = now or datetime.now(timezone.utc)
    where_file, line, func = crash_site(exc.__traceback__)
    sig = f"{job}:{type(exc).__name__}:{where_file}:{line}"
    if not should_send(sig, now):
        print(f"[run.py] crash alert suppressed (same crash emailed within {COOLDOWN})", file=sys.stderr)
        return False
    message = str(exc).strip()[:600] or "(no message)"
    text = "\n".join([
        f"The {job} job stopped on an error it did not handle, at {now.astimezone(KST):%Y-%m-%d %H:%M} KST.",
        "",
        f"Error: {type(exc).__name__}: {message}",
        f"Where: {where_file}, line {line} (in {func})",
        "",
        IMPACT.get(job, ""),
        "",
        f"Full output: ~/.trinity/logs/task-{job}.log on the mini computer.",
        f"The same crash won't be emailed again for {int(COOLDOWN.total_seconds() // 3600)} hours.",
        "",
        "Traceback (last part):",
        tb_text[-TRACEBACK_CHARS:],
    ])
    token = load_token()
    text = redact(text, [token] if token else [])
    sent = send_alert(f"{job.capitalize()} job crashed: {type(exc).__name__}", text)  # Worker prefixes [Trinity]
    if sent:
        record_sent(sig, now)
    return sent


def main(argv: list[str]) -> int:
    if len(argv) < 2 or argv[1] not in JOBS:
        print(f"usage: {Path(argv[0]).name} {{{'|'.join(JOBS)}}} [job args...]", file=sys.stderr)
        return 2
    job, script = argv[1], JOBS[argv[1]]
    sys.argv = [str(script), *argv[2:]]
    sys.path.insert(0, str(script.parent))  # what `python3 <script>` would put first
    try:
        if os.environ.get("TRINITY_CRASH_TEST") == "1":
            raise RuntimeError("crash-alert self-test (TRINITY_CRASH_TEST=1); the job itself did not run")
        runpy.run_path(str(script), run_name="__main__")
        return 0
    except SystemExit as e:  # the job's own exit code: handled outcomes pass through
        if e.code is None:
            return 0
        if isinstance(e.code, int):
            return e.code
        print(e.code, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    except Exception as e:  # noqa: BLE001 — this is the point of the file
        tb_text = traceback.format_exc()
        sys.stderr.write(tb_text)
        sys.stderr.flush()
        alert(job, e, tb_text)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))

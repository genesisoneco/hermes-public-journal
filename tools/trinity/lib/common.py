"""Shared paths, time, logging, state, locks and HTTP helpers for Trinity's pipeline.

Stdlib only. Everything that touches the outside world (the Worker API, the
owner's inbox, git) goes through here so the scripts stay small.
"""
from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
POSTS_DIR = REPO / "_posts"
ASSETS_DIR = REPO / "assets" / "journal"
DATA_DIR = REPO / "_data"
PRIVATE = Path(os.environ.get("TRINITY_PRIVATE", str(REPO / "_private")))
PROMPTS_DIR = PRIVATE / "prompts"
STATE_DIR = Path(os.environ.get("TRINITY_STATE", str(Path.home() / ".trinity")))
LOG_DIR = STATE_DIR / "logs"
WORK_DIR = STATE_DIR / "work"

KST = timezone(timedelta(hours=9))
API_BASE = os.environ.get("DOAIA_API_BASE", "https://api.doaia.com").rstrip("/")
SITE_BASE = os.environ.get("DOAIA_SITE_BASE", "https://www.doaia.com").rstrip("/")
USER_AGENT = "doaia-trinity-pipeline/3.0"

log = logging.getLogger("trinity")


def now_kst() -> datetime:
    return datetime.now(KST)


def today_kst() -> str:
    return now_kst().strftime("%Y-%m-%d")


# ---------- logging ----------

def setup_logging(name: str, verbose: bool = False) -> logging.Logger:
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger("trinity")
    logger.setLevel(logging.DEBUG if verbose else logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%Y-%m-%d %H:%M:%S")
    if not any(isinstance(h, logging.FileHandler) for h in logger.handlers):
        fh = logging.FileHandler(LOG_DIR / f"{name}-{now_kst():%Y%m}.log", encoding="utf-8")
        fh.setFormatter(fmt)
        logger.addHandler(fh)
    if not any(type(h) is logging.StreamHandler for h in logger.handlers):
        sh = logging.StreamHandler(sys.stdout)
        sh.setFormatter(fmt)
        logger.addHandler(sh)
    return logger


# ---------- state ----------

STATE_FILE = STATE_DIR / "state.json"

DEFAULT_STATE = {
    "paused": False,
    "consecutive_failures": 0,
    "return_post_done": False,
    "attempts": {},          # date -> number of drafts made that day
    "last_short_form": "",   # date of the last short entry
    "last_new_tag": "",      # date a non-allowlisted tag was last introduced
    "last_alert": {},        # kind -> ISO time, to stop alert storms
    "held_replies": [],      # reply ids waiting for the owner
    "held_comments": [],
}


def load_state() -> dict:
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        data = {}
    out = json.loads(json.dumps(DEFAULT_STATE))
    out.update(data if isinstance(data, dict) else {})
    return out


def save_state(state: dict) -> None:
    write_atomic(STATE_FILE, json.dumps(state, indent=2, sort_keys=True, ensure_ascii=False))


def write_atomic(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8", newline="\n")
    os.replace(tmp, path)


def append_jsonl(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def read_jsonl(path: Path, limit: int | None = None) -> list[dict]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out = []
    for line in lines[-limit:] if limit else lines:
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


def read_text(path: Path, limit: int | None = None, tail: bool = False) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    if limit and len(text) > limit:
        text = text[-limit:] if tail else text[:limit]
    return text


# ---------- locks ----------

try:
    import fcntl  # type: ignore
except ImportError:  # Windows dev box: locks become no-ops
    fcntl = None


@contextlib.contextmanager
def file_lock(name: str, wait_sec: float = 0):
    """Exclusive lock under ~/.trinity/locks. wait_sec=0 means fail fast."""
    lock_dir = STATE_DIR / "locks"
    lock_dir.mkdir(parents=True, exist_ok=True)
    fh = open(lock_dir / f"{name}.lock", "w")
    try:
        if fcntl is not None:
            deadline = time.monotonic() + wait_sec
            while True:
                try:
                    fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise LockBusy(name)
                    time.sleep(2)
        yield
    finally:
        if fcntl is not None:
            with contextlib.suppress(OSError):
                fcntl.flock(fh, fcntl.LOCK_UN)
        fh.close()


class LockBusy(RuntimeError):
    pass


# ---------- secrets ----------

def load_token() -> str | None:
    env_val = os.environ.get("PIPELINE_TOKEN")
    if env_val and env_val.strip():
        return env_val.strip()
    for candidate in (REPO / "tools" / ".pipeline-token", REPO / ".pipeline-token"):
        if candidate.exists():
            lines = candidate.read_text(encoding="utf-8").strip().splitlines()
            if lines:
                return lines[0].strip()
    return None


# ---------- HTTP ----------

class ApiError(RuntimeError):
    def __init__(self, status: int, body: str):
        super().__init__(f"HTTP {status}: {body[:300]}")
        self.status = status
        self.body = body


def api(method: str, path: str, payload: dict | None = None, *, auth: bool = True, timeout: int = 30) -> dict:
    url = f"{API_BASE}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if auth:
        token = load_token()
        if not token:
            raise ApiError(0, "PIPELINE_TOKEN not set (env var or tools/.pipeline-token)")
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            txt = r.read().decode("utf-8", errors="replace")
            return json.loads(txt) if txt else {}
    except urllib.error.HTTPError as e:
        raise ApiError(e.code, e.read().decode("utf-8", errors="replace")) from None
    except urllib.error.URLError as e:
        raise ApiError(0, f"network: {e.reason}") from None


def http_get(url: str, *, timeout: int = 15, max_bytes: int = 2_000_000, accept: str = "*/*") -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": accept})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(max_bytes).decode("utf-8", errors="replace")


ALERT_COOLDOWN = {"default": 6 * 3600}


def notify_owner(subject: str, text: str, *, html: str | None = None, kind: str | None = None,
                 state: dict | None = None, cooldown_sec: int | None = None) -> bool:
    """Email the publisher. Never raises. With kind+state, suppresses repeats."""
    if kind and state is not None:
        last = state.setdefault("last_alert", {}).get(kind)
        cool = cooldown_sec if cooldown_sec is not None else ALERT_COOLDOWN["default"]
        if last:
            try:
                if (datetime.now(timezone.utc) - datetime.fromisoformat(last)).total_seconds() < cool:
                    log.info("alert %s suppressed (cooldown)", kind)
                    return False
            except ValueError:
                pass
    try:
        payload = {"subject": subject, "text": text}
        if html:
            payload["html"] = html
        api("POST", "/api/admin/notify-owner", payload)
        if kind and state is not None:
            state["last_alert"][kind] = datetime.now(timezone.utc).isoformat()
        return True
    except Exception as e:  # noqa: BLE001 — alerts must never crash the job
        log.warning("owner alert failed: %s", e)
        return False


# ---------- git ----------

def git(*args: str, cwd: Path = REPO, check: bool = True, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True,
                          encoding="utf-8", errors="replace", check=check, timeout=timeout)


def backup_private(message: str) -> None:
    """Commit and push _private/ (its own private repo). Best effort."""
    if not (PRIVATE / ".git").exists():
        log.info("private backup skipped: %s is not a git repo", PRIVATE)
        return
    try:
        git("add", "-A", cwd=PRIVATE)
        status = git("status", "--porcelain", cwd=PRIVATE).stdout.strip()
        if status:
            git("-c", "user.name=Trinity", "-c", "user.email=trinity@doaia.com",
                "commit", "-q", "-m", message, cwd=PRIVATE)
        git("push", "-q", "origin", "HEAD", cwd=PRIVATE, timeout=180)
        log.info("private backup pushed")
    except subprocess.CalledProcessError as e:
        log.warning("private backup failed: %s", (e.stderr or e.stdout or "")[:300])
    except subprocess.TimeoutExpired:
        log.warning("private backup timed out")


def prompt_file(name: str) -> str:
    path = PROMPTS_DIR / name
    text = read_text(path)
    if not text.strip():
        raise FileNotFoundError(f"missing prompt file {path}")
    return text


def fill(template: str, **values: str) -> str:
    """Replace {{name}} placeholders in ONE pass, so text that came from a reader
    (which may itself contain "{{...}}") is never re-scanned or expanded.
    Unknown placeholders stay visible on purpose."""
    return re.sub(r"\{\{(\w+)\}\}", lambda m: str(values[m.group(1)]) if m.group(1) in values else m.group(0),
                  template)

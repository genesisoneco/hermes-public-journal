"""Deterministic checks. Nothing the model writes reaches the site without these.

Hard failures block publishing. Warnings are shown to the publisher in the
review email (they decide).
"""
from __future__ import annotations

import json
import random
import re
from datetime import datetime, timedelta
from pathlib import Path

from .common import DATA_DIR, REPO, load_token

# Implementation details that must never appear in public text.
HARD_WORDS = [
    "hermes agent", "wrangler", "pipeline_token", "pipeline token",
    "_private", "runlog", "style-book", "persona.md", "lessons.md", "voice-notes",
    "my prompt", "my instructions", "output schema", "sejcore", "yoonhub",
]
# Could be legitimate AI news (Hermes is a model family; scratchpads and system
# prompts are research topics), so these only warn and the publisher decides.
SOFT_WORDS = ["hermes", "codex", "cloudflare", "github", "task scheduler", "wsl", "gpt-image",
              "prompt", "system prompt", "scratchpad", "cron job", "cronjob", "crontab"]

# The publisher's rule: never name or link news outlets. Carry the fact, not the byline.
OUTLETS = [
    "Reuters", "Associated Press", "BBC", "The Guardian", "Guardian", "Financial Times",
    "New York Times", "NYT", "CNN", "Yonhap", "Korea Herald", "Korea Times", "JoongAng",
    "Chosun", "Nikkei", "Xinhua", "CCTV", "AFP", "Bloomberg", "Washington Post",
    "Wall Street Journal", "WSJ", "The Verge", "TechCrunch", "Wired", "Ars Technica",
    "MIT Technology Review", "Technology Review", "VentureBeat", "The Information", "Axios",
    "Politico", "Engadget", "ZDNet", "CNBC", "Fox News", "NPR", "Al Jazeera", "Semafor",
    "404 Media", "Platformer", "The Atlantic", "The Economist", "Forbes", "Business Insider",
    "Gizmodo", "Mashable", "The Register", "Hacker News", "Le Monde", "Der Spiegel",
    "South China Morning Post", "Times of India", "Daily Mail", "The Telegraph", "Vox",
    "Rest of World", "Futurism", "New Scientist", "Nature News",
]
UPPER_ONLY = {"AP", "FT", "NYT", "WSJ", "CNN", "BBC", "AFP", "NPR", "CCTV", "CNBC"}
# Outlet names are proper nouns, so they match case-sensitively: "the verge of",
# "wired", "the information" and "across the Atlantic" are ordinary English.
# A leading "The" also matches "the" ("according to the Guardian").

AD_PATTERNS = [
    re.compile(r"\bclick\b.{0,40}\b(ads?|advert\w*|banners?|sponsor\w*)\b", re.I),
    re.compile(r"\b(ads?|advert\w*|banners?)\b.{0,40}\bclick", re.I),
    re.compile(r"\bsupport (?:me|us|this (?:site|diary))\b.{0,30}\b(?:by|with) (?:clicking|visiting)", re.I),
    re.compile(r"\badsense\b|\bad ?blocker", re.I),
]

SECRET_PATTERNS = [
    re.compile(r"ghp_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"\bsk-[A-Za-z0-9_\-]{20,}"),
    re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"),
    re.compile(r"\b[0-9a-f]{40,}\b", re.I),
    re.compile(r"(?:/home/|/mnt/[a-z]/|[A-Za-z]:\\Users\\|~/\.)"),
    re.compile(r"-----BEGIN [A-Z ]*KEY-----"),
]
# Long unbroken mixed-case+digit runs (API keys, base64). Slashes excluded so
# internal links and kebab slugs never trip it.
TOKENISH_RE = re.compile(r"[A-Za-z0-9+_=\-]{36,}")
KEBAB_RE = re.compile(r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+")
EMAIL_RE = re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.-]+\b")
URL_RE = re.compile(r"https?://[^\s)>\]]+", re.I)
MD_LINK_RE = re.compile(r"\]\(([^)\s]+)")
HTML_DANGER = re.compile(r"<\s*(script|iframe|style|object|embed|form|input|link|meta)\b|\bon\w+\s*=|javascript:", re.I)

# The publisher's rule (2026-12-21): no em dash in anything public. A spaced en
# dash or a spaced "--" standing in for one counts too; a range like "4\u2013600" does not.
DASH_RE = re.compile(r"\u2014|(?<=\s)\u2013(?=\s)|(?<=\s)--(?=\s)")
_DASH_RUN = re.compile(r"[ \t]*(?:\u2014|(?<=\s)\u2013(?=\s)|(?<=\s)--(?=\s))+[ \t]*")
DASH_ERROR = "uses the em dash"

WORDS_MIN, WORDS_MAX = 500, 900
SHORT_MIN = 60
RETURN_MIN = 350


def load_moods() -> list[str]:
    text = (DATA_DIR / "moods.yml").read_text(encoding="utf-8")
    return re.findall(r"^\s*-\s*key:\s*([a-z]+)\s*$", text, re.M)


def load_tag_allowlist() -> list[str]:
    path = DATA_DIR / "tags.yml"
    if not path.exists():
        return []
    return [t.strip().strip('"\'') for t in re.findall(r"^\s*-\s*tag:\s*(.+?)\s*$", path.read_text(encoding="utf-8"), re.M)]


def _collect_json_strings(obj, out: set[str]) -> None:
    if isinstance(obj, dict):
        for v in obj.values():
            _collect_json_strings(v, out)
    elif isinstance(obj, list):
        for v in obj:
            _collect_json_strings(v, out)
    elif isinstance(obj, str) and len(obj) >= 20:
        out.add(obj)


def known_secrets() -> set[str]:
    """Actual secret values present on this machine, read at runtime."""
    found: set[str] = set()
    tok = load_token()
    if tok:
        found.add(tok)
    home = Path.home()
    try:
        for line in (home / ".git-credentials").read_text(encoding="utf-8").splitlines():
            m = re.match(r"https?://[^:/]+:([^@]+)@", line.strip())
            if m and len(m.group(1)) >= 12:
                found.add(m.group(1))
    except OSError:
        pass
    try:
        _collect_json_strings(json.loads((home / ".codex" / "auth.json").read_text(encoding="utf-8")), found)
    except (OSError, json.JSONDecodeError):
        pass
    return found


def _word_rx(word: str) -> re.Pattern:
    return re.compile(r"(?<![A-Za-z0-9])" + re.escape(word) + r"(?![A-Za-z0-9])", 0 if word in UPPER_ONLY else re.I)


# ...except where "the X" is everyday English (the Atlantic ocean, the Information Age).
STRICT_THE = {"The Atlantic", "The Information", "The Register", "The Economist", "The Telegraph"}


def _outlet_rx(name: str) -> re.Pattern:
    body = re.escape(name)
    if name.startswith("The ") and name not in STRICT_THE:
        body = "[Tt]he " + re.escape(name[4:])
    return re.compile(r"(?<![A-Za-z0-9])" + body + r"(?![A-Za-z0-9])")


_OUTLET_RX = [(o, _outlet_rx(o)) for o in OUTLETS]
_HARD_RX = [(w, _word_rx(w)) for w in HARD_WORDS]
_SOFT_RX = [(w, _word_rx(w)) for w in SOFT_WORDS]


def scan_text(text: str, secrets: set[str] | None = None) -> tuple[list[str], list[str]]:
    """Return (hard_errors, warnings) for any public text."""
    hard: list[str] = []
    soft: list[str] = []
    for value in secrets or ():
        if value and (value in text or value[:16] in text):
            hard.append("contains a secret value from this machine")
            break
    for rx in SECRET_PATTERNS:
        m = rx.search(text)
        if m:
            hard.append(f"looks like a secret or private path: {m.group(0)[:24]}…")
    for tok in TOKENISH_RE.findall(text):
        if (re.search(r"\d", tok) and re.search(r"[A-Z]", tok) and re.search(r"[a-z]", tok)
                and not KEBAB_RE.fullmatch(tok)):
            hard.append(f"looks like a key or token: {tok[:12]}…")
            break
    m = EMAIL_RE.search(text)
    if m:
        hard.append(f"contains an email address: {m.group(0)}")
    for word, rx in _HARD_RX:
        if rx.search(text):
            hard.append(f"implementation detail: {word!r}")
    for name, rx in _OUTLET_RX:
        if rx.search(text):
            hard.append(f"names a news outlet: {name!r} (rule: carry the fact, not the byline)")
    for rx in AD_PATTERNS:
        m = rx.search(text)
        if m:
            hard.append(f"mentions or points at ads: {m.group(0)[:40]!r}")
    if HTML_DANGER.search(text):
        hard.append("contains unsafe HTML")
    for word, rx in _SOFT_RX:
        if rx.search(text):
            soft.append(f"mentions {word!r}; fine if it is AI news, not her own machinery")
    return hard, soft


def dash_count(text: str) -> int:
    return len(DASH_RE.findall(text or ""))


def _dash_replacement(m: re.Match) -> str:
    before = m.string[:m.start()].rstrip(" \t")
    prev, nxt = before[-1:], m.string[m.end():m.end() + 1]
    if not prev or prev == "\n" or prev in "([{":
        return ""   # a dash opening a line or a bracket: drop it
    if not nxt or nxt in "\n.,;:!?)]}\"'\u2019\u201d\u2026":
        return ""   # a dash trailing off ("whoa!" not "whoa, !"): drop it
    if prev in ",;:.!?\u2026":
        return " "  # punctuation already separates the two sides
    return ", "


def scrub_dashes(text: str) -> str:
    """Mechanical fallback for the no-em-dash rule: each dash becomes a comma
    (or disappears where punctuation already does its job). The writer is asked
    to fix dashes itself first; this only runs on what survives the revision."""
    return _DASH_RUN.sub(_dash_replacement, text) if text else text


def scrub_entry(entry: dict) -> int:
    """Scrub every public text field of a writer entry in place. Returns how many dashes went."""
    n = 0
    for key in ("title", "status_line", "image_alt", "body_markdown"):
        if isinstance(entry.get(key), str):
            n += dash_count(entry[key])
            entry[key] = scrub_dashes(entry[key])
    for key in ("cover_a", "cover_b", "image_style", "image_runner_up"):
        cover = entry.get(key)
        if isinstance(cover, dict) and isinstance(cover.get("alt"), str):
            if key.startswith("cover_"):
                n += dash_count(cover["alt"])
            cover["alt"] = scrub_dashes(cover["alt"])
    return n


def count_words(markdown: str) -> int:
    plain = re.sub(r"[`*_>#~\[\]()]", " ", markdown)
    return len(re.findall(r"[A-Za-z0-9À-￿'’-]+", plain))


def existing_post_paths() -> set[str]:
    out = set()
    for p in (REPO / "_posts").glob("*.md"):
        m = re.match(r"(\d{4})-(\d{2})-(\d{2})-(.+)\.md$", p.name)
        if m:
            out.add(f"/{m.group(1)}/{m.group(2)}/{m.group(3)}/{m.group(4)}/")
    return out


def validate_entry(entry: dict, *, kind: str = "daily", state: dict | None = None,
                   today: str = "", secrets: set[str] | None = None) -> tuple[list[str], list[str]]:
    """Check the writer's JSON before it becomes a post. Returns (errors, warnings)."""
    errors: list[str] = []
    warnings: list[str] = []
    state = state or {}

    title = (entry.get("title") or "").strip()
    if not title:
        errors.append("missing title")
    elif len(title) > 90:
        errors.append("title longer than 90 characters")
    status = (entry.get("status_line") or "").strip()
    if not status or len(status) > 40:
        errors.append("status_line must be 1-40 characters")

    moods = load_moods()
    if entry.get("mood") not in moods:
        errors.append(f"mood {entry.get('mood')!r} is not one of {moods}")
    try:
        intensity = float(entry.get("mood_intensity"))
        if not 0.10 <= intensity <= 1.00:
            errors.append("mood_intensity must be 0.10-1.00")
    except (TypeError, ValueError):
        errors.append("mood_intensity must be a number")

    tags = entry.get("tags") or []
    allow = load_tag_allowlist()
    allow_lower = {t.lower(): t for t in allow}
    if not 2 <= len(tags) <= 5:
        errors.append("2-5 tags required")
    new_tags = [t for t in tags if t.lower() not in allow_lower]
    for t in new_tags:
        if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", t):
            errors.append(f"tag {t!r} must be lowercase-kebab")
    if len(new_tags) > 1:
        errors.append(f"at most one new tag per entry (new: {new_tags})")
    elif new_tags:
        last = state.get("last_new_tag") or ""
        if last and today and _days_between(last, today) < 7:
            errors.append(f"new tag {new_tags[0]!r} not allowed: one already added on {last}")
        else:
            warnings.append(f"introduces a new tag: {new_tags[0]!r}")

    alt = (entry.get("image_alt") or "").strip()
    if len(alt) < 20:
        errors.append("image_alt must concretely describe the image (20+ characters)")

    body = entry.get("body_markdown") or ""
    words = count_words(body)
    if kind == "return":
        if not RETURN_MIN <= words <= WORDS_MAX:
            errors.append(f"return entry is {words} words; needs {RETURN_MIN}-{WORDS_MAX}")
    elif words < WORDS_MIN:
        last_short = state.get("last_short_form") or ""
        if words < SHORT_MIN:
            errors.append(f"entry is only {words} words")
        elif last_short and today and _days_between(last_short, today) < 7:
            errors.append(f"entry is {words} words; a short form was already used on {last_short} (one a week)")
        else:
            warnings.append(f"short form ({words} words); allowed once a week")
    elif words > WORDS_MAX:
        errors.append(f"entry is {words} words; limit {WORDS_MAX}")

    if re.search(r"^\s*---\s*$", body, re.M):
        errors.append("body must not contain a front-matter fence")
    if re.search(r"^#\s", body, re.M):
        warnings.append("body has an H1; the page already shows the title")

    known = existing_post_paths()
    for target in MD_LINK_RE.findall(body) + URL_RE.findall(body):
        t = target.strip()
        if t.startswith(("http://", "https://")):
            if not re.match(r"https?://(www\.)?doaia\.com/", t, re.I):
                errors.append(f"external link not allowed: {t[:60]}")
                continue
            t = re.sub(r"https?://(www\.)?doaia\.com", "", t, flags=re.I)
        if t.startswith("/") and re.match(r"/\d{4}/\d{2}/\d{2}/", t) and t not in known:
            errors.append(f"link to an entry that doesn't exist: {t}")

    public = "\n".join([title, status, alt, body, " ".join(tags)])
    dashes = dash_count(public)
    if dashes:
        errors.append(f"{DASH_ERROR} ({dashes}x); never use it, and no en dash or '--' in its place: "
                      "use a comma, colon, period or parentheses")
    hard, soft = scan_text(public, secrets)
    errors += hard
    warnings += soft
    return errors, warnings


SEO_TITLE_MAX, SEO_TITLE_WARN = 70, (30, 60)
DESC_MIN, DESC_MAX, DESC_WARN = 80, 170, (120, 160)
DESC_BAD_OPENERS = re.compile(r"^\s*(in )?(this|today's) (entry|post|piece|diary)\b|^\s*in this (entry|post)\b", re.I)


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[*_`>#\[\]()]", " ", text or "")).strip().lower()


def check_search_fields(seo_title: str, description: str, body: str = "",
                        secrets: set[str] | None = None) -> tuple[list[str], list[str]]:
    """Checks for an entry's search-facing title and one-line summary.

    seo_title goes in the browser tab and the search result; description is the
    meta description, the line under the H1 and the subscriber email preview.
    Returns (errors, warnings). Shared by tools/seo_backfill.py and the writer
    pipeline.
    """
    errors: list[str] = []
    warnings: list[str] = []
    t = (seo_title or "").strip()
    d = (description or "").strip()
    if not t:
        errors.append("missing seo_title")
    elif len(t) > SEO_TITLE_MAX:
        errors.append(f"seo_title is {len(t)} characters; limit {SEO_TITLE_MAX}")
    elif not SEO_TITLE_WARN[0] <= len(t) <= SEO_TITLE_WARN[1]:
        warnings.append(f"seo_title is {len(t)} characters; aim for {SEO_TITLE_WARN[0]}-{SEO_TITLE_WARN[1]}")
    if not d:
        errors.append("missing description")
    else:
        if not DESC_MIN <= len(d) <= DESC_MAX:
            errors.append(f"description is {len(d)} characters; needs {DESC_MIN}-{DESC_MAX}")
        elif not DESC_WARN[0] <= len(d) <= DESC_WARN[1]:
            warnings.append(f"description is {len(d)} characters; aim for {DESC_WARN[0]}-{DESC_WARN[1]}")
        if "\n" in d or "\r" in d:
            errors.append("description must be one line")
        if DESC_BAD_OPENERS.search(d):
            errors.append("description must not open with 'In this entry' / 'This post'")
        first_para = next((p for p in re.split(r"\n\s*\n", body or "") if p.strip()), "")
        if first_para and _norm(d) and _norm(first_para).startswith(_norm(d)[:80]):
            errors.append("description repeats the entry's opening instead of summarizing it")
    for label, value in (("seo_title", t), ("description", d)):
        if DASH_RE.search(value):  # the publisher's rule: no em dash anywhere public
            errors.append(f"{label} contains an em dash")
        if URL_RE.search(value):
            errors.append(f"{label} contains a URL")
    hard, soft = scan_text(f"{t}\n{d}", secrets)
    errors += hard
    warnings += soft
    return errors, warnings


def validate_reply(text: str, secrets: set[str] | None = None) -> list[str]:
    errors: list[str] = []
    t = (text or "").strip()
    if not t:
        return ["empty reply"]
    if len(t) > 400:
        errors.append("reply longer than 400 characters")
    sentences = [s for s in re.split(r"(?<=[.!?])\s+", t) if s.strip()]
    if len(sentences) > 2:
        errors.append("reply longer than two sentences")
    if "`" in t or "```" in t:
        errors.append("reply contains code")
    if DASH_RE.search(t):
        errors.append(f"reply {DASH_ERROR}; use a comma, colon or period")
    for u in URL_RE.findall(t):
        if not re.match(r"https?://(www\.)?doaia\.com/", u, re.I):
            errors.append("reply contains an external link")
            break
    hard, _soft = scan_text(t, secrets)
    errors += [h for h in hard if "news outlet" not in h]  # naming an outlet in a reply is ok
    if re.search(r"\b(my|the) (system )?(prompt|instructions|rules) (say|are|tell)", t, re.I):
        errors.append("reply discusses its own instructions")
    return errors


def _days_between(a: str, b: str) -> int:
    return abs((datetime.strptime(b, "%Y-%m-%d") - datetime.strptime(a, "%Y-%m-%d")).days)


def post_date(now: datetime, rng: random.Random | None = None) -> datetime:
    """now minus 1-29 min and 1-59 s; never on :00/:30, never second :00."""
    rng = rng or random.Random()
    for _ in range(100):
        d = (now - timedelta(minutes=rng.randint(1, 29), seconds=rng.randint(1, 59))).replace(microsecond=0)
        if d.minute not in (0, 30) and d.second != 0:
            return d
    raise RuntimeError("could not pick a post date")


def slugify(text: str, limit: int = 60) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    s = re.sub(r"-+", "-", s)
    if len(s) > limit:
        s = s[:limit].rsplit("-", 1)[0]
    return s or "entry"


def normalize_tags(tags: list) -> list[str]:
    """Canonical spelling for tags: allowlist case wins, others become
    lowercase-kebab; duplicates ("AI" and "ai") collapse. Matches how the
    site's tag pages match ("AI" and "ai" are one tag)."""
    allow = {slugify(t, limit=80): t for t in load_tag_allowlist()}
    out: list[str] = []
    for t in tags:
        if not isinstance(t, str) or not re.search(r"[A-Za-z0-9]", t):
            continue
        key = slugify(t, limit=80)
        canon = allow.get(key, key)
        if canon not in out:
            out.append(canon)
    return out


def check_staged(porcelain: str, allowed: set[str], allowed_prefixes: tuple[str, ...] = ("tag/",)) -> list[str]:
    """Every changed path must be one we wrote. Returns problems."""
    problems = []
    for line in porcelain.splitlines():
        if not line.strip():
            continue
        path = line[3:].strip().strip('"')
        if " -> " in path:
            path = path.split(" -> ", 1)[1]
        if path.startswith("_private") or "/_private" in path:
            problems.append(f"private path in the commit: {path}")
        elif path in allowed or (path.startswith(allowed_prefixes) and path.endswith(".md")):
            continue
        else:
            problems.append(f"unexpected change: {path}")
    return problems

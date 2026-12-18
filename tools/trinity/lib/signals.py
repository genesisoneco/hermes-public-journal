"""Reader signals for the weekly review: real-browser page views and newsletter growth.

The Worker's GET /api/admin/analytics reads Cloudflare Web Analytics and drops our
own Playwright runs (ChromeHeadless) and crawlers. What's left is still small,
sampled and includes the publisher's own visits, so Trinity gets it as a weak
hint, and as "ignore it" until a post clears MIN_POST_VIEWS.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from . import posts
from .common import ApiError, api, log, now_kst

# 7, not longer: on longer windows Cloudflare samples so hard that pages with a
# few views vanish (checked 2026-12-18: 3 real views at 7 days, 0 at 14 and 28).
WINDOW_DAYS = 7
MIN_POST_VIEWS = 30   # below this for every post, page views are noise
POST_DAYS = 28        # posts published in the last N days get a row (views are this week's)


def fetch() -> tuple[dict | None, list[dict] | None]:
    """(analytics, subscribers); either is None when unavailable. Never raises."""
    analytics = subscribers = None
    try:
        analytics = api("GET", f"/api/admin/analytics?days={WINDOW_DAYS}")
    except ApiError as e:
        log.info("analytics unavailable: %s", e)
    try:
        subscribers = api("GET", "/api/admin/subscribers").get("subscribers", [])
    except ApiError as e:
        log.info("subscribers unavailable: %s", e)
    return analytics, subscribers


def _parse_ts(s: str | None) -> datetime | None:
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None


def subscriber_counts(subs: list[dict] | None, now: datetime, days: int = 7) -> dict | None:
    if subs is None:
        return None
    since = now - timedelta(days=days)
    confirmed = [s for s in subs if s.get("status") == "confirmed"]
    new = [s for s in confirmed if (_parse_ts(s.get("confirmed_at")) or datetime.min.replace(tzinfo=timezone.utc)) >= since]
    left = [s for s in subs if s.get("status") == "unsubscribed"
            and (_parse_ts(s.get("updated_at")) or datetime.min.replace(tzinfo=timezone.utc)) >= since]
    return {"confirmed": len(confirmed), "new": len(new), "left": len(left)}


def post_rows(analytics: dict, post_list: list[tuple[str, str, str]], today: str) -> list[dict]:
    """post_list: (date, title, url) for recent posts. Returns rows with views."""
    by_path = {p.get("path"): p for p in analytics.get("pages", [])}
    t = datetime.strptime(today, "%Y-%m-%d")
    rows = []
    for date, title, url in post_list:
        hit = by_path.get(url, {})
        live = max((t - datetime.strptime(date, "%Y-%m-%d")).days, 0) + 1
        rows.append({"date": date, "title": title, "url": url, "views": int(hit.get("views", 0)),
                     "visits": int(hit.get("visits", 0)), "days_live": live,
                     "days_counted": min(live, int(analytics.get("days") or WINDOW_DAYS))})
    return rows


def recent_posts(days: int = POST_DAYS) -> list[tuple[str, str, str]]:
    since = (now_kst() - timedelta(days=days)).strftime("%Y-%m-%d")
    out = []
    for p in posts.all_posts():
        if p.name[:10] < since:
            continue
        front, _ = posts.parse_front(p.read_text(encoding="utf-8", errors="replace"))
        out.append((p.name[:10], str(front.get("title") or p.stem), posts.post_url(p)))
    return out


def render(analytics: dict | None, subs: dict | None, rows: list[dict]) -> tuple[str, str]:
    """(block for Trinity's prompt, block for the owner's report)."""
    lines: list[str] = []
    if not analytics or not analytics.get("available"):
        reason = (analytics or {}).get("reason", "unreachable")
        lines.append(f"Page views: not available this week ({reason}).")
        enough = False
    else:
        enough = any(r["views"] >= MIN_POST_VIEWS for r in rows)
        lines.append(f"Page views, last {analytics.get('days')} days, real browsers only "
                     f"({analytics.get('real_pageloads', 0)} real page loads site-wide; "
                     f"{analytics.get('excluded_pageloads', 0)} from test bots and crawlers removed). "
                     "Counts are sampled estimates and include the editor's own visits.")
        if rows:
            for r in sorted(rows, key=lambda r: r["date"]):
                lines.append(f"- {r['date']} {r['title']}: {r['views']} views this week "
                             f"({r['days_counted']} of its {r['days_live']} days live counted)")
        else:
            lines.append("- (no posts in the last four weeks)")
        refs = [f"{x['host']} {x['views']}" for x in analytics.get("referrers", [])[:6]]
        if refs:
            lines.append("Where readers came from: " + ", ".join(refs))
    if subs is not None:
        lines.append(f"Newsletter: {subs['confirmed']} confirmed subscribers "
                     f"(+{subs['new']} new, -{subs['left']} left this week).")
    owner = "\n".join(lines)

    if enough:
        guide = ("HOW TO USE THIS: a weak hint, nothing more. Your editor's notes outweigh it. "
                 "Notice which subjects and openings drew readers, but never chase clicks: "
                 "no bait titles, no shock, no changing your voice for numbers.")
    else:
        guide = (f"HOW TO USE THIS: no post has {MIN_POST_VIEWS}+ real views yet, so there is too little "
                 "traffic to learn from. Ignore the page views this week; do not change anything "
                 "because of them, and do not mention them in your files.")
    return owner + "\n" + guide, owner


def build() -> tuple[str, str]:
    """Fetch and render. Never raises: a broken signal must not break the weekly review."""
    try:
        analytics, subs = fetch()
        rows = post_rows(analytics, recent_posts(), now_kst().strftime("%Y-%m-%d")) \
            if analytics and analytics.get("available") else []
        return render(analytics, subscriber_counts(subs, datetime.now(timezone.utc)), rows)
    except Exception as e:  # noqa: BLE001
        log.warning("reader signals failed: %s", e)
        return "(Reader signals unavailable this week. Ignore page views.)", f"Reader signals failed: {e}"

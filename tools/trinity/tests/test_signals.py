"""Reader signals for the weekly review (lib/signals.py).

    python3 -m unittest discover -s tools/trinity/tests -v
"""
from __future__ import annotations

import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))  # tools/trinity -> `lib`

from lib import signals  # noqa: E402
from lib.common import ApiError  # noqa: E402

NOW = datetime(2026, 12, 20, 1, 0, tzinfo=timezone.utc)
POSTS = [("2026-12-17", "Draft 9,000", "/2026/12/17/draft-9000/"),
         ("2026-12-18", "When the Job Comes Back", "/2026/12/18/when-the-job-comes-back/")]


def analytics(**pages) -> dict:
    return {"available": True, "days": 7, "real_pageloads": 140, "excluded_pageloads": 760,
            "pages": [{"path": p, "views": v, "visits": v} for p, v in pages.items()],
            "referrers": [{"host": "(direct or email)", "views": 120}, {"host": "com.google.android.gm", "views": 2}]}


class SignalsTest(unittest.TestCase):
    def test_post_rows_match_urls_and_count_days_live(self):
        rows = signals.post_rows(analytics(**{"/2026/12/17/draft-9000/": 3}), POSTS, "2026-12-20")
        self.assertEqual([(r["title"], r["views"], r["days_live"], r["days_counted"]) for r in rows],
                         [("Draft 9,000", 3, 4, 4), ("When the Job Comes Back", 0, 3, 3)])
        old = signals.post_rows(analytics(), [("2026-12-01", "Old", "/2026/12/01/old/")], "2026-12-20")
        self.assertEqual((old[0]["days_live"], old[0]["days_counted"]), (20, 7))

    def test_low_traffic_tells_trinity_to_ignore_views(self):
        rows = signals.post_rows(analytics(**{"/2026/12/17/draft-9000/": 3}), POSTS, "2026-12-20")
        prompt, owner = signals.render(analytics(), {"confirmed": 1, "new": 0, "left": 0}, rows)
        self.assertIn("Draft 9,000: 3 views this week (4 of its 4 days live counted)", owner)
        self.assertIn("760 from test bots and crawlers removed", owner)
        self.assertIn("Newsletter: 1 confirmed subscribers (+0 new, -0 left this week)", owner)
        self.assertIn("too little traffic to learn from", prompt)
        self.assertIn("Ignore the page views", prompt)
        self.assertNotIn("too little traffic", owner)  # the owner sees numbers, not Trinity's instructions

    def test_enough_traffic_gives_a_weak_hint_and_forbids_clickbait(self):
        rows = signals.post_rows(analytics(**{"/2026/12/17/draft-9000/": signals.MIN_POST_VIEWS}), POSTS, "2026-12-20")
        prompt, _ = signals.render(analytics(), None, rows)
        self.assertIn("weak hint", prompt)
        self.assertIn("never chase clicks", prompt)
        self.assertNotIn("Ignore the page views", prompt)

    def test_unavailable_analytics_is_said_plainly(self):
        for a in (None, {"available": False, "reason": "not_configured"}):
            prompt, owner = signals.render(a, None, [])
            self.assertIn("Page views: not available this week", owner)
            self.assertIn("Ignore the page views", prompt)

    def test_subscriber_counts_never_expose_emails(self):
        subs = [
            {"email": "a@example.com", "status": "confirmed", "confirmed_at": "2026-12-18T10:00:00Z"},
            {"email": "b@example.com", "status": "confirmed", "confirmed_at": "2026-11-01T10:00:00Z"},
            {"email": "c@example.com", "status": "pending"},
            {"email": "d@example.com", "status": "unsubscribed", "updated_at": "2026-12-19T00:00:00Z"},
            {"email": "e@example.com", "status": "confirmed"},  # old record without confirmed_at
        ]
        counts = signals.subscriber_counts(subs, NOW)
        self.assertEqual(counts, {"confirmed": 3, "new": 1, "left": 1})
        prompt, owner = signals.render(analytics(), counts, [])
        self.assertNotIn("@", prompt + owner)
        self.assertIsNone(signals.subscriber_counts(None, NOW))

    def test_build_never_raises(self):
        with mock.patch.object(signals, "api", side_effect=ApiError(0, "network: down")):
            prompt, owner = signals.build()
        self.assertIn("not available", owner)
        self.assertIn("Ignore the page views", prompt)
        with mock.patch.object(signals, "fetch", side_effect=RuntimeError("boom")):
            prompt, owner = signals.build()
        self.assertIn("Ignore page views", prompt)
        self.assertIn("boom", owner)


if __name__ == "__main__":
    unittest.main()

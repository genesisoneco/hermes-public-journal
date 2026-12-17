"""Crash alerts: tools/trinity/run.py and the publish follow-up steps.

    python3 -m unittest discover -s tools/trinity/tests -v
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
TRINITY = HERE.parent
sys.path.insert(0, str(TRINITY))

spec = importlib.util.spec_from_file_location("trinity_run", TRINITY / "run.py")
run = importlib.util.module_from_spec(spec)
spec.loader.exec_module(run)

TOKEN = "tok_" + "s3cr3t" * 6


class Launcher(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="trinity-run-test-"))
        self.sent: list[tuple[str, str]] = []
        self.patches = [
            mock.patch.object(run, "COOLDOWN_FILE", self.tmp / "crash-alerts.json"),
            mock.patch.object(run, "send_alert", side_effect=lambda s, t: self.sent.append((s, t)) or True),
            mock.patch.object(run, "load_token", return_value=TOKEN),
            mock.patch.dict(os.environ, {"TRINITY_CRASH_TEST": ""}),
            mock.patch.object(sys, "stderr", io.StringIO()),  # the launcher prints tracebacks there
        ]
        for p in self.patches:
            p.start()
        self.saved_argv, self.saved_path = sys.argv[:], sys.path[:]

    def tearDown(self):
        for p in self.patches:
            p.stop()
        sys.argv, sys.path[:] = self.saved_argv, self.saved_path

    def job(self, code: str) -> str:
        path = self.tmp / "fakejob.py"
        path.write_text(code, encoding="utf-8")
        run.JOBS["fake"] = path
        self.addCleanup(run.JOBS.pop, "fake", None)
        return "fake"

    def test_crash_is_emailed_once_and_redacted(self):
        name = self.job(f"def go():\n    raise ValueError('bad thing; Bearer {TOKEN} leaked {TOKEN}')\n"
                        "if __name__ == '__main__':\n    go()\n")
        self.assertEqual(run.main(["run.py", name]), 1)
        self.assertEqual(len(self.sent), 1)
        subject, text = self.sent[0]
        self.assertEqual(subject, "Trinity fake crashed: ValueError")
        self.assertIn("ValueError: bad thing", text)
        self.assertIn("Traceback", text)
        self.assertNotIn(TOKEN, text)
        self.assertIn("[redacted]", text)
        # Same crash again inside the cooldown: not emailed twice.
        self.assertEqual(run.main(["run.py", name]), 1)
        self.assertEqual(len(self.sent), 1)

    def test_cooldown_expires(self):
        name = self.job("raise KeyError('x')\n")
        self.assertEqual(run.main(["run.py", name]), 1)
        data = json.loads(run.COOLDOWN_FILE.read_text(encoding="utf-8"))
        old = (datetime.now(timezone.utc) - timedelta(hours=7)).isoformat()
        run.COOLDOWN_FILE.write_text(json.dumps({k: old for k in data}), encoding="utf-8")
        self.assertEqual(run.main(["run.py", name]), 1)
        self.assertEqual(len(self.sent), 2)

    def test_a_different_crash_is_not_suppressed(self):
        a = self.job("raise KeyError('x')\n")
        run.main(["run.py", a])
        self.job("x = 1\nraise TypeError('y')\n")
        run.main(["run.py", "fake"])
        self.assertEqual([s for s, _ in self.sent],
                         ["Trinity fake crashed: KeyError", "Trinity fake crashed: TypeError"])

    def test_handled_outcomes_pass_through_silently(self):
        for code, want in [("import sys\nsys.exit(0)\n", 0), ("import sys\nsys.exit(1)\n", 1),
                           ("import sys\nsys.exit()\n", 0), ("raise SystemExit('Post not found')\n", 1),
                           ("x = 1\n", 0)]:
            self.assertEqual(run.main(["run.py", self.job(code)]), want, code)
        self.assertEqual(self.sent, [])

    def test_broken_import_is_caught(self):
        name = self.job("import module_that_does_not_exist_xyz\n")
        self.assertEqual(run.main(["run.py", name]), 1)
        self.assertEqual(self.sent[0][0], "Trinity fake crashed: ModuleNotFoundError")

    def test_job_args_and_path_match_a_direct_run(self):
        out = self.tmp / "seen.json"
        name = self.job("import sys, json\n"
                        f"with open({str(out)!r}, 'w') as f: json.dump({{'argv': sys.argv, 'path0': sys.path[0]}}, f)\n")
        self.assertEqual(run.main(["run.py", name, "--dry-run", "--kind", "daily"]), 0)
        seen = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(seen["argv"][1:], ["--dry-run", "--kind", "daily"])
        self.assertEqual(Path(seen["path0"]), self.tmp)

    def test_unknown_job_is_refused(self):
        self.assertEqual(run.main(["run.py", "rm -rf"]), 2)
        self.assertEqual(run.main(["run.py"]), 2)
        self.assertEqual(self.sent, [])

    def test_self_test_sends_without_running_the_job(self):
        marker = self.tmp / "ran"
        name = self.job(f"with open({str(marker)!r}, 'w') as f: f.write('x')\n")
        with mock.patch.dict(os.environ, {"TRINITY_CRASH_TEST": "1"}):
            self.assertEqual(run.main(["run.py", name]), 1)
        self.assertFalse(marker.exists())
        self.assertIn("self-test", self.sent[0][1])

    def test_failed_send_is_retried_next_time(self):
        name = self.job("raise KeyError('x')\n")
        with mock.patch.object(run, "send_alert", return_value=False):
            run.main(["run.py", name])
        self.assertFalse(run.COOLDOWN_FILE.exists())  # nothing recorded, so the next crash still emails
        run.main(["run.py", name])
        self.assertEqual(len(self.sent), 1)

    def test_real_jobs_exist(self):
        for name, path in run.JOBS.items():
            if name != "fake":
                self.assertTrue(path.exists(), path)


class PublishSteps(unittest.TestCase):
    def setUp(self):
        import publish  # noqa: PLC0415 — needs sys.path set above
        self.publish = publish
        self.alerts: list[tuple[str, str]] = []
        p = mock.patch.object(publish, "notify_owner", side_effect=lambda s, t, **k: self.alerts.append((s, t)) or True)
        p.start()
        self.addCleanup(p.stop)

    def fake_run(self, rc=0, out="", exc=None):
        def _run(*a, **k):
            if exc:
                raise exc
            return mock.Mock(returncode=rc, stdout=out, stderr="")
        return mock.patch.object(self.publish.subprocess, "run", side_effect=_run)

    def test_failed_step_is_emailed_with_a_fix(self):
        with self.fake_run(rc=1, out="digest send reported failures: sent=0 failed=1"):
            self.publish.run_tool(["tools/notify_subscribers.py", "--post", "_posts/x.md"], post="_posts/x.md")
        self.assertEqual(len(self.alerts), 1)
        subject, text = self.alerts[0]
        self.assertIn("notify_subscribers.py", subject)
        self.assertIn("failed=1", text)
        self.assertIn("python3 tools/notify_subscribers.py --post _posts/x.md", text)
        self.assertIn("--force resends to every subscriber", text)

    def test_ok_step_and_silenced_step_send_nothing(self):
        with self.fake_run(rc=0):
            self.publish.run_tool(["tools/habitat_brief.py"])
        with self.fake_run(rc=1):
            self.publish.run_tool(["tools/trinity/run.py", "daily"], alert=False)
        self.assertEqual(self.alerts, [])

    def test_timeout_is_emailed(self):
        import subprocess  # noqa: PLC0415
        with self.fake_run(exc=subprocess.TimeoutExpired("x", 5)):
            self.publish.run_tool(["tools/ensure_tag_pages.py"], timeout=5)
        self.assertIn("did not finish within 5 seconds", self.alerts[0][1])


if __name__ == "__main__":
    unittest.main()

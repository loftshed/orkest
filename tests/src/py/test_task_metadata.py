"""Task categorization is independent of routing and never derives labels from user text."""

import contextlib
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src/py"))
import run_agent as runner  # noqa: E402


class TaskMetadataTests(unittest.TestCase):
    def test_route_and_category_can_differ(self):
        args = runner.parse_args(["--brief", "-", "--route", "gemini", "--task-archetype", "web-research"])
        self.assertEqual(runner.task_metadata(args), {"route": "gemini", "task_archetype": "web-research"})

    def test_legacy_route_and_no_route(self):
        self.assertEqual(runner.task_metadata(runner.parse_args(["--brief", "-"])), {})
        args = runner.parse_args(["--brief", "-", "--route", "implementation"])
        self.assertEqual(runner.task_metadata(args)["task_archetype"], "implementation")

    def test_invalid_category_is_rejected(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            runner.parse_args(["--brief", "-", "--task-archetype", "long free text"])

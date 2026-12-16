"""Exercise public dispatch boundaries with temporary repositories and no executors."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src/py"))
import run_agent as runner  # noqa: E402


class ScopeBoundaryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "repo"
        self.root.mkdir()
        (self.root / "src").mkdir()
        (self.root / "sibling").mkdir()
        (self.root / "src" / "alias").symlink_to(self.root / "sibling", target_is_directory=True)
        (self.root / "outside").symlink_to(self.root.parent, target_is_directory=True)
        self.renderer = runner.brief_renderer_module()
        self.spec = {
            "repository_root": str(self.root),
            "objective": "Check dispatch boundaries",
            "current_state": "Fixture",
            "pre_existing_changes": [],
            "plan": ["Check boundaries"],
            "allow_paths": ["."],
            "track_paths": [],
            "development_checks": [],
            "acceptance_criteria": ["Refuse unsafe paths"],
        }

    def test_ceiling_must_be_explicit_and_resolvable_inside_the_repository(self):
        for value in ([], [""], ["outside/child"], ["src/alias/child"]):
            with self.subTest(value=value), self.assertRaises(self.renderer.BriefSpecError):
                self.renderer.validate_spec({**self.spec, "user_scope": value})
        valid = self.renderer.validate_spec({**self.spec, "user_scope": ["src/new/file"]})
        self.assertEqual(valid["allow_paths"], ["src/new/file"])

    def test_plain_brief_cannot_write_to_a_sibling_through_an_alias(self):
        args = runner.parse_args(
            ["--cwd", str(self.root), "--brief", "-", "--allow-path", "src/alias/file", "--user-scope", "src"]
        )
        with self.assertRaises(runner.RunnerError):
            runner.validated_run_options(args)

    def test_malformed_prior_authority_cannot_be_treated_as_unrestricted(self):
        path = self.root / "prior.json"
        args = runner.parse_args(["--brief", "-", "--resume-result", str(path), "--session", "session"])
        for value in ([], [123], [".."], "src"):
            path.write_text(json.dumps({"user_scope": value}))
            with self.subTest(value=value), self.assertRaises(runner.RunnerError):
                runner.resume_user_scope(args)

    def test_correction_respects_the_narrowest_stored_authority(self):
        coordinator = runner.bundled_module("coordinator")
        work = {"task_spec": {"user_scope": ["src/module"]}}
        state = {"task_spec": {"user_scope": ["src", "tests"]}}
        self.assertEqual(coordinator.inherited_user_scope({"user_scope": ["."]}, work, state), ["src/module"])
        for invalid in ([], ["outside"], "src"):
            with self.subTest(invalid=invalid), self.assertRaises(coordinator.CoordinationError):
                coordinator.inherited_user_scope({"user_scope": invalid}, work, state)

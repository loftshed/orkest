from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[3] / "src/py"


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


RENDERER = load_module("user_scope_renderer", SCRIPTS / "render_brief.py")
RUNNER = load_module("user_scope_runner", SCRIPTS / "run_agent.py")
SUPPORT = RUNNER.bundled_module("execution_support")


def brief_spec() -> dict[str, object]:
    return {
        "objective": "Add the bounded implementation.",
        "repository_root": "/tmp/example-repository",
        "current_state": "The focused test exposes the missing behavior.",
        "pre_existing_changes": [],
        "plan": ["Implement the focused change.", "Add a regression test."],
        "allow_paths": ["src", "tests"],
        "track_paths": ["plans/generated-handoff.md"],
        "development_checks": ["python3 -m unittest tests.test_jobs"],
        "acceptance_criteria": ["The regression test passes."],
    }


class UserScopeSpecTests(unittest.TestCase):
    def test_user_scope_limits_allow_and_track_paths_without_granting_more(self) -> None:
        spec = brief_spec()
        spec["user_scope"] = ["src", "outside"]
        validated = RENDERER.validate_spec(spec)
        self.assertEqual(validated["user_scope"], ["src", "outside"])
        self.assertEqual(validated["allow_paths"], ["src"])
        self.assertEqual(validated["track_paths"], [])
        self.assertEqual(validated["effective_scope"], ["src"])
        rendered = RENDERER.render_brief(spec)
        self.assertIn("User scope ceiling", rendered)
        self.assertIn("limits writes; never grants them", rendered)
        self.assertIn("- src\n- outside", rendered)
        self.assertIn("Git audit limitations", rendered)
        self.assertEqual(RUNNER.brief_report_contract_violations(rendered), [])

    def test_user_scope_rejects_invalid_and_escaping_paths(self) -> None:
        for value in (["../outside"], ["/absolute"], [".git/config"], [""], ["src/../../outside"]):
            with self.subTest(value=value), self.assertRaises(RENDERER.BriefSpecError):
                RENDERER.validate_spec({**brief_spec(), "user_scope": value})
        with self.assertRaises(RENDERER.BriefSpecError):
            RENDERER.validate_spec({**brief_spec(), "user_scope": "src"})

    def test_user_scope_root_does_not_change_existing_scope(self) -> None:
        validated = RENDERER.validate_spec({**brief_spec(), "user_scope": ["."]})
        self.assertEqual(validated["user_scope"], ["."])
        self.assertEqual(validated["allow_paths"], ["src", "tests"])
        self.assertEqual(validated["track_paths"], ["plans/generated-handoff.md"])

    def test_upward_delegation_expands_past_hints_only_inside_ceiling(self) -> None:
        spec = brief_spec()
        spec["allow_paths"] = ["src"]
        spec["track_paths"] = []
        spec["conductor_model"] = "claude-sonnet-4-6"
        spec["worker_model"] = "gpt-6-astra"
        spec["user_scope"] = ["src", "outside"]
        validated = RENDERER.validate_spec(spec)
        self.assertEqual(validated["scope_owner"], "worker")
        self.assertEqual(validated["allow_paths"], ["src", "outside"])
        self.assertEqual(validated["scope_hints"], ["src"])
        rendered = RENDERER.render_brief(spec)
        self.assertIn("Scope owner: worker", rendered)
        self.assertNotIn("full repository write scope", rendered)
        self.assertIn("User scope ceiling", rendered)
        self.assertIn("Git audit limitations", rendered)

    def test_read_only_with_user_scope_stays_read_only(self) -> None:
        spec = brief_spec()
        spec["allow_paths"] = []
        spec["track_paths"] = []
        spec["conductor_model"] = "haiku"
        spec["worker_model"] = "gpt-6-astra"
        spec["user_scope"] = ["src"]
        validated = RENDERER.validate_spec(spec)
        self.assertEqual(validated["scope_owner"], "conductor")
        self.assertEqual(validated["allow_paths"], [])
        self.assertEqual(validated["effective_scope"], [])
        self.assertEqual(validated["user_scope"], ["src"])


class UserScopeRunnerTests(unittest.TestCase):
    def parse_plain(self, *extra: str):
        return RUNNER.parse_args(["--brief", "brief.md", "--engine", "codex", "--model", "gpt-5.6-luna", *extra])

    def test_explicit_worker_ceiling_overrides_older_text_even_without_upward_delegation(self):
        args = self.parse_plain("--allow-path", ".", "--user-scope", "src", "--conductor-model", "opus")
        _, _, allowed, tracked, enforced, _, _ = RUNNER.validated_run_options(args)
        brief, *_ = RUNNER.apply_upward_delegation_policy(
            args,
            repo=Path("/tmp/example-repository"),
            brief="# User scope ceiling\nAll paths",
            task_spec=None,
            allowed_paths=allowed,
            tracked_paths=tracked,
            enforced_paths=enforced,
            worker_model="sonnet",
        )
        self.assertIn("overrides any earlier scope instructions: src", brief)

    def test_plain_user_scope_intersects_scope_and_rejects_invalid_paths(self) -> None:
        args = self.parse_plain("--allow-path", "allowed", "--track-path", "plans/out.md", "--user-scope", "allowed")
        _variant, _dirs, allowed, tracked, enforced, _timeout, _verify_timeout = RUNNER.validated_run_options(args)
        self.assertEqual(args.user_scope, ["allowed"])
        self.assertEqual((allowed, tracked, enforced), (["allowed"], [], ["allowed"]))
        args = self.parse_plain("--user-scope", "../outside")
        with self.assertRaisesRegex(RUNNER.RunnerError, "user-scope"):
            RUNNER.validated_run_options(args)

    def test_plain_upward_policy_keeps_worker_autonomy_inside_the_ceiling(self) -> None:
        args = self.parse_plain(
            "--allow-path",
            "allowed",
            "--user-scope",
            "allowed",
            "--user-scope",
            "outside",
            "--conductor-model",
            "claude-sonnet-4-6",
        )
        _variant, _dirs, allowed, tracked, enforced, _timeout, _verify_timeout = RUNNER.validated_run_options(args)
        brief, _spec, allowed, enforced, info = RUNNER.apply_upward_delegation_policy(
            args,
            repo=Path("/tmp/example-repository"),
            brief="# Objective\n\nDo the task.\n",
            task_spec=None,
            allowed_paths=allowed,
            tracked_paths=tracked,
            enforced_paths=enforced,
            worker_model="gpt-6-astra",
        )
        self.assertEqual(info["scope_owner"], "worker")
        self.assertEqual(info["user_scope"], ["allowed", "outside"])
        self.assertEqual(info["scope_hints"], ["allowed"])
        self.assertEqual((allowed, enforced), (["allowed", "outside"], ["allowed", "outside"]))
        self.assertIn("# Upward-delegation scope authority", brief)
        self.assertIn("user scope ceiling: allowed, outside", brief)
        self.assertIn("Git audit limitations", brief)

    def test_plain_user_scope_never_grants_a_path_outside_allow_path(self) -> None:
        args = self.parse_plain(
            "--allow-path",
            "allowed",
            "--user-scope",
            "allowed",
            "--user-scope",
            "outside",
            "--conductor-model",
            "opus",
        )
        _variant, _dirs, allowed, tracked, enforced, _timeout, _verify_timeout = RUNNER.validated_run_options(args)
        brief, _spec, allowed, enforced, info = RUNNER.apply_upward_delegation_policy(
            args,
            repo=Path("/tmp/example-repository"),
            brief="# Objective\n\nDo the task.\n",
            task_spec=None,
            allowed_paths=allowed,
            tracked_paths=tracked,
            enforced_paths=enforced,
            worker_model="sonnet",
        )
        self.assertEqual(info["scope_owner"], "conductor")
        self.assertEqual(info["user_scope"], ["allowed", "outside"])
        self.assertEqual((allowed, enforced), (["allowed"], ["allowed"]))
        self.assertIn("# User scope ceiling", brief)
        self.assertNotIn("# Upward-delegation scope authority", brief)

    def test_parent_directory_cannot_mask_allowed_child(self):
        spec = {
            **brief_spec(),
            "allow_paths": ["src/a"],
            "track_paths": [],
            "audit_paths": ["src"],
            "user_scope": ["src"],
        }
        with self.assertRaisesRegex(RENDERER.BriefSpecError, "individual outputs"):
            RENDERER.validate_spec(spec)

    def test_directory_hash_cannot_straddle_a_write_boundary(self):
        args = self.parse_plain("--track-path", "plans", "--user-scope", "plans/a")
        with self.assertRaisesRegex(RUNNER.RunnerError, "individual outputs"):
            RUNNER.validated_run_options(args)

    def test_empty_write_list_never_grants_resume_and_interrupts_block(self):
        for status in ("completed", "timed_out", "steered"):
            prior = dict(
                schema=RUNNER.RESULT_SCHEMA, status=status, session_id="demo", allowed_paths=[], user_scope=["src"]
            )
            with self.assertRaises(SUPPORT.ContractError):
                SUPPORT.validate_resume(prior, dict(allowed_paths=["src"], user_scope=["src"]))
            for field in ("scope_violations_at_interrupt", "history_violations_at_interrupt"):
                self.assertTrue(SUPPORT.resume_refusal({**prior, field: ["outside"]}))
            with self.assertRaises(SUPPORT.ContractError):
                SUPPORT.validate_resume(
                    {**prior, "allowed_paths": ["src/a"]}, dict(allowed_paths=[], user_scope=["src/b"])
                )

    def test_plain_and_spec_disjoint_guesses_keep_mutating_intent(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "spec.json"
            path.write_text(
                json.dumps(
                    {
                        **brief_spec(),
                        "repository_root": root,
                        "allow_paths": ["wrong"],
                        "user_scope": ["src"],
                        "track_paths": [],
                    }
                )
            )
            for spec in (False, True):
                args = RUNNER.parse_args(
                    (
                        ["--task-spec", str(path)]
                        if spec
                        else ["--brief", "brief.md", "--allow-path", "wrong", "--user-scope", "src"]
                    )
                    + ["--expect-changes", "--conductor-model", "sonnet"]
                )
                brief, task = (
                    RUNNER.resolve_execution_brief(args, repo=Path(root).resolve()) if spec else ("edit", None)
                )
                _, _, allowed, tracked, enforced, _, _ = RUNNER.validated_run_options(
                    args, task_spec=task, repository=Path(root)
                )
                text, _, _, paths, info = RUNNER.apply_upward_delegation_policy(
                    args,
                    repo=Path(root),
                    brief=brief,
                    task_spec=task,
                    allowed_paths=allowed,
                    tracked_paths=tracked,
                    enforced_paths=enforced,
                    worker_model="gpt-6-astra",
                )
                self.assertEqual(paths, ["src"])
                self.assertEqual(info["scope_hints"], ["wrong"])
                self.assertIn("nested symlinks", text)

    def test_resume_inherits_ceiling_and_refuses_expansion(self) -> None:
        with tempfile.TemporaryDirectory(prefix="user-scope-resume-") as directory:
            previous = Path(directory) / "result.json"
            previous.write_text(
                json.dumps(
                    {
                        "schema": RUNNER.RESULT_SCHEMA,
                        "status": "completed",
                        "session_id": "ses-user-scope",
                        "repository": "/repo",
                        "user_scope": ["allowed"],
                    }
                ),
                encoding="utf-8",
            )
            inherited = self.parse_plain(
                "--allow-path", "allowed", "--session", "ses-user-scope", "--resume-result", str(previous)
            )
            _variant, _dirs, allowed, tracked, enforced, _timeout, _verify_timeout = RUNNER.validated_run_options(
                inherited
            )
            self.assertEqual(inherited.user_scope, ["allowed"])
            self.assertEqual((allowed, tracked, enforced), (["allowed"], [], ["allowed"]))

            expanded = self.parse_plain(
                "--allow-path",
                "allowed",
                "--user-scope",
                "allowed",
                "--user-scope",
                "outside",
                "--session",
                "ses-user-scope",
                "--resume-result",
                str(previous),
            )
            with self.assertRaisesRegex(RUNNER.RunnerError, "cannot expand user_scope"):
                RUNNER.validated_run_options(expanded)

    def test_validate_resume_accepts_same_or_narrower_ceiling_and_rejects_expansion(self) -> None:
        baseline = {
            "schema": RUNNER.RESULT_SCHEMA,
            "status": "completed",
            "session_id": "ses-user-scope",
            "user_scope": ["src", "tests"],
        }
        SUPPORT.validate_resume(baseline, {"user_scope": ["src", "tests"]})
        SUPPORT.validate_resume(baseline, {"user_scope": ["src"]})
        narrowed = {**baseline, "allowed_paths": ["src", "tests"]}
        SUPPORT.validate_resume(narrowed, {"allowed_paths": ["src"], "user_scope": ["src"]})
        for asked in (["src", "tests", "outside"], ["."], None):
            with self.subTest(asked=asked), self.assertRaisesRegex(SUPPORT.ContractError, "user_scope"):
                SUPPORT.validate_resume(baseline, {"user_scope": asked})


if __name__ == "__main__":
    unittest.main()

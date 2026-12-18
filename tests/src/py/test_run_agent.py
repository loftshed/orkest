from __future__ import annotations

import argparse
import atexit
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

# Tests mirror the repository layout under tests/, so the skill under test sits at the same
# relative path below plugins/.
SCRIPT = Path(__file__).resolve().parents[3] / "src/py" / "run_agent.py"
FIXTURES = Path(__file__).parent / "fixtures"
# Runner tests must never query real subscription accounts through monitor; test_quota.py sets
# its own fake per test.
os.environ["MONITOR_BIN"] = str(Path(__file__).parent / "no-monitor")
# Running this module directly from a live desktop must not mirror synthetic workers.
os.environ["ORKEST_HC_MIRROR"] = "0"
# Routes and families come from the bundled defaults only, never the developer's own config.
_CONFIG_DIR = tempfile.mkdtemp()
atexit.register(shutil.rmtree, _CONFIG_DIR, True)
os.environ["AGENT_EXECUTOR_CONFIG"] = str(Path(_CONFIG_DIR) / "absent-config.json")
# Runs prune their cache and mailbox once a day; tests that set no cache of their own get a scratch one,
# never the developer's live store.
os.environ.pop("AGENT_EXECUTOR_HOME", None)
_CACHE_DIR = tempfile.mkdtemp()
atexit.register(shutil.rmtree, _CACHE_DIR, True)
os.environ["XDG_CACHE_HOME"] = _CACHE_DIR
SPEC = importlib.util.spec_from_file_location("agent_executor_runner", SCRIPT)
assert SPEC and SPEC.loader
RUNNER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RUNNER)
MAILBOX = RUNNER.bundled_module("peer_mailbox")


class HordeCommandTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="agent-horde-command-")
        self.root = Path(self.temporary.name)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def install_fake_node(self) -> None:
        node = self.root / "node"
        node.write_text(
            "#!/bin/sh\n"
            'printf \'%s\\n\' "$@" > "$HORDE_ARGV_CAPTURE"\n'
            "printf 'horde child output\\n'\n"
            'exit "${HORDE_EXIT:-0}"\n',
            encoding="utf-8",
        )
        node.chmod(0o755)

    def test_horde_forwards_arguments_and_returns_child_status(self) -> None:
        self.install_fake_node()
        capture = self.root / "argv.txt"
        argv = [
            "spawn",
            "--team",
            "claude:haiku*2,codex:luna:max",
            "--attach-room",
            "room-123",
            "--json",
        ]
        result = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "horde",
                *argv,
            ],
            env={
                **os.environ,
                "PATH": str(self.root),
                "HORDE_ARGV_CAPTURE": str(capture),
                "HORDE_EXIT": "23",
            },
            capture_output=True,
            text=True,
            check=False,
        )

        received = capture.read_text(encoding="utf-8").splitlines()
        self.assertEqual(
            received,
            [
                str(SCRIPT.resolve().parents[2] / "src" / "bin" / "ork.mjs"),
                "horde",
                "spawn",
                "--team",
                "claude:haiku*2,codex:luna:max",
                "--attach-room",
                "room-123",
                "--json",
            ],
        )
        self.assertEqual(result.returncode, 23)
        self.assertEqual(result.stdout, "horde child output\n")
        self.assertEqual(result.stderr, "")

    def test_horde_reports_when_node_is_unavailable(self) -> None:
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "horde", "--help"],
            env={**os.environ, "PATH": str(self.root)},
            capture_output=True,
            text=True,
            check=False,
        )

        self.assertEqual(result.returncode, 127)
        self.assertIn("requires Node.js (`node`) on PATH", result.stderr)


class TemporaryGitRepository:
    def __init__(self) -> None:
        self._temporary = tempfile.TemporaryDirectory(prefix="agy-runner-test-")
        self.path = Path(self._temporary.name)
        self.git("init", "-q")
        self.git("config", "user.email", "agy-runner@example.test")
        self.git("config", "user.name", "Agy Runner Test")
        self.write("tracked.txt", "initial\n")
        self.write(".gitignore", "plans/\n")
        self.git("add", "tracked.txt", ".gitignore")
        self.git("commit", "-qm", "initial")

    def git(self, *args: str) -> str:
        result = subprocess.run(
            ["git", *args],
            cwd=self.path,
            check=True,
            capture_output=True,
            text=True,
        )
        return result.stdout.strip()

    def write(self, relative: str, content: str) -> None:
        destination = self.path / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(content, encoding="utf-8")

    def close(self) -> None:
        self._temporary.cleanup()


class ProbeCommandTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repository = TemporaryGitRepository()
        self.external = tempfile.TemporaryDirectory(prefix="agent-probe-command-")
        self.external_path = Path(self.external.name)

    def tearDown(self) -> None:
        self.external.cleanup()
        self.repository.close()

    def run_probe(self, *arguments: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), "probe", *arguments],
            cwd=cwd,
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )

    def make_patch(self) -> Path:
        patch = self.external_path / "candidate.patch"
        patch.write_text(
            "diff --git a/tracked.txt b/tracked.txt\n"
            "--- a/tracked.txt\n"
            "+++ b/tracked.txt\n"
            "@@ -1 +1 @@\n"
            "-initial\n"
            "+candidate\n",
            encoding="utf-8",
        )
        return patch

    def test_probe_command_applies_patch_and_runs_in_disposable_overlay(self) -> None:
        patch = self.make_patch()
        shell_marker = self.external_path / "SHOULD_NOT_EXIST"
        literal_argument = f"$(touch {shell_marker})"
        command = (
            "import os, pathlib; "
            "assert pathlib.Path.cwd().resolve() == pathlib.Path(os.environ['ORK_PROBE_OVERLAY']).resolve(); "
            "assert pathlib.Path(os.environ['ORK_PROBE_SOURCE_ROOT']).resolve() != pathlib.Path.cwd().resolve(); "
            "print(pathlib.Path('tracked.txt').read_text(), end=''); "
            "import sys; print(sys.argv[1])"
        )

        result = self.run_probe(
            "--target-repo",
            str(self.repository.path),
            "--copy",
            "tracked.txt",
            "--patch",
            str(patch),
            "--cmd",
            shlex.join([sys.executable, "-c", command, literal_argument]),
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, f"candidate\n{literal_argument}\n")
        self.assertFalse(shell_marker.exists())
        self.assertEqual((self.repository.path / "tracked.txt").read_text(encoding="utf-8"), "initial\n")

    def test_probe_command_returns_candidate_command_exit_status(self) -> None:
        patch = self.make_patch()
        result = self.run_probe(
            "--target-repo",
            str(self.repository.path),
            "--copy",
            "tracked.txt",
            "--patch",
            str(patch),
            "--cmd",
            shlex.join([sys.executable, "-c", "raise SystemExit(37)"]),
        )

        self.assertEqual(result.returncode, 37)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr, "")

    def test_probe_command_supports_patch_and_command_separator(self) -> None:
        patch = self.make_patch()
        result = self.run_probe(
            "--copy",
            "tracked.txt",
            "--patch",
            str(patch),
            "--",
            sys.executable,
            "-c",
            "print(open('tracked.txt', encoding='utf-8').read(), end='')",
            cwd=self.repository.path,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "candidate\n")
        self.assertEqual((self.repository.path / "tracked.txt").read_text(encoding="utf-8"), "initial\n")


class PathScopeTests(unittest.TestCase):
    def test_normalizes_and_deduplicates_repository_paths(self) -> None:
        self.assertEqual(
            RUNNER.normalize_repo_paths(["src/jobs", "src/jobs", "README.md"], option="--allow-path"),
            ["src/jobs", "README.md"],
        )

    def test_root_spellings_normalize_to_the_root_only_when_allowed(self) -> None:
        for root in (".", "./", ".//"):
            with self.subTest(root=root):
                self.assertEqual(RUNNER.normalize_repo_paths([root], option="--allow-path", allow_root=True), ["."])
        for empty in ("", "   "):
            with self.subTest(empty=empty), self.assertRaises(RUNNER.RunnerError):
                RUNNER.normalize_repo_paths([empty], option="--allow-path", allow_root=True)
        self.assertEqual(RUNNER.normalize_repo_paths([" src/jobs/ "], option="--allow-path"), ["src/jobs"])

    def test_rejects_root_absolute_and_parent_paths(self) -> None:
        for invalid in (
            ".",
            "./",
            ".//",
            " ./ ",
            "",
            "/tmp/out",
            "../outside",
            "src/../../outside",
            ".git",
            ".git/config",
        ):
            with self.subTest(invalid=invalid), self.assertRaises(RUNNER.RunnerError):
                RUNNER.normalize_repo_paths([invalid], option="--track-path")


class RunMessageEventTests(unittest.TestCase):
    def test_events_wait_messages_returns_the_run_mailbox_without_marking_read(self):
        with tempfile.TemporaryDirectory(prefix="agent-run-message-event-") as directory:
            root = Path(directory)
            with mock.patch.dict(os.environ, {"XDG_CACHE_HOME": str(root / "cache")}):
                event_path = RUNNER.prepare_completion_event_path()
                result_path = root / "result.json"
                info = MAILBOX.open_run(
                    MAILBOX.root(),
                    event_path.stem,
                    worker_harness="claude",
                    repository=root,
                    result_path=result_path,
                    deadline=(RUNNER.dt.datetime.now(RUNNER.dt.UTC) + RUNNER.dt.timedelta(minutes=5)).isoformat(),
                    worker_pid=None,
                )
                worker = MAILBOX.load(MAILBOX.peer_path(MAILBOX.root(), info["worker"]))
                question = MAILBOX.send(
                    MAILBOX.root(),
                    sender=worker,
                    to=info["conductor"],
                    text="Need the target version.",
                    kind="question",
                    client_id="version-question",
                )
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertEqual(
                        RUNNER.events_main(
                            ["wait", str(event_path), "--messages", "--timeout", "1s", "--poll-seconds", ".01"]
                        ),
                        0,
                    )

                signal = json.loads(output.getvalue())
                self.assertEqual(signal["schema"], "agent-executor.message-signal.v1")
                self.assertEqual(signal["mailbox"], info["conductor"])
                self.assertEqual(signal["messages"][0]["id"], question["id"])
                self.assertIsNone(signal["run_status"])
                self.assertIsNone(MAILBOX.messages(MAILBOX.root(), info["conductor"])[0]["readAt"])


class RemovedMessagesCommandTests(unittest.TestCase):
    def test_messages_command_points_to_mailbox_and_exits_with_code_four(self):
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "messages", "send"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(result.returncode, 4)
        self.assertEqual(result.stderr.strip(), "run_agent.py messages was removed; use run_agent.py mailbox.")

    def test_scope_violations_respect_directory_prefixes(self) -> None:
        delta = {
            "changed_paths": ["README.md", "src/jobs/a.ts", "tests/a-test.ts"],
            "tracked_paths_changed": [],
        }
        self.assertEqual(
            RUNNER.find_scope_violations(delta, ["README.md", "src/jobs"]),
            ["tests/a-test.ts"],
        )

    def test_no_allowed_paths_enforces_a_read_only_run(self) -> None:
        delta = {
            "changed_paths": ["unexpected.txt"],
            "tracked_paths_changed": [],
        }
        self.assertEqual(RUNNER.find_scope_violations(delta, []), ["unexpected.txt"])

    def test_scratch_dir_collects_artifacts_and_detects_escapes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "run"
            scratch = RUNNER.prepare_scratch_dir(out_dir)
            self.assertTrue(scratch.is_dir())
            self.assertEqual(scratch, (out_dir / "scratch-root" / "scratch").resolve())
            self.assertEqual(stat.S_IMODE(scratch.parent.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(scratch.stat().st_mode), 0o700)
            note = RUNNER.scratch_brief_note(scratch)
            self.assertIn(str(scratch), note)
            self.assertIn("SCRATCH DIRECTORY", note)

            # Legitimate file and nested directory file
            (scratch / "diff.patch").write_text("diff content\n", encoding="utf-8")
            sub = scratch / "nested"
            sub.mkdir()
            (sub / "notes.txt").write_text("notes\n", encoding="utf-8")

            # Symlink inside scratch pointing inside scratch
            (scratch / "link_inside.txt").symlink_to(scratch / "diff.patch")

            # Symlink pointing outside scratch
            outside_file = Path(tmp) / "outside.txt"
            outside_file.write_text("secret\n", encoding="utf-8")
            (scratch / "link_escape.txt").symlink_to(outside_file)

            report = RUNNER.collect_scratch_artifacts(scratch)
            self.assertEqual(
                report["artifacts"],
                [
                    {"path": "diff.patch", "size_bytes": 13},
                    {"path": "nested/notes.txt", "size_bytes": 6},
                ],
            )
            self.assertEqual(report["escapes"], ["link_escape.txt"])


class GitStateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repository = TemporaryGitRepository()

    def tearDown(self) -> None:
        self.repository.close()

    def test_detects_changes_to_a_preexisting_dirty_file(self) -> None:
        self.repository.write("tracked.txt", "user change\n")
        before = RUNNER.git_state(self.repository.path)
        self.repository.write("tracked.txt", "executor change\n")
        after = RUNNER.git_state(self.repository.path)
        self.assertEqual(RUNNER.state_delta(before, after)["changed_paths"], ["tracked.txt"])

    def test_tracks_an_ignored_deliverable(self) -> None:
        tracked = ["plans/feedback.md"]
        before = RUNNER.git_state(self.repository.path, tracked)
        self.repository.write("plans/feedback.md", "feedback\n")
        after = RUNNER.git_state(self.repository.path, tracked)
        delta = RUNNER.state_delta(before, after)
        self.assertEqual(delta["tracked_paths_changed"], tracked)
        self.assertIn("plans/feedback.md", delta["changed_paths"])
        self.assertNotEqual(before["fingerprint"], after["fingerprint"])

    def test_detects_staging_a_preexisting_dirty_file(self) -> None:
        self.repository.write("tracked.txt", "user change\n")
        before = RUNNER.git_state(self.repository.path)
        self.repository.git("add", "tracked.txt")
        after = RUNNER.git_state(self.repository.path)
        self.assertEqual(RUNNER.state_delta(before, after)["changed_paths"], ["tracked.txt"])

    def test_detects_git_history_changes(self) -> None:
        before = RUNNER.git_identity(self.repository.path)
        self.repository.write("tracked.txt", "committed by executor\n")
        self.repository.git("add", "tracked.txt")
        self.repository.git("commit", "-qm", "executor commit")
        after = RUNNER.git_identity(self.repository.path)
        violations = RUNNER.find_history_violations(before, after)
        self.assertIn("head", violations)
        self.assertIn("head_reflog_sha256", violations)
        self.assertIn("branch_ref", violations)

    def test_sibling_worktree_activity_is_not_a_history_violation(self) -> None:
        before, activity_before = RUNNER.git_identity(self.repository.path), RUNNER.git_activity(self.repository.path)
        sibling = self.repository.path.parent / (self.repository.path.name + "-sibling")
        self.addCleanup(shutil.rmtree, sibling, True)
        self.repository.git("worktree", "add", "-q", "-b", "sibling-work", str(sibling))
        (sibling / "sibling.txt").write_text("parallel work\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(sibling), "add", "sibling.txt"], check=True)
        subprocess.run(["git", "-C", str(sibling), "commit", "-qm", "sibling commit"], check=True)
        (sibling / "tracked.txt").write_text("stashed in sibling\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(sibling), "stash", "push", "-qm", "sibling stash"], check=True)
        after, activity_after = RUNNER.git_identity(self.repository.path), RUNNER.git_activity(self.repository.path)
        self.assertEqual(RUNNER.find_history_violations(before, after), [])
        self.assertEqual(
            RUNNER.find_history_violations(activity_before, activity_after),
            ["local_ref_count", "local_ref_names_sha256", "worktree_count", "worktree_paths_sha256"],
        )

    def test_detects_branch_switches_and_stashes(self) -> None:
        before_branch = RUNNER.git_identity(self.repository.path)
        self.repository.git("switch", "-qc", "executor-branch")
        after_branch = RUNNER.git_identity(self.repository.path)
        self.assertIn("branch", RUNNER.find_history_violations(before_branch, after_branch))

        self.repository.write("tracked.txt", "stashed by executor\n")
        before_stash = RUNNER.git_identity(self.repository.path)
        self.repository.git("stash", "push", "-qm", "executor stash")
        after_stash = RUNNER.git_identity(self.repository.path)
        stash_violations = RUNNER.find_history_violations(before_stash, after_stash)
        self.assertEqual(stash_violations, ["head_reflog_sha256"])


class ReportingAndArtifactTests(unittest.TestCase):
    def test_brief_preflight_accepts_absent_or_exact_contract_and_rejects_malformed(self) -> None:
        self.assertEqual(
            RUNNER.brief_report_contract_violations("# Objective\n\nDo the work.\n"),
            [],
        )
        exact = "# Final response\n\nSTATUS\nFILES CHANGED\nCOMMANDS RUN\nVERIFICATION\nRISKS OR BLOCKERS\n"
        self.assertEqual(RUNNER.brief_report_contract_violations(exact), [])
        malformed = "# Final response\n\nSTATUS\nFILES CHANGED\nVERIFICATION\n"
        violations = RUNNER.brief_report_contract_violations(malformed)
        self.assertIn("brief_missing_heading:COMMANDS RUN", violations)
        self.assertIn("brief_missing_heading:RISKS OR BLOCKERS", violations)
        with self.assertRaises(RUNNER.RunnerError):
            RUNNER.validate_brief_contract(malformed)

    def test_extracts_only_the_last_structured_report(self) -> None:
        stdout = (
            "I will inspect files.\n"
            "STATUS mentioned in prose is not a heading.\n"
            "### STATUS\ncompleted\n\n### FILES CHANGED\n- a.py\n"
        )
        report, extracted = RUNNER.extract_final_report(stdout)
        self.assertTrue(extracted)
        self.assertTrue(report.startswith("### STATUS\ncompleted"))
        self.assertNotIn("I will inspect", report)

    def test_malformed_report_returns_only_a_bounded_tail(self) -> None:
        report, extracted = RUNNER.extract_final_report("x" * 5000)
        self.assertFalse(extracted)
        self.assertEqual(len(report), 4000)

    def test_parses_canonical_and_legacy_reported_outcomes(self) -> None:
        for status, expected in (
            ("COMPLETE", "complete"),
            ("completed", "complete"),
            ("BLOCKED", "blocked"),
            ("BLOCKER (missing authority)", "blocked"),
            ("FAILED", "failed"),
        ):
            with self.subTest(status=status):
                self.assertEqual(
                    RUNNER.parse_reported_outcome(
                        f"### STATUS\n{status}\n\n### FILES CHANGED\n- none",
                        True,
                    ),
                    expected,
                )
        self.assertEqual(
            RUNNER.parse_reported_outcome(
                "### STATUS\nMostly done\n\n### FILES CHANGED\n- none",
                True,
            ),
            "unknown",
        )
        self.assertEqual(
            RUNNER.parse_reported_outcome(
                "### STATUS\nCOMPLETE - except for one blocker",
                True,
            ),
            "unknown",
        )

    def test_requires_the_complete_ordered_report_contract(self) -> None:
        valid_report = (
            "### STATUS\nCOMPLETE\n"
            "### FILES CHANGED\n- none\n"
            "### COMMANDS RUN\n- none\n"
            "### VERIFICATION\n- none\n"
            "### RISKS OR BLOCKERS\n- none\n"
        )
        self.assertEqual(
            RUNNER.report_contract_violations(valid_report, True),
            [],
        )
        self.assertIn(
            "missing_heading:COMMANDS RUN",
            RUNNER.report_contract_violations(
                "### STATUS\nCOMPLETE\n### FILES CHANGED\n- none",
                True,
            ),
        )
        self.assertEqual(
            RUNNER.report_contract_violations(
                valid_report.replace(
                    "### FILES CHANGED\n- none\n### COMMANDS RUN\n- none\n",
                    "### COMMANDS RUN\n- none\n### FILES CHANGED\n- none\n",
                ),
                True,
            ),
            ["heading_order"],
        )

    def test_extracts_jsonl_event_errors(self) -> None:
        stdout = json.dumps(
            {
                "type": "error",
                "error": {"data": {"message": "Insufficient credits"}},
            }
        )
        self.assertEqual(RUNNER.parse_event_errors(stdout), ["Insufficient credits"])

    def test_private_artifacts_use_owner_only_permissions(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agy-artifact-test-") as directory:
            target = Path(directory) / "result.json"
            RUNNER.write_private_text(target, "{}\n")
            mode = stat.S_IMODE(target.stat().st_mode)
            self.assertEqual(mode, 0o600)

            nested = Path(directory) / "missing-parent/sub/final-output.txt"
            RUNNER.write_private_text(nested, "private report\n")
            self.assertEqual(nested.read_text(encoding="utf-8"), "private report\n")
            self.assertEqual(stat.S_IMODE(nested.stat().st_mode), 0o600)
            self.assertTrue(nested.parent.is_dir())

    def test_verification_tail_lines_are_bounded(self) -> None:
        self.assertEqual(
            len(RUNNER.nonempty_tail("x" * 2000)[0]),
            RUNNER.MAX_VERIFICATION_TAIL_LINE_CHARS,
        )

    def test_json_artifacts_escape_surrogate_paths(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agy-artifact-test-") as directory:
            target = Path(directory) / "result.json"
            RUNNER.write_json(target, {"changed_paths": ["bad\udcff-name.txt"]})
            self.assertEqual(
                json.loads(target.read_text(encoding="utf-8"))["changed_paths"],
                ["bad\udcff-name.txt"],
            )

    def test_requested_artifact_directory_is_owner_only(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agy-artifact-parent-") as directory:
            repository = Path(directory) / "repository"
            repository.mkdir()
            requested = Path(directory) / "run"
            created = RUNNER.prepare_out_dir(requested, repository)
            mode = stat.S_IMODE(created.stat().st_mode)
            self.assertEqual(mode, 0o700)

    def test_rejects_artifact_directory_inside_repository(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-artifact-parent-") as directory:
            repository = Path(directory) / "repository"
            repository.mkdir()
            with self.assertRaises(RUNNER.RunnerError):
                RUNNER.prepare_out_dir(repository / "artifacts", repository)

    def test_completion_event_is_private_listable_and_acknowledgeable(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-event-test-") as directory:
            root = Path(directory)
            result_path = root / "result.json"
            RUNNER.write_json(result_path, {"status": "completed"})
            environment = {"XDG_CACHE_HOME": str(root / "cache")}
            with mock.patch.dict(os.environ, environment):
                event_path = RUNNER.prepare_completion_event_path()
                event = RUNNER.publish_completion_event(
                    result={
                        "status": "completed",
                        "exit_code": 0,
                        "engine": "agy",
                        "model": "gemini-test",
                        "variant": None,
                        "repository": str(root),
                        "scope_violations": [],
                        "history_violations": [],
                    },
                    result_path=result_path,
                    event_path=event_path,
                    notification_mode="none",
                    completion_hook=None,
                )
                events, errors = RUNNER.completion_events(
                    repository=root,
                    include_acknowledged=False,
                )
                self.assertEqual(errors, [])
                self.assertEqual([item["event_id"] for item in events], [event["event_id"]])
                self.assertEqual(stat.S_IMODE(event_path.stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE(event_path.parent.stat().st_mode), 0o700)

                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertEqual(
                        RUNNER.events_main(["--ack", event["event_id"]]),
                        0,
                    )
                self.assertIn("AGENT_EVENT_ACKNOWLEDGED=", output.getvalue())
                unread, errors = RUNNER.completion_events(
                    repository=root,
                    include_acknowledged=False,
                )
                self.assertEqual((unread, errors), ([], []))
                acknowledged, errors = RUNNER.completion_events(
                    repository=root,
                    include_acknowledged=True,
                )
                self.assertEqual(errors, [])
                self.assertIsNotNone(acknowledged[0]["acknowledged_at"])

    def test_event_wait_blocks_internally_and_emits_one_compact_signal(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-event-wait-test-") as directory:
            root = Path(directory)
            result_path = root / "result.json"
            RUNNER.write_json(result_path, {"status": "completed"})
            with mock.patch.dict(
                os.environ,
                {"XDG_CACHE_HOME": str(root / "cache")},
            ):
                event_path = RUNNER.prepare_completion_event_path()

                def publish() -> None:
                    time.sleep(0.03)
                    RUNNER.publish_completion_event(
                        result={
                            "status": "completed",
                            "exit_code": 0,
                            "engine": "agy",
                            "model": "gemini-test",
                            "repository": str(root),
                            "scope_violations": [],
                            "history_violations": [],
                        },
                        result_path=result_path,
                        event_path=event_path,
                        notification_mode="none",
                        completion_hook=None,
                    )

                publisher = threading.Thread(target=publish)
                publisher.start()
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertEqual(
                        RUNNER.events_main(
                            [
                                "wait",
                                str(event_path),
                                "--timeout",
                                "1s",
                                "--poll-seconds",
                                "0.005",
                            ]
                        ),
                        0,
                    )
                publisher.join(timeout=1)

            signals = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(len(signals), 1)
            self.assertEqual(
                signals[0]["schema"],
                RUNNER.COMPLETION_SIGNAL_SCHEMA,
            )
            self.assertEqual(signals[0]["event_id"], event_path.stem)
            self.assertEqual(signals[0]["status"], "completed")
            self.assertEqual(signals[0]["result_path"], str(result_path.resolve()))
            self.assertNotIn("deliveries", signals[0])

    def test_event_follow_deduplicates_references_and_streams_each_event_once(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-event-follow-test-") as directory:
            root = Path(directory)
            result_path = root / "result.json"
            RUNNER.write_json(result_path, {"status": "completed"})
            with mock.patch.dict(
                os.environ,
                {"XDG_CACHE_HOME": str(root / "cache")},
            ):
                event_paths = [
                    RUNNER.prepare_completion_event_path(),
                    RUNNER.prepare_completion_event_path(),
                ]
                for index, event_path in enumerate(event_paths):
                    RUNNER.publish_completion_event(
                        result={
                            "status": "completed",
                            "exit_code": 0,
                            "engine": "codex",
                            "model": f"gpt-test-{index}",
                            "repository": str(root),
                        },
                        result_path=result_path,
                        event_path=event_path,
                        notification_mode="none",
                        completion_hook=None,
                    )

                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertEqual(
                        RUNNER.events_main(
                            [
                                "follow",
                                event_paths[0].stem,
                                str(event_paths[1]),
                                event_paths[0].stem,
                                "--timeout",
                                "1s",
                                "--poll-seconds",
                                "0.005",
                            ]
                        ),
                        0,
                    )

            signals = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertEqual(
                [signal["event_id"] for signal in signals],
                [path.stem for path in event_paths],
            )

    def test_event_wait_times_out_without_model_polling(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-event-timeout-test-") as directory:
            root = Path(directory)
            with mock.patch.dict(
                os.environ,
                {"XDG_CACHE_HOME": str(root / "cache")},
            ):
                event_path = RUNNER.prepare_completion_event_path()
                with self.assertRaises(RUNNER.RunnerError) as raised:
                    RUNNER.events_main(
                        [
                            "wait",
                            event_path.stem,
                            "--timeout",
                            "0.02s",
                            "--poll-seconds",
                            "0.005",
                        ]
                    )
            self.assertEqual(raised.exception.exit_code, 12)
            self.assertIn(event_path.stem, str(raised.exception))

    def test_completion_hook_receives_private_event_path_and_status(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-hook-test-") as directory:
            root = Path(directory)
            hook = root / "hook.py"
            hook.write_text(
                f"#!{sys.executable}\n"
                "import os\n"
                "import pathlib\n"
                "import sys\n"
                "pathlib.Path(sys.argv[1] + '.hooked').write_text("
                "os.environ['AGENT_STATUS'], encoding='utf-8')\n",
                encoding="utf-8",
            )
            hook.chmod(0o700)
            result_path = root / "result.json"
            RUNNER.write_json(result_path, {"status": "completed"})
            with mock.patch.dict(
                os.environ,
                {"XDG_CACHE_HOME": str(root / "cache")},
            ):
                event_path = RUNNER.prepare_completion_event_path()
                event = RUNNER.publish_completion_event(
                    result={
                        "status": "completed",
                        "exit_code": 0,
                        "engine": "codex",
                        "model": "gpt-test",
                        "repository": str(root),
                    },
                    result_path=result_path,
                    event_path=event_path,
                    notification_mode="none",
                    completion_hook=hook,
                )
            self.assertEqual(
                Path(str(event_path) + ".hooked").read_text(encoding="utf-8"),
                "completed",
            )
            self.assertEqual(event["deliveries"][0]["status"], "sent")

    def test_completion_hook_cannot_live_inside_an_executor_workspace(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-hook-scope-test-") as directory:
            workspace = Path(directory).resolve()
            hook = workspace / "hook"
            hook.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            hook.chmod(0o700)
            with self.assertRaises(RUNNER.RunnerError):
                RUNNER.ensure_hook_outside_workspaces(hook, [workspace])

    def test_uncaught_detached_worker_failure_still_publishes_an_event(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-failure-event-test-") as directory:
            root = Path(directory)
            repository = root / "repository"
            repository.mkdir()
            out_dir = root / "run"
            with mock.patch.dict(
                os.environ,
                {"XDG_CACHE_HOME": str(root / "cache")},
            ):
                event_path = RUNNER.prepare_completion_event_path()
                argv = [
                    str(SCRIPT),
                    "--cwd",
                    str(repository),
                    "--brief",
                    str(root / "unused-brief.md"),
                    "--out-dir",
                    str(out_dir),
                    "--completion-event",
                    str(event_path),
                    "--notify",
                    "none",
                ]
                with (
                    mock.patch.object(sys, "argv", argv),
                    mock.patch.dict(
                        RUNNER._ACTIVE_SEGMENT, {"user_scope": ["allowed"], "full_permissions": False}, clear=True
                    ),
                ):
                    RUNNER.publish_uncaught_completion_failure(
                        RuntimeError("worker exploded"),
                        1,
                    )
            result = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
            event = json.loads(event_path.read_text(encoding="utf-8"))
            self.assertEqual(result["status"], "runner_failed")
            self.assertEqual(event["status"], "runner_failed")
            self.assertEqual(event["error"], "worker exploded")
            self.assertFalse(result["full_permissions"])
            self.assertEqual(result["user_scope"], ["allowed"])

    def test_macos_desktop_notification_uses_orkest_hud_and_never_osascript(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-hud-test-") as directory:
            root = Path(directory)
            hud_bin = root / "OrkestHUD"
            hud_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            hud_bin.chmod(0o755)
            completed = subprocess.CompletedProcess([], 0, b"", b"")
            with (
                mock.patch.dict(
                    os.environ,
                    {
                        "ORKEST_HUD_BIN": str(hud_bin),
                        "HERDR_ENV": "1",
                        "HERDR_PANE_ID": "w1:p3",
                        "HERDR_BIN_PATH": "/opt/bin/herdr",
                    },
                    clear=False,
                ),
                mock.patch.object(RUNNER.sys, "platform", "darwin"),
                mock.patch.object(RUNNER.shutil, "which", return_value="/usr/bin/osascript") as which_mock,
                mock.patch.object(RUNNER.subprocess, "run", return_value=completed) as run,
            ):
                delivery = RUNNER.send_desktop_notification(
                    {
                        "status": "completed",
                        "engine": "agy",
                        "model": "gemini-test",
                        "repository": "/tmp/example",
                    }
                )
            self.assertEqual(delivery, {"kind": "desktop", "status": "sent", "provider": "macos-hud"})
            command = run.call_args.args[0]
            self.assertEqual(command[0], str(hud_bin))
            self.assertEqual(command[1], "--json")
            payload = json.loads(command[2])
            self.assertEqual(
                payload,
                {
                    "title": "Agent executor: completed",
                    "body": "agy · gemini-test · example",
                    "status": "done",
                    "sound": "done",
                    "repo": "example",
                    "agent": "agy",
                    "target": {"kind": "herdr", "id": "w1:p3", "bin": "/opt/bin/herdr"},
                },
            )
            for call in which_mock.call_args_list:
                self.assertNotEqual(call.args[0], "osascript")

    def test_macos_desktop_notification_resolves_cache_hud_handles_statuses_and_failures(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-hud-cache-test-") as directory:
            root = Path(directory)
            cache_root = root / "cache"
            hud_bin = cache_root / "orchestrate" / "macos" / "OrkestHUD.app" / "Contents" / "MacOS" / "OrkestHUD"
            hud_bin.parent.mkdir(parents=True, exist_ok=True)
            hud_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            hud_bin.chmod(0o755)

            env_patch = {
                "XDG_CACHE_HOME": str(cache_root),
                "ORCA_TERMINAL_HANDLE": "term_42",
                "ORCA_CLI_COMMAND": "/opt/orca/orca-ide",
            }
            for clear_key in (
                "ORKEST_HUD_BIN",
                "ORCHESTRATE_HOME",
                "AGENT_EXECUTOR_HOME",
                "HERDR_ENV",
                "HERDR_PANE_ID",
            ):
                env_patch[clear_key] = ""

            completed = subprocess.CompletedProcess([], 0, b"", b"")
            with (
                mock.patch.dict(os.environ, env_patch, clear=False),
                mock.patch.object(RUNNER.sys, "platform", "darwin"),
                mock.patch.object(RUNNER.subprocess, "run", return_value=completed) as run,
            ):
                for raw_status, expected_status, expected_sound in (
                    ("failed", "failed", "request"),
                    ("timed_out", "failed", "request"),
                    ("error", "failed", "request"),
                    ("blocked", "blocked", "request"),
                    ("cancelled", "info", "none"),
                ):
                    delivery = RUNNER.send_desktop_notification(
                        {
                            "status": raw_status,
                            "engine": "codex",
                            "repository": "/tmp/orkest",
                        }
                    )
                    self.assertEqual(delivery["status"], "sent")
                    self.assertEqual(delivery["provider"], "macos-hud")
                    payload = json.loads(run.call_args.args[0][2])
                    self.assertEqual(payload["status"], expected_status)
                    self.assertEqual(payload["sound"], expected_sound)
                    self.assertEqual(
                        payload["target"],
                        {"kind": "orca", "id": "term_42", "bin": "/opt/orca/orca-ide"},
                    )

            failed_proc = subprocess.CompletedProcess([], 2, b"", b"hud boom")
            with (
                mock.patch.dict(os.environ, env_patch, clear=False),
                mock.patch.object(RUNNER.sys, "platform", "darwin"),
                mock.patch.object(RUNNER.subprocess, "run", return_value=failed_proc),
            ):
                failed = RUNNER.send_desktop_notification({"status": "completed", "engine": "codex"})
            self.assertEqual(
                failed,
                {
                    "kind": "desktop",
                    "status": "failed",
                    "provider": "macos-hud",
                    "exit_code": 2,
                    "error": "hud boom",
                },
            )

            with (
                mock.patch.dict(os.environ, env_patch, clear=False),
                mock.patch.object(RUNNER.sys, "platform", "darwin"),
                mock.patch.object(RUNNER.subprocess, "run", side_effect=OSError("spawn failed")),
            ):
                errored = RUNNER.send_desktop_notification({"status": "completed", "engine": "codex"})
            self.assertEqual(errored["status"], "failed")
            self.assertEqual(errored["provider"], "macos-hud")
            self.assertIn("spawn failed", errored["error"])

    def test_macos_desktop_notification_lazy_builds_only_when_xcrun_present(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-hud-build-test-") as directory:
            root = Path(directory)
            cache_root = root / "cache"
            env_patch = {"XDG_CACHE_HOME": str(cache_root)}
            for clear_key in ("ORKEST_HUD_BIN", "ORCHESTRATE_HOME", "AGENT_EXECUTOR_HOME"):
                env_patch[clear_key] = ""

            with (
                mock.patch.dict(os.environ, env_patch, clear=False),
                mock.patch.object(RUNNER.sys, "platform", "darwin"),
                mock.patch.object(RUNNER.shutil, "which", return_value=None) as which_mock,
                mock.patch.object(RUNNER.subprocess, "run") as run,
            ):
                delivery = RUNNER.send_desktop_notification({"status": "completed", "engine": "codex"})
            self.assertEqual(delivery, {"kind": "desktop", "status": "unsupported"})
            which_mock.assert_called_once_with("xcrun")
            run.assert_not_called()

            hud_bin = cache_root / "orchestrate" / "macos" / "OrkestHUD.app" / "Contents" / "MacOS" / "OrkestHUD"

            def fake_run(cmd, **_kwargs):
                if cmd[0] == "/bin/sh":
                    hud_bin.parent.mkdir(parents=True, exist_ok=True)
                    hud_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                    hud_bin.chmod(0o755)
                return subprocess.CompletedProcess(cmd, 0, b"", b"")

            with (
                mock.patch.dict(os.environ, env_patch, clear=False),
                mock.patch.object(RUNNER.sys, "platform", "darwin"),
                mock.patch.object(RUNNER.shutil, "which", return_value="/usr/bin/xcrun"),
                mock.patch.object(RUNNER.subprocess, "run", side_effect=fake_run) as run,
            ):
                delivery = RUNNER.send_desktop_notification({"status": "completed", "engine": "codex"})
            self.assertEqual(delivery, {"kind": "desktop", "status": "sent", "provider": "macos-hud"})
            self.assertEqual(run.call_count, 2)
            self.assertEqual(run.call_args_list[0].args[0][0], "/bin/sh")
            self.assertTrue(run.call_args_list[0].args[0][1].endswith("adapters/macos/hud/build.sh"))
            self.assertEqual(run.call_args_list[1].args[0][0], str(hud_bin))

    def test_safety_violations_override_a_successful_executor_exit(self) -> None:
        status, exit_code = RUNNER.classify_result(
            history_violations=["head"],
            scope_violations=[],
            timed_out=False,
            executor_exit_code=0,
            stdout_present=True,
            report_extracted=True,
            expect_changes=True,
            workspace_changed=True,
        )
        self.assertEqual((status, exit_code), ("history_violation", 21))

        status, exit_code = RUNNER.classify_result(
            history_violations=[],
            scope_violations=["outside.txt"],
            timed_out=False,
            executor_exit_code=0,
            stdout_present=True,
            report_extracted=True,
            expect_changes=True,
            workspace_changed=True,
        )
        self.assertEqual((status, exit_code), ("scope_violation", 22))

    def test_reported_blocker_is_a_nonzero_runner_outcome(self) -> None:
        status, exit_code = RUNNER.classify_result(
            history_violations=[],
            scope_violations=[],
            timed_out=False,
            executor_exit_code=0,
            stdout_present=True,
            report_extracted=True,
            expect_changes=True,
            workspace_changed=True,
            reported_outcome="blocked",
        )
        self.assertEqual((status, exit_code), ("blocked", 24))

    def test_wait_emits_heartbeats_and_terminates_on_timeout(self) -> None:
        process = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(10)"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            timed_out = RUNNER.wait_with_heartbeats(
                process,
                timeout_seconds=0.08,
                heartbeat_seconds=0.02,
                monotonic_start=RUNNER.time.monotonic(),
            )
        self.assertTrue(timed_out)
        self.assertIsNotNone(process.returncode)
        self.assertIn("AGENT_PROGRESS", output.getvalue())


class RunnerIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.repository = TemporaryGitRepository()
        self.external = tempfile.TemporaryDirectory(prefix="agent-runner-external-")
        self.external_path = Path(self.external.name)
        self.run_index = 0
        self._write_fake_executors()

    def _write_executable(self, name: str, source: str) -> None:
        path = self.external_path / name
        path.write_text(source, encoding="utf-8")
        path.chmod(0o700)

    def _write_fake_executors(self) -> None:
        common = r'''
import json
import os
import pathlib
import subprocess
import sys
import time

def block_until_released(announce=None):
    """A long-running fresh run: expose a session (unless silent), then work until released or interrupted."""
    if os.environ.get("FAKE_BLOCK") != "1":
        return
    if announce is not None and os.environ.get("FAKE_BLOCK_SILENT") != "1":
        announce()
        sys.stdout.flush()
    pathlib.Path(os.environ["FAKE_STARTED"]).write_text("started", encoding="utf-8")
    release = pathlib.Path(os.environ["FAKE_RELEASE"])
    while not release.exists():
        time.sleep(0.02)

def lease_held():
    """Whether another process could take the worktree lease right now (a resumed run inherits it)."""
    path = os.environ.get("FAKE_LEASE_PROBE")
    if not path:
        return None
    import fcntl
    descriptor = os.open(path, os.O_RDWR)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    finally:
        os.close(descriptor)
    return False

REPORT = """I will narrate a tool call.
### STATUS
completed

### FILES CHANGED
- allowed/output.txt

### COMMANDS RUN
- none

### VERIFICATION
- fixture

### RISKS OR BLOCKERS
- none
"""

def apply_round():
    """FAKE_ROUNDS: a JSON list of environment updates, one per executor run (the last one repeats)."""
    rounds = os.environ.get("FAKE_ROUNDS")
    if not rounds:
        return
    counter = pathlib.Path(os.environ["FAKE_ROUNDS_COUNT"])
    index = int(counter.read_text(encoding="utf-8")) if counter.exists() else 0
    counter.write_text(str(index + 1), encoding="utf-8")
    updates = json.loads(rounds)
    os.environ.update(updates[min(index, len(updates) - 1)])

def mutate():
    apply_round()
    if os.environ.get("FAKE_NO_CHANGE") == "1":
        return
    destination = pathlib.Path(os.environ.get("FAKE_OUTPUT", "allowed/output.txt"))
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(os.environ.get("FAKE_CONTENT", "executor output\n"), encoding="utf-8")
    if os.environ.get("FAKE_SYMLINK_ESCAPE"):
        escape_link = destination.parent / "escape.txt"
        escape_link.symlink_to(pathlib.Path(os.environ["FAKE_SYMLINK_ESCAPE"]))
    if os.environ.get("FAKE_COMMIT") == "1":
        subprocess.run(["git", "add", str(destination)], check=True)
        subprocess.run(
            ["git", "commit", "-qm", "forbidden executor commit"], check=True
        )

def transient_failure():
    count_path = os.environ.get("FAKE_TRANSIENT_COUNT_PATH")
    failures = int(os.environ.get("FAKE_TRANSIENT_FAILURES", "0"))
    if not count_path or failures <= 0:
        return False
    path = pathlib.Path(count_path)
    attempts = int(path.read_text(encoding="utf-8")) if path.exists() else 0
    if attempts >= failures:
        return False
    path.write_text(str(attempts + 1), encoding="utf-8")
    print("network error: temporary provider failure", file=sys.stderr)
    return True

def report():
    if os.environ.get("FAKE_REPORT_TEXT"):
        return os.environ["FAKE_REPORT_TEXT"]
    if os.environ.get("FAKE_MALFORMED") == "1":
        return "unstructured output"
    status = os.environ.get("FAKE_REPORT_STATUS", "completed")
    if os.environ.get("FAKE_PARTIAL_REPORT") == "1":
        return f"### STATUS\n{status}\n"
    return REPORT.replace(
        "\ncompleted\n\n### FILES CHANGED",
        f"\n{status}\n\n### FILES CHANGED",
        1,
    )

def capture(extra=None):
    payload = {"argv": sys.argv[1:]}
    if extra:
        payload.update(extra)
    pathlib.Path(os.environ["FAKE_CAPTURE"]).write_text(
        json.dumps(payload), encoding="utf-8"
    )
    if os.environ.get("FAKE_CAPTURE_LOG"):
        with pathlib.Path(os.environ["FAKE_CAPTURE_LOG"]).open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(payload) + "\n")
'''
        self._write_executable(
            "codex",
            "#!/usr/bin/env python3\n"
            + common
            + r"""
if "--version" in sys.argv:
    print(os.environ.get("FAKE_CODEX_VERSION", "codex-cli test 0.0"))
elif sys.argv[1:3] == ["app-server", "--stdio"]:
    count_path = os.environ.get("FAKE_CATALOG_COUNT")
    if count_path:
        with pathlib.Path(count_path).open("a", encoding="utf-8") as handle:
            handle.write("codex\n")
    for line in sys.stdin:
        request = json.loads(line)
        if request.get("method") == "initialize":
            print(json.dumps({"id": request["id"], "result": {}}), flush=True)
        elif request.get("method") == "model/list":
            data = [
                {
                    "id": "gpt-5.6-luna",
                    "displayName": "Luna",
                    "isDefault": False,
                    "hidden": False,
                    "supportedReasoningEfforts": [
                        {"reasoningEffort": "low"},
                        {"reasoningEffort": "high"},
                        {"reasoningEffort": "max"},
                    ],
                    "defaultReasoningEffort": "high",
                },
                {
                    "id": "gpt-test-default",
                    "displayName": "Test Default",
                    "isDefault": True,
                    "hidden": False,
                },
                {
                    "id": "codex-hidden",
                    "displayName": "Hidden",
                    "isDefault": False,
                    "hidden": True,
                },
            ]
            print(
                json.dumps(
                    {
                        "id": request["id"],
                        "result": {"data": data, "nextCursor": None},
                    }
                ),
                flush=True,
            )
else:
    if sys.argv[1:3] == ["exec", "resume"]:
        sleep_marker = os.environ.get("FAKE_RESUME_SLEEP_MARKER")
        should_sleep = not sleep_marker or not pathlib.Path(sleep_marker).exists()
        if sleep_marker:
            pathlib.Path(sleep_marker).write_text("started", encoding="utf-8")
        if should_sleep:
            time.sleep(float(os.environ.get("FAKE_RESUME_SLEEP", "0")))
    else:
        block_until_released(lambda: print(json.dumps({"type": "thread.started", "thread_id": "codex-thread-1"})))
    if transient_failure():
        raise SystemExit(75)
    mutate()
    prompt = sys.stdin.read()
    output_index = sys.argv.index("--output-last-message") + 1
    pathlib.Path(sys.argv[output_index]).write_text(report(), encoding="utf-8")
    capture({"stdin": prompt, "lease_held": lease_held(), "codex_home": os.environ.get("CODEX_HOME")})
    print(json.dumps({"type": "thread.started", "thread_id": "codex-thread-1"}))
    for usage in json.loads(os.environ.get("FAKE_CODEX_USAGE", "[]")):
        print(json.dumps({"type": "turn.completed", "usage": usage}))
""",
        )
        self._write_executable(
            "agy",
            "#!/usr/bin/env python3\n"
            + common
            + r"""
if "--version" in sys.argv:
    print(os.environ.get("FAKE_AGY_VERSION", "agy test 0.0"))
elif len(sys.argv) > 1 and sys.argv[1] == "models":
    count_path = os.environ.get("FAKE_CATALOG_COUNT")
    if count_path:
        with pathlib.Path(count_path).open("a", encoding="utf-8") as handle:
            handle.write("agy\n")
    print(os.environ.get("FAKE_AGY_MODELS", "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)"))
else:
    if "--conversation" not in sys.argv:
        block_until_released(lambda: print(json.dumps({"type": "init", "conversation_id": "11111111-1111-1111-1111-111111111111", "model": sys.argv[sys.argv.index("--model") + 1]})))
    if transient_failure():
        raise SystemExit(75)
    mutate()
    log_index = sys.argv.index("--log-file") + 1
    pathlib.Path(sys.argv[log_index]).write_text(
        "Created conversation 11111111-1111-1111-1111-111111111111\n",
        encoding="utf-8",
    )
    stream_input = None
    if "--input-format" in sys.argv:
        stream_input = [json.loads(line) for line in sys.stdin.read().splitlines() if line.strip()]
    capture(
        {
            "term": os.environ.get("TERM"),
            "no_color": os.environ.get("NO_COLOR"),
            "stream_input": stream_input,
        }
    )
    if "--output-format" in sys.argv:
        agy_status = os.environ.get("FAKE_AGY_STATUS", "success")
        agy_error = os.environ.get("FAKE_AGY_ERROR", "")
        agy_response = os.environ.get("FAKE_AGY_RESPONSE")
        if agy_response is None:
            agy_response = "" if (agy_status != "success" and agy_error) else report()
        print(json.dumps({"type": "init", "conversation_id": "11111111-1111-1111-1111-111111111111", "model": sys.argv[sys.argv.index("--model") + 1]}))
        print(json.dumps({"type": "result", "status": agy_status, "conversation_id": "11111111-1111-1111-1111-111111111111", "response": agy_response, "error": agy_error, "usage": {"input_tokens": 278, "output_tokens": 4, "cache_read_tokens": 30214, "total_tokens": 282}}))
    else:
        print(report())
""",
        )
        self._write_executable(
            "opencode",
            "#!/usr/bin/env python3\n"
            + common
            + r"""
if "--pure" in sys.argv and (os.environ.get("FAKE_OPENCODE_VERSION", "").startswith("2.") or os.environ.get("FAKE_OPENCODE_REJECT_PURE") == "1"):
    print("Unrecognized flag: --pure", file=sys.stderr)
    sys.exit(1)
if "--version" in sys.argv:
    print(os.environ.get("FAKE_OPENCODE_VERSION", "1.18.4-test"))
elif len(sys.argv) > 1 and sys.argv[1] == "models":
    count_path = os.environ.get("FAKE_CATALOG_COUNT")
    if count_path:
        with pathlib.Path(count_path).open("a", encoding="utf-8") as handle:
            handle.write("opencode\n")
    print(
        os.environ.get(
            "FAKE_OPENCODE_MODELS",
            "openrouter/~z-ai/glm-flash-latest\nopenrouter/z-ai/glm-5.3-flash\nopenrouter/deepseek/deepseek-v4-flash",
        )
    )
else:
    if "--session" not in sys.argv:
        block_until_released(lambda: print(json.dumps({"type": "step_start", "sessionID": "ses_opencode_1", "part": {"type": "step-start"}})))
    if transient_failure():
        raise SystemExit(75)
    mutate()
    capture(
        {
            "argv": sys.argv[1:],
            "permission": os.environ.get("OPENCODE_PERMISSION"),
            "auto_share": os.environ.get("OPENCODE_AUTO_SHARE"),
            "disable_autoupdate": os.environ.get("OPENCODE_DISABLE_AUTOUPDATE"),
            "config_content": os.environ.get("OPENCODE_CONFIG_CONTENT"),
        }
    )
    event = {
        "type": "text",
        "sessionID": "ses_opencode_1",
        "part": {"type": "text", "text": report()},
    }
    print(json.dumps(event))
""",
        )
        self._write_executable(
            "claude",
            "#!/usr/bin/env python3\n"
            + common
            + r"""
if "--version" in sys.argv:
    print("claude test 0.0")
elif "--help" in sys.argv:
    help_log = os.environ.get("FAKE_CLAUDE_HELP_LOG")
    if help_log:
        with open(help_log, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(sys.argv[1:]) + "\n")
    if os.environ.get("FAKE_CLAUDE_HELP_EXIT"):
        raise SystemExit(int(os.environ["FAKE_CLAUDE_HELP_EXIT"]))
    print(
        os.environ.get(
            "FAKE_CLAUDE_HELP",
            "  --effort <level>                Effort level for the current session (low, medium, high, max)",
        )
    )
elif "-p" in sys.argv:
    # An execution run: the brief arrives on stdin. Like Claude Code's json output, a blocked run prints nothing.
    prompt = sys.stdin.read()
    resumed = "--resume" in sys.argv
    if not resumed:
        block_until_released()
    mutate()
    capture({"stdin": prompt, "argv": sys.argv[1:], "claudecode": os.environ.get("CLAUDECODE"),
             "claude_code_token": os.environ.get("CLAUDE_CODE_MESSAGING_TOKEN"),
             "claude_config_dir": os.environ.get("CLAUDE_CONFIG_DIR")})
    error = os.environ.get("FAKE_CLAUDE_ERROR")
    if os.environ.get("FAKE_CLAUDE_STDERR"):
        print(os.environ["FAKE_CLAUDE_STDERR"], file=sys.stderr)
    if os.environ.get("FAKE_CLAUDE_STDOUT_FILE"):
        # A captured Claude Code stdout, replayed verbatim.
        sys.stdout.write(pathlib.Path(os.environ["FAKE_CLAUDE_STDOUT_FILE"]).read_text(encoding="utf-8"))
    else:
        session = sys.argv[sys.argv.index("--resume") + 1] if resumed else "claude-session-1"
        print(json.dumps({"type": "result", "subtype": "success", "is_error": bool(error), "session_id": session,
                          "result": error or report(), "total_cost_usd": 0.25,
                          "usage": {"input_tokens": 10, "cache_read_input_tokens": 200, "cache_creation_input_tokens": 30, "output_tokens": 40}}))
    raise SystemExit(int(os.environ.get("FAKE_CLAUDE_EXIT", "0")))
else:
    pathlib.Path(os.environ["FAKE_CLAUDE_UNSAFE_CALL"]).write_text(
        "called\n", encoding="utf-8"
    )
    raise SystemExit(99)
""",
        )

    def tearDown(self) -> None:
        self.external.cleanup()
        self.repository.close()

    def run_main(
        self,
        *,
        engine: str = "codex",
        model: str | None = None,
        variant: str | None = None,
        fake_output: str = "allowed/output.txt",
        fake_commit: bool = False,
        no_change: bool = False,
        malformed: bool = False,
        partial_report: bool = False,
        report_status: str = "completed",
        expect_changes: bool = True,
        allow_path: str | None = "allowed",
        track_path: str | None = None,
        session: str | None = None,
        verify_commands: list[str] | None = None,
        verify_timeout: str = "10m",
        task_spec: dict | None = None,
        retry_read_only: int = 0,
        transient_failures: int = 0,
        extra_args: list[str] | None = None,
        extra_env: dict[str, str] | None = None,
    ) -> tuple[int, dict, Path, str, dict]:
        self.run_index += 1
        out_dir = self.external_path / f"artifacts-{self.run_index}"
        capture_path = self.external_path / f"capture-{self.run_index}.json"
        input_args: list[str]
        if task_spec is not None:
            spec = self.external_path / f"task-spec-{self.run_index}.json"
            spec.write_text(json.dumps(task_spec), encoding="utf-8")
            input_args = ["--task-spec", str(spec)]
        else:
            brief = self.external_path / f"brief-{self.run_index}.md"
            brief.write_text("# Objective\n\nCreate the fixture output.\n", encoding="utf-8")
            input_args = ["--brief", str(brief)]
        argv = [
            str(SCRIPT),
            "--cwd",
            str(self.repository.path),
            *input_args,
            "--engine",
            engine,
            "--heartbeat-seconds",
            "0",
            "--out-dir",
            str(out_dir),
        ]
        if expect_changes:
            argv.append("--expect-changes")
        if model:
            argv.extend(["--model", model])
        if variant:
            argv.extend(["--variant", variant])
        if allow_path:
            argv.extend(["--allow-path", allow_path])
        if track_path:
            argv.extend(["--track-path", track_path])
        if session:
            argv.extend(["--session", session])
        if retry_read_only:
            argv.extend(["--retry-read-only", str(retry_read_only)])
        for verification_command in verify_commands or []:
            argv.extend(["--verify-command", verification_command])
        argv.extend(["--verify-timeout", verify_timeout])
        argv.extend(extra_args or [])
        environment = {
            **{key: "" for keys in RUNNER.HOST_MARKERS.values() for key in keys},
            "FAKE_CAPTURE": str(capture_path),
            "FAKE_COMMIT": "1" if fake_commit else "0",
            "FAKE_MALFORMED": "1" if malformed else "0",
            "FAKE_PARTIAL_REPORT": "1" if partial_report else "0",
            "FAKE_REPORT_STATUS": report_status,
            "FAKE_NO_CHANGE": "1" if no_change else "0",
            "FAKE_OUTPUT": fake_output,
            "FAKE_TRANSIENT_FAILURES": str(transient_failures),
            "FAKE_TRANSIENT_COUNT_PATH": str(self.external_path / f"transient-count-{self.run_index}.txt"),
            "XDG_CACHE_HOME": str(self.external_path / f"cache-{self.run_index}"),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
        }
        environment.update(extra_env or {})
        output = io.StringIO()
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, environment),
            contextlib.redirect_stdout(output),
        ):
            exit_code = RUNNER.main()
        result = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
        capture = json.loads(capture_path.read_text(encoding="utf-8")) if capture_path.exists() else {}
        return exit_code, result, out_dir, output.getvalue(), capture

    def test_same_host_hands_off_a_brief_without_starting_an_executor_or_taking_a_lease(self) -> None:
        cache = self.external_path / "native-cache"
        support = RUNNER.bundled_module("execution_support")
        with support.workspace_lease(self.repository.path, cache):
            code, result, out, summary, capture = self.run_main(
                model="gpt-6-sol",
                extra_env={"CODEX_THREAD_ID": "native-parent", "AGENT_EXECUTOR_HOME": str(cache)},
            )
        self.assertEqual((code, result["status"], result["task_outcome"]), (0, "native_handoff", "not_run"))
        self.assertEqual((result["transport"], result["host"], result["engine"]), ("native", "codex", "codex"))
        self.assertEqual(result["model"], "gpt-6-sol")
        brief = Path(result["submitted_brief_path"]).read_text()
        self.assertIn("Create the fixture output.", brief)
        self.assertIn("EXECUTION AND REPORT CONTRACT", brief)
        self.assertNotIn("# Live run messages", brief)
        self.assertEqual(capture, {})
        self.assertFalse((self.repository.path / "allowed/output.txt").exists())
        self.assertFalse((cache / "mailbox-v1/runs").exists())
        self.assertIn(f"AGENT_RESULT={out.resolve() / 'result.json'}", summary)
        self.assertIn("collaboration.spawn_agent", result["native_instructions"])
        self.assertIn("codex_tui", result["native_instructions"])

    def test_native_handoff_supports_each_host_and_read_only_scratch(self) -> None:
        for engine, tool in (
            ("codex", "collaboration.spawn_agent"),
            ("claude", "Agent"),
            ("agy", "invoke_subagent"),
            ("opencode", "native subagent"),
        ):
            with self.subTest(engine=engine):
                code, result, _out, _summary, capture = self.run_main(
                    engine=engine,
                    expect_changes=False,
                    allow_path=None,
                    extra_args=["--host", engine],
                )
                self.assertEqual((code, result["status"]), (0, "native_handoff"))
                self.assertIn(tool, result["native_instructions"])
                self.assertTrue(Path(result["scratch_dir"]).is_dir())
                self.assertIn(result["scratch_dir"], Path(result["submitted_brief_path"]).read_text())
                self.assertEqual(capture, {})

    def test_same_host_executor_override_still_executes_and_audits(self) -> None:
        code, result, _out, _summary, capture = self.run_main(extra_args=["--host", "codex", "--transport", "executor"])
        self.assertEqual((code, result["status"], result["session_id"]), (0, "completed", "codex-thread-1"))
        self.assertEqual((self.repository.path / "allowed/output.txt").read_text(), "executor output\n")
        self.assertEqual(capture["argv"][0], "exec")

    def test_explicit_native_rejects_wrong_host_and_executor_boundaries(self) -> None:
        for arguments in (
            ["--host", "claude"],
            ["--host", "codex", "--detach"],
            ["--host", "codex", "--session", "existing-thread"],
            ["--host", "codex", "--continue"],
            ["--host", "codex", "--claude-config-dir", "/tmp/other-profile"],
        ):
            with self.subTest(arguments=arguments), self.assertRaises(RUNNER.RunnerError) as caught:
                self.run_main(extra_args=["--transport", "native", *arguments])
            self.assertEqual(caught.exception.exit_code, 4)

    def test_native_handoff_validates_task_scope_before_writing_artifacts(self) -> None:
        with self.assertRaises(RUNNER.RunnerError) as caught:
            self.run_main(allow_path="../escape", extra_args=["--host", "codex"])
        self.assertEqual(caught.exception.exit_code, 4)
        self.assertFalse((self.external_path / "artifacts-1").exists())

    def test_auto_transport_preserves_existing_executor_boundaries(self) -> None:
        base = ["--brief", "task.md", "--engine", "claude", "--host", "claude"]
        fresh = RUNNER.parse_args(base)
        self.assertEqual(RUNNER.decide_transport(fresh, "claude"), "native")
        for flags in (
            ["--detach"],
            ["--session", "original-session"],
            ["--continue"],
            ["--resume-result", "result.json"],
            ["--completion-event", "/tmp/event.json"],
            ["--mailbox-run-id", "original-run"],
            ["--dry-run"],
            ["--claude-config-dir", "/tmp/other-profile"],
        ):
            with self.subTest(flags=flags):
                args = RUNNER.parse_args([*base, *flags])
                self.assertEqual(RUNNER.decide_transport(args, "claude"), "executor")

    def test_native_task_spec_handoff_retains_authoritative_scope(self) -> None:
        code, result, _out, _summary, capture = self.run_main(
            task_spec={
                "objective": "Create the bounded output",
                "repository_root": str(self.repository.path),
                "current_state": "Output is missing",
                "pre_existing_changes": [],
                "plan": ["Write allowed/output.txt"],
                "allow_paths": ["allowed/"],
                "track_paths": [],
                "development_checks": [],
                "acceptance_criteria": ["Output is under allowed only"],
            },
            allow_path=None,
            extra_args=["--host", "codex", "--transport", "native"],
        )
        self.assertEqual((code, result["status"], result["allowed_paths"]), (0, "native_handoff", ["allowed"]))
        self.assertIn("Create the bounded output", Path(result["submitted_brief_path"]).read_text())
        self.assertEqual(capture, {})

    def test_codex_default_records_scoped_delta_and_uses_stdin(self) -> None:
        exit_code, result, out_dir, summary, capture = self.run_main()
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["task_outcome"], "complete")
        self.assertEqual(result["reported_outcome"], "complete")
        self.assertEqual(result["verification"]["status"], "not_requested")
        self.assertEqual(result["engine"], "codex")
        self.assertEqual(result["model"], "gpt-5.6-luna")
        self.assertEqual(result["effort"]["bound"], "max")
        self.assertIn('model_reasoning_effort="max"', result["command"])
        self.assertEqual(result["session_id"], "codex-thread-1")
        self.assertEqual(result["run_delta"]["changed_paths"], ["allowed/output.txt"])
        self.assertIn("--dangerously-bypass-approvals-and-sandbox", result["command"])
        self.assertIn("EXECUTION AND REPORT CONTRACT", capture["stdin"])
        self.assertNotIn(capture["stdin"], result["command"])
        self.assertIn("AGENT_STATUS=completed", summary)
        self.assertIn("AGENT_OUTCOME=complete", summary)
        self.assertIn("AGENT_VERIFICATION_STATUS=not_requested", summary)
        self.assertIn("AGENT_LIFECYCLE=executor_started", summary)
        self.assertIn("AGENT_LIFECYCLE=executor_finished", summary)
        self.assertIn("AGENT_REVIEW=", summary)
        self.assertTrue(result["final_message"].startswith("### STATUS"))
        self.assertEqual(result["review"]["changed_file_count"], 1)
        self.assertEqual(result["review"]["files"][0]["added_lines"], 1)
        self.assertEqual(result["review"]["files"][0]["removed_lines"], 0)
        self.assertEqual(stat.S_IMODE(out_dir.stat().st_mode), 0o700)
        for artifact in out_dir.iterdir():
            self.assertEqual(stat.S_IMODE(artifact.stat().st_mode), 0o600)

    def test_archetype_route_is_persisted_for_telemetry(self) -> None:
        route_config = self.external_path / "routes.json"
        route_config.write_text(
            json.dumps(
                {
                    "routes": {
                        "debug-invariants": {
                            "engine": "codex",
                            "model": "gpt:luna",
                            "effort": "max",
                        }
                    }
                }
            ),
            encoding="utf-8",
        )
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            extra_args=["--route", "debug-invariants"],
            extra_env={"AGENT_EXECUTOR_CONFIG": str(route_config)},
        )

        self.assertEqual(exit_code, 0)
        self.assertEqual(result["route"], "debug-invariants")
        self.assertEqual(result["task_archetype"], "debug-invariants")

    def test_explicit_effort_overrides_preferred_luna_effort(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(extra_args=["--effort", "low"])
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["effort"]["bound"], "low")

    def test_model_catalog_uses_cache_and_force_refreshes(self) -> None:
        count_path = self.external_path / "catalog-count.txt"
        cache_root = self.external_path / "catalog-cache"
        environment = {
            "FAKE_CATALOG_COUNT": str(count_path),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
        }
        with mock.patch.dict(os.environ, environment):
            first = RUNNER.discover_engine_catalog("agy")
            second = RUNNER.discover_engine_catalog("agy")
            refreshed = RUNNER.discover_engine_catalog("agy", refresh=True)

        self.assertEqual(first["cache"]["status"], "miss")
        self.assertEqual(second["cache"]["status"], "hit")
        self.assertEqual(refreshed["cache"]["status"], "refreshed")
        self.assertEqual(count_path.read_text(encoding="utf-8").splitlines(), ["agy", "agy"])
        cache_path = cache_root / "orchestrate" / "models-v1.json"
        self.assertEqual(stat.S_IMODE(cache_path.stat().st_mode), 0o600)

    def test_catalog_scopes_are_private_and_binary_changes_invalidate_same_version(self):
        routing = RUNNER._MODEL_ROUTING_MOD
        count = self.external_path / "catalog-count.txt"
        env = {
            "FAKE_CATALOG_COUNT": str(count),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(self.external_path / "scope-cache"),
        }
        with mock.patch.dict(os.environ, env):

            def lookup(profile):
                selected = RUNNER.executor_environment("agy", agy_home=self.external_path / profile)
                with routing.catalog_environment("agy", selected):
                    return RUNNER.discover_engine_catalog("agy")

            first = lookup("first-profile")
            self.assertEqual(lookup("first-profile")["cache"]["status"], "hit")
            for patch in ({"partial": True}, {"models": []}, {"complete": False}, {"models": None}):
                routing.store_catalog_in_cache("agy", {**first, **patch})
                self.assertEqual(lookup("first-profile")["cache"]["status"], "hit")
            other = lookup("second-profile")
            self.assertNotEqual(first["profile_scope"], other["profile_scope"])
            self.assertNotIn("second-profile", json.dumps(other))
            exe = self.external_path / "agy"
            exe.write_text(exe.read_text() + "\n# replacement of same version\n")
            self.assertEqual(lookup("second-profile")["cache"]["status"], "miss")
            self.assertEqual(count.read_text().splitlines(), ["agy"] * 3)
            self.assertIsNone(routing._CATALOG_ENV.get())

    def test_concurrent_catalog_misses_share_a_single_probe(self):
        from concurrent.futures import ThreadPoolExecutor

        count = self.external_path / "catalog-count.txt"
        env = {
            "FAKE_CATALOG_COUNT": str(count),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(self.external_path / "shared"),
        }
        barrier = threading.Barrier(2)

        def discover():
            barrier.wait(timeout=5)
            return RUNNER.discover_engine_catalog("agy")["cache"]["status"]

        with mock.patch.dict(os.environ, env), ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [pool.submit(discover) for _ in range(2)]
            self.assertCountEqual([j.result(timeout=15) for j in jobs], ["miss", "hit"])
        self.assertEqual(count.read_text().splitlines(), ["agy"])

    def test_profile_change_blocks_resume_before_dispatch(self):
        code, first, directory, *_ = self.run_main()
        self.assertEqual(code, 0)
        result_path = directory / "result.json"
        previous = json.loads(result_path.read_text())
        self.assertTrue(previous["profile_scope"])
        previous["profile_scope"] = "other"
        result_path.write_text(json.dumps(previous))
        code, result, _, _, capture = self.run_main(
            session=first["session_id"], expect_changes=False, extra_args=["--resume-result", str(result_path)]
        )
        self.assertNotEqual(code, 0)
        self.assertIn("selected profile", json.dumps(result))
        self.assertEqual(capture, {})

    def test_advisor_reuses_daily_catalog_then_withholds_retired_model(self):
        count = self.external_path / "advice-count.txt"
        cache_root = self.external_path / "advice-cache"
        model = "gemini-4-carbon-high"
        env = {
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
            "FAKE_AGY_MODELS": model,
            "FAKE_CATALOG_COUNT": str(count),
            "ORKEST_DISABLE_AUTO_MODEL_SYNC": "0",
        }
        advisor = RUNNER.bundled_module("advisor")

        def recommend():
            advice = {"candidate": {"engine": "agy", "model": model}}
            advisor.check_recommendation(advice)
            return advice["candidate"]

        with mock.patch.dict(os.environ, env):
            self.assertEqual(recommend()["model"], model)
            self.assertEqual(recommend()["model"], model)
            self.assertEqual(count.read_text().splitlines(), ["agy"])
            cache = cache_root / "orchestrate" / "models-v1.json"
            data = json.loads(cache.read_text())
            data["platforms"]["agy"]["cached_at_epoch"] -= 86401
            cache.write_text(json.dumps(data))
            with mock.patch.dict(os.environ, {"FAKE_AGY_MODELS": "gemini-4-hydrogen-high"}):
                self.assertIsNone(recommend())
            self.assertEqual(count.read_text().splitlines(), ["agy", "agy"])

    def test_kiro_model_catalog_reads_the_current_login(self) -> None:
        response = self.external_path / "kiro-models.json"
        response.write_text(
            json.dumps(
                {
                    "default_model": "auto",
                    "models": [
                        {"model_name": "auto", "rate_multiplier": 1, "rate_unit": "Credit"},
                        {
                            "model_id": "claude-sonnet-5",
                            "model_name": "Claude Sonnet",
                            "description": "Model served by Kiro",
                            "rate_multiplier": 1.3,
                            "rate_unit": "Credit",
                        },
                        {"model_name": "claude-sonnet-5"},
                        {"name": "nova-example", "rate_multiplier": 0.7, "rate_unit": "Credit"},
                        {"model_name": "invalid model ID"},
                    ],
                }
            ),
            encoding="utf-8",
        )
        executable = self.external_path / "kiro-cli"
        executable.write_text(
            "#!/bin/sh\n"
            'case "$*" in\n'
            "  --version) printf 'kiro-cli 3.8.1\\n' ;;\n"
            '  "chat --agent-engine v3 --no-interactive --list-models --format json")\n'
            '    if [ "$KIRO_TEST_LOGGED_OUT" = 1 ]; then\n'
            "      printf 'Not logged in. Run kiro-cli login.\\n' >&2; exit 1\n"
            "    fi\n"
            '    cat "$KIRO_TEST_RESPONSE" ;;\n'
            "  *) exit 21 ;;\n"
            "esac\n",
            encoding="utf-8",
        )
        executable.chmod(0o755)
        env = {
            **os.environ,
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "KIRO_TEST_LOGGED_OUT": "0",
            "KIRO_TEST_RESPONSE": str(response),
        }
        command = [sys.executable, "-B", str(SCRIPT), "models", "--engine", "kiro", "--format", "json"]

        def catalog() -> dict:
            result = subprocess.run(command, env=env, capture_output=True, text=True, check=True, timeout=10)
            return json.loads(result.stdout)["platforms"][0]

        live = catalog()
        self.assertEqual(live["status"], "live")
        self.assertEqual(live["executable"], str(executable))
        self.assertEqual(
            [(model["id"], model["default"], model["composite"]) for model in live["models"]],
            [("auto", True, True), ("claude-sonnet-5", False, False), ("nova-example", False, False)],
        )
        self.assertEqual(live["models"][1]["description"], "Model served by Kiro")
        self.assertEqual(live["models"][1]["display_name"], "Claude Sonnet")
        self.assertEqual(live["models"][1]["rate_multiplier"], 1.3)
        self.assertEqual(RUNNER.select_live_model("kiro", None, live), ("nova-example", "lowest_kiro_rate"))
        self.assertEqual(RUNNER.select_live_model("kiro", "auto", live), ("auto", "exact_user_request"))
        response.write_text('{"models":[{"model_id":"nova-example"}]}', encoding="utf-8")
        self.assertIn("no valid rate_multiplier", catalog()["error"])
        response.write_text("unexpected output", encoding="utf-8")
        self.assertEqual(catalog()["error"], "kiro-cli returned invalid model-list JSON")
        env["KIRO_TEST_LOGGED_OUT"] = "1"
        failed = catalog()
        self.assertEqual(failed["status"], "failed")
        self.assertIn("Not logged in. Run kiro-cli login.", failed["error"])

    def test_requested_model_miss_refreshes_a_cached_catalog_once(self) -> None:
        count_path = self.external_path / "miss-refresh-count.txt"
        cache_root = self.external_path / "miss-refresh-cache"
        environment = {
            "FAKE_AGY_MODELS": "gemini-3.6-flash-high",
            "FAKE_CATALOG_COUNT": str(count_path),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
        }
        with mock.patch.dict(os.environ, environment):
            RUNNER.discover_engine_catalog("agy")
            with mock.patch.dict(
                os.environ,
                {"FAKE_AGY_MODELS": "gemini-3.6-flash-high\ngemini-new"},
            ):
                (
                    _executable,
                    _version,
                    _available,
                    model,
                    selection,
                    catalog,
                ) = RUNNER.executor_preflight("agy", "gemini-new")

        self.assertEqual(model, "gemini-new")
        self.assertEqual(selection, "exact_user_request")
        self.assertEqual(catalog["cache"]["status"], "refreshed")
        self.assertEqual(count_path.read_text(encoding="utf-8").splitlines(), ["agy", "agy"])

    def test_cli_version_change_invalidates_cached_catalog(self) -> None:
        count_path = self.external_path / "version-count.txt"
        cache_root = self.external_path / "version-cache"
        environment = {
            "FAKE_AGY_VERSION": "agy test 1.0",
            "FAKE_CATALOG_COUNT": str(count_path),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
        }
        with mock.patch.dict(os.environ, environment):
            RUNNER.discover_engine_catalog("agy")
            with mock.patch.dict(os.environ, {"FAKE_AGY_VERSION": "agy test 2.0"}):
                changed = RUNNER.discover_engine_catalog("agy")

        self.assertEqual(changed["version"], "agy test 2.0")
        self.assertEqual(changed["cache"]["status"], "miss")
        self.assertEqual(count_path.read_text(encoding="utf-8").splitlines(), ["agy", "agy"])

    def test_catalog_lists_codex_and_never_invokes_claude_for_discovery(self) -> None:
        cache_root = self.external_path / "table-cache"
        unsafe_call = self.external_path / "claude-unsafe.txt"
        environment = {
            "FAKE_CLAUDE_UNSAFE_CALL": str(unsafe_call),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
        }
        with mock.patch.dict(os.environ, environment):
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                exit_code = RUNNER.models_main(["--engine", "codex", "--engine", "claude", "--format", "json"])
        payload = json.loads(output.getvalue())
        codex, claude = payload["platforms"]
        self.assertEqual(exit_code, 0)
        self.assertIn(
            "gpt-5.6-luna",
            [model["id"] for model in codex["models"]],
        )
        self.assertNotIn("codex-hidden", [model["id"] for model in codex["models"]])
        # Claude has no model-list command: the catalog offers tier aliases without invoking Claude.
        self.assertEqual(claude["status"], "live")
        self.assertEqual(
            [model["id"] for model in claude["models"]],
            ["opus", "sonnet", "haiku", "fable", "claude-mythos-5-2"],
        )
        self.assertEqual(
            RUNNER.select_live_model("claude", "mythos", claude),
            ("claude-mythos-5-2", "exact_user_request"),
        )
        self.assertFalse(unsafe_call.exists())

    def test_catalog_filters_by_engine_and_model_substring(self) -> None:
        environment = {
            "FAKE_AGY_MODELS": ("gemini-3.6-flash-high\ngemini-3.6-flash-low\nclaude-sonnet-4-6"),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(self.external_path / "match-cache"),
        }
        with mock.patch.dict(os.environ, environment):
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                exit_code = RUNNER.models_main(
                    [
                        "--engine",
                        "agy",
                        "--match",
                        "gemini-3.6-flash",
                        "--match",
                        "high",
                        "--format",
                        "json",
                    ]
                )
        payload = json.loads(output.getvalue())
        self.assertEqual(exit_code, 0)
        self.assertEqual(len(payload["platforms"]), 1)
        self.assertEqual(
            [model["id"] for model in payload["platforms"][0]["models"]],
            ["gemini-3.6-flash-high"],
        )

    def test_agy_uses_current_model_id_and_redacts_brief_preview(self) -> None:
        exit_code, result, _out_dir, _summary, capture = self.run_main(engine="agy")
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["model"], "gemini-3.8-flash-medium")
        self.assertEqual(result["session_id"], "11111111-1111-1111-1111-111111111111")
        self.assertIn("--dangerously-skip-permissions", result["command"])
        self.assertIn("--print=<brief omitted>", result["command"])
        self.assertEqual(capture["term"], "dumb")
        self.assertEqual(capture["no_color"], "1")

    def test_current_agy_reads_the_brief_from_stdin(self) -> None:
        with mock.patch.dict(os.environ, {"FAKE_AGY_VERSION": "agy 1.2.11"}):
            exit_code, result, _out_dir, _summary, capture = self.run_main(engine="agy")
        self.assertEqual(exit_code, 0)
        self.assertIn("--input-format", result["command"])
        self.assertNotIn("--print=<brief omitted>", result["command"])
        [message] = capture["stream_input"]
        self.assertEqual(message["event"], "user")
        self.assertIn("EXECUTION AND REPORT CONTRACT", message["message"]["content"])

    def test_opencode_glm_uses_high_variant_and_nonsharing_full_permissions(
        self,
    ) -> None:
        exit_code, result, _out_dir, _summary, capture = self.run_main(engine="opencode")
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["model"], "openrouter/~z-ai/glm-flash-latest")
        self.assertEqual(result["variant"], "high")
        self.assertEqual(result["session_id"], "ses_opencode_1")
        self.assertEqual(capture["permission"], json.dumps("allow"))
        self.assertEqual(capture["auto_share"], "false")
        self.assertEqual(capture["disable_autoupdate"], "true")
        runtime_config = json.loads(capture["config_content"])
        self.assertEqual(runtime_config["permission"], "allow")
        self.assertEqual(runtime_config["agent"]["build"]["permission"], "allow")
        self.assertEqual(runtime_config["share"], "disabled")
        self.assertIn("--auto", result["command"])
        self.assertIn("--pure", result["command"])
        self.assertNotIn("--share", result["command"])
        self.assertLess(
            result["command"].index("Execute the attached execution brief exactly and return its required report."),
            result["command"].index("--file"),
        )
        opencode_final = _out_dir / "final-output.txt"
        self.assertTrue(opencode_final.is_file())
        self.assertEqual(stat.S_IMODE(opencode_final.stat().st_mode), 0o600)
        self.assertIn("### STATUS", opencode_final.read_text(encoding="utf-8"))

    def test_opencode_deepseek_profile_is_selectable_at_high(self) -> None:
        model = "openrouter/deepseek/deepseek-v4-flash"
        exit_code, result, _out_dir, _summary, _capture = self.run_main(engine="opencode", model=model, variant="high")
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["model"], model)
        self.assertEqual(result["variant"], "high")

    def test_opencode_v2_command_flags(self) -> None:
        with mock.patch.dict(os.environ, {"FAKE_OPENCODE_VERSION": "opencode v2.0.20"}):
            exit_code, result, _out_dir, _summary, _capture = self.run_main(engine="opencode")
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["model"], "openrouter/~z-ai/glm-flash-latest")
        self.assertEqual(result["variant"], "high")
        self.assertIn("--auto", result["command"])
        self.assertNotIn("--pure", result["command"])
        self.assertNotIn("--variant", result["command"])
        self.assertNotIn("--dir", result["command"])
        self.assertIn("openrouter/~z-ai/glm-flash-latest#high", result["command"])
        self.assertIn("--file", result["command"])

    def test_opencode_caches_version_and_switches_when_upgraded_to_v2(self) -> None:
        cache_root = self.external_path / "opencode-cache"
        env_v1 = {
            "FAKE_OPENCODE_VERSION": "1.18.4-test",
            "XDG_CACHE_HOME": str(cache_root),
        }
        with mock.patch.dict(os.environ, env_v1):
            exit_code, result1, _out1, _sum1, _cap1 = self.run_main(engine="opencode")
            self.assertEqual(exit_code, 0)
            self.assertIn("--pure", result1["command"])

        # Simulate user upgrading opencode to v2
        self.repository.git("clean", "-fd")
        env_v2 = {
            "FAKE_OPENCODE_VERSION": "2.0.20",
            "XDG_CACHE_HOME": str(cache_root),
        }
        with mock.patch.dict(os.environ, env_v2):
            exit_code, result2, _out2, _sum2, _cap2 = self.run_main(engine="opencode")
            self.assertEqual(exit_code, 0)
            self.assertNotIn("--pure", result2["command"])
            self.assertIn("openrouter/~z-ai/glm-flash-latest#high", result2["command"])

    def test_read_only_kiro_preflight_preserves_permissions_for_crash_receipt(self):
        with mock.patch.object(RUNNER, "executor_preflight", side_effect=RUNNER.RunnerError("test", 4)):
            code, result, *_ = self.run_main(engine="kiro", allow_path=None, expect_changes=False)
        self.assertEqual(code, 4)
        self.assertEqual(result["status"], "preflight_failed")
        self.assertFalse(result["full_permissions"])
        self.assertFalse(RUNNER._ACTIVE_SEGMENT["full_permissions"])

    def test_ignored_metadata_records_overwrites_and_removals_without_reading_contents(self):
        self.repository.write("plans/existing", "before")
        self.repository.write("plans/removed", "before")
        root = self.repository.path
        with mock.patch.object(Path, "open", side_effect=AssertionError("opened ignored content")):
            before = RUNNER.ignored_metadata(root)
        self.repository.write("plans/existing", "changed")
        (root / "plans/removed").unlink()
        self.assertEqual(RUNNER.ignored_changes(root, before), ["plans/existing", "plans/removed"])

    def test_verifier_overwriting_ignored_output_is_a_mutation(self):
        code, result, *_ = self.run_main(
            allow_path="plans",
            fake_output="plans/output",
            extra_args=["--user-scope", "plans"],
            verify_commands=["echo changed > plans/output"],
        )
        self.assertEqual(code, 26, result["status"])
        self.assertTrue(result["verification_changed_workspace"])

    def test_scoped_ignored_changes(self):
        self.repository.write("plans/private.txt", "untouched")
        code, result, *_ = self.run_main(fake_output="plans/secret", extra_args=["--user-scope", "allowed"])
        self.assertEqual(code, 22)
        self.assertEqual(result["scope_violations"], ["plans/secret"])
        self.assertNotIn("plans/private.txt", json.dumps(result))

    def test_resume_setup_failure_does_not_consume_turn(self):
        with mock.patch.object(RUNNER, "default_agent_cache_dir", return_value=self.external_path / "claims"):
            code, first, directory, *_ = self.run_main()
            self.assertEqual(code, 0)
            options = dict(
                session=first["session_id"],
                expect_changes=False,
                extra_args=["--resume-result", str(directory / "result.json")],
            )
            with mock.patch.object(RUNNER, "executor_environment", side_effect=RuntimeError("setup")):
                with self.assertRaisesRegex(RuntimeError, "setup"):
                    self.run_main(**options)
            self.assertEqual(self.run_main(**options)[0], 0)
            with self.assertRaisesRegex(RUNNER.RunnerError, "already started"):
                self.run_main(**options)

    def test_resume_handoff_release_and_exclusion(self):
        with mock.patch.object(RUNNER, "default_agent_cache_dir", return_value=self.external_path):
            previous = {"resume_token": "first"}
            with self.assertRaises(FileNotFoundError), RUNNER.resume_handoff(previous):
                raise FileNotFoundError("missing CLI")
            ready = self.external_path / "ready.json"
            with self.assertRaises(OSError), RUNNER.resume_handoff(previous, ready=ready):
                raise OSError("before rename")
            with self.assertRaises(OSError), RUNNER.resume_handoff(previous, ready=ready):
                with self.assertRaisesRegex(RUNNER.RunnerError, "already started"):
                    RUNNER.claim_resume(previous)
                ready.touch()
                raise OSError("after rename")
            with self.assertRaisesRegex(RUNNER.RunnerError, "already started"):
                RUNNER.claim_resume(previous)

    def test_narrowed_resume_still_audits_ignored_outputs(self):
        code, first, directory, _, _ = self.run_main(
            allow_path="plans",
            track_path="plans/a.txt",
            fake_output="plans/a.txt",
            extra_args=["--user-scope", "plans", "--track-path", "plans/b.txt"],
        )
        self.assertEqual(code, 0)
        code, resumed, _, _, _ = self.run_main(
            allow_path="plans",
            track_path="plans/a.txt",
            fake_output="plans/b.txt",
            session=first["session_id"],
            extra_args=["--user-scope", "plans/a.txt", "--resume-result", str(directory / "result.json")],
        )
        self.assertEqual(code, 22)
        self.assertEqual(resumed["allowed_paths"], ["plans/a.txt"])
        self.assertEqual(resumed["scope_violations"], ["plans/b.txt"])
        self.assertIn("plans/b.txt", resumed["audit_paths"])

    def test_read_only_to_writer_rejected_including_new_task(self):
        code, first, directory, _, _ = self.run_main(allow_path=None, expect_changes=False, no_change=True)
        self.assertEqual(code, 0)
        flags = ["--resume-result", str(directory / "result.json")]
        spec = dict(
            objective="edit",
            repository_root=str(self.repository.path),
            current_state="missing",
            pre_existing_changes=[],
            plan=["edit"],
            allow_paths=["allowed"],
            track_paths=[],
            development_checks=[],
            acceptance_criteria=["done"],
        )
        for options in (
            dict(extra_args=flags),
            dict(allow_path=None, task_spec=spec, extra_args=[*flags, "--resume-new-task"]),
        ):
            code, result, _, _, capture = self.run_main(session=first["session_id"], **options)
            self.assertEqual((code, result["status"]), (4, "preflight_failed"))
            self.assertIn("read-only", result["error"])
            self.assertFalse(capture)

    def test_superseded_receipt_cannot_restore_a_broader_ceiling(self):
        common = dict(
            no_change=True, expect_changes=False, extra_env={"XDG_CACHE_HOME": str(self.external_path / "same-cache")}
        )
        code, first, directory, _, _ = self.run_main(**common, extra_args=["--user-scope", "allowed"])
        self.assertEqual(code, 0)
        flags = ["--resume-result", str(directory / "result.json")]
        code, _, _, _, _ = self.run_main(
            **common, session=first["session_id"], extra_args=[*flags, "--user-scope", "allowed/sub"]
        )
        self.assertEqual(code, 0)
        with self.assertRaisesRegex(RUNNER.RunnerError, "latest audited result"):
            self.run_main(**common, session=first["session_id"], extra_args=flags)

    def test_unaudited_sessions_refused_and_exact_sessions_forwarded(self):
        for engine in ("codex", "opencode"):
            with self.assertRaisesRegex(RUNNER.RunnerError, "--resume-result"):
                self.run_main(engine=engine, session="unaudited")
            code, first, directory, _, _ = self.run_main(engine=engine)
            self.assertEqual(code, 0)
            code, result, _, _, _ = self.run_main(
                engine=engine,
                session=first["session_id"],
                expect_changes=False,
                extra_args=["--resume-result", str(directory / "result.json")],
            )
            self.assertEqual(code, 0, result.get("error"))
            self.assertIn(first["session_id"], result["command"])
            self.repository.git("clean", "-fd")
        with self.assertRaisesRegex(RUNNER.RunnerError, "--resume-result"):
            self.run_main(extra_args=["--continue"])

    def test_scope_and_history_violations_override_success(self) -> None:
        exit_code, result, _out_dir, summary, _capture = self.run_main(fake_output="outside.txt")
        self.assertEqual(exit_code, 22)
        self.assertEqual(result["status"], "scope_violation")
        self.assertEqual(result["scope_violations"], ["outside.txt"])
        self.assertIn('AGENT_SCOPE_VIOLATIONS=["outside.txt"]', summary)

        self.repository.git("clean", "-fd")
        exit_code, result, _out_dir, summary, _capture = self.run_main(fake_commit=True)
        self.assertEqual(exit_code, 21)
        self.assertEqual(result["status"], "history_violation")
        self.assertIn("head", result["history_violations"])
        self.assertIn("AGENT_HISTORY_VIOLATIONS=", summary)

    def test_tracks_ignored_deliverable(self) -> None:
        tracked_path = "plans/feedback.md"
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            fake_output=tracked_path,
            allow_path=None,
            track_path=tracked_path,
        )
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["run_delta"]["changed_paths"], [tracked_path])
        self.assertEqual(result["run_delta"]["tracked_paths_changed"], [tracked_path])

    def test_malformed_report_and_missing_expected_change_fail(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(malformed=True)
        self.assertEqual(exit_code, 23)
        self.assertEqual(result["status"], "malformed_report")

        self.repository.git("clean", "-fd")
        exit_code, result, _out_dir, _summary, _capture = self.run_main(no_change=True)
        self.assertEqual(exit_code, 20)
        self.assertEqual(result["status"], "no_changes")

    def test_reported_blocker_skips_runner_verification(self) -> None:
        marker = self.external_path / "verification-should-not-run"
        exit_code, result, _out_dir, summary, _capture = self.run_main(
            report_status="BLOCKER (needs a decision)",
            verify_commands=[f"touch {marker}"],
        )
        self.assertEqual(exit_code, 24)
        self.assertEqual(result["status"], "blocked")
        self.assertEqual(result["task_outcome"], "blocked")
        self.assertEqual(result["reported_outcome"], "blocked")
        self.assertEqual(result["verification"]["status"], "skipped")
        self.assertEqual(
            result["verification"]["skipped_reason"],
            "runner_status:blocked",
        )
        self.assertFalse(marker.exists())
        self.assertIn("AGENT_OUTCOME=blocked", summary)

    def test_unknown_reported_status_is_malformed(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            report_status="Mostly complete",
        )
        self.assertEqual(exit_code, 23)
        self.assertEqual(result["status"], "malformed_report")
        self.assertEqual(result["reported_outcome"], "unknown")

    def test_incomplete_structured_report_is_malformed(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            partial_report=True,
        )
        self.assertEqual(exit_code, 23)
        self.assertEqual(result["status"], "malformed_report")
        self.assertFalse(result["report_contract_valid"])
        self.assertIn(
            "missing_heading:FILES CHANGED",
            result["report_contract_violations"],
        )

    def test_runner_owned_verification_passes_and_captures_private_logs(
        self,
    ) -> None:
        exit_code, result, out_dir, _summary, _capture = self.run_main(
            verify_commands=[
                "test -f allowed/output.txt",
                "printf 'runner verification passed\\n'",
            ],
        )
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["verification"]["status"], "passed")
        self.assertEqual(result["verification"]["completed_count"], 2)
        second = result["verification"]["commands"][1]
        self.assertEqual(second["stdout_tail"], ["runner verification passed"])
        self.assertEqual(
            stat.S_IMODE(Path(second["stdout_path"]).stat().st_mode),
            0o600,
        )
        self.assertFalse(result["verification_changed_workspace"])
        self.assertEqual(
            result["verification_delta"],
            {"changed_paths": [], "tracked_paths_changed": []},
        )
        self.assertIn(out_dir.resolve(), Path(second["stdout_path"]).parents)

    def test_runner_owned_verification_fails_fast(self) -> None:
        exit_code, result, _out_dir, summary, _capture = self.run_main(
            verify_commands=[
                "printf 'verification failed\\n' >&2; exit 7",
                "exit 0",
            ],
        )
        self.assertEqual(exit_code, 25)
        self.assertEqual(result["status"], "verification_failed")
        self.assertEqual(result["task_outcome"], "failed")
        self.assertEqual(result["verification"]["status"], "failed")
        self.assertEqual(result["verification"]["completed_count"], 1)
        first = result["verification"]["commands"][0]
        self.assertEqual(first["exit_code"], 7)
        self.assertEqual(first["stderr_tail"], ["verification failed"])
        self.assertIn("AGENT_VERIFICATION_STATUS=failed", summary)

    def test_runner_owned_verification_times_out(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            verify_commands=["sleep 1"],
            verify_timeout="0.05s",
        )
        self.assertEqual(exit_code, 25)
        self.assertEqual(result["status"], "verification_failed")
        self.assertEqual(result["verification"]["status"], "timed_out")
        self.assertEqual(
            result["verification"]["commands"][0]["status"],
            "timed_out",
        )

    def test_runner_owned_verification_may_not_mutate_the_worktree(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            verify_commands=["printf 'verification mutation\\n' > allowed/output.txt"],
        )
        self.assertEqual(exit_code, 26)
        self.assertEqual(result["status"], "verification_mutation")
        self.assertTrue(result["verification_changed_workspace"])
        self.assertEqual(
            result["verification_delta"]["changed_paths"],
            ["allowed/output.txt"],
        )

    def test_read_only_run_may_complete_without_changes(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            no_change=True, expect_changes=False, allow_path=None
        )
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["status"], "completed")

    def test_read_only_run_fails_if_executor_changes_a_path(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(expect_changes=False, allow_path=None)
        self.assertEqual(exit_code, 22)
        self.assertEqual(result["status"], "scope_violation")
        self.assertEqual(result["scope_violations"], ["allowed/output.txt"])

    def test_read_only_run_allows_scratch_artifacts_outside_repository(self) -> None:
        scratch_path = self.external_path / f"artifacts-{self.run_index + 1}" / "scratch-root" / "scratch" / "notes.txt"
        exit_code, result, out_dir, summary, capture = self.run_main(
            expect_changes=False,
            allow_path=None,
            fake_output=str(scratch_path),
        )
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["task_outcome"], "complete")
        self.assertEqual(result["scope_violations"], [])
        self.assertIsNotNone(result["scratch"])
        expected_scratch = (out_dir / "scratch-root" / "scratch").resolve()
        self.assertEqual(result["scratch"]["path"], str(expected_scratch))
        self.assertEqual(result["scratch"]["artifacts"], [{"path": "notes.txt", "size_bytes": 16}])
        self.assertIn("AGENT_SCRATCH=", summary)
        self.assertIn(str(expected_scratch), capture["stdin"])
        self.assertIn(str(expected_scratch), capture["argv"])

    def test_read_only_run_fails_on_scratch_symlink_escape(self) -> None:
        scratch_path = self.external_path / f"artifacts-{self.run_index + 1}" / "scratch-root" / "scratch" / "notes.txt"
        outside_target = self.external_path / "leak.txt"
        outside_target.write_text("leak\n", encoding="utf-8")
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            expect_changes=False,
            allow_path=None,
            fake_output=str(scratch_path),
            extra_env={"FAKE_SYMLINK_ESCAPE": str(outside_target)},
        )
        self.assertEqual(exit_code, 22)
        self.assertEqual(result["status"], "scope_violation")
        self.assertEqual(result["scope_violations"], ["scratch-escape:escape.txt"])

    def test_read_only_run_fails_on_path_traversal_from_scratch_into_checkout(self) -> None:
        scratch_path = self.external_path / f"artifacts-{self.run_index + 1}" / "scratch-root" / "scratch"
        tracked_file = self.repository.path / "tracked.txt"
        traversed_output = scratch_path / os.path.relpath(tracked_file, scratch_path)
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            expect_changes=False,
            allow_path=None,
            fake_output=str(traversed_output),
        )
        self.assertEqual(exit_code, 22)
        self.assertEqual(result["status"], "scope_violation")
        self.assertEqual(result["scope_violations"], ["tracked.txt"])

    def test_read_only_run_fails_on_path_traversal_outside_scratch(self) -> None:
        scratch_path = self.external_path / f"artifacts-{self.run_index + 1}" / "scratch-root" / "scratch"
        traversed_output = scratch_path / ".." / "escaped.txt"
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            expect_changes=False,
            allow_path=None,
            fake_output=str(traversed_output),
        )
        self.assertEqual(exit_code, 22)
        self.assertEqual(result["status"], "scope_violation")
        self.assertEqual(result["scope_violations"], ["scratch-escape:../escaped.txt"])

    def test_read_only_run_fails_on_path_traversal_into_run_directory(self) -> None:
        scratch_path = self.external_path / f"artifacts-{self.run_index + 1}" / "scratch-root" / "scratch"
        traversed_output = scratch_path / ".." / ".." / "escaped.txt"
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            expect_changes=False,
            allow_path=None,
            fake_output=str(traversed_output),
        )
        self.assertEqual(exit_code, 22)
        self.assertEqual(result["status"], "scope_violation")
        self.assertEqual(result["scope_violations"], ["scratch-escape:../../escaped.txt"])

    def test_read_only_run_fails_on_git_metadata_write(self) -> None:
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            expect_changes=False,
            allow_path=None,
            fake_output=".git/orchestrate-test-metadata",
        )
        self.assertEqual(exit_code, 22)
        self.assertEqual(result["status"], "scope_violation")
        self.assertEqual(result["scope_violations"], [".git/orchestrate-test-metadata"])

    def test_automatic_repair_rejects_changed_task_before_dispatch(self):
        task_spec = {
            "objective": "Create the bounded fixture output.",
            "repository_root": str(self.repository.path),
            "current_state": "The fixture repository accepts the focused output.",
            "pre_existing_changes": [],
            "plan": ["Create the output in the allowed directory."],
            "allow_paths": ["allowed/"],
            "track_paths": [],
            "development_checks": [],
            "acceptance_criteria": ["The output exists under allowed/ only."],
        }
        code, first, directory, *_ = self.run_main(task_spec=task_spec, allow_path=None)
        self.assertEqual(code, 0)
        digest = hashlib.sha256(json.dumps(task_spec).encode()).hexdigest()
        for flags in ([], ["--expected-task-sha256", digest]):
            with self.assertRaisesRegex(RUNNER.RunnerError, "task specification"):
                self.run_main(
                    task_spec={**task_spec, "allow_paths": ["."]},
                    allow_path=None,
                    expect_changes=False,
                    extra_args=["--repair-context", "test failure", *flags],
                )
            self.assertFalse((self.external_path / f"capture-{self.run_index}.json").exists())
        code, _, _, _, capture = self.run_main(
            task_spec=task_spec,
            allow_path=None,
            expect_changes=False,
            extra_args=["--repair-context", "test failure", "--expected-task-sha256", digest],
        )
        self.assertEqual(code, 0)
        self.assertTrue(capture)
        original = task_spec["objective"]
        task_spec["objective"] = "Unrelated replacement"
        code, result, _, _, capture = self.run_main(
            session=first["session_id"],
            task_spec=task_spec,
            allow_path=None,
            expect_changes=False,
            extra_args=["--resume-result", str(directory / "result.json"), "--repair-context", "test failure"],
        )
        self.assertNotEqual(code, 0)
        self.assertIn("does not match the task specification", json.dumps(result))
        self.assertEqual(capture, {})

        task_spec["objective"] = original
        code, result, _, _, capture = self.run_main(
            session=first["session_id"],
            task_spec=task_spec,
            allow_path=None,
            expect_changes=False,
            extra_args=["--resume-result", str(directory / "result.json"), "--repair-context", "test failure"],
        )
        self.assertEqual(code, 0, result.get("error"))
        self.assertIn("test failure", json.dumps(capture))
        self.assertEqual(result["task_fingerprint"], first["task_fingerprint"])

    def test_task_spec_is_the_authoritative_mutating_scope(self) -> None:
        task_spec = {
            "objective": "Create the bounded fixture output.",
            "repository_root": str(self.repository.path),
            "current_state": "The fixture repository accepts the focused output.",
            "pre_existing_changes": [],
            "plan": ["Create the output in the allowed directory."],
            "allow_paths": ["allowed/"],
            "track_paths": [],
            "development_checks": [],
            "acceptance_criteria": ["The output exists under allowed/ only."],
        }
        exit_code, result, _out_dir, _summary, _capture = self.run_main(
            task_spec=task_spec,
            allow_path=None,
        )
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["task_input"], "task_spec")
        self.assertEqual(result["allowed_paths"], ["allowed"])
        self.assertEqual(result["tracked_paths"], [])

    def test_task_spec_rejects_scope_flags_and_root_mismatch(self) -> None:
        spec = {
            "objective": "Read the fixture.",
            "repository_root": str(self.repository.path),
            "current_state": "The fixture exists.",
            "pre_existing_changes": [],
            "plan": ["Inspect the fixture."],
            "allow_paths": [],
            "track_paths": [],
            "development_checks": [],
            "acceptance_criteria": ["No mutation occurs."],
        }
        spec_path = self.external_path / "rejected-scope-spec.json"
        spec_path.write_text(json.dumps(spec), encoding="utf-8")
        with self.assertRaisesRegex(RUNNER.RunnerError, "derives scope"):
            RUNNER.resolve_execution_brief(
                RUNNER.parse_args(
                    [
                        "--task-spec",
                        str(spec_path),
                        "--allow-path",
                        "allowed",
                    ]
                ),
                repo=self.repository.path,
            )

        spec["repository_root"] = str(self.external_path)
        spec_path.write_text(json.dumps(spec), encoding="utf-8")
        with self.assertRaisesRegex(RUNNER.RunnerError, "exactly match --cwd"):
            RUNNER.resolve_execution_brief(
                RUNNER.parse_args(["--task-spec", str(spec_path)]),
                repo=self.repository.path,
            )

    def test_read_only_transient_failure_retries_without_relaxing_scope(self) -> None:
        exit_code, result, out_dir, _summary, _capture = self.run_main(
            no_change=True,
            expect_changes=False,
            allow_path=None,
            retry_read_only=1,
            transient_failures=1,
        )
        self.assertEqual(exit_code, 0)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(len(result["executor_attempts"]), 2)
        first, second = result["executor_attempts"]
        self.assertTrue(first["retrying"])
        self.assertTrue(first["transient_provider_failure"])
        self.assertFalse(first["workspace_changed"])
        self.assertTrue(Path(first["stderr_path"]).exists())
        self.assertFalse(second["retrying"])
        self.assertEqual(Path(second["stdout_path"]).resolve(), (out_dir / "stdout.txt").resolve())
        for artifact in (
            Path(first["final_output_path"]),
            Path(first["log_path"]),
            out_dir / "final-output.txt",
            out_dir / "executor.log",
        ):
            self.assertTrue(artifact.is_file(), str(artifact))
            self.assertEqual(stat.S_IMODE(artifact.stat().st_mode), 0o600)

    def test_retry_reinitializes_empty_final_output_and_log_before_second_attempt(self) -> None:
        seen_paths: list[tuple[Path, str]] = []
        original_write = RUNNER.write_private_text

        def recording_write(path: Path, text: str) -> None:
            seen_paths.append((path, text))
            original_write(path, text)

        with mock.patch.object(RUNNER, "write_private_text", side_effect=recording_write):
            exit_code, result, out_dir, _summary, _capture = self.run_main(
                no_change=True,
                expect_changes=False,
                allow_path=None,
                retry_read_only=1,
                transient_failures=1,
            )
        self.assertEqual((exit_code, result["status"]), (0, "completed"))
        log_inits = [
            text for path, text in seen_paths if path.resolve() == (out_dir / "executor.log").resolve() and text == ""
        ]
        final_inits = [
            text
            for path, text in seen_paths
            if path.resolve() == (out_dir / "final-output.txt").resolve() and text == ""
        ]
        self.assertEqual(len(log_inits), 2)
        self.assertEqual(len(final_inits), 2)

    def test_retry_read_only_rejects_a_mutating_scope(self) -> None:
        args = RUNNER.parse_args(
            [
                "--brief",
                "brief.md",
                "--allow-path",
                "allowed",
                "--retry-read-only",
                "1",
            ]
        )
        with self.assertRaisesRegex(RUNNER.RunnerError, "requires a read-only run"):
            RUNNER.validated_run_options(args)

    def test_unavailable_opencode_model_fails_preflight(self) -> None:
        exit_code, result, _out_dir, _summary, capture = self.run_main(
            engine="opencode", model="openrouter/missing/model"
        )
        self.assertEqual(exit_code, 14)
        self.assertEqual(result["status"], "preflight_failed")
        self.assertEqual(capture, {})

    def test_unavailable_codex_model_fails_before_executor_invocation(self) -> None:
        exit_code, result, _out_dir, _summary, capture = self.run_main(model="gpt-model-that-does-not-exist")
        self.assertEqual(exit_code, 14)
        self.assertEqual(result["status"], "preflight_failed")
        self.assertEqual(capture, {})

    def wait_for_detached_exit(self, output: str) -> None:
        # The worker writes its completion event and job status after publishing result.json.
        pid = int(
            next(
                line.removeprefix("AGENT_JOB_PID=") for line in output.splitlines() if line.startswith("AGENT_JOB_PID=")
            )
        )
        deadline = time.monotonic() + 20
        while RUNNER._pid_is_alive(pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(RUNNER._pid_is_alive(pid), f"detached worker {pid} did not exit before fixture teardown")

    def test_detached_mode_returns_without_polling_and_writes_result(self) -> None:
        brief = self.external_path / "detached-brief.md"
        brief.write_text("# Objective\n\nCreate the fixture output.\n", encoding="utf-8")
        capture_path = self.external_path / "detached-capture.json"
        cache_root = self.external_path / "detached-cache"
        environment = {
            "FAKE_CAPTURE": str(capture_path),
            "FAKE_OUTPUT": "allowed/output.txt",
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
        }
        argv = [
            str(SCRIPT),
            "--cwd",
            str(self.repository.path),
            "--brief",
            str(brief),
            "--detach",
            "--notify",
            "none",
            "--allow-path",
            "allowed",
            "--expect-changes",
            "--verify-command",
            "test -f allowed/output.txt",
        ]
        output = io.StringIO()
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, environment),
            contextlib.redirect_stdout(output),
        ):
            exit_code = RUNNER.main()
        result_line = next(line for line in output.getvalue().splitlines() if line.startswith("AGENT_RESULT="))
        result_path = Path(result_line.partition("=")[2])
        job_line = next(line for line in output.getvalue().splitlines() if line.startswith("AGENT_JOB="))
        job_path = Path(job_line.partition("=")[2])
        event_line = next(line for line in output.getvalue().splitlines() if line.startswith("AGENT_EVENT="))
        event_path = Path(event_line.partition("=")[2])
        event_id_line = next(line for line in output.getvalue().splitlines() if line.startswith("AGENT_EVENT_ID="))
        self.assertEqual(exit_code, 0)
        self.wait_for_detached_exit(output.getvalue())
        self.assertTrue(result_path.exists())
        self.assertTrue(event_path.exists())
        self.assertIn(cache_root.resolve(), job_path.parents)
        result = json.loads(result_path.read_text(encoding="utf-8"))
        event = json.loads(event_path.read_text(encoding="utf-8"))
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["task_outcome"], "complete")
        self.assertEqual(result["verification"]["status"], "passed")
        self.assertEqual(event["status"], "completed")
        self.assertEqual(event["task_outcome"], "complete")
        self.assertEqual(event["verification_status"], "passed")
        self.assertEqual(event["result_path"], str(result_path))
        self.assertEqual(event["deliveries"], [])
        self.assertEqual(event_id_line.partition("=")[2], event_path.stem)
        self.assertNotIn("AGENT_PROGRESS", output.getvalue())

    def test_detached_launch_fails_fast_when_another_executor_holds_the_worktree(self) -> None:
        brief = self.external_path / "held-brief.md"
        brief.write_text("# Objective\n\nCreate the fixture output.\n", encoding="utf-8")
        cache_root = self.external_path / "held-cache"
        environment = {
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
        }
        argv = [
            str(SCRIPT),
            "--cwd",
            str(self.repository.path),
            "--brief",
            str(brief),
            "--detach",
            "--notify",
            "none",
            "--allow-path",
            "allowed",
            "--expect-changes",
        ]
        support = RUNNER.bundled_module("execution_support")
        output = io.StringIO()
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, environment),
            contextlib.redirect_stdout(output),
        ):
            with support.workspace_lease(self.repository.path, RUNNER.default_agent_cache_dir()):
                with self.assertRaises(RUNNER.RunnerError) as caught:
                    RUNNER.main()
        self.assertEqual(caught.exception.exit_code, 27)
        self.assertNotIn("AGENT_JOB_STATUS=started", output.getvalue(), "no job may be reported as started")

    def test_detached_task_spec_preserves_derived_scope(self) -> None:
        task_spec = self.external_path / "detached-task-spec.json"
        task_spec.write_text(
            json.dumps(
                {
                    "objective": "Create the fixture output.",
                    "repository_root": str(self.repository.path),
                    "current_state": "The output directory is available.",
                    "pre_existing_changes": [],
                    "plan": ["Create the fixture output."],
                    "allow_paths": ["allowed"],
                    "track_paths": [],
                    "development_checks": [],
                    "acceptance_criteria": ["The output is in allowed/ only."],
                }
            ),
            encoding="utf-8",
        )
        cache_root = self.external_path / "detached-task-spec-cache"
        environment = {
            "FAKE_OUTPUT": "allowed/output.txt",
            "FAKE_CAPTURE": str(self.external_path / "detached-task-spec-capture.json"),
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(cache_root),
        }
        argv = [
            str(SCRIPT),
            "--cwd",
            str(self.repository.path),
            "--task-spec",
            str(task_spec),
            "--detach",
            "--notify",
            "none",
            "--expect-changes",
        ]
        output = io.StringIO()
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, environment),
            contextlib.redirect_stdout(output),
        ):
            exit_code = RUNNER.main()
        result_path = Path(
            next(line for line in output.getvalue().splitlines() if line.startswith("AGENT_RESULT=")).partition("=")[2]
        )
        self.assertEqual(exit_code, 0)
        self.wait_for_detached_exit(output.getvalue())
        result = json.loads(result_path.read_text(encoding="utf-8"))
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["task_input"], "task_spec")
        self.assertEqual(result["allowed_paths"], ["allowed"])

    def test_rejects_incompatible_variant_and_opencode_add_dir(self) -> None:
        brief = self.external_path / "invalid-brief.md"
        brief.write_text("# Objective\n\nNothing.\n", encoding="utf-8")
        with (
            mock.patch.object(
                sys,
                "argv",
                [str(SCRIPT), "--brief", str(brief), "--variant", "high"],
            ),
            self.assertRaises(RUNNER.RunnerError),
        ):
            RUNNER.main()

        with (
            mock.patch.object(
                sys,
                "argv",
                [
                    str(SCRIPT),
                    "--cwd",
                    str(self.repository.path),
                    "--brief",
                    str(brief),
                    "--engine",
                    "opencode",
                    "--add-dir",
                    str(self.external_path),
                ],
            ),
            self.assertRaises(RUNNER.RunnerError),
        ):
            RUNNER.main()


class RouteTests(unittest.TestCase):
    def resolve(self, *extra: str, config: dict | None = None) -> argparse.Namespace:
        with tempfile.TemporaryDirectory() as home:
            path = Path(home) / "config.json"
            if config is not None:
                path.write_text(json.dumps(config), encoding="utf-8")
            with mock.patch.dict(os.environ, {"AGENT_EXECUTOR_CONFIG": str(path)}):
                return RUNNER.resolve_route(RUNNER.parse_args(["--brief", "b.md", *extra]))

    def test_defaults_and_roles(self) -> None:
        plain = self.resolve()
        self.assertEqual((plain.engine, plain.model, plain.effort), ("codex", None, "max"))
        self.assertEqual(RUNNER.preferred_model("codex"), "gpt:luna")
        consult = self.resolve("--route", "consultation")
        self.assertEqual((consult.engine, consult.model, consult.effort), ("codex", "gpt:sol", "high"))
        glm = self.resolve("--route", "opencode")
        self.assertEqual((glm.engine, glm.model, glm.variant), ("opencode", "glm:flash", "high"))
        claude = self.resolve("--route", "claude")
        self.assertEqual((claude.engine, claude.model, claude.effort), ("claude", "claude:best", "high"))

    def test_explicit_flags_win_and_config_overrides(self) -> None:
        self.assertEqual(self.resolve("--route", "consultation", "--effort", "low").effort, "low")
        self.assertIsNone(
            self.resolve("--model", "gpt-6-luna").effort, "the route's effort belongs to the route's model"
        )
        custom = self.resolve(
            "--route",
            "implementation",
            config={"routes": {"implementation": {"engine": "codex", "model": "gpt-6-luna", "effort": "high"}}},
        )
        self.assertEqual((custom.model, custom.effort), ("gpt-6-luna", "high"))
        with self.assertRaises(RUNNER.RunnerError) as caught:
            self.resolve("--route", "nonexistent")
        self.assertEqual(caught.exception.exit_code, 4)


class PruneTests(unittest.TestCase):
    def test_prune_removes_old_acknowledged_state_and_keeps_unreviewed_results(self) -> None:
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {"AGENT_EXECUTOR_HOME": home}):
            root = Path(home)
            old = time.time() - 40 * 86400

            def job(name: str) -> Path:
                directory = root / "jobs-v1" / name / "run"
                directory.mkdir(parents=True)
                (directory / "result.json").write_text("{}", encoding="utf-8")
                return directory / "result.json"

            def event(name: str, result: Path, acknowledged: bool) -> Path:
                path = root / "completions-v1" / f"{name}.json"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(
                    json.dumps({"result_path": str(result), "acknowledged_at": "x" if acknowledged else None}),
                    encoding="utf-8",
                )
                return path

            reviewed, pending = job("reviewed"), job("pending")
            orphan_run = root / "runs-v1" / "old-foreground"
            orphan_run.mkdir(parents=True)
            paths = [
                event("reviewed", reviewed, True),
                event("pending", pending, False),
                root / "jobs-v1" / "reviewed",
                root / "jobs-v1" / "pending",
                orphan_run,
            ]
            for path in paths:
                os.utime(path, (old, old))
            dry = RUNNER.prune_state(14 * 86400, dry_run=True)
            self.assertEqual((dry["events"], dry["jobs"], dry["runs"]), (1, 1, 1))
            self.assertTrue((root / "jobs-v1" / "reviewed").exists(), "dry run removes nothing")
            RUNNER.prune_state(14 * 86400)
            self.assertFalse((root / "jobs-v1" / "reviewed").exists())
            self.assertFalse(orphan_run.exists())
            self.assertTrue((root / "jobs-v1" / "pending").exists(), "unacknowledged results are kept")
            self.assertTrue((root / "completions-v1" / "pending.json").exists())

    def test_durations_accept_days(self) -> None:
        self.assertEqual(RUNNER.parse_duration("14d", option="--older-than"), 14 * 86400)


class KiroExecutorTests(unittest.TestCase):
    def test_commands_keep_v3_and_apply_mode_specific_tool_trust(self) -> None:
        args = {"effort": "low", "session_id": "sess-example"}
        implementation = RUNNER.kiro_command("kiro-cli", "claude-sonnet-5", **args)
        read_only = RUNNER.kiro_command("kiro-cli", "claude-sonnet-5", agent="orkest-read", **args)
        self.assertEqual(
            implementation[:8],
            [
                "kiro-cli",
                "chat",
                "--no-interactive",
                "--agent-engine",
                "v3",
                "--output-format",
                "stream-json",
                "--model",
            ],
        )
        self.assertIn("--trust-tools=fs_read,grep,glob,fs_write,shell", implementation)
        self.assertIn("--trust-tools=", read_only)
        self.assertNotIn("--trust-all-tools", implementation)
        self.assertEqual(read_only[-4:], ["--effort", "low", "--resume-id", "sess-example"])

    def test_readers_use_a_private_profile(self) -> None:
        with (
            tempfile.TemporaryDirectory() as scratch,
            mock.patch.object(RUNNER, "default_agent_cache_dir", return_value=Path(scratch)),
        ):
            environment = {"KIRO_HOME": "/other/home", "KIRO_DEFAULT_SETTINGS": "/other/settings"}
            workspace = Path(scratch) / "repo"
            workspace.mkdir()
            executor_cwd = RUNNER.isolate_kiro_reader(environment, workspace, reading=True)
            self.assertNotEqual(executor_cwd, workspace)
            self.assertEqual(list(executor_cwd.iterdir()), [])
            profile = Path(environment["KIRO_HOME"]) / "agents" / "orkest-read.json"
            config = json.loads(profile.read_text(encoding="utf-8"))
            self.assertEqual(stat.S_IMODE(profile.stat().st_mode), 0o600)
            self.assertNotIn("KIRO_DEFAULT_SETTINGS", environment)
            self.assertEqual(config["tools"], ["read"])
            self.assertFalse(config["includeMcpJson"])
            self.assertFalse(config["includePowers"])
            denied = {rule["capability"] for rule in config["permissions"]["rules"] if rule["effect"] == "deny"}
            self.assertTrue({"shell", "fs_write", "mcp", "subagent"} <= denied)

    def test_captured_acp_output_keeps_text_credits_and_startup_errors(self) -> None:
        success = (FIXTURES / "kiro-v3-success.jsonl").read_text(encoding="utf-8")
        denied = (FIXTURES / "kiro-v3-tool-denial.jsonl").read_text(encoding="utf-8")
        mcp_failure = (FIXTURES / "kiro-v3-mcp-failure.jsonl").read_text(encoding="utf-8")
        answer, session, error = RUNNER.parse_kiro_output(success)
        self.assertEqual(answer, "Orkest Kiro smoke.")
        self.assertTrue(session and session.startswith("sess_"))
        self.assertIsNone(error)
        usage = RUNNER.bundled_module("usage").normalize_usage("kiro", success)
        self.assertEqual(usage["raw"][0]["unit"], "credit")
        self.assertGreater(usage["raw"][0]["value"], 0.0)
        self.assertIsNone(RUNNER.provider_terminal_error("kiro", denied))
        self.assertIn("these servers failed to start", RUNNER.provider_terminal_error("kiro", mcp_failure) or "")
        self.assertEqual(RUNNER.kiro_exit_error(3, ""), "Kiro MCP servers failed to start")
        self.assertEqual(RUNNER.kiro_exit_error(4, ""), "Kiro V3 session mode is unavailable")

    def test_named_kiro_shortcut_does_not_enter_the_static_route_catalog(self) -> None:
        static_routes = RUNNER.routes_module().load_routes()
        self.assertNotIn("kiro", static_routes)
        args = RUNNER.parse_args(["--brief", "-", "--route", "kiro"])
        resolved = RUNNER.resolve_route(args)
        self.assertEqual(resolved.engine, "kiro")
        self.assertIsNone(resolved.model)

    def test_kiro_personal_route_requires_opt_in(self) -> None:
        routes = RUNNER.routes_module()
        config = {"implementation": {"engine": "kiro", "model": "auto"}}
        with mock.patch.object(routes, "load_routes", return_value=config):
            args = RUNNER.parse_args(["--brief", "-", "--route", "implementation"])
            with self.assertRaisesRegex(RUNNER.RunnerError, "personal subscription"):
                RUNNER.resolve_route(args)
            args = RUNNER.parse_args(["--brief", "-", "--route", "implementation", "--engine", "kiro"])
            resolved = RUNNER.resolve_route(args)
            self.assertIsNone(resolved.model)
            self.assertEqual(resolved.account_tags, ["personal"])
            self.assertEqual(resolved.account_billing, "personal_subscription")


class NativeRouteAndProviderErrorTests(unittest.TestCase):
    # Reuse the integration fixtures without re-running the inherited tests.
    setUp = RunnerIntegrationTests.setUp
    tearDown = RunnerIntegrationTests.tearDown
    _write_executable = RunnerIntegrationTests._write_executable
    _write_fake_executors = RunnerIntegrationTests._write_fake_executors
    run_main = RunnerIntegrationTests.run_main

    def test_hosted_families_never_route_through_opencode(self) -> None:
        cases = {
            "openrouter/anthropic/claude-opus-4.6": "claude",
            "gitlab/duo-chat-opus-4-6": "claude",
            "gitlab/duo-chat-sonnet-4-5": "claude",
            "openrouter/openai/gpt-5.6": "codex",
            "gitlab/duo-chat-gpt-5": "codex",
            "openrouter/google/gemini-3.1-pro": "agy",
            "openrouter/z-ai/glm-5.3-flash": None,
            "openrouter/deepseek/deepseek-v4-flash": None,
            "openrouter/qwen/qwen3-coder": None,
            "~moonshotai/kimi-latest": None,
            "openrouter/openai/gpt-oss-120b": None,
            "openrouter/google/gemma-3-27b": None,
        }
        self.assertEqual({model: RUNNER.native_engine_for(model) for model in cases}, cases)

    def test_opencode_refuses_a_claude_model_before_any_provider_call(self) -> None:
        exit_code, result, _out, _summary, _capture = self.run_main(
            engine="opencode", model="openrouter/anthropic/claude-opus-4.6"
        )
        self.assertEqual(exit_code, 17)
        self.assertIn("--engine claude", result["error"])

    def test_claude_engine_runs_claude_code_with_the_brief_on_stdin_and_no_host_session(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"CLAUDECODE": "1", "CLAUDE_CODE_MESSAGING_TOKEN": "host-secret", "CLAUDE_CONFIG_DIR": "/host/profile"},
        ):
            exit_code, result, _out, _summary, capture = self.run_main(
                engine="claude", model="opus", extra_args=["--effort", "high", "--transport", "executor"]
            )
        self.assertEqual(exit_code, 0, result.get("error"))
        self.assertEqual(result["session_id"], "claude-session-1")
        self.assertIn("EXECUTION AND REPORT CONTRACT", capture["stdin"])
        self.assertIn("bypassPermissions", capture["argv"])
        self.assertEqual(capture["argv"][capture["argv"].index("--effort") + 1], "high")
        self.assertEqual(
            (capture["claudecode"], capture["claude_code_token"], capture["claude_config_dir"]), (None, None, None)
        )
        self.assertEqual(
            result["usage"]["totals"], {"fresh_input": 10, "cache_read": 200, "cache_write": 30, "output": 40}
        )

    def test_agy_quota_error_is_reported_as_provider_quota_exhausted(self) -> None:
        with mock.patch.dict(
            os.environ, {"FAKE_AGY_STATUS": "error", "FAKE_AGY_ERROR": "RESOURCE_EXHAUSTED (code 429): quota"}
        ):
            exit_code, result, _out, _summary, _capture = self.run_main(engine="agy")
        self.assertEqual((result["status"], exit_code), ("provider_quota_exhausted", 16))
        self.assertIn("RESOURCE_EXHAUSTED", result["provider_error"])

    def run_claude_fixture(self, fixture: str, **environment: str) -> tuple[int, dict, Path]:
        env = {"FAKE_CLAUDE_STDOUT_FILE": str(FIXTURES / fixture), **environment}
        with mock.patch.dict(os.environ, env):
            exit_code, result, out_dir, _summary, _capture = self.run_main(
                engine="claude",
                model="sonnet",
                verify_commands=["test -f allowed/output.txt"],
            )
        return exit_code, result, out_dir

    def test_claude_json_array_output_yields_the_report_and_runs_the_gates(self) -> None:
        # Claude Code with verbose output prints every message as one JSON array on a single line.
        exit_code, result, out_dir = self.run_claude_fixture("claude-2.1-json-array.json")
        self.assertEqual((result["status"], exit_code), ("completed", 0), result.get("error"))
        final_output = (out_dir / "final-output.txt").read_text(encoding="utf-8")
        self.assertTrue(final_output.startswith("### STATUS\n\nCOMPLETE"))
        self.assertEqual(result["reported_outcome"], "complete")
        self.assertEqual(result["verification"]["status"], "passed")
        self.assertEqual(result["session_id"], "00000000-0000-4000-8000-00000000c1a0")
        self.assertEqual(result["usage"]["totals"]["output"], 79761)

    def test_claude_model_content_mentioning_quota_is_not_a_provider_quota_error(self) -> None:
        # Regression: tool output and the report mention quota, rate limits and HTTP 429, and a
        # rate_limit_event says overage is rejected. None of that is a provider error.
        exit_code, result, out_dir = self.run_claude_fixture("claude-2.1-json-array-multi-result.json")
        self.assertEqual((result["status"], exit_code), ("completed", 0))
        self.assertIsNone(result["provider_error"])
        self.assertIn("plan.storageQuota", (out_dir / "final-output.txt").read_text(encoding="utf-8"))

    def test_claude_nonzero_exit_with_quota_words_in_content_is_an_ordinary_failure(self) -> None:
        exit_code, result, _out_dir = self.run_claude_fixture(
            "claude-2.1-json-array-multi-result.json", FAKE_CLAUDE_EXIT="1"
        )
        self.assertEqual((result["status"], exit_code), ("failed", 1))

    def test_claude_usage_limit_error_is_reported_as_provider_quota_exhausted(self) -> None:
        with mock.patch.dict(
            os.environ, {"FAKE_CLAUDE_ERROR": "Claude AI usage limit reached|1790427600", "FAKE_CLAUDE_EXIT": "1"}
        ):
            exit_code, result, _out, _summary, _capture = self.run_main(engine="claude", model="sonnet")
        self.assertEqual((result["status"], exit_code), ("provider_quota_exhausted", 16))
        self.assertIn("usage limit reached", result["provider_error"])

    def test_claude_rate_limit_on_stderr_is_reported_as_provider_quota_exhausted(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "FAKE_CLAUDE_STDERR": 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
                "FAKE_CLAUDE_EXIT": "1",
                "FAKE_NO_CHANGE": "1",
            },
        ):
            exit_code, result, _out, _summary, _capture = self.run_main(
                engine="claude", model="sonnet", expect_changes=False
            )
        self.assertEqual((result["status"], exit_code), ("provider_quota_exhausted", 16))

    def test_claude_and_agy_write_private_final_output_at_0600(self) -> None:
        for engine, model in (("claude", "sonnet"), ("agy", None)):
            with self.subTest(engine=engine):
                exit_code, result, out_dir, _summary, _capture = self.run_main(
                    engine=engine,
                    model=model,
                    fake_output=f"allowed/{engine}-output.txt",
                    extra_args=["--transport", "executor"],
                )
                self.assertEqual((exit_code, result["status"]), (0, "completed"), result.get("error"))
                final_output = out_dir / "final-output.txt"
                self.assertTrue(final_output.is_file())
                self.assertEqual(stat.S_IMODE(final_output.stat().st_mode), 0o600)
                self.assertIn("### STATUS", final_output.read_text(encoding="utf-8"))

    def test_doctor_rejects_self_trust_codex_hooks_in_delegated_runs(self) -> None:
        for env in ({"ORKEST_DELEGATED_RUN": "1"}, {"AGENT_EXECUTOR_RUN_ID": "run-123"}):
            with self.subTest(env=env), mock.patch.dict(os.environ, env):
                with self.assertRaisesRegex(ValueError, "delegated agent runs cannot self-trust Codex hooks"):
                    RUNNER.doctor_main(["--repair-messaging", "--trust-codex-hooks"])


if __name__ == "__main__":
    unittest.main()


class RunnerVersionTests(unittest.TestCase):
    def test_version_is_the_released_product_version(self) -> None:
        manifest = json.loads((SCRIPT.parents[2] / "package.json").read_text())
        self.assertEqual(manifest["name"], "orkest")
        self.assertEqual(RUNNER.RUNNER_VERSION, manifest["version"])

    def test_only_metadata_version_counts(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            skill_file = Path(directory) / "SKILL.md"
            skill_file.write_text(
                "---\nname: x\nversion: 9.9.9\nmetadata:\n  requirements: y\n  version: 1.2.3\n---\n\nversion: 8.8.8\n"
            )
            self.assertEqual(RUNNER.skill_version(skill_file), "1.2.3")
            skill_file.write_text("---\nname: x\nversion: 9.9.9\n---\n\n  version: 8.8.8\n")
            self.assertEqual(RUNNER.skill_version(skill_file), "unknown")
            self.assertEqual(RUNNER.skill_version(Path(directory) / "missing.md"), "unknown")


class StatusFormattingTests(unittest.TestCase):
    def outcome(self, text: str) -> str | None:
        report, extracted = RUNNER.extract_raw_final_report(text)
        return RUNNER.parse_reported_outcome(report, extracted)

    def test_decorated_status_tokens_parse(self) -> None:
        for text in (
            "STATUS\n`COMPLETE`",
            "**STATUS**\n**COMPLETE**",
            "## STATUS:\nCOMPLETE.",
            "## **STATUS**\n- `COMPLETE`",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.outcome(text), "complete")
        self.assertEqual(self.outcome("STATUS\n`BLOCKED` - no network"), "blocked")

    def test_qualified_complete_stays_unknown(self) -> None:
        self.assertEqual(self.outcome("STATUS\nCOMPLETE - except tests"), "unknown")


class ClaudeOutputParsingTests(unittest.TestCase):
    REPORT = "### STATUS\nCOMPLETE\n\n### FILES CHANGED\n- none\n"

    def result_event(self, text: str | None = None, **fields: object) -> dict:
        return {
            "type": "result",
            "subtype": "success",
            "is_error": False,
            "session_id": "s-1",
            "result": self.REPORT if text is None else text,
            **fields,
        }

    def test_fixture_array_single_line(self) -> None:
        text = (FIXTURES / "claude-2.1-json-array.json").read_text(encoding="utf-8")
        report, session, status, error = RUNNER.parse_claude_output(text)
        self.assertEqual((status, error, session), ("success", None, "00000000-0000-4000-8000-00000000c1a0"))
        self.assertTrue(report.startswith("### STATUS"))

    def test_fixture_with_several_results_uses_the_last(self) -> None:
        text = (FIXTURES / "claude-2.1-json-array-multi-result.json").read_text(encoding="utf-8")
        report, _session, status, _error = RUNNER.parse_claude_output(text)
        self.assertEqual(status, "success")
        self.assertTrue(report.startswith("### STATUS"), report[:80])

    def test_every_output_shape_yields_the_report(self) -> None:
        init = {"type": "system", "subtype": "init", "session_id": "s-1"}
        final = self.result_event()
        shapes = {
            "single object": json.dumps(final),
            "json array": json.dumps([init, final]),
            "pretty array": json.dumps([init, final], indent=2),
            "json lines": f"{json.dumps(init)}\n{json.dumps(final)}\n",
            "noise before json": f"warning: something\n{json.dumps([init, final])}\n",
            "envelope": json.dumps({"event": final}),
            "messages envelope": json.dumps({"messages": [init, final]}),
            "wrapped result text": json.dumps(self.result_event({"text": self.REPORT})),
            "content blocks": json.dumps(self.result_event([{"type": "text", "text": self.REPORT}])),
            "stream-json": "\n".join(
                json.dumps(event)
                for event in (
                    init,
                    {"type": "stream_event", "event": {"type": "content_block_delta"}, "session_id": "s-1"},
                    {"type": "assistant", "message": {"content": [{"type": "text", "text": "working"}]}},
                    final,
                )
            ),
        }
        for name, text in shapes.items():
            with self.subTest(shape=name):
                report, session, status, error = RUNNER.parse_claude_output(text)
                self.assertEqual((report, session, status, error), (self.REPORT, "s-1", "success", None))

    def test_helpers_accept_one_preparsed_event_list(self) -> None:
        text = json.dumps([{"type": "system", "subtype": "init", "session_id": "s-1"}, self.result_event()])
        events = RUNNER.parse_engine_events("claude", text)
        self.assertEqual(events, RUNNER.bundled_module("usage").claude_events(text))
        self.assertEqual(RUNNER.parse_claude_output("ignored", events), (self.REPORT, "s-1", "success", None))
        self.assertIsNone(RUNNER.provider_terminal_error("claude", "ignored", events))
        self.assertFalse(RUNNER.structured_quota_signal("claude", "ignored", events))
        usage = RUNNER.bundled_module("usage")
        self.assertEqual(
            usage.normalize_usage("claude", "ignored", parsed=events), usage.normalize_usage("claude", text)
        )
        self.assertEqual(usage.latest_cost("claude", "ignored", events), usage.latest_cost("claude", text))

    def test_no_result_stays_empty(self) -> None:
        for text in ("", "not json", json.dumps([{"type": "system", "subtype": "init", "session_id": "s-1"}])):
            with self.subTest(text=text[:20]):
                report, _session, status, _error = RUNNER.parse_claude_output(text)
                self.assertEqual((report, status), ("", "unknown"))

    def test_error_result_carries_the_error_not_a_report(self) -> None:
        text = json.dumps([self.result_event("API Error: 500", is_error=True, api_error_status=500)])
        report, _session, status, error = RUNNER.parse_claude_output(text)
        self.assertEqual((report, status), ("", "error"))
        self.assertIn("API Error: 500", error)
        # Error subtypes (e.g. error_max_turns) with is_error=False still parse as error.
        max_turns = json.dumps([self.result_event("", is_error=False, subtype="error_max_turns")])
        self.assertEqual(RUNNER.parse_claude_output(max_turns), ("", "s-1", "error", "error_max_turns"))

    def test_truncated_agy_stream_and_recovered_codex_error(self) -> None:
        truncated_agy = json.dumps({"event": "init", "init": {"conversation_id": "conv-99", "model": "gemini"}})
        self.assertEqual(RUNNER.parse_agy_output(truncated_agy), ("", "conv-99", "unknown"))
        recovered_codex = "\n".join(
            [
                json.dumps({"type": "error", "message": "Reconnecting... 1/5 (stream reading error)"}),
                json.dumps({"type": "turn.completed", "usage": {"input_tokens": 10, "output_tokens": 5}}),
            ]
        )
        self.assertIsNone(RUNNER.codex_terminal_error(recovered_codex))


class AgyOutputParsingTests(unittest.TestCase):
    REPORT = (
        "### STATUS\nCOMPLETE\n\n### FILES CHANGED\n- output_parsers.py\n\n"
        "### COMMANDS RUN\n- python3 -m unittest\n\n### VERIFICATION\n- passed\n\n"
        "### RISKS OR BLOCKERS\n- none\n"
    )

    def test_multiturn_result_recovers_earlier_valid_report_preserving_final_meta(self) -> None:
        flat_stream = "\n".join(
            [
                json.dumps(
                    {
                        "type": "result",
                        "status": "success",
                        "conversation_id": "conv-1",
                        "response": self.REPORT,
                        "error": "",
                    }
                ),
                json.dumps(
                    {
                        "type": "result",
                        "status": "SUCCESS",
                        "conversation_id": "conv-2",
                        "response": "Done! Summarized the changes.",
                        "error": "",
                    }
                ),
            ]
        )
        self.assertEqual(RUNNER.parse_agy_output(flat_stream), (self.REPORT, "conv-2", "success"))

        envelope_stream = "\n".join(
            [
                json.dumps(
                    {
                        "event": "result",
                        "result": {
                            "status": "SUCCESS",
                            "conversation_id": "conv-env",
                            "response": self.REPORT,
                        },
                    }
                ),
                json.dumps(
                    {
                        "event": "result",
                        "result": {
                            "status": "SUCCESS",
                            "conversation_id": "conv-env-final",
                            "response": "Short follow-up summary.",
                        },
                    }
                ),
            ]
        )
        self.assertEqual(RUNNER.parse_agy_output(envelope_stream), (self.REPORT, "conv-env-final", "success"))

    def test_multiturn_recovers_from_assistant_or_message_events_and_skips_user_role(self) -> None:
        cases = [
            {"type": "assistant", "content": self.REPORT},
            {"type": "message", "text": self.REPORT},
            {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": self.REPORT}]}},
        ]
        for event in cases:
            with self.subTest(event=event["type"]):
                stream = "\n".join(
                    [
                        json.dumps(event),
                        json.dumps(
                            {
                                "type": "result",
                                "status": "success",
                                "conversation_id": "conv-msg",
                                "response": "Short follow-up summary.",
                                "error": "",
                            }
                        ),
                    ]
                )
                self.assertEqual(RUNNER.parse_agy_output(stream), (self.REPORT, "conv-msg", "success"))

        user_only_stream = "\n".join(
            [
                json.dumps({"type": "message", "role": "user", "content": self.REPORT}),
                json.dumps(
                    {
                        "type": "result",
                        "status": "success",
                        "conversation_id": "conv-user",
                        "response": "Summary only.",
                        "error": "",
                    }
                ),
            ]
        )
        self.assertEqual(RUNNER.parse_agy_output(user_only_stream), ("Summary only.", "conv-user", "success"))

    def test_multiturn_terminal_error_does_not_fall_back_to_earlier_report(self) -> None:
        for status, error_msg, extra in (
            ("error", "", {}),
            ("failed", "Execution failed", {}),
            ("success", "quota exceeded", {}),
            ("success", "", {"is_error": True}),
        ):
            with self.subTest(status=status, error=error_msg, extra=extra):
                stream = "\n".join(
                    [
                        json.dumps(
                            {
                                "type": "result",
                                "status": "success",
                                "conversation_id": "conv-1",
                                "response": self.REPORT,
                                "error": "",
                            }
                        ),
                        json.dumps(
                            {
                                "type": "result",
                                "status": status,
                                "conversation_id": "conv-err",
                                "response": "Partial failure",
                                "error": error_msg,
                                **extra,
                            }
                        ),
                    ]
                )
                self.assertEqual(RUNNER.parse_agy_output(stream), ("Partial failure", "conv-err", status))
                expected_err = error_msg or None
                self.assertEqual(RUNNER.agy_terminal_error(stream), expected_err)

        earlier_error_ignored = "\n".join(
            [
                json.dumps(
                    {
                        "type": "result",
                        "status": "error",
                        "conversation_id": "conv-1",
                        "response": self.REPORT,
                        "error": "rate limit",
                    }
                ),
                json.dumps(
                    {
                        "type": "result",
                        "status": "success",
                        "conversation_id": "conv-2",
                        "response": "Summary without report headings.",
                        "error": "",
                    }
                ),
            ]
        )
        self.assertEqual(
            RUNNER.parse_agy_output(earlier_error_ignored),
            ("Summary without report headings.", "conv-2", "success"),
        )

    def test_multiturn_freeform_output_returns_final_response(self) -> None:
        freeform_stream = "\n".join(
            [
                json.dumps(
                    {
                        "type": "result",
                        "status": "success",
                        "conversation_id": "conv-1",
                        "response": "Initial analysis without report headings.",
                        "error": "",
                    }
                ),
                json.dumps(
                    {
                        "type": "result",
                        "status": "SUCCESS",
                        "conversation_id": "conv-2",
                        "response": "Final freeform consultation response.",
                        "error": "",
                    }
                ),
            ]
        )
        self.assertEqual(
            RUNNER.parse_agy_output(freeform_stream),
            ("Final freeform consultation response.", "conv-2", "success"),
        )


class ProviderQuotaDetectionTests(unittest.TestCase):
    CONTENT = (
        "docs mention live quota checks; form field plan.storageQuota; "
        "'The request rate limit was exceeded.' with status 429 from the mock; X-Rate-Limit-Retry-After-Seconds"
    )

    def test_fixture_stdout_never_signals_quota(self) -> None:
        for fixture in ("claude-2.1-json-array.json", "claude-2.1-json-array-multi-result.json"):
            text = (FIXTURES / fixture).read_text(encoding="utf-8")
            with self.subTest(fixture=fixture):
                self.assertIsNone(RUNNER.provider_terminal_error("claude", text))
                self.assertFalse(RUNNER.structured_quota_signal("claude", text))

    def test_model_content_is_not_a_provider_error_for_any_engine(self) -> None:
        streams = {
            "claude": json.dumps(
                [
                    {"type": "assistant", "message": {"content": [{"type": "text", "text": self.CONTENT}]}},
                    {"type": "result", "is_error": False, "result": self.CONTENT},
                ]
            ),
            "codex": json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": self.CONTENT}}),
            "opencode": json.dumps({"type": "text", "part": {"type": "text", "text": self.CONTENT}}),
            "agy": json.dumps({"type": "result", "status": "success", "response": self.CONTENT, "error": ""}),
        }
        for engine, stdout in streams.items():
            with self.subTest(engine=engine):
                error = RUNNER.provider_terminal_error(engine, stdout)
                self.assertIsNone(error)
                self.assertFalse(RUNNER.structured_quota_signal(engine, stdout))
                self.assertFalse(RUNNER.provider_quota_exhausted(error, ""))

    def test_bare_quota_vocabulary_does_not_match(self) -> None:
        for text in (
            "quota",
            "plan.storageQuota",
            "rate limit",
            "rate-limit",
            "usage limit",
            "credit balance",
            "The request rate limit was exceeded.",
            "checks the quota before sending",
        ):
            with self.subTest(text=text):
                self.assertFalse(RUNNER.provider_quota_exhausted(text))

    def test_real_provider_errors_still_match(self) -> None:
        cases = {
            "agy": json.dumps(
                {
                    "type": "result",
                    "status": "error",
                    "response": "",
                    "error": "RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.",
                }
            ),
            "claude-usage-limit": json.dumps(
                [
                    {
                        "type": "result",
                        "subtype": "success",
                        "is_error": True,
                        "result": "Claude AI usage limit reached|1790427600",
                    }
                ]
            ),
            "claude-hit-limit": json.dumps(
                {"type": "result", "is_error": True, "result": "You've hit your limit · resets 3pm"}
            ),
            "claude-api-429": json.dumps(
                {
                    "type": "result",
                    "is_error": True,
                    "result": 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
                }
            ),
            "claude-credits": json.dumps({"type": "result", "is_error": True, "result": "Credit balance is too low"}),
            "codex-turn-failed": json.dumps(
                {
                    "type": "turn.failed",
                    "error": {"message": "You've hit your usage limit. Upgrade to Pro or try again later."},
                }
            ),
            "codex-error": json.dumps(
                {"type": "error", "message": "exceeded retry limit, last status: 429 Too Many Requests"}
            ),
            "codex-quota": json.dumps(
                {"type": "error", "message": "Quota exceeded. Check your plan and billing details."}
            ),
            "opencode": json.dumps(
                {
                    "type": "error",
                    "error": {
                        "name": "APIError",
                        "data": {
                            "message": "Insufficient credits. Add more using https://openrouter.ai/settings/credits",
                            "statusCode": 402,
                        },
                    },
                }
            ),
        }
        for name, stdout in cases.items():
            engine = name.split("-")[0]
            with self.subTest(case=name):
                error = RUNNER.provider_terminal_error(engine, stdout)
                self.assertIsNotNone(error)
                self.assertTrue(RUNNER.provider_quota_exhausted(error, ""), error)

    def test_structured_signals(self) -> None:
        rejected = {"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "rateLimitType": "five_hour"}}
        overage_only = {
            "type": "rate_limit_event",
            "rate_limit_info": {"status": "allowed", "overageStatus": "rejected"},
        }
        self.assertTrue(RUNNER.structured_quota_signal("claude", json.dumps([rejected])))
        self.assertFalse(RUNNER.structured_quota_signal("claude", json.dumps([overage_only])))
        self.assertTrue(
            RUNNER.structured_quota_signal("claude", json.dumps({"type": "assistant", "error": "rate_limit"}))
        )
        self.assertTrue(
            RUNNER.structured_quota_signal(
                "claude", json.dumps({"type": "result", "is_error": True, "api_error_status": 429})
            )
        )
        self.assertTrue(
            RUNNER.structured_quota_signal(
                "opencode",
                json.dumps(
                    {
                        "type": "error",
                        "error": {"name": "APIError", "data": {"message": "Too Many Requests", "statusCode": 429}},
                    }
                ),
            )
        )

    def test_stderr_messages(self) -> None:
        for line in (
            "ERROR: Quota exceeded. Check your plan and billing details.",
            "Error: 429 Too Many Requests",
            "API Error: 429 rate_limit_error",
            "error: insufficient_quota",
        ):
            with self.subTest(line=line):
                self.assertTrue(RUNNER.provider_quota_exhausted(None, line))
        self.assertFalse(
            RUNNER.provider_quota_exhausted(None, "warning: config mentions quota and rate limit settings")
        )


class SteerTests(unittest.TestCase):
    """`steer` on detached jobs driven by fake executors: no model is ever called."""

    setUp = RunnerIntegrationTests.setUp
    _write_executable = RunnerIntegrationTests._write_executable
    _write_fake_executors = RunnerIntegrationTests._write_fake_executors

    def tearDown(self) -> None:
        # Release any still-blocked fake so no detached runner outlives the temporary directories.
        for release in self.external_path.glob("release-*"):
            release.write_text("go", encoding="utf-8")
        for job in getattr(self, "launched", []):
            self.wait_until(lambda job=job: not RUNNER.runner_process_alive(job["pid"], job["event_path"]), timeout=30)
        RunnerIntegrationTests.tearDown(self)

    def wait_until(self, condition, *, timeout: float = 20.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return True
            time.sleep(0.05)
        return False

    def environment(self, **extra: str) -> dict[str, str]:
        return {
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "XDG_CACHE_HOME": str(self.external_path / "steer-cache"),
            **extra,
        }

    def launch(
        self,
        *,
        engine: str = "codex",
        model: str | None = None,
        block: bool = True,
        silent: bool = False,
        extra_env: dict[str, str] | None = None,
        extra_args: tuple[str, ...] = (),
    ) -> dict:
        self.run_index += 1
        index = self.run_index
        brief = self.external_path / f"steer-brief-{index}.md"
        brief.write_text("# Objective\n\nCreate the fixture output.\n", encoding="utf-8")
        environment = self.environment(
            FAKE_CAPTURE=str(self.external_path / f"steer-capture-{index}.json"),
            FAKE_OUTPUT="allowed/output.txt",
            FAKE_BLOCK="1" if block else "0",
            FAKE_BLOCK_SILENT="1" if silent else "0",
            FAKE_STARTED=str(self.external_path / f"started-{index}"),
            FAKE_RELEASE=str(self.external_path / f"release-{index}"),
            **(extra_env or {}),
        )
        argv = [
            str(SCRIPT),
            "--cwd",
            str(self.repository.path),
            "--brief",
            str(brief),
            "--engine",
            engine,
            "--detach",
            "--notify",
            "none",
            "--allow-path",
            "allowed",
            "--expect-changes",
            "--verify-command",
            "test -f allowed/output.txt",
            "--timeout",
            "5m",
        ]
        if model:
            argv += ["--model", model]
        argv += extra_args
        output = io.StringIO()
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, environment),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(RUNNER.main(), 0)
        values = dict(line.split("=", 1) for line in output.getvalue().splitlines() if line.startswith("AGENT_"))
        job_path = Path(values["AGENT_JOB"])
        job = {
            "job_dir": job_path.parent,
            "job_path": job_path,
            "event_path": values["AGENT_EVENT"],
            "event_id": values["AGENT_EVENT_ID"],
            "result_path": Path(values["AGENT_RESULT"]),
            "pid": int(values["AGENT_JOB_PID"]),
            "mailbox": values["AGENT_MAILBOX"],
            "capture": Path(environment["FAKE_CAPTURE"]),
            "started": Path(environment["FAKE_STARTED"]),
            "release": Path(environment["FAKE_RELEASE"]),
        }
        self.launched = [*getattr(self, "launched", []), job]
        if block:
            state_path = job["job_dir"] / RUNNER.STEER_STATE_NAME
            self.assertTrue(
                self.wait_until(
                    lambda: (
                        job["started"].exists()
                        and state_path.exists()
                        and json.loads(state_path.read_text())["phase"] == "executor_running"
                    )
                )
            )
        return job

    def launch_auto_correct(
        self,
        rounds: list[dict[str, str]],
        verify_command: str = "grep -qx fixed allowed/output.txt",
        *,
        allow_path: str = "allowed",
        extra_env: dict[str, str] | None = None,
        extra_args: tuple[str, ...] = (),
    ) -> dict:
        self.run_index += 1
        index = self.run_index
        brief = self.external_path / f"auto-correct-steer-brief-{index}.md"
        brief.write_text("# Objective\n\nCreate the fixture output.\n", encoding="utf-8")
        capture = self.external_path / f"auto-correct-steer-capture-{index}.json"
        count = self.external_path / f"auto-correct-steer-rounds-{index}.txt"
        log = self.external_path / f"auto-correct-steer-invocations-{index}.jsonl"
        resume_sleep_marker = self.external_path / f"auto-correct-steer-resume-{index}.txt"
        environment = self.environment(
            **{
                "FAKE_CAPTURE": str(capture),
                "FAKE_CAPTURE_LOG": str(log),
                "FAKE_ROUNDS": json.dumps(rounds),
                "FAKE_ROUNDS_COUNT": str(count),
                "FAKE_RESUME_SLEEP": "30",
                "FAKE_RESUME_SLEEP_MARKER": str(resume_sleep_marker),
                "FAKE_BLOCK": "0",
                "FAKE_OUTPUT": "allowed/output.txt",
                **(extra_env or {}),
            }
        )
        argv = [
            str(SCRIPT),
            "--cwd",
            str(self.repository.path),
            "--brief",
            str(brief),
            "--engine",
            "codex",
            "--detach",
            "--notify",
            "none",
            "--allow-path",
            allow_path,
            "--expect-changes",
            "--verify-command",
            verify_command,
            "--auto-correct",
            "1",
            "--timeout",
            "2m",
            *extra_args,
        ]
        output = io.StringIO()
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, environment),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(RUNNER.main(), 0)
        values = dict(line.split("=", 1) for line in output.getvalue().splitlines() if line.startswith("AGENT_"))
        job = {
            "job_dir": Path(values["AGENT_JOB"]).parent,
            "job_path": Path(values["AGENT_JOB"]),
            "event_path": values["AGENT_EVENT"],
            "event_id": values["AGENT_EVENT_ID"],
            "result_path": Path(values["AGENT_RESULT"]),
            "pid": int(values["AGENT_JOB_PID"]),
            "mailbox": values["AGENT_MAILBOX"],
            "capture": capture,
            "invocation_log": log,
            "round_count": count,
            "resume_started": resume_sleep_marker,
        }
        self.launched = [*getattr(self, "launched", []), job]
        return job

    def steer(self, reference: str, message: str, *extra: str, env: dict[str, str] | None = None) -> tuple[int, str]:
        output = io.StringIO()
        argv = [str(SCRIPT), "steer", reference, "--message", message, *extra]
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, self.environment(**(env or {}))),
            contextlib.redirect_stdout(output),
        ):
            return RUNNER.main(), output.getvalue()

    def steer_refused(
        self, reference: str, *extra: str, message: str = "Look at the parser instead."
    ) -> RUNNER.RunnerError:
        with self.assertRaises(RUNNER.RunnerError) as caught:
            self.steer(reference, message, *extra)
        return caught.exception

    def test_a_codex_run_stops_when_its_account_starts_spending_credits(self) -> None:
        codex_home = self.external_path / "codex-home"
        job = self.launch(extra_env={"CODEX_HOME": str(codex_home)})
        log = codex_home / "sessions" / "2026" / "10" / "22" / "rollout-2026-10-22T00-00-00-codex-thread-1.jsonl"
        log.parent.mkdir(parents=True)

        def line(balance: str) -> str:
            stamp = RUNNER.utc_now().replace("+00:00", "Z")
            limits = {"primary": {"used_percent": 30.0}, "credits": {"has_credits": True, "balance": balance}}
            return json.dumps({"timestamp": stamp, "payload": {"type": "token_count", "rate_limits": limits}}) + "\n"

        log.write_text(line("250.0") + line("249.5"), encoding="utf-8")
        self.assertTrue(self.wait_until(job["result_path"].exists, timeout=40))
        result = json.loads(job["result_path"].read_text())
        self.assertEqual(result["status"], "stopped_credits")
        self.assertEqual(result["exit_code"], RUNNER.EXIT_STOPPED_CREDITS)
        self.assertEqual(result["credits_stop"]["reason"], "account_balance_falling")
        self.assertEqual(result["verification"]["status"], "skipped")
        self.assertEqual(len(result["executor_attempts"]), 1)

    def wait_event(self, event_reference: str) -> dict:
        with mock.patch.dict(os.environ, self.environment()):
            path = RUNNER.completion_event_path_from_reference(event_reference)
            return list(
                RUNNER.wait_for_completion_events([path], repository=None, timeout_seconds=60, poll_seconds=0.05)
            )[-1]

    def test_multi_hop_detached_resume_preserves_limits_and_agy_options(self):
        root = self.external_path / "chain"
        flags = ["--agy-mode", "accept-edits", "--agy-planner", "planner", "--agy-executor", "executor"]
        for index, scope in enumerate([["src"], ["src/a", "tests"], None]):
            folder = root if not index else root / "steers" / str(index)
            folder.mkdir(parents=True)
            launch = [
                sys.executable,
                str(SCRIPT),
                "--cwd",
                str(self.repository.path),
                "--brief",
                "sample",
                "--engine",
                "agy",
                *flags,
            ]
            (folder / "job.json").write_text(json.dumps(dict(user_scope=scope, command=launch)))
        (folder / RUNNER.STEER_STATE_NAME).write_text("{}")
        (folder / "run").mkdir()
        result = folder / "run/result.json"
        result.write_text(json.dumps(dict(session_id="example", allowed_paths=["src"])))
        for fresh in (True, False):
            argv = RUNNER.resume_command_for_job(root, root / "msg", fresh=fresh)
            self.assertEqual(argv[argv.index("--user-scope") + 1], "src/a")
            for key, value in zip(flags[::2], flags[1::2], strict=True):
                self.assertEqual(argv[argv.index(key) + 1], value)
        with self.assertRaisesRegex(RUNNER.RunnerError, "ceiling"):
            RUNNER.resume_command_for_job(root, root / "msg", extra_allow_paths=["src/b"])
        result.write_text(json.dumps(dict(session_id="example", allowed_paths=[])))
        with self.assertRaisesRegex(RUNNER.RunnerError, "read-only"):
            RUNNER.resume_command_for_job(root, root / "msg", extra_allow_paths=["src/a"])

    def test_interrupt_with_history_change_stops_at_audit(self):
        job = self.launch()
        self.repository.git("commit", "--allow-empty", "-qm", "synthetic")
        code, output = self.steer(job["event_id"], "Continue")
        self.assertEqual(code, 0, output)
        event = self.wait_event(job["event_id"])
        result = json.loads(Path(event["result_path"]).read_text())
        self.assertEqual(result["status"], "history_violation")
        self.assertFalse((self.repository.path / "allowed/output.txt").exists())

    def test_steer_stops_before_second_executor_on_interrupted_violation(self):
        job = self.launch(extra_args=("--user-scope", "allowed"))
        self.repository.write("outside.txt", "unexpected")
        code, output = self.steer(job["event_id"], "Continue")
        self.assertEqual(code, 0, output)
        event = self.wait_event(job["event_id"])
        result = json.loads(Path(event["result_path"]).read_text())
        self.assertEqual(result["status"], "scope_violation")
        self.assertIn("outside.txt", result["scope_violations"])
        self.assertFalse((self.repository.path / "allowed/output.txt").exists())
        record = result["steering"]["steers"][-1]
        self.assertEqual((record["status"], record["reason"]), ("blocked", "scope_violation"))
        self.assertEqual([item["segment"] for item in result["executor_attempts"]], [0])
        job_state = json.loads((Path(result["steering"]["job_dir"]) / RUNNER.STEER_STATE_NAME).read_text())
        self.assertEqual(job_state["steers"][-1]["status"], "blocked")
        interrupted = json.loads(job["result_path"].read_text())
        self.assertIn("git_identity_after", interrupted)
        self.assertIn("git_after", interrupted)

    def test_codex_steer_resumes_the_same_session_under_the_same_contract(self) -> None:
        cache = self.external_path / "steer-cache" / "orchestrate"
        key = hashlib.sha256(os.fsencode(str(self.repository.path.resolve()))).hexdigest()
        job = self.launch(
            extra_env={"FAKE_RESUME_SLEEP": "1.5", "FAKE_LEASE_PROBE": str(cache / "worktree-locks-v1" / f"{key}.lock")}
        )
        with mock.patch.dict(os.environ, self.environment()):
            mailbox = RUNNER.bundled_module("peer_mailbox")
            mailbox_info = mailbox.run_info(mailbox.root(), job["event_id"])
            worker = mailbox.load(mailbox.peer_path(mailbox.root(), mailbox_info["worker"]))
            question = mailbox.send(
                mailbox.root(),
                sender=worker,
                to=mailbox_info["conductor"],
                text="Does steering keep this conversation?",
                kind="question",
                client_id="before-steer",
            )
        message = "New lead: the root cause is in the tokenizer, not the parser."
        exit_code, output = self.steer(job["event_id"], message, "--cwd", str(self.repository.path))
        self.assertEqual(exit_code, 0)
        values = dict(line.split("=", 1) for line in output.splitlines())
        self.assertEqual(values["AGENT_STEER_STATUS"], "accepted")
        self.assertEqual(values["AGENT_SESSION"], "codex-thread-1")
        self.assertEqual(values["AGENT_STEERED_FROM"], job["event_id"])
        self.assertNotEqual(values["AGENT_EVENT_ID"], job["event_id"])

        # The continuation runs under the job's lease: no second runner can start meanwhile.
        support = RUNNER.bundled_module("execution_support")
        with mock.patch.dict(os.environ, self.environment()), self.assertRaises(support.ContractError):
            with support.workspace_lease(self.repository.path, RUNNER.default_agent_cache_dir()):
                pass

        # Waiting on the original event follows the job to its continuation.
        event = self.wait_event(job["event_id"])
        self.assertEqual(event["event_id"], values["AGENT_EVENT_ID"])
        self.assertEqual(event["steered_from"], [job["event_id"]])
        result = json.loads(Path(values["AGENT_RESULT"]).read_text(encoding="utf-8"))
        self.assertEqual((result["status"], result["verification"]["status"]), ("completed", "passed"))
        self.assertEqual(result["mailbox"]["run"], job["event_id"])
        self.assertEqual(result["mailbox"]["conductor"], job["mailbox"])
        with mock.patch.dict(os.environ, self.environment()):
            self.assertEqual(mailbox.run_history(mailbox.root(), job["event_id"])["messages"][0]["id"], question["id"])
        self.assertEqual(result["command"][1:4], ["exec", "resume", "codex-thread-1"])
        self.assertEqual(result["session_id"], "codex-thread-1")
        self.assertEqual(result["allowed_paths"], ["allowed"])
        self.assertEqual(result["verification_commands"], ["test -f allowed/output.txt"])
        self.assertEqual(result["run_delta"]["changed_paths"], ["allowed/output.txt"])
        self.assertEqual([attempt["segment"] for attempt in result["executor_attempts"]], [0, 1])
        self.assertTrue(result["executor_attempts"][0]["steered"])
        steer = result["steering"]["steers"][0]
        self.assertEqual(
            (steer["steer_id"], steer["session_id"], steer["previous_event_id"]), (1, "codex-thread-1", job["event_id"])
        )
        self.assertEqual(steer["message_sha256"], RUNNER.text_fingerprint(message))

        capture = json.loads(job["capture"].read_text(encoding="utf-8"))
        self.assertTrue(capture["lease_held"], "the resumed executor must still hold the worktree lease")
        for expected in (
            "STEERING UPDATE 1",
            message,
            "Paths you may change: allowed",
            "test -f allowed/output.txt",
            "EXECUTION AND REPORT CONTRACT",
            "RISKS OR BLOCKERS",
        ):
            self.assertIn(expected, capture["stdin"])

        # Audit trail: the message, request and answer stay in the job directory.
        steer_dir = job["job_dir"] / "steers" / "1"
        self.assertEqual((steer_dir / "message.txt").read_text(encoding="utf-8"), message)
        self.assertEqual(json.loads((steer_dir / "response.json").read_text())["status"], "accepted")
        self.assertTrue((steer_dir / "request.json").exists())
        self.assertEqual(stat.S_IMODE((steer_dir / "message.txt").stat().st_mode), 0o600)
        # The detached runner publishes its completion event before recording its final steering phase.
        ledger_path = job["job_dir"] / RUNNER.STEER_STATE_NAME
        self.assertTrue(self.wait_until(lambda: json.loads(ledger_path.read_text())["phase"] == "finished"))
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        self.assertEqual(ledger["steers"][0]["event_id"], values["AGENT_EVENT_ID"])

        # The interrupted segment is superseded and pre-acknowledged; the inbox shows one result to review.
        original = json.loads(Path(job["event_path"]).read_text(encoding="utf-8"))
        self.assertEqual((original["status"], original["superseded_by"]), ("steered", values["AGENT_EVENT_ID"]))
        self.assertIsNotNone(original["acknowledged_at"])
        self.assertEqual(json.loads(job["result_path"].read_text())["status"], "steered")
        with mock.patch.dict(os.environ, self.environment()):
            inbox, _errors = RUNNER.completion_events(repository=self.repository.path, include_acknowledged=False)
        self.assertEqual([item["event_id"] for item in inbox], [values["AGENT_EVENT_ID"]])

        # A steered job can be addressed again by its new event; once finished, the correction resumes the
        # session as a new run from the newest segment's result.
        resumed = self.steer_finished(values["AGENT_EVENT_ID"], "One more fix.", "again")
        self.assertEqual(resumed["AGENT_STEER_STATUS"], "resumed")
        self.assertEqual(resumed["AGENT_RESUMED_FROM"], values["AGENT_RESULT"])
        self.assertEqual(Path(resumed["AGENT_JOB"]), job["job_dir"] / "steers" / "2" / "job.json")
        self.assertEqual(self.wait_event(resumed["AGENT_EVENT_ID"])["status"], "completed")

    def test_each_resumable_engine_continues_its_own_session(self) -> None:
        cases = {
            "claude": ("opus", "--resume"),
            "agy": (None, "--conversation"),
            "opencode": (None, "--session"),
        }
        for engine, (model, flag) in cases.items():
            with self.subTest(engine=engine):
                self.repository.git("clean", "-fdq")
                job = self.launch(engine=engine, model=model)
                exit_code, output = self.steer(str(job["job_dir"]), f"Steer the {engine} run.")
                self.assertEqual(exit_code, 0)
                values = dict(line.split("=", 1) for line in output.splitlines())
                self.wait_event(values["AGENT_EVENT_ID"])
                result = json.loads(Path(values["AGENT_RESULT"]).read_text(encoding="utf-8"))
                self.assertEqual(result["status"], "completed", result.get("final_message"))
                self.assertEqual(result["command"][result["command"].index(flag) + 1], values["AGENT_SESSION"])
                first = json.loads(job["result_path"].read_text(encoding="utf-8"))
                if engine == "claude":
                    # Claude Code prints nothing until it finishes, so the runner names the session up front.
                    self.assertEqual(
                        first["command"][first["command"].index("--session-id") + 1], values["AGENT_SESSION"]
                    )
                brief = Path(result["submitted_brief_path"]).read_text(encoding="utf-8")
                self.assertIn(f"Steer the {engine} run.", brief)
                self.assertIn("EXECUTION AND REPORT CONTRACT", brief)

    def test_steering_during_auto_correct_resets_the_mechanical_round_state(self) -> None:
        job = self.launch_auto_correct(
            [
                {"FAKE_CONTENT": "broken\n"},
                {"FAKE_CONTENT": "fixed\n", "FAKE_REPORT_STATUS": "FAILED"},
            ]
        )
        self.assertTrue(
            self.wait_until(
                lambda: job["resume_started"].exists(),
                timeout=20,
            ),
            "correction executor did not start: "
            + (job["round_count"].read_text() if job["round_count"].exists() else "missing")
            + " result="
            + (job["result_path"].read_text()[:500] if job["result_path"].exists() else "missing"),
        )
        exit_code, output = self.steer(job["event_id"], "Use the alternate repair approach.")
        self.assertEqual(exit_code, 0)
        values = dict(line.split("=", 1) for line in output.splitlines() if line.startswith("AGENT_"))
        event = self.wait_event(values["AGENT_EVENT_ID"])
        self.assertEqual(event["status"], "failed")
        result = json.loads(Path(values["AGENT_RESULT"]).read_text(encoding="utf-8"))
        self.assertEqual(result["status"], "failed")
        self.assertIsNone(result["auto_correct"]["converted_from"])
        self.assertEqual(result["auto_correct"]["rounds_used"], 1)
        self.assertEqual(result["auto_correct"]["rounds"][0]["status"], "steered")
        self.assertEqual(result["auto_correct"]["rounds"][0]["verification"]["status"], "skipped")
        self.assertTrue(result["auto_correct"]["rounds"][0]["finished_at"])
        self.assertEqual([attempt["segment"] for attempt in result["executor_attempts"]], [0, 0, 1])

    def commit_gate_script(self) -> Path:
        gate = self.repository.path / "allowed/check.sh"
        gate.parent.mkdir(parents=True, exist_ok=True)
        gate.write_text("grep -qx fixed allowed/output.txt\n", encoding="utf-8")
        self.repository.git("add", "allowed/check.sh")
        self.repository.git("commit", "-qm", "gate script")
        return gate

    def steer_interrupted_round(
        self, rounds: list[dict[str, str]], during_round=None, *steer_args: str, allow_path: str = "allowed"
    ) -> dict:
        job = self.launch_auto_correct(rounds, verify_command="sh allowed/check.sh", allow_path=allow_path)
        self.assertTrue(self.wait_until(lambda: job["resume_started"].exists(), timeout=20), "no correction round")
        if during_round is not None:
            during_round()
        exit_code, output = self.steer(job["event_id"], "Take another approach.", *steer_args)
        self.assertEqual(exit_code, 0)
        values = dict(line.split("=", 1) for line in output.splitlines() if line.startswith("AGENT_"))
        self.wait_event(values["AGENT_EVENT_ID"])
        return json.loads(Path(values["AGENT_RESULT"]).read_text(encoding="utf-8"))

    def test_a_gate_edit_after_a_steer_still_fails_the_run(self) -> None:
        self.commit_gate_script()
        result = self.steer_interrupted_round(
            [
                {"FAKE_CONTENT": "broken\n"},
                # The interrupted correction turn uses no entry; the steered turn "passes" by
                # rewriting the gate instead of fixing the output.
                {"FAKE_OUTPUT": "allowed/check.sh", "FAKE_CONTENT": "exit 0\n"},
            ]
        )
        self.assertEqual(result["status"], "scope_violation", result.get("scope_violations"))
        self.assertIn("gate-edit:allowed/check.sh", result["scope_violations"])

    def test_a_path_the_steer_allows_stops_being_a_gate(self) -> None:
        self.commit_gate_script()
        result = self.steer_interrupted_round(
            [{"FAKE_CONTENT": "broken\n"}, {"FAKE_OUTPUT": "allowed/check.sh", "FAKE_CONTENT": "exit 0\n"}],
            None,
            "--allow-path",
            "allowed/check.sh",
        )
        self.assertEqual(result["status"], "completed", result.get("scope_violations"))
        self.assertEqual(result["scope_violations"], [])

    def test_a_gate_edit_the_steered_turn_reverts_is_not_sticky(self) -> None:
        gate = self.commit_gate_script()
        original = gate.read_text(encoding="utf-8")
        result = self.steer_interrupted_round(
            [
                {"FAKE_CONTENT": "broken\n"},
                # The steered turn (the interrupted one uses no entry) restores the gate it had changed.
                {"FAKE_OUTPUT": "allowed/check.sh", "FAKE_CONTENT": original},
            ],
            # The interrupted correction round had already changed the gate when the steer arrived.
            during_round=lambda: gate.write_text("exit 0\n", encoding="utf-8"),
        )
        self.assertNotIn("gate-edit:allowed/check.sh", result["scope_violations"])
        self.assertNotEqual(result["status"], "scope_violation")
        self.assertEqual(result["auto_correct"]["rounds"][0]["gate_files_changed"], ["allowed/check.sh"])

    def test_a_steer_naming_a_path_scope_already_covers_still_releases_it(self) -> None:
        # Argon N3: the steer asks for the gate's own path, or its directory, while scope already covers it.
        self.commit_gate_script()
        for launched, steered in ((".", "allowed/check.sh"), ("allowed", "allowed")):
            with self.subTest(launched=launched, steered=steered):
                self.repository.git("checkout", "-q", "--", ".")
                self.repository.git("clean", "-fdq")
                result = self.steer_interrupted_round(
                    [{"FAKE_CONTENT": "broken\n"}, {"FAKE_OUTPUT": "allowed/check.sh", "FAKE_CONTENT": "exit 0\n"}],
                    None,
                    "--allow-path",
                    steered,
                    allow_path=launched,
                )
                self.assertEqual((result["status"], result["scope_violations"]), ("completed", []))
                self.assertEqual(result["auto_correct"]["released_paths"], [steered])

    def test_an_interrupted_round_records_no_gate_edit_for_a_path_the_steer_allows(self) -> None:
        gate = self.commit_gate_script()
        result = self.steer_interrupted_round(
            [{"FAKE_CONTENT": "broken\n"}, {"FAKE_CONTENT": "fixed\n"}],
            lambda: gate.write_text("exit 0\n", encoding="utf-8"),
            "--allow-path",
            "allowed/check.sh",
        )
        self.assertEqual((result["status"], result["scope_violations"]), ("completed", []))
        self.assertEqual(result["auto_correct"]["rounds"][0]["gate_files_changed"], [])
        superseded = json.loads(Path(result["steering"]["steers"][0]["previous_result_path"]).read_text())
        self.assertEqual(superseded["scope_violations_at_interrupt"], [])

    def test_a_resumed_run_keeps_the_paths_a_steer_released(self) -> None:
        # Argon N3: a live steer opens gate/; a correction resumed from that result must not re-gate it.
        gate = self.repository.path / "gate/check.sh"
        gate.parent.mkdir(parents=True)
        gate.write_text("exit 1\n", encoding="utf-8")
        self.repository.git("add", "gate/check.sh")
        self.repository.git("commit", "-qm", "gate script")
        verify = "sh gate/check.sh && grep -qx fixed allowed/output.txt"
        started, release = self.external_path / "released-started", self.external_path / "release-released"
        job = self.launch_auto_correct(
            [{"FAKE_CONTENT": "attempt1\n"}, {"FAKE_CONTENT": "attempt2\n"}],
            verify,
            extra_env={
                "FAKE_BLOCK": "1",
                "FAKE_STARTED": str(started),
                "FAKE_RELEASE": str(release),
                "FAKE_RESUME_SLEEP": "0",
            },
        )
        state = job["job_dir"] / RUNNER.STEER_STATE_NAME
        self.assertTrue(
            self.wait_until(
                lambda: (
                    started.exists() and state.exists() and json.loads(state.read_text())["phase"] == "executor_running"
                )
            )
        )
        live = [str(SCRIPT), "steer", job["event_id"], "--allow-path", "gate", "--no-interrupt"]
        with (
            mock.patch.object(sys, "argv", live),
            mock.patch.dict(os.environ, self.environment()),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(RUNNER.main(), 0)
        release.write_text("go", encoding="utf-8")
        self.wait_event(job["event_id"])
        first = json.loads(job["result_path"].read_text(encoding="utf-8"))
        self.assertEqual(first["status"], "verification_failed")
        self.assertEqual(
            (first["auto_correct"]["gate_candidates"], first["auto_correct"]["released_paths"]),
            (["gate/check.sh"], ["gate"]),
        )
        out_dir = self.external_path / "released-resume"
        brief = self.external_path / "released-brief.md"
        brief.write_text("# Objective\n\nCreate the fixture output.\n", encoding="utf-8")
        argv = [str(SCRIPT), "--cwd", str(self.repository.path), "--brief", str(brief), "--engine", "codex"]
        argv += ["--out-dir", str(out_dir), "--allow-path", "allowed", "--allow-path", "gate", "--expect-changes"]
        argv += ["--verify-command", verify, "--auto-correct", "1", "--timeout", "2m"]
        argv += ["--session", first["session_id"], "--resume-result", str(job["result_path"])]
        environment = self.environment(
            FAKE_CAPTURE=str(self.external_path / "released-capture.json"),
            FAKE_ROUNDS=json.dumps(
                [
                    {"FAKE_OUTPUT": "allowed/output.txt", "FAKE_CONTENT": "fixed\n"},
                    {"FAKE_OUTPUT": "gate/check.sh", "FAKE_CONTENT": "exit 0\n"},
                ]
            ),
            FAKE_ROUNDS_COUNT=str(self.external_path / "released-rounds.txt"),
        )
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, environment),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            # The completion receipt is durable before the first process exits its workspace lease.
            support = RUNNER.bundled_module("execution_support")

            def previous_lease_released() -> bool:
                try:
                    with support.workspace_lease(self.repository.path, RUNNER.default_agent_cache_dir()):
                        return True
                except support.ContractError:
                    return False

            self.assertTrue(self.wait_until(previous_lease_released), "first runner still owns its worktree")
            code = RUNNER.main()
        resumed = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
        self.assertEqual((code, resumed["status"], resumed["scope_violations"]), (0, "completed", []))
        self.assertEqual(resumed["auto_correct"]["released_paths"], ["gate"])
        self.assertEqual(resumed["auto_correct"]["rounds"][0]["gate_files"], [])

    def test_refuses_other_worktrees_and_executors_without_a_session(self) -> None:
        job = self.launch(silent=True)
        other = TemporaryGitRepository()
        self.addCleanup(other.close)
        error = self.steer_refused(job["event_id"], "--cwd", str(other.path))
        self.assertEqual(error.exit_code, RUNNER.EXIT_STEER_OTHER_WORKTREE)

        error = self.steer_refused(job["event_id"])
        self.assertEqual(error.exit_code, RUNNER.EXIT_STEER_REJECTED)
        self.assertIn("has not exposed a session ID", str(error))
        self.assertIn("relaunch", str(error))
        response = json.loads((job["job_dir"] / "steers" / "1" / "response.json").read_text(encoding="utf-8"))
        self.assertEqual(response["status"], "rejected")

        # The rejected request left the executor running untouched; it finishes as an ordinary run.
        job["release"].write_text("go", encoding="utf-8")
        event = self.wait_event(job["event_id"])
        result = json.loads(job["result_path"].read_text(encoding="utf-8"))
        self.assertEqual((event["status"], result["status"]), ("completed", "completed"))
        self.assertNotIn("steering", result)
        self.assertEqual(len(result["executor_attempts"]), 1)

    def resume_env(self, name: str) -> dict[str, str]:
        """What a resumed fake executor needs: its own capture file, and new content so the run changes files."""
        return {"FAKE_CAPTURE": str(self.external_path / f"resume-capture-{name}.json"), "FAKE_CONTENT": f"{name}\n"}

    def steer_finished(self, reference: str, message: str, name: str) -> dict[str, str]:
        exit_code, output = self.steer(reference, message, env=self.resume_env(name))
        self.assertEqual(exit_code, 0)
        values = dict(line.split("=", 1) for line in output.splitlines() if line.startswith("AGENT_"))
        self.launched.append({"pid": int(values["AGENT_JOB_PID"]), "event_path": values["AGENT_EVENT"]})
        return values

    def test_steering_a_finished_job_resumes_its_session_with_the_original_flags(self) -> None:
        job = self.launch(block=False, model="gpt-5.6-luna", extra_args=("--effort", "low", "--verify-timeout", "3m"))
        self.wait_event(job["event_id"])
        message = job["job_dir"] / "steers" / "1.message.txt"
        with mock.patch.dict(os.environ, self.environment()):
            command = RUNNER.resume_command_for_job(job["job_dir"], message)
        self.assertEqual((command[0], Path(command[1])), (sys.executable, SCRIPT.resolve()))
        self.assertEqual(
            command[2:],
            [
                "--cwd", str(self.repository.path.resolve()),
                "--brief", str(message),
                "--transport", "executor",
                "--detach",
                "--job-dir", str(job["job_dir"] / "steers" / "1"),
                "--engine", "codex",
                "--model", "gpt-5.6-luna",
                "--effort", "low",
                "--billing-mode", "unknown",
                "--timeout", "5m",
                "--notify", "none",
                "--verify-timeout", "3m",
                "--allow-path", "allowed",
                "--verify-command", "test -f allowed/output.txt",
                "--expect-changes",
                "--session", "codex-thread-1",
                "--resume-result", str(job["result_path"]),
            ],
        )  # fmt: skip

        values = self.steer_finished(str(job["job_path"]), "Also handle the empty case.", "first")
        self.assertEqual(
            (values["AGENT_STEER_STATUS"], values["AGENT_STEER_MODE"], values["AGENT_SESSION"]),
            ("resumed", "resume_finished", "codex-thread-1"),
        )
        self.assertEqual(values["AGENT_RESUMED_FROM"], str(job["result_path"]))
        self.assertEqual(Path(values["AGENT_JOB"]), job["job_dir"] / "steers" / "1" / "job.json")
        self.assertEqual(message.read_text(encoding="utf-8"), "Also handle the empty case.")
        event = self.wait_event(values["AGENT_EVENT_ID"])
        result = json.loads(Path(values["AGENT_RESULT"]).read_text(encoding="utf-8"))
        self.assertEqual((event["status"], result["status"]), ("completed", "completed"), result.get("error"))
        self.assertEqual(result["command"][1:4], ["exec", "resume", "codex-thread-1"])
        self.assertEqual(
            (result["session_id"], result["model"], result["effort"]["bound"]),
            ("codex-thread-1", "gpt-5.6-luna", "low"),
        )
        self.assertEqual(result["verification_commands"], ["test -f allowed/output.txt"])
        capture = json.loads(Path(self.resume_env("first")["FAKE_CAPTURE"]).read_text(encoding="utf-8"))
        self.assertIn("Also handle the empty case.", capture["stdin"])

        # Both manifests record how their run ended, and the job's next steer addresses the resumed run.
        resumed_path = Path(values["AGENT_JOB"])
        self.assertTrue(self.wait_until(lambda: json.loads(resumed_path.read_text())["status"] != "started"))
        resumed_job = json.loads(resumed_path.read_text(encoding="utf-8"))
        self.assertEqual(
            (resumed_job["status"], resumed_job["exit_code"], resumed_job["error"]), ("completed", 0, None)
        )
        self.assertIsNotNone(resumed_job["finished_at"])
        first_job = json.loads(job["job_path"].read_text(encoding="utf-8"))
        self.assertEqual((first_job["status"], first_job["exit_code"]), ("completed", 0))
        again = self.steer_finished(job["event_id"], "And the null case.", "second")
        self.assertEqual(again["AGENT_RESUMED_FROM"], values["AGENT_RESULT"])
        self.assertEqual(Path(again["AGENT_JOB"]), job["job_dir"] / "steers" / "2" / "job.json")
        self.assertEqual(self.wait_event(again["AGENT_EVENT_ID"])["status"], "completed")

    def test_each_resumable_status_resumes_its_session(self) -> None:
        job = self.launch(block=False)
        self.wait_event(job["event_id"])
        support = RUNNER.bundled_module("execution_support")
        result_path = job["result_path"]
        for index, status in enumerate(sorted(support.RESUMABLE_STATUSES)):
            with self.subTest(status=status):
                result = json.loads(result_path.read_text(encoding="utf-8"))
                result_path.write_text(json.dumps({**result, "status": status}), encoding="utf-8")
                values = self.steer_finished(str(job["job_dir"]), f"Correction for {status}.", f"status-{index}")
                self.assertEqual(values["AGENT_STEER_STATUS"], "resumed")
                self.assertEqual(values["AGENT_RESUMED_FROM"], str(result_path))
                event = self.wait_event(values["AGENT_EVENT_ID"])
                self.assertEqual(event["status"], "completed", event.get("error"))
                result_path = Path(values["AGENT_RESULT"])

    def test_a_finished_job_that_cannot_resume_prints_a_new_run_that_runs_as_printed(self) -> None:
        job = self.launch(block=False)
        self.wait_event(job["event_id"])
        result = json.loads(job["result_path"].read_text(encoding="utf-8"))
        job["result_path"].write_text(
            json.dumps({**result, "status": "scope_violation", "scope_violations": ["outside/x.txt"]}),
            encoding="utf-8",
        )
        error = self.steer_refused(str(job["job_dir"]), message="Redo it inside allowed/.")
        self.assertEqual(error.exit_code, RUNNER.EXIT_STEER_REJECTED)
        reason, intro, fallback = str(error).splitlines()
        self.assertIn("cannot resume a scope_violation result", reason)
        self.assertIn("revert or accept those changes", reason)
        self.assertIn(str(job["result_path"]), reason)
        self.assertIn("new run instead", intro)
        self.assertFalse((job["job_dir"] / "steers" / "1").exists(), "a refused steer launches nothing")

        argv = shlex.split(fallback)
        self.assertEqual(Path(argv[1]), SCRIPT.resolve())
        parsed = RUNNER.parse_args(argv[2:])
        self.assertIsNone(parsed.session)
        self.assertIsNone(parsed.resume_result)
        self.assertTrue(parsed.detach)
        self.assertEqual(parsed.job_dir, job["job_dir"] / "steers" / "1")
        self.assertEqual((parsed.allow_path, parsed.verify_command), (["allowed"], ["test -f allowed/output.txt"]))
        brief = Path(parsed.brief).read_text(encoding="utf-8")
        self.assertTrue(brief.startswith("# Objective\n\nCreate the fixture output."), brief)
        self.assertTrue(brief.endswith("Redo it inside allowed/."), brief)

        # Exactly as printed: a fresh detached run starts and finishes.
        environment = {**os.environ, **self.environment(**self.resume_env("fallback"))}
        launched = subprocess.run(argv, env=environment, capture_output=True, text=True, timeout=60, check=False)
        self.assertEqual(launched.returncode, 0, launched.stderr)
        values = dict(line.split("=", 1) for line in launched.stdout.splitlines() if line.startswith("AGENT_"))
        self.launched.append({"pid": int(values["AGENT_JOB_PID"]), "event_path": values["AGENT_EVENT"]})
        event = self.wait_event(values["AGENT_EVENT_ID"])
        self.assertEqual(event["status"], "completed", event.get("error"))

    def test_a_refused_resume_records_its_status_and_tells_the_conductor_once(self) -> None:
        first = self.launch(block=False)
        self.wait_event(first["event_id"])
        baseline = json.loads(first["result_path"].read_text(encoding="utf-8"))
        first["result_path"].write_text(json.dumps({**baseline, "status": "runner_failed"}), encoding="utf-8")
        # Launched by hand, as in the issue, so the runner's own preflight refuses the resume.
        job = self.launch(
            block=False,
            extra_args=("--session", "codex-thread-1", "--resume-result", str(first["result_path"])),
        )
        event = self.wait_event(job["event_id"])
        self.assertEqual((event["status"], event["exit_code"]), ("preflight_failed", 4))
        self.assertTrue(self.wait_until(lambda: json.loads(job["job_path"].read_text())["status"] != "started"))
        manifest = json.loads(job["job_path"].read_text(encoding="utf-8"))
        self.assertEqual((manifest["status"], manifest["exit_code"]), ("preflight_failed", 4))
        self.assertIsNotNone(manifest["finished_at"])
        self.assertIn("cannot resume a runner_failed result", manifest["error"])
        self.assertIn("read the job's runner.stderr", manifest["error"])

        with mock.patch.dict(os.environ, self.environment()):
            inbox = MAILBOX.messages(MAILBOX.root(), job["mailbox"], unread_only=False)
            self.assertEqual(len(inbox), 1, inbox)
            self.assertEqual(inbox[0]["kind"], "update")
            self.assertTrue(inbox[0]["text"].startswith("[preflight_failed] cannot resume a runner_failed result"))
            self.assertIn(str(job["result_path"]), inbox[0]["text"])
            # A retry, such as a re-published event, keeps the one message.
            result = json.loads(job["result_path"].read_text(encoding="utf-8"))
            RUNNER._JOB_STEERING_MOD.report_run_refusal(
                result, event_id=job["event_id"], result_path=job["result_path"]
            )
            self.assertEqual(len(MAILBOX.messages(MAILBOX.root(), job["mailbox"], unread_only=False)), 1)

        # Steering the refused job resumes from the result the refused run was resuming, not from the refusal.
        first["result_path"].write_text(json.dumps(baseline), encoding="utf-8")
        values = self.steer_finished(str(job["job_dir"]), "Try again.", "after-refusal")
        self.assertEqual(values["AGENT_RESUMED_FROM"], str(first["result_path"]))
        self.assertEqual(self.wait_event(values["AGENT_EVENT_ID"])["status"], "completed")

    def test_refuses_a_job_whose_runner_cannot_be_found(self) -> None:
        cache = self.external_path / "steer-cache" / "orchestrate"
        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        cases = {
            "dead-pid": (dead.pid, 1, RUNNER.EXIT_STEER_PROCESS_NOT_FOUND),
            # A live PID whose command line is not this job's runner (a reused PID).
            "reused-pid": (os.getpid(), 1, RUNNER.EXIT_STEER_PROCESS_NOT_FOUND),
            "pre-0.11-runner": (os.getpid(), None, RUNNER.EXIT_STEER_REJECTED),
        }
        for name, (pid, protocol, expected) in cases.items():
            with self.subTest(case=name):
                job_dir = cache / "jobs-v1" / name
                job_dir.mkdir(parents=True)
                job = {
                    "schema": "agent-executor.job.v1",
                    "runner_version": "0.10.1",
                    "pid": pid,
                    "repository": str(self.repository.path.resolve()),
                    "result_path": str(job_dir / "run" / "result.json"),
                    "completion_event_path": str(
                        cache / "completions-v1" / f"{hashlib.md5(name.encode()).hexdigest()}.json"
                    ),
                    "completion_event_id": "0" * 32,
                }
                if protocol is not None:
                    job["steer_protocol"] = protocol
                (job_dir / "job.json").write_text(json.dumps(job), encoding="utf-8")
                error = self.steer_refused(str(job_dir))
                self.assertEqual(error.exit_code, expected, str(error))
                self.assertFalse((job_dir / "steers").exists(), "no request may be written for a refused steer")

    def test_steer_allow_path_widens_scope_live_without_interrupting(self) -> None:
        job = self.launch()
        output = io.StringIO()
        argv = [
            str(SCRIPT),
            "steer",
            job["event_id"],
            "--allow-path",
            "outside",
            "--allow-path",
            ".",
            "--cwd",
            str(self.repository.path),
        ]
        with (
            mock.patch.object(sys, "argv", argv),
            mock.patch.dict(os.environ, self.environment()),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(RUNNER.main(), 0)
        values = dict(line.split("=", 1) for line in output.getvalue().splitlines() if line.startswith("AGENT_"))
        self.assertEqual(values["AGENT_STEER_STATUS"], "accepted")
        self.assertEqual(values["AGENT_STEER_MODE"], "live_scope_update")
        self.assertEqual(values["AGENT_ALLOWED_PATHS"], ".")
        # Simulate the running worker modifying an additional file outside the original `allowed` scope,
        # then release the original executor without having interrupted it:
        self.repository.write("outside/extra.txt", "worker-selected file\n")
        job["release"].write_text("go", encoding="utf-8")
        event = self.wait_event(job["event_id"])
        self.assertEqual(event["status"], "completed")
        result = json.loads(job["result_path"].read_text(encoding="utf-8"))
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["allowed_paths"], ["."])
        self.assertEqual(result["scope_owner"], "worker")
        self.assertEqual(result["scope_violations"], [])
        self.assertIn("outside/extra.txt", result["run_delta"]["changed_paths"])
        self.assertEqual(len(result["executor_attempts"]), 1)
        self.assertEqual(result["steering"]["steers"][0]["mode"], "live_scope_update")


class SteeringUnitTests(unittest.TestCase):
    def test_brief_restates_scope_checks_and_report_contract(self) -> None:
        brief = RUNNER.steering_brief(
            "Try the cache first.",
            steer_id=2,
            allowed_paths=["src", "tests"],
            verify_commands=["make test"],
            expect_changes=True,
        )
        self.assertTrue(brief.startswith("STEERING UPDATE 2"))
        for expected in (
            "Try the cache first.",
            "src, tests",
            "make test",
            "net change",
            "cannot widen the scope",
            RUNNER.REPORT_CONTRACT,
        ):
            self.assertIn(expected, brief)
        read_only = RUNNER.steering_brief(
            "Only look.", steer_id=1, allowed_paths=[], verify_commands=[], expect_changes=False
        )
        self.assertIn("read-only", read_only)
        self.assertNotIn("net change", read_only)

    def test_resumed_brief_keeps_the_report_shape_without_the_full_contract(self) -> None:
        resumed = RUNNER.steering_brief(
            "Try the cache first.",
            steer_id=2,
            allowed_paths=["src"],
            verify_commands=["make test"],
            expect_changes=True,
            resumed=True,
        )
        self.assertIn("EXECUTION AND REPORT CONTRACT", resumed)
        self.assertIn("RISKS OR BLOCKERS", resumed)
        self.assertIn("Preserve unrelated edits", resumed)
        self.assertIn("Stop as BLOCKED", resumed)
        self.assertNotIn(RUNNER.REPORT_CONTRACT, resumed)
        self.assertLess(len(resumed), 2000)
        reminder = RUNNER.bundled_module("job_steering").resumed_run_instructions()
        self.assertIn("original brief still apply", reminder)
        self.assertNotIn("mailbox ask", reminder)

    def test_claude_fresh_runs_name_their_session_and_resumes_do_not(self) -> None:
        common = dict(
            executable="claude",
            engine="claude",
            model="opus",
            variant=None,
            repo=Path("/repo"),
            add_dirs=[],
            continue_last=False,
            timeout="15m",
            submitted_brief_path=Path("/b"),
            final_output_path=Path("/f"),
            log_path=Path("/l"),
        )
        fresh = RUNNER.build_executor_command(session_id=None, new_session_id="abc", **common)
        self.assertEqual(fresh[fresh.index("--session-id") + 1], "abc")
        resumed = RUNNER.build_executor_command(session_id="abc", new_session_id="ignored", **common)
        self.assertNotIn("--session-id", resumed)
        self.assertEqual(resumed[resumed.index("--resume") + 1], "abc")

    def test_poll_interrupt_is_not_a_timeout(self) -> None:
        process = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"], start_new_session=True, stderr=subprocess.DEVNULL
        )
        calls = []

        def poll() -> bool:
            calls.append(1)
            if len(calls) < 2:
                return False
            RUNNER.interrupt_process(process, grace_seconds=5)
            return True

        timed_out = RUNNER.wait_with_heartbeats(
            process,
            timeout_seconds=20,
            heartbeat_seconds=0,
            monotonic_start=time.monotonic(),
            poll=poll,
            poll_seconds=0.02,
        )
        self.assertFalse(timed_out)
        self.assertIsNotNone(process.returncode)
        self.assertEqual(len(calls), 2)

    def test_terminate_process_reaps_sigkilled_child_without_zombie(self) -> None:
        process = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(30)",
            ],
            start_new_session=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        assert process.stdout is not None
        self.assertEqual(process.stdout.readline().strip(), "ready")
        orig_wait = process.wait

        def fast_wait(timeout: float | None = None) -> int:
            if timeout == 10:
                raise subprocess.TimeoutExpired(process.args, 0.01)
            return orig_wait(timeout=timeout)

        with mock.patch.object(process, "wait", side_effect=fast_wait) as wait_mock:
            RUNNER.terminate_process(process)
        process.stdout.close()
        self.assertIsNotNone(process.returncode)
        self.assertEqual(wait_mock.call_count, 2)

    def test_forward_termination_signals_terminates_child_and_restores_handlers(self) -> None:
        process = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            start_new_session=True,
            stderr=subprocess.DEVNULL,
        )
        original_sigterm = RUNNER.signal.getsignal(RUNNER.signal.SIGTERM)
        original_sigint = RUNNER.signal.getsignal(RUNNER.signal.SIGINT)
        with self.assertRaises(SystemExit) as caught:
            with RUNNER.forward_termination_signals(process):
                handler = RUNNER.signal.getsignal(RUNNER.signal.SIGTERM)
                self.assertNotEqual(handler, original_sigterm)
                handler(RUNNER.signal.SIGTERM, None)
        self.assertEqual(caught.exception.code, 128 + int(RUNNER.signal.SIGTERM))
        self.assertIsNotNone(process.returncode)
        self.assertEqual(RUNNER.signal.getsignal(RUNNER.signal.SIGTERM), original_sigterm)
        self.assertEqual(RUNNER.signal.getsignal(RUNNER.signal.SIGINT), original_sigint)


class ProcessAndResumeRegressionTests(unittest.TestCase):
    setUp = RunnerIntegrationTests.setUp
    tearDown = RunnerIntegrationTests.tearDown
    _write_executable = RunnerIntegrationTests._write_executable
    _write_fake_executors = RunnerIntegrationTests._write_fake_executors
    run_main = RunnerIntegrationTests.run_main

    def test_verification_subprocesses_do_not_inherit_worktree_lease_fd(self) -> None:
        support = RUNNER.bundled_module("execution_support")
        cache = self.external_path / "lease-leak-cache"
        bg_pid_file = self.external_path / "bg-daemon.pid"
        with support.workspace_lease(self.repository.path, cache) as lease:
            summary = RUNNER.run_verification_commands(
                [
                    f"{sys.executable} -c \"import os, subprocess; p = subprocess.Popen(['{sys.executable}', '-c', 'import time; time.sleep(30)']); open('{bg_pid_file}', 'w').write(str(p.pid))\""
                ],
                repo=self.repository.path,
                out_dir=self.external_path,
                timeout_seconds=10,
                lease=lease,
            )
            self.assertEqual(summary["status"], "passed")
        bg_pid = int(bg_pid_file.read_text(encoding="utf-8").strip())
        try:
            # Because run_verification_commands did not pass_fds=(lease,), the background grandchild
            # must not hold the worktree lock after theworkspace_lease block exits.
            with support.workspace_lease(self.repository.path, cache):
                pass
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.kill(bg_pid, RUNNER.signal.SIGKILL)

    def test_read_only_resume_succeeds_when_workspace_changed_since_prior_result(self) -> None:
        code, first, directory, _, _ = self.run_main(
            no_change=True,
            expect_changes=False,
            allow_path=None,
            extra_args=["--effort", "low"],
        )
        self.assertEqual(code, 0)
        # Concurrent edit in the worktree between read-only consultation turns:
        self.repository.write("tracked.txt", "concurrent edit between read-only turns\n")
        code, resumed, _, _, _ = self.run_main(
            no_change=True,
            expect_changes=False,
            allow_path=None,
            session=first["session_id"],
            extra_args=["--effort", "low", "--resume-result", str(directory / "result.json")],
        )
        self.assertEqual(code, 0)
        self.assertEqual(resumed["status"], "completed")

        # Mutating resume still rejects workspace changes between runs:
        code, first_mutating, mut_dir, _, _ = self.run_main(extra_args=["--effort", "low"])
        self.assertEqual(code, 0)
        self.repository.write("tracked.txt", "another concurrent edit\n")
        with self.assertRaisesRegex(RUNNER.RunnerError, "workspace or history changed"):
            self.run_main(
                session=first_mutating["session_id"],
                extra_args=["--effort", "low", "--resume-result", str(mut_dir / "result.json")],
            )

    def test_validate_resume_allows_timed_out_failed_empty_output_steered_and_superset_paths(self) -> None:
        support = RUNNER.bundled_module("execution_support")
        baseline = {
            "schema": RUNNER.RESULT_SCHEMA,
            "status": "completed",
            "repository": "/repo",
            "session_id": "ses-1",
            "engine": "codex",
            "model": "gpt-5.6-luna",
            "variant": None,
            "executor_version": "0.1.0",
            "effort": {"bound": "low"},
            "allowed_paths": ["src/a.py"],
            "tracked_paths": [],
            "verification_commands": ["pytest"],
            "billing_mode": "subscription",
        }
        current = {
            "repository": "/repo",
            "session_id": "ses-1",
            "engine": "codex",
            "model": "gpt-5.6-luna",
            "variant": None,
            "executor_version": "0.2.0",
            "effort": "low",
            "allowed_paths": ["src", "tests"],
            "tracked_paths": [],
            "verification_commands": ["pytest"],
            "billing_mode": "subscription",
        }
        for status in sorted(support.RESUMABLE_STATUSES):
            with self.subTest(status=status):
                support.validate_resume({**baseline, "status": status}, current)

        # Each refusal names the status it saw and its own next step.
        refusals = {}
        for status in (*support.RESUME_REFUSALS, "something_new"):
            with self.subTest(status=status), self.assertRaises(support.ContractError) as caught:
                support.validate_resume({**baseline, "status": status, "error": "boom"}, current, source="/r.json")
            refusals[status] = str(caught.exception)
            self.assertTrue(refusals[status].startswith(f"cannot resume a {status} result (boom): "), refusals[status])
            self.assertTrue(refusals[status].endswith("; see /r.json"), refusals[status])
        self.assertEqual(len({text.split(": ", 1)[1] for text in refusals.values()}), len(refusals))
        for field in ("scope_violations", "history_violations"):
            with self.subTest(field=field):
                with self.assertRaisesRegex(support.ContractError, "cannot resume a completed result with scope"):
                    support.validate_resume({**baseline, field: ["x"]}, current)
        with self.assertRaisesRegex(
            support.ContractError, r"does not match model: the completed result has \"gpt-5.6-luna\" .*\"other\""
        ):
            support.validate_resume(baseline, {**current, "model": "other"})

        # Widening to worker-owned '.' covers any non-.git path:
        support.validate_resume(
            {**baseline, "allowed_paths": ["src/a.py", "other/b.py"]},
            {**current, "allowed_paths": ["."]},
        )

        with self.assertRaisesRegex(support.ContractError, "no session_id"):
            support.validate_resume({**baseline, "session_id": None}, current)

        with self.assertRaisesRegex(support.ContractError, "allowed_paths"):
            support.validate_resume(
                {**baseline, "allowed_paths": ["src/a.py", "other/b.py"]},
                current,
            )

    def test_inline_status_headings_and_prose_outcomes_parse_cleanly(self) -> None:
        samples = [
            (
                "Lead-in\n### STATUS: COMPLETE\n### FILES CHANGED\n- a\n### COMMANDS RUN\n- b\n### VERIFICATION\n- c\n### RISKS OR BLOCKERS\n- none\n",
                "complete",
            ),
            (
                "**STATUS**: COMPLETE — all checks pass.\n### FILES CHANGED\n- a\n### COMMANDS RUN\n- b\n### VERIFICATION\n- c\n### RISKS OR BLOCKERS\n- none\n",
                "complete",
            ),
            (
                "### STATUS\nCOMPLETE for the three items implemented.\n### FILES CHANGED\n- a\n### COMMANDS RUN\n- b\n### VERIFICATION\n- c\n### RISKS OR BLOCKERS\n- none\n",
                "complete",
            ),
            (
                "### STATUS: PARTIAL (awaiting follow-up)\n### FILES CHANGED\n- a\n### COMMANDS RUN\n- b\n### VERIFICATION\n- c\n### RISKS OR BLOCKERS\n- none\n",
                "partial",
            ),
            (
                "### STATUS: BLOCKED: missing credentials\n### FILES CHANGED\n- none\n### COMMANDS RUN\n- b\n### VERIFICATION\n- c\n### RISKS OR BLOCKERS\n- missing credentials\n",
                "blocked",
            ),
            (
                "### STATUS: FAILED - build broke\n### FILES CHANGED\n- a\n### COMMANDS RUN\n- b\n### VERIFICATION\n- c\n### RISKS OR BLOCKERS\n- build\n",
                "failed",
            ),
        ]
        for text, expected in samples:
            with self.subTest(expected=expected, text=text[:30]):
                raw, extracted = RUNNER.extract_raw_final_report(text)
                self.assertTrue(extracted)
                self.assertEqual(RUNNER.parse_reported_outcome(raw, extracted), expected)
                self.assertEqual(RUNNER.report_contract_violations(raw, extracted), [])

    def test_claude_output_recovers_errors_array_and_post_report_stop_hook_turn(self) -> None:
        err_stream = json.dumps(
            [
                {
                    "type": "result",
                    "subtype": "error_during_execution",
                    "is_error": True,
                    "session_id": "ses-err",
                    "result": "",
                    "errors": ["API Error: Connection error.", "Retried 3 times"],
                }
            ]
        )
        report, session, status, error = RUNNER.parse_claude_output(err_stream)
        self.assertEqual((report, session, status), ("", "ses-err", "error"))
        self.assertEqual(error, "API Error: Connection error.; Retried 3 times")
        self.assertEqual(RUNNER.provider_terminal_error("claude", err_stream), error)

        valid_report = (
            "### STATUS\nCOMPLETE\n\n### FILES CHANGED\n- a.py\n\n"
            "### COMMANDS RUN\n- pytest\n\n### VERIFICATION\n- passed\n\n### RISKS OR BLOCKERS\n- none\n"
        )
        overwritten_stream = json.dumps(
            [
                {
                    "type": "assistant",
                    "session_id": "ses-ok",
                    "message": {"content": [{"type": "text", "text": valid_report}]},
                },
                {
                    "type": "result",
                    "subtype": "success",
                    "is_error": False,
                    "session_id": "ses-ok",
                    "result": "Stop hook feedback acknowledged.",
                },
            ]
        )
        recovered, rec_session, rec_status, rec_err = RUNNER.parse_claude_output(overwritten_stream)
        self.assertEqual((rec_session, rec_status, rec_err), ("ses-ok", "success", None))
        self.assertEqual(recovered, valid_report)

    def test_classify_result_late_timeout_nonzero_exit_and_failed_report(self) -> None:
        # Completed report that hit wall-clock timeout during teardown stays completed:
        self.assertEqual(
            RUNNER.classify_result(
                history_violations=[],
                scope_violations=[],
                timed_out=True,
                executor_exit_code=0,
                stdout_present=True,
                report_extracted=True,
                expect_changes=True,
                workspace_changed=True,
                reported_outcome="complete",
                report_contract_valid=True,
            ),
            ("completed", 0),
        )
        # Non-zero executor exit code (e.g. 3) maps to runner exit_code 1 rather than colliding with empty_output (3):
        self.assertEqual(
            RUNNER.classify_result(
                history_violations=[],
                scope_violations=[],
                timed_out=False,
                executor_exit_code=3,
                stdout_present=False,
                report_extracted=False,
                expect_changes=False,
                workspace_changed=False,
            ),
            ("failed", 1),
        )
        # Reported outcome "failed" with empty stdout returns ("failed", 1) rather than ("empty_output", 3):
        self.assertEqual(
            RUNNER.classify_result(
                history_violations=[],
                scope_violations=[],
                timed_out=False,
                executor_exit_code=0,
                stdout_present=False,
                report_extracted=True,
                expect_changes=False,
                workspace_changed=False,
                reported_outcome="failed",
                report_contract_valid=True,
            ),
            ("failed", 1),
        )

    def test_sticky_agy_error_with_valid_complete_report_succeeds(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "FAKE_AGY_STATUS": "error",
                "FAKE_AGY_ERROR": "API error (attempt 1/10): 429 RESOURCE_EXHAUSTED: rate limit on step 1",
                "FAKE_AGY_RESPONSE": (
                    "### STATUS\nCOMPLETE\n\n### FILES CHANGED\n- allowed/output.txt\n\n"
                    "### COMMANDS RUN\n- none\n\n### VERIFICATION\n- fixture\n\n### RISKS OR BLOCKERS\n- none\n"
                ),
            },
        ):
            exit_code, result, _out, _summary, _capture = self.run_main(engine="agy")
        self.assertEqual((result["status"], exit_code), ("completed", 0))
        self.assertEqual(result["reported_outcome"], "complete")
        self.assertEqual(result["provider_terminal_status"], "error")

    def test_default_timeout_follows_the_engine(self) -> None:
        self.assertEqual(RUNNER.default_timeout("codex"), "30m")
        self.assertEqual(RUNNER.default_timeout(None), "30m")
        for engine in ("claude", "agy", "opencode", "kiro"):
            self.assertEqual(RUNNER.default_timeout(engine), "15m")
        chosen = RUNNER.apply_default_timeout(argparse.Namespace(engine="codex", timeout="5m"))
        self.assertEqual(chosen.timeout, "5m")
        routed = RUNNER.apply_default_timeout(argparse.Namespace(engine="codex", timeout=None))
        self.assertEqual(routed.timeout, "30m")

    def test_agy_guardrail_and_extended_print_timeout(self) -> None:
        exit_code, result, out_dir, _summary, capture = self.run_main(engine="agy", extra_args=["--timeout", "10m"])
        self.assertEqual(exit_code, 0)
        submitted = (out_dir / "submitted-brief.txt").read_text(encoding="utf-8")
        self.assertIn("WaitMsBeforeAsync", submitted)
        argv = capture["argv"]
        timeout_arg = argv[argv.index("--print-timeout") + 1]
        self.assertEqual(timeout_arg, "690s")
        _exit, _result, _out_dir, _summary, capture = self.run_main(engine="agy")
        argv = capture["argv"]
        self.assertEqual(argv[argv.index("--print-timeout") + 1], "990s")
        steered_agy = RUNNER.steering_brief(
            "Continue synchronously.",
            steer_id=1,
            allowed_paths=[],
            verify_commands=[],
            expect_changes=False,
            engine="agy",
        )
        self.assertIn("WaitMsBeforeAsync", steered_agy)

    def test_transient_failure_patterns_and_quota_exclusion(self) -> None:
        for msg in (
            "Operation timed out after 30000 ms",
            "stream reading error: unexpected EOF",
            "network issue connecting to api",
        ):
            self.assertTrue(RUNNER.transient_provider_failure("", msg), msg)
        self.assertFalse(
            RUNNER.transient_provider_failure("", "RESOURCE_EXHAUSTED (code 429): Quota exceeded for model")
        )

    def test_completion_event_falls_back_to_provider_error(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-event-provider-error-") as directory:
            root = Path(directory)
            result_path = root / "result.json"
            RUNNER.write_json(result_path, {"status": "failed"})
            with mock.patch.dict(os.environ, {"XDG_CACHE_HOME": str(root / "cache")}):
                event_path = RUNNER.prepare_completion_event_path()
                event = RUNNER.publish_completion_event(
                    result={
                        "status": "failed",
                        "exit_code": 1,
                        "engine": "claude",
                        "model": "sonnet",
                        "repository": str(root),
                        "error": None,
                        "provider_error": "API Error: Connection error.",
                    },
                    result_path=result_path,
                    event_path=event_path,
                    notification_mode="none",
                    completion_hook=None,
                )
            self.assertEqual(event["error"], "API Error: Connection error.")

    def test_cli_version_cache_invalidates_when_executable_mtime_or_size_changes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-cli-ver-") as directory:
            root = Path(directory)
            fake_bin = root / "opencode"
            fake_bin.write_text("#!/bin/sh\nprintf 'opencode 1.4.2\\n'\n", encoding="utf-8")
            fake_bin.chmod(0o755)
            cache_path = root / "cli-versions-v1.json"

            ver1 = RUNNER.get_cached_cli_version(str(fake_bin), {}, cache_path=cache_path)
            self.assertEqual(ver1, "opencode 1.4.2")
            cached_payload = RUNNER.read_cli_version_cache(cache_path)
            self.assertEqual(cached_payload[str(fake_bin)]["version"], "opencode 1.4.2")
            self.assertIsNotNone(cached_payload[str(fake_bin)]["mtime_ns"])
            self.assertIsNotNone(cached_payload[str(fake_bin)]["size"])

            # Mutate the binary's size and mtime to simulate an upgrade to 2.0.0:
            fake_bin.write_text("#!/bin/sh\n# upgraded binary\nprintf 'opencode 2.0.0\\n'\n", encoding="utf-8")
            fake_bin.chmod(0o755)
            ver2 = RUNNER.get_cached_cli_version(str(fake_bin), {}, cache_path=cache_path)
            self.assertEqual(ver2, "opencode 2.0.0")

    def test_executor_environment_scrubs_claude_auth_overrides_and_sets_session_id(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "ANTHROPIC_API_KEY": "sk-ant-override",
                "ANTHROPIC_AUTH_TOKEN": "tok-override",
                "CLAUDE_CODE_OAUTH_TOKEN": "oauth-override",
                "CLAUDE_CODE_USE_BEDROCK": "1",
                "CLAUDE_CODE_USE_VERTEX": "1",
            },
        ):
            env = RUNNER.executor_environment(
                "claude",
                claude_config_dir="~/.claude-personal",
                session_id="ses-1234",
            )
        for key in RUNNER.CLAUDE_AUTH_ENV_OVERRIDES:
            self.assertNotIn(key, env)
        self.assertEqual(env["CLAUDE_CONFIG_DIR"], str(Path("~/.claude-personal").expanduser()))
        self.assertEqual(env["CLAUDE_CODE_SESSION_ID"], "ses-1234")
        # Without --claude-config-dir, auth/provider overrides are preserved while session markers are scrubbed.
        with mock.patch.dict(
            os.environ,
            {
                "CLAUDE_CODE_OAUTH_TOKEN": "oauth-default",
                "CLAUDE_CODE_USE_BEDROCK": "1",
                "CLAUDE_CODE_USE_VERTEX": "1",
                "CLAUDE_CODE_SESSION_ID": "host-session",
                "CLAUDE_CODE_ENTRYPOINT": "cli",
            },
        ):
            default_env = RUNNER.executor_environment("claude")
        self.assertEqual(default_env.get("CLAUDE_CODE_OAUTH_TOKEN"), "oauth-default")
        self.assertEqual(default_env.get("CLAUDE_CODE_USE_BEDROCK"), "1")
        self.assertEqual(default_env.get("CLAUDE_CODE_USE_VERTEX"), "1")
        self.assertNotIn("CLAUDE_CODE_SESSION_ID", default_env)
        self.assertNotIn("CLAUDE_CODE_ENTRYPOINT", default_env)

    def test_classify_model_availability_failure_gates_catalog_refresh(self) -> None:
        self.assertIsNotNone(RUNNER.classify_model_availability_failure("Error: model not found: gpt-99", None))
        self.assertIsNotNone(RUNNER.classify_model_availability_failure("", "unknown model requested"))
        self.assertIsNone(RUNNER.classify_model_availability_failure("SyntaxError: unexpected token", None))
        self.assertIsNone(RUNNER.classify_model_availability_failure("test suite failed with exit code 1", "failed"))

    def test_catalog_failure_rejects_ordinary_product_catalog_prose(self) -> None:
        for ordinary in (
            "Error: product catalog failed to load",
            "the catalog service returned 500",
            "CatalogTests.test_listing failed",
        ):
            with self.subTest(ordinary=ordinary):
                self.assertIsNone(RUNNER.classify_model_availability_failure(ordinary, None))
        for genuine in (
            "model catalog request failed",
            "catalog unavailable for this account",
            "gpt-99 is not in catalog",
            "model missing from catalog",
        ):
            with self.subTest(genuine=genuine):
                self.assertIsNotNone(RUNNER.classify_model_availability_failure(genuine, None))

    def test_prune_state_preserves_worktree_lock_inodes_and_removes_stale_mailbox_run_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-prune-") as directory:
            cache = Path(directory)
            locks_dir = cache / "worktree-locks-v1"
            locks_dir.mkdir(parents=True)
            stale_lock = locks_dir / "deadbeef.lock"
            stale_lock.write_text("", encoding="utf-8")
            stale_lock_ino = stale_lock.stat().st_ino
            active_lock = locks_dir / "active.lock"
            active_lock.write_text("", encoding="utf-8")

            mailbox_dir = cache / "mailbox-v1"
            (mailbox_dir / "peers").mkdir(parents=True)
            (mailbox_dir / "locks").mkdir(parents=True)
            stale_peer = mailbox_dir / "peers" / "run-123-conductor.json"
            stale_peer.write_text("{}", encoding="utf-8")
            stale_mb_lock = mailbox_dir / "locks" / "run-123.lock"
            stale_mb_lock.write_text("", encoding="utf-8")
            keep_listener = mailbox_dir / "peers" / "codex-main.json"
            keep_listener.write_text("{}", encoding="utf-8")

            old_time = time.time() - 7200
            for item in (stale_lock, active_lock, stale_peer, stale_mb_lock, keep_listener):
                os.utime(item, (old_time, old_time))

            with (
                mock.patch.dict(os.environ, {"AGENT_EXECUTOR_HOME": str(cache)}),
                active_lock.open("a+b") as held_handle,
            ):
                if RUNNER.fcntl is not None:
                    RUNNER.fcntl.flock(held_handle.fileno(), RUNNER.fcntl.LOCK_EX | RUNNER.fcntl.LOCK_NB)
                summary = RUNNER.prune_state(3600)

            self.assertEqual(summary["locks"], 0)
            self.assertTrue(stale_lock.exists())
            self.assertEqual(stale_lock.stat().st_ino, stale_lock_ino)
            self.assertTrue(active_lock.exists())
            self.assertEqual(summary["mailbox"], 2)
            self.assertFalse(stale_peer.exists())
            self.assertFalse(stale_mb_lock.exists())
            self.assertTrue(keep_listener.exists())

    def test_prune_state_and_prune_main_clean_locks_coordinator_locks_and_invoke_mailbox_prune(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agent-prune-locks-") as directory:
            cache = Path(directory)
            locks_dir = cache / "locks"
            coord_locks_dir = cache / "coordinator-locks"
            locks_dir.mkdir(parents=True)
            coord_locks_dir.mkdir(parents=True)

            dead_pid_lock = locks_dir / "dead-worker.lock"
            dead_pid_lock.write_text(json.dumps({"pid": 99999999}), encoding="utf-8")
            live_pid_lock = locks_dir / "live-worker.lock"
            live_pid_lock.write_text(json.dumps({"pid": os.getpid()}), encoding="utf-8")
            recent_lock = coord_locks_dir / "recent-coord.lock"
            recent_lock.write_text("", encoding="utf-8")
            stale_coord_lock = coord_locks_dir / "stale-coord.lock"
            stale_coord_lock.write_text("99999998\n", encoding="utf-8")

            old_time = time.time() - 7200
            for item in (dead_pid_lock, live_pid_lock, stale_coord_lock):
                os.utime(item, (old_time, old_time))
            recent_time = time.time() - 300  # 5 minutes old (< 15m grace window)
            os.utime(recent_lock, (recent_time, recent_time))

            mailbox = RUNNER.bundled_module("peer_mailbox")
            with (
                mock.patch.dict(
                    os.environ,
                    {
                        "AGENT_EXECUTOR_HOME": str(cache),
                        "ORCHESTRATE_CONDUCTOR_MODEL": "claude-opus-4-6",
                    },
                ),
                mock.patch.object(mailbox, "prune") as mocked_mb_prune,
            ):
                self.assertEqual(RUNNER.detect_conductor_model(self.repository.path), "claude-opus-4-6")
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    rc = RUNNER.prune_main(["--older-than", "1m"])
                self.assertEqual(rc, 0)
                summary = json.loads(out.getvalue())
                self.assertEqual(summary["locks"], 2)
                self.assertFalse(dead_pid_lock.exists())
                self.assertFalse(stale_coord_lock.exists())
                self.assertTrue(live_pid_lock.exists())
                self.assertTrue(recent_lock.exists())
                mocked_mb_prune.assert_called_once()

    def test_worker_owned_scope_stops_at_the_user_boundary_in_the_final_audit(self) -> None:
        code, result, _, _, _ = self.run_main(
            engine="claude",
            model="fable",
            fake_output="outside/unplanned.py",
            allow_path="allowed",
            extra_args=["--effort", "high", "--conductor-model", "sonnet", "--user-scope", "allowed"],
        )
        self.assertNotEqual(code, 0)
        self.assertEqual(result["scope_owner"], "worker")
        self.assertEqual(result["user_scope"], ["allowed"])
        self.assertEqual(result["allowed_paths"], ["allowed"])
        self.assertIn("outside/unplanned.py", result["scope_violations"])

    def test_upward_delegation_widens_scope_and_preserves_read_only_runs(self) -> None:
        code, result, out_dir, _, _ = self.run_main(
            engine="claude",
            model="fable",
            fake_output="outside/unplanned.py",
            allow_path="allowed",
            verify_commands=["test -f outside/unplanned.py"],
            extra_args=["--effort", "high", "--conductor-model", "sonnet"],
        )
        self.assertEqual(code, 0)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["allowed_paths"], ["."])
        self.assertEqual(result["scope_owner"], "worker")
        self.assertEqual(result["conductor_model"], "sonnet")
        self.assertEqual(result["scope_hints"], ["allowed"])
        self.assertEqual(result["scope_violations"], [])
        submitted = (out_dir / "submitted-brief.txt").read_text(encoding="utf-8")
        self.assertIn("# Upward-delegation scope authority", submitted)
        self.assertIn("Conductor starting hints: allowed", submitted)

        # Peer-mailbox auto-detection for the same repository also triggers upward delegation:
        mailbox = RUNNER.bundled_module("peer_mailbox")
        cache_home = self.external_path / "mb-detect-cache"
        with mock.patch.dict(
            os.environ,
            {
                "AGENT_EXECUTOR_HOME": str(cache_home),
            },
        ):
            mailbox.register(
                mailbox.root(),
                session="haiku-conductor-ses",
                harness="claude",
                cwd=str(self.repository.path),
                pid=os.getpid(),
                model="claude-haiku-4-5",
            )
            code_mb, result_mb, _, _, _ = self.run_main(
                engine="claude",
                model="fable",
                fake_output="outside/from_mailbox_detect.py",
                allow_path="allowed",
                verify_commands=["test -f outside/from_mailbox_detect.py"],
                extra_args=["--effort", "high"],
                extra_env={
                    "AGENT_EXECUTOR_HOME": str(cache_home),
                    "CLAUDE_CODE_SESSION_ID": "haiku-conductor-ses",
                },
            )
        self.assertEqual(code_mb, 0)
        self.assertEqual(result_mb["allowed_paths"], ["."])
        self.assertEqual(result_mb["scope_owner"], "worker")
        self.assertEqual(result_mb["conductor_model"], "claude-haiku-4-5")

        # Read-only runs stay read-only even with a lower-tier conductor:
        code_ro, result_ro, _, _, _ = self.run_main(
            engine="claude",
            model="fable",
            no_change=True,
            expect_changes=False,
            allow_path=None,
            extra_args=["--effort", "high", "--conductor-model", "haiku"],
        )
        self.assertEqual(code_ro, 0)
        self.assertEqual(result_ro["allowed_paths"], [])
        self.assertEqual(result_ro["scope_owner"], "conductor")

    def test_repo_policy_denylist_blocks_disallowed_harnesses_and_profiles(self) -> None:
        repo_policy = RUNNER.bundled_module("repo_policy")
        work_claude_dir = self.external_path / ".claude"
        alt_claude_dir = self.external_path / ".claude-alt"
        work_claude_dir.mkdir(parents=True, exist_ok=True)
        alt_claude_dir.mkdir(parents=True, exist_ok=True)
        monitor_cfg = self.external_path / "monitor-policy.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {
                            "id": "claude-work",
                            "provider": "claude",
                            "tags": ["work"],
                            "configDir": str(work_claude_dir),
                        },
                        {
                            "id": "claude-alt",
                            "provider": "claude",
                            "alias": "claude-alt",
                            "tags": ["personal", "client-acme"],
                            "configDir": str(alt_claude_dir),
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        policy_cfg = {
            "repo_policies": [
                {
                    "path": str(self.repository.path),
                    "deny": ["claude-work", "opencode"],
                }
            ]
        }
        resolved = repo_policy.resolve_repo_policy(self.repository.path, config=policy_cfg)
        self.assertEqual(resolved["deny"], ["claude-work", "opencode"])
        self.assertEqual(resolved["allowed_harnesses"], ["codex", "agy", "claude", "kiro"])

        # Default/work claude account is blocked
        allowed_default, reason_default, _ = repo_policy.check_execution_allowed(
            self.repository.path,
            "claude",
            None,
            config=policy_cfg,
            home=self.external_path,
            monitor_config_path=monitor_cfg,
            strict=True,
        )
        self.assertFalse(allowed_default)
        self.assertIn("claude-work", reason_default or "")

        # Explicit ~/.claude work profile is blocked
        allowed_work, reason_work, _ = repo_policy.check_execution_allowed(
            self.repository.path,
            "claude",
            work_claude_dir,
            config=policy_cfg,
            home=self.external_path,
            monitor_config_path=monitor_cfg,
            strict=True,
        )
        self.assertFalse(allowed_work)
        self.assertIn("claude-work", reason_work or "")

        # Custom ~/.claude-alt profile is allowed!
        allowed_alt, reason_alt, auto_dir = repo_policy.check_execution_allowed(
            self.repository.path,
            "claude",
            alt_claude_dir,
            config=policy_cfg,
            home=self.external_path,
            monitor_config_path=monitor_cfg,
            strict=True,
        )
        self.assertTrue(allowed_alt)
        self.assertIsNone(reason_alt)
        self.assertEqual(auto_dir, alt_claude_dir)

        # agy and codex are allowed; opencode is blocked
        self.assertTrue(repo_policy.check_execution_allowed(self.repository.path, "agy", config=policy_cfg)[0])
        self.assertTrue(repo_policy.check_execution_allowed(self.repository.path, "codex", config=policy_cfg)[0])
        allowed_oc, reason_oc, _ = repo_policy.check_execution_allowed(
            self.repository.path, "opencode", config=policy_cfg
        )
        self.assertFalse(allowed_oc)
        self.assertIn("opencode", reason_oc or "")

        # End-to-end enforcement in run_agent.py via .orkest/policy.json and --account claude-alt
        policy_file = self.repository.path / ".orkest" / "policy.json"
        policy_file.parent.mkdir(parents=True, exist_ok=True)
        policy_file.write_text(json.dumps({"deny": ["claude-work", "opencode"]}), encoding="utf-8")
        try:
            with mock.patch.dict(
                os.environ,
                {"HOME": str(self.external_path), "MONITOR_CONFIG": str(monitor_cfg)},
            ):
                with self.assertRaisesRegex(RUNNER.RunnerError, "claude-work"):
                    self.run_main(
                        engine="claude", model="sonnet", no_change=True, expect_changes=False, allow_path=None
                    )

                with self.assertRaisesRegex(RUNNER.RunnerError, "opencode"):
                    self.run_main(
                        engine="opencode",
                        model="openrouter/z-ai/glm-5.3-flash",
                        no_change=True,
                        expect_changes=False,
                        allow_path=None,
                    )

                # Passing --account claude-alt succeeds!
                code_ok, result_ok, _, _, _ = self.run_main(
                    engine="claude",
                    model="sonnet",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                    extra_args=["--account", "claude-alt"],
                )
                self.assertEqual(code_ok, 0)
                self.assertEqual(result_ok["status"], "completed")
        finally:
            RUNNER.shutil.rmtree(policy_file.parent, ignore_errors=True)

    def test_normalized_catalog_records_cover_all_four_harnesses(self) -> None:
        fake_home = self.external_path / "catalog-home"
        cache_root = self.external_path / "normalized-cache"
        stats_dir = fake_home / ".claude"
        stats_dir.mkdir(parents=True, exist_ok=True)
        (stats_dir / "stats-cache.json").write_text(
            json.dumps({"modelUsage": {"claude-opus-4-6-20260201": {"inputTokens": 10}}}),
            encoding="utf-8",
        )
        peers_dir = cache_root / "agent-executor" / "mailbox-v1" / "peers"
        peers_dir.mkdir(parents=True, exist_ok=True)
        (peers_dir / "worker.json").write_text(
            json.dumps({"model": "claude-sonnet-4-6"}),
            encoding="utf-8",
        )

        opencode_cache = cache_root / "opencode"
        opencode_cache.mkdir(parents=True, exist_ok=True)
        (opencode_cache / "models.json").write_text(
            json.dumps(
                {
                    "openrouter": {
                        "models": {
                            "deepseek/deepseek-v4-flash": {
                                "name": "DeepSeek V4 Flash",
                                "family": "deepseek",
                                "reasoning_options": [{"type": "effort", "values": ["low", "high"]}],
                                "variants": {"turbo": {}},
                            }
                        }
                    }
                }
            ),
            encoding="utf-8",
        )

        help_log = self.external_path / "claude-help-calls.jsonl"
        unsafe_call = self.external_path / "claude-unsafe-normalized.txt"
        agy_models = (
            "Fetching available models...\n"
            "gemini-4-carbon-low           Gemini 4 Carbon (Low)\n"
            "gemini-4-carbon-high          Gemini 4 Carbon (High)\n"
            "gemini-pro-orchestrator       Gemini Pro Orchestrator"
        )
        environment = {
            "HOME": str(fake_home),
            "XDG_CACHE_HOME": str(cache_root),
            "AGENT_EXECUTOR_HOME": str(cache_root / "agent-executor"),
            "ORCHESTRATE_HOME": "",
            "PATH": f"{self.external_path}{os.pathsep}{os.environ['PATH']}",
            "FAKE_AGY_MODELS": agy_models,
            "FAKE_OPENCODE_MODELS": "openrouter/deepseek/deepseek-v4-flash",
            "FAKE_CLAUDE_HELP": "--effort <level>  Effort level (low, medium, high)",
            "FAKE_CLAUDE_HELP_LOG": str(help_log),
            "FAKE_CLAUDE_UNSAFE_CALL": str(unsafe_call),
        }
        with mock.patch.dict(os.environ, environment):
            codex = RUNNER.discover_engine_catalog("codex", refresh=True)
            agy = RUNNER.discover_engine_catalog("agy", refresh=True)
            claude_first = RUNNER.discover_engine_catalog("claude", refresh=True)
            claude_cached = RUNNER.discover_engine_catalog("claude")
            opencode = RUNNER.discover_engine_catalog("opencode", refresh=True)

        self.assertFalse(unsafe_call.exists())
        codex_luna = next(m for m in codex["models"] if m["id"] == "gpt-5.6-luna")
        self.assertEqual(codex_luna["vendor"], "openai")
        self.assertEqual(codex_luna["family_stem"], "gpt-5.6")
        self.assertEqual(codex_luna["tier"], "luna")
        self.assertIn("high", codex_luna["supported_efforts"])
        self.assertFalse(codex_luna["composite"])

        agy_by_id = {m["id"]: m for m in agy["models"]}
        self.assertEqual(agy_by_id["gemini-4-carbon-low"]["family_stem"], "gemini-4-carbon")
        self.assertEqual(agy_by_id["gemini-4-carbon-low"]["effort_slug"], "low")
        self.assertEqual(agy_by_id["gemini-4-carbon-low"]["supported_efforts"], ["low", "high"])
        self.assertFalse(agy_by_id["gemini-4-carbon-low"]["composite"])
        self.assertEqual(agy_by_id["gemini-pro-orchestrator"]["supported_efforts"], [])
        self.assertIsNone(agy_by_id["gemini-pro-orchestrator"]["effort_slug"])
        self.assertTrue(agy_by_id["gemini-pro-orchestrator"]["composite"])

        self.assertEqual(len(help_log.read_text(encoding="utf-8").splitlines()), 1)
        claude_by_id = {m["id"]: m for m in claude_cached["models"]}
        self.assertEqual(claude_by_id["opus"]["supported_efforts"], ["low", "medium", "high"])
        self.assertIn("claude-opus-4-6-20260201", claude_by_id["opus"]["observed_resolved_ids"])
        self.assertIn("claude-sonnet-4-6", claude_by_id["sonnet"]["observed_resolved_ids"])
        self.assertEqual(claude_first["models"], claude_cached["models"])

        oc_deepseek = opencode["models"][0]
        self.assertEqual(oc_deepseek["vendor"], "deepseek")
        self.assertEqual(oc_deepseek["provider"], "openrouter")
        self.assertEqual(oc_deepseek["variants"], ["turbo"])
        self.assertEqual(oc_deepseek["supported_efforts"], ["low", "high", "turbo"])

        # Legacy cache entries lacking normalized capability keys trigger re-discovery.
        cache_file = cache_root / "agent-executor" / "models-v1.json"
        cached_payload = json.loads(cache_file.read_text(encoding="utf-8"))
        cached_payload["platforms"]["codex"]["catalog"]["models"][0].pop("supported_efforts", None)
        cache_file.write_text(json.dumps(cached_payload), encoding="utf-8")
        with mock.patch.dict(os.environ, environment):
            refreshed_codex = RUNNER.discover_engine_catalog("codex")
        self.assertEqual(refreshed_codex["cache"]["status"], "miss")
        self.assertIn("supported_efforts", refreshed_codex["models"][0])

        # Failing claude --help falls back to families.json default_efforts without blocking discovery.
        fallback_env = {
            **environment,
            "XDG_CACHE_HOME": str(self.external_path / "fallback-cache"),
            "AGENT_EXECUTOR_HOME": str(self.external_path / "fallback-cache" / "agent-executor"),
            "FAKE_CLAUDE_HELP_EXIT": "2",
        }
        with mock.patch.dict(os.environ, fallback_env):
            claude_fallback = RUNNER.discover_engine_catalog("claude", refresh=True)
        self.assertEqual(claude_fallback["status"], "live")
        self.assertEqual(
            claude_fallback["models"][0]["supported_efforts"],
            list(RUNNER._MODEL_ROUTING_MOD.families_module().claude_default_efforts()),
        )

    def test_families_cli_audit_reports_drift_and_honors_strict(self) -> None:
        mock_codex = {
            "engine": "codex",
            "status": "live",
            "models": [
                {"id": "gpt-6-astra", "vendor": "openai", "supported_efforts": ["high"]},
                {"id": "gpt-7-mystery", "vendor": "openai", "supported_efforts": ["high"]},
            ],
        }
        mock_all = {
            "codex": mock_codex,
            "agy": {"engine": "agy", "status": "not_installed", "models": []},
            "claude": {"engine": "claude", "status": "not_installed", "models": []},
            "opencode": {"engine": "opencode", "status": "not_installed", "models": []},
        }
        with mock.patch.object(
            RUNNER,
            "discover_engine_catalog",
            side_effect=lambda engine, refresh=False: mock_all[engine],
        ):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = RUNNER.families_main(["--audit", "--format", "json"])
            strict_out = io.StringIO()
            with contextlib.redirect_stdout(strict_out):
                strict_code = RUNNER.families_main(["--audit", "--strict"])

        self.assertEqual(code, 0)
        self.assertEqual(strict_code, 1)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["schema"], "agent-executor.families-audit.v1")
        self.assertTrue(payload["has_drift"])
        self.assertEqual([item["id"] for item in payload["unmapped_models"]], ["gpt-7-mystery"])
        unresolved_selectors = {item["selector"] for item in payload["unresolved_tiers"]}
        self.assertIn("gpt:sol", unresolved_selectors)
        self.assertIn("gpt:luna", unresolved_selectors)
        self.assertIn("gpt:sol", strict_out.getvalue())
        self.assertIn("gpt-7-mystery", strict_out.getvalue())

    def test_git_state_v2_tree_oid_writes_no_repo_objects_and_supports_legacy_reverify(self) -> None:
        audit = RUNNER.bundled_module("workspace_audit")
        repo = self.repository.path
        objects_dir = Path(self.repository.git("rev-parse", "--path-format=absolute", "--git-path", "objects"))
        before_objects = sorted(p.relative_to(objects_dir).as_posix() for p in objects_dir.rglob("*") if p.is_file())

        untracked_file = repo / "allowed" / "untracked-audit-test.txt"
        untracked_file.parent.mkdir(parents=True, exist_ok=True)
        untracked_file.write_text("ephemeral untracked content\n", encoding="utf-8")

        state = RUNNER.git_state(repo, ["allowed/untracked-audit-test.txt"])
        self.assertEqual(state["fingerprint_version"], 2)
        self.assertTrue(state["tree_oid"])

        # #11: Real .git/objects must not retain any blobs from untracked files during git_state/git_tree_oid.
        after_objects = sorted(p.relative_to(objects_dir).as_posix() for p in objects_dir.rglob("*") if p.is_file())
        self.assertEqual(after_objects, before_objects)

        # #10: v1 pre-tree receipt matches by fingerprint and reverify_legacy_git_state upgrades it; v2 enforces tree_oid.
        legacy_v1 = {
            "fingerprint": state["fingerprint"],
            "status": state["status"],
            "path_fingerprints": state["path_fingerprints"],
            "tracked_path_fingerprints": state["tracked_path_fingerprints"],
        }
        self.assertTrue(audit.is_legacy_pre_tree_state(legacy_v1))
        self.assertTrue(audit.git_state_matches(state, legacy_v1))
        upgraded = audit.reverify_legacy_git_state(repo, legacy_v1, ["allowed/untracked-audit-test.txt"])
        self.assertEqual(upgraded["fingerprint_version"], 2)
        self.assertEqual(upgraded["tree_oid"], state["tree_oid"])

        v2_mismatch = {**state, "tree_oid": "0" * 40}
        self.assertFalse(audit.git_state_matches(state, v2_mismatch))
        self.assertFalse(audit.git_state_matches(state, legacy_v1, require_tree=True))

    def test_implicit_default_codex_and_agy_accounts_resolve_tags_and_obey_policy(self) -> None:
        repo_policy = RUNNER.bundled_module("repo_policy")
        default_codex = self.external_path / ".codex"
        alt_codex = self.external_path / ".codex-alt"
        default_gemini = self.external_path / ".gemini"
        work_agy_app = default_gemini / "antigravity-work"
        default_codex.mkdir(parents=True, exist_ok=True)
        alt_codex.mkdir(parents=True, exist_ok=True)
        work_agy_app.mkdir(parents=True, exist_ok=True)
        monitor_cfg = self.external_path / "monitor-implicit-policy.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {
                            "id": "codex-work",
                            "provider": "codex",
                            "tags": ["work"],
                            "codexHome": str(default_codex),
                        },
                        {
                            "id": "codex-personal",
                            "provider": "codex",
                            "tags": ["personal"],
                            "codexHome": str(alt_codex),
                        },
                        {
                            "id": "agy-work",
                            "provider": "antigravity",
                            "tags": ["work"],
                            "env": {"ANTIGRAVITY_APP_DATA_DIR": str(work_agy_app)},
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        policy_file = self.repository.path / ".orkest" / "policy.json"
        policy_file.parent.mkdir(parents=True, exist_ok=True)
        policy_file.write_text(json.dumps({"deny": ["tag:work"]}), encoding="utf-8")
        try:
            # Implicit default ~/.codex resolves tags=["work"] and is denied.
            ok_codex, reason_codex, _ = repo_policy.check_execution_allowed(
                self.repository.path,
                "codex",
                home=self.external_path,
                monitor_config_path=monitor_cfg,
                env={"HOME": str(self.external_path), "MONITOR_CONFIG": str(monitor_cfg)},
                strict=True,
            )
            self.assertFalse(ok_codex)
            self.assertIn("tag:work", reason_codex or "")

            # Implicit default ~/.gemini / ANTIGRAVITY_APP_DATA_DIR resolves tags=["work"] and is denied.
            ok_agy, reason_agy, _ = repo_policy.check_execution_allowed(
                self.repository.path,
                "agy",
                home=self.external_path,
                monitor_config_path=monitor_cfg,
                env={
                    "HOME": str(self.external_path),
                    "MONITOR_CONFIG": str(monitor_cfg),
                    "ANTIGRAVITY_APP_DATA_DIR": str(work_agy_app),
                },
                strict=True,
            )
            self.assertFalse(ok_agy)
            self.assertIn("tag:work", reason_agy or "")

            # Account-scoped deny also blocks implicit default codex account.
            ok_acct_deny, _, _ = repo_policy.check_execution_allowed(
                self.repository.path,
                "codex",
                config={"repo_policies": [{"path": str(self.repository.path), "deny": ["account:codex-work"]}]},
                home=self.external_path,
                monitor_config_path=monitor_cfg,
                env={"HOME": str(self.external_path), "MONITOR_CONFIG": str(monitor_cfg)},
                strict=True,
            )
            self.assertFalse(ok_acct_deny)

            # End-to-end run_agent.py blocks implicit codex and agy when HOME/.codex or ANTIGRAVITY_APP_DATA_DIR has tag:work.
            with mock.patch.dict(
                os.environ,
                {
                    "HOME": str(self.external_path),
                    "MONITOR_CONFIG": str(monitor_cfg),
                    "CODEX_HOME": "",
                    "ORKEST_CODEX_ACCOUNT_HOME": "",
                    "ANTIGRAVITY_APP_DATA_DIR": str(work_agy_app),
                    "GEMINI_CLI_HOME": "",
                    "ORKEST_AGY_ACCOUNT_HOME": "",
                },
            ):
                with self.assertRaisesRegex(RUNNER.RunnerError, "tag:work"):
                    self.run_main(
                        engine="codex",
                        model="gpt-5.6-luna",
                        no_change=True,
                        expect_changes=False,
                        allow_path=None,
                    )
                with self.assertRaisesRegex(RUNNER.RunnerError, "tag:work"):
                    self.run_main(
                        engine="agy",
                        model="gemini-3.8-flash-medium",
                        no_change=True,
                        expect_changes=False,
                        allow_path=None,
                    )
        finally:
            RUNNER.shutil.rmtree(policy_file.parent, ignore_errors=True)

    def test_executor_environment_and_detached_launch_strip_inherited_homes(self) -> None:
        inherited = {
            "CODEX_HOME": "/tmp/inherited-codex",
            "GEMINI_CLI_HOME": "/tmp/inherited-gemini",
            "ANTIGRAVITY_APP_DATA_DIR": "/tmp/inherited-gemini/antigravity-old",
        }
        with mock.patch.dict(os.environ, inherited):
            codex_default = RUNNER.executor_environment("codex", pinned_account=True)
            self.assertNotIn("CODEX_HOME", codex_default)

            agy_default = RUNNER.executor_environment("agy", pinned_account=True)
            self.assertNotIn("GEMINI_CLI_HOME", agy_default)
            self.assertNotIn("ANTIGRAVITY_APP_DATA_DIR", agy_default)

            agy_app_only = RUNNER.executor_environment(
                "agy", agy_app_data_dir="/tmp/custom-agy/antigravity-work", pinned_account=True
            )
            self.assertEqual(
                agy_app_only["ANTIGRAVITY_APP_DATA_DIR"], str(Path("/tmp/custom-agy/antigravity-work").expanduser())
            )
            self.assertEqual(agy_app_only["GEMINI_CLI_HOME"], str(Path("/tmp/custom-agy").expanduser()))

        with mock.patch.dict(os.environ, {**inherited, "ORKEST_PINNED_CODEX_ACCOUNT": "1"}):
            self.assertNotIn("CODEX_HOME", RUNNER.executor_environment("codex"))
        with mock.patch.dict(os.environ, {**inherited, "ORKEST_PINNED_AGY_ACCOUNT": "1"}):
            agy_env = RUNNER.executor_environment("agy")
            self.assertNotIn("GEMINI_CLI_HOME", agy_env)
            self.assertNotIn("ANTIGRAVITY_APP_DATA_DIR", agy_env)

        # launch_detached propagates ORKEST_PINNED_*_ACCOUNT when explicit_account=True.
        seen_env: dict[str, str | None] = {}

        def fake_launch(launch_args):
            seen_env["codex"] = os.environ.get("ORKEST_PINNED_CODEX_ACCOUNT")
            seen_env["agy"] = os.environ.get("ORKEST_PINNED_AGY_ACCOUNT")
            seen_env["claude"] = os.environ.get("ORKEST_PINNED_CLAUDE_ACCOUNT")
            return 0

        with mock.patch.object(RUNNER._JOB_STEERING_MOD, "launch_detached", side_effect=fake_launch):
            for eng in ("codex", "agy", "claude"):
                seen_env.clear()
                self.assertEqual(RUNNER.launch_detached(argparse.Namespace(engine=eng, explicit_account=True)), 0)
                self.assertEqual(seen_env[eng], "1")

        # End-to-end --account codex-default strips inherited CODEX_HOME from the spawned executor environment.
        monitor_cfg = self.external_path / "monitor-default-codex.json"
        monitor_cfg.write_text(
            json.dumps({"accounts": [{"id": "codex-default", "provider": "codex"}]}),
            encoding="utf-8",
        )
        alt_codex = self.external_path / "inherited-codex"
        alt_codex.mkdir(parents=True, exist_ok=True)
        with mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.external_path),
                "MONITOR_CONFIG": str(monitor_cfg),
                "CODEX_HOME": str(alt_codex),
            },
        ):
            code, _, _, _, capture = self.run_main(
                engine="codex",
                model="gpt-5.6-luna",
                no_change=True,
                expect_changes=False,
                allow_path=None,
                extra_args=["--account", "codex-default"],
            )
        self.assertEqual(code, 0)
        self.assertIsNone(capture["codex_home"])

    def test_strict_policy_fails_closed_on_malformed_monitor_json(self) -> None:
        repo_policy = RUNNER.bundled_module("repo_policy")
        bad_monitor_cfg = self.external_path / "bad-monitor.json"
        bad_monitor_cfg.write_text("{not-valid-json", encoding="utf-8")

        self.assertEqual(repo_policy.load_configured_accounts(monitor_config_path=bad_monitor_cfg, strict=False), [])
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.load_configured_accounts(monitor_config_path=bad_monitor_cfg, strict=True)
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.resolve_configured_account("codex-work", monitor_config_path=bad_monitor_cfg, strict=True)
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.check_execution_allowed(
                self.repository.path,
                "codex",
                monitor_config_path=bad_monitor_cfg,
                strict=True,
            )

        with mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.external_path),
                "MONITOR_CONFIG": str(bad_monitor_cfg),
                "ORCHESTRATE_AUTO_ACCOUNT": "1",
            },
        ):
            with self.assertRaises(RUNNER.RunnerError) as raised:
                self.run_main(
                    engine="codex",
                    model="gpt-5.6-luna",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                )
            self.assertEqual(raised.exception.exit_code, 2)

        # Non-array accounts in monitor/config.json (and in-memory config) also fail closed when strict.
        non_array_cfg = self.external_path / "non-array-accounts.json"
        non_array_cfg.write_text(json.dumps({"accounts": {"id": "codex-work"}}), encoding="utf-8")
        self.assertEqual(repo_policy.load_configured_accounts(monitor_config_path=non_array_cfg, strict=False), [])
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.load_configured_accounts(monitor_config_path=non_array_cfg, strict=True)
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.load_configured_accounts(config={"accounts": "not-an-array"}, strict=True)
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.check_execution_allowed(
                self.repository.path,
                "codex",
                monitor_config_path=non_array_cfg,
                strict=True,
            )
        with mock.patch.dict(os.environ, {"MONITOR_CONFIG": str(non_array_cfg)}):
            self.assertEqual(RUNNER._MODEL_ROUTING_MOD.load_monitor_accounts(strict=False), [])
            with self.assertRaises(ValueError):
                RUNNER._MODEL_ROUTING_MOD.load_monitor_accounts(strict=True)
            with self.assertRaises(ValueError):
                RUNNER._MODEL_ROUTING_MOD.resolve_configured_account("codex-work", strict=True)
            with self.assertRaises(RUNNER.RunnerError) as non_array_err:
                self.run_main(
                    engine="codex",
                    model="gpt-5.6-luna",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                )
            self.assertEqual(non_array_err.exception.exit_code, 2)

    def test_pinned_account_beats_inherited_orkest_account_home_env_vars(self) -> None:
        inherited = {
            "ORKEST_CLAUDE_ACCOUNT_HOME": "/red-claude",
            "ORKEST_CODEX_ACCOUNT_HOME": "/red-codex",
            "ORKEST_AGY_ACCOUNT_HOME": "/red-agy",
            "CLAUDE_CONFIG_DIR": "/blue-claude",
            "CODEX_HOME": "/blue-codex",
            "GEMINI_CLI_HOME": "/blue-agy",
            "ANTIGRAVITY_APP_DATA_DIR": "/blue-agy/antigravity-old",
        }
        with mock.patch.dict(os.environ, inherited):
            codex_env = RUNNER.executor_environment("codex", codex_home=None, pinned_account=True)
            self.assertNotIn("CODEX_HOME", codex_env)
            self.assertNotIn("ORKEST_CODEX_ACCOUNT_HOME", codex_env)

            claude_env = RUNNER.executor_environment("claude", claude_config_dir=None, pinned_account=True)
            self.assertNotIn("CLAUDE_CONFIG_DIR", claude_env)
            self.assertNotEqual(claude_env.get("HOME"), "/red-claude")

            claude_explicit_cfg = RUNNER.executor_environment("claude", claude_config_dir="/custom-claude")
            self.assertEqual(claude_explicit_cfg.get("CLAUDE_CONFIG_DIR"), "/custom-claude")
            self.assertNotEqual(claude_explicit_cfg.get("HOME"), "/red-claude")

            agy_env = RUNNER.executor_environment("agy", agy_home=None, pinned_account=True)
            self.assertNotIn("GEMINI_CLI_HOME", agy_env)
            self.assertNotIn("ANTIGRAVITY_APP_DATA_DIR", agy_env)

            agy_explicit_app = RUNNER.executor_environment("agy", agy_app_data_dir="/custom-agy/antigravity-work")
            self.assertEqual(agy_explicit_app.get("ANTIGRAVITY_APP_DATA_DIR"), "/custom-agy/antigravity-work")
            self.assertEqual(agy_explicit_app.get("GEMINI_CLI_HOME"), "/custom-agy")

    def test_repo_policy_denies_account_by_single_word_route_alias(self) -> None:
        repo_policy = RUNNER.bundled_module("repo_policy")
        agy_alt_home = self.external_path / ".gemini-route-alt"
        agy_alt_home.mkdir(parents=True, exist_ok=True)
        monitor_cfg = self.external_path / "monitor-route-alias.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {
                            "id": "agy-alt-id",
                            "provider": "antigravity",
                            "route": "agy-alt",
                            "env": {"GEMINI_CLI_HOME": str(agy_alt_home)},
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        cfg = {"repo_policies": [{"path": str(self.repository.path), "deny": ["agy-alt"]}]}
        ok_by_home, reason_by_home, _ = repo_policy.check_execution_allowed(
            self.repository.path,
            "agy",
            config=cfg,
            home=self.external_path,
            monitor_config_path=monitor_cfg,
            agy_home=agy_alt_home,
            strict=True,
        )
        self.assertFalse(ok_by_home)
        self.assertIn("agy-alt", reason_by_home or "")

        ok_by_selector, reason_by_selector, _ = repo_policy.check_execution_allowed(
            self.repository.path,
            "agy-alt",
            config=cfg,
            home=self.external_path,
            monitor_config_path=monitor_cfg,
            strict=True,
        )
        self.assertFalse(ok_by_selector)
        self.assertIn("agy-alt", reason_by_selector or "")

    def test_handoff_env_fallback_detached_unset_and_strict_null_accounts(self) -> None:
        repo_policy = RUNNER.bundled_module("repo_policy")
        second_home = self.external_path / "handoff-claude-home"
        second_home.mkdir(parents=True, exist_ok=True)
        with mock.patch.dict(
            os.environ,
            {
                "ORKEST_PINNED_CLAUDE_ACCOUNT": "1",
                "ORKEST_CLAUDE_ACCOUNT_HOME": str(second_home),
            },
        ):
            handoff_env = RUNNER.executor_environment("claude", self.repository.path, pinned_account=False)
            self.assertEqual(handoff_env.get("HOME"), str(second_home))
            pinned_default_env = RUNNER.executor_environment("claude", self.repository.path, pinned_account=True)
            self.assertNotEqual(pinned_default_env.get("HOME"), str(second_home))

        # launch_detached pops stale ORKEST_*_ACCOUNT_HOME when explicit_account=True selects default home,
        # and restores those variables in finally.
        seen_detached: dict[str, str | None] = {}

        def capture_detached(_launch_args):
            seen_detached["claude"] = os.environ.get("ORKEST_CLAUDE_ACCOUNT_HOME")
            seen_detached["codex"] = os.environ.get("ORKEST_CODEX_ACCOUNT_HOME")
            seen_detached["agy"] = os.environ.get("ORKEST_AGY_ACCOUNT_HOME")
            seen_detached["pin_codex"] = os.environ.get("ORKEST_PINNED_CODEX_ACCOUNT")
            return 0

        stale_env = {
            "ORKEST_CLAUDE_ACCOUNT_HOME": "/stale-claude",
            "ORKEST_CODEX_ACCOUNT_HOME": "/stale-codex",
            "ORKEST_AGY_ACCOUNT_HOME": "/stale-agy",
        }
        with (
            mock.patch.dict(os.environ, stale_env),
            mock.patch.object(RUNNER._JOB_STEERING_MOD, "launch_detached", side_effect=capture_detached),
        ):
            self.assertEqual(RUNNER.launch_detached(argparse.Namespace(engine="codex", explicit_account=True)), 0)
            self.assertIsNone(seen_detached["claude"])
            self.assertIsNone(seen_detached["codex"])
            self.assertIsNone(seen_detached["agy"])
            self.assertEqual(seen_detached["pin_codex"], "1")
            self.assertEqual(os.environ.get("ORKEST_CODEX_ACCOUNT_HOME"), "/stale-codex")
            self.assertEqual(os.environ.get("ORKEST_AGY_ACCOUNT_HOME"), "/stale-agy")

        # Strict mode rejects `"accounts": null` in both repo_policy and model_routing.
        null_cfg = self.external_path / "null-accounts.json"
        null_cfg.write_text(json.dumps({"accounts": None}), encoding="utf-8")
        self.assertEqual(repo_policy.load_configured_accounts(monitor_config_path=null_cfg, strict=False), [])
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.load_configured_accounts(monitor_config_path=null_cfg, strict=True)
        with self.assertRaises(repo_policy.PolicyConfigError):
            repo_policy.load_configured_accounts(config={"accounts": None}, strict=True)
        with mock.patch.dict(os.environ, {"MONITOR_CONFIG": str(null_cfg)}):
            self.assertEqual(RUNNER._MODEL_ROUTING_MOD.load_monitor_accounts(strict=False), [])
            with self.assertRaises(ValueError):
                RUNNER._MODEL_ROUTING_MOD.load_monitor_accounts(strict=True)

    def test_native_agy_policy_prefers_antigravity_app_data_dir_over_gemini_cli_home(self) -> None:
        gemini_home = self.external_path / ".gemini"
        work_app = gemini_home / "antigravity-work"
        work_app.mkdir(parents=True, exist_ok=True)
        monitor_cfg = self.external_path / "monitor-agy-native.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {"id": "agy-default", "provider": "antigravity"},
                        {
                            "id": "agy-work",
                            "provider": "antigravity",
                            "tags": ["work"],
                            "env": {
                                "GEMINI_CLI_HOME": str(gemini_home),
                                "ANTIGRAVITY_APP_DATA_DIR": str(work_app),
                            },
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        policy_dir = self.repository.path / ".orkest"
        policy_dir.mkdir(exist_ok=True)
        (policy_dir / "policy.json").write_text(json.dumps({"deny": ["tag:work"]}), encoding="utf-8")
        try:
            host_clear = {key: "" for keys in RUNNER.HOST_MARKERS.values() for key in keys}
            with (
                mock.patch.object(Path, "home", return_value=self.external_path),
                mock.patch.dict(
                    os.environ,
                    {
                        **host_clear,
                        "HOME": str(self.external_path),
                        "MONITOR_CONFIG": str(monitor_cfg),
                        "ANTIGRAVITY_CONVERSATION_ID": "agy-conv-1",
                        "GEMINI_CLI_HOME": str(gemini_home),
                        "ANTIGRAVITY_APP_DATA_DIR": str(work_app),
                        "ORKEST_AGY_ACCOUNT_HOME": "",
                    },
                ),
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "run_agent.py",
                        "--cwd",
                        str(self.repository.path),
                        "--brief",
                        "Check",
                        "--engine",
                        "agy",
                        "--model",
                        "gemini-3.8-flash-medium",
                    ],
                ),
            ):
                with self.assertRaises(RUNNER.RunnerError) as raised:
                    RUNNER.main()
                self.assertEqual(raised.exception.exit_code, 2)
                self.assertIn("work", str(raised.exception))
        finally:
            RUNNER.shutil.rmtree(policy_dir, ignore_errors=True)

    def test_child_agy_marker_forces_executor_and_native_policy_ignores_child_marker(self) -> None:
        gemini_home = self.external_path / ".gemini"
        work_app = gemini_home / "antigravity-work"
        personal_app = gemini_home / "antigravity-personal"
        work_app.mkdir(parents=True, exist_ok=True)
        personal_app.mkdir(parents=True, exist_ok=True)
        monitor_cfg = self.external_path / "monitor-agy-child-marker.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {
                            "id": "agy-work",
                            "provider": "antigravity",
                            "tags": ["work"],
                            "env": {"GEMINI_CLI_HOME": str(gemini_home), "ANTIGRAVITY_APP_DATA_DIR": str(work_app)},
                        },
                        {
                            "id": "agy-personal",
                            "provider": "antigravity",
                            "tags": ["personal"],
                            "env": {
                                "GEMINI_CLI_HOME": str(gemini_home),
                                "ANTIGRAVITY_APP_DATA_DIR": str(personal_app),
                            },
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        policy_dir = self.repository.path / ".orkest"
        policy_dir.mkdir(exist_ok=True)
        (policy_dir / "policy.json").write_text(json.dumps({"deny": ["tag:work"]}), encoding="utf-8")
        try:
            host_clear = {key: "" for keys in RUNNER.HOST_MARKERS.values() for key in keys}
            env = {
                **host_clear,
                "HOME": str(self.external_path),
                "MONITOR_CONFIG": str(monitor_cfg),
                "ANTIGRAVITY_CONVERSATION_ID": "agy-host-1",
                "GEMINI_CLI_HOME": str(gemini_home),
                "ANTIGRAVITY_APP_DATA_DIR": str(work_app),
                "ORKEST_AGY_ACCOUNT_HOME": str(personal_app),
            }
            with mock.patch.object(Path, "home", return_value=self.external_path), mock.patch.dict(os.environ, env):
                # 1. Explicit --transport native refuses child marker profile switch.
                with self.assertRaises(RUNNER.RunnerError) as raised:
                    self.run_main(
                        engine="agy",
                        model="gemini-3.8-flash-medium",
                        no_change=True,
                        expect_changes=False,
                        allow_path=None,
                        extra_args=["--transport", "native"],
                    )
                self.assertEqual(raised.exception.exit_code, 4)

                # 2. --transport auto routes to executor (not native_handoff) and applies ORKEST_AGY_ACCOUNT_HOME.
                seen_exec_envs: list[dict[str, str]] = []
                orig_exec_env = RUNNER.executor_environment

                def spy_exec_env(*args, **kwargs):
                    out = orig_exec_env(*args, **kwargs)
                    seen_exec_envs.append(out)
                    return out

                with mock.patch.object(RUNNER, "executor_environment", side_effect=spy_exec_env):
                    code, result, _out, _summary, _capture = self.run_main(
                        engine="agy",
                        model="gemini-3.8-flash-medium",
                        no_change=True,
                        expect_changes=False,
                        allow_path=None,
                    )
                self.assertEqual((code, result["status"]), (0, "completed"))
                self.assertEqual(seen_exec_envs[-1].get("ANTIGRAVITY_APP_DATA_DIR"), str(personal_app.resolve()))

                # 3. Any remaining native check evaluates against host ANTIGRAVITY_APP_DATA_DIR, never child marker.
                args_native = RUNNER.parse_args(
                    [
                        "--cwd",
                        str(self.repository.path),
                        "--brief",
                        "Inspect.",
                        "--engine",
                        "agy",
                        "--model",
                        "gemini-3.8-flash-medium",
                        "--transport",
                        "native",
                    ]
                )
                with (
                    mock.patch.object(
                        RUNNER._MODEL_ROUTING_MOD, "_child_marker_switches_host_profile", return_value=False
                    ),
                    self.assertRaises(RUNNER.RunnerError) as native_err,
                ):
                    RUNNER.native_handoff(args_native, "agy")
                self.assertEqual(native_err.exception.exit_code, 2)
                self.assertIn("work", str(native_err.exception))
        finally:
            RUNNER.shutil.rmtree(policy_dir, ignore_errors=True)

    def test_implicit_antigravity_app_data_dir_survives_executor_env_and_allows_auto_account(self) -> None:
        gemini_home = self.external_path / ".gemini"
        work_app = gemini_home / "antigravity-work"
        personal_app = gemini_home / "antigravity-personal"
        work_app.mkdir(parents=True, exist_ok=True)
        personal_app.mkdir(parents=True, exist_ok=True)
        monitor_cfg = self.external_path / "monitor-agy-implicit.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {
                            "id": "agy-work",
                            "provider": "antigravity",
                            "tags": ["work"],
                            "env": {"GEMINI_CLI_HOME": str(gemini_home), "ANTIGRAVITY_APP_DATA_DIR": str(work_app)},
                        },
                        {
                            "id": "agy-personal",
                            "provider": "antigravity",
                            "tags": ["personal"],
                            "env": {
                                "GEMINI_CLI_HOME": str(gemini_home),
                                "ANTIGRAVITY_APP_DATA_DIR": str(personal_app),
                            },
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        fake_view = {
            "schema": "monitor.snapshot.v1",
            "accounts": [
                {"id": "agy-work", "provider": "antigravity"},
                {"id": "agy-personal", "provider": "antigravity"},
            ],
            "lanes": [
                {
                    "accountId": "agy-personal",
                    "poolId": "all",
                    "label": "Agy personal",
                    "status": "available",
                    "availableNowPct": 85,
                    "surplusPts": 20,
                    "stale": False,
                }
            ],
        }
        fake_monitor = self.external_path / "fake-monitor-agy"
        fake_monitor.write_text(f"#!/bin/sh\ncat <<'EOF'\n{json.dumps(fake_view)}\nEOF\n", encoding="utf-8")
        fake_monitor.chmod(0o755)
        host_clear = {key: "" for keys in RUNNER.HOST_MARKERS.values() for key in keys}

        # 1. Implicit ANTIGRAVITY_APP_DATA_DIR survives HOST_SESSION_ENV into executor_environment without --account.
        with (
            mock.patch.object(Path, "home", return_value=self.external_path),
            mock.patch.dict(
                os.environ,
                {
                    **host_clear,
                    "HOME": str(self.external_path),
                    "MONITOR_CONFIG": str(monitor_cfg),
                    "GEMINI_CLI_HOME": str(gemini_home),
                    "ANTIGRAVITY_APP_DATA_DIR": str(personal_app),
                    "ORKEST_AGY_ACCOUNT_HOME": "",
                },
            ),
        ):
            direct_env = RUNNER.executor_environment("agy", self.repository.path)
            self.assertEqual(direct_env.get("ANTIGRAVITY_APP_DATA_DIR"), str(personal_app))
            self.assertEqual(direct_env.get("GEMINI_CLI_HOME"), str(gemini_home))

            seen_envs: list[dict[str, str]] = []
            orig_exec_env = RUNNER.executor_environment

            def spy_exec_env(*args, **kwargs):
                out = orig_exec_env(*args, **kwargs)
                seen_envs.append(out)
                return out

            with mock.patch.object(RUNNER, "executor_environment", side_effect=spy_exec_env):
                code, result, _out, _summary, _capture = self.run_main(
                    engine="agy",
                    model="gemini-3.8-flash-medium",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                )
            self.assertEqual((code, result["status"]), (0, "completed"))
            self.assertEqual(seen_envs[-1].get("ANTIGRAVITY_APP_DATA_DIR"), str(personal_app.resolve()))

        # 2. When implicit ANTIGRAVITY_APP_DATA_DIR is denied, ORCHESTRATE_AUTO_ACCOUNT=1 still switches to agy-personal.
        policy_dir = self.repository.path / ".orkest"
        policy_dir.mkdir(exist_ok=True)
        (policy_dir / "policy.json").write_text(json.dumps({"deny": ["tag:work"]}), encoding="utf-8")
        try:
            with (
                mock.patch.object(Path, "home", return_value=self.external_path),
                mock.patch.dict(
                    os.environ,
                    {
                        **host_clear,
                        "HOME": str(self.external_path),
                        "MONITOR_CONFIG": str(monitor_cfg),
                        "MONITOR_BIN": str(fake_monitor),
                        "ORCHESTRATE_AUTO_ACCOUNT": "1",
                        "GEMINI_CLI_HOME": str(gemini_home),
                        "ANTIGRAVITY_APP_DATA_DIR": str(work_app),
                        "ORKEST_AGY_ACCOUNT_HOME": "",
                    },
                ),
            ):
                seen_auto_envs: list[dict[str, str]] = []
                orig_exec_env = RUNNER.executor_environment

                def spy_auto_env(*args, **kwargs):
                    out = orig_exec_env(*args, **kwargs)
                    seen_auto_envs.append(out)
                    return out

                with mock.patch.object(RUNNER, "executor_environment", side_effect=spy_auto_env):
                    code_auto, result_auto, _out, _summary, _capture = self.run_main(
                        engine="agy",
                        model="gemini-3.8-flash-medium",
                        no_change=True,
                        expect_changes=False,
                        allow_path=None,
                    )
                self.assertEqual((code_auto, result_auto["status"]), (0, "completed"))
                self.assertEqual(seen_auto_envs[-1].get("ANTIGRAVITY_APP_DATA_DIR"), str(personal_app.resolve()))
        finally:
            RUNNER.shutil.rmtree(policy_dir, ignore_errors=True)

    def test_detached_claude_handoff_cannot_pass_policy_as_base_and_execute_as_red(self) -> None:
        base_home = self.external_path / "claude-base-home"
        red_home = self.external_path / "claude-red-home"
        (base_home / ".claude").mkdir(parents=True, exist_ok=True)
        (red_home / ".claude").mkdir(parents=True, exist_ok=True)
        monitor_cfg = self.external_path / "monitor-claude-handoff-policy.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {"id": "claude-base", "provider": "claude", "tags": ["personal"]},
                        {
                            "id": "claude-red",
                            "provider": "claude",
                            "tags": ["work"],
                            "configDir": "~/.claude",
                            "env": {"HOME": str(red_home)},
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        policy_dir = self.repository.path / ".orkest"
        policy_dir.mkdir(exist_ok=True)
        (policy_dir / "policy.json").write_text(json.dumps({"deny": ["tag:work"]}), encoding="utf-8")
        try:
            repo_policy = RUNNER.bundled_module("repo_policy")
            handoff_env = {
                "HOME": str(base_home),
                "MONITOR_CONFIG": str(monitor_cfg),
                "CLAUDE_CONFIG_DIR": str(base_home / ".claude"),
                "ORKEST_PINNED_CLAUDE_ACCOUNT": "1",
                "ORKEST_CLAUDE_ACCOUNT_HOME": str(red_home),
                "ORCHESTRATE_AUTO_ACCOUNT": "1",
            }
            with mock.patch.object(Path, "home", return_value=base_home):
                ok, reason, _ = repo_policy.check_execution_allowed(
                    self.repository.path,
                    "claude",
                    home=base_home,
                    monitor_config_path=monitor_cfg,
                    env=handoff_env,
                    strict=True,
                )
                self.assertFalse(ok)
                self.assertIn("tag:work", reason or "")

                with mock.patch.dict(os.environ, handoff_env):
                    with self.assertRaises(RUNNER.RunnerError) as raised:
                        self.run_main(
                            engine="claude",
                            model="opus",
                            no_change=True,
                            expect_changes=False,
                            allow_path=None,
                        )
                    self.assertEqual(raised.exception.exit_code, 2)
                    self.assertIn("tag:work", str(raised.exception))
        finally:
            RUNNER.shutil.rmtree(policy_dir, ignore_errors=True)

    def test_agy_shared_marker_verbatim_gemini_cli_home_and_engine_scoped_explicit_pin(self) -> None:
        host_dir = self.external_path / "host"
        shared_dir = self.external_path / "shared"
        team_gemini = self.external_path / "profiles" / "antigravity-team"
        green_app = self.external_path / "apps" / "green"
        work_codex = self.external_path / ".codex-work"
        personal_codex = self.external_path / ".codex-personal"
        for directory in (host_dir, shared_dir, team_gemini, green_app, work_codex, personal_codex):
            directory.mkdir(parents=True, exist_ok=True)

        # 1. Host ANTIGRAVITY_APP_DATA_DIR=/shared + GEMINI_CLI_HOME=/host vs ORKEST_AGY_ACCOUNT_HOME=/shared.
        host_clear = {key: "" for keys in RUNNER.HOST_MARKERS.values() for key in keys}
        shared_env = {
            **host_clear,
            "HOME": str(self.external_path),
            "ANTIGRAVITY_CONVERSATION_ID": "agy-host-1",
            "GEMINI_CLI_HOME": str(host_dir),
            "ANTIGRAVITY_APP_DATA_DIR": str(shared_dir),
            "ORKEST_AGY_ACCOUNT_HOME": str(shared_dir),
        }
        with mock.patch.dict(os.environ, shared_env):
            with self.assertRaises(RUNNER.RunnerError) as raised:
                self.run_main(
                    engine="agy",
                    model="gemini-3.8-flash-medium",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                    extra_args=["--transport", "native"],
                )
            self.assertEqual(raised.exception.exit_code, 4)

            seen_exec_envs: list[dict[str, str]] = []
            orig_exec_env = RUNNER.executor_environment

            def spy_exec_env(*args, **kwargs):
                out = orig_exec_env(*args, **kwargs)
                seen_exec_envs.append(out)
                return out

            with mock.patch.object(RUNNER, "executor_environment", side_effect=spy_exec_env):
                code, result, _out, _summary, _capture = self.run_main(
                    engine="agy",
                    model="gemini-3.8-flash-medium",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                )
            self.assertEqual((code, result["status"]), (0, "completed"))
            self.assertEqual(seen_exec_envs[-1].get("GEMINI_CLI_HOME"), str(shared_dir))
            self.assertEqual(
                seen_exec_envs[-1].get("ANTIGRAVITY_APP_DATA_DIR"),
                str(shared_dir / "antigravity-cli"),
            )

        # 2. Verbatim GEMINI_CLI_HOME=/profiles/antigravity-team + ANTIGRAVITY_APP_DATA_DIR=/apps/green.
        team_env = RUNNER.executor_environment(
            "agy",
            self.repository.path,
            agy_home=team_gemini,
            agy_app_data_dir=green_app,
            pinned_account=True,
        )
        self.assertEqual(team_env.get("GEMINI_CLI_HOME"), str(team_gemini))
        self.assertEqual(team_env.get("ANTIGRAVITY_APP_DATA_DIR"), str(green_app))

        # 3. Implicit Codex ORCHESTRATE_AUTO_ACCOUNT=1 fallback succeeds when ORKEST_CLAUDE_ACCOUNT_HOME is set.
        monitor_cfg = self.external_path / "monitor-codex-pin-scope.json"
        monitor_cfg.write_text(
            json.dumps(
                {
                    "accounts": [
                        {"id": "codex-work", "provider": "codex", "tags": ["work"], "codexHome": str(work_codex)},
                        {
                            "id": "codex-personal",
                            "provider": "codex",
                            "tags": ["personal"],
                            "codexHome": str(personal_codex),
                        },
                    ]
                }
            ),
            encoding="utf-8",
        )
        fake_view = {
            "schema": "monitor.snapshot.v1",
            "accounts": [
                {"id": "codex-work", "provider": "codex"},
                {"id": "codex-personal", "provider": "codex"},
            ],
            "lanes": [
                {
                    "accountId": "codex-personal",
                    "poolId": "all",
                    "label": "Codex personal",
                    "status": "available",
                    "availableNowPct": 85,
                    "surplusPts": 20,
                    "stale": False,
                }
            ],
        }
        fake_monitor = self.external_path / "fake-monitor-codex-scope"
        fake_monitor.write_text(f"#!/bin/sh\ncat <<'EOF'\n{json.dumps(fake_view)}\nEOF\n", encoding="utf-8")
        fake_monitor.chmod(0o755)
        policy_dir = self.repository.path / ".orkest"
        policy_dir.mkdir(exist_ok=True)
        (policy_dir / "policy.json").write_text(json.dumps({"deny": ["tag:work"]}), encoding="utf-8")
        try:
            with mock.patch.dict(
                os.environ,
                {
                    **host_clear,
                    "HOME": str(self.external_path),
                    "MONITOR_CONFIG": str(monitor_cfg),
                    "MONITOR_BIN": str(fake_monitor),
                    "ORCHESTRATE_AUTO_ACCOUNT": "1",
                    "CODEX_HOME": str(work_codex),
                    "ORKEST_PINNED_CLAUDE_ACCOUNT": "1",
                    "ORKEST_CLAUDE_ACCOUNT_HOME": str(self.external_path / "unrelated-claude"),
                },
            ):
                code_codex, result_codex, _out, _summary, capture_codex = self.run_main(
                    engine="codex",
                    model="gpt-5.6-luna",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                )
            self.assertEqual((code_codex, result_codex["status"]), (0, "completed"))
            self.assertEqual(capture_codex.get("codex_home"), str(personal_codex.resolve()))
        finally:
            RUNNER.shutil.rmtree(policy_dir, ignore_errors=True)

        # 4. Single typed GEMINI_CLI_HOME=/profiles/antigravity-team preserves verbatim GEMINI_CLI_HOME in executor.
        cfg_single_team = self.external_path / "monitor-single-team-agy.json"
        cfg_single_team.write_text(
            json.dumps(
                {
                    "accounts": [
                        {
                            "id": "agy-team-single",
                            "provider": "antigravity",
                            "env": {"GEMINI_CLI_HOME": str(team_gemini)},
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        with mock.patch.dict(
            os.environ,
            {
                **host_clear,
                "HOME": str(self.external_path),
                "MONITOR_CONFIG": str(cfg_single_team),
                "GEMINI_CLI_HOME": str(team_gemini),
                "ANTIGRAVITY_APP_DATA_DIR": "",
                "ORKEST_AGY_ACCOUNT_HOME": "",
            },
        ):
            seen_team_envs: list[dict[str, str]] = []
            orig_exec_env = RUNNER.executor_environment

            def spy_team_env(*args, **kwargs):
                out = orig_exec_env(*args, **kwargs)
                seen_team_envs.append(out)
                return out

            with mock.patch.object(RUNNER, "executor_environment", side_effect=spy_team_env):
                code_team_single, res_team_single, _out, _summary, _capture = self.run_main(
                    engine="agy",
                    model="gemini-3.8-flash-medium",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                )
            self.assertEqual((code_team_single, res_team_single["status"]), (0, "completed"))
            self.assertEqual(seen_team_envs[-1].get("GEMINI_CLI_HOME"), str(team_gemini.resolve()))
            self.assertEqual(
                seen_team_envs[-1].get("ANTIGRAVITY_APP_DATA_DIR"),
                str(team_gemini.resolve() / "antigravity-cli"),
            )

        # 5. Single team account + live GEMINI_CLI_HOME + ANTIGRAVITY_APP_DATA_DIR=/alternate/live preserves live pair.
        alt_live_app = self.external_path / "alternate" / "live"
        alt_live_app.mkdir(parents=True, exist_ok=True)
        with mock.patch.dict(
            os.environ,
            {
                **host_clear,
                "HOME": str(self.external_path),
                "MONITOR_CONFIG": str(cfg_single_team),
                "GEMINI_CLI_HOME": str(team_gemini),
                "ANTIGRAVITY_APP_DATA_DIR": str(alt_live_app),
            },
        ):
            seen_alt_live_envs: list[dict[str, str]] = []
            orig_exec_env = RUNNER.executor_environment

            def spy_alt_live_env(*args, **kwargs):
                out = orig_exec_env(*args, **kwargs)
                seen_alt_live_envs.append(out)
                return out

            with mock.patch.object(RUNNER, "executor_environment", side_effect=spy_alt_live_env):
                code_alt_live, res_alt_live, _out, _summary, _capture = self.run_main(
                    engine="agy",
                    model="gemini-3.8-flash-medium",
                    no_change=True,
                    expect_changes=False,
                    allow_path=None,
                )
            self.assertEqual((code_alt_live, res_alt_live["status"]), (0, "completed"))
            self.assertEqual(seen_alt_live_envs[-1].get("GEMINI_CLI_HOME"), str(team_gemini))
            self.assertEqual(seen_alt_live_envs[-1].get("ANTIGRAVITY_APP_DATA_DIR"), str(alt_live_app))

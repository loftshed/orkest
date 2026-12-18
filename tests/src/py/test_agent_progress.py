"""Session reports fill the footer without inventing ownership, freshness or completion."""

from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

TESTS_DIR = Path(__file__).resolve().parent
SCRIPTS = Path(__file__).resolve().parents[3] / "src/py"
sys.path.insert(0, str(TESTS_DIR))
sys.path.insert(0, str(SCRIPTS))
import _ork_fast_test_helpers as fast  # noqa: E402
import agent_progress as progress  # noqa: E402
import mailbox_work as work  # noqa: E402
import peer_mailbox as mailbox  # noqa: E402


class ProgressTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.base = self.home / "mailbox-v1"
        self.cwd = self.home / "project"
        subprocess.run(["git", "init", "-q", str(self.cwd)], check=True)
        self.peer = mailbox.register(
            self.base, session="progress-session", harness="codex", cwd=str(self.cwd), pid=os.getpid()
        )
        self.environment = {**os.environ, "AGENT_EXECUTOR_HOME": str(self.home)}

    def command(self, *arguments):
        return subprocess.run(
            [
                "node",
                str(SCRIPTS.parents[1] / "src/bin/ork.mjs"),
                "progress",
                "--session",
                self.peer["session"],
                *arguments,
            ],
            env=self.environment,
            text=True,
            capture_output=True,
            check=False,
        )

    def fields(self):
        return fast.statusline_identity(self.peer["session"], "codex", base=self.base)

    def report(self, stage="working", task="Fix parser"):
        return progress.report(self.base, self.peer, goal="Ship export", task=task, stage=stage)

    def caller(self, **identity):
        names = (
            "AGENT_MAILBOX_SESSION",
            "CLAUDECODE",
            "CLAUDE_CODE_ENTRYPOINT",
            *progress.HARNESS_SESSION_VARIABLES.values(),
        )
        self.environment = {**{k: v for k, v in self.environment.items() if k not in names}, **identity}

    def register(self, session, harness):
        return mailbox.register(self.base, session=session, harness=harness, cwd=str(self.cwd), pid=os.getpid())

    def test_another_live_agent_of_the_same_harness_is_refused(self):
        self.register("other-session", "codex")
        self.caller(CODEX_THREAD_ID="other-session")
        self.assertEqual(self.command("--goal", "G", "--task", "T", "--stage", "working").returncode, 2)
        refused = self.command("--stage", "review")
        self.assertEqual(refused.returncode, 2)
        self.assertIn("'progress-session' belongs to another live agent", refused.stderr)
        self.assertIsNone(progress.read(self.base, self.peer))

    def test_real_agents_are_never_refused(self):
        native = "019a5da8-aaaa-5678-9abc-123456789012"
        mailbox.attest_native_sessions(self.base, "progress-session", native)
        self.register("claude-parent", "claude")
        self.register("other-session", "codex")
        cases = {
            "own session": {"CODEX_THREAD_ID": "progress-session"},
            "attested native ID": {"CODEX_THREAD_ID": native},
            "no identity at all": {},
            "unregistered caller": {"CODEX_THREAD_ID": "never-registered"},
            # A harness started from inside another inherits that one's variables.
            "inherited other harness": {"CLAUDECODE": "1", "CLAUDE_CODE_SESSION_ID": "claude-parent"},
            "own ID beside an inherited one": {
                "CODEX_THREAD_ID": "other-session",
                "AGENT_MAILBOX_SESSION": "progress-session",
            },
        }
        for name, identity in cases.items():
            with self.subTest(name):
                self.caller(**identity)
                result = self.command("--goal", "G", "--task", name, "--stage", "working")
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_resumed_parent_can_report_for_its_subagent_under_a_new_native_id(self):
        resumed = "resumed-claude-native-2"
        self.register("root-session", "claude")
        mailbox.attest_native_sessions(self.base, "root-session", resumed)
        self.register("subagent-b2", "claude")
        mailbox.annotate(self.base, "subagent-b2", parentSession="root-session")
        self.peer = mailbox.load(mailbox.peer_path(self.base, "subagent-b2"))
        self.caller(CLAUDECODE="1", CLAUDE_CODE_SESSION_ID=resumed)
        result = self.command("--goal", "G", "--task", "T", "--stage", "working")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_cleared_parent_can_report_for_its_predecessors_subagent(self):
        self.register("new-parent", "claude")
        mailbox.annotate(self.base, "new-parent", nativeSessions=["old-parent"], clearedFrom="old-parent")
        self.register("subagent-c3", "claude")
        mailbox.annotate(self.base, "subagent-c3", parentSession="old-parent")
        self.peer = mailbox.load(mailbox.peer_path(self.base, "subagent-c3"))
        self.caller(CLAUDECODE="1", CLAUDE_CODE_SESSION_ID="new-parent")
        result = self.command("--goal", "G", "--task", "T", "--stage", "working")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_parent_can_report_for_its_subagent_and_a_dead_session_stays_reachable(self):
        self.register("parent-session", "claude")
        for session, pid, parent in (("subagent-a1", os.getpid(), "parent-session"), ("gone-session", 99999999, None)):
            with self.subTest(session):
                mailbox.register(self.base, session=session, harness="claude", cwd=str(self.cwd), pid=os.getpid())
                mailbox.annotate(self.base, session, pid=pid, **({"parentSession": parent} if parent else {}))
                self.peer = mailbox.load(mailbox.peer_path(self.base, session))
                self.caller(CLAUDECODE="1", CLAUDE_CODE_SESSION_ID="parent-session")
                result = self.command("--goal", "G", "--task", "T", "--stage", "working")
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_an_antigravity_report_records_the_wake_route_of_its_own_shell(self):
        self.peer = self.register("agy-conversation", "gemini")
        control = self.base / "wakes" / mailbox.session_key("agy-conversation") / "agy-control.json"
        shell = {"ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:43210", "ANTIGRAVITY_CSRF_TOKEN": "token-1"}

        self.caller(**shell)
        self.assertEqual(
            self.command("--goal", "Ship export", "--task", "Fix parser", "--stage", "working").returncode, 0
        )
        self.assertFalse(control.exists(), "a shell that names no conversation proves nothing")

        self.caller(
            ANTIGRAVITY_CONVERSATION_ID="agy-conversation", **{**shell, "ANTIGRAVITY_LS_ADDRESS": "10.0.0.7:43210"}
        )
        self.assertEqual(self.command("--stage", "testing").returncode, 0)
        self.assertFalse(control.exists(), "the token never leaves this machine")

        self.caller(ANTIGRAVITY_CONVERSATION_ID="agy-conversation", **shell)
        self.assertEqual(self.command("--stage", "review").returncode, 0)
        recorded = json.loads(control.read_text(encoding="utf-8"))
        self.assertEqual((recorded["lsAddress"], recorded["csrfToken"]), ("127.0.0.1:43210", "token-1"))
        self.assertEqual(control.stat().st_mode & 0o777, 0o600)

    def test_one_command_fills_work_fields_and_partial_updates_preserve_the_context(self):
        before = self.fields()
        self.assertEqual((before["goal"], before["task"], before["stage"]), ("not set", "not set", "not set"))
        result = self.command("--goal", "Ship export", "--task", "Fix parser", "--stage", "working")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.command("--stage", "testing").returncode, 0)
        item = self.fields()
        self.assertEqual(
            (item["goal"], item["task"], item["stage"], item["statusHealth"]),
            ("Ship export", "Fix parser", "testing", "fresh"),
        )
        confirmation = self.command()
        self.assertEqual(json.loads(confirmation.stdout)["task"], "Fix parser")
        self.assertFalse((self.base / "work/board.json").exists())

    def test_old_reports_are_visible_as_stale_and_confirmation_restores_freshness(self):
        old = mailbox.now() - dt.timedelta(minutes=31)
        with patch.object(mailbox, "now", return_value=old):
            self.report("testing")
        item = self.fields()
        self.assertEqual((item["stage"], item["statusHealth"]), ("testing (stale)", "stale"))
        self.assertEqual(self.command().returncode, 0)
        self.assertEqual(self.fields()["stage"], "testing")
        with patch.object(mailbox, "now", return_value=old):
            self.report("complete")
        self.assertEqual(self.fields()["stage"], "complete")

    def test_changing_tasks_requires_a_new_stage_and_invalid_updates_preserve_the_report(self):
        self.report("complete")
        self.assertEqual(self.command("--task", "Repair renderer").returncode, 2)
        self.assertEqual((self.fields()["task"], self.fields()["stage"]), ("Fix parser", "complete"))
        self.assertEqual(self.command("--goal", "").returncode, 2)
        self.assertEqual(self.command("--task", "Repair renderer", "--stage", "planning").returncode, 0)
        self.assertEqual((self.fields()["task"], self.fields()["stage"]), ("Repair renderer", "planning"))

    def test_context_cannot_follow_a_session_into_another_checkout_or_account(self):
        self.report()
        self.assertEqual(self.fields()["goal"], "Ship export")
        mailbox.register(
            self.base, session=self.peer["session"], harness="codex", cwd=str(self.home / "elsewhere"), pid=os.getpid()
        )
        self.assertEqual(self.fields()["goal"], "not set")
        self.assertEqual(self.command("--stage", "testing").returncode, 2)
        mailbox.register(
            self.base,
            session=self.peer["session"],
            harness="codex",
            cwd=str(self.cwd),
            pid=os.getpid(),
            account=str(self.home / "other-account"),
        )
        self.assertEqual(self.fields()["task"], "not set")

    def test_workboard_blockers_and_review_override_reported_phase(self):
        item = work.mutate(
            self.base,
            self.peer,
            action="create",
            key="parser",
            title="Fix parser",
            scope="Parser",
            acceptance="Export works",
        )["item"]
        item = work.mutate(self.base, self.peer, action="claim", item=item["id"], revision=item["revision"])["item"]
        self.report("testing")
        self.assertEqual(self.fields()["stage"], "testing")
        item = work.mutate(
            self.base,
            self.peer,
            action="checkpoint",
            item=item["id"],
            revision=item["revision"],
            blocker="Needs fixture",
        )["item"]
        self.report("complete")
        self.assertEqual(self.fields()["stage"], "blocked")
        item = work.mutate(
            self.base, self.peer, action="checkpoint", item=item["id"], revision=item["revision"], blocker=""
        )["item"]
        work.mutate(
            self.base,
            self.peer,
            action="submit",
            item=item["id"],
            revision=item["revision"],
            evidence="Parser patch",
            verification="Focused regression passes",
        )
        self.assertEqual(self.fields()["stage"], "review")

    def test_a_different_assignment_does_not_inherit_the_previous_goal(self):
        self.report()
        item = work.mutate(
            self.base,
            self.peer,
            action="create",
            key="other",
            title="Repair renderer",
            scope="Renderer",
            acceptance="Readable output",
        )["item"]
        work.mutate(self.base, self.peer, action="claim", item=item["id"], revision=item["revision"])
        current = self.fields()
        self.assertEqual(
            (current["goal"], current["task"], current["stage"]), ("not set", "Repair renderer", "claimed")
        )
        self.assertIn("out of date", progress.reminder(self.base, self.peer))

    def test_released_or_accepted_work_cannot_return_as_a_standalone_report(self):
        for finish in ("release", "accept"):
            with self.subTest(finish=finish):
                item = work.mutate(
                    self.base,
                    self.peer,
                    action="create",
                    key=finish,
                    title="Fix parser",
                    scope="Parser",
                    acceptance="Export works",
                )["item"]
                item = work.mutate(self.base, self.peer, action="claim", item=item["id"], revision=item["revision"])[
                    "item"
                ]
                self.report("testing")
                self.assertEqual(self.fields()["stage"], "testing")
                if finish == "accept":
                    item = work.mutate(
                        self.base,
                        self.peer,
                        action="submit",
                        item=item["id"],
                        revision=item["revision"],
                        evidence="Parser patch",
                        verification="Regression passes",
                    )["item"]
                work.mutate(
                    self.base, self.peer, action=finish, item=item["id"], revision=item["revision"], note="Reviewed"
                )
                current = self.fields()
                self.assertEqual(
                    (current["goal"], current["task"], current["stage"]), ("not set", "not set", "not set")
                )
                self.assertEqual(self.command("--stage", "working").returncode, 2)
                self.assertIn("out of date", progress.reminder(self.base, self.peer))

    def test_a_new_item_with_the_same_title_requires_fresh_context(self):
        for key in ("first", "second"):
            item = work.mutate(
                self.base,
                self.peer,
                action="create",
                key=key,
                title="Fix parser",
                scope="Parser",
                acceptance="Export works",
            )["item"]
            item = work.mutate(self.base, self.peer, action="claim", item=item["id"], revision=item["revision"])["item"]
            if key == "first":
                self.report("testing")
                work.mutate(
                    self.base,
                    self.peer,
                    action="release",
                    item=item["id"],
                    revision=item["revision"],
                    note="Reassigned",
                )
        current = self.fields()
        self.assertEqual((current["goal"], current["task"], current["stage"]), ("not set", "Fix parser", "claimed"))
        self.assertIn("out of date", progress.reminder(self.base, self.peer))
        self.assertEqual(self.command("--stage", "working").returncode, 2)
        result = self.command("--goal", "Ship import", "--task", "Fix parser", "--stage", "planning")
        self.assertEqual(result.returncode, 0, result.stderr)
        current = self.fields()
        self.assertEqual(
            (current["goal"], current["task"], current["stage"]), ("Ship import", "Fix parser", "planning")
        )

    def test_turn_hooks_remind_each_harness_but_never_extend_a_turn_or_mark_it_complete(self):
        for harness in ("claude", "codex", "gemini"):
            with self.subTest(harness=harness):
                session = f"hook-{harness}"
                payload = {"session_id": session, "cwd": str(self.cwd)}
                started = fast.run_mailbox_hook(
                    payload, harness=harness, event="SessionStart", base=self.base, cwd=self.cwd
                )
                self.assertIn("--goal 'overall goal' --task 'current task' --stage working", str(started))
                peer = mailbox.load(mailbox.peer_path(self.base, session))
                progress.report(self.base, peer, goal="Ship export", task="Fix parser", stage="working")
                stopped = fast.run_mailbox_hook(payload, harness=harness, event="Stop", base=self.base, cwd=self.cwd)
                self.assertIn(stopped, (None, {}))
                self.assertEqual(progress.read(self.base, peer)["stage"], "working")
                old = mailbox.now() - dt.timedelta(minutes=31)
                with patch.object(mailbox, "now", return_value=old):
                    progress.report(self.base, peer, goal="Ship export", task="Fix parser", stage="working")
                peer = mailbox.annotate(self.base, session, progressReminderAt=mailbox.stamp(old))
                event = "PreInvocation" if harness == "gemini" else "UserPromptSubmit"
                reminded = fast.run_mailbox_hook(payload, harness=harness, event=event, base=self.base, cwd=self.cwd)
                self.assertIn("footer progress is stale", str(reminded))
                self.assertEqual(progress.reminder(self.base, mailbox.load(mailbox.peer_path(self.base, session))), "")

    def test_a_completed_report_is_quiet_until_new_work_starts(self):
        self.report("complete")
        peer = mailbox.load(mailbox.peer_path(self.base, self.peer["session"]))
        self.assertEqual(progress.reminder(self.base, peer), "")
        self.assertEqual(progress.reminder(self.base, peer), "")
        item = work.mutate(
            self.base,
            peer,
            action="create",
            key="follow-up",
            title="Ship export",
            scope="Exporter",
            acceptance="Rows match",
        )["item"]
        work.mutate(self.base, peer, action="claim", item=item["id"], revision=item["revision"])
        self.assertIn("out of date", progress.reminder(self.base, peer))

    def test_the_repeat_nudge_is_one_compact_line_after_the_start_tutorial(self):
        peer = mailbox.load(mailbox.peer_path(self.base, self.peer["session"]))
        tutorial = progress.reminder(self.base, peer, starting=True)
        self.assertIn("Later, --stage testing", tutorial)
        peer = mailbox.annotate(
            self.base,
            self.peer["session"],
            progressReminderAt=mailbox.stamp(mailbox.now() - dt.timedelta(minutes=6)),
        )
        compact = progress.reminder(self.base, peer)
        self.assertIn("Orkest footer progress is not recorded.", compact)
        self.assertIn("--goal 'overall goal' --task 'current task' --stage working", compact)
        self.assertNotIn("Later,", compact)
        self.assertNotIn("\n", compact)
        self.assertLess(len(compact), 300)

    def test_workforce_roles_normalize_aliases_persist_across_updates_and_clear(self):
        reported = progress.report(
            self.base,
            self.peer,
            goal="Ship swarm cards",
            task="Explore statusline",
            stage="planning",
            role="investigator",
        )
        self.assertEqual(reported["role"], "scout")
        self.assertEqual(progress.read(self.base, self.peer)["role"], "scout")

        updated = progress.report(self.base, self.peer, goal=None, task=None, stage="working")
        self.assertEqual(updated["role"], "scout")

        switched = progress.report(self.base, self.peer, goal=None, task=None, stage="working", role="implementer")
        self.assertEqual(switched["role"], "builder")

        cleared = progress.report(self.base, self.peer, goal=None, task=None, stage="testing", role="none")
        self.assertNotIn("role", cleared)
        self.assertIsNone(progress.read(self.base, self.peer).get("role"))


if __name__ == "__main__":
    unittest.main()

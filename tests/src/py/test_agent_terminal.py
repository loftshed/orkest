"""A wrapped terminal follows its visible native session without guessing from shared processes."""

from __future__ import annotations

import contextlib
import datetime as dt
import json
import os
import pty
import re
import secrets
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import termios
import time
import unittest
import uuid
from pathlib import Path
from unittest import mock

TESTS_DIR = Path(__file__).resolve().parent
SCRIPTS = Path(__file__).resolve().parents[3] / "src/py"
sys.path.insert(0, str(TESTS_DIR))
sys.path.insert(0, str(SCRIPTS))
import _ork_fast_test_helpers as fast  # noqa: E402
import agent_progress as progress  # noqa: E402
import agent_terminal  # noqa: E402
import orca_context  # noqa: E402
import orca_swarm_restore  # noqa: E402
import peer_mailbox as mailbox  # noqa: E402
import room_store  # noqa: E402

ORCA_KEYS = (
    "ORCA_PANE_KEY",
    "ORCA_AGENT_PANE",
    "ORCA_TAB_ID",
    "ORCA_WORKTREE_ID",
    "ORCA_TERMINAL_HANDLE",
    "ORCA_ENVIRONMENT",
    "ORCA_AGENT_LAUNCH_TOKEN",
    "ORCA_AGENT_LAUNCH",
    "ORCA_CLI_COMMAND",
    "ORCA_DEV_REPO_ROOT",
)


class OrcaTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="ork-orca-")
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        self.base = self.home / "mailbox-v1"
        environment = {key: value for key, value in os.environ.items() if key not in ORCA_KEYS}
        for key in ("ORKEST_TERMINAL_SERVER", "ORKEST_TERMINAL_HARNESS", "TMUX", "TMUX_PANE", "HERDR_ENV"):
            environment.pop(key, None)
        self.orca = {
            **environment,
            "AGENT_EXECUTOR_HOME": str(self.home),
            "ORCA_PANE_KEY": "pane-key-1",
            "ORCA_TAB_ID": "tab-1",
            "ORCA_WORKTREE_ID": "wt-1",
            "ORCA_TERMINAL_HANDLE": "term_coord",
            "ORCA_ENVIRONMENT": "",
        }
        self.enterContext(mock.patch.dict(os.environ, self.orca, clear=True))

    def peer(self, session, harness="claude"):
        mailbox.register(self.base, session=session, harness=harness, cwd=str(self.home), pid=os.getpid())

    def test_linux_screen_reader_is_never_the_orca_cli(self):
        found = {"orca": "/usr/bin/orca", "orca-ide": "/opt/orca/orca-ide", "orca-dev": "/opt/orca/orca-dev"}

        def which(name, path=None):
            return name if name.startswith("/") else found.get(name)

        self.assertEqual(orca_context.resolve_cli({}, platform="linux", which=which), "/opt/orca/orca-ide")
        self.assertIsNone(
            orca_context.resolve_cli({"ORCA_CLI_COMMAND": "/usr/bin/orca"}, platform="linux", which=which)
        )
        self.assertIsNone(orca_context.resolve_cli({"ORCA_CLI_COMMAND": "/bin/orca"}, platform="linux", which=which))
        self.assertEqual(
            orca_context.resolve_cli({"ORCA_DEV_REPO_ROOT": "/src"}, platform="linux", which=which),
            "/opt/orca/orca-dev",
        )
        self.assertEqual(orca_context.resolve_cli({}, platform="darwin", which=which), "/usr/bin/orca")
        found["orca"] = "/home/me/.local/bin/orca"
        self.assertEqual(orca_context.resolve_cli({}, platform="linux", which=which), "/home/me/.local/bin/orca")

    def test_pane_context_accepts_scrub_safe_aliases_and_registry_lookup(self):
        self.assertIsNone(orca_context.pane_context({}))
        context = orca_context.pane_context({"ORCA_AGENT_PANE": "pane-2", "ORCA_AGENT_LAUNCH": "token"})
        self.assertEqual(
            (context["paneKey"], context["terminalHandle"], context["launchToken"]), ("pane-2", "", "token")
        )
        orca_context.save(
            orca_context.terminals_path(self.home),
            {
                "schema": orca_context.TERMINALS_SCHEMA,
                "terminals": {"term_7": {"terminalId": "term_7", "paneKey": "pane-2", "workspaceId": "ws-host"}},
            },
        )
        self.assertEqual(orca_context.current_terminal({"ORCA_AGENT_PANE": "pane-2"}, self.home), "term_7")
        self.assertEqual(orca_context.terminal_handle("--bad"), "")

    def test_bind_records_the_orca_terminal_and_clears_stale_herdr_fields(self):
        self.peer("orca-session")
        mailbox.annotate(self.base, "orca-session", herdrPaneId="w1:p1", herdrEndpoint="/tmp/herdr.sock")
        self.assertEqual(agent_terminal.orca_terminal_context("claude")["paneKey"], "pane-key-1")
        self.assertTrue(agent_terminal.bind("orca-session", "claude", {"model": "claude-sonnet"}, base=self.base))
        stored = mailbox.load(mailbox.peer_path(self.base, "orca-session"))
        self.assertEqual(stored["orcaTerminalHandle"], "term_coord")
        self.assertEqual(stored["orcaPaneKey"], "pane-key-1")
        self.assertEqual(stored["orcaWorkspaceId"], "wt-1")
        self.assertIsNone(stored["herdrPaneId"])
        self.assertNotIn("terminalServer", {key for key, value in stored.items() if value})

        self.peer("shared-codex", "codex")
        mailbox.annotate(self.base, "shared-codex", sharedProcess=True)
        self.assertFalse(agent_terminal.bind("shared-codex", "codex", {}, base=self.base))
        with mock.patch.dict(os.environ, {"HERDR_ENV": "1"}):
            self.assertIsNone(agent_terminal.orca_terminal_context("claude"))

    def test_toggle_splits_beside_the_coordinator_and_closes_through_the_orca_cli(self):
        calls = []
        live = {"term_coord"}

        def run(command, **kwargs):
            calls.append(command)
            self.assertNotEqual(command[0], "/usr/bin/orca")
            verb = command[2]
            if verb == "list":
                result = {"terminals": [{"handle": handle} for handle in sorted(live)]}
            elif verb == "split":
                live.add("term_view")
                result = {"split": {"handle": "term_view", "tabId": "t1"}}
            elif verb == "close":
                live.discard(command[command.index("--terminal") + 1])
                result = {"close": {"handle": "term_view"}}
            else:
                result = {}
            return subprocess.CompletedProcess(command, 0, stdout=json.dumps({"result": result}), stderr="")

        with mock.patch.object(orca_context, "resolve_cli", return_value="/opt/orca/orca-ide"):
            opened = orca_swarm_restore.toggle("toggle", base=self.base, room="room-x", run=run)
            self.assertEqual(opened["status"], "opened", opened)
            split = next(command for command in calls if command[2] == "split")
            self.assertEqual(split[3:7], ["--terminal", "term_coord", "--direction", "vertical"])
            self.assertIn("horde --attach-room room-x --view", split[8])
            record = orca_context.load(orca_context.view_path("room-x", self.home))
            self.assertEqual((record["terminalId"], record["closed"]), ("term_view", False))
            self.assertEqual(
                orca_swarm_restore.toggle("open", base=self.base, room="room-x", run=run)["status"], "already_open"
            )
            closed = orca_swarm_restore.toggle("toggle", base=self.base, room="room-x", run=run)
            self.assertEqual(closed["status"], "closed", closed)
            self.assertNotIn("term_view", live)
            self.assertTrue(orca_context.load(orca_context.view_path("room-x", self.home))["closed"])

    def test_toggle_refuses_without_a_safe_orca_cli(self):
        with mock.patch.dict(os.environ, {"ORCA_CLI_COMMAND": "/usr/bin/orca"}):
            outcome = orca_swarm_restore.toggle("open", base=self.base, room="room-x", run=mock.Mock())
        self.assertEqual(outcome["status"], "unavailable")
        self.assertIn("screen reader", outcome["reason"])


class HerdrMetadataTests(unittest.TestCase):
    @property
    def agent_session(self):
        return self._agent_session

    @agent_session.setter
    def agent_session(self, value):
        self._agent_session = value
        self._session_file.write_text(value, encoding="utf-8")

    @property
    def metadata(self):
        if not self._metadata_file.is_file():
            return {}
        return json.loads(self._metadata_file.read_text(encoding="utf-8"))

    @property
    def reports(self):
        if not self._reports_file.is_file():
            return []
        return [json.loads(line) for line in self._reports_file.read_text(encoding="utf-8").splitlines() if line]

    def _clear_metadata(self):
        self._metadata_file.write_text("{}", encoding="utf-8")

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="ork-herdr-metadata-")
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        self.base = self.home / "mailbox-v1"
        (self.home / "server.sock").touch()
        (self.home / "another-server.sock").touch()
        self._metadata_file = self.home / "herdr-metadata.json"
        self._reports_file = self.home / "herdr-reports.jsonl"
        self._session_file = self.home / "herdr-agent-session.txt"
        self._clear_metadata()
        self._bin_dir = self.home / "bin"
        self._bin_dir.mkdir()
        self.herdr_bin = self._bin_dir / "herdr"
        self.herdr_bin.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys\n"
            "from pathlib import Path\n"
            "args = sys.argv[1:]\n"
            f"meta_file = Path({str(self._metadata_file)!r})\n"
            f"reports_file = Path({str(self._reports_file)!r})\n"
            f"session_file = Path({str(self._session_file)!r})\n"
            "if len(args) >= 2 and args[0] == 'pane' and args[1] == 'list':\n"
            "    pane = {\n"
            "        'pane_id': os.environ['HERDR_PANE_ID'],\n"
            "        'agent': 'codex',\n"
            "        'agent_session': None,\n"
            "        'terminal_title': 'Work | ' + session_file.read_text(encoding='utf-8'),\n"
            "    }\n"
            "    print(json.dumps({'result': {'panes': [pane]}}))\n"
            "    sys.exit(0)\n"
            "if len(args) >= 2 and args[0] == 'pane':\n"
            "    with reports_file.open('a', encoding='utf-8') as fh:\n"
            "        fh.write(json.dumps([sys.argv[0], *args]) + '\\n')\n"
            "    if args[1] != 'report-metadata' or len(args) < 3 or args[2].startswith('--'):\n"
            "        sys.stderr.write('unknown option')\n"
            "        sys.exit(2)\n"
            "    data = json.loads(meta_file.read_text(encoding='utf-8')) if meta_file.is_file() else {}\n"
            "    data[args[2]] = {\n"
            "        'title': args[args.index('--title') + 1],\n"
            "        'display_agent': args[args.index('--display-agent') + 1],\n"
            "    }\n"
            "    meta_file.write_text(json.dumps(data), encoding='utf-8')\n"
            "    sys.exit(0)\n"
            "sys.stderr.write('unknown option')\n"
            "sys.exit(2)\n",
            encoding="utf-8",
        )
        self.herdr_bin.chmod(0o755)
        environment = {
            **os.environ,
            "PATH": f"{self._bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
            "AGENT_EXECUTOR_HOME": str(self.home),
            "CODEX_HOME": str(self.home),
            "HERDR_ENV": "1",
            "HERDR_PANE_ID": "w1:p1",
            "HERDR_WORKSPACE_ID": "w1",
            "HERDR_SOCKET_PATH": str(self.home / "server.sock"),
            "ORKEST_TERMINAL_HARNESS": "codex",
            "ORKEST_TEST_ALLOW_HERDR": "1",
            "ORK_GLYPHS": "ascii",
        }
        for key in ("ORKEST_TERMINAL_SERVER", "TMUX", "TMUX_PANE", "ORKEST_SWARM_ROOM", "HERDR_BIN_PATH", *ORCA_KEYS):
            environment.pop(key, None)
        self.enterContext(mock.patch.dict(os.environ, environment, clear=True))
        self.enterContext(mock.patch.object(mailbox, "harness_pid", return_value=os.getpid()))
        self.session = "019a5da8-1234-5678-9abc-123456789012"
        self.agent_session = self.session
        peer = mailbox.register(
            self.base,
            session=self.session,
            harness="codex",
            cwd=str(self.home),
            model="fixture-model",
            effort="medium",
            account=str(self.home),
            pid=os.getpid(),
        )
        peer = mailbox.annotate(
            self.base,
            self.session,
            person="snorfle",
            name="snorfle-fixture-model-medium-project-aa",
            nativeName="snorfle-fixture-model-medium-project-aa",
            nativeNameSource="explicit",
        )
        progress.report(self.base, peer, goal="Inspect changes", task="Review current changes", stage="working")

    def test_attested_native_session_supplies_coordinator_role_and_terminal_metadata(self):
        self.agent_session = "native-visible-session"
        mailbox.attest_native_sessions(self.base, self.session, self.agent_session)
        room_store.put_room(
            self.base,
            {
                "schema": "agent-executor.room.v1",
                "id": "native-room",
                "cwd": str(self.home),
                "machine": socket.gethostname(),
                "swarm": {"maxAgents": 12, "maxDepth": 3},
                "agents": [],
                "conductor": {
                    "engine": "codex",
                    "session": {
                        "id": self.agent_session,
                        "engine": "codex",
                        "machine": socket.gethostname(),
                        "cwd": str(self.home),
                    },
                },
            },
        )
        self.assertEqual(
            agent_terminal._resolve_structural_role(self.base, self.agent_session, "codex", None),
            ("native-room", "Coordinator", True),
        )
        agent_terminal.bind(self.agent_session, "codex", {"cwd": str(self.home)}, base=self.base, force=True)
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "Coordinator · working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        self.assertEqual(room_store.read_room(self.base, "native-room")["herdrCoordinatorPaneId"], "w1:p1")

    def test_same_display_text_is_published_again_when_a_session_moves_to_another_pane(self):
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        os.environ["HERDR_PANE_ID"] = "w1:p2"
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self.assertEqual(
            self.metadata.get("w1:p2"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

    def test_codex_resume_hook_republishes_metadata_after_same_pane_restoration(self):
        payload = {
            "session_id": self.session,
            "hook_event_name": "SessionStart",
            "source": "resume",
            "cwd": str(self.home),
            "model": "fixture-model",
            "effort": "medium",
        }
        fast.run_mailbox_hook(
            payload, harness="codex", base=self.base, cwd=self.home, allow_herdr=True, env=dict(os.environ)
        )
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        self._clear_metadata()
        fast.run_mailbox_hook(
            payload, harness="codex", base=self.base, cwd=self.home, allow_herdr=True, env=dict(os.environ)
        )
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

    def test_unchanged_turn_metadata_is_cached_for_the_same_endpoint_and_pane(self):
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self.assertEqual(
            self.metadata["w1:p1"],
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        self.assertEqual(len(self.reports), 1)
        stored = mailbox.load(mailbox.peer_path(self.base, self.session))
        self.assertEqual(stored["herdrSyncedTarget"], {"endpoint": str(self.home / "server.sock"), "pane": "w1:p1"})
        self.assertNotIn("--ttl-ms", self.reports[0])
        self.assertIn("--seq", self.reports[0])
        self.assertEqual(self.reports[0][self.reports[0].index("--agent") + 1], "codex")

    def test_metadata_is_reverified_after_the_resync_ttl_and_skips_a_reused_pane(self):
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self.assertEqual(len(self.reports), 1)
        # A restarted server keeps no label, so an old sync is re-verified and reported again.
        mailbox.annotate(self.base, self.session, herdrSyncedAt=time.time() - agent_terminal.HERDR_RESYNC_TTL_SEC - 1)
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self.assertEqual(len(self.reports), 2)
        mailbox.annotate(self.base, self.session, herdrSyncedAt=0)
        self.agent_session = "another-session"
        self.assertFalse(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}, force=True))
        self.assertEqual(len(self.reports), 2)

    def test_parent_display_agent_carries_child_summary_and_resyncs_on_terminal_change(self):
        plain = "[C] snorfle-fixture-model-medium-project-aa"
        mailbox.register(
            self.base,
            session="subagent-child-1",
            harness="codex",
            cwd=str(self.home),
            state="busy",
            account=str(self.home),
            pid=os.getpid(),
            model="gpt-6-sol",
            model_source="runtime",
            effort="high",
        )
        mailbox.annotate(self.base, "subagent-child-1", isSubagent=True, parentSession=self.session)
        mailbox.annotate(self.base, self.session, state="idle")
        occupant = {"pane_id": "w1:p1", "agent": "codex", "terminal_id": "term-1"}

        def sync(current=occupant):
            return agent_terminal._sync_herdr_pane(
                base=self.base,
                session=self.session,
                harness="codex",
                peer_data=mailbox.load(mailbox.peer_path(self.base, self.session)),
                payload={},
                pane_id="w1:p1",
                workspace_id="w1",
                endpoint=str(self.home / "server.sock"),
                binary=str(self.herdr_bin),
                structural_role="",
                occupant=current,
            )

        self.assertTrue(sync())
        self.assertEqual(self.metadata["w1:p1"]["display_agent"], f"{plain} · 1 child: gpt-6-sol/high observed")
        stored = mailbox.load(mailbox.peer_path(self.base, self.session))
        self.assertEqual(stored["herdrTerminalId"], "term-1")
        self.assertIn("subagent-child-1:gpt-6-sol:high:observed", stored["herdrSyncedTitle"])
        # Children are display only: the parent keeps its own idle state for wake prompts.
        self.assertEqual(stored["state"], "idle")
        reports = len(self.reports)
        self.assertTrue(sync())
        self.assertEqual(len(self.reports), reports)
        self.assertTrue(sync({**occupant, "terminal_id": "term-2"}))
        self.assertEqual(len(self.reports), reports + 1)
        self.assertTrue(sync({**occupant, "terminal_id": "term-2"}))
        self.assertEqual(len(self.reports), reports + 1)
        # The count clears when the child ends, restoring the ordinary display text.
        mailbox.unregister(self.base, "subagent-child-1")
        self.assertTrue(sync({**occupant, "terminal_id": "term-2"}))
        self.assertEqual(self.metadata["w1:p1"]["display_agent"], plain)
        self.assertEqual(len(self.reports), reports + 2)

    def test_another_endpoint_gets_the_same_session_metadata(self):
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self._clear_metadata()
        os.environ["HERDR_SOCKET_PATH"] = str(self.home / "another-server.sock")
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model"}))
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        self.assertEqual(len(self.reports), 2)

    def test_subagent_hooks_leave_parent_pane_metadata_untouched(self):
        payload = {
            "session_id": self.session,
            "hook_event_name": "SessionStart",
            "source": "resume",
            "cwd": str(self.home),
            "model": "fixture-model",
            "effort": "medium",
        }
        mailbox.annotate(self.base, self.session, isSubagent=True)
        fast.run_mailbox_hook(
            payload, harness="codex", base=self.base, cwd=self.home, allow_herdr=True, env=dict(os.environ)
        )
        self.assertEqual(self.metadata, {})
        mailbox.annotate(self.base, self.session, isSubagent=False)
        fast.run_mailbox_hook(
            payload, harness="codex", base=self.base, cwd=self.home, allow_herdr=True, env=dict(os.environ)
        )
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

    def test_delegated_worker_hooks_leave_parent_pane_metadata_untouched(self):
        with mock.patch.object(mailbox, "detect_harness", return_value="claude"):
            run = mailbox.open_run(
                self.base,
                "metadata-worker",
                worker_harness="codex",
                repository=self.home,
                result_path=self.home / "result.json",
                deadline=(dt.datetime.now(dt.UTC) + dt.timedelta(minutes=5)).isoformat(),
                worker_pid=os.getpid(),
            )
        os.environ["AGENT_MAILBOX_SESSION"] = run["worker"]
        payload = {
            "session_id": self.session,
            "hook_event_name": "SessionStart",
            "cwd": str(self.home),
            "model": "fixture-model",
            "effort": "medium",
        }
        fast.run_mailbox_hook(
            payload, harness="codex", base=self.base, cwd=self.home, allow_herdr=True, env=dict(os.environ)
        )
        self.assertEqual(self.metadata, {})
        os.environ.pop("AGENT_MAILBOX_SESSION")
        fast.run_mailbox_hook(
            payload, harness="codex", base=self.base, cwd=self.home, allow_herdr=True, env=dict(os.environ)
        )
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

    def test_refresh_cli_keeps_identity_and_does_not_change_workforce_role(self):
        peer = mailbox.load(mailbox.peer_path(self.base, self.session))
        progress.report(
            self.base, peer, goal="Inspect changes", task="Review current changes", stage="working", role="builder"
        )
        room = {
            "schema": "agent-executor.room.v1",
            "id": "promoted-room",
            "cwd": str(self.home),
            "machine": socket.gethostname(),
            "swarm": {"maxAgents": 16, "maxDepth": 4},
            "updatedAt": 1000,
            "conductor": {
                "engine": "codex",
                "role": "lead",
                "session": {
                    "id": self.session,
                    "engine": "codex",
                    "machine": socket.gethostname(),
                    "cwd": str(self.home),
                },
            },
            "agents": [],
        }
        mailbox.write(self.base / "rooms" / "promoted-room.json", room)
        another = {**room, "id": "another-room", "updatedAt": 2000}
        another_path = self.base / "rooms" / "another-room.json"
        mailbox.write(another_path, another)
        another_content = room_store.read_room(self.base, "another-room")
        os.environ["ORKEST_SWARM_ROOM"] = "promoted-room"
        agent_terminal.bind(self.session, "codex", {})
        res = fast.run_statusline(
            "--native-status",
            "--refresh-terminal",
            "--session",
            self.session,
            "--harness",
            "codex",
            "--json",
            base=self.base,
            env=dict(os.environ),
            check=True,
        )
        self.assertEqual(res.returncode, 0)
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "Coordinator · working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        self.assertEqual(progress.read(self.base, peer)["role"], "builder")
        self.assertEqual(room_store.read_room(self.base, "another-room"), another_content)

    def test_a_resume_alias_is_not_presented_as_an_exact_coordinator_binding(self):
        mailbox.annotate(self.base, self.session, aliases=["previous-coordinator"])
        room = {
            "schema": "agent-executor.room.v1",
            "id": "previous-room",
            "cwd": str(self.home),
            "machine": socket.gethostname(),
            "swarm": {"maxAgents": 16, "maxDepth": 4},
            "conductor": {
                "engine": "codex",
                "role": "lead",
                "session": {"id": "previous-coordinator", "engine": "codex"},
            },
            "agents": [],
        }
        mailbox.write(self.base / "rooms" / "previous-room.json", room)
        self.assertTrue(agent_terminal.bind(self.session, "codex", {}))
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

    def test_a_top_level_lead_does_not_replace_the_root_coordinators_pane(self):
        room = {
            "schema": "agent-executor.room.v1",
            "id": "parent-room",
            "cwd": str(self.home),
            "machine": socket.gethostname(),
            "swarm": {"maxAgents": 16, "maxDepth": 4},
            "conductor": {"engine": "codex", "session": {"id": "root-coordinator"}},
            "herdrCoordinatorPaneId": "w1:p-root",
            "agents": [
                {
                    "id": "subswarm-lead",
                    "engine": "codex",
                    "role": "lead",
                    "session": {"id": self.session, "engine": "codex", "cwd": str(self.home)},
                }
            ],
        }
        room_path = self.base / "rooms" / "parent-room.json"
        mailbox.write(room_path, room)
        original = room_store.read_room(self.base, room["id"])
        self.assertTrue(agent_terminal.bind(self.session, "codex", {}))
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "Lead · working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        self.assertEqual(room_store.read_room(self.base, room["id"]), original)

    def test_a_binding_in_another_checkout_does_not_supply_role_or_room_metadata(self):
        room = {
            "schema": "agent-executor.room.v1",
            "id": "another-checkout-room",
            "cwd": str(self.home / "another-checkout"),
            "machine": socket.gethostname(),
            "swarm": {"maxAgents": 16, "maxDepth": 4},
            "conductor": {
                "engine": "codex",
                "role": "lead",
                "session": {"id": self.session, "engine": "codex", "cwd": str(self.home / "another-checkout")},
            },
            "herdrCoordinatorPaneId": "w2:p1",
            "agents": [],
        }
        room_path = self.base / "rooms" / "another-checkout-room.json"
        mailbox.write(room_path, room)
        original = room_store.read_room(self.base, room["id"])
        self.assertTrue(agent_terminal.bind(self.session, "codex", {}))
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        self.assertEqual(room_store.read_room(self.base, room["id"]), original)

    def test_parent_pane_aggregates_children_without_marking_parent_working_or_stealing_parent_model(self):
        mailbox.annotate(self.base, self.session, state="idle")
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model", "effort": "medium"}))
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

        # Start a subagent without explicit model in payload (should NOT inherit parent transcript model)
        parent_transcript = self.home / "parent-transcript.jsonl"
        parent_transcript.write_text(json.dumps({"model": "parent-transcript-model"}) + "\n")
        start_payload = {
            "session_id": self.session,
            "hook_event_name": "SubagentStart",
            "agent_id": "sub-1",
            "agent_type": "research",
            "cwd": str(self.home),
            "transcript_path": str(parent_transcript),
        }
        fast.run_mailbox_hook(
            start_payload,
            harness="codex",
            event="SubagentStart",
            base=self.base,
            cwd=self.home,
            allow_herdr=True,
            env=dict(os.environ),
        )
        sub_peer = mailbox.load(mailbox.peer_path(self.base, "subagent-sub-1"))
        self.assertIsNone(sub_peer.get("model"))
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )
        # Parent peer state remains idle so mailbox wakes are not blocked
        parent_peer = mailbox.load(mailbox.peer_path(self.base, self.session))
        self.assertEqual(parent_peer.get("state"), "idle")

        # Start a second subagent with explicit runtime model and effort
        start_payload_2 = {
            "session_id": self.session,
            "hook_event_name": "SubagentStart",
            "agent_id": "sub-2",
            "agent_type": "self",
            "cwd": str(self.home),
            "model": "gpt-6-sol",
            "effort": "high",
        }
        fast.run_mailbox_hook(
            start_payload_2,
            harness="codex",
            event="SubagentStart",
            base=self.base,
            cwd=self.home,
            allow_herdr=True,
            env=dict(os.environ),
        )
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

        # Subagent in another checkout or account is excluded from parent pane count
        other_sub = mailbox.register(
            self.base,
            session="subagent-other-checkout",
            harness="codex",
            cwd=str(self.home / "other-checkout"),
            state="busy",
            account=str(self.home),
            pid=os.getpid(),
        )
        mailbox.annotate(
            self.base,
            other_sub["session"],
            isSubagent=True,
            parentSession=self.session,
        )
        agent_terminal.refresh_parent_pane(self.base, self.session)
        self.assertEqual(
            agent_terminal.aggregate_children(self.base, mailbox.load(mailbox.peer_path(self.base, self.session)))[
                "count"
            ],
            2,
        )

        # Stop both subagents -> count clears and ordinary display_agent text is restored
        for sub_id in ("sub-1", "sub-2"):
            fast.run_mailbox_hook(
                {
                    "session_id": self.session,
                    "hook_event_name": "SubagentStop",
                    "agent_id": sub_id,
                    "cwd": str(self.home),
                },
                harness="codex",
                event="SubagentStop",
                base=self.base,
                cwd=self.home,
                allow_herdr=True,
                env=dict(os.environ),
            )
        self.assertEqual(
            self.metadata.get("w1:p1"),
            {
                "title": "working · Review current changes",
                "display_agent": "[C] snorfle-fixture-model-medium-project-aa",
            },
        )

    def test_only_presentation_changes_trigger_resync(self):
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model", "effort": "medium"}))
        self.assertEqual(len(self.reports), 1)
        # Effort and provenance alone do not change the visible name or work.
        mailbox.annotate(self.base, self.session, effort="high")
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model", "effort": "high"}))
        self.assertEqual(len(self.reports), 1)
        # Runtime provenance also leaves presentation unchanged.
        mailbox.annotate(self.base, self.session, modelSource="runtime")
        self.assertTrue(agent_terminal.bind(self.session, "codex", {"model": "fixture-model", "effort": "high"}))
        self.assertEqual(len(self.reports), 1)


@unittest.skipUnless(shutil.which("tmux"), "native pane binding requires tmux")
class TerminalTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.base = self.home / "mailbox-v1"
        self.server = "orkest-label-" + secrets.token_hex(6)
        self.tmux = ["tmux", "-L", self.server]
        subprocess.run([*self.tmux, "-f", "/dev/null", "new-session", "-d", "--", "sleep", "120"], check=True)
        self.addCleanup(lambda: subprocess.run([*self.tmux, "kill-server"], capture_output=True, check=False))
        socket = subprocess.check_output([*self.tmux, "display-message", "-p", "#{socket_path}"], text=True).strip()
        self.environment = {**os.environ, "AGENT_EXECUTOR_HOME": str(self.home), "XDG_CONFIG_HOME": str(self.home)}
        for key in (
            "ORKEST_TERMINAL_SERVER",
            "ORKEST_TERMINAL_HARNESS",
            "TMUX",
            "TMUX_PANE",
            "HERDR_ENV",
            "HERDR_PANE_ID",
            "HERDR_WORKSPACE_ID",
            "HERDR_SOCKET_PATH",
            "HERDR_BIN_PATH",
            *ORCA_KEYS,
        ):
            self.environment.pop(key, None)
        self.native = {
            **self.environment,
            "ORKEST_TERMINAL_SERVER": self.server,
            "TMUX": socket + ",123,0",
            "TMUX_PANE": "%0",
        }

    def test_read_returns_the_pane_identity_without_a_utf8_locale(self):
        session = "locale-free-session"
        identity = {"session": session, "harness": "codex", "payload": {"model": "fixture-model"}}
        for option, value in (("@orkest_session", session), ("@orkest_identity", json.dumps(identity))):
            subprocess.run([*self.tmux, "set-option", "-p", "-t", "%0", option, value], check=True)
        bare = {key: value for key, value in os.environ.items() if key not in ("LANG", "LC_ALL", "LC_CTYPE")}

        # A login daemon and a desktop app start without one, and tmux then rewrites separators.
        with mock.patch.dict(os.environ, bare, clear=True):
            self.assertEqual(agent_terminal.read(self.server, "%0", "codex"), identity)

    def peer(self, session, harness):
        mailbox.register(self.base, session=session, harness=harness, cwd=str(self.home), pid=os.getpid())
        mailbox.annotate(self.base, session, name="snorfle-test-high-footer-aa")

    def native_status(self, harness, session, *, clear=False, extra_environment=None):
        return fast.run_statusline(
            "--native-status",
            "--harness",
            harness,
            *(["--clear-terminal", session] if clear else []),
            stdin_data={"session_id": session, "model": {"id": "runtime-model"}, "effort": {"level": "high"}},
            base=self.base,
            env={**self.native, "ORKEST_TERMINAL_HARNESS": harness, **(extra_environment or {})},
            check=True,
        ).stdout

    def footer(self, harness):
        output = fast.run_statusline(
            "--terminal-pane",
            "%0",
            "--tmux-server",
            self.server,
            "--harness",
            harness,
            "--json",
            "--width",
            "200",
            base=self.base,
            env=self.environment,
            check=True,
        ).stdout
        return json.loads(output) if output else None

    def test_native_integrations_are_silent_and_feed_the_same_outer_footer(self):
        for harness in ("claude", "gemini", "opencode"):
            with self.subTest(harness=harness):
                session = "visible-" + harness
                self.peer(session, harness)
                self.assertEqual(self.native_status(harness, session), "")
                item = self.footer(harness)
                self.assertEqual(
                    (item["name"], item["fullName"], item["model"], item["effort"]),
                    ("snorfle", "snorfle-test-high-footer-aa", "runtime-model", "high"),
                )

    def test_binding_before_registration_does_not_create_presence(self):
        self.assertEqual(self.native_status("claude", "not-registered"), "")
        self.assertIsNone(self.footer("claude"))
        self.assertFalse(mailbox.peer_path(self.base, "not-registered").exists())
        self.peer("not-registered", "claude")
        self.assertEqual(self.footer("claude")["name"], "snorfle")

    def test_session_switches_and_late_cleanup_cannot_clear_the_new_session(self):
        for session in ("first", "second"):
            self.peer(session, "opencode")
            mailbox.annotate(self.base, session, name="agent-" + session)
            self.native_status("opencode", session)
        self.native_status("opencode", "first", clear=True)
        self.assertEqual(self.footer("opencode")["fullName"], "agent-second")
        self.native_status("opencode", "second", clear=True)
        self.assertIsNone(self.footer("opencode"))

    def test_a_nested_terminal_or_other_harness_cannot_replace_the_binding(self):
        self.peer("main", "claude")
        self.native_status("claude", "main")
        self.peer("other", "gemini")
        self.native_status("gemini", "other", extra_environment={"ORKEST_TERMINAL_HARNESS": "claude"})
        self.assertEqual(self.footer("claude")["name"], "snorfle")
        self.native_status("claude", "other", extra_environment={"TMUX": "/tmp/another-server,1,0"})
        self.assertEqual(self.footer("claude")["model"], "runtime-model")
        self.assertIsNone(self.footer("gemini"))

    def test_plain_launches_keep_the_native_display_without_touching_a_pane(self):
        self.peer("plain", "claude")
        output = fast.run_statusline(
            "--session",
            "plain",
            "--harness",
            "claude",
            "--plain",
            "--native-status",
            "--width",
            "200",
            base=self.base,
            env={**self.environment, "MONITOR_CACHE_DIR": str(self.home / "monitor-cache")},
            check=True,
        ).stdout
        self.assertEqual(
            output,
            f"{f'snorfle | — / — | repo : {self.home.name} | stage : not set | goal : not set | task : not set':<196}"
            "7d —\n",
        )
        self.assertIsNone(self.footer("claude"))

    def test_reading_another_session_inside_a_wrapper_does_not_rebind_it(self):
        self.peer("visible", "claude")
        self.peer("inspected", "claude")
        mailbox.annotate(self.base, "inspected", name="other-agent")
        self.native_status("claude", "visible")
        output = fast.run_statusline(
            "--session",
            "inspected",
            "--harness",
            "claude",
            "--json",
            base=self.base,
            env={**self.native, "ORKEST_TERMINAL_HARNESS": "claude"},
            check=True,
        ).stdout
        self.assertEqual(json.loads(output)["name"], "other-agent")
        self.assertEqual(self.footer("claude")["name"], "snorfle")

    def test_all_four_launchers_render_the_same_outer_footer(self):
        fast_bin = str(fast.find_ork_fast_bin())
        for executable, harness in (
            ("codex", "codex"),
            ("claude", "claude"),
            ("agy", "gemini"),
            ("opencode", "opencode"),
        ):
            with self.subTest(harness=harness):
                session = str(uuid.uuid4())
                peer = mailbox.register(
                    self.base,
                    session=session,
                    harness=harness,
                    cwd=str(self.home),
                    pid=os.getpid(),
                    account=str(self.home),
                    model="fixture-model",
                    effort="high",
                )
                progress.report(self.base, peer, goal="Verify launch", task="Render wrapper", stage="testing")
                info = self.home / (executable + ".json")
                binary = self.home / executable
                binary.write_text(
                    "#!" + sys.executable + "\n"
                    "import json, os, subprocess, sys\nfrom pathlib import Path\n"
                    "arguments = sys.argv[1:]\n"
                    + (
                        "sys.stdout.write(" + repr("\033]2;" + session + "\007") + ")\noutput = ''\n"
                        if harness == "codex"
                        else "output = subprocess.check_output("
                        + repr(
                            [
                                fast_bin,
                                "statusline",
                                "--native-status",
                                "--session",
                                session,
                                "--harness",
                                harness,
                                "--json",
                            ]
                        )
                        + ", text=True)\n"
                    )
                    + "Path("
                    + repr(str(info))
                    + ").write_text(json.dumps({'socket': os.environ['TMUX'].split(',')[0], "
                    "'arguments': arguments, 'nativeOutput': output}))\n"
                    "print('Harness content', flush=True)\n"
                    "while os.read(0, 1024): pass\n"
                )
                binary.chmod(0o755)
                environment = {
                    **self.environment,
                    "CODEX_HOME": str(self.home),
                    "ORK_FAST_BIN": fast_bin,
                    "TERM": "xterm-256color",
                }
                environment.pop("NO_COLOR", None)
                pid, master = pty.fork()
                if pid == 0:
                    termios.tcsetwinsize(0, (30, 200))
                    os.execvpe(
                        "node",
                        [
                            "node",
                            str(SCRIPTS.parents[1] / "src/bin/ork.mjs"),
                            "label",
                            "--",
                            str(binary),
                            "--model",
                            "fixture-model",
                        ],
                        environment,
                    )
                output = b""
                try:
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline:
                        if select.select([master], [], [], 0.1)[0]:
                            output += os.read(master, 65536)
                        plain = re.sub(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\(B)", b"", output)
                        if b"task : Render wrapper" in plain and b"Harness content" in plain:
                            break
                    self.assertIn(b"Harness content", plain)
                    self.assertIn(b"stage : testing | goal : Verify launch | task : Render wrapper", plain)
                    launched = json.loads(info.read_text())
                    self.assertEqual(launched["nativeOutput"], "")
                    expected = ["--model", "fixture-model"]
                    if harness == "codex":
                        expected = ["-c", 'tui.terminal_title=["session-id"]', *expected]
                    self.assertEqual(launched["arguments"], expected)
                finally:
                    if info.exists():
                        socket = json.loads(info.read_text())["socket"]
                        subprocess.run(["tmux", "-S", socket, "kill-server"], capture_output=True, check=False)
                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        if os.waitpid(pid, os.WNOHANG)[0]:
                            break
                        time.sleep(0.05)
                    else:
                        os.kill(pid, signal.SIGTERM)
                        os.waitpid(pid, 0)
                    os.close(master)

    def test_herdr_context_and_bind_annotate_peer_without_tmux(self):
        session = "herdr-session"
        self.peer(session, "claude")
        herdr_env = {
            **self.environment,
            "HERDR_ENV": "1",
            "HERDR_PANE_ID": "w1:p4",
            "HERDR_WORKSPACE_ID": "w1",
            "HERDR_SOCKET_PATH": str(self.home / "herdr.sock"),
            "ORKEST_TERMINAL_HARNESS": "claude",
        }
        old_environ = os.environ.copy()
        try:
            os.environ.clear()
            os.environ.update(herdr_env)
            self.assertEqual(agent_terminal.herdr_context("claude"), ("w1:p4", "w1"))
            self.assertIsNone(agent_terminal.herdr_context("gemini"))
            with mock.patch.object(agent_terminal.shutil, "which", return_value=None):
                self.assertTrue(agent_terminal.bind(session, "claude", {"model": "claude-sonnet"}))
        finally:
            os.environ.clear()
            os.environ.update(old_environ)
        stored = mailbox.load(mailbox.peer_path(self.base, session))
        self.assertEqual(stored["herdrPaneId"], "w1:p4")
        self.assertEqual(stored["herdrWorkspaceId"], "w1")
        self.assertEqual(stored["herdrEndpoint"], str((self.home / "herdr.sock").resolve()))
        self.assertNotIn("herdrSocket", stored)
        self.assertNotIn("terminalServer", stored)

    def test_tmux_binding_clears_stale_herdr_target(self):
        session = "moved-outside-herdr"
        self.peer(session, "codex")
        mailbox.annotate(
            self.base,
            session,
            herdrPaneId="w1:p1",
            herdrWorkspaceId="w1",
            herdrEndpoint="/tmp/old-herdr.sock",
            herdrBinary="/usr/bin/herdr",
        )
        with mock.patch.dict(os.environ, {**self.native, "ORKEST_TERMINAL_HARNESS": "codex"}, clear=True):
            self.assertTrue(agent_terminal.bind(session, "codex", {"model": "gpt-6-sol"}, base=self.base))
        stored = mailbox.load(mailbox.peer_path(self.base, session))
        self.assertEqual(stored["terminalServer"], self.server)
        self.assertIsNone(stored["herdrPaneId"])
        self.assertIsNone(stored["herdrEndpoint"])

    def test_herdr_bind_syncs_pane_metadata_and_refuses_subagents(self):
        from unittest import mock

        session = "herdr-sync-session"
        self.peer(session, "claude")
        peer_data = mailbox.load(mailbox.peer_path(self.base, session))
        progress.report(self.base, peer_data, goal="Ship Herdr", task="Sync title", stage="working", role="Builder")
        herdr_env = {
            **self.environment,
            "HERDR_ENV": "1",
            "HERDR_PANE_ID": "w1:p9",
            "HERDR_WORKSPACE_ID": "w1",
            "HERDR_SOCKET_PATH": str(self.home / "herdr.sock"),
            "ORKEST_TERMINAL_HARNESS": "claude",
        }
        calls: list[list[str]] = []

        def fake_run(cmd, **kwargs):
            calls.append(list(cmd))
            if cmd[1:3] == ["agent", "get"]:
                ref = {"agent": "claude", "source": "herdr:claude", "kind": "id", "value": session}
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    stdout=json.dumps({"result": {"type": "agent_info", "agent": {"agent_session": ref}}}),
                    stderr="",
                )
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        old_environ = os.environ.copy()
        try:
            os.environ.clear()
            os.environ.update(herdr_env)
            with (
                mock.patch.object(agent_terminal.shutil, "which", return_value="/usr/local/bin/herdr"),
                mock.patch.object(agent_terminal.subprocess, "run", side_effect=fake_run),
            ):
                self.assertTrue(agent_terminal.bind(session, "claude", {"model": "claude-sonnet"}))
                # Second bind with unchanged title does not re-run herdr pane report-metadata
                self.assertTrue(agent_terminal.bind(session, "claude", {"model": "claude-sonnet"}))
            reports = [call for call in calls if call[1:3] == ["pane", "report-metadata"]]
            self.assertEqual(len(reports), 1)
            self.assertNotIn("--ttl-ms", reports[0])
            self.assertEqual(reports[0][reports[0].index("--agent") + 1], "claude")
            self.assertEqual(reports[0][reports[0].index("--title") + 1], "working · Sync title")
            self.assertEqual(reports[0][reports[0].index("--display-agent") + 1], " snorfle-test-high-footer-aa")
            stored = mailbox.load(mailbox.peer_path(self.base, session))
            # The trailing field is the (empty) child digest, so a child count change resynchronizes.
            self.assertEqual(stored["herdrSyncedTitle"], "working · Sync title| snorfle-test-high-footer-aa|")
            self.assertEqual(stored["herdrBinary"], "/usr/local/bin/herdr")

            # Herdr labelling the pane must never blank the harness's own bar.
            herdr_status_out = fast.run_statusline(
                "--native-status",
                "--session",
                session,
                "--harness",
                "claude",
                "--json",
                "--width",
                "120",
                base=self.base,
                env={**herdr_env, "HERDR_BIN_PATH": "/nonexistent/herdr"},
                check=True,
            ).stdout
            self.assertEqual(json.loads(herdr_status_out)["name"], "snorfle")

            # Subagent peer is refused by bind()
            sub_session = "herdr-subagent"
            self.peer(sub_session, "gemini")
            mailbox.annotate(self.base, sub_session, isSubagent=True)
            os.environ["ORKEST_TERMINAL_HARNESS"] = "gemini"
            self.assertFalse(agent_terminal.bind(sub_session, "gemini", {"model": "gemini-pro"}))
            sub_stored = mailbox.load(mailbox.peer_path(self.base, sub_session))
            self.assertNotIn("herdrPaneId", sub_stored)
        finally:
            os.environ.clear()
            os.environ.update(old_environ)

    def test_herdr_launch_runs_agent_directly(self):
        info = self.home / "herdr-claude.json"
        binary = self.home / "claude"
        binary.write_text(
            "#!" + sys.executable + "\n"
            "import json, os, sys\nfrom pathlib import Path\n"
            "Path(" + repr(str(info)) + ").write_text(json.dumps({"
            "'tmux': os.environ.get('TMUX'), "
            "'server': os.environ.get('ORKEST_TERMINAL_SERVER'), "
            "'harness': os.environ.get('ORKEST_TERMINAL_HARNESS'), "
            "'agent_hint': os.environ.get('HERDR_AGENT'), "
            "'herdr_pane': os.environ.get('HERDR_PANE_ID'), "
            "'args': sys.argv[1:]"
            "}))\n"
            "print('Herdr wrapped launch ready', flush=True)\n"
        )
        binary.chmod(0o755)
        environment = {
            **self.environment,
            "HERDR_ENV": "1",
            "HERDR_PANE_ID": "w1:p1",
            "HERDR_WORKSPACE_ID": "w1",
            "TMUX": "/tmp/outer-tmux,42,0",
            "TMUX_PANE": "%3",
            "ORKEST_TERMINAL_SERVER": "orkest-label-0123456789ab",
            "TERM": "xterm-256color",
        }
        pid, master = pty.fork()
        if pid == 0:
            termios.tcsetwinsize(0, (30, 120))
            os.execvpe(
                "node",
                [
                    "node",
                    str(SCRIPTS.parents[1] / "src/bin/ork.mjs"),
                    "label",
                    "--",
                    str(binary),
                    "--model",
                    "fixture-model",
                ],
                environment,
            )
        output = b""
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    try:
                        chunk = os.read(master, 65536)
                        if not chunk:
                            break
                        output += chunk
                    except OSError:
                        break
                if info.exists():
                    break
            self.assertTrue(info.exists(), f"Wrapped launch did not write info: {output!r}")
            launched = json.loads(info.read_text())
            self.assertIsNone(launched["tmux"])
            self.assertIsNone(launched["server"])
            self.assertEqual(launched["harness"], "claude")
            self.assertIsNone(launched["agent_hint"])
            self.assertEqual(launched["herdr_pane"], "w1:p1")
            self.assertEqual(launched["args"], ["--model", "fixture-model"])
        finally:
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if os.waitpid(pid, os.WNOHANG)[0]:
                    break
                time.sleep(0.05)
            else:
                os.kill(pid, signal.SIGTERM)
                os.waitpid(pid, 0)
            os.close(master)

    def test_herdr_launch_preserves_codex_and_antigravity_identity(self):
        for binary_name, harness in (
            ("codex", "codex"),
            ("agy", "gemini"),
        ):
            with self.subTest(harness=harness):
                info = self.home / f"herdr-{binary_name}.json"
                binary = self.home / binary_name
                binary.write_text(
                    "#!" + sys.executable + "\n"
                    "import json, os, sys, time\nfrom pathlib import Path\n"
                    "Path(" + repr(str(info)) + ").write_text(json.dumps({"
                    "'tmux': os.environ.get('TMUX'), "
                    "'server': os.environ.get('ORKEST_TERMINAL_SERVER'), "
                    "'harness': os.environ.get('ORKEST_TERMINAL_HARNESS'), "
                    "'agent_hint': os.environ.get('HERDR_AGENT'), "
                    "'herdr_pane': os.environ.get('HERDR_PANE_ID'), "
                    "'args': sys.argv[1:]"
                    "}))\n"
                    "time.sleep(10)\n"
                )
                binary.chmod(0o755)
                environment = {
                    **self.environment,
                    "PATH": str(self.home) + os.pathsep + os.environ["PATH"],
                    "HERDR_ENV": "1",
                    "HERDR_PANE_ID": "w1:p1",
                    "HERDR_WORKSPACE_ID": "w1",
                    "TERM": "xterm-256color",
                }
                pid, master = pty.fork()
                if pid == 0:
                    termios.tcsetwinsize(0, (30, 120))
                    os.execvpe(
                        "node",
                        ["node", str(SCRIPTS.parents[1] / "src/bin/ork.mjs"), "label", "--", str(binary)],
                        environment,
                    )
                try:
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline and not info.exists():
                        if select.select([master], [], [], 0.1)[0]:
                            with contextlib.suppress(OSError):
                                os.read(master, 65536)
                    self.assertTrue(info.exists(), f"{binary_name} did not start in the wrapped terminal")
                    launched = json.loads(info.read_text())
                    self.assertIsNone(launched["tmux"])
                    self.assertIsNone(launched["server"])
                    self.assertEqual(launched["harness"], harness)
                    self.assertIsNone(launched["agent_hint"])
                    self.assertEqual(launched["herdr_pane"], "w1:p1")
                    self.assertEqual(
                        launched["args"],
                        ["-c", 'tui.terminal_title=["thread-title","session-id"]'] if harness == "codex" else [],
                    )
                finally:
                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        if os.waitpid(pid, os.WNOHANG)[0]:
                            break
                        time.sleep(0.05)
                    else:
                        os.kill(pid, signal.SIGTERM)
                        os.waitpid(pid, 0)
                    os.close(master)


class HerdrCoreBindingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.base = self.home / "mailbox-v1"
        self.saved_env = dict(os.environ)
        self.addCleanup(self._restore_env)
        for key in (
            "HERDR_ENV",
            "HERDR_PANE_ID",
            "HERDR_WORKSPACE_ID",
            "HERDR_SOCKET_PATH",
            "ORKEST_TERMINAL_SERVER",
            "ORKEST_TERMINAL_HARNESS",
            "HC_TERMINAL_ID",
            "HC_TERMINAL_SOCKET",
            "HC_SOCKET",
            "HC_SESSION",
            *ORCA_KEYS,
        ):
            os.environ.pop(key, None)
        self.log = self.home / "hc-calls.log"
        self.fake_hc = self.home / "fake-hc"
        self.fake_hc.write_text(
            f'#!/bin/sh\nprintf "%s\\n" "$*" >> "{self.log}"\nprintf "{{}}\\n"\n',
            encoding="utf-8",
        )
        self.fake_hc.chmod(0o755)

    def _restore_env(self):
        os.environ.clear()
        os.environ.update(self.saved_env)

    def test_remote_quota_label_is_passive_and_limited_to_percentages(self):
        with mock.patch.object(agent_terminal.subprocess, "run") as run:
            run.return_value.stdout = b'{"at":123,"7d":0,"7dReset":456,"stale":false,"accountHome":"private"}'
            self.assertEqual(
                agent_terminal._quota_label("s1", "t7", "claude", "opus"),
                '["s1","claude","opus",{"at":123,"stale":false,"7d":0,"7dReset":456}]',
            )
            self.assertEqual(run.call_args.args[0][1:], ["desktop-usage", "s1", "t7", "opus"])
            run.side_effect = FileNotFoundError
            self.assertEqual(agent_terminal._quota_label("s1", "t7", "claude", "opus"), "")

    def test_bind_hc_clears_legacy_fields_syncs_labels_and_throttles_duplicates(self):
        session = "hc-py-session-1"
        mailbox.register(
            self.base,
            session=session,
            harness="codex",
            cwd=str(self.home),
            pid=os.getpid(),
            model="gpt-5",
        )
        mailbox.annotate(
            self.base,
            session,
            name="ziggy-codex",
            herdrPaneId="w1:p2",
            orcaPaneKey="orca-9",
            terminalServer="orkest-label-0123456789ab",
        )
        progress.report(
            self.base,
            mailbox.load(mailbox.peer_path(self.base, session)),
            goal="Improve search",
            task="Check filters",
            stage="testing",
        )
        os.environ["HC_TERMINAL_ID"] = "t7"
        os.environ["HC_TERMINAL_SOCKET"] = str(self.home / "core.sock")
        os.environ["HC_SESSION"] = "pytest"
        os.environ["HERDR_CORE_BIN"] = str(self.fake_hc)

        self.assertFalse(agent_terminal.discovery_available())
        self.assertTrue(agent_terminal.bind(session, "codex", {"model": "gpt-5"}, base=self.base))
        stored = mailbox.load(mailbox.peer_path(self.base, session))
        self.assertEqual(stored["hcTerminalId"], "t7")
        self.assertEqual(stored["hcSession"], "pytest")
        self.assertIsNone(stored.get("herdrPaneId"))
        self.assertIsNone(stored.get("orcaPaneKey"))
        self.assertIsNone(stored.get("terminalServer"))
        self.assertTrue(stored.get("hcSyncedLabel"))

        lines = self.log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn("label t7", lines[0])
        self.assertIn("orkest.agent=ziggy-codex", lines[0])
        self.assertIn("orkest.harness=codex", lines[0])
        self.assertIn("orkest.goal=Improve search", lines[0])
        self.assertIn("orkest.task=Check filters", lines[0])

        # Second identical bind should be throttled (no extra hc spawn).
        self.assertTrue(agent_terminal.bind(session, "codex", {"model": "gpt-5"}, base=self.base))
        self.assertEqual(len(self.log.read_text(encoding="utf-8").splitlines()), 1)

    def test_progress_only_refreshes_an_existing_matching_desktop_pane(self):
        ctx = {"terminalId": "t3", "socket": str(self.home.resolve() / "core.sock"), "session": "unit"}
        peer = {
            "session": "fixture",
            "harness": "codex",
            "hcTerminalId": "t3",
            "hcSocket": ctx["socket"],
            "hcSession": "unit",
        }
        with (
            mock.patch.object(agent_terminal, "hc_terminal_context", return_value=ctx),
            mock.patch.object(agent_terminal, "_bind_hc") as bind,
        ):
            for mismatch in (
                {"hcTerminalId": "t4"},
                {"hcSocket": "/other"},
                {"hcSession": "other"},
                {"isSubagent": True},
            ):
                agent_terminal.refresh_hc_progress(self.base, {**peer, **mismatch})
            bind.assert_not_called()
            agent_terminal.refresh_hc_progress(self.base, peer)
            bind.assert_called_once_with(self.base, "fixture", "codex", peer, {}, ctx)

    def test_ork_fast_mailbox_hook_binds_hc_and_clears_on_subagent(self):
        session = "hc-hook-session-1"
        env = {
            **os.environ,
            "HC_TERMINAL_ID": "t5",
            "HC_TERMINAL_SOCKET": str(self.home / "core.sock"),
            "HC_SESSION": "hooktest",
            "HERDR_CORE_BIN": str(self.fake_hc),
            "ORKEST_TEST_ALLOW_HC": "1",
        }
        fast.run_mailbox_hook(
            {"session_id": session, "hook_event_name": "SessionStart", "cwd": str(self.home), "model": "sonnet-4"},
            harness="claude",
            base=self.base,
            cwd=self.home,
            allow_herdr=True,
            env=env,
        )
        stored = mailbox.load(mailbox.peer_path(self.base, session))
        self.assertEqual(stored["hcTerminalId"], "t5")
        self.assertEqual(stored["hcSession"], "hooktest")

        # Subagent must not inherit hcTerminalId.
        fast.run_mailbox_hook(
            {
                "session_id": session,
                "hook_event_name": "SubagentStart",
                "agent_id": "child-1",
                "agent_type": "research",
                "cwd": str(self.home),
            },
            harness="claude",
            event="SubagentStart",
            base=self.base,
            cwd=self.home,
            allow_herdr=True,
            env=env,
        )
        sub = mailbox.load(mailbox.peer_path(self.base, "subagent-child-1"))
        self.assertIsNone(sub.get("hcTerminalId"))


if __name__ == "__main__":
    unittest.main()

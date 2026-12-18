"""Observable wake behavior: native idle activation, busy deferral and durable fallback."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

TESTS = Path(__file__).resolve().parent
SCRIPTS = Path(__file__).resolve().parents[3] / "src/py"
for _path in (TESTS, SCRIPTS):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))
import mailbox_mcp  # noqa: E402
import mailbox_wake  # noqa: E402
import peer_mailbox  # noqa: E402
from _ork_fast_test_helpers import run_mailbox_hook  # noqa: E402


class NativeQueue:
    def __init__(self, state="idle", loaded=True, race=False):
        self.state = state
        self.loaded = loaded
        self.race = race
        self.pending = []
        self.started = []

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def request(self, method, params):
        if method == "thread/loaded/list":
            return {"data": ["target"] if self.loaded else [], "nextCursor": None}
        if method == "thread/queue/list":
            return {"data": self.pending, "nextCursor": None}
        if method == "thread/read":
            return {"thread": {"status": {"type": self.state}}}
        if method == "thread/queue/add":
            self.pending.append(params)
            if not self.race:
                self.started.append(self.pending.pop(0))
                self.state = "active"
            return {"queuedSubmission": {"id": "queue-1"}}
        raise AssertionError(f"Unexpected native operation: {method}")


class AgyServer:
    """A loopback stand-in for the Antigravity language server."""

    def __init__(self, status="CASCADE_RUN_STATUS_IDLE", trajectory=None):
        self.status = status
        self.trajectory = trajectory
        self.calls = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outer.calls.append((self.path.rsplit("/", 1)[-1], self.headers.get("x-codeium-csrf-token"), body))
                if self.path.endswith("GetCascadeTrajectory"):
                    reply = {"status": outer.status}
                    if outer.trajectory is not None:
                        reply["trajectory"] = outer.trajectory
                else:
                    reply = {}
                data = json.dumps(reply).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *_args):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.address = f"127.0.0.1:{self.server.server_port}"

    def __enter__(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *_args):
        self.server.shutdown()
        self.server.server_close()

    def sends(self):
        return [call for call in self.calls if call[0] == "SendUserCascadeMessage"]


class AntigravityWakeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name) / "mailbox-v1"
        self.sender = peer_mailbox.register(self.base, session="sender", harness="codex", cwd=str(SCRIPTS))
        self.target = peer_mailbox.register(self.base, session="agy-target", harness="gemini", cwd=str(SCRIPTS))

    def control(self, address, token="tok"):
        path = self.base / "wakes" / peer_mailbox.session_key("agy-target") / "agy-control.json"
        peer_mailbox.write(path, {"lsAddress": address, "csrfToken": token})

    def mail(self, key):
        return peer_mailbox.send(self.base, sender=self.sender, to="agy-target", text=key)

    def test_idle_session_is_woken_once_through_the_native_queue(self):
        with AgyServer() as server:
            self.control(server.address)
            self.mail("zero")
            self.mail("one")
            ids = [m["id"] for m in peer_mailbox.incoming(self.base, "agy-target")]
            result = mailbox_wake.wake(self.target, ids[0], base=self.base)
            again = mailbox_wake.wake(self.target, ids[1], base=self.base)
        self.assertEqual(result["status"], "scheduled")
        self.assertEqual(again["status"], "scheduled")
        sends = server.sends()
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0][1], "tok")
        self.assertEqual(sends[0][2]["cascadeId"], "agy-target")
        self.assertEqual(sends[0][2]["deliveryStrategy"], "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE")
        self.assertFalse(sends[0][2]["blocking"])
        self.assertIn(ids[0], sends[0][2]["items"][0]["text"])

    def test_idle_session_wake_preserves_cascade_config_and_agent_spec(self):
        user_config = {"plannerConfig": {"planModel": "MODEL_PLACEHOLDER_M418"}}
        agent_spec = {"builtinAgent": {"defaultAgent": {"surface": "AGENT_SURFACE_CLI"}}}
        trajectory = {
            "steps": [
                {"userInput": {"userConfig": user_config, "userAgentSpec": agent_spec}},
                {"userInput": {"lastUserConfig": user_config}},
            ],
        }
        with AgyServer(trajectory=trajectory) as server:
            self.control(server.address)
            self.mail("wake-with-config")
            message_id = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
            result = mailbox_wake.wake(self.target, message_id, base=self.base)
        self.assertEqual(result["status"], "scheduled")
        sends = server.sends()
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0][2]["cascadeConfig"], user_config)
        self.assertEqual(sends[0][2]["customAgentSpec"], agent_spec)

    def test_idle_session_wake_forwards_non_empty_user_config_without_plan_model(self):
        non_plan_config = {"requestedModel": "gemini-pro-orchestrator", "plannerConfig": {}}
        trajectory = {
            "steps": [
                {"userInput": {"userConfig": {}}},
                {"userInput": {"lastUserConfig": non_plan_config}},
            ],
        }
        with AgyServer(trajectory=trajectory) as server:
            self.control(server.address)
            self.mail("wake-orchestrator-config")
            message_id = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
            result = mailbox_wake.wake(self.target, message_id, base=self.base)
        self.assertEqual(result["status"], "scheduled")
        sends = server.sends()
        self.assertEqual(len(sends), 1)
        self.assertEqual(sends[0][2]["cascadeConfig"], non_plan_config)

    def test_empty_orchestrator_workspace_keeps_the_cli_project_through_idle_wake(self):
        project = self.base.parent / "project"
        hooks = self.base.parent / "global-hooks"
        project.mkdir()
        hooks.mkdir()
        program = self.base.parent / "agy"
        if sys.platform == "darwin":
            # macOS can kill relocated platform executables before lsof can observe their cwd.
            subprocess.run(
                ["cc", "-x", "c", "-", "-o", str(program)],
                input=b"#include <unistd.h>\nint main(void) { sleep(30); return 0; }\n",
                check=True,
            )
        else:
            shutil.copyfile(shutil.which("sleep") or "/bin/sleep", program)
        program.chmod(0o700)
        process = subprocess.Popen([str(program), "30"], cwd=project)
        try:

            def hook(event, **fields):
                return run_mailbox_hook(
                    {
                        "conversationId": "cold-orchestrator",
                        "modelName": "Orchestrator (Neon)",
                        "cwd": "",
                        "workspacePaths": [],
                        **fields,
                    },
                    harness="gemini",
                    event=event,
                    base=self.base,
                    cwd=hooks,
                    pid=process.pid,
                )

            hook("SessionStart")
            hook("Stop", fullyIdle=True)
            peer = peer_mailbox.load(peer_mailbox.peer_path(self.base, "cold-orchestrator"))
            self.assertEqual(Path(peer["cwd"]).resolve(), project.resolve())
            sender = peer_mailbox.register(
                self.base, session="same-project-sender", harness="codex", cwd=str(project.resolve())
            )
            peer_mailbox.send(self.base, sender=sender, to=peer["name"], text="workspace delivery")
            output = hook("PreInvocation", cwd=str(project.resolve()), invocationNum=1)
            self.assertIn("workspace delivery", json.dumps(output))
            self.assertEqual(peer_mailbox.incoming(self.base, peer["session"]), [])
        finally:
            process.terminate()
            process.wait(timeout=5)

    def test_queued_wake_never_confirms_a_workspace_trust_dialog(self):
        menu = "Do you trust the contents of this project?\n> Yes, I trust this folder\n  No, exit\n  enter Confirm\n"
        for text, gated in [(menu, True), ("READY\n> ", False), (menu + "a\nb\nc\nd\n>", False)]:
            with (
                self.subTest(text=text),
                patch.object(
                    mailbox_wake.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, text)
                ) as run,
            ):
                self.assertEqual(bool(mailbox_wake.agy_terminal_gate(["inspect"])), gated)
                self.assertEqual(run.call_args.args[0], ["inspect"])

    def test_busy_session_keeps_mail_for_the_stop_hook(self):
        with AgyServer("CASCADE_RUN_STATUS_RUNNING") as server:
            self.control(server.address)
            self.mail("busy")
            message = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
            result = mailbox_wake.wake(self.target, message, base=self.base)
        self.assertEqual(result["status"], "queued")
        self.assertEqual(server.sends(), [])

    def test_unusable_control_endpoints_leave_mail_queued(self):
        self.mail("x")
        message = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
        self.assertEqual(mailbox_wake.wake(self.target, message, base=self.base)["status"], "unavailable")
        self.control("example.com:80")
        self.assertEqual(mailbox_wake.wake(self.target, message, base=self.base)["status"], "unavailable")
        self.control("127.0.0.1:1")
        self.assertEqual(mailbox_wake.wake(self.target, message, base=self.base)["status"], "unavailable")
        self.assertEqual(len(peer_mailbox.incoming(self.base, "agy-target")), 1)

    def marker(self, message_id, requested_at):
        path = self.base / "wakes" / peer_mailbox.session_key("agy-target") / "agy-wake.json"
        peer_mailbox.write(path, {"id": message_id, "requestedAt": requested_at})

    def test_a_stale_or_future_notice_for_the_same_message_no_longer_blocks_a_wake(self):
        with AgyServer() as server:
            self.control(server.address)
            self.mail("x")
            message = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
            self.marker(message, "2000-01-01T00:00:00Z")
            stale = mailbox_wake.wake(self.target, message, base=self.base)
            again = mailbox_wake.wake(self.target, message, base=self.base)  # a fresh notice still deduplicates
            self.marker(message, "2099-01-01T00:00:00Z")
            future = mailbox_wake.wake(self.target, message, base=self.base)
        self.assertEqual((stale["status"], stale["phase"]), ("scheduled", "submitted"))
        self.assertEqual(again["status"], "scheduled")
        self.assertEqual(future["status"], "scheduled")
        self.assertEqual(len(server.sends()), 2)  # the stale one and the future-dated one, not the fresh repeat

    def test_a_notice_still_in_the_native_queue_is_not_resubmitted_once_its_marker_ages(self):
        trajectory = {"steps": [{"userInput": {}}]}
        with AgyServer(trajectory=trajectory) as server:
            self.control(server.address)
            self.mail("x")
            message = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
            first = mailbox_wake.wake(self.target, message, base=self.base, retry=True)
            path = self.base / "wakes" / peer_mailbox.session_key("agy-target") / "agy-wake.json"
            peer_mailbox.write(path, {**peer_mailbox.load(path), "requestedAt": "2000-01-01T00:00:00Z"})
            held = mailbox_wake.wake(self.target, message, base=self.base, retry=True)  # no turn has run
            trajectory["steps"].append({"userInput": {}})  # a turn ran and the mail is still unread
            resent = mailbox_wake.wake(self.target, message, base=self.base, retry=True)
        self.assertEqual([first["status"], held["status"], resent["status"]], ["scheduled"] * 3)
        self.assertEqual(len(server.sends()), 2)

    def test_wake_health_reports_the_route_without_sending(self):
        missing = mailbox_wake.wake_health(self.target, base=self.base)
        self.assertFalse(missing["wakeable"])
        self.assertIn("attach-wake-route", missing["repair"])
        with AgyServer() as server:
            self.control(server.address)
            listening = mailbox_wake.wake_health(self.target, base=self.base)
        self.assertEqual((listening["route"], listening["wakeable"]), ("agy-control", True))
        self.assertEqual(server.calls, [])
        self.control("127.0.0.1:1")
        self.assertIn("not listening", mailbox_wake.wake_health(self.target, base=self.base)["reason"])
        self.control("example.com:80")
        self.assertIn("not loopback", mailbox_wake.wake_health(self.target, base=self.base)["reason"])

    def test_attach_wake_route_records_only_this_shells_own_loopback_endpoint(self):
        control = self.base / "wakes" / peer_mailbox.session_key("agy-target") / "agy-control.json"
        shell = {
            "ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:4555",
            "ANTIGRAVITY_CSRF_TOKEN": "secret",
            "ANTIGRAVITY_CONVERSATION_ID": "agy-target",
        }
        with patch.dict("os.environ", {}, clear=True), self.assertRaises(peer_mailbox.MailboxError):
            peer_mailbox.attach_wake_route(self.base, self.target)
        with patch.dict("os.environ", {**shell, "ANTIGRAVITY_CONVERSATION_ID": "another"}, clear=True):
            with self.assertRaises(peer_mailbox.MailboxError):
                peer_mailbox.attach_wake_route(self.base, self.target)
        with patch.dict("os.environ", {**shell, "ANTIGRAVITY_LS_ADDRESS": "example.com:80"}, clear=True):
            with self.assertRaises(peer_mailbox.MailboxError):
                peer_mailbox.attach_wake_route(self.base, self.target)
        self.assertFalse(control.exists())
        with patch.dict("os.environ", shell, clear=True):
            result = peer_mailbox.attach_wake_route(self.base, self.target)
        self.assertEqual(result["route"], "agy-control")
        self.assertNotIn("secret", json.dumps(result))
        self.assertEqual(peer_mailbox.load(control)["lsAddress"], "127.0.0.1:4555")
        self.assertEqual(control.stat().st_mode & 0o777, 0o600)

    def test_session_start_tells_a_conversation_without_a_route_how_to_attach_once(self):
        payload = {"conversationId": "agy-target", "workspacePaths": [str(SCRIPTS)]}
        clean_env = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", "")}
        first = run_mailbox_hook(
            payload, harness="gemini", event="SessionStart", base=self.base, pid=None, env=clean_env
        )
        self.control("127.0.0.1:4555")
        routed = run_mailbox_hook(
            payload, harness="gemini", event="SessionStart", base=self.base, pid=None, env=clean_env
        )
        self.assertIn("attach-wake-route", first["injectSteps"][0]["ephemeralMessage"])
        self.assertNotIn("attach-wake-route", json.dumps(routed))

    def test_a_shell_naming_no_conversation_records_nothing_for_any_session(self):
        endpoint = {"ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:4555", "ANTIGRAVITY_CSRF_TOKEN": "secret"}
        store = Path(self.temporary.name) / "cli"
        with patch.dict("os.environ", {**endpoint, "AGENT_EXECUTOR_HOME": str(store)}, clear=True):
            code = peer_mailbox.main(["attach-wake-route", "--session", "unverified", "--harness", "gemini"])
            peer_mailbox.register(store / "mailbox-v1", session="plain", harness="gemini", cwd=str(SCRIPTS))
        self.assertNotEqual(code, 0)
        self.assertFalse(peer_mailbox.peer_path(store / "mailbox-v1", "unverified").exists())
        self.assertEqual(list((store / "mailbox-v1").glob("wakes/*/agy-control.json")), [])

    def test_stream_json_listener_sessions_still_use_the_listener(self):
        self.mail("x")
        message = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
        with patch(
            "mailbox_listener.request_wake", return_value={"status": "scheduled", "reason": "listener"}
        ) as listener:
            peer_mailbox.annotate(self.base, "agy-target", listener={"adapter": "stream-json", "pid": 1})
            result = mailbox_wake.wake(self.target, message, base=self.base)
        self.assertEqual(result["reason"], "listener")
        listener.assert_called_once()

    def test_stale_queued_wake_notification_tells_agent_message_was_already_read(self):
        self.mail("handle this during subagent turn")
        message_id = peer_mailbox.incoming(self.base, "agy-target")[0]["id"]
        transcript = Path(self.temporary.name) / "transcript.jsonl"
        payload = {
            "conversationId": "agy-target",
            "workspacePaths": [str(SCRIPTS)],
            "invocationNum": 1,
            "transcriptPath": str(transcript),
        }
        clean_env = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", "")}
        first = run_mailbox_hook(
            payload, harness="gemini", event="PreInvocation", base=self.base, pid=None, env=clean_env
        )
        run_mailbox_hook(
            {**payload, "terminationReason": "NO_TOOL_CALL"},
            harness="gemini",
            event="Stop",
            base=self.base,
            pid=None,
            env=clean_env,
        )
        transcript.write_text(
            json.dumps(
                {
                    "type": "USER_INPUT",
                    "content": f"<USER_REQUEST>\n{mailbox_wake.notification(message_id)}\n</USER_REQUEST>",
                }
            )
            + "\n"
        )
        popped = run_mailbox_hook(
            payload, harness="gemini", event="PreInvocation", base=self.base, pid=None, env=clean_env
        )
        self.assertIn("handle this during subagent turn", first["injectSteps"][0]["ephemeralMessage"])
        self.assertIn(
            f"Mailbox notification ({message_id}) was already delivered and marked read",
            popped["injectSteps"][0]["ephemeralMessage"],
        )
        self.assertIn("Do not call inbox or ack—finish immediately.", popped["injectSteps"][0]["ephemeralMessage"])


class MailboxWakeTests(unittest.TestCase):
    def test_codex_wakes_reach_the_recipients_own_profile_daemon(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            sender_home, recipient_home = Path(temporary) / "codex-a", Path(temporary) / "codex-b"
            sender_home.mkdir()
            recipient_home.mkdir()
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(
                base, session="target", harness="codex", cwd=str(SCRIPTS), account=str(recipient_home)
            )
            opened = []

            def socket_for(path):
                opened.append(Path(path))
                return NativeQueue()

            with (
                patch.dict("os.environ", {"CODEX_HOME": str(sender_home)}),
                patch.object(mailbox_wake, "CodexSocket", side_effect=socket_for),
            ):
                result = peer_mailbox.send(base, sender=sender, to="target", text="hi", wake=True)
        self.assertEqual(result["wake"]["status"], "scheduled")
        self.assertEqual(opened, [recipient_home / mailbox_wake.CODEX_CONTROL_SOCKET])

    def test_a_recorded_codex_home_that_is_gone_never_falls_back_to_the_senders(self):
        with patch.dict("os.environ", {"CODEX_HOME": "/sender/profile"}):
            gone = mailbox_wake.codex_home({"accountHome": "/removed/profile"})
            unrecorded = mailbox_wake.codex_home({})
        self.assertEqual(gone, Path("/removed/profile"))
        self.assertEqual(unrecorded, Path("/sender/profile"))

    def test_a_transport_failure_after_connecting_is_unknown_not_unsent(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            with patch.object(mailbox_wake, "CodexSocket", side_effect=TimeoutError("read timed out")):
                timed_out = peer_mailbox.send(base, sender=sender, to="target", text="a", wake=True)["wake"]
            with patch.object(mailbox_wake, "CodexSocket", side_effect=ConnectionRefusedError()):
                refused = peer_mailbox.send(base, sender=sender, to="target", text="b", wake=True)["wake"]
        self.assertEqual((timed_out["status"], timed_out["phase"]), ("unavailable", "unknown"))
        self.assertEqual((refused["status"], refused["phase"]), ("unavailable", "not-sent"))

    def test_wake_results_say_what_they_prove(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="other", harness="unknown", cwd=str(SCRIPTS))
            with patch.object(mailbox_wake, "CodexSocket", return_value=NativeQueue()):
                submitted = peer_mailbox.send(base, sender=sender, to="target", text="a", wake=True)["wake"]
            with patch.object(mailbox_wake, "CodexSocket", return_value=NativeQueue(state="active")):
                busy = peer_mailbox.send(base, sender=sender, to="target", text="b", wake=True)["wake"]
            unsupported = peer_mailbox.send(base, sender=sender, to="other", text="c", wake=True)["wake"]
        self.assertEqual((submitted["status"], submitted["phase"]), ("scheduled", "submitted"))
        self.assertEqual((busy["status"], busy["phase"]), ("queued", "not-sent"))
        self.assertEqual((unsupported["status"], unsupported["phase"]), ("unsupported", "not-sent"))

    def test_antigravity_presence_follows_its_agy_process(self):
        chain = {100: "200 zsh", 200: "300 /opt/antigravity/bin/agy", 300: "1 launchd"}

        def ps(command, **_kwargs):
            return subprocess.CompletedProcess(command, 0, stdout=chain.get(int(command[-1]), ""), stderr="")

        with patch.object(peer_mailbox.subprocess, "run", side_effect=ps):
            self.assertEqual(peer_mailbox.harness_pid("gemini", start=100), 200)
            self.assertEqual(peer_mailbox.harness_pid("codex", start=100), 100)  # no codex above: the start

    def test_claude_records_are_read_from_the_recipients_profile_first(self):
        with tempfile.TemporaryDirectory() as temporary:
            profile = Path(temporary) / "claude-profile"
            (profile / "sessions").mkdir(parents=True)
            target = {"session": "s", "harness": "claude", "accountHome": str(profile)}
            self.assertEqual(mailbox_wake.claude_session_dirs(target)[0], profile / "sessions")
            base = Path(temporary) / "mailbox"
            peer_mailbox.register(base, session="s", harness="claude", cwd=str(SCRIPTS))
            with patch.object(mailbox_wake, "claude_session_dirs", return_value=[profile / "sessions"]):
                health = mailbox_wake.wake_health(target, base=base)
        self.assertEqual((health["route"], health["wakeable"]), ("claude-socket", False))
        self.assertIn("listen --engine claude", health["repair"])

    def test_burst_requests_share_one_pending_turn_and_all_mail_is_delivered(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            native = NativeQueue(race=True)
            with patch.object(mailbox_wake, "CodexSocket", return_value=native):
                with ThreadPoolExecutor(max_workers=4) as pool:
                    results = list(
                        pool.map(
                            lambda i: peer_mailbox.send(
                                base, sender=sender, to="target", text=f"Request {i}", wake=True
                            ),
                            range(4),
                        )
                    )
            self.assertEqual([r["wake"]["status"] for r in results], ["scheduled"] * 4)
            self.assertEqual(len(native.pending), 1)
            self.assertEqual(native.pending[0]["threadId"], "target")
            self.assertEqual(
                sorted(m["text"] for m in peer_mailbox.take(base, "target")),
                ["Request 0", "Request 1", "Request 2", "Request 3"],
            )
            native.pending.clear()
            with patch.object(mailbox_wake, "CodexSocket", return_value=native):
                later = peer_mailbox.send(base, sender=sender, to="target", text="Next request", wake=True)
            self.assertEqual(later["wake"]["status"], "scheduled")
            self.assertEqual(len(native.pending), 1)
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["Next request"])

    def test_consumed_mail_does_not_wake_but_a_new_request_does(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            target = peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            old = peer_mailbox.send(base, sender=sender, to="target", text="Already handled")
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["Already handled"])
            native = NativeQueue(race=True)
            with patch.object(mailbox_wake, "CodexSocket", return_value=native):
                result = mailbox_wake.wake(target, old["id"], base=base)
                self.assertEqual(result["status"], "queued")
                self.assertEqual(native.pending, [])
                peer_mailbox.send(base, sender=sender, to="target", text="New question", wake=True)
            self.assertEqual(len(native.pending), 1)
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["New question"])

    def test_mail_consumed_during_queue_inspection_does_not_schedule_a_turn(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            native = NativeQueue(race=True)
            original = native.request
            delivered = []

            def request(method, params):
                if method == "thread/queue/list":
                    delivered.extend(peer_mailbox.take(base, "target"))
                return original(method, params)

            native.request = request
            with patch.object(mailbox_wake, "CodexSocket", return_value=native):
                result = peer_mailbox.send(base, sender=sender, to="target", text="Question", wake=True)
            self.assertEqual(result["wake"]["status"], "queued")
            self.assertEqual(native.pending, [])
            self.assertEqual([m["text"] for m in delivered], ["Question"])

    def test_pending_codex_wake_on_later_page_is_reused(self):
        native = NativeQueue(race=True)
        original = native.request

        def request(method, params):
            if method == "thread/queue/list":
                if params["cursor"] is None:
                    return {"data": [{"clientUserMessageId": "user-prompt"}], "nextCursor": "page-2"}
                self.assertEqual(params["cursor"], "page-2")
                return {"data": [{"clientUserMessageId": "peer-mailbox-previous"}], "nextCursor": None}
            return original(method, params)

        native.request = request
        with patch.object(mailbox_wake, "CodexSocket", return_value=native):
            result = mailbox_wake.wake_codex({"session": "target"}, "new")
        self.assertEqual(result, {"status": "scheduled", "reason": "mailbox wake already queued for this recipient"})
        self.assertEqual(native.pending, [])

    def test_opencode_burst_reuses_pending_wake_and_delivers_all_mail(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="ses_target", harness="opencode", cwd=str(SCRIPTS))
            pending = []

            def api(command, **_kwargs):
                if command[2] == "GET":
                    return type("Result", (), {"returncode": 0, "stdout": json.dumps({"data": pending})})()
                pending.append(json.loads(command[-1]))
                return type("Result", (), {"returncode": 0})()

            with patch.object(mailbox_wake.subprocess, "run", side_effect=api):
                with ThreadPoolExecutor(max_workers=3) as pool:
                    results = list(
                        pool.map(
                            lambda i: peer_mailbox.send(
                                base, sender=sender, to="ses_target", text=f"Question {i}", wake=True
                            ),
                            range(3),
                        )
                    )
            self.assertEqual([r["wake"]["status"] for r in results], ["scheduled"] * 3)
            self.assertEqual(len(pending), 1)
            self.assertEqual(pending[0]["delivery"], "queue")
            self.assertEqual(
                sorted(m["text"] for m in peer_mailbox.take(base, "ses_target")),
                ["Question 0", "Question 1", "Question 2"],
            )

    def test_queue_inspection_failure_retains_mail_without_scheduling(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            native = NativeQueue(race=True)
            original = native.request

            def request(method, params):
                if method == "thread/queue/list":
                    raise mailbox_wake.ControlError("unsupported")
                return original(method, params)

            native.request = request
            with patch.object(mailbox_wake, "CodexSocket", return_value=native):
                result = peer_mailbox.send(base, sender=sender, to="target", text="Keep this", wake=True)
            self.assertEqual(result["wake"]["status"], "unavailable")
            self.assertEqual(native.pending, [])
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["Keep this"])

    def test_recipient_starting_during_inspection_keeps_mail_for_the_active_turn(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            native = NativeQueue(race=True)
            original = native.request

            def request(method, params):
                if method == "thread/queue/list":
                    native.state = "active"
                return original(method, params)

            native.request = request
            with patch.object(mailbox_wake, "CodexSocket", return_value=native):
                result = peer_mailbox.send(base, sender=sender, to="target", text="Active turn request", wake=True)
            self.assertEqual(result["wake"]["status"], "queued")
            self.assertEqual(native.pending, [])
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["Active turn request"])

    def test_malformed_queue_results_leave_mail_deliverable(self):
        for harness, session, field in [("codex", "target", "clientUserMessageId"), ("opencode", "ses_target", "id")]:
            for data in [None, [{}], [{field: None}]]:
                with self.subTest(harness=harness, data=data), tempfile.TemporaryDirectory() as temporary:
                    base = Path(temporary)
                    sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
                    peer_mailbox.register(base, session=session, harness=harness, cwd=str(SCRIPTS))
                    native = NativeQueue(race=True)
                    original = native.request

                    def request(method, params, data=data, original=original):
                        if method == "thread/queue/list":
                            return {"data": data, "nextCursor": None}
                        return original(method, params)

                    native.request = request
                    response = type("Result", (), {"returncode": 0, "stdout": json.dumps({"data": data})})()
                    with (
                        patch.object(mailbox_wake, "CodexSocket", return_value=native),
                        patch.object(mailbox_wake.subprocess, "run", return_value=response),
                    ):
                        result = peer_mailbox.send(base, sender=sender, to=session, text="Retained question", wake=True)
                    self.assertEqual(result["wake"]["status"], "unavailable")
                    self.assertEqual(native.pending, [])
                    self.assertEqual([m["text"] for m in peer_mailbox.take(base, session)], ["Retained question"])

    def test_explicit_cross_project_delivery_uses_normal_wake_and_inbox(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=temporary)
            with patch.object(mailbox_wake, "CodexSocket", return_value=NativeQueue()):
                sent = peer_mailbox.send(
                    base, sender=sender, to="target", text="Coordination request", scope="cross-project", wake=True
                )
            self.assertEqual(sent["wake"]["status"], "scheduled")
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["Coordination request"])

    def test_idle_receiver_starts_existing_thread_without_policy_or_model_overrides(self):
        native = NativeQueue()
        with patch.object(mailbox_wake, "CodexSocket", return_value=native):
            outcome = mailbox_wake.wake_codex({"harness": "codex", "session": "target"}, "hello-1")
        self.assertEqual(outcome["status"], "scheduled")
        self.assertEqual(native.started[0]["threadId"], "target")
        self.assertEqual(native.started[0]["clientUserMessageId"], "peer-mailbox-hello-1")
        self.assertEqual(set(native.started[0]), {"threadId", "clientUserMessageId", "input"})
        self.assertIn("not the user", native.started[0]["input"][0]["text"])

    def test_busy_receiver_defers_and_idle_receiver_activates(self):
        native = NativeQueue(state="active")
        with patch.object(mailbox_wake, "CodexSocket", return_value=native):
            self.assertEqual(
                mailbox_wake.wake_codex({"harness": "codex", "session": "target"}, "one")["status"], "queued"
            )
            self.assertEqual(native.pending, [])
            self.assertEqual(native.started, [])
            native.state = "idle"
            self.assertEqual(
                mailbox_wake.wake_codex({"harness": "codex", "session": "target"}, "two")["status"], "scheduled"
            )
        self.assertEqual(native.started[0]["clientUserMessageId"], "peer-mailbox-two")

    def test_busy_race_is_owned_by_native_queue_admission(self):
        native = NativeQueue(race=True)
        with patch.object(mailbox_wake, "CodexSocket", return_value=native):
            outcome = mailbox_wake.wake_codex({"harness": "codex", "session": "target"}, "one")
        self.assertEqual(outcome["status"], "scheduled")
        self.assertEqual(native.pending[0]["threadId"], "target")

    def test_missing_loaded_session_never_resumes_a_second_copy(self):
        native = NativeQueue(loaded=False)
        with patch.object(mailbox_wake, "CodexSocket", return_value=native):
            self.assertEqual(
                mailbox_wake.wake_codex({"harness": "codex", "session": "target"}, "one")["status"], "unavailable"
            )

    def test_unavailable_wake_does_not_lose_mail_and_quiet_delivery_skips_activation(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="target", harness="codex", cwd=str(SCRIPTS))
            with patch.object(mailbox_wake, "CodexSocket", side_effect=OSError("offline")):
                sent = peer_mailbox.send(base, sender=sender, to="target", text="Please review", wake=True)
                quiet = peer_mailbox.send(base, sender=sender, to="target", text="For later", wake=False)
            self.assertEqual(sent["wake"]["status"], "unavailable")
            self.assertNotIn("wake", quiet)
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["Please review", "For later"])

    def test_opencode_uses_durable_queue_admission(self):
        def accept(command, **_kwargs):
            if command[2] == "GET":
                return type("Result", (), {"returncode": 0, "stdout": '{"data": []}'})()
            self.assertEqual(command[:4], ["opencode", "api", "POST", "/api/session/ses_target/prompt"])
            body = json.loads(command[-1])
            self.assertEqual(body["delivery"], "queue")
            self.assertEqual(body["resume"], True)
            self.assertEqual(body["id"], "msg_mailbox_hello_1")
            return type("Result", (), {"returncode": 0})()

        with patch.object(mailbox_wake.subprocess, "run", side_effect=accept):
            self.assertEqual(
                mailbox_wake.wake_opencode({"harness": "opencode", "session": "ses_target"}, "hello-1")["status"],
                "scheduled",
            )

    def test_mcp_sender_can_choose_quiet_delivery(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            peer_mailbox.register(base, session="target", harness="gemini", cwd=str(SCRIPTS))
            server = mailbox_mcp.Server(base=base, environ={})
            server.harness = "codex"
            loud = json.loads(server.call("send", {"to": "target", "text": "hello"}, {"sessionId": "sender"}))
            quiet = json.loads(
                server.call("send", {"to": "target", "text": "later", "wake": False}, {"sessionId": "sender"})
            )
            self.assertEqual(loud["wake"]["status"], "unavailable")
            self.assertNotIn("wake", quiet)
            self.assertEqual([m["text"] for m in peer_mailbox.take(base, "target")], ["hello", "later"])

    def test_claude_interactive_session_wakes_over_local_uds_and_defers_when_busy(self):
        import hashlib
        import os
        import socket

        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            config_dir = Path(temporary) / "claude-config"
            sessions_dir = config_dir / "sessions"
            sessions_dir.mkdir(parents=True)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            target = peer_mailbox.register(
                base, session="claude-interactive", harness="claude", cwd=str(SCRIPTS), pid=os.getpid()
            )
            sock_path = Path(f"/tmp/cc-wake-test-{os.getpid()}.sock")
            sock_path.unlink(missing_ok=True)
            received: list[str] = []
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.bind(str(sock_path))
            server.listen(4)

            def accept_loop():
                while True:
                    try:
                        conn, _ = server.accept()
                    except OSError:
                        break
                    with conn:
                        received.append(conn.recv(8192).decode("utf-8"))
                        received_event.set()

            received_event = threading.Event()
            thread = threading.Thread(target=accept_loop, daemon=True)
            thread.start()
            try:
                canonical = os.path.abspath(str(sock_path))
                digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
                token = "a" * 32
                peer_mailbox.write(
                    sessions_dir / f"{os.getpid()}.{digest}.key",
                    {"peerToken": token, "pidDomain": "darwin"},
                )
                meta_path = sessions_dir / f"{os.getpid()}.json"
                peer_mailbox.write(
                    meta_path,
                    {
                        "pid": os.getpid(),
                        "sessionId": "claude-interactive",
                        "messagingSocketPath": str(sock_path),
                        "status": "idle",
                    },
                )
                with patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(config_dir)}):
                    first = peer_mailbox.send(base, sender=sender, to="claude-interactive", text="one", wake=True)
                    second = peer_mailbox.send(base, sender=sender, to="claude-interactive", text="two", wake=True)
                    self.assertEqual(first["wake"]["status"], "scheduled")
                    self.assertEqual(second["wake"]["status"], "scheduled")
                    self.assertTrue(received_event.wait(1.0))
                    self.assertEqual(len(received), 1)
                    lines = [json.loads(line) for line in received[0].splitlines()]
                    self.assertEqual(lines[0], {"type": "auth", "token": token})
                    self.assertEqual(lines[1]["type"], "user")
                    self.assertEqual(lines[1]["session_id"], "claude-interactive")
                    self.assertIn(first["id"], lines[1]["message"]["content"])
                    peer_mailbox.write(
                        meta_path,
                        {
                            "pid": os.getpid(),
                            "sessionId": "claude-interactive",
                            "messagingSocketPath": str(sock_path),
                            "status": "busy",
                        },
                    )
                    busy = mailbox_wake.wake(target, second["id"], base=base)
                    self.assertEqual(busy["status"], "queued")
                    # A Claude session in "waiting" status (e.g. waiting for input) is also wakeable.
                    peer_mailbox.write(
                        meta_path,
                        {
                            "pid": os.getpid(),
                            "sessionId": "claude-interactive",
                            "messagingSocketPath": str(sock_path),
                            "status": "waiting",
                        },
                    )
                    # Once a turn hook runs, the wake deduplication marker is cleared so a new wake can fire.
                    run_mailbox_hook(
                        {"hook_event_name": "Stop", "session_id": "claude-interactive", "cwd": str(SCRIPTS)},
                        harness="claude",
                        base=base,
                    )
                    received_event.clear()
                    third = peer_mailbox.send(base, sender=sender, to="claude-interactive", text="three", wake=True)
                    self.assertEqual(third["wake"]["status"], "scheduled")
                    self.assertTrue(received_event.wait(1.0))
                    self.assertEqual(len(received), 2)
            finally:
                server.close()
                sock_path.unlink(missing_ok=True)

    def test_post_stop_turn_ending_grace_waits_for_native_idle_and_stop_continuation_stays_busy(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(
                base, session="target", harness="codex", cwd=str(SCRIPTS), state="idle", cwd_source="hook"
            )
            native = NativeQueue(state="active")
            reads = 0
            original = native.request

            def request(method, params):
                nonlocal reads
                if method == "thread/read":
                    reads += 1
                    if reads >= 2:
                        native.state = "idle"
                return original(method, params)

            native.request = request
            with patch.object(mailbox_wake, "CodexSocket", return_value=native):
                sent = peer_mailbox.send(base, sender=sender, to="target", text="Right after Stop", wake=True)
            self.assertEqual(sent["wake"]["status"], "scheduled")
            self.assertGreaterEqual(reads, 2)

            # When Stop hook delivers unread mail and continues the turn, peer state remains busy.
            peer_mailbox.send(base, sender=sender, to="target", text="Continue turn", wake=False)
            out = run_mailbox_hook(
                {"hook_event_name": "Stop", "session_id": "target", "cwd": str(SCRIPTS)},
                harness="codex",
                base=base,
            )
            self.assertEqual(out["decision"], "block")
            after = peer_mailbox.load(peer_mailbox.peer_path(base, "target"))
            self.assertEqual(after["state"], "busy")

    def test_claude_session_in_shell_status_is_wakeable(self):
        import hashlib
        import os
        import socket

        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            config_dir = Path(temporary) / "claude-config"
            sessions_dir = config_dir / "sessions"
            sessions_dir.mkdir(parents=True)
            sender = peer_mailbox.register(base, session="sender", harness="gemini", cwd=str(SCRIPTS))
            peer_mailbox.register(base, session="claude-shell", harness="claude", cwd=str(SCRIPTS), pid=os.getpid())
            sock_path = Path(f"/tmp/cc-shell-test-{os.getpid()}.sock")
            sock_path.unlink(missing_ok=True)
            received: list[str] = []
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.bind(str(sock_path))
            server.listen(4)
            received_event = threading.Event()

            def accept_loop():
                while True:
                    try:
                        conn, _ = server.accept()
                    except OSError:
                        break
                    with conn:
                        received.append(conn.recv(8192).decode("utf-8"))
                        received_event.set()

            threading.Thread(target=accept_loop, daemon=True).start()
            try:
                canonical = os.path.abspath(str(sock_path))
                digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
                peer_mailbox.write(
                    sessions_dir / f"{os.getpid()}.{digest}.key",
                    {"peerToken": "b" * 32, "pidDomain": "darwin"},
                )
                peer_mailbox.write(
                    sessions_dir / f"{os.getpid()}.json",
                    {
                        "pid": os.getpid(),
                        "sessionId": "claude-shell",
                        "messagingSocketPath": str(sock_path),
                        "status": "shell",
                    },
                )
                with patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(config_dir)}):
                    sent = peer_mailbox.send(base, sender=sender, to="claude-shell", text="wake shell", wake=True)
                self.assertEqual(sent["wake"]["status"], "scheduled")
                self.assertTrue(received_event.wait(1.0))
                self.assertEqual(len(received), 1)
            finally:
                server.close()
                sock_path.unlink(missing_ok=True)

    def test_wake_terminal_pane_falls_back_to_herdr_and_tmux_when_primary_adapter_unavailable(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            sender = peer_mailbox.register(base, session="sender", harness="codex", cwd=str(SCRIPTS))
            target = peer_mailbox.register(
                base, session="claude-pane", harness="claude", cwd=str(SCRIPTS), state="idle"
            )
            peer_mailbox.annotate(
                base,
                "claude-pane",
                herdrPaneId="%42",
                herdrEndpoint="/tmp/orkest-herdr-test.sock",
                herdrBinary="/usr/bin/herdr",
                terminalServer="orkest-label-0123456789ab",
            )
            commands: list[list[str]] = []
            endpoints: list[str | None] = []

            def fake_herdr_run(cmd, **kwargs):
                commands.append(list(cmd))
                endpoints.append(kwargs.get("env", {}).get("HERDR_SOCKET_PATH"))
                if cmd[:3] == ["/usr/bin/herdr", "agent", "get"]:
                    agent = {"agent_status": "idle", "agent_session": {"kind": "id", "value": "claude-pane"}}
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps({"result": {"type": "agent_info", "agent": agent}}), stderr=""
                    )
                if cmd[:3] == ["/usr/bin/herdr", "agent", "prompt"]:
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="")

            with (
                patch.object(mailbox_wake, "claude_record", return_value=None),
                patch.object(mailbox_wake.shutil, "which", side_effect=lambda name: f"/usr/bin/{name}"),
                patch.object(mailbox_wake.subprocess, "run", side_effect=fake_herdr_run),
            ):
                sent = peer_mailbox.send(base, sender=sender, to="claude-pane", text="via herdr", wake=True)
            self.assertEqual(
                (sent["wake"]["status"], sent["wake"]["transport"], sent["wake"]["pane"], sent["wake"]["phase"]),
                ("scheduled", "herdr-pane", "%42", "submitted"),
            )
            self.assertEqual(commands[0], ["/usr/bin/herdr", "agent", "get", "%42"])
            self.assertEqual(commands[1][:4], ["/usr/bin/herdr", "agent", "prompt", "%42"])
            self.assertEqual(endpoints[:2], ["/tmp/orkest-herdr-test.sock"] * 2)

            # A busy Herdr agent must not be woken through an old tmux binding.
            commands.clear()

            def fake_tmux_run(cmd, **_kwargs):
                commands.append(list(cmd))
                if cmd[:3] == ["/usr/bin/herdr", "agent", "get"]:
                    agent = {"agent_status": "working", "agent_session": {"kind": "id", "value": "claude-pane"}}
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps({"result": {"type": "agent_info", "agent": agent}}), stderr=""
                    )
                if "list-panes" in cmd:
                    return subprocess.CompletedProcess(cmd, 0, stdout="%7\tclaude-pane\t0\n", stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with (
                patch.object(mailbox_wake, "claude_record", return_value=None),
                patch.object(mailbox_wake.shutil, "which", side_effect=lambda name: f"/usr/bin/{name}"),
                patch.object(mailbox_wake.subprocess, "run", side_effect=fake_tmux_run),
            ):
                busy = peer_mailbox.send(base, sender=sender, to=target["name"], text="busy herdr", wake=True)
            self.assertEqual(busy["wake"]["status"], "unavailable")
            self.assertEqual([cmd[1:3] for cmd in commands], [["agent", "get"]])

            # A peer running outside Herdr can still use its private tmux pane.
            peer_mailbox.annotate(base, "claude-pane", herdrPaneId=None, herdrEndpoint=None, herdrBinary=None)
            commands.clear()
            with (
                patch.object(mailbox_wake, "claude_record", return_value=None),
                patch.object(mailbox_wake.shutil, "which", side_effect=lambda name: f"/usr/bin/{name}"),
                patch.object(mailbox_wake.subprocess, "run", side_effect=fake_tmux_run),
            ):
                sent_tmux = peer_mailbox.send(base, sender=sender, to=target["name"], text="via tmux", wake=True)
            self.assertEqual(
                (
                    sent_tmux["wake"]["status"],
                    sent_tmux["wake"]["transport"],
                    sent_tmux["wake"]["pane"],
                    sent_tmux["wake"]["phase"],
                ),
                ("scheduled", "tmux-pane", "%7", "submitted"),
            )
            self.assertTrue(any("send-keys" in cmd and "-l" in cmd for cmd in commands))
            self.assertTrue(any("send-keys" in cmd and cmd[-1] == "Enter" for cmd in commands))

    def test_kiro_wake_preserves_a_draft_and_coalesces_mail_at_an_empty_prompt(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            subprocess.run(["git", "init", "-q", temporary], check=True)
            sender = peer_mailbox.register(base, session="sender", harness="codex", cwd=temporary)
            target = peer_mailbox.register(base, session="kiro-pane", harness="kiro", cwd=temporary, state="idle")
            peer_mailbox.annotate(base, "kiro-pane", cwdSource="hook", terminalServer="orkest-label-0123456789ab")
            screen = "› still writing a prompt\n"
            bound_session = "kiro-pane"
            submitted = []
            run = subprocess.run

            def fake_tmux(command, **kwargs):
                if command[0] != "tmux":
                    return run(command, **kwargs)
                match command[command.index("-L") + 2]:
                    case "list-panes":
                        output = f"%7\t{bound_session}\t0\n"
                    case "display-message":
                        output = "0\n"
                    case "capture-pane":
                        output = screen
                    case "send-keys":
                        if command[-1] == "Enter":
                            submitted.append(command[7])
                        output = ""
                    case _:
                        raise AssertionError(f"Unexpected terminal command {command}")
                return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")

            with (
                patch.object(mailbox_wake.shutil, "which", return_value="/usr/bin/tmux"),
                patch.object(mailbox_wake.subprocess, "run", side_effect=fake_tmux),
            ):
                draft = peer_mailbox.send(base, sender=sender, to=target["name"], text="while typing", wake=True)
                self.assertEqual((draft["wake"]["status"], draft["wake"]["phase"]), ("queued", "not-sent"))
                screen = "Trust All Tools\n› No, exit\n  Yes, I accept\n"
                consent = peer_mailbox.send(base, sender=sender, to=target["name"], text="at consent", wake=True)
                self.assertEqual(consent["wake"]["phase"], "not-sent")
                screen = "›  ask a question or describe a task ↵\n"
                bound_session = "another-session"
                reused = peer_mailbox.send(base, sender=sender, to=target["name"], text="wrong pane", wake=True)
                self.assertEqual(reused["wake"]["phase"], "not-sent")
                self.assertEqual(submitted, [])

                bound_session = "kiro-pane"
                sent = peer_mailbox.send(base, sender=sender, to=target["name"], text="while idle", wake=True)
                duplicate = peer_mailbox.send(
                    base, sender=sender, to=target["name"], text="already notified", wake=True
                )

            self.assertEqual(
                (sent["wake"]["status"], sent["wake"]["phase"], sent["wake"]["transport"]),
                ("scheduled", "submitted", "tmux-pane"),
            )
            self.assertEqual(duplicate["wake"]["phase"], "not-sent")
            self.assertEqual(len(submitted), 1)
            self.assertIn(sent["id"], submitted[0])
            self.assertEqual(len(peer_mailbox.incoming(base, "kiro-pane")), 5)

    def test_herdr_wake_refuses_reused_pane_and_does_not_retry_uncertain_prompt_in_tmux(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            target = peer_mailbox.register(base, session="claude-pane", harness="claude", cwd=temporary, state="idle")
            target = peer_mailbox.annotate(
                base,
                target["session"],
                herdrPaneId="w1:p2",
                herdrEndpoint="/tmp/target-herdr.sock",
                herdrBinary="/usr/bin/herdr",
                terminalServer="orkest-label-0123456789ab",
            )
            commands = []

            def wrong_agent(cmd, **kwargs):
                commands.append((list(cmd), kwargs.get("env", {}).get("HERDR_SOCKET_PATH")))
                if cmd[1:3] == ["agent", "get"]:
                    agent = {"agent_status": "idle", "agent_session": {"kind": "id", "value": "another-session"}}
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps({"result": {"type": "agent_info", "agent": agent}}), stderr=""
                    )
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="")

            with patch.object(mailbox_wake.subprocess, "run", side_effect=wrong_agent):
                self.assertIsNone(mailbox_wake.wake_terminal_pane(base, target, {"id": "notice-1"}))
            self.assertEqual(commands[0][1], "/tmp/target-herdr.sock")
            self.assertFalse(any(cmd[1:3] == ["agent", "prompt"] for cmd, _ in commands))

            commands.clear()

            def uncertain_prompt(cmd, **kwargs):
                commands.append(list(cmd))
                if cmd[1:3] == ["agent", "get"]:
                    agent = {"agent_status": "done", "agent_session": {"kind": "id", "value": "claude-pane"}}
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=json.dumps({"result": {"type": "agent_info", "agent": agent}}), stderr=""
                    )
                raise subprocess.TimeoutExpired(cmd, 3)

            with patch.object(mailbox_wake.subprocess, "run", side_effect=uncertain_prompt):
                result = mailbox_wake.wake_terminal_pane(base, target, {"id": "notice-1"})
            self.assertEqual(result["phase"], "unknown")
            self.assertEqual([cmd[1:3] for cmd in commands], [["agent", "get"], ["agent", "prompt"]])

    def test_mcp_tool_call_automatically_persists_agy_control_for_gemini_sessions(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary) / "mailbox-v1"
            peer_mailbox.register(base, session="agy-mcp-session", harness="gemini", cwd=str(SCRIPTS))
            server = mailbox_mcp.Server(base=base, stdio=False)
            server.harness = "gemini"
            env = {
                "ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:4666",
                "ANTIGRAVITY_CSRF_TOKEN": "mcp-csrf-tok",
            }
            with patch.dict("os.environ", env, clear=False):
                server.call("peers", {"session": "agy-mcp-session"}, {})
            control = peer_mailbox.load(
                base / "wakes" / peer_mailbox.session_key("agy-mcp-session") / "agy-control.json"
            )
            self.assertIsNotNone(control)
            self.assertEqual((control["lsAddress"], control["csrfToken"]), ("127.0.0.1:4666", "mcp-csrf-tok"))


if __name__ == "__main__":
    unittest.main()

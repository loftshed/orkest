"""Tests for Herdr Core wake transport, Herdr Desktop swarm toggle, and direct launcher."""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SRC_PY = Path(__file__).resolve().parents[3] / "src" / "py"
if str(SRC_PY) not in sys.path:
    sys.path.insert(0, str(SRC_PY))

import agent_statusline_tmux  # noqa: E402
import herdr_core_context  # noqa: E402
import herdr_core_swarm  # noqa: E402
import mailbox_wake  # noqa: E402
import peer_mailbox as mailbox  # noqa: E402
import room_store  # noqa: E402


class TestHerdrCoreWake(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name) / "mailbox-v1"
        self.base.mkdir(parents=True)

    def test_wake_hc_terminal_submits_when_idle_and_blocks_tmux_fallback(self) -> None:
        target = {
            "session": "s1",
            "harness": "claude",
            "state": "idle",
            "hcTerminalId": "t4",
            "hcSocket": "/tmp/core.sock",
            "hcSession": "default",
            "hcBinary": "/usr/bin/herdr-core",
            "terminalServer": "orkest-label-0123456789ab",
        }
        with (
            mock.patch.object(mailbox_wake, "claude_record", return_value=None),
            mock.patch.object(herdr_core_context, "hc_get", return_value={"state": "live", "status": "idle"}),
            mock.patch.object(herdr_core_context, "hc_send", return_value=(True, {"sent": True}, "")) as hc_send,
        ):
            res = mailbox_wake.wake_terminal_pane(self.base, target, {"id": "msg-1"})
        self.assertEqual(
            res,
            {"status": "scheduled", "transport": "herdr-core", "terminal": "t4", "phase": "submitted"},
        )
        hc_send.assert_called_once()
        self.assertEqual(hc_send.call_args.kwargs.get("if_status"), "idle")

    def test_wake_hc_terminal_reports_pre_submit_when_blocked_or_working(self) -> None:
        target = {
            "session": "s2",
            "harness": "codex",
            "state": "idle",
            "hcTerminalId": "t7",
            "hcBinary": "/usr/bin/herdr-core",
        }
        with mock.patch.object(herdr_core_context, "hc_get", return_value={"state": "live", "status": "blocked"}):
            res = mailbox_wake.wake_terminal_pane(self.base, target, {"id": "msg-2"})
        assert res is not None
        self.assertEqual(res["status"], "unavailable")
        self.assertEqual(res["transport"], "herdr-core")
        self.assertEqual(res["phase"], "pre_submit")

    def test_wake_hc_terminal_never_falls_through_to_tmux_when_dead(self) -> None:
        target = {
            "session": "s3",
            "harness": "codex",
            "state": "idle",
            "hcTerminalId": "t8",
            "hcBinary": "/usr/bin/herdr-core",
            "terminalServer": "orkest-label-0123456789ab",
        }
        with (
            mock.patch.object(herdr_core_context, "hc_get", return_value={"state": "exited"}),
            mock.patch.object(mailbox_wake, "private_tmux_server") as tmux_srv,
        ):
            res = mailbox_wake.wake_terminal_pane(self.base, target, {"id": "msg-3"})
        self.assertIsNone(res)
        tmux_srv.assert_not_called()

    def test_wake_hc_terminal_handles_object_status_from_hc_get(self) -> None:
        target = {
            "session": "s1-obj",
            "harness": "codex",
            "state": "idle",
            "hcTerminalId": "t4",
            "hcBinary": "/usr/bin/herdr-core",
        }
        with mock.patch.object(
            herdr_core_context,
            "hc_get",
            return_value={"state": "live", "status": {"app": "codex", "state": "working"}},
        ):
            res = mailbox_wake.wake_terminal_pane(self.base, target, {"id": "msg-obj"})
        assert res is not None
        self.assertEqual(res["status"], "unavailable")
        self.assertEqual(res["phase"], "pre_submit")

    def test_kiro_health_skips_tmux_when_hc_bound(self) -> None:
        peer = {
            "session": "kiro-1",
            "harness": "kiro",
            "hcTerminalId": "t2",
            "terminalServer": "orkest-label-0123456789ab",
        }
        health = mailbox_wake.wake_health(peer, base=self.base)
        self.assertEqual(health["route"], "turn-hook")
        self.assertFalse(health["wakeable"])


class TestHerdrCoreSwarmToggle(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.base = self.root / "mailbox-v1"
        self.base.mkdir(parents=True)
        self.app_home = self.root / "herdr-app-home"
        self.env = {
            **os.environ,
            "HC_TERMINAL_ID": "t1",
            "HC_TERMINAL_SOCKET": str(self.root / "core.sock"),
            "HC_SESSION": "test",
            "HERDR_APP_HOME": str(self.app_home),
        }
        self.env.pop("HERDR_ENV", None)
        room = {
            "schema": "agent-executor.room.v1",
            "id": "room-demo",
            "cwd": str(self.root),
            "swarm": {"maxAgents": 4},
            "conductor": {"engine": "claude", "role": "lead"},
            "agents": [],
            "updatedAt": 1000,
        }
        mailbox.write(self.base / "rooms" / "room-demo.json", room)

    def test_toggle_opens_native_gpui_mod_when_installed_and_closes_on_second_toggle(self) -> None:
        mod_file = self.app_home / "mods" / "orkest" / "main.js"
        mod_file.parent.mkdir(parents=True, exist_ok=True)
        mod_file.write_text("export default class Orkest {}\n", encoding="utf-8")

        app_calls: list[tuple[str, dict]] = []

        def fake_app_do(command: str, params=None, **_kwargs):
            app_calls.append((command, dict(params or {})))
            if command == "pane.split":
                return True, {"pane_id": "p-mod-1"}, ""
            return True, {}, ""

        live_state = [{"id": "p-src", "terminal": "t1"}]

        with (
            mock.patch.object(herdr_core_context, "resolve_app_cli", return_value="/usr/bin/herdr-app"),
            mock.patch.object(herdr_core_context, "app_status", return_value={"layout": "main"}),
            mock.patch.object(herdr_core_context, "app_ls", side_effect=lambda **_kw: {"panes": list(live_state)}),
            mock.patch.object(herdr_core_context, "app_do", side_effect=fake_app_do),
        ):
            opened = herdr_core_swarm.toggle("toggle", base=self.base, room="room-demo", env=self.env)
            self.assertEqual(opened["status"], "opened")
            self.assertEqual(opened["method"], "herdr-app-mod")
            self.assertEqual(opened["pane"], "p-mod-1")
            self.assertEqual(app_calls[0][0], "pane.split")
            self.assertEqual(app_calls[0][1]["mod"], "orkest")
            self.assertEqual(app_calls[0][1]["pane"], "p-src")
            self.assertTrue(herdr_core_swarm.saved_open(self.base, "room-demo", self.env["HC_TERMINAL_SOCKET"]))

            room_after = room_store.read_room(self.base, "room-demo")
            assert room_after is not None
            self.assertEqual(room_after.get("hcViewPaneId"), "p-mod-1")
            self.assertEqual(room_after.get("hcCoordinatorTerminalId"), "t1")

            # Simulate the mod pane now live -> second toggle closes it cleanly.
            live_state.append({"id": "p-mod-1", "mod": "orkest"})
            closed = herdr_core_swarm.toggle("toggle", base=self.base, room="room-demo", env=self.env)
            self.assertEqual(closed["status"], "closed")
            self.assertEqual(closed["pane"], "p-mod-1")
            self.assertFalse(herdr_core_swarm.saved_open(self.base, "room-demo", self.env["HC_TERMINAL_SOCKET"]))

            # respect_closed should refuse to reopen a closed view.
            skipped = herdr_core_swarm.toggle(
                "open", base=self.base, room="room-demo", respect_closed=True, env=self.env
            )
            self.assertEqual(skipped["status"], "already_closed")

    def test_toggle_uses_native_panel_dock_when_orkest_layout_is_active(self) -> None:
        mod_file = self.app_home / "mods" / "orkest" / "main.js"
        mod_file.parent.mkdir(parents=True, exist_ok=True)
        mod_file.write_text("export default class Orkest {}\n", encoding="utf-8")
        layout_file = self.app_home / "layouts" / "orkest.json"
        layout_file.parent.mkdir(parents=True, exist_ok=True)
        layout_file.write_text(
            '{"id":"root","type":"row","children":[{"id":"panel","type":"column","hidden":true,'
            '"children":[{"id":"panel-body","type":"stack","active":"orkest",'
            '"children":[{"id":"orkest","type":"block","content":{"mod":"orkest"}}]}]}]}\n',
            encoding="utf-8",
        )

        app_calls: list[tuple[str, dict]] = []

        def fake_app_do(command: str, params=None, **_kwargs):
            app_calls.append((command, dict(params or {})))
            return True, {}, ""

        with (
            mock.patch.object(herdr_core_context, "resolve_app_cli", return_value="/usr/bin/herdr-app"),
            mock.patch.object(herdr_core_context, "app_status", return_value={"layout": "orkest"}),
            mock.patch.object(
                herdr_core_context, "app_ls", return_value={"panes": [{"id": "p-src", "terminal": "t1"}]}
            ),
            mock.patch.object(herdr_core_context, "app_do", side_effect=fake_app_do),
        ):
            opened = herdr_core_swarm.toggle("toggle", base=self.base, room="room-demo", env=self.env)
            self.assertEqual(opened["status"], "opened")
            self.assertEqual(opened["method"], "herdr-app-dock")
            self.assertEqual(opened["pane"], "panel:orkest")
            self.assertEqual(
                app_calls[:2],
                [
                    ("layout.select", {"stack": "panel-body", "child": "orkest"}),
                    ("layout.show", {"id": "panel"}),
                ],
            )
            closed = herdr_core_swarm.toggle("toggle", base=self.base, room="room-demo", env=self.env)
            self.assertEqual(closed["status"], "closed")
            self.assertEqual(closed["method"], "herdr-app-dock")
            self.assertEqual(app_calls[-1], ("layout.hide", {"id": "panel"}))

    def test_toggle_falls_back_to_tui_split_when_mod_not_installed(self) -> None:
        captured: list[tuple[str, dict]] = []

        def fake_app_do(command: str, params=None, **_kwargs):
            captured.append((command, dict(params or {})))
            if command == "pane.split":
                return True, {"pane_id": "p-tui-1", "terminal": "t9"}, ""
            return True, {}, ""

        with (
            mock.patch.object(herdr_core_context, "resolve_app_cli", return_value="/usr/bin/herdr-app"),
            mock.patch.object(
                herdr_core_context, "app_ls", return_value={"panes": [{"id": "p-src", "terminal": "t1"}]}
            ),
            mock.patch.object(herdr_core_context, "app_do", side_effect=fake_app_do),
        ):
            opened = herdr_core_swarm.toggle("open", base=self.base, room="room-demo", env=self.env)
        self.assertEqual(opened["status"], "opened")
        self.assertEqual(opened["method"], "herdr-app-tui")
        self.assertIn("argv", captured[0][1])
        self.assertIn("--attach-room", captured[0][1]["argv"])
        self.assertIn("room-demo", captured[0][1]["argv"])

    def test_statusline_toggle_routes_to_herdr_core_when_hc_active(self) -> None:
        with (
            mock.patch.dict(os.environ, {"HC_TERMINAL_ID": "t4"}, clear=False),
            mock.patch.object(
                herdr_core_swarm, "toggle", return_value={"status": "opened", "backend": "herdr-core"}
            ) as fn,
        ):
            os.environ.pop("HERDR_ENV", None)
            res = agent_statusline_tmux.toggle_swarm_view("open", room="room-demo", base=self.base)
        self.assertEqual(res["backend"], "herdr-core")
        fn.assert_called_once()


if __name__ == "__main__":
    unittest.main()

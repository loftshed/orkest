"""Tests for Herdr Core (`hc`) and Herdr Desktop (`herdr-app`) context & CLI helpers."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SRC_PY = Path(__file__).resolve().parents[3] / "src" / "py"
if str(SRC_PY) not in sys.path:
    sys.path.insert(0, str(SRC_PY))

import handoff_pane  # noqa: E402
import herdr_core_context  # noqa: E402
import repo_env  # noqa: E402
import run_agent  # noqa: E402


class TestHerdrCoreContext(unittest.TestCase):
    def test_terminal_and_pane_id_validation(self) -> None:
        self.assertEqual(herdr_core_context.terminal_id("t7"), "t7")
        self.assertEqual(herdr_core_context.terminal_id("vps/t3"), "vps/t3")
        self.assertEqual(herdr_core_context.terminal_id("review-agent_1.a"), "review-agent_1.a")
        self.assertEqual(herdr_core_context.terminal_id("  t12  "), "t12")
        for bad in ("", "   ", "-t1", "../t1", "t1;rm", "t1 t2", None, 42):
            self.assertEqual(herdr_core_context.terminal_id(bad), "")
            self.assertEqual(herdr_core_context.pane_id(bad), "")

    def test_is_active_respects_legacy_herdr_env(self) -> None:
        self.assertTrue(herdr_core_context.is_active({"HC_TERMINAL_ID": "t4"}))
        self.assertFalse(herdr_core_context.is_active({"HC_TERMINAL_ID": "t4", "HERDR_ENV": "1"}))
        self.assertFalse(herdr_core_context.is_active({}))
        self.assertFalse(herdr_core_context.is_active({"HC_TERMINAL_ID": "../bad"}))

    def test_default_socket_precedence(self) -> None:
        self.assertEqual(
            herdr_core_context.default_socket({"HC_TERMINAL_SOCKET": "/tmp/a.sock"}),
            "/tmp/a.sock",
        )
        self.assertEqual(
            herdr_core_context.default_socket({"HC_SOCKET": "/tmp/b.sock"}),
            "/tmp/b.sock",
        )
        self.assertEqual(
            herdr_core_context.default_socket({"XDG_RUNTIME_DIR": "/run/user/1000", "HC_SESSION": "work"}),
            "/run/user/1000/herdr-core/work.sock",
        )
        self.assertEqual(
            herdr_core_context.default_socket({"XDG_STATE_HOME": "/tmp/state"}),
            "/tmp/state/herdr-core/default.sock",
        )

    def test_context_populates_fields(self) -> None:
        env = {
            "HC_TERMINAL_ID": "t9",
            "HC_TERMINAL_SOCKET": "/tmp/hc-test.sock",
            "HC_SESSION": "demo",
            "HC_SCOPE": "local",
            "ORKEST_TERMINAL_HARNESS": "codex",
        }
        with (
            mock.patch.object(herdr_core_context, "resolve_hc_cli", return_value="/usr/bin/herdr-core"),
            mock.patch.object(herdr_core_context, "resolve_app_cli", return_value="/usr/bin/herdr-app"),
        ):
            ctx = herdr_core_context.context(env)
        self.assertIsNotNone(ctx)
        assert ctx is not None
        self.assertEqual(ctx["terminalId"], "t9")
        self.assertEqual(ctx["session"], "demo")
        self.assertEqual(ctx["scope"], "local")
        self.assertEqual(ctx["binary"], "/usr/bin/herdr-core")
        self.assertEqual(ctx["appBinary"], "/usr/bin/herdr-app")
        self.assertEqual(ctx["harness"], "codex")

    def test_resolve_cli_does_not_fall_through_explicit_override(self) -> None:
        calls: list[str] = []

        def fake_which(name: str, path: str | None = None) -> str | None:
            calls.append(name)
            return "/usr/bin/hc" if name == "hc" else None

        self.assertIsNone(herdr_core_context.resolve_hc_cli({"HERDR_CORE_BIN": "/missing/hc"}, which=fake_which))
        self.assertEqual(calls, ["/missing/hc"])

        calls.clear()
        self.assertEqual(herdr_core_context.resolve_hc_cli({}, which=fake_which), "/usr/bin/hc")
        self.assertEqual(calls, ["herdr-core", "hc"])

    def test_run_app_refuses_bare_invocation(self) -> None:
        ok, payload, err = herdr_core_context.run_app([])
        self.assertFalse(ok)
        self.assertIsNone(payload)
        self.assertIn("bare herdr-app", err)

    def test_hc_label_filters_invalid_keys_and_normalizes_whitespace(self) -> None:
        with mock.patch.object(herdr_core_context, "run_hc", return_value=(True, {}, "")) as run_hc:
            ok = herdr_core_context.hc_label(
                "t2",
                {"orkest.agent": "blodul\n  prime", "bad key!": "x", "orkest.task": "  fix\tbug  "},
            )
        self.assertTrue(ok)
        run_hc.assert_called_once()
        argv = run_hc.call_args.args[0]
        self.assertEqual(argv, ["label", "t2", "orkest.agent=blodul prime", "orkest.task=fix bug"])

    def test_hc_send_adds_if_idle_and_force_flags(self) -> None:
        with mock.patch.object(herdr_core_context, "run_hc", return_value=(True, {"sent": True}, "")) as run_hc:
            ok, data, _ = herdr_core_context.hc_send("t5", "check inbox", if_status="idle", force=True)
        self.assertTrue(ok)
        self.assertEqual(data, {"sent": True})
        self.assertEqual(
            run_hc.call_args.args[0],
            ["send", "--if", "idle", "--force", "t5", "check inbox"],
        )

    def test_app_do_serializes_compact_json_params(self) -> None:
        with mock.patch.object(herdr_core_context, "run_app", return_value=(True, {"ok": True}, "")) as run_app:
            ok, data, _ = herdr_core_context.app_do("agent.focus", {"terminal": "t3"})
        self.assertTrue(ok)
        self.assertEqual(data, {"ok": True})
        self.assertEqual(run_app.call_args.args[0], ["do", "agent.focus", '{"terminal":"t3"}'])

    def test_view_state_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = herdr_core_context.view_path("room-a", socket="/tmp/s.sock", cache=Path(tmp))
            herdr_core_context.save_json(path, {"schema": herdr_core_context.VIEW_SCHEMA, "paneId": "p1"})
            self.assertEqual(
                herdr_core_context.load_json(path),
                {"schema": herdr_core_context.VIEW_SCHEMA, "paneId": "p1"},
            )

    def test_env_hygiene_strips_hc_vars_across_boundaries(self) -> None:
        for var in ("HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SOCKET", "HC_SESSION", "HC_SCOPE"):
            self.assertIsNotNone(run_agent.HOST_SESSION_ENV.match(var), f"HOST_SESSION_ENV missed {var}")
            self.assertIn(var, handoff_pane.PANE_ENV, f"handoff_pane.PANE_ENV missed {var}")
            self.assertTrue(
                any(var.startswith(prefix) for prefix in repo_env.BLOCKED_PREFIXES),
                f"repo_env.BLOCKED_PREFIXES missed {var}",
            )


class TestHerdrCoreIsolatedSmoke(unittest.TestCase):
    """Real isolated `herdr-core` smoke test using scratch session & XDG dirs (never touches user core)."""

    def test_isolated_core_run_label_read_send_kill(self) -> None:
        hc_bin = shutil.which("herdr-core") or shutil.which("hc")
        if not hc_bin:
            self.skipTest("herdr-core binary not installed")
        with tempfile.TemporaryDirectory(prefix="ork-hc-smoke-") as tmp:
            root = Path(tmp)
            session = f"orksmoke-{os.getpid()}"
            runtime_dir = root / "runtime"
            state_dir = root / "state"
            config_dir = root / "config"
            runtime_dir.mkdir(mode=0o700)
            state_dir.mkdir(mode=0o700)
            config_dir.mkdir(mode=0o700)
            env = {
                **os.environ,
                "HC_SESSION": session,
                "XDG_RUNTIME_DIR": str(runtime_dir),
                "XDG_STATE_HOME": str(state_dir),
                "XDG_CONFIG_HOME": str(config_dir),
            }
            for leak in ("HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SOCKET", "HC_SCOPE"):
                env.pop(leak, None)
            try:
                ok, created, err = herdr_core_context.run_hc(
                    [
                        "run",
                        "--bg",
                        "--keep",
                        "--no-notify",
                        "--name",
                        "smoke",
                        "--label",
                        "orkest.agent=smoke",
                        "--",
                        "/bin/sh",
                        "-c",
                        "printf 'HELLO_HC_SMOKE\\n'; sleep 30",
                    ],
                    binary=hc_bin,
                    env=env,
                    timeout=10.0,
                )
                self.assertTrue(ok, f"hc run failed: {err}")
                tid = created.get("address") or created.get("id") if isinstance(created, dict) else None
                self.assertTrue(tid, f"unexpected hc run payload: {created}")
                assert isinstance(tid, str)

                self.assertTrue(
                    herdr_core_context.hc_label(
                        tid,
                        {"orkest.stage": "testing", "orkest.task": "smoke check"},
                        binary=hc_bin,
                        env=env,
                    )
                )
                info = herdr_core_context.hc_get(tid, binary=hc_bin, env=env)
                self.assertIsNotNone(info)
                assert info is not None
                labels = info.get("labels") or {}
                self.assertEqual(labels.get("orkest.agent"), "smoke")
                self.assertEqual(labels.get("orkest.stage"), "testing")
                self.assertEqual(labels.get("orkest.task"), "smoke check")

                listed = herdr_core_context.hc_list(binary=hc_bin, env=env)
                self.assertTrue(any((item.get("address") or item.get("id")) == tid for item in listed))

                screen = herdr_core_context.hc_read(tid, lines=20, binary=hc_bin, env=env)
                self.assertIsNotNone(screen)

                ok_kill, _, err_kill = herdr_core_context.run_hc(["kill", tid], binary=hc_bin, env=env, timeout=5.0)
                self.assertTrue(ok_kill, f"hc kill failed: {err_kill}")
            finally:
                subprocess.run(
                    [hc_bin, "server", "stop"],
                    env=env,
                    capture_output=True,
                    timeout=5.0,
                    check=False,
                )


if __name__ == "__main__":
    unittest.main()

"""Tests for `herdr_core_worker_view` child-terminal mirroring and OSC 7501 live streaming."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SRC_PY = Path(__file__).resolve().parents[3] / "src" / "py"
if str(SRC_PY) not in sys.path:
    sys.path.insert(0, str(SRC_PY))

import herdr_core_context  # noqa: E402
import herdr_core_worker_view  # noqa: E402


class TestHerdrCoreWorkerViewUnit(unittest.TestCase):
    def test_format_stream_line_extracts_claude_and_codex_events(self) -> None:
        claude_line = json.dumps(
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "Auditing authentication flow"}]},
            }
        )
        self.assertEqual(herdr_core_worker_view.format_stream_line(claude_line), "Auditing authentication flow")

        codex_tool = json.dumps(
            {
                "type": "item.started",
                "item": {"type": "command_execution", "command": "pytest tests/auth"},
            }
        )
        self.assertEqual(herdr_core_worker_view.format_stream_line(codex_tool), "$ pytest tests/auth")
        self.assertEqual(herdr_core_worker_view.app_name_for_engine("agy"), "antigravity")
        self.assertEqual(herdr_core_worker_view.app_name_for_engine("claude"), "claude")

    def test_start_worker_mirror_skips_when_disabled_or_no_socket(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir()
            self.assertIsNone(
                herdr_core_worker_view.start_worker_mirror(
                    engine="claude",
                    model="sonnet",
                    cwd=Path(tmp),
                    out_dir=out_dir,
                    env={"HC_TERMINAL_ID": "t1", "ORKEST_HC_MIRROR": "0"},
                )
            )
            self.assertIsNone(
                herdr_core_worker_view.start_worker_mirror(
                    engine="claude",
                    model="sonnet",
                    cwd=Path(tmp),
                    out_dir=out_dir,
                    env={"HC_TERMINAL_ID": "t1", "HC_TERMINAL_SOCKET": str(Path(tmp) / "missing.sock")},
                )
            )

    def test_start_worker_mirror_passes_parent_and_orkest_labels(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir()
            captured: list[list[str]] = []

            def fake_run_hc(args, **_kwargs):
                captured.append(list(args))
                return True, {"address": "t99"}, ""

            env = {
                "HC_TERMINAL_ID": "t4",
                "HC_TERMINAL_SOCKET": "/tmp/fake.sock",
                "HC_SESSION": "test",
                "ORKEST_HC_MIRROR": "1",
                "ORKEST_SWARM_ROOM": "room-alpha",
            }
            with mock.patch.object(herdr_core_context, "run_hc", side_effect=fake_run_hc):
                handle = herdr_core_worker_view.start_worker_mirror(
                    engine="codex",
                    model="gpt-5",
                    cwd=Path(tmp),
                    out_dir=out_dir,
                    mailbox_info={"worker": "s-w1", "workerName": "nova-codex-orkest-11"},
                    task_summary="Fix auth tokens",
                    env=env,
                )
            assert handle is not None
            self.assertEqual(handle["terminalId"], "t99")
            self.assertEqual(handle["parentTerminalId"], "t4")
            args = captured[0]
            self.assertIn("--parent", args)
            self.assertEqual(args[args.index("--parent") + 1], "t4")
            self.assertIn("orkest.agent=nova-codex-orkest-11", args)
            self.assertIn("orkest.room=room-alpha", args)


@unittest.skipUnless(shutil.which("herdr-core") or shutil.which("hc"), "herdr-core CLI not installed")
class TestHerdrCoreWorkerViewLive(unittest.TestCase):
    def test_live_child_mirror_reports_osc7501_streams_output_and_exits_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runtime_dir = root / "run"
            state_dir = root / "state"
            out_dir = root / "worker-out"
            runtime_dir.mkdir(mode=0o700)
            state_dir.mkdir(mode=0o700)
            out_dir.mkdir(mode=0o700)

            base_env = {
                **os.environ,
                "HC_SESSION": "orkest-mirror-test",
                "XDG_RUNTIME_DIR": str(runtime_dir),
                "XDG_STATE_HOME": str(state_dir),
            }
            base_env.pop("HC_TERMINAL_ID", None)
            base_env.pop("HC_TERMINAL_SOCKET", None)
            base_env.pop("HC_SOCKET", None)
            base_env.pop("HERDR_ENV", None)

            hc_bin = herdr_core_context.resolve_hc_cli(base_env)
            assert hc_bin is not None

            try:
                ok, parent_payload, err = herdr_core_context.run_hc(
                    ["run", "--bg", "--", "sleep", "20"],
                    binary=hc_bin,
                    env=base_env,
                )
                self.assertTrue(ok, err)
                parent_tid = parent_payload["address"]
                sock = herdr_core_context.default_socket(base_env)

                caller_env = {
                    **base_env,
                    "HC_TERMINAL_ID": parent_tid,
                    "HC_TERMINAL_SOCKET": sock,
                }
                (out_dir / "stdout.txt").write_text(
                    json.dumps(
                        {
                            "type": "assistant",
                            "message": {"content": [{"type": "text", "text": "Streaming worker progress live"}]},
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                mirror = herdr_core_worker_view.start_worker_mirror(
                    engine="claude",
                    model="sonnet",
                    cwd=root,
                    out_dir=out_dir,
                    mailbox_info={"worker": "s-live", "workerName": "ziggy-claude-orkest-22"},
                    task_summary="Verify mirror",
                    env=caller_env,
                )
                assert mirror is not None
                child_tid = mirror["terminalId"]

                # Poll briefly until OSC 7501 status is reported on the child terminal.
                child_info = None
                for _ in range(25):
                    info = herdr_core_context.hc_get(child_tid, binary=hc_bin, env=base_env)
                    if info and info.get("reported"):
                        child_info = info
                        break
                    time.sleep(0.1)

                assert child_info is not None
                self.assertEqual(child_info.get("parent"), parent_tid)
                self.assertTrue(child_info.get("reported"))
                status_obj = child_info.get("status")
                self.assertEqual(
                    status_obj.get("app") if isinstance(status_obj, dict) else None,
                    "claude",
                )

                screen = herdr_core_context.hc_read(child_tid, lines=30, binary=hc_bin, env=base_env) or ""
                self.assertIn("Streaming worker progress live", screen)

                # Writing result.json should cause the `--rm` child mirror to exit and disappear cleanly.
                (out_dir / "result.json").write_text(
                    json.dumps(
                        {"status": "succeeded", "task_outcome": "completed", "final_message": "All checks green"}
                    ),
                    encoding="utf-8",
                )
                exited = False
                for _ in range(25):
                    info = herdr_core_context.hc_get(child_tid, binary=hc_bin, env=base_env)
                    if info is None or info.get("state") != "live":
                        exited = True
                        break
                    time.sleep(0.1)
                self.assertTrue(exited)
            finally:
                subprocess.run([hc_bin, "server", "stop"], env=base_env, capture_output=True, check=False, timeout=5)


if __name__ == "__main__":
    unittest.main()

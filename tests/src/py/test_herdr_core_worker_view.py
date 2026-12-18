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

    def test_format_stream_line_extracts_opencode_events(self) -> None:
        def event(kind: str, part: dict[str, object]) -> str:
            return json.dumps({"type": kind, "timestamp": 1, "sessionID": "ses_1", "part": part})

        def tool(name: str, tool_input: dict[str, object], status: str = "completed") -> str:
            state = {"status": status, "input": tool_input, "output": "x" * 50, "title": name}
            return event("tool_use", {"type": "tool", "tool": name, "state": state})

        fmt = herdr_core_worker_view.format_stream_line
        self.assertEqual(
            fmt(event("reasoning", {"type": "reasoning", "text": "Checking retry\nedge cases"})),
            "thinking: Checking retry edge cases",
        )
        self.assertEqual(
            fmt(event("text", {"type": "text", "text": "Tests pass,\nreporting back"})), "Tests pass, reporting back"
        )
        self.assertEqual(fmt(tool("shell", {"command": "pytest  tests/auth", "timeout": 60})), "$ pytest tests/auth")
        self.assertEqual(
            fmt(tool("edit", {"path": "src/auth.py", "oldString": "a", "newString": "b"})), "→ tool: edit src/auth.py"
        )
        self.assertEqual(fmt(tool("grep", {"pattern": "retry", "path": "src"})), "→ tool: grep src")
        self.assertEqual(fmt(tool("read", {"path": "missing.py"}, status="error")), "→ tool: read missing.py (failed)")
        self.assertEqual(fmt(tool("todo", {})), "→ tool: todo")
        self.assertIsNone(fmt(event("step_start", {"type": "step-start", "snapshot": "abc"})))
        self.assertIsNone(fmt(event("step_finish", {"type": "step-finish", "reason": "tool-calls", "cost": 0.1})))
        self.assertEqual(
            fmt(json.dumps({"type": "error", "error": {"name": "APIError", "data": {"message": "rate limited"}}})),
            "error: rate limited",
        )

    def test_format_stream_line_extracts_codex_edits_searches_and_errors(self) -> None:
        def item(**fields: object) -> str:
            return json.dumps({"type": "item.started", "item": fields})

        fmt = herdr_core_worker_view.format_stream_line
        changes = [{"path": "/repo/src/a.py", "kind": "update"}, {"path": "/repo/src/b.py", "kind": "add"}]
        self.assertEqual(fmt(item(type="file_change", changes=changes)), "→ tool: edit /repo/src/a.py (+1 more)")
        self.assertEqual(fmt(item(type="web_search", query="tmux utf8 flag")), "→ tool: web_search tmux utf8 flag")
        self.assertIsNone(fmt(item(type="web_search", query="")))
        self.assertEqual(fmt(item(type="error", message="hooks config unreadable")), "error: hooks config unreadable")
        self.assertEqual(
            fmt(item(type="reasoning", text="Inspecting auth middleware first")),
            "thinking: Inspecting auth middleware first",
        )
        self.assertEqual(
            fmt(item(type="reasoning", summary=[{"text": "Compare retry paths"}, "Verify tests"])),
            "thinking: Compare retry paths Verify tests",
        )
        self.assertIsNone(fmt(json.dumps({"type": "turn.started"})))

    def test_stream_lines_streams_thinking_across_engines(self) -> None:
        stream = herdr_core_worker_view.StreamLines()
        # OpenCode incremental reasoning deltas flush live on newline and before tool_use.
        self.assertEqual(
            stream.feed(json.dumps({"type": "reasoning", "part": {"type": "reasoning", "text": "Inspecting "}})),
            [],
        )
        self.assertEqual(
            stream.feed(
                json.dumps(
                    {
                        "type": "reasoning",
                        "part": {"type": "reasoning", "text": "auth flow\nNext check tests"},
                    }
                )
            ),
            ["thinking: Inspecting auth flow"],
        )
        self.assertEqual(
            stream.feed(
                json.dumps(
                    {
                        "type": "tool_use",
                        "part": {
                            "type": "tool",
                            "tool": "read",
                            "state": {"status": "completed", "input": {"path": "src/auth.py"}},
                        },
                    }
                )
            ),
            ["thinking: Next check tests", "→ tool: read src/auth.py"],
        )

        # Claude multi-block assistant turn preserves both thinking and tool_use.
        claude_turn = json.dumps(
            {
                "type": "assistant",
                "message": {
                    "content": [
                        {"type": "thinking", "thinking": "Check the failing migration"},
                        {"type": "tool_use", "name": "Read", "input": {"file_path": "db/001.sql"}},
                    ]
                },
            }
        )
        self.assertEqual(
            stream.feed(claude_turn),
            ["thinking: Check the failing migration", "→ tool: Read db/001.sql"],
        )

        # Antigravity thinking_delta joins and flushes before reply text.
        self.assertEqual(
            stream.feed(json.dumps({"event": "step_update", "step_update": {"thinking_delta": "Weighing "}})),
            [],
        )
        self.assertEqual(
            stream.feed(json.dumps({"event": "step_update", "step_update": {"thinking_delta": "two fixes"}})),
            [],
        )
        self.assertEqual(
            stream.feed(json.dumps({"event": "step_update", "step_update": {"text_delta": "Fixed."}})),
            ["thinking: Weighing two fixes"],
        )
        self.assertEqual(stream.flush(), ["Fixed."])

        # Kiro agent_thought_chunk joins as thinking.
        self.assertEqual(
            stream.feed(
                json.dumps(
                    {
                        "type": "sessionUpdate",
                        "data": {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "Scanning "}}},
                    }
                )
            ),
            [],
        )
        self.assertEqual(
            stream.feed(
                json.dumps(
                    {
                        "type": "sessionUpdate",
                        "data": {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"text": "repo\n"}}},
                    }
                )
            ),
            ["thinking: Scanning repo"],
        )

    def test_opencode_v2_command_enables_thinking_flag(self) -> None:
        import run_agent

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brief = root / "brief.txt"
            brief.write_text("check\n", encoding="utf-8")
            cmd_v2 = run_agent.build_executor_command(
                executable="opencode",
                engine="opencode",
                model="openrouter/deepseek/deepseek-v4.1-flash-1214",
                variant="high",
                repo=root,
                add_dirs=[],
                session_id=None,
                continue_last=False,
                timeout="5m",
                submitted_brief_path=brief,
                final_output_path=root / "final.txt",
                log_path=root / "executor.log",
                executor_version="opencode 2.5.1",
            )
            self.assertIn("--thinking", cmd_v2)
            cmd_v1 = run_agent.build_executor_command(
                executable="opencode",
                engine="opencode",
                model="openrouter/deepseek/deepseek-v4.1-flash-1214",
                variant="high",
                repo=root,
                add_dirs=[],
                session_id=None,
                continue_last=False,
                timeout="5m",
                submitted_brief_path=brief,
                final_output_path=root / "final.txt",
                log_path=root / "executor.log",
                executor_version="opencode 1.4.0",
            )
            self.assertNotIn("--thinking", cmd_v1)

    def test_antigravity_tools_show_once_and_reply_fragments_join(self) -> None:
        def step(**fields: object) -> str:
            return json.dumps({"event": "step_update", "step_update": {"step_index": 1, **fields}})

        def tool(state: str, name: str, parameters: dict[str, object]) -> str:
            return step(
                step_type="tool", state=state, tool_name=name, tool_info={"name": name, "parameters": parameters}
            )

        stream = herdr_core_worker_view.StreamLines()
        self.assertEqual(stream.feed(tool("ACTIVE", "run_command", {"CommandLine": "pnpm  test"})), ["$ pnpm test"])
        self.assertEqual(stream.feed(tool("DONE", "run_command", {"CommandLine": "pnpm  test"})), [])
        self.assertEqual(stream.feed(tool("ACTIVE", "read_file", {"Path": "src/a.py"})), ["→ tool: read_file src/a.py"])
        self.assertEqual(stream.feed(step(step_type="agent_response", state="ACTIVE", text_delta="All tests ")), [])
        self.assertEqual(stream.feed(step(step_type="agent_response", state="ACTIVE", text_delta="pass.")), [])
        self.assertEqual(stream.feed(step(step_type="agent_response", state="DONE", usage={})), ["All tests pass."])
        self.assertEqual(stream.feed(step(step_type="agent_response", state="ACTIVE", text_delta="Done")), [])
        self.assertEqual(stream.flush(), ["Done"])
        self.assertEqual(stream.flush(), [])

    def test_routine_log_lines_and_whole_run_arrays_are_not_shown(self) -> None:
        fmt = herdr_core_worker_view.format_stream_line
        self.assertIsNone(fmt("I1216 02:00:39.123456    4242 runner.go:118] Monitor tool_safety FINISHED"))
        self.assertEqual(
            fmt("E1216 02:00:40.000001    4242 http_helpers.go:77] request failed"), "error: request failed"
        )
        self.assertEqual(fmt("W1216 02:00:40.000001    4242 runner.go:9] slow monitor"), "warning: slow monitor")
        self.assertEqual(fmt("plain progress line"), "plain progress line")
        self.assertEqual(fmt("[retry] attempt 2"), "[retry] attempt 2")
        self.assertIsNone(fmt(json.dumps([{"type": "system"}, {"type": "result", "result": "done"}])))

    def test_tail_follows_a_line_longer_than_one_read(self) -> None:
        tail = herdr_core_worker_view._tail_new_lines
        read_bytes = herdr_core_worker_view.READ_BYTES
        with tempfile.TemporaryDirectory() as tmp:
            stream = Path(tmp) / "stdout.txt"
            long_line = json.dumps({"type": "text", "part": {"type": "text", "text": "y" * (read_bytes * 2 + 17)}})
            stream.write_text(f"first\n{long_line}\nafter\npartial", encoding="utf-8")

            offset, lines = tail(stream, 0)
            self.assertEqual(lines, ["first"])
            offset, lines = tail(stream, offset)
            self.assertEqual(lines[0], long_line)
            # The reads that finished the long line also brought the lines behind it.
            self.assertEqual(lines[1:], ["after"])
            self.assertEqual(tail(stream, offset), (offset, []))

            with stream.open("a", encoding="utf-8") as handle:
                handle.write(" line\n")
            self.assertEqual(tail(stream, offset)[1], ["partial line"])

    def test_tail_skips_a_line_too_long_to_show(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(herdr_core_worker_view, "MAX_LINE_BYTES", 100_000):
            stream = Path(tmp) / "stdout.txt"
            stream.write_text("z" * 250_000 + "\nnext\n", encoding="utf-8")

            offset, lines = herdr_core_worker_view._tail_new_lines(stream, 0)

            self.assertEqual(lines, ["next"])
            self.assertEqual(offset, stream.stat().st_size)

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

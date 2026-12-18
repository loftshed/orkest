#!/usr/bin/env python3
"""Live Herdr Core (`hc`) child-terminal mirror for Orkest delegated workers (`run_agent.py`).

Spawns a lightweight child terminal (`--parent <caller_hc>`) inside Herdr Core so delegated workers
nest live under their parent agent in Herdr Desktop's native Agents sidebar with working Peek, Keep,
program icons (via OSC 7501), and live output streaming, without touching `run_agent.py`'s binary
pipes, FD leases, or signal handling.
"""

from __future__ import annotations

import argparse
import atexit
import contextlib
import json
import os
import re
import sys
import time
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import herdr_core_context

STOP_MARKER = ".hc-mirror-stop"
THINKING_PREFIX = "thinking: "
READ_BYTES = 65_536
# One event carries a tool's whole output, so a line can be far longer than a read.
MAX_LINE_BYTES = 4 * 1024 * 1024
# Antigravity's own log: severity letter, date, time, process, source line, message.
AGY_LOG_LINE = re.compile(r"^(I|W|E|F)\d{4} [\d:.]+\s+\d+ \S+:\d+\] (.*)$")

ENGINE_APP_NAMES: dict[str, str] = {
    "agy": "antigravity",
    "antigravity": "antigravity",
    "claude": "claude",
    "codex": "codex",
    "gemini": "antigravity",
    "kiro": "kiro",
    "opencode": "opencode",
}


def app_name_for_engine(engine: str) -> str:
    clean = (engine or "").strip().lower()
    return ENGINE_APP_NAMES.get(clean, clean or "agent")


def _short_worker_label(mailbox_info: Mapping[str, Any] | None, engine: str, model: str) -> tuple[str, str]:
    info = mailbox_info if isinstance(mailbox_info, Mapping) else {}
    full = str(info.get("worker_name") or info.get("workerName") or info.get("worker") or "").strip()
    model_tail = (model or "").strip().rsplit("/", 1)[-1]
    if not full or full == "run" or full.startswith("run-"):
        short = model_tail or engine or "worker"
        full = full or short
    else:
        short = full.split("-", 1)[0]
    parts = [short]
    if engine and engine.lower() != short.lower():
        parts.append(engine)
    if model_tail and model_tail.lower() != short.lower():
        parts.append(model_tail)
    return full, " · ".join(parts)


def _first_text(source: Mapping[str, Any], keys: tuple[str, ...]) -> str:
    for key in keys:
        value = source.get(key)
        if isinstance(value, str) and value.strip():
            return " ".join(value.split())
    return ""


def _format_thinking(text: str) -> str | None:
    clean = " ".join(text.split())
    return f"{THINKING_PREFIX}{clean[:220]}" if clean else None


def _format_opencode_part(part: Mapping[str, Any]) -> str | None:
    """OpenCode nests what an event says under `part`; step markers say nothing worth a line."""
    part_type = part.get("type")
    if part_type == "reasoning":
        return _format_thinking(part.get("text") if isinstance(part.get("text"), str) else "")
    if part_type == "text":
        return _first_text(part, ("text",))[:220] or None
    if part_type != "tool" or not isinstance(part.get("tool"), str):
        return None
    state = part.get("state") if isinstance(part.get("state"), Mapping) else {}
    tool_input = state.get("input") if isinstance(state.get("input"), Mapping) else {}
    command = _first_text(tool_input, ("command",))
    if command:
        line = f"$ {command[:200]}"
    else:
        detail = _first_text(tool_input, ("path", "filePath", "pattern", "url", "description"))
        line = f"→ tool: {part['tool']}" + (f" {detail[:180]}" if detail else "")
    return f"{line} (failed)" if state.get("status") == "error" else line


def _format_agy_step(step: Mapping[str, Any]) -> str | None:
    """Antigravity reports a tool twice, starting and done; reply/thinking text arrives as fragments (StreamLines)."""
    thought = _first_text(step, ("thought", "thinking"))
    if thought:
        return _format_thinking(thought)
    if step.get("step_type") != "tool" or step.get("state") != "ACTIVE" or not isinstance(step.get("tool_name"), str):
        return None
    info = step.get("tool_info") if isinstance(step.get("tool_info"), Mapping) else {}
    parameters = info.get("parameters") if isinstance(info.get("parameters"), Mapping) else {}
    command = _first_text(parameters, ("CommandLine",))
    if command:
        return f"$ {command[:200]}"
    detail = _first_text(parameters, ("Path", "Query", "Url"))
    return f"→ tool: {step['tool_name']}" + (f" {detail[-180:]}" if detail else "")


def _format_codex_item(item: Mapping[str, Any]) -> str | None:
    item_type = str(item.get("type") or "")
    if item_type == "reasoning":
        text = _first_text(item, ("text",))
        if not text and isinstance(item.get("summary"), list):
            parts = [
                entry["text"] if isinstance(entry, Mapping) and isinstance(entry.get("text"), str) else entry
                for entry in item["summary"]
                if isinstance(entry, str) or (isinstance(entry, Mapping) and isinstance(entry.get("text"), str))
            ]
            text = " ".join(" ".join(p.split()) for p in parts if p.strip())
        return _format_thinking(text)
    if item_type in {"agent_message", "message"}:
        return _first_text(item, ("text",))[:220] or None
    if item_type == "command_execution":
        command = _first_text(item, ("command",))
        return f"$ {command[:200]}" if command else None
    if item_type in {"mcp_tool_call", "tool_call"} and isinstance(item.get("tool"), str):
        return f"→ tool: {item['tool']}"
    if item_type == "file_change":
        changes = item.get("changes") if isinstance(item.get("changes"), list) else []
        paths = [
            change["path"] for change in changes if isinstance(change, Mapping) and isinstance(change.get("path"), str)
        ]
        if not paths:
            return None
        more = f" (+{len(paths) - 1} more)" if len(paths) > 1 else ""
        return f"→ tool: edit {paths[0][-180:]}{more}"
    if item_type == "web_search":
        query = _first_text(item, ("query",))
        return f"→ tool: web_search {query[:180]}" if query else None
    if item_type == "error":
        message = _first_text(item, ("message",))
        return f"error: {message[:210]}" if message else None
    return None


def _format_claude_blocks(payload: Mapping[str, Any]) -> list[str]:
    message = payload.get("message")
    if not isinstance(message, Mapping):
        return []
    lines: list[str] = []
    for block in message.get("content") or []:
        if not isinstance(block, Mapping):
            continue
        block_type = block.get("type")
        if block_type == "thinking" and isinstance(block.get("thinking"), str):
            formatted = _format_thinking(block["thinking"])
            if formatted:
                lines.append(formatted)
        elif block_type == "text" and isinstance(block.get("text"), str):
            first = " ".join(block["text"].split())
            if first:
                lines.append(first[:220])
        elif block_type == "tool_use" and isinstance(block.get("name"), str):
            tool_input = block.get("input") if isinstance(block.get("input"), Mapping) else {}
            command = _first_text(tool_input, ("command",))
            if command:
                lines.append(f"$ {command[:200]}")
            else:
                detail = _first_text(tool_input, ("file_path", "path", "pattern", "query", "url"))
                lines.append(f"→ tool: {block['name']}" + (f" {detail[-180:]}" if detail else ""))
    return lines


def _format_kiro_update(payload: Mapping[str, Any]) -> str | None:
    data = payload.get("data")
    update = data.get("update") if isinstance(data, Mapping) else None
    if not isinstance(update, Mapping):
        return None
    kind = update.get("sessionUpdate")
    if kind == "agent_thought_chunk":
        content = update.get("content")
        if isinstance(content, Mapping) and isinstance(content.get("text"), str):
            return _format_thinking(content["text"])
    if kind == "agent_message_chunk":
        content = update.get("content")
        if isinstance(content, Mapping) and isinstance(content.get("text"), str):
            return _first_text(content, ("text",))[:220] or None
    if kind == "tool_call":
        title = _first_text(update, ("title", "name", "toolName"))
        if title:
            return f"→ tool: {title[:180]}"
    return None


def format_stream_line(raw_line: str) -> str | None:
    """Turn one NDJSON or plain log line into a concise human-readable line for Herdr Peek."""
    stripped = raw_line.strip()
    if not stripped:
        return None
    if not stripped.startswith(("{", "[")):
        log_line = AGY_LOG_LINE.match(stripped)
        if not log_line:
            return stripped[:240]
        # Its routine lines outnumber the work several times over; only trouble is worth a line.
        severity, message = log_line.groups()
        return None if severity == "I" else f"{'warning' if severity == 'W' else 'error'}: {message[:210]}"
    try:
        payload = json.loads(stripped)
    except ValueError:
        return stripped[:240]
    if not isinstance(payload, dict):
        # Claude prints its whole run as one array when it ends; the closing lines cover that.
        return None

    event_type = str(payload.get("type") or payload.get("event") or "")
    if event_type in {"executor_started", "auto_correct_round", "heartbeat"}:
        detail = payload.get("model") or payload.get("round") or payload.get("elapsed_seconds") or ""
        return f"[{event_type}] {detail}".strip()

    # Claude / Codex / Agy message or tool events
    if event_type == "assistant" and isinstance(payload.get("message"), dict):
        blocks = _format_claude_blocks(payload)
        if blocks:
            return blocks[0]

    if event_type == "sessionUpdate":
        return _format_kiro_update(payload)
    if isinstance(payload.get("part"), dict):
        return _format_opencode_part(payload["part"])
    if isinstance(payload.get("step_update"), dict):
        return _format_agy_step(payload["step_update"])
    if isinstance(payload.get("item"), dict):
        return _format_codex_item(payload["item"])

    for key in ("text", "delta", "summary", "error"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return " ".join(val.split())[:220]
    error = payload.get("error")
    if isinstance(error, dict):
        data = error.get("data") if isinstance(error.get("data"), dict) else {}
        detail = _first_text(data, ("message",)) or _first_text(error, ("message", "name"))
        if detail:
            return f"error: {detail[:210]}"
    return None


class StreamLines:
    """The lines to show for one stream, joining streamed thinking and reply fragments cleanly."""

    def __init__(self) -> None:
        self._reply = ""
        self._thinking = ""

    def feed(self, raw_line: str) -> list[str]:
        fragment = self._stream_fragment(raw_line)
        if fragment is not None:
            channel, chunk = fragment
            if channel == "thinking":
                lines = self._flush_reply()
                self._thinking += chunk
                lines.extend(self._drain_thinking_paragraphs())
                return lines
            lines = self._flush_thinking()
            self._reply += chunk
            return lines
        lines = self.flush()
        # Preserve every block on multi-block Claude assistant turns (e.g. thinking + tool_use).
        stripped = raw_line.strip()
        if stripped.startswith("{") and '"assistant"' in stripped:
            with contextlib.suppress(ValueError):
                payload = json.loads(stripped)
                if isinstance(payload, dict) and payload.get("type") == "assistant":
                    blocks = _format_claude_blocks(payload)
                    if blocks:
                        lines.extend(blocks)
                        return lines
        formatted = format_stream_line(raw_line)
        if formatted:
            lines.append(formatted)
        return lines

    def _drain_thinking_paragraphs(self) -> list[str]:
        """Emit completed thinking lines on newline boundaries so long reasoning streams live."""
        if "\n" not in self._thinking:
            return []
        parts = self._thinking.split("\n")
        self._thinking = parts[-1]
        lines: list[str] = []
        for part in parts[:-1]:
            formatted = _format_thinking(part)
            if formatted:
                lines.append(formatted)
        return lines

    def _flush_thinking(self) -> list[str]:
        if not self._thinking:
            return []
        raw = self._thinking
        self._thinking = ""
        lines: list[str] = []
        for part in raw.split("\n"):
            formatted = _format_thinking(part)
            if formatted:
                lines.append(formatted)
        return lines

    def _flush_reply(self) -> list[str]:
        reply = " ".join(self._reply.split())
        self._reply = ""
        return [reply[:220]] if reply else []

    def flush(self) -> list[str]:
        return [*self._flush_thinking(), *self._flush_reply()]

    @staticmethod
    def _stream_fragment(raw_line: str) -> tuple[str, str] | None:
        stripped = raw_line.strip()
        if not stripped.startswith("{"):
            return None
        if not any(
            marker in stripped
            for marker in (
                '"text_delta"',
                '"thinking_delta"',
                '"thought_delta"',
                '"reasoning"',
                '"agent_thought_chunk"',
                '"agent_message_chunk"',
            )
        ):
            return None
        try:
            payload = json.loads(stripped)
        except ValueError:
            return None
        if not isinstance(payload, dict):
            return None
        # OpenCode streamed reasoning deltas (`opencode run --format json --thinking`)
        part = payload.get("part")
        if isinstance(part, dict) and part.get("type") == "reasoning" and isinstance(part.get("text"), str):
            return ("thinking", part["text"])
        # Antigravity streamed thinking / reply fragments
        step = payload.get("step_update")
        if isinstance(step, dict):
            for key in ("thinking_delta", "thought_delta"):
                if isinstance(step.get(key), str):
                    return ("thinking", step[key])
            if isinstance(step.get("text_delta"), str):
                return ("reply", step["text_delta"])
        # Claude stream-json deltas
        if payload.get("type") == "stream_event" and isinstance(payload.get("event"), dict):
            delta = payload["event"].get("delta")
            if isinstance(delta, dict):
                if delta.get("type") == "thinking_delta" and isinstance(delta.get("thinking"), str):
                    return ("thinking", delta["thinking"])
                if delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                    return ("reply", delta["text"])
        # Kiro sessionUpdate thought / message chunks
        if payload.get("type") == "sessionUpdate" and isinstance(payload.get("data"), dict):
            update = payload["data"].get("update")
            if isinstance(update, dict) and isinstance(update.get("content"), dict):
                text = update["content"].get("text")
                if isinstance(text, str):
                    if update.get("sessionUpdate") == "agent_thought_chunk":
                        return ("thinking", text)
                    if update.get("sessionUpdate") == "agent_message_chunk":
                        return ("reply", text)
        return None


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _emit_osc(title: str, state: str, app_name: str) -> None:
    safe_title = " ".join(title.split())[:120]
    safe_app = "".join(ch for ch in app_name if ch.isalnum() or ch in "-_") or "agent"
    safe_state = state if state in {"working", "blocked", "done", "idle"} else "idle"
    sys.stdout.write(f"\x1b]2;{safe_title}\x07\x1b]7501;state={safe_state}:app={safe_app}\x07")
    sys.stdout.flush()


def start_worker_mirror(
    *,
    engine: str,
    model: str,
    cwd: Path,
    out_dir: Path,
    mailbox_info: Mapping[str, Any] | None = None,
    task_summary: str = "",
    env: Mapping[str, str] | None = None,
) -> dict[str, Any] | None:
    """Spawn a child `herdr-core` terminal (`--parent <caller_hc>`) mirroring this worker run."""
    source_env = os.environ if env is None else env
    if source_env.get("ORKEST_HC_MIRROR") == "0":
        return None
    ctx = herdr_core_context.context(source_env)
    if not ctx:
        return None
    socket_path = ctx["socket"]
    if source_env.get("ORKEST_HC_MIRROR") != "1":
        try:
            if not socket_path or not Path(socket_path).is_socket():
                return None
        except OSError:
            return None

    parent_tid = ctx["terminalId"]
    hc_bin = ctx["binary"]
    full_name, default_title = _short_worker_label(mailbox_info, engine, model)
    short_name = full_name.split("-", 1)[0] if full_name else (engine or "worker")
    clean_task = " ".join((task_summary or "").split())[:96]
    title = f"{short_name} · {clean_task}" if clean_task else default_title
    app_name = app_name_for_engine(engine)
    session_id = str((mailbox_info or {}).get("worker") or "").strip()
    room_id = str(source_env.get("ORKEST_SWARM_ROOM") or "").strip()

    labels = [
        f"orkest.agent={full_name}",
        f"orkest.harness={engine}",
        "orkest.role=worker",
        "orkest.stage=working",
    ]
    if model:
        labels.append(f"orkest.model={model}")
    if clean_task:
        labels.append(f"orkest.task={clean_task}")
    if session_id:
        labels.append(f"orkest.session={session_id}")
    if room_id:
        labels.append(f"orkest.room={room_id}")

    hc_args: list[str] = [
        "run",
        "--json",
        "--bg",
        "--rm",
        "--no-notify",
        "--parent",
        parent_tid,
        "--cwd",
        str(cwd),
    ]
    for item in labels:
        hc_args.extend(["--label", item])
    hc_args.extend(
        [
            "--",
            sys.executable,
            str(Path(__file__).resolve()),
            "--runner-pid",
            str(os.getpid()),
            "--engine",
            engine,
            "--app",
            app_name,
            "--title",
            title,
            "--out-dir",
            str(out_dir),
        ]
    )

    ok, payload, _ = herdr_core_context.run_hc(
        hc_args,
        binary=hc_bin,
        env=source_env,
        socket=socket_path,
        session=ctx["session"],
        timeout=3.0,
        expect_json=True,
    )
    if not ok or not isinstance(payload, dict):
        return None
    child_tid = herdr_core_context.terminal_id(payload.get("address") or payload.get("id"))
    if not child_tid:
        return None

    handle = {
        "terminalId": child_tid,
        "parentTerminalId": parent_tid,
        "socket": socket_path,
        "session": ctx["session"],
        "outDir": str(out_dir),
    }
    atexit.register(stop_worker_mirror, handle)
    return handle


def stop_worker_mirror(handle: Mapping[str, Any] | None) -> None:
    """Signal the companion mirror process to finish cleanly."""
    if not isinstance(handle, Mapping):
        return
    out_dir_raw = handle.get("outDir")
    if not isinstance(out_dir_raw, str) or not out_dir_raw:
        return
    marker = Path(out_dir_raw) / STOP_MARKER
    with contextlib.suppress(OSError):
        marker.write_text("done\n", encoding="utf-8")


def _tail_new_lines(path: Path, offset: int) -> tuple[int, list[str]]:
    """The complete lines after `offset`, and where the next read starts.

    A line is followed to its newline however many reads that takes: stopping at the first read
    without one would leave the view stuck on that line for the rest of the run. A line longer
    than MAX_LINE_BYTES is skipped, not shown.
    """
    kept = bytearray()
    consumed = 0
    is_oversized = False
    try:
        if not path.is_file():
            return offset, []
        with path.open("rb") as handle:
            handle.seek(offset)
            while True:
                chunk = handle.read(READ_BYTES)
                if not chunk:
                    # Nothing new, or a partial line that waits for its remainder.
                    return offset, []
                last_nl = chunk.rfind(b"\n")
                if last_nl != -1:
                    break
                consumed += len(chunk)
                if len(kept) + len(chunk) > MAX_LINE_BYTES:
                    is_oversized = True
                    kept.clear()
                elif not is_oversized:
                    kept += chunk
    except OSError:
        return offset, []
    complete = chunk[: last_nl + 1]
    complete = complete[complete.find(b"\n") + 1 :] if is_oversized else bytes(kept) + complete
    return offset + consumed + last_nl + 1, complete.decode("utf-8", errors="replace").splitlines()


def run_viewer(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Herdr Core live view for an Orkest worker run.")
    parser.add_argument("--runner-pid", type=int, required=True)
    parser.add_argument("--engine", default="agent")
    parser.add_argument("--app", default="agent")
    parser.add_argument("--title", default="Orkest worker")
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args(argv)

    out_dir: Path = args.out_dir
    result_path = out_dir / "result.json"
    stop_path = out_dir / STOP_MARKER
    stream_paths = (
        out_dir / "executor.log",
        out_dir / "stdout.txt",
        out_dir / "events.jsonl",
    )

    # Brief pause so herdr-core attaches the PTY reader before our OSC 7501 status report.
    time.sleep(0.08)
    _emit_osc(args.title, "working", args.app)
    sys.stdout.write(f"Orkest Worker · {args.title}\r\n")
    sys.stdout.write("─" * 52 + "\r\n")
    sys.stdout.flush()

    offsets: dict[Path, int] = {path: 0 for path in stream_paths}
    streams = {path: StreamLines() for path in stream_paths}
    last_printed = ""

    def show(lines: list[str]) -> None:
        nonlocal last_printed
        for line in lines:
            if line != last_printed:
                last_printed = line
                rendered = f"\x1b[2;3m{line}\x1b[0m" if line.startswith(THINKING_PREFIX) else line
                sys.stdout.write(f"{rendered}\r\n")
                sys.stdout.flush()

    while True:
        for stream_path in stream_paths:
            new_off, raw_lines = _tail_new_lines(stream_path, offsets.get(stream_path, 0))
            offsets[stream_path] = new_off
            for raw in raw_lines:
                show(streams[stream_path].feed(raw))

        is_finished = result_path.is_file() or stop_path.is_file() or not _pid_alive(args.runner_pid)
        if is_finished:
            for stream in streams.values():
                show(stream.flush())
            break
        time.sleep(0.2)

    outcome = "completed"
    if result_path.is_file():
        with contextlib.suppress(OSError, ValueError):
            result_data = json.loads(result_path.read_text(encoding="utf-8"))
            if isinstance(result_data, dict):
                outcome = str(result_data.get("task_outcome") or result_data.get("status") or outcome)
                final_msg = str(result_data.get("final_message") or "").strip()
                if final_msg:
                    snippet = " ".join(final_msg.split())[:220]
                    sys.stdout.write(f"\r\n{snippet}\r\n")

    sys.stdout.write("─" * 52 + f"\r\nWorker {outcome}.\r\n")
    sys.stdout.flush()
    _emit_osc(f"{args.title} ({outcome})", "idle", args.app)
    return 0


if __name__ == "__main__":
    raise SystemExit(run_viewer())

"""Structured output parsers and provider error classification for agent-executor."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

# Provider error messages that mean the account is out of quota or credits, not that the task failed.
# They are matched only against provider error channels (stderr, structured CLI error fields), never
# against the model's content or tool output, and they are anchored: a bare "quota" or "rate limit"
# is ordinary vocabulary in code and docs.
PROVIDER_QUOTA_PATTERNS = re.compile(
    r"\bresource_exhausted\b"
    r"|\b(?:http|status|code|error|api error)\s*[:=(]?\s*429\b"
    r"|\b429\s+too many requests\b"
    r"|\b(?:insufficient_quota|rate_limit_error|rate_limit_exceeded|usage_limit_reached|quota_exceeded)\b"
    r"|\bquota (?:exceeded|exhausted)\b|\bexceeded your current quota\b"
    r"|\brate limit (?:reached|exceeded|hit)\b"
    r"|\busage limit (?:reached|exceeded)\b|\bhit your (?:usage )?limit\b|\breached your usage limit\b"
    r"|\binsufficient credits\b|\bcredit balance is too low\b|\bout of credits\b",
    re.IGNORECASE,
)
# Claude Code's structured assistant error kinds that mean quota or billing, not a task failure.
CLAUDE_QUOTA_ERROR_KINDS = frozenset({"rate_limit", "billing_error"})

TRANSIENT_FAILURE_PATTERNS = (
    "connection reset",
    "connection refused",
    "connection timed out",
    "network error",
    "network is unreachable",
    "temporary failure",
    "temporarily unavailable",
    "service unavailable",
    "gateway timeout",
    "econnreset",
    "econnrefused",
    "eai_again",
    "http 502",
    "http 503",
    "http 504",
    "operation timed out",
    "stream reading error",
    "network issue connecting",
)

MODEL_AVAILABILITY_FAILURE_PATTERNS = re.compile(
    r"\bmodel[_\s-]*(?:not[_\s-]*found|unavailable|does[_\s-]*not[_\s-]*exist|deprecated|retired|unknown|invalid|unsupported)\b"
    r"|\b(?:unknown|invalid|unsupported|unrecognized|unavailable|deprecated|retired)\s+model\b"
    r"|\bno\s+such\s+model\b"
    r"|\bmodel\s+.*\s+(?:not\s+found|is\s+not\s+available|does\s+not\s+exist|is\s+not\s+supported)\b"
    # A bare "catalog" is ordinary application vocabulary ("product catalog failed"). Only a model
    # catalog phrase, an unavailable catalog, or a model missing from one justifies a refresh.
    r"|\bmodel\s+catalog\b"
    r"|\bcatalog\s+(?:unavailable|not\s+available)\b"
    r"|\b(?:not|missing)\s+(?:in|from)\s+(?:the\s+)?catalog\b",
    re.IGNORECASE,
)


def _bundled_module(name: str) -> Any:
    runner = globals().get("_runner_module")
    if runner is None or not hasattr(runner, "bundled_module"):
        for key in ("run_agent", "agent_executor_run_agent", "__main__"):
            candidate = sys.modules.get(key)
            if candidate is not None and hasattr(candidate, "bundled_module"):
                runner = candidate
                break
    if runner is not None and hasattr(runner, "bundled_module"):
        return runner.bundled_module(name)
    import importlib.util

    module_path = Path(__file__).with_name(name + ".py")
    spec = importlib.util.spec_from_file_location("agent_executor_" + name, module_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def parse_agy_session_id(log_path: Path) -> str | None:
    if not log_path.exists():
        return None
    text = log_path.read_text(encoding="utf-8", errors="replace")
    for pattern in (
        r"Print mode: conversation=([0-9a-f-]+)",
        r"Created conversation ([0-9a-f-]+)",
    ):
        if match := re.search(pattern, text, re.IGNORECASE):
            return match.group(1)
    return None


def parse_jsonl_events(text: str, events: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """JSONL events, or the caller's already-parsed list to avoid parsing the same stdout twice."""
    if events is not None:
        return events
    parsed: list[dict[str, Any]] = []
    for line in text.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(event, dict):
            parsed.append(event)
    return parsed


def parse_engine_events(engine: str, text: str) -> list[dict[str, Any]]:
    """Parse stdout once per engine in the shape that engine's helpers consume."""
    if engine == "claude":
        return _bundled_module("usage").claude_events(text)
    if engine == "agy":
        return _bundled_module("usage").agy_events(text)
    return parse_jsonl_events(text)


def latest_cost(engine: str, text: str, events: list[dict[str, Any]] | None = None) -> float | None:
    """The latest Claude result cost, from pre-parsed Claude events when the caller has them."""
    if engine != "claude":
        return None
    if events is None:
        events = _bundled_module("usage").claude_events(text)
    finals = [
        event
        for event in events
        if event.get("type") == "result" and isinstance(event.get("total_cost_usd"), int | float)
    ]
    if not finals:
        return None
    return _bundled_module("usage").finite_cost(finals[-1].get("total_cost_usd"))


def _agy_result_status(event: dict[str, Any]) -> str:
    status = event.get("status")
    return status.strip().lower() if isinstance(status, str) and status.strip() else "unknown"


def _agy_is_error_result(event: dict[str, Any], norm_status: str | None = None) -> bool:
    status = norm_status if norm_status is not None else _agy_result_status(event)
    error = event.get("error")
    return (
        status in {"error", "failed"} or bool(event.get("is_error")) or (isinstance(error, str) and bool(error.strip()))
    )


def _agy_event_candidate(event: dict[str, Any]) -> str:
    kind = event.get("type") or event.get("event")
    if kind == "result":
        if event.get("type") != "result" or _agy_is_error_result(event):
            return ""
        response = event.get("response")
        return response if isinstance(response, str) else ""
    if kind in {"assistant", "message"}:
        role = event.get("role")
        if role is None and isinstance(event.get("message"), dict):
            role = event["message"].get("role")
        if isinstance(role, str) and role.strip().lower() != "assistant":
            return ""
        for key in ("content", "text", "message", "assistant"):
            if key == "assistant" and kind != "assistant":
                continue
            candidate = claude_result_text(event.get(key))
            if candidate:
                return candidate
    return ""


def parse_agy_output(text: str, events: list[dict[str, Any]] | None = None) -> tuple[str, str | None, str | None]:
    if events is None:
        events = _bundled_module("usage").agy_events(text)
    results = [event for event in events if event.get("type") == "result"]
    if not results:
        if events:
            session_id = next(
                (
                    event["conversation_id"]
                    for event in reversed(events)
                    if isinstance(event.get("conversation_id"), str)
                ),
                None,
            )
            return "", session_id, "unknown"
        # Retain compatibility with older plain-output adapters. Malformed JSON
        # without a terminal report still fails the ordinary report contract.
        return text, None, None
    final = results[-1]
    response = final.get("response")
    response_text = response if isinstance(response, str) else ""
    norm_status = _agy_result_status(final)
    is_error = _agy_is_error_result(final, norm_status)
    if not is_error:
        extract_raw_final_report = _bundled_module("report_contract").extract_raw_final_report
        if not extract_raw_final_report(response_text)[1]:
            # Follow-up agy turns (such as a post-report summary) can replace the final result's text.
            # Scan earlier non-error results and assistant/message events in reverse to preserve a valid report.
            for event in reversed(events):
                candidate = _agy_event_candidate(event)
                if candidate and extract_raw_final_report(candidate)[1]:
                    response_text = candidate
                    break
    return response_text, final.get("conversation_id"), norm_status


def agy_terminal_error(text: str, events: list[dict[str, Any]] | None = None) -> str | None:
    if events is None:
        events = _bundled_module("usage").agy_events(text)
    results = [event for event in events if event.get("type") == "result"]
    error = results[-1].get("error") if results else None
    return error.strip() if isinstance(error, str) and error.strip() else None


def claude_result_text(value: Any) -> str:
    """The text of a Claude Code result: a plain string, or a wrapped {"text": ...} / content-block list."""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        for key in ("text", "result", "content"):
            if key in value:
                return claude_result_text(value[key])
        return ""
    if isinstance(value, list):
        return "\n".join(part for part in (claude_result_text(item) for item in value) if part)
    return ""


def parse_claude_output(
    text: str, events: list[dict[str, Any]] | None = None
) -> tuple[str, str | None, str, str | None]:
    """Claude Code `-p` output: (report, session id, "success"|"error"|"unknown", error text).

    Reads the last `result` message whether stdout is one JSON object, a JSON array of every message
    (`--output-format json` with verbose output), or JSON lines / stream-json. A run with several
    results (a background task notification starts another turn) ends with the last one. An optional
    pre-parsed event list keeps a caller from re-parsing the same stdout.
    """
    if events is None:
        events = _bundled_module("usage").claude_events(text)
    results = [event for event in events if event.get("type") == "result"]
    session_id = next(
        (event["session_id"] for event in reversed(events) if isinstance(event.get("session_id"), str)), None
    )
    if not results:
        return "", session_id, "unknown", None
    final = results[-1]
    if isinstance(final.get("session_id"), str):
        session_id = final["session_id"]
    result = claude_result_text(final.get("result"))
    subtype = final.get("subtype")
    if final.get("is_error") or (isinstance(subtype, str) and subtype.startswith("error")):
        details = [result] if result.strip() else []
        if isinstance(final.get("error"), str) and final["error"].strip():
            details.append(final["error"].strip())
        errors = final.get("errors")
        if isinstance(errors, list):
            error_items = [
                str(item.get("message") if isinstance(item, dict) and item.get("message") else item)
                for item in errors
                if item
            ]
            if error_items:
                details.append("; ".join(error_items))
        if final.get("api_error_status") is not None:
            details.append(f"api error status {final['api_error_status']}")
        return "", session_id, "error", "\n".join(details) or (subtype if isinstance(subtype, str) else None) or "error"
    extract_raw_final_report = _bundled_module("report_contract").extract_raw_final_report
    if not extract_raw_final_report(result)[1]:
        # A post-report Stop-hook reply or follow-up turn can overwrite the final result event's text.
        # Scan earlier result and assistant messages in reverse order to preserve a valid report.
        for event in reversed(events):
            kind = event.get("type")
            if kind == "result" and not event.get("is_error"):
                candidate = claude_result_text(event.get("result"))
            elif kind == "assistant":
                candidate = claude_result_text(event.get("message") or event)
            else:
                continue
            if candidate and extract_raw_final_report(candidate)[1]:
                result = candidate
                break
    return result, session_id, "success", None


def codex_terminal_error(text: str, events: list[dict[str, Any]] | None = None) -> str | None:
    """The fatal error Codex reports in its JSONL stream (`error` or `turn.failed`); item-level errors are warnings."""
    message = None
    for event in parse_jsonl_events(text, events):
        if event.get("type") == "error" and isinstance(event.get("message"), str):
            message = event["message"]
        elif event.get("type") == "turn.failed":
            error = event.get("error")
            if isinstance(error, dict) and isinstance(error.get("message"), str):
                message = error["message"]
            elif isinstance(error, str):
                message = error
        elif event.get("type") == "turn.completed":
            message = None
    return message.strip() if message and message.strip() else None


def opencode_terminal_error(text: str, events: list[dict[str, Any]] | None = None) -> str | None:
    """The error OpenCode reports as a `type: error` event ({"error": {"name", "data": {"message", "statusCode"}}})."""
    message = None
    for event in parse_jsonl_events(text, events):
        if event.get("type") != "error":
            continue
        error = event.get("error")
        if isinstance(error, str):
            message = error
        elif isinstance(error, dict):
            data = error.get("data") if isinstance(error.get("data"), dict) else {}
            parts = [error.get("name"), data.get("message") or error.get("message")]
            if data.get("statusCode") is not None:
                parts.append(f"status {data['statusCode']}")
            message = ": ".join(str(part) for part in parts if part) or json.dumps(error)
    return message.strip() if message and message.strip() else None


def provider_terminal_error(engine: str, text: str, events: list[dict[str, Any]] | None = None) -> str | None:
    """The provider error the CLI reports in its own structured fields, or None. Never the model's content."""
    if engine == "agy":
        return agy_terminal_error(text, events)
    if engine == "claude":
        return parse_claude_output(text, events)[3]
    if engine == "codex":
        return codex_terminal_error(text, events)
    if engine == "opencode":
        return opencode_terminal_error(text, events)
    if engine == "kiro":
        return parse_kiro_output(text, events)[2]
    return None


def provider_quota_exhausted(*evidence: str | None) -> bool:
    """True when a provider error message names quota, credits or rate limits (e.g. agy 429 RESOURCE_EXHAUSTED).

    Pass only provider error channels: stderr and the CLI's structured error fields. Stdout carries the
    model's content and tool output, where "quota" and "rate limit" are ordinary words.
    """
    return any(PROVIDER_QUOTA_PATTERNS.search(part) for part in evidence if part)


def structured_quota_signal(engine: str, text: str, events: list[dict[str, Any]] | None = None) -> bool:
    """Quota or rate-limit rejection recorded in the CLI's structured fields rather than in message text."""
    if engine == "claude":
        for event in events if events is not None else _bundled_module("usage").claude_events(text):
            kind = event.get("type")
            if kind == "rate_limit_event":
                info = event.get("rate_limit_info")
                # `status` is the request's own limit; `overageStatus: rejected` only means no overage billing.
                if isinstance(info, dict) and info.get("status") == "rejected":
                    return True
            elif (
                kind == "assistant"
                and event.get("error") in CLAUDE_QUOTA_ERROR_KINDS
                or kind == "result"
                and event.get("is_error")
                and event.get("api_error_status") == 429
            ):
                return True
    elif engine == "opencode":
        for event in parse_jsonl_events(text, events):
            error = event.get("error") if event.get("type") == "error" else None
            data = error.get("data") if isinstance(error, dict) else None
            if isinstance(data, dict) and data.get("statusCode") == 429:
                return True
    return False


def parse_codex_session_id(stdout: str, events: list[dict[str, Any]] | None = None) -> str | None:
    for event in parse_jsonl_events(stdout, events):
        if event.get("type") == "thread.started" and isinstance(event.get("thread_id"), str):
            return event["thread_id"]
    return None


def parse_event_errors(stdout: str, events: list[dict[str, Any]] | None = None) -> list[str]:
    messages: list[str] = []
    for event in parse_jsonl_events(stdout, events):
        if event.get("type") != "error":
            continue
        candidates: list[Any] = [event]
        error = event.get("error")
        if isinstance(error, dict):
            candidates.append(error)
            if isinstance(error.get("data"), dict):
                candidates.append(error["data"])
        for candidate in reversed(candidates):
            message = candidate.get("message")
            if isinstance(message, str) and message.strip():
                messages.append(message.strip())
                break
    return messages


def parse_kiro_output(stdout: str, events: list[dict[str, Any]] | None = None) -> tuple[str, str | None, str | None]:
    chunks: list[str] = []
    final_text: str | None = None
    session_id: str | None = None
    error: str | None = None
    for event in parse_jsonl_events(stdout, events):
        data = event.get("data")
        if not isinstance(data, dict):
            continue
        if isinstance(data.get("sessionId"), str):
            session_id = data["sessionId"]
        kind = event.get("type")
        if kind == "sessionUpdate":
            update = data.get("update")
            if isinstance(update, dict) and update.get("sessionUpdate") == "agent_message_chunk":
                content = update.get("content")
                if isinstance(content, dict) and isinstance(content.get("text"), str):
                    chunks.append(content["text"])
        elif kind == "runFinished":
            if isinstance(data.get("finalText"), str) and not data.get("finalTextTruncated"):
                final_text = data["finalText"]
            if data.get("status") != "success":
                detail = data.get("message") or data.get("stopReason") or data.get("status")
                error = error or f"Kiro run ended: {detail}"
        elif kind == "runError":
            detail = data.get("message") or data.get("error")
            if isinstance(detail, dict):
                detail = detail.get("message")
            if isinstance(detail, str):
                error = detail
    return final_text if final_text is not None else "".join(chunks), session_id, error


def kiro_exit_error(code: int | None, stderr: str) -> str | None:
    failures = {3: "Kiro MCP servers failed to start", 4: "Kiro V3 session mode is unavailable"}
    if code not in failures:
        return None
    message = stderr.strip()
    return f"{failures[code]}: {message}" if message else failures[code]


def parse_opencode_output(stdout: str, events: list[dict[str, Any]] | None = None) -> tuple[str, str | None]:
    text_parts: list[str] = []
    session_id: str | None = None
    for event in parse_jsonl_events(stdout, events):
        if session_id is None and isinstance(event.get("sessionID"), str):
            session_id = event["sessionID"]
        part = event.get("part")
        if event.get("type") == "text" and isinstance(part, dict) and isinstance(part.get("text"), str):
            text_parts.append(part["text"])
    return "\n".join(text_parts), session_id


def transient_provider_failure(stderr_text: str, provider_error: str | None) -> bool:
    """Conservatively identify provider/network failures that are safe to retry read-only.

    Reads stderr and the CLI's structured error only; stdout holds model content and tool output.
    """
    if provider_quota_exhausted(stderr_text, provider_error):
        return False
    evidence = f"{stderr_text}\n{provider_error or ''}".lower()
    return any(marker in evidence for marker in TRANSIENT_FAILURE_PATTERNS)


def classify_model_availability_failure(stderr_text: str, provider_error: str | None) -> str | None:
    """Identify whether a failed run's stderr or provider_error indicates model/catalog unavailability."""
    evidence = f"{stderr_text}\n{provider_error or ''}"
    match = MODEL_AVAILABILITY_FAILURE_PATTERNS.search(evidence)
    return match.group(0) if match else None

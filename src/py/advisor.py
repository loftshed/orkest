#!/usr/bin/env python3
"""Advice-only advisor conversations: explicit ask, continue, back and status.

An advisor is an expert consulted through the existing `run_agent.py consult` CLI. Its answer is
advice only: it grants no permission, never launches work, never switches accounts or profiles and
never takes over the lead. Advisor state stores only a handle to the consultation result and the
identity needed to enforce session, repository, profile and model continuity; it never stores the
question, answer or any transcript.

Deterministic controls (state, continuity, explicit operations) are separate from advisory advice.
Escalation advice is classified deterministically and may only name a candidate from a permitted set.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

STATE_SCHEMA = "orchestrate.advisor.v1"
RESULT_SCHEMA = "agent-executor.consultation.v1"
ADVICE_SCHEMA = "orchestrate.advisor-advice.v1"
EXIT_BAD_ARGUMENTS = 4
EXIT_FAILED = 1
HOSTS = ("claude", "codex", "agy", "opencode", "kiro")
INTENTS = ("question", "investigate", "review")
ELIGIBLE_STATUSES = ("answered", "empty_output")
FORBIDDEN_CONTROLS = (
    ("account", "--account"),
    ("profile", "--profile"),
    ("claude_config_dir", "--claude-config-dir"),
    ("billing_mode", "--billing-mode"),
    ("ignore_quota", "--ignore-quota"),
    ("allow_credits", "--allow-credits"),
    ("detach", "--detach"),
)

ESCALATION_LABELS = {
    "missing_context": "missing context",
    "denied_action": "denied actions",
    "simple_request": "simple requests",
    "narrow_consultation": "narrow consultations",
    "hard_work": "hard work",
    "repeated_substantive_failures": "repeated substantive failures",
}


class AdvisorError(Exception):
    """A refused or failed advisor operation, with the process exit code to report."""

    def __init__(self, message: str, exit_code: int = EXIT_BAD_ARGUMENTS) -> None:
        super().__init__(message)
        self.exit_code = exit_code


def _sibling(name: str) -> Any:
    cache = globals().setdefault("_sibling_modules", {})
    module = cache.get(name)
    if module is not None:
        return module
    path = Path(__file__).with_name(name + ".py")
    spec = importlib.util.spec_from_file_location("advisor_" + name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    cache[name] = module
    return module


def cache_home() -> Path:
    return _sibling("runtime_paths").cache_home()


def _now() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="seconds")


def _error(message: str, exit_code: int = EXIT_BAD_ARGUMENTS) -> AdvisorError:
    return AdvisorError(message, exit_code)


# ---------------------------------------------------------------------------
# Deterministic escalation advice. This never launches anything or changes state.
# ---------------------------------------------------------------------------


def _boolean_signals(signals: Mapping[str, Any], keys: tuple[str, ...], label: str) -> bool:
    values: list[bool] = []
    for key in keys:
        if key not in signals or signals[key] is None:
            continue
        value = signals[key]
        if not isinstance(value, bool):
            raise ValueError(f"escalation signal {key!r} must be true or false")
        values.append(value)
    if values and any(value != values[0] for value in values):
        raise ValueError(f"conflicting {label} signals")
    return any(values)


def _repeated_failure_signal(signals: Mapping[str, Any]) -> bool:
    repeated = _boolean_signals(signals, ("repeated_substantive_failures",), "repeated failure")
    counts: list[int] = []
    for key in ("substantive_failures", "failures", "failure_count"):
        if key not in signals or signals[key] is None:
            continue
        value = signals[key]
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise ValueError(f"escalation signal {key!r} must be a non-negative integer")
        counts.append(value)
    if len(set(counts)) > 1:
        raise ValueError("conflicting substantive failure counts")
    explicit = signals.get("repeated_substantive_failures")
    if counts:
        if counts[0] >= 2:
            if explicit is False:
                raise ValueError("conflicting repeated failure signals")
            return True
        if explicit is True:
            raise ValueError("conflicting repeated failure signals")
    return repeated


def classify_escalation(signals: Mapping[str, Any]) -> str:
    """Classify a lead situation into one deterministic escalation category."""
    if not isinstance(signals, Mapping):
        raise ValueError("escalation signals must be an object")
    denied = _boolean_signals(signals, ("denied_action", "denied_actions"), "denied action")
    stopped = _boolean_signals(signals, ("explicit_stop", "stop"), "explicit stop")
    missing = _boolean_signals(signals, ("missing_context",), "missing context")
    simple = _boolean_signals(signals, ("simple_request", "simple_requests"), "simple request")
    narrow = _boolean_signals(signals, ("narrow_consultation", "narrow_consultations"), "narrow consultation")
    hard = _boolean_signals(signals, ("hard_work",), "hard work")
    repeated = _repeated_failure_signal(signals)
    if denied or stopped:
        return "denied_action"
    active = [
        kind
        for kind, present in (
            ("missing_context", missing),
            ("simple_request", simple),
            ("narrow_consultation", narrow),
            ("hard_work", hard),
            ("repeated_substantive_failures", repeated),
        )
        if present
    ]
    if len(active) > 1:
        raise ValueError(f"conflicting escalation signals: {', '.join(active)}")
    if not active:
        raise ValueError("escalation signals match none of the supported categories")
    return active[0]


def _permitted_candidates(candidates: Any) -> list[dict[str, Any]]:
    if candidates is None:
        return []
    if not isinstance(candidates, list | tuple):
        raise ValueError("permitted candidates must be an array")
    normalized: list[dict[str, Any]] = []
    seen: set[tuple[Any, ...]] = set()
    for item in candidates:
        if not isinstance(item, Mapping):
            raise ValueError("each permitted candidate must be an object with engine and model")
        engine = item.get("engine")
        model = item.get("model")
        if not isinstance(engine, str) or not engine.strip() or not isinstance(model, str) or not model.strip():
            raise ValueError("each permitted candidate needs a non-empty engine and model")
        engine = engine.strip()
        model = model.strip()
        if engine not in HOSTS:
            raise ValueError(f"permitted candidate has unknown engine {engine!r}")
        candidate: dict[str, Any] = {"engine": engine, "model": model}
        for field in ("effort", "variant", "route"):
            if field not in item or item[field] is None:
                continue
            value = item[field]
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"permitted candidate {field} must be non-empty text")
            candidate[field] = value.strip()
        key = (
            candidate["engine"],
            candidate["model"],
            candidate.get("effort"),
            candidate.get("variant"),
            candidate.get("route"),
        )
        if key in seen:
            continue
        seen.add(key)
        normalized.append(candidate)
    return normalized


def _bind_candidate(requested: Any, permitted: list[dict[str, Any]]) -> dict[str, Any] | None:
    if requested is None:
        return None
    constraints: dict[str, str] = {}
    if isinstance(requested, Mapping):
        engine, model = requested.get("engine"), requested.get("model")
        if engine is not None and (not isinstance(engine, str) or not engine.strip()):
            raise ValueError("a suggested candidate engine must be non-empty text")
        if not isinstance(model, str) or not model.strip():
            raise ValueError("a suggested candidate needs a non-empty model")
        engine = engine.strip() if isinstance(engine, str) else None
        model = model.strip()
        for field in ("effort", "variant", "route"):
            if field not in requested or requested[field] is None:
                continue
            value = requested[field]
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"a suggested candidate {field} must be non-empty text")
            constraints[field] = value.strip()
    elif isinstance(requested, str) and requested.strip():
        raw = requested.strip()
        if "/" in raw:
            engine, model = raw.split("/", 1)
            engine, model = engine.strip(), model.strip()
            if not engine or not model:
                raise ValueError("a suggested candidate must name an engine and model")
        else:
            engine, model = None, raw
    else:
        raise ValueError("a suggested candidate must be an object or model identifier")
    matches = []
    for candidate in permitted:
        identifier = f"{candidate['engine']}/{candidate['model']}"
        if engine is not None and candidate["engine"] != engine:
            continue
        if model != candidate["model"] and model != identifier:
            continue
        if any(candidate.get(field) != value for field, value in constraints.items()):
            continue
        matches.append(candidate)
    if not matches:
        raise ValueError("the suggested candidate is not in the permitted candidate set or conflicts with it")
    if len(matches) > 1:
        raise ValueError("the suggested candidate is ambiguous across the permitted candidate set")
    return matches[0]


def escalation_advice(
    signals: Mapping[str, Any],
    *,
    permitted_candidates: Any = None,
) -> dict[str, Any]:
    """Deterministic advice bound to a permitted candidate set; never an automatic dispatch."""
    kind = classify_escalation(signals)
    permitted = _permitted_candidates(permitted_candidates)
    requested = signals.get("candidate") if isinstance(signals, Mapping) else None
    suggested = _bind_candidate(requested, permitted)
    actions = {
        "missing_context": (
            "request_context",
            "Ask the lead or user for the missing context; do not ask an advisor to guess it.",
        ),
        "denied_action": (
            "return_to_lead",
            "Report the denied action or explicit stop and return to the lead; never retry, switch accounts or route around it.",
        ),
        "simple_request": (
            "handle_directly",
            "Handle the simple request directly; no advisor or escalation is needed.",
        ),
        "narrow_consultation": (
            "explicit_advisor_ask",
            "Ask one narrow question explicitly and keep ownership with the lead.",
        ),
        "hard_work": (
            "plan_and_own_work",
            "Keep ownership, plan and do the hard work; do not automatically dispatch another model.",
        ),
        "repeated_substantive_failures": (
            "explicit_advisor_review",
            "Stop repeating the failed attempt; ask an advisor explicitly with the failure evidence and return its handback to the lead.",
        ),
    }
    action, reason = actions[kind]
    candidate = suggested if kind in {"narrow_consultation", "repeated_substantive_failures"} else None
    if kind in {"narrow_consultation", "repeated_substantive_failures"} and candidate is None:
        if not permitted:
            action = "no_permitted_candidate"
        elif len(permitted) == 1:
            candidate = permitted[0]
        else:
            raise ValueError("multiple permitted candidates exist; suggest one explicitly")
    return {
        "schema": ADVICE_SCHEMA,
        "kind": kind,
        "category": ESCALATION_LABELS[kind],
        "action": action,
        "owner": "lead",
        "advice_only": True,
        "automatic_dispatch": False,
        "account_switch": False,
        "reason": reason,
        "candidate": candidate,
        "permitted_candidates": permitted,
    }


# ---------------------------------------------------------------------------
# Local state handles, keyed by workspace and conversation. No transcript.
# ---------------------------------------------------------------------------


def _resolve_workspace(value: str | None, *, required: bool = False) -> Path:
    if value is None:
        if required:
            raise _error("--workspace/--cwd target is required on ask")
        raw = os.getcwd()
    else:
        if not isinstance(value, str) or not value.strip():
            raise _error("--workspace/--cwd must not be empty")
        raw = value
    workspace = Path(raw).expanduser().resolve()
    if not workspace.is_dir():
        raise _error(f"workspace is not a directory: {workspace}")
    return workspace


def _resolve_conversation(value: str | None) -> str:
    text = "default" if value is None else str(value).strip()
    if not text:
        raise _error("--conversation must not be empty")
    if len(text) > 256 or any(ord(char) < 32 for char in text):
        raise _error("--conversation must be a single line of at most 256 characters")
    return text


def state_path(workspace: Path, conversation: str) -> Path:
    key = hashlib.sha256(f"{workspace.resolve()}\0{conversation}".encode()).hexdigest()
    return cache_home() / "advisor-v1" / f"{key}.json"


@contextlib.contextmanager
def _conversation_lock(workspace: Path, conversation: str):
    path = state_path(workspace, conversation).with_suffix(".lock")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.parent.chmod(0o700)
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        with contextlib.suppress(OSError):
            os.fchmod(descriptor, 0o600)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EAGAIN):
                raise _error(
                    "another advisor action is already in progress for this conversation", EXIT_BAD_ARGUMENTS
                ) from exc
            raise
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)


def _load_state(workspace: Path, conversation: str) -> dict[str, Any] | None:
    path = state_path(workspace, conversation)
    if not path.exists():
        return None
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise _error(f"advisor state is malformed or cannot be read: {exc}") from exc
    if not isinstance(state, dict) or state.get("schema") != STATE_SCHEMA:
        raise _error("advisor state is malformed; ask a fresh question")
    if state.get("workspace") != str(workspace.resolve()) or state.get("conversation") != conversation:
        raise _error("advisor state is malformed for this workspace and conversation")
    if state.get("phase") not in ("advising", "returned"):
        raise _error("advisor state has an unknown phase; ask a fresh question")
    for field in ("result_path", "engine", "model", "session_id"):
        if not isinstance(state.get(field), str) or not state[field].strip():
            raise _error(f"advisor state is malformed: missing {field}; ask a fresh question")
    return state


def _save_state(workspace: Path, conversation: str, state: dict[str, Any]) -> None:
    path = state_path(workspace, conversation)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.parent.chmod(0o700)
    temporary = path.parent / f".{path.name}.{os.getpid()}.tmp"
    try:
        temporary.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        temporary.chmod(0o600)
        os.replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink()


def _absolute_handle(value: Any) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise _error("the consultation result has no result handle", EXIT_FAILED)
    path = Path(value).expanduser()
    if not path.is_absolute():
        path = (Path.cwd() / path).resolve()
    return path


def _validate_result(result: Any, *, handle: Path | None = None, allow_native_handoff: bool = False) -> dict[str, Any]:
    if not isinstance(result, dict) or result.get("schema") != RESULT_SCHEMA:
        raise _error("consult returned no valid consultation result", EXIT_FAILED)
    status = result.get("status")
    transport = result.get("transport")
    if status == "native_handoff" and transport == "native":
        if not allow_native_handoff:
            raise _error("a follow-up needs the executor session that answered", EXIT_FAILED)
        for field in ("engine", "model"):
            if not isinstance(result.get(field), str) or not result[field].strip():
                raise _error(f"native handoff result is malformed: missing {field}", EXIT_FAILED)
        if handle is None:
            handle = _absolute_handle(result.get("result_path"))
        return {**result, "result_path": str(handle)}
    if transport != "executor":
        raise _error("advisor needs an executor consultation; refusing a non-executor result", EXIT_FAILED)
    if status not in ELIGIBLE_STATUSES and not _sibling("consult").resumable_timeout(result):
        raise _error(f"advisor needs an answer with a resumable session, not status {status!r}", EXIT_FAILED)
    for field in ("engine", "model", "session_id"):
        if not isinstance(result.get(field), str) or not result[field].strip():
            raise _error(f"consultation result is malformed: missing {field}", EXIT_FAILED)
    if status == "answered" and not isinstance(result.get("answer"), str):
        raise _error("consultation result is malformed: answered without an answer", EXIT_FAILED)
    if result.get("uncertainty") is not None and not isinstance(result.get("uncertainty"), str):
        raise _error("consultation result is malformed: uncertainty is not text", EXIT_FAILED)
    if handle is None:
        handle = _absolute_handle(result.get("result_path"))
    return {**result, "result_path": str(handle)}


def _load_handle_result(state: Mapping[str, Any]) -> dict[str, Any]:
    handle = _absolute_handle(state.get("result_path"))
    try:
        result = json.loads(handle.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise _error(f"advisor result handle cannot be read: {exc}") from exc
    result = _validate_result(result, handle=handle)
    checks = (
        ("status", "status"),
        ("engine", "engine"),
        ("model", "model"),
        ("session_id", "session_id"),
        ("intent", "intent"),
        ("variant", "variant"),
        ("repository", "read"),
        ("expert_workspace", "workspace"),
        ("claude_config_dir", "claude_config_dir"),
        ("claude_account_home", "claude_account_home"),
        ("codex_home", "codex_home"),
        ("agy_home", "agy_home"),
        ("agy_app_data_dir", "agy_app_data_dir"),
        ("account_id", "account_id"),
        ("account_alias", "account_alias"),
        ("account_provider", "account_provider"),
        ("account_billing", "account_billing"),
    )
    for state_field, result_field in checks:
        if state.get(state_field) != result.get(result_field):
            raise _error(
                f"stored advisor handle no longer matches its {result_field}; ask a fresh question",
                EXIT_BAD_ARGUMENTS,
            )
    return result


def _identity_state(
    workspace: Path,
    conversation: str,
    result: Mapping[str, Any],
    *,
    created_at: str | None,
) -> dict[str, Any]:
    now = _now()
    effort = result.get("effort") if isinstance(result.get("effort"), dict) else {}
    return {
        "schema": STATE_SCHEMA,
        "workspace": str(workspace.resolve()),
        "conversation": conversation,
        "phase": "advising",
        "policy": "advice-only",
        "status": result["status"],
        "result_path": str(_absolute_handle(result.get("result_path"))),
        "intent": result.get("intent"),
        "route": result.get("route"),
        "engine": result.get("engine"),
        "model": result.get("model"),
        "requested_model": result.get("requested_model"),
        "model_observed": list(result.get("model_observed") or []),
        "effort": effort.get("bound") or effort.get("requested"),
        "variant": result.get("variant"),
        "session_id": result.get("session_id"),
        "repository": result.get("read"),
        "expert_workspace": result.get("workspace"),
        "claude_config_dir": result.get("claude_config_dir"),
        "claude_account_home": result.get("claude_account_home"),
        "codex_home": result.get("codex_home"),
        "agy_home": result.get("agy_home"),
        "agy_app_data_dir": result.get("agy_app_data_dir"),
        "account_id": result.get("account_id"),
        "account_alias": result.get("account_alias"),
        "account_provider": result.get("account_provider"),
        "account_billing": result.get("account_billing"),
        "explicit_account": bool(result.get("explicit_account")),
        "created_at": created_at or now,
        "updated_at": now,
    }


CONTINUITY_FIELDS = (
    "session_id",
    "engine",
    "model",
    "intent",
    "read",
    "workspace",
    "variant",
    "claude_config_dir",
    "claude_account_home",
    "codex_home",
    "agy_home",
    "agy_app_data_dir",
    "account_id",
    "account_alias",
    "account_provider",
    "account_billing",
)


def _check_result_continuity(previous: Mapping[str, Any], current: Mapping[str, Any]) -> None:
    for field in CONTINUITY_FIELDS:
        if previous.get(field) != current.get(field):
            label = {
                "session_id": "session",
                "read": "repository",
                "claude_config_dir": "profile",
                "claude_account_home": "profile",
                "account_id": "account",
                "account_alias": "account",
                "model": "model",
            }.get(field, field.replace("_", " "))
            raise _error(
                f"the advisor answer changed its {label}; enforce continuity and ask a fresh question",
                EXIT_FAILED,
            )


_LIFECYCLE_LINE = re.compile(r"^AGENT_LIFECYCLE=[A-Za-z0-9_.-]+(?: .*)?$")


def _result_from_output(text: str) -> tuple[dict[str, Any] | None, Path | None]:
    payload_lines = [line for line in text.splitlines() if not _LIFECYCLE_LINE.match(line)]
    raw = "\n".join(payload_lines).strip()
    if not raw:
        return None, None
    try:
        loaded = json.loads(raw)
    except ValueError:
        return None, None
    if not isinstance(loaded, dict):
        return None, None
    result_path = loaded.get("result_path")
    handle: Path | None = None
    if isinstance(result_path, str) and result_path.strip():
        path = Path(result_path).expanduser()
        handle = path if path.is_absolute() else (Path.cwd() / path).resolve()
    return loaded, handle


def _run_consult(argv: list[str], *, workspace: Path, allow_native_handoff: bool = False) -> dict[str, Any]:
    command = [sys.executable, str(Path(__file__).with_name("run_agent.py").resolve()), "consult", *argv]
    # A denied consultation must never retry in another billing context.
    completed = subprocess.run(
        command,
        capture_output=True,
        text=True,
        check=False,
        cwd=str(workspace),
        env={**os.environ, "ORCHESTRATE_AUTO_ACCOUNT": "0"},
    )
    result, handle = _result_from_output(completed.stdout)
    if completed.returncode != 0 and result and result.get("writes_allowed") is False:
        consult = _sibling("consult")
        if (completed.returncode == consult.EXIT_EMPTY_OUTPUT and result.get("status") == "empty_output") or (
            completed.returncode == consult.EXIT_TIMED_OUT and consult.resumable_timeout(result)
        ):
            validated = _validate_result(result, handle=handle)
            return {**validated, "_failed_exit": completed.returncode}
    if completed.returncode != 0:
        message = result.get("error") if isinstance(result, dict) else None
        if not isinstance(message, str) or not message.strip():
            message = (completed.stderr or completed.stdout).strip() or f"consult exited {completed.returncode}"
        raise _error(f"consult failed: {message}", int(completed.returncode or EXIT_FAILED))
    if result is None:
        detail = (completed.stderr or completed.stdout).strip()
        raise _error(f"consult returned no readable result{': ' + detail if detail else ''}", EXIT_FAILED)
    return _validate_result(result, handle=handle, allow_native_handoff=allow_native_handoff)


# ---------------------------------------------------------------------------
# Argument validation and output.
# ---------------------------------------------------------------------------


def _refuse_controls(args: argparse.Namespace) -> None:
    for attribute, option in FORBIDDEN_CONTROLS:
        value = getattr(args, attribute, None)
        if value not in (None, False):
            raise _error(
                f"{option} is not accepted by advisor: it never selects or switches accounts, profiles or quota controls"
            )


def _question(args: argparse.Namespace) -> str:
    flag = getattr(args, "question", None)
    positional = getattr(args, "question_text", None)
    if flag is not None and positional is not None:
        raise _error("pass the question once, with --question or as a positional argument")
    value = flag if flag is not None else positional
    if not isinstance(value, str) or not value.strip():
        raise _error("--question is required")
    return _caller_input(value, "question")


def _caller_input(value: str, name: str) -> str:
    """Consult starts in the target workspace. Anchor file arguments before changing cwd."""
    if not isinstance(value, str) or not value.strip():
        raise _error(f"--{name} must not be empty")
    if not value.startswith("@"):
        return value
    path = Path(value[1:]).expanduser().resolve()
    if not path.is_file():
        raise _error(f"{name} file cannot be read: {path}")
    return f"@{path}"


def _attachments(values: list[Path]) -> list[str]:
    paths: list[str] = []
    for value in values:
        path = Path(value).expanduser()
        if _sibling("consult").is_secret_path(path):
            raise _error("Refusing an attachment with a credential filename or directory")
        path = path.resolve()
        if not path.is_file():
            raise _error(f"attachment file cannot be read: {path}")
        paths.append(str(path))
    return paths


def _repository(value: Path | None) -> Path | None:
    if value is None:
        return None
    path = Path(value).expanduser().resolve()
    if not path.is_dir():
        raise _error(f"repository directory does not exist: {path}")
    return path


def _single_model(value: str | None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise _error("--model must not be empty")
    if "," in value:
        raise _error("advisor asks one expert session; multiple models need separate explicit questions")
    return value.strip()


def _route(value: str | None) -> str | None:
    if value is None:
        return None
    if not value.strip():
        raise _error("--route must not be empty")
    return value.strip()


def _output_format(args: argparse.Namespace) -> str:
    return "json" if getattr(args, "json", False) else getattr(args, "format", "text")


def _record(state: Mapping[str, Any], result: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "status": result.get("status"),
        "phase": state.get("phase"),
        "conversation": state.get("conversation"),
        "workspace": state.get("workspace"),
        "intent": result.get("intent"),
        "transport": result.get("transport"),
        "engine": result.get("engine"),
        "model": result.get("model"),
        "model_observed": list(result.get("model_observed") or []),
        "effort": (result.get("effort") or {}).get("bound") or (result.get("effort") or {}).get("requested")
        if isinstance(result.get("effort"), dict)
        else state.get("effort"),
        "variant": result.get("variant"),
        "route": result.get("route"),
        "session_id": result.get("session_id"),
        "repository": result.get("read"),
        "profile": result.get("claude_config_dir") or result.get("claude_account_home"),
        "account": result.get("account_alias") or result.get("account_id"),
        "result_path": str(_absolute_handle(result.get("result_path") or state.get("result_path"))),
        "answer": result.get("answer"),
        "uncertainty": result.get("uncertainty"),
        "answer_format": result.get("answer_format"),
        "policy": "advice-only",
        "advice_only": True,
    }


def _print_record(record: Mapping[str, Any], *, format: str, handback: bool = False) -> None:
    if format == "json":
        payload = dict(record)
        if handback:
            payload.update({"handback": "lead", "sent": False})
        print(json.dumps(payload, indent=2, ensure_ascii=True))
        return
    if handback:
        print("ADVISOR_HANDBACK=lead")
        print("ADVISOR_SENT=false")
        print("ADVISOR_NOTE=printed for the lead; nothing was sent and the lead remains in charge")
    print(f"ADVISOR_STATUS={record.get('status')}")
    print(f"ADVISOR_PHASE={record.get('phase')}")
    print("ADVISOR_POLICY=advice-only")
    print(f"ADVISOR_CONVERSATION={record.get('conversation')}")
    print(f"ADVISOR_WORKSPACE={record.get('workspace')}")
    print(f"ADVISOR_INTENT={record.get('intent')}")
    print(f"ADVISOR_TRANSPORT={record.get('transport')}")
    print(f"ADVISOR_ENGINE={record.get('engine')}")
    print(f"ADVISOR_MODEL={record.get('model')}")
    if record.get("model_observed"):
        print(f"ADVISOR_MODEL_OBSERVED={','.join(record['model_observed'])}")
    print(f"ADVISOR_SESSION={record.get('session_id')}")
    if record.get("repository"):
        print(f"ADVISOR_REPOSITORY={record['repository']}")
    if record.get("route"):
        print(f"ADVISOR_ROUTE={record['route']}")
    if record.get("profile"):
        print(f"ADVISOR_PROFILE={record['profile']}")
    if record.get("account"):
        print(f"ADVISOR_ACCOUNT={record['account']}")
    print(f"ADVISOR_RESULT={record.get('result_path')}")
    print("--- ANSWER ---")
    answer = record.get("answer")
    print(answer if isinstance(answer, str) else "(no answer)")
    print("--- UNCERTAINTY ---")
    uncertainty = record.get("uncertainty")
    print(uncertainty if isinstance(uncertainty, str) else "(none stated)")
    print("--- END ---")


def _print_native_handoff(result: Mapping[str, Any], *, format: str) -> None:
    record = {
        "status": "native_handoff",
        "phase": "handoff",
        "transport": "native",
        "host": result.get("host"),
        "engine": result.get("engine"),
        "model": result.get("model"),
        "model_observed": list(result.get("model_observed") or []),
        "result_path": str(_absolute_handle(result.get("result_path"))),
        "native_instructions": result.get("native_instructions"),
        "policy": "advice-only",
        "advice_only": True,
        "handback": "lead",
        "sent": False,
    }
    if format == "json":
        print(json.dumps(record, indent=2, ensure_ascii=True))
        return
    print("ADVISOR_STATUS=native_handoff")
    print("ADVISOR_PHASE=handoff")
    print("ADVISOR_TRANSPORT=native")
    print(f"ADVISOR_ENGINE={record.get('engine')}")
    print(f"ADVISOR_MODEL={record.get('model')}")
    print(f"ADVISOR_RESULT={record.get('result_path')}")
    print("ADVISOR_HANDBACK=lead")
    print("ADVISOR_SENT=false")
    print("ADVISOR_POLICY=advice-only")
    print("ADVISOR_NOTE=native tools belong to the host; nothing was sent and the lead remains in charge")
    print("--- NATIVE HANDOFF ---")
    instructions = record.get("native_instructions")
    print(instructions if isinstance(instructions, str) else "(no native instructions)")
    print("--- END ---")


def _continuity_args(args: argparse.Namespace, previous: Mapping[str, Any], state: Mapping[str, Any]) -> None:
    if args.engine and args.engine != previous.get("engine"):
        raise _error(f"a follow-up stays on {previous.get('engine')}; ask a fresh question to change the engine")
    if args.model:
        allowed = {previous.get("model"), previous.get("requested_model"), state.get("requested_model")}
        if args.model not in allowed:
            raise _error(
                f"a follow-up stays on {previous.get('model')}, the model that answered; ask a fresh question to change it"
            )
    if args.effort:
        effort = previous.get("effort") if isinstance(previous.get("effort"), dict) else {}
        if args.effort not in (effort.get("requested"), effort.get("bound")):
            raise _error(
                f"a follow-up stays on effort {effort.get('bound') or effort.get('requested')}; ask a fresh question to change it"
            )
    if args.variant and args.variant != previous.get("variant"):
        raise _error(f"a follow-up stays on variant {previous.get('variant')}; ask a fresh question to change it")
    expected_routes = {
        value for value in (previous.get("route"), state.get("route"), state.get("requested_route")) if value
    }
    if args.route and args.route not in expected_routes:
        raise _error("a follow-up keeps the route that answered; ask a fresh question to change it")
    if args.read is not None:
        requested = Path(args.read).expanduser().resolve()
        stored = previous.get("read")
        if not stored or requested != Path(str(stored)).resolve():
            raise _error("a follow-up keeps the repository it read; ask a fresh question for another one")
    if args.intent and args.intent != previous.get("intent"):
        raise _error(f"a follow-up keeps the {previous.get('intent')} intent; ask a fresh question to change it")


def _question_argv(args: argparse.Namespace, question: str) -> list[str]:
    context = list(getattr(args, "context", None) or [])
    argv = ["--question", question, "--format", "json"]
    for value in context:
        argv += ["--context", _caller_input(value, "context")]
    for value in _attachments(list(getattr(args, "attach", None) or [])):
        argv += ["--attach", value]
    if getattr(args, "diff", None) is not None:
        argv += ["--diff", str(args.diff)]
    argv.extend(f"--diff-path={name}" for name in getattr(args, "diff_path", []))
    if getattr(args, "timeout", None):
        argv += ["--timeout", str(args.timeout)]
    return argv


def _add_common(parser: argparse.ArgumentParser, *, suppress_defaults: bool = False) -> None:
    def default(value: Any) -> Any:
        return argparse.SUPPRESS if suppress_defaults else value

    parser.add_argument(
        "--workspace",
        "--cwd",
        dest="workspace",
        default=default(None),
        help="workspace for this conversation (required for ask, otherwise defaults to the current directory)",
    )
    parser.add_argument(
        "--conversation",
        "--session",
        dest="conversation",
        default=default(None),
        help="conversation identifier keyed with the workspace (default: default)",
    )
    parser.add_argument("--format", choices=("text", "json"), default=default("text"), help="Output format")
    parser.add_argument("--json", action="store_true", default=default(False), help="Shortcut for --format json")
    parser.add_argument("--account", default=default(None), help=argparse.SUPPRESS)
    parser.add_argument("--profile", default=default(None), help=argparse.SUPPRESS)
    parser.add_argument("--claude-config-dir", type=Path, default=default(None), help=argparse.SUPPRESS)
    parser.add_argument("--billing-mode", default=default(None), help=argparse.SUPPRESS)
    parser.add_argument("--ignore-quota", action="store_true", default=default(False), help=argparse.SUPPRESS)
    parser.add_argument("--allow-credits", action="store_true", default=default(False), help=argparse.SUPPRESS)
    parser.add_argument("--detach", action="store_true", default=default(False), help=argparse.SUPPRESS)


def _add_question_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--question", help="Question text, @FILE, or '-' for stdin")
    parser.add_argument("question_text", nargs="?", help=argparse.SUPPRESS)
    parser.add_argument("--context", action="append", default=[], help="Context text or @FILE; repeatable")
    parser.add_argument("--attach", action="append", type=Path, default=[], help="Text file to attach; repeatable")
    parser.add_argument(
        "--read",
        "--repository",
        "--repo",
        dest="read",
        type=Path,
        help="Repository the advisor may read (never write)",
    )
    parser.add_argument(
        "--diff-path",
        action="append",
        default=[],
        metavar="PATH",
        help="Limit --diff to this literal repository path (repeatable)",
    )
    parser.add_argument("--diff", nargs="?", const="HEAD", metavar="REF", help="Include git status and diff REF")
    parser.add_argument("--intent", choices=INTENTS, help="Consultation intent")
    parser.add_argument("--route", help="Explicit route role for the first question")
    parser.add_argument("--model", help="Explicit model for the first question (or the same model on continue)")
    parser.add_argument("--engine", choices=HOSTS, help="Explicit engine for the first question")
    parser.add_argument("--effort", help="Explicit reasoning effort for the first question")
    parser.add_argument("--variant", help="Explicit OpenCode variant for the first question")
    parser.add_argument("--timeout", help="Consultation duration such as 10m")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ork advisor",
        description=(
            "Ask an expert advisor for advice, continue the same eligible session, hand back to the lead, "
            "or inspect status. Advice-only mode. Only ask and continue can call a model. No account or profile is switched and "
            "the answer grants no permission."
        ),
        epilog=(
            "Operations are explicit: `ask` starts advice, `continue` follows up on the same executor session, "
            "`back` prints a handback to the lead without sending it, and `status` reads the stored handle."
        ),
    )
    _add_common(parser)
    commands = parser.add_subparsers(dest="operation", required=True)

    ask = commands.add_parser("ask", help="Ask one explicit question and start a conversation")
    _add_common(ask, suppress_defaults=True)
    _add_question_options(ask)

    follow = commands.add_parser("continue", help="Ask another question in the same eligible expert session")
    _add_common(follow, suppress_defaults=True)
    _add_question_options(follow)

    back = commands.add_parser("back", help="Return to the lead without sending anything")
    _add_common(back, suppress_defaults=True)

    status = commands.add_parser("status", help="Show the conversation identity, answer and uncertainty")
    _add_common(status, suppress_defaults=True)

    advise = commands.add_parser(
        "advise",
        aliases=("advice", "escalation"),
        help="Deterministic escalation advice bound to a permitted candidate set",
    )
    _add_common(advise, suppress_defaults=True)
    advise.add_argument("--packet", type=Path, help="JSON escalation signals file")
    advise.add_argument("--missing-context", action="store_true")
    advise.add_argument("--denied-action", "--denied-actions", dest="denied_action", action="store_true")
    advise.add_argument("--explicit-stop", "--stop", dest="explicit_stop", action="store_true")
    advise.add_argument("--simple-request", "--simple-requests", dest="simple_request", action="store_true")
    advise.add_argument(
        "--narrow-consultation", "--narrow-consultations", dest="narrow_consultation", action="store_true"
    )
    advise.add_argument("--hard-work", action="store_true")
    advise.add_argument(
        "--repeated-failures",
        "--repeated-substantive-failures",
        dest="repeated_failures",
        action="store_true",
    )
    advise.add_argument("--failures", type=int, help="Number of repeated substantive failures")
    advise.add_argument(
        "--permitted-candidates",
        type=Path,
        help="JSON array of permitted candidate objects (default: configured consultation routes)",
    )
    return parser


# ---------------------------------------------------------------------------
# Operations.
# ---------------------------------------------------------------------------


def command_ask(args: argparse.Namespace) -> int:
    _refuse_controls(args)
    workspace = _resolve_workspace(args.workspace, required=True)
    conversation = _resolve_conversation(args.conversation)
    question = _question(args)
    model = _single_model(args.model)
    route = _route(args.route)
    read = _repository(args.read)
    argv = _question_argv(args, question)
    if read is not None:
        argv += ["--read", str(read)]
    if args.intent:
        argv += ["--intent", args.intent]
    if route:
        argv += ["--route", route]
    if model:
        argv += ["--model", model]
    if args.engine:
        argv += ["--engine", args.engine]
    if args.effort:
        argv += ["--effort", args.effort]
    if args.variant:
        argv += ["--variant", args.variant]
    with _conversation_lock(workspace, conversation):
        result = _run_consult(argv, workspace=workspace, allow_native_handoff=True)
        if result["status"] == "native_handoff":
            _print_native_handoff(result, format=_output_format(args))
            return 0
        state = _identity_state(workspace, conversation, result, created_at=None)
        if route and not state.get("requested_route"):
            state["requested_route"] = route
        if model and not state.get("requested_model"):
            state["requested_model"] = model
        _load_handle_result(state)
        _save_state(workspace, conversation, state)
    if result.get("_failed_exit"):
        raise _error(
            f"Advisor returned {result['status']}. No answer accepted. Use advisor continue with the same conversation. Result: {result['result_path']}",
            result["_failed_exit"],
        )
    _print_record(_record(state, result), format=_output_format(args))
    return 0


def command_continue(args: argparse.Namespace) -> int:
    _refuse_controls(args)
    workspace = _resolve_workspace(args.workspace)
    conversation = _resolve_conversation(args.conversation)
    question = _question(args)
    args.model = _single_model(args.model)
    args.route = _route(args.route)
    if args.read is not None:
        args.read = _repository(args.read)
    with _conversation_lock(workspace, conversation):
        state = _load_state(workspace, conversation)
        if state is None:
            raise _error("no advisor conversation exists for this workspace and conversation; ask first")
        if state["phase"] == "returned":
            raise _error("this conversation was returned to the lead; ask a fresh question")
        previous = _load_handle_result(state)
        _continuity_args(args, previous, state)
        argv = _question_argv(args, question)
        argv += ["--follow-up", state["result_path"], "--transport", "executor"]
        result = _run_consult(argv, workspace=workspace)
        _check_result_continuity(previous, result)
        updated = _identity_state(workspace, conversation, result, created_at=state.get("created_at"))
        if updated.get("route") is None and state.get("route") is not None:
            updated["route"] = state["route"]
        if updated.get("requested_model") is None and state.get("requested_model") is not None:
            updated["requested_model"] = state["requested_model"]
        if state.get("requested_route") and not updated.get("requested_route"):
            updated["requested_route"] = state["requested_route"]
        _load_handle_result(updated)
        _save_state(workspace, conversation, updated)
    if result.get("_failed_exit"):
        raise _error(
            f"Advisor returned {result['status']}. No answer accepted. Use advisor continue with the same conversation. Result: {result['result_path']}",
            result["_failed_exit"],
        )
    _print_record(_record(updated, result), format=_output_format(args))
    return 0


def command_back(args: argparse.Namespace) -> int:
    _refuse_controls(args)
    workspace = _resolve_workspace(args.workspace)
    conversation = _resolve_conversation(args.conversation)
    with _conversation_lock(workspace, conversation):
        state = _load_state(workspace, conversation)
        if state is None:
            raise _error("no advisor conversation exists for this workspace and conversation; ask first")
        result = _load_handle_result(state)
        if state["phase"] != "returned":
            state = {**state, "phase": "returned", "returned_at": _now(), "updated_at": _now()}
            _save_state(workspace, conversation, state)
    _print_record(_record(state, result), format=_output_format(args), handback=True)
    return 0


def command_status(args: argparse.Namespace) -> int:
    _refuse_controls(args)
    workspace = _resolve_workspace(args.workspace)
    conversation = _resolve_conversation(args.conversation)
    state = _load_state(workspace, conversation)
    if state is None:
        if _output_format(args) == "json":
            print(
                json.dumps(
                    {
                        "status": "none",
                        "phase": "none",
                        "conversation": conversation,
                        "workspace": str(workspace.resolve()),
                        "policy": "advice-only",
                        "advice_only": True,
                    },
                    indent=2,
                    ensure_ascii=True,
                )
            )
        else:
            print("ADVISOR_STATUS=none")
            print(f"ADVISOR_CONVERSATION={conversation}")
            print(f"ADVISOR_WORKSPACE={workspace.resolve()}")
        return 0
    result = _load_handle_result(state)
    _print_record(_record(state, result), format=_output_format(args))
    return 0


def check_recommendation(advice: dict[str, Any]) -> None:
    """Validate just the chosen candidate through the runner's shared daily catalog."""
    candidate = advice["candidate"]
    if not candidate:
        return
    engine, selector = candidate["engine"], candidate["model"]
    # Kiro discovery is login-specific and can open an ACP session. Leave that to explicit dispatch.
    if engine == "kiro" or os.environ.get("ORKEST_DISABLE_AUTO_MODEL_SYNC") == "1":
        status = "requires_explicit_check"
    else:
        runner = _sibling("run_agent")
        support = runner.bundled_module("execution_support")
        effort = candidate.get("effort")
        try:
            _, _, visible, model, _, catalog = runner.executor_preflight(engine, selector, requested_effort=effort)
            if model in visible:
                support.bind_effort(engine, model, effort, catalog)
                advice["candidate"] = {**candidate, "model": model}
                advice["catalog"] = {
                    "status": "verified",
                    "selector": selector,
                    "age_seconds": catalog.get("cache", {}).get("age_seconds"),
                }
                return
        except (runner.RunnerError, support.ContractError, OSError, ValueError, KeyError, TypeError):
            pass
        status = "unverified"
    advice.update(
        candidate=None,
        action="check_catalog",
        catalog={"status": status, "engine": engine, "selector": selector},
        reason=f"Check the current {engine} catalog and requested effort before choosing a specialist.",
    )


def command_advise(args: argparse.Namespace) -> int:
    _refuse_controls(args)
    signals: dict[str, Any] = {}
    if args.packet:
        try:
            loaded = json.loads(args.packet.expanduser().read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise _error(f"escalation packet cannot be read: {exc}") from exc
        if not isinstance(loaded, dict):
            raise _error("escalation packet must be a JSON object")
        signals.update(loaded)
    for flag, key in (
        ("missing_context", "missing_context"),
        ("denied_action", "denied_action"),
        ("explicit_stop", "explicit_stop"),
        ("simple_request", "simple_request"),
        ("narrow_consultation", "narrow_consultation"),
        ("hard_work", "hard_work"),
    ):
        value = getattr(args, flag)
        if value not in (None, False):
            signals[key] = value
    if args.repeated_failures:
        signals["repeated_substantive_failures"] = True
    if args.failures is not None:
        signals["substantive_failures"] = args.failures
    if args.permitted_candidates:
        try:
            candidates = json.loads(args.permitted_candidates.expanduser().read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise _error(f"permitted candidates cannot be read: {exc}") from exc
    else:
        try:
            candidates = _sibling("routes").route_candidates("consultation")
        except (OSError, ValueError, KeyError) as exc:
            raise _error(f"configured consultation routes cannot be read: {exc}") from exc
    try:
        advice = escalation_advice(signals, permitted_candidates=candidates)
        check_recommendation(advice)
    except ValueError as exc:
        raise _error(str(exc)) from exc
    if _output_format(args) == "json":
        print(json.dumps(advice, indent=2, ensure_ascii=True))
    else:
        print(f"ADVISOR_ADVICE_KIND={advice['kind']}")
        print(f"ADVISOR_ADVICE_CATEGORY={advice['category']}")
        print(f"ADVISOR_ADVICE_ACTION={advice['action']}")
        print(f"ADVISOR_ADVICE_OWNER={advice['owner']}")
        print("ADVISOR_ADVICE_ONLY=true")
        print("ADVISOR_AUTOMATIC_DISPATCH=false")
        print("ADVISOR_ACCOUNT_SWITCH=false")
        print(f"ADVISOR_ADVICE_REASON={advice['reason']}")
        if "catalog" in advice:
            print(f"ADVISOR_CATALOG={advice['catalog']['status']}")
        if advice["candidate"]:
            candidate = advice["candidate"]
            print(f"ADVISOR_CANDIDATE={candidate['engine']}/{candidate['model']}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code or 0)
    try:
        if args.operation == "ask":
            return command_ask(args)
        if args.operation == "continue":
            return command_continue(args)
        if args.operation == "back":
            return command_back(args)
        if args.operation == "status":
            return command_status(args)
        if args.operation in {"advise", "advice", "escalation"}:
            return command_advise(args)
        raise _error(f"unknown advisor operation {args.operation!r}")
    except AdvisorError as exc:
        print(f"advisor: {exc}", file=sys.stderr)
        return exc.exit_code


if __name__ == "__main__":
    raise SystemExit(main())

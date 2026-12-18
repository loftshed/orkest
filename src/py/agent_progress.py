#!/usr/bin/env python3
"""Record a session's display context without claiming work or changing workboard state."""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import hashlib
import json
import os
import shlex
import socket
import sys
from pathlib import Path
from typing import Any

import mailbox_work
import peer_mailbox as mailbox
import runtime_paths

SCHEMA = "orchestrate.progress.v1"
STAGES = ("planning", "working", "testing", "review", "blocked", "complete")
STALE_AFTER = dt.timedelta(minutes=30)
REMIND_AFTER = dt.timedelta(minutes=5)
ROLES_PATH = runtime_paths.runtime_root(__file__) / "references" / "workforce-roles.json"
ROLES_DATA = json.loads(ROLES_PATH.read_text(encoding="utf-8"))
ROLES = tuple(ROLES_DATA.keys())
ROLE_ALIASES = {alias: role_id for role_id, info in ROLES_DATA.items() for alias in (role_id, *info.get("aliases", ()))}


HARNESS_SESSION_VARIABLES = {
    "claude": "CLAUDE_CODE_SESSION_ID",
    "codex": "CODEX_THREAD_ID",
    "gemini": "ANTIGRAVITY_CONVERSATION_ID",
    "opencode": "OPENCODE_SESSION_ID",
}


def known_identities(peer: dict[str, Any]) -> set[str | None]:
    return {
        peer["session"],
        peer.get("nativeSession"),
        *(peer.get("nativeSessions") or []),
        *(peer.get("aliases") or []),
    }


def refuse_another_agents_session(base: Path, peer: dict[str, Any]) -> None:
    """Stop an agent overwriting another live agent's progress, for example by pasting the wrong ID.

    Refuses only when the caller's own harness names a different live session of the same harness.
    Anything uncertain is allowed: process trees differ by harness and install, and a false refusal
    would silence progress reporting. This guards against mistakes, not a hostile local process.
    """
    identities = [
        os.environ[name]
        for name in ("AGENT_MAILBOX_SESSION", *HARNESS_SESSION_VARIABLES.values())
        if os.environ.get(name)
    ]
    own = known_identities(peer) | {peer.get("parentSession")}
    own.discard(None)
    if own.intersection(identities):
        return
    harness = mailbox.detect_harness()
    caller = os.environ.get(HARNESS_SESSION_VARIABLES.get(harness or "", ""))
    if not caller or harness != peer.get("harness") or not mailbox.is_live(peer):
        return
    try:
        other = mailbox.session_peer(base, caller, harness=harness)
    except (mailbox.MailboxError, OSError, ValueError):
        return
    # Compared across known identities, so a parent resumed or cleared under a new ID still owns its subagents.
    if other and own.isdisjoint(known_identities(other) | {other.get("clearedFrom")}) and mailbox.is_live(other):
        raise mailbox.MailboxError(
            f"session {peer['session']!r} belongs to another live agent; you are {other['session']!r}"
        )


def normalize_role(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip().lower()
    if cleaned in {"", "none", "clear"}:
        return ""
    if cleaned not in ROLE_ALIASES:
        raise mailbox.MailboxError(f"progress role must be one of {', '.join(ROLES)} (or 'none' to clear)")
    return ROLE_ALIASES[cleaned]


def record_path(base: Path, session: str) -> Path:
    return base / "progress" / f"{mailbox.session_key(session)}.json"


def checkout_of(peer: dict[str, Any]) -> str:
    """The resolved checkout every progress writer records and read() compares."""
    return str(Path(peer.get("checkout") or peer["cwd"]).resolve())


def resolve_peer(base: Path, session: str) -> dict[str, Any] | None:
    """The mailbox peer for an exact key or a unique native alias (a resumed or renamed session)."""
    peer = mailbox.load(mailbox.peer_path(base, session))
    if mailbox.valid_peer(peer):
        return peer
    try:
        resolved = mailbox.session_peer(base, session, harness=mailbox.detect_harness())
        if resolved is None:
            resolved = mailbox.session_peer(base, session)
    except (mailbox.MailboxError, OSError, ValueError):
        return None
    return resolved if mailbox.valid_peer(resolved) else None


def work_context(assignments: list[dict[str, Any]]) -> str | None:
    """Bind a report to the active work identities, including an empty assignment set."""
    if not assignments:
        return None
    return hashlib.sha256(json.dumps(sorted(item["id"] for item in assignments)).encode()).hexdigest()


def read(base: Path, peer: dict[str, Any]) -> dict[str, Any] | None:
    """Ignore malformed records and context from another checkout, account or harness."""
    try:
        path = record_path(base, peer["session"])
        if not path.exists() or path.stat().st_size > 8192:
            return None
        row = mailbox.load(path)
        if (
            not isinstance(row, dict)
            or row.get("schema") != SCHEMA
            or row.get("session") != peer["session"]
            or row.get("harness") != peer["harness"]
            or row.get("machine") != socket.gethostname()
            or row.get("accountHome") != peer.get("accountHome")
            or row.get("checkout") != checkout_of(peer)
            or row.get("stage") not in STAGES
            or (row.get("role") is not None and row.get("role") not in ROLES)
            or not mailbox.valid_stamp(row.get("updatedAt"))
            or any(
                not isinstance(row.get(key), str) or not row[key].strip() or len(row[key]) > 160
                for key in ("goal", "task")
            )
        ):
            return None
        age = mailbox.now() - mailbox.parse_stamp(row["updatedAt"])
        if age < -dt.timedelta(minutes=5):
            return None
        return {**row, "stale": row["stage"] != "complete" and age > STALE_AFTER}
    except (OSError, TypeError, ValueError, RuntimeError):
        return None


def report(
    base: Path,
    peer: dict[str, Any],
    *,
    goal: str | None,
    task: str | None,
    stage: str | None,
    role: str | None = None,
) -> dict[str, Any]:
    path = record_path(base, peer["session"])
    normalized_role = normalize_role(role)
    with mailbox.locked(path):
        previous = read(base, peer) or {}
        context = work_context(mailbox_work.assigned(base, peer))
        if previous.get("workContext") != context:
            previous = {}  # Changed assignments require fresh context, even when their titles match.
        if task is not None and task != previous.get("task") and stage is None:
            raise mailbox.MailboxError("changing the task requires --stage so the previous task's phase is not reused")
        fields = {
            key: value if value is not None else previous.get(key)
            for key, value in (("goal", goal), ("task", task), ("stage", stage))
        }
        effective_role = previous.get("role") if normalized_role is None else (normalized_role or None)
        for key in ("goal", "task"):
            value = fields[key]
            if not isinstance(value, str) or not value.strip() or len(value) > 160:
                raise mailbox.MailboxError(
                    f"progress {key} requires 1-160 characters; supply all fields on the first update"
                )
            fields[key] = " ".join(value.split())
        if fields["stage"] not in STAGES:
            raise mailbox.MailboxError("progress stage must be planning, working, testing, review, blocked or complete")
        row = {
            "schema": SCHEMA,
            "session": peer["session"],
            "harness": peer["harness"],
            "machine": socket.gethostname(),
            "accountHome": peer.get("accountHome"),
            "checkout": checkout_of(peer),
            "workContext": context,
            **fields,
            **({"role": effective_role} if effective_role else {}),
            "updatedAt": mailbox.stamp(),
        }
        mailbox.write(path, row)
    with contextlib.suppress(Exception):
        mailbox_work.renew_leases(base, peer)
    return row


def reminder(base: Path, peer: dict[str, Any], *, starting: bool = False) -> str:
    """Remind at turn boundaries, never wake an idle agent or extend its turn."""
    if mailbox.is_run_peer(peer) or peer.get("delegatedRun"):
        return ""
    row = read(base, peer)
    assignments = mailbox_work.assigned(base, peer)
    changed = bool(
        row
        and (
            row.get("workContext") != work_context(assignments)
            or (assignments and not any(item["title"] == row["task"] for item in assignments))
        )
    )
    if not starting:
        # A completed report with no new assignment has nothing left to update.
        if row and not changed and (row["stage"] == "complete" or not row["stale"]):
            return ""
        last = peer.get("progressReminderAt")
        if mailbox.valid_stamp(last) and mailbox.now() - mailbox.parse_stamp(last) < REMIND_AFTER:
            return ""
    first = starting or not mailbox.valid_stamp(peer.get("progressReminderAt"))
    mailbox.annotate(base, peer["session"], progressReminderAt=mailbox.stamp())
    command = shlex.join(["python3", str(Path(__file__).resolve()), "--session", peer["session"]])
    health = "out of date" if changed else "stale" if row and row["stale"] else "recorded" if row else "not recorded"
    if not first:
        # One line after the first tutorial: the command template already landed at SessionStart.
        return (
            f"Orkest footer progress is {health}. Update: "
            f"{command} --goal 'overall goal' --task 'current task' --stage working."
        )
    return (
        f"Orkest footer progress is {health}. For substantive work, report your actual goal, task and stage with "
        f"{command} --goal 'overall goal' --task 'current task' --stage working. "
        "Later, --stage testing (or planning, working, review, blocked, complete) preserves the other fields; "
        "no extra fields confirms unchanged work. Update when the assignment or stage changes and before your final response. "
        "The workboard remains authoritative for claims, blockers and acceptance. "
        "Do not invent work for acknowledgments or infer completion from idle."
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--session",
        default=next(
            (
                os.environ[key]
                for key in (
                    "AGENT_MAILBOX_SESSION",
                    "CODEX_THREAD_ID",
                    "CLAUDE_CODE_SESSION_ID",
                    "ANTIGRAVITY_CONVERSATION_ID",
                    "OPENCODE_SESSION_ID",
                )
                if os.environ.get(key)
            ),
            None,
        ),
    )
    parser.add_argument("--goal")
    parser.add_argument("--task")
    parser.add_argument("--stage", choices=STAGES)
    parser.add_argument(
        "--role",
        help="preset workforce role (e.g. planner, scout, builder, reviewer, verifier, debugger, ui-designer, sweeper)",
    )
    args = parser.parse_args()
    try:
        base = mailbox.root()
        if not args.session:
            raise mailbox.MailboxError("pass --session with your native session ID")
        peer = resolve_peer(base, args.session)
        if not mailbox.valid_peer(peer) or mailbox.is_run_peer(peer):
            raise mailbox.MailboxError("register this interactive session with the peer mailbox first")
        refuse_another_agents_session(base, peer)
        if peer.get("harness") == "gemini":
            # Antigravity names its control endpoint only in the agent's own shell, which is where this
            # runs. Without it no peer can wake the conversation while it is idle, and asking the agent
            # to attach it by hand is easily skipped. It records nothing from another conversation's shell.
            with contextlib.suppress(Exception):
                mailbox.persist_agy_control(base, peer["session"], peer.get("pid"))
        result = report(base, peer, goal=args.goal, task=args.task, stage=args.stage, role=args.role)
        if peer.get("hcTerminalId"):
            # A missing Desktop or expired binding must not invalidate a saved report.
            with contextlib.suppress(Exception):
                import agent_terminal

                agent_terminal.refresh_hc_progress(base, peer)
        out = {key: result[key] for key in ("goal", "task", "stage", "updatedAt")}
        if "role" in result:
            out["role"] = result["role"]
        print(json.dumps(out))
        return 0
    except (mailbox.MailboxError, OSError) as error:
        print(f"Orkest progress: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

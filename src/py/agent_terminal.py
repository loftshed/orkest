"""Bind a visible native session to its Herdr pane, Orca terminal, or private Orkest tmux pane."""

from __future__ import annotations

import contextlib
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import time
from pathlib import Path
from typing import Any

import herdr_core_context
import orca_context
import peer_mailbox as mailbox
from herdr_context import canonical_endpoint, verified_agent
from herdr_context import endpoint as herdr_endpoint
from herdr_labels import bounded, codex_title_session, display_label, work_title

_SUBAGENT_MAX_STALE_SEC = 1800.0
ORCA_FIELDS = ("orcaPaneKey", "orcaTerminalHandle", "orcaWorkspaceId", "orcaTabId", "orcaEnvironment")
HC_FIELDS = ("hcTerminalId", "hcSocket", "hcSession", "hcBinary", "hcSyncedLabel", "hcSyncedAt")
# Re-verify and re-report pane metadata at least this often: a restarted Herdr server or an expired
# overlay keeps no label, and persisted herdrSyncedTitle cannot prove that it still has one.
HERDR_RESYNC_TTL_SEC = 90.0
HC_RESYNC_TTL_SEC = 90.0


def _clean_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())[:120]


def _extract_model_and_effort(
    peer_data: dict[str, Any] | None, payload: dict[str, Any] | None = None
) -> tuple[str, str, str]:
    payload = payload if isinstance(payload, dict) else {}
    peer = peer_data if isinstance(peer_data, dict) else {}
    raw_model = (
        peer.get("stepModel")
        or peer.get("executionModel")
        or peer.get("sessionModel")
        or peer.get("model")
        or payload.get("model")
    )
    raw_effort = peer.get("effort") or payload.get("effort")
    if isinstance(raw_model, dict):
        if not raw_effort:
            raw_effort = raw_model.get("effort") or raw_model.get("level")
        raw_model = raw_model.get("display_name") or raw_model.get("id") or ""
    if isinstance(raw_effort, dict):
        raw_effort = raw_effort.get("level") or raw_effort.get("effort") or ""
    if not raw_effort:
        raw_effort = payload.get("effortLevel") or payload.get("reasoning_effort") or peer.get("effortLevel") or ""
    model_str = _clean_text(raw_model)
    if model_str.lower() == "auto":
        model_str = ""
    effort_str = _clean_text(raw_effort)
    if effort_str == "—":
        effort_str = ""
    source_str = _clean_text(peer.get("modelSource") or ("runtime" if payload.get("model") else ""))
    return model_str, effort_str, source_str


def aggregate_children(base: Path, parent_peer: dict[str, Any]) -> dict[str, Any]:
    """Aggregate active observed children matching explicit parentSession, accountHome, and checkout."""
    parent_session = _clean_text(parent_peer.get("session"))
    parent_account = _clean_text(parent_peer.get("accountHome"))
    parent_checkout_raw = parent_peer.get("checkout") or parent_peer.get("cwd")
    if not parent_session or not isinstance(parent_checkout_raw, str) or not parent_checkout_raw.strip():
        return {"count": 0, "summary": "", "digest": "", "children": []}
    try:
        parent_checkout = str(Path(parent_checkout_raw).expanduser().resolve())
    except OSError:
        return {"count": 0, "summary": "", "digest": "", "children": []}

    active_children: list[dict[str, str]] = []
    moment = mailbox.now()
    if mailbox.peers_present(base):
        for _, peer in mailbox.peer_entries(base):
            if not isinstance(peer, dict) or peer.get("schema") != mailbox.PEER_SCHEMA:
                continue
            if not peer.get("isSubagent"):
                continue
            if _clean_text(peer.get("parentSession")) != parent_session:
                continue
            child_account = _clean_text(peer.get("accountHome"))
            if parent_account and child_account != parent_account:
                continue
            child_checkout_raw = peer.get("checkout") or peer.get("cwd")
            if not isinstance(child_checkout_raw, str) or not child_checkout_raw.strip():
                continue
            try:
                child_checkout = str(Path(child_checkout_raw).expanduser().resolve())
            except OSError:
                continue
            if child_checkout != parent_checkout:
                continue
            if peer.get("state") != "busy" or peer.get("lastStopReason"):
                continue
            if not mailbox.is_live(peer, moment):
                continue
            # Expire abandoned subagent records if no hook/progress arrived within the stale safety ceiling.
            seen_stamp = peer.get("lastSeenAt") or peer.get("startedAt")
            if isinstance(seen_stamp, str):
                with contextlib.suppress(ValueError):
                    age_sec = (moment - mailbox.parse_stamp(seen_stamp)).total_seconds()
                    if age_sec > _SUBAGENT_MAX_STALE_SEC:
                        continue
            model_str, effort_str, source_str = _extract_model_and_effort(peer)
            provenance = (
                "observed" if source_str == "runtime" and model_str else ("requested" if model_str else "unknown")
            )
            spec = f"{model_str}/{effort_str}" if model_str and effort_str else (model_str or effort_str or "subagent")
            active_children.append(
                {
                    "session": _clean_text(peer.get("session")),
                    "model": model_str,
                    "effort": effort_str,
                    "provenance": provenance,
                    "spec": spec,
                }
            )

    if not active_children:
        return {"count": 0, "summary": "", "digest": "", "children": []}

    count = len(active_children)
    noun = "1 child" if count == 1 else f"{count} children"
    specs: list[str] = []
    for item in active_children:
        label = item["spec"]
        if item["provenance"] == "observed" and item["model"]:
            label = f"{label} observed"
        if label not in specs:
            specs.append(label)
    detail = ", ".join(specs[:2])
    if len(specs) > 2:
        detail = f"{detail}, +{len(specs) - 2}"
    summary = f"{noun}: {detail}" if detail else noun
    digest = ";".join(
        f"{item['session']}:{item['model']}:{item['effort']}:{item['provenance']}" for item in active_children
    )
    return {"count": count, "summary": summary, "digest": digest, "children": active_children}


def _restore_herdr_parent_agent_session(peer_data: dict[str, Any], pane_id: str, endpoint: str) -> None:
    """Restore a parent Antigravity session ID on its Herdr pane after a child subagent hook overwrote it."""
    if (
        peer_data.get("harness") != "gemini"
        or os.environ.get("HERDR_ENV") != "1"
        or os.environ.get("HERDR_PANE_ID", "").strip() != pane_id
    ):
        return
    socket_path = os.environ.get("HERDR_SOCKET_PATH", "").strip() or endpoint
    if not socket_path:
        return
    seq = time.time_ns()
    params: dict[str, Any] = {
        "pane_id": pane_id,
        "source": "herdr:antigravity_cli",
        "agent": "agy",
        "seq": seq,
        "agent_session_id": peer_data["session"],
    }
    account_home = peer_data.get("accountHome")
    home_dir = (
        Path(account_home).expanduser() if isinstance(account_home, str) and account_home else Path.home() / ".gemini"
    )
    transcript = home_dir / "antigravity-cli/brain" / peer_data["session"] / ".system_generated/logs/transcript.jsonl"
    if transcript.is_file():
        params["agent_session_path"] = str(transcript)
    request = json.dumps(
        {
            "id": f"orkest:antigravity_cli:{seq}",
            "method": "pane.report_agent_session",
            "params": params,
        }
    )
    with contextlib.suppress(OSError), socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(0.3)
        client.connect(socket_path)
        client.sendall((request + "\n").encode())
        client.recv(4096)


def refresh_parent_pane(base: Path, parent_session: str | None) -> bool:
    """Refresh a parent session's Herdr pane metadata using its own recorded Herdr binding."""
    if not isinstance(parent_session, str) or not parent_session.strip():
        return False
    try:
        mailbox.session_key(parent_session)
        peer_data = mailbox.session_peer(base, parent_session)
    except (mailbox.MailboxError, OSError):
        return False
    if not isinstance(peer_data, dict) or peer_data.get("isSubagent") or peer_data.get("delegatedRun"):
        return False
    pane_id = _clean_text(peer_data.get("herdrPaneId"))
    endpoint = canonical_endpoint(_clean_text(peer_data.get("herdrEndpoint")))
    harness = _clean_text(peer_data.get("harness"))
    binary = _clean_text(peer_data.get("herdrBinary")) or os.environ.get("HERDR_BIN_PATH") or shutil.which("herdr")
    if not pane_id or not endpoint or not harness or not binary:
        return False
    _restore_herdr_parent_agent_session(peer_data, pane_id, endpoint)
    workspace_id = _clean_text(peer_data.get("herdrWorkspaceId")) or None
    return _sync_herdr_pane(
        base=base,
        session=peer_data["session"],
        harness=harness,
        peer_data=peer_data,
        payload={},
        pane_id=pane_id,
        workspace_id=workspace_id,
        endpoint=endpoint,
        binary=binary,
        force=False,
    )


def _resolve_structural_role(
    base: Path,
    session: str,
    harness: str | None,
    peer_data: dict[str, Any] | None,
    only_room: str | None = None,
) -> tuple[str, str, bool]:
    matched_room_id = ""
    structural_role = ""
    is_exact_conductor = False
    with contextlib.suppress(Exception):
        import agent_statusline_tmux

        if not isinstance(peer_data, dict):
            peer_data = mailbox.session_peer(base, session, harness=harness)
        peer_cwd = peer_data.get("checkout") or peer_data.get("cwd") if isinstance(peer_data, dict) else None
        aliases = (
            peer_data.get("aliases")
            if isinstance(peer_data, dict) and isinstance(peer_data.get("aliases"), list)
            else None
        )
        matched = agent_statusline_tmux.find_session_swarm_room(
            base,
            session,
            harness=harness,
            cwd=peer_cwd,
            aliases=aliases,
            only_room=only_room,
        )
        if isinstance(matched, dict) and isinstance(matched.get("id"), str):
            member_id = matched.get("_matchedMemberId")
            member = (
                matched.get("conductor")
                if member_id == "conductor"
                else next((agent for agent in matched.get("agents", []) if agent.get("id") == member_id), None)
            )
            binding = member.get("session") if isinstance(member, dict) else None
            bound_cwd = (
                (binding.get("cwd") if isinstance(binding, dict) else None)
                or (member.get("cwd") if isinstance(member, dict) else None)
                or matched.get("cwd")
            )
            if not peer_cwd or not bound_cwd or Path(peer_cwd).resolve() == Path(bound_cwd).resolve():
                matched_room_id = matched["id"]
                if matched.get("_matchedSessionId") in mailbox.native_session_ids(peer_data, base):
                    is_exact_conductor = member_id == "conductor"
                    structural_role = "Coordinator" if is_exact_conductor else "Lead"
    return matched_room_id, structural_role, is_exact_conductor


def discovery_available() -> bool:
    """Do not spawn a CLI merely to discover whether legacy Herdr TUI is installed/running."""
    if herdr_core_context.is_active():
        return False
    return Path(herdr_endpoint(dict(os.environ))).exists()


def _codex_title_pane(base: Path, session: str, binary: str, env: dict[str, str]) -> dict | None:
    identities = mailbox.native_session_ids(mailbox.session_peer(base, session, harness="codex"), base)
    sessions = set(identities)
    for _, peer in mailbox.peer_entries(base):
        if isinstance(peer, dict) and peer.get("harness") == "codex" and isinstance(peer.get("session"), str):
            sessions.update(mailbox.native_session_ids(peer, base))
    try:
        response = subprocess.run(
            [binary, "pane", "list"], env=env, capture_output=True, text=True, timeout=0.5, check=False
        )
        if response.returncode:
            return None
        panes = json.loads(response.stdout).get("result", {}).get("panes", [])
        matches = []
        for pane in panes:
            if not isinstance(pane, dict) or pane.get("agent") != "codex" or not pane.get("pane_id"):
                continue
            ref = pane.get("agent_session")
            if ref is not None and not (
                isinstance(ref, dict)
                and ref.get("kind") == "id"
                and ref.get("value") in identities
                and ref.get("agent") == "codex"
            ):
                continue
            if codex_title_session(pane.get("terminal_title"), sessions) in identities:
                matches.append(pane)
        return matches[0] if len(matches) == 1 else None
    except (OSError, ValueError, AttributeError, TypeError, subprocess.SubprocessError):
        return None


def _clear_herdr(base: Path, session: str, peer: dict, *, miss: bool = False) -> None:
    fields = {key: None for key in peer if key.startswith("herdr")}
    if miss:
        fields["herdrDiscoveryMissAt"] = peer.get("herdrDiscoveryMissAt") or time.time()
    if fields:
        mailbox.annotate(base, session, **fields)


def _sync_herdr_pane(
    *,
    base: Path,
    session: str,
    harness: str | None,
    peer_data: dict[str, Any] | None,
    payload: dict[str, Any],
    pane_id: str,
    workspace_id: str | None,
    endpoint: str,
    binary: str | None,
    force: bool = False,
    structural_role: str | None = None,
    occupant: dict | None = None,
) -> bool:
    if not isinstance(peer_data, dict):
        return False
    import agent_progress

    if structural_role is None:
        _, structural_role, _ = _resolve_structural_role(
            base, session, harness, peer_data, only_room=os.environ.get("ORKEST_SWARM_ROOM") or None
        )
    progress = agent_progress.read(base, peer_data) or {}
    title = work_title(progress, structural_role)
    display_agent = display_label(peer_data)
    # Display only: observed children never make the parent count as working (wake prompts use its own state).
    children = aggregate_children(base, peer_data)
    if children["count"]:
        # Shorten the name before the child summary, so the count and provenance stay visible.
        suffix = f" · {bounded(children['summary'], 56)}"
        display_agent = bounded(display_agent, max(16, 80 - len(suffix))) + suffix
    sync_key = f"{title}|{display_agent}|{children['digest']}"
    endpoint = str(Path(endpoint).expanduser().resolve())
    herdr_env = {**os.environ, "HERDR_SOCKET_PATH": endpoint}
    target = {"endpoint": endpoint, "pane": pane_id}
    previous_target = peer_data.get("herdrSyncedTarget")
    if isinstance(previous_target, dict):
        previous_target = {**previous_target, "endpoint": canonical_endpoint(previous_target.get("endpoint"))}
    synced_at = peer_data.get("herdrSyncedAt")
    expired = (
        not isinstance(synced_at, int | float)
        or isinstance(synced_at, bool)
        or not 0 <= time.time() - synced_at < HERDR_RESYNC_TTL_SEC
    )
    changed = force or expired or peer_data.get("herdrSyncedTitle") != sync_key or previous_target != target
    if occupant is None and changed and binary:
        occupant = verified_agent(
            binary, pane_id, mailbox.native_session_ids(peer_data, base), env=herdr_env, timeout=0.5
        )
    terminal_id = None
    if occupant:
        pane_id = occupant["pane_id"]
        workspace_id = occupant.get("workspace_id") or pane_id.split(":", 1)[0]
        terminal_id = occupant.get("terminal_id") if isinstance(occupant.get("terminal_id"), str) else None
    annotations: dict[str, Any] = {
        "terminalServer": None,
        "herdrPaneId": pane_id,
        "herdrWorkspaceId": workspace_id,
        "herdrEndpoint": endpoint,
        "herdrBinary": binary,
        "herdrDiscoveryMissAt": None,
    }
    for key in HC_FIELDS:
        if peer_data.get(key) is not None:
            annotations[key] = None
    if terminal_id:
        annotations["herdrTerminalId"] = terminal_id
    target = {"endpoint": endpoint, "pane": pane_id}
    terminal_changed = bool(terminal_id and terminal_id != peer_data.get("herdrTerminalId"))
    changed = (
        force
        or expired
        or terminal_changed
        or peer_data.get("herdrSyncedTitle") != sync_key
        or previous_target != target
    )
    if not changed:
        annotations["herdrSyncedTarget"] = target
    if changed and binary and occupant:
        ref = occupant.get("agent_session") or {}
        kind = ref.get("agent") or occupant.get("agent")
        if kind:
            cmd = [
                binary,
                "pane",
                "report-metadata",
                pane_id,
                "--source",
                "orkest",
                "--agent",
                kind,
                "--display-agent",
                display_agent,
                "--seq",
                str(time.time_ns()),
            ]
            cmd.extend(["--title", title] if title else ["--clear-title"])
            if ref.get("source") == "herdr:opencode":
                cmd.extend(["--applies-to-source", ref["source"]])
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                result = subprocess.run(cmd, env=herdr_env, capture_output=True, text=True, timeout=0.5, check=False)
                if result.returncode == 0:
                    annotations.update(herdrSyncedTitle=sync_key, herdrSyncedTarget=target, herdrSyncedAt=time.time())
    updates = {key: value for key, value in annotations.items() if peer_data.get(key) != value}
    if updates:
        mailbox.annotate(base, session, **updates)
    return True


def context(harness: str | None) -> tuple[str, str] | None:
    server = os.environ.get("ORKEST_TERMINAL_SERVER", "")
    pane = os.environ.get("TMUX_PANE", "")
    socket = os.environ.get("TMUX", "").split(",", 1)[0]
    if (
        not re.fullmatch(r"orkest-label-[0-9a-f]{12}", server)
        or not re.fullmatch(r"%[0-9]+", pane)
        or Path(socket).name != server
        or harness != os.environ.get("ORKEST_TERMINAL_HARNESS")
    ):
        return None
    return server, pane


def herdr_context(harness: str | None) -> tuple[str, str | None] | None:
    if os.environ.get("HERDR_ENV") != "1":
        return None
    pane = os.environ.get("HERDR_PANE_ID", "").strip()
    if not pane:
        return None
    expected_harness = os.environ.get("ORKEST_TERMINAL_HARNESS", "").strip()
    if expected_harness and harness and harness != expected_harness:
        return None
    workspace = os.environ.get("HERDR_WORKSPACE_ID", "").strip() or None
    return pane, workspace


def hc_terminal_context(harness: str | None) -> dict[str, str] | None:
    """The `herdr-core` terminal this hook runs in; legacy Herdr TUI wins when `HERDR_ENV=1`."""
    ctx = herdr_core_context.context()
    if not ctx:
        return None
    expected_harness = os.environ.get("ORKEST_TERMINAL_HARNESS", "").strip()
    if expected_harness and harness and harness != expected_harness:
        return None
    return ctx


def orca_terminal_context(harness: str | None) -> dict[str, str] | None:
    """The Orca IDE terminal this hook runs in; Herdr and `herdr-core` win when present."""
    if os.environ.get("HERDR_ENV") == "1" or herdr_core_context.is_active():
        return None
    context = orca_context.pane_context()
    if not context:
        return None
    expected_harness = os.environ.get("ORKEST_TERMINAL_HARNESS", "").strip()
    if expected_harness and harness and harness != expected_harness:
        return None
    return context


def refresh_hc_progress(base: Path, peer: dict[str, Any]) -> None:
    """Refresh only the reporting session's existing local Desktop binding."""
    if not peer.get("hcTerminalId") or peer.get("isSubagent") or peer.get("delegatedRun"):
        return
    ctx = hc_terminal_context(peer.get("harness"))
    if (
        ctx
        and ctx["terminalId"] == peer["hcTerminalId"]
        and ctx["socket"] == herdr_core_context.canonical_socket(peer.get("hcSocket"))
        and ctx["session"] == peer.get("hcSession")
    ):
        _bind_hc(base, peer["session"], peer.get("harness"), peer, {}, ctx)


def _quota_label(session: str, tid: str, harness: str, model: str) -> str:
    """Reuse the native cache reader, which verifies the peer's terminal binding."""
    from runtime_paths import ork_fast_bin

    if harness not in {"claude", "codex", "gemini"}:
        return ""
    try:
        result = subprocess.run(
            [str(ork_fast_bin()), "desktop-usage", session, tid, model],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=0.3,
            check=True,
        )
        row = json.loads(result.stdout)
        if not isinstance(row, dict) or "credit" in row:
            return ""
        keys = ("at", "stale", "5h", "7d", "5hReset", "7dReset")
        reading = {k: row[k] for k in keys if isinstance(row.get(k), int | float)}
        return json.dumps([session, harness, model, reading], separators=(",", ":"), allow_nan=False)
    except (OSError, ValueError, subprocess.SubprocessError):
        return ""


def _bind_hc(
    base: Path,
    session: str,
    harness: str | None,
    peer_data: dict[str, Any] | None,
    payload: dict[str, Any],
    ctx: dict[str, str],
    *,
    force: bool = False,
) -> bool:
    if not isinstance(peer_data, dict) or peer_data.get("sharedProcess"):
        return False
    import agent_progress

    matched_room_id, structural_role, is_exact_conductor = _resolve_structural_role(
        base, session, harness, peer_data, only_room=os.environ.get("ORKEST_SWARM_ROOM") or None
    )
    progress = agent_progress.read(base, peer_data) or {}
    agent_name = bounded(str(peer_data.get("name") or peer_data.get("person") or ""), 64)
    harness_str = (harness or str(peer_data.get("harness") or "")).strip()
    model_str, effort_str, _ = _extract_model_and_effort(peer_data, payload)
    selection = peer_data.get("agySelection") if harness_str == "gemini" else None
    selection = selection if isinstance(selection, dict) else {}
    model_str = _clean_text(selection.get("model")) or model_str
    effort_str = bounded(_clean_text(selection.get("effort")) or effort_str, 24)
    planner = _clean_text(selection.get("planner"))
    executor = _clean_text(selection.get("executor"))
    goal_str = bounded(str(progress.get("goal") or ""), 160)
    stage_str = bounded(str(progress.get("stage") or ""), 40)
    task_str = bounded(str(progress.get("task") or ""), 160)
    role_str = bounded(structural_role, 32)
    tid = ctx["terminalId"]
    sock = ctx["socket"]
    hc_session = ctx["session"]
    binary = herdr_core_context.resolve_hc_cli()

    sync_key = "|".join(
        [
            tid,
            sock,
            agent_name,
            harness_str,
            model_str,
            role_str,
            stage_str,
            task_str,
            matched_room_id,
            goal_str,
            effort_str,
            planner,
            executor,
        ]
    )
    synced_at = peer_data.get("hcSyncedAt")
    expired = (
        not isinstance(synced_at, int | float)
        or isinstance(synced_at, bool)
        or not 0 <= time.time() - synced_at < HC_RESYNC_TTL_SEC
    )
    changed = (
        force
        or expired
        or peer_data.get("hcSyncedLabel") != sync_key
        or peer_data.get("hcTerminalId") != tid
        or peer_data.get("hcSocket") != sock
    )
    annotations: dict[str, Any] = {
        "terminalServer": None,
        "hcTerminalId": tid,
        "hcSocket": sock,
        "hcSession": hc_session,
        "hcBinary": binary,
    }
    for key in peer_data:
        if (key.startswith("herdr") or key in ORCA_FIELDS) and peer_data.get(key) is not None:
            annotations[key] = None
    if changed and binary:
        quota = ""
        if (
            peer_data.get("session") == session
            and peer_data.get("harness") == harness_str
            and peer_data.get("hcTerminalId") == tid
            and not (planner and executor)
        ):
            quota = _quota_label(session, tid, harness_str, model_str)
        ok = herdr_core_context.hc_label(
            tid,
            {
                "orkest.agent": agent_name,
                "orkest.harness": harness_str,
                "orkest.model": model_str,
                "orkest.goal": goal_str,
                "orkest.effort": effort_str,
                "orkest.planner": planner,
                "orkest.executor": executor,
                "orkest.role": role_str,
                "orkest.stage": stage_str,
                "orkest.task": task_str,
                "orkest.room": matched_room_id,
                "orkest.session": session,
                "orkest.quota": quota,
            },
            binary=binary,
            socket=sock,
            session=hc_session,
            timeout=0.5,
        )
        if ok:
            annotations["hcSyncedLabel"] = sync_key
            annotations["hcSyncedAt"] = time.time()
    updates = {key: value for key, value in annotations.items() if peer_data.get(key) != value}
    if updates:
        mailbox.annotate(base, session, **updates)
    if matched_room_id and is_exact_conductor:
        with contextlib.suppress(Exception):
            import agent_statusline_tmux

            agent_statusline_tmux._update_room_metadata(
                base,
                matched_room_id,
                hcCoordinatorTerminalId=tid,
                hcSocket=sock,
                hcSession=hc_session,
            )
    return True


def _bind_orca(
    base: Path, session: str, harness: str | None, peer_data: dict[str, Any] | None, context: dict[str, str]
) -> bool:
    if not isinstance(peer_data, dict) or peer_data.get("sharedProcess"):
        # A shared app-server inherits its launcher's terminal, not this session's.
        return False
    cache = base.parent
    handle = context["terminalHandle"] or orca_context.lookup_terminal(context["paneKey"], cache)
    entry = orca_context.registry(cache).get(handle) if handle else None
    workspace = (entry or {}).get("workspaceId") or context["worktreeId"]
    annotations: dict[str, Any] = {
        "terminalServer": None,
        "orcaPaneKey": context["paneKey"],
        "orcaTerminalHandle": handle or None,
        "orcaWorkspaceId": workspace or None,
        "orcaTabId": context["tabId"] or None,
        "orcaEnvironment": context["environment"] or None,
    }
    for key in peer_data:
        if (key.startswith("herdr") or key in HC_FIELDS) and peer_data.get(key) is not None:
            annotations[key] = None
    updates = {key: value for key, value in annotations.items() if peer_data.get(key) != value}
    if updates:
        mailbox.annotate(base, session, **updates)
    matched_room_id, _, is_exact_conductor = _resolve_structural_role(
        base, session, harness, peer_data, only_room=os.environ.get("ORKEST_SWARM_ROOM") or None
    )
    if matched_room_id and is_exact_conductor and handle:
        with contextlib.suppress(Exception):
            import agent_statusline_tmux

            agent_statusline_tmux._update_room_metadata(
                base,
                matched_room_id,
                orcaCoordinatorTerminalId=handle,
                **({"orcaWorkspaceId": workspace} if workspace else {}),
                **({"orcaEnvironment": context["environment"]} if context["environment"] else {}),
            )
    return True


def bind(
    session: str,
    harness: str | None,
    payload: dict[str, Any],
    *,
    base: Path | None = None,
    force: bool = False,
) -> bool:
    target = context(harness)
    herdr = herdr_context(harness)
    if herdr and harness != "codex":
        target = None
    try:
        mailbox.session_key(session)
        base = base or mailbox.root()
        peer_data: dict[str, Any] | None = None
        with contextlib.suppress(Exception):
            loaded = mailbox.session_peer(base, session, harness=harness, cwd=payload.get("cwd"))
            if isinstance(loaded, dict):
                peer_data = loaded
                session = loaded["session"]
        if isinstance(peer_data, dict) and (peer_data.get("isSubagent") or peer_data.get("delegatedRun")):
            return False
        hc = None if (target or herdr) else hc_terminal_context(harness)
        if hc:
            return _bind_hc(base, session, harness, peer_data, payload, hc, force=force)
        orca = None if target else orca_terminal_context(harness)
        if orca:
            return _bind_orca(base, session, harness, peer_data, orca)
        occupant = None
        endpoint = herdr_endpoint(dict(os.environ))
        binary = os.environ.get("HERDR_BIN_PATH") or shutil.which("herdr")
        if harness == "codex" and not target and isinstance(peer_data, dict):
            if force and peer_data.get("herdrDiscoveryMissAt"):
                mailbox.annotate(base, session, herdrDiscoveryMissAt=None)
                peer_data["herdrDiscoveryMissAt"] = None
            # A shared app-server inherits its launcher's pane, not this session's pane.
            # Codex has no native agent_session in Herdr 0.9.5; verify its terminal title instead.
            if discovery_available() and binary and not peer_data.get("herdrDiscoveryMissAt"):
                occupant = _codex_title_pane(base, session, binary, {**os.environ, "HERDR_SOCKET_PATH": endpoint})
            if not occupant:
                _clear_herdr(base, session, peer_data, miss=discovery_available())
                return False
            herdr = (occupant["pane_id"], occupant.get("workspace_id") or occupant["pane_id"].split(":", 1)[0])
        elif harness == "codex":
            herdr = None
        if not target and not herdr:
            return False
        matched_room_id, structural_role, is_exact_conductor = _resolve_structural_role(
            base,
            session,
            harness,
            peer_data,
            only_room=os.environ.get("ORKEST_SWARM_ROOM") or None,
        )
        annotations: dict[str, Any] = {}
        if target and (not isinstance(peer_data, dict) or peer_data.get("terminalServer") != target[0]):
            annotations["terminalServer"] = target[0]
        if target and isinstance(peer_data, dict):
            for key in (
                "herdrPaneId",
                "herdrWorkspaceId",
                "herdrEndpoint",
                "herdrBinary",
                "herdrSyncedTitle",
                "herdrSyncedTarget",
                "herdrSyncedAt",
                "herdrTerminalId",
                "herdrDiscoveryMissAt",
                *ORCA_FIELDS,
                *HC_FIELDS,
            ):
                if peer_data.get(key) is not None:
                    annotations[key] = None
        if herdr:
            pane_id, workspace_id = herdr
            endpoint = herdr_endpoint(dict(os.environ))
            binary = os.environ.get("HERDR_BIN_PATH") or shutil.which("herdr")
            _sync_herdr_pane(
                base=base,
                session=session,
                harness=harness,
                peer_data=peer_data,
                payload=payload,
                pane_id=pane_id,
                workspace_id=workspace_id,
                endpoint=endpoint,
                binary=binary,
                force=force,
                structural_role=structural_role,
                occupant=occupant,
            )
        elif annotations:
            with contextlib.suppress(Exception):
                mailbox.annotate(base, session, **annotations)
        if herdr and matched_room_id and is_exact_conductor:
            with contextlib.suppress(Exception):
                import agent_statusline_tmux

                stored = mailbox.load(mailbox.peer_path(base, session)) or {}
                pane_id = stored.get("herdrPaneId")
                workspace_id = stored.get("herdrWorkspaceId")
                agent_statusline_tmux._update_room_metadata(
                    base,
                    matched_room_id,
                    herdrCoordinatorPaneId=pane_id,
                    herdrEndpoint=endpoint,
                    **({"herdrWorkspaceId": workspace_id} if workspace_id else {}),
                )
        if not target:
            return True
        # Only display metadata crosses into the pane; never retain the native session payload.
        fields = {}
        for key in ("model", "effort", "effortLevel", "reasoning_effort"):
            value = payload.get(key)
            if isinstance(value, str):
                fields[key] = value[:240]
            elif isinstance(value, dict):
                fields[key] = {
                    k: v[:240]
                    for k, v in value.items()
                    if k in {"id", "display_name", "effort", "level"} and isinstance(v, str)
                }
        server, pane = target
        binding = json.dumps({"session": session, "harness": harness, "payload": fields})
        subprocess.run(
            [
                "tmux",
                "-L",
                server,
                "set-option",
                "-p",
                "-t",
                pane,
                "@orkest_identity",
                binding,
                ";",
                "set-option",
                "-p",
                "-t",
                pane,
                "@orkest_session",
                session,
            ],
            capture_output=True,
            timeout=2,
            check=True,
        )
        if matched_room_id:
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                existing_room = subprocess.run(
                    ["tmux", "-L", server, "show-option", "-t", "orkest", "-v", "@orkest_room"],
                    capture_output=True,
                    text=True,
                    timeout=2,
                    check=False,
                ).stdout.strip()
                if not existing_room:
                    subprocess.run(
                        ["tmux", "-L", server, "set-option", "-t", "orkest", "@orkest_room", matched_room_id],
                        capture_output=True,
                        timeout=2,
                        check=False,
                    )
        return True
    except (mailbox.MailboxError, OSError, subprocess.SubprocessError):
        return False


def read(server: str, pane: str, harness: str) -> dict[str, Any] | None:
    if not re.fullmatch(r"orkest-label-[0-9a-f]{12}", server) or not re.fullmatch(r"%[0-9]+", pane):
        return None
    try:
        output = subprocess.run(
            # -u: without a UTF-8 locale tmux prints the newline separator as "_".
            [
                "tmux",
                "-u",
                "-L",
                server,
                "display-message",
                "-p",
                "-t",
                pane,
                "#{@orkest_session}\n#{@orkest_identity}",
            ],
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        ).stdout
        if len(output) > 8192:
            return None
        session, raw = output.split("\n", 1)
        mailbox.session_key(session)
        data = json.loads(raw)
        if (
            isinstance(data, dict)
            and data.get("session") == session
            and data.get("harness") == harness
            and isinstance(data.get("payload"), dict)
        ):
            return data
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return None


def clear(session: str, harness: str | None) -> None:
    target = context(harness)
    if not target:
        return
    try:
        mailbox.session_key(session)
        server, pane = target
        # The comparison and unset happen in tmux, so a late cleanup cannot clear a newer session.
        subprocess.run(
            [
                "tmux",
                "-L",
                server,
                "if-shell",
                "-F",
                "-t",
                pane,
                f"#{{==:#{{@orkest_session}},{session}}}",
                shlex.join(["set-option", "-p", "-u", "-t", pane, "@orkest_session"]),
            ],
            capture_output=True,
            timeout=2,
            check=True,
        )
    except (mailbox.MailboxError, OSError, subprocess.SubprocessError):
        pass

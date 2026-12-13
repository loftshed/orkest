#!/usr/bin/env python3
"""Open, close, toggle, or restore the Orkest Swarm / Chief View inside Herdr Desktop (`herdr-app`)."""

from __future__ import annotations

import contextlib
import datetime
import os
import shutil
import socket as stdlib_socket
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import herdr_core_context
import peer_mailbox as mailbox
import room_store
import runtime_paths

ORK = runtime_paths.node_runtime(__file__) / "bin/ork.mjs"
CHIEF_VIEW_KEY = "__chief__"
MOD_NAME = "orkest"


def _stamp() -> str:
    return datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _peer_stamp(peer: Mapping[str, Any]) -> str:
    for key in ("updatedAt", "lastSeenAt", "startedAt"):
        value = peer.get(key)
        if isinstance(value, str) and value:
            return value
    return ""


def _peer_for_terminal(base: Path, terminal: str, socket_path: str | None = None) -> dict[str, Any] | None:
    canonical = herdr_core_context.canonical_socket(socket_path) if socket_path else ""
    if not mailbox.peers_present(base):
        return None
    matches = []
    for _, peer in mailbox.peer_entries(base):
        if (
            not isinstance(peer, dict)
            or not mailbox.valid_peer(peer)
            or mailbox.is_run_peer(peer)
            or not mailbox.is_live(peer)
            or peer.get("hcTerminalId") != terminal
            or peer.get("isSubagent")
            or peer.get("delegatedRun")
            or str(peer.get("session") or "").startswith("run-")
        ):
            continue
        peer_socket = herdr_core_context.canonical_socket(peer.get("hcSocket"))
        if canonical and peer_socket and peer_socket != canonical:
            continue
        matches.append(peer)
    if not matches:
        return None
    matches.sort(key=lambda peer: (_peer_stamp(peer), str(peer.get("session") or "")), reverse=True)
    return matches[0]


def _is_closed_room(row: Mapping[str, Any]) -> bool:
    if not room_store.is_active_room(row):
        return True
    if row.get("closedAt") or row.get("archivedAt") or row.get("cancelledAt"):
        return True
    status = str(row.get("status") or "").lower()
    return status in {"archived", "cancelled", "closed", "completed"}


def _room_for_terminal(base: Path, terminal: str, socket_path: str | None = None) -> str:
    canonical = herdr_core_context.canonical_socket(socket_path) if socket_path else ""
    host = stdlib_socket.gethostname()
    with contextlib.suppress(OSError, ValueError):
        rooms = []
        for row in room_store.list_rooms(base):
            if not isinstance(row, dict) or _is_closed_room(row):
                continue
            if row.get("hcCoordinatorTerminalId") != terminal and row.get("hcViewTerminalId") != terminal:
                continue
            if row.get("machine") and row.get("machine") != host:
                continue
            room_socket = herdr_core_context.canonical_socket(row.get("hcSocket"))
            if canonical and room_socket and room_socket != canonical:
                continue
            if isinstance(row.get("id"), str):
                rooms.append(row)
        if not rooms:
            return ""
        rooms.sort(key=lambda row: (float(row.get("updatedAt") or 0), float(row.get("createdAt") or 0)), reverse=True)
        return rooms[0]["id"]
    return ""


def _resolve_room(
    base: Path,
    terminal: str,
    *,
    room: str | None,
    session_id: str | None,
    harness: str | None,
    cwd: str | None,
    socket_path: str | None = None,
) -> tuple[str, str | None, str | None, str | None]:
    import agent_statusline_tmux as statusline

    peer = None if session_id else _peer_for_terminal(base, terminal, socket_path=socket_path)
    if isinstance(peer, dict):
        session_id = peer["session"]
        harness = harness or peer.get("harness")
        cwd = cwd or peer.get("cwd")
    current = (room or os.environ.get("ORKEST_SWARM_ROOM", "")).strip()
    if not current and session_id:
        matched = statusline.find_session_swarm_room(base, session_id, harness=harness, cwd=cwd)
        if isinstance(matched, dict) and isinstance(matched.get("id"), str):
            current = matched["id"]
    if not current and not session_id:
        current = _room_for_terminal(base, terminal, socket_path=socket_path)
    return current, session_id, harness, cwd


def _extract_panes(payload: Any) -> list[dict[str, Any]]:
    """Collect pane dicts recursively from any `herdr-app ls` JSON tree."""
    panes: list[dict[str, Any]] = []

    def walk(node: Any) -> None:
        if isinstance(node, list):
            for item in node:
                walk(item)
            return
        if not isinstance(node, dict):
            return
        if isinstance(node.get("panes"), list):
            for pane in node["panes"]:
                if isinstance(pane, dict):
                    panes.append(pane)
                walk(pane)
        if isinstance(node.get("pane"), dict):
            panes.append(node["pane"])
        if any(key in node for key in ("pane_id", "paneId")) or (
            isinstance(node.get("id"), str) and ("terminal" in node or "mod" in node or "kind" in node)
        ):
            panes.append(node)
        for key in ("spaces", "tabs", "windows", "children", "splits", "items"):
            if key in node:
                walk(node[key])

    walk(payload)
    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for pane in panes:
        pid = _pane_id_of(pane)
        if pid and pid in seen:
            continue
        if pid:
            seen.add(pid)
        unique.append(pane)
    return unique


def _pane_id_of(pane: Mapping[str, Any]) -> str:
    for key in ("id", "pane_id", "paneId", "pane"):
        value = pane.get(key)
        if isinstance(value, str):
            pid = herdr_core_context.pane_id(value)
            if pid:
                return pid
    return ""


def _terminal_of(pane: Mapping[str, Any]) -> str:
    for key in ("terminal", "terminal_id", "terminalId", "address"):
        value = pane.get(key)
        if isinstance(value, str):
            tid = herdr_core_context.terminal_id(value)
            if tid:
                return tid
    return ""


def _mod_installed(env: Mapping[str, str] | None = None) -> bool:
    source = os.environ if env is None else env
    if source.get("ORKEST_HC_FORCE_TUI") == "1":
        return False
    mod_entry = herdr_core_context.app_home(source) / "mods" / MOD_NAME / "main.js"
    return mod_entry.is_file()


def _layout_has_orkest_dock(layout_name: str, env: Mapping[str, str] | None = None) -> bool:
    clean = layout_name.strip() if isinstance(layout_name, str) else ""
    if not clean or "/" in clean or ".." in clean:
        return False
    layout_path = herdr_core_context.app_home(env) / "layouts" / f"{clean}.json"
    tree = herdr_core_context.load_json(layout_path)
    if not isinstance(tree, dict):
        return False

    has_panel = False
    has_orkest_stack_child = False

    def walk(node: Any) -> None:
        nonlocal has_panel, has_orkest_stack_child
        if not isinstance(node, dict):
            return
        if node.get("id") == "panel":
            has_panel = True
        if node.get("id") == "panel-body" and node.get("type") == "stack":
            for child in node.get("children") or []:
                if isinstance(child, dict) and child.get("id") == "orkest":
                    has_orkest_stack_child = True
        for child in node.get("children") or []:
            walk(child)

    walk(tree)
    return has_panel and has_orkest_stack_child


def view_argv(
    room: str | None,
    state: Path,
    env: Mapping[str, str] | None = None,
    *,
    chief: bool = False,
) -> list[str]:
    """Argv to launch the terminal TUI fallback inside a Herdr Desktop split pane."""
    source = os.environ if env is None else env
    node = shutil.which("node", path=source.get("PATH")) or "node"
    argv = ["env", f"ORKEST_HC_VIEW_STATE={state}"]
    if chief:
        argv.append("ORKEST_CHIEF_VIEW=1")
    argv.extend([node, str(ORK), "horde"])
    room_id = room.strip() if isinstance(room, str) else ""
    if room_id:
        argv.extend(["--attach-room", room_id])
    argv.append("--view")
    if chief:
        argv.append("--chief")
    return argv


def saved_open(base: Path, room: str, socket_path: str | None = None) -> bool:
    record = herdr_core_context.load_json(herdr_core_context.view_path(room, socket=socket_path, cache=base.parent))
    return bool(
        record
        and record.get("schema") == herdr_core_context.VIEW_SCHEMA
        and record.get("room") == room
        and record.get("closed") is False
    )


def toggle(
    action: str = "toggle",
    *,
    base: Path,
    room: str | None = None,
    session_id: str | None = None,
    harness: str | None = None,
    cwd: str | None = None,
    respect_closed: bool = False,
    chief: bool = False,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Toggle the Orkest Swarm or Chief View pane in Herdr Desktop (`herdr-app`)."""
    environment = dict(os.environ if env is None else env)
    if action not in ("toggle", "open", "close"):
        raise ValueError(f"Unsupported swarm view action: {action}")
    ctx = herdr_core_context.context(environment)
    if not ctx:
        return {"status": "unavailable", "reason": "not inside a herdr-core terminal", "backend": "herdr-core"}
    source = ctx["terminalId"]
    socket_path = ctx["socket"]
    cache = base.parent
    current, session_id, harness, cwd = _resolve_room(
        base,
        source,
        room=room,
        session_id=session_id,
        harness=harness,
        cwd=cwd,
        socket_path=socket_path,
    )
    import agent_statusline_tmux as statusline

    is_chief = (
        bool(chief) or environment.get("ORKEST_CHIEF_VIEW") == "1" or statusline._is_chief_session(base, session_id)
    )
    if action == "open" and respect_closed and (not current or not saved_open(base, current, socket_path)):
        return {"status": "already_closed", "room": current, "backend": "herdr-core"}
    if not current and not is_chief:
        if action == "close":
            return {"status": "already_closed", "backend": "herdr-core"}
        resolved, error = statusline._ensure_bound_room(
            current_room=current,
            session_id=session_id,
            harness=harness,
            cwd=cwd,
            environment={**environment, "AGENT_EXECUTOR_HOME": str(cache)},
            base=base,
        )
        if not resolved:
            return {"status": "error", "reason": error or "could not create swarm room", "backend": "herdr-core"}
        current = resolved

    app_bin = herdr_core_context.resolve_app_cli(environment)
    if not app_bin:
        return {
            "status": "unavailable",
            "reason": "herdr-app CLI not found; install Herdr Desktop or run `ork horde --view`",
            "room": current,
            "backend": "herdr-core",
        }
    listing = herdr_core_context.app_ls(binary=app_bin, env=environment)
    if listing is None:
        return {
            "status": "unavailable",
            "reason": "Herdr Desktop window is not running; open Herdr Desktop or run `ork horde --view`",
            "room": current,
            "backend": "herdr-core",
        }

    live_panes = _extract_panes(listing)
    live_pane_ids = {_pane_id_of(pane) for pane in live_panes if _pane_id_of(pane)}
    source_pane = next((_pane_id_of(pane) for pane in live_panes if _terminal_of(pane) == source), "")

    state = herdr_core_context.view_path(current or CHIEF_VIEW_KEY, socket=socket_path, cache=cache)
    record = herdr_core_context.load_json(state)
    if record and (record.get("schema") != herdr_core_context.VIEW_SCHEMA or (record.get("room") or "") != current):
        record = None

    use_mod = _mod_installed(environment)
    status_info = herdr_core_context.app_status(binary=app_bin, env=environment) if use_mod else None
    active_layout = str(status_info.get("layout") or "") if isinstance(status_info, dict) else ""
    if use_mod and _layout_has_orkest_dock(active_layout, environment):
        is_dock_open = bool(record and not record.get("closed") and record.get("method") == "herdr-app-dock")
        if action == "close" or (action == "toggle" and is_dock_open):
            hide_ok, _, hide_err = herdr_core_context.app_do(
                "layout.hide", {"id": "panel"}, binary=app_bin, env=environment
            )
            if not hide_ok:
                return {
                    "status": "error",
                    "reason": hide_err or "could not hide Herdr Desktop Orkest dock panel",
                    "room": current,
                    "backend": "herdr-core",
                }
            if record and not record.get("closed"):
                herdr_core_context.save_json(state, {**record, "closed": True, "closedAt": _stamp()})
            if current:
                statusline._update_room_metadata(base, current, hcViewPaneId=None, hcViewTerminalId=None)
            return {
                "status": "closed" if is_dock_open else "already_closed",
                "room": current,
                "backend": "herdr-core",
                "method": "herdr-app-dock",
                **({"chief": True} if is_chief else {}),
            }

        select_ok, _, select_err = herdr_core_context.app_do(
            "layout.select",
            {"stack": "panel-body", "child": "orkest"},
            binary=app_bin,
            env=environment,
        )
        show_ok, _, show_err = herdr_core_context.app_do(
            "layout.show", {"id": "panel"}, binary=app_bin, env=environment
        )
        if not (select_ok and show_ok):
            return {
                "status": "error",
                "reason": select_err or show_err or "could not show Herdr Desktop Orkest dock panel",
                "room": current,
                "backend": "herdr-core",
            }
        with contextlib.suppress(Exception):
            herdr_core_context.app_do(
                "orkest.chief" if is_chief else "orkest.swarm",
                None,
                binary=app_bin,
                env=environment,
            )
        dock_title = (
            f"{herdr_core_context.VIEW_TITLE_PREFIX} · {current}"
            if current
            else f"{herdr_core_context.VIEW_TITLE_PREFIX} · Chief"
        )
        herdr_core_context.save_json(
            state,
            {
                "schema": herdr_core_context.VIEW_SCHEMA,
                "room": current,
                "paneId": "panel:orkest",
                "terminalId": "",
                "sourceTerminalId": source,
                "socket": socket_path,
                "title": dock_title,
                "method": "herdr-app-dock",
                "chief": is_chief,
                "openedAt": _stamp(),
                "closed": False,
            },
        )
        if current:
            room_data = None
            with contextlib.suppress(OSError, ValueError):
                room_data = room_store.read_room(base, current)
            coordinator = room_data.get("hcCoordinatorTerminalId") if isinstance(room_data, dict) else None
            statusline._update_room_metadata(
                base,
                current,
                hcViewPaneId="panel:orkest",
                hcViewTerminalId=None,
                hcSocket=socket_path,
                **({"hcCoordinatorTerminalId": source} if not coordinator else {}),
            )
        return {
            "status": "opened",
            "room": current,
            "backend": "herdr-core",
            "method": "herdr-app-dock",
            "pane": "panel:orkest",
            **({"chief": True} if is_chief else {}),
        }

    recorded_pane = herdr_core_context.pane_id(record.get("paneId")) if record else ""
    recorded_terminal = herdr_core_context.terminal_id(record.get("terminalId")) if record else ""
    is_open = bool(record and not record.get("closed") and recorded_pane and recorded_pane in live_pane_ids)

    if action == "close" or (action == "toggle" and is_open):
        if is_open and recorded_pane:
            closed_ok, _, err = herdr_core_context.app_do(
                "pane.close", {"pane": recorded_pane}, binary=app_bin, env=environment
            )
            if not closed_ok:
                return {
                    "status": "error",
                    "reason": err or "could not close the Herdr Desktop swarm pane",
                    "room": current,
                    "backend": "herdr-core",
                }
        if record and not record.get("closed"):
            herdr_core_context.save_json(state, {**record, "closed": True, "closedAt": _stamp()})
        if current:
            statusline._update_room_metadata(base, current, hcViewPaneId=None, hcViewTerminalId=None)
        return {
            "status": "closed" if is_open else "already_closed",
            "room": current,
            "backend": "herdr-core",
            **({"chief": True} if is_chief else {}),
            **({"pane": recorded_pane} if is_open and recorded_pane else {}),
        }

    if is_open and recorded_pane:
        return {
            "status": "already_open",
            "room": current,
            "backend": "herdr-core",
            "pane": recorded_pane,
            **({"chief": True} if is_chief else {}),
        }

    params: dict[str, Any] = {"direction": "right"}
    if source_pane:
        params["pane"] = source_pane
    if use_mod:
        params["mod"] = MOD_NAME
        params["props"] = {
            "mode": "chief" if is_chief else "swarm",
            "room": current,
            "stateFile": str(state),
            "mailboxRoot": str(base),
        }
        method = "herdr-app-mod"
    else:
        params["argv"] = view_argv(current, state, environment, chief=is_chief)
        method = "herdr-app-tui"

    split_ok, split_result, split_err = herdr_core_context.app_do("pane.split", params, binary=app_bin, env=environment)
    if not split_ok:
        return {
            "status": "error",
            "reason": split_err or "could not split Herdr Desktop pane for swarm view",
            "room": current,
            "backend": "herdr-core",
        }

    new_pane = ""
    new_terminal = ""
    if isinstance(split_result, dict):
        new_pane = _pane_id_of(split_result)
        new_terminal = _terminal_of(split_result)
        if not new_pane and isinstance(split_result.get("pane"), dict):
            new_pane = _pane_id_of(split_result["pane"])
            new_terminal = new_terminal or _terminal_of(split_result["pane"])
    if not new_pane:
        after_listing = herdr_core_context.app_ls(binary=app_bin, env=environment)
        for pane in _extract_panes(after_listing):
            pid = _pane_id_of(pane)
            if pid and pid not in live_pane_ids:
                new_pane = pid
                new_terminal = new_terminal or _terminal_of(pane)
                break

    title = (
        f"{herdr_core_context.VIEW_TITLE_PREFIX} · {current}"
        if current
        else f"{herdr_core_context.VIEW_TITLE_PREFIX} · Chief"
    )
    if new_pane:
        with contextlib.suppress(Exception):
            herdr_core_context.app_do("pane.rename", {"pane": new_pane, "name": title}, binary=app_bin, env=environment)

    herdr_core_context.save_json(
        state,
        {
            "schema": herdr_core_context.VIEW_SCHEMA,
            "room": current,
            "paneId": new_pane,
            "terminalId": new_terminal or recorded_terminal,
            "sourceTerminalId": source,
            "socket": socket_path,
            "title": title,
            "method": method,
            "chief": is_chief,
            "openedAt": _stamp(),
            "closed": False,
        },
    )
    if current:
        room_data = None
        with contextlib.suppress(OSError, ValueError):
            room_data = room_store.read_room(base, current)
        coordinator = room_data.get("hcCoordinatorTerminalId") if isinstance(room_data, dict) else None
        statusline._update_room_metadata(
            base,
            current,
            hcViewPaneId=new_pane or None,
            hcViewTerminalId=new_terminal or None,
            hcSocket=socket_path,
            **({"hcCoordinatorTerminalId": source} if not coordinator else {}),
        )
    return {
        "status": "opened",
        "room": current,
        "backend": "herdr-core",
        "method": method,
        **({"pane": new_pane} if new_pane else {}),
        **({"chief": True} if is_chief else {}),
    }

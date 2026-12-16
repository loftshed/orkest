"""Opt-in SQLite storage for interactive workboard items.

A root keeps ``work/board.json`` until an explicit quiesced migration through ``work-store.mjs migrate``.
Once ``work/work-sqlite-v1`` is committed, all reads and writes go through the private Node bridge and
the legacy JSON path is never consulted again. Pending migration or rollback markers, broken writer
fences and unreadable databases fail closed. WAL storage requires a local same-host filesystem; a shared
network filesystem is unsupported.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
from pathlib import Path
from typing import Any

import room_store

MARKER = "work-sqlite-v1"
PENDING = "work-sqlite-pending-v1"
DATABASE = "work.db"
BACKUP = "work-legacy-v1"
ACTIVE_TEXT = b"Orkest workboard SQLite v1.\n"
MIGRATE_PENDING_TEXT = b"Orkest workboard SQLite v1 migration pending.\n"
ROLLBACK_PENDING_TEXT = b"Orkest workboard SQLite v1 rollback pending.\n"
FENCE_TEXT = b"Orkest workboard SQLite v1 fence.\n"
FENCE = FENCE_TEXT
_BRIDGE_TIMEOUT = 30
_MAX_MARKER_BYTES = 256


class WorkStoreUnavailable(OSError):
    """The active work store could not answer; callers must not fall back to the legacy board."""

    code = "storage_error"


def _lstat(path: Path) -> os.stat_result | None:
    try:
        return path.lstat()
    except (FileNotFoundError, NotADirectoryError):
        return None


def _regular_bytes(path: Path, limit: int = _MAX_MARKER_BYTES) -> bytes | None:
    info = _lstat(path)
    if info is None or not stat.S_ISREG(info.st_mode) or info.st_size > limit:
        return None
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            return None
        return os.read(descriptor, limit + 1)
    except OSError:
        return None
    finally:
        os.close(descriptor)


def _marker(path: Path) -> tuple[bool, bytes | None]:
    info = _lstat(path)
    if info is None:
        return False, None
    return True, _regular_bytes(path)


def _fence_ok(base: Path) -> bool:
    board = base / "work" / "board.json"
    info = _lstat(board)
    if info is None or stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        return False
    try:
        entries = sorted(entry.name for entry in os.scandir(board))
    except OSError:
        return False
    if entries != ["fence"]:
        return False
    return _regular_bytes(board / "fence") == FENCE_TEXT


def state(base: Path) -> str:
    """Return ``legacy``, ``active``, ``pending`` or ``broken`` without starting Node."""
    base = Path(base)
    directory = base / "work"
    directory_info = _lstat(directory)
    if directory_info is not None and (
        stat.S_ISLNK(directory_info.st_mode) or not stat.S_ISDIR(directory_info.st_mode)
    ):
        return "broken"
    active_exists, active_text = _marker(directory / MARKER)
    pending_exists, pending_text = _marker(directory / PENDING)
    if active_exists:
        if active_text != ACTIVE_TEXT:
            return "broken"
        if pending_exists:
            if pending_text == ROLLBACK_PENDING_TEXT:
                return "pending"
            if pending_text == MIGRATE_PENDING_TEXT:
                return "active" if _fence_ok(base) else "broken"
            return "broken"
        return "active" if _fence_ok(base) else "broken"
    if pending_exists:
        if pending_text in (MIGRATE_PENDING_TEXT, ROLLBACK_PENDING_TEXT):
            return "pending"
        return "broken"
    info = _lstat(directory / "board.json")
    if info is not None and (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode)):
        return "broken"
    if info is None and _lstat(directory / BACKUP / "board.json") is not None:
        return "broken"
    return "legacy"


def pending_direction(base: Path) -> str | None:
    exists, text = _marker(Path(base) / "work" / PENDING)
    if not exists:
        return None
    if text == ROLLBACK_PENDING_TEXT:
        return "rollback"
    if text == MIGRATE_PENDING_TEXT:
        return "migrate"
    return None


def active(base: Path) -> bool:
    base = Path(base)
    current = state(base)
    if current == "pending":
        pending_kind = pending_direction(base)
        rollback = pending_kind == "rollback"
        direction = "rollback" if rollback else "migration"
        command = "rollback" if rollback else "migrate"
        raise WorkStoreUnavailable(
            f"workboard {direction} is pending; finish it with: work-store.mjs {command} --base {base} --quiesced"
        )
    if current == "broken":
        raise WorkStoreUnavailable("workboard writer fence is broken; inspect the work directory")
    return current == "active"


def _bridge() -> Path:
    override = os.environ.get("ORKEST_WORK_STORE_BRIDGE", "").strip()
    if override:
        return Path(override)
    try:
        return room_store._bridge("work-store.mjs")
    except OSError as error:
        raise WorkStoreUnavailable("workboard storage bridge is missing from this runtime") from error


def _node_binary() -> str:
    return os.environ.get("ORKEST_WORK_STORE_NODE", "").strip() or room_store._node_binary()


def call(base: Path, operation: str, request: dict[str, Any] | None = None) -> Any:
    """One private bridge operation: ``<operation> <base>`` with a JSON request on stdin."""
    try:
        result = subprocess.run(
            [_node_binary(), str(_bridge()), operation, str(Path(base))],
            input=json.dumps(request if request is not None else {}),
            capture_output=True,
            text=True,
            timeout=_BRIDGE_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise WorkStoreUnavailable(f"workboard storage bridge did not run: {type(error).__name__}") from error
    if result.returncode:
        detail = (result.stderr.strip().splitlines() or ["failed"])[0][:240]
        raise WorkStoreUnavailable(detail)
    try:
        return json.loads(result.stdout)
    except ValueError as error:
        raise WorkStoreUnavailable("workboard storage bridge returned invalid JSON") from error


def _cli(base: Path, command: str, quiesced: bool = False) -> dict[str, Any]:
    arguments = [_node_binary(), str(_bridge()), command, "--base", str(Path(base))]
    if quiesced:
        arguments.append("--quiesced")
    try:
        result = subprocess.run(arguments, capture_output=True, text=True, timeout=_BRIDGE_TIMEOUT, check=False)
    except (OSError, subprocess.SubprocessError) as error:
        raise WorkStoreUnavailable(f"workboard storage bridge did not run: {type(error).__name__}") from error
    if result.returncode:
        detail = (result.stderr.strip().splitlines() or ["failed"])[0][:240]
        raise WorkStoreUnavailable(detail)
    try:
        value = json.loads(result.stdout)
    except ValueError as error:
        raise WorkStoreUnavailable("workboard storage bridge returned invalid JSON") from error
    if not isinstance(value, dict):
        raise WorkStoreUnavailable("workboard storage bridge returned an invalid response")
    return value


def status(base: Path) -> dict[str, Any]:
    return _cli(base, "status")


def migrate(base: Path, *, quiesced: bool = False) -> dict[str, Any]:
    return _cli(base, "migrate", quiesced=quiesced)


def rollback(base: Path, *, quiesced: bool = False) -> dict[str, Any]:
    return _cli(base, "rollback", quiesced=quiesced)


def snapshot_item(base: Path, item_id: str) -> dict[str, Any]:
    result = call(base, "snapshot_item", {"id": item_id})
    if not isinstance(result, dict) or not isinstance(result.get("states"), dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def list_items(base: Path) -> list[dict[str, Any]]:
    result = call(base, "list", {})
    if not isinstance(result, list):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def get_item(base: Path, item_id: str) -> dict[str, Any] | None:
    result = call(base, "get", {"id": item_id})
    if result is not None and not isinstance(result, dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def item_states(base: Path, ids: list[str]) -> dict[str, str]:
    result = call(base, "states", {"ids": ids})
    if not isinstance(result, dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def apply(base: Path, changes: list[dict[str, Any]]) -> dict[str, Any]:
    result = call(base, "apply", {"changes": changes})
    if not isinstance(result, dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result

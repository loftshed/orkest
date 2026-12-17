"""Opt-in SQLite storage for interactive workboard items.

A root keeps ``work/board.json`` until an explicit quiesced migration through ``work-store.mjs migrate``.
Once ``work/work-sqlite-v1`` is committed, only the private Node bridge writes. Qualified Python SQLite
runtimes read a committed snapshot directly. The legacy JSON path is never consulted again. Pending migration or
rollback markers, broken writer fences and unreadable databases fail closed. WAL storage requires a local
same-host filesystem; a shared network filesystem is unsupported.
"""

from __future__ import annotations

import json
import os
import sqlite3
import stat
import subprocess
from contextlib import closing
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
_APPLICATION_ID = 1_330_793_303
_SCHEMA_VERSION = 1
MAX_ITEMS = 1024
REQUIRED_FIELDS = {
    "id",
    "project",
    "creator",
    "integrator",
    "owner",
    "revision",
    "state",
    "dependencies",
    "title",
    "scope",
    "acceptance",
    "createdAt",
    "updatedAt",
    "key",
    "fingerprint",
}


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


def _decode_item(data: str) -> dict[str, Any]:
    item = json.loads(data)
    if (
        not isinstance(item, dict)
        or not REQUIRED_FIELDS.issubset(item)
        or not all(isinstance(item[key], str) for key in ("id", "state", "key", "fingerprint", "updatedAt"))
        or not item["id"]
        or type(item["revision"]) is not int
        or not 1 <= item["revision"] <= (1 << 53) - 1
    ):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return item


def _states(db: sqlite3.Connection, ids: list[str]) -> dict[str, str]:
    keys = [key for key in ids if isinstance(key, str)]
    return dict(
        db.execute("SELECT id, state FROM work_items WHERE id IN (SELECT value FROM json_each(?))", (json.dumps(keys),))
    )


def _read_snapshot(db: sqlite3.Connection, operation: str, request: dict[str, Any]) -> Any:
    # BEGIN before inspecting the schema keeps dependency states and item data in one generation.
    db.execute("PRAGMA trusted_schema = OFF")
    db.execute("BEGIN")
    if (
        db.execute("PRAGMA application_id").fetchone()[0] != _APPLICATION_ID
        or db.execute("PRAGMA user_version").fetchone()[0] != _SCHEMA_VERSION
        or db.execute(
            "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('work_items','work_events','work_cutover')"
        ).fetchone()[0]
        != 3
    ):
        raise WorkStoreUnavailable("workboard is unreadable; inspect storage before retrying")
    if operation == "list":
        owners = request.get("owners")
        if owners is None:
            rows = db.execute("SELECT data FROM work_items ORDER BY ordinal LIMIT ?", (MAX_ITEMS + 1,))
        else:
            rows = db.execute(
                "SELECT data FROM work_items WHERE owner_session IN (SELECT value FROM json_each(?)) ORDER BY ordinal LIMIT ?",
                (json.dumps(owners), MAX_ITEMS + 1),
            )
        items = [_decode_item(row[0]) for row in rows]
        if len(items) > MAX_ITEMS or len({item["id"] for item in items}) != len(items):
            raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
        return items
    if operation == "states" and isinstance(request.get("ids"), list):
        return _states(db, request["ids"][:MAX_ITEMS])
    key = request.get("id")
    if operation not in {"get", "snapshot_item"} or not isinstance(key, str) or not key:
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    row = db.execute("SELECT data FROM work_items WHERE id = ?", (key,)).fetchone()
    item = _decode_item(row[0]) if row else None
    if operation == "get":
        return item
    dependencies = item.get("dependencies") if item else None
    return {
        "item": item,
        "states": _states(db, dependencies) if isinstance(dependencies, list) and dependencies else {},
    }


def _read(base: Path, operation: str, request: dict[str, Any]) -> Any:
    # Respect explicit bridge overrides and the same WAL qualification as rooms.db.
    if not room_store.sqlite_qualified() or any(
        os.environ.get(name, "").strip() for name in ("ORKEST_WORK_STORE_BRIDGE", "ORKEST_WORK_STORE_NODE")
    ):
        return call(base, operation, request)
    database = Path(base) / "work" / DATABASE
    try:
        if (
            not active(base)
            or not database.is_file()
            or any(Path(str(database) + suffix).is_symlink() for suffix in ("", "-wal", "-shm"))
        ):
            raise WorkStoreUnavailable("workboard is unreadable; inspect storage before retrying")
        # Never use immutable=1. Other sessions can commit while a read is in flight.
        with closing(sqlite3.connect(f"{database.absolute().as_uri()}?mode=ro", uri=True, timeout=5)) as db:
            return _read_snapshot(db, operation, request)
    except WorkStoreUnavailable:
        raise
    except (sqlite3.Error, ValueError, TypeError, OSError, RecursionError) as error:
        raise WorkStoreUnavailable("workboard is unreadable; inspect storage before retrying") from error


def snapshot_item(base: Path, item_id: str) -> dict[str, Any]:
    result = _read(base, "snapshot_item", {"id": item_id})
    if not isinstance(result, dict) or not isinstance(result.get("states"), dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def list_items(base: Path, *, owners: list[str] | None = None) -> list[dict[str, Any]]:
    result = _read(base, "list", {"owners": owners} if owners is not None else {})
    if not isinstance(result, list):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def get_item(base: Path, item_id: str) -> dict[str, Any] | None:
    result = _read(base, "get", {"id": item_id})
    if result is not None and not isinstance(result, dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def item_states(base: Path, ids: list[str]) -> dict[str, str]:
    result = _read(base, "states", {"ids": ids})
    if not isinstance(result, dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result


def apply(base: Path, changes: list[dict[str, Any]]) -> dict[str, Any]:
    result = call(base, "apply", {"changes": changes})
    if not isinstance(result, dict):
        raise WorkStoreUnavailable("workboard records are invalid; inspect storage before retrying")
    return result

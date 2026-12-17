"""Rehearse local Orkest storage migrations without switching the live stores."""

import argparse
import json
import shutil
import sqlite3
import statistics
import tempfile
import time
from contextlib import closing
from pathlib import Path

import mailbox_records
import mailbox_work
import peer_mailbox
import room_store
import work_store


def copy_entry(source: Path, destination: Path) -> None:
    if source.is_symlink():
        raise ValueError("refusing symlink in migration inputs")
    if source.is_dir():
        destination.mkdir(mode=0o700)
        for entry in source.iterdir():
            copy_entry(entry, destination / entry.name)
    elif source.is_file():
        shutil.copyfile(source, destination)
    else:
        raise ValueError("unexpected file type in migration inputs")


def lookup_ms(items, read):
    samples = []
    for item in items[:7]:
        start = time.perf_counter()
        result = read(item["id"])
        samples.append((time.perf_counter() - start) * 1000)
        if result != item:
            raise ValueError("workboard lookup mismatch")
    return round(statistics.median(samples), 2) if samples else None


def board_trial(base: Path) -> dict:
    path = base / "work/board.json"
    items = mailbox_work._read(path)["items"]
    legacy = lookup_ms(items, lambda key: next(i for i in mailbox_work._read(path)["items"] if i["id"] == key))
    work_store.migrate(base, quiesced=True)
    expected = {i["id"]: i for i in items}
    if {i["id"]: i for i in work_store.list_items(base)} != expected:
        raise ValueError("migrated board differs")
    indexed = lookup_ms(items, lambda key: work_store.snapshot_item(base, key)["item"])
    work_store.rollback(base, quiesced=True)
    if {i["id"]: i for i in mailbox_work._read(path)["items"]} != expected:
        raise ValueError("board rollback differs")
    return {"items": len(items), "rollbackVerified": True, "jsonMedianMs": legacy, "sqliteMedianMs": indexed}


def mailbox_trial(base: Path) -> dict:
    expected = {}
    for folder in ("peers", "inbox"):
        for file in (base / folder).rglob("*.json"):
            body = json.loads(file.read_bytes())
            key = (
                ("peer", "", peer_mailbox.session_key(body["session"]))
                if folder == "peers"
                else ("inbox", peer_mailbox.session_key(body["to"]["session"]), body["id"])
            )
            if key in expected:
                raise ValueError("duplicate legacy key")
            expected[key] = body
    mailbox_records.migrate(base)
    if not mailbox_records.call(base, "status", {}).get("active"):
        raise ValueError("mailbox failed backup audit")
    with closing(sqlite3.connect((base / "rooms.db").as_uri() + "?mode=ro", uri=True)) as db:
        actual = {
            (kind, owner, key): json.loads(body)
            for kind, owner, key, body in db.execute("SELECT collection, owner, key, body FROM mailbox_records")
        }
    if actual != expected:
        raise ValueError("migrated mailbox differs")
    return {"peers": sum(k[0] == "peer" for k in actual), "messages": sum(k[0] == "inbox" for k in actual)}


def rehearse(source: Path) -> dict:
    if not source.is_dir() or source.is_symlink():
        raise ValueError("expected a local mailbox directory")
    states = {"workboard": work_store.state(source), "mailbox": mailbox_records.state(source)}
    if any(state not in ("legacy", "active") for state in states.values()):
        raise ValueError("pending or broken store; inspect markers before continuing")
    result = {
        "liveStores": states,
        "pythonSQLite": sqlite3.sqlite_version,
        "directReadsQualified": room_store.sqlite_qualified(),
        "rehearsal": {},
    }
    if all(state == "active" for state in states.values()):
        return result
    with tempfile.TemporaryDirectory(prefix="ork-rehearse-") as tmp:
        base = Path(tmp).resolve() / "mailbox-v1"
        base.mkdir(mode=0o700)
        if states["workboard"] == "legacy":
            (base / "work").mkdir(mode=0o700)
            board = source / "work/board.json"
            if board.exists() or board.is_symlink():
                copy_entry(board, base / "work/board.json")
            result["rehearsal"]["workboard"] = board_trial(base)
        if states["mailbox"] == "legacy":
            for name in ("peers", "inbox"):
                if (source / name).exists() or (source / name).is_symlink():
                    copy_entry(source / name, base / name)
            rooms = source / "rooms.db"
            if rooms.is_symlink() or (rooms.exists() and not rooms.is_file()):
                raise ValueError("expected regular database file")
            if rooms.exists():
                with (
                    closing(sqlite3.connect(rooms.as_uri() + "?mode=ro", uri=True)) as db,
                    closing(sqlite3.connect(base / "rooms.db")) as dest,
                ):
                    db.backup(dest, pages=1024)
            result["rehearsal"]["mailbox"] = mailbox_trial(base)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", type=Path, default=peer_mailbox.root(), help="mailbox root to copy")
    args = parser.parse_args()
    try:
        print(json.dumps(rehearse(args.base.absolute()), indent=2))
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, peer_mailbox.MailboxError) as error:
        parser.exit(
            1,
            f"Rehearsal failed ({type(error).__name__}). Check input records, local disk space and tool versions. No cutover performed.\n",
        )

"""Opt-in SQLite storage for interactive work, with migration, rollback and fail-closed recovery."""

from __future__ import annotations

import datetime as dt
import json
import multiprocessing
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[3] / "src/py"
sys.path.insert(0, str(SCRIPTS))
import mailbox_work as work  # noqa: E402
import peer_mailbox as mailbox  # noqa: E402
import work_store  # noqa: E402


def competing_claim_after_migration(base, peer, item, barrier, results):
    barrier.wait(timeout=10)
    try:
        claimed = work.mutate(Path(base), peer, action="claim", item=item, revision=1)
        results.put(("claimed", claimed["item"]["owner"]["session"]))
    except mailbox.MailboxError as error:
        results.put(("conflict", str(error)))


def rolling_back_during_claim(base, peer, item, barrier, results):
    barrier.wait(timeout=10)
    try:
        claimed = work.mutate(Path(base), peer, action="claim", item=item, revision=1)
        results.put(("claim", claimed["item"]["revision"], claimed["item"]["state"]))
    except mailbox.MailboxError as error:
        results.put(("claim-error", str(error)))


def concurrent_rollback(base, barrier, results):
    barrier.wait(timeout=10)
    try:
        result = work_store.rollback(Path(base), quiesced=True)
        results.put(("rollback", result.get("rolledBack"), result.get("state")))
    except Exception as error:  # noqa: BLE001 -- reported to the parent process
        results.put(("rollback-error", str(error)))


class WorkStoreTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.lead = self.peer("integrator")
        self.worker = self.peer("worker")
        self.other = self.peer("other")

    def peer(self, session, repo="/example/project", remotes=None):
        peer = mailbox.register(self.base, session=session, harness="codex", cwd=str(SCRIPTS), pid=os.getpid())
        peer.update(repo=repo, remotes=["project-remote"] if remotes is None else remotes)
        mailbox.write(mailbox.peer_path(self.base, session), peer)
        return peer

    def create(self, **kwargs):
        return work.mutate(
            self.base,
            self.lead,
            action="create",
            **{
                "key": "repair",
                "title": "Repair export",
                "scope": "Export serializer",
                "acceptance": "Empty exports remain valid",
                **kwargs,
            },
        )["item"]

    def change(self, item, actor, action, **kwargs):
        return work.mutate(self.base, actor, action=action, item=item["id"], revision=item["revision"], **kwargs)[
            "item"
        ]

    def read(self, item, actor=None):
        return work.listing(self.base, actor or self.lead, item=item["id"])["items"][0]

    def migrate(self):
        report = work_store.migrate(self.base, quiesced=True)
        self.assertTrue(report["active"])
        self.assertEqual(work_store.state(self.base), "active")
        return report

    def test_migration_preserves_work_leases_receipts_and_rollback_exports_current_state(self):
        prerequisite = self.create()
        dependent = self.create(key="followup", title="Use export", dependencies=[prerequisite["id"]])
        claimed = self.change(prerequisite, self.worker, "claim", lease_ttl=120)
        checkpointed = self.change(
            claimed,
            self.worker,
            "checkpoint",
            next_step="Run verifier",
            handoff={
                "files_touched": ["src/py/mailbox_work.py"],
                "decisions_made": ["Keep SQLite opt-in"],
                "remaining_steps": ["Rollback"],
                "blockers": [],
                "verification_command_run": "pytest -n 2",
            },
        )
        legacy_snapshot = work.listing(self.base, self.lead)
        board_path = self.base / "work" / "board.json"
        with self.assertRaises(work_store.WorkStoreUnavailable):
            work_store.migrate(self.base, quiesced=False)

        report = self.migrate()
        self.assertGreaterEqual(report["items"], 2)
        self.assertTrue((self.base / "work" / "work.db").is_file())
        self.assertTrue((Path(report["backup"]) / "board.json").is_file())
        self.assertTrue(board_path.is_dir())
        with self.assertRaises(OSError):
            mailbox.write(board_path, {"schema": work.SCHEMA, "items": []})

        self.assertEqual(work.listing(self.base, self.lead), legacy_snapshot)
        preserved = self.read(checkpointed)
        self.assertEqual(
            [
                preserved["revision"],
                preserved["state"],
                preserved["leaseTtlSeconds"],
                preserved["handoff"]["verification_command_run"],
            ],
            [checkpointed["revision"], "claimed", 120, "pytest -n 2"],
        )
        self.assertEqual(self.read(dependent)["unmetDependencies"], [prerequisite["id"]])

        replay = work.mutate(
            self.base,
            self.lead,
            action="create",
            key="repair",
            title="Repair export",
            scope="Export serializer",
            acceptance="Empty exports remain valid",
        )
        self.assertEqual([replay["replayed"], replay["item"]["id"]], [True, prerequisite["id"]])
        with self.assertRaisesRegex(mailbox.MailboxError, "different fields"):
            self.create(title="Different")
        with self.assertRaisesRegex(mailbox.MailboxError, "revision conflict"):
            work.mutate(self.base, self.worker, action="release", item=prerequisite["id"], revision=1)

        outsider = self.peer("outsider", repo="/example/other", remotes=["different-remote"])
        self.assertEqual(work.listing(self.base, outsider)["items"], [])
        with self.assertRaisesRegex(mailbox.MailboxError, "not found in this project"):
            self.change(checkpointed, outsider, "checkpoint", next_step="Wrong project")

        later = mailbox.now() + dt.timedelta(seconds=30)
        with patch.object(mailbox, "now", return_value=later):
            self.assertEqual(work.renew_leases(self.base, self.worker), 1)
        renewed = self.read(checkpointed)
        self.assertGreater(
            mailbox.parse_stamp(renewed["leaseExpiresAt"]),
            mailbox.parse_stamp(checkpointed["leaseExpiresAt"]),
        )
        self.assertEqual(renewed["revision"], checkpointed["revision"])
        self.assertEqual(
            [entry["id"] for entry in work.assigned(self.base, self.worker)],
            [prerequisite["id"]],
        )
        self.assertTrue(work.shares_active_work(self.base, self.lead, self.worker))

        self.change(renewed, self.worker, "checkpoint", next_step="Updated after migration")
        with self.assertRaises(work_store.WorkStoreUnavailable):
            work_store.rollback(self.base, quiesced=False)
        rolled = work_store.rollback(self.base, quiesced=True)
        self.assertEqual((rolled["active"], rolled["rolledBack"], work_store.state(self.base)), (False, True, "legacy"))
        restored = json.loads(board_path.read_text())
        restored_item = next(item for item in restored["items"] if item["id"] == checkpointed["id"])
        self.assertEqual(
            [restored_item["revision"], restored_item["next"], restored_item["state"]],
            [renewed["revision"] + 1, "Updated after migration", "claimed"],
        )
        self.assertEqual(self.read(checkpointed)["next"], "Updated after migration")

    @unittest.skipUnless(work_store.room_store.sqlite_qualified(), "direct reads need a qualified SQLite runtime")
    def test_qualified_snapshot_and_renewal_skip_node_reads(self):
        first = self.create(key="first")
        owned = self.change(self.create(key="owned"), self.worker, "claim")
        dependent = self.create(key="second", dependencies=[first["id"]])
        self.migrate()
        original = work_store.call
        with patch.object(work_store, "call", side_effect=AssertionError("unexpected bridge read")):
            self.assertEqual(work_store.get_item(self.base, owned["id"])["owner"]["session"], "worker")
            self.assertEqual(work_store.item_states(self.base, [first["id"]]), {first["id"]: "open"})
            self.assertEqual(work_store.snapshot_item(self.base, "missing"), {"item": None, "states": {}})
            self.assertEqual(self.read(dependent)["unmetDependencies"], [first["id"]])
            self.assertEqual(len(work_store.list_items(self.base)), 3)
            self.assertEqual(work.assigned(self.base, self.worker)[0]["id"], owned["id"])
            self.assertEqual(work.renew_leases(self.base, self.worker, force=False), 1)
        with patch.object(work_store, "call", wraps=original) as bridge:
            replacement = {**self.worker, "session": "successor", "clearedFrom": "worker"}
            self.assertEqual(work.renew_leases(self.base, replacement), 1)
            self.assertEqual([c.args[1] for c in bridge.call_args_list], ["apply"])
            self.assertEqual(self.read(owned)["owner"]["session"], "successor")
            self.assertEqual(work.renew_leases(self.base, self.worker), 0)

    @unittest.skipUnless(work_store.room_store.sqlite_qualified(), "direct reads need a qualified SQLite runtime")
    def test_direct_snapshot_stays_read_only_and_pins_dependency_state_across_commit(self):
        first = self.create(key="first")
        second = self.create(key="second", dependencies=[first["id"]])
        self.migrate()
        read_states = work_store._states

        def claim_while_reading(db, ids):
            with self.assertRaisesRegex(sqlite3.OperationalError, "readonly"):
                db.execute("UPDATE work_items SET state='accepted'")
            self.change(first, self.worker, "claim")
            return read_states(db, ids)

        with patch.object(work_store, "_states", side_effect=claim_while_reading) as states:
            result = work_store.snapshot_item(self.base, second["id"])
            states.assert_called_once()
        self.assertEqual(result["states"], {first["id"]: "open"})
        self.assertEqual(work_store.item_states(self.base, [first["id"]]), {first["id"]: "claimed"})

    def test_direct_reader_refuses_symlinked_sidecars_before_connect(self):
        self.create(key="one")
        self.migrate()
        for suffix in ("-wal", "-shm"):
            sidecar = self.base / "work" / (work_store.DATABASE + suffix)
            sidecar.unlink(missing_ok=True)
            sidecar.symlink_to(self.base / "missing")
            with (
                patch.object(work_store.room_store, "sqlite_qualified", return_value=True),
                patch.object(work_store.sqlite3, "connect") as connect,
            ):
                with self.assertRaises(work_store.WorkStoreUnavailable):
                    work_store.list_items(self.base)
                connect.assert_not_called()
            sidecar.unlink()

    def test_owner_lookups_match_for_qualified_and_bridge_reads(self):
        claimed = self.change(self.create(), self.worker, "claim")
        self.change(self.create(key="other"), self.other, "claim")
        self.migrate()
        me = {**self.worker, "session": "new", "aliases": ["worker"]}
        self.assertEqual([r["id"] for r in work.assigned(self.base, me)], [claimed["id"]])
        with (
            patch.object(work_store.room_store, "sqlite_qualified", return_value=False),
            patch.object(work_store, "call", wraps=work_store.call) as bridge,
        ):
            self.assertEqual([r["id"] for r in work_store.list_items(self.base, owners=["worker"])], [claimed["id"]])
            self.assertEqual([r["id"] for r in work.assigned(self.base, me)], [claimed["id"]])
            self.assertEqual(self.read(claimed)["id"], claimed["id"])
            self.assertEqual([c.args[1] for c in bridge.call_args_list], ["list", "list", "snapshot_item"])

    def test_missing_presence_does_not_preempt_lease_on_migrated_board(self):
        claimed = self.change(self.create(), self.worker, "claim")
        self.migrate()
        mailbox.unregister(self.base, "worker")
        for action in ("claim", "reclaim"):
            with self.assertRaisesRegex(mailbox.MailboxError, "already claimed"):
                self.change(claimed, self.other, action)
        recovered = self.change(claimed, self.lead, "recover", note="Confirmed previous work stopped")
        self.change(recovered, self.other, "claim")
        self.assertEqual(work.renew_leases(self.base, self.worker), 0)
        with self.assertRaisesRegex(mailbox.MailboxError, "revision conflict"):
            self.change(claimed, self.worker, "checkpoint", next_step="old worker")

    def test_pending_broken_corrupt_and_missing_stores_fail_closed(self):
        item = self.create()
        pending = self.base / "work" / work_store.PENDING
        pending.write_bytes(work_store.MIGRATE_PENDING_TEXT)
        self.assertEqual(work_store.state(self.base), "pending")
        for action in (lambda: work.listing(self.base, self.lead), lambda: self.change(item, self.worker, "claim")):
            with self.assertRaisesRegex(mailbox.MailboxError, "migration is pending"):
                action()
        self.migrate()
        self.assertNotIn("legacy", [entry["source"] for entry in work.listing(self.base, self.lead)["items"]])

        database = self.base / "work" / work_store.DATABASE
        connection = sqlite3.connect(database)
        try:
            connection.execute("PRAGMA user_version=2147483647")
        finally:
            connection.close()
        with self.assertRaisesRegex(mailbox.MailboxError, "unreadable"):
            self.read(item)
        with self.assertRaisesRegex(mailbox.MailboxError, "unreadable"):
            self.change(item, self.worker, "claim")
        with self.assertRaises(work_store.WorkStoreUnavailable):
            work_store.status(self.base)
        with self.assertRaises(work_store.WorkStoreUnavailable):
            work_store.rollback(self.base, quiesced=True)
        self.assertEqual(work_store.state(self.base), "active")
        self.assertTrue((self.base / "work" / "board.json").is_dir())

        missing = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, missing, ignore_errors=True)
        work.mutate(
            missing,
            self.lead,
            action="create",
            key="root",
            title="Missing database",
            scope="Scope",
            acceptance="Acceptance",
        )
        work_store.migrate(missing, quiesced=True)
        (missing / "work" / work_store.DATABASE).rename(missing / "work" / "work.db.held")
        with self.assertRaisesRegex(mailbox.MailboxError, "unreadable"):
            work.listing(missing, self.lead)
        with self.assertRaises(work_store.WorkStoreUnavailable):
            work_store.rollback(missing, quiesced=True)
        self.assertTrue((missing / "work" / "board.json").is_dir())

        broken = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, broken, ignore_errors=True)
        work.mutate(
            broken,
            self.lead,
            action="create",
            key="root",
            title="Broken marker",
            scope="Scope",
            acceptance="Acceptance",
        )
        work_store.migrate(broken, quiesced=True)
        (broken / "work" / work_store.MARKER).write_text("broken\n")
        self.assertEqual(work_store.state(broken), "broken")
        with self.assertRaisesRegex(mailbox.MailboxError, "fence is broken"):
            work.listing(broken, self.lead)

        tampered = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tampered, ignore_errors=True)
        work.mutate(
            tampered,
            self.lead,
            action="create",
            key="root",
            title="Tampered backup",
            scope="Scope",
            acceptance="Acceptance",
        )
        report = work_store.migrate(tampered, quiesced=True)
        (Path(report["backup"]) / "board.json").write_text('{"schema":"orchestrate.workboard.v1","items":[]}')
        with self.assertRaises(work_store.WorkStoreUnavailable):
            work_store.status(tampered)
        self.assertEqual(work.listing(tampered, self.lead)["items"][0]["title"], "Tampered backup")

    def test_concurrent_claims_and_rollbacks_on_active_store(self):
        item = self.create()
        self.migrate()
        context = multiprocessing.get_context("spawn")
        barrier, results = context.Barrier(2), context.Queue()
        processes = [
            context.Process(
                target=competing_claim_after_migration, args=(str(self.base), peer, item["id"], barrier, results)
            )
            for peer in (self.worker, self.other)
        ]
        try:
            for process in processes:
                process.start()
            received = [results.get(timeout=20), results.get(timeout=20)]
            for process in processes:
                process.join(timeout=10)
                self.assertEqual(process.exitcode, 0)
            self.assertEqual(sorted(entry[0] for entry in received), ["claimed", "conflict"])
            winner = next(entry[1] for entry in received if entry[0] == "claimed")
            saved = self.read(item)
            self.assertEqual([saved["state"], saved["revision"], saved["owner"]["session"]], ["claimed", 2, winner])
        finally:
            for process in processes:
                if process.is_alive():
                    process.terminate()
                process.join(timeout=5)
            results.close()

        second = self.create(key="second", title="Claim during rollback")
        barrier, results = context.Barrier(2), context.Queue()
        claimer = context.Process(
            target=rolling_back_during_claim, args=(str(self.base), self.other, second["id"], barrier, results)
        )
        rollbacker = context.Process(target=concurrent_rollback, args=(str(self.base), barrier, results))
        try:
            claimer.start()
            rollbacker.start()
            received = [results.get(timeout=20), results.get(timeout=20)]
            for process in (claimer, rollbacker):
                process.join(timeout=10)
                self.assertEqual(process.exitcode, 0)
            self.assertIn(("claim", 2, "claimed"), received)
            rollback_result = next(entry for entry in received if entry[0] == "rollback")
            self.assertEqual(rollback_result, ("rollback", True, "legacy"))
            self.assertEqual(work_store.state(self.base), "legacy")
            after = self.read(second)
            self.assertEqual([after["revision"], after["state"], after["owner"]["session"]], [2, "claimed", "other"])
        finally:
            for process in (claimer, rollbacker):
                if process.is_alive():
                    process.terminate()
                process.join(timeout=5)
            results.close()

    def test_single_item_snapshot_ignores_an_unrelated_corrupt_row_but_full_reads_fail(self):
        first = self.create(key="first", title="Healthy item")
        second = self.create(key="second", title="Dependent", dependencies=[first["id"]])
        self.migrate()
        database = self.base / "work" / work_store.DATABASE
        connection = sqlite3.connect(database)
        try:
            connection.execute(
                "UPDATE work_items SET data = ? WHERE id = ?",
                ('{"id":"corrupt"}', first["id"]),
            )
            connection.commit()
        finally:
            connection.close()
        snapshot = self.read(second)
        self.assertEqual(
            [snapshot["id"], snapshot["unmetDependencies"]],
            [second["id"], [first["id"]]],
        )
        with self.assertRaisesRegex(mailbox.MailboxError, "invalid"):
            work.listing(self.base, self.lead)


if __name__ == "__main__":
    unittest.main()

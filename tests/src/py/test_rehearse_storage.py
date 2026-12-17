"""Exercise the portable rehearsal against synthetic legacy data."""

import os
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[3] / "src/py"
sys.path.insert(0, str(SCRIPTS))
import mailbox_records  # noqa: E402
import mailbox_work  # noqa: E402
import peer_mailbox  # noqa: E402
import rehearse_storage  # noqa: E402
import work_store  # noqa: E402


class RehearsalTests(unittest.TestCase):
    def test_rehearsal_preserves_live_files_and_counts_records(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sender, receiver = [
                peer_mailbox.register(root, session=name, harness=harness, cwd=str(SCRIPTS), pid=os.getpid())
                for name, harness in (("sender", "codex"), ("receiver", "claude"))
            ]
            peer_mailbox.send(root, sender=sender, to=receiver["name"], text="private fixture", wake=False)
            mailbox_work.mutate(
                root, sender, action="create", key="sample", title="Review", scope="Sample", acceptance="Reviewed"
            )
            (root / "peers/.mail-123-0.tmp").write_text("private fixture")

            def snapshot():
                return {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}

            before = snapshot()
            results = rehearse_storage.rehearse(root)
            self.assertEqual(before, snapshot())
            self.assertNotIn("private fixture", str(results))
            self.assertEqual(results["rehearsal"]["mailbox"], {"peers": 2, "messages": 1})
            self.assertEqual(results["rehearsal"]["workboard"]["items"], 1)
            self.assertTrue(results["rehearsal"]["workboard"]["rollbackVerified"])
            self.assertFalse(mailbox_records.active(root))
            self.assertFalse(work_store.active(root))

    def test_refuses_partial_migrations_and_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / mailbox_records.PENDING).touch()
            with self.assertRaisesRegex(ValueError, "pending"):
                rehearse_storage.rehearse(root)
            (root / mailbox_records.PENDING).unlink()
            (root / "peers").symlink_to(root)
            with self.assertRaisesRegex(ValueError, "symlink"):
                rehearse_storage.rehearse(root)

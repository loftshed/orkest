"""Tests for Herdr Desktop GPUI mod installer, uninstall safety, and doctor reporting."""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SRC_PY = Path(__file__).resolve().parents[3] / "src" / "py"
if str(SRC_PY) not in sys.path:
    sys.path.insert(0, str(SRC_PY))

import herdr_core_context  # noqa: E402
import install_mailbox  # noqa: E402
import run_agent  # noqa: E402


class TestHerdrAppInstaller(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.app_home = self.home / ".config" / "herdr-app"
        self.app_home.mkdir(parents=True)
        self.saved_env = dict(os.environ)
        self.addCleanup(self._restore_env)
        os.environ.pop("HERDR_APP_HOME", None)
        os.environ.pop("XDG_CONFIG_HOME", None)

    def _restore_env(self) -> None:
        os.environ.clear()
        os.environ.update(self.saved_env)

    def test_install_idempotency_backup_and_safe_uninstall(self) -> None:
        user_mod = self.app_home / "mods" / "custom-user-mod" / "main.js"
        user_mod.parent.mkdir(parents=True)
        user_mod.write_text("// user mod\n", encoding="utf-8")

        with (
            mock.patch.object(herdr_core_context, "resolve_app_cli", return_value="/usr/bin/herdr-app"),
            redirect_stdout(io.StringIO()),
        ):
            changed = install_mailbox.install_herdr_app_integration(self.home)
            self.assertTrue(changed)

            target = self.app_home / "mods" / "orkest"
            for name in ("mod.json", "model.js", "main.js"):
                self.assertTrue((target / name).is_file())
            self.assertTrue((target / install_mailbox.HERDR_APP_MANAGED_MARKER).is_file())

            # Second install is a clean idempotent no-op.
            self.assertFalse(install_mailbox.install_herdr_app_integration(self.home))

            # Modifying a managed file triggers backup before replacing.
            main_js = target / "main.js"
            main_js.write_text("// local edit\n", encoding="utf-8")
            with mock.patch.object(install_mailbox, "backup") as backup_fn:
                self.assertTrue(install_mailbox.install_herdr_app_integration(self.home))
                backup_fn.assert_called_once_with(main_js)

            # Uninstall removes only Orkest-managed files, leaving user mods intact.
            self.assertTrue(install_mailbox.uninstall_herdr_app_integration(self.home))
            self.assertFalse(target.exists())
            self.assertTrue(user_mod.is_file())

    def test_doctor_reports_herdr_desktop_section(self) -> None:
        out = io.StringIO()
        with (
            mock.patch.dict(
                os.environ,
                {
                    "HERDR_APP_HOME": str(self.app_home),
                    "HERDR_CORE_BIN": "/bin/sh",
                    "HERDR_APP_BIN": "/bin/sh",
                },
                clear=False,
            ),
            redirect_stdout(out),
        ):
            rc = run_agent.doctor_main(["--format", "json"])
        self.assertEqual(rc, 0)
        payload = json.loads(out.getvalue())
        self.assertIn("herdr_desktop", payload)
        self.assertEqual(payload["herdr_desktop"]["herdr_core_bin"], "/bin/sh")
        self.assertEqual(payload["herdr_desktop"]["herdr_app_bin"], "/bin/sh")
        self.assertFalse(payload["herdr_desktop"]["orkest_mod_installed"])


if __name__ == "__main__":
    unittest.main()

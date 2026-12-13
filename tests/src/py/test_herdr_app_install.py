"""Tests for Herdr Desktop GPUI mod/layout/launcher/shortcut installer, uninstall safety, and doctor reporting."""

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

    def test_install_syncs_mods_layouts_programs_and_keys_without_clobbering_user_config(self) -> None:
        user_mod = self.app_home / "mods" / "custom-user-mod" / "main.js"
        user_mod.parent.mkdir(parents=True)
        user_mod.write_text("// user mod\n", encoding="utf-8")

        shipped_layout = self.app_home / "layouts" / "main.json"
        shipped_layout.parent.mkdir(parents=True)
        shipped_layout.write_text('{"id":"root","type":"row"}\n', encoding="utf-8")

        programs_path = self.app_home / "programs.json"
        programs_path.write_text(
            json.dumps(
                {
                    "programs": {"lazygit": {"name": "Git", "tile": "#f05032"}},
                    "shells": ["xonsh"],
                }
            )
            + "\n",
            encoding="utf-8",
        )

        keys_path = self.app_home / "keys.json"
        keys_path.write_text(
            json.dumps(
                {
                    "global": {
                        "ctrl-shift-t": "tab.new",
                        "ctrl-alt-o": "app.palette",  # User pre-bound ctrl-alt-o -> must NOT be overwritten!
                    },
                    "terminal": {"ctrl-v": "terminal.paste_image"},
                }
            )
            + "\n",
            encoding="utf-8",
        )

        with (
            mock.patch.object(herdr_core_context, "resolve_app_cli", return_value="/usr/bin/herdr-app"),
            redirect_stdout(io.StringIO()),
        ):
            changed = install_mailbox.install_herdr_app_integration(self.home)
            self.assertTrue(changed)

            for mod_name, files in install_mailbox.HERDR_APP_MOD_BUNDLES.items():
                mod_dir = self.app_home / "mods" / mod_name
                for filename in files:
                    self.assertTrue((mod_dir / filename).is_file(), f"missing {mod_name}/{filename}")

            self.assertTrue((self.app_home / "layouts" / "orkest.json").is_file())
            self.assertTrue((self.app_home / "layouts" / "orkest.svg").is_file())
            self.assertEqual(shipped_layout.read_text(encoding="utf-8"), '{"id":"root","type":"row"}\n')

            merged_programs = json.loads(programs_path.read_text(encoding="utf-8"))
            self.assertEqual(merged_programs["shells"], ["xonsh"])
            self.assertEqual(merged_programs["programs"]["lazygit"]["name"], "Git")
            self.assertEqual(merged_programs["programs"]["ork-claude"]["run"], ["ork", "claude"])
            self.assertEqual(merged_programs["programs"]["ork-codex"]["run"], ["ork", "codex"])

            merged_keys = json.loads(keys_path.read_text(encoding="utf-8"))
            # User's pre-existing ctrl-alt-o binding was respected!
            self.assertEqual(merged_keys["global"]["ctrl-alt-o"], "app.palette")
            self.assertEqual(
                merged_keys["global"]["ctrl-alt-s"],
                {"command": "pane.split", "args": {"direction": "right", "mod": "orkest"}},
            )
            self.assertEqual(merged_keys["layout:orkest"]["ctrl-alt-s"], "orkest-tabs.toggle")

            # Second install is a clean idempotent no-op.
            self.assertFalse(install_mailbox.install_herdr_app_integration(self.home))

            # Modifying a managed file triggers backup before replacing.
            main_js = self.app_home / "mods" / "orkest" / "main.js"
            main_js.write_text("// local edit\n", encoding="utf-8")
            with mock.patch.object(install_mailbox, "backup") as backup_fn:
                self.assertTrue(install_mailbox.install_herdr_app_integration(self.home))
                backup_fn.assert_called_once_with(main_js)

            # Uninstall removes only Orkest-managed files/entries, preserving user mods, main.json, programs, and keys.
            self.assertTrue(install_mailbox.uninstall_herdr_app_integration(self.home))
            for mod_name in install_mailbox.HERDR_APP_MOD_BUNDLES:
                self.assertFalse((self.app_home / "mods" / mod_name).exists())
            self.assertFalse((self.app_home / "layouts" / "orkest.json").exists())
            self.assertTrue(shipped_layout.is_file())
            self.assertTrue(user_mod.is_file())

            after_programs = json.loads(programs_path.read_text(encoding="utf-8"))
            self.assertNotIn("ork-claude", after_programs["programs"])
            self.assertEqual(after_programs["programs"]["lazygit"]["name"], "Git")

            after_keys = json.loads(keys_path.read_text(encoding="utf-8"))
            self.assertEqual(after_keys["global"]["ctrl-alt-o"], "app.palette")
            self.assertNotIn("ctrl-alt-s", after_keys["global"])
            self.assertNotIn("layout:orkest", after_keys)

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
        self.assertFalse(payload["herdr_desktop"]["orkest_layout_installed"])


if __name__ == "__main__":
    unittest.main()

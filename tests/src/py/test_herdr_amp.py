"""Guard the optional Desktop appearance against drift and destructive upgrades."""

import runpy
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

AMP = Path(__file__).resolve().parents[3] / "adapters/herdr-app/amp"
module = runpy.run_path(str(AMP / "install.py"))


class AmpTest(unittest.TestCase):
    def test_layout_and_first_party_patches_match_sources(self):
        layout = module["layout"]()
        mods = set()

        def inspect(node):
            if isinstance(node, dict):
                if "mod" in node:
                    mods.add(node["mod"])
                for child in node.values():
                    inspect(child)
            elif isinstance(node, list):
                for child in node:
                    inspect(child)

        inspect(layout)
        self.assertTrue(set(module["MODS"].values()) <= mods)
        with tempfile.TemporaryDirectory() as tmp:
            for base, name in module["MODS"].items():
                if base != "sheet-side":
                    shutil.copytree(AMP.parent / "mods" / base, Path(tmp) / name)
            subprocess.run(
                ["git", "apply", "--check", "--exclude=amp-side/*", str(AMP / "appearance.patch")], cwd=tmp, check=True
            )

    def test_conflict_prevents_partial_install(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            stage = Path(tmp) / "stage"
            (stage / "layouts").mkdir(parents=True)
            (stage / "mod").write_text("fresh")
            (stage / "layouts/example").write_text("default")
            (home / "layouts").mkdir(parents=True)
            custom = home / "layouts/example"
            custom.write_text("custom")
            with self.assertRaises(SystemExit):
                module["install"](stage, home, False)
            self.assertEqual(custom.read_text(), "custom")
            self.assertFalse((home / "mod").exists())
            custom.unlink()
            module["install"](stage, home, True)
            self.assertFalse(custom.exists())
            module["install"](stage, home, False)
            module["install"](stage, home, False)
            self.assertEqual(custom.read_text(), "default")

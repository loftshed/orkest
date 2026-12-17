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
        nodes = {}

        def inspect(node):
            if isinstance(node, dict):
                if "id" in node:
                    nodes[node["id"]] = node
                if "mod" in node:
                    mods.add(node["mod"])
                for child in node.values():
                    inspect(child)
            elif isinstance(node, list):
                for child in node:
                    inspect(child)

        inspect(layout)
        self.assertTrue(set(module["MODS"].values()) <= mods)
        self.assertEqual(layout["terminal_padding"], [6, 4])
        self.assertEqual(layout["toast"], "amp-toast")
        self.assertIn("center", nodes)
        self.assertIn("usage-dock", nodes)
        self.assertEqual(nodes["usage-dock"]["content"]["props"]["role"], "usage-dock")
        with tempfile.TemporaryDirectory() as tmp:
            for base, name in module["MODS"].items():
                if base != "sheet-side":
                    shutil.copytree(AMP.parent / "mods" / base, Path(tmp) / name)
            subprocess.run(
                ["git", "apply", "--check", "--exclude=amp-side/*", str(AMP / "appearance.patch")], cwd=tmp, check=True
            )

    def test_single_source_palette_and_amp_toast(self):
        self.assertTrue((AMP / "amp-palette.js").is_file())
        self.assertTrue((AMP / "amp-toast.js").is_file())
        self.assertTrue((AMP / "amp-toast.json").is_file())
        self.assertNotIn("amp-palette.js", (AMP / "amp-toast.js").read_text())
        for chunk in (AMP / "appearance.patch").read_text().split("diff --git "):
            if chunk and not chunk.startswith("a/amp-side/"):
                self.assertNotIn("./amp-palette.js", chunk)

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

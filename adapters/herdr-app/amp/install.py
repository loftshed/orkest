"""Stage the optional AMP layout without modifying the active Desktop configuration."""

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODS = {"sheet-side": "amp-side", "orkest": "amp-orkest", "orkest-pane": "amp-pane", "orkest-tabs": "amp-tabs"}


def layout():
    data = json.loads((HERE.parent / "layouts/orkest.json").read_text())
    data["theme"] = {"light": "winamp-silver", "dark": "winamp-subtle"}
    data["terminal_padding"] = [6, 4]
    data["toast"] = "amp-toast"

    def visit(node):
        if isinstance(node, list):
            for item in node:
                visit(item)
        elif isinstance(node, dict):
            if node.get("mod") in MODS:
                node["mod"] = MODS[node["mod"]]
            if node.get("id") == "sidebar-footer":
                node["size"] = {"px": 44}
            if (
                node.get("id") == "sidebar"
                and isinstance(node.get("children"), list)
                and not any(isinstance(c, dict) and c.get("id") == "sidebar-bottom" for c in node["children"])
            ):
                node["children"].append({"id": "sidebar-bottom", "type": "row", "children": [], "size": {"px": 8}})
            if node.get("id") == "panel":
                node.pop("hidden", None)
            if node.get("id") == "main":
                node["content"]["pane"]["header"]["height"] = 54
            if "radii" in node:
                node["radii"] = [3] * 4
            if node.get("id") == "sheet" and isinstance(node.get("children"), list):
                wrapped = []
                for child in node["children"]:
                    if isinstance(child, dict) and child.get("id") == "main":
                        main_node = dict(child)
                        main_node["size"] = {"weight": 1}
                        wrapped.append(
                            {
                                "id": "center",
                                "type": "column",
                                "children": [
                                    main_node,
                                    {
                                        "id": "usage-dock",
                                        "type": "block",
                                        "content": {
                                            "mod": "amp-orkest",
                                            "props": {"bare": True, "role": "usage-dock"},
                                        },
                                        "size": {"px": 44},
                                        "min": 44,
                                        "max": 420,
                                    },
                                ],
                                "resizable": False,
                            }
                        )
                    else:
                        wrapped.append(child)
                node["children"] = wrapped
            for value in node.values():
                visit(value)

    visit(data)
    return data


def build(stage, home):
    for base, name in MODS.items():
        target = stage / "mods" / name
        target.mkdir(parents=True)
        if base == "sheet-side":
            source = home / "mods" / base
            for file in ("agents.js", "main.js", "menus.js", "sidebar.js", "spaces.js"):
                shutil.copyfile(source / file, target / file)
        else:
            source = HERE.parent / "mods" / base
            for file in source.iterdir():
                if file.suffix in {".js", ".svg"}:
                    shutil.copyfile(file, target / file.name)
        shutil.copyfile(HERE / f"{name}.json", target / "mod.json")
        # Single source of truth: amp-side publishes the shared palette and tokens via shared("amp.theme").
        if name == "amp-side":
            shutil.copyfile(HERE / "amp-palette.js", target / "amp-palette.js")
    toast_target = stage / "mods" / "amp-toast"
    toast_target.mkdir(parents=True)
    shutil.copyfile(HERE / "amp-toast.js", toast_target / "main.js")
    shutil.copyfile(HERE / "amp-toast.json", toast_target / "mod.json")
    # Inherited repository variables (including Git hooks) must never redirect the patch.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env["GIT_CEILING_DIRECTORIES"] = str(stage)
    subprocess.run(["git", "apply", str(HERE / "appearance.patch")], cwd=stage / "mods", env=env, check=True)
    shutil.copytree(HERE / "themes", stage / "themes")
    (stage / "layouts").mkdir()
    (stage / "layouts/orkest-amp.json").write_text(json.dumps(layout(), indent=2) + "\n")


def install(stage, home, check):
    pending = []
    for src in sorted(stage.rglob("*"), key=lambda p: p.parent.name == "layouts"):
        if not src.is_file():
            continue
        dst = home / src.relative_to(stage)
        if dst.is_symlink() or any(p.is_symlink() for p in dst.parents if p.is_relative_to(home) and p != home):
            raise SystemExit(f"Refusing to write through a symlink at {dst}")
        if dst.exists():
            if dst.read_bytes() != src.read_bytes():
                raise SystemExit(f"Existing file differs. Back up and move it before installing: {dst}")
        else:
            pending.append((src, dst))
    if not check:
        for src, dst in pending:
            dst.parent.mkdir(parents=True, exist_ok=True)
            with dst.open("xb") as stream:
                stream.write(src.read_bytes())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=os.environ.get("HERDR_APP_HOME") or "~/.config/herdr-app")
    parser.add_argument("--check", action="store_true", help="validate without installing")
    args = parser.parse_args()
    home = args.home.expanduser().resolve()
    if not (home / "mods/orkest/main.js").is_file():
        parser.error("Install Orkest for HERDR Desktop first")
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        build(stage, home)
        for name in [*MODS.values(), "amp-toast"]:
            subprocess.run(["herdr-app", "check", str(stage / "mods" / name)], check=True)
        install(stage, home, args.check)
    print("Validated orkest-amp" if args.check else "Installed orkest-amp. Select it in Settings → Look.")


if __name__ == "__main__":
    main()

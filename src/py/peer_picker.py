"""Insert a live peer's full routing name into the prompt that opened the popup."""

# cspell:words getmaxyx addnstr
import argparse
import curses
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

import peer_mailbox as mailbox


@dataclass(frozen=True)
class Target:
    pane: str
    terminal: str
    session: str
    cwd: str


def read_target(tmux: str | None, pane: str, *, hc_terminal: str | None = None) -> Target:
    if hc_terminal:
        import herdr_core_context

        info = herdr_core_context.hc_get(hc_terminal)
        if not info:
            raise ValueError("The original herdr-core terminal is unavailable")
        labels = info.get("labels") if isinstance(info.get("labels"), dict) else {}
        return Target(
            hc_terminal,
            str(info.get("address") or hc_terminal),
            str(labels.get("orkest.session") or ""),
            str(info.get("cwd") or os.getcwd()),
        )
    if tmux:
        fields = (
            subprocess.check_output(
                [
                    "tmux",
                    "-u",
                    "-L",
                    tmux,
                    "display-message",
                    "-p",
                    "-t",
                    pane,
                    "#{pane_id}\n#{pane_pid}\n#{@orkest_session}\n#{pane_current_path}",
                ],
                text=True,
                timeout=3,
            )
            .rstrip("\n")
            .split("\n", 3)
        )
        if len(fields) != 4 or fields[0] != pane:
            raise ValueError("The original tmux pane is unavailable")
        return Target(*fields)
    binary = os.environ.get("HERDR_BIN_PATH") or "herdr"
    response = subprocess.check_output([binary, "pane", "get", pane], text=True, timeout=3)
    info = json.loads(response)["result"]["pane"]
    session = info.get("agent_session") or {}
    return Target(
        info["pane_id"],
        info["terminal_id"],
        session.get("value", "") if session.get("kind") == "id" else "",
        info.get("foreground_cwd") or info.get("cwd") or os.environ.get("HERDR_ACTIVE_PANE_CWD", ""),
    )


def choices(base: Path, target: Target) -> tuple[dict[str, str], dict[str, str]]:
    peers = mailbox.peers(base, prune_dead=False)
    me = next(
        (peer for peer in peers if target.session and target.session in mailbox.native_session_ids(peer, base)), None
    )
    project = me or {"cwd": target.cwd, **mailbox.workspace(target.cwd)}
    local = {}
    all_peers = {}
    for peer in peers:
        if peer is me or not re.fullmatch(r"[\w.:@-]+", peer["name"]):
            continue
        all_peers[peer["session"]] = peer["name"]
        if mailbox.same_project(project, peer):
            local[peer["session"]] = peer["name"]
    return local, all_peers


def pick(screen, local: dict[str, str], all_peers: dict[str, str]) -> tuple[str, bool] | None:
    screen.keypad(True)
    query = ""
    selected = 0
    across_projects = False

    def line(y, value, style=0):
        height, width = screen.getmaxyx()
        if 0 <= y < height and width > 1:
            screen.addnstr(y, 0, value, width - 1, style)

    while True:
        height, width = screen.getmaxyx()
        names = all_peers if across_projects else local
        prompt = "Find agent in all projects  " if across_projects else "Find agent in this project  "
        rows = [(session, name) for session, name in names.items() if query.casefold() in name.casefold()]
        capacity = max(0, height - 2)
        first = max(0, selected - capacity + 1)
        screen.erase()

        line(0, prompt + query)
        for offset, (_, name) in enumerate(rows[first : first + capacity]):
            line(1 + offset, name, curses.A_REVERSE if selected == first + offset else 0)
        if not rows and capacity:
            line(1, "No matching agents" if names else "No other live agents")
        scope_hint = "Tab this project" if across_projects else "Tab all projects"
        line(height - 1, f"{scope_hint}   ↑↓ select   Enter insert   Esc cancel", curses.A_DIM)
        screen.move(0, min(len(prompt + query), width - 1))
        key = screen.get_wch()
        if key in ("\x1b", "\x03"):
            return None
        if key in ("\n", "\r", curses.KEY_ENTER) and rows:
            return rows[selected][0], across_projects
        if key == "\t":
            across_projects = not across_projects
            selected = 0
        elif key == curses.KEY_UP:
            selected = max(0, selected - 1)
        elif key == curses.KEY_DOWN:
            selected = max(0, min(len(rows) - 1, selected + 1))
        elif key in ("\b", "\x7f", curses.KEY_BACKSPACE):
            query, selected = query[:-1], 0
        elif isinstance(key, str) and key.isprintable():
            query, selected = query + key, 0


def insert(tmux: str | None, pane: str, *, hc_terminal: str | None = None) -> int:
    target = read_target(tmux, pane, hc_terminal=hc_terminal)
    if not target.terminal or not os.path.isabs(target.cwd):
        raise ValueError("Could not identify the originating terminal and project")
    base = mailbox.root()
    selection = curses.wrapper(pick, *choices(base, target))
    if selection is None:
        return 0
    current = read_target(tmux, pane, hc_terminal=hc_terminal)
    if (current.terminal, current.session) != (target.terminal, target.session):
        raise ValueError("The original prompt has changed")
    session, across_projects = selection
    local, all_peers = choices(base, current)
    name = (all_peers if across_projects else local).get(session)
    if not name:
        raise ValueError("The selected agent is no longer available")
    if hc_terminal:
        import herdr_core_context

        ok, _, err = herdr_core_context.run_hc(["keys", hc_terminal, *list(name)], expect_json=True)
        if not ok:
            raise ValueError(err or "Could not send keys to herdr-core terminal")
        return 0
    command = (
        ["tmux", "-L", tmux, "send-keys", "-t", current.pane, "-l", "--"]
        if tmux
        else [os.environ.get("HERDR_BIN_PATH") or "herdr", "pane", "send-text", current.pane]
    )
    subprocess.run([*command, name], stdout=subprocess.DEVNULL, check=True, timeout=3)
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tmux", metavar="SOCKET", help=argparse.SUPPRESS)
    parser.add_argument("--hc", metavar="TERMINAL", help=argparse.SUPPRESS)
    args = parser.parse_args()
    hc_terminal = args.hc or (
        os.environ.get("HC_TERMINAL_ID")
        if not args.tmux and os.environ.get("HERDR_ENV") != "1" and not os.environ.get("HERDR_ACTIVE_PANE_ID")
        else None
    )
    pane = hc_terminal or os.environ.get("ORKEST_MENTION_PANE" if args.tmux else "HERDR_ACTIVE_PANE_ID")
    if not pane or not sys.stdin.isatty():
        parser.exit(2, "Open the agent picker with Ctrl+Alt+A in Herdr, Herdr Core, or an Orkest tmux prompt.\n")
    try:
        return insert(args.tmux, pane, hc_terminal=hc_terminal)
    except KeyboardInterrupt:
        return 0
    except (KeyError, OSError, ValueError, subprocess.SubprocessError, curses.error) as error:
        print(f"Could not insert agent name: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

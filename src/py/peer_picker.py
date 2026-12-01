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


def read_target(tmux: str | None, pane: str) -> Target:
    if tmux:
        fields = (
            subprocess.check_output(
                [
                    "tmux",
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


def choices(base: Path, target: Target) -> dict[str, str]:
    peers = mailbox.peers(base, prune_dead=False)
    me = next(
        (peer for peer in peers if target.session and target.session in mailbox.native_session_ids(peer, base)), None
    )
    project = me or {"cwd": target.cwd, **mailbox.workspace(target.cwd)}
    return {
        peer["session"]: peer["name"]
        for peer in peers
        if peer is not me and mailbox.same_project(project, peer) and re.fullmatch(r"[\w.:@-]+", peer["name"])
    }


def pick(screen, names: dict[str, str]) -> str | None:
    screen.keypad(True)
    query = ""
    selected = 0

    def line(y, value, style=0):
        height, width = screen.getmaxyx()
        if 0 <= y < height and width > 1:
            screen.addnstr(y, 0, value, width - 1, style)

    while True:
        height, width = screen.getmaxyx()
        rows = [(session, name) for session, name in names.items() if query.casefold() in name.casefold()]
        capacity = max(0, height - 2)
        first = max(0, selected - capacity + 1)
        screen.erase()

        line(0, "Find agent  " + query)
        for offset, (_, name) in enumerate(rows[first : first + capacity]):
            line(1 + offset, name, curses.A_REVERSE if selected == first + offset else 0)
        if not rows and capacity:
            line(1, "No matching agents" if names else "No other live agents in this project")
        line(height - 1, "↑↓ select   Enter insert   Esc cancel", curses.A_DIM)
        screen.move(0, min(len("Find agent  " + query), width - 1))
        key = screen.get_wch()
        if key in ("\x1b", "\x03"):
            return None
        if key in ("\n", "\r", curses.KEY_ENTER) and rows:
            return rows[selected][0]
        if key == curses.KEY_UP:
            selected = max(0, selected - 1)
        elif key == curses.KEY_DOWN:
            selected = max(0, min(len(rows) - 1, selected + 1))
        elif key in ("\b", "\x7f", curses.KEY_BACKSPACE):
            query, selected = query[:-1], 0
        elif isinstance(key, str) and key.isprintable():
            query, selected = query + key, 0


def insert(tmux: str | None, pane: str) -> int:
    target = read_target(tmux, pane)
    if not target.terminal or not os.path.isabs(target.cwd):
        raise ValueError("Could not identify the originating terminal and project")
    base = mailbox.root()
    session = curses.wrapper(pick, choices(base, target))
    if session is None:
        return 0
    current = read_target(tmux, pane)
    if (current.terminal, current.session) != (target.terminal, target.session):
        raise ValueError("The original prompt has changed")
    name = choices(base, current).get(session)
    if not name:
        raise ValueError("The selected agent has left this project")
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
    args = parser.parse_args()
    pane = os.environ.get("ORKEST_MENTION_PANE" if args.tmux else "HERDR_ACTIVE_PANE_ID")
    if not pane or not sys.stdin.isatty():
        parser.exit(2, "Open the agent picker with Ctrl+Alt+A in Herdr or an Orkest tmux prompt.\n")
    try:
        return insert(args.tmux, pane)
    except KeyboardInterrupt:
        return 0
    except (KeyError, OSError, ValueError, subprocess.SubprocessError, curses.error) as error:
        print(f"Could not insert agent name: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

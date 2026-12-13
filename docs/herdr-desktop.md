# Herdr Desktop (`herdr-app`) and Herdr Core (`hc`) integration

Orkest supports **Herdr Desktop (`herdr-app`)** backed by **Herdr Core (`herdr-core` / `hc`)**, giving you direct native terminals, live agent labels, draft-aware mailbox wakes, and a native GPUI **Orkest** mod inside Herdr Desktop.

Legacy Herdr TUI (`herdr 0.9.5`) continues to work unchanged; see [Herdr integration](herdr.md).

## Install

Run `./install.sh` (or `python3 src/py/install_mailbox.py`) from your Orkest checkout. When `herdr-app` or `herdr-core` is present on `PATH`, the installer copies the native GPUI mod into:

```text
~/.config/herdr-app/mods/orkest/
```

Existing modified files are backed up before updating, and unrelated user mods are never touched. To remove only the Orkest-managed mod later, run:

```bash
python3 src/py/install_mailbox.py --remove-herdr-app
```

Verify the mod headlessly at any time:

```bash
herdr-app check ~/.config/herdr-app/mods/orkest
```

## Launching agents inside Herdr Desktop

Inside any Herdr Desktop terminal (`HC_TERMINAL_ID` set), `ork claude`, `ork codex`, `ork agy`, `ork opencode`, and `ork label` exec the agent directly in the pane with no nested private tmux wrapper:

- **Codex** automatically receives `--no-daemon` so hooks and subcommands run inside the `herdr-core` PTY with `HC_TERMINAL_ID` intact, and Codex renders its native custom statusline.
- **Labels**: Orkest hooks sync compact labels (`orkest.agent`, `orkest.harness`, `orkest.model`, `orkest.role`, `orkest.stage`, `orkest.task`, `orkest.room`, `orkest.session`) onto the terminal via `hc label` (throttled when unchanged).
- **Draft-aware mailbox wakes**: When native harness wake is unavailable, Orkest wakes idle agents via `hc send --if idle`, waiting for unfinished user drafts and never interrupting `blocked` or `working` terminals.

## Using the native Orkest GPUI mod

Open the **Orkest** mod in any of three ways:

1. From an agent prompt inside Herdr Desktop: run `/swarm` (or `$swarm` in Codex, or `ork swarm open`) to split the Orkest GPUI mod beside your coordinator pane.
2. From Herdr Desktop's command palette:
   - `Orkest: Swarm View` (`orkest.swarm`)
   - `Orkest: Chief Overview` (`orkest.chief`)
   - `Orkest: Live Peers` (`orkest.peers`)
   - `Orkest: Quota Monitor` (`orkest.quota`)
   - `Orkest: Floating Desk Window` (`orkest.window`)
3. From any terminal: `herdr-app do pane.split '{"direction":"right","mod":"orkest"}'`

### Mod capabilities

- **Swarm**: Active room header, live hierarchical agent list (merging Orkest room state with live `herdr-core` labels and status), one-click **Focus** (`agent.focus`), **Peek** (`terminal.peek`), **Keep / Park**, in-memory **Screen** preview (`terminalRows`), and inline **Steer / Send**.
- **Chief**: Cross-machine room overview with attention counts, click-to-drill into Swarm mode, and inline **Spawn** mission launcher.
- **Peers**: Live peer roster across harnesses with one-click **Copy** (full Martian routing name), **Focus**, and direct mailbox messaging.
- **Quota**: Native GPUI progress bars for 5h and 7d account windows with reset countdowns.
- **Native desktop powers**: Clickable desktop toasts on `blocked` / `done` transitions, attention badge count, theme-reactive light/dark palette tokens, and a draggable, position-remembered **Float** window.

### Keyboard shortcuts inside the Orkest mod

- `1`–`4`: Switch between Swarm, Chief, Peers, and Quota
- `↑` / `↓` (or `j` / `k`): Move selection in Swarm mode
- `Enter`: Focus selected agent's terminal
- `p`: Peek selected agent
- `s`: Toggle inline terminal screen preview
- `r`: Refresh immediately
- `Esc`: Close screen preview or floating overlay

## Doctor check

Run `python3 src/py/run_agent.py doctor` (or `ork doctor`) to inspect `herdr-core`, `herdr-app`, and whether the Orkest GPUI mod is installed.

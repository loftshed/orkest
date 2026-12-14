# Herdr Desktop (`herdr-app`) and Herdr Core (`hc`) integration

Orkest supports **Herdr Desktop (`herdr-app`)** backed by **Herdr Core (`herdr-core` / `hc`)**, giving you a dedicated **Orkest** workspace layout, top-bar dock toggle beside **Files** and **Changes**, rich 32px Orkest pane headers, `+` New Tab agent launchers, keyboard shortcuts, nested child worker terminals with **Peek** and **Keep**, draft-aware mailbox wakes, and a native GPUI **Orkest** mod.

Legacy Herdr TUI (`herdr 0.9.5`) continues to work unchanged; see [Herdr integration](herdr.md).

## Install

Run `./install.sh` (or `python3 src/py/install_mailbox.py`) from your Orkest checkout. When `herdr-app` or `herdr-core` is present on `PATH`, the installer non-destructively sets up:

```text
~/.config/herdr-app/mods/orkest/        # Swarm | Chief | Peers | Quota GPUI mod
~/.config/herdr-app/mods/orkest-tabs/   # Tab bar with Orkest dock button beside Files & Changes
~/.config/herdr-app/mods/orkest-pane/   # 32px pane headers showing Martian short name, role & live stage · task
~/.config/herdr-app/layouts/orkest.json # Dedicated Orkest workspace layout (cloned from Herdr's main layout)
~/.config/herdr-app/programs.json       # + New Tab launchers: Orkest · Claude / Codex / Antigravity / OpenCode
~/.config/herdr-app/keys.json           # Ctrl+Alt+S (dock/split toggle) and Ctrl+Alt+O (floating desk)
```

Existing files are backed up before updating, user mods/layouts/programs are preserved, and user-bound shortcuts in `keys.json` are never overwritten. Shipped Herdr files (`layouts/main.json` and shipped `mods/*`) are never modified in place.

To remove only the Orkest-managed Herdr Desktop files and entries later, run:

```bash
python3 src/py/install_mailbox.py --remove-herdr-app
```

Verify all three GPUI mods headlessly at any time:

```bash
herdr-app check ~/.config/herdr-app/mods/orkest
herdr-app check ~/.config/herdr-app/mods/orkest-tabs
herdr-app check ~/.config/herdr-app/mods/orkest-pane
```

## Workspace layout, launchers, and shortcuts

- **Switch to the Orkest layout**: Open **Settings → Look** (or run `herdr-app do layout.switch '{"name":"orkest"}'`) and choose **orkest**.
  - Click **Orkest** in the top-right tab strip (right next to **Files** and **Changes**) or press `Ctrl+Alt+S` to toggle the docked Orkest panel, remembered per Space.
  - Every Orkest-bound terminal pane header displays its program icon, Martian short name (hover for full routing name), role pill (`Coordinator`, `Lead`, `worker`), and live `stage · task`.
- **Start Orkest agents from `+` New Tab**: Click `+` (or press `Ctrl+Shift+T`) to launch `Orkest · Claude`, `Orkest · Codex`, `Orkest · Antigravity`, or `Orkest · OpenCode` directly in a native Herdr tab.
- **Global shortcuts** (added only if unbound):
  - `Ctrl+Alt+S`: Toggle the Orkest dock on the `orkest` layout, or split the Orkest mod beside the active pane on other layouts (`main`, `terminals`).
  - `Ctrl+Alt+O`: Toggle the Orkest floating desk window (`mod.open:orkest`).

## Native agent & worker integration inside Herdr Desktop

Inside any Herdr Desktop terminal (`HC_TERMINAL_ID` set):

- **Direct execution**: `ork claude`, `ork codex`, `ork agy`, `ork opencode`, and `ork label` exec the agent directly in the pane with no nested private tmux wrapper. Codex automatically receives `--no-daemon` and renders its native custom statusline.
- **Live terminal labels**: Orkest hooks sync compact labels (`orkest.agent`, `orkest.harness`, `orkest.model`, `orkest.role`, `orkest.stage`, `orkest.task`, `orkest.room`, `orkest.session`) onto the terminal via `hc label`.
- **Nested child workers (`--parent`)**: When `run_agent.py` runs a delegated worker from inside a Herdr Core terminal, it spawns a companion child terminal (`--parent <caller_hc>`) reporting live OSC 7501 status (`app=claude|codex|antigravity|opencode|kiro`) and streaming progress so workers nest directly under their parent in Herdr's left **Agents** sidebar with working **Peek** and **Keep**. (Set `ORKEST_HC_MIRROR=0` to disable.)
- **Chief background tabs**: Interactive Chief missions (`ork chief spawn --interactive`) open clean named background tabs (`tab.new` with `focus: false`), while quota handoffs split right beside the exhausted pane (`pane.split`).
- **Draft-aware mailbox wakes**: Idle agents wake via `hc send --if idle`, waiting for unfinished user drafts and never interrupting `blocked` or `working` terminals.

## Using the native Orkest GPUI mod

- **Swarm**: Active room header, live hierarchical agent list (syncing `setAgentOrder` so `Alt+Up` / `Alt+Down` follow Swarm order), native program icons, zero-redraw GPU spinners, `"Needs you"` pills, one-click **Focus**, **Peek**, **Keep / Park**, in-memory **Screen** preview (`terminalRows`), and inline **Steer / Send**.
- **Chief**: Cross-machine room overview with attention counts, click-to-drill into Swarm mode, and inline **Spawn** mission launcher.
- **Peers**: Live peer roster across harnesses with one-click **Copy** (full Martian routing name), **Focus**, and direct mailbox messaging.
- **Quota**: Native GPUI progress bars for 5h and 7d account windows with reset countdowns.
- **Command palette**: `Orkest: Open Swarm Split`, `Orkest: Open Chief Split`, `Orkest: Open Peers Split`, `Orkest: Open Quota Split`, `Orkest: Toggle Floating Desk`, and `Orkest: Toggle Dock Panel`.

### Keyboard shortcuts inside the Orkest mod

- `1`–`4`: Switch between Swarm, Chief, Peers, and Quota
- `↑` / `↓` (or `j` / `k`): Move selection in Swarm mode
- `Enter`: Focus selected agent's terminal
- `p`: Peek selected agent
- `s`: Toggle inline terminal screen preview
- `r`: Refresh immediately
- `Esc`: Close screen preview or floating overlay

## Doctor check

Run `python3 src/py/run_agent.py doctor` (or `ork doctor`) to inspect `herdr-core`, `herdr-app`, and whether the Orkest GPUI mod and `orkest` workspace layout are installed.

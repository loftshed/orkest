# Herdr Desktop (`herdr-app`) and Herdr Core (`hc`) integration

Orkest supports **Herdr Desktop (`herdr-app`)** backed by **Herdr Core (`herdr-core` / `hc`)**, giving you a dedicated **Orkest** workspace layout, top-bar dock toggle beside **Files** and **Changes**, rich 32px Orkest pane headers, `+` New Tab agent launchers, keyboard shortcuts, nested child worker terminals with **Peek** and **Keep**, draft-aware mailbox wakes, and a native GPUI **Orkest** mod.

Legacy Herdr TUI (`herdr 0.9.5`) continues to work unchanged; see [Herdr integration](herdr.md).

## Install

Run `./install.sh` (or `python3 src/py/install_mailbox.py`) from your Orkest checkout. When `herdr-app` or `herdr-core` is present on `PATH`, the installer non-destructively sets up:

```text
~/.config/herdr-app/mods/orkest/        # Inbox | Swarm | Chief | Peers | Quota GPUI mod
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

- **Inbox** opens by default in the dock. **Needs you** lists blocked and waiting agents across spaces, followed by unseen completions from the last hour. **Open** or a row click jumps to the existing session. **Snooze 15m** hides one event locally. Choose **Show snoozed** to restore it early. **Details** exposes Peek, Screen and steering. The quota strip opens Quota.
- Herdr's **Agents** rail owns navigation, pins, helper folding and grouping by space. Use its grouping control for a workspace-first list.
- **Swarm** shows the active room header, live hierarchical agent list, native program icons, zero-redraw GPU spinners, `"Needs you"` pills, one-click **Focus**, **Peek**, **Keep / Park**, in-memory **Screen** preview (`terminalRows`), and inline **Steer / Send**.
- **Chief**: Cross-machine room overview with attention counts, click-to-drill into Swarm mode, and inline **Spawn** mission launcher.
- **Peers**: Live peer roster across harnesses with one-click **Copy** (full Martian routing name), **Focus**, and direct mailbox messaging.
- **Quota** shows 5-hour and weekly limits side by side with reset countdowns. Hover over an account for pace details. Expand Kiro for the plan and bonus breakdown under **Credit balances**. **Prepaid API balances** groups OpenRouter, OpenAI and Gemini. Choose **Usage stats** for API spending by provider and period. **Back to quota** or Escape returns to balances. Provider balances show **Live** when available. OpenAI and Gemini show **Manual** or **Estimated**. Choose the provider name with ↗ to open billing, then **Set balance** or **Edit** to record an amount such as `CAD 12.50`. Blank clears it. Refresh queries the providers and preserves manual readings.
- **Command palette**: `Orkest: Open Swarm Split`, `Orkest: Open Chief Split`, `Orkest: Open Peers Split`, `Orkest: Open Quota Split`, `Orkest: Toggle Floating Desk`, and `Orkest: Toggle Dock Panel`.

### Keyboard shortcuts inside the Orkest mod

- `1`–`4` switch between Swarm, Chief, Peers and Quota. `5` opens Inbox.
- `↑` / `↓` (or `j` / `k`): Move selection in Swarm mode
- `Enter`: Focus selected agent's terminal
- `p`: Peek selected agent
- `s`: Toggle inline terminal screen preview
- `r`: Refresh immediately
- `Esc`: Close screen preview or floating overlay

## Optional read-only API spending

The dock reads `ork quota --json`. To include month-to-date costs, add the relevant entries to the top level of your existing Monitor config (`~/.config/monitor/config.json` or `MONITOR_CONFIG`). Omit sources you do not use.

```json
{
  "apiSpending": {
    "openai": true,
    "gemini": {
      "file": "~/billing/usage-history.jsonl",
      "projectId": "your-project-id",
      "serviceId": "your-gemini-service-id"
    }
  }
}
```

- **OpenAI** uses the [organization Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) with an existing `OPENAI_ADMIN_KEY` in the environment of the process running `ork`. A desktop launch may have a different environment from your shell. The total covers the organization from the start of the UTC month.
- **Gemini** reads a local, uncompressed newline-delimited JSON export of the [standard Cloud Billing table](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage). Supply a complete month of rows for the project and service, including nested `project.id`, `service.id`, `usage_start_time`, `currency`, numeric `cost` and any `credits[].amount`. Orkest rereads the file, filters by UTC usage month, and sums costs plus applied credits. Refresh the export upstream. The latest matching usage date indicates how recent the reported charges are.
- A missing source, failed read or unmatched export shows **Unavailable**. Neither source supplies a remaining prepaid balance. Check [OpenAI Billing](https://platform.openai.com/settings/organization/billing/overview) or [AI Studio Billing](https://aistudio.google.com/billing) for that amount.

### Estimated credit

Save a current balance in **Set balance** after a top-up, refund, expiry or account change. Each refresh subtracts matching reported costs since that confirmation from the original amount. The dock sends only the confirmation timestamps to `ork quota --json` via `--openai-since` and `--gemini-since`. The amount stays in local storage. Older date-only readings require a new confirmation. Use an explicit currency code for non-USD dollars.

Estimates can lag or differ from provider balances. OpenAI costs cover the entire organization. Gemini covers the configured project and service, so other projects sharing a wallet are omitted. Keep a continuous export covering the current month and the time since the reading, including a matching row at or before the reading when crossing months. Rows are counted by usage start time. Missing history, failed queries, no matching Gemini charges or a currency mismatch leave the confirmed reading marked **Manual**. A new reading replaces the previous reference point.

## Doctor check

Run `python3 src/py/run_agent.py doctor` (or `ork doctor`) to inspect `herdr-core`, `herdr-app`, and whether the Orkest GPUI mod and `orkest` workspace layout are installed.

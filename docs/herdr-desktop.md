# Herdr Desktop (`herdr-app`) and Herdr Core (`hc`) integration

Orkest supports **Herdr Desktop (`herdr-app`)** backed by **Herdr Core (`herdr-core` / `hc`)**, giving you a dedicated **Orkest** workspace layout, top-bar dock toggle beside **Files** and **Changes**, native agent bars below panes, `+` New Tab agent launchers, keyboard shortcuts, nested child worker terminals with **Peek** and **Keep**, draft-aware mailbox wakes, and a native GPUI **Orkest** mod.

Legacy Herdr TUI (`herdr 0.9.5`) continues to work unchanged; see [Herdr integration](herdr.md).

## Install

Run `./install.sh` (or `python3 src/py/install_mailbox.py`) from your Orkest checkout. When `herdr-app` or `herdr-core` is present on `PATH`, the installer non-destructively sets up:

```text
~/.config/herdr-app/mods/orkest/        # Agents and Usage GPUI mod
~/.config/herdr-app/mods/orkest-tabs/   # Tab bar with Orkest dock button beside Files & Changes
~/.config/herdr-app/mods/orkest-pane/   # 60px native pane bars with agent, task, model and state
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

### Optional AMP layout

After the standard install, run `python3 adapters/herdr-app/amp/install.py --check` from the checkout. Remove `--check` to install, then select **orkest-amp** in **Settings → Look**. This adds four separate mods and the Subtle, Amber and Silver themes. The layout uses Subtle in dark mode and Silver in light mode.

The installer needs Git, `herdr-app` on PATH and a compatible stock `sheet-side` (tested with 0.1.21). It builds from the repository layout and validates all four mods before writing. Use `--home PATH` for a separate profile. For upgrades, back up and move any conflicting AMP files first. The standard installer leaves these optional files alone.

## Workspace layout, launchers, and shortcuts

- **Switch to the Orkest layout**: Open **Settings → Look** (or run `herdr-app do layout.switch '{"name":"orkest"}'`) and choose **orkest**.
  - Click **Orkest** in the top-right tab strip (right next to **Files** and **Changes**) or press `Ctrl+Alt+S` to toggle the docked Orkest panel, remembered per Space.
  - Drag the dock divider to adjust the panel from 300 to 900 pixels. The width is shared with Files and Changes.
  - HERDR’s native pane header uses `position: bottom`. The bar shows the agent, state and task, with model, effort and workspace when space permits. Hover over the task for full details or over the bar for pane controls. Plain shells retain folder and branch information.
  - Explicit HTTPS pull request, merge request and Jira issue URLs in the agent’s task or goal become clickable links. Hover to check the destination. The bar shows one link at 360 pixels and two at 700 pixels. Bare numbers and issue keys do not trigger lookups.
- **Start Orkest agents from `+` New Tab**: Click `+` (or press `Ctrl+Shift+T`) to launch `Orkest · Claude`, `Orkest · Codex`, `Orkest · Antigravity`, or `Orkest · OpenCode` directly in a native Herdr tab.
- **Global shortcuts** (added only if unbound):
  - `Ctrl+Alt+S`: Toggle the Orkest dock on the `orkest` layout, or split the Orkest mod beside the active pane on other layouts (`main`, `terminals`).
  - `Ctrl+Alt+O`: Toggle the Orkest floating desk window (`mod.open:orkest`).

## Native agent & worker integration inside Herdr Desktop

Inside any Herdr Desktop terminal (`HC_TERMINAL_ID` set):

- **Direct execution**: `ork claude`, `ork codex`, `ork agy`, `ork opencode`, and `ork label` exec the agent directly in the pane with no nested private tmux wrapper. Codex receives `--no-daemon`. The Orkest status provider suppresses its duplicate row for recognized Desktop sessions when the active layout uses an installed `orkest-pane` or `amp-pane` bottom bar, including personal layout copies. Layouts without that mod retain their fallback. Already-running providers load the change on restart.
- **Desktop status lines** — Codex checks for the native bar before its first session lookup. For `ork claude`, a process-only setting silences the status command, including third-party status integrations, unless you pass your own `--settings`. Direct Claude launches outside Orkest keep their settings. Standalone `ork kiro` skips the private tmux footer with the native bar active. The legacy HERDR TUI is unchanged.
- **Live terminal labels**: Orkest hooks sync compact labels (`orkest.agent`, `orkest.harness`, `orkest.model`, `orkest.role`, `orkest.stage`, `orkest.task`, `orkest.room`, `orkest.session`) onto the terminal via `hc label`.
- **Nested child workers (`--parent`)**: When `run_agent.py` runs a delegated worker from inside a Herdr Core terminal, it spawns a companion child terminal (`--parent <caller_hc>`) reporting live OSC 7501 status (`app=claude|codex|antigravity|opencode|kiro`) and streaming progress so workers nest directly under their parent in Herdr's left **Agents** sidebar with working **Peek** and **Keep**. (Set `ORKEST_HC_MIRROR=0` to disable.)
- **Chief background tabs**: Interactive Chief missions (`ork chief spawn --interactive`) open clean named background tabs (`tab.new` with `focus: false`), while quota handoffs split right beside the exhausted pane (`pane.split`).
- **Draft-aware mailbox wakes**: Idle agents wake via `hc send --if idle`, waiting for unfinished user drafts and never interrupting `blocked` or `working` terminals.

## Using the native Orkest GPUI mod

- **Agents** monitors the current space, a specific space, or all spaces including unplaced peers. Filter by status and search across tasks, names, activity and projects. Needs you starts expanded. Section choices persist locally. Snooze hides an attention item for 15 minutes. Select a room to narrow the list.
- **+ New agent** starts an interactive room coordinator through Chief. In All spaces, choose the destination first. Chief checks that the local space still points at the selected repository root, then opens a background tab there. Remote spaces and folders without a repository root are unsupported.
- **Current** marks the focused agent. The left rail switches sessions. Each pane bar shows its own context. In Agents, select the card or chevron to inspect without switching, or select the linked name to focus the session. An open inspector follows focus within the visible results unless you are composing, previewing or using its menu. Drafts stay in memory for that view and agent. Preview opens HERDR’s live overlay. More actions includes copying the agent name, recent terminal output and Keep or Park.
- **Message** addresses the selected agent. Send submits text with Enter only when the terminal is idle. If the terminal refuses, Orkest uses the linked mailbox when available. Mailbox only skips terminal submission. Chief needs a sender session for mail and can wake the recipient. A delivery failure leaves the draft in place.
- HERDR’s agent rail retains navigation, pins, helper folding and grouping by space.
- **Usage** expands from the bottom of the dock. The toggle stays pinned below the drawer. Usage scrolls independently and takes 60% of the panel body, or half when agent details are open. The agent list stays usable above it. At 640 pixels or wider, API balances and spending sit side by side.
- The closed bar reads the active local agent’s 5h and 7d remaining quota via `ork quota --json --pane-cache`. This reads local Monitor data without provider refreshes. Ambiguous profiles show Unavailable. The drawer and agent bar omit absent windows. The bar pairs time until reset with each remaining percentage, using the window name only when the reset time is unknown. Older readings retain their percentages with a Stale label. A window past its reset loses its percentage until refreshed. The tooltip identifies the model, account and resets.
- Remote panes show **7d remaining first**, followed by 5h when available. The source machine needs the updated Orkest hooks, native helper and a matching Monitor snapshot. On normal terminal label sync, connected HERDR clients receive the session, harness, model, percentages, freshness and reset times in `orkest.quota`. Account paths, balances and credentials stay off the label. Idle sessions can go stale until the next sync. Readings expire after one hour or at the window reset. **Remote · unavailable** includes a tooltip and accessible description for missing labels, conflicting identities, expired readings and unsupported versions. A missing label alone cannot distinguish an old hook from an empty cache. The expanded drawer still covers local accounts.
- The dock reads the current `[session, harness, model, reading]` tuple and also accepts a version 1 object with those four fields plus `version`. Existing hooks continue to send the tuple. Both formats carry only `at`, `stale`, optional `5h` and `7d` percentages and optional `5hReset` and `7dReset` times in milliseconds. A remote percentage is valid only for the matching session, harness and model. Antigravity readings become stale after eleven minutes, other subscription readings after five. A pane with only an unambiguous local fallback hides stale readings.
- **Usage** shows quotas and reset periods, credit balances, API balances and spending together. The drawer can display the local Monitor quota snapshot before the full refresh finishes. A cache read never advances the last successful refresh. Automatic retries wait 45 seconds after a failure. Each account has its own reading age. A failed refresh keeps the previous snapshot marked stale. **Low** means 15% or less remains, **Out** means zero, and **No data** means no reading for that window. Quota polling runs while viewing Usage. Choose **Refresh** there to force a check.
- Idle cards show status duration, with agent lifetime shown separately in details and tooltips.
- **Review detached sessions** below the agent list opens a compact read-only list of detached local tmux sessions on demand using `ork cleanup sessions --json`. It runs only when you open or reload the list, never in the background, and it does not attach, signal, stop or change sessions. Activity uses the latest tmux session or window timestamp. One hour and 24 hours are review thresholds only. Background output can update a window. Direct desktop sessions without private tmux sockets are outside this scan. RSS can count shared memory more than once.
- Polling backs off from 5 to 30 seconds while the monitor is unchanged and idle and pauses refreshes while the HERDR window is hidden. Active states and the open Usage drawer stay responsive; manual refresh and navigation reset the cadence. Compatible views share overlapping status and quota reads. Explicit provider refreshes stay separate from passive cache reads. Wallet balance files are read only while Usage is open.
- Expand Kiro for plan details. OpenAI and Gemini show **Manual** or **Estimated**. Choose the provider name with ↗ to open billing. **Set balance** or **Edit** accepts CAD or USD. For Gemini, enter the combined prepaid balance and eligible credits in the same currency. Blank clears the reading.

### Keyboard shortcuts inside the Orkest mod

- Use Tab to focus controls. Escape from a balance editor cancels the edit and focuses the drawer toggle. Escape from the open toggle collapses the drawer. Text fields keep their own keyboard input.
- `1` opens Agents and `4` toggles Usage when the dock or drawer toggle has focus. Legacy shortcuts `2`, `3` and `5` open New agent, all-space Agents and current-space Agents respectively.
- `↑` / `↓` or `j` / `k` select an agent. `Space` toggles inspection for the current or selected agent. `Enter` focuses the session, `p` peeks and `s` toggles the screen preview.
- `r` refreshes the current view. `Esc` dismisses the agent form, preview or overlay.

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

### Optional left sidebar

The dock groups idle agents separately. Larger idle groups fold when other work needs attention. The left rail remains HERDR’s session navigator.

For larger section headings, a highlighted active space and two-line agent rows, apply the patch below to a **new** local clone of HERDR’s `sheet-side` version 0.1.21. Run from the repository root with HERDR Desktop open. Skip this if you already have a customized `orkest-side` clone.

```sh
herdr-app do mod.clone '{"name":"sheet-side","as":"orkest-side"}'
side="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/orkest-side"
git -C "$side" apply --check --unidiff-zero "$PWD/adapters/herdr-app/orkest-side.patch" &&
  git -C "$side" apply --unidiff-zero "$PWD/adapters/herdr-app/orkest-side.patch" &&
  herdr-app check "$side"
```

Only after the check passes, change `content.mod` from `sheet-side` to `orkest-side` for the `spaces` and `agents` blocks of your local `layouts/orkest.json`. Leave the header and footer alone. Revert those two names to return to the shipped rail. The clone has separate display preferences and retains HERDR’s session and pin actions.

### Local balance updates

Use `ork balance set gemini CAD 12.50` for the combined prepaid and eligible credit total, or `ork balance set openai USD 25.00` for OpenAI. Each command records one confirmed amount with an explicit three-letter currency code, up to four decimal places and a UTC timestamp. It returns JSON. No API credentials or network access are needed.

The desktop reads `data/orkest/balance-<provider>.json` under the local HERDR app home on refresh. The newest reading wins, including a later edit or clear in the UI. Use the same `HERDR_APP_HOME` as the desktop if you override it. To try the command without affecting the desktop, set `HERDR_APP_HOME` to a temporary directory.

### Estimated credit

Save a current balance in **Set balance** after a top-up, refund, expiry or account change. Each refresh subtracts matching reported costs since that confirmation from the original amount. The dock sends only the confirmation timestamps to `ork quota --json` via `--openai-since` and `--gemini-since`. Amounts stay on this machine. Older date-only readings require a new confirmation. The editor starts with the saved currency. An explicit code such as `CAD 12.50` overrides the selected currency. Orkest never converts amounts.

Estimates can lag or differ from provider balances. OpenAI costs cover the entire organization. Gemini covers the configured project and service, so other projects sharing a wallet are omitted. Keep a continuous export covering the current month and the time since the reading, including a matching row at or before the reading when crossing months. Rows are counted by usage start time. Missing history, failed queries, no matching Gemini charges or a currency mismatch leave the confirmed reading marked **Manual**. A new reading replaces the previous reference point.

## Doctor check

Run `python3 src/py/run_agent.py doctor` (or `ork doctor`) to inspect `herdr-core`, `herdr-app`, and whether the Orkest GPUI mod and `orkest` workspace layout are installed.

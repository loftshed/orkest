# monitor

Remaining AI subscription quota and credit balances, with routing suggestions for subscription pools.

Monitor keeps Claude Code, Codex, Antigravity, Kiro and OpenRouter readings in a shared cache.

- **CLI / TUI** uses a compact report by default. Run `monitor show --details` for reset history and routing suggestions, or press `d` in `monitor watch`.
- **KDE Plasma** uses a single panel icon with quota on hover. Click for the account list, then select an account to expand its limits or credits. The popup also offers a panel numbers mode.
- **Agent bars** show `7d 42%` for the matched account and model's seven-day window. Kiro and OpenCode show Kiro credits and the OpenRouter wallet in their own units. A tilde marks a failed refresh or a rollover awaiting confirmation. A dash means the reading is unavailable.
- **macOS menu bar app**: one pill per provider: `[CW ☠3h]  [CP 98·75 3d]  [CX 45 5d]  [AG G 76·3 2h │ C 100·27 1d⏳]`. Each pool shows its 5-hour % left (if it has a 5-hour limit), then its weekly % left followed by the time until the weekly rollover (`3d` rounded to the nearest day, or `2h` once under a day). A pool whose week is used up shows ☠ and the time until it is back; a pool near its rollover with capacity left shows its time in orange with ⏳. Antigravity has two pools, Gemini (G) and Claude & GPT-OSS (C). Numbers are coloured by how much is left; the dropdown has details, reset times and a ranking, and each account and the ranking collapse to one line with their ▾/▸ toggle (remembered across launches). **Double-click** the item (or choose **Menu Bar Style** in the dropdown) to cycle between **Full Pills**, **Compact Weekly Numbers** (`CW 44 CP 90 CX 35 AG 53·100`), and **Icon Only** (a small status icon with no persistent numbers — hover over it to see your remaining quota and top recommendation). A single click opens the dropdown a moment later; right-click opens it at once.
- **MCP server**: `get_usage` and `recommend` tools, so agents can check quota before choosing where to run work.

When ChatGPT's weekly allowance is exhausted, its full pill shows the remaining credit balance with a coin, still followed by the time until the included week is back, such as `CX 62,261.91 🪙 2d`; the compact pill shows the balance alone. The dropdown uses the coin too; the terminal view and MCP usage report label credits as `cr`. A zero balance means no credits remain; `∞` means unlimited credits. If the balance is unavailable, the pill keeps the exhausted-week symbol. Percentages resume once a provider refresh confirms the refill and the balance leaves the pill; the expanded dropdown, terminal view and MCP usage report list it whenever it is known. In the ranking, a Codex pool with credits is **on credits** rather than blocked: it can still take work, metered against the balance, and ranks after every pool with free quota.

## How it reads quota

The subscription CLIs handle their own logins.

| Provider                                       | Source                                                                                                   | Cost           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------- |
| Claude Code (any number of profiles)           | `claude -p /usage` with `CLAUDE_CONFIG_DIR` per profile, run without MCP servers, hooks or session files | 0 tokens, ~2 s |
| Codex / ChatGPT                                | `codex app-server` JSON-RPC `account/rateLimits/read`                                                    | 0 tokens, ~1 s |
| Antigravity (Gemini, plus its Claude/GPT pool) | `agy -p /usage --output-format json`                                                                     | 0 tokens, ~4 s |
| Kiro                                           | Kiro CLI V3 ACP account usage using the existing Kiro login                                              | Account read   |
| OpenCode · OpenRouter                          | OpenRouter wallet balance from `GET /api/v1/credits`                                                     | Account read   |

Monitor shows Kiro's remaining monthly plan, bonus, and add-on credits together, with the plan's reset date next to the balance. The detailed view itemizes credits and expiry. Kiro's credits and OpenRouter's wallet balance have no corresponding seven-day percentage. [Kiro billing](https://kiro.dev/docs/billing/overages/)

OpenRouter uses the saved OpenRouter API credential in OpenCode when available, then the `OPENROUTER_API_KEY` environment variable. If that credential cannot read the wallet, set the account's `keyEnv` to the name of an environment variable holding a key with credit access, such as `OPENROUTER_MANAGEMENT_KEY`. Keep the key value out of Monitor's config. Monitor sends it only to OpenRouter and keeps it out of the snapshot. [OpenRouter credit endpoint](https://openrouter.ai/docs/api/api-reference/credits/get-credits)

Providers are queried in parallel. Results are cached in `~/.cache/monitor/snapshot.json` (default max age 180 s) behind a lock, so the menu bar, TUI and MCP server never query twice at once. If a refresh fails, the last good reading is kept and marked stale. A passed reset time is marked as awaiting a provider refresh; the last measured allowance stays visible until the provider confirms a refill.

The default Claude profile must run with `CLAUDE_CONFIG_DIR` **unset**: Claude Code derives its keychain entry from whether the variable is set, so pointing it at `~/.claude` explicitly finds no login. Leave `configDir` out for the default profile.

## Resets and rollover dates

The dropdown, detailed terminal report and MCP usage view show changes observed before a weekly deadline. When the deadline moves, history shows both calendar dates and the change in remaining allowance. For Codex, it also shows the available banked-reset count before and after the change when both readings include it. Run `monitor show --details` to see these dates in local time. The current window row gives the latest scheduled refill. An earlier refill can occur while allowance remains. History retains up to 20 observations for 30 days. Identifying who triggered a reset requires separate evidence.

[Codex resets can replace the weekly schedule](https://help.openai.com/en/articles/20001498-how-resets-work-in-codex). A full unused window may move when use starts. Codex also reports available banked resets, and sometimes their expiry dates. These are separate from the weekly rollover and from paid usage credits. Missing bank details mean unknown, not zero. Monitor only reads them; it never redeems or purchases a reset.

[Claude free resets preserve the usual weekly rollover](https://support.claude.com/en/articles/17007452-what-is-a-limit-reset). The current Claude CLI quota output does not supply a banked-reset inventory. Monitor records observed refills and uses the reported weekly deadline for spending advice. Antigravity continues to use its reported quota windows; no banked-reset balance is inferred.

Optional announcement notes belong to an account's `resetAnnouncements` in `~/.config/monitor/config.json`:

```json
{
  "resetAnnouncements": [
    {
      "title": "Provider reset announcement",
      "at": "2027-01-15T18:00:00Z",
      "url": "https://example.com/original-announcement"
    }
  ]
}
```

Replace the example with a verified original source and an explicit date with timezone. Notes expire at that time, link to the source in the app, and remain labelled as eligibility unverified. They never change quota, rollover dates or pacing. There is no automatic social-feed polling; a post alone cannot establish whether an account or pool is covered.

## Observe reset patterns

For passive history collection on macOS, run:

```sh
node adapters/macos/monitor/install-observer.mjs
```

This installs a separate login agent, `local.monitor.observer`, which checks the existing Monitor cache once a minute. It does not restart the menu bar app, query providers, spend tokens or redeem resets. Keep Monitor running so its cache receives fresh readings. When the computer sleeps or Monitor stops refreshing, the recorder cannot fill that gap.

Daily JSONL files in `~/.local/share/monitor-observations/` keep at most **500 records total**, expiring records after **14 days**. A fresh reading is saved at most once every **12 hours per account**, plus notable changes:

- A daily-or-longer allowance rises by at least 5 percentage points or drops by at least 25 points between readings.
- Its reported reset time moves by more than 30 minutes, appears or disappears.
- The plan, quota windows or available banked-reset count changes.
- Refresh status changes from success to failure or back. Repeated failures are not logged again.

Routine usage changes and ordinary short-window rollovers do not add records. Each event includes the immediately preceding reading for comparison. The latest reading is overwritten in a small state file rather than appended to history. Checkpoints require a fresh provider reading; stale cache data is not logged again. No reset cause or permanent weekly schedule is inferred. No prompts, credentials, provider error text or conversation contents are copied.

`status.json` shows the last recorder check and the age of each account's reading. Files are private to the current user. `observationId` supports deduplication if a crash repeats a row. The installed script lives outside the checkout, so switching branches does not change the recorder.

On other platforms, schedule `node src/bin/observe.mjs` once a minute with one scheduler. It also supports `--cache-dir` and `--output-dir` for isolated analysis or testing. To stop the macOS recorder while retaining its data:

```sh
launchctl bootout "gui/$(id -u)/local.monitor.observer"
rm ~/Library/LaunchAgents/local.monitor.observer.plist
```

## Ranking

Percentages are relative to each account's own allowance; 1% of one plan is not 1% of another. The ranking asks a question that is comparable across accounts: **how much of this allowance is lost at reset unless spent?**

- `pts` (surplus) = weekly % remaining minus the % that would remain if the window were used evenly until it resets. +44 means 44 points of this week's allowance are unused beyond an even pace.
- Pools are ranked in tiers:
  1. **Expiring**: in the last 20% of a day-or-longer window (about 34 h of a week) with at least 5% left. That remainder is lost at the rollover, so these go first, most urgent first (highest %/h needed to use it all), with advice like "use it or lose it: 27% of the weekly limit resets Sat 8:25 PM (in 28h); ~1%/h uses it all". The menu bar marks them ⏳.
  2. **Pools with room**, by `min(surplus, % usable right now)`, so a full week behind an exhausted 5-hour window does not rank first.
  3. **On credits** (`status: "credits"`): the included allowance is used up but the account has a credit balance (Codex), so every request is metered against credits that persist. Any task size fits; free quota goes first because it is lost at reset.
  4. **Nearly empty**: under 10% usable right now ("small tasks only"), whatever their surplus. A cheap pool that stalls mid-task costs more than it saves.
  5. **Blocked** (a window exhausted, no credits), soonest back first; then accounts with no data.
- Pacing uses the provider's current reported reset time. Some times are estimates or rounded text; a full unused window may not have started yet. Old schedules and announcement notes never shorten the spending deadline.

Pools are the independently limited groups inside an account: Antigravity's Gemini pool and its Claude/GPT pool, or Claude's all-models limit and a per-model weekly cap such as Fable. A per-model cap is hidden from the ranking unless it binds harder than its parent.

## Install

Part of [Orkest](../../README.md). Standalone monitoring requires Node 22+ and the CLIs of the providers you use. Publishing quota with `replicationScope` also requires the Orkest SQLite runtime (Node 26.13+ with SQLite). Nothing is installed from npm.

From the repository root, `./install.sh` installs Orkest, the monitor CLI, and its MCP server. Use `--no-app` for the CLI without the macOS menu bar app or `--no-monitor` to skip monitor.

```sh
gh repo clone loftshed/orkest ~/Documents/personal/orkest
cd ~/Documents/personal/orkest
./install.sh
```

The root installer runs `monitor mcp-install` for you. The monitor skill tells agents when to check quota and how to act on it. `~/.agents/skills/monitor` is the hub (Gemini CLI reads it directly), and each Claude Code profile, Codex, agy and OpenCode get a link to it. There is no Claude Code or Codex plugin; a leftover `monitor@orkest` plugin is reported by `ork update`. For a standalone monitor install, run `plugins/monitor/install.sh` and then `monitor mcp-install`.

`mcp-install` registers the server in Codex (CLI and desktop app share a config), agy, Gemini CLI and OpenCode (an orchestrate engine), plus every Claude Code profile in the monitor config (one with the retired `monitor@orkest` plugin still enabled is left alone so tools do not appear twice, with a note to uninstall it and rerun). Harnesses with an `mcp add` command are driven through it; OpenCode gets a config-file edit that backs the file up to `<file>.bak-monitor` and re-parses the result. It is safe to re-run. For a standalone monitor install, `plugins/monitor/install.sh --mcp` does the same.

Gemini CLI disables every MCP server in folders it does not trust.

No config is needed: without `~/.config/monitor/config.json`, monitor monitors what it detects (`~/.claude`, every `~/.claude-<name>` profile directory, `codex`, `agy`). `monitor init` writes that detection to the config file so you can edit labels, short names and routes; `--dry-run` shows it first.

`./uninstall.sh` removes the launcher, app, login agent, MCP registrations and cache (`--purge` also removes the config).

`install.sh` installs a self-contained copy to `~/.local/share/monitor` (`package.json`, `src/bin/monitor.mjs`, `src/bin/observe.mjs`, `src/lib/monitor`, the shared SQLite modules and room definitions for publishing quota, and the skill, laid out like the checkout) and points the launcher there, so the menu bar app and MCP servers never read the checkout. The copy is staged and checked before it replaces the old one; the previous copy moves to `~/.local/share/monitor-backups`, and files or links of your own inside the runtime are kept. macOS privacy protection makes background access to `~/Documents` wait on a permission prompt, which returns with every rebuild of the ad-hoc-signed app. Re-run `./install.sh` after pulling changes, moving the checkout, or changing Node versions.

## macOS permission prompts

The menu bar app runs the provider CLIs, and macOS charges whatever they touch to "Monitor". `agy -p /usage` starts every MCP server in agy's config, so a server that lives under `~/Documents` (or needs another protected resource) makes macOS ask "Monitor" for that access. Allow or Don't Allow both work: denying only stops that MCP server inside agy's usage check. The app is ad-hoc signed, so macOS identifies it by its exact code; `install.sh` rebuilds it only when its source changes, which keeps your answer. If you change `macos/main.swift`, expect to answer once more.

## Commands

### Linux desktop widget

On KDE Plasma 6, install the panel/desktop widget after installing the CLI:

```sh
sh adapters/linux/install.sh
```

Open **Add Widgets**, search for **Monitor**, and place it on your panel or desktop.
It works under Wayland and X11, refreshes every two minutes using the shared cache,
can switch between panel numbers and an icon-only button (with hover quota details),
and opens a compact account list with expandable quota, reset times, credit balances and a refresh button.
Previous widget installations are moved to backups. The existing menu bar app is macOS-only.

Claude's session cost summary is not proof of API billing. If `/usage` returns costs
instead of quota windows, the widget reports usage as unavailable rather than guessing.

```text
monitor [show]             compact quota overview (add --details for the full report)
monitor watch              live view (d = details, r = refresh, q = quit)
monitor json               machine-readable snapshot, schema "monitor.snapshot.v1"
monitor line               one line for tmux or a status line: "Claude 5h 18% (↻3:10pm) · wk 42% (↻Thu 9:00am) · data 0m"
                           [--width N] switches to the terse "CL 18·42 2d · data 0m" when the labeled line is wider
monitor recommend          ranked pools [--family claude|gpt|gemini] [--json]
monitor mcp                MCP server on stdio
monitor init               detect accounts and write the config
monitor mcp-install        register the MCP server in Claude, Codex, agy, Gemini CLI, OpenCode (mcp-uninstall removes)
```

`-r/--refresh` bypasses the cache; `--max-age <s>` sets how old cached data may be.

## Config

`~/.config/monitor/config.json` (override with `MONITOR_CONFIG`). See [config.example.json](config.example.json).

| Field                          | Meaning                                                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts[].provider`          | `claude`, `codex`, `antigravity`, `kiro` or `openrouter`                                                                                                            |
| `accounts[].keyEnv`            | OpenRouter only. Name of the environment variable holding the key for this wallet.                                                                                  |
| `accounts[].configDir`         | Claude only: the profile's `CLAUDE_CONFIG_DIR`. Omit for the default profile.                                                                                       |
| `accounts[].short`             | Menu bar and `line` abbreviation                                                                                                                                    |
| `accounts[].billing`           | `work` or `personal`. orchestrate treats `personal` accounts as `personal_subscription` and only routes to them when the user authorizes personal quota             |
| `accounts[].route` / `routes`  | How to use this account (shown in rankings and to agents); `routes` is per pool id                                                                                  |
| `accounts[].command`           | Explicit path to the provider CLI                                                                                                                                   |
| `env`                          | Extra environment for provider CLIs, e.g. `NODE_EXTRA_CA_CERTS` behind a TLS-inspecting proxy                                                                       |
| `maxAgeSeconds`                | Default cache age before re-querying                                                                                                                                |
| `accounts[].minRefreshSeconds` | Never re-query this account more often than this, except on an explicit refresh. Default 600 for Antigravity: `agy /usage` starts every MCP server in agy's config. |

Menu bar refresh interval: `defaults write local.monitor.bar refreshSeconds 300` (minimum 60).

## MCP tools

- `get_usage {refresh?}`: every window per account plus the ranking, as text followed by the JSON snapshot.
- `recommend {family?: any|claude|gpt|gemini, refresh?}`: ranked pools with route hints.

The server's instructions remind agents that switching accounts can switch billing context (work vs personal) and that they must follow the user's rules about which accounts they may use. The ranking is advice, not authorization.

## Troubleshooting

- **Antigravity sessions are signed out a minute or two after a quota refresh (Linux):** `agy` keeps its sign-in in a file or in the desktop keyring depending on whether it sees an SSH session, with a separate refresh token in each. A probe started by the desktop (the KDE widget) used to read a keyring copy that nothing else refreshed, and refreshing it revoked the current sign-in. The probe now presents itself as an SSH session when `~/.gemini/antigravity-cli/antigravity-oauth-token` exists, so it shares the sign-in your terminal sessions use. If you sign in to `agy` only from a graphical session and have no such file, nothing changes. To force the old behaviour, set `"env": {"SSH_CONNECTION": null}` on the Antigravity account in the config; a value for any of `SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY` is left as you set it.

## Development

```sh
# from the repository root
./node_modules/.bin/vitest run tests/src/lib/monitor
macos/build.sh /tmp/Monitor.app && "/tmp/Monitor.app/Contents/MacOS/MonitorBar" --dump-menu   # add --collapse all to see collapsed sections
```

Parsers are tested against captured real output in `tests/src/lib/monitor/fixtures` at the repository root. Claude's `/usage` is human text, so its parser is the most likely thing to break on a Claude Code update; the fixtures make that visible.

### Probe timeouts and recovery

Monitor records up to 128 completed probes per account in its local snapshot, including each success, timeout or provider error, its completion time, elapsed time and deadline. Skipped probes add no entry. It separately retains the last 128 successful durations to estimate latency. After five successes it uses the larger of twice p95 and 1.25 times p99 plus 250 ms, retaining headroom for the five most recent successes as the latency distribution shifts, with a 1.5-second minimum. The account's `timeoutMs` is always the ceiling. The default ceilings are 90 seconds for Claude, 30 seconds for Codex and 60 seconds for Antigravity. A retry following a timeout receives a larger budget, up to that ceiling.

Two consecutive failures (timeouts or provider errors) pause probes for that account for 15 seconds. Further failures double the pause up to five minutes. A refresh after the pause probes the account again, even if its cached quota would otherwise be fresh, subject to the provider’s minimum refresh interval. A manual refresh honors the breaker pause and can bypass the provider’s normal minimum interval. The public JSON account’s `probe` field reports the most recent outcome and budget, p95/p99, and the breaker retry timestamp. Other accounts continue refreshing, and the last good quota stays available for the same account home. Authentication and provider errors retain their normal retry cadence. Probe timing and retry state survive CLI and MCP process restarts through the shared snapshot.

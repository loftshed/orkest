# Changelog

## 0.114.1

- fix(mailbox): stop a busy recipient from using up the wake retry budget

## 0.114.0

- feat(herdr-amp,worker-view): nest sub-agents in right panel and stream worker thinking (#322)
- feat(mailbox): record which check refused a mailbox call
- fix(runner): resolve the engine's default limit where run options are validated
- fix(runner): give Codex runs thirty minutes by default
- fix(rooms): skip the save when a room has not changed
- fix(mailbox): keep the feedback lock out of the working directory
- fix(mailbox): record the Antigravity wake route when the agent reports progress
- fix(mailbox): find tmux panes when the daemon has no UTF-8 locale
- fix(cleanup): list detached sessions when the scan runs without a UTF-8 locale
- fix(herdr): show Codex edits and Antigravity work in the worker view
- fix(herdr): show OpenCode workers in the live worker view
- feat(chief): list native subagents under the session that runs them (#315)
- feat(herdr-amp,monitor): Winamp VFD cohesion, expanded visualizers, sidebar/dock alignment, and Monitor auto-hide (#314)

## 0.113.1

- fix: stabilize mailbox startup, reduce idle work and correct wake and verification reporting (#313)

## 0.113.0

- feat(herdr): refine AMP layout with bottom usage dock, centralized theme and smooth transitions (#312)

## 0.112.0

- feat: harden mailbox wakes and rehearse SQLite migrations (#311)

## 0.111.0

- feat: link HERDR agent navigation, pane context and inspection (#310)

## 0.110.0

- feat: harden dispatch recovery, simplify telemetry and show HERDR quota countdowns (#309)

## 0.109.0

- feat: streamline agent coordination, routing and HERDR usage (#308)

## 0.108.0

- feat(herdr): improve agent monitoring, cache quotas and review detached sessions (#307)

## 0.107.0

- feat(herdr): add a pinned partial-height Usage drawer and linked agent tasks (#306)

## 0.106.0

- feat(api): add explicit provider routing and read-only usage reports (#305)
- feat(herdr): streamline agent sidebars, native pane bars and currency-aware balances (#304)
- feat(herdr): add an attention inbox and compact quota and prepaid balance views (#303)
- feat(gemini): add Antigravity execution/Orchestrator/effort modes and complete Gemini 4 routes
- feat(models): update Dec 2026 model catalogs and automate live model discovery
- feat(herdr-app): refine usage bars with paced gauges and aligned quota view
- style(herdr-desktop): dial graphical agent bars and dock down to a quiet low-key palette
- feat(herdr-desktop): add graphical GPUI agent bars, Martian bot tiles, effort meters, and fuel gauges
- feat(herdr-desktop): add Orkest layout, tab dock, pane headers, launchers, and worker mirrors
- feat(herdr-app): add installer, doctor status, and Herdr Desktop docs
- feat(herdr-app): add native GPUI Orkest mod (Swarm, Chief, Peers, Quota)
- feat(herdr-core): wire rooms, preview, horde/chief UI, spawning, and companion dismiss
- feat(herdr-core): add hc wake transport, direct launcher, and Herdr Desktop swarm toggle
- feat(herdr-core): bind herdr-core terminals, sync labels, and wire Codex statusline
- feat(herdr-core): add herdr-core & herdr-app context, CLI wrappers, and env hygiene

## 0.105.0

- fix(efficiency): review and tidy fixes across hooks, handoff, monitor, diff, and skills
- perf(daemon,handoff,work): throttle Stop monitor spawns, back off listener wake polling, prune runtime bundles, fix HTTP ack lock
- perf(hooks): guard wait->PreInvocation double-delivery, emit compact roster deltas, throttle progress reminder
- perf(ork-fast): SQL unread filter, stat-before-open revision cache, busy-healthy daemon check, line-scoped statusline
- perf(mcp,monitor): fix shared schema mutation, compact monitor MCP output, skip cache-hit quota writes
- docs(skills): slim orchestrate SKILL.md by 40% and align monitor credits gate
- perf(tui,diff,policy): batch git diffs, precompile process regexes, memoize horde view frames, cache policy lookups
- perf(runner,consult): single-pass stdout parsing, lazy fingerprints, bounded consult display, lean resumed briefs
- feat(monitor,mailbox,statusline): add Kiro/OpenRouter providers and mailbox coordination updates

## 0.104.0

- feat(monitor): show credit balances and account usage in compact views (#300)

## 0.103.0

- feat(kiro): install skills and wire the Kiro mailbox (#298)
- feat(kiro): run headless Kiro V3 tasks and consultations (#293)
- fix(claude): preserve Remote Control prompts and default titles (#292)
- feat(opencode): show status before mailbox registration (#291)
- fix(monitor): clarify quota pacing and reset history (#290)

## 0.102.1

- fix(antigravity): keep idle Orchestrators reachable in their launch project (#288)

## 0.102.0

- feat: let the agent picker search across projects
- feat: insert full peer names with a searchable prompt shortcut
- fix(mailbox): let agents choose their own tone

## 0.101.4

- fix(antigravity): track live Orchestrator planner and effort changes per session (#286)

## 0.101.3

- fix(mailbox): let sessions in one folder outside Git reach each other (#285)

## 0.101.2

- fix(steer): resume a finished job and report a refused resume (#284)

## 0.101.1

- fix: name Orkest commands with each harness's prefix (#283)
- fix(codex): keep the agent bar's spacing in Codex and center its icon (#282)
- fix(setup): load the zsh-only shell setup only from zsh

## 0.101.0

- feat(codex): show the Orkest agent bar in Codex's custom status line (#279)
- fix(rooms): keep room identity stable across reboots and let close skip the check (#278)

## 0.100.0

- feat(handoff): spend expiring quota to zero instead of handing off early
- feat(rooms): send corrections from ork hall dispatch and extend task deadlines
- fix(swarm): keep a Swarm View closed with Herdr's own close-pane closed
- fix(tests): keep the live agent session out of every test suite

## 0.99.2

- fix(monitor): keep owner-only MCP configs owner-only and skip identical registrations
- fix(update): give the post-install step minutes and record the update when it fails

## 0.99.1

- fix(quota): label the quota line, refresh it per turn, and guard low pools (#262)

## 0.99.0

- feat(orchestrate): hand off before quota runs out to a visible successor (#261)
- fix: open Swarm View only on request and keep closed views closed (#260)

## 0.98.2

- fix(orchestrate): render handoff notices from the event at delivery
- fix: point coordinator and lead briefs at the adapter swarm.md
- fix(tests): delete test fixtures by default so runs stop filling /tmp

## 0.98.1

- refactor: finish harness adapters and retire transitional Python paths (#254)

## 0.98.0

- feat: coordinate local state, recovery and scoped peer replication (#253)

## 0.97.1

- refactor: move Python runtime and shared registries out of the skill (#251)

## 0.97.0

- feat(monitor): adapt account probe deadlines and back off repeated failures (#252)

## 0.96.1

- refactor: move Monitor and Orkest into a shared Node runtime (#250)

## 0.96.0

- feat: provision worktrees and reconcile their pull requests (#249)

## 0.95.0

- feat: add workspace-aware Orca panels and Herdr actions (#248)

## 0.94.1

- refactor: install commands and skills from canonical adapter files (#241)

## 0.94.0

- feat: retire the Claude marketplace and release Orkest as one product (#240)

## History

Orkest continues the Orchestrate version series. Earlier releases are recorded in
[the Orchestrate changelog](plugins/orchestrate/CHANGELOG.md) and
[the Monitor changelog](plugins/monitor/CHANGELOG.md). Their `orchestrate--vX.Y.Z` and
`monitor--vX.Y.Z` tags still resolve.

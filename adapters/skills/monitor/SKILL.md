---
name: monitor
description: Check how much subscription quota is left on the user's AI accounts (Claude Code profiles, Codex/ChatGPT, Antigravity/Gemini) and where it is best spent. Use before delegating work to another agent, model or CLI (claude, codex, agy, opencode, orchestrate), when choosing between accounts, before a large or long-running task, when a "usage limit" or rate-limit error appears, or when the user asks how much usage is left.
---

# monitor

Quota is use-it-or-lose-it: capacity left in a window when it resets is gone. This skill finds the
account and model pool with the most unused capacity so work lands there, within the user's rules.

## Get the data

Prefer the MCP tools (server `monitor`):

- `recommend {family?: "claude" | "gpt" | "gemini"}`: ranked pools, best first, with route hints.
  Pass `cwd` for repository policy filtering. Use `get_usage` for the underlying numbers.
- `get_usage`: every window per account (5-hour, weekly, per-model) with % left and reset time.

Without MCP, run `monitor recommend --json` or `monitor json` (schema `monitor.snapshot.v1`).
Results are cached for about 3 minutes. Pass `refresh: true` only after heavy use, not on every step.

## Read it

- `status: "blocked"`: a window in that pool is exhausted; `blockedUntil` says when it refills.
- `status: "credits"`: the included allowance is used up but the account has a credit balance (Codex),
  so the pool still takes work of any size, metered against `credits.text`. Credits persist, so free quota
  ranks first; `blockedUntil` is when the included quota is back.
- `availableNowPct`: the tightest window right now, usually the 5-hour window. Below ~20%, a long task
  may stall mid-way.
- `expiring` (with `expiresAt`, `burnPctPerHour`): the pool is near its weekly rollover with capacity left.
  That remainder is lost at the rollover. Pools are ranked with expiring ones first.
- `surplusPts` compares the weekly percentage left with even use through the reported deadline.
  A negative value means usage is ahead of that pace. Run ready work against available quota.
  Reserve capacity when the user has specific later work to protect. Providers can refill early.
- Percentages are relative to each account's own plan. Compare accounts by surplus, never by raw %.

## Act on it

1. **The ranking is advice, not authorization.** Only route to accounts the user allows for this
   work. Switching between work and personal accounts switches billing context. Follow the user's
   standing rules (for example, personal Claude only when the user asked for personal quota).
   Otherwise ask.
2. Among allowed pools whose models fit the task, prefer an `expiring` pool first and give it the
   larger tasks, aiming for about `burnPctPerHour`; otherwise prefer the highest positive
   `surplusPts`. Quota never overrides capability: do not send work to a weaker model just because
   it has quota to spare.
3. If the natural route is blocked, say so with its refill time, then offer the next allowed route
   or waiting, whichever the task tolerates. A `credits` pool spends the account's balance. A model
   request or lack of free capacity alone does not authorize spending. Mention the balance and ask
   unless the user has already allowed that spend. Only then pass `--allow-credits` where policy
   permits.
4. For long or parallel work, check `availableNowPct` as well as the weekly surplus.
5. Report the choice in one line, for example: "Using Codex (+12 pts, 64% usable now); personal
   Claude is under-used but not authorized for this task."

## With orchestrate

orchestrate reads this data itself: `run_agent.py quota` shows quota per route (`codex`, `agy`
Gemini, `agy` Claude/GPT-OSS), the runner refuses to launch into an exhausted pool (exit 15), and
`coordinator.py recommend` with `"access": "live"` ranks candidates by it. A pool on credits is
refused too (exit 18) unless the user allows spending the balance and the launch passes
`--allow-credits`; an allowed run prints `AGENT_LIFECYCLE=quota_credits` with the balance, and a
Codex run without permission stops if its account starts spending credits mid-run (exit 19). The
ranking breaks ties between validated routes; it does not replace orchestrate's route table or live
model catalog check.

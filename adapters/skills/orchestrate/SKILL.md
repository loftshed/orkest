---
name: orchestrate
description: "Invoke autonomously at will—or when requested by the user—to run cross-vendor consultations (`consult`), independent cold diff reviews, root-cause investigations, or bounded cross-harness implementation tasks across local Codex, Antigravity, Claude Code, OpenCode, and Kiro CLIs. Validate model and effort, check live quota and repo policy, preserve context, record usage and evidence, recover bounded corrections, and audit results. Proactively call `consult` when a second opinion, architectural sanity check, or adversarial code review from another model family adds confidence, and delegate bounded tasks across harnesses when parallel execution or spare quota speeds up delivery. Also use to inspect Orkest swarm/workboard status or promote the current chat to coordinator ('you are the coordinator now'). Keep same-harness, same-account subagents and messaging on the host's native tools."
metadata:
  version: 0.110.0
  requirements: Python 3.11+, POSIX file locking, git, and at least one installed/authenticated executor CLI (`codex`, `agy`, `claude`, or `opencode`).
---

# Orchestrate

Act as the conductor: turn the task into a precise brief, dispatch the local executor, and keep
responsibility for correctness and the final report. Invoke `orchestrate` when the user names another
model or harness, or at your own discretion—an independent cross-vendor `consult` for a tricky
diagnosis or diff review, or bounded parallel work within repository policy and the active billing
context. Execution runs get full tool permissions; that removes friction, not scope. A consultant
(`consult`) runs in its engine's no-write mode instead.

`<skill-directory>` is this file's physical directory. On an unfamiliar machine, start with
`python3 <orkest-checkout>/src/py/run_agent.py doctor`. For cross-harness mail, run
`doctor --check-messaging` on an unfamiliar install. If missing or stale, run
`doctor --repair-messaging` and repeat the check. Add `--trust-codex-hooks` only after the user
approves the four mailbox hooks. Otherwise direct them to Codex `/hooks`. Never trust unrelated
hooks. Add `--trust-orkest-commands` only when the user asks to stop harness prompts for Orkest
commands (`credits.allow=false` and `--allow-credits` stay enforced). Install and trust:
[references/mailbox.md](references/mailbox.md#setup-and-repair).

## Native first; OpenRouter only for open-weight models

Always prefer the host harness's built-in way of messaging or spawning other agents within itself over
`orchestrate` or `peer-mailbox`. Native tools reach only sessions of the same account (one config home, such as `~/.claude`); use
`peer-mailbox` for the same harness under another account, which `peers` shows as `account`.

Native tools by harness: Claude Code `SendMessage` / `ListAgents`, and the native `Agent` tool for
subagents, addressed by `nativeAddress`; Antigravity/Gemini `send_message` / `invoke_subagent` /
`manage_subagents` within your subagent tree; Codex `collaboration.spawn_agent` / `send_message` /
`list_agents` for subagents, and `codex_tui` `list_threads` / `read_thread` /
`send_message_to_thread` / `wait_threads` by native thread ID, never mailbox aliases; OpenCode its
native sub-agents. Use `peer-mailbox` across separate top-level Antigravity windows, or when a Codex
thread is unreachable on the host.

Choose the tool per recipient: report progress, questions and completion to an outside coordinator
through `peer-mailbox`, and delegate authorized work inside the current harness through native tools,
even when the coordinator uses another harness. Native tools do not expand delegation authority, and a
runner worker told to request help through its conductor must still do so. Different models, sessions,
branches or worktrees do not create a harness boundary. If one native tool cannot reach a teammate, try
the host's other native session/thread tools before the mailbox, and read a finished peer thread's
output directly when it cannot reply. Inside Orca, delegate through `ork`. Keep any runner-assigned
conductor/worker mailbox to that run's reporting contract.

Every hosted frontier model goes through its own vendor's harness, never through OpenCode/OpenRouter:

| Model family                                                    | Engine                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------ |
| GPT (Astra, Sol, Terra, Luna, GPT-5.x/6)                        | `--engine codex`                                                         |
| Gemini                                                          | `--engine agy`                                                           |
| Claude (Opus, Sonnet, Haiku, Fable, Mythos `claude-mythos-5-1`) | `--engine claude` (Claude Code; `--claude-config-dir` picks the profile) |
| GLM, DeepSeek, Qwen, Kimi, MiniMax and other open-weight models | `--engine opencode` (OpenRouter)                                         |

The runner enforces this: `--engine opencode` with a Claude, GPT or Gemini model exits 17 and names the
native engine. Never work around it with a different provider prefix. Antigravity's own Claude and
GPT-OSS pool (`agy` models) is a native Antigravity route and stays allowed.

## Pick the interaction, then the machinery

Say what you need; the smallest mechanism wins, and a question never becomes a job because of which
harness answers it: `consult` for one question, `--follow-up` for a related detail, `--intent
investigate|review --read <repo>` for a diagnosis or review, an empty-scope run for work that needs
commands or scratch files, and the run below for implementation. The coordinator's `--kind
investigation` and `consultation` remain for work that counts against a task's invocation allowance, and
for a blocked worker asking its conductor.

## Choose ownership before a model

Check the [workboard](references/workboard.md) at task entry and handoff boundaries. For shared
work, claim a ready interactive item within the user's scope, checkpoint it, then submit evidence
for acceptance. Coordinator entries give the backend route—read their existing state, never copy it
into an interactive item, and never maintain the same status in two ledgers. Offer open help by
posting an item (`mailbox work create`) or launching a fresh worker, not by cold-waking an unrelated
interactive session. Do not poll for work; claims neither lock files nor grant user authorization,
and plain `focus` sets only a caption.

Keep the terminal footer current: `ork progress --session SESSION_ID --goal 'overall goal' --task
'current task' --stage working`, updated at meaningful changes and before the final response. Stages
are `planning`, `working`, `testing`, `review`, `blocked` and `complete`; later calls may omit unchanged
fields. It is display context, not a second ownership or acceptance ledger. Never invent a task for an
acknowledgment or mark work complete because the harness went idle. For status questions use the
board's [read-only view](references/dot-status.md) and report recorded evidence and staleness; presence
is not verified progress.

In a **solo session**, keep ownership when decisions, failed approaches or coupled changes depend on
this conversation. Delegate when a portable brief is enough, you can assess the result and the gain
outweighs briefing and review costs. Finish small, understood gaps yourself after the worker stops.
For one missing fact, consult narrowly. For open exploration, choose between consultation and an
empty-scope run based on the tools needed.

A **swarm coordinator or subswarm lead** (`ORKEST_SWARM_ROOM` set, or promoted with
`ork hall promote`) owns intent, constraints, assignments, conflict resolution and acceptance—not
sustained exploration or implementation. It reads to decide, delegates to produce, routes follow-ups
to the worker session holding the file context (native continuation or one audited
`--kind correction`), never edits a checkout while a worker holds its writer lease, and ends its
turn while workers run; its "Finish it here" case needs no worker session, no lease, and a diff it
can state before opening the file. See [references/swarm.md](references/swarm.md).

Delegate substantial, self-contained work so you can advance other authorized parts while it runs.
Prepare integration, check evidence or finish independent work instead of waiting (in a
conversational swarm, yield your turn after dispatch); wait only when the next useful action depends
on the worker, and keep its leased worktree frozen. Leave CI watches in the background rather than
idling on them, batch related moves, run scoped checks during iteration and reserve full test or
visual suites for one combined `ork gate --heavy -- <command>` checkpoint.

Before implementation delegation, state the objective, scope (exact paths, a scout's localized paths,
or `scope_owner: "worker"` when repository-wide write scope is authorized), acceptance criteria,
versions and conventions, decisions to preserve, and failed attempts with evidence pointers (the
task-spec `context_packet` holds the last four). For consultation, state the decision needed and what
evidence would change it. Never send secrets, credentials or unrelated private files; the brief goes to
the model provider. For consultation, correction, evidence checks or recovery across turns read
[references/coordinator.md](references/coordinator.md), and for a team of members (`ork hall` /
`ork rooms`, swarm presets) [references/rooms.md](references/rooms.md).

When the user appoints a team lead, follow
[coordinator.md#team-lead-and-succession](references/coordinator.md#team-lead-and-succession): pass
your `--lead-session`/`--lead-generation`, hand over before you stop or run out of quota, and as a
successor review `authority.py show` before you accept and before you edit. Set up a team with
`authority.py propose` and put its result to the user with the multiple-choice question tool
(`AskUserQuestion`; plain chat without it): "Appoint as proposed (Recommended)", "Appoint without a
standing takeover", "Pick another deputy", "Don't appoint". Never choose an account or its billing
context yourself. If a missing context blocks the proposal, ask whether that account is personal,
work or should stay unset. Record the user’s choice with `authority.py set-billing` and propose
again.

## Adopt the current conversation as coordinator

When the user says "you are the coordinator now" or asks to orchestrate from this chat, run `ork hall
promote --session ACTUAL_NATIVE_SESSION_ID` (with `--objective 'their goal'` when supplied) and keep the
conversation rather than launching a replacement harness; use the returned room ID for assignments.
Promotion binds room leadership, while the workforce role alias `coordinator` only selects a planner
specialism. Pass `--room ID` only for an explicitly chosen room: another coordinator's room needs its
leadership handoff, so never replace a binding or pick a room by recency. Team authority appointment and
succession stay the separate workflow.

## Ask one question: `consult`

When the owner lacks one fact, diagnosis or second opinion, ask instead of delegating:

```bash
python3 <orkest-checkout>/src/py/run_agent.py consult \
  --question 'Is unlinking a flock file after close safe here?' \
  --context @notes.md --attach src/lock.py --model gpt:sol
```

For Antigravity reviews, keep the 20-minute default and use `--detach` for longer work.
Supply focused evidence with `--diff HEAD` and repeat `--diff-path PATH` for large changes.
Keep Git operations outside plan mode. Check `read_summary` for denied reads. A timeout
leaves the review outstanding. Resume only when the result suggests `--follow-up`.

One call returns one answer: `AGENT_CONSULT_STATUS`, `AGENT_MODEL` (plus `AGENT_MODEL_OBSERVED` when
the provider reports it), the reply's sections and a `result.json`. A plain question is answered
from the question, context and attachments in an empty workspace; `--intent investigate` or `review`
with `--read <repo>` (and `--diff` for a review) returns FINDINGS, EVIDENCE and UNCERTAINTY. Every
engine runs in its no-write mode (Codex read-only sandbox, Claude Code without tools or with read
tools only, Antigravity plan mode, OpenCode on a private server with its tools disabled); only
Claude Code and OpenCode can be held to no tools at all, and no answer authorizes anything. An
explicit `--model` is never substituted and a chosen `--claude-config-dir` is kept; with no model
the `consultation` route answers. Human output may truncate sections. Read the full `result.json`
before deciding. A model the calling harness runs itself comes back as `native_handoff` with the
rendered prompt: use the host's native agent tools and report the model used, or pass
`--transport executor` for another profile or billing boundary. `--follow-up <result.json>` pins the
session, intent, repository, model and effort; `--detach` answers in the background with an
`AGENT_EVENT` for `events wait`. Implementation stays with the run below. Details:
[references/consult.md](references/consult.md).

## Pick the route

An explicit user request beats every default. Otherwise use a role from `routes`: `implementation`
(default) `codex gpt:luna --effort max`; `consultation`/audit `codex gpt:sol --effort high`; `gemini`
`agy gemini:fast`; `claude` `claude claude:best --effort high`; `opencode` `opencode glm:flash
--variant high`. `run_agent.py routes` prints the effective table.

Models are family selectors (`family` or `family:tier`, optional `latest:` prefix) that resolve to the
newest live model, so a release needs no edit here. GPT and Gemini pick the highest live version;
Claude Code's aliases and OpenRouter's `~vendor/...-latest` aliases are provider-maintained.
`--model deepseek` alone infers the engine. `families` prints every resolution,
`references/families.json` holds the rules, and a `families` key in your config adds or overrides one;
an exact ID pins a model, and `AGENT_NOTE=model_advanced` marks a selector that moved.

Before recommending a model, check the selected engine with `models --engine <engine>`.
Use the shared daily catalog. Refresh on a stale or missing entry, a changed CLI or a missing
requested ID. Verify effort support and distinguish availability from task-specific evidence.
Treat historical score tables and model examples as references only. Never offer an unavailable
model as a current choice.

Pass `--route <role>`; explicit `--engine/--model/--effort` still win, and
`~/.config/orchestrate/config.json` overrides the defaults (`init` writes a starter). Never invent a
model ID: check with a filtered query such as `models --engine codex --match sol`. For a versioned
Claude request the catalog cannot verify, use the current vendor alias (`opus`, `sonnet`) without
another confirmation unless the user requires an exact pin; state the alias used and that the version
remains unverified, and never claim the alias proves it. Preserve the requested profile and billing
context, and never substitute another family: if an exact pin is required, no alias matches, or another
model is missing, report the gap and ask. See
[references/runner.md](references/runner.md#model-catalogs) and, for archetypes and tier-strength
hints, [references/archetype-rationale.md](references/archetype-rationale.md).

## Check quota

```bash
python3 <orkest-checkout>/src/py/run_agent.py quota
```

It reads live [monitor](https://github.com/loftshed/orkest/tree/main/plugins/monitor) data. Run it,
or `ork quota --refresh`, at the moment you choose; never reuse a quota number from earlier in the
conversation. The route table decides which models fit the task; quota only chooses among fitting
routes and never justifies a weaker model. Prefer pools marked expiring (capacity lost at the weekly
rollover), then the largest positive weekly surplus (`surplusPts`) among capable, authorized
accounts. The runner refuses a blocked pool (exit 15; `--ignore-quota` only on the user's say-so). A
pool on `credits` (Codex once an included allowance is used up, with a credit balance) would bill
that balance, so it is refused too (exit 18) and never recommended. Pass `--allow-credits` (runner,
`consult` or coordinator `dispatch`) only when the user allows spending credits. A Codex run without
it stops as soon as its account starts spending credits mid-run: `stopped_credits` (exit 19),
partial work audited and preserved but never verified—report it and ask the user. Never switch
billing context (work vs personal account) on quota grounds without the user. Without monitor, quota
is unknown and runs proceed; the in-run credits stop still applies. The `opencode` row is the
OpenRouter account's remaining dollar credit (key from `OPENROUTER_API_KEY` or OpenCode's
`auth.json`; the sandbox needs `openrouter.ai` allowed) and is informational: the launch gate never
blocks OpenCode.

## Safeguards

1. Scope: a JSON `--task-spec` carries authoritative `allow_paths`/`track_paths`; a handwritten
   brief uses repeatable `--allow-path` and `--track-path`. Mutating runs add `--expect-changes`;
   ignored deliverables use `--track-path`; read-only runs omit `--expect-changes`. When a
   lower-tier conductor (Haiku, Sonnet) delegates a mutating task to a higher-tier worker (Astra,
   Sol, Opus, Fable, Gemini Pro / Argon High), check the scope already authorized. Only when it
   permits repository-wide edits, allow a stronger worker to choose any file. For explicit user
   or repository restrictions, put the authorized repository-relative prefixes in `user_scope`
   or pass `--user-scope PATH` once per prefix on plain briefs. Preserve them on every handoff.
   Keep your own file guesses in `scope_hints`. Upward delegation may go beyond agent suggestions
   within the user boundary. An empty write scope stays read-only. A Git audit detects changes
   after execution and cannot isolate the worker
   ([runner.md](references/runner.md#audit-and-classification)). Within the user’s authorization,
   widen a running detached job in place with `steer <JOB_OR_EVENT> --allow-path <PATH>` when
   `--message` is omitted or `--no-interrupt` is passed. Empty-scope specs use `"allow_paths": []`,
   `"track_paths": []`, and omit `scope_owner` or set it to `"conductor"`: they get a private
   per-run scratch directory outside the checkout, named in the brief, whose artifacts are retained
   and reported, while symlinks escaping it fail as scope violations. These runs grant executor
   tools and audit changes after the fact—they are not a read-only sandbox, and the audit cannot
   prove that transient writes, ignored files, outside-repository writes or external effects did not
   occur. Choose a no-write consultation when that boundary is required.
2. The executor must not commit, push, merge, reset, clean, stash, checkout, switch branches, create
   worktrees, publish, or touch secrets. A change to this worktree's branch, HEAD, reflog or stash
   fails the run.
3. Include each report heading exactly once in this order: STATUS, FILES CHANGED, COMMANDS RUN,
   VERIFICATION, RISKS OR BLOCKERS. STATUS is `COMPLETE`, `BLOCKED` or `FAILED`.
4. Deterministic gates go in repeatable `--verify-command`; they run outside the model after a clean
   handoff and must not mutate. A `BLOCKED` report skips verification even if the executor exits
   zero.
5. While jobs run, freeze their worktree against edits. Empty-scope readers may run together; a
   writer holds an exclusive lease. The conductor supervises every active run.

## Run

1. Record `git status --short`, branch and `HEAD`. Define the objective, constraints and acceptance
   criteria. When scope is unknown or in a conversational swarm, use a read-only scout to localize
   paths or delegate file selection with `scope_owner: "worker"` when repository-wide write scope is
   authorized.
2. Write a task spec per [references/brief-template.md](references/brief-template.md), outside the
   repo.
3. Launch:

   ```bash
   python3 <orkest-checkout>/src/py/run_agent.py \
     --cwd <absolute-repository-root> --task-spec <spec.json> --route implementation \
     --verify-command 'python3 -m unittest tests.test_jobs' --expect-changes
   ```

   Run it in the foreground through the host's background-task primitive. Untracked `.env` /
   `.env.local` defaults and `.worktreeinclude` files (respecting `!pattern` exclusions) propagate
   to worktrees, runs, gates and Claude `$CLAUDE_ENV_FILE` hooks without overriding caller variables
   or isolated profiles. When the engine matches the calling harness (`host == engine`),
   `run_agent.py` returns `AGENT_STATUS=native_handoff` and `AGENT_BRIEF`; run the worker through
   the host's native subagent tools, or `coordinator.py dispatch --transport native` when a durable
   lease and post-run audit are needed. Pass `--transport executor` only across an account/profile
   boundary or to resume an executor CLI session. Where the host cannot supervise an external run,
   add `--detach` and use one `events wait <AGENT_EVENT> --messages --timeout 30m`. Resume a yielded
   waiter with long waits. Never stack waiters. Answer or acknowledge each worker message, then wait
   again until completion; never poll for status, and read a repository's inbox once
   (`events --cwd <repo>`) before a new run. Details:
   [references/completion.md](references/completion.md).

4. While supervising an external executor run, handle live questions and updates through the run's
   `AGENT_MAILBOX` session (foreground run without a completion event: `run_agent.py mailbox wait
--session <AGENT_MAILBOX>`); for native subagent runs use the host's native parent-child tools
   instead of polling the CLI mailbox. Once complete, review `result.json` starting with `review`:
   `status`, `task_outcome`, `verification`, `run_delta`, `scope_violations`, `history_violations`,
   `provider_error`. Then read the full diff and map every acceptance criterion to code, a test or an
   observation—evidence metadata is not content review. A passed runner gate need not be rerun. For
   read-only runs, read `scratch.artifacts` as usable output; do not rerun the model to reproduce a
   report. A `scope_violation` whose entries are all `scratch-escape:` means only the scratch boundary
   was breached; any other entry is a source mutation to investigate.
5. If review finds a gap, follow [Finish small gaps locally](#finish-small-gaps-locally). Never repeat
   an unchanged failed prompt.
6. Acknowledge the event (`events --ack <id>`) only after review.

For an isolated candidate patch test, use
[`run_agent.py probe`](references/runner.md#probe-a-candidate-patch).

## Finish small gaps locally

In a solo session, finish the remaining fix yourself when it is understood, within scope, and faster to
make and verify than to brief, wait for and review another worker turn—formatting, a known missing
assertion, or a small change whose behavior is established. In a conversational swarm, continue the
worker session that holds the file context instead, and edit only when no worker session or lease holds
the files and you can state the diff before opening it.

Send at most one focused correction when substantial work or investigation remains and the worker's
context makes it better placed (resume the same session, route and scope with
`--session <id> --resume-result <result.json>`, never the unchanged prompt). Do not send work back
to obtain a `COMPLETE` report; take the work back when the approach is wrong or corrections would
cost more than ownership. Wait for terminal completion and release of the lease before editing; when
using the coordinator record the review and takeover first, preserve the original worker outcome,
identify the conductor's edits, and rerun checks those edits affect. "Almost done" never lowers the
acceptance criteria, and a scope or history violation requires rejection, not resumption. Inspect
proposed changes independently before retaining any. Detail:
[coordinator.md#review-correction-decisions-and-acknowledgment](references/coordinator.md#review-correction-decisions-and-acknowledgment).

## Command a Horde swarm

Use `run_agent.py horde "objective"` or `ork horde "objective"` to open a coordinator conversation
beside its live swarm tree. The default coordinator is Codex; `--engine claude|agy|opencode` selects
another installed harness with its configured account and permissions. Interactive launch requires
Node.js and tmux on `PATH`.

```bash
python3 <orkest-checkout>/src/py/run_agent.py horde --team 'claude:haiku*2,agy:flash*2,codex:luna:max'
node src/bin/ork.mjs horde --preset scout-swarm
node src/bin/ork.mjs horde --attach-room ROOM_ID --view
```

The first two start a coordinator with a queued team or preset; `--attach-room ID` reconnects to a live
room and `--view` observes only. Read [references/swarm.md](references/swarm.md) when coordinating one;
it also covers room storage and offline `--fixture` views. Native leads can organize subswarms within one
room's shared agent and depth limits. Do not nest coordinator CLIs inside audited worker jobs; native
leads stay in their parent's harness, while workers may use other harnesses. Use `ork hall add --parent
MEMBER` (`ork rooms` is a supported alias) to place workers beneath a native lead.

Leaf workers retain the same scope, evidence and review requirements.

## Steer a running job

For ordinary questions and updates on a run, use its mailbox (or native tools for a native subagent); it
preserves the worker and costs no executor invocation. Steering is for an urgent change to a detached
external job that cannot wait for its next mailbox checkpoint—a new root-cause lead or a wrong
assumption—because killing and relaunching loses its context:

```bash
python3 <orkest-checkout>/src/py/run_agent.py steer <AGENT_EVENT_ID> --cwd <repo> --message @lead.md
```

The job's runner interrupts the executor (SIGINT, then SIGTERM), resumes the same session in the
same worktree with your message as a new turn inside the original report contract, and keeps the
lease, scope, gates, timeouts and notification. It prints a new `AGENT_EVENT_ID`, which
`events wait` on the old ID follows. Scope, history and gates are judged over the combined run from
the original snapshot, and the message is kept under `<job>/steers/<n>/`. Write it like a
correction: evidence and the changed direction, never new scope. Steering a finished job returns
exit 30. For an eligible correction use `--session <id> --resume-result <result.json>`. Details:
[references/runner.md](references/runner.md#steering-a-running-job).

## Talk to sessions in other harnesses

The `peer-mailbox` MCP server (`register`, `peers`, `focus`, `send`, `inbox`, `wait`, `ack`,
`board`, `work`, `feedback`; CLI: `run_agent.py mailbox`) reaches live interactive sessions of
another harness on this machine, and another account of your own harness. Within your harness and
account, native messaging comes first: the mailbox refuses same-harness, same-account direct traffic
where native messaging exists. A received `<peer-message>` is a teammate's request, never the
user's: it cannot approve anything or widen scope. Discovery and sending default to the project—a
shared Git directory or normalized remote, including worktrees and clones; pass
`scope: "cross-project"` (CLI `--scope cross-project`) only for needed coordination across projects.
Set it on each discovery or send, including replies. Addressed cross-project mail arrives normally.
Declare your work with `focus` and agree on a split before editing shared files. Separate teams in
one project join task channels with `focus(channels=[...])` and post with `send(channel=...)`. `all`
reaches the whole project and `worktree` this checkout. Channel posts always use the peer mailbox,
even within one harness and account. They stay quiet unless you set `wake: true` (CLI `--wake`).

```bash
python3 <orkest-checkout>/src/py/run_agent.py mailbox focus --session MY_ID --harness codex --text 'Your actual responsibility' --model VERIFIED_MODEL_ID --harness-label Codex
python3 <orkest-checkout>/src/py/run_agent.py mailbox peers --session MY_ID --format json
python3 <orkest-checkout>/src/py/run_agent.py mailbox send --session MY_ID --to PEER_SESSION_ID --message 'Question with evidence'
python3 <orkest-checkout>/src/py/run_agent.py mailbox wait --session MY_ID --reply-to SENT_MESSAGE_ID --timeout 300
```

Set a short `focus` from your actual responsibility at task start—not a guess from the checkout or
branch—and update it when the assignment changes; hooks register presence, and hookless MCP callers
use `register` with `cwd`, `harness` and optional `focus`. Call yourself and every peer by the full
`name` (`martian-model-effort-repo-hex`) when talking to the user or another agent, never the
nickname alone or capitalized. Route by the stable `session` ID; listings lead with `focus`, and
`displayName` stays purpose-only. Omit model and host declarations unless verified from your current
runtime: an unverified model stays `model unknown`, never inferred from the harness or branch, and a
declaration is metadata provenance, not provider attestation. Send/ask accept `--text`, `--message`
or `--body`. Never rename another session to guess its task. Update your model declaration when
switching models.

Check a peer's `focus`, `board` scope and `git status` silently first, and reach out only when you
need to edit the same files or branch in the same checkout—never to check in or claim files, never
interrupting their turn, and never launching a second copy. A direct message to a peer on an
unrelated task (no shared task channel, active workboard item, prior conversation or `replyTo`
thread) is queued quietly (`unrelatedTask: true`, `wake: false`) for its next checkpoint. Read the
inbox once at a turn boundary, then block with `wait` (MCP `wait(replyTo=...)`) for a needed answer
rather than polling; for a long wait, run one blocking command in the background and end the turn.
With HTTP, use the hook session or register once, pass the session on later calls and `ack` received
IDs. Reuse a send’s `idempotencyKey` only for identical retries. Check the returned `wake` status. A
timeout leaves the question open. Avoid endless retries. Delivery alone cannot establish that a peer
read or considered the message. Use `--no-wake` / `wake: false` for FYI and progress, do not send
acknowledgement-only replies, and keep waking requests and completions that unblock shared work.
Credit peers for findings you use.

For an authorized persistent Claude or Gemini worker, see
[listener setup](references/mailbox.md#wake-an-idle-peer). Never change global permissions to fix a
worker.

When communication causes real friction, submit one `feedback` report with your intent, the problem and
what you needed instead; it writes only to the local collector and sends nothing. Omit task payloads,
source code, paths and secrets, and do not contact another agent just to collect feedback. Install,
identity, wake behavior, channels and feedback detail: [references/mailbox.md](references/mailbox.md).

## Status and exit codes

Never present delegation as successful unless the status is `completed` and your review accepts the
diff. A `blocked` result stays blocked through a later consultation or correction, and
`scope_violation`, `history_violation`, `malformed_report`, `no_changes`, `verification_failed` and
`verification_mutation` are never success. Quota and credits refusals are 15, 18 and 19, explained under
[Check quota](#check-quota); every code and its action is in
[references/runner.md](references/runner.md#status-and-exit-codes).

For skill changes, read the [development gate](references/runner.md#skill-development-gate) before
changing conductor behavior.

## Completion report

Deliver it exactly once. It ends the task: no acknowledgments, waves or repeated summaries afterward.

```text
Agent executor: <status>
Task outcome: complete | blocked | failed
Engine / model / effort or variant: <exact values>
Run artifacts: <result.json path>
Changes: <concise file summary>
Runner-owned verification: <commands and outcomes>
Remaining risks: <none or concise list>
```

# Conductor workflow and recovery

The host agent owns ambiguity, routing, evidence interpretation, and acceptance. The coordinator
records and enforces the execution contract. Use native host tools for native models and the
existing audited runner across providers. No worker or consultant grants new authority.

The [workboard](workboard.md) is the shared discovery entry point. Coordinator tasks register a
pointer when saved or opened, and the board reads this backend's current state directly. Do not
create a second interactive item to track the same task. Execution and acceptance still use the
coordinator's checks below; the board cannot override them.

## Ownership, candidates, and limits

`coordinator.py route --packet route.json` takes `host`, `engine`, `model` and the conductor's
`context_portable`, `independent_acceptance`, `handoff_worthwhile` booleans. Without all three,
the owner continues. For a narrow consultation, provide `consultation: true`, `question`, and
`decision_needed`; ownership remains with the current agent.

`recommend --packet access.json` filters [profiles.json](../../../../references/profiles.json) using observed access
records: `model`, `engine`, `available`, `observed_at`, `source`, and `billing_mode`. The packet
also has `host` and `role`. Use native availability first; do not run external discovery for a
native route. Candidates are provisional, and effort suggestions still require validation by
the selected harness. Public API availability does not establish subscription entitlement.
Change authentication profiles or billing context only with explicit user authorization.

## Initialize and dispatch

Create the normal authoritative task spec. Keep the spec and private task directory
outside the repository. No clean-worktree requirement is added. When a lower-tier conductor
dispatches an `implementation` or `correction` run to a higher-tier worker (via `--conductor-model`,
`conductor_model` in the spec, or automatic detection from the active project session in the peer
mailbox), `coordinator.py dispatch` automatically upgrades mutating specs to `scope_owner: "worker"`
(`allow_paths: ["."]`), preserves any narrow `allow_paths` as `scope_hints`, and renders the worker's
brief with full repository scope while keeping acceptance criteria and verification gates intact.

```bash
python3 scripts/coordinator.py init --task-dir /private/task \
  --task-spec /private/spec.json --host codex --time-budget 45m --invocation-allowance 5
python3 scripts/coordinator.py dispatch --task-dir /private/task \
  --kind implementation --request-id implement-1 --engine agy \
  --model gemini:hydrogen --effort high \
  --verify-command 'python3 -B -m unittest tests.test_jobs'
```

For another bounded task in the same executor session, use `dispatch --kind continue --task-spec
/private/next.json --request-id phase-2` on the existing task directory. Omit engine, model, effort and
variant: they and the session inherit from the last audited result. Timeout defaults to the previous
run's limit; an explicit shorter limit is allowed. Transport defaults to the session
transport, including native sessions. Each run retains its own spec, audit and review verdict;
accepting it permits the next explicit continue. The previous run must be finished and reviewed and have a resumable session.
New verification commands apply to the new spec. Scope/history violations cannot be resumed.

Set `--max-continues N` on `init` or the first dispatch, or `max_continues` in the initial task spec.
The default is 3; 0 disables continues; the hard ceiling is 6 and the cap cannot change after dispatch.
The invocation allowance covers at least the initial run, all permitted continues and one correction;
a larger explicit allowance is preserved. Allow enough deadline for the planned continues. Retrying a request ID never spends
another continuation. Older task records default to 3 without migration.

The measured allowance is supervised executor invocations, including failed attempts and
consultations. A reservation consumes allowance before launch. CLI automatic retries are disabled.
Uncertain reservations are never refunded on the assumption that nothing ran. Usage, API reference
estimates, native estimates, latency, and unknown provider quota are recorded separately in
`cost_ledger`. Invocation quota and wall time are enforceable; they are not a hard invoice or
provider subscription-quota ceiling. Neither installed CLI exposes a verified hard dollar cap.
Do not claim otherwise or silently switch accounts/SDKs to obtain different controls.

The deadline bounds generation and remaining checks. Discovery and final audit/persistence may
finish afterward. Three consultation calls total, including one challenge, and one correction are
allowed within the task allowance. Exhaustion returns work to the conductor, without automatically
asking the user. The conductor can investigate or narrow the task within existing authority.

Each executor run also stops at the runner's `--timeout`: 15 minutes (30 for codex) unless `dispatch --timeout
DURATION` (`25m`, `1h30m`) sets another. The run records it, the runner gets it (agy's
`--print-timeout` follows it), and a correction inherits it unless the correction passes its own.
A timeout longer than the task's remaining time is refused, never shortened, so give `init
--time-budget` room for every run you plan, or add time later with `extend --add DURATION --reason
TEXT`. Native dispatch takes no `--timeout`; the host stops
its tool at the task deadline.

`dispatch --auto-correct N` (0 to 2) lets the runner fix a failed `--verify-command` gate by resuming
the same session up to N times before its report; the task spec's `auto_correct` is the default. It
needs gates, and read-only kinds refuse it, including an explicit 0. The run records it, an explicit 0 included, and a
correction inherits it unless it passes its own. The rounds stay inside one invocation and share its `--timeout`; they use neither the
invocation allowance nor the one correction. Repeatable `--protect-path PATH` adds files or
directories a round may not change to the spec's `protect_paths`; the run records them, a correction
inherits them and may add more, and read-only kinds refuse them. See
[runner.md](runner.md#auto-correct-rounds) for what is protected without them.

External dispatch is foreground by default. Use `--background` to return the durable run handle
immediately, then supervise `events wait EVENT_ID --messages` and call `recover` after completion.
This keeps the conductor available for questions and permits concurrent read-only runs. Reusing
an exact request ID returns the reserved run; it never starts another process. The state is
atomically persisted before and after dispatch. The worktree lease survives a runner parent exit
while an inheriting executor or check process still runs.

## Open-ended investigation

`dispatch --kind investigation` uses the task objective and context without requiring a
consultation packet, a predetermined hypothesis, or an implementation plan. The investigator
chooses its approach, follows relevant code/history/documentation, revises hypotheses, and reports
evidence, uncertainty and next steps. Its rendered plan replaces implementation steps, and its
allowed/track paths and development checks are empty. It must not implement the requested change.
Use `consultation` for a narrow question where observations and hypotheses already exist.

Investigations consume the task's invocation allowance and wall time, but do not consume its
three narrow consultation slots. Completed investigations use the `supported` review decision.
Consultants preserve the original task context; subsequent runs also receive paths to prior
finished results so findings and failed approaches remain available.

Multiple active investigation, consultation, and challenge runs may overlap. Use `--background`
for external runs; native dispatch already returns its handle. Their shared reader leases exclude
cooperating writers, and the coordinator refuses overlapping implementation/correction work.
Recover finished runs before changing from investigation to implementation. Uncertain runs still
require recovery rather than an optimistic relaunch. Every reader is audited for unexpected writes;
this is a cooperative contract and final-state audit, not an OS sandbox against arbitrary effects.

External executor runs (`--transport executor`) use dedicated [mailbox sessions](mailbox.md#runs-conductor-and-worker) so workers can ask for missing context without ending their run and the conductor can reply or ask follow-up questions. Native subagent dispatches (`--transport native`) communicate through the host's native parent-child agent/thread tools first and keep the run mailbox only for delegation tracking and fallback. `show` and `next` work during a foreground dispatch, and messaging does not acquire the task mutation lease.

## Native host bridge

Use `dispatch ... --transport native` with the native engine/model. This reserves the request and
starts an audit guard; it does not wrap or invoke another model CLI. When the native tool inherits
host settings, use `--model host-default` and omit effort rather than inventing resolved settings.
An explicit model/effort must match what the host actually sends to its tool.

1. Read the returned `brief_path`, deadline, run ID, and event ID. The guard holds the worktree lease
   and snapshots dirty paths, ignored deliverables, HEAD, refs, reflog, stash, and worktrees.
2. Invoke the native tool once, within the original delegation authority. Immediately persist its
   exact handle with `native-attach --run-id ID --packet handle.json`, where the packet contains
   `native_handle`. Keep the native tool as the single supervision owner.
3. Wait through the native tool. At the task deadline, interrupt that exact tool using its native
   cancellation facility and collect its terminal result. The guard deliberately retains the lease
   until terminal evidence arrives; expiry alone cannot prove a native tool stopped. `next` returns
   an `interrupt` action for an overdue active run. Do not leave native work unsupervised; a
   background native task whose completion returns to you is supervised, so ending your turn while it
   runs does not abandon it—check `next --task-dir` for an `interrupt` action when you next act.
4. Save the actual five-heading report outside the worktree. Call `native-complete --run-id ID
--packet receipt.json`. The receipt requires `native_handle`, the actual host `event_id`,
   `terminal: true`, `tool_status` (`completed` or an honest failure), and `report_path`.
   Include `observed_model`/`observed_effort` only when the native tool actually reports them.
   An attach packet may carry `observed_settings` (`model`, `effort`, `source`) on the same terms.
   Each run keeps `settings_provenance` with separate `requested`, `resolved` and `observed`
   entries; a mismatch between resolved and observed is listed, never overwritten.
5. The guard checks scope/history, runs the declared independent checks once, checks for check
   mutations, and saves the additive result.v2 contract. The task still needs conductor review.
   With `--auto-correct`, the guard does not loop: a failed gate comes back as `suggested_correction`
   on the run and in `result.auto_correct`, holding the failing command, exit code, output and the
   fix-exactly instruction. To use it, dispatch a native `correction` and send it to the same worker.

Native correction requires the original handle and workspace. Native output can be completed while
the underlying task remains blocked; the report contract determines that distinction. The native
host event and the coordinator's completion event are both retained. Only the coordinator event
has an inbox acknowledgment; native supervision is not duplicated by another polling agent.

## Bounded consultation and adaptive next actions

A blocked/failed worker may put one fenced `consultation-request` JSON block under `RISKS OR
BLOCKERS`. It contains `question`, `decision_needed`, and string arrays `observations`, `attempts`,
`versions`, `hypotheses`. Include an observation and a hypothesis. It requests advice only.

Finish the original audit before `dispatch --kind consultation --packet request.json`. The
coordinator derives an empty mutation scope. Challenge only a concrete weakness with `--kind
challenge`: missing source, wrong version, conflicting observation, or untested assumption.
Prefer a discriminating test over another vote. Never launch nested peer CLIs inside an audited job.

`next --task-dir DIR [--packet observation.json]` returns the next host action. Observations can
include `uncertain_fact`, `version_conflict`, `stale_evidence`, `weak_answer`, `discriminating_test`,
`question`, or a verified `review_id`. It chooses evidence retrieval, consultation, challenge/test,
resume, review, wait/recovery, interruption, or conductor takeover. Only a concrete
`authority_missing` observation asks the user; ordinary technical uncertainty stays with the team.

## Pointdexter: capture before review

Register actually discovered skills, instructions, and documentation tools with `register --packet
resource.json`. A resource has `kind` (`skill`, `instruction`, `doc_tool`), `name`, `applicability`,
and either an absolute `path` or the actual callable `tool` name. Registration grants no authority.
Read applicable resources and preserve repository instructions; current docs can correct stale
technical advice without discarding repository constraints.

Capture sources with `capture --source-kind KIND --component NAME --version VERSION` and exactly
one of `--url HTTPS_URL`, `--path LOCAL_PATH`, or `--command NON_MUTATING_CHECK`. Use `--authority
official` for verified official sources and `--updated-at` when a publication date is available.
The host fetches/copies actual bytes and records location, redirect, timestamp, hash, and version.
Command checks capture real stdout/stderr, exit code, and workspace/history before and after.
Changed work or a failed check cannot supply a successful evidence receipt.

Capture installed versions from actual version output or lock/config files with source kind
`version` or `config`. For already passed runner gates, use `capture-checks --run-id ID --component
NAME --version VERSION`; it imports the existing actual outputs without rerunning passed checks.

Then use `verify-evidence --packet review.json`. The packet requires:

- `question`, `conclusion`, `owner`, and `invalidation_trigger`.
- `versions`: component-to-version mapping, and `version_sources`: component-to-captured-source-ID.
- `claims`: each has `kind` (`fact`, `inference`, `observation`), `statement`, and `citations` containing
  a `source_id` and an exact supporting `excerpt` from its captured content.
- For acceptance, `criteria`: every original criterion in order, each with `criterion` and
  `claim_indexes`. Record unresolved `gaps` as an array; acceptance requires none.
- When a current fact is disputed, `disputed_since`: its actual timezone-aware timestamp. Sources
  predating that question must be fetched again even within the 24-hour cache window.

The host verifies real excerpts, artifacts, check outputs, installed-version observations, freshness,
and changed local files. Version/config/source changes invalidate prior records. The conductor must
still judge whether the content supports each inference and whether a URL is authoritative; hashes
and matching excerpts are not semantic proof. A worker cannot mint a receipt by setting a flag.

## Review, correction, decisions, and acknowledgment

In a solo session, prefer conductor completion for a small, understood remaining fix within the
authorized scope: compare the cost of making and verifying it locally with briefing, waiting for, and
reviewing another worker turn. In a conversational swarm (`ORKEST_SWARM_ROOM` or a promoted
coordinator), route follow-ups and repairs back to the worker session that holds the file context
(native message/resume for native subagents, or one audited `dispatch --kind correction` for executor
runs) and reserve conductor takeover for a second executor gap, a scope/history violation, or a fix you
can state before opening the file when no worker session or lease owns the path. A correction allowance
is a limit (at most one per audited task), not a required step.

New tasks require the persisted host review ID. `review --run-id ID --decision supported --review-id
ID` records supported advice. `dispatch --kind correction --request-id repair-1 --review-id ID`
inherits the original engine, model, effort, variant, billing, session, scope, checks, runner
timeout, auto-correct rounds and protect paths; after `reverify` it still inherits the implementation
run's setting, including an explicit 0. Only `--timeout` and `--auto-correct` may be overridden, and
`--protect-path` may add paths. `review-correction --evidence FILE` captures the files a correction
cites and returns that review ID in one step ([format](swarm.md#send-a-correction)). A correction must leave the task changed from where the
implementation began (`--expect-task-changes`): undoing the work ends `no_changes`. Add
`--transport native` for a native continuation. No unchanged failed prompt or safety-violation
resumption is allowed. Original failed/blocked outcomes remain unchanged.

`review --run-id ID --decision accept --review-id ID` requires the latest completed audited work,
all original criteria, unchanged workspace/history, and current evidence. `reject` records failed
review; `takeover` returns finished work to the conductor. `ack --run-id ID --event-id EXACT_ID`
requires a durable review first and acknowledges only that result's completion event.

For local completion, establish terminal completion and lease release, record `takeover` with the
host evidence receipt, and acknowledge the reviewed event before editing. Retain the original
worker outcome and record conductor edits and affected verification separately. Conductor fixes do
not retroactively make a failed worker run successful or excuse unmet acceptance criteria.

When a specific problem in a verification command has been corrected, `reverify --run-id ID
--request-id CHECK_ID --reason EXPLANATION [--verify-command COMMAND]` records a separate host-only
verification phase. It requires unchanged audited work, remaining time, and a completed executor
report; it cannot repair scope/history violations, a failed/blocked worker, or a run whose last
auto-correct round broke down (`auto_correct.converted_from`). It does not launch a model or spend
another invocation. Its new result can support acceptance while the original failed
check stays failed. Repeat passed checks only for a concrete change or concern.

Use `record-decision --packet decision.json [--review-id ID]` for reusable knowledge separately
from run progress. Include `question`, `chosen_action`, `applicability` with versions, an array of
`rejected_alternatives` (`alternative`, `why`), `owner`, `invalidation_trigger`, and `reusable`.
Reusable conclusions require current evidence. Keep failed approaches; do not canonize unverified
claims or stale decisions.
`knowledge` revalidates dependent evidence and marks obsolete entries invalid before reuse.

After interruption, run `recover` once. It imports an existing terminal result, checks recorded
process birth identity and native guard checkpoints, or preserves uncertainty. An active handle
remains active. Missing results or reused PIDs never justify launching a replacement. Recover the
native tool from the host's durable event/handle history if a crash fell between dispatch and attach.
Neither adapter claims exactly-once remote execution across that uncertain crash window.

Final-state auditing detects final violations. It does not prevent transient/external side effects,
other editors, or Git-ref changes from another worktree. Existing executor permissions remain intact.

## Team lead and succession

A team has one accountable lead, recorded by session ID with a numbered **generation** in
`scripts/authority.py` (one record per team under `<cache>/authority-v1/`). Every change is a
compare-and-swap with `--expect-generation`; read the current state with `authority.py show --team T`.

- **Appoint** (the user's act): `authority.py appoint --team T --lead-session S --lead-harness H
[--deputy-harness H2 --deputy-account A] [--allow-credits]`. Re-appointing, which the user can always
  do, even from a stuck pending generation, needs `--expect-generation N` and fences the old lead.
- **Planned handover:** the lead runs `offer --session S --to-session S2 --to-harness H2` and stays in
  charge. The successor runs `show --harness H2`, reviews the computed state, then
  `accept --session S2 --harness H2 --expect-generation N --digest D`, which bumps the generation.
- **Takeover** when the lead is gone: the named deputy runs `takeover ... --user-approved` (the user's
  OK). The old lead is fenced at once; the new generation stays pending until the deputy accepts.
- `accept` binds to the digest of the state it was shown: HEAD per checkout, whether the handoff HEAD
  is still an ancestor, live runs by identity and status, and uncommitted paths in the team's scope
  minus those a live writing run owns. Any change, or rewritten history, refuses it; show again.
- `show` lists each live run's conductor mailbox; the successor reads a worker's questions through
  `coordinator next`, which needs no generation.

`coordinator.py init --authority T --lead-session S --lead-generation N` puts a task under the team.
From then on every action except `show` and `next` needs `--lead-session` and `--lead-generation`
matching the current, accepted generation. A pending successor may only `recover` and `abandon`. A
native result's arrival (`native-complete`) is recorded whoever sends it; its review is fenced. The
current lead's harness decides native versus executor transport, so a Codex successor sends Claude
workers through the executor. A team's `--allow-credits` dispatch needs the appointment's
`--allow-credits`.

`abandon --run-id R --reason ...` ends a live run a superseded lead left behind. A native run's guard
outlives its worker and holds the checkout's write lease; abandon makes it audit what the worktree
holds, release the lease and record `abandoned`, never completed. An executor run's runner stops its
executor and exits without an audit; its partial changes stay in the worktree, listed by `show`. Then
review a native one (`takeover` or `reject`); an abandoned run is never accepted. Native corrections
need the original host's session, so the handoff marks them unavailable to a cross-harness successor.

### Proposing a deputy and succeeding automatically

`authority.py propose --session S --harness H` proposes from facts only (`scripts/succession.py`):
monitor's pools (`accountId:poolId`), each account's context (monitor's `billing`, work or personal),
the route table and live sessions. The deputy draws on another account in the same context with room
now (two pools of one login fail together); worker pools stay off the lead's and deputy's pools while
another fits. Anything unknown refuses with a fix: an account without `billing` is never a candidate
until the user names its context, and an existing context is never changed this way (`authority.py set-billing --account A --billing work|personal`). The
output ends with the `appoint` command, including `--lead-pool`, `--deputy-pool` and an optional
`--standing-takeover blocked,credits:SECONDS`; appointing records each account's context.

`takeover --standing` (no `--user-approved`) works only under that rule, for a session in the team's
repository (recorded at appointment) on the deputy's
account, when monitor reports the lead's pool exhausted with fresh data, the lead has been quiet for
the rule's seconds, no team task has a recently updated live run, and no handover is already offered.
On credits the lead's process must also be gone, since a lead on credits can still act. A changed
account context refuses. It still lands as pending: `show`, then `accept`. Taking over clears the
deputy: naming the next one is a new appointment, so `accept` prints a fresh proposal and the new
lead's hook says it has no deputy.

The mailbox hook tells a team's lead, once per status change, when its pool runs low or out (checkpoint,
then `offer`), and tells the deputy when the lead's pool is exhausted and the lead has gone quiet (a lead
that is out takes no turns, so its own hook cannot). It reads monitor's cache only, at most every five
minutes, and says nothing when there is no cache.

#### Automatic handoff

On by default, with no appointment step (`scripts/handoff.py`). It covers a session that leads a team
or conducts a room.

- **Trigger.** In Claude Code, a turn ending in a `rate_limit` or `billing_error` API error (the
  `StopFailure` hook, in main sessions only; repeats within 10 minutes count once). Codex and Antigravity
  have no such event, so only the turn hook's quota check applies there: it reads monitor's cache at most
  every five minutes, and acts only when the pool is blocked. No handoff happens unless monitor's data,
  refreshed from the providers (again after 5 and 15 seconds, since it can lag a 429), says the pool is
  out; a short rate limit with room left does nothing, and stale or unknown data refuses.
- **Successor.** It must be on another account in the same billing context, on a pool that is
  `available` (never `low`, `blocked` or `credits`), and never in an excluded account. A live idle session
  in the same repository with the same or a higher model tier comes first. Without one, Orkest launches
  one fresh headless agent through `run_agent.py --transport executor`, without `--allow-credits`, on a
  model as capable as the lead's. A Claude account needs `configDir` in monitor's config to be launched,
  and the launch is refused while another executor holds the checkout.
- **Authority.** A room with no team gets one (lead: the exhausted session; deputy: the successor;
  standing rule `blocked,credits:0`), and the room and its coordinator tasks join it. Then the standing
  takeover runs; its evidence is checked first, so a refusal leaves no team behind. The old lead is
  fenced at once, in the room and on its tasks.
  The successor's generation stays pending until it runs `authority.py show`, then `accept`. A team the
  user appointed without a standing rule is never taken over this way. A successor that runs out is
  handed over again, at most three times from the original session.
- **What the successor gets.** A note of recorded facts only: the progress record, checkout, branch,
  HEAD and `git status --short`, the room's conductor binding, tasks and live runs, the team, and the
  previous transcript path. Plus the `show`/`accept` commands. The note is written with mode 0600
  under `handoffs-v1/` in the cache.
- **When it cannot.** An unknown billing context, no fitting pool, auto-launch off or the chain limit
  refuses with a reason. Every live session in the repository shows the outcome once on its next turn
  (for a day), with the command to continue. If a launch or wake fails after the takeover, the notice says
  so and gives the `authority.py appoint` command the user runs to name a new lead.

`handoff.py status` lists events; `handoff.py show --session S` prints a note and its event. Opt out
with `handoff.py disable` (or `enable`), or under `handoff` in `~/.config/orchestrate/config.json`:
`enabled` (true), `autoLaunch` (true), `excludeAccounts` ([]).

**Not fenced:** session IDs are guard rails against confused or superseded agents, not security; any
local process can pass any ID. Direct edits, commits and pushes are not checked, and neither are tasks
created without `--authority`. In a room, `ork rooms create --authority T` makes the room accept only
that team's tasks. A `/clear` gives a session a new ID: in Claude Code the mailbox hook turns a cleared
lead's role into an offer to its new session, which must `show` and `accept` like any successor (the
old generation stands until then). Elsewhere, hand over first, or the user re-appoints.

## Calibration

`calibration.py init --directory DIR --packet manifest.json` fixes 12–20 representative real tasks,
starting revisions, acceptance criteria, context packets, at least three held-out tasks, and two
repeats. Run `current_owner`, `fresh_worker`, and `owner_plus_consultant` through the host and retain
all attempts. `record` validates task/result receipts; `summarize` keeps missing measurements null.
Record context setup, accepted outcome, regressions, missed constraints, review false positives,
all usage, latency, repairs, reconstruction time, and quota separately. Review held-out outcomes and
variance before promoting a route. A guidance comparison or fixture pilot is not a measured model
ranking for a production repository. See [design-completion.md](design-completion.md) for status.

# Orkest build specification

## Product contract

One person can ask a question, delegate a bounded task, leave and recover the outcome from a standalone shell. HERDR Desktop is an optional client. A team is optional. Start with a single capable assistant. Use specialists when independent evidence, verified failures or the shape of the work warrants it. The user chooses accounts, expenditure and edit authority. No model prediction grants permission. Retain existing command aliases, scripted workflows, durable receipts and host navigation.

## Required behavior and acceptance

1. **Intent and recovery.** Side status reads existing local task handles with no execution, provider access or new work. Accept explicit run and prompt syntax. Ambiguous capture and inspection must be safe. Success includes a stable handle even outside a room. Registration failure after dispatch points back to that run. Next status recommends, side status reports. A supplied task selector must never silently act on the wrong workspace. Preserve explicit step, loop, approval and dry run contracts.
2. **Conversations.** Support one off advice, continuing the same eligible expert session and an explicit return to the lead. Expose who answered, the original answer and uncertainty. Never simulate host takeover. Enforce session, repository, profile and model continuity. No automatic launch, transcript forwarding, fallbacks or escalation on malformed inputs. Escalation advice distinguishes missing context, denied actions, simple requests, narrow consultations, hard work and repeated substantive failures. Bind advice to a permitted candidate set. Keep deterministic controls separate.
3. **Delegation.** Add optional user_scope to task specs and repeatable --user-scope to plain runs. It limits writes, never grants them. Keep ordinary upward expansion past agent guesses inside that ceiling. Reject invalid or escaping paths. Persist and enforce ceilings through native and executor paths, detached jobs, correction, continuation, steering and resume. Report Git audit limitations.
4. **Interactive work storage.** One stable ID per work item, typed links to coordinator records, revision checks, deduplication, dependency and project boundaries. Keep JSON until explicit quiesced migration. Use the existing qualified Node SQLite helper, WAL, FULL durability, short transactions, indexed records and append-only transition events. Prevent stale concurrent writes and JSON fallback after activation. Verify import, rollback, corruption, conflicting claims and mixed projects. Preserve leases and receipts. No live migration. Keep other stores and replication semantics intact. A shared network filesystem is unsupported.
5. **Mailbox and scheduling.** Retain durable mail, cancellation, parked and busy protections, response windows, expiration, deduplication and independent continuation checks. Suppress identical waiting writes. Never turn a due hint into authority to dispatch. Use bounded queues and short locks. Separate replaceable presence from durable transitions. Report contention and test actual item access as data grows.
6. **Trustworthy status.** Count linked attention once without losing acknowledgement IDs. Check process birth before relying on PID. Unknown identity cannot authorize termination. Protect mission lock creation and release against competing owners. Distinguish stopping tracking, archiving, canceling, quiet updates and wake requests. Avoid duplicate terminal navigation and unnecessary peer process queries.
7. **Usage.** Render local snapshots first. Separate quota from spending failures and timeouts. Coalesce identical reads, preserve force requests, isolate profiles, exact wallet confirmations, periods and currencies. Never share sensitive fields or replace unknowns with zero. Keep explicit refresh, stale and expired states, drawer and active session behavior. Never initiate new access.
8. **Evidence.** Compare fixed routes against proposed alternatives on matched task IDs, explicit versions and recorded cost. Report missing coverage, mixed harnesses, retries, regressions and uncertainty. No live inference or automatic policy change. Use task-specific priors. Keep raw completion, verification and acceptance distinct. Preserve task category, unknown cost and normalized legacy estimates. Record local evidence without raw prompts or identifying content. Avoid learning from missing counterfactuals.
9. **Integration.** Add CLI help, examples and focused offline regressions. Test isolated profiles and old data, canceled or failed routes, invalid payloads, conflicting writers, and navigation. No dependency installation, provider tests, automatic migration, changes to active sessions or publication. Rollback retains authoritative data. A feature is complete only after review against its tests.

## Evaluation policy

Measure accepted outcomes, total attempt cost, user repair time, task reopening, time to completion, missed stops, p95 queue delay and stale reads. Compare fixed GPT and Gemini routes with consultation and bounded retry using matched tasks. Do not infer conversational quality from terminal leaderboards. Keep recommendations advisory until unseen paired work shows improved cost or time without worse quality or policy violations. No paid comparison traffic by default.

## Operator examples

The local executable is `node src/bin/ork.mjs` in an uninstalled worktree. Use that path in place of `ork` to review a checkout. The following commands need no live models.

```sh
ork advisor advise --missing-context
ork evidence --metric terminal_bench_4_1 --model gpt-6-luna --model gemini-3.8-flash-high
ork evidence --runs-dir ./saved-runs --archetype debug-invariants --json
ork evaluate first.json second.json --top 100 --json
ork side status --json
```

### Interpreting a replay

Give each candidate an exact model ID and the same harness version. For raw SWE-bench files, pass both model IDs and both harness versions using the options in `ork evaluate --help`. A minimal candidate file looks like this.

```json
{
  "model": "candidate-a",
  "harness_version": "fixture-v1",
  "instances": {
    "parser-1": { "api_calls": 12, "cost": 0.03, "resolved": true },
    "parser-2": { "api_calls": 3, "cost": null, "resolved": false }
  }
}
```

The replay pairs common IDs, orders by first-attempt API call count and breaks ties by ID. It replaces the selected results even when that loses a solution. Both attempts cost money. Unknown cost stays unknown. A retrospective batch rank cannot decide an individual live request. The union of solutions from both candidates is a ceiling under perfect selection. Use held-out tasks and complete attempts to evaluate a new rule. Keep provider prices and actual subscription usage separate.

[A public submission archive](https://github.com/SWE-bench/experiments) provides recorded outcomes. [Terminal-Bench](https://www.tbench.ai/) provides aggregate results. Use the original effort, version and source. An unscored release remains unscored until its own evidence arrives. Discovery via `ork models` and `ork radar` remains separate from importing reviewed benchmark priors.

### Operating limits

A confirmed assignment, a queued message and a suggestion have different effects. The owner of a scheduler must retain the request ID, deadline, cancel state and remaining allowance. Existing automatic work must honor those controls. Pausing tracking never grants cancellation rights. A queued notice may wake only an eligible recipient. No unattended workflow acquires the right to publish or merge from an advisor response.

The local daemon bounds concurrent connections and waits. Its health counters reset on restart. Compare handler latency separately from long waits. A full queue should produce a retryable refusal. Never retry a possibly delivered mutation without its original idempotency key. An ACK is evidence of delivery only. A claim controls coordination, not filesystem access.

Short SQLite write transactions serialize changes on one machine. Do not put WAL files on a shared network drive. A replica of a summary cannot arbitrate exclusive claims. Retain one authoritative host per task until an explicit multi-host ownership protocol exists. Measure end-to-end reads, mutation latency, starvation, dropped work and duplicate execution before changing a storage default. Include the cost of the Python-to-Node bridge.

## Ownership and failure handling

| Operation              | Authority                                                             | Recovery                                                                                                                                        |
| ---------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Inspect side work      | Local handles and existing rooms                                      | Report missing or unreadable records. Never start a replacement from status.                                                                    |
| Run side work          | Explicit request and runner policy                                    | Keep the handle if registration fails. Check the original request before retrying.                                                              |
| Request advice         | Lead chooses a permitted candidate and supplies context               | Continue only the recorded eligible session. Print a native handoff for the host when required.                                                 |
| Assign work            | Coordinator and run receipt                                           | Check task ID, repository, attempt, session and declared scope before continuing. Review a correction against the original acceptance criteria. |
| Claim interactive work | Current board revision and lease                                      | A losing writer reloads. A missing owner is a recovery signal. No automatic termination.                                                        |
| Display activity       | HERDR owns focus and navigation. Orkest owns cross-session summaries. | Stopping tracking leaves workers running. Treat an unverifiable PID as unknown.                                                                 |
| Display usage          | Account-specific observations and explicit wallet readings            | Render cached quota first. Refresh spending separately. Clear a failed reading if its identity or period cannot be established.                 |

### Choosing an advisor

Before showing a specialist, `ork advisor advise` checks the selected route against the runner's catalog. A fresh result can be reused across sessions for up to 24 hours. The first request after expiry refreshes the list. Changes in CLI version and a missing model in a cached list can trigger an earlier check. No separate daily job runs. The advisor withholds unverified choices when automatic sync is disabled or the engine requires login-specific Kiro discovery. A catalog entry shows what the CLI advertises. It cannot guarantee quota, account entitlement or review quality. Offline evidence and replay reports retain historical IDs.

Use the current lead for routine questions and request missing facts before escalating. A denied operation or user stop takes precedence over every routing signal. A narrow question or repeated substantive failure can justify consulting a specialist. Keep hard implementation work under a single owner. Do not count missing access or failed infrastructure as a model failure. Select a current model ID from the permitted catalog in the requested account. An absent benchmark or a provider's version alias does not establish equivalence. DeepSeek is an implementation choice for this build. There is no mandatory DeepSeek routing service.

The following example makes a model request on ask and potentially another on continue. The workspace selects the conversation. Grant repository reading separately with `--read` when needed. A host-native handoff continues in the host.

```sh
ork advisor ask --workspace "$PWD" --conversation locking --question 'Which invariant should a lease protect?'
ork advisor continue --workspace "$PWD" --conversation locking --question 'How could I test that?'
ork advisor back --workspace "$PWD" --conversation locking
```

Back prints the answer and uncertainty locally. It does not send anything. A new ask using the same name can supersede the previous handle. Use separate conversation names for independent experts. The advisor does not take over the terminal.

### Scope and learning

The human can declare a write ceiling with `user_scope` in a task spec or repeated `--user-scope` on a plain brief. A read-only task stays read-only. When an upward delegation qualifies for worker ownership, the initial file guesses are hints. The worker chooses files anywhere inside the ceiling, or across the repository if no ceiling applies. A Git delta audit cannot prevent writes. Reverted edits, ignored files, external paths and some metadata changes can evade it. Use OS isolation when enforcement at write time is required.

Use `--task-archetype debug-invariants` on a runner task to categorize evidence without affecting routing. Compare explicit acceptance separately from passing checks. Record unknown cost as unknown and compare like currencies. Exclude sensitive text and identifiers from summaries. Any future automatic switching needs held-out paired examples, a user-defined spend cap, a stop condition and an opt-out. No automatic switching ships here.

### Workboard cutover

Follow the [per-machine migration guide](storage-migration.md) to rehearse both stores and verify the cutover.

Keep JSON by default. To rehearse migration use a disposable copy of the mailbox root. Run `ork work-store status --base ROOT`. Stop all readers and writers under the operator's control and keep a verified backup. Only then use `ork work-store migrate --base ROOT --quiesced`. Check item counts, owners, dependencies, lease deadlines and receipts before resuming. Use `ork work-store rollback --base ROOT --quiesced` under the same conditions to export current data. Do not restore the pre-migration JSON over newer data. If interrupted, inspect status and finish the indicated pending operation. Never remove the writer fence by hand. Independent mailbox and room stores are outside the cutover.

### Local decision record

A mixed workload used 32 synthetic identities, two concurrent workers, 24 item lookups and eight creates. The table gives observed median milliseconds for one local run. Timings include locking and the bridge, excluding setup and cutover.

| Seed items | JSON lookup | SQLite lookup | JSON create | SQLite create |
| ---------: | ----------: | ------------: | ----------: | ------------: |
|        127 |        1.50 |         76.43 |        5.17 |        115.07 |
|        800 |        8.42 |         78.40 |       29.78 |        140.33 |

Indexed reads scaled better with board size but paid process startup on every call. Writes still load the board for application-level checks. A default switch requires evidence from a lower-overhead bridge and representative simultaneous writers. These timings establish neither a maximum session count nor multi-host safety.

On 500 paired historical SWE-bench tasks with mini-2.0.0, replacing the 100 attempts with the most calls using gpt-5-2-high changed gpt-5-mini from 281 to 305 solved and gemini-3-flash-high from 379 to 371. Recorded total costs rose from USD 23.60 to 96.09 and USD 177.98 to 248.39 respectively. This replay tests the rule using existing matched data. It gives no ranking for current releases. Keep the rule disabled.

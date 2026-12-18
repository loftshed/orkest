# Rooms

A room is a named team of members (`claude:haiku`, `codex:luna:max`, …) over one checkout. Each
member gets one dispatch through the [coordinator](coordinator.md), which keeps model resolution,
billing policy, deadlines, scope and verification. The examples use `ork`; without it on your PATH,
use `node <plugin-root>/bin/ork.mjs`.

For an interactive coordinator that builds and supervises its own team, use
[`ork horde "objective"`](swarm.md). The commands
below also work independently.

`ork rooms resume-status --cwd /absolute/project --json` lists live, unavailable, unbound and
closed rooms, including legacy resume rooms. It only reads the store: it does not migrate, repair
or remove records. To repair a native-ID binding once hooks have recorded its mailbox identity,
use `ork rooms bind --room ID --member conductor --session MAILBOX_ID --engine ENGINE`.
Repair checks recorded ownership and refuses to replace another live coordinator. Native ID claims
require a hook MAC tied to the mailbox identity, harness, machine and checkout, using the daemon token.
Unsigned legacy claims remain hints until the next hook records the genuine ID; display aliases and
unverified history never establish ownership. No daemon request is needed for verification.

## Create and dispatch

```sh
ork hall create --id cache-review --title "Cache review" \
  --cwd /absolute/project --team "claude:haiku,agy:flash,codex:luna:max"
ork hall init-task --task-spec /absolute/task-spec.json \
  --task-dir /absolute/tasks/cache-review --host claude
ork hall dispatch --room cache-review --member haiku-1 \
  --task-dir /absolute/tasks/cache-review --kind investigation
```

Members begin queued: creating a room never starts work. `dispatch` and `launch` may start billable
work, so dispatch only once the [task specification](brief-template.md) says what you want done.
Task directories live outside the repository. `ork horde --preset bug-court` (or `scout-swarm`,
`heavy-trifecta`) opens a coordinator with a queued preset team. Add `--json` to create the roster
without starting a conversation. `ork horde --attach-room ID --view` shows a live view.

For concurrent implementation, give each writing member a checkout with
`ork hall worktree --room ID --member MEMBER`. Set the task spec's `repository_root` to the printed
path, then dispatch that member; its runner lease applies to its own checkout. Reviewing and
integrating each result remains the conductor's job, and `patch-race` remains unsupported in a room.
After reviewing and recording `accept`, commit the result into the smelter queue with
`ork hall integrate --room ID --member MEMBER --message "feat(scope): subject"`. Recording `accept`
alone never commits. The result is queued for the branch the worktree was created from (override
with `--target BRANCH`); when that is not `main`, run the queue for it with
`ork smelter run --target BRANCH`.

A room shows its own checkout, its conductor's subagents and workers recorded on its members. Other
worktrees in the repository are separate from that room. The peer mailbox's `peers` and
`board --view status` commands show every session in the repository.

For a model native to the conductor, add `--transport native`: it returns a reservation for the
conductor's own agent tools instead of starting a CLI session.

An executor run stops after the runner's default 15 minutes (30 for codex). For a longer run, give the task enough
time with `init-task --time-budget DURATION` (default `1h`), then pass `dispatch --timeout DURATION`
(or `"timeout"` on a launch-plan member). The coordinator refuses a timeout longer than the task's
remaining time instead of shortening it; `ork hall extend-task --task-dir DIR --add 30m --reason TEXT`
adds time to an existing task. A native dispatch takes no `--timeout`; it ends at the
task deadline. See [coordinator.md](coordinator.md#initialize-and-dispatch).

```sh
ork hall init-task --task-spec /absolute/task-spec.json \
  --task-dir /absolute/tasks/long-read --host claude --time-budget 2h
ork hall dispatch --room cache-review --member flash-1 \
  --task-dir /absolute/tasks/long-read --kind investigation --timeout 25m
```

An implementation dispatch takes the runner's gates and
[auto-correct rounds](runner.md#auto-correct-rounds): `--verify-command CMD` (repeatable),
`--auto-correct N` (0 to 2) and `--protect-path PATH` (repeatable), or `"verifyCommands"`,
`"autoCorrect"` and `"protectPaths"` on a launch-plan member. When a gate fails, the runner resumes the
same worker session up to N times before it reports.

Add members with `ork rooms add --room cache-review --team "agy:flash"`. Each member has one current dispatch
intent; add another member for an independent session. Retrying a dispatch reuses its stored request ID, even
after a lost response. Changing its task, kind, transport, timeout, gates, protect paths, rounds,
role or folder is rejected.
When the coordinator refuses a dispatch and records no run for it, nothing launched: the intent is
cleared, the error stays on the member, and the member can be dispatched again.

Use `dispatch --kind continue --task-spec /absolute/next.json --request-id phase-2` with the
member's existing `--task-dir` for another bounded task in its session. The new spec supplies its
objective, scope and acceptance; engine, model, effort, transport, session and default timeout carry
over. The previous run must be finished and reviewed, with an audited session ID. A refused continue
restores the previous binding; retry an uncertain dispatch with the same request ID and spec.

Continues default to 3 per member. Set `--max-continues N` on `init-task` or the first dispatch, or
`max_continues` in the initial spec (0–6; hard ceiling 6). Later runs cannot raise it. Continues also
consume the task's invocation allowance and deadline; use `init-task --invocation-allowance N` for
more total invocations. The one-correction allowance stays separate: send it with
`dispatch --kind correction --evidence FILE` (see [Send a correction](swarm.md#send-a-correction)).

A script that drives workers can show its own row in the Swarm View, with no reserved member. After
the room exists, run these from the room's folder (the first from this skill directory's path):

```sh
python3 scripts/run_agent.py mailbox focus --session wave-12 --harness unknown --text "Wave 12 driver"
ork progress --session wave-12 --goal "Wave 12" --task "Verifier B phase 2" --stage working
```

The row lasts as long as the process that ran `focus`, and its status follows the reported stage.

`ork rooms launch --room cache-review --plan /absolute/plan.json` dispatches a batch and stops at the
first error; retry the same plan to recover recorded requests (add `--allow-credits` on `dispatch`, or
`"allowCredits": true` on a launch-plan member together with `ork rooms launch ... --allow-credits`,
only with the user's explicit permission for Codex credit spend; `--allow-credits` on `launch` requires
a plan member with `"allowCredits": true`, it is not inherited by `continue`, and team rooms also
require appointment `--allow-credits`):

```json
{
  "members": [
    { "id": "haiku-1", "taskDir": "/absolute/tasks/cache-review", "kind": "investigation" },
    { "id": "flash-1", "taskDir": "/absolute/tasks/long-read", "timeout": "25m" }
  ]
}
```

## Collect results

`ork rooms show --room cache-review --json` reports each member's status from its latest coordinator run,
with earlier runs in `runHistory` and the same task record.
`ork rooms recover --room cache-review` collects results through the coordinator. Finished work shows
as `review` until the coordinator records its verdict; a worker going idle never accepts a task.

To record which interactive agent plays a member, bind its native session ID:
`ork rooms bind --room cache-review --member conductor --engine codex --session SESSION_ID`.
The binding records room membership. To make a user-appointed coordinator visible to room members
in peer mail, use [the coordinator announcement](mailbox.md#coordinator-role-in-peer-mail).

A room created with `--authority TEAM` runs only that team's tasks (`init-task --authority TEAM`), shows
the team's lead and generation, and its `init-task`, `dispatch`, `launch` and `recover` need
`--lead-session` and `--lead-generation`. See
[coordinator.md](coordinator.md#team-lead-and-succession).

Closing a view never cancels work; the coordinator's cancellation stops workers.

## History, archive and cancel

A room is `active`, `archived` or `cancelled`. A room without the field is active; age never
archives it. Every state keeps its members, dispatch bindings and receipts.

| Command                                     | Effect                                                                                                                      |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `ork rooms list [--all]`                    | Active rooms; `--all` adds history.                                                                                         |
| `ork rooms history` / `search --query TEXT` | Read-only stored history. No coordinator or model call.                                                                     |
| `ork rooms reopen-view --room ID`           | Read-only snapshot and the view command (`ork horde --attach-room ID --view`). Resumes and launches nothing.                |
| `ork rooms archive --room ID` / `clear`     | Closes new dispatch, leads and members. Running workers stay owned and observable; late results return to their assignment. |
| `ork rooms start-fresh`                     | Archives the checkout's current room and opens an empty one. The new room adopts none of the old workers.                   |
| `ork rooms reactivate --room ID`            | Explicit resume of an archived room after checking team authority and that no other active room owns the coordinator.       |
| `ork rooms cancel --room ID [--member ID]`  | Abandons owned executor runs through the coordinator. A native run's interruption is recorded `uncertain`.                  |

Archive output lists running and unreviewed workers with the command that returns to them.
Repeating archive keeps the first archive time. A cancelled room cannot be reactivated, and a
cancelled assignment never turns back into a queued one. Session discovery and hook adoption skip
archived and cancelled rooms, and the mailbox's 7-day prune keeps them.

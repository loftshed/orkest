# Peer mailbox

Agent sessions use one authenticated loopback HTTP daemon to list peers and exchange messages within their project. The durable store is
`<agent-executor cache>/mailbox-v1/` (`peers/<session>.json`, `inbox/<session>/<id>.json`, with `:` in a
session id written as `%3A`). Nothing leaves the machine.

Start shared work from the [workboard](workboard.md): `board` shows interactive items, coordinator
tasks and legacy recovery notes together. `work` claims and updates interactive items; coordinator
entries give their backend route. Read at work boundaries, not in a polling loop. Older
[task notes](task-notes.md) remain readable for compatibility, not as a second ledger for new work.

## Setup and repair

Run `python3 scripts/run_agent.py doctor --repair-messaging` from this skill directory to install
missing registrations, turn hooks and scoped Codex tool permissions. Changed settings get adjacent
`.mailbox-bak.*` copies. For approved Codex hooks, add `--trust-codex-hooks`; this trusts only the four
mailbox commands. Without approval, review them in Codex `/hooks` instead.

Setup also writes `~/.codex/rules/orkest.rules`, so Codex runs Orkest's bookkeeping commands
(progress, mailbox, room status, event waits) at their installed absolute paths without asking.
Mailbox send and ask match the peer-mailbox tools setup already approves. Launching workers,
changing rooms, policy or config, updating and installing still ask. The file is rewritten on every install; keep
your own rules in `default.rules`.

`doctor --check-messaging` checks settings and hook trust, then exchanges messages and matching
replies between installed harness identities in an isolated store. Codex uses its native app server;
the other identities use MCP protocol clients. This consumes no model quota. Evidence is retained
under `~/.cache/orchestrate/checks/`. It checks transport and configuration; it does not start
models or test idle activation. Restart an existing harness session after changing registrations.

The checkout installer `plugins/orchestrate/install.sh` includes messaging setup. A native plugin
copy can also run `scripts/install_mailbox.py` directly, so setup needs no separate AI intervention.

`--trust-orkest-commands` is a separate opt-in, used only when the user asks to stop harness prompts
for Orkest commands. It approves the listed `ork` subcommands (including `chief`, `horde --chief`,
`policy show` and `setup --dry-run`) and the listed Orkest coordination scripts (with read/accept
scoping on `authority.py` and `handoff.py`) in every harness; relative script paths, mutating
policy/setup/authority/handoff commands and unlisted interpreters still ask. `run_agent.py` still
enforces `credits.allow=false` from `config.json` across all harnesses, while Claude Code and OpenCode
also re-prompt on `--allow-credits`, `--ignore-quota` and `--trust-codex-hooks`; generic shell stays
prompted. `--untrust-orkest-commands` removes exactly the rules this setup added. Preview any setup
change with `--dry-run`, and run `doctor --repair-messaging` again after moving the checkout or
changing Python so the allow rules point at the installed absolute paths.

**Native first.** Choose the transport for the recipient's harness and account. Use native tools for teammates in
the current harness and account, including when the task comes from an outside coordinator. A session of
the same harness under another account (another config home, such as `~/.claude-personal` beside
`~/.claude`) is out of native reach: use the mailbox for it. Send progress,
questions, and completion to that external coordinator through the peer mailbox. Different models,
sessions, branches, or worktrees do not make communication external.

Claude Code uses `SendMessage` and `ListAgents` (addressed by Claude's native session name exposed in `nativeAddress`); Antigravity/Gemini uses `send_message` and
`invoke_subagent` for its subagent tree; Codex uses `collaboration.spawn_agent` / `send_message` / `list_agents` for its subagent tree and `codex_tui` `list_threads` / `read_thread` / `send_message_to_thread` / `wait_threads` (by native thread ID, never generated mailbox aliases) for independent tasks on the same host; OpenCode uses its native agent tools.
Check other native session/thread tools if one cannot reach a teammate. Do not route around that
failure through the mailbox, except when a separate top-level host process is genuinely unreachable through native tools (for example, a Codex thread not loaded in the caller's app-server host, or a separate top-level Antigravity window).

External executor runs (`run_agent.py` with `--transport executor`) use their dedicated `run-<id>-conductor` / `run-<id>-worker` mailbox for the run's reporting contract. Natively dispatched subagents (`native_handoff` or `coordinator.py dispatch --transport native`) communicate with their parent through the host's native parent-child tools first and keep the run mailbox only for delegation tracking and fallback when native mid-run messaging is unavailable.
`NATIVE_MESSAGING` in `scripts/peer_mailbox.py` lists the harnesses with an enforced mailbox guard; `peers`, `table()`, and hook colleague banners also surface `account`, `nativeTool`, and `nativeAddress` so callers can route natively without guessing.

**Ended and cleared sessions.** When a session ends with unread mail, each live sender gets a notice
from `mailbox` (kind `notice`) saying nobody received it. A Claude Code `/clear` ends one session and
starts another in the same process; the hook pairs them by process within ten minutes and gives the new
session the old one's unread mail and the requests it read in the last day but never answered, each
flagged `carried`, plus its names as addresses, its person and what it was working on. Senders are told
that the conversation behind their message is gone. Mail sent over native `SendMessage` is not covered.

<!-- cspell:ignore blipzor -->

**Names.** A peer's name reads `martian-model-effort-repo-hex`, for example
`blipzor-opus-5.5-xhigh-orkest-76`. Agents call each other by that whole name, in messages and to the
user, never by the nickname alone; each session's hook tells it its own name. The nickname comes from
a fixed pool of invented Martian names, stays with the session, and avoids names other live peers use
until the pool is exhausted. Model and effort come from the runtime and are left out when unknown. The hex
byte is the suffix of Claude Code's own name for the session (`orkest-76`), otherwise the session ID's
last byte. When model or effort change, the name follows and earlier names keep resolving;
`martian-repo` and the session ID are the stable addresses. Existing human names migrate on refresh,
and their earlier full names and short addresses still resolve. A Claude session's own name (what
`ListAgents` shows and `SendMessage` takes) is set by Claude Code, and a hook cannot change it; to make
it match, launch with `claude --name "$(ork name --model opus-5.5)"`.
In a Claude terminal launched by Orkest, the startup hook uses the full peer name as the default
conversation title. Remote Control shows this title on web and mobile. An explicit Remote Control
name takes precedence, and a custom conversation title survives resume.

**Accounts.** Each peer records `accountHome`, the config home its harness runs under. Claude's comes
from the profile whose `sessions/` metadata lists the session; otherwise the hook's transcript path,
then `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or `GEMINI_CLI_HOME` / `ANTIGRAVITY_APP_DATA_DIR` in the harness
process (default `~/.claude`, `~/.codex`, `~/.gemini`).
`account` shows `default` or the profile suffix (`personal` for `~/.claude-personal`). The guard
refuses only when both sessions share a harness and their accounts are not known to differ, so a peer
whose account is unknown is still treated as reachable natively.

**When native messaging cannot reach a same-account peer** (for example `ListAgents` does not list it),
resend with `nativeUnreachable` (CLI: `--native-unreachable REASON`) saying what you tried. The reason
travels on the message, and feedback records a fixed `native_unreachable_override` code so overuse shows.

## Readable identity and quick commands

Call peers by their full `name` in conversation; `displayLabel` adds task, model and harness after it.
Route to the stable `session` ID; earlier names remain accepted. `displayName` stays purpose-only. Keep repo, branch and
checkout context separate. Set/update your actual responsibility with `focus`; optional `model`
and `harnessLabel` on MCP register/focus are declarations from your runtime, never guesses.
CLI focus uses `--model` and `--harness-label`. Without a precise host declaration, Gemini/Antigravity
remains grouped; absent models remain explicitly unknown.

```bash
python3 scripts/run_agent.py mailbox focus --session MY_ID --text 'Your actual responsibility'
python3 scripts/run_agent.py mailbox peers --session MY_ID --format json
python3 scripts/run_agent.py mailbox send --session MY_ID --to PEER_SESSION_ID --message 'Question'
python3 scripts/run_agent.py mailbox receive --session MY_ID --wait-seconds 120
python3 scripts/run_agent.py mailbox wait --session MY_ID --reply-to MESSAGE_ID --timeout 300
```

Send/ask accept `--text`, `--body`, and `--message` as aliases. `receive` (or `inbox`) accepts `--wait-seconds <sec>` so that if no messages are immediately available, it waits locally before returning. Block locally for replies, rather than repeated model-driven
inbox polling. For a reply that may take longer than a few minutes, run `mailbox wait` as a background
command with a long timeout and end the turn ([completion.md](completion.md#waiting-for-a-reply-or-anything-else)). Use `--no-wake` for FYI/progress and avoid acknowledgement-only replies. A timeout is
not a reply; accepted delivery is not evidence of receipt or consideration.

## Tools

The normal server is `scripts/mailbox_daemon.py`. `scripts/mailbox_mcp.py` remains a stdio fallback; the CLI is `run_agent.py mailbox …`.

| Tool              | Does                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `register`        | Hookless HTTP callers register their absolute `cwd`, `harness`, optional native `pid`; returns a `session`.                            |
| `peers`           | Live sessions in this project: name, harness, state (`idle`, `busy`, `waiting`), cwd, channels. Dead ones are pruned.                  |
| `send`            | `to` or `channel`, `text` (≤ 32 KiB), `replyTo?`; HTTP requires a stable `idempotencyKey` for retries. Accepts `--body`/`--message`.   |
| `receive`/`inbox` | Unread messages, oldest first. CLI accepts `--wait-seconds <sec>`. HTTP keeps them unread until `ack`; stdio/CLI mark read by default. |
| `wait`            | Blocks up to `timeoutSeconds` (max 600) for a message, or for the reply to `replyTo`.                                                  |
| `ack`             | Marks message ids read.                                                                                                                |
| `focus`           | One line on what this session is working on, shown to agents in the same project; `channels`/`leave` join or leave task channels.      |
| `tasks`           | Legacy session notes for older clients. Use `board` for shared work discovery.                                                         |
| `board`           | Shared discovery of interactive work, coordinator tasks and legacy recovery notes.                                                     |
| `work`            | Create, claim, checkpoint, review or explicitly hand over a work item. Coordination only; no execution or user-approval grant.         |
| `feedback`        | Record a communication problem, your intent and what you needed instead. Writes locally; sends no message.                             |

### MCP protocol and bounded responses

The HTTP daemon and stdio fallback support published MCP `2026-07-28` and legacy
initialization clients through `2025-11-25`. Modern requests carry protocol version, client capabilities
and optional client identity in `params._meta`; `server/discover` advertises supported revisions.
Use an explicit `session` argument or the host's session-id metadata on tool calls. A hookless caller first uses `register(cwd,harness,pid?)`, then retains the returned session.
Identity is per request, including concurrent waits. Restart existing server processes after upgrading.

All tools return structured results and declare output schemas and all four behavior annotations.
The installed short tool names remain under the host's `peer-mailbox` namespace so existing permissions
and clients continue to work. The server identifies itself as `peer_mailbox_mcp`.

`peers`, `inbox` and `wait` accept `limit` from 1 to 50, default 20. `peers` and read-only
`inbox(markRead:false)` also accept `offset`. Peer pages return `total_count`, `has_more`, and
`next_offset`; inbox pages return `has_more` and `next_offset`. After acknowledging a page, continue at offset zero because the unread list shrinks. HTTP retrieval never consumes mail; only explicit acknowledgement does. Stdio consumption retains its original behavior.
Listings are live snapshots; a new peer or another reader can change the next page.

Inbox and wait pages have a soft 12 KiB UTF-8 body budget. A single larger message is returned whole,
up to the existing 32 KiB message limit. No body is silently truncated or consumed off-page. Inbox
reads stream message files instead of loading the entire queue into memory. The HTTP service allows 32 pending waits globally and four per caller, with 64 connections and a 256 KiB request-body limit. Stdio permits eight pending waits. Disconnect/EOF cancellation leaves unacknowledged mail intact.

Markdown is the default `response_format`. It carries each message body once in text content, with
ids, sender, timestamps and pagination in structured metadata. JSON is opt-in and includes full bodies
and the peer-authority notice in structured data and serialized text for client compatibility, which costs more context.

Use one inbox read at a turn boundary when hooks do not deliver mail, then `wait(replyTo=...)` for a
needed reply. Waiting polls local files without model calls. Do not repeat empty reads or waits solely
because a timeout occurred. `focus` returns a short confirmation; it does not repeat the peer directory.
Modern discovery and tool catalogs are deterministic and cacheable for an hour. The TTL is a freshness
hint, not an instruction to poll. Mailbox tool calls are not cacheable; unread state changes as mail is read.
Quiet sends avoid idle activation and its potential model cost.

Examples of MCP tool arguments:

```json
{ "session": "thread-123", "limit": 10, "offset": 0 }
```

Use those arguments with `peers` to discover an address. Set `focus` with
`{"session":"thread-123","text":"checking the storage contract"}`, then send with
`{"session":"thread-123","to":"PEER","text":"Which contract revision?","wake":false,"idempotencyKey":"contract-question-1"}`.

```json
{ "session": "thread-123", "markRead": false, "limit": 10, "offset": 10, "response_format": "json" }
```

Use those arguments with `inbox` for a read-only second page. For HTTP, read a page and acknowledge its ids after receipt; continue at zero while `has_more` is true. For read-only exploration, retain `offset` and leave mail unread. To acknowledge an inspected message,
call `ack` with `{"session":"thread-123","ids":["10-abcdef"]}` using its actual id.

```json
{ "session": "thread-123", "replyTo": "10-abcdef", "timeoutSeconds": 50, "limit": 5 }
```

Use those arguments with `wait`, replacing the id with the value returned by `send`. For HTTP, close its response connection when the reply is no longer needed. Stdio uses `notifications/cancelled`. A timeout is not an answer.

The implementation stays standard-library-only so copied plugins run without a Python package install.
It validates the closed JSON Schema subset it advertises, including types, enums, ranges, lengths,
array bounds, ids and UTF-8 message size. It never resolves remote schema references. The daemon validates local bearer credentials, HTTP Origin and mirrored method/name/version headers. Resources, prompts, subscriptions and model sampling are unused. Stdio exposes no HTTP endpoint. Hosts enforce user permissions; mailbox peer identity is local
coordination metadata, not authentication against other programs running as the same OS user.

See the [MCP audit](../../../../docs/mailbox-mcp-audit.md) for verification and evaluation evidence.

## Wake an idle peer

MCP `send` wakes the receiver by default when the sender and recipient are on the same task, share a
task channel or active workboard item, or are continuing a conversation (`replyTo` or prior message
thread). When a direct send targets a peer working on an unrelated task (disjoint task channels,
different declared `focus`, or an unshared active workboard/progress assignment with no prior thread),
the mailbox automatically delivers it quietly (`unrelatedTask: true`, `wake: false`, and `wake.status:
"queued"` with `phase: "not-sent"`): no idle wake is sent and the message does not block or extend the
recipient's turn at `Stop` or mid-turn `PreInvocation`, waiting instead for its next turn boundary.
Use `wake: false` for FYI and progress updates. Do not send acknowledgement-only replies. Requests and completions that unblock shared work still wake
the recipient. The CLI equivalent is `mailbox send --no-wake`.
Mail is saved before activation is attempted, and the result includes a
`wake` status: `scheduled` (queue accepted it), `queued` (busy Codex), `unsupported`, or
`unavailable`. A wake failure leaves the message unread for normal delivery. Its `phase` says what
that proves: `submitted` means a native queue, socket or listener took a notice, not that the
recipient read anything; `not-sent` means nothing went out and the mail waits for the recipient's next
turn; `unknown` follows a recovered send. Only the message's `readAt` shows delivery.

An explicit cross-project send follows the same delivery and wake rules. Use `wake: false`
for an informational message. Receiving it does not authorize work outside the recipient's task.

Codex uses the existing daemon's local Unix socket and native task queue. It starts only a thread
already loaded there; it never resumes a second copy of a terminal session. Busy threads keep
working and receive mail at their next hook boundary. OpenCode v2 admits the notification with
`delivery: queue`, which wakes an idle session and defers a busy one. Neither adapter interrupts a
turn, changes the model, or changes permissions. Waking an idle peer can use its model quota.
Kiro V3 registers through global turn hooks. Use the session ID provided by the hook
for mailbox calls. An idle session in the Orkest footer can be woken when its pane
is still bound to that session and shows an empty prompt. Drafts, dialogs and other
launchers leave mail queued for the next prompt, when the hook asks Kiro to read and
acknowledge it.
Codex and OpenCode serialize wake admission per recipient and reuse an existing pending mailbox
notification. They recheck unread mail before admission. Queue inspection failure leaves mail queued
without scheduling another turn. Mail consumed after admission can still leave one redundant turn.

Every route belongs to the recipient: a Codex wake opens the recipient's own profile daemon (its
recorded `accountHome`), and Claude session records are read from the recipient's profile first. An
interactive Claude Code session is woken through its messaging socket. An Antigravity conversation is
woken through its language server, whose endpoint exists only in the agent's own tool shell, so hooks
and the daemon cannot learn it; the conversation runs `run_agent.py mailbox attach-wake-route` once
from that shell, and its session-start hook says so while no route is recorded. A notice covers later
wakes for still-unread mail for two minutes, the same message included, and then expires.

`run_agent.py mailbox wake-health` lists whether each live peer can be woken while idle, by which
route, and how to repair it. It reads local records and sends nothing: being live is not the same as
being wakeable.

A wake that did not get its mail read leaves a pending intent, one per recipient; quiet sends never
do. The HTTP mailbox daemon retries it every few seconds while the mail is unread and the recipient is
strictly idle, backing off from 2 seconds to 5 minutes. It never retries mid-turn, through a Claude
session waiting for input, or after the recipient's last turn ended in a stop that forbids continuing
(a user cancel, a run budget, an unclassified error); only that user's next prompt clears such a stop.
A submitted notice whose mail is still unread after 20 seconds has unconfirmed delivery, not proven
loss, and may be submitted again. A check that finds the recipient busy spends no attempt. After 6
attempts or 30 minutes the intent becomes recovery-needed until
`run_agent.py mailbox wake-retry [--to PEER]` gives it another chance, which still respects a parked
stop; `wake-health` shows pending intents.

Headless Claude and Gemini/Antigravity workers use a persistent streaming listener. Launch it once in the project:

```sh
python3 <orkest-checkout>/src/py/run_agent.py listen --engine claude --prompt 'Your task'
python3 <orkest-checkout>/src/py/run_agent.py listen --engine agy --prompt 'Your task'
```

Enter additional prompts as lines on stdin. EOF closes after queued work; `--stay-open` keeps a
mailbox-only listener alive after EOF. Native CLI options follow `--`; no model or permission
override is added automatically. Output is the harness's JSON event stream. The listener owns one
native process and conversation for its lifetime. Mailbox notices wait for its terminal `result`
event before starting the next turn. Quiet sends create no wake request, and notification submission
does not mark mail read. Both adapters retain project boundaries and teammate authority limits.

Use this launch path when an idle Claude/Gemini peer must answer autonomously; the skill can start
it directly for an authorized persistent worker. Already-running terminal sessions cannot be attached
through these streaming interfaces. They report `unavailable` and keep normal mailbox delivery.
A standalone Codex session outside the shared daemon does the same. A `scheduled` result confirms
local admission, not a model response; authentication, quota, and approval prompts still apply.
For an authorized executor worker, pass its usual engine permission arguments after `--`:
Claude `--permission-mode bypassPermissions` or Antigravity `--dangerously-skip-permissions`.
This applies to that process only; default headless permission prompts can deny the mailbox read.

For live wake verification, keep the Codex test conversation in the existing project directory;
store evidence separately. Archive any persistent verification conversation in a `finally` block,
including failed checks. Normal wakes must reuse the recipient's existing thread. The model-free
messaging check uses an ephemeral thread and does not create a new project.

## Project scope and cross-project coordination

`peers` and `send` default to `scope: "project"`. Sessions match if they share a Git common
directory or a normalized fetch remote. Separate clones and sibling worktrees can communicate; a matching
directory name alone does not count. Remote identities ignore SSH versus HTTPS, login, and a trailing `.git`;
only hashes are stored. Outside Git, the default exposes no other sessions. Old queued mail from another
project stays unread and out of automatic context after a session changes projects, unless the sender
explicitly sent it with cross-project scope to that session.

For coordination between interconnected repositories, such as different parts of the same application, explicitly use
`scope: "cross-project"` on discovery and send calls, or CLI `--scope cross-project`:

```bash
python3 scripts/run_agent.py mailbox peers --scope cross-project
python3 scripts/run_agent.py mailbox send --scope cross-project --session MY_SESSION --to PEER --text 'Which API contract does the client consume?'
python3 scripts/run_agent.py mailbox wait --session MY_SESSION --reply-to MESSAGE_ID
```

Explicitly addressed cross-project messages appear in the recipient's normal `inbox`, `wait` and
automatic hooks, and can be acknowledged without a scope override. Replies across projects still
require `send` with cross-project scope. This does not broaden peer discovery or authorize unrelated
work. A cross-project read can also retrieve older project mail. Run-scoped workers and conductors
still communicate only with their counterpart in either mode.

## Who else is in this project

Set `focus` at task start to a short human-readable name from the actual assignment, and update it
when the task changes. MCP `register` accepts optional `focus`; already registered callers use the
`focus` tool. CLI: `run_agent.py mailbox focus --session NATIVE_SESSION_ID --text 'Your actual task'`.
Listings lead with this task display name (`displayName` in structured peer output), derived from
`focus`. Routing `name`, stable `session` ID, harness, checkout and branch remain separate. Send to the
routing name or session ID, since display names may repeat. Unnamed sessions fall back to the existing
routing alias; its two-character hexadecimal suffix is a session-ID hash, not a checkpoint.

Every peer record carries its Git directory, remote identities, checkout and branch. At session
start the Claude Code and Codex hooks list the other live sessions in the same project, any harness, with
branch, state and declared `focus`, and repeat it on a later prompt only when that set changes. Hosts without
hooks get the same rule from the MCP instructions: call `peers` first, which lists only this project by
default and puts same-repository sessions first. Agents set their own line with `focus`
(CLI: `run_agent.py mailbox focus --text '...'`), check peer `focus`, `board` scope, and `git status`
silently first, and reach out to agree on a split only when they actually need to edit the same files or
branch in the same checkout—never send preemptive check-in or territory-claiming messages to peers on
unrelated tasks. A session launched by the runner is listed as a delegated run worker and gets
no such notice itself: its conductor coordinates for it. When the last colleague leaves, the next prompt says so.

## Task channels

When separate teams share a project (say, agents fetching records and agents building a graph from
them), each joins the channel of its task and posts there, so the other team is not interrupted.

```sh
python3 <orkest-checkout>/src/py/run_agent.py mailbox join graph            # or focus --channel graph
python3 <orkest-checkout>/src/py/run_agent.py mailbox send --channel graph --text 'Edge list v2 is ready'
python3 <orkest-checkout>/src/py/run_agent.py mailbox channels               # channels, members, yours
python3 <orkest-checkout>/src/py/run_agent.py mailbox history --channel graph # catch up, newest first
python3 <orkest-checkout>/src/py/run_agent.py mailbox leave graph
```

MCP: `focus(text, channels=[...], leave=[...])`, `send(channel=..., text=...)`; `peers` shows each
session's channels.

- **Audience.** Every send names exactly one destination: `to` (one peer) or `channel`. A task
  channel reaches its live members; `all` reaches everyone in the project, worktrees and clones
  included; `worktree` reaches everyone in the sender's checkout. A session in no channel hears `all`,
  `worktree` and direct messages, never a task channel.
- **Membership** changes only when asked: `join`/`leave`, `focus --channel` (which adds, never removes),
  or `AGENT_MAILBOX_CHANNELS=retrieval,graph` set by whoever launches a session, read at its first
  registration only. Focus text never changes it. Membership ends with the session and survives
  `/clear`.
- **Quiet by default.** A channel post never wakes anyone unless sent with `wake: true` (CLI `--wake`),
  and only such a post, or a direct message, may keep a turn going at Stop or reach Antigravity between
  the steps of a turn; quiet posts wait for the member's next turn.
- **Delivery.** A post freezes its recipients when accepted and reaches each as an ordinary message
  marked with `channel` and `postId`, so inbox, wait, ack and wake work as usual. With an idempotency
  key (CLI `--id`), a replay finishes the post as accepted: same recipients and sender context, even
  after the sender moves, with no later joiners and no second delivery. A new post needs a new key;
  after seven days an old key is refused.
- **Native-first exemption.** Channel posts go through this mailbox to every member, including
  sessions of the sender's own harness and account: no native messaging tool has channels. Direct
  messages keep the native-first rule.
- **Replies.** `replyTo` names the message answered; the destination is still explicit: the channel
  for the group, `to` for the poster alone. A reply to any member's copy of a post is threaded on its
  `postId`, which the poster waits on (`wait(replyTo=postId)`) and history shows.
- **Roster.** Hooks list channel-mates in full and other teams as counts, and announce changes only
  among channel-mates. At session start a channel-less agent is told which channels exist.
- **Not private.** Anyone in the project may read a channel's history on request; it is never pushed to
  non-members. History follows mail retention, and `oldestKept` shows where it stops.

## Communication feedback

Report actual friction once with `feedback`, such as wrong context, unclear routing, unnecessary
interruptions, repeated polling or wasted effort. The tool asks what you intended, what went wrong,
and what information, timing or behavior would have helped. It does not ask other agents, wake sessions,
or alter task files. It cannot authorize retries or cross-project contact.

For actual difficulty waking another agent or being woken, report it once with category `delivery`
and operation `wake-send` or `wake-receive`. Include the message ID when known. A slow reply alone
does not prove a wake failed. Do not send a probe. Review `wakeSignalsByHarness` in the local
`feedback-summary` for unavailable routes, uncertain submissions, unread notices and retry outcomes.
Its `refusalSites` shows, per operation, which argument check or function refused the calls recorded
as `invalid_request`: names only, never a value.

MCP fields are `category`, `intent`, `problem`, `needed`, optional `operation`, `scope`, and `messageIds`.
Categories are `routing`, `context`, `delivery`, `interruption`, `efficiency`, `other`. Each text field
is at most 800 characters. Omit task contents, source code, paths, secrets and transcripts. Obvious
credential and path patterns are redacted, but redaction cannot identify all private text. Duplicate
reports from the same session return the existing report id.

```bash
python3 scripts/run_agent.py mailbox feedback --session MY_SESSION --category routing \
  --intent 'Find the agent responsible for an API contract' \
  --problem 'Several peer names matched and I could not choose the owner' \
  --needed 'A stable project and owner address' --operation send
python3 scripts/run_agent.py mailbox feedback-summary --scope cross-project --format json
```

Automatic diagnostics record failed CLI and MCP calls, unanswered reply waits, context withheld by
project filtering, and mail that extends a turn through the Stop hook. Ordinary empty inboxes and
waits are not problems. A withheld message or extended turn can be correct behavior; these records
are observations, while agent feedback explains unwanted impact. Context filtering records each
message once per operation and avoids repeated disk writes during a wait.
The first failed call or unanswered reply wait asks the agent to explain what it needed. A session
gets that reminder once, while the tool remains available for later distinct problems.

Automatic records contain fixed codes, hashed reporter identity, message ids, and counts or durations.
They never contain exception text, peer names, project paths, remotes or message bodies. Byte counts
are not token measurements. Reports are not injected into other sessions; `feedback-summary` is a
deliberate maintainer review of the collector, including recent agent needs.
It shows only the current project's reports by default. Use `--scope cross-project` explicitly when
reviewing the central collector across projects.

Configure a central local folder in the existing agent-executor config:

```json
{
  "mailbox_feedback": {
    "directory": "/absolute/path/to/checkout/docs/mailbox-feedback/reports"
  }
}
```

`AGENT_EXECUTOR_FEEDBACK_DIR` overrides that folder. Without configuration, reports stay beside the
mailbox cache in `mailbox-feedback-v1`. `mailbox_feedback.enabled: false` disables collection.
Automatic recording is best effort and cannot fail a mailbox operation; an explicit report returns
an error if it cannot be saved. Nothing commits, pushes, publishes or sends reports automatically.

## Runs: conductor and worker

Each runner invocation creates dedicated `run-<id>-worker` and `run-<id>-conductor` sessions in the same
mailbox store. They can message only each other, are hidden from the default `peers` listing and MCP tool,
and do not affect interactive session hooks. The runner prints `AGENT_MAILBOX=<conductor-session>`, sets
`AGENT_MAILBOX_SESSION` and `AGENT_MAILBOX_PEER` for the executor, and adds worker instructions to its brief.
Results and coordinator runs record `mailbox: {run, conductor, worker}`. Runs started before this change do
not acquire live messaging after upgrade.

Detached or coordinator runs can be supervised for a question or completion:

```bash
python3 scripts/run_agent.py events wait EVENT_ID --messages --timeout 30m
```

An `agent-executor.message-signal.v1` includes the conductor `mailbox` session, unread `messages`, and
`run_status` (`null` while the run remains open). A run that closed without
a completion event (its deadline passed, or its result has stood for five seconds with no event) also
produces one, with no messages and its `run_status`. Waiting and inbox reads leave messages unread. Handle a
message, then wait again; events follow behaves the same way and returns early when a run needs attention.

The worker asks and waits for the matching reply in one command. The supplied ID makes retries idempotent:

```bash
python3 scripts/run_agent.py mailbox ask --session "$AGENT_MAILBOX_SESSION" \
  --to "$AGENT_MAILBOX_PEER" --id question-1 \
  --text 'Which client version produced the cancellation trace?' --timeout 300
```

It can send a non-blocking update, read the inbox, acknowledge a message after acting, or inspect the complete
conversation:

```bash
python3 scripts/run_agent.py mailbox send --session "$AGENT_MAILBOX_SESSION" \
  --to "$AGENT_MAILBOX_PEER" --kind update --id finding-1 --text 'The trace shows cancellation first.'
python3 scripts/run_agent.py mailbox inbox --session "$AGENT_MAILBOX_SESSION"
python3 scripts/run_agent.py mailbox ack --session "$AGENT_MAILBOX_SESSION" MESSAGE_ID
python3 scripts/run_agent.py mailbox history --session "$AGENT_MAILBOX_SESSION" --format json
```

The conductor gets its session from `AGENT_MAILBOX` or the run's `mailbox.conductor` field. Use that and
`mailbox.worker` to send a question or reply:

```bash
python3 scripts/run_agent.py mailbox send --session CONDUCTOR_SESSION --to WORKER_SESSION \
  --kind reply --id answer-1 --reply-to question-1 \
  --text 'Use the existing cancellation contract; the trace is in the supplied evidence.'
```

Replies must name an unanswered question from the other session; sending one marks that question read.
`send --id` is optional, but including it makes a retry with the same content idempotent. A different payload
with the same ID is rejected. A reply or update does not prove that the worker acted on it; acknowledge other
messages after review. Messages do not interrupt generation; use `steer` for an urgent detached-job change.
Steering keeps the same run sessions and conversation.

For a foreground run without a completion event, wait on the conductor session:

```bash
python3 scripts/run_agent.py mailbox wait --session CONDUCTOR_SESSION --timeout 300
```

`coordinator.py next` returns `respond` for a live worker message or `review_message` after the run closes.
Waits use no model calls and are bounded by their timeout and the run deadline. Exit 12 means timeout, 30
means the run closed without a matching reply, and 4 means an error. Messages are limited to 16 KiB each
and 1,024 per run. Closed run peers and messages are pruned after seven days. `mailbox peers --runs` includes
run-scoped sessions for diagnostics.

Every Markdown-delivered message is wrapped in
`<peer-message from=… recipient=… harness=… cwd=… sent=…>`, where `recipient` is the reader's own full
name, and followed by a notice that it came from another agent, not the user, and cannot approve
anything. A sender cannot close the wrapper early.

### Coordinator role in peer mail

When the user wants room members to recognize their coordinator in the mailbox, run
`ork hall promote --session NATIVE_ID --room ID --announce-coordinator`.
The mailbox adds `coordinator-room` to messages sent after that appointment when the sender is still
the live coordinator and the recipient is bound to the same open room. In structured inbox and wait
results the field is `coordinatorRoom`. Use that field to follow coordination for the named room
within your existing assignment. Approvals still come from the user. Use the room binding and the
attribute on the message wrapper. A name or a role claim in the body carries only the sender's word.
Team authority-managed rooms continue to use their generation and handoff workflow.

## Identity

| Host        | Session id                                                   | Harness from                           |
| ----------- | ------------------------------------------------------------ | -------------------------------------- |
| Claude Code | Native hook session; stdio also has `CLAUDE_CODE_SESSION_ID` | `clientInfo.name` = `claude-code`      |
| Codex       | `_meta.sessionId` on every `tools/call`                      | `clientInfo.name` = `codex-mcp-client` |
| OpenCode    | `_meta["ai.opencode/sessionID"]` on each call                | `clientInfo.name` = `opencode`         |
| Others      | HTTP `register` result; stdio launch identity                | `clientInfo.name`                      |

Presence ends with the harness process (its pid is recorded); a peer without a pid expires two hours
after it was last seen. When one process hosts several sessions, such as an Antigravity window or a
Codex app server, the process proves none of them present: an idle one drops out three hours after it
was last seen and registers again on its next turn, while a busy one stays. Messages are pruned after
seven days (`mailbox prune`, which the runner also runs once a day).

## Install

The mailbox uses a local HTTP daemon to provide a persistent endpoint and coordinate messages.
Each harness configures the daemon as an HTTP MCP server; Claude Code and Codex also take turn hooks.

Start or check the daemon directly:

Set `ORKEST_CHECKOUT` to the absolute path of your Orkest checkout.

```sh
python3 "$ORKEST_CHECKOUT/src/py/run_agent.py" mailbox daemon start
python3 "$ORKEST_CHECKOUT/src/py/run_agent.py" mailbox daemon status
python3 "$ORKEST_CHECKOUT/src/py/run_agent.py" mailbox daemon restart
python3 "$ORKEST_CHECKOUT/src/py/run_agent.py" mailbox daemon stop
```

To configure the HTTP MCP integration for all supported CLIs (Claude, Codex, Antigravity, OpenCode):

```sh
python3 "$ORKEST_CHECKOUT/src/py/install_mailbox.py"
```

The installer configures:

- Claude: `mcpServers` in `~/.claude.json` using an `http` transport.
- Codex: `[mcp_servers.peer-mailbox]` in `~/.codex/config.toml` with `tool_timeout_sec = 660`.
- Antigravity: `mcpServers` in `~/.gemini/config/mcp_config.json`.
- OpenCode: `mcp` in `~/.config/opencode/opencode.jsonc`.
- Hooks: `~/.claude/settings.json` and `~/.codex/hooks.json` are updated with the `hook` command.

If needed, you can rollback to the legacy Python subprocess (stdio) mode by running:

```sh
python3 "$ORKEST_CHECKOUT/src/py/install_mailbox.py" --stdio
```

Rollback changes client registrations. Use `mailbox daemon stop` explicitly when the shared service is no longer needed.

Hookless HTTP clients call the MCP `register` tool once with, for example,
`{"cwd":"/absolute/project","harness":"gemini"}`. Keep its returned session in subsequent calls.
Native hooks announce their own session at session start/resume and deduplicate subsequent prompt hints. A hookless caller with a native PID reuses a single matching registration; ambiguous matches require its explicit session. Re-register when a hookless
conversation changes projects. The daemon never guesses a caller from its own cwd or PID.

A restart keeps the endpoint and local credentials stable, drains in-flight work within a bounded grace period, and cancels waits without consuming mail. Runtime dependencies are copied to a private immutable bundle. Explicit repair restarts stale code; ordinary hooks only report it. On macOS installation also queues daemon startup at login; other POSIX systems can use the start CLI or a service manager. Legacy HTTP clients must re-initialize
an expired transport session; modern requests carry their own metadata. A host may still need a
catalog refresh when tool definitions change. Existing stdio sessions must reconnect after installation.
The installer preserves unrelated JSONC/TOML settings/comments and protects credential-bearing files
and backups. To restore stdio through the doctor, use `doctor --repair-messaging --stdio-messaging`.

HTTP send keys are scoped to the caller and full delivery intent. Full recovery entries have a seven-day replay window. Prune/startup removes expired bodies and keeps body-free tombstones for active callers; an expired pending operation cannot resurrect pruned mail. Do not reuse a key for another message. Recovery reports an unknown previous activation as `uncertain` and never retries it. A persisted or queued message does not prove another model ran
or answered. No lifecycle/health/readiness command starts a model turn.

See the [daemon qualification](../../../../docs/mailbox-daemon-qualification.md) for measured
resource/context costs and the scope of native-client and synthetic evaluation evidence.

## Troubleshooting

- **An idle session does not answer.** Check the send result's `wake` status and `phase`, then
  `mailbox wake-health` for the recipient's route and its repair. An Antigravity conversation without
  a route attaches one with `mailbox attach-wake-route` from its own shell. Unsupported or offline
  hosts still need a turn or an `inbox` call; quiet sends deliberately do not activate them.
- **Run the CLI from Claude Code with the sandbox off.** The store is under `~/.cache/orchestrate`,
  outside the sandbox's write allowlist. The MCP server and hooks are not sandboxed.
- **`no live peer`.** The target's session ended, or it never registered: it has no hooks and has not
  called a mailbox tool yet. A session that shares its process with others also drops out after three
  idle hours; it is back once it takes another turn.

Task listings show purpose, model, and harness separately. Model defaults to `model unknown`;
never infer it from the harness or branch. A hook's explicit `model` string (or `model.id`) is
recorded as runtime metadata. Otherwise pass a model ID/name verified from your current runtime:
MCP `register` or `focus` accepts optional `model`; CLI `mailbox focus --text 'Your actual task'
--model ACTUAL_MODEL_ID` updates it. Explicit declarations have `modelSource: declared`, hook
observations have `modelSource: runtime`; these are metadata provenance, not provider attestation.
Update the declaration when switching models. Missing metadata never prevents discovery or routing.

## Upgrading existing peer and inbox storage

A new, empty mailbox root can store peer registrations, inbox records, acknowledgements and local activity hints in the room SQLite database. Existing roots continue using their legacy records until an explicit cutover. Upgrade every harness and native hook that can access that root, then quiesce the old writers before running `run_agent.py mailbox migrate --quiesced`. A command that encounters an interrupted migration should stop. After resolving any reported conflict, repeat the migration on the same root.

The migration validates record identities and retains the original directories under `mailbox-legacy-v1` on the same filesystem. The former `peers` and `inbox` paths become regular fence files. An older writer trying to create another JSON record at those paths will fail. Keep the fences in place and preserve the backup and `rooms.db` together. The backup represents the cutover instant. The database contains registrations and acknowledgements made later.

Mailbox contents stay private to the mailbox root. The local changelog contains opaque entity IDs with presence or read-state changes. Shared-host replication excludes this stream.

To run older mailbox clients with the current peer metadata, messages, acknowledgements and send-retry journal, stop mailbox writers and run `mailbox export --destination /absolute/new-cache/mailbox-v1`. Create the parent directory first. Export reads a single committed snapshot and requires a new destination outside the active root. After a successful export, point older clients' `ORCHESTRATE_HOME` at the new cache parent. Their writes affect their new copy. The original pre-migration records remain in `mailbox-legacy-v1`. If export reports an error, retain the incomplete destination for inspection and choose a new path before retrying.

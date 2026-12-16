# Execution brief template

Prefer the bundled task spec over copying this template into chat or manually recreating its shared
guardrails. The runner renders the complete standalone brief privately while the conductor writes
only the task-specific values.

Create a concise JSON spec outside the target repository and pass it to the runner (when the resolved engine matches the calling harness, `run_agent.py` returns `AGENT_STATUS=native_handoff` with the rendered brief so you can run it via your host's native subagent tools or `coordinator.py dispatch --transport native`; pass `--transport executor` only when crossing an account/profile boundary or resuming an executor CLI session):

```bash
python3 <orkest-checkout>/src/py/run_agent.py \
  --cwd <absolute-repository-root> \
  --task-spec <brief-spec.json> \
  --engine agy \
  --model gemini:fast \
  --effort medium \
  --expect-changes
```

`--task-spec` is the authority for the repository root and path scope. The runner rejects a
root/CWD mismatch and any duplicate `--allow-path` or `--track-path` flags, then derives the
complete scope from the normalized JSON. If scope changes, update the JSON; do not hand-edit a
rendered Markdown preview or retype the scope as runner flags. Use `render_brief.py --spec ...`
only when you want a human-readable preview before dispatch.

```json
{
  "objective": "One concrete outcome.",
  "repository_root": "/absolute/path/to/repository",
  "current_state": "Short factual summary of relevant implementation.",
  "pre_existing_changes": ["src/already-dirty-file.ts"],
  "plan": ["Specific implementation step.", "Specific test or documentation step."],
  "allow_paths": ["src/jobs", "tests/jobs"],
  "track_paths": ["plans/generated-handoff.md"],
  "development_checks": ["python3 -m unittest tests.test_jobs"],
  "acceptance_criteria": [
    "Observable behavior or test result.",
    "Compatibility or regression condition."
  ]
}
```

All fields are required except `plan`, which may be omitted or `[]` when the worker owns scope
(`"scope_owner": "worker"`, `"allow_paths": ["."]`, or upward delegation from a lower-tier
`conductor_model` to a higher-tier `worker_model`). Arrays may be empty for `allow_paths`,
`track_paths`, `pre_existing_changes`, and `development_checks`; an empty allowed/track scope
(without `scope_owner: "worker"`) is an explicitly read-only brief. For read-only tasks, the runner
automatically allocates a private per-run scratch directory outside the target repository and notes
its location in the brief. Artifacts written there are collected and retained under `scratch` in the
result without triggering scope violations; writes inside the repository or symlinks escaping the
scratch boundary fail as scope violations. Paths in `track_paths` must be non-root
repository-relative paths; `allow_paths` accepts non-root repository-relative paths or `"."` for
worker-owned full repository scope (excluding `.git`). The runner derives its effective allowed scope
from `allow_paths` and `track_paths`, so scope cannot drift from the submitted brief or runner
enforcement.

## Explicit edit limits

Use `"user_scope": ["src/jobs", "tests/jobs"]` when the user or repository limits changes to those
two directories. Preserve this ceiling on subsequent assignments. Leave the field out when no such
restriction applies. Put the conductor’s file suggestions in `scope_hints`. A ceiling alone never
makes a read-only task writable.

## Upward delegation and worker-owned scope

When a lower-tier conductor (such as Haiku or Sonnet) dispatches a mutating task to a higher-tier
worker (such as Astra, Sol, Opus, Fable, or Gemini Pro / Argon High), do not micromanage the stronger
model's file list or implementation steps:

- Set `"allow_paths": ["."]` or `"scope_owner": "worker"` (and optionally pass candidate files in
  `"scope_hints": ["src/candidate.py"]` and omit or leave `"plan": []`).
- Even if a lower-tier conductor supplies narrow `allow_paths` and a `plan`, passing
  `"conductor_model"` and `"worker_model"` in the spec (or `--conductor-model` on the runner /
  coordinator CLI, or relying on automatic detection from the active session's peer mailbox record)
  automatically promotes a mutating run to `scope_owner: "worker"` within `user_scope` (or the full repository if absent), moves
  the conductor's narrow paths into `scope_hints`, and renders both `plan` and `scope_hints` as
  non-binding starting guidance while keeping `acceptance_criteria` and `--verify-command` gates
  authoritative.

An optional `context_packet` object accepts four string arrays: `decisions`, `failed_attempts`,
`evidence`, and `versions`. Include only context needed to finish without unrecorded history.
The nine fields above remain required. Keep native reasoning and opaque tool state in their own
session. For a narrow read-only question, see [coordinator.md](coordinator.md).

Optional handoff fields keep the brief minimal. `source_revision` names the commit or fingerprint the
worker starts from, so acceptance can check it. `evidence_refs` lists retrievable artifacts (logs,
prior reports, discussions) instead of pasting them. `context_mode` is `fresh` (the default: the
brief suffices) or `fork` (a full-history worker); a fork needs `context_reason` naming the
conversational dependency. Neither cheap models nor fresh context is a universal saving.

An optional `auto_correct` integer (0 to 2) is the default for the runner's `--auto-correct`: the
rounds it may resume the session to fix a failed `--verify-command` gate. It leaves the brief
unchanged and does nothing without a gate. An optional `protect_paths` array lists repository-relative
files or directories those rounds may not change, such as the tests a gate runs. See
[runner.md](runner.md#auto-correct-rounds).

The renderer includes the mutation budget, shared constraints, development-check guidance, and the
ordered five-heading report contract. It does not embed runner-owned `--verify-command` gates;
keep those exact non-mutating commands on the runner invocation.

Direct handwritten briefs remain supported for exceptional cases. They must still be standalone,
match the runner path scope exactly, and comply with the report contract.

## Brief-writing checks

- Name real paths, symbols, and commands after inspecting the repository or a scout's findings; when the change is not yet localized and broad write scope is authorized, prefer `"scope_owner": "worker"` with `"scope_hints"` instead of grepping the repository from a swarm coordinator turn.
- State the functional role and perspective plainly without persona flattery ("world-class expert", "senior specialist"); reinforce that an honest, evidence-backed `BLOCKED` report beats guessing.
- State what must remain unchanged; execution agents otherwise tend to broaden cleanup.
- Separate command-level evidence from broader completion claims; a passing focused check does not complete unrelated gates.
- Keep deterministic acceptance gates in runner `--verify-command` arguments. The executor may use narrower development checks; the runner observes final gate exit codes outside the model.
- Put only fast, narrowly scoped checks (targeted lint, typecheck, import checks, and directly affected unit tests) in `development_checks`. Batch related moves and run full test or visual suites once at the integration checkpoint rather than between every individual move.
- Keep the final-response headings identical to the runner contract above. The runner also injects
  this contract, but contradictory headings in a brief can make an otherwise correct run fail as
  `malformed_report`.
- Pass only non-mutating commands to `--verify-command`; the runner treats a final-state verifier mutation as failure.
- Never place secrets in `--verify-command`; exact command strings are retained in private run artifacts.
- For a `--task-spec`, treat `allow_paths` and `track_paths` as the one source of truth; do not pass duplicate runner scope flags.
- Track every ignored deliverable explicitly; Git status cannot prove that it was created.
- State the reporting recipient and transport. Use the peer mailbox for an outside coordinator and
  native tools for teammates in the executor's own harness. An external reporting obligation does not
  make internal communication external. Preserve any runner-assigned reporting endpoints and delegation limits.
- Prefer one coherent batch over several conversational micro-delegations.
- Put bulky context in workspace files and point to them rather than pasting it into the brief.
- Never place a secret in the brief. Its contents are sent to the selected model provider; the agy engine also includes the submitted brief in the local process arguments.
- Freeze a shared worktree while a runner job is active. Read-only jobs are audited just as strictly as writers, so concurrent edits are intentionally reported as scope/history violations rather than guessed away.

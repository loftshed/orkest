# Move an existing Orkest installation to SQLite

Run these steps **separately on each machine** from an updated Orkest checkout in a normal terminal.
Use the same account, cache environment and local disk as the agents. Each machine owns its own
data. Never sync live SQLite files or point two hosts at the same mailbox directory.

## Rehearse while agents are running

```sh
python3 src/py/rehearse_storage.py
```

The command resolves the same cache as Orkest. It tests legacy stores in a private temporary
directory, compares all work items, peers and messages, and tests workboard rollback. Active
stores are skipped. It never switches a live store. Allow space for a copy of the room database
and mailbox. The copies contain private data. Use a local temporary directory. A concurrent
update can invalidate a copy, so repeat the rehearsal after stopping clients.

Check `liveStores` for each store. Only `legacy` needs migration. For `pending` or `broken`,
stop and inspect the existing cutover. Do not delete markers or fences.

If `directReadsQualified` is false, Python uses a Node bridge for indexed reads. Compare
`jsonMedianMs` and `sqliteMedianMs` before switching. These measure up to seven single-item
reads on the copy, excluding client startup and writes. Empty boards have no timing.
A Python installation with a qualified SQLite library can avoid the bridge. Check the
interpreter used by the daemon and hooks as well as the shell. Never bypass the SQLite
version guard. You can migrate the mailbox and workboard independently.

## Schedule a quiet window

Update every harness and native hook using this cache. Close agent sessions normally, pause
scheduled clients and close HERDR on this host. Keep them closed until verification finishes.
Use a standalone shell without agent hooks. If the daemon is supervised, suspend automatic
relaunch during the window. Record whether it was running before stopping it.

```sh
python3 src/py/run_agent.py mailbox daemon status
python3 src/py/run_agent.py mailbox daemon stop
python3 src/py/run_agent.py mailbox daemon status
```

The final status must say `stopped` (exit 1). An error or a running service means stop here.
The daemon check cannot detect every independent reader or hook. The `--quiesced` flag is
your confirmation that they have stopped.

Resolve the local directory, verify the path and run the rehearsal again.

```sh
ROOT="$(PYTHONPATH=src/py python3 -c 'import peer_mailbox; print(peer_mailbox.root().resolve())')"
printf '%s\n' "$ROOT"
python3 src/py/rehearse_storage.py --base "$ROOT"
node src/bin/work-store.mjs status --base "$ROOT"
```

Make a private, verified backup outside the root on a local disk. Preserve the work directory,
peers, inbox, room database and any sidecar files, existing markers, retry records and backups
together. Keep the backup off Git and shared drives. The rehearsal copy is temporary.

## Cut over only legacy stores

Run each applicable command separately. Stop immediately on error. The mailbox command resolves
the root from the same shell environment. Do not change accounts or cache variables between steps.

```sh
python3 src/py/run_agent.py mailbox migrate --quiesced
node src/bin/work-store.mjs migrate --base "$ROOT" --quiesced
```

Verify the active stores and retained backups before allowing new activity.

```sh
printf '{}' | node src/bin/mailbox-records.mjs status "$ROOT"
node src/bin/work-store.mjs status --base "$ROOT"
python3 src/py/rehearse_storage.py --base "$ROOT"
```

Expect `active` for the stores you switched. Compare the work item count with the rehearsal.
Check owners, dependencies, leases and receipts using a private workboard export if needed.
Keep `mailbox-legacy-v1`, the workboard backup and the fences in place. Incomplete atomic
writes remain part of the audited backup. They never become messages.

Restore the prior service configuration. If the daemon was running without a supervisor, run
`python3 src/py/run_agent.py mailbox daemon start`. Reopen clients and check mailbox and workboard
visibility before resuming automated work.

## Recovery

Keep clients stopped on failure. For a pending operation, correct the reported conflict and
repeat that same operation against the same root. A broken fence requires inspection.
Do not overwrite newer activity with a pre-cutover backup.

- For the workboard, run `node src/bin/work-store.mjs rollback --base "$ROOT" --quiesced`.
  This writes current records back to JSON.
- For mailbox compatibility, use `python3 src/py/run_agent.py mailbox export --destination /absolute/new-cache/mailbox-v1`
  with an existing private parent and a new destination. See the
  [mailbox export instructions](../adapters/skills/orchestrate/references/mailbox.md#upgrading-existing-peer-and-inbox-storage).
  Export creates a separate copy. It does not roll back the active root or merge subsequent writes.

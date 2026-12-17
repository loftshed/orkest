import { execFile, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";

import { workStoreCommand } from "../../../src/bin/work-store.mjs";
import { openOrkestSqlite } from "../../../src/lib/orkest-sqlite.mjs";
import {
  migrateWorkStore,
  rollbackWorkStore,
  WORK_STORE_ACTIVE_TEXT,
  WORK_STORE_APPLICATION_ID,
  WORK_STORE_FENCE_TEXT,
  WORK_STORE_MIGRATE_PENDING,
  WORK_STORE_ROLLBACK_PENDING,
  WORK_STORE_SCHEMA_VERSION,
  workStoreBridge,
  workStoreState,
  workStoreStatus,
} from "../../../src/lib/work-store.mjs";
import { retainFixtures } from "../../helpers/retain-fixtures.js";

const cli = fileURLToPath(new URL("../../../src/bin/work-store.mjs", import.meta.url));
const temporary = [];
afterEach(() => retainFixtures(temporary.splice(0)));
function temp() {
  const directory = mkdtempSync(path.join(tmpdir(), "ork-work-store-"));
  temporary.push(directory);
  return directory;
}

function item(id, overrides = {}) {
  return {
    id,
    project: { repo: "/example/project", remotes: ["project-remote"] },
    key: `key-${id}`,
    fingerprint: "a".repeat(64),
    title: `Title ${id}`,
    scope: "Scope",
    acceptance: "Acceptance",
    dependencies: [],
    creator: { session: "integrator", name: "integrator", harness: "codex" },
    integrator: { session: "integrator", name: "integrator", harness: "codex" },
    owner: null,
    revision: 1,
    state: "open",
    next: "",
    blocker: "",
    evidence: "",
    verification: "",
    note: "",
    leaseTtlSeconds: null,
    leaseExpiresAt: null,
    handoff: null,
    transfer: null,
    recovery: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function board(items) {
  return Buffer.from(JSON.stringify({ schema: "orchestrate.workboard.v1", items }));
}

function rootWithBoard(items = [item("one")]) {
  const root = temp();
  mkdirSync(path.join(root, "work"), { recursive: true });
  writeFileSync(path.join(root, "work", "board.json"), board(items));
  return root;
}

async function command(argv) {
  let output = "";
  const result = await workStoreCommand(argv, {
    stdout: { write: (text) => (output += text) },
  });
  return { output, result };
}

const LOCK_HOLDER = [
  "import fcntl, os, sys, time",
  "fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)",
  "fcntl.flock(fd, fcntl.LOCK_EX)",
  String.raw`sys.stdout.write('LOCKED\n')`,
  "sys.stdout.flush()",
  "time.sleep(float(sys.argv[2]))",
  "os.close(fd)",
].join("\n");

test("explicit quiesced migration activates one SQLite store and preserves the snapshot", async () => {
  const items = [
    item("one"),
    item("two", { state: "claimed", revision: 2, owner: { session: "worker" } }),
  ];
  const root = rootWithBoard(items);
  const legacy = path.join(root, "work", "board.json");
  const original = readFileSync(legacy);

  expect(workStoreStatus(root)).toMatchObject({ active: false, state: "legacy", items: 2 });
  await expect(command(["migrate", "--base", root])).rejects.toThrow(/--quiesced/);
  await expect(command(["migrate"])).rejects.toThrow(/--base/);
  await expect(command(["status", "--base", root])).resolves.toMatchObject({
    result: { active: false, state: "legacy" },
  });

  const { result: migrated } = await command(["migrate", "--base", root, "--quiesced"]);
  expect(migrated).toMatchObject({
    active: true,
    state: "active",
    items: 2,
    events: 2,
    migrated: true,
  });
  expect(workStoreState(root)).toBe("active");
  expect(existsSync(path.join(root, "work", "work-sqlite-pending-v1"))).toBe(false);
  expect(existsSync(path.join(root, "work", "work.db"))).toBe(true);
  expect(readFileSync(path.join(migrated.backup, "board.json"))).toEqual(original);
  expect(lstatSync(legacy).isDirectory()).toBe(true);
  expect(readFileSync(path.join(legacy, "fence"), "utf8")).toBe(WORK_STORE_FENCE_TEXT);
  expect(() => writeFileSync(legacy, "late writer")).toThrow();

  {
    using db = openOrkestSqlite(path.join(root, "work", "work.db"));
    expect(db.tagStore.get`PRAGMA application_id`.application_id).toBe(WORK_STORE_APPLICATION_ID);
    expect(db.tagStore.get`PRAGMA user_version`.user_version).toBe(WORK_STORE_SCHEMA_VERSION);
    expect(db.tagStore.get`PRAGMA journal_mode`.journal_mode).toBe("wal");
    expect(db.tagStore.get`PRAGMA synchronous`.synchronous).toBe(2);
    expect(
      db.tagStore.all`SELECT action, item_id FROM work_events ORDER BY seq`.map(
        (row) => row.action,
      ),
    ).toEqual(["import", "import"]);
    expect(
      db.tagStore
        .all`SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'work_items_%'`,
    ).not.toHaveLength(0);
    expect(() => db.exec("DELETE FROM work_events")).toThrow(/work_events_append_only/);
    expect(() => db.exec("UPDATE work_events SET action='changed'")).toThrow(
      /work_events_append_only/,
    );
  }

  const again = migrateWorkStore(root, { quiesced: true });
  expect(again).toMatchObject({ active: true, items: 2, events: 2, migrated: false });
  expect(workStoreStatus(root)).toMatchObject({
    active: true,
    state: "active",
    items: 2,
    events: 2,
  });
});

test("updates compare the entire prior record, including unversioned lease renewals", () => {
  const prior = item("lease", {
    revision: 2,
    owner: { session: "worker" },
    state: "claimed",
    leaseTtlSeconds: 900,
    leaseExpiresAt: "2026-01-01T00:15:00Z",
  });
  const root = rootWithBoard([prior]);
  migrateWorkStore(root, { quiesced: true });
  const renewed = { ...prior, leaseExpiresAt: "2026-01-01T00:25:00Z" };
  const change = {
    op: "update",
    action: "renew",
    event: false,
    expectedData: prior,
    expectedRevision: 2,
    item: renewed,
  };
  const write = (...changes) => workStoreBridge(root, "apply", { changes });
  for (const overrides of [
    { expectedData: undefined },
    { expectedRevision: undefined },
    { expectedRevision: 1 },
    { action: "claim", event: true },
    { item: { ...renewed, state: "accepted" } },
    { item: { ...renewed, owner: { session: "new" } } },
    { item: { ...renewed, leaseExpiresAt: null } },
    { item: { ...renewed, leaseTtlSeconds: 60_000 } },
  ])
    expect(() => write({ ...change, ...overrides })).toThrow(/work revision|workboard renewal/);
  expect(() => write(change, change)).toThrow(/revision conflict/);
  expect(workStoreBridge(root, "get", { id: prior.id })).toEqual(prior);
  expect(write(change)).toEqual({ applied: 1 });
  expect(() =>
    write({ ...change, action: "checkpoint", event: true, item: { ...prior, revision: 3 } }),
  ).toThrow(/revision conflict/);
  expect(workStoreBridge(root, "get", { id: prior.id })).toEqual(renewed);
  expect(workStoreStatus(root).events).toBe(1);
});

test("rollback requires quiescence, exports current work, and never restores the old snapshot", async () => {
  const root = rootWithBoard([item("one")]);
  migrateWorkStore(root, { quiesced: true });
  workStoreBridge(root, "apply", {
    changes: [
      {
        action: "claim",
        item: item("one", {
          state: "claimed",
          revision: 2,
          owner: { session: "worker" },
          leaseTtlSeconds: 900,
          leaseExpiresAt: "2026-01-01T00:15:00Z",
        }),
        expectedRevision: 1,
        expectedData: item("one"),
        op: "update",
      },
      {
        action: "create",
        item: item("two", { dependencies: ["one"] }),
        op: "insert",
      },
    ],
  });

  await expect(command(["rollback", "--base", root])).rejects.toThrow(/--quiesced/);
  const { result } = await command(["rollback", "--base", root, "--quiesced"]);
  expect(result).toMatchObject({
    active: false,
    state: "legacy",
    rolledBack: true,
    items: 2,
    events: 3,
  });
  expect(workStoreState(root)).toBe("legacy");
  expect(existsSync(path.join(root, "work", "work.db"))).toBe(false);
  expect(existsSync(result.archive)).toBe(true);
  const restored = JSON.parse(readFileSync(path.join(root, "work", "board.json"), "utf8"));
  expect(restored.items.map((entry) => entry.id)).toEqual(["one", "two"]);
  expect(restored.items[0]).toMatchObject({
    revision: 2,
    state: "claimed",
    leaseTtlSeconds: 900,
    leaseExpiresAt: "2026-01-01T00:15:00Z",
  });
  expect(restored.items[1].dependencies).toEqual(["one"]);
  expect(readFileSync(path.join(result.backup, "board.json"))).toEqual(board([item("one")]));

  // A second migration after rollback starts from the restored JSON, archiving the earlier backup.
  const remigrated = migrateWorkStore(root, { quiesced: true });
  expect(remigrated).toMatchObject({ active: true, items: 2, events: 2 });
  expect(workStoreBridge(root, "get", { id: "one" })).toMatchObject({
    revision: 2,
    state: "claimed",
  });
});

test("pending and broken recovery markers fail closed and can be recovered explicitly", () => {
  const root = rootWithBoard([item("one")]);
  const work = path.join(root, "work");
  writeFileSync(path.join(work, "work-sqlite-pending-v1"), WORK_STORE_MIGRATE_PENDING);
  expect(workStoreState(root)).toBe("pending");
  expect(workStoreStatus(root)).toMatchObject({
    active: false,
    state: "pending",
    direction: "migrate",
  });
  expect(() => workStoreBridge(root, "list")).toThrow(/migration is pending/);
  expect(() => migrateWorkStore(root, { quiesced: false })).toThrow(/quiescence/);
  expect(migrateWorkStore(root, { quiesced: true })).toMatchObject({ active: true, items: 1 });

  writeFileSync(path.join(work, "work-sqlite-pending-v1"), WORK_STORE_ROLLBACK_PENDING);
  expect(workStoreState(root)).toBe("pending");
  expect(workStoreStatus(root)).toMatchObject({
    active: false,
    state: "pending",
    direction: "rollback",
  });
  expect(() => workStoreBridge(root, "list")).toThrow(/rollback is pending/);
  expect(rollbackWorkStore(root, { quiesced: true })).toMatchObject({
    active: false,
    rolledBack: true,
  });

  writeFileSync(path.join(work, "work-sqlite-v1"), "broken\n");
  expect(workStoreState(root)).toBe("broken");
  expect(workStoreStatus(root)).toMatchObject({ active: false, state: "broken" });
  expect(() => workStoreBridge(root, "list")).toThrow(/fence is broken/);
  expect(() => migrateWorkStore(root, { quiesced: true })).toThrow(/fence is broken/);

  const pending = rootWithBoard([item("one")]);
  rmSync(path.join(pending, "work", "board.json"));
  mkdirSync(path.join(pending, "work", "board.json"));
  writeFileSync(path.join(pending, "work", "board.json", "fence"), WORK_STORE_FENCE_TEXT);
  expect(workStoreState(pending)).toBe("broken");
});

test("corrupt, newer, missing or tampered stores fail closed across read, write, activation and rollback", () => {
  const root = rootWithBoard([item("one")]);
  migrateWorkStore(root, { quiesced: true });
  const database = path.join(root, "work", "work.db");
  {
    using db = openOrkestSqlite(database);
    db.exec("PRAGMA user_version=2147483647");
  }
  expect(() => workStoreStatus(root)).toThrow(/unreadable/);
  expect(() => workStoreBridge(root, "list")).toThrow(/unreadable/);
  expect(() => workStoreBridge(root, "apply", { changes: [] })).toThrow(/unreadable/);
  expect(() => migrateWorkStore(root, { quiesced: true })).toThrow(/unreadable/);
  expect(() => rollbackWorkStore(root, { quiesced: true })).toThrow(/unreadable/);
  expect(lstatSync(path.join(root, "work", "board.json")).isDirectory()).toBe(true);
  expect(workStoreState(root)).toBe("active");

  const tampered = rootWithBoard([item("one")]);
  const result = migrateWorkStore(tampered, { quiesced: true });
  writeFileSync(path.join(result.backup, "board.json"), board([item("changed")]));
  expect(() => workStoreStatus(tampered)).toThrow(/work_backup_changed/);
  expect(() => workStoreBridge(tampered, "list")).not.toThrow();

  const missing = rootWithBoard([item("one")]);
  migrateWorkStore(missing, { quiesced: true });
  renameSync(path.join(missing, "work", "work.db"), path.join(missing, "work", "work.db.held"));
  expect(() => workStoreStatus(missing)).toThrow(/unreadable/);
  expect(() => workStoreBridge(missing, "list")).toThrow(/unreadable/);
  expect(() => rollbackWorkStore(missing, { quiesced: true })).toThrow(/unreadable/);
  expect(() => migrateWorkStore(missing, { quiesced: true })).toThrow(/unreadable/);
  expect(lstatSync(path.join(missing, "work", "board.json")).isDirectory()).toBe(true);
});

test("concurrent migrations and rollbacks converge without losing the board", async () => {
  const root = rootWithBoard([item("one")]);
  const exec = promisify(execFile);
  const run = (commandName) =>
    exec(process.execPath, [cli, commandName, "--base", root, "--quiesced"], { encoding: "utf8" });
  const migrations = await Promise.all([run("migrate"), run("migrate"), run("migrate")]);
  expect(migrations.every((entry) => JSON.parse(entry.stdout).active)).toBe(true);
  expect(workStoreStatus(root)).toMatchObject({ active: true, items: 1, events: 1 });

  const rollbacks = await Promise.all([run("rollback"), run("rollback"), run("rollback")]);
  expect(rollbacks.some((entry) => JSON.parse(entry.stdout).rolledBack)).toBe(true);
  expect(workStoreState(root)).toBe("legacy");
  const restored = JSON.parse(readFileSync(path.join(root, "work", "board.json"), "utf8"));
  expect(restored.items).toHaveLength(1);
});

test("public command surface rejects private bridge operations while the Python entrypoint keeps them", async () => {
  const root = rootWithBoard([item("one")]);
  await expect(command(["list", "--base", root])).rejects.toThrow(/Unknown work-store command/);
  await expect(command(["apply", "--base", root])).rejects.toThrow(/Unknown work-store command/);
  await expect(command(["bridge", "--base", root])).rejects.toThrow(/Unknown work-store command/);
  await expect(command(["help"])).resolves.toMatchObject({ result: { help: true } });

  migrateWorkStore(root, { quiesced: true });
  const bridge = spawnSync(process.execPath, [cli, "list", root], {
    encoding: "utf8",
    input: "{}",
  });
  expect(bridge.status).toBe(0);
  expect(JSON.parse(bridge.stdout)).toEqual([item("one")]);
});

test("cutover waits for a competing board.lock holder and rejects malformed lock files", async () => {
  const root = rootWithBoard([item("one")]);
  const lock = path.join(root, "work", "board.lock");
  const holder = spawn("python3", ["-I", "-c", LOCK_HOLDER, lock, "0.8"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = "";
  const locked = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("lock holder did not acquire the lock")), 5000);
    holder.stdout.on("data", (chunk) => {
      ready += chunk;
      if (!ready.includes("LOCKED\n")) {
        return;
      }

      clearTimeout(timer);
      resolve();
    });
    holder.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    holder.once("exit", (code) => {
      if (ready.includes("LOCKED\n")) {
        return;
      }

      clearTimeout(timer);
      reject(new Error(`lock holder exited early: ${code}`));
    });
  });
  try {
    await locked;
    const started = Date.now();
    const result = migrateWorkStore(root, { quiesced: true });
    expect(result).toMatchObject({ active: true, migrated: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
  }
  await new Promise((resolve) => {
    if (holder.exitCode !== null || holder.signalCode !== null) resolve();
    else holder.once("close", resolve);
  });
  expect(holder.exitCode).toBe(0);
  expect(workStoreState(root)).toBe("active");

  const malformed = rootWithBoard([item("one")]);
  mkdirSync(path.join(malformed, "work", "board.lock"));
  expect(() => migrateWorkStore(malformed, { quiesced: true })).toThrow(/workboard lock failed/);
  expect(workStoreState(malformed)).toBe("legacy");
});

test("migration rejects malformed legacy and partial backup states without changing them", () => {
  const corrupt = rootWithBoard([item("one")]);
  const work = path.join(corrupt, "work");
  writeFileSync(path.join(work, "board.json"), "{broken");
  mkdirSync(path.join(work, "work-legacy-v1"));
  writeFileSync(path.join(work, "work-legacy-v1", "board.json"), board([item("old")]));
  const staleDb = path.join(work, "work.db");
  writeFileSync(staleDb, "stale");
  expect(() => migrateWorkStore(corrupt, { quiesced: true })).toThrow(/unreadable/);
  expect(existsSync(path.join(work, "work-sqlite-v1"))).toBe(false);
  expect(existsSync(path.join(work, "work-sqlite-pending-v1"))).toBe(false);
  expect(readFileSync(path.join(work, "work-legacy-v1", "board.json"))).toEqual(
    board([item("old")]),
  );
  expect(readFileSync(staleDb, "utf8")).toBe("stale");

  const partial = temp();
  mkdirSync(path.join(partial, "work", "work-legacy-v1"), { recursive: true });
  writeFileSync(path.join(partial, "work", "work-legacy-v1", "board.json"), board([item("one")]));
  expect(workStoreState(partial)).toBe("broken");
  expect(() => migrateWorkStore(partial, { quiesced: true })).toThrow(/fence is broken/);
});

test("single-item snapshot reads only its row and dependency states", () => {
  const prerequisite = item("prereq", { state: "accepted", revision: 4 });
  const dependent = item("dep", { dependencies: ["prereq"], updatedAt: "2026-01-02T00:00:00Z" });
  const root = rootWithBoard([prerequisite, dependent]);
  migrateWorkStore(root, { quiesced: true });
  const snap = workStoreBridge(root, "snapshot_item", { id: "dep" });
  expect(snap.item).toEqual(dependent);
  expect(snap.states).toEqual({ prereq: "accepted" });
  expect(workStoreBridge(root, "snapshot_item", { id: "missing" })).toEqual({
    item: null,
    states: {},
  });
  expect(WORK_STORE_ACTIVE_TEXT).toContain("SQLite");
});

test("retries after interruption while staging a writer fence", () => {
  const root = rootWithBoard([item("one")]);
  const work = path.join(root, "work");
  const backup = path.join(work, "work-legacy-v1");
  mkdirSync(backup);
  writeFileSync(path.join(work, "work-sqlite-pending-v1"), WORK_STORE_MIGRATE_PENDING);
  renameSync(path.join(work, "board.json"), path.join(backup, "board.json"));
  mkdirSync(path.join(work, ".work-fence-interrupted"));
  expect(migrateWorkStore(root, { quiesced: true }).items).toBe(1);
  expect(readFileSync(path.join(work, "board.json", "fence"), "utf8")).toBe(WORK_STORE_FENCE_TEXT);
});

test("warns near capacity and exports verified private snapshots without overwriting", async () => {
  const items = Array.from({ length: 922 }, (_, index) => item(String(index)));
  const root = rootWithBoard(items);
  expect(workStoreStatus(root)).toMatchObject({ capacityWarning: true, remainingSlots: 102 });
  const target = path.join(temp(), "snapshot.json");
  const args = ["export", "--base", root, "--output"];
  await expect(command([...args, path.join(root, "invalid")])).rejects.toThrow(/outside/);
  const { result, output } = await command([...args, target]);
  expect(output).not.toContain("fingerprint");
  expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(lstatSync(target).mode & 0o077).toBe(0);
  expect(readFileSync(target)).toEqual(board(items));
  await expect(command([...args, target])).rejects.toThrow(/EEXIST/);
  const small = rootWithBoard();
  migrateWorkStore(small, { quiesced: true });
  const copy = target + ".active";
  await command(["export", "--base", small, "--output", copy]);
  expect(readFileSync(copy)).toEqual(board([item("one")]));
  expect(workStoreStatus(small)).toMatchObject({ active: true, capacityWarning: false });
});

test("a failed snapshot write leaves no published file and can retry exclusively", async () => {
  const root = rootWithBoard();
  const directory = temp();
  const target = path.join(directory, "board.json");
  const failure = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import fs from "node:fs";
 import {syncBuiltinESMExports} from "node:module";
 import {workStoreCommand} from "${new URL("../../../src/bin/work-store.mjs", import.meta.url).href}";
 fs.writeFileSync=()=>{throw new Error("snapshot write failed")};
 syncBuiltinESMExports();
 await workStoreCommand(process.argv.slice(1));
 `,
      "export",
      "--base",
      root,
      "--output",
      target,
    ],
    { encoding: "utf8" },
  );
  expect(failure.stderr).toContain("snapshot write failed");
  expect(readdirSync(directory)).toEqual([]);
  await command(["export", "--base", root, "--output", target]);
  expect(readFileSync(target)).toEqual(board([item("one")]));
});

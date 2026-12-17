import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { migrateSchema, openOrkestSqlite, withImmediateTransaction } from "./orkest-sqlite.mjs";

export const WORK_STORE_APPLICATION_ID = 1_330_793_303;
export const WORK_STORE_SCHEMA_VERSION = 1;
export const WORK_SCHEMA = "orchestrate.workboard.v1";
export const WORK_STORE_DIR = "work";
export const WORK_STORE_DATABASE = "work.db";
export const WORK_STORE_BACKUP = "work-legacy-v1";
export const WORK_STORE_MARKER = "work-sqlite-v1";
export const WORK_STORE_PENDING = "work-sqlite-pending-v1";
export const WORK_STORE_ACTIVE_TEXT = "Orkest workboard SQLite v1.\n";
export const WORK_STORE_MIGRATE_PENDING = "Orkest workboard SQLite v1 migration pending.\n";
export const WORK_STORE_ROLLBACK_PENDING = "Orkest workboard SQLite v1 rollback pending.\n";
export const WORK_STORE_FENCE_TEXT = "Orkest workboard SQLite v1 fence.\n";
export const WORK_STORE_MAX_ITEMS = 1024;
export const WORK_STORE_BYTES = 4 * 1024 * 1024;

const REQUIRED_FIELDS = [
  "id",
  "project",
  "creator",
  "integrator",
  "owner",
  "revision",
  "state",
  "dependencies",
  "title",
  "scope",
  "acceptance",
  "createdAt",
  "updatedAt",
  "key",
  "fingerprint",
];
const LOCK_TIMEOUT_MS = 30_000;
const LOCK_BRIDGE_GRACE_MS = 5000;
const LOCK_BUSY_EXIT = 75;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;
const LOCK_PYTHON = [
  "import fcntl, os, sys, time",
  "descriptor = 3",
  "info = os.fstat(descriptor)",
  "if info.st_uid != os.getuid() or (info.st_mode & 0o170000) != 0o100000:",
  String.raw`    sys.stderr.write('workboard lock file must be a regular file owned by this user\n')`,
  "    sys.exit(3)",
  "deadline = time.monotonic() + float(sys.argv[2])",
  "while True:",
  "    try:",
  "        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "    except BlockingIOError:",
  "        if time.monotonic() >= deadline:",
  String.raw`            sys.stderr.write('timed out waiting for the workboard lock\n')`,
  "            sys.exit(75)",
  "        time.sleep(0.02)",
  "    else:",
  "        break",
  "try:",
  "    current = os.stat(sys.argv[1])",
  "except OSError:",
  "    sys.exit(76)",
  "if not os.path.samestat(info, current):",
  String.raw`    sys.stderr.write('workboard lock path changed while locking\n')`,
  "    sys.exit(76)",
].join("\n");

function unsafe(message, cause) {
  return new Error(message, cause === undefined ? undefined : { cause });
}

function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function bytes(text) {
  return Buffer.from(text, "utf8");
}

function digest(data) {
  return createHash("sha256").update(data).digest("hex");
}

function fsyncDirectory(directory) {
  const descriptor = openSync(directory, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function ensureDirectory(directory) {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const info = lstatOrNull(directory);
  if (!info || info.isSymbolicLink() || !info.isDirectory())
    throw unsafe(`unsafe_work_directory: ${directory}`);
  return directory;
}

function readRegularFile(file, maximum = WORK_STORE_BYTES + 64) {
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) throw unsafe(`unsafe_work_file: ${file}`);
  if (info.size > maximum) throw unsafe(`oversized_work_file: ${file}`);
  const descriptor = openSync(file, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor);
    if (opened.isSymbolicLink() || !opened.isFile()) throw unsafe(`unsafe_work_file: ${file}`);
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function readStableRegularFile(file, maximum = WORK_STORE_BYTES + 64) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = lstatOrNull(file);
    if (!before) return null;
    if (before.isSymbolicLink() || !before.isFile()) throw unsafe(`unsafe_work_file: ${file}`);
    const data = readRegularFile(file, maximum);
    const after = lstatOrNull(file);
    if (
      data !== null &&
      after &&
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.mtimeNs === after.mtimeNs &&
      before.ctimeNs === after.ctimeNs
    )
      return { bytes: data, info: after };
  }
  throw unsafe(`work file changed while being read: ${file}`);
}

function writeAtomic(file, data, mode = 0o600) {
  const directory = path.dirname(file);
  ensureDirectory(directory);
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const descriptor = openSync(
    temporary,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
    mode,
  );
  try {
    writeFileSync(descriptor, data);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  fsyncDirectory(directory);
}

function markerState(file) {
  const info = lstatOrNull(file);
  if (!info) return { exists: false, regular: false, content: null };
  if (info.isSymbolicLink() || !info.isFile())
    return { exists: true, regular: false, content: null };
  try {
    const data = readRegularFile(file, 256);
    return { exists: true, regular: true, content: data === null ? null : data.toString("utf8") };
  } catch {
    return { exists: true, regular: false, content: null };
  }
}

function exactFence(paths) {
  const info = lstatOrNull(paths.board);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  try {
    const entries = readdirSync(paths.board).toSorted((left, right) =>
      left < right ? -1 : Number(left > right),
    );
    if (entries.length !== 1 || entries[0] !== "fence") return false;
    const fence = readRegularFile(path.join(paths.board, "fence"), 256);
    return fence !== null && fence.equals(bytes(WORK_STORE_FENCE_TEXT));
  } catch {
    return false;
  }
}

export function workPaths(base) {
  if (typeof base !== "string" || base.length === 0)
    throw new TypeError("--base requires a non-empty directory path");
  const root = path.resolve(base);
  const directory = path.join(root, WORK_STORE_DIR);
  const backup = path.join(directory, WORK_STORE_BACKUP);
  return {
    root,
    directory,
    board: path.join(directory, "board.json"),
    database: path.join(directory, WORK_STORE_DATABASE),
    backup,
    backupBoard: path.join(backup, "board.json"),
    active: path.join(directory, WORK_STORE_MARKER),
    pending: path.join(directory, WORK_STORE_PENDING),
    lock: path.join(directory, "board.lock"),
  };
}

function inspectState(paths) {
  const directoryInfo = lstatOrNull(paths.directory);
  if (directoryInfo && (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()))
    return { state: "broken", paths };
  const active = markerState(paths.active);
  const pending = markerState(paths.pending);
  const fence = exactFence(paths);
  if (active.exists) {
    if (!active.regular || active.content !== WORK_STORE_ACTIVE_TEXT)
      return { state: "broken", paths };
    if (pending.exists) {
      if (!pending.regular) return { state: "broken", paths };
      if (pending.content === WORK_STORE_ROLLBACK_PENDING)
        return { state: "pending", direction: "rollback", paths };
      if (pending.content === WORK_STORE_MIGRATE_PENDING)
        return { state: fence ? "active" : "broken", paths };
      return { state: "broken", paths };
    }
    return { state: fence ? "active" : "broken", paths };
  }
  if (pending.exists) {
    if (!pending.regular) return { state: "broken", paths };
    if (pending.content === WORK_STORE_MIGRATE_PENDING)
      return { state: "pending", direction: "migrate", paths };
    if (pending.content === WORK_STORE_ROLLBACK_PENDING)
      return { state: "pending", direction: "rollback", paths };
    return { state: "broken", paths };
  }
  const boardInfo = lstatOrNull(paths.board);
  if (boardInfo && (boardInfo.isSymbolicLink() || !boardInfo.isFile()))
    return { state: "broken", paths };
  if (!boardInfo && lstatOrNull(paths.backupBoard)) return { state: "broken", paths };
  return { state: "legacy", paths };
}

function stateError(inspected) {
  if (inspected.state === "pending") {
    const isRollback = inspected.direction === "rollback";
    const direction = isRollback ? "rollback" : "migration";
    const command = isRollback ? "rollback" : "migrate";
    return new Error(
      `workboard ${direction} is pending; finish it with: work-store.mjs ${command} --base ${inspected.paths.root} --quiesced`,
    );
  }
  if (inspected.state === "broken")
    return new Error(`workboard writer fence is broken; inspect ${inspected.paths.directory}`);
  if (inspected.state === "legacy") return new Error("workboard SQLite store is not active");
  return new Error("workboard SQLite store is unavailable");
}

export function workStoreState(base) {
  return inspectState(workPaths(base)).state;
}

function withWorkLock(paths, fn) {
  if (process.platform === "win32")
    throw new Error("workboard lock requires POSIX flock on this platform");
  ensureDirectory(paths.directory);
  let descriptor;
  try {
    descriptor = openSync(paths.lock, fsConstants.O_CREAT | fsConstants.O_RDWR | O_NOFOLLOW, 0o600);
  } catch (error) {
    throw new Error(`workboard lock failed: ${error.message}`, { cause: error });
  }
  try {
    const result = spawnSync(
      "python3",
      ["-I", "-c", LOCK_PYTHON, paths.lock, String(LOCK_TIMEOUT_MS / 1000)],
      {
        encoding: "utf8",
        stdio: ["ignore", "ignore", "pipe", descriptor],
        timeout: LOCK_TIMEOUT_MS + LOCK_BRIDGE_GRACE_MS,
      },
    );
    if (result.error) {
      throw new Error(`workboard lock failed: ${result.error.message}`, {
        cause: result.error,
      });
    }
    if (result.status === LOCK_BUSY_EXIT)
      throw new Error(
        "workboard_lock_timeout: another process holds work/board.lock; retry when it is released",
      );
    if (result.status !== 0) {
      const detail =
        result.stderr.trim().split("\n", 1)[0] ||
        `python exited with ${result.status ?? result.signal}`;
      throw new Error(`workboard lock failed: ${detail}`);
    }
    return fn();
  } finally {
    closeSync(descriptor);
  }
}

function validateItem(item) {
  if (
    !item ||
    typeof item !== "object" ||
    Array.isArray(item) ||
    REQUIRED_FIELDS.some((field) => !Object.hasOwn(item, field)) ||
    typeof item.id !== "string" ||
    !item.id ||
    !Number.isSafeInteger(item.revision) ||
    item.revision < 1 ||
    typeof item.state !== "string" ||
    typeof item.key !== "string" ||
    typeof item.fingerprint !== "string" ||
    typeof item.updatedAt !== "string"
  )
    throw new Error("workboard records are invalid; inspect storage before retrying");
  return item;
}

function validateItems(items) {
  if (
    !Array.isArray(items) ||
    items.length > WORK_STORE_MAX_ITEMS ||
    items.some((item) => {
      try {
        validateItem(item);
        return false;
      } catch {
        return true;
      }
    }) ||
    new Set(items.map((item) => item.id)).size !== items.length
  )
    throw new Error("workboard records are invalid; inspect storage before retrying");
  return items;
}

function parseBoard(data) {
  if (data.length > WORK_STORE_BYTES)
    throw new Error("workboard exceeds its 4 MiB capacity; inspect storage before continuing");
  let board;
  try {
    board = JSON.parse(data.toString("utf8"));
  } catch {
    throw new Error("workboard is unreadable; inspect storage before retrying");
  }
  if (
    !board ||
    typeof board !== "object" ||
    Array.isArray(board) ||
    board.schema !== WORK_SCHEMA ||
    !Array.isArray(board.items)
  )
    throw new Error("workboard is unreadable; inspect storage before retrying");
  validateItems(board.items);
  return { schema: WORK_SCHEMA, items: board.items };
}

function parseItemData(data) {
  let item;
  try {
    item = JSON.parse(data);
  } catch {
    throw new Error("workboard records are invalid; inspect storage before retrying");
  }
  return validateItem(item);
}

function emptyBoardBytes() {
  return bytes(JSON.stringify({ schema: WORK_SCHEMA, items: [] }));
}

function itemColumns(item) {
  const project = item.project && typeof item.project === "object" ? item.project : {};
  const creator = item.creator && typeof item.creator === "object" ? item.creator : {};
  const integrator = item.integrator && typeof item.integrator === "object" ? item.integrator : {};
  const owner = item.owner && typeof item.owner === "object" ? item.owner : {};
  return {
    id: item.id,
    projectRepo: typeof project.repo === "string" ? project.repo : null,
    key: item.key,
    fingerprint: item.fingerprint,
    creatorSession: typeof creator.session === "string" ? creator.session : "",
    integratorSession: typeof integrator.session === "string" ? integrator.session : "",
    ownerSession: typeof owner.session === "string" ? owner.session : null,
    state: item.state,
    revision: item.revision,
    updatedAt: item.updatedAt,
    data: JSON.stringify(item),
  };
}

const WORK_MIGRATIONS = [
  (db) => {
    db.exec(`
      CREATE TABLE work_items (
        id TEXT PRIMARY KEY,
        ordinal INTEGER NOT NULL UNIQUE,
        project_repo TEXT,
        key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        creator_session TEXT NOT NULL,
        integrator_session TEXT NOT NULL,
        owner_session TEXT,
        state TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL CHECK (json_valid(data))
      ) STRICT;
      CREATE INDEX work_items_repo ON work_items (project_repo);
      CREATE INDEX work_items_key ON work_items (key, creator_session);
      CREATE INDEX work_items_owner ON work_items (owner_session, state);
      CREATE INDEX work_items_state ON work_items (state);
      CREATE INDEX work_items_updated ON work_items (updated_at DESC, id);
      CREATE TABLE work_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        action TEXT NOT NULL,
        at TEXT NOT NULL,
        body TEXT NOT NULL CHECK (json_valid(body))
      ) STRICT;
      CREATE INDEX work_events_item ON work_events (item_id, seq);
      CREATE TRIGGER work_events_no_update BEFORE UPDATE ON work_events
        BEGIN SELECT RAISE(ABORT, 'work_events_append_only'); END;
      CREATE TRIGGER work_events_no_delete BEFORE DELETE ON work_events
        BEGIN SELECT RAISE(ABORT, 'work_events_append_only'); END;
      CREATE TABLE work_cutover (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        digest TEXT NOT NULL,
        item_count INTEGER NOT NULL CHECK (item_count >= 0)
      ) STRICT;
    `);
  },
];

function insertItem(db, item, ordinal) {
  const row = itemColumns(item);
  db.tagStore.run`
    INSERT INTO work_items (
      id, ordinal, project_repo, key, fingerprint, creator_session, integrator_session,
      owner_session, state, revision, updated_at, data
    ) VALUES (
      ${row.id}, ${ordinal}, ${row.projectRepo}, ${row.key}, ${row.fingerprint},
      ${row.creatorSession}, ${row.integratorSession}, ${row.ownerSession}, ${row.state},
      ${row.revision}, ${row.updatedAt}, ${row.data}
    )`;
}

function appendEvent(db, item, action, at = item.updatedAt) {
  db.tagStore.run`
    INSERT INTO work_events (item_id, revision, action, at, body)
    VALUES (${item.id}, ${item.revision}, ${action}, ${at}, ${JSON.stringify(item)})`;
}

function readItems(db, owners) {
  if (
    owners !== undefined &&
    (!Array.isArray(owners) || owners.some((id) => typeof id !== "string"))
  )
    throw new Error("workboard owner filter is invalid");
  const rows =
    owners === undefined
      ? db.tagStore.all`SELECT data FROM work_items ORDER BY ordinal ASC`
      : db.tagStore
          .all`SELECT data FROM work_items WHERE owner_session IN (SELECT value FROM json_each(${JSON.stringify(owners)})) ORDER BY ordinal ASC`;
  return validateItems(rows.map((row) => parseItemData(row.data)));
}

function openActiveStore(paths) {
  const info = lstatOrNull(paths.database);
  if (!info || info.isSymbolicLink() || !info.isFile())
    throw new Error("workboard is unreadable; inspect storage before retrying: database missing");
  let db;
  try {
    db = openOrkestSqlite(paths.database, { synchronous: "FULL" });
    const applicationId = db.tagStore.get`PRAGMA application_id`.application_id;
    const version = db.tagStore.get`PRAGMA user_version`.user_version;
    if (applicationId !== WORK_STORE_APPLICATION_ID || version !== WORK_STORE_SCHEMA_VERSION)
      throw new Error("workboard is unreadable; inspect storage before retrying");
    for (const table of ["work_items", "work_events", "work_cutover"]) {
      const row = db.tagStore.get`
        SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = ${table}`;
      if (!row) throw new Error("workboard is unreadable; inspect storage before retrying");
    }
    return db;
  } catch (error) {
    db?.close();
    const message = String(error?.message ?? error);
    if (/workboard/i.test(message)) throw error;
    throw new Error("workboard is unreadable; inspect storage before retrying", {
      cause: error,
    });
  }
}

function verifyBackup(paths, db) {
  const row = db.tagStore.get`SELECT digest, item_count FROM work_cutover WHERE singleton = 1`;
  if (!row) throw new Error("workboard is unreadable; inspect storage before retrying");
  const backup = readStableRegularFile(paths.backupBoard, WORK_STORE_BYTES + 1);
  if (!backup || digest(backup.bytes) !== row.digest)
    throw new Error("work_backup_changed: inspect work/work-legacy-v1 before continuing");
  const board = parseBoard(backup.bytes);
  if (board.items.length !== row.item_count)
    throw new Error("work_backup_changed: inspect work/work-legacy-v1 before continuing");
  return { backup, cutover: row };
}

function archiveExistingDatabase(paths) {
  const files = [paths.database, `${paths.database}-wal`, `${paths.database}-shm`].filter((file) =>
    lstatOrNull(file),
  );
  if (files.length === 0) return null;
  let target = path.join(paths.directory, "work-rollback-v1");
  for (let suffix = 2; lstatOrNull(target); suffix++)
    target = path.join(paths.directory, `work-rollback-v1-${suffix}`);
  ensureDirectory(target);
  for (const file of files) {
    const destination = path.join(target, path.basename(file));
    if (lstatOrNull(destination))
      throw new Error("unsafe_work_archive: archive destination already exists");
    renameSync(file, destination);
  }
  fsyncDirectory(target);
  fsyncDirectory(paths.directory);
  return target;
}

function archiveBackup(paths) {
  if (!lstatOrNull(paths.backup)) return;
  let target = path.join(paths.directory, "work-legacy-archive-v1");
  for (let suffix = 2; lstatOrNull(target); suffix++)
    target = path.join(paths.directory, `work-legacy-archive-v1-${suffix}`);
  ensureDirectory(target);
  const destination = path.join(target, WORK_STORE_BACKUP);
  if (lstatOrNull(destination))
    throw new Error("unsafe_work_archive: backup destination already exists");
  renameSync(paths.backup, destination);
  fsyncDirectory(target);
  fsyncDirectory(paths.directory);
}

function removeMigrationPending(paths) {
  const pending = markerState(paths.pending);
  if (!pending.exists) return;
  if (!pending.regular || pending.content !== WORK_STORE_MIGRATE_PENDING)
    throw new Error("workboard pending marker is malformed; inspect the work directory");
  unlinkSync(paths.pending);
  fsyncDirectory(paths.directory);
}

function fenceBoard(paths) {
  const info = lstatOrNull(paths.board);
  if (info) {
    if (exactFence(paths)) return;
    throw new Error("legacy_writer_conflict: work/board.json changed before fencing");
  }
  // Publish only a fully synced fence. A crash before rename leaves the backup authoritative.
  const staging = path.join(paths.directory, `.work-fence-${randomUUID()}`);
  mkdirSync(staging, { mode: 0o700 });
  try {
    writeAtomic(path.join(staging, "fence"), bytes(WORK_STORE_FENCE_TEXT));
    fsyncDirectory(staging);
    renameSync(staging, paths.board);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  fsyncDirectory(paths.directory);
}

function legacySource(paths) {
  const boardInfo = lstatOrNull(paths.board);
  const backupInfo = lstatOrNull(paths.backupBoard);
  if (boardInfo) {
    if (boardInfo.isSymbolicLink() || !boardInfo.isFile()) {
      if (exactFence(paths) && backupInfo) {
        const read = readStableRegularFile(paths.backupBoard, WORK_STORE_BYTES + 1);
        if (!read) throw new Error("workboard is unreadable; inspect storage before retrying");
        return { bytes: read.bytes, board: parseBoard(read.bytes), fromBackup: true };
      }
      throw new Error("unsafe_work_file: work/board.json must be a regular file");
    }
    if (backupInfo)
      throw new Error("legacy_writer_conflict: both work/board.json and its backup exist");
    const read = readStableRegularFile(paths.board, WORK_STORE_BYTES + 1);
    if (!read) throw new Error("workboard is unreadable; inspect storage before retrying");
    return { bytes: read.bytes, board: parseBoard(read.bytes), fromBackup: false };
  }
  if (exactFence(paths)) {
    throw new Error("legacy_writer_conflict: work/board.json is fenced without a backup");
  }
  if (backupInfo) {
    const read = readStableRegularFile(paths.backupBoard, WORK_STORE_BYTES + 1);
    if (!read) throw new Error("workboard is unreadable; inspect storage before retrying");
    return { bytes: read.bytes, board: parseBoard(read.bytes), fromBackup: true };
  }
  const empty = emptyBoardBytes();
  return { bytes: empty, board: parseBoard(empty), absent: true, fromBackup: false };
}

function importSnapshot(db, source) {
  const sourceDigest = digest(source.bytes);
  const snapshot = source.board.items;
  const cutover = db.tagStore.get`SELECT digest, item_count FROM work_cutover WHERE singleton = 1`;
  if (cutover) {
    if (cutover.digest !== sourceDigest || cutover.item_count !== snapshot.length)
      throw new Error("work_migration_snapshot_conflict: legacy snapshot changed after import");
    if (!isDeepStrictEqual(readItems(db), snapshot))
      throw new Error("work_migration_snapshot_conflict: database differs from legacy snapshot");
    return { imported: false };
  }
  const count = db.tagStore.get`SELECT COUNT(*) AS n FROM work_items`.n;
  if (count !== 0)
    throw new Error(
      "work_migration_snapshot_conflict: database already has items without a cutover",
    );
  for (const [index, item] of snapshot.entries()) {
    insertItem(db, item, index + 1);
    appendEvent(db, item, "import");
  }
  if (!isDeepStrictEqual(readItems(db), snapshot))
    throw new Error("work_migration_snapshot_conflict: imported snapshot differs");
  db.tagStore.run`INSERT INTO work_cutover (singleton, digest, item_count)
    VALUES (1, ${sourceDigest}, ${snapshot.length})`;
  return { imported: true };
}

function migrateLocked(paths) {
  const inspected = inspectState(paths);
  if (
    inspected.state === "broken" ||
    (inspected.state === "pending" && inspected.direction === "rollback")
  )
    throw stateError(inspected);
  if (inspected.state === "active") {
    using db = openActiveStore(paths);
    verifyBackup(paths, db);
    readItems(db);
    const items = db.tagStore.get`SELECT COUNT(*) AS n FROM work_items`.n;
    const events = db.tagStore.get`SELECT COUNT(*) AS n FROM work_events`.n;
    removeMigrationPending(paths);
    return {
      active: true,
      state: "active",
      items,
      events,
      database: paths.database,
      backup: paths.backup,
      migrated: false,
    };
  }
  if (inspected.state === "legacy") {
    const boardInfo = lstatOrNull(paths.board);
    const backupInfo = lstatOrNull(paths.backupBoard);
    if (boardInfo) {
      const read = readStableRegularFile(paths.board, WORK_STORE_BYTES + 1);
      if (!read) throw new Error("workboard is unreadable; inspect storage before retrying");
      parseBoard(read.bytes);
    }
    if (boardInfo && backupInfo) archiveBackup(paths);
    archiveExistingDatabase(paths);
  }
  const source = legacySource(paths);
  if (inspected.state === "legacy") {
    writeAtomic(paths.pending, bytes(WORK_STORE_MIGRATE_PENDING));
  }
  if (!lstatOrNull(paths.backup)) ensureDirectory(paths.backup);
  const backupInfo = lstatOrNull(paths.backupBoard);
  const boardInfo = lstatOrNull(paths.board);
  if (source.fromBackup) {
    if (!backupInfo || (boardInfo && !exactFence(paths)))
      throw new Error("legacy_writer_conflict: incomplete workboard migration state");
  } else {
    if (backupInfo)
      throw new Error("legacy_writer_conflict: backup already exists before migration");
    if (boardInfo) {
      renameSync(paths.board, paths.backupBoard);
      fsyncDirectory(paths.backup);
      fsyncDirectory(paths.directory);
    } else {
      writeAtomic(paths.backupBoard, source.bytes);
    }
  }
  fenceBoard(paths);
  const db = openOrkestSqlite(paths.database, { synchronous: "FULL" });
  try {
    migrateSchema(db, {
      applicationId: WORK_STORE_APPLICATION_ID,
      migrations: WORK_MIGRATIONS,
    });
    withImmediateTransaction(db, () => importSnapshot(db, source));
  } finally {
    db.close();
  }
  const backupRead = readStableRegularFile(paths.backupBoard, WORK_STORE_BYTES + 1);
  if (!backupRead || digest(backupRead.bytes) !== digest(source.bytes))
    throw new Error("work_migration_snapshot_conflict: backup differs from source snapshot");
  if (!lstatOrNull(paths.active)) writeAtomic(paths.active, bytes(WORK_STORE_ACTIVE_TEXT));
  if (workStoreState(paths.root) !== "active")
    throw new Error("workboard writer fence is broken; inspect the work directory");
  using activeDb = openActiveStore(paths);
  verifyBackup(paths, activeDb);
  const items = activeDb.tagStore.get`SELECT COUNT(*) AS n FROM work_items`.n;
  const events = activeDb.tagStore.get`SELECT COUNT(*) AS n FROM work_events`.n;
  removeMigrationPending(paths);
  return {
    active: true,
    state: "active",
    items,
    events,
    database: paths.database,
    backup: paths.backup,
    migrated: true,
  };
}

export function migrateWorkStore(base, { quiesced = false } = {}) {
  if (!quiesced)
    throw new Error(
      "quiescence_confirmation_required: stop every workboard reader and writer, then pass --quiesced",
    );
  const paths = workPaths(base);
  return withWorkLock(paths, () => migrateLocked(paths));
}

function legacyItems(paths) {
  if (!lstatOrNull(paths.board)) return [];
  const read = readStableRegularFile(paths.board, WORK_STORE_BYTES + 1);
  if (!read) throw new Error("workboard is unreadable; inspect storage before retrying");
  return parseBoard(read.bytes).items;
}

function capacity(items) {
  const snapshotBytes = Buffer.byteLength(JSON.stringify({ schema: WORK_SCHEMA, items }));
  return {
    items: items.length,
    remainingSlots: WORK_STORE_MAX_ITEMS - items.length,
    snapshotBytes,
    capacityWarning:
      items.length >= WORK_STORE_MAX_ITEMS * 0.9 || snapshotBytes >= WORK_STORE_BYTES * 0.9,
  };
}

// Export a complete logical snapshot, never the live SQLite files or event stream.
export function exportWorkStore(base, output) {
  const paths = workPaths(base);
  const inspected = inspectState(paths);
  let items;
  if (inspected.state === "active") {
    using db = openActiveStore(paths);
    verifyBackup(paths, db);
    items = readItems(db);
  } else if (inspected.state === "legacy" && lstatOrNull(paths.board)) {
    items = legacyItems(paths);
  } else if (inspected.state === "legacy") {
    throw new Error("No workboard to export");
  } else throw stateError(inspected);
  if (inspectState(paths).state !== inspected.state)
    throw new Error("Workboard changed storage during export");
  const target = path.join(realpathSync(path.dirname(output)), path.basename(output));
  const root = realpathSync(paths.root);
  if (target === root || target.startsWith(root + path.sep))
    throw new Error("Export outside the mailbox root");
  const data = bytes(JSON.stringify({ schema: WORK_SCHEMA, items }));
  parseBoard(data);
  // An exclusive hard link publishes only verified bytes and cannot replace a concurrent export.
  const staging = path.join(path.dirname(target), `.work-export-${randomUUID()}.tmp`);
  const fd = openSync(staging, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const copy = readStableRegularFile(staging);
    if (!copy || !copy.bytes.equals(data)) throw new Error("Snapshot verification failed");
    linkSync(staging, target);
  } finally {
    unlinkSync(staging);
  }
  fsyncDirectory(path.dirname(target));
  return { output: target, items: items.length, sha256: digest(data) };
}

export function workStoreStatus(base) {
  const paths = workPaths(base);
  const inspected = inspectState(paths);
  if (inspected.state === "legacy") {
    return {
      active: false,
      state: "legacy",
      ...capacity(legacyItems(paths)),
      events: 0,
      database: paths.database,
      backup: null,
    };
  }
  if (inspected.state === "pending")
    return {
      active: false,
      state: "pending",
      direction: inspected.direction,
      pending: true,
    };
  if (inspected.state === "broken") return { active: false, state: "broken", broken: true };
  using db = openActiveStore(paths);
  verifyBackup(paths, db);
  const items = readItems(db);
  return {
    active: true,
    state: "active",
    ...capacity(items),
    events: db.tagStore.get`SELECT COUNT(*) AS n FROM work_events`.n,
    schemaVersion: WORK_STORE_SCHEMA_VERSION,
    database: paths.database,
    backup: paths.backup,
  };
}

function validateUpdate(current, change, item) {
  const before = parseItemData(current.data);
  // A heartbeat can renew a lease without changing the domain revision. Compare
  // the full previous record under the write transaction to fence stale writers.
  if (
    current.revision !== change.expectedRevision ||
    !isDeepStrictEqual(before, change.expectedData) ||
    current.state === "accepted"
  )
    throw new Error(
      `work revision conflict: current revision ${current.revision}, state ${current.state}; read the item again`,
    );
  if (change.action !== "renew") {
    if (item.revision !== current.revision + 1 || change.event === false)
      throw new Error(
        "work revision conflict: updates must advance the revision and record an event",
      );
    return;
  }
  // Both hook implementations can rebind the owner to a /clear successor.
  // Only that operation may change owner metadata and must record the transfer.
  const isRebind = before.owner?.session !== item.owner?.session;
  const expected = {
    ...before,
    leaseExpiresAt: item.leaseExpiresAt,
    leaseTtlSeconds: item.leaseTtlSeconds,
    ...(isRebind && {
      owner: item.owner,
      revision: current.revision + 1,
      updatedAt: item.updatedAt,
    }),
  };
  if (
    !["claimed", "blocked"].includes(before.state) ||
    !before.owner?.session ||
    !item.owner?.session ||
    change.event !== isRebind ||
    !Number.isSafeInteger(item.leaseTtlSeconds) ||
    item.leaseTtlSeconds < 60 ||
    item.leaseTtlSeconds > 7200 ||
    typeof item.leaseExpiresAt !== "string" ||
    !Number.isFinite(Date.parse(item.leaseExpiresAt)) ||
    !isDeepStrictEqual(item, expected)
  )
    throw new Error("workboard renewal may only change a live claim lease or rebind its owner");
}

function applyChanges(db, request) {
  const changes = request?.changes;
  if (!Array.isArray(changes) || changes.length > WORK_STORE_MAX_ITEMS)
    throw new Error("workboard records are invalid; inspect storage before retrying");
  return withImmediateTransaction(db, () => {
    let applied = 0;
    for (const change of changes) {
      if (!change || typeof change !== "object" || Array.isArray(change))
        throw new Error("workboard records are invalid; inspect storage before retrying");
      const item = validateItem(change.item);
      if (change.op === "insert") {
        const existing = db.tagStore.get`SELECT revision FROM work_items WHERE id = ${item.id}`;
        if (existing) throw new Error("work creation key was already used; reload the item");
        const count = db.tagStore.get`SELECT COUNT(*) AS n FROM work_items`.n;
        if (count >= WORK_STORE_MAX_ITEMS)
          throw new Error(
            "workboard capacity is 1024 items across projects; no records are pruned automatically",
          );
        const ordinal = db.tagStore
          .get`SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM work_items`.next;
        insertItem(db, item, ordinal);
        if (change.event !== false)
          appendEvent(db, item, change.action ?? "create", change.at ?? item.updatedAt);
        applied++;
      } else if (change.op === "update") {
        const current = db.tagStore.get`
          SELECT revision, state, data FROM work_items WHERE id = ${item.id}`;
        if (!current) throw new Error("work item not found in this project");
        validateUpdate(current, change, item);
        const row = itemColumns(item);
        const updated = db.tagStore.run`
          UPDATE work_items SET
            project_repo = ${row.projectRepo}, key = ${row.key}, fingerprint = ${row.fingerprint},
            creator_session = ${row.creatorSession}, integrator_session = ${row.integratorSession},
            owner_session = ${row.ownerSession}, state = ${row.state}, revision = ${row.revision},
            updated_at = ${row.updatedAt}, data = ${row.data}
          WHERE id = ${item.id} AND revision = ${current.revision}`;
        if (updated.changes !== 1)
          throw new Error(
            `work revision conflict: current revision ${current.revision}, state ${current.state}; read the item again`,
          );
        if (change.event !== false)
          appendEvent(db, item, change.action ?? "update", change.at ?? item.updatedAt);
        applied++;
      } else {
        throw new Error("workboard records are invalid; inspect storage before retrying");
      }
    }
    return { applied };
  });
}

function readSnapshotItem(db, request) {
  const id = request?.id;
  if (typeof id !== "string" || !id)
    throw new Error("workboard records are invalid; inspect storage before retrying");
  db.exec("BEGIN");
  try {
    const row = db.tagStore.get`SELECT data FROM work_items WHERE id = ${id}`;
    if (!row) {
      db.exec("COMMIT");
      return { item: null, states: {} };
    }
    const item = parseItemData(row.data);
    const states = {};
    if (Array.isArray(item.dependencies)) {
      for (const dependency of item.dependencies) {
        if (typeof dependency !== "string") continue;
        const dependencyRow = db.tagStore
          .get`SELECT state FROM work_items WHERE id = ${dependency}`;
        if (dependencyRow) states[dependency] = dependencyRow.state;
      }
    }
    db.exec("COMMIT");
    return { item, states };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Keep the original error.
    }
    throw error;
  }
}

export function workStoreBridge(base, operation, request = {}) {
  const paths = workPaths(base);
  const inspected = inspectState(paths);
  if (inspected.state !== "active") throw stateError(inspected);
  try {
    if (operation === "snapshot_item") {
      using db = openActiveStore(paths);
      return readSnapshotItem(db, request);
    }
    if (operation === "list") {
      using db = openActiveStore(paths);
      return readItems(db, request?.owners);
    }
    if (operation === "get") {
      using db = openActiveStore(paths);
      if (typeof request?.id !== "string" || !request.id)
        throw new Error("workboard records are invalid; inspect storage before retrying");
      const row = db.tagStore.get`SELECT data FROM work_items WHERE id = ${request.id}`;
      return row ? parseItemData(row.data) : null;
    }
    if (operation === "states") {
      if (!Array.isArray(request?.ids))
        throw new Error("workboard records are invalid; inspect storage before retrying");
      using db = openActiveStore(paths);
      const states = {};
      for (const id of request.ids.slice(0, WORK_STORE_MAX_ITEMS)) {
        if (typeof id !== "string") continue;
        const row = db.tagStore.get`SELECT state FROM work_items WHERE id = ${id}`;
        if (row) states[id] = row.state;
      }
      return states;
    }
    if (operation === "apply") {
      using db = openActiveStore(paths);
      return applyChanges(db, request);
    }
  } catch (error) {
    const message = String(error?.message ?? error);
    if (
      /workboard|work_|work item|work revision|work creation|unsafe_work|quiescence/i.test(message)
    )
      throw error;
    throw new Error("workboard is unreadable; inspect storage before retrying", {
      cause: error,
    });
  }
  throw new Error("unknown work-store bridge operation");
}

function rollbackLocked(paths) {
  const inspected = inspectState(paths);
  if (inspected.state === "legacy") return { active: false, state: "legacy", rolledBack: false };
  if (inspected.state === "broken") throw stateError(inspected);
  if (inspected.state === "pending" && inspected.direction === "migrate")
    throw new Error(
      `workboard migration is pending; finish it with: work-store.mjs migrate --base ${paths.root} --quiesced`,
    );
  const db = openActiveStore(paths);
  let items;
  let events;
  try {
    const { backup, cutover } = verifyBackup(paths, db);
    const backupDigest = digest(backup.bytes);
    db.exec("BEGIN");
    try {
      items = readItems(db);
      events = db.tagStore.get`SELECT COUNT(*) AS n FROM work_events`.n;
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Keep the original error.
      }
      throw error;
    }
    if (backupDigest !== cutover.digest)
      throw new Error("work_backup_changed: inspect work/work-legacy-v1 before continuing");
    const board = { schema: WORK_SCHEMA, items };
    const boardBytes = bytes(JSON.stringify(board));
    const current = lstatOrNull(paths.board);
    const retireFence = current !== null && exactFence(paths);
    if (current && !retireFence) {
      if (current.isSymbolicLink() || !current.isFile())
        throw new Error("workboard writer fence is broken; inspect the work directory");
      const existing = readStableRegularFile(paths.board, WORK_STORE_BYTES + 1);
      if (!existing || !isDeepStrictEqual(parseBoard(existing.bytes).items, items))
        throw new Error(
          "work_rollback_snapshot_conflict: work/board.json differs from the SQLite snapshot",
        );
    }
    writeAtomic(paths.pending, bytes(WORK_STORE_ROLLBACK_PENDING));
    if (retireFence) {
      const retired = path.join(paths.backup, "fence-retired");
      let target = retired;
      for (let suffix = 2; lstatOrNull(target); suffix++) target = `${retired}-${suffix}`;
      renameSync(paths.board, target);
      fsyncDirectory(paths.backup);
      fsyncDirectory(paths.directory);
    }
    writeAtomic(paths.board, boardBytes);
    const written = readStableRegularFile(paths.board, WORK_STORE_BYTES + 1);
    if (
      !written ||
      !isDeepStrictEqual(parseBoard(written.bytes).items, items) ||
      digest(written.bytes) !== digest(boardBytes)
    )
      throw new Error("work_rollback_snapshot_conflict: restored board differs from the snapshot");
  } finally {
    db.close();
  }
  if (lstatOrNull(paths.active)) unlinkSync(paths.active);
  if (lstatOrNull(paths.pending)) unlinkSync(paths.pending);
  fsyncDirectory(paths.directory);
  const archive = archiveExistingDatabase(paths);
  return {
    active: false,
    state: "legacy",
    rolledBack: true,
    items: items.length,
    events,
    database: paths.database,
    backup: paths.backup,
    archive,
  };
}

export function rollbackWorkStore(base, { quiesced = false } = {}) {
  if (!quiesced)
    throw new Error(
      "quiescence_confirmation_required: stop every workboard reader and writer, then pass --quiesced",
    );
  const paths = workPaths(base);
  return withWorkLock(paths, () => rollbackLocked(paths));
}

export const auditWorkStore = workStoreStatus;
export const isWorkStoreActive = (base) => workStoreState(base) === "active";

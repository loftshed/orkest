import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  knownEngines,
  loadCachedModelCatalog,
  loadFamiliesSchema,
  resolveTeamModel,
  supportedEfforts,
} from "./families-schema.mjs";
import { migrateSchema, openOrkestSqlite, withImmediateTransaction } from "./orkest-sqlite.mjs";
import { createCheckpointTables, sweepExpiredStaging } from "./outbox-checkpoint.mjs";
import { backupLegacyRooms } from "./outbox-migration.mjs";
import {
  appendInTransaction,
  assertOwner,
  createOutbox,
  installEventProjection,
  localStream,
} from "./outbox.mjs";
import { installNotificationHistory, installProjectionHistory } from "./projection-history.mjs";
import { completeRoomCommand, createRoomCommands, previousRoomCommand } from "./room-commands.mjs";
import { isRoomProjectCurrent, roomProject } from "./room-project.mjs";
import { cacheHome, runtimeReference } from "./runtime-paths.mjs";

export const ROOM_SCHEMA = "agent-executor.room.v1";
export const CHIEF_FOCUS_TEXT = "Ork Chief — machine-wide master orchestrator";
const ID = /^[\w-]{1,80}$/u;

export function readLiveChiefSession(root = mailboxRoot()) {
  try {
    const raw = JSON.parse(readFileSync(path.join(root, "chief.json"), "utf8"));
    return raw?.schema === "ork.chief.v1" && typeof raw.session === "string" ? raw.session : null;
  } catch {
    return null;
  }
}

export function cleanNonChiefFocus(peer, liveChiefSession = null) {
  const focus = typeof peer?.focus === "string" ? peer.focus.trim() : "";
  if (focus === CHIEF_FOCUS_TEXT && peer?.session !== liveChiefSession) return "";
  return focus;
}

/**
 * A room's place in history. Absent means active, so legacy rooms stay current until someone
 * archives them; age alone never archives a room or accepts its work.
 */
export const ROOM_LIFECYCLES = Object.freeze(["active", "archived", "cancelled"]);

export function roomLifecycle(room) {
  return room?.lifecycle ?? "active";
}

export function isActiveRoom(room) {
  return roomLifecycle(room) === "active";
}

/** Archive and cancellation close new dispatch authority; existing work stays observable. */
export function requireActiveRoom(room) {
  const lifecycle = roomLifecycle(room);
  if (lifecycle === "active") return;
  throw Object.assign(
    new Error(
      `Room ${room.id} is ${lifecycle}; it accepts no new dispatch. Inspect it with ork rooms reopen-view --room ${room.id}` +
        (lifecycle === "archived"
          ? `, or resume it with ork rooms reactivate --room ${room.id}`
          : ""),
    ),
    { code: "ROOM_NOT_ACTIVE", lifecycle },
  );
}

const rolesPath = runtimeReference("workforce-roles.json");
export const WORKFORCE_ROLES = JSON.parse(readFileSync(rolesPath, "utf8"));
const ROLE_ALIASES = new Map(
  Object.values(WORKFORCE_ROLES).flatMap((role) => [
    [role.id, role.id],
    ...(role.aliases || []).map((alias) => [alias, role.id]),
  ]),
);

export function normalizeWorkforceRole(value) {
  if (value === undefined || value === null) return;
  if (typeof value !== "string") throw new Error("Invalid workforce role");
  const key = value.trim().toLowerCase();
  if (key === "native") return "native";
  const resolved = ROLE_ALIASES.get(key);
  if (!resolved) throw new Error(`Invalid workforce role: ${value}`);
  return resolved;
}

export function workforceRoleInfo(value) {
  const id = normalizeWorkforceRole(value);
  return id ? WORKFORCE_ROLES[id] : undefined;
}

export function resolveWorktreeMarkerPath(cwd) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
  try {
    const dotGit = readFileSync(path.join(cwd, ".git"), "utf8");
    const match = /^gitdir:\s*(.+)$/mu.exec(dotGit);
    if (!match) return;
    const gitDir = path.resolve(cwd, match[1].trim());
    return path.join(gitDir, "orkest.json");
  } catch {
    return;
  }
}

function alignCanonicalPath(candidate, reference) {
  if (!candidate) return;
  const resolved = path.resolve(candidate);
  if (!reference || resolved === reference) return resolved;
  try {
    if (realpathSync(resolved) === realpathSync(reference)) return reference;
  } catch {
    // Keep the resolved path when either path does not exist on disk.
  }
  return resolved;
}

export function detectWorktree(cwd, existing, referenceCwd) {
  const resolvedCwd =
    typeof cwd === "string" && path.isAbsolute(cwd) ? path.resolve(cwd) : undefined;
  const markerPath = resolveWorktreeMarkerPath(resolvedCwd);
  if (markerPath) {
    try {
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      if (
        marker &&
        typeof marker === "object" &&
        typeof marker.disposable === "boolean" &&
        (marker.parentCwd === undefined ||
          (typeof marker.parentCwd === "string" && path.isAbsolute(marker.parentCwd)))
      ) {
        const isSameTarget = !existing?.path || path.resolve(existing.path) === resolvedCwd;
        const isDisposable =
          Boolean(marker.disposable) && (!isSameTarget || existing?.disposable !== false);
        const parentCwd = alignCanonicalPath(
          marker.parentCwd || (isSameTarget ? existing?.parentCwd : undefined),
          referenceCwd,
        );
        if (!isDisposable || parentCwd) {
          const slug =
            (typeof marker.slug === "string" && marker.slug.trim()) ||
            (isSameTarget && typeof existing?.slug === "string" && existing.slug.trim()) ||
            path.basename(resolvedCwd);
          const branch =
            (typeof marker.branch === "string" && marker.branch.trim()) ||
            (isSameTarget ? existing?.branch : undefined);
          return {
            path: resolvedCwd,
            ...(branch && { branch }),
            disposable: isDisposable,
            ...(parentCwd && { parentCwd }),
            slug,
          };
        }
      }
    } catch {
      // Ignore missing or unreadable orkest.json and fall back to existing metadata.
    }
  }
  if (!existing || typeof existing !== "object" || typeof existing.disposable !== "boolean") return;
  if (
    existing.path &&
    resolvedCwd &&
    alignCanonicalPath(existing.path, resolvedCwd) !== resolvedCwd
  ) {
    return;
  }
  const wtPath = existing.path ? path.resolve(existing.path) : resolvedCwd;
  const parentCwd = alignCanonicalPath(existing.parentCwd, referenceCwd);
  const slug = existing.slug || (wtPath ? path.basename(wtPath) : undefined);
  return {
    ...(wtPath && { path: wtPath }),
    ...(existing.branch && { branch: existing.branch }),
    ...(existing.baseBranch && { baseBranch: existing.baseBranch }),
    disposable: existing.disposable,
    ...(parentCwd && { parentCwd }),
    ...(slug && { slug }),
  };
}

export function resolveMemberWorktree(member, roomCwd) {
  if (!member || typeof member !== "object") return;
  const existing = member.worktree;
  const isMovedAway = Boolean(
    existing?.path &&
    member.cwd &&
    alignCanonicalPath(member.cwd, existing.path) !== path.resolve(existing.path) &&
    (!existing.parentCwd ||
      alignCanonicalPath(member.cwd, existing.parentCwd) !== path.resolve(existing.parentCwd)),
  );
  const candidates = [
    member.cwd,
    member.session?.cwd,
    member.progress?.cwd,
    !isMovedAway && existing?.path,
  ].filter((item) => typeof item === "string" && path.isAbsolute(item));
  for (const candidate of candidates) {
    if (!resolveWorktreeMarkerPath(candidate)) continue;
    const detected = detectWorktree(candidate, isMovedAway ? undefined : existing, roomCwd);
    if (detected) return detected;
  }
  if (!isMovedAway && existing && typeof existing === "object") {
    return detectWorktree(existing.path || candidates[0], existing, roomCwd);
  }
}

export function refreshMemberWorktrees(room) {
  if (!room || typeof room !== "object") return room;
  for (const member of [room.conductor, ...(Array.isArray(room.agents) ? room.agents : [])]) {
    if (!member) continue;
    const detectedWorktree =
      resolveMemberWorktree(member, room.cwd) ||
      (member === room.conductor && !member.cwd
        ? detectWorktree(room.cwd, member.worktree, room.cwd)
        : undefined);
    if (detectedWorktree) member.worktree = detectedWorktree;
    else delete member.worktree;
  }
  return room;
}

export function mailboxRoot(env = process.env) {
  return path.join(cacheHome(env), "mailbox-v1");
}

export function roomPath(id, root = mailboxRoot()) {
  if (typeof id !== "string" || !ID.test(id))
    throw new Error("Room ID must contain 1–80 letters, digits, underscores or hyphens");
  return path.join(root, "rooms", `${id}.json`);
}

export async function loadPresets() {
  return JSON.parse(await readFile(runtimeReference("swarm-presets.json"), "utf8"));
}

/** Team shorthand is resolved by the runner's live catalog and families.json, never pinned here. */
export function parseTeam(text, options = {}) {
  if (typeof text !== "string" || !text.trim()) throw new Error("A nonempty team is required");
  const schema = options.schema || loadFamiliesSchema();
  const catalog =
    options.catalog === undefined
      ? loadCachedModelCatalog({ cacheDir: options.cacheDir })
      : options.catalog;
  const validateCatalog =
    options.validateCatalog === undefined ? Boolean(options.catalog) : options.validateCatalog;
  const engines = knownEngines(schema);
  const efforts = supportedEfforts(schema, catalog);
  const members = [];
  for (const raw of text.split(",")) {
    const match =
      /^([a-z][a-z0-9_-]*):([^*@,\s]+?)(?:@([A-Za-z0-9_-]+))?(?:\*(\d+))?(?:@([A-Za-z0-9_-]+))?$/u.exec(
        raw.trim(),
      );
    if (!match || !engines.has(match[1]) || (match[3] && match[5])) {
      throw new Error(`Invalid team member: ${raw}`);
    }
    const [, engine, selection, roleBefore, copies = "1", roleAfter] = match;
    const workforceRole =
      roleBefore || roleAfter ? normalizeWorkforceRole(roleBefore || roleAfter) : undefined;
    const count = Number(copies);
    if (count < 1 || count > 64 || members.length + count > 64)
      throw new Error("A room supports 1–64 members");
    const parts = selection.split(":");
    if (parts.some((part) => !part)) throw new Error(`Invalid team member: ${raw}`);
    const effort =
      parts.length > 1 && efforts.has(parts.at(-1).toLowerCase())
        ? parts.pop().toLowerCase()
        : undefined;
    const tier = parts.join(":");
    const model = resolveTeamModel(engine, tier, effort, { schema, catalog, validateCatalog });
    for (let i = 0; i < count; i++)
      members.push({
        engine,
        model,
        ...(effort && { effort }),
        ...(workforceRole && { workforceRole }),
        label: tier,
      });
  }
  return members;
}

export function validateRoom(room) {
  if (
    !room ||
    room.schema !== ROOM_SCHEMA ||
    typeof room.id !== "string" ||
    !ID.test(room.id) ||
    !Array.isArray(room.agents)
  )
    throw new Error("Invalid swarm room: expected agent-executor.room.v1, id and agents");
  if (room.agents.length > 64) throw new Error("A room supports at most 64 members");
  if (room.cwd !== undefined && (typeof room.cwd !== "string" || !path.isAbsolute(room.cwd)))
    throw new Error("Room checkout must be an absolute path");
  if (
    room.authority !== undefined &&
    (typeof room.authority !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(room.authority))
  )
    throw new Error("Invalid room authority team");
  for (const key of ["group", "title", "machine"])
    if (
      room[key] !== undefined &&
      (typeof room[key] !== "string" ||
        !room[key].trim() ||
        room[key].length > 160 ||
        [...room[key]].some(
          (character) => character.codePointAt(0) < 32 || character.codePointAt(0) === 127,
        ))
    )
      throw new Error(`Invalid room ${key}`);
  const ENGINES = knownEngines();
  const ids = new Set();
  for (const agent of room.agents) {
    if (
      !agent ||
      typeof agent.id !== "string" ||
      !ID.test(agent.id) ||
      ids.has(agent.id) ||
      !ENGINES.has(agent.engine) ||
      typeof agent.model !== "string"
    )
      throw new Error("Invalid or duplicate room member");
    ids.add(agent.id);
  }
  if (ids.has("conductor")) throw new Error("conductor is reserved for the root coordinator");
  if (room.swarm) {
    const { maxAgents, maxDepth } = room.swarm;
    if (
      !Number.isSafeInteger(maxAgents) ||
      maxAgents < 1 ||
      maxAgents > 64 ||
      !Number.isSafeInteger(maxDepth) ||
      maxDepth < 1 ||
      maxDepth > 8
    )
      throw new Error("Swarm limits require 1–64 agents and 1–8 levels");
    if (room.agents.length > maxAgents) throw new Error("Swarm agent limit reached");
    if (!ENGINES.has(room.conductor?.engine)) throw new Error("A swarm needs a coordinator engine");
  }
  for (const agent of room.agents) {
    if (agent.role !== undefined && !["lead", "worker"].includes(agent.role))
      throw new Error("Invalid swarm role");
    const visited = new Set([agent.id]);
    let parent = agent.parent || "conductor";
    let depth = 1;
    while (parent !== "conductor") {
      const lead = room.agents.find((entry) => entry.id === parent);
      if (!lead || lead.role !== "lead" || visited.has(parent))
        throw new Error("Swarm parent must be an existing lead without a cycle");
      visited.add(parent);
      depth++;
      parent = lead.parent || "conductor";
    }
    if (room.swarm && depth > room.swarm.maxDepth) throw new Error("Swarm depth limit reached");
  }
  for (const member of [room.conductor, ...room.agents]) {
    if (!member) continue;
    if (member.workforceRole !== undefined)
      member.workforceRole = normalizeWorkforceRole(member.workforceRole);
    if (
      member.cwd !== undefined &&
      (typeof member.cwd !== "string" || !path.isAbsolute(member.cwd))
    )
      throw new Error("Member working folder must be an absolute path");
    if (
      member.worktree !== undefined &&
      (!member.worktree ||
        typeof member.worktree !== "object" ||
        Array.isArray(member.worktree) ||
        typeof member.worktree.disposable !== "boolean" ||
        (member.worktree.path !== undefined &&
          (typeof member.worktree.path !== "string" || !path.isAbsolute(member.worktree.path))) ||
        (member.worktree.parentCwd !== undefined &&
          (typeof member.worktree.parentCwd !== "string" ||
            !path.isAbsolute(member.worktree.parentCwd))) ||
        (member.worktree.branch !== undefined && typeof member.worktree.branch !== "string") ||
        (member.worktree.baseBranch !== undefined &&
          typeof member.worktree.baseBranch !== "string") ||
        (member.worktree.slug !== undefined && typeof member.worktree.slug !== "string"))
    )
      throw new Error("Invalid member worktree metadata");
    if (
      member.session &&
      (typeof member.session.id !== "string" ||
        !member.session.id ||
        !ENGINES.has(member.session.engine) ||
        typeof member.session.machine !== "string" ||
        !path.isAbsolute(member.session.cwd || ""))
    )
      throw new Error("Invalid member session binding");
    if (
      member.dispatch &&
      (!path.isAbsolute(member.dispatch.taskDir || "") ||
        typeof member.dispatch.taskId !== "string" ||
        !member.dispatch.taskId ||
        typeof member.dispatch.requestId !== "string" ||
        !ID.test(member.dispatch.requestId) ||
        !["native", "executor"].includes(member.dispatch.transport))
    )
      throw new Error("Invalid member dispatch binding");
  }
  if (
    room.services !== undefined &&
    (!Array.isArray(room.services) ||
      room.services.some((svc) => !svc || typeof svc !== "object" || Array.isArray(svc)))
  )
    throw new Error("Invalid room services metadata");
  if (
    room.update !== undefined &&
    (!room.update || typeof room.update !== "object" || Array.isArray(room.update))
  )
    throw new Error("Invalid room update metadata");
  if (room.lifecycle !== undefined && !ROOM_LIFECYCLES.includes(room.lifecycle))
    throw new Error("Room lifecycle must be active, archived or cancelled");
  if (
    room.lifecycleHistory !== undefined &&
    (!Array.isArray(room.lifecycleHistory) ||
      room.lifecycleHistory.some(
        (entry) =>
          !entry ||
          typeof entry !== "object" ||
          !ROOM_LIFECYCLES.includes(entry.to) ||
          !Number.isFinite(entry.at),
      ))
  )
    throw new Error("Invalid room lifecycle history");
  return refreshMemberWorktrees(room);
}

export function addMembers(room, members, { parent = "conductor", workforceRole, cwd } = {}) {
  if (room.agents.length + members.length > 64)
    throw new Error("A room supports at most 64 members");
  const defaultRole = workforceRole ? normalizeWorkforceRole(workforceRole) : undefined;
  const defaultCwd = cwd ? path.resolve(cwd) : undefined;
  for (const member of members) {
    let index = 1;
    const stem = member.label.replaceAll(/[^\w-]/gu, "-").slice(0, 60);
    while (room.agents.some((agent) => agent.id === `${stem}-${index}`)) index++;
    const resolvedRole = member.workforceRole
      ? normalizeWorkforceRole(member.workforceRole)
      : defaultRole;
    const resolvedCwd = member.cwd ? path.resolve(member.cwd) : defaultCwd;
    const worktree = detectWorktree(
      resolvedCwd || member.worktree?.path,
      member.worktree,
      room.cwd,
    );
    room.agents.push({
      ...member,
      ...(resolvedRole && { workforceRole: resolvedRole }),
      ...(resolvedCwd && { cwd: resolvedCwd }),
      ...(worktree && { worktree }),
      id: `${stem}-${index}`,
      parent,
      status: "queued",
      output: [],
    });
  }
  return room;
}

export function createRoom(
  members,
  {
    id = randomUUID(),
    cwd = process.cwd(),
    now = Date.now(),
    swarm = { maxAgents: 64, maxDepth: 8 },
    engine,
  } = {},
) {
  const conductorEngine = engine || members?.[0]?.engine || "codex";
  const room = addMembers(
    {
      schema: ROOM_SCHEMA,
      id,
      cwd: path.resolve(cwd),
      createdAt: now,
      updatedAt: now,
      swarm,
      conductor: { engine: conductorEngine, status: "idle" },
      agents: [],
      messages: [],
      accounts: [],
    },
    members,
  );
  return validateRoom(room);
}

export function roomsDbPath(root = mailboxRoot()) {
  return path.join(root, "rooms.db");
}

export const ROOMS_INDEX_SCHEMA = "orkest.rooms-index.v1";

/** Display-only sidecar for readers without SQLite (ork-fast). Never coordination authority. */
export function roomsIndexPath(root = mailboxRoot()) {
  return path.join(root, "rooms-index.json");
}

function roomIndexSessions(room) {
  const found = new Set();
  const add = (value) => {
    if (typeof value === "string" && value) found.add(value);
  };
  const visit = (member) => {
    if (!member || typeof member !== "object" || Array.isArray(member)) return;
    if (typeof member.session === "string") add(member.session);
    else add(member.session?.id);
    add(member.mailboxSession);
    add(member.nativeSession);
    add(member.activitySource?.session);
    if (Array.isArray(member.previousSessions)) for (const id of member.previousSessions) add(id);
  };
  visit(room.conductor);
  if (Array.isArray(room.agents)) for (const agent of room.agents) visit(agent);
  add(room.promotion?.session);
  add(room.parent?.session);
  return [...found].sort((a, b) => a.localeCompare(b));
}

export function isClosedRoom(room) {
  const lifecycle = typeof room?.lifecycle === "string" ? room.lifecycle.toLowerCase() : "";
  const status = typeof room?.status === "string" ? room.status.toLowerCase() : "";
  return (
    Boolean(room?.closedAt || room?.archivedAt || room?.cancelledAt) ||
    ["archived", "cancelled"].includes(lifecycle) ||
    ["archived", "cancelled", "closed", "completed"].includes(status)
  );
}

export function roomsIndexEntry(room) {
  return {
    id: room.id,
    ...(typeof room.cwd === "string" && room.cwd && { cwd: room.cwd }),
    ...(Number.isFinite(room.updatedAt) && { updatedAt: room.updatedAt }),
    closed: isClosedRoom(room),
    sessions: roomIndexSessions(room),
  };
}

/**
 * Rebuild the index from committed rows under a write transaction, so concurrent writers serialize
 * and the last writer always publishes the newest state. On failure, remove the index: readers then
 * treat the store conservatively instead of trusting an outdated summary.
 */
function refreshRoomsIndex(db, root) {
  const target = roomsIndexPath(root);
  try {
    withImmediateTransaction(db, () => {
      const rooms = db.tagStore.all`SELECT data FROM rooms ORDER BY id ASC`.map((row) =>
        roomsIndexEntry(JSON.parse(row.data)),
      );
      const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(
          temporary,
          `${JSON.stringify({ schema: ROOMS_INDEX_SCHEMA, generatedAt: Date.now(), rooms })}\n`,
          { mode: 0o600, flag: "wx" },
        );
        renameSync(temporary, target);
      } finally {
        rmSync(temporary, { force: true });
      }
    });
  } catch {
    try {
      unlinkSync(target);
    } catch {
      // A missing index already means "unknown" to its readers.
    }
  }
}

function validateRawRoom(room, id) {
  if (
    !room ||
    typeof room !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(room))
  )
    throw new Error("Invalid room: expected a plain object");
  if (room.id !== id) throw new Error("Cannot change room identity");
  return room;
}

function missingRoom(id) {
  return Object.assign(new Error(`Room not found: ${id}`), { code: "ENOENT" });
}

function legacyFiles(root) {
  try {
    const directory = path.join(root, "rooms");
    if (!lstatSync(directory).isDirectory())
      throw new Error("Legacy room directory must be a real directory");
    return readdirSync(directory)
      .filter((file) => file.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function legacyRecord(root, file) {
  const id = file.slice(0, -5);
  const source = roomPath(id, root);
  const fd = openSync(
    source,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  let raw, info;
  try {
    info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) throw new Error("Legacy room must be a regular file");
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const room = JSON.parse(raw);
  if (!room || typeof room !== "object" || Array.isArray(room))
    throw new Error("Invalid room: expected a plain object");
  if (room.id !== undefined && room.id !== id)
    throw new Error("Room identity does not match its filename");
  room.id ??= id;
  validateRawRoom(room, id);
  const digest = createHash("sha256").update(`${info.ino}:${info.mtimeNs}:${raw}`).digest("hex");
  const updated = room.updatedAt;
  const timestamp = typeof updated === "number" ? updated : Date.parse(updated);
  room.updatedAt ??= Number(info.mtimeMs);
  return {
    room,
    source,
    info,
    digest,
    updatedAt: Number.isFinite(timestamp) ? Math.trunc(timestamp) : Number(info.mtimeMs),
  };
}

function assertRoomOwner(db, id, expectedRevision) {
  assertOwner(db, {
    ...localStream(db, `room:${id}`),
    kind: "room.summary",
    entity: id,
    expectedRevision,
  });
}

function projectRoomHint(db, room, isRemoved) {
  db.tagStore.run`DELETE FROM outbox_room_hints WHERE room=${room.id}`;
  if (isRemoved || isClosedRoom(room)) return;
  for (const session of roomIndexSessions(room)) {
    db.tagStore.run`INSERT INTO outbox_room_hints VALUES(${room.id},${session})`;
  }
}

function recordRoomState(db, room, isRemoved = false) {
  const project = roomProject(db, room, {
    removed: isRemoved,
    closing: !isRemoved && isClosedRoom(room),
  });
  appendInTransaction(db, {
    scope: "rooms-local",
    entity: room.id,
    kind: "room.record",
    body: { removed: isRemoved, room: isRemoved ? null : room, ...project },
  });
  appendInTransaction(db, {
    scope: `room:${room.id}`,
    entity: room.id,
    kind: "room.summary",
    body: {
      removed: isRemoved,
      lifecycle: ["archived", "cancelled"].includes(room.lifecycle) ? room.lifecycle : "active",
      members: Array.isArray(room.agents) ? room.agents.length : 0,
    },
  });
}

export const ROOMS_APPLICATION_ID = 1_330_793_298;
const MAX_ROOM_CAS_ATTEMPTS = 32;
const ROOMS_MIGRATIONS = [
  (connection) =>
    connection.exec(`
    CREATE TABLE rooms (
      id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated_at INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL CHECK (json_valid(data))
    ) STRICT;
    CREATE INDEX rooms_updated_at ON rooms (updated_at DESC);
    CREATE INDEX rooms_cwd ON rooms (cwd);
    CREATE TABLE legacy_room_imports (file TEXT PRIMARY KEY, digest TEXT NOT NULL) STRICT;
  `),
  // Derived from the stored record, so every writer stays correct without knowing the column.
  (connection) =>
    connection.exec(`
    ALTER TABLE rooms ADD COLUMN lifecycle TEXT
      GENERATED ALWAYS AS (coalesce(json_extract(data, '$.lifecycle'), 'active')) VIRTUAL;
    CREATE INDEX rooms_lifecycle ON rooms (lifecycle, updated_at DESC);
  `),
  (db) => {
    backupLegacyRooms(db);
    createOutbox(db);
    const rows = db.tagStore.iterate`SELECT data FROM rooms ORDER BY id`;
    for (const row of rows) {
      recordRoomState(db, JSON.parse(row.data));
    }
  },
  createCheckpointTables,
  (db) => {
    db.exec(
      "CREATE TABLE outbox_room_hints(room TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(room,session)) STRICT; CREATE INDEX outbox_hint_sessions ON outbox_room_hints(session)",
    );
    const rows = db.tagStore.iterate`SELECT data FROM rooms`;
    for (const row of rows) projectRoomHint(db, JSON.parse(row.data), false);
  },
  (db) =>
    db.exec(
      "ALTER TABLE outbox_staging ADD COLUMN touched_ms INTEGER NOT NULL DEFAULT 0; CREATE INDEX outbox_staging_age ON outbox_staging(touched_ms)",
    ),
  (db) => {
    // Old handles may already have checked user_version before the cutover acquired its lock.
    db.exec(`
      CREATE TRIGGER outbox_guard_insert BEFORE INSERT ON rooms WHEN orkest_outbox_writer() <> 1 BEGIN SELECT RAISE(ABORT,'outbox_writer_required'); END;
      CREATE TRIGGER outbox_guard_update BEFORE UPDATE ON rooms WHEN orkest_outbox_writer() <> 1 BEGIN SELECT RAISE(ABORT,'outbox_writer_required'); END;
      CREATE TRIGGER outbox_guard_delete BEFORE DELETE ON rooms WHEN orkest_outbox_writer() <> 1 BEGIN SELECT RAISE(ABORT,'outbox_writer_required'); END;
    `);
  },
  (db) =>
    db.exec(`
    CREATE TABLE outbox_receipts (origin TEXT NOT NULL,epoch TEXT NOT NULL,scope TEXT NOT NULL,kind TEXT NOT NULL,entity TEXT NOT NULL,received_ms INTEGER NOT NULL,
      PRIMARY KEY(origin,epoch,scope,kind,entity)) STRICT;
    CREATE TRIGGER outbox_record_receipt AFTER INSERT ON outbox_views WHEN NEW.kind IN ('peer.presence','monitor.quota') BEGIN
      INSERT INTO outbox_receipts VALUES(NEW.origin,NEW.epoch,NEW.scope,NEW.kind,NEW.entity,CAST(unixepoch('subsec')*1000 AS INTEGER));
    END;
    CREATE TRIGGER outbox_refresh_receipt AFTER UPDATE ON outbox_views WHEN NEW.kind IN ('peer.presence','monitor.quota') BEGIN
      INSERT INTO outbox_receipts VALUES(NEW.origin,NEW.epoch,NEW.scope,NEW.kind,NEW.entity,CAST(unixepoch('subsec')*1000 AS INTEGER))
      ON CONFLICT(origin,epoch,scope,kind,entity) DO UPDATE SET received_ms=excluded.received_ms;
    END;
  `),
  createRoomCommands,
  installEventProjection,
  installProjectionHistory,
  installNotificationHistory,
];

export const ROOMS_SCHEMA_VERSION = ROOMS_MIGRATIONS.length;

export function auditLegacyRooms(root) {
  const files = legacyFiles(root);
  const valid = validLegacyRecords(root);
  return {
    candidates: files.length,
    readable: valid.length,
    unsupported: files.length - valid.length,
    sharedFiles: valid.filter((row) => row.info.nlink > 1n).length,
  };
}

function validLegacyRecords(root) {
  const records = [];
  for (const file of legacyFiles(root)) {
    try {
      records.push({ file, ...legacyRecord(root, file) });
    } catch {
      // Invalid legacy files stay discoverable so listRooms can report their errors.
    }
  }
  return records;
}

/** Commit imports before archiving. The ledger makes interrupted archival safe to resume. */
function syncLegacyRoomFiles(db, root) {
  const initialRecords = validLegacyRecords(root);
  if (initialRecords.length === 0) {
    if (!existsSync(roomsIndexPath(root))) refreshRoomsIndex(db, root);
    return;
  }
  withImmediateTransaction(db, () => {
    for (const { file, room, digest, updatedAt, info } of validLegacyRecords(root)) {
      const imported = db.tagStore.get`SELECT digest FROM legacy_room_imports WHERE file=${file}`;
      if (imported?.digest === digest || (imported && info.nlink > 1n)) continue;
      db.tagStore.run`
        INSERT INTO rooms (id, cwd, updated_at, data) VALUES (${room.id}, ${typeof room.cwd === "string" ? room.cwd : ""}, ${updatedAt}, ${JSON.stringify(room)})
        ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd, updated_at = excluded.updated_at,
          revision = rooms.revision + 1, data = excluded.data`;
      recordRoomState(db, room);
      projectRoomHint(db, room, false);
      db.tagStore.run`INSERT INTO legacy_room_imports (file, digest) VALUES (${file}, ${digest})
        ON CONFLICT(file) DO UPDATE SET digest = excluded.digest`;
    }
  });
  withImmediateTransaction(db, () => {
    for (const { file, source, digest, info } of validLegacyRecords(root)) {
      if (
        info.nlink !== 1n ||
        db.tagStore.get`SELECT digest FROM legacy_room_imports WHERE file = ${file}`?.digest !==
          digest
      )
        continue;
      const backup = path.join(root, "rooms.v1-backup");
      mkdirSync(backup, { recursive: true, mode: 0o700 });
      if (!lstatSync(backup).isDirectory()) throw new Error("Room backup must be a real directory");
      const destination = path.join(backup, file);
      const isOccupied = (filePath) => lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
      let target = isOccupied(destination) ? path.join(backup, `${file}.${digest}`) : destination;
      if (isOccupied(target)) target = path.join(mkdtempSync(path.join(backup, "retry-")), file);
      const fd = openSync(
        source,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      try {
        const actual = fstatSync(fd, { bigint: true });
        if (
          actual.ino !== info.ino ||
          actual.dev !== info.dev ||
          actual.nlink !== 1n ||
          actual.mtimeNs !== info.mtimeNs
        )
          continue;
        renameSync(source, target);
        const archived = lstatSync(target, { bigint: true });
        if (archived.ino === info.ino && archived.dev === info.dev && archived.nlink === 1n)
          fchmodSync(fd, 0o400);
      } finally {
        closeSync(fd);
      }
    }
  });
  refreshRoomsIndex(db, root);
}

export function openRooms(root) {
  const db = openOrkestSqlite(roomsDbPath(root), { synchronous: "FULL" });
  try {
    db.function("orkest_outbox_writer", { deterministic: true }, () => 1);
    migrateSchema(db, {
      applicationId: ROOMS_APPLICATION_ID,
      migrations: ROOMS_MIGRATIONS,
    });
    sweepExpiredStaging(db);
    syncLegacyRoomFiles(db, root);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function openRoomsForRead(root) {
  const dbPath = roomsDbPath(root);
  if (existsSync(dbPath) && validLegacyRecords(root).length === 0) {
    const db = openOrkestSqlite(dbPath, { readOnly: true });
    let isCurrent;
    try {
      using appQuery = db.prepare("PRAGMA application_id");
      using versionQuery = db.prepare("PRAGMA user_version");
      isCurrent =
        appQuery.get().application_id === ROOMS_APPLICATION_ID &&
        versionQuery.get().user_version === ROOMS_SCHEMA_VERSION;
    } catch (error) {
      db.close();
      throw error;
    }
    if (isCurrent) return db;
    db.close();
  }
  return openRooms(root);
}

export function readRawRoom(id, root = mailboxRoot()) {
  roomPath(id, root);
  if (!existsSync(roomsDbPath(root)) && !existsSync(path.join(root, "rooms")))
    throw missingRoom(id);
  using db = openRoomsForRead(root);
  const row = db.tagStore.get`SELECT data FROM rooms WHERE id = ${id}`;
  if (!row) throw missingRoom(id);
  return JSON.parse(row.data);
}

/** Diagnostic snapshot: never initialize, migrate, archive or repair a room store. */
export function listRawRoomsReadOnly(root = mailboxRoot()) {
  const rooms = new Map();
  if (existsSync(roomsDbPath(root))) {
    const rows = readRoomSnapshot(root);
    for (const row of rows) {
      const room = JSON.parse(row.data);
      rooms.set(room.id, room);
    }
  }
  for (const file of legacyFiles(root)) {
    try {
      const { room } = legacyRecord(root, file);
      rooms.set(room.id, room);
    } catch {
      /* Leave malformed records untouched. */
    }
  }
  return rooms
    .values()
    .toArray()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function snapshotSignature(files) {
  return files.map((file) => {
    try {
      const info = lstatSync(file, { bigint: true });
      if (!info.isFile()) throw new Error(`Expected a regular SQLite file: ${file}`);
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  });
}

function readRoomSnapshot(root) {
  // Even SQLite read-only connections may create WAL/SHM sidecars. Open a private
  // copy instead, checking for concurrent checkpoints or commits around the copy.
  const scratch = mkdtempSync(path.join(tmpdir(), "ork-room-snapshot-"));
  const source = roomsDbPath(root);
  const files = [source, `${source}-wal`];
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = snapshotSignature(files);
      if (!before[0]) return [];
      const directory = path.join(scratch, String(attempt));
      mkdirSync(directory, { mode: 0o700 });
      const target = path.join(directory, "rooms.db");
      try {
        copyFileSync(source, target);
        if (before[1]) copyFileSync(`${source}-wal`, `${target}-wal`);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const after = snapshotSignature(files);
      if (before.some((value, index) => value !== after[index])) continue;
      using db = openOrkestSqlite(target, { readOnly: true });
      return db.tagStore.all`SELECT data FROM rooms ORDER BY updated_at DESC, id ASC`;
    }
    throw new Error("Room store changed while taking the read-only snapshot; retry resume-status");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every room, or only those in one lifecycle (`active` includes legacy rooms without the field). */
export function listRawRooms(root = mailboxRoot(), { lifecycle } = {}) {
  if (lifecycle !== undefined && !ROOM_LIFECYCLES.includes(lifecycle))
    throw new Error("Room lifecycle must be active, archived or cancelled");
  if (!existsSync(roomsDbPath(root)) && !existsSync(path.join(root, "rooms"))) return [];
  using db = openRoomsForRead(root);
  const rows =
    lifecycle === undefined
      ? db.tagStore.all`SELECT data FROM rooms ORDER BY updated_at DESC, id ASC`
      : db.tagStore
          .all`SELECT data FROM rooms WHERE lifecycle = ${lifecycle} ORDER BY updated_at DESC, id ASC`;
  return rows.map((row) => JSON.parse(row.data));
}

const roomListCache = new Map();

/** (dev, ino, size, mtimeNs) of the database and its WAL; null marks a missing file. */
function storeSignature(root) {
  const dbPath = roomsDbPath(root);
  return snapshotSignature([dbPath, `${dbPath}-wal`]).map((value) =>
    value === null ? null : value.split(":").slice(0, 4).join(":"),
  );
}

/**
 * Display reads only: reuse parsed rooms while the store signature and a persistent connection's
 * PRAGMA data_version are unchanged. Dispatch, archive and acceptance never read through this cache.
 */
export function listRawRoomsCached(root = mailboxRoot()) {
  const key = path.resolve(root);
  const drop = () => {
    roomListCache.get(key)?.db.close();
    roomListCache.delete(key);
  };
  if (!existsSync(roomsDbPath(key)) || legacyFiles(key).length > 0) {
    drop();
    return listRawRooms(key);
  }
  const signature = storeSignature(key);
  const identity = signature[0]?.split(":").slice(0, 2).join(":");
  let entry = roomListCache.get(key);
  if (entry && entry.identity !== identity) {
    // A replaced database file needs a new connection; data_version only tracks one file.
    drop();
    entry = undefined;
  }
  if (!entry) {
    entry = { db: openRoomsForRead(key), identity, signature: [] };
    roomListCache.set(key, entry);
  }
  let dataVersion;
  try {
    using query = entry.db.prepare("PRAGMA data_version");
    dataVersion = query.get().data_version;
  } catch {
    drop();
    return listRawRooms(key);
  }
  const isFresh =
    entry.rooms !== undefined &&
    entry.dataVersion === dataVersion &&
    entry.signature.every((value, index) => value === signature[index]);
  if (!isFresh) {
    entry.rooms = entry.db.tagStore
      .all`SELECT data FROM rooms ORDER BY updated_at DESC, id ASC`.map((row) =>
      JSON.parse(row.data),
    );
    entry.dataVersion = dataVersion;
    entry.signature = signature;
  }
  return structuredClone(entry.rooms);
}

export function clearRoomListCache() {
  for (const entry of roomListCache.values()) entry.db.close();
  roomListCache.clear();
}

export async function readRoom(id, root = mailboxRoot()) {
  return validateRoom(readRawRoom(id, root));
}

export function deleteRoom(id, root = mailboxRoot(), expected, expectedRevision, operation) {
  roomPath(id, root);
  if (!operation && !existsSync(roomsDbPath(root)) && !existsSync(path.join(root, "rooms")))
    return false;
  using db = openRooms(root);
  const deleted = withImmediateTransaction(db, () => {
    const previous = previousRoomCommand(db, id, operation);
    if (previous !== undefined) return previous;
    assertRoomOwner(db, id, expectedRevision);
    const result =
      expected === undefined
        ? db.tagStore.run`DELETE FROM rooms WHERE id = ${id}`
        : db.tagStore
            .run`DELETE FROM rooms WHERE id = ${id} AND data = ${JSON.stringify(expected)}`;
    if (result.changes === 1) {
      recordRoomState(db, { id }, true);
      projectRoomHint(db, { id }, true);
    }
    completeRoomCommand(db, id, operation, result.changes === 1);
    return result.changes === 1;
  });
  if (deleted) refreshRoomsIndex(db, root);
  return deleted;
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function processStarted(pid) {
  try {
    return (
      execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined
    );
  } catch {
    return;
  }
}

function parseLockOwner(raw) {
  try {
    const value = JSON.parse(raw);
    const owner = typeof value === "number" ? { pid: value } : value;
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) return owner;
  } catch {
    // An incomplete owner record gets the same grace period as a missing one.
  }
}

async function isStaleRoomLock(lock) {
  try {
    const owner = parseLockOwner(await readFile(path.join(lock, "owner"), "utf8"));
    if (owner) {
      if (!pidAlive(owner.pid)) return true;
      const birth = owner.pidBirth && processStarted(owner.pid);
      return Boolean(birth && birth !== owner.pidBirth);
    }
  } catch {
    // Missing owner file while lock creator is still writing it; check lock age below.
  }
  try {
    const info = await stat(lock);
    return Date.now() - info.mtimeMs > 15_000;
  } catch {
    return false;
  }
}

async function removeEmptyLock(lock) {
  try {
    await rmdir(lock);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

async function reapRoomLock(lock) {
  // Recover an interrupted reaper without discarding the owner it had claimed.
  const names = await readdir(lock);
  for (const name of names) {
    const match = /^owner\.(\d+)\.[\da-f-]+\.retired$/u.exec(name);
    if (!match || pidAlive(Number(match[1]))) continue;
    try {
      await link(path.join(lock, name), path.join(lock, "owner"));
      await rm(path.join(lock, name));
    } catch (error) {
      if (!["EEXIST", "ENOENT"].includes(error.code)) throw error;
    }
  }
  if (!(await isStaleRoomLock(lock))) return;
  const ownerFile = path.join(lock, "owner");
  const retired = path.join(lock, `owner.${process.pid}.${randomUUID()}.retired`);
  const previous = await stat(lock);
  try {
    // Keep the directory nonempty until the claimed owner has been checked again.
    // A competing reaper may have observed an earlier acquisition at this path.
    await rename(ownerFile, retired);
  } catch (error) {
    if (error.code === "ENOENT") await removeEmptyLock(lock);
    return;
  }
  const owner = parseLockOwner(await readFile(retired, "utf8"));
  const current = await stat(lock);
  const birth = owner?.pidBirth && processStarted(owner.pid);
  if (
    current.ino !== previous.ino ||
    current.dev !== previous.dev ||
    (owner && pidAlive(owner.pid) && (!birth || birth === owner.pidBirth)) ||
    (!owner && Date.now() - previous.mtimeMs <= 15_000)
  ) {
    await rename(retired, ownerFile);
    return;
  }
  await rm(retired, { force: true });
  await removeEmptyLock(lock);
}

/** Shared with Python's _node_room_lock; live legacy PID-only owners remain valid. */
export async function withRoomLock(file, update) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const deadline = Date.now() + 3000;
  const owner = { pid: process.pid, token: randomUUID(), pidBirth: processStarted(process.pid) };
  for (;;) {
    try {
      await mkdir(lock);
      try {
        await writeFile(path.join(lock, "owner"), `${JSON.stringify(owner)}\n`, { flag: "wx" });
      } catch (error) {
        await removeEmptyLock(lock);
        throw error;
      }
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (await isStaleRoomLock(lock)) {
        try {
          await reapRoomLock(lock);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      if (Date.now() >= deadline) throw new Error(`Room is locked: ${file}`, { cause: error });
      await sleep(25);
    }
  }
  try {
    return await update();
  } finally {
    let current;
    try {
      current = parseLockOwner(await readFile(path.join(lock, "owner"), "utf8"));
    } catch {
      // A replaced acquisition is no longer ours to release.
    }
    if (current?.token === owner.token) {
      await rm(path.join(lock, "owner"), { force: true });
      await rmdir(lock);
    }
  }
}

/**
 * True when saving `room` would store what is already there: the same data apart from the
 * timestamp, recorded under the same project binding. The room then keeps the stored timestamp.
 * Every commit appends a full snapshot to the outbox and to the recovery history, and neither
 * is pruned, so a caller that saves on every hook or tick must not reach the store.
 */
function isAlreadySaved(root, room, storedUpdatedAt, data) {
  const attempted = room.updatedAt;
  room.updatedAt = storedUpdatedAt;
  if (JSON.stringify(room) === data) {
    using db = openRoomsForRead(root);
    if (isRoomProjectCurrent(db, room, { closing: isClosedRoom(room) })) return true;
  }
  room.updatedAt = attempted;
  return false;
}

/** Callbacks can await work; conflicting revisions retry with a fresh room outside the transaction. */
async function updateStoredRoom(
  id,
  update,
  {
    root = mailboxRoot(),
    create = false,
    maxAttempts = MAX_ROOM_CAS_ATTEMPTS,
    onCommit,
    expectedRevision,
    operation,
  } = {},
  validate,
) {
  roomPath(id, root);
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError("maxAttempts must be a positive safe integer.");
  }
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let row;
    {
      using db = openRooms(root);
      const prior = previousRoomCommand(db, id, operation);
      if (prior !== undefined) return prior;
      assertRoomOwner(db, id, expectedRevision);
      row = db.tagStore.get`SELECT data, revision FROM rooms WHERE id = ${id}`;
    }
    if (create && row) throw new Error(`Room already exists: ${id}`);
    if (!create && !row) throw missingRoom(id);
    const stored = row ? JSON.parse(row.data) : undefined;
    const storedUpdatedAt = stored?.updatedAt;
    const previous = stored ? validate(stored, id) : undefined;
    const room = validate(validateRawRoom(await update(previous), id), id);
    if (room.id !== id) throw new Error("Cannot change room identity");
    // An operation still has to record its result, and onCommit its own rows.
    if (row && !operation && !onCommit && isAlreadySaved(root, room, storedUpdatedAt, row.data)) {
      if (!existsSync(roomsIndexPath(root))) {
        using db = openRooms(root);
        refreshRoomsIndex(db, root);
      }
      return room;
    }
    room.updatedAt = Date.now();
    using db = openRooms(root);
    const committed = withImmediateTransaction(db, () => {
      const prior = previousRoomCommand(db, id, operation);
      if (prior !== undefined) return prior;
      assertRoomOwner(db, id, expectedRevision);
      const data = JSON.stringify(room);
      const result = row
        ? db.tagStore
            .run`UPDATE rooms SET cwd = ${typeof room.cwd === "string" ? room.cwd : ""}, updated_at = ${room.updatedAt},
            data = ${data}, revision = revision + 1 WHERE id = ${id} AND revision = ${row.revision} AND data = ${row.data}`
        : db.tagStore.run`INSERT INTO rooms (id, cwd, updated_at, data)
            VALUES (${id}, ${typeof room.cwd === "string" ? room.cwd : ""}, ${room.updatedAt}, ${data}) ON CONFLICT(id) DO NOTHING`;
      if (result.changes === 1) {
        recordRoomState(db, room);
        projectRoomHint(db, room, false);
        completeRoomCommand(db, id, operation, room);
        onCommit?.(db, room);
        return room;
      }
      return null;
    });
    if (committed) {
      refreshRoomsIndex(db, root);
      return committed;
    }
    const delayMs = Math.floor(Math.random() * Math.min(5 * 2 ** Math.min(attempt, 5), 100));
    if (delayMs > 0) await sleep(delayMs);
  }
  throw new Error(`Room update exceeded ${maxAttempts} concurrent retries: ${id}`);
}

export async function updateRoom(id, update, options) {
  return updateStoredRoom(id, update, options, validateRoom);
}

export async function updateRawRoom(id, update, options) {
  return updateStoredRoom(id, update, options, validateRawRoom);
}

export function coalesceMessages(messages = []) {
  const result = [];
  for (const message of messages) {
    const text = typeof message === "string" ? message : message.text;
    const from = typeof message === "string" ? "peer-mailbox" : message.from || "peer-mailbox";
    const last = result.at(-1);
    if (last?.text === text && last.from === from) last.count++;
    else result.push({ from, text, count: 1 });
  }
  return result;
}

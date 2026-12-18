import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openRooms, roomsIndexPath, updateRawRoom } from "../../../src/lib/horde-room.mjs";
import { retainFixtures } from "../../helpers/retain-fixtures.js";

const temporary = [];
afterEach(() => retainFixtures(temporary.splice(0)));

function root() {
  const dir = mkdtempSync(path.join(tmpdir(), "ork-horde-room-"));
  temporary.push(dir);
  return dir;
}

function stored(dir) {
  using db = openRooms(dir);
  return {
    revision: db.tagStore.get`SELECT revision FROM rooms WHERE id='unit'`.revision,
    events: db.tagStore.get`SELECT count(*) AS n FROM outbox_events`.n,
    history: db.tagStore.get`SELECT count(*) AS n FROM local_projection_changes`.n,
  };
}

describe("room saves", () => {
  it("writes nothing when a save changes nothing, and writes again once the room changes", async () => {
    const dir = root();
    const created = await updateRawRoom(
      "unit",
      () => ({ id: "unit", cwd: "/checkout", agents: [], conductor: { status: "idle" } }),
      { root: dir, create: true },
    );
    const before = stored(dir);

    const untouched = await updateRawRoom("unit", (room) => room, { root: dir });
    const rebuilt = await updateRawRoom(
      "unit",
      (room) => ({ ...room, conductor: { ...room.conductor, status: "idle" } }),
      { root: dir },
    );
    expect(untouched).toEqual(created);
    expect(rebuilt).toEqual(created);
    expect(stored(dir)).toEqual(before);

    const changed = await updateRawRoom(
      "unit",
      (room) => ({ ...room, conductor: { status: "working" } }),
      { root: dir },
    );
    const after = stored(dir);
    expect(changed.conductor.status).toBe("working");
    expect(changed.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.events).toBe(before.events + 2);
    expect(after.history).toBeGreaterThan(before.history);
  });

  it("republishes a missing rooms index on an unchanged save", async () => {
    const dir = root();
    await updateRawRoom("unit", () => ({ id: "unit", agents: [] }), { root: dir, create: true });
    rmSync(roomsIndexPath(dir));
    await updateRawRoom("unit", (room) => room, { root: dir });
    expect(existsSync(roomsIndexPath(dir))).toBe(true);
  });

  it("still runs onCommit on an unchanged save", async () => {
    const dir = root();
    await updateRawRoom("unit", () => ({ id: "unit", agents: [] }), { root: dir, create: true });
    const before = stored(dir);
    let commits = 0;
    await updateRawRoom("unit", (room) => room, { root: dir, onCommit: () => commits++ });
    expect(commits).toBe(1);
    expect(stored(dir).revision).toBe(before.revision + 1);
  });
});

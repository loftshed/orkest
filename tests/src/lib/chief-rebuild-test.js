import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  bindChief,
  chiefDesk,
  chiefSend,
  chiefStatus,
  readPeerAccounts,
  readPeers,
  sessionKey,
  withExclusiveLock,
} from "../../../src/lib/chief.mjs";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");

function writePeer(root, peer) {
  const record = {
    schema: "agent-executor.peer.v1",
    harness: "claude",
    pid: process.pid,
    startedAt: new Date(NOW - 60_000).toISOString(),
    lastSeenAt: new Date(NOW).toISOString(),
    state: "idle",
    ...peer,
  };
  fs.mkdirSync(path.join(root, "peers"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "peers", `${sessionKey(record.session)}.json`),
    JSON.stringify(record),
  );
  return record;
}

function writeInbox(root, session, message) {
  const directory = path.join(root, "inbox", sessionKey(session));
  fs.mkdirSync(directory, { recursive: true });
  const id = message.id || `m-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(
    path.join(directory, `${id}.json`),
    JSON.stringify({ id, readAt: null, sentAt: new Date(NOW).toISOString(), ...message }),
  );
  return id;
}

function room(id, cwd, extra = {}) {
  return {
    schema: "agent-executor.room.v1",
    id,
    title: id,
    cwd,
    createdAt: NOW - 1000,
    updatedAt: NOW - 1000,
    swarm: { maxAgents: 64, maxDepth: 8 },
    conductor: { engine: "claude", model: "opus", status: "running" },
    agents: [],
    messages: [],
    ...extra,
  };
}

describe("chief status truth rebuild", () => {
  let tmp;
  let root;
  let env;

  beforeEach(() => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ork-chief-rebuild-"));
    tmp = fs.realpathSync(scratch);
    root = path.join(tmp, "mailbox");
    fs.mkdirSync(root, { recursive: true });
    env = { ORCHESTRATE_HOME: path.join(tmp, "cache"), HOME: tmp };
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reads canonical peer accounts without liveness filtering or process probes", () => {
    writePeer(root, {
      session: "acct",
      name: "canonical",
      cwd: tmp,
      accountHome: "/synthetic/canonical-home",
      pid: 2_000_000_000,
      lastSeenAt: new Date(0).toISOString(),
    });
    // A legacy copy that sorts first must not replace the canonical record.
    fs.writeFileSync(
      path.join(root, "peers", "000-legacy.json"),
      JSON.stringify({
        schema: "agent-executor.peer.v1",
        session: "acct",
        name: "legacy",
        cwd: tmp,
        accountHome: "/synthetic/legacy-home",
      }),
    );
    fs.writeFileSync(
      path.join(root, "peers", "bad.json"),
      JSON.stringify({ schema: "other", session: "bad", accountHome: "/nope" }),
    );
    writePeer(root, {
      session: "remote",
      name: "remote",
      cwd: tmp,
      machine: "other-host",
      accountHome: "/synthetic/remote",
    });

    expect(readPeerAccounts(root)).toEqual([
      { session: "acct", accountHome: "/synthetic/canonical-home" },
    ]);
    expect(readPeers(root, { now: NOW }).find((peer) => peer.session === "acct")?.live).toBe(false);
  });

  it.each([0, 1, 2])("counts and acknowledges both copies with %i rooms", async (count) => {
    const runMailbox = vi.fn(() => ({ status: 0, stdout: "{}", stderr: "" }));
    const queued = await chiefSend({
      root,
      env,
      now: NOW,
      to: "chief",
      from: "reporter",
      kind: "escalation",
      message: "blocked on review",
      runMailbox,
      listRooms: () => [],
    });
    expect(queued.status).toBe("queued");
    const deskId = queued.desk.id;
    writePeer(root, { session: "chief-live", name: "Chief", cwd: tmp });
    await bindChief({ root, env, session: "chief-live", runMailbox, now: NOW });
    const messageId = writeInbox(root, "chief-live", {
      clientId: deskId,
      from: { session: "stranger", name: "stranger" },
      text: "[chief:escalation] blocked on review",
    });

    const listRooms = () =>
      Array.from({ length: count }, (_, i) =>
        room("room-" + i, tmp, { agents: [{ mailboxSession: i === 0 ? "stranger" : "other" }] }),
      );
    const status = await chiefStatus({
      root,
      env,
      now: NOW,
      quota: false,
      peers: [],
      listRooms,
    });
    expect(status.summary.attention).toBe(1);
    expect(status.summary.escalations).toBe(1);
    expect(status.inbox).toEqual([]);
    expect(status.desk).toHaveLength(1);
    expect(status.drawerSnapshot.deskIds).toEqual([deskId]);
    expect(status.drawerSnapshot.inboxIds).toEqual([messageId]);
    await chiefDesk({
      root,
      env,
      now: NOW,
      ack: true,
      snapshot: status.drawerSnapshot,
      runMailbox,
      listRooms,
    });
    expect(
      runMailbox.mock.calls.some(([args]) => args[0] === "ack" && args.includes(messageId)),
    ).toBe(true);
  });

  it("checks launch and fallback coordinator PID birth without trusting unknown identity", async () => {
    const cwd = path.join(tmp, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    const mismatched = room("mismatch", cwd, {
      chief: {
        goal: "Ship",
        state: "running",
        launch: { pid: process.pid, pidBirth: "expected-birth" },
      },
    });
    const fallback = room("fallback", cwd, {
      conductor: { engine: "claude", status: "running", pid: process.pid },
      chief: {
        goal: "Ship",
        state: "running",
        launch: { pid: process.pid, pidBirth: "expected-birth" },
      },
    });
    const status = async (getProcessStarted) =>
      chiefStatus({
        root,
        env,
        now: NOW,
        quota: false,
        peers: [],
        listRooms: () => [mismatched, fallback],
        getProcessStarted,
      });
    const wrong = await status(() => "other-birth");
    expect(wrong.rooms.find((item) => item.id === "mismatch").coordinator.live).toBe(false);
    expect(wrong.rooms.find((item) => item.id === "fallback").coordinator.live).toBe(false);
    const unknown = await status(() => {});
    expect(unknown.rooms.find((item) => item.id === "mismatch").coordinator.live).toBe(false);
    const matched = await status(() => "expected-birth");
    expect(matched.rooms.find((item) => item.id === "mismatch").coordinator.live).toBe(true);
    expect(matched.rooms.find((item) => item.id === "fallback").coordinator.live).toBe(true);
  });

  it("protects the exclusive lock from empty live holders and stale release", async () => {
    const lockFile = path.join(tmp, "locks", "mission.lock");
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, "");
    await expect(
      withExclusiveLock(lockFile, async () => "never", { timeoutMs: 120 }),
    ).rejects.toThrow(/Timed out/u);
    expect(fs.readFileSync(lockFile, "utf8")).toBe("");

    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, old, old);
    await expect(
      withExclusiveLock(lockFile, async () => "broken", { timeoutMs: 500 }),
    ).resolves.toBe("broken");
    expect(fs.existsSync(lockFile)).toBe(false);

    const legacy = `${process.pid}\n`;
    fs.writeFileSync(lockFile, legacy);
    fs.utimesSync(lockFile, old, old);
    await expect(
      withExclusiveLock(lockFile, async () => "never", { timeoutMs: 120 }),
    ).rejects.toThrow(/Timed out/u);
    expect(fs.readFileSync(lockFile, "utf8")).toBe(legacy);

    fs.writeFileSync(
      lockFile,
      `${JSON.stringify({ pid: process.pid, pidBirth: "recycled", token: "old" })}\n`,
    );
    await expect(
      withExclusiveLock(lockFile, async () => "recycled", { timeoutMs: 500 }),
    ).resolves.toBe("recycled");
    expect(fs.existsSync(lockFile)).toBe(false);

    const competing = `${JSON.stringify({ pid: 2_000_000_000, token: "competing" })}\n`;
    await withExclusiveLock(
      lockFile,
      async () => {
        fs.rmSync(lockFile, { force: true });
        fs.writeFileSync(lockFile, competing);
      },
      { timeoutMs: 500 },
    );
    expect(fs.readFileSync(lockFile, "utf8")).toBe(competing);
    fs.rmSync(lockFile, { force: true });
  });

  it("keeps the held lock record legacy-readable and enforces short contention timeouts", async () => {
    const lockFile = path.join(tmp, "locks", "legacy-format.lock");
    await withExclusiveLock(lockFile, async () => {
      const raw = fs.readFileSync(lockFile, "utf8");
      expect(raw).toBe(`${process.pid}\n`);
      expect(Number(raw)).toBe(process.pid);
      await expect(
        withExclusiveLock(lockFile, async () => "stolen", { timeoutMs: 120 }),
      ).rejects.toThrow(/Timed out/u);
    });
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.readdirSync(path.dirname(lockFile))).toEqual([]);
  });

  it("serializes concurrent contenders and stale reapers without unlinking a new owner", async () => {
    const lockFile = path.join(tmp, "locks", "contended.lock");
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, "2000000000\n");
    let active = 0;
    let maxActive = 0;
    let entered = 0;
    const contenders = Array.from({ length: 6 }, (_, index) =>
      withExclusiveLock(
        lockFile,
        async () => {
          active++;
          entered++;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 15));
          active--;
          return index;
        },
        { timeoutMs: 5000 },
      ),
    );
    const results = await Promise.all(contenders);
    expect(results).toHaveLength(6);
    expect(entered).toBe(6);
    expect(maxActive).toBe(1);
    expect(active).toBe(0);
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.readdirSync(path.dirname(lockFile))).toEqual([]);
  });

  it("does not release a replacement acquisition that reuses the same PID", async () => {
    const lockFile = path.join(tmp, "locks", "replaced.lock");
    const metaFile = `${lockFile}.meta`;
    await withExclusiveLock(lockFile, async () => {
      fs.rmSync(lockFile, { force: true });
      fs.rmSync(metaFile, { force: true });
      fs.writeFileSync(lockFile, `${process.pid}\n`);
      fs.writeFileSync(
        metaFile,
        `${JSON.stringify({ pid: process.pid, pidBirth: null, token: "replacement" })}\n`,
      );
    });
    expect(fs.readFileSync(lockFile, "utf8")).toBe(`${process.pid}\n`);
    expect(JSON.parse(fs.readFileSync(metaFile, "utf8")).token).toBe("replacement");
    fs.rmSync(lockFile, { force: true });
    fs.rmSync(metaFile, { force: true });
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  HELPER_RECENT_MS,
  isNativeHelper,
  MAX_HELPERS,
  nativeHelper,
  nativeHelpers,
} from "../../../src/lib/native-helpers.mjs";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const PARENT = "11111111-2222-3333-4444-555555555555";

describe("native helpers", () => {
  let home;
  let parent;

  /** Files Claude Code would keep for one subagent of PARENT, last written `ageMs` ago. */
  function subagent(id, { meta = {}, lines = [], ageMs = 0, started = "/work/app" } = {}) {
    const project = path.join(home, "projects", started.replaceAll(/[^A-Za-z0-9-]/gu, "-"));
    const dir = path.join(project, PARENT, "subagents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(project, `${PARENT}.jsonl`), "{}\n");
    const transcript = path.join(dir, `agent-${id}.jsonl`);
    fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta));
    fs.writeFileSync(transcript, lines.map((entry) => JSON.stringify(entry)).join("\n"));
    const stamp = new Date(NOW - ageMs);
    fs.utimesSync(transcript, stamp, stamp);
  }

  const helperPeer = (id, extra = {}) => ({
    session: `subagent-${id}`,
    name: `helper-${id}`,
    harness: "claude",
    parentSession: PARENT,
    isSubagent: true,
    focus: "native Explore",
    startedAt: new Date(NOW - 30_000).toISOString(),
    lastSeenAt: new Date(NOW).toISOString(),
    ...extra,
  });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ork-helpers-"));
    parent = { session: PARENT, harness: "claude", accountHome: home, cwd: "/work/app" };
  });

  afterEach(() => {
    if (!process.env.ORKEST_TEST_RETAIN) fs.rmSync(home, { recursive: true, force: true });
  });

  it("tells a helper peer from a session of its own", () => {
    expect(isNativeHelper(helperPeer("a1"))).toBe(true);
    expect(isNativeHelper({ session: "subagent-a1" })).toBe(false);
    expect(isNativeHelper({ session: "worker", parentSession: PARENT })).toBe(false);
  });

  it("lists running and recently finished Claude subagents with what they were asked", async () => {
    subagent("live1", {
      meta: { agentType: "Explore", description: "Find the  retry\npolicy" },
      lines: [{ type: "assistant", message: { model: "claude-haiku-5-5" } }],
    });
    subagent("done1", {
      meta: { agentType: "Plan", description: "Plan the migration", finished: true },
      ageMs: 60_000,
    });
    subagent("old1", { meta: { finished: true }, ageMs: HELPER_RECENT_MS + 60_000 });
    subagent("stop1", {
      meta: { agentType: "Explore" },
      lines: [{ type: "user", message: { content: "[Request interrupted by user]" } }],
    });

    const helpers = await nativeHelpers(parent, [helperPeer("live1"), helperPeer("new1")], {
      now: NOW,
    });

    const bySession = Object.fromEntries(helpers.map((helper) => [helper.session, helper]));
    expect(Object.keys(bySession).toSorted((left, right) => left.localeCompare(right))).toEqual([
      "subagent-done1",
      "subagent-live1",
      "subagent-new1",
      "subagent-stop1",
    ]);
    expect(bySession["subagent-live1"]).toMatchObject({
      name: "helper-live1",
      engine: "claude",
      kind: "Explore",
      task: "Find the retry policy",
      model: "claude-haiku-5-5",
      status: "working",
    });
    expect(bySession["subagent-done1"]).toMatchObject({ kind: "Plan", status: "done", name: "" });
    expect(bySession["subagent-stop1"].status).toBe("stopped");
    // Its files are not written yet: the mailbox alone says it runs.
    expect(bySession["subagent-new1"]).toMatchObject({ kind: "Explore", status: "working" });
  });

  it("finds the subagents of a session that left the directory it started in", async () => {
    subagent("moved1", { meta: { description: "Trace the caller" }, started: "/work/elsewhere" });
    parent.cwd = "/work/app/.worktrees/feature";

    const helpers = await nativeHelpers(parent, [], { now: NOW });

    expect(helpers.map((helper) => helper.task)).toEqual(["Trace the caller"]);
  });

  it("keeps running helpers when there are more than it lists", async () => {
    for (let index = 0; index < MAX_HELPERS + 2; index++) {
      subagent(`done${index}`, { meta: { finished: true }, ageMs: 1000 });
    }
    subagent("live1", { ageMs: 120_000 });

    const helpers = await nativeHelpers(parent, [helperPeer("live1")], { now: NOW });

    expect(helpers).toHaveLength(MAX_HELPERS);
    expect(helpers.map((helper) => helper.session)).toContain("subagent-live1");
  });

  it("lists another harness's helpers from the mailbox alone, oldest first", async () => {
    const child = (session, secondsAgo) => ({
      session,
      name: session,
      harness: "gemini",
      parentSession: PARENT,
      isSubagent: true,
      startedAt: new Date(NOW - secondsAgo * 1000).toISOString(),
    });

    const helpers = await nativeHelpers(
      { ...parent, harness: "gemini" },
      [child("later", 5), child("earlier", 50)],
      { now: NOW },
    );

    expect(helpers.map((helper) => [helper.session, helper.engine, helper.status])).toEqual([
      ["earlier", "agy", "working"],
      ["later", "agy", "working"],
    ]);
  });

  it("reads one helper's activity and answer long after it finished", async () => {
    subagent("old1", {
      meta: { agentType: "Explore", description: "Find the caller", finished: true },
      ageMs: HELPER_RECENT_MS * 4,
      lines: [
        {
          type: "assistant",
          message: {
            content: [{ type: "tool_use", name: "Bash", input: { command: "rg retryPolicy src" } }],
          },
        },
        {
          type: "assistant",
          message: { content: [{ type: "text", text: "It is in src/retry.js." }] },
        },
      ],
    });

    const helper = await nativeHelper(parent, [], "subagent-old1", { now: NOW });

    expect(helper).toMatchObject({ session: "subagent-old1", kind: "Explore", status: "done" });
    expect(helper.activity).toContain("rg retryPolicy src");
    expect(`${helper.activity}\n${helper.answer}`).toContain("It is in src/retry.js.");
    expect(await nativeHelper(parent, [], "subagent-missing", { now: NOW })).toBeNull();
  });

  it("lists nothing for a session with no helpers", async () => {
    expect(await nativeHelpers(parent, undefined, { now: NOW })).toEqual([]);
  });
});

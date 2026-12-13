import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  agentHcSocket,
  agentHcTerminal,
  closeHcCompanionPane,
  createHcLifecycleSubscriber,
  HC_VIEW_SCHEMA,
  hcContext,
  hcLabel,
  hcPaneId,
  hcRead,
  hcSocketPath,
  hcTerminalId,
  hcViewStatePath,
  herdrAppFocusTerminal,
  herdrAppHome,
  isCurrentHcAgent,
  isHerdrCoreActive,
  markHcViewClosed,
  resolveHcCli,
  resolveHerdrAppCli,
  runHc,
  runHerdrApp,
} from "../../../src/lib/herdr-core-context.mjs";

function fakeExec(handler) {
  const calls = [];
  const exec = (binary, args, options, callback) => {
    calls.push({ binary, args, options });
    const answer = handler(binary, args, options);
    if (answer.error) callback(answer.error, answer.stdout || "", answer.stderr || "");
    else callback(null, answer.stdout ?? "", answer.stderr ?? "");
  };
  return { calls, exec };
}

describe("herdr-core context & CLI helpers", () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "ork-hc-js-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("validates terminal and pane identifiers strictly", () => {
    expect(hcTerminalId("t7")).toBe("t7");
    expect(hcTerminalId("vps/t2")).toBe("vps/t2");
    expect(hcPaneId("pane_1:a")).toBe("pane_1:a");
    for (const bad of ["", "  ", "-t1", "../t1", "t1;ls", "t1 t2", null, 123]) {
      expect(hcTerminalId(bad)).toBe("");
      expect(hcPaneId(bad)).toBe("");
    }
  });

  it("detects active herdr-core PTY while ignoring legacy HERDR_ENV=1", () => {
    expect(isHerdrCoreActive({ HC_TERMINAL_ID: "t3" })).toBe(true);
    expect(isHerdrCoreActive({ HC_TERMINAL_ID: "t3", HERDR_ENV: "1" })).toBe(false);
    expect(isHerdrCoreActive({})).toBe(false);

    const ctx = hcContext({
      HC_TERMINAL_ID: "t8",
      HC_TERMINAL_SOCKET: "/tmp/hc.sock",
      HC_SESSION: "dev",
      HC_SCOPE: "local",
    });
    expect(ctx).toMatchObject({
      terminalId: "t8",
      socket: "/tmp/hc.sock",
      session: "dev",
      scope: "local",
    });
  });

  it("computes socket and app home paths from XDG/HC env vars", () => {
    expect(hcSocketPath({ HC_TERMINAL_SOCKET: "/tmp/a.sock" })).toBe("/tmp/a.sock");
    expect(hcSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000", HC_SESSION: "s1" })).toBe(
      "/run/user/1000/herdr-core/s1.sock",
    );
    expect(herdrAppHome({ HERDR_APP_HOME: "/custom/herdr-app" })).toBe("/custom/herdr-app");
    expect(herdrAppHome({ XDG_CONFIG_HOME: "/xdg/cfg" })).toBe("/xdg/cfg/herdr-app");
  });

  it("resolves explicit overrides without falling through", () => {
    const seen = [];
    const which = (bin) => {
      seen.push(bin);
      return bin === "hc" ? "/usr/local/bin/hc" : null;
    };
    expect(resolveHcCli({ HERDR_CORE_BIN: "/nope/hc" }, { which })).toBeNull();
    expect(seen).toEqual(["/nope/hc"]);
    seen.length = 0;
    expect(resolveHcCli({}, { which })).toBe("/usr/local/bin/hc");
    expect(seen).toEqual(["herdr-core", "hc"]);
    expect(resolveHerdrAppCli({ HERDR_APP_BIN: "/nope/app" }, { which })).toBeNull();
  });

  it("matches current herdr-core agent by terminal and canonical socket", () => {
    const env = { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/tmp/core.sock" };
    const agent = { hcTerminalId: "t2", hcSocket: "/tmp/core.sock" };
    expect(agentHcTerminal(agent)).toBe("t2");
    expect(agentHcSocket(agent)).toBe("/tmp/core.sock");
    expect(isCurrentHcAgent(agent, env)).toBe(true);
    expect(isCurrentHcAgent({ hcTerminalId: "t2", hcSocket: "/tmp/other.sock" }, env)).toBe(false);
    expect(isCurrentHcAgent({ hcTerminalId: "t2" }, {})).toBe(false);
  });

  it("runs hc with --json, label normalization, and plain-text read", async () => {
    const fake = fakeExec((_bin, args) => {
      if (args[0] === "read") return { stdout: "line1\nline2\n" };
      return { stdout: JSON.stringify({ ok: true }) };
    });

    const labelOk = await hcLabel(
      "t4",
      { "orkest.agent": "blodul\n  v2", "bad!": "ignored" },
      { binary: "/bin/hc", exec: fake.exec },
    );
    expect(labelOk).toBe(true);
    expect(fake.calls[0].args).toEqual(["label", "t4", "orkest.agent=blodul v2", "--json"]);

    const screen = await hcRead("t4", { lines: 40, binary: "/bin/hc", exec: fake.exec });
    expect(screen).toBe("line1\nline2\n");
    expect(fake.calls[1].args).toEqual(["read", "--lines", "40", "t4"]);

    const badJson = await runHc(["ls"], {
      binary: "/bin/hc",
      exec: (_b, _a, _o, cb) => cb(null, "{bad", ""),
    });
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toContain("invalid hc JSON");
  });

  it("refuses bare herdr-app invocation and falls back from agent.focus to pane.focus", async () => {
    const bare = await runHerdrApp([]);
    expect(bare.ok).toBe(false);
    expect(bare.error).toContain("bare herdr-app");

    const fake = fakeExec((_bin, args) => {
      if (args[1] === "agent.focus") return { error: new Error("not an agent") };
      return { stdout: JSON.stringify({ focused: true }) };
    });
    const res = await herdrAppFocusTerminal("t9", { binary: "/bin/herdr-app", exec: fake.exec });
    expect(res.ok).toBe(true);
    expect(fake.calls.map((c) => c.args)).toEqual([
      ["do", "agent.focus", '{"terminal":"t9"}'],
      ["do", "pane.focus", '{"terminal":"t9"}'],
    ]);
  });

  it("marks view state closed and closes companion pane via herdr-app", async () => {
    const stateFile = hcViewStatePath("room-x", "/tmp/s.sock", { XDG_CACHE_HOME: root });
    writeFileSync(
      path.join(root, "state.json"),
      JSON.stringify({ schema: HC_VIEW_SCHEMA, paneId: "p4", terminalId: "t12" }),
    );
    expect(stateFile).toContain("herdr-core-views-v1");

    const file = path.join(root, "state.json");
    const fake = fakeExec(() => ({ stdout: "{}" }));
    const closed = await closeHcCompanionPane(
      { ORKEST_HC_VIEW_STATE: file },
      { binary: "/bin/herdr-app", exec: fake.exec },
    );
    expect(closed).toBe(true);
    expect(fake.calls[0].args).toEqual(["do", "pane.close", '{"pane":"p4"}']);
    expect(JSON.parse(readFileSync(file, "utf8")).closed).toBe(true);

    await markHcViewClosed(file);
    expect(JSON.parse(readFileSync(file, "utf8")).closed).toBe(true);
  });

  it("streams NDJSON events from hc events --json and reconnects on close", async () => {
    vi.useFakeTimers();
    try {
      const children = [];
      const spawnProcess = vi.fn(() => {
        const listeners = new Map();
        const child = {
          stdout: new PassThrough(),
          kill: vi.fn(),
          on(eventName, handler) {
            const list = listeners.get(eventName) || [];
            list.push(handler);
            listeners.set(eventName, list);
          },
          emit(eventName, ...args) {
            const handlers = listeners.get(eventName) || [];
            for (const handler of handlers) handler(...args);
          },
        };
        children.push(child);
        return child;
      });
      const events = [];
      let reconnects = 0;

      const sub = createHcLifecycleSubscriber({
        binary: "/bin/hc",
        onEvent: (event) => {
          events.push(event);
        },
        onReconnect: () => {
          reconnects += 1;
        },
        spawnProcess,
        reconnectMs: 250,
      });

      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(spawnProcess.mock.calls[0][1]).toEqual(["events", "--json"]);

      children[0].stdout.write('{"type":"heartbeat"}\n{"type":"status","id":"t1"}\n{"type":"la');
      children[0].stdout.write('bel","id":"t1"}\nnot-json\n');
      expect(events).toEqual([
        { type: "status", id: "t1" },
        { type: "label", id: "t1" },
      ]);

      children[0].emit("close", 1);
      vi.advanceTimersByTime(300);
      expect(spawnProcess).toHaveBeenCalledTimes(2);
      expect(reconnects).toBe(1);

      sub.close();
      expect(children[1].kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      vi.useRealTimers();
    }
  });
});

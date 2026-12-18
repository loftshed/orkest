import { describe, expect, it } from "vitest";

import {
  agentNameForComm,
  collectSessionInventory,
  discoverOrkestSockets,
  DORMANT_AFTER_MS,
  formatApproxBytes,
  formatDurationMs,
  formatSessionAuditReport,
  parsePsOutput,
  parseSessionAuditArgs,
  parseTmuxPanes,
  planSessionReview,
  REVIEW_AFTER_MS,
  SESSION_AUDIT_SCHEMA,
  sessionAuditCommand,
  TMUX_PANE_FORMAT,
} from "../../../src/lib/session-audit.mjs";

function captureStream() {
  let buffer = "";
  return {
    write(chunk) {
      buffer += String(chunk);
    },
    text() {
      return buffer;
    },
  };
}

const NOW = 1_800_000_000_000;

function paneLine({
  sessionId = "$1",
  sessionName = "orkest",
  attached = "0",
  created = String((NOW - 3 * 3_600_000) / 1000),
  sessionActivity = String((NOW - 2 * 3_600_000) / 1000),
  windowId = "@1",
  windowIndex = "0",
  windowActivity = String((NOW - 2 * 3_600_000) / 1000),
  paneId = "%1",
  panePid = "100",
}) {
  return [
    sessionId,
    sessionName,
    attached,
    created,
    sessionActivity,
    windowId,
    windowIndex,
    windowActivity,
    paneId,
    panePid,
  ].join("\t");
}

function pane({
  sessionId = "$1",
  sessionName = "work",
  sessionAttached = 0,
  sessionCreatedAtMs = NOW - 3 * 3_600_000,
  sessionActivityAtMs = NOW - 2 * 3_600_000,
  windowId = "@1",
  windowIndex = 0,
  windowActivityAtMs = NOW - 2 * 3_600_000,
  paneId = "%1",
  panePid = 100,
} = {}) {
  return {
    sessionId,
    sessionName,
    sessionAttached,
    sessionCreatedAtMs,
    sessionActivityAtMs,
    windowId,
    windowIndex,
    windowActivityAtMs,
    paneId,
    panePid,
  };
}

function process(pid, ppid, comm, rssKb = 1000) {
  return { pid, ppid, comm, rssKb };
}

describe("ork cleanup sessions collection", () => {
  it("enumerates only current-user Orkest socket paths", () => {
    const directory = "/sockets/tmux-4242";
    const stats = new Map([
      [
        `${directory}/orkest-label-aaaaaaaaaaaa`,
        { uid: 4242, isSocket: () => true, isSymbolicLink: () => false },
      ],
      [
        `${directory}/orkest-label-ffffffffffff`,
        { uid: 4242, isSocket: () => true, isSymbolicLink: () => false },
      ],
      [
        `${directory}/orkest-label-cccccccccccc`,
        { uid: 4242, isSocket: () => false, isSymbolicLink: () => false },
      ],
      [
        `${directory}/orkest-label-dddddddddddd`,
        { uid: 4242, isSocket: () => true, isSymbolicLink: () => true },
      ],
      [
        `${directory}/orkest-label-eeeeeeeeeeee`,
        { uid: 9999, isSocket: () => true, isSymbolicLink: () => false },
      ],
      [
        `${directory}/other-orkest`,
        { uid: 4242, isSocket: () => true, isSymbolicLink: () => false },
      ],
      [`${directory}/default`, { uid: 4242, isSocket: () => true, isSymbolicLink: () => false }],
    ]);
    const fsImpl = {
      readdirSync: () => [
        ...stats.keys(),
        ...stats.keys().map((key) => key.slice(directory.length + 1)),
      ],
      lstatSync: (target) => stats.get(target),
    };
    expect(discoverOrkestSockets({ directory, uid: 4242, fsImpl })).toEqual([
      "orkest-label-aaaaaaaaaaaa",
      "orkest-label-ffffffffffff",
    ]);
    expect(
      discoverOrkestSockets({ directory, uid: 4242, fsImpl: { readdirSync: () => [] } }),
    ).toEqual([]);
  });

  it("runs tmux -N per Orkest socket and exactly one ps snapshot with comm only", () => {
    const socketNames = ["orkest-label-aaaaaaaaaaaa", "orkest-label-bbbbbbbbbbbb"];
    const stats = new Map(
      socketNames.map((name) => [
        `/fixture/tmux-4242/${name}`,
        { uid: 4242, isSocket: () => true, isSymbolicLink: () => false },
      ]),
    );
    const calls = [];
    const runSync = (command, args, options) => {
      calls.push({ command, args, env: options.env });
      if (command === "tmux") {
        const name = args[3];
        const line = paneLine(
          name === "orkest-label-aaaaaaaaaaaa"
            ? { sessionId: "$1", paneId: "%1", panePid: "100" }
            : { sessionId: "$2", paneId: "%2", panePid: "200" },
        );
        return { status: 0, stdout: `${line}\n`, stderr: "" };
      }
      if (command === "ps") {
        return {
          status: 0,
          stdout: [
            "  100     1  1000 /bin/zsh",
            "  101   100  2000 /usr/local/bin/claude",
            "  102   101   500 node",
            "  200     1   800 zsh",
            "  201   200  1500 /opt/bin/codex",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected command ${command}`);
    };
    const inventory = collectSessionInventory({
      uid: 4242,
      env: { TMUX_TMPDIR: "/fixture" },
      socketDirectory: "/fixture/tmux-4242",
      fsImpl: {
        readdirSync: () => socketNames,
        lstatSync: (target) => stats.get(target),
      },
      runSync,
      nowMs: NOW,
    });
    expect(calls.map((call) => call.command)).toEqual(["tmux", "tmux", "ps"]);
    expect(calls[0].args).toEqual([
      "-u",
      "-N",
      "-L",
      "orkest-label-aaaaaaaaaaaa",
      "list-panes",
      "-a",
      "-F",
      TMUX_PANE_FORMAT,
    ]);
    expect(calls[1].args).toEqual([
      "-u",
      "-N",
      "-L",
      "orkest-label-bbbbbbbbbbbb",
      "list-panes",
      "-a",
      "-F",
      TMUX_PANE_FORMAT,
    ]);
    expect(calls[2].args).toEqual(["-axo", "pid=,ppid=,rss=,comm="]);
    expect(calls[2].args.join(" ")).not.toMatch(/args=|command=|command /u);
    expect(calls[0].env).toEqual({ TMUX_TMPDIR: "/fixture" });
    expect(inventory.processSnapshotAvailable).toBe(true);
    expect(inventory.processes).toHaveLength(5);
    expect(inventory.sockets.map((socket) => socket.name)).toEqual(socketNames);
    expect(inventory.sockets[0].panes[0]).toMatchObject({
      sessionId: "$1",
      paneId: "%1",
      panePid: 100,
      sessionAttached: 0,
    });
  });

  it("records unavailable tmux sockets without inspecting other processes", () => {
    const directory = "/fixture/tmux-4242";
    const name = "orkest-label-badbadbadbad";
    const calls = [];
    const inventory = collectSessionInventory({
      uid: 4242,
      socketDirectory: directory,
      fsImpl: {
        readdirSync: () => [name],
        lstatSync: () => ({ uid: 4242, isSocket: () => true, isSymbolicLink: () => false }),
      },
      runSync: (command, args) => {
        calls.push([command, ...args]);
        if (command === "tmux") return { status: 1, stdout: "", stderr: "no server" };
        return {
          status: 0,
          stdout: "  100     1  100 /bin/zsh\n",
          stderr: "",
        };
      },
      nowMs: NOW,
    });
    expect(calls.filter((call) => call[0] === "tmux")).toHaveLength(1);
    expect(calls.filter((call) => call[0] === "ps")).toHaveLength(0);
    expect(inventory.issues).toEqual([{ kind: "tmux_unavailable", socket: name }]);
    expect(inventory.sockets).toEqual([]);
  });

  it("sets aside sockets left by exited servers and flags output it cannot read", () => {
    const names = [
      "orkest-label-aaaaaaaaaaaa",
      "orkest-label-bbbbbbbbbbbb",
      "orkest-label-cccccccccccc",
    ];
    const inventory = collectSessionInventory({
      uid: 4242,
      socketDirectory: "/fixture/tmux-4242",
      fsImpl: {
        readdirSync: () => names,
        lstatSync: () => ({ uid: 4242, isSocket: () => true, isSymbolicLink: () => false }),
      },
      runSync: (command, args) => {
        if (command !== "tmux")
          return { status: 0, stdout: "  100     1  100 /bin/zsh\n", stderr: "" };
        if (args[3] === names[0]) {
          return {
            status: 1,
            stdout: "",
            stderr: `no server running on /fixture/tmux-4242/${names[0]}\n`,
          };
        }
        // What tmux prints without a UTF-8 locale: every tab separator replaced.
        if (args[3] === names[1]) {
          return { status: 0, stdout: `${paneLine({}).replaceAll("\t", "_")}\n`, stderr: "" };
        }
        return {
          status: 0,
          stdout: `${paneLine({ sessionId: "$3", paneId: "%3", panePid: "100" })}\n`,
          stderr: "",
        };
      },
      nowMs: NOW,
    });

    expect(inventory.staleSockets).toEqual([names[0]]);
    expect(inventory.issues).toEqual([{ kind: "tmux_unavailable", socket: names[1] }]);
    expect(inventory.sockets.map((socket) => socket.name)).toEqual([names[2]]);

    const report = planSessionReview(inventory, { nowMs: NOW });
    expect(report.staleSocketCount).toBe(1);
    expect(report.socketCount).toBe(1);
    expect(formatSessionAuditReport(report)).toContain("Socket files left by exited servers: 1");
  });

  it("parses ps and tmux records while ignoring malformed rows", () => {
    expect(parsePsOutput("  10 1 512 /bin/zsh\nbad line\n  11 10 256 claude extra\n")).toEqual([
      process(10, 1, "/bin/zsh", 512),
      process(11, 10, "claude extra", 256),
    ]);
    const lines = [
      paneLine({
        sessionId: "$1",
        sessionAttached: "0",
        attached: "0",
        paneId: "%1",
        panePid: "10",
      }),
      "",
      "too\tfew\tfields",
    ].join("\n");
    expect(parseTmuxPanes(lines, "orkest-label-aaaaaaaaaaaa")).toEqual([
      expect.objectContaining({
        socket: "orkest-label-aaaaaaaaaaaa",
        sessionId: "$1",
        sessionAttached: 0,
        paneId: "%1",
        panePid: 10,
      }),
    ]);
    expect(parseTmuxPanes("", "orkest-label-aaaaaaaaaaaa")).toEqual([]);
  });
});

describe("ork cleanup sessions planning", () => {
  it("classifies attached, recent detached, dormant, review and unknown sessions conservatively", () => {
    const inventory = {
      generatedAtMs: NOW,
      processSnapshotAvailable: true,
      sockets: [
        {
          name: "orkest-label-aaaaaaaaaaaa",
          panes: [
            pane({
              sessionId: "$attached",
              sessionAttached: 1,
              sessionActivityAtMs: NOW - 48 * 3_600_000,
              windowActivityAtMs: NOW - 48 * 3_600_000,
            }),
            pane({
              sessionId: "$recent",
              sessionAttached: 0,
              sessionCreatedAtMs: NOW - 2 * 3_600_000,
              sessionActivityAtMs: NOW - 50 * 60_000,
              windowActivityAtMs: NOW - 10 * 60_000,
              paneId: "%2",
              panePid: 200,
            }),
            pane({
              sessionId: "$dormant",
              sessionAttached: 0,
              sessionActivityAtMs: NOW - DORMANT_AFTER_MS,
              windowActivityAtMs: NOW - 3 * 3_600_000,
              paneId: "%3",
              panePid: 300,
            }),
            pane({
              sessionId: "$review",
              sessionAttached: 0,
              sessionActivityAtMs: NOW - REVIEW_AFTER_MS,
              windowActivityAtMs: NOW - 26 * 3_600_000,
              paneId: "%4",
              panePid: 400,
            }),
            pane({
              sessionId: "$unknown",
              sessionAttached: 0,
              sessionActivityAtMs: null,
              windowActivityAtMs: null,
              paneId: "%5",
              panePid: 500,
            }),
            pane({
              sessionId: "$unknown-attachment",
              sessionAttached: null,
              paneId: "%6",
              panePid: 600,
            }),
          ],
        },
      ],
      processes: [
        process(200, 1, "zsh", 100),
        process(300, 1, "zsh", 100),
        process(400, 1, "zsh", 100),
        process(500, 1, "zsh", 100),
        process(600, 1, "zsh", 100),
      ],
      issues: [],
    };
    const report = planSessionReview(inventory, { nowMs: NOW });
    const byName = new Map(report.sessions.map((session) => [session.sessionName, session]));
    const byId = new Map(report.sessions.map((session) => [session.sessionId, session]));
    expect(byId.get("$attached").classification).toBe("attached");
    expect(byId.get("$attached").attached).toBe(true);
    expect(byId.get("$recent")).toMatchObject({
      classification: "detached",
      attachment: "detached",
      latestActivityAtMs: NOW - 10 * 60_000,
      activityAgeMs: 10 * 60_000,
      lifetimeMs: 2 * 3_600_000,
    });
    expect(byId.get("$dormant").classification).toBe("dormant_1h");
    expect(byId.get("$review").classification).toBe("review_24h");
    expect(byId.get("$unknown")).toMatchObject({
      classification: "unknown",
      activityAgeMs: null,
      latestActivityAtMs: null,
    });
    expect(byId.get("$unknown-attachment")).toMatchObject({
      classification: "unknown",
      attachment: "unknown",
      attached: null,
    });
    expect(report.summary.byClassification).toEqual({
      attached: 1,
      detached: 1,
      dormant_1h: 1,
      review_24h: 1,
      unknown: 2,
    });
    expect(byName.get("work")).toBeTruthy();
    expect(report.readOnly).toBe(true);
    expect(report.schema).toBe(SESSION_AUDIT_SCHEMA);
    expect(report.notes.join(" ")).not.toMatch(/safe|terminate|kill|reclaimable/iu);
  });

  it("treats missing or non-positive activity as unknown while protecting attached sessions", () => {
    const inventory = {
      generatedAtMs: NOW,
      processSnapshotAvailable: true,
      sockets: [
        {
          name: "orkest-label-aaaaaaaaaaaa",
          panes: [
            pane({
              sessionId: "$1",
              sessionAttached: 1,
              sessionActivityAtMs: null,
              windowActivityAtMs: null,
            }),
            pane({
              sessionId: "$2",
              sessionAttached: 0,
              sessionActivityAtMs: null,
              windowActivityAtMs: null,
              paneId: "%2",
              panePid: 200,
            }),
          ],
        },
      ],
      processes: [process(200, 1, "zsh", 100)],
    };
    const report = planSessionReview(inventory, { nowMs: NOW });
    expect(report.sessions.find((session) => session.sessionId === "$1").classification).toBe(
      "attached",
    );
    expect(report.sessions.find((session) => session.sessionId === "$2").classification).toBe(
      "unknown",
    );
  });

  it("identifies agent roots under shells and sums unique process-tree RSS without duplication", () => {
    const inventory = {
      generatedAtMs: NOW,
      processSnapshotAvailable: true,
      sockets: [
        {
          name: "orkest-label-aaaaaaaaaaaa",
          panes: [
            pane({ sessionId: "$1", paneId: "%1", panePid: 100 }),
            pane({ sessionId: "$1", paneId: "%2", panePid: 100, windowId: "@2", windowIndex: 1 }),
            pane({ sessionId: "$2", paneId: "%3", panePid: 100 }),
          ],
        },
      ],
      processes: [
        process(100, 1, "/bin/zsh", 100),
        process(101, 100, "bash", 50),
        process(102, 101, "/opt/bin/claude", 1000),
        process(103, 102, "node", 500),
        process(104, 102, "codex", 700),
        process(105, 104, "helper", 200),
      ],
    };
    const report = planSessionReview(inventory, { nowMs: NOW });
    expect(report.sessions).toHaveLength(2);
    const first = report.sessions.find((session) => session.sessionId === "$1");
    expect(first.treeRssBytes).toBe((100 + 50 + 1000 + 500 + 700 + 200) * 1024);
    expect(first.processCount).toBe(6);
    expect(first.agentRoots).toEqual([
      {
        pid: 102,
        comm: "claude",
        agent: "claude",
        paneId: "%1",
        treeRssBytes: (1000 + 500 + 700 + 200) * 1024,
        processCount: 4,
      },
    ]);
    expect(first.agentRoots.some((root) => root.comm.includes("/"))).toBe(false);
    expect(report.summary.agentRootCount).toBe(1);
    expect(report.summary.treeRssBytes).toBe(first.treeRssBytes);
    expect(agentNameForComm("/usr/bin/Codex.exe")).toBe("codex");
    expect(agentNameForComm("python3")).toBe("");
    expect(agentNameForComm("")).toBe("");
  });

  it("reports process snapshot availability and keeps unknown RSS at zero when ps failed", () => {
    const report = planSessionReview(
      {
        generatedAtMs: NOW,
        processSnapshotAvailable: false,
        sockets: [{ name: "orkest-label-aaaaaaaaaaaa", panes: [pane({ panePid: 100 })] }],
        processes: [],
        issues: [{ kind: "ps_unavailable" }],
      },
      { nowMs: NOW },
    );
    expect(report.processSnapshotAvailable).toBe(false);
    expect(report.sessions[0]).toMatchObject({ treeRssBytes: 0, processCount: 0, agentRoots: [] });
    expect(report.summary.treeRssBytes).toBe(0);
    expect(report.issues).toEqual([{ kind: "ps_unavailable" }]);
  });
});

describe("ork cleanup sessions CLI", () => {
  it("parses --json and --help and rejects unknown flags", () => {
    expect(parseSessionAuditArgs(["--json"])).toEqual({
      action: "sessions",
      json: true,
      help: false,
    });
    expect(parseSessionAuditArgs(["--help"])).toEqual({
      action: "sessions",
      json: false,
      help: true,
    });
    expect(() => parseSessionAuditArgs(["--execute"])).toThrow(/Unknown cleanup sessions option/u);
    try {
      parseSessionAuditArgs(["--execute"]);
    } catch (error) {
      expect(error.exitCode).toBe(2);
    }
  });

  it("writes a read-only text or JSON report from injected inventory without system calls", () => {
    const inventory = {
      generatedAtMs: NOW,
      processSnapshotAvailable: true,
      sockets: [
        {
          name: "orkest-label-aaaaaaaaaaaa",
          panes: [
            pane({
              sessionId: "$1",
              sessionName: "dormant-room",
              sessionAttached: 0,
              sessionActivityAtMs: NOW - 2 * 3_600_000,
              windowActivityAtMs: NOW - 2 * 3_600_000,
              paneId: "%1",
              panePid: 100,
            }),
          ],
        },
      ],
      processes: [process(100, 1, "claude", 2048)],
      issues: [],
    };
    const stdout = captureStream();
    const report = sessionAuditCommand(["--json"], {
      collectInventory: () => inventory,
      nowMs: NOW,
      stdout,
    });
    expect(report).toMatchObject({
      schema: SESSION_AUDIT_SCHEMA,
      action: "sessions",
      readOnly: true,
      exitCode: 0,
      sessionCount: 1,
    });
    const parsed = JSON.parse(stdout.text());
    expect(parsed.sessions[0]).toMatchObject({
      sessionName: "dormant-room",
      classification: "dormant_1h",
    });
    const textStream = captureStream();
    sessionAuditCommand([], { collectInventory: () => inventory, nowMs: NOW, stdout: textStream });
    const text = textStream.text();
    expect(text).toContain("Orkest Session Cleanup Review (read-only)");
    expect(text).toContain("dormant-room [Detached ≥1h]");
    expect(text).toContain("activity 2h ago");
    expect(text).toContain("lifetime 3h");
    expect(text).not.toMatch(/safe|terminate|kill|reclaimable/iu);
    const formatted = formatSessionAuditReport(report);
    expect(formatted).toContain("Read-only report; nothing was signalled or changed.");
    expect(formatted).toContain("not an estimate of memory that would be freed");
    expect(formatDurationMs(2 * 3_600_000)).toBe("2h");
    expect(formatDurationMs(25 * 3_600_000)).toBe("1d");
    expect(formatDurationMs(-1)).toBe("unknown");
    expect(formatApproxBytes(2048 * 1024)).toBe("2.0 MiB");
  });

  it("supports --help without collecting", () => {
    const stdout = captureStream();
    const result = sessionAuditCommand(["--help"], {
      collectInventory: () => {
        throw new Error("should not collect");
      },
      stdout,
    });
    expect(result).toMatchObject({ action: "sessions", help: true, exitCode: 0 });
    expect(stdout.text()).toContain("Usage: ork cleanup sessions [options]");
    expect(stdout.text()).toMatch(/read-only/iu);
  });
});

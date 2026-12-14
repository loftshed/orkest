import { describe, expect, it } from "vitest";

import {
  buildSwarmRows,
  buildTelemetrySnapshot,
  cleanTerminalTaskTitle,
  detectNotificationTransitions,
  effectiveStage,
  extractPeersFromChiefStatus,
  formatResetCountdown,
  formatTerminalRows,
  harnessIconSpec,
  harnessLabel,
  isRedundantHarnessBadge,
  martianColorKey,
  normalizeQuotaAccounts,
  normalizeStatus,
  parseAgentIdentity,
  shortMartianName,
  summarizeCounts,
} from "../../../adapters/herdr-app/mods/orkest/model.js";

describe("Orkest Herdr Desktop GPUI mod view-model", () => {
  it("merges room conductor, agents, and labeled live hc terminals cleanly", () => {
    const room = {
      id: "room-1",
      objective: "Ship Herdr Desktop",
      cwd: "/tmp/orkest",
      hcCoordinatorTerminalId: "t1",
      conductor: {
        name: "ziggy-claude-high-orkest-aa",
        engine: "claude",
        model: "sonnet-4",
        session: { id: "s-coord" },
      },
      agents: [
        {
          id: "worker-1",
          name: "nova-codex-med-orkest-bb",
          engine: "codex",
          hcTerminalId: "t2",
          status: "working",
          progress: { stage: "testing", task: "Run suite" },
        },
      ],
    };
    const terminals = [
      {
        address: "t1",
        status: "working",
        labels: { "orkest.stage": "coordinating", "orkest.task": "Review PR" },
      },
      {
        address: "t2",
        status: "blocked",
        labels: { "orkest.task": "Needs approval" },
      },
      {
        address: "t3",
        status: "idle",
        parent: "t1",
        labels: {
          "orkest.agent": "kestrel-agy-orkest-cc",
          "orkest.harness": "gemini",
          "orkest.stage": "done",
          "orkest.room": "room-1",
        },
      },
    ];
    const panes = [{ pane: "p1", terminal: "t1" }];

    const rows = buildSwarmRows({ room, terminals, panes });
    expect(rows.map((r) => [r.shortName, r.harness, r.status, r.hasPane, r.depth])).toEqual([
      ["ziggy", "Claude", "working", true, 0],
      ["nova", "Codex", "blocked", false, 1],
      ["kestrel", "Agy", "idle", false, 1],
    ]);

    expect(summarizeCounts(rows)).toEqual({
      total: 3,
      working: 1,
      blocked: 1,
      done: 0,
      idle: 1,
    });
  });

  it("emits desktop notification transitions only for new blocked or finished turns", () => {
    const first = detectNotificationTransitions(new Map(), [
      {
        id: "a",
        terminal: "t1",
        shortName: "ziggy",
        harness: "Claude",
        status: "working",
        task: "Build",
      },
      {
        id: "b",
        terminal: "t2",
        shortName: "nova",
        harness: "Codex",
        status: "idle",
        task: "Wait",
      },
    ]);
    expect(first.notifications).toEqual([]);

    const second = detectNotificationTransitions(first.nextMap, [
      {
        id: "a",
        terminal: "t1",
        shortName: "ziggy",
        harness: "Claude",
        status: "done",
        task: "Built",
      },
      {
        id: "b",
        terminal: "t2",
        shortName: "nova",
        harness: "Codex",
        status: "blocked",
        task: "Approve diff",
      },
    ]);
    expect(second.notifications).toHaveLength(2);
    expect(second.notifications[0]).toMatchObject({
      title: "ziggy finished",
      level: "success",
      terminal: "t1",
    });
    expect(second.notifications[1]).toMatchObject({
      title: "nova needs attention",
      level: "warning",
      terminal: "t2",
    });
  });

  it("normalizes quota accounts, reset countdowns, and terminalRows screen slices", () => {
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    expect(formatResetCountdown(now + 95 * 60_000, now)).toBe("1h 35m");
    expect(shortMartianName("ziggy-claude-high-repo-aa")).toBe("ziggy");
    expect(harnessLabel("gemini")).toBe("Agy");

    const accounts = normalizeQuotaAccounts(
      {
        accounts: [
          {
            id: "acc-1",
            label: "Primary",
            provider: "claude",
            fiveHourPercent: 42.4,
            weeklyPercent: 55.2,
            fiveHourResetsAt: new Date(now + 120 * 60_000).toISOString(),
            weeklyResetsAt: new Date(now + 5 * 3_600_000).toISOString(),
            active: true,
          },
        ],
      },
      now,
    );
    expect(accounts[0]).toMatchObject({
      label: "Primary",
      provider: "Claude",
      fiveHour: 42,
      weekly: 55,
      fiveReset: "2h",
      weekReset: "5h",
      expiringSoon: true,
      active: true,
    });

    const lines = formatTerminalRows({
      total: 3,
      rows: [
        { cells: [{ text: "h" }, { text: "i" }], wrapped: false },
        { cells: [{ text: " " }], wrapped: false },
      ],
    });
    expect(lines).toEqual(["hi"]);
    expect(normalizeStatus({ app: "antigravity", state: "working" }, "")).toBe("working");
    expect(harnessIconSpec("claude")).toEqual({ icon: "icons/claude.svg", tint: true });
    expect(harnessIconSpec("gemini")).toEqual({ icon: "icons/antigravity.svg", tint: false });
    expect(isRedundantHarnessBadge("Codex", "Codex")).toBe(true);
    expect(isRedundantHarnessBadge("Antigravity", "Agy")).toBe(true);
    expect(isRedundantHarnessBadge("flopoz", "Agy")).toBe(false);
    expect(
      parseAgentIdentity("blip-gemini-4-hydrogen-none-orkest-12", "gemini-4-hydrogen-none", ""),
    ).toMatchObject({
      shortName: "blip",
      modelShort: "gemini-4-hydrogen",
      effortLabel: "none",
      effortLevel: 0,
    });
    expect(
      cleanTerminalTaskTitle("Geneyus — Search | 01a266bb-30ac-7cc3...", "/tmp/geneyus", "main"),
    ).toBe("Geneyus — Search");
    expect(cleanTerminalTaskTitle("user@host:/tmp/geneyus", "/tmp/geneyus", "main")).toBe(
      "geneyus · main",
    );

    const monitorSnapshot = normalizeQuotaAccounts(
      {
        schema: "monitor.snapshot.v1",
        accounts: [
          { id: "claude", label: "Claude", short: "CL", provider: "claude" },
          {
            id: "antigravity",
            label: "Antigravity",
            short: "AG",
            provider: "antigravity",
          },
          {
            id: "kiro",
            label: "Kiro",
            short: "KI",
            provider: "kiro",
            credits: { hasCredits: true, balance: 8628.35, text: "8,628.35 cr" },
          },
          {
            id: "openrouter",
            label: "OpenCode · OpenRouter",
            short: "OR",
            provider: "openrouter",
            credits: { hasCredits: true, unit: "USD", balance: 49.79, text: "$49.79" },
          },
        ],
        lanes: [
          {
            accountId: "antigravity",
            poolId: "gemini",
            label: "Antigravity · Gemini",
            surplusPts: -16,
          },
          {
            accountId: "antigravity",
            poolId: "claude-gpt",
            label: "Antigravity · Claude & GPT",
            surplusPts: 11,
          },
        ],
        sections: [
          {
            windowMins: 300,
            label: "5h",
            entries: [
              { accountId: "claude", pool: "all", pct: 84.4, resetsAt: null },
              { accountId: "antigravity", pool: "gemini", tag: "G", pct: 92, resetsAt: null },
              { accountId: "antigravity", pool: "claude-gpt", tag: "C", pct: 88, resetsAt: null },
            ],
          },
          {
            windowMins: 10_080,
            label: "wk",
            entries: [
              {
                accountId: "claude",
                pool: "all",
                pct: 12.1,
                expiring: true,
                resetsAt: new Date(now + 180 * 60_000).toISOString(),
              },
              {
                accountId: "antigravity",
                pool: "gemini",
                tag: "G",
                pct: 72,
                resetsAt: new Date(now + 84 * 3_600_000).toISOString(),
              },
              {
                accountId: "antigravity",
                pool: "claude-gpt",
                tag: "C",
                pct: 61,
                resetsAt: new Date(now + 84 * 3_600_000).toISOString(),
              },
            ],
          },
        ],
      },
      now,
    );
    expect(monitorSnapshot[0]).toMatchObject({
      label: "Claude",
      shortCode: "CL",
      fiveHour: 84,
      weekly: 12,
      pacePct: 2,
      weekReset: "3h",
      expiringSoon: true,
      isRemaining: true,
    });
    expect(monitorSnapshot[1]).toMatchObject({
      label: "Antigravity · Gemini",
      shortCode: "AG·G",
      weekly: 72,
      pacePct: 50,
      surplusPts: -16,
    });
    expect(monitorSnapshot[2]).toMatchObject({
      label: "Antigravity · Claude & GPT",
      shortCode: "AG·C",
      weekly: 61,
      pacePct: 50,
      surplusPts: 11,
    });
    expect(monitorSnapshot[3]).toMatchObject({
      label: "Kiro",
      shortCode: "KI",
      isCredits: true,
      creditsText: "8,628.35 cr",
      creditsCompact: "8.6k",
    });
    expect(monitorSnapshot[4]).toMatchObject({
      label: "OpenCode · OpenRouter",
      shortCode: "OR",
      isCredits: true,
      creditsText: "$49.79",
      creditsCompact: "$50",
    });

    const peers = extractPeersFromChiefStatus({
      rooms: [
        {
          id: "r1",
          title: "Ship Desktop",
          repo: { name: "orkest" },
          stage: "working",
          coordinator: {
            session: "s-coord",
            name: "frekek-agy-orkest-01",
            engine: "agy",
            status: "working",
          },
        },
      ],
      standalone: [
        {
          session: "s-peer",
          name: "flopoz-agy-orkest-86",
          engine: "agy",
          status: "idle",
          repo: { name: "orkest" },
          task: "Audit UI",
        },
      ],
    });
    expect(peers).toHaveLength(2);
    expect(peers[0]).toMatchObject({ session: "s-coord", state: "busy", role: "Coordinator" });
    expect(peers[1]).toMatchObject({ session: "s-peer", state: "idle" });

    expect(parseAgentIdentity("fligel-gpt-6.2-sol-medium-geneyus-a4")).toMatchObject({
      shortName: "fligel",
      isMartian: true,
      modelShort: "gpt-6.2-sol",
      effortLabel: "med",
      effortLevel: 2,
    });
    expect(parseAgentIdentity("zorbix-gpt-6.3-astra-persistent-orkest-c1")).toMatchObject({
      shortName: "zorbix",
      isMartian: true,
      modelShort: "gpt-6.3-astra",
      effortLabel: "persist",
      effortLevel: 4,
    });
    expect(effectiveStage("complete", "working")).toBe("working");
    expect(martianColorKey("fligel-gpt-6.2-sol-medium-geneyus-a4")).toMatch(/^ansi[1-6]$/u);

    const telemetry = buildTelemetrySnapshot(
      {
        rooms: [],
        standalone: [
          {
            session: "s-fligel",
            name: "fligel-gpt-6.2-sol-medium-geneyus-a4",
            engine: "codex",
            status: "working",
          },
        ],
      },
      monitorSnapshot,
    );
    expect(telemetry.agentsByShort.fligel).toMatchObject({
      shortName: "fligel",
      effortLevel: 2,
    });
    expect(telemetry.fuelStrip[0]).toMatchObject({ short: "CL", pct: 12 });
    expect(telemetry.quotaByHarness.agy).toMatchObject({ short: "AG·G", pct: 72 });
    expect(telemetry.quotaByHarness["agy:claude"]).toMatchObject({ short: "AG·C", pct: 61 });
    expect(telemetry.quotaByHarness.opencode).toMatchObject({
      short: "OR",
      isCredits: true,
      creditsCompact: "$50",
    });
    expect(telemetry.quotaByHarness.kiro).toMatchObject({
      short: "KI",
      isCredits: true,
      creditsCompact: "8.6k",
    });
    expect(telemetry.fuelStrip[3]).toMatchObject({
      short: "OR",
      isCredits: true,
      creditsText: "$50",
    });
    expect(telemetry.fuelStrip[4]).toMatchObject({
      short: "KI",
      isCredits: true,
      creditsText: "8.6k",
    });
  });
});

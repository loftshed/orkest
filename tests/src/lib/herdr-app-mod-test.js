import { describe, expect, it } from "vitest";

import {
  agentDetails,
  agentDirectory,
  agentReport,
  attentionInbox,
  balanceEditor,
  buildSwarmRows,
  buildTelemetrySnapshot,
  cleanTerminalTaskTitle,
  destination,
  detectNotificationTransitions,
  effectiveStage,
  extractPeersFromChiefStatus,
  filterIdle,
  formatResetCountdown,
  formatTerminalRows,
  groupInbox,
  harnessIconSpec,
  harnessLabel,
  isRedundantHarnessBadge,
  martianColorKey,
  normalizeApiUsage,
  normalizeQuotaAccounts,
  normalizeStatus,
  parseAgentIdentity,
  parseBalanceReading,
  quotaWindow,
  shortMartianName,
  summarizeCounts,
  usageSummary,
  walletBalance,
} from "../../../adapters/herdr-app/mods/orkest/model.js";

describe("Orkest Herdr Desktop GPUI mod view-model", () => {
  it("routes legacy views to Agents and Usage", () => {
    expect(["swarm", "peers", "chief", "inbox", "quota", "usage"].map(destination)).toEqual([
      "agents",
      "agents",
      "agents",
      "agents",
      "usage",
      "usage",
    ]);
  });

  it("shares a session's native helpers under its terminal", () => {
    const snapshot = buildTelemetrySnapshot({
      standalone: [
        {
          session: "parent-1",
          name: "zorp-fable-5.2-app-11",
          hcTerminalId: "t7",
          helpers: [
            {
              session: "subagent-a1",
              kind: "Explore",
              task: "Find the\nretry policy",
              model: "claude-haiku-5-5",
              status: "working",
              startedAt: "2026-01-10T12:00:00Z",
            },
            { session: "subagent-a2", status: "exploded" },
            { kind: "no session" },
          ],
        },
        { session: "no-terminal", name: "blip-app-22", helpers: [{ session: "subagent-b1" }] },
        { session: "no-helpers", name: "nub-app-33", hcTerminalId: "t8" },
      ],
    });

    expect(snapshot.helpersByTerminal).toEqual({
      t7: {
        session: "parent-1",
        helpers: [
          expect.objectContaining({
            session: "subagent-a1",
            kind: "Explore",
            task: "Find the retry policy",
            status: "working",
            startedAt: Date.parse("2026-01-10T12:00:00Z"),
          }),
          expect.objectContaining({ session: "subagent-a2", status: "unknown", startedAt: null }),
        ],
      },
    });
    expect(buildTelemetrySnapshot({}).helpersByTerminal).toEqual({});
  });

  it("summarizes the lowest remaining window without counting cash or missing values", () => {
    const now = 1_000_000;
    const state = {
      quotaAccounts: [
        { label: "A", fiveHour: null, weekly: 63 },
        { label: "B", fiveHour: 8, weekly: 42 },
        { isCredits: true, weekly: 0 },
      ],
      quotaUpdatedAt: "12:00",
      quotaFetchedAtMs: now,
      apiUsage: [],
    };
    expect(usageSummary(state, now)).toMatchObject({
      label: "Low · 5h 8%",
      detail: "B",
      warning: true,
    });
    state.quotaAccounts[1].weekly = 0;
    expect(usageSummary(state, now).label).toBe("Out · 7d 0%");
    expect(usageSummary(state, now + 300_000).label).toBe("Cached · 5m ago");
    state.quotaAccounts[1].weekResetAt = now;
    expect(usageSummary(state, now).label).toBe("Reset pending");
    state.quotaAccounts[0].stale = "Stale";
    expect(usageSummary(state, now).label).toBe("Stale readings");
    expect(usageSummary({ ...state, quotaFailed: true }, now).label).toBe("Refresh failed");
    expect(usageSummary({ ...state, quotaAccounts: [] }, now).label).toBe("No quota data");
    expect(usageSummary({ ...state, quotaUpdatedAt: "" }, now).label).toBe("Quotas & balances");
  });

  it("keeps current space strict even when folders overlap or no agents match", () => {
    const args = {
      space: { id: "s1", folder: "/demo" },
      terminals: [{ address: "t", status: "working", cwd: "/demo" }],
      agents: [{ address: "t", space: "s2", space_name: "Two" }],
      panes: [],
      rooms: [],
      peers: [],
    };
    expect(agentDirectory(args).rows).toEqual([]);
    expect(agentDirectory({ ...args, allSpaces: true }).rows).toMatchObject([
      { terminal: "t", space: "Two" },
    ]);
    expect(buildSwarmRows({ spaceId: "missing", terminals: args.terminals })).toEqual([]);
  });

  it("merges a room, terminal and mailbox session while preserving mailbox-only attention", () => {
    const args = {
      space: { id: "s1", folder: "/demo" },
      terminals: [
        { address: "t", status: "working", cwd: "/demo", labels: { "orkest.session": "s" } },
      ],
      agents: [{ address: "t", space: "s1", status: "idle" }],
      panes: [{ terminal: "t", tab: "tb" }],
      rooms: [
        { id: "r", cwd: "/demo", coordinator: { session: "s", name: "Atlas" } },
        { id: "old", status: "done" },
      ],
      peers: [
        { session: "s", name: "Atlas" },
        { session: "p", name: "Luna", status: "waiting", cwd: "/demo", role: "Coordinator" },
      ],
    };
    const { rows, rooms } = agentDirectory(args);
    expect(rooms.map((room) => room.id)).toEqual(["r"]);
    expect(rows).toMatchObject([
      { terminal: "t", hasPane: true, session: "s", status: "idle" },
      { session: "p", status: "blocked", role: "Coordinator" },
    ]);
    expect(attentionInbox(rows, args.agents, {}).waiting.map((item) => item.session)).toEqual([
      "p",
    ]);
    expect(agentDirectory({ ...args, roomId: "r" }).rows).toHaveLength(1);
  });

  it("keeps effort and role in details without presenting old progress as live status", () => {
    const row = { status: "working", stage: "testing", role: "Implementer", effortLabel: "high" };
    expect(agentDetails(row)).toEqual(["Implementer", "testing", "high effort"]);
    expect(agentDetails(row, true)).toEqual(["Implementer", "high effort"]);
    for (const status of ["blocked", "done", "idle"]) {
      expect(agentDetails({ ...row, status })).toEqual(["Implementer", "high effort"]);
    }
    expect(agentDetails({ status: "working", stage: "complete" })).toEqual([]);
  });

  it("keeps keyboard order aligned with attention, active and expanded idle rows", () => {
    const idle = ["a", "b", "c", "d"].map((id) => ({ id, key: id, status: "idle" }));
    const working = { id: "w", key: "w", status: "working" };
    const waiting = { id: "wait", key: "event", status: "blocked" };
    const snoozed = { id: "later", status: "blocked" };
    const inbox = { waiting: [waiting], recent: [], snoozed: [snoozed] };
    const rows = [...idle, working, waiting, snoozed];
    expect(groupInbox(rows, inbox).visible).toEqual([waiting, working]);
    expect(groupInbox(rows, inbox, true).visible).toEqual([waiting, working, ...idle]);
    expect(groupInbox(rows, inbox, false, "b").expanded).toBe(true);
    expect(groupInbox(idle, { waiting: [], recent: [], snoozed: [] }).visible).toEqual(idle);
    expect(groupInbox(rows.slice(1), inbox).expanded).toBe(true);
  });

  it("ranks actionable sessions across spaces and scopes snoozes to one event", () => {
    const now = 10_000_000;
    const agents = [
      { address: "t1", status: "done", since: now - 5000, space_name: "First" },
      { address: "t2", status: "blocked", since: now - 3000, space_name: "Second", pinned: true },
      { address: "t3", status: "idle", since: now - 2000 },
      { address: "t4", status: "done", since: now - 3_600_000 },
      { address: "t5", status: "done", since: now - 1000 },
      { address: "t6", status: "done", since: now - 8000 },
    ];
    const rows = agents.map((agent) => ({
      terminal: agent.address,
      stage: agent.address === "t6" ? "waiting" : "",
    }));
    const first = attentionInbox(rows, agents, {}, now);
    expect(first.waiting.map((item) => item.terminal)).toEqual(["t2"]);
    expect(first.recent.map((item) => item.terminal)).toEqual(["t5", "t1", "t6"]);
    const snoozes = { [first.waiting[0].key]: now + 900_000 };
    expect(attentionInbox(rows, agents, snoozes, now).snoozed).toMatchObject([
      { terminal: "t2", space: "Second" },
    ]);
    expect(attentionInbox(rows, agents, snoozes, now + 900_000).snoozed).toEqual([]);
    agents[1].since = now;
    expect(attentionInbox(rows, agents, snoozes, now).snoozed).toEqual([]);
    expect(agents[1].pinned).toBe(true);
  });

  it("keeps compact reset times separate from the accessible window description", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    expect(quotaWindow(100, true, "", now + 92 * 60_000, now).countdown).toBe("1h 32m");
    expect(quotaWindow(0, true, "", now + 102 * 3_600_000, now).countdown).toBe("4d 6h");
    expect(quotaWindow(null, true, "2h").countdown).toBe("2h");
    expect(quotaWindow(42, true).countdown).toBe("");
    expect(quotaWindow(42, true, "2h", now, now).countdown).toBe("");
  });

  it("distinguishes missing, exhausted, low and expired quota windows", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    const at = now + 3_600_000;
    expect(quotaWindow(null, true)).toMatchObject({ value: null, status: "No data" });
    expect(quotaWindow(null, true, "2h")).toMatchObject({
      status: "No data",
      reset: "Resets in 2h",
    });
    expect(quotaWindow(0, true)).toMatchObject({ value: 0, status: "Out", reset: "Reset unknown" });
    expect(quotaWindow(85, false, "", at, now)).toEqual({
      value: 15,
      status: "Low",
      reset: "Resets in 1h",
      countdown: "1h",
    });
    expect(quotaWindow(16, true, "", at, now)).toMatchObject({ status: "" });
    expect(quotaWindow(10, true, "1h", at, at)).toMatchObject({
      value: null,
      status: "Awaiting refresh",
    });
    const [row] = normalizeQuotaAccounts(
      {
        sections: [
          {
            label: "7d",
            entries: [{ accountId: "a", pct: 0, resetsAt: new Date(at).toISOString() }],
          },
        ],
      },
      now,
    );
    expect(row.weekly).toBe(0);
    expect(row.weekResetAt).toBe(new Date(at).toISOString());
  });

  it("keeps zero Canadian cash and spend visible when formatted text is absent", () => {
    const payload = {
      sections: [],
      accounts: [
        {
          id: "account",
          credits: { balance: 0, unit: "CAD" },
          apiUsage: { unit: "CAD", amount: 0 },
        },
      ],
    };
    expect(normalizeQuotaAccounts(payload)[0].creditsText).toBe("CAD 0.00");
    expect(normalizeApiUsage(payload)[0]).toMatchObject({
      amount: "CAD 0.00",
      label: "account",
      period: "All time",
    });
  });

  it("keeps month-to-date spend out of quota and credit rows", () => {
    const payload = {
      sections: [],
      accounts: [],
      apiSpending: [
        { label: "OpenAI API", start: "2026-12-01T00:00:00Z", unit: "USD", amount: 0 },
        { label: "Gemini API", start: "2026-12-01T00:00:00Z", unavailable: true },
      ],
    };
    expect(normalizeApiUsage(payload)).toMatchObject([
      { amount: "USD 0.00" },
      { amount: "Unavailable" },
    ]);
    expect(normalizeQuotaAccounts(payload)).toEqual([]);
  });

  it("preserves manual balance currencies and distinguishes zero from missing data", () => {
    expect(parseBalanceReading("0")).toBe("USD 0");
    expect(parseBalanceReading("cad 12.40")).toBe("CAD 12.40");
    expect(parseBalanceReading("$1.25")).toBe("USD 1.25");
    expect(parseBalanceReading("")).toBeNull();
    expect(parseBalanceReading("25%")).toBeNull();
  });

  it("preserves Claude's orange SVG in quota and live program rows", () => {
    const claude = { icon: "icons/claude.svg", tint: false };
    expect(harnessIconSpec("Claude")).toEqual(claude);
    expect(harnessIconSpec("claude", { ...claude, tint: true })).toEqual(claude);
    const custom = { icon: "icons/custom.svg", tint: true };
    expect(harnessIconSpec("claude", custom)).toEqual(custom);
  });

  it("keeps the confirmed amount and currency through editing and estimates", () => {
    for (const [stored, currency] of [
      ["CAD 25.1234", "CAD"],
      ["USD 25.1234", "USD"],
      ["$25.1234", "USD"],
      ["€25.1234", "EUR"],
      ["£25.1234", "GBP"],
      ["AUD 25.1234", "AUD"],
    ]) {
      const reading = Object.freeze({ amount: stored, date: "2026-12-01" });
      const editor = balanceEditor(reading);
      expect(editor).toEqual({ currency, amount: "25.1234" });
      const confirmed = parseBalanceReading(editor.amount, editor.currency);
      expect(confirmed).toBe(`${currency} 25.1234`);
      expect(walletBalance(reading).amount).toBe(confirmed);
    }
    expect(parseBalanceReading("0.00", "CAD")).toBe("CAD 0.00");
    expect(parseBalanceReading("$12.50", "CAD")).toBe("CAD 12.50");
    expect(parseBalanceReading("12.50 cad")).toBe("CAD 12.50");
    expect(parseBalanceReading("USD 25 CAD")).toBeNull();
    const reading = { amount: "CAD 12.50", at: "2026-12-01T12:00:00Z" };
    const sinceReading = { at: reading.at, amount: 2, unit: "USD" };
    expect(walletBalance(reading, { sinceReading }).amount).toBe("CAD 12.50");
    expect(walletBalance(reading, { sinceReading: { ...sinceReading, unit: "CAD" } }).amount).toBe(
      "CAD 10.50",
    );
  });

  it("labels live cash in both balance and compact views without changing credit units", () => {
    const rows = normalizeQuotaAccounts({
      sections: [],
      accounts: [
        { id: "one", credits: { unit: "CAD", balance: 1250, text: "$1,250.00" } },
        { id: "two", credits: { unit: "USD", balance: 0.005, text: "<$0.01" } },
        { id: "three", credits: { balance: 5, text: "5 cr" } },
      ],
    });
    expect(rows.map((row) => [row.creditsText, row.creditsCompact])).toEqual([
      ["CAD 1,250.00", "CAD 1.3k"],
      ["USD <0.01", "USD <0.01"],
      ["5 cr", "5.0cr"],
    ]);
  });

  it("recomputes estimates from confirmed credit and rejects stale or mismatched costs", () => {
    const reading = { amount: "$25", date: "2026-11-30", at: "2026-11-30T14:32:00Z" };
    const costs = { at: reading.at, amount: 3.51, unit: "USD" };
    const source = { amount: 90, sinceReading: costs };
    const estimate = walletBalance(reading, source);
    expect(estimate).toMatchObject({ status: "Estimated", amount: "USD 21.49" });
    expect(walletBalance(reading, source)).toEqual(estimate);
    expect(walletBalance({ ...reading, amount: "USD 3.51" }, source).amount).toBe("USD 0.00");
    expect(walletBalance(null, source)).toBeNull();
    for (const input of [
      null,
      {},
      { sinceReading: { ...costs, unit: "CAD" } },
      { sinceReading: { ...costs, unavailable: true } },
    ]) {
      expect(walletBalance(reading, input)).toMatchObject({ status: "Manual", amount: "USD 25" });
    }
    expect(walletBalance({ ...reading, at: undefined }, source).status).toBe("Manual");
    expect(walletBalance({ ...reading, at: "2026-12-01T10:00:00Z" }, source).status).toBe("Manual");
  });

  it("drops expired measurements until refresh, preserving independent windows and credit", () => {
    const account = {
      id: "personal",
      ok: false,
      credits: { text: "2 cr" },
      windows: [
        { windowMins: 300, resetAwaitingRefresh: true },
        { windowMins: 10_080, resetAwaitingRefresh: false },
      ],
    };
    const snapshot = {
      accounts: [account],
      sections: [
        { label: "5h", entries: [{ accountId: "personal", pct: 93 }] },
        { label: "wk", entries: [{ accountId: "personal", pct: 11 }] },
      ],
    };
    expect(normalizeQuotaAccounts(snapshot)[0]).toMatchObject({
      fiveHour: null,
      weekly: 11,
      stale: "Reset awaiting refresh",
    });
    account.windows[1].resetAwaitingRefresh = true;
    const rows = normalizeQuotaAccounts(snapshot);
    expect(rows[0]).toMatchObject({ unavailable: true, weekly: null });
    expect(buildTelemetrySnapshot({}, rows).fuelStrip.map((item) => item.fullCredits)).toEqual([
      "2 cr",
    ]);
  });

  it("keeps spend, zero balances, and quotas distinct beyond five pools", () => {
    const snapshot = {
      accounts: [
        { id: "codex", credits: { text: "85 cr", balance: 85 } },
        {
          id: "openrouter",
          apiUsage: { unit: "USD", amount: 25 },
          credits: { text: "$0.00", balance: 0, hasCredits: false },
        },
        {
          id: "kiro",
          credits: { text: "10 cr", resetDate: "2027-01-01" },
          notes: ["Bonus: 10 cr left"],
        },
        { id: "offline", ok: false },
        { id: "old", ok: false },
      ],
      sections: [
        {
          label: "wk",
          entries: ["codex", "old", "a", "b", "c"].map((accountId) => ({ accountId, pct: 50 })),
        },
        { label: "1d", entries: [{ accountId: "a", pct: 60 }] },
      ],
      exhausted: [{ accountId: "spent", window: "wk" }],
    };
    const rows = normalizeQuotaAccounts(snapshot);
    expect(normalizeApiUsage(snapshot)).toMatchObject([
      { label: "openrouter", amount: "USD 25.00" },
    ]);
    expect(rows.filter((row) => row.isCredits).map((row) => row.creditsText)).toEqual([
      "85 cr",
      "USD 0.00",
      "10 cr",
    ]);
    expect(rows.filter((row) => row.isApiWallet).map((row) => row.accountId)).toEqual([
      "openrouter",
    ]);
    expect(rows.find((row) => row.accountId === "a").otherWindows).toMatchObject([
      { windowLabel: "1d", percent: 60 },
    ]);
    expect(rows.find((row) => row.accountId === "spent").weekly).toBe(0);
    expect(rows.find((row) => row.accountId === "old").stale).toBe("Stale");
    expect(rows.find((row) => row.accountId === "offline").unavailable).toBe(true);
    expect(buildTelemetrySnapshot({}, rows).fuelStrip).toHaveLength(9);
  });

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
      creditsText: "USD 49.79",
      creditsCompact: "USD 49.79",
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
      creditsCompact: "USD 49.79",
    });
    expect(telemetry.quotaByHarness.kiro).toMatchObject({
      short: "KI",
      isCredits: true,
      creditsCompact: "8.6k",
    });
    expect(telemetry.fuelStrip[3]).toMatchObject({
      short: "OR",
      isCredits: true,
      creditsText: "USD 49.79",
    });
    expect(telemetry.fuelStrip[4]).toMatchObject({
      short: "KI",
      isCredits: true,
      creditsText: "8.6k",
    });
  });
});

describe("current agent details", () => {
  it("shows only a matching live report, never task, exit reason or older activity as a cause", () => {
    const term = {
      status_ms: 20,
      report: { state: "error", msg: "Executor failed" },
      reason: "killed",
      labels: { "orkest.task": "Approve release" },
    };
    expect(agentReport(term, "blocked", 20)).toEqual({ attention: "Error · Executor failed" });
    expect(agentReport(term, "blocked", 21)).toEqual({});
    expect(agentReport(term, "working", 20)).toEqual({});
    expect(agentReport({ ...term, report: null }, "blocked", 20)).toEqual({});
    expect(agentReport({ report: { state: "blocked", kind: "auth" } }, "blocked")).toEqual({
      attention: "Sign-in required",
    });
    expect(agentReport({ report: { state: "done", msg: "Tests passed" } }, "idle")).toEqual({});
  });
  it("retains the terminal's current message and long task independently", () => {
    const task = "Review the manifest and validate the resulting package. ".repeat(4).trim();
    const { rows } = agentDirectory({
      terminals: [
        {
          address: "t1",
          labels: { "orkest.task": task },
          status: "done",
          report: { state: "done", msg: "Checks passed" },
        },
      ],
      agents: [{ address: "t1", status: "done", since: 100 }],
      panes: [],
      peers: [],
      rooms: [],
      allSpaces: true,
    });
    expect(rows[0]).toMatchObject({ task, activity: "Checks passed", since: 100 });
  });
  it("filters idle rows by context without reordering them", () => {
    const rows = [{ cwd: "/project/Atlas" }, { task: "Review atlas" }, { fullName: "Eli" }];
    expect(filterIdle(rows, " ATLAS ")).toEqual(rows.slice(0, 2));
    expect(filterIdle(rows, "unseen")).toEqual([]);
    expect(filterIdle(rows, "")).toBe(rows);
  });
});

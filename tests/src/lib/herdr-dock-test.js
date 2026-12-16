import { hc, run, spaces, terminalRows } from "herdr";
import { describe, expect, it, vi } from "vitest";

import {
  paneUsage,
  taskCaption,
  taskLinks,
} from "../../../adapters/herdr-app/mods/orkest-pane/main.js";
import OrkestMod from "../../../adapters/herdr-app/mods/orkest/main.js";
import {
  activeUsage,
  agentAge,
  agentDirectory,
  buildTelemetrySnapshot,
  cleanupReviewRows,
  formatApproxRss,
  monitorRows,
  nextPollDelayMs,
} from "../../../adapters/herdr-app/mods/orkest/model.js";

vi.mock("gpui-kit", () => ({ View: class {} }));
vi.mock("gpui-base", () => ({}));
vi.mock("herdr", () => ({
  run: vi.fn(),
  hc: vi.fn(),
  terminalRows: vi.fn(),
  checking: () => true,
  terminals: () => [],
  spaces: vi.fn(() => []),
  agents: () => [],
  focused: () => null,
  setBadge: vi.fn(),
}));

describe("desktop interactions", () => {
  it("leaves shortcut keys to the focused child and opens only a selected session on Enter", () => {
    const dock = new OrkestMod();
    dock.mode = "agents";
    dock.inboxKey = "a";
    dock.inbox = () => ({ visible: [{ key: "a", terminal: "t1" }] });
    dock.focusSession = vi.fn();
    dock.focusHandle = { is_focused: () => false };
    for (const key of ["4", "r", "j", "enter"]) dock.handleKeyDown({ key }, {});
    expect(dock.mode).toBe("agents");
    expect(dock.focusSession).not.toHaveBeenCalled();
    dock.focusHandle.is_focused = () => true;
    dock.handleKeyDown({ key: "enter" }, {});
    expect(dock.focusSession).toHaveBeenCalledWith("t1");
  });

  it("uses the drawer without stealing input, losing agent selection or polling on close", () => {
    const dock = new OrkestMod();
    const cx = { notify: vi.fn(), spawn: vi.fn(), stop_propagation: vi.fn() };
    let focus = "root";
    const handle = (id) => ({
      focus: () => {
        focus = id;
      },
      is_focused: () => focus === id,
    });
    Object.assign(dock, {
      focusHandle: handle("root"),
      drawerFocus: handle("drawer"),
      inboxKey: "a",
      mode: "agents",
      showMission: true,
      quotaFetchedAtMs: Date.now(),
    });
    const key = (value) => dock.handleKeyDown({ key: value }, cx);
    key("4");
    expect(dock.mode).toBe("usage");
    expect(focus).toBe("drawer");
    focus = "input";
    dock.editingWallet = "wallet";
    key("4");
    expect(dock.editingWallet).toBe("wallet");
    key("escape");
    expect(dock.editingWallet).toBeNull();
    expect(focus).toBe("drawer");
    key("escape");
    expect(dock).toMatchObject({ mode: "agents", inboxKey: "a", showMission: true });
    expect(cx.spawn).not.toHaveBeenCalled();
    dock.quotaFetchedAtMs = 0;
    key("4");
    key("4");
    expect(cx.spawn).toHaveBeenCalledTimes(1);
  });

  it("cancels pending drawer cleanup on reopen and skips it for reduced motion", () => {
    const cancel = vi.fn();
    const after = vi.fn(() => ({ cancel }));
    const cx = { timer: { after }, notify: vi.fn(), spawn: vi.fn() };
    const dock = Object.assign(new OrkestMod(), {
      drawerFocus: { focus: vi.fn() },
      quotaFetchedAtMs: Date.now(),
      mode: "usage",
    });
    dock.toggleUsage(false, cx);
    expect(dock.mode).toBe("agents");
    expect(dock.drawerExit).toBeTruthy();
    dock.toggleUsage(true, cx);
    expect(cancel).toHaveBeenCalledOnce();
    expect(dock.drawerExit).toBeNull();
    dock.toggleUsage(false, cx);
    after.mock.calls.at(-1)[1](cx);
    expect(dock.drawerExit).toBeNull();
    dock.toggleUsage(true, cx);
    dock.reduceMotion = true;
    dock.toggleUsage(false, cx);
    expect(after).toHaveBeenCalledTimes(2);
    expect(dock.drawerExit).toBeNull();
    expect(cx.spawn).not.toHaveBeenCalled();
  });

  it("paints cached quotas before a live result and keeps zero and reset states on failure", async () => {
    const now = Date.now();
    const entry = { accountId: "demo", pool: "codex", pct: 0 };
    const data = {
      sessions: {},
      accounts: [{ id: "demo", provider: "codex", fetchedAt: now - 60_000 }],
      sections: [
        { label: "5h", entries: [entry] },
        {
          label: "wk",
          entries: [{ ...entry, pct: 44, resetsAt: new Date(now - 1000).toISOString() }],
        },
      ],
    };
    const dock = Object.assign(new OrkestMod(), {
      runOrkJson: vi.fn().mockResolvedValueOnce(data).mockResolvedValueOnce(null),
      quotaFetchedAtMs: 0,
    });
    await dock.readPaneCache();
    expect(dock.showingCache).toBe(true);
    expect(dock.quotaFetchedAtMs).toBe(0);
    expect(dock.quotaAccounts[0]).toMatchObject({
      fiveHour: 0,
      weekly: null,
      stale: "Reset awaiting refresh",
      fetchedAt: now - 60_000,
    });
    await dock.readPaneCache();
    expect(dock.paneCache).toMatchObject({ readFailed: true, accounts: data.accounts });
    expect(dock.quotaAccounts[0].fiveHour).toBe(0);
  });

  it("keeps cached values visible during a cold drawer refresh and backs off after failure", async () => {
    const { promise, resolve } = Promise.withResolvers();
    const cache = {
      sessions: {},
      accounts: [{ id: "demo", provider: "codex", fetchedAt: Date.now() - 60_000 }],
      sections: [{ label: "5h", entries: [{ accountId: "demo", pool: "codex", pct: 21 }] }],
    };
    const dock = Object.assign(new OrkestMod(), {
      mode: "usage",
      quotaFetchedAtMs: 0,
      quotaAccounts: [],
      refreshBalances: vi.fn(),
      walletReading: () => null,
      directory: () => ({ rows: [] }),
      runOrkJson: vi.fn(async ([cmd, , option]) => {
        if (cmd === "chief") return { rooms: [] };
        if (option === "--pane-cache") return cache;
        return promise;
      }),
    });
    const pending = [];
    const cx = {
      notify: vi.fn(),
      spawn: (fn) => {
        pending.push(fn(cx));
      },
    };
    await dock.refreshAll(cx);
    expect(dock.isFetchingQuota).toBe(true);
    expect(dock.quotaAccounts[0].fiveHour).toBe(21);
    resolve(null);
    await Promise.all(pending);
    expect(dock.quotaFailed).toBe(true);
    await dock.refreshAll(cx);
    expect(pending).toHaveLength(1);
    expect(dock.quotaAccounts[0].fiveHour).toBe(21);
  });

  it("keeps the last successful reading and estimate inputs on failure and clears the warning on recovery", async () => {
    const dock = new OrkestMod();
    const previous = [{ label: "Test", amount: 2 }];
    Object.assign(dock, {
      mode: "usage",
      quotaUpdatedAt: "12:30",
      quotaFetchedAtMs: 0,
      apiSpending: previous,
      apiUsage: previous,
      quotaAccounts: previous,
      refreshBalances: vi.fn(),
      walletReading: () => null,
      directory: () => ({ rows: [] }),
      runOrkJson: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ sections: [], accounts: [] }),
    });
    const pending = [];
    const cx = {
      notify: vi.fn(),
      spawn: (fn) => {
        pending.push(fn(cx));
      },
    };
    await dock.refreshAll(cx);
    await Promise.all(pending);
    expect(dock).toMatchObject({
      quotaUpdatedAt: "12:30",
      quotaFailed: true,
      apiSpending: previous,
      apiUsage: previous,
      quotaAccounts: previous,
    });
    expect(dock.quotaRetryAt).toBeGreaterThan(Date.now());
    await dock.refreshAll(cx, { forceQuota: true });
    await Promise.all(pending);
    expect(dock).toMatchObject({
      quotaFailed: false,
      apiSpending: [],
      apiUsage: [],
      quotaAccounts: [],
    });
    expect(dock.quotaFetchedAtMs).toBeGreaterThan(0);
  });

  it("only condenses exact links with a visible destination", () => {
    const url = "https://example.org/atlas/pull/43";
    const buttons = taskLinks(url, "");
    expect(taskCaption("Reviewed " + url, buttons)).toBe("Reviewed");
    expect(taskCaption("Reviewed " + url, [])).toBe("Reviewed " + url);
    expect(taskCaption(url + "/files", buttons)).toBe(url + "/files");
    expect(taskCaption(url, buttons)).toBe(url);
  });

  it("shows only fresh unambiguous readings and respects the quota direction", () => {
    const now = Date.now();
    const row = {
      id: "codex:all",
      label: "Codex",
      provider: "Codex",
      weekly: 100,
      isRemaining: false,
      fetchedAt: now,
    };
    const read = (...rows) =>
      paneUsage(buildTelemetrySnapshot({}, rows).fuelStrip, "codex", "astra", now);
    expect(read(row)?.label).toBe("7d 0% left");
    expect(read({ ...row, weekly: null, fiveHour: 0 })?.label).toBe("5h 100% left");
    expect(read(row, { ...row, id: "other" })).toBeNull();
    for (const props of [
      { stale: "Stale" },
      { fetchedAt: undefined },
      { fetchedAt: now - 300_000 },
      { weekResetAt: now },
      { weekly: null },
    ]) {
      expect(read({ ...row, ...props })).toBeNull();
    }
  });

  it("separates the two Antigravity pools and never guesses an unknown model", () => {
    const now = Date.now();
    const rows = ["gemini", "claude-gpt"].map((pool, i) => ({
      provider: "Agy",
      pool,
      windowLabel: "7d",
      pct: i ? 42 : 76,
      fetchedAt: now,
    }));
    expect(paneUsage(rows, "agy", "gemini-4-carbon", now)?.label).toBe("7d 76% left");
    expect(paneUsage(rows, "antigravity", "opus", now)?.label).toBe("7d 42% left");
    expect(paneUsage(rows, "agy", "", now)).toBeNull();
  });

  it("exposes existing HTTPS destinations once and never guesses from a bare number", () => {
    const mr = "https://example.org/group/repo/-/merge_requests/23";
    const pr = "https://example.org/org/repo/pull/7";
    const ticket = "https://tracker.example.org/browse/APP-123";
    expect(taskLinks(`Check ${mr} ${pr}`, `${ticket} ${mr}`)).toEqual([
      { url: mr, label: "MR !23" },
      { url: pr, label: "PR #7" },
      { url: ticket, label: "APP-123" },
    ]);
    expect(
      taskLinks(`APP-123 !32 ${pr.replace("https:", "http:")}`, "file:///browse/APP-5"),
    ).toEqual([]);
  });
});

describe("terminal previews", () => {
  const row = { key: "a", terminal: "t1" };
  const cx = { notify: vi.fn() };
  function view() {
    return Object.assign(new OrkestMod(), {
      showScreen: true,
      screenRequest: 0,
      inboxKey: "a",
      inbox: () => ({ visible: [row] }),
      inboxInput: { set_value: vi.fn() },
    });
  }
  it("shows a bounded opening state on keyboard and pointer requests and reports failures", () => {
    const dock = view();
    const timer = { after: vi.fn() };
    dock.openPeek(row, { ...cx, timer });
    expect(dock.peekTerminal).toBe("t1");
    expect(run).toHaveBeenCalledWith("terminal.peek", { terminal: "t1" });
    dock.openPeek(row, { ...cx, timer });
    expect(timer.after).toHaveBeenCalledTimes(1);
    timer.after.mock.calls[0][1](cx);
    expect(dock.peekTerminal).toBe("");
    run.mockImplementationOnce(() => {
      throw new Error("missing");
    });
    dock.openPeek(row, { ...cx, timer });
    expect(dock.bannerLevel).toBe("blocked");
    expect(dock.peekTerminal).toBe("");
  });
  it("reads the newest attached rows without invoking a command", async () => {
    const dock = view();
    terminalRows
      .mockReturnValueOnce({ total: 400, rows: [] })
      .mockReturnValueOnce({ total: 400, rows: [{ cells: [{ text: "latest" }] }] });
    await dock.refreshSelectedScreen(cx);
    expect(terminalRows).toHaveBeenLastCalledWith("t1", 272, 128);
    expect(dock.screenLines).toEqual(["latest"]);
    expect(hc).not.toHaveBeenCalled();
  });
  it("discards a late read on selection change and distinguishes a failed read from no output", async () => {
    const dock = view();
    const { promise, resolve } = Promise.withResolvers();
    hc.mockReturnValueOnce(promise);
    const pending = dock.refreshSelectedScreen(cx);
    expect(dock.screenLoading).toBe(true);
    dock.selectAgent(null);
    resolve({ code: 0, stdout: "old" });
    await pending;
    expect(dock.screenLines).toEqual([]);
    dock.selectAgent(row);
    dock.showScreen = true;
    hc.mockResolvedValueOnce({ code: 1 });
    await dock.refreshSelectedScreen(cx);
    expect(dock.screenError).toBe(true);
    hc.mockResolvedValueOnce({ code: 0, stdout: "" });
    await dock.refreshSelectedScreen(cx);
    expect(dock.screenError).toBe(false);
    expect(dock.screenLines).toEqual([]);
  });
});

it("reveals the selected idle result after open and closed headings, with keyboard focus at the root", () => {
  const dock = new OrkestMod();
  const working = { key: "active" };
  const match = { key: "selected" };
  const inbox = {
    sections: [
      { open: true, items: [working] },
      { open: false, items: [{ key: "hidden" }] },
      { open: true, items: [match] },
    ],
    visible: [working, match],
  };
  Object.assign(dock, {
    mode: "agents",
    inboxKey: "active",
    showMission: false,
    screenRequest: 0,
    inbox: () => inbox,
    focusHandle: { is_focused: () => true },
    inboxInput: { set_value: vi.fn() },
    agentScroll: { scroll_to_item: vi.fn() },
  });
  dock.handleKeyDown({ key: "down" }, { notify: vi.fn() });
  expect(dock.inboxKey).toBe("selected");
  expect(dock.agentScroll.scroll_to_item).toHaveBeenCalledWith(5);
});
describe("space monitor", () => {
  it("filters every status and excludes collapsed rows from keyboard navigation", () => {
    const rows = ["working", "blocked", "idle", "done"].map((status, i) => ({
      status,
      shortName: "Sample " + i,
      key: status,
      id: status,
      task: "Report",
      since: Date.now(),
    }));
    expect(monitorRows(rows, "", "report")).toHaveLength(4);
    expect(monitorRows(rows, "working", "sample")).toEqual([rows[0]]);
    const memory = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key) => memory.get(key),
      setItem: (key, v) => memory.set(key, v),
    });
    try {
      const dock = Object.assign(new OrkestMod(), {
        directory: () => ({ rows, rooms: [] }),
        openGroups: {},
        agentSearch: { value: () => "" },
      });
      const [first] = dock.inbox().sections;
      expect(first).toMatchObject({ id: "waiting", open: true });
      dock.toggleGroup(first, { notify: vi.fn() });
      dock.openGroups = JSON.parse(memory.get("monitor.groups"));
      expect(dock.inbox().visible.map((row) => row.status)).not.toContain("blocked");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("requires an explicit local destination and keeps a failed launch draft", async () => {
    const dock = Object.assign(new OrkestMod(), {
      missionInput: { value: () => "Test", set_value: vi.fn() },
      execOrk: vi.fn().mockResolvedValue({ code: 1 }),
      refreshAll: vi.fn(),
    });
    spaces.mockReturnValue([
      { id: "a", folder: "/project", active: true },
      { id: "r", folder: "/remote", machine: "other" },
      { id: "b", folder: "/chosen" },
    ]);
    const pending = [];
    const cx = {
      notify: vi.fn(),
      spawn: (fn) => {
        pending.push(fn(cx));
      },
    };
    for (const id of ["", "gone", "r", "b"]) {
      dock.launchId = id;
      dock.spawnMission(cx);
    }
    await Promise.all(pending);
    expect(dock.execOrk).toHaveBeenCalledOnce();
    expect(dock.execOrk.mock.calls[0][0]).toEqual([
      "chief",
      "spawn",
      "--cwd",
      "/chosen",
      "--goal=Test",
      "--interactive",
      "--herdr-space",
      "b",
    ]);
    expect(dock.missionInput.set_value).not.toHaveBeenCalled();
  });
  it("distinguishes direct, fallback and mailbox-only delivery", async () => {
    const row = { key: "a", terminal: "t1", session: "s1", shortName: "Atlas" };
    const dock = Object.assign(new OrkestMod(), {
      inbox: () => ({ visible: [row] }),
      inboxKey: "a",
      inboxInput: { value: () => "hello", set_value: vi.fn() },
      execOrk: vi.fn().mockResolvedValue({ code: 0 }),
    });
    const pending = [];
    const cx = {
      notify: vi.fn(),
      spawn: (fn) => {
        pending.push(fn(cx));
      },
    };
    hc.mockClear().mockResolvedValueOnce({ code: 0 }).mockResolvedValueOnce({ code: 1 });
    for (const mailOnly of [false, false, true]) {
      dock.mailOnly = mailOnly;
      dock.sendAgentMessage(cx);
      await Promise.all(pending);
    }
    expect(hc).toHaveBeenCalledTimes(2);
    expect(hc).toHaveBeenCalledWith(["send", "--if", "idle", "--json", "--", "t1", "hello"]);
    expect(dock.execOrk).toHaveBeenCalledTimes(2);
    expect(dock.execOrk.mock.calls[0][0]).toEqual(["chief", "send", "--to", "s1", "--", "hello"]);
  });
  it("retains both windows, matches session and model, and marks stale readings and rejects ambiguity", () => {
    const now = Date.now();
    const term = {
      labels: { "orkest.model": "opus", "orkest.harness": "claude", "orkest.session": "s" },
    };
    const sample = {
      id: "x",
      provider: "claude",
      fetchedAt: now,
      pools: [
        { id: "all", windowIds: ["a", "b"] },
        { id: "opus", windowIds: ["a", "b", "c"] },
      ],
      windows: [
        { id: "a", windowMins: 300, remainingPct: 82 },
        { id: "b", windowMins: 10_080, remainingPct: 52 },
        { id: "c", windowMins: 10_080, remainingPct: 0 },
      ],
    };
    const cache = { accounts: [sample, { ...sample, id: "y" }], sessions: {} };
    expect(activeUsage(term, undefined, now).label).toBe("Loading…");
    expect(activeUsage(term, cache, now).label).toBe("Unavailable");
    cache.sessions.s = "x";
    expect(activeUsage(term, cache, now).label).toBe("5h 82% · 7d 0% left");
    term.labels["orkest.model"] = "sonnet";
    expect(activeUsage(term, cache, now).label).toBe("5h 82% · 7d 52% left");
    expect(activeUsage(term, cache, now + 300_000).label).toBe("Stale · 5h 82% · 7d 52% left");
    sample.windows[0].resetsAt = now;
    expect(activeUsage(term, cache, now).label).toContain("5h stale");
    sample.windows = [];
    expect(activeUsage(term, cache, now).label).toBe("Unavailable");
  });
});

describe("monitor idle clarity, cleanup review and adaptive polling", () => {
  it("labels status duration separately from agent lifetime", () => {
    const now = 10_000_000_000;
    const age = agentAge(
      { status: "idle", since: now - 5 * 60_000, startedAt: now - 3 * 3_600_000 },
      now,
    );
    expect(age).toMatchObject({
      statusAge: "5m",
      lifetimeAge: "3h",
      statusDetail: "Idle for 5m",
      lifetimeDetail: "Lifetime 3h",
      detail: "Idle for 5m · Lifetime 3h",
      compactIdle: "idle 5m",
    });
    expect(agentAge({ status: "working", since: now - 30_000 }, now)).toMatchObject({
      statusAge: "<1m",
      lifetimeAge: "",
      detail: "Working for <1m",
      compactIdle: "",
    });
    expect(
      agentAge({ status: "idle", since: now - 5000, created_ms: now - 7_200_000 }, now),
    ).toMatchObject({ lifetimeAge: "2h" });
    const { rows } = agentDirectory({
      space: null,
      allSpaces: true,
      terminals: [
        {
          address: "t1",
          status: "idle",
          status_ms: now - 5 * 60_000,
          created_ms: now - 2 * 3_600_000,
          labels: {},
        },
      ],
      agents: [],
      panes: [],
      rooms: [],
      peers: [],
    });
    expect(rows[0].startedAt).toBe(now - 2 * 3_600_000);
    expect(agentAge(rows[0], now)).toMatchObject({ statusAge: "5m", lifetimeAge: "2h" });
  });

  it("builds a compact cleanup review only from clearly detached sessions", () => {
    const now = 10_000_000_000;
    const report = {
      sessions: [
        {
          socket: "orkest-label-a",
          sessionId: "$1",
          sessionName: "attached",
          attachment: "attached",
          attached: true,
          classification: "attached",
          latestActivityAtMs: now - 48 * 3_600_000,
          activityAgeMs: 48 * 3_600_000,
        },
        {
          socket: "orkest-label-a",
          sessionId: "$2",
          sessionName: "old-worker",
          attachment: "detached",
          attached: false,
          classification: "review_24h",
          latestActivityAtMs: now - 25 * 3_600_000,
          activityAgeMs: 25 * 3_600_000,
          createdAtMs: now - 30 * 3_600_000,
          treeRssBytes: 2048 * 1024,
          agentRoots: [{ agent: "claude" }, { comm: "node" }, { agent: "claude" }],
        },
        {
          socket: "orkest-label-b",
          sessionId: "$3",
          sessionName: "dormant-worker",
          attachment: "detached",
          attached: false,
          classification: "dormant_1h",
          latestActivityAtMs: now - 2 * 3_600_000,
          activityAgeMs: 2 * 3_600_000,
          agentRoots: [],
        },
        {
          socket: "orkest-label-b",
          sessionId: "$4",
          sessionName: "uncertain",
          attachment: "unknown",
          attached: null,
          classification: "unknown",
        },
      ],
    };
    const rows = cleanupReviewRows(report, now);
    expect(rows.map((row) => row.session)).toEqual(["old-worker", "dormant-worker"]);
    expect(rows[0]).toMatchObject({
      label: "Review ≥24h",
      activityAge: "1d",
      lifetimeAge: "1d",
      agents: ["claude", "node"],
      treeRssBytes: 2048 * 1024,
    });
    expect(rows[1]).toMatchObject({ label: "Detached ≥1h", activityAge: "2h" });
    expect(formatApproxRss(2048 * 1024)).toBe("≈ 2.0 MiB");
    expect(formatApproxRss(0)).toBe("");
    expect(cleanupReviewRows(null, now)).toEqual([]);
  });

  it("backs off idle polling while keeping active and usage refreshes responsive", () => {
    expect(nextPollDelayMs({ mode: "usage" })).toBe(5000);
    expect(nextPollDelayMs({ hasActive: true })).toBe(5000);
    expect(nextPollDelayMs({ changed: true })).toBe(5000);
    expect(nextPollDelayMs({ hasFailure: true })).toBe(10_000);
    expect(nextPollDelayMs({ idleStep: 1 })).toBe(10_000);
    expect(nextPollDelayMs({ idleStep: 2 })).toBe(20_000);
    expect(nextPollDelayMs({ idleStep: 3 })).toBe(30_000);
    expect(nextPollDelayMs({ idleStep: 9 })).toBe(30_000);
    const dock = Object.assign(new OrkestMod(), {
      mode: "agents",
      lastRows: [{ status: "working" }],
      pollBackoffStep: 4,
      pollChanged: false,
      chiefFailed: false,
      chiefStatus: {},
    });
    expect(dock.pollDelayMs()).toBe(5000);
    dock.lastRows = [{ status: "idle" }];
    expect(dock.pollDelayMs()).toBe(30_000);
    dock.pollChanged = true;
    expect(dock.pollDelayMs()).toBe(5000);
  });

  it("does not read wallets in the closed drawer and advances idle backoff only when unchanged", async () => {
    const rows = [{ terminal: "t1", session: "s1", status: "idle", key: "k1" }];
    const dock = Object.assign(new OrkestMod(), {
      mode: "agents",
      quotaFetchedAtMs: Date.now(),
      refreshBalances: vi.fn(),
      directory: () => ({ rows, rooms: [] }),
      runOrkJson: vi.fn().mockResolvedValue({ rooms: [], standalone: [] }),
      lastStatusMap: new Map(),
      lastActivityKey: "",
      lastRows: [],
      pollBackoffStep: 0,
      pollChanged: false,
      isDisposed: false,
      isRefreshing: false,
      showScreen: false,
      cacheChecked: Date.now(),
      quotaAccounts: [],
      apiUsage: [],
      apiSpending: [],
      paneCache: null,
    });
    const cx = { notify: vi.fn(), spawn: vi.fn() };
    await dock.refreshAll(cx);
    expect(dock.refreshBalances).not.toHaveBeenCalled();
    expect(dock.pollBackoffStep).toBe(0);
    await dock.refreshAll(cx);
    expect(dock.pollBackoffStep).toBe(1);
    expect(dock.pollDelayMs()).toBe(10_000);
    await dock.refreshAll(cx);
    expect(dock.pollBackoffStep).toBe(2);
    expect(dock.pollDelayMs()).toBe(20_000);
    dock.mode = "usage";
    await dock.refreshAll(cx);
    expect(dock.refreshBalances).toHaveBeenCalledOnce();
    expect(dock.pollBackoffStep).toBe(0);
    expect(cx.spawn).not.toHaveBeenCalled();
  });

  it("loads the cleanup review on open and reloads it on reopen", async () => {
    const report = {
      schema: "ork.cleanup.sessions.v1",
      readOnly: true,
      sessions: [
        {
          socket: "orkest-label-a",
          sessionId: "$1",
          sessionName: "dormant-worker",
          attachment: "detached",
          attached: false,
          classification: "dormant_1h",
          agentRoots: [],
        },
      ],
    };
    const dock = Object.assign(new OrkestMod(), {
      cleanupOpen: false,
      cleanupLoading: false,
      cleanupError: false,
      cleanupReport: null,
      isDisposed: false,
      runOrkJson: vi.fn().mockResolvedValue(report),
    });
    const cx = { notify: vi.fn(), spawn: (fn) => fn(cx) };
    dock.toggleCleanupReview(cx);
    expect(dock.cleanupOpen).toBe(true);
    await vi.waitFor(() => expect(dock.cleanupReport).toBe(report));
    expect(dock.runOrkJson).toHaveBeenCalledTimes(1);
    expect(dock.runOrkJson).toHaveBeenCalledWith(["cleanup", "sessions", "--json"], 15_000);
    expect(dock.cleanupLoading).toBe(false);
    dock.toggleCleanupReview(cx);
    expect(dock.cleanupOpen).toBe(false);
    dock.toggleCleanupReview(cx);
    expect(dock.cleanupOpen).toBe(true);
    await vi.waitFor(() => expect(dock.cleanupLoading).toBe(false));
    expect(dock.runOrkJson).toHaveBeenCalledTimes(2);
    dock.runOrkJson.mockResolvedValueOnce(null);
    await dock.loadCleanupReview(cx);
    expect(dock.cleanupError).toBe(true);
    expect(dock.cleanupReport).toBeNull();
    expect(cleanupReviewRows(report)[0]).toMatchObject({ session: "dormant-worker" });
  });
});

it("does not substitute local quota for a remote agent and keeps stale windows separate", () => {
  const term = { address: "t1", labels: { "orkest.model": "gemini-4", "orkest.harness": "agy" } };
  const cache = {
    sessions: {},
    accounts: [
      {
        id: "s",
        provider: "antigravity",
        fetchedAt: 1000,
        pools: [
          { id: "gemini", windowIds: ["a", "b"] },
          { id: "claude-gpt", windowIds: ["c"] },
        ],
        windows: [
          { id: "a", remainingPct: 45, windowMins: 300 },
          { id: "b", remainingPct: 33, windowMins: 10_080, resetsAt: 1050 },
          { id: "c", remainingPct: 20, windowMins: 300 },
        ],
      },
    ],
  };
  expect(activeUsage(term, cache, 1100).label).toBe("5h 45% left · 7d stale");
  term.labels["orkest.model"] = "opus";
  expect(activeUsage(term, cache, 1100).label).toBe("5h 20% left · 7d —");
  term.address = "another/t1";
  expect(activeUsage(term, cache, 1100).label).toContain("Remote");
});

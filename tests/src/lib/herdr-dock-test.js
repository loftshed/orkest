import { describe, expect, it, vi } from "vitest";

import { taskLinks } from "../../../adapters/herdr-app/mods/orkest-pane/main.js";
import OrkestMod from "../../../adapters/herdr-app/mods/orkest/main.js";

vi.mock("gpui-kit", () => ({ View: class {} }));
vi.mock("gpui-base", () => ({}));
vi.mock("herdr", () => ({ checking: () => true, terminals: () => [], setBadge: vi.fn() }));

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
    await dock.refreshAll(cx);
    await Promise.all(pending);
    expect(dock).toMatchObject({
      quotaFailed: false,
      apiSpending: [],
      apiUsage: [],
      quotaAccounts: [],
    });
    expect(dock.quotaFetchedAtMs).toBeGreaterThan(0);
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

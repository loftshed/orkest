import { describe, expect, it, vi } from "vitest";

import { desktopTarget, interactivePreviewArgv } from "../../../src/lib/chief.mjs";
import { paneAccounts } from "../../../src/lib/monitor/store.mjs";

describe("Desktop routing without a live terminal", () => {
  it("targets a local background tab by space id even with identical folders", () => {
    const exec = vi.fn(() =>
      JSON.stringify({
        spaces: [
          { id: "first", folder: "/demo", active: true },
          { id: "target", folder: "/demo" },
          { id: "remote", machine: "other", folder: "/demo" },
        ],
      }),
    );
    const select = (id, folder = "/demo") =>
      desktopTarget(id, folder, { HOME: "/demo" }, exec, "test-desktop");
    const selection = select("target");
    const [bin, verb, action, payload] = interactivePreviewArgv(selection, {
      workspace: "/demo",
      launcher: "mock",
      tabName: "Demo",
    });
    expect([bin, verb, action]).toEqual(["test-desktop", "do", "tab.new"]);
    expect(JSON.parse(payload)).toEqual({
      space: "target",
      name: "Demo",
      argv: ["mock"],
      folder: "/demo",
      focus: false,
    });
    expect(() => select("missing")).toThrow(/local space/u);
    expect(() => select("remote")).toThrow(/local space/u);
    expect(() => select("target", "/changed")).toThrow(/local space/u);
    expect(exec.mock.calls.every(([, args]) => args.join(" ") === "ls")).toBe(true);
  });
  it("reads only matching cached profiles and never reaches a key provider", () => {
    const config = {
      accounts: [
        { id: "demo", provider: "codex", env: { CODEX_HOME: "/synthetic/codex" } },
        {
          id: "keys",
          provider: "openrouter",
          get env() {
            throw new Error("unexpected key lookup");
          },
        },
      ],
    };
    const entry = { provider: "codex", accountHome: "/synthetic/codex", fetchedAt: 123, ok: true };
    const snapshot = { accounts: { demo: entry } };
    expect(paneAccounts(config, snapshot)).toMatchObject([{ id: "demo", fetchedAt: 123 }]);
    entry.accountHome = "/changed";
    expect(paneAccounts(config, snapshot)).toMatchObject([{ id: "demo", ok: false }]);
  });
});

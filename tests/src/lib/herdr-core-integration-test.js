import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { focusAgentPane } from "../../../src/bin/horde-tui.mjs";
import { createAgentPreview } from "../../../src/lib/agent-preview.mjs";
import { chiefPaneTarget } from "../../../src/lib/chief-view.mjs";
import {
  interactivePreviewArgv,
  launchSiblingPane,
  selectInteractiveBackend,
} from "../../../src/lib/chief.mjs";
import { createCompanionDismissMonitor } from "../../../src/lib/companion-dismiss.mjs";
import { HC_VIEW_SCHEMA } from "../../../src/lib/herdr-core-context.mjs";
import { macosHudTarget } from "../../../src/lib/macos-hud.mjs";

describe("herdr-core Slice 4 integrations", () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "ork-hc-s4-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reads herdr-core terminal output in agent-preview", async () => {
    const calls = [];
    const exec = (bin, args, _opts, cb) => {
      calls.push([bin, args]);
      cb(null, "hello from hc terminal\nsecond line\n", "");
    };
    const env = { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/tmp/core.sock" };
    const preview = createAgentPreview({ env, exec, hcCli: "/bin/hc" });
    const snapshot = await preview.open({
      id: "agent-a",
      hcTerminalId: "t2",
      hcSocket: "/tmp/core.sock",
    });
    expect(snapshot.kind).toBe("terminal");
    expect(snapshot.text).toContain("hello from hc terminal");
    expect(calls[0]).toEqual(["/bin/hc", ["read", "--lines", "200", "t2"]]);
  });

  it("focuses hcTerminalId agents via herdr-app agent.focus", async () => {
    const calls = [];
    const exec = (bin, args, _opts, cb) => {
      calls.push([bin, args]);
      cb(null, JSON.stringify({ focused: true }), "");
    };
    const env = {
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: "/tmp/core.sock",
      HERDR_APP_BIN: "/bin/sh",
    };
    const ok = await focusAgentPane(
      { id: "worker-1", hcTerminalId: "t5", hcSocket: "/tmp/core.sock" },
      { env, exec },
    );
    expect(ok).toBe(true);
    expect(calls[0]).toEqual(["/bin/sh", ["do", "agent.focus", '{"terminal":"t5"}']]);
  });

  it("dismisses ORKEST_HC_VIEW_STATE companion pane after grace period", async () => {
    const stateFile = path.join(root, "view-state.json");
    writeFileSync(
      stateFile,
      JSON.stringify({ schema: HC_VIEW_SCHEMA, room: "r1", paneId: "p7", closed: false }),
    );
    const calls = [];
    const exec = (bin, args, _opts, cb) => {
      calls.push([bin, args]);
      cb(null, "{}", "");
    };
    let clock = 1000;
    const monitor = createCompanionDismissMonitor({
      env: { ORKEST_HC_VIEW_STATE: stateFile, HERDR_APP_BIN: "/bin/sh" },
      exec,
      graceMs: 500,
      now: () => clock,
    });
    const liveRoom = { id: "r1", conductor: { sessionLive: true }, agents: [] };
    expect(await monitor.evaluate(liveRoom)).toEqual({ action: "none" });
    const deadRoom = { id: "r1", conductor: { sessionLive: false }, agents: [] };
    expect(await monitor.evaluate(deadRoom)).toEqual({ action: "none" });
    clock = 1600;
    const dismissed = await monitor.evaluate(deadRoom);
    expect(dismissed.action).toBe("dismiss");
    expect(calls[0]).toEqual(["/bin/sh", ["do", "pane.close", '{"pane":"p7"}']]);
  });

  it("exposes hcTerminalId in chiefPaneTarget and macosHudTarget", () => {
    const target = chiefPaneTarget({
      id: "m1",
      name: "ziggy",
      hcTerminalId: "t9",
      hcSocket: "/tmp/core.sock",
      hcSession: "default",
    });
    expect(target).toMatchObject({
      hcTerminalId: "t9",
      hcSocket: "/tmp/core.sock",
      hcSession: "default",
    });

    const hud = macosHudTarget({ HC_TERMINAL_ID: "t3", HERDR_APP_BIN: "/usr/bin/herdr-app" });
    expect(hud).toEqual({ kind: "herdr-core", id: "t3", bin: "/usr/bin/herdr-app" });
  });

  it("selects herdr-core backend and launches sibling pane headlessly via hc run", () => {
    const env = {
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: "/tmp/core.sock",
      HC_SESSION: "dev",
      HERDR_CORE_BIN: "/bin/sh",
      HERDR_APP_HOME: path.join(root, "no-desktop"),
    };
    const selection = selectInteractiveBackend(env);
    expect(selection.backend).toBe("herdr-core");
    expect(selection.appCli).toBeNull();

    const calls = [];
    const fakeSyncExec = (bin, args) => {
      calls.push([bin, args]);
      if (args[0] === "get") return JSON.stringify({ state: "live" });
      return JSON.stringify({ address: "t11", state: "live" });
    };
    const launched = launchSiblingPane({
      workspace: root,
      launcher: "/tmp/launch.sh",
      env,
      exec: fakeSyncExec,
    });
    expect(launched).toMatchObject({
      backend: "herdr-core",
      hcTerminalId: "t11",
      hcSocket: "/tmp/core.sock",
      hcSession: "dev",
    });
    expect(calls[1][1]).toEqual([
      "run",
      "--bg",
      "--keep",
      "--cwd",
      root,
      "--json",
      "--",
      "/tmp/launch.sh",
    ]);
  });

  it("opens Chief interactive missions as named background tabs and sibling handoffs via pane.split in Herdr Desktop", () => {
    writeFileSync(path.join(root, "herdr-app.sock"), "");
    const env = {
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: "/tmp/core.sock",
      HC_SESSION: "dev",
      HERDR_CORE_BIN: "/bin/sh",
      HERDR_APP_BIN: "/bin/sh",
      HERDR_APP_HOME: root,
    };
    const selection = selectInteractiveBackend(env);
    expect(selection.backend).toBe("herdr-core");
    expect(selection.appCli).toBe("/bin/sh");

    const preview = interactivePreviewArgv(selection, {
      workspace: "/tmp/work",
      launcher: "/tmp/mission.sh",
      tabName: "Fix Auth",
    });
    expect(preview).toEqual([
      "/bin/sh",
      "do",
      "tab.new",
      JSON.stringify({
        name: "Fix Auth",
        folder: "/tmp/work",
        argv: ["/tmp/mission.sh"],
        focus: false,
      }),
    ]);

    const calls = [];
    const fakeSyncExec = (bin, args) => {
      calls.push([bin, args]);
      if (args[0] === "get") return JSON.stringify({ state: "live" });
      return JSON.stringify({ pane: "p22", terminal: "t22" });
    };
    const sibling = launchSiblingPane({
      workspace: "/tmp/work",
      launcher: "/tmp/handoff.sh",
      env,
      exec: fakeSyncExec,
    });
    expect(sibling).toMatchObject({
      backend: "herdr-core",
      hcTerminalId: "t22",
      paneId: "p22",
    });
    expect(calls[1]).toEqual([
      "/bin/sh",
      ["do", "pane.split", JSON.stringify({ direction: "right", argv: ["/tmp/handoff.sh"] })],
    ]);
  });
});

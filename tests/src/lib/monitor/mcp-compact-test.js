import { expect, test } from "vitest";

import { callTool } from "../../../../src/lib/monitor/mcp.mjs";

const account = {
  id: "claude-zero",
  provider: "claude",
  label: "Claude",
  short: "CL",
  billing: "personal",
  ok: true,
  fetchedAt: Date.now(),
  windows: [
    {
      id: "week",
      label: "weekly",
      kind: "weekly",
      windowMins: 10_080,
      remainingPct: 50,
      usedPct: 50,
      resetsAt: null,
    },
  ],
  pools: [{ id: "all", label: "all", families: ["claude"], windowIds: ["week"] }],
  resetCredits: { availableCount: 0, credits: null },
  resetDetails: ["Historical prose that should not ride along on every call"],
};

test("the get_usage compact view drops empty banked resets, history prose, and null resets", async () => {
  const text = await callTool("get_usage", {}, { getAccounts: () => [account] });
  const json = JSON.parse(text.slice(text.indexOf("\n\n{") + 2));
  const row = json.accounts[0];
  expect(row).not.toHaveProperty("resetCredits");
  expect(row).not.toHaveProperty("resetDetails");
  expect(row.windows[0]).not.toHaveProperty("resetsAt");
  expect(json.lanes[0].billing).toBe("personal");
});

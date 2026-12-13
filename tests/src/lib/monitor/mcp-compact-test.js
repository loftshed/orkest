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

test("recommend preserves the account and billing context for a routing decision", async () => {
  const text = await callTool("recommend", {}, { getAccounts: () => [account] });
  expect(text).toContain("claude-zero, personal");
});

test("a credit-only account is not an automatic recommendation", async () => {
  const paid = {
    ...account,
    provider: "codex",
    id: "paid",
    credits: { balance: 12, hasCredits: true },
    windows: [{ ...account.windows[0], remainingPct: 0, usedPct: 100 }],
    pools: [{ ...account.pools[0], id: "codex", families: ["gpt"] }],
  };
  const text = await callTool("recommend", {}, { getAccounts: () => [paid] });
  expect(text).toContain("Spending credits requires permission");
  expect(text).not.toContain("Best right now");
});

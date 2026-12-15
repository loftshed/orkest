import { expect, test } from "vitest";

import { callTool } from "../../../../src/lib/monitor/mcp.mjs";
import { parseKiroUsage } from "../../../../src/lib/monitor/providers/kiro.mjs";
import { parseOpenRouterCredits } from "../../../../src/lib/monitor/providers/openrouter.mjs";
import {
  jsonView,
  renderCompactReport,
  renderLine,
  renderReport,
} from "../../../../src/lib/monitor/render.mjs";

const accounts = [
  {
    id: "kiro",
    provider: "kiro",
    label: "Kiro",
    short: "KI",
    ...parseKiroUsage({
      success: true,
      data: {
        planName: "KIRO PRO+",
        billingCycleReset: "2027-01-01",
        usageBreakdowns: [{ resourceType: "CREDIT", limit: 250, used: 250 }],
        bonusCredits: [
          { name: "Bonus", total: 100, used: 10.25, daysUntilExpiry: 20 },
          { name: "Expired bonus", total: 50, used: 0, daysUntilExpiry: -1 },
        ],
        addOnCredits: [{ name: "Add-on", total: 12, used: 0 }],
      },
    }),
  },
  {
    id: "openrouter",
    provider: "openrouter",
    label: "OpenCode · OpenRouter",
    short: "OR",
    ...parseOpenRouterCredits({ data: { total_credits: 105, total_usage: 53.765 } }),
  },
];

test("shows credit balances in each Monitor view without inventing quota windows or routes", async () => {
  const snapshot = jsonView(accounts);
  expect(snapshot.accounts[1].apiUsage).toEqual({ amount: 53.765, unit: "USD" });
  expect(snapshot.accounts.map((a) => a.headline.text)).toEqual(["101.75 cr", "$51.24"]);
  expect(snapshot.accounts.map((a) => a.windows)).toEqual([[], []]);
  expect(snapshot.accounts.map((a) => a.pills[0].credits.text)).toEqual(["101.75 cr", "$51.24"]);
  expect(snapshot.lanes).toEqual([]);
  expect(snapshot.unavailable).toEqual([]);
  expect(renderLine(accounts)).toBe("Kiro 101.75 cr | OpenCode · OpenRouter $51.24");
  const report = renderCompactReport(accounts, { width: 58 });
  expect(report).toMatch(/101\.75 cr +· +plan ↻ 2027-01-01/);
  expect(report).toContain("$51.24");
  expect(report.split("\n")).toHaveLength(3);
  expect(renderReport(accounts)).toContain("Bonus: 89.75 cr left · expires in 20d");
  expect(renderReport(accounts)).not.toContain("Expired bonus");
  const usage = await callTool("get_usage", {}, { getAccounts: () => accounts });
  expect(usage).toContain("Kiro: 101.75 cr left (plan resets 2027-01-01)");
  expect(usage).toContain("OpenCode · OpenRouter: $51.24 left");
});

test("uses the account wallet and distinguishes a zero balance from missing credit data", () => {
  const zero = {
    ...accounts[1],
    ...parseOpenRouterCredits({ data: { total_credits: 0, total_usage: 0 } }),
  };
  expect(jsonView([zero]).accounts[0].headline).toEqual({
    text: "$0.00",
    unit: "USD",
    level: "out",
  });
  expect(() => parseOpenRouterCredits({ data: { limit_remaining: 50 } })).toThrow(
    "account credit balance",
  );
  expect(() => parseKiroUsage({ success: false })).toThrow("Kiro usage unavailable");
});

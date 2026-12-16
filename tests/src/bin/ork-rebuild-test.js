import { beforeEach, describe, expect, it, vi } from "vitest";

import { main } from "../../../src/bin/ork.mjs";
import { triggerBackgroundModelCatalogSync } from "../../../src/lib/model-catalog-sync.mjs";
import { apiSpending } from "../../../src/lib/monitor/api-spending.mjs";
import { getAccounts, paneAccounts } from "../../../src/lib/monitor/store.mjs";

vi.mock("../../../src/lib/monitor/store.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  loadConfig: () => ({ apiSpending: { openai: true } }),
  getAccounts: vi.fn(async () => []),
  paneAccounts: vi.fn(() => []),
}));
vi.mock("../../../src/lib/monitor/api-spending.mjs", () => ({
  apiSpending: vi.fn(async () => [{ label: "OpenAI API", amount: 0 }]),
}));
vi.mock("../../../src/lib/model-catalog-sync.mjs", () => ({
  triggerBackgroundModelCatalogSync: vi.fn(),
}));

describe("independent refresh commands", () => {
  beforeEach(() => vi.clearAllMocks());
  async function quota(...args) {
    let output = "";
    await main(["quota", ...args], {
      stdout: {
        write(text) {
          output += text;
        },
      },
    });
    return JSON.parse(output);
  }
  it("asks only for spending with the original wallet timestamp", async () => {
    const at = "2026-12-15T12:00:00.000Z";
    const result = await quota("--json", "--spending-only", "--openai-since", at);
    expect(result.apiSpending[0].amount).toBe(0);
    expect(apiSpending).toHaveBeenCalledWith(
      { openai: true },
      { since: { openai: at, gemini: undefined } },
    );
    expect(getAccounts).not.toHaveBeenCalled();
    expect(paneAccounts).not.toHaveBeenCalled();
    expect(triggerBackgroundModelCatalogSync).not.toHaveBeenCalled();
  });
  it("can refresh allowance without billing", async () => {
    const result = await quota("--json", "--refresh", "--no-spending");
    expect(result).not.toHaveProperty("apiSpending");
    expect(apiSpending).not.toHaveBeenCalled();
    expect(getAccounts).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
  });
  it("keeps existing combined JSON consumers working", async () => {
    const result = await quota("--json");
    expect(result.apiSpending).toHaveLength(1);
    expect(getAccounts).toHaveBeenCalledOnce();
  });
  it("rejects ambiguous modes before performing any reads", async () => {
    for (const flags of [
      ["--no-spending"],
      ["--json", "--no-spending", "--spending-only"],
      ["--json", "--spending-only", "--pane-cache"],
      ["--json", "--no-spending", "--gemini-since", "2026-12-14"],
    ]) {
      await expect(quota(...flags)).rejects.toThrow();
    }
    expect(getAccounts).not.toHaveBeenCalled();
    expect(paneAccounts).not.toHaveBeenCalled();
    expect(apiSpending).not.toHaveBeenCalled();
  });
});

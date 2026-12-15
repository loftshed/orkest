import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

import { latestBalance, walletBalance } from "../../../../adapters/herdr-app/mods/orkest/model.js";
import { setWalletBalance } from "../../../../src/lib/monitor/wallet.mjs";

test("writes private independent wallet readings and respects later desktop edits and clears", async (context) => {
  const home = await mkdtemp(path.join(tmpdir(), "wallet-test-"));
  context.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const env = { HERDR_APP_HOME: home };
  const dir = path.join(home, "data", "orkest");
  const now = new Date("2026-12-15T01:00:00Z");
  await setWalletBalance(["set", "openai", "USD", "0.00"], { env, now });
  const store = path.join(dir, "store-example.json");
  await writeFile(store, "unchanged");
  await setWalletBalance(["set", "gemini", "cad", "125.1234"], { env, now });
  for (const [id, expected] of [
    ["openai", "USD 0.00"],
    ["gemini", "CAD 125.1234"],
  ]) {
    const file = path.join(dir, `balance-${id}.json`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const reading = JSON.parse(await readFile(file, "utf8"));
    expect(
      walletBalance(latestBalance({ date: "2026-12-14", amount: "EUR 1" }, reading)).amount,
    ).toBe(expected);
    const edit = { at: "2026-12-16T00:00:00Z", amount: "GBP 2" };
    expect(latestBalance(edit, reading)).toBe(edit);
    expect(latestBalance({ ...edit, amount: null }, reading).amount).toBeNull();
    expect(latestBalance(edit, { ...reading, at: "invalid" })).toBe(edit);
  }
  expect(await readFile(store, "utf8")).toBe("unchanged");
});

test("rejects unrecognized wallet paths and invalid amounts before writing", async () => {
  for (const args of [
    ["set", "../other", "CAD", "2"],
    ["set", "openai", "$", "1"],
    ["set", "gemini", "CAD", "12%"],
    ["set", "gemini", "USD", "1.00001"],
    ["set", "gemini", "USD", "1", "extra"],
    ["set", "gemini", "USD"],
  ]) {
    await expect(setWalletBalance(args, { env: { HERDR_APP_HOME: "/dev/null" } })).rejects.toThrow(
      "Usage",
    );
  }
});

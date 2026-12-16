import { expect, test, vi } from "vitest";

import { apiSpending } from "../../../src/lib/monitor/api-spending.mjs";

const now = new Date("2026-12-15T12:00:00Z");

test("coalesces identical OpenAI month and confirmation reads", async () => {
  const request = vi.fn(async () =>
    Response.json({
      has_more: false,
      data: [{ results: [{ amount: { value: 1.5, currency: "usd" } }] }],
    }),
  );
  const at = "2026-12-01T00:00:00.000Z";
  const rows = await apiSpending(
    { openai: true },
    { now, request, env: { OPENAI_ADMIN_KEY: "fixture" }, since: { openai: at } },
  );
  expect(rows).toMatchObject([
    { label: "OpenAI API", amount: 1.5, unit: "USD", sinceReading: { at, amount: 1.5 } },
  ]);
  expect(request).toHaveBeenCalledTimes(1);
});

test("passes an isolated timeout with the abort signal and reports an unavailable read", async () => {
  let isTimedOut = false;
  const request = vi.fn(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          isTimedOut = true;
          reject(signal.reason);
        });
      }),
  );
  const rows = await apiSpending(
    { openai: true },
    {
      now,
      request,
      env: { OPENAI_ADMIN_KEY: "fixture" },
      timeoutMs: 5,
    },
  );
  expect(rows).toMatchObject([{ label: "OpenAI API", unavailable: true }]);
  expect(isTimedOut).toBe(true);
  expect(rows[0]).not.toHaveProperty("amount");
});

test("gives Gemini billing sources a stable opaque identity for retention", async () => {
  const config = {
    gemini: {
      file: "/missing/export",
      projectId: "project-secret",
      serviceId: "service-secret",
    },
  };
  const [row] = await apiSpending(config, { now });
  expect(row).toMatchObject({ label: "Gemini API", unavailable: true });
  expect(typeof row.sourceId).toBe("string");
  expect(row.sourceId).not.toContain("project-secret");
  expect(row.sourceId).not.toContain("service-secret");
  const [again] = await apiSpending(config, { now });
  expect(again.sourceId).toBe(row.sourceId);
  const [missing] = await apiSpending({ gemini: { file: "/missing/export" } }, { now });
  expect(missing).not.toHaveProperty("sourceId");
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

import { apiSpending } from "../../../../src/lib/monitor/api-spending.mjs";

const now = new Date("2026-12-15T12:00:00Z");

test("requests UTC month-to-date organization costs, including subsequent pages", async () => {
  const request = vi.fn(async (url) => {
    const isFirst = !new URL(url).searchParams.has("page");
    return Response.json({
      has_more: isFirst,
      next_page: isFirst ? "more" : null,
      data: [{ results: [{ amount: { value: isFirst ? 3.5 : -0.5, currency: "usd" } }] }],
    });
  });
  const usage = await apiSpending(
    { openai: true },
    { now, request, env: { OPENAI_ADMIN_KEY: "fixture" } },
  );
  expect(usage).toEqual([
    {
      label: "OpenAI API",
      amount: 3,
      unit: "USD",
      start: "2026-12-01T00:00:00.000Z",
      end: now.toISOString(),
    },
  ]);
  expect(request).toHaveBeenCalledTimes(2);
  const url = new URL(request.mock.calls[1][0]);
  expect(url.origin + url.pathname).toBe("https://api.openai.com/v1/organization/costs");
  expect(url.searchParams.get("page")).toBe("more");
  expect(url.searchParams.get("start_time")).toBe(String(Date.UTC(2026, 11, 1) / 1000));
  expect(request.mock.calls[0][1].redirect).toBe("error");
});

test("missing access and failed reads never imply a zero balance or partial spend", async () => {
  const request = vi.fn(async () =>
    Response.json({ has_more: true, next_page: "repeat", data: [] }),
  );
  expect(await apiSpending({}, { request })).toEqual([]);
  const config = {
    openai: true,
    gemini: { file: "/missing/export", projectId: "demo", serviceId: "service" },
  };
  const rows = await apiSpending(config, { env: {}, request });
  expect(request).not.toHaveBeenCalled();
  expect(rows.map((row) => row.unavailable)).toEqual([true, true]);
  const failed = await apiSpending(
    { openai: true },
    { env: { OPENAI_ADMIN_KEY: "fixture" }, request },
  );
  expect(failed[0].unavailable).toBe(true);
  expect(failed[0]).not.toHaveProperty("amount");
});

test("nets only matching Gemini billing lines in the current month", async (context) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ork-spend-"));
  context.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "usage.jsonl");
  const row = {
    project: { id: "demo" },
    service: { id: "service" },
    usage_start_time: "2026-12-10T01:00:00Z",
    currency: "CAD",
    cost: 4,
    credits: [{ amount: -1 }],
  };
  await writeFile(
    file,
    [
      row,
      { ...row, service: { id: "different" } },
      { ...row, project: { id: "other" } },
      { ...row, usage_start_time: "2026-11-30T00:00:00Z" },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n"),
  );
  const config = { gemini: { file, projectId: "demo", serviceId: "service" } };
  const usage = await apiSpending(config, { now });
  expect(usage).toMatchObject([
    { label: "Gemini API", unit: "CAD", amount: 3, latestUsage: "2026-12-10T01:00:00.000Z" },
  ]);
  await writeFile(file, JSON.stringify({ ...row, cost: null }));
  expect(await apiSpending(config, { now })).toMatchObject([{ unavailable: true }]);
});

test("OpenAI estimates use their own time range across months and fail independently", async () => {
  const at = "2026-11-29T12:13:14.123Z";
  const from = Math.ceil(Date.parse(at) / 1000);
  let isOverlap = false;
  const request = vi.fn(async (url) => {
    const start = Number(new URL(url).searchParams.get("start_time"));
    return Response.json({
      has_more: false,
      data: [
        {
          start_time: start === from && isOverlap ? start - 1 : start,
          results: [{ amount: { value: start === from ? 5 : 2, currency: "usd" } }],
        },
      ],
    });
  });
  const options = { now, request, env: { OPENAI_ADMIN_KEY: "fixture" }, since: { openai: at } };
  expect(await apiSpending({ openai: true }, options)).toMatchObject([
    { amount: 2, sinceReading: { at, amount: 5, unit: "USD" } },
  ]);
  isOverlap = true;
  expect(await apiSpending({ openai: true }, options)).toMatchObject([
    { amount: 2, sinceReading: { at, unavailable: true } },
  ]);
});

test("Gemini requires prior history across months and isolates net charges since confirmation", async (context) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ork-wallet-"));
  context.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "usage.jsonl");
  const config = { gemini: { file, projectId: "demo", serviceId: "service" } };
  const row = (date) =>
    JSON.stringify({
      project: { id: "demo" },
      service: { id: "service" },
      usage_start_time: date,
      currency: "CAD",
      cost: 4,
      credits: [{ amount: -1 }],
    });
  const at = "2026-11-29T13:00:00Z";
  const options = { now, since: { gemini: at } };
  const latest = row("2026-12-05T00:00:00Z");
  await writeFile(file, latest);
  expect(await apiSpending(config, options)).toMatchObject([
    { amount: 3, sinceReading: { at, unavailable: true } },
  ]);
  await writeFile(
    file,
    [row("2026-11-28T00:00:00Z"), row("2026-11-30T00:00:00Z"), latest].join("\n"),
  );
  expect(await apiSpending(config, options)).toMatchObject([
    { amount: 3, sinceReading: { at, amount: 6, unit: "CAD" } },
  ]);
});

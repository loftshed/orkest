import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

import { expandHome } from "./exec.mjs";

function opaqueSourceId(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

async function openAiCosts(key, start, end, request, timeoutMs) {
  if (!key) throw new Error("Missing admin key");
  const url = new URL("https://api.openai.com/v1/organization/costs");
  url.searchParams.set("start_time", String(start));
  url.searchParams.set("end_time", String(end));
  url.searchParams.set("limit", "31");
  const signal = AbortSignal.timeout(timeoutMs);
  const cursors = new Set();
  let amount = 0;
  for (;;) {
    const response = await request(url.href, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal,
    });
    if (!response.ok) throw new Error("Organization costs unavailable");
    const page = await response.json();
    if (!Array.isArray(page.data) || typeof page.has_more !== "boolean") {
      throw new TypeError("Invalid costs response");
    }
    for (const bucket of page.data) {
      if (bucket.start_time < start) throw new Error("Costs overlap the confirmed balance");
      for (const result of bucket.results) {
        const cost = result.amount;
        if (cost?.currency?.toLowerCase() !== "usd" || !Number.isFinite(cost.value)) {
          throw new Error("Invalid cost");
        }
        amount += cost.value;
      }
    }
    if (!page.has_more) return { amount, unit: "USD" };
    if (!page.next_page || cursors.has(page.next_page)) throw new Error("Invalid costs cursor");
    cursors.add(page.next_page);
    url.searchParams.set("page", page.next_page);
  }
}

// Read an existing newline-delimited BigQuery export. Never start a billable query.
async function geminiCosts({ file, projectId, serviceId }, start, end, since) {
  if (!file || !projectId || !serviceId) throw new Error("Missing billing export settings");
  const source = createReadStream(expandHome(file), { encoding: "utf8" });
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  const month = { micros: 0 };
  const subsequent = { micros: 0 };
  let hasHistory = false;
  function add(total, row, timestamp) {
    if (!/^[A-Z]{3}$/u.test(row.currency) || (total.unit && total.unit !== row.currency)) {
      throw new Error("Invalid or mixed billing currencies");
    }
    total.unit = row.currency;
    total.latest = Math.max(total.latest ?? 0, timestamp);
    for (const value of [row.cost, ...(row.credits ?? []).map((credit) => credit.amount)]) {
      if (!Number.isFinite(value)) throw new Error("Missing billing amount");
      total.micros += Math.round(value * 1e6);
    }
  }
  function result(total) {
    if (!total.unit) return { unavailable: true };
    return {
      amount: total.micros / 1e6,
      unit: total.unit,
      latestUsage: new Date(total.latest * 1000).toISOString(),
    };
  }
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.project?.id !== projectId || row.service?.id !== serviceId) continue;
      const timestamp = Date.parse(row.usage_start_time) / 1000;
      if (!Number.isFinite(timestamp)) throw new Error("Missing usage timestamp");
      if (timestamp >= end) continue;
      if (timestamp >= start) add(month, row, timestamp);
      if (timestamp <= since) hasHistory = true;
      if (timestamp >= since) add(subsequent, row, timestamp);
    }
  } finally {
    source.destroy();
  }
  // A rotating monthly export can silently drop charges from an older reading.
  const covered = since >= start || hasHistory;
  return [result(month), covered ? result(subsequent) : { unavailable: true }];
}

export async function apiSpending(
  config,
  { now = new Date(), env = process.env, request = fetch, since = {}, timeoutMs = 10_000 } = {},
) {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const end = Math.floor(now.getTime() / 1000);
  const readTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000;
  const sources = [];
  if (config?.openai === true) sources.push(["openai", "OpenAI API", ""]);
  if (config?.gemini) {
    const { projectId, serviceId } = config.gemini;
    const sourceId = projectId && serviceId ? opaqueSourceId("gemini", projectId, serviceId) : "";
    sources.push(["gemini", "Gemini API", sourceId]);
  }
  return Promise.all(
    sources.map(async ([id, label, sourceId]) => {
      const period = {
        label,
        ...(sourceId && { sourceId }),
        start: new Date(start * 1000).toISOString(),
        end: now.toISOString(),
      };
      // Round up so a charge from before the reading is never included.
      const from = Math.ceil(Date.parse(since?.[id]) / 1000);
      const isValid = from > 0 && from < end;
      try {
        let costs;
        if (id === "openai") {
          const reads = new Map();
          const read = (timestamp) => {
            if (!reads.has(timestamp)) {
              const pending = (async () => {
                try {
                  return await openAiCosts(
                    env.OPENAI_ADMIN_KEY,
                    timestamp,
                    end,
                    request,
                    readTimeout,
                  );
                } catch {
                  return { unavailable: true };
                }
              })();
              reads.set(timestamp, pending);
            }
            return reads.get(timestamp);
          };
          costs = await Promise.all([read(start), isValid && read(from)]);
        } else {
          costs = await geminiCosts(config.gemini, start, end, isValid ? from : NaN);
        }
        if (isValid) period.sinceReading = { at: since[id], ...costs[1] };
        return { ...period, ...costs[0] };
      } catch {
        return { ...period, unavailable: true };
      }
    }),
  );
}

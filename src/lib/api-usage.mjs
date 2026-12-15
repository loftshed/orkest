// Account usage is separate from individual response tokens, spending estimates and wallets.
function count(value) {
  if (typeof value === "string" && /^\d+$/u.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid usage count");
  return value;
}

function addBucket(totals, row, provider) {
  let input;
  let output;
  let requests;
  if (provider === "openai") {
    input = count(row.input_tokens);
    output = count(row.output_tokens);
    requests = count(row.num_model_requests);
  } else {
    const usage = row.usage;
    output = count(usage.output_tokens);
    input = count(count(usage.total_tokens) - output);
    requests = count(usage.requests);
  }
  totals.inputTokens += input;
  totals.outputTokens += output;
  totals.requests += requests;
}

export async function readApiUsage(provider, get, { project, now }) {
  if (provider === "openrouter") {
    const { data } = await get({});
    if (!Number.isFinite(data?.usage)) throw new Error("Invalid key usage");
    return { scope: "key", unit: "USD", spending: data.usage, period: "all-time" };
  }

  const end = Math.floor(now.getTime() / 1000);
  const start = end - 86_400;
  const from = new Date(start * 1000).toISOString();
  const until = new Date(end * 1000).toISOString();
  const isGoogle = provider === "gemini";
  const query = {
    openai: { start_time: start, end_time: end, bucket_width: "1d" },
    anthropic: { starting_at: from, ending_at: until },
    gemini: {
      filter:
        'metric.type="serviceruntime.googleapis.com/api/request_count" AND resource.type="consumed_api" AND resource.labels.service="generativelanguage.googleapis.com"',
      "interval.startTime": from,
      "interval.endTime": until,
      view: "FULL",
    },
  }[provider];
  const totals = isGoogle
    ? { scope: "project", project, requests: 0 }
    : { scope: "organization", requests: 0, inputTokens: 0, outputTokens: 0 };
  const cursors = new Set();
  for (;;) {
    const page = await get(query);
    if (!page || typeof page !== "object" || Array.isArray(page))
      throw new Error("Invalid usage page");
    if (page.error) throw new Error("Usage unavailable");
    if (isGoogle) {
      if (page.timeSeries !== undefined && !Array.isArray(page.timeSeries)) {
        throw new Error("Invalid monitoring data");
      }
      if (page.executionErrors?.length) throw new Error("Incomplete monitoring results");
      const seriesList = page.timeSeries ?? [];
      for (const series of seriesList) {
        for (const point of series.points) totals.requests += count(point.value.int64Value);
      }
    } else {
      if (!Array.isArray(page.data) || typeof page.has_more !== "boolean")
        throw new Error("Invalid usage page");
      for (const row of page.data) {
        if (provider === "openai") {
          for (const result of row.results) addBucket(totals, result, provider);
        } else addBucket(totals, row, provider);
      }
    }
    if (isGoogle ? !page.nextPageToken : !page.has_more) return { ...totals, from, until };
    const next = isGoogle ? page.nextPageToken : page.next_page;
    if (typeof next !== "string" || !next || cursors.has(next) || cursors.size >= 99) {
      throw new Error("Incomplete usage pagination");
    }
    cursors.add(next);
    query[isGoogle ? "pageToken" : "page"] = next;
  }
}

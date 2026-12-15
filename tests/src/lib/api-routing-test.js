import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { main } from "../../../src/bin/ork.mjs";
import { apiCommand, routeApi } from "../../../src/lib/api-routing.mjs";
import { isHarnessAllowed } from "../../../src/lib/policy.mjs";

function fixture(responses = []) {
  const request = vi.fn(async () => {
    if (responses.length === 0) throw new Error("Unexpected request");
    return Response.json(responses.shift());
  });
  return {
    request,
    stdin: Readable.from(["test ", "prompt"]),
    now: new Date("2026-12-15T10:00:00Z"),
    env: { ORCHESTRATE_CONFIG: path.join(tmpdir(), "ork-api-fixture-absent", "config.json") },
    allowed: vi.fn(() => true),
    kiroUsage: vi.fn(),
  };
}

const response = {
  status: "completed",
  output: [{ type: "message", content: [{ type: "output_text", text: "answer" }] }],
  usage: { input_tokens: 8, output_tokens: 2 },
};

describe("direct API calls", () => {
  it.each([
    ["openai", "gpt-fixture", "OPENAI_API_KEY", "https://api.openai.com/v1/responses", response],
    [
      "anthropic",
      "claude-fixture",
      "ANTHROPIC_API_KEY",
      "https://api.anthropic.com/v1/messages",
      {
        content: [
          { type: "thinking", thinking: "private" },
          { type: "text", text: "answer" },
        ],
        usage: response.usage,
      },
    ],
    [
      "gemini",
      "gemini-fixture",
      "GEMINI_API_KEY",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture:generateContent",
      {
        candidates: [
          { content: { parts: [{ thought: true, text: "private" }, { text: "answer" }] } },
        ],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2 },
      },
    ],
    [
      "openrouter",
      "deepseek/test",
      "OPENROUTER_API_KEY",
      "https://openrouter.ai/api/v1/chat/completions",
      {
        choices: [{ message: { content: "answer" } }],
        usage: { prompt_tokens: 8, completion_tokens: 2 },
      },
    ],
    ["kiro", "test-agent", "CREW_TOKEN", "http://127.0.0.1:5476/v1/responses", response],
  ])(
    "sends a single bounded %s request and extracts response usage",
    async (provider, model, credential, endpoint, reply) => {
      const options = fixture([reply]);
      options.env[credential] = "fixture";
      const args = provider === "kiro" ? ["kiro", "--allow-agent"] : [];
      const result = await routeApi(
        ["call", ...args, "--model", model, "--allow-credits"],
        options,
      );
      expect(result).toMatchObject({
        provider,
        model,
        text: "answer",
        usage: { inputTokens: 8, outputTokens: 2 },
      });
      expect(options.request).toHaveBeenCalledTimes(1);
      const [url, init] = options.request.mock.calls[0];
      expect(url).toBe(endpoint);
      expect(init).toMatchObject({ method: "POST", redirect: "error" });
      const body = JSON.parse(init.body);
      if (provider === "gemini") {
        expect(init.headers["x-goog-api-key"]).toBe("fixture");
        expect(body.contents[0].parts[0].text).toBe("test prompt");
      } else {
        expect(body.model).toBe(model);
        expect(body.input ?? body.messages[0].content).toBe("test prompt");
        if (provider === "anthropic") expect(init.headers["x-api-key"]).toBe("fixture");
        else expect(init.headers.Authorization).toBe("Bearer fixture");
      }
      expect(JSON.stringify(result)).not.toContain("test prompt");
    },
  );

  it("registers the native CLI and keeps discovery and previews offline", async () => {
    const stdout = { write: vi.fn() };
    await main(["api", "routes"], { stdout });
    expect(Object.keys(JSON.parse(stdout.write.mock.calls[0][0]))).toEqual([
      "openai",
      "anthropic",
      "gemini",
      "openrouter",
      "kiro",
    ]);
    const options = fixture();
    const result = await apiCommand(["call", "--model", "claude-test", "--dry-run"], {
      ...options,
      stdout,
    });
    expect(result).toMatchObject({ provider: "anthropic", requiresCredits: true });
    await routeApi(["usage", "kiro", "--dry-run"], options);
    expect(options.request).not.toHaveBeenCalled();
    expect(options.kiroUsage).not.toHaveBeenCalled();
    expect(options.stdin.readableDidRead).toBe(false);
  });

  it.each([
    ["call", "--model", "gpt-test"],
    ["call", "kiro", "--model", "agent", "--allow-credits"],
    ["call", "openrouter", "--model", "anthropic/claude-test", "--allow-credits"],
    ["call", "openrouter", "--model", "openrouter/auto", "--allow-credits"],
    ["call", "gemini", "--model", "gemini-test?key=foo", "--allow-credits"],
    ["call", "openai", "--model", "claude-test", "--allow-credits"],
    ["usage", "gemini", "--project", "../evil"],
    ["usage", "constructor"],
    ["usage", "openai"],
  ])("rejects invalid or unauthorized calls before a prompt or request %s %s", async (...args) => {
    const options = fixture();
    await expect(routeApi(args, options)).rejects.toThrow();
    expect(options.request).not.toHaveBeenCalled();
    expect(options.stdin.readableDidRead).toBe(false);
  });

  it.each(["all", "codex", "account:openai-api", "tag:api"])(
    "respects repository denial %s for calls and usage",
    async (deny) => {
      const options = fixture();
      options.allowed = (cwd, target, opts) =>
        isHarnessAllowed(cwd, target, {
          ...opts,
          config: { accounts: [] },
          policy: { deny: [deny] },
        });
      await expect(
        routeApi(["call", "openai", "--model", "gpt-test", "--allow-credits"], options),
      ).rejects.toThrow("policy");
      await expect(routeApi(["usage", "openai"], options)).rejects.toThrow("policy");
      expect(options.request).not.toHaveBeenCalled();
    },
  );

  it("keeps the credit switch authoritative even with explicit opt-in", async (context) => {
    const dir = await mkdtemp(path.join(tmpdir(), "ork-api-test-"));
    context.onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const options = fixture();
    options.env.ORCHESTRATE_CONFIG = path.join(dir, "config.json");
    await writeFile(options.env.ORCHESTRATE_CONFIG, JSON.stringify({ credits: { allow: false } }));
    await expect(
      routeApi(["call", "--model", "gpt-test", "--allow-credits"], options),
    ).rejects.toThrow("credits.allow");
    expect(options.request).not.toHaveBeenCalled();
    expect(options.stdin.readableDidRead).toBe(false);
  });

  it("uses the CLI dispatcher for a preview without any credential, request or profile change", async () => {
    const stdout = { write: vi.fn() };
    const request = vi.fn(() => {
      throw new Error("unexpected network");
    });
    vi.stubGlobal("fetch", request);
    try {
      await main(["api", "usage", "gemini", "--project", "test-project", "--dry-run"], { stdout });
      expect(JSON.parse(stdout.write.mock.calls[0][0])).toMatchObject({
        provider: "gemini",
        action: "usage",
        requiresCredits: false,
      });
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("redacts transport failures and does not fall back on timeout", async () => {
    const options = fixture();
    options.env.OPENAI_API_KEY = "fixture";
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    try {
      options.request.mockRejectedValueOnce(new Error("private provider diagnostics"));
      await expect(
        routeApi(["call", "--model", "gpt-test", "--allow-credits"], options),
      ).rejects.toThrow(/^openai call: request timed out$/u);
      expect(options.request).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it("never retries a paid request or exposes provider diagnostics", async () => {
    const options = fixture();
    options.env.OPENAI_API_KEY = "fixture";
    options.request.mockResolvedValueOnce(
      new Response("sensitive prompt and key", { status: 429 }),
    );
    await expect(
      routeApi(["call", "--model", "gpt-test", "--allow-credits"], options),
    ).rejects.toThrow(/^openai call: HTTP 429$/u);
    expect(options.request).toHaveBeenCalledTimes(1);
  });
});

describe("read-only usage routes", () => {
  it.each([
    [
      "openai",
      "OPENAI_ADMIN_KEY",
      "https://api.openai.com/v1/organization/usage/completions",
      { results: [{ input_tokens: 8, output_tokens: 2, num_model_requests: 1 }] },
    ],
    [
      "anthropic",
      "ANTHROPIC_ADMIN_KEY",
      "https://api.anthropic.com/v1/organizations/analytics/usage",
      { usage: { total_tokens: 10, output_tokens: 2, requests: 1 } },
    ],
  ])("aggregates paginated %s organization usage", async (provider, key, endpoint, row) => {
    const options = fixture([
      { data: [row], has_more: true, next_page: "page2" },
      { data: [row], has_more: false },
    ]);
    options.env[key] = "fixture";
    expect(await routeApi(["usage", provider], options)).toMatchObject({
      provider,
      requests: 2,
      inputTokens: 16,
      outputTokens: 4,
      scope: "organization",
      from: "2026-12-14T10:00:00.000Z",
    });
    const [url, init] = options.request.mock.calls[1];
    expect(url.startsWith(endpoint + "?")).toBe(true);
    expect(new URL(url).searchParams.get("page")).toBe("page2");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    if (provider === "anthropic")
      expect(init.headers["anthropic-beta"]).toBe("analytics-usage-cost-2026-08-24");
    else expect(init.headers.Authorization).toBe("Bearer fixture");
  });
  it("filters project API requests and handles pagination independently of Gemini inference", async () => {
    const options = fixture([
      { nextPageToken: "next" },
      {
        timeSeries: [{ points: [{ value: { int64Value: "5" } }, { value: { int64Value: "4" } }] }],
      },
    ]);
    options.env.GOOGLE_OAUTH_ACCESS_TOKEN = "fixture";
    expect(await routeApi(["usage", "gemini", "--project", "test-project"], options)).toMatchObject(
      { scope: "project", requests: 9 },
    );
    const [url, init] = options.request.mock.calls[1];
    expect(new URL(url).pathname).toBe("/v3/projects/test-project/timeSeries");
    expect(new URL(url).searchParams.get("filter")).toContain("generativelanguage.googleapis.com");
    expect(new URL(url).searchParams.get("pageToken")).toBe("next");
    expect(init.headers.Authorization).toBe("Bearer fixture");
  });
  it("keeps key spending separate from account credit", async () => {
    const options = fixture([{ data: { usage: 0, limit_remaining: 12 } }]);
    options.env.OPENROUTER_API_KEY = "fixture";
    expect(await routeApi(["usage", "openrouter"], options)).toEqual({
      provider: "openrouter",
      scope: "key",
      unit: "USD",
      spending: 0,
      period: "all-time",
    });
    expect(options.request.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/key");
  });
  it("uses the Kiro account probe without launching a Crew turn", async () => {
    const options = fixture();
    options.kiroUsage.mockResolvedValue({ credits: { balance: 4 } });
    expect(await routeApi(["usage", "kiro"], options)).toMatchObject({
      scope: "cli-account",
      credits: { balance: 4 },
    });
    expect(options.request).not.toHaveBeenCalled();
  });
  it.each([
    { timeSeries: [{ points: [{ value: { int64Value: "unknown" } }] }] },
    { timeSeries: null },
    { executionErrors: [{ message: "partial" }] },
  ])("rejects incomplete project reports without reporting zero usage", async (page) => {
    const options = fixture([page]);
    options.env.GOOGLE_OAUTH_ACCESS_TOKEN = "fixture";
    await expect(
      routeApi(["usage", "gemini", "--project", "test-project"], options),
    ).rejects.toThrow("invalid response");
  });

  it("discards partial data on repeated cursors", async () => {
    const page = { data: [], has_more: true, next_page: "repeat" };
    const options = fixture([page, page]);
    options.env.OPENAI_ADMIN_KEY = "fixture";
    await expect(routeApi(["usage", "openai"], options)).rejects.toThrow("invalid response");
    expect(options.request).toHaveBeenCalledTimes(2);
  });
});

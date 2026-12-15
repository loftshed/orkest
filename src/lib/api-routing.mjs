import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { readApiUsage } from "./api-usage.mjs";
import { loadFamiliesSchema, nativeEngineForModel } from "./families-schema.mjs";
import { fetchKiro } from "./monitor/providers/kiro.mjs";
import { isHarnessAllowed, resolvePolicyConfigPath } from "./policy.mjs";

const routes = {
  openai: {
    engine: "codex",
    call: ["https://api.openai.com/v1/responses", "OPENAI_API_KEY"],
    usage: ["https://api.openai.com/v1/organization/usage/completions", "OPENAI_ADMIN_KEY"],
  },
  anthropic: {
    engine: "claude",
    call: ["https://api.anthropic.com/v1/messages", "ANTHROPIC_API_KEY"],
    usage: ["https://api.anthropic.com/v1/organizations/analytics/usage", "ANTHROPIC_ADMIN_KEY"],
  },
  gemini: {
    engine: "agy",
    call: [
      "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
      "GEMINI_API_KEY",
    ],
    usage: [
      "https://monitoring.googleapis.com/v3/projects/{project}/timeSeries",
      "GOOGLE_OAUTH_ACCESS_TOKEN",
    ],
  },
  openrouter: {
    engine: "opencode",
    call: ["https://openrouter.ai/api/v1/chat/completions", "OPENROUTER_API_KEY"],
    usage: ["https://openrouter.ai/api/v1/key", "OPENROUTER_API_KEY"],
  },
  kiro: {
    engine: "kiro",
    call: ["http://127.0.0.1:5476/v1/responses", "CREW_TOKEN"],
    usage: ["_kiro/account/getUsage", null],
  },
};

const help = `ork api routes
ork api call [provider] --model ID --allow-credits [--allow-agent] [--dry-run]
ork api usage <provider> [--project ID] [--dry-run]
Providers: ${Object.keys(routes).join(", ")}
Calls read plain text from stdin. Kiro Crew requires --allow-agent and may use tools and store turns.
Usage covers the last 24 hours for OpenAI, Anthropic and Gemini (requires --project),
all-time key spending for OpenRouter and the current CLI allowance for Kiro.`;

// Infer only from unambiguous API IDs. Harness aliases and Crew agents need
// their own explicit selection and never trigger catalog discovery or fallback.
function inferProvider(model = "") {
  if (model.includes("/")) return "openrouter";
  if (/^o\d/u.test(model)) return "openai";
  if (model.startsWith("gemma-")) return "gemini";
  const engine = nativeEngineForModel(model);
  return Object.keys(routes).find((name) => routes[name].engine === engine);
}

function validateModel(provider, model) {
  if (!model || !/^[a-z\d~][a-z\d~_.:/-]{0,180}$/iu.test(model))
    throw new Error("Provide an exact --model ID");
  if (provider === "kiro") return;
  if (provider === "openrouter") {
    const families = Object.values(loadFamiliesSchema().families);
    const vendors = families
      .filter((family) => family.engine === "opencode")
      .map((family) => family.vendor);
    const vendor = model.split("/", 1)[0].replace(/^~/u, "");
    if (
      !/^[\w~-]+\/[\w.:-]+$/u.test(model) ||
      nativeEngineForModel(model) ||
      ![...vendors, "minimax", "meta-llama"].includes(vendor)
    ) {
      throw new Error("OpenRouter requires a pinned open-weight vendor/model");
    }
    return;
  }
  const patterns = {
    openai: /^(?:gpt-|chatgpt-|o\d)[\w.-]*$/u,
    anthropic: /^claude-[\w.-]+$/u,
    gemini: /^(?:gemini|gemma)-[\w.-]+$/u,
  };
  if (!patterns[provider].test(model))
    throw new Error("Model does not match the selected provider");
}

function requestBody(provider, model, prompt) {
  const messages = [{ role: "user", content: prompt }];
  switch (provider) {
    case "openai": {
      return { model, input: prompt, store: false, max_output_tokens: 4096 };
    }
    case "anthropic": {
      return { model, messages, max_tokens: 4096 };
    }
    case "gemini": {
      return {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 4096 },
      };
    }
    case "openrouter": {
      return { model, messages, max_tokens: 4096 };
    }
    case "kiro": {
      return { model, input: prompt };
    }
    default: {
      throw new Error("Unsupported provider");
    }
  }
}

function responseText(provider, body) {
  switch (provider) {
    case "anthropic": {
      return body.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("");
    }
    case "gemini": {
      return body.candidates[0].content.parts
        .filter((part) => !part.thought)
        .map((part) => part.text)
        .join("");
    }
    case "openrouter": {
      return body.choices[0].message.content;
    }
    default: {
      return body.output
        .filter((item) => item.type === "message")
        .flatMap((item) => item.content)
        .filter((part) => part.type === "output_text")
        .map((part) => part.text)
        .join("");
    }
  }
}

function callResult(provider, model, body) {
  if (["failed", "cancelled"].includes(body?.status)) throw new Error("Unsuccessful response");
  const text = responseText(provider, body);
  if (typeof text !== "string" || !text.trim() || body.error)
    throw new Error("Missing response text");
  const raw = body.usageMetadata ?? body.usage;
  const usage = raw
    ? {
        inputTokens: raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount,
        outputTokens: raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount,
        totalTokens: raw.total_tokens ?? raw.totalTokenCount,
        reasoningTokens: raw.thoughtsTokenCount ?? raw.output_tokens_details?.reasoning_tokens,
        cacheReadTokens: raw.cache_read_input_tokens ?? raw.cachedContentTokenCount,
        cacheWriteTokens: raw.cache_creation_input_tokens,
      }
    : null;
  if (
    usage &&
    Object.values(usage).some(
      (value) => value != null && (!Number.isSafeInteger(value) || value < 0),
    )
  ) {
    throw new Error("Invalid token counts");
  }
  return {
    provider,
    model,
    observedModel: body.model ?? body.modelVersion ?? null,
    text,
    usage,
    finish:
      body.stop_reason ??
      body.status ??
      body.choices?.[0]?.finish_reason ??
      body.candidates?.[0]?.finishReason ??
      null,
  };
}

async function readPrompt(stdin) {
  if (stdin.isTTY) throw new Error("Pipe a text prompt to stdin");
  stdin.setEncoding?.("utf8");
  let text = "";
  for await (const chunk of stdin) {
    text += chunk;
    if (text.length > 1_000_000) throw new Error("Prompt too large");
  }
  if (!text.trim()) throw new Error("Empty prompt");
  return text;
}

async function checkCreditPolicy(env) {
  let config;
  try {
    config = JSON.parse(await readFile(resolvePolicyConfigPath({ env }), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw new Error("Cannot verify Orkest credit policy", { cause: error });
  }
  if (config?.credits?.allow === false) throw new Error("Paid routes disabled by credits.allow");
}

export async function routeApi(
  args,
  {
    stdin = process.stdin,
    env = process.env,
    request = fetch,
    now = new Date(),
    allowed = isHarnessAllowed,
    kiroUsage = fetchKiro,
  } = {},
) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      "dry-run": { type: "boolean" },
      "allow-credits": { type: "boolean" },
      "allow-agent": { type: "boolean" },
      model: { type: "string" },
      project: { type: "string" },
    },
  });
  const [action, selected] = positionals;
  const provider = selected ?? (action === "call" ? inferProvider(values.model) : null);
  if (values.help || !action) return help;
  if (action === "routes" && positionals.length === 1) return structuredClone(routes);
  if (
    positionals.length > 2 ||
    !["call", "usage"].includes(action) ||
    !Object.hasOwn(routes, provider)
  )
    throw new Error(help);
  const { model, project } = values;
  const isCall = action === "call";
  const isMonitoring = !isCall && provider === "gemini";
  const isAgent = isCall && provider === "kiro";
  if (isCall) validateModel(provider, model);
  if (
    (!isCall && (model || values["allow-credits"])) ||
    (!isAgent && values["allow-agent"]) ||
    (!isMonitoring && project)
  )
    throw new Error(help);
  if (isMonitoring && !/^[a-z\d][a-z\d-]{0,62}$/u.test(project ?? ""))
    throw new Error("Gemini usage requires a Google Cloud --project");
  const route = routes[provider];
  const [template, credential] = route[action];
  const endpoint = template.replace("{model}", () => model).replace("{project}", () => project);
  const target = {
    engine: route.engine,
    provider: route.engine,
    id: `${provider}-api`,
    tags: ["api"],
  };
  if (!allowed(process.cwd(), target, { strict: true, env }))
    throw new Error("Repository policy denies this route");
  if (values["dry-run"])
    return {
      provider,
      action,
      model,
      endpoint,
      credential,
      requiresCredits: isCall,
      requiresAgent: isAgent,
    };
  if (isCall && !values["allow-credits"]) throw new Error("Paid API calls require --allow-credits");
  if (isAgent && !values["allow-agent"]) throw new Error("Kiro Crew requires --allow-agent");
  if (isCall) await checkCreditPolicy(env);
  if (!credential) {
    try {
      const { plan, credits, notes } = await kiroUsage({ timeoutMs: 15_000 });
      return { provider, scope: "cli-account", plan, credits, notes };
    } catch {
      throw new Error("Kiro CLI usage unavailable");
    }
  }
  const key = env[credential]?.trim();
  if (!key) throw new Error(`Missing ${credential}`);
  const headers = {};
  if (provider === "anthropic") {
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    if (!isCall) headers["anthropic-beta"] = "analytics-usage-cost-2026-08-24";
  } else if (isCall && provider === "gemini") headers["x-goog-api-key"] = key;
  else headers.Authorization = `Bearer ${key}`;
  const input = isCall ? requestBody(provider, model, await readPrompt(stdin)) : null;
  const signal = AbortSignal.timeout(isCall ? 120_000 : 30_000);
  let status;
  async function send(query) {
    const url = new URL(endpoint);
    if (query) url.search = new URLSearchParams(query);
    const response = await request(url.href, {
      method: isCall ? "POST" : "GET",
      redirect: "error",
      signal,
      headers,
      ...(isCall && { body: JSON.stringify(input) }),
    });
    if (!response.ok) {
      status = response.status;
      throw new Error("Provider error");
    }
    return response.json();
  }
  try {
    if (isCall) {
      headers["content-type"] = "application/json";
      return callResult(provider, model, await send());
    }
    return { provider, ...(await readApiUsage(provider, send, { project, now })) };
  } catch {
    // Transport and vendor diagnostics can contain keys, prompts or account identifiers.
    let reason = status ? `HTTP ${status}` : "request failed or invalid response";
    if (signal.aborted) reason = "request timed out";
    throw new Error(`${provider} ${action}: ${reason}`);
  }
}

export async function apiCommand(args, { stdout = process.stdout, ...options } = {}) {
  const result = await routeApi(args, options);
  stdout.write(`${typeof result === "string" ? result : JSON.stringify(result)}\n`);
  return result;
}

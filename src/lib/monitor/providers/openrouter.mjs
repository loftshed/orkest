import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { probeTimeoutError } from "../adaptive-probes.mjs";
import { expandHome } from "../exec.mjs";

export function openRouterAuthPath(env = process.env, home = homedir()) {
  return path.resolve(
    expandHome(env.XDG_DATA_HOME || path.join(home, ".local", "share")),
    "opencode",
    "auth.json",
  );
}

export function openRouterKey(account, env, authPath) {
  if (account.keyEnv) return env[account.keyEnv]?.trim() || null;
  try {
    const entry = JSON.parse(readFileSync(authPath, "utf8"))?.openrouter;
    if (entry?.type === "api" && typeof entry.key === "string" && entry.key.trim())
      return entry.key.trim();
  } catch {
    // OpenCode may have no stored OpenRouter credential.
  }
  return env.OPENROUTER_API_KEY?.trim() || null;
}

export function parseOpenRouterCredits(body) {
  const purchased = body?.data?.total_credits;
  const spent = body?.data?.total_usage;
  if (!Number.isFinite(purchased) || purchased < 0 || !Number.isFinite(spent) || spent < 0) {
    throw new Error("OpenRouter did not report an account credit balance");
  }
  const balance = purchased - spent;
  return {
    apiUsage: { amount: spent, unit: "USD" },
    credits: { balance, hasCredits: balance > 0, unlimited: false, unit: "USD" },
  };
}

export async function fetchOpenRouter({ timeoutMs }, { openRouterApiKey }) {
  if (!openRouterApiKey)
    throw new Error("OpenRouter key unavailable in OpenCode or the configured environment");
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch("https://openrouter.ai/api/v1/credits", {
      headers: { Authorization: `Bearer ${openRouterApiKey}` },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      const isDenied = response.status === 401 || response.status === 403;
      throw new Error(
        isDenied
          ? "OpenRouter denied wallet access. Configure keyEnv with a key allowed to read credits."
          : `OpenRouter wallet request failed (HTTP ${response.status})`,
      );
    }
    return parseOpenRouterCredits(await response.json());
  } catch (error) {
    if (signal.aborted) throw probeTimeoutError("OpenRouter wallet request timed out");
    if (error instanceof TypeError)
      throw new TypeError("Could not reach the OpenRouter wallet", { cause: error });
    if (error instanceof SyntaxError)
      throw new Error("OpenRouter returned an invalid wallet response", { cause: error });
    throw error;
  }
}

/**
 * @module model-catalog-sync
 *
 * Zero-LLM-token model catalog & public tariff freshness helpers.
 *
 * - `isModelCatalogStaleOrUpgraded` checks `<cacheDir>/models-v1.json` in <0.5ms using
 *   only `stat()` calls against installed CLI binaries (`codex`, `agy`, `claude`, `opencode`)
 *   so CLI upgrades and 24h TTL expiries are detected without spawning `--version` subprocesses.
 * - `triggerBackgroundModelCatalogSync` spawns a detached, cooldown-throttled background
 *   refresh (`run_agent.py models --refresh --format json`) when stale or upgraded.
 * - `extractPublicTariffRegistry` converts public OpenRouter `/api/v1/models` metadata into
 *   an `agent-executor.tariffs.v1`-compatible cache (`public-tariffs-v1.json`) for newly
 *   released models between static `references/model-registry.json` commits.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { cacheHome } from "./runtime-paths.mjs";

export const DEFAULT_MODEL_CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_AUTO_SYNC_COOLDOWN_MS = 15 * 60 * 1000;
export const DEFAULT_PUBLIC_TARIFF_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const MONITORED_ENGINES = Object.freeze(["codex", "agy", "claude", "opencode"]);
const RUN_AGENT_PATH = path.resolve(import.meta.dirname, "../py/run_agent.py");

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, payload) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempPath, filePath);
}

export function resolveExecutableOnPath(binaryName, env = process.env) {
  const pathDirs = String(env?.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, binaryName);
    if (!existsSync(candidate)) continue;
    try {
      const resolved = realpathSync(candidate);
      const st = statSync(resolved, { bigint: true });
      if (st.isFile()) {
        return {
          mtimeNs: Number(st.mtimeNs),
          path: resolved,
          size: Number(st.size),
        };
      }
    } catch {
      // Ignore unreadable PATH entries and continue scanning.
    }
  }
  return null;
}

export function catalogRefreshReason(
  slot,
  binary,
  nowMs,
  maxAgeMs = DEFAULT_MODEL_CATALOG_MAX_AGE_MS,
) {
  const inner = slot?.catalog ?? slot;
  if (
    inner?.status !== "live" ||
    !Array.isArray(inner.models) ||
    inner.models.length === 0 ||
    inner.models.some((item) => !item || !Object.hasOwn(item, "supported_efforts"))
  )
    return "missing";
  const epoch = slot.cached_at_epoch;
  if (!Number.isFinite(epoch) || epoch * 1000 > nowMs || nowMs - epoch * 1000 >= maxAgeMs)
    return "expired";
  if (
    binary &&
    ((slot.executable_path && slot.executable_path !== binary.path) ||
      (Number.isFinite(slot.executable_mtime_ns) &&
        Math.abs(slot.executable_mtime_ns - binary.mtimeNs) > 1000) ||
      (Number.isFinite(slot.executable_size) && slot.executable_size !== binary.size))
  )
    return "upgraded";
  return null;
}

export function isModelCatalogStaleOrUpgraded({
  cacheDir,
  engines = MONITORED_ENGINES,
  env = process.env,
  maxAgeMs = DEFAULT_MODEL_CATALOG_MAX_AGE_MS,
  nowMs = Date.now(),
} = {}) {
  const targetCacheDir = cacheDir || cacheHome(env);
  const catalogPath = path.join(targetCacheDir, "models-v1.json");
  const cacheObj = readJsonSafe(catalogPath);
  if (!cacheObj || typeof cacheObj !== "object" || !cacheObj.platforms) {
    return { reason: "missing_catalog", stale: true };
  }
  const platforms = cacheObj.platforms;
  let hasAnyInstalled = false;

  for (const engine of engines) {
    const binaryStat = resolveExecutableOnPath(engine, env);
    if (!binaryStat) continue;
    hasAnyInstalled = true;
    const slot = Array.isArray(platforms)
      ? platforms.find((item) => item?.engine === engine)
      : platforms[engine];
    const reason = catalogRefreshReason(slot, binaryStat, nowMs, maxAgeMs);
    if (reason) return { engine, reason: `${reason}_${engine}`, stale: true };
  }

  if (!hasAnyInstalled) {
    return { reason: "no_installed_engines", stale: false };
  }
  return { reason: "fresh", stale: false };
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function triggerBackgroundModelCatalogSync({
  allowInTests = false,
  cacheDir,
  cooldownMs = DEFAULT_AUTO_SYNC_COOLDOWN_MS,
  env = process.env,
  force = false,
  maxAgeMs = DEFAULT_MODEL_CATALOG_MAX_AGE_MS,
  nowMs = Date.now(),
  spawnImpl = spawn,
} = {}) {
  if (env?.ORKEST_DISABLE_AUTO_MODEL_SYNC === "1") {
    return { reason: "disabled", triggered: false };
  }
  const isTestEnv = Boolean(
    env?.VITEST || env?.NODE_TEST_CONTEXT || process.env.VITEST || process.env.NODE_TEST_CONTEXT,
  );
  if (isTestEnv && !allowInTests) {
    return { reason: "test_environment", triggered: false };
  }

  const targetCacheDir = cacheDir || cacheHome(env);
  const freshness = force
    ? { reason: "forced", stale: true }
    : isModelCatalogStaleOrUpgraded({ cacheDir: targetCacheDir, env, maxAgeMs, nowMs });
  if (!freshness.stale) {
    return { reason: freshness.reason, triggered: false };
  }

  const statePath = path.join(targetCacheDir, "models-auto-sync-v1.json");
  const priorState = readJsonSafe(statePath);
  if (!force && priorState && typeof priorState === "object") {
    const lastStarted = Number(priorState.started_at_ms);
    if (Number.isFinite(lastStarted) && nowMs - lastStarted < cooldownMs) {
      return { reason: "cooldown", staleReason: freshness.reason, triggered: false };
    }
    if (
      isProcessAlive(Number(priorState.pid)) &&
      Number.isFinite(lastStarted) &&
      nowMs - lastStarted < 5 * 60 * 1000
    ) {
      return { reason: "in_progress", staleReason: freshness.reason, triggered: false };
    }
  }

  try {
    const childEnv = {
      ...env,
      AGENT_EXECUTOR_HOME: targetCacheDir,
      ORCHESTRATE_HOME: targetCacheDir,
    };
    const child = spawnImpl(
      "python3",
      [RUN_AGENT_PATH, "models", "--refresh", "--format", "json"],
      {
        detached: true,
        env: childEnv,
        stdio: "ignore",
      },
    );
    child?.unref?.();
    writeJsonAtomic(statePath, {
      pid: child?.pid ?? null,
      reason: freshness.reason,
      started_at: new Date(nowMs).toISOString(),
      started_at_ms: nowMs,
    });
    return { pid: child?.pid ?? null, reason: freshness.reason, triggered: true };
  } catch {
    return { reason: "spawn_failed", triggered: false };
  }
}

function parsePerMillionRate(rawVal) {
  if ([null, undefined, ""].includes(rawVal)) return null;
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num < 0) return null;
  return Number((num * 1_000_000).toPrecision(6));
}

export function extractPublicTariffRegistry(
  payload,
  {
    maxAgeSeconds = DEFAULT_PUBLIC_TARIFF_MAX_AGE_SECONDS,
    sourceUrl = "https://openrouter.ai/api/v1/models",
    verifiedAt = new Date().toISOString(),
  } = {},
) {
  let rawList = [];
  if (Array.isArray(payload)) rawList = payload;
  else if (Array.isArray(payload?.data)) rawList = payload.data;
  else if (Array.isArray(payload?.models)) rawList = payload.models;

  const models = {};
  for (const item of rawList) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const rawId = item.id.trim();
    if (!rawId || rawId.endsWith(":batch")) continue;
    const pricing = item.pricing;
    if (!pricing || typeof pricing !== "object") continue;
    const freshInput = parsePerMillionRate(pricing.prompt);
    const output = parsePerMillionRate(pricing.completion);
    if (freshInput === null || output === null) continue;
    const cacheRead = parsePerMillionRate(pricing.input_cache_read);
    const cacheWrite = parsePerMillionRate(pricing.input_cache_write);

    const record = {
      provider: "openrouter",
      rates_per_million: {
        cache_read: cacheRead,
        cache_write: cacheWrite,
        fresh_input: freshInput,
        output,
      },
      sources: [sourceUrl],
    };
    const openrouterKey = rawId.startsWith("openrouter/") ? rawId : `openrouter/${rawId}`;
    models[openrouterKey] = record;

    // Mirror first-party model slugs so `gpt-6.4-sol`, `gemini-5-neon`, or `claude-opus-6-0`
    // have immediate reference tariff coverage before a static model-registry.json commit.
    if (rawId.startsWith("openai/gpt-")) {
      const slug = rawId.slice("openai/".length);
      models[slug] = { ...record, provider: "openai" };
    } else if (rawId.startsWith("google/gemini-")) {
      const slug = rawId.slice("google/".length);
      models[slug] = { ...record, provider: "google" };
    } else if (rawId.startsWith("anthropic/claude-")) {
      const slug = rawId.slice("anthropic/".length);
      models[slug] = { ...record, provider: "anthropic" };
      const hyphenated = slug.replaceAll(".", "-");
      models[hyphenated] = { ...record, provider: "anthropic" };
    }
  }

  return {
    currency: "USD",
    max_age_seconds: maxAgeSeconds,
    models,
    schema: "agent-executor.tariffs.v1",
    service: "public_catalog_reference",
    verified_at: verifiedAt,
  };
}

export function writePublicTariffCache(payload, { cacheDir, env = process.env, ...opts } = {}) {
  const targetCacheDir = cacheDir || cacheHome(env);
  const filePath = path.join(targetCacheDir, "public-tariffs-v1.json");
  const registry = extractPublicTariffRegistry(payload, opts);
  writeJsonAtomic(filePath, registry);
  return { count: Object.keys(registry.models).length, path: filePath, registry };
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { updateModelRadar } from "../../../scripts/update-model-radar.mjs";
import { resolveTeamModel } from "../../../src/lib/families-schema.mjs";
import { WORKFORCE_ROLES, workforceRoleInfo } from "../../../src/lib/horde-room.mjs";
import {
  extractPublicTariffRegistry,
  isModelCatalogStaleOrUpgraded,
  triggerBackgroundModelCatalogSync,
} from "../../../src/lib/model-catalog-sync.mjs";
import { diffCatalogAgainstSeen, loadBenchmarkPriors, radarCli } from "../../../src/lib/radar.mjs";
import { retainFixtures } from "../../helpers/retain-fixtures.js";

const temporary = [];
afterEach(() => retainFixtures(temporary.splice(0)));

describe("ork radar and benchmark priors", () => {
  it("loads structured benchmark priors for all supported model families", async () => {
    const priors = loadBenchmarkPriors();
    expect(priors.schema).toBe("orkest.benchmarks.prior.v1");
    const expectedModels = [
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "gemini-4-carbon-high",
      "gemini-4-argon-high",
      "gemini-4-hydrogen-high",
      "gemini-3.8-flash-high",
      "openrouter/moonshotai/kimi-k3.1-pro",
      "openrouter/z-ai/glm-5.3",
      "openrouter/z-ai/glm-5.3-flash",
      "openrouter/deepseek/deepseek-v4.1-flash-1017",
    ];
    for (const modelId of expectedModels) {
      const prior = priors.models[modelId];
      expect(prior).toBeDefined();
      expect(typeof prior.terminal_bench_4_1).toBe("number");
      for (const metricKey of [
        "deepswe_v1_1",
        "osworld_2_1",
        "frontier_swe_2",
        "composite_prior",
      ]) {
        expect(prior[metricKey] === null || typeof prior[metricKey] === "number").toBe(true);
      }
      expect(typeof prior.evidence_kind).toBe("string");
      expect(typeof prior.source).toBe("string");
      expect(Array.isArray(prior.strengths)).toBe(true);
      expect(typeof prior.updated_at).toBe("string");
    }
    expect(priors.models["claude-opus-5-5"].family).toBe("claude:best");
    expect(priors.models["openrouter/moonshotai/kimi-k3.1-pro"].family).toBe("kimi:pro");

    const livePriorsOut = await radarCli(["priors"], {
      priors,
      telemetry: { groups: [] },
      width: 140,
    });
    expect(livePriorsOut.exitCode).toBe(0);
    expect(livePriorsOut.stdout).toContain("—");
    expect(livePriorsOut.stdout).not.toMatch(/(?:^|[\s|(])0\.0%/);
  });

  it("identifies new models and treats unexplained absences as unknown and merges silent-nerf telemetry health", () => {
    const priors = loadBenchmarkPriors();
    const liveCatalog = ["claude-opus-5-5", "gpt-6-sol", "claude-opus-6-0-preview"];
    const seenCatalog = ["claude-opus-5-5", "gpt-6-sol", "gpt-5.5-legacy"];
    const telemetry = {
      groups: [
        {
          accepted_rate: 0.85,
          degradation_drop: 0.45,
          degraded: true,
          engine: "codex",
          model: "gpt-6-sol",
          rolling_14d_runs: 6,
          rolling_14d_success_rate: 0.4,
          task_archetype: "debug-invariants",
        },
      ],
    };

    const diff = diffCatalogAgainstSeen(liveCatalog, seenCatalog, priors, { telemetry });
    expect(diff.newModels).toEqual(["claude-opus-6-0-preview"]);
    expect(diff.deprecatedModels).toEqual([]);
    expect(diff.observations).toMatchObject([{ id: "gpt-5.5-legacy", status: "unknown" }]);
    const sol = diff.models.find((item) => item.id === "gpt-6-sol");
    expect(sol.health).toBe("degraded");
    expect(sol.degradation_drop).toBe(0.45);
    expect(diff.alerts).toHaveLength(1);
    expect(diff.alerts[0]).toMatchObject({
      archetype: "debug-invariants",
      model: "gpt-6-sol",
      status: "DEGRADED",
    });
  });

  it("keeps model IDs, prior matches and telemetry scoped to their actual harness and profile", () => {
    const old = { engine: "codex", id: "shared", profile_scope: "a" };
    const changed = [
      { ...old, engine: "agy" },
      { ...old, profile_scope: "b" },
    ];
    const r = diffCatalogAgainstSeen(
      changed,
      [old],
      { models: { shared: { engine: "claude" } } },
      { groups: [{ ...old, model: "shared", degraded: true }] },
    );
    expect(r.models).toMatchObject(
      changed.map((row) => ({ ...row, status: "new", prior: null, health: "unknown" })),
    );
    expect(r.deprecatedModels).toEqual([]);
    expect(r.observations).toMatchObject([{ ...old, status: "unknown" }]);
    expect(diffCatalogAgainstSeen([], [old]).deprecatedModels).toEqual([]);
  });

  it("keeps scoped retirements separate from pre-upgrade history and persists them on ack", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "radar-scope-"));
    temporary.push(cacheDir);
    const filename = path.join(cacheDir, "models-seen.json");
    fs.writeFileSync(filename, JSON.stringify([{ id: "legacy", engine: "codex" }]));
    const liveCatalog = {
      platforms: [
        {
          engine: "codex",
          profile_scope: "a",
          status: "live",
          discovered_at: "2025-01-01T00:00:00Z",
          models: [{ id: "legacy", status: "retired", retirement_source: "vendor" }],
        },
      ],
    };
    const { data } = await radarCli(["ack"], { cacheDir, liveCatalog, telemetry: { groups: [] } });
    expect(data.diff.deprecatedModels).toEqual(["legacy"]);
    expect(data.diff.observations).toMatchObject([
      { status: "unknown" },
      { status: "retired", profile_scope: "a" },
    ]);
    expect(JSON.parse(fs.readFileSync(filename, "utf8")).models[1].retirement_source).toBe(
      "vendor",
    );
  });

  it("does not mix profile health or legacy groups", () => {
    const shared = { engine: "codex", id: "example" };
    const groups = [
      { engine: "codex", model: "example", degraded: true, profile_scope: "a" },
      { engine: "codex", model: "example", quality_runs: 4, degraded: false, profile_scope: "b" },
    ];
    const diff = diffCatalogAgainstSeen(
      ["a", "b", "c"].map((scope) => ({ ...shared, profile_scope: scope })),
      [],
      {},
      { groups },
    );
    expect(diff.models.map((m) => m.health)).toEqual(["degraded", "healthy", "unknown"]);
    expect(diff.alerts[0].profile_scope).toBe("a");
  });

  it("counts only distinct complete misses, retains failed scopes, and clears tombstones on reappearance", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "radar-observe-"));
    temporary.push(cacheDir);
    const filename = path.join(cacheDir, "models-seen.json");
    const baseline = () => JSON.parse(fs.readFileSync(filename, "utf8"));
    const slot = (models, day = 1, extra = {}) => ({
      models,
      status: "live",
      engine: "codex",
      profile_scope: "a",
      discovered_at: `2025-04-0${day}T00:00:00Z`,
      ...extra,
    });
    const run = async (cmd, ...platforms) =>
      (await radarCli([cmd], { cacheDir, liveCatalog: { platforms }, telemetry: { groups: [] } }))
        .data;
    const other = slot(["elsewhere"], 1, { engine: "agy", profile_scope: "b" });
    await run("ack", slot(["first"]), other);
    const old = baseline();
    for (const invalid of [
      slot([], 2),
      slot(["truncated"], 2, { next_cursor: "next" }),
      slot(["partial"], 2, { partial: true }),
      slot(["hidden"], 2, { status: "failed" }),
      slot(["revision"], 2, { cache: { status: "hit" } }),
    ]) {
      const failed = await run("ack", invalid);
      expect(failed.acknowledged).toBe(false);
      expect(baseline()).toEqual(old);
    }
    const hidden = await run("diff", slot([{ id: "first", hidden: true }, "other"], 2));
    expect(hidden.diff.observations[0].status).toBe("restricted");
    expect(baseline()).toEqual(old);
    const changed = await run("ack", slot(["renamed"], 3), {
      ...other,
      status: "not_installed",
      models: [],
    });
    expect(changed.acknowledged).toBe(true);
    expect(baseline().models[1]).toEqual(old.models[1]);
    expect((await run("diff", slot(["renamed"], 3))).diff.missingModels).toEqual([]);
    const missing = await run("diff", slot(["renamed"], 4));
    expect(missing.diff.missingModels).toEqual(["first"]);
    expect(missing.diff.deprecatedModels).toEqual([]);
    const retired = await run(
      "diff",
      slot(["renamed", { id: "first", status: "retired", retirement_source: "provider" }], 5),
    );
    expect(retired.diff.deprecatedModels).toEqual(["first"]);
    expect(retired.diff.observations[0].retirement_source).toBe("provider");
    const back = await run("diff", slot(["first", "renamed"], 6));
    expect(back.diff.deprecatedModels).toEqual([]);
    expect(back.diff.missingModels).toEqual([]);
    expect(baseline().models[0]).toMatchObject({ id: "first", misses: 0 });
    expect(baseline().models[0].retired_at).toBeUndefined();
  });

  it("rejects offline acknowledgement without overwriting the old unscoped baseline", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "radar-offline-"));
    temporary.push(cacheDir);
    const seenFile = path.join(cacheDir, "models-seen.json");
    const prior = JSON.stringify({ schema: "orkest.models-seen.v1", models: [{ id: "legacy" }] });
    fs.writeFileSync(seenFile, prior);
    fs.writeFileSync(
      path.join(cacheDir, "models-v1.json"),
      JSON.stringify({ platforms: { codex: { catalog: { status: "live", models: ["cached"] } } } }),
    );
    const res = await radarCli(["ack", "--line"], {
      cacheDir,
      telemetry: { groups: [] },
      refreshCatalog: async () => {
        throw new Error("offline");
      },
    });
    expect(res.data.acknowledged).toBe(false);
    expect(res.data.diff.scopes[0].status).toBe("offline");
    expect(res.stdout).toContain("ack skipped");
    expect(fs.readFileSync(seenFile, "utf8")).toBe(prior);
    const profile = (name) => ({
      cacheDir,
      telemetry: { groups: [] },
      liveCatalog: {
        platforms: [
          {
            status: "live",
            engine: "codex",
            profile_scope: name,
            models: ["legacy", "gpt-6-astra"],
          },
        ],
      },
    });
    await radarCli(["ack"], profile("a"));
    const second = await radarCli(["diff"], profile("b"));
    expect(second.data.diff.newModels).toEqual(["legacy", "gpt-6-astra"]);
    expect(second.data.diff.missingModels).toEqual([]);
    await radarCli(["ack"], profile("b"));
    const items = JSON.parse(fs.readFileSync(seenFile, "utf8")).models;
    expect(items.map(({ profile_scope }) => profile_scope)).toEqual(["a", "a", "b", "b"]);
  });

  it("supports radarCli status, diff, and priors in text and JSON modes", async () => {
    const telemetry = {
      groups: [
        {
          accepted_rate: 0.9,
          degradation_drop: 0.3,
          degraded: true,
          engine: "claude",
          model: "claude-opus-5-5",
          rolling_14d_runs: 5,
          rolling_14d_success_rate: 0.6,
          task_archetype: "structural-refactor",
        },
      ],
    };
    const statusRes = await radarCli(["status", "--json"], {
      liveCatalog: ["claude-opus-5-5", "gpt-6-sol", "gemini-4.5-ultra"],
      seenCatalog: ["claude-opus-5-5", "gpt-6-sol"],
      telemetry,
    });
    expect(statusRes.exitCode).toBe(0);
    const parsed = JSON.parse(statusRes.stdout);
    expect(parsed.diff.newModels).toEqual(["gemini-4.5-ultra"]);
    expect(parsed.diff.alerts[0].model).toBe("claude-opus-5-5");

    const textRes = await radarCli(["diff"], {
      liveCatalog: ["claude-opus-5-5"],
      seenCatalog: ["claude-opus-5-5", "gpt-5.5-retired"],
      telemetry,
    });
    expect(textRes.stdout).toContain("unknown: gpt-5.5-retired");
    expect(textRes.stdout).toContain("[DEGRADED] claude-opus-5-5 on structural-refactor");

    const priorsRes = await radarCli(["priors"], { telemetry: { groups: [] } });
    expect(priorsRes.stdout).toContain("Archetype Priors:");
    expect(priorsRes.stdout).toContain("web-research:");
  });

  it("defines researcher as a first-class web-research workforce role distinct from scout", () => {
    expect(WORKFORCE_ROLES.scout.aliases).not.toContain("researcher");
    expect(workforceRoleInfo("researcher")).toMatchObject({
      aliases: ["web-researcher", "analyst"],
      archetype: "web-research",
      id: "researcher",
    });
    expect(workforceRoleInfo("web-researcher")?.id).toBe("researcher");
  });

  it("runs update-model-radar.mjs offline against a static fixture without LLM tokens", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "radar-sync-"));
    temporary.push(tmpDir);
    const fixturePath = path.join(tmpDir, "openrouter-models.json");
    fs.writeFileSync(
      fixturePath,
      JSON.stringify({
        data: [
          { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { id: "anthropic/claude-opus-6-0", name: "Claude Opus 6.0" },
          { id: "openai/gpt-6.5-nova", name: "GPT 6.5 Nova" },
          { id: "other-vendor/ignored-model", name: "Ignored" },
        ],
      }),
      "utf8",
    );

    const syncResult = await updateModelRadar(["--dry-run", "--fixture", fixturePath, "--json"], {
      silent: true,
    });
    expect(syncResult.dry_run).toBe(true);
    expect(syncResult.new_models).toEqual(["anthropic/claude-opus-6-0", "openai/gpt-6.5-nova"]);
  });

  it("reads live cache, refreshes missing or stale catalogs, supports ack, matches prior families, and reports drift", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "radar-live-cache-"));
    temporary.push(tmpDir);
    const cacheDir = path.join(tmpDir, "cache");
    const runsDir = path.join(tmpDir, "runs");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    let refreshCalls = 0;
    const freshCatalog = {
      schema: "agent-executor.models.v1",
      platforms: [
        {
          engine: "codex",
          status: "live",
          models: [
            {
              id: "gpt-6.4-sol",
              vendor: "openai",
              supported_efforts: ["low", "medium", "high"],
            },
            {
              id: "gpt-7-unmapped",
              vendor: "openai",
              supported_efforts: ["high"],
            },
          ],
        },
        {
          engine: "agy",
          status: "live",
          models: [
            { id: "gemini-3.8-flash-medium", vendor: "google", supported_efforts: ["medium"] },
          ],
        },
      ],
    };

    // Missing models-v1.json triggers refreshCatalog automatically.
    const statusRes = await radarCli(["status", "--json"], {
      cacheDir,
      installedEngines: ["codex", "agy"],
      refreshCatalog: async () => {
        refreshCalls += 1;
        fs.writeFileSync(
          path.join(cacheDir, "models-v1.json"),
          JSON.stringify(freshCatalog),
          "utf8",
        );
        return freshCatalog;
      },
      runsDir,
      telemetry: { groups: [] },
    });
    expect(refreshCalls).toBe(1);
    const statusData = JSON.parse(statusRes.stdout);
    expect(statusData.diff.newModels).toEqual([
      "gpt-6.4-sol",
      "gpt-7-unmapped",
      "gemini-3.8-flash-medium",
    ]);
    const solEntry = statusData.diff.models.find((item) => item.id === "gpt-6.4-sol");
    expect(solEntry.prior).toMatchObject({ family: "gpt:sol" });
    expect(statusData.audit.has_drift).toBe(true);
    expect(statusData.audit.unmapped_models.map((item) => item.id)).toContain("gpt-7-unmapped");
    expect(statusData.audit.unresolved_tiers.map((item) => item.selector)).toContain("gpt:astra");

    // Existing fresh cache skips refresh unless --refresh is passed.
    const cachedLine = await radarCli(["status", "--line"], {
      cacheDir,
      installedEngines: ["codex", "agy"],
      refreshCatalog: async () => {
        refreshCalls += 1;
        return freshCatalog;
      },
      runsDir,
      telemetry: { groups: [] },
    });
    expect(refreshCalls).toBe(1);
    expect(cachedLine.stdout).toContain("radar: tracked=3 new=3");
    expect(cachedLine.stdout).toContain("unmapped=1");

    // Passing --refresh forces re-discovery even when normalized cache exists.
    await radarCli(["diff", "--refresh"], {
      cacheDir,
      installedEngines: ["codex", "agy"],
      refreshCatalog: async () => {
        refreshCalls += 1;
        return freshCatalog;
      },
      runsDir,
      telemetry: { groups: [] },
    });
    expect(refreshCalls).toBe(2);

    // Explicit `ork radar ack` writes models-seen.json and clears newModels on subsequent diff.
    const ackRes = await radarCli(["ack", "--line"], {
      cacheDir,
      refreshCatalog: async (args) => {
        expect(args).toContain("--include-hidden");
        expect(args).toContain("--refresh");
        return freshCatalog;
      },
      installedEngines: ["codex", "agy"],
      runsDir,
      telemetry: { groups: [] },
    });
    expect(ackRes.stdout).toContain("acked");
    const seenPayload = JSON.parse(
      fs.readFileSync(path.join(cacheDir, "models-seen.json"), "utf8"),
    );
    expect(seenPayload.schema).toBe("orkest.models-seen.v1");
    expect(seenPayload.models.map((item) => item.id)).toContain("gpt-6.4-sol");

    const afterAck = await radarCli(["diff", "--json"], {
      cacheDir,
      installedEngines: ["codex", "agy"],
      runsDir,
      telemetry: { groups: [] },
    });
    const afterAckData = JSON.parse(afterAck.stdout);
    expect(afterAckData.diff.newModels).toEqual([]);
    expect(afterAckData.diff.deprecatedModels).toEqual([]);

    // Legacy models-v1.json missing supported_efforts triggers refresh cleanly.
    fs.writeFileSync(
      path.join(cacheDir, "models-v1.json"),
      JSON.stringify({
        platforms: [{ engine: "codex", status: "live", models: [{ id: "gpt-6.4-sol" }] }],
      }),
      "utf8",
    );
    await radarCli(["status", "--json"], {
      cacheDir,
      installedEngines: ["codex", "agy"],
      refreshCatalog: async () => {
        refreshCalls += 1;
        return freshCatalog;
      },
      runsDir,
      telemetry: { groups: [] },
    });
    expect(refreshCalls).toBe(3);
  });

  it("renders null benchmark metrics as dashes, sorts null composite priors last, and supports #200 metric keys", async () => {
    const dualPriors = {
      schema: "orkest.benchmarks.prior.v1",
      models: {
        "model-unbenchmarked": {
          engine: "codex",
          family: "gpt:astra",
          composite_prior: null,
          terminal_bench_4_1: null,
          deepswe_v1_1: undefined,
          strengths: ["structural-refactor"],
        },
        "model-benchmarked": {
          engine: "claude",
          family: "claude:best",
          composite_prior: 0.72,
          terminal_bench_4_1: 0.75,
          deepswe_v1_1: 0.71,
          osworld_2_1: 0.64,
          frontier_swe_2: 0.69,
          strengths: ["structural-refactor"],
        },
      },
    };
    const res = await radarCli(["priors"], {
      priors: dualPriors,
      telemetry: { groups: [] },
      width: 140,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("model-benchmarked (72.0%), model-unbenchmarked (—)");
    expect(res.stdout).toContain("TB4.1");
    expect(res.stdout).toContain("DeepSWE");
    expect(res.stdout).toContain("OSW2.1");
    expect(res.stdout).toContain("FSWE2");
    expect(res.stdout).toContain("—");
    expect(res.stdout).not.toContain("0.0%");
    const benchIdx = res.stdout.indexOf("72.0%");
    const dashLineIdx = res.stdout.indexOf(
      "model-unbenchmarked",
      res.stdout.indexOf("Model Scoreboard Priors:"),
    );
    expect(benchIdx).toBeGreaterThan(-1);
    expect(dashLineIdx).toBeGreaterThan(
      res.stdout.indexOf("model-benchmarked", res.stdout.indexOf("Model Scoreboard Priors:")),
    );
  });

  it("detects CLI binary upgrades, throttles background sync, caches public tariffs, and resolves dynamic live stems", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "radar-autosync-"));
    temporary.push(tmpDir);
    const binDir = path.join(tmpDir, "bin");
    const cacheDir = path.join(tmpDir, "cache");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const codexBin = path.join(binDir, "codex");
    fs.writeFileSync(codexBin, "#!/bin/sh\necho codex 0.177.4\n", { mode: 0o755 });
    const st1 = fs.statSync(codexBin, { bigint: true });
    const nowMs = Date.now();
    fs.writeFileSync(
      path.join(cacheDir, "models-v1.json"),
      JSON.stringify({
        platforms: {
          codex: {
            cached_at_epoch: nowMs / 1000,
            catalog: {
              engine: "codex",
              models: [{ id: "gpt-6.3-astra", supported_efforts: ["high", "persistent"] }],
              status: "live",
            },
            executable_mtime_ns: Number(st1.mtimeNs),
            executable_path: fs.realpathSync(codexBin),
            executable_size: Number(st1.size),
          },
        },
        schema: "agent-executor.model-cache.v1",
      }),
      "utf8",
    );

    const env = { PATH: binDir };
    expect(isModelCatalogStaleOrUpgraded({ cacheDir, engines: ["codex"], env, nowMs })).toEqual({
      reason: "fresh",
      stale: false,
    });

    for (const time of [nowMs - 1000, nowMs + 24 * 60 * 60 * 1000]) {
      expect(
        isModelCatalogStaleOrUpgraded({ cacheDir, engines: ["codex"], env, nowMs: time }),
      ).toMatchObject({ reason: "expired_codex", stale: true });
    }

    // Upgrading the CLI binary on disk invalidates the catalog immediately without spawning --version.
    fs.writeFileSync(codexBin, "#!/bin/sh\necho codex 0.178.0-upgraded\n", { mode: 0o755 });
    expect(isModelCatalogStaleOrUpgraded({ cacheDir, engines: ["codex"], env, nowMs })).toEqual({
      engine: "codex",
      reason: "upgraded_codex",
      stale: true,
    });

    let spawnedCount = 0;
    const spawnImpl = () => {
      spawnedCount += 1;
      return { pid: 42_424, unref() {} };
    };
    const firstTrigger = triggerBackgroundModelCatalogSync({
      allowInTests: true,
      cacheDir,
      env,
      nowMs,
      spawnImpl,
    });
    expect(firstTrigger).toEqual({ pid: 42_424, reason: "upgraded_codex", triggered: true });
    expect(spawnedCount).toBe(1);

    // Cooldown prevents concurrent stampedes.
    const secondTrigger = triggerBackgroundModelCatalogSync({
      allowInTests: true,
      cacheDir,
      env,
      nowMs: nowMs + 1000,
      spawnImpl,
    });
    expect(secondTrigger).toMatchObject({ reason: "cooldown", triggered: false });
    expect(spawnedCount).toBe(1);

    // Public tariff registry mirrors both openrouter/* and first-party slugs.
    const tariffRegistry = extractPublicTariffRegistry(
      {
        data: [
          {
            id: "openai/gpt-6.5-nova",
            pricing: {
              completion: "0.00001",
              input_cache_read: "0.0000001",
              input_cache_write: "0.0000025",
              prompt: "0.000002",
            },
          },
          {
            id: "anthropic/claude-opus-6.0",
            pricing: {
              completion: "0.00002",
              input_cache_read: "0.0000002",
              input_cache_write: "0.000005",
              prompt: "0.000004",
            },
          },
        ],
      },
      { verifiedAt: "2026-12-14T00:00:00Z" },
    );
    expect(tariffRegistry.models["gpt-6.5-nova"].rates_per_million).toEqual({
      cache_read: 0.1,
      cache_write: 2.5,
      fresh_input: 2,
      output: 10,
    });
    expect(tariffRegistry.models["claude-opus-6-0"].provider).toBe("anthropic");

    // Dynamic team resolution accepts brand-new stems present in live catalog before families.json edits.
    const dynamicCatalog = {
      platforms: {
        agy: {
          models: [
            {
              composite: false,
              effort_slug: "medium",
              family_stem: "gemini-5-xenon",
              id: "gemini-5-xenon-medium",
              supported_efforts: ["low", "medium", "high"],
            },
            {
              composite: false,
              effort_slug: "high",
              family_stem: "gemini-5-xenon",
              id: "gemini-5-xenon-high",
              supported_efforts: ["low", "medium", "high"],
            },
          ],
          status: "live",
        },
      },
    };
    expect(
      resolveTeamModel("agy", "xenon", "high", { catalog: dynamicCatalog, validateCatalog: true }),
    ).toBe("gemini:xenon-high");
  });
});

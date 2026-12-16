import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  EVALUATE_SCHEMA,
  evaluateCommand,
  evaluateEvidence,
  formatEvaluateReport,
  normalizeCandidate,
  parseEvaluateArgs,
  parseStrictJson,
} from "../../../src/lib/evaluate.mjs";

const temporary = [];
afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function captureStream() {
  let buffer = "";
  return {
    write(chunk) {
      buffer += String(chunk);
    },
    text() {
      return buffer;
    },
  };
}

function writeFixture(name, payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ork-evaluate-"));
  temporary.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    typeof payload === "string" ? payload : `${JSON.stringify(payload, null, 2)}\n`,
  );
  return file;
}

function candidatePayload(overrides = {}) {
  return {
    model: "model-a",
    harness_version: "harness-1.0.0",
    instances: {
      t1: { api_calls: 4, cost: 1, resolved: true },
      t2: { api_calls: 3, cost: 2, resolved: true },
      t3: { api_calls: 2, cost: 0.5, resolved: false },
    },
    ...overrides,
  };
}

const baselineFile = () =>
  writeFixture(
    "baseline.json",
    candidatePayload({
      instances: {
        t1: { api_calls: 4, category: "bugfix", cost: 1, resolved: true },
        t2: { api_calls: 3, category: "bugfix", cost: 2, resolved: true },
        t3: { api_calls: 2, cost: 0.5, resolved: false },
        t4: { api_calls: 1, category: "feature", cost: null, resolved: false },
        t5: { api_calls: 1, cost: 1, resolved: true },
      },
    }),
  );

const candidateFile = () =>
  writeFixture(
    "candidate.json",
    candidatePayload({
      model: "model-b",
      instances: {
        t1: { api_calls: 3, cost: 1.5, resolved: true },
        t2: { api_calls: 2, cost: 1, resolved: false },
        t3: { api_calls: 5, cost: 0.25, resolved: true },
        t4: { api_calls: 1, cost: 0.1, resolved: false },
        t6: { api_calls: 2, cost: 2, resolved: true },
      },
    }),
  );

describe("ork evaluate", () => {
  it("parses positional/flags, validates top, and strips a leading evaluate token", () => {
    expect(
      parseEvaluateArgs(["evaluate", "a.json", "--candidate", "b.json", "--top=3", "--json"]),
    ).toMatchObject({
      baseline: "a.json",
      candidate: "b.json",
      json: true,
      top: 3,
    });
    expect(parseEvaluateArgs(["--baseline", "a.json", "--proposed=b.json"])).toMatchObject({
      baseline: "a.json",
      candidate: "b.json",
    });
    expect(() => parseEvaluateArgs(["a.json", "b.json", "--top", "0"])).toThrow(/--top/);
    expect(() => parseEvaluateArgs(["a.json", "b.json", "--unknown"])).toThrow(/Unknown evaluate/);
    expect(() => parseEvaluateArgs(["a.json"])).toThrow(/Missing candidate/);
    expect(() => parseEvaluateArgs(["a.json", "b.json", "c.json"])).toThrow(/Unknown evaluate/);
  });

  it("rejects duplicate JSON keys and malformed input", () => {
    expect(() => parseStrictJson('{"a":{"cost":1,"cost":2}}', "fixture")).toThrow(
      /Duplicate key "cost"/,
    );
    expect(() => parseStrictJson('{"a":{"cost":1},"a":{"cost":2}}', "fixture")).toThrow(
      /Duplicate key "a"/,
    );
    expect(() => parseStrictJson("{broken", "fixture")).toThrow(/Malformed JSON/);
  });

  it("normalizes metadata wrappers, flat task maps, flags, and optional fields", () => {
    const nested = normalizeCandidate(
      {
        metadata: { harness_version: "h-2", model: "m-2" },
        results: {
          t1: {
            accepted: true,
            api_calls: 2,
            category: "docs",
            completed: true,
            cost: 0,
            resolved: true,
            verified: true,
          },
        },
      },
      "nested.json",
    );
    expect(nested).toMatchObject({ harnessVersion: "h-2", model: "m-2" });
    expect(nested.instances.t1).toMatchObject({
      accepted: true,
      apiCalls: 2,
      category: "docs",
      completed: true,
      cost: 0,
      resolved: true,
      verified: true,
    });

    const flat = normalizeCandidate(
      {
        harness: { version: "h-3" },
        model: "m-3",
        t1: { api_calls: 1, legacy_cost_usd: 0.4, resolved: false },
      },
      "flat.json",
    );
    expect(flat).toMatchObject({ harnessVersion: "h-3", model: "m-3" });
    expect(flat.instances.t1).toMatchObject({ cost: 0.4, normalizedLegacyCost: true });

    const flagged = normalizeCandidate(
      { t1: { api_calls: 1, cost: null, resolved: true } },
      "plain.json",
      { harnessVersion: "h-4", model: "m-4" },
    );
    expect(flagged).toMatchObject({ harnessVersion: "h-4", model: "m-4" });
    expect(flagged.instances.t1.cost).toBeNull();
  });

  it("evaluates paired regressions, complementarity, missing coverage and retry-and-replace costs", async () => {
    const stdout = captureStream();
    const report = await evaluateCommand([baselineFile(), candidateFile(), "--top", "2"], {
      stdout,
    });
    expect(report.schema).toBe(EVALUATE_SCHEMA);
    expect(report.exitCode).toBe(0);
    expect(report.baseline).toMatchObject({
      model: "model-a",
      harnessVersion: "harness-1.0.0",
      resolved: 2,
      tasks: 4,
      knownCostUsd: 3.5,
      totalApiCalls: 10,
      totalCostUsd: null,
      unknownCostTasks: 1,
    });
    expect(report.candidate).toMatchObject({
      model: "model-b",
      resolved: 2,
      tasks: 4,
      knownCostUsd: 2.85,
      totalApiCalls: 11,
      totalCostUsd: 2.85,
      unknownCostTasks: 0,
    });
    expect(report.comparison).toMatchObject({
      matchedTasks: 4,
      resolutionDelta: 0,
      resolutionRateDelta: 0,
    });
    expect(report.comparison.regressions.map((item) => item.taskId)).toEqual(["t2"]);
    expect(report.comparison.regressions[0]).toMatchObject({
      category: "bugfix",
      baseline: { apiCalls: 3, costUsd: 2, resolved: true },
      candidate: { apiCalls: 2, costUsd: 1, resolved: false },
    });
    expect(report.comparison.improvements.map((item) => item.taskId)).toEqual(["t3"]);
    expect(report.complementarity).toMatchObject({
      baselineOnlyResolved: ["t2"],
      bothResolved: ["t1"],
      candidateOnlyResolved: ["t3"],
      neitherResolved: ["t4"],
      unionResolved: 3,
      unionResolutionRate: 0.75,
    });
    expect(report.coverage).toMatchObject({
      matchedTasks: 4,
      missingFromBaseline: ["t6"],
      missingFromCandidate: ["t5"],
    });
    expect(report.cost).toMatchObject({
      baselineTotalUsd: null,
      candidateTotalUsd: null,
      knownBaselineCostUsd: 3.5,
      knownCandidateCostUsd: 2.75,
      deltaUsd: null,
      deltaComplete: false,
      pairedKnownCostTasks: 3,
      pairedUnknownCostTasks: 1,
    });
    expect(report.retrospective.topN).toBe(2);
    expect(report.retrospective).not.toHaveProperty("ranking");
    expect(report.retrospective).not.toHaveProperty("preferred");
    expect(report.retrospective).not.toHaveProperty("preferredOrder");
    expect(report.uncertainty).not.toHaveProperty("pValue");
    expect(report.uncertainty).not.toHaveProperty("method");

    const strategies = report.retrospective.retryAndReplace;
    expect(strategies.baselineFirst).toMatchObject({
      gains: [],
      knownCostUsd: 6,
      losses: ["t2"],
      missingCoverage: { count: 2 },
      resolved: 1,
      retries: 2,
      tasks: 4,
      totalApiCalls: 15,
      totalCostUsd: null,
      unknownCostTasks: 1,
    });
    expect(strategies.baselineFirst.topTasks.map((task) => task.taskId)).toEqual(["t1", "t2"]);
    expect(strategies.baselineFirst.topTasks[0]).toMatchObject({
      firstCallApiCalls: 4,
      firstResolved: true,
      replacement: { apiCalls: 3, costUsd: 1.5, resolved: true },
      resolved: true,
      retried: true,
      totalApiCalls: 7,
      totalCostUsd: 2.5,
    });
    expect(strategies.baselineFirst.topTasks[1]).toMatchObject({
      firstCallApiCalls: 3,
      firstResolved: true,
      replacement: { apiCalls: 2, costUsd: 1, resolved: false },
      resolved: false,
      retried: true,
      totalApiCalls: 5,
      totalCostUsd: 3,
    });
    expect(strategies.candidateFirst).toMatchObject({
      gains: [],
      knownCostUsd: 4.35,
      losses: ["t3"],
      resolved: 1,
      retries: 2,
      tasks: 4,
      totalApiCalls: 17,
      totalCostUsd: 4.35,
      unknownCostTasks: 0,
    });
    expect(strategies.candidateFirst.topTasks.map((task) => task.taskId)).toEqual(["t3", "t1"]);
    const text = stdout.text();
    expect(text).toContain("Orkest Route Evaluation");
    expect(text).toContain("Paired regressions: 1");
    expect(text).toContain("t2 [bugfix]");
    expect(text).toContain("Complementarity:");
    expect(text).toContain("Missing coverage:");
    expect(text).toContain("Retrospective retry-and-replace (top 2");
    expect(text).toContain("baseline -> candidate");
    expect(text).toContain("gains 0, losses 1 [t2]");
    expect(text).toContain("candidate -> baseline");
    expect(text).toContain("gains 0, losses 1 [t3]");
    expect(text).toContain("known subtotal $6.0000 USD");
    expect(text).not.toContain("Preferred");
    expect(text).not.toContain("p=");
  });

  it("selects exact top N by first-call api_calls with task-ID ties and no resolved leakage", () => {
    const baseline = normalizeCandidate(
      candidatePayload({
        instances: {
          "a-solved": { api_calls: 5, cost: 1, resolved: true },
          "b-unresolved": { api_calls: 4, cost: 1, resolved: false },
          "z-tie": { api_calls: 4, cost: 1, resolved: false },
        },
      }),
      "baseline.json",
    );
    const candidate = normalizeCandidate(
      candidatePayload({
        instances: {
          "a-solved": { api_calls: 1, cost: 1, resolved: false },
          "b-unresolved": { api_calls: 9, cost: 1, resolved: true },
          "z-tie": { api_calls: 1, cost: 1, resolved: true },
        },
        model: "model-b",
      }),
      "candidate.json",
    );
    const report = evaluateEvidence(baseline, candidate, { top: 2 });
    const baselineFirst = report.retrospective.retryAndReplace.baselineFirst;
    expect(baselineFirst.topTasks.map((task) => task.taskId)).toEqual(["a-solved", "b-unresolved"]);
    expect(baselineFirst.retries).toBe(2);
    expect(baselineFirst.gains).toEqual(["b-unresolved"]);
    expect(baselineFirst.losses).toEqual(["a-solved"]);
    expect(baselineFirst.resolved).toBe(1);
    expect(baselineFirst.totalApiCalls).toBe(5 + 1 + 4 + 9 + 4);
    expect(
      evaluateEvidence(baseline, candidate, { top: 1 }).retrospective.retryAndReplace.baselineFirst
        .topTasks[0].taskId,
    ).toBe("a-solved");
  });

  it("keeps retry replacement unconditional for solved tasks, charges both, and records real losses", () => {
    const baseline = normalizeCandidate(
      candidatePayload({
        instances: { t1: { api_calls: 3, cost: 2, resolved: true } },
      }),
      "baseline.json",
    );
    const candidate = normalizeCandidate(
      candidatePayload({
        instances: { t1: { api_calls: 4, cost: 5, resolved: false } },
        model: "model-b",
      }),
      "candidate.json",
    );
    const report = evaluateEvidence(baseline, candidate, { top: 1 });
    const strategy = report.retrospective.retryAndReplace.baselineFirst;
    expect(strategy).toMatchObject({
      gains: [],
      knownCostUsd: 7,
      losses: ["t1"],
      resolved: 0,
      retries: 1,
      totalApiCalls: 7,
      totalCostUsd: 7,
    });
    expect(strategy.topTasks[0]).toMatchObject({
      firstResolved: true,
      replacement: { apiCalls: 4, costUsd: 5, resolved: false },
      resolved: false,
      retried: true,
      totalApiCalls: 7,
      totalCostUsd: 7,
    });
    expect(formatEvaluateReport(report)).toContain("losses 1 [t1]");
  });

  it("handles prototype-named task IDs and categories without prototype pollution", () => {
    const raw = parseStrictJson(
      '{"model":"m1","harness_version":"h1","instances":{"__proto__":{"api_calls":2,"category":"constructor","cost":1,"resolved":true},"constructor":{"api_calls":1,"category":"__proto__","cost":0,"resolved":false},"toString":{"api_calls":3,"category":"toString","cost":null,"resolved":false}}}',
      "proto.json",
    );
    const normalized = normalizeCandidate(raw, "proto.json");
    expect(Object.keys(normalized.instances).sort((a, b) => a.localeCompare(b))).toEqual([
      "__proto__",
      "constructor",
      "toString",
    ]);
    expect(normalized.instances.__proto__).toMatchObject({ apiCalls: 2, category: "constructor" });
    expect(Object.hasOwn(normalized.instances, "__proto__")).toBe(true);
    const candidate = normalizeCandidate(
      parseStrictJson(
        '{"model":"m2","harness_version":"h1","instances":{"__proto__":{"api_calls":1,"category":"toString","cost":2,"resolved":false},"constructor":{"api_calls":1,"category":"__proto__","cost":1,"resolved":true},"toString":{"api_calls":1,"category":"constructor","cost":1,"resolved":true}}}',
        "proto-candidate.json",
      ),
      "proto-candidate.json",
    );
    const report = evaluateEvidence(normalized, candidate);
    expect(Object.keys(report.baseline.byCategory).sort((a, b) => a.localeCompare(b))).toEqual([
      "__proto__",
      "constructor",
      "toString",
    ]);
    expect(report.baseline.byCategory.__proto__).toEqual({ resolved: 0, tasks: 1 });
    expect(report.baseline.byCategory.constructor).toEqual({ resolved: 1, tasks: 1 });
    expect({}.resolved).toBeUndefined();
  });

  it("supports --json and --help without inferring or mutating policy", async () => {
    const jsonOut = captureStream();
    const payload = await evaluateCommand(
      ["--baseline", baselineFile(), "--candidate", candidateFile(), "--json"],
      { stdout: jsonOut },
    );
    expect(JSON.parse(jsonOut.text())).toEqual(payload);
    expect(payload.schema).toBe(EVALUATE_SCHEMA);

    const helpOut = captureStream();
    const help = await evaluateCommand(["--help"], { stdout: helpOut });
    expect(help).toMatchObject({ action: "evaluate", exitCode: 0, help: true });
    expect(helpOut.text()).toContain("Usage: ork evaluate");
    expect(helpOut.text()).toContain("--json");
  });

  it("rejects malformed records, unknown fields, missing metadata, mismatched harnesses and misleading comparisons", async () => {
    const good = candidatePayload();
    const parseWith = (payload) => normalizeCandidate(payload, "bad.json");
    expect(() =>
      parseWith({ ...good, instances: { t1: { api_calls: 1, cost: -1, resolved: true } } }),
    ).toThrow(/cost/);
    expect(() =>
      parseWith({ ...good, instances: { t1: { api_calls: 1.5, cost: 1, resolved: true } } }),
    ).toThrow(/api_calls/);
    expect(() =>
      parseWith({ ...good, instances: { t1: { api_calls: 1, cost: 1, resolved: "yes" } } }),
    ).toThrow(/resolved/);
    expect(() =>
      parseWith({
        ...good,
        instances: { t1: { api_calls: 1, cost: 1, extra: 1, resolved: true } },
      }),
    ).toThrow(/Unknown field "extra"/);
    expect(() => normalizeCandidate({ instances: good.instances }, "missing.json")).toThrow(
      /Missing explicit model/,
    );
    expect(() =>
      normalizeCandidate({ model: "m", instances: good.instances }, "missing.json"),
    ).toThrow(/Missing explicit harness_version/);
    expect(() =>
      normalizeCandidate(
        { ...good, metadata: { harness_version: "other", model: "model-a" } },
        "conflict.json",
      ),
    ).toThrow(/Conflicting/);
    expect(() =>
      parseWith({
        ...good,
        instances: {
          t1: { api_calls: 1, cost: 1, harness_version: "other", resolved: true },
        },
      }),
    ).toThrow(/Conflicting/);

    const base = normalizeCandidate(candidatePayload({ model: "model-a" }), "baseline.json");
    const mixedHarness = normalizeCandidate(
      candidatePayload({ harness_version: "harness-2.0.0", model: "model-b" }),
      "candidate.json",
    );
    expect(() => evaluateEvidence(base, mixedHarness)).toThrow(/Mismatched harness versions/);
    const sameRoute = normalizeCandidate(candidatePayload({ model: "model-a" }), "same.json");
    expect(() => evaluateEvidence(base, sameRoute)).toThrow(/Misleading comparison/);
    const disjoint = normalizeCandidate(
      candidatePayload({
        instances: { z9: { api_calls: 1, cost: 1, resolved: true } },
        model: "model-b",
      }),
      "disjoint.json",
    );
    expect(() => evaluateEvidence(base, disjoint)).toThrow(/share no matched task IDs/);

    const malformedFile = writeFixture("malformed.json", "{not json");
    await expect(
      evaluateCommand([malformedFile, baselineFile()], { stdout: captureStream() }),
    ).rejects.toThrow(/Malformed JSON/);
    const duplicateFile = writeFixture(
      "duplicate.json",
      '{"model":"m","harness_version":"h","instances":{"t1":{"cost":1,"api_calls":1,"resolved":true},"t1":{"cost":2,"api_calls":1,"resolved":true}}}',
    );
    await expect(
      evaluateCommand([duplicateFile, baselineFile()], { stdout: captureStream() }),
    ).rejects.toThrow(/Duplicate key "t1"/);
  });

  it("formats reports with unknown costs preserved rather than zero-filled", () => {
    const base = normalizeCandidate(
      candidatePayload({
        instances: { t1: { api_calls: 1, cost: null, resolved: true } },
      }),
    );
    const candidate = normalizeCandidate(
      candidatePayload({
        instances: { t1: { api_calls: 1, cost: null, resolved: false } },
        model: "model-b",
      }),
    );
    const report = evaluateEvidence(base, candidate);
    expect(report.baseline.totalCostUsd).toBeNull();
    expect(report.baseline.knownCostUsd).toBe(0);
    expect(report.baseline.unknownCostTasks).toBe(1);
    expect(report.cost.baselineTotalUsd).toBeNull();
    expect(report.cost.knownBaselineCostUsd).toBe(0);
    expect(report.cost.deltaUsd).toBeNull();
    expect(report.uncertainty).toMatchObject({ discordantPairs: 1, regressions: 1 });
    const text = formatEvaluateReport(report);
    expect(text).toContain("unknown-cost task excluded");
    expect(text).toContain("known subtotal $0.0000 USD");
    expect(text).toContain("total cost unknown");
  });
});

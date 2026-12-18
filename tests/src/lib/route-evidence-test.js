import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { ROUTE_EVIDENCE_HELP, routeEvidenceCommand } from "../../../src/lib/route-evidence.mjs";
import { retainFixtures } from "../../helpers/retain-fixtures.js";

const temporary = [];
afterEach(() => retainFixtures(temporary.splice(0)));

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orkest-route-evidence-"));
  temporary.push(dir);
  return dir;
}

function writeJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
}

function captureStdout() {
  let text = "";
  return {
    stream: {
      write(chunk) {
        text += String(chunk);
        return true;
      },
    },
    text: () => text,
  };
}

function priorsFixture() {
  return {
    metrics: {
      composite_prior: "Composite prior",
      metric_a: "Task A accuracy",
      metric_b: "Task B accuracy",
    },
    models: {
      gamma: {
        composite_prior: 0.9,
        engine: "codex",
        evidence_kind: "published_benchmark",
        family: "fam:y",
        metric_a: null,
        metric_b: 0.9,
        notes: "max effort",
        source: "https://example.test/gamma",
        strengths: ["sweep"],
        updated_at: "2026-11-03",
      },
      "new-beta": {
        composite_prior: 0.55,
        engine: "claude",
        evidence_kind: "published_benchmark",
        family: "fam:x",
        metric_a: 0.6,
        metric_b: 0.5,
        notes: "high effort; n=10",
        source: "https://example.test/beta",
        strengths: ["arch", "sweep"],
        updated_at: "2026-11-02",
      },
      "old-alpha": {
        composite_prior: 0.8,
        engine: "claude",
        evidence_kind: "published_benchmark",
        family: "fam:x",
        metric_a: 0.8,
        metric_b: null,
        notes: "max effort; n=20",
        source: "https://example.test/alpha",
        strengths: ["arch"],
        updated_at: "2026-11-01",
      },
    },
    schema: "orkest.benchmarks.prior.v1",
    updated_at: "2026-12-01",
  };
}

function writeFixture() {
  const root = makeTempDir();
  const priorsPath = path.join(root, "priors.json");
  const runsDir = path.join(root, "runs");
  writeJson(priorsPath, priorsFixture());
  writeJson(path.join(runsDir, "r1", "result.json"), {
    account_tags: ["personal@example.com"],
    brief_path: "/Users/alice/.claude/secret-brief.md",
    command: "claude --secret /home/alice/work",
    effort: "high",
    engine: "claude",
    executor_version: "9.0.0",
    final_message: "SECRET FINAL PROMPT",
    finished_at: "2026-12-10T10:00:00Z",
    model: "old-alpha",
    repository: "/Users/alice/private/repo",
    runner_version: "1.0.0",
    status: "completed",
    submitted_brief_path: "/Users/alice/secret.md",
    task_archetype: "arch",
    task_id: "t1",
    task_outcome: "complete",
    usage: { native_cost_usd: 0.25 },
    verification: { passed: true },
  });
  writeJson(path.join(runsDir, "r2", "result.json"), {
    effort: "low",
    engine: "codex",
    executor_attempts: [{}, {}],
    verification: "PASS",
    finished_at: "2026-12-10T11:00:00Z",
    model: "new-beta",
    review: { status: "ACCEPTED" },
    status: "completed",
    task_archetype: "arch",
    task_id: "t1",
  });
  writeJson(path.join(runsDir, "r3", "result.json"), {
    dry_run: true,
    verification: true,
    effort: "high",
    engine: "claude",
    model: "old-alpha",
    status: "dry_run",
    task_archetype: "arch",
    task_id: "t1",
    task_outcome: "not_run",
  });
  writeJson(path.join(runsDir, "r4", "result.json"), {
    effort: "high",
    engine: "codex",
    finished_at: "2026-12-10T12:00:00Z",
    model: "gpt-6.4-astra",
    verification: { status: "failed" },
    status: "completed",
    task_archetype: "arch",
    task_id: "t1",
    task_outcome: "complete",
  });
  writeJson(path.join(runsDir, "r5", "result.json"), {
    effort: "low",
    engine: "codex",
    estimated_cost_usd: 0.4,
    finished_at: "2026-12-10T13:00:00Z",
    model: "new-beta",
    status: "accepted",
    task_archetype: "arch",
    task_id: "t2",
  });
  writeJson(path.join(runsDir, "r6", "result.json"), {
    effort: "low",
    engine: "codex",
    finished_at: "2026-12-10T14:00:00Z",
    model: "new-beta",
    status: "completed",
    task_archetype: "arch",
    task_id: "t2",
    task_outcome: "complete",
  });
  writeJson(path.join(runsDir, "r7", "result.json"), {
    effort: "high",
    engine: "codex",
    finished_at: "2026-12-10T15:00:00Z",
    model: "other-new",
    status: "completed",
    task_archetype: "sweep",
    task_id: "t3",
    task_outcome: "complete",
  });
  return { priorsPath, root, runsDir };
}

describe("ork evidence routeEvidenceCommand", () => {
  it("prints help and exits cleanly", async () => {
    const captured = captureStdout();
    const result = await routeEvidenceCommand(["--help"], { stdout: captured.stream });
    expect(result.exitCode).toBe(0);
    expect(result.data).toBeNull();
    expect(result.stdout).toBe(ROUTE_EVIDENCE_HELP);
    expect(captured.text()).toContain("--metric");
    expect(captured.text()).toContain("--runs-dir");
  });

  it("shortlists published task-specific priors with provenance and unknowns", async () => {
    const { priorsPath } = writeFixture();
    const result = await routeEvidenceCommand(
      [
        "--metric",
        "metric_a",
        "--model",
        "gamma",
        "--model",
        "new-beta",
        "--priors",
        priorsPath,
        "--json",
      ],
      { stdout: null },
    );
    expect(result.exitCode).toBe(0);
    const report = result.data;
    expect(report.schema).toBe("orkest.route-evidence.v1");
    expect(report.metric).toEqual({ description: "Task A accuracy", key: "metric_a" });
    expect(report.shortlist.map((row) => row.model)).toEqual(["new-beta", "gamma"]);
    expect(report.shortlist[0]).toMatchObject({
      effort_notes: "high effort; n=10",
      engine: "claude",
      model: "new-beta",
      score: 0.6,
      source: "https://example.test/beta",
      updated_at: "2026-11-02",
    });
    expect(report.shortlist[1].score).toBeNull();
    expect(report.shortlist[1].quality_evidence).toBe(false);
    expect(report.shortlist[1].unknowns).toContain("metric_a_not_published");
    expect(report.coverage.exact_prior_ids).toEqual(["new-beta", "gamma"]);
    expect(report.coverage.unscored_ids).toEqual(["gamma"]);
    expect(report.automatic_switching).toBe(false);
    expect(report.local_evidence.runs_dir_provided).toBe(false);
  });

  it("reports missing exact model IDs without inheriting predecessor scores", async () => {
    const { priorsPath } = writeFixture();
    const result = await routeEvidenceCommand(
      ["--metric", "metric_a", "--model", "new-beta-2", "--priors", priorsPath, "--json"],
      { stdout: null },
    );
    expect(result.data.shortlist).toHaveLength(1);
    expect(result.data.shortlist[0]).toMatchObject({
      model: "new-beta-2",
      prior_present: false,
      score: null,
      source: null,
    });
    expect(result.data.shortlist[0].unknowns).toEqual(
      expect.arrayContaining(["no_exact_prior_entry", "score_not_inherited"]),
    );
    expect(result.data.coverage.missing_exact_prior_ids).toEqual(["new-beta-2"]);
  });

  it("excludes models missing the requested archetype", async () => {
    const { priorsPath } = writeFixture();
    const result = await routeEvidenceCommand(
      ["--metric", "metric_b", "--archetype", "arch", "--priors", priorsPath, "--json"],
      { stdout: null },
    );
    expect(result.data.shortlist.map((row) => row.model)).toEqual(["new-beta", "old-alpha"]);
    expect(result.data.coverage.excluded_missing_archetype_ids).toEqual(["gamma"]);
    expect(result.data.shortlist.find((row) => row.model === "old-alpha").unknowns).toContain(
      "metric_b_not_published",
    );
  });

  it("counts verification timeouts as failures without treating executor timeouts as checks", async () => {
    const root = makeTempDir();
    const model = "old-alpha";
    writeJson(path.join(root, "check", "result.json"), {
      model,
      status: "verification_failed",
      verification: { status: "timed_out" },
    });
    writeJson(path.join(root, "executor", "result.json"), {
      model,
      status: "timed_out",
      verification: { status: "skipped" },
    });
    const { data } = await routeEvidenceCommand(["--runs-dir", root, "--json"], {
      stdout: captureStdout().stream,
    });
    const counts = { verification_failed_runs: 1, verification_unknown_runs: 1 };
    expect(data.local_evidence).toMatchObject(counts);
    expect(data.shortlist.find((row) => row.model === model).local).toMatchObject(counts);
  });

  it("separates quality, completion, explicit acceptance, cost and coverage in local runs", async () => {
    const { priorsPath, root, runsDir } = writeFixture();
    const captured = captureStdout();
    const result = await routeEvidenceCommand(
      ["--metric", "metric_a", "--priors", priorsPath, "--runs-dir", runsDir, "--json"],
      { stdout: captured.stream },
    );
    const report = result.data;
    const local = report.local_evidence;
    expect(local.runs_dir_available).toBe(true);
    expect(local.parsed_results).toBe(7);
    expect(local.quality_runs).toBe(6);
    expect(local.verification_passed_runs).toBe(2);
    expect(local.verification_failed_runs).toBe(1);
    expect(local.verification_unknown_runs).toBe(3);
    expect(local.non_quality_runs).toBe(1);
    expect(local.completed_runs).toBe(5);
    expect(local.accepted_runs).toBe(2);
    expect(local.completed_not_accepted_runs).toBe(4);
    expect(local.retried_runs).toBe(1);
    expect(local).not.toHaveProperty("regression_runs");
    expect(local.unknown_cost_runs).toBe(5);
    expect(local.matched_task_ids).toEqual(["t1"]);
    expect(local.unmatched_task_ids).toEqual(["t2", "t3"]);
    expect(local.mixed_harness_task_ids).toEqual(["t1"]);
    expect(report.coverage.discovered_model_ids).toEqual(["gpt-6.4-astra", "other-new"]);

    const oldAlpha = report.shortlist.find((row) => row.model === "old-alpha");
    expect(oldAlpha.local).toMatchObject({
      verification_passed_runs: 1,
      verification_unknown_runs: 0,
      accepted_runs: 0,
      completed_runs: 1,
      cost_complete: false,
      cost_kind: "incomplete",
      cost_known: false,
      cost_usd: 0.25,
      quality_runs: 1,
      runs: 2,
      unknown_cost_runs: 1,
    });
    const newBeta = report.shortlist.find((row) => row.model === "new-beta");
    expect(newBeta.local).toMatchObject({
      accepted_runs: 2,
      completed_runs: 2,
      cost_complete: false,
      cost_kind: "incomplete",
      cost_known: false,
      cost_usd: 0.4,
      estimated_cost_usd: 0.4,
      quality_runs: 3,
      unknown_cost_runs: 2,
    });
    expect(newBeta.unknowns).toContain("local_cost_unknown");

    const discovered = report.shortlist.find((row) => row.model === "gpt-6.4-astra");
    expect(discovered).toMatchObject({
      evidence_kind: "discovered_unscored",
      prior_present: false,
      score: null,
      source: null,
    });
    expect(discovered.unknowns).toContain("score_not_inherited");
    expect(report.discovered.map((row) => row.model)).toEqual(["gpt-6.4-astra", "other-new"]);

    const serialized = JSON.stringify(report);
    const human = captureStdout();
    await routeEvidenceCommand(
      ["--metric", "metric_a", "--priors", priorsPath, "--runs-dir", runsDir],
      { stdout: human.stream },
    );
    for (const leaked of [
      "SECRET FINAL PROMPT",
      "/Users/alice",
      "/home/alice",
      "personal@example.com",
      "private/repo",
      root,
    ]) {
      expect(serialized).not.toContain(leaked);
      expect(human.text()).not.toContain(leaked);
    }
    expect(human.text()).toContain("completed_not_accepted=4");
    expect(human.text()).toContain("matched task IDs: t1");
  });

  it("filters local runs and discovered models by archetype and model", async () => {
    const { priorsPath, runsDir } = writeFixture();
    const byArchetype = await routeEvidenceCommand(
      [
        "--metric",
        "metric_a",
        "--archetype",
        "arch",
        "--priors",
        priorsPath,
        "--runs-dir",
        runsDir,
        "--json",
      ],
      { stdout: null },
    );
    expect(byArchetype.data.local_evidence.excluded_by_archetype).toBe(1);
    expect(byArchetype.data.coverage.discovered_model_ids).toEqual(["gpt-6.4-astra"]);
    expect(byArchetype.data.local_evidence.excluded_by_model).toBe(0);

    const byModel = await routeEvidenceCommand(
      [
        "--metric",
        "metric_a",
        "--model",
        "new-beta",
        "--priors",
        priorsPath,
        "--runs-dir",
        runsDir,
        "--json",
      ],
      { stdout: null },
    );
    expect(byModel.data.shortlist.map((row) => row.model)).toEqual(["new-beta"]);
    expect(byModel.data.local_evidence.parsed_results).toBe(3);
    expect(byModel.data.local_evidence.excluded_by_model).toBe(4);
    expect(byModel.data.coverage.discovered_model_ids).toEqual([]);
  });

  it("defaults to terminal_bench_4_1 when available and composite_prior for older inputs", async () => {
    const { priorsPath } = writeFixture();
    const fallback = await routeEvidenceCommand(["--priors", priorsPath, "--json"], {
      stdout: null,
    });
    expect(fallback.data.metric.key).toBe("composite_prior");

    const updated = priorsFixture();
    updated.metrics = {
      composite_prior: "Composite prior",
      terminal_bench_4_1: "Terminal-Bench 4.1 accuracy",
    };
    for (const entry of Object.values(updated.models)) entry.terminal_bench_4_1 = 0.5;
    const updatedPath = path.join(makeTempDir(), "priors.json");
    writeJson(updatedPath, updated);
    const preferred = await routeEvidenceCommand(["--priors", updatedPath, "--json"], {
      stdout: null,
    });
    expect(preferred.data.metric.key).toBe("terminal_bench_4_1");
  });

  it("accounts for failed retries once per accepted task without treating a shared spec as an ID", async () => {
    const root = makeTempDir();
    const priors = path.join(root, "priors.json");
    const runs = path.join(root, "runs");
    writeJson(priors, priorsFixture());
    const add = (id, fields) =>
      writeJson(path.join(runs, id, "result.json"), {
        task_id: "a",
        task_fingerprint: "a".repeat(64),
        model: "old-alpha",
        engine: "codex",
        status: "completed",
        ...fields,
      });
    const read = async () =>
      (
        await routeEvidenceCommand(["--priors", priors, "--runs-dir", runs, "--json"], {
          stdout: null,
        })
      ).data.local_evidence;
    add("one", { status: "failed", cost_usd: 1 });
    add("two", { model: "new-beta", accepted: true, cost_usd: 2 });
    add("three", { accepted: true, cost_usd: 0 });
    expect(await read()).toMatchObject({
      accepted_tasks: 1,
      matched_specifications: 1,
      cost_per_accepted_task_usd: 3,
      task_cost_kind: "recorded",
    });
    add("four", { id: "run-4", task_id: null, accepted: true, cost_usd: 1 });
    expect(await read()).toMatchObject({
      accepted_tasks: 1,
      unknown_task_id_runs: 1,
      cost_per_accepted_task_usd: null,
    });
    add("four", { task_id: "b", estimated_cost_usd: 1 });
    expect((await read()).cost_per_accepted_task_usd).toBeNull();
    add("four", { task_id: null, accepted: true, cost_usd: 1 });
    expect(await read()).toMatchObject({ accepted_tasks: 1, cost_per_accepted_task_usd: null });
    add("four", { task_id: "b" });
    expect((await read()).cost_per_accepted_task_usd).toBeNull();
    for (const id of ["one", "two", "three", "four"])
      add(id, {
        repository: id === "four" ? "/project-b" : "/project-a",
        accepted: true,
        cost_usd: 1,
      });
    const scoped = await read();
    expect(scoped).toMatchObject({ accepted_tasks: 2, cost_per_accepted_task_usd: 2 });
    expect(JSON.stringify(scoped)).not.toContain("/project-");
    add("one", {
      engine: "opencode",
      variant: "max",
      effort: { bound: null },
      task_id: 42,
      cost_usd: 1,
    });
    const mixed = await read();
    expect(mixed.route_coverage).toContainEqual(
      expect.objectContaining({ engine: "opencode", effort: "max", task_ids: ["42"] }),
    );
    expect(mixed.cost_per_accepted_task_usd).toBeNull();
  });

  it("prefers resolved_model over requested alias and never scores an alias", async () => {
    const root = makeTempDir();
    const priorsPath = path.join(root, "priors.json");
    const runsDir = path.join(root, "runs");
    writeJson(priorsPath, priorsFixture());
    const base = {
      effort: "high",
      engine: "claude",
      status: "completed",
      task_archetype: "arch",
      task_id: "t1",
    };
    writeJson(path.join(runsDir, "r1", "result.json"), {
      ...base,
      model: "new-beta",
      resolved_model: "old-alpha",
    });
    writeJson(path.join(runsDir, "r2", "result.json"), {
      ...base,
      model: "new-beta",
      resolved_model: "brand-new-model",
    });
    const result = await routeEvidenceCommand(
      ["--metric", "metric_a", "--priors", priorsPath, "--runs-dir", runsDir, "--json"],
      { stdout: null },
    );
    const rows = result.data.shortlist;
    expect(rows.find((row) => row.model === "old-alpha").local.runs).toBe(1);
    expect(rows.find((row) => row.model === "new-beta").local).toBeNull();
    expect(result.data.coverage.discovered_model_ids).toEqual(["brand-new-model"]);
    expect(rows.find((row) => row.model === "brand-new-model")).toMatchObject({
      evidence_kind: "discovered_unscored",
      prior_present: false,
      score: null,
    });
    expect(rows.find((row) => row.model === "brand-new-model").unknowns).toContain(
      "score_not_inherited",
    );
  });

  it("reads only root and one-level receipts without symlinks or oversized files", async () => {
    const root = makeTempDir();
    const priorsPath = path.join(root, "priors.json");
    const runsDir = path.join(root, "runs");
    writeJson(priorsPath, priorsFixture());
    const base = {
      effort: "high",
      engine: "claude",
      model: "old-alpha",
      status: "completed",
      task_archetype: "arch",
    };
    writeJson(path.join(runsDir, "result.json"), { ...base, task_id: "t-root" });
    writeJson(path.join(runsDir, "r1", "result.json"), { ...base, task_id: "t-one" });
    writeJson(path.join(runsDir, "r1", "artifacts", "result.json"), {
      ...base,
      task_id: "t-artifact-child",
    });
    writeJson(path.join(runsDir, "artifacts", "result.json"), {
      ...base,
      task_id: "t-artifact-root",
    });
    writeJson(path.join(runsDir, "r2", "nested", "result.json"), {
      ...base,
      task_id: "t-nested",
    });
    const outsideFile = path.join(root, "outside.json");
    writeJson(outsideFile, { ...base, task_id: "t-symlink-file" });
    fs.mkdirSync(path.join(runsDir, "r3"), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(runsDir, "r3", "result.json"));
    const outsideDir = path.join(root, "outside-dir");
    writeJson(path.join(outsideDir, "result.json"), { ...base, task_id: "t-symlink-dir" });
    fs.symlinkSync(outsideDir, path.join(runsDir, "linked"));
    writeJson(path.join(runsDir, "big", "result.json"), {
      ...base,
      padding: "x".repeat(1024 * 1024 + 10),
      task_id: "t-big",
    });

    const result = await routeEvidenceCommand(
      ["--metric", "metric_a", "--priors", priorsPath, "--runs-dir", runsDir, "--json"],
      { stdout: null },
    );
    const local = result.data.local_evidence;
    expect(local.parsed_results).toBe(2);
    expect(local.skipped_results).toBe(2);
    expect(local.task_coverage.map((item) => item.task_id)).toEqual(["t-one", "t-root"]);

    const linkedRuns = path.join(root, "linked-runs");
    fs.symlinkSync(runsDir, linkedRuns);
    const linked = await routeEvidenceCommand(
      ["--metric", "metric_a", "--priors", priorsPath, "--runs-dir", linkedRuns, "--json"],
      { stdout: null },
    );
    expect(linked.data.local_evidence.runs_dir_available).toBe(false);
    expect(linked.data.local_evidence.parsed_results).toBe(0);
  });

  it("separates recorded, estimated, mixed and incomplete cost with explicit USD", async () => {
    const root = makeTempDir();
    const priorsPath = path.join(root, "priors.json");
    const runsDir = path.join(root, "runs");
    writeJson(priorsPath, priorsFixture());
    const base = {
      effort: "high",
      engine: "claude",
      status: "completed",
      task_archetype: "arch",
    };
    writeJson(path.join(runsDir, "r1", "result.json"), {
      ...base,
      model: "old-alpha",
      task_id: "t1",
      usage: { native_cost_usd: 0.25 },
    });
    writeJson(path.join(runsDir, "r2", "result.json"), {
      ...base,
      actual_charge_usd: 0.2,
      model: "new-beta",
      task_id: "t1",
    });
    writeJson(path.join(runsDir, "r3", "result.json"), {
      ...base,
      estimated_cost_usd: 0.3,
      model: "new-beta",
      task_id: "t2",
    });
    writeJson(path.join(runsDir, "r4", "result.json"), {
      ...base,
      estimated_cost_usd: 0.1,
      model: "gamma",
      task_id: "t1",
    });
    writeJson(path.join(runsDir, "r5", "result.json"), {
      ...base,
      model: "gamma",
      task_id: "t2",
    });
    const result = await routeEvidenceCommand(
      ["--metric", "metric_a", "--priors", priorsPath, "--runs-dir", runsDir, "--json"],
      { stdout: null },
    );
    const rows = result.data.shortlist;
    expect(rows.find((row) => row.model === "old-alpha").local).toMatchObject({
      cost_complete: true,
      cost_kind: "recorded",
      cost_known: true,
      cost_usd: 0.25,
    });
    expect(rows.find((row) => row.model === "new-beta").local).toMatchObject({
      cost_complete: true,
      cost_kind: "mixed",
      cost_known: false,
      cost_usd: 0.5,
      estimated_cost_usd: 0.3,
      recorded_cost_usd: 0.2,
    });
    expect(rows.find((row) => row.model === "new-beta").unknowns).toContain("local_cost_mixed");
    expect(rows.find((row) => row.model === "gamma").local).toMatchObject({
      cost_complete: false,
      cost_kind: "incomplete",
      cost_known: false,
      cost_usd: 0.1,
      unknown_cost_runs: 1,
    });

    const human = captureStdout();
    await routeEvidenceCommand(
      ["--metric", "metric_a", "--priors", priorsPath, "--runs-dir", runsDir],
      { stdout: human.stream },
    );
    expect(human.text()).toContain("0.2500 USD (recorded)");
    expect(human.text()).toContain("0.5000 USD (mixed)");
    expect(human.text()).toContain("0.1000 USD (incomplete)");
  });

  it("rejects unknown metrics without leaking local paths", async () => {
    const { priorsPath } = writeFixture();
    await expect(
      routeEvidenceCommand(["--metric", "missing_metric", "--priors", priorsPath], {
        stdout: null,
      }),
    ).rejects.toThrow("Unknown metric: missing_metric");
  });
});

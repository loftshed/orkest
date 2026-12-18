/**
 * @module route-evidence
 *
 * Read-only local route evidence (`ork evidence`). Reads benchmark priors and
 * optional saved runner result.json files, then reports a task-specific metric
 * shortlist without live catalog lookup, prompt/account leakage, or route writes.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_PRIORS_PATH = path.resolve(
  import.meta.dirname,
  "../../references/benchmarks.prior.json",
);

export const ROUTE_EVIDENCE_SCHEMA = "orkest.route-evidence.v1";

export const ROUTE_EVIDENCE_HELP = `Usage: ork evidence [options]

Local-only route evidence: compares exact benchmark prior IDs and saved runner
results without live catalog lookup, writes, or automatic route switching.

Options:
  --metric <key>       Task-specific metric to shortlist by (default: terminal_bench_4_1, else composite_prior)
  --model <id>         Restrict to an explicit exact model ID (repeatable)
  --archetype <name>   Restrict to prior models listing this strength; exclude missing
  --runs-dir <dir>     Read saved runner result.json files from this directory
  --priors <path>      Read benchmark priors from this file
  --json               Print machine-readable JSON
  -h, --help           Show this help
`;

const NON_QUALITY_OUTCOMES = new Set([
  "dry_run",
  "host_checks",
  "native_handoff",
  "not_run",
  "preflight_failed",
  "provider_quota_exhausted",
]);

const FAILURE_STATUSES = new Set([
  "FAILED",
  "FAILURE",
  "PARTIAL",
  "VERIFICATION_FAILED",
  "TIMED_OUT",
]);

const PRIOR_META_KEYS = new Set([
  "engine",
  "evidence_kind",
  "family",
  "notes",
  "source",
  "strengths",
  "updated_at",
]);

const PATH_LEAK = /(?:^|[\s"'=:(])(?:~\/|\/(?:Users|home|private|tmp|var)\/|[A-Za-z]:\\)/u;

const MAX_RESULT_BYTES = 1024 * 1024;
const DEFAULT_METRIC_PREFERENCE = ["terminal_bench_4_1", "composite_prior"];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim().replace(/^\$/u, "");
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function safeText(value, maxLength = 400) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = [...String(value)]
    .map((char) => {
      const code = char.codePointAt(0);
      return code < 32 || code === 127 ? " " : char;
    })
    .join("")
    .trim()
    .replaceAll(/\s+/gu, " ");
  if (!text || PATH_LEAK.test(text)) return null;
  return text.slice(0, maxLength);
}

function uniqueStrings(values) {
  return [...new Set(values.filter((value) => typeof value === "string" && value))];
}

function firstPresent(sources, keys) {
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const key of keys) {
      const value = source[key];
      if (value !== undefined && value !== null) return value;
    }
  }
  return null;
}

function loadPriors(priorsPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(priorsPath, "utf8"));
  } catch {
    throw new Error("Unable to read benchmark priors file");
  }
  if (
    !isPlainObject(parsed) ||
    !["orkest.benchmarks.prior.v1", "orkest.benchmarks.prior.v2"].includes(parsed.schema) ||
    !isPlainObject(parsed.models)
  ) {
    throw new Error("Invalid benchmark priors file");
  }
  return parsed;
}

function metricKeysFor(priors) {
  const declared = isPlainObject(priors.metrics) ? Object.keys(priors.metrics) : [];
  const found = [...declared];
  for (const entry of Object.values(priors.models)) {
    if (!isPlainObject(entry)) continue;
    for (const [key, value] of Object.entries(entry)) {
      if (PRIOR_META_KEYS.has(key) || found.includes(key)) continue;
      if (typeof value === "number" || value === null) found.push(key);
    }
  }
  return found;
}

function extractDate(result) {
  const timing = isPlainObject(result.timing) ? result.timing : {};
  const request = isPlainObject(result.request) ? result.request : {};
  const candidates = [
    result.finished_at,
    result.completed_at,
    timing.completed_at,
    timing.finished_at,
    result.started_at,
    timing.started_at,
    result.created_at,
    request.created_at,
    result.updated_at,
    result.timestamp,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const safe = safeText(candidate, 80);
      if (safe) return safe;
    } else if (typeof candidate === "number" && Number.isFinite(candidate)) {
      const millis = candidate > 1e12 ? candidate : candidate * 1000;
      const parsed = new Date(millis);
      if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
  }
  return null;
}

function extractCost(result) {
  const usage = isPlainObject(result.usage) ? result.usage : {};
  const tariff = isPlainObject(result.tariff_estimate) ? result.tariff_estimate : {};
  const usageTariff = isPlainObject(usage.tariff_estimate) ? usage.tariff_estimate : {};
  const cost = isPlainObject(result.cost) ? result.cost : {};
  const recordedCandidates = [
    tariff.actual_charge_usd,
    result.actual_charge_usd,
    usage.native_cost_usd,
    result.native_cost_usd,
    result.cost_usd,
    result.total_cost_usd,
    usage.cost_usd,
    usage.actual_charge_usd,
    cost.usd,
    cost.amount_usd,
    cost.total_usd,
    result.billing?.cost_usd,
  ];
  const estimatedCandidates = [
    tariff.estimated_usd,
    usageTariff.estimated_usd,
    result.estimated_cost_usd,
    usage.estimated_usd,
    usage.estimated_cost_usd,
    cost.estimated_usd,
    result.cost_estimate_usd,
    result.estimate_usd,
  ];
  let recorded = null;
  for (const candidate of recordedCandidates) {
    recorded = finiteNumber(candidate);
    if (recorded !== null) break;
  }
  let estimated = null;
  for (const candidate of estimatedCandidates) {
    estimated = finiteNumber(candidate);
    if (estimated !== null) break;
  }
  let costKind = "unknown";
  if (recorded !== null) costKind = "recorded";
  else if (estimated !== null) costKind = "estimated";
  return {
    cost_kind: costKind,
    cost_usd: recorded ?? estimated,
    estimated_cost_usd: estimated,
    recorded_cost_usd: recorded,
  };
}

function fieldFromSources(result, key) {
  const route = isPlainObject(result.route) ? result.route : {};
  const request = isPlainObject(result.request) ? result.request : {};
  return firstPresent([result, route, request], [key]);
}

function extractTaskId(result) {
  const task = isPlainObject(result.task) ? result.task : {};
  const taskSpec = isPlainObject(result.task_spec) ? result.task_spec : {};
  const metadata = isPlainObject(taskSpec.metadata) ? taskSpec.metadata : {};
  // A receipt id names an attempt. Only an explicitly named task can supply a denominator.
  const raw = firstPresent([result, task, taskSpec, metadata], ["task_id", "taskId"]) ?? task.id;
  const safe = safeText(raw, 120);
  if (!safe || safe !== String(raw) || safe.includes("/") || safe.includes("\\")) return null;
  return safe;
}

function extractEffort(result) {
  const raw = firstPresent(
    [
      result,
      isPlainObject(result.route) ? result.route : {},
      isPlainObject(result.request) ? result.request : {},
    ],
    ["effort", "requested_effort", "variant"],
  );
  if (isPlainObject(raw)) {
    return safeText(raw.bound ?? raw.effort ?? raw.label, 80);
  }
  return safeText(raw, 80);
}

function extractStatuses(result) {
  const review = isPlainObject(result.review) ? result.review : {};
  return [
    result.status,
    result.task_outcome,
    review.status,
    review.task_outcome,
    review.verdict,
    review.decision,
  ]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim().toLowerCase());
}

function extractVerification(result) {
  const review = isPlainObject(result.review) ? result.review : {};
  let isPassed = false;
  let isFailed = false;
  let isSeen = false;
  for (const verification of [result.verification, review.verification]) {
    if (verification === true) {
      isSeen = true;
      isPassed = true;
      continue;
    }
    if (verification === false) {
      isSeen = true;
      isFailed = true;
      continue;
    }
    if (typeof verification === "string") {
      isSeen = true;
      const status = verification.trim().toUpperCase();
      if (FAILURE_STATUSES.has(status)) isFailed = true;
      if (["PASSED", "PASS", "OK"].includes(status)) isPassed = true;
      continue;
    }
    if (!isPlainObject(verification)) continue;
    const status =
      typeof verification.status === "string" ? verification.status.trim().toUpperCase() : "";
    if (verification.passed === false || FAILURE_STATUSES.has(status)) {
      isSeen = true;
      isFailed = true;
    } else if (verification.passed === true) {
      isSeen = true;
      isPassed = true;
    } else if (typeof verification.status === "string" && verification.status.trim()) {
      isSeen = true;
      if (["PASSED", "PASS", "OK"].includes(status)) isPassed = true;
    }
  }
  if (isFailed) return "failed";
  if (isPassed) return "passed";
  return isSeen ? "unknown" : null;
}

function attemptCount(result) {
  const raw = result.attempts ?? result.executor_attempts;
  if (Array.isArray(raw)) return raw.length;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return raw;
  return null;
}

function buildObservation(result) {
  const statuses = extractStatuses(result);
  const isQuality =
    result.dry_run !== true &&
    result.transport !== "host_checks" &&
    statuses.every((status) => !NON_QUALITY_OUTCOMES.has(status));
  const completed =
    isQuality &&
    (result.completed === true ||
      statuses.some((status) => status === "completed" || status === "complete"));
  const review = isPlainObject(result.review) ? result.review : {};
  const accepted =
    isQuality &&
    (result.accepted === true ||
      review.accepted === true ||
      statuses.some((status) => status === "accepted" || status === "accept"));
  const attempts = attemptCount(result);
  const isResumed = Boolean(result.resumed_from || result.resume_from);
  const isRetried = isResumed || (attempts !== null && attempts > 1);
  const cost = extractCost(result);
  const versionFields = {
    executor_version: safeText(result.executor_version, 80),
    runner_version: safeText(result.runner_version, 80),
  };
  const model =
    safeText(result.resolved_model, 200) || safeText(fieldFromSources(result, "model"), 200);
  const engine = safeText(fieldFromSources(result, "engine"), 80);
  const variant = engine === "opencode" ? safeText(fieldFromSources(result, "variant"), 80) : null;
  const effort = variant || extractEffort(result);
  const taskArchetype =
    safeText(
      fieldFromSources(result, "task_archetype") ??
        fieldFromSources(result, "archetype") ??
        fieldFromSources(result, "task_category") ??
        (typeof result.route === "string" ? result.route : null) ??
        fieldFromSources(result, "role"),
      120,
    ) || null;
  const taskSpec = isPlainObject(result.task_spec) ? result.task_spec : {};
  const taskSpecMetadata = isPlainObject(taskSpec.metadata) ? taskSpec.metadata : {};
  const taskCategory =
    safeText(
      fieldFromSources(result, "task_category") ??
        taskSpec.category ??
        taskSpecMetadata.category ??
        taskArchetype,
      120,
    ) || null;
  return {
    accepted,
    completed,
    cost_kind: cost.cost_kind,
    cost_usd: cost.cost_usd,
    date: extractDate(result),
    effort: effort || "unspecified",
    engine: engine || "unknown",
    estimated_cost_usd: cost.estimated_cost_usd,
    model: model || null,
    quality: isQuality,
    recorded_cost_usd: cost.recorded_cost_usd,
    resolved_model: safeText(result.resolved_model, 200),
    resumed: isResumed,
    retried: isRetried,
    task_archetype: taskArchetype,
    task_category: taskCategory,
    task_id: extractTaskId(result),
    // Internal grouping only. Never serialize checkout paths in the report.
    projectKey:
      typeof result.repository === "string" && result.repository.trim()
        ? createHash("sha256").update(result.repository).digest("hex")
        : null,
    task_fingerprint: /^[0-9a-f]{64}$/u.test(result.task_fingerprint)
      ? result.task_fingerprint
      : null,
    verification: extractVerification(result),
    versions: versionFields,
  };
}

function readRuns(runsDir) {
  const unavailable = { available: false, observations: [], requested: true, skipped: 0 };
  const root = path.resolve(runsDir);
  let rootReal;
  let entries;
  try {
    const rootStat = lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return unavailable;
    rootReal = realpathSync(root);
    entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return unavailable;
  }
  const candidatePaths = [];
  const addIfPresent = (candidate) => {
    if (existsSync(candidate)) candidatePaths.push(candidate);
  };
  addIfPresent(path.join(root, "result.json"));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name === "artifacts") continue;
    addIfPresent(path.join(root, entry.name, "result.json"));
  }
  const observations = [];
  let skipped = 0;
  for (const candidate of candidatePaths) {
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_RESULT_BYTES) {
        skipped += 1;
        continue;
      }
      const real = realpathSync(candidate);
      if (!real.startsWith(`${rootReal}${path.sep}`)) {
        skipped += 1;
        continue;
      }
      const parsed = JSON.parse(readFileSync(real, "utf8"));
      if (!isPlainObject(parsed)) {
        skipped += 1;
        continue;
      }
      observations.push(buildObservation(parsed));
    } catch {
      skipped += 1;
    }
  }
  return { available: true, observations, requested: true, skipped };
}

function sumNumbers(values) {
  return values.length > 0 ? values.reduce((total, value) => total + value, 0) : null;
}

function costStats(items) {
  const numbers = (key) =>
    items.map((item) => item[key]).filter((value) => typeof value === "number");
  const preferred = numbers("cost_usd");
  const recorded = numbers("recorded_cost_usd");
  const estimated = numbers("estimated_cost_usd");
  const unknown = items.length - preferred.length;
  const kinds = new Set(
    items.filter((item) => typeof item.cost_usd === "number").map((item) => item.cost_kind),
  );
  let costKind = "unknown";
  if (preferred.length > 0) {
    if (unknown > 0) costKind = "incomplete";
    else if (kinds.size > 1) costKind = "mixed";
    else costKind = kinds.has("recorded") ? "recorded" : "estimated";
  }
  return {
    cost_complete: items.length > 0 && unknown === 0,
    cost_kind: costKind,
    cost_known: costKind === "recorded" || costKind === "estimated",
    cost_usd: sumNumbers(preferred),
    estimated_cost_usd: sumNumbers(estimated),
    recorded_cost_usd: sumNumbers(recorded),
    unknown_cost_runs: unknown,
  };
}

function qualityStats(items) {
  const quality = items.filter((item) => item.quality);
  const passed = quality.filter((item) => item.verification === "passed").length;
  const failed = quality.filter((item) => item.verification === "failed").length;
  return {
    verification_passed_runs: passed,
    verification_failed_runs: failed,
    verification_unknown_runs: quality.length - passed - failed,
    accepted_runs: quality.filter((item) => item.accepted).length,
    completed_not_accepted_runs: quality.filter((item) => item.completed && !item.accepted).length,
    completed_runs: quality.filter((item) => item.completed).length,
    non_quality_runs: items.length - quality.length,
    quality_runs: quality.length,
  };
}

function summarizeLocal(observations) {
  const versions = {
    executor: uniqueStrings(observations.map((item) => item.versions.executor_version)),
    runner: uniqueStrings(observations.map((item) => item.versions.runner_version)),
  };
  const dates = uniqueStrings(observations.map((item) => item.date)).sort((a, b) =>
    a.localeCompare(b),
  );
  return {
    ...qualityStats(observations),
    ...costStats(observations),
    efforts: uniqueStrings(observations.map((item) => item.effort)),
    engines: uniqueStrings(observations.map((item) => item.engine)),
    latest_date: dates.at(-1) || null,
    resumed_runs: observations.filter((item) => item.resumed).length,
    retried_runs: observations.filter((item) => item.retried).length,
    runs: observations.length,
    task_archetypes: uniqueStrings(observations.map((item) => item.task_archetype)),
    versions,
  };
}

function taskRouteKey(item) {
  return `${item.engine}\u{0}${item.model ?? ""}\u{0}${item.effort}`;
}

function addRouteRun(route, item) {
  route.runs += 1;
  if (item.quality) route.quality_runs += 1;
  if (item.accepted) route.accepted_runs += 1;
  if (item.completed) route.completed_runs += 1;
}

function buildLocalEvidence(readResult, observations, omitted) {
  const taskGroups = new Map();
  const routeGroups = new Map();
  for (const item of observations) {
    const key = taskRouteKey(item);
    const route = routeGroups.get(key) || {
      accepted_runs: 0,
      completed_runs: 0,
      effort: item.effort,
      engine: item.engine,
      model: item.model,
      quality_runs: 0,
      runs: 0,
      task_ids: new Set(),
    };
    addRouteRun(route, item);
    if (item.task_id) route.task_ids.add(item.task_id);
    routeGroups.set(key, route);
    if (!item.task_id) continue;
    const list = taskGroups.get(item.task_id) || [];
    list.push(item);
    taskGroups.set(item.task_id, list);
  }
  const taskCoverage = taskGroups
    .entries()
    .toArray()
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([taskId, list]) => {
      const routes = new Map();
      for (const item of list) {
        const key = taskRouteKey(item);
        const route = routes.get(key) || {
          accepted_runs: 0,
          completed_runs: 0,
          effort: item.effort,
          engine: item.engine,
          model: item.model,
          quality_runs: 0,
          runs: 0,
        };
        addRouteRun(route, item);
        routes.set(key, route);
      }
      const routeList = routes.values().toArray();
      return {
        mixed_harnesses: new Set(routeList.map((route) => route.engine)).size > 1,
        routes: routeList,
        task_id: taskId,
      };
    });
  // Equal specifications can represent separate assignments. Count overlaps for
  // inspection, but only explicit task IDs can supply the acceptance denominator.
  const quality = observations.filter((item) => item.quality);
  const specs = new Map();
  for (const item of quality) {
    if (!item.task_fingerprint || !item.model || item.engine === "unknown") continue;
    const routes = specs.get(item.task_fingerprint) ?? new Set();
    routes.add(taskRouteKey(item));
    specs.set(item.task_fingerprint, routes);
  }
  const acceptedTasks = new Set(
    quality
      .filter((item) => item.task_id && item.accepted)
      .map((item) => JSON.stringify([item.projectKey, item.task_id])),
  ).size;
  const hasMixedIdentity =
    quality.some((item) => item.projectKey) && quality.some((item) => !item.projectKey);
  const costs = costStats(quality);
  const complete =
    costs.cost_known &&
    acceptedTasks > 0 &&
    !hasMixedIdentity &&
    quality.every((item) => item.task_id) &&
    !readResult.skipped &&
    !omitted.model &&
    !omitted.archetype;
  const taskIdsWhere = (predicate) => taskCoverage.filter(predicate).map((item) => item.task_id);
  const unknownTaskIdRuns = observations.filter((item) => !item.task_id).length;
  const unknowns = [];
  if (readResult.requested && !readResult.available) {
    unknowns.push("runs_dir_unavailable_or_missing");
  }
  if (readResult.skipped > 0) unknowns.push("invalid_results_skipped");
  if (observations.length === 0 && readResult.available) unknowns.push("no_saved_runner_results");
  if (unknownTaskIdRuns > 0) unknowns.push("task_id_missing_for_some_runs");
  if (observations.some((item) => item.cost_usd === null))
    unknowns.push("cost_unknown_for_some_runs");
  return {
    ...qualityStats(observations),
    accepted_tasks: acceptedTasks,
    matched_specifications: specs
      .values()
      .filter((routes) => routes.size > 1)
      .toArray().length,
    cost_per_accepted_task_usd: complete ? costs.cost_usd / acceptedTasks : null,
    task_cost_kind: costs.cost_kind,
    excluded_by_archetype: omitted.archetype,
    excluded_by_model: omitted.model,
    mixed_harness_task_ids: taskIdsWhere((item) => item.mixed_harnesses),
    matched_task_ids: taskIdsWhere((item) => item.routes.length > 1),
    parsed_results: observations.length,
    resumed_runs: observations.filter((item) => item.resumed).length,
    retried_runs: observations.filter((item) => item.retried).length,
    route_coverage: routeGroups
      .values()
      .map((route) => ({
        ...route,
        task_ids: route.task_ids
          .values()
          .toArray()
          .sort((a, b) => a.localeCompare(b)),
      }))
      .toArray(),
    runs_dir_available: readResult.available,
    runs_dir_provided: readResult.requested,
    skipped_results: readResult.skipped,
    task_coverage: taskCoverage,
    unknown_cost_runs: observations.filter((item) => item.cost_usd === null).length,
    unknown_task_id_runs: unknownTaskIdRuns,
    unknowns,
    unmatched_task_ids: taskIdsWhere((item) => item.routes.length <= 1),
  };
}

function formatNumber(value, digits = 4) {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "unknown";
}

function verificationSummary(stats) {
  return `  checks: passed=${stats.verification_passed_runs} failed=${stats.verification_failed_runs} unknown=${stats.verification_unknown_runs}`;
}

function formatHuman(report) {
  const lines = [
    "Route evidence (local only, read-only)",
    `Metric: ${report.metric.key}${report.metric.description ? ` — ${report.metric.description}` : ""}`,
    `Filters: archetype=${report.filters.archetype ?? "none"} models=${
      report.filters.models.length > 0 ? report.filters.models.join(",") : "all"
    }`,
    "",
    "Shortlist:",
  ];
  if (report.shortlist.length === 0) lines.push("  (no matching evidence)");
  for (const row of report.shortlist) {
    lines.push(
      `- ${row.model} engine=${row.engine ?? "unknown"} family=${row.family ?? "unknown"} score=${formatNumber(row.score)}`,
    );
    lines.push(`  source: ${row.source ?? "unknown"}`);
    lines.push(`  effort notes: ${row.effort_notes ?? "unknown"}`);
    lines.push(
      `  version: ${row.version ?? "unknown"} date: ${row.date ?? "unknown"} evidence: ${row.evidence_kind}`,
    );
    lines.push(`  unknowns: ${row.unknowns.length > 0 ? row.unknowns.join(", ") : "none listed"}`);
    if (!row.local) continue;
    const cost =
      row.local.cost_usd === null
        ? "unknown"
        : `${row.local.cost_usd.toFixed(4)} USD (${row.local.cost_kind})`;
    lines.push(
      `  local: quality=${row.local.quality_runs} completed=${row.local.completed_runs} accepted=${row.local.accepted_runs} cost=${cost}`,
      verificationSummary(row.local),
    );
  }
  lines.push("", "Coverage:");
  lines.push(`  exact prior IDs: ${report.coverage.exact_prior_ids.join(", ") || "none"}`);
  lines.push(
    `  missing exact prior IDs: ${report.coverage.missing_exact_prior_ids.join(", ") || "none"}`,
  );
  lines.push(
    `  excluded (missing archetype): ${report.coverage.excluded_missing_archetype_ids.join(", ") || "none"}`,
  );
  lines.push(
    `  discovered from runs (unscored): ${report.coverage.discovered_model_ids.join(", ") || "none"}`,
  );
  const local = report.local_evidence;
  lines.push("", "Local evidence:");
  lines.push(
    `  parsed=${local.parsed_results} skipped=${local.skipped_results} quality=${local.quality_runs} non_quality=${local.non_quality_runs}`,
  );
  lines.push(
    `  completed=${local.completed_runs} accepted=${local.accepted_runs} completed_not_accepted=${local.completed_not_accepted_runs}`,
  );
  lines.push(
    verificationSummary(local),
    `  retried=${local.retried_runs} resumed=${local.resumed_runs} unknown_cost=${local.unknown_cost_runs}`,
  );
  lines.push(
    `  accepted task IDs=${local.accepted_tasks} USD per accepted task including retries=${formatNumber(local.cost_per_accepted_task_usd)} (${local.task_cost_kind})`,
    `  same specifications across routes=${local.matched_specifications}`,
  );
  lines.push(`  matched task IDs: ${local.matched_task_ids.join(", ") || "none"}`);
  lines.push(`  mixed harness task IDs: ${local.mixed_harness_task_ids.join(", ") || "none"}`);
  for (const unknown of report.unknowns) lines.push(`  unknown: ${unknown}`);
  lines.push("", "Read-only evidence; no automatic route switching.");
  return lines.join("\n");
}

/**
 * Run `ork evidence` against local files only.
 * @param {string[]} argv arguments after the `evidence` command
 * @param {{stdout?: NodeJS.WritableStream}} [options]
 */
export async function routeEvidenceCommand(argv = [], { stdout = process.stdout } = {}) {
  const args = argv[0] === "evidence" ? argv.slice(1) : [...argv];
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    if (stdout && typeof stdout.write === "function") stdout.write(ROUTE_EVIDENCE_HELP);
    return { data: null, exitCode: 0, stdout: ROUTE_EVIDENCE_HELP };
  }
  const { values } = parseArgs({
    args,
    options: {
      archetype: { type: "string" },
      help: { short: "h", type: "boolean" },
      json: { type: "boolean" },
      metric: { type: "string" },
      model: { multiple: true, type: "string" },
      priors: { type: "string" },
      "runs-dir": { type: "string" },
    },
  });

  const priorsPath = values.priors || DEFAULT_PRIORS_PATH;
  const priors = loadPriors(priorsPath);
  const metricKeys = metricKeysFor(priors);
  const defaultMetricKey =
    DEFAULT_METRIC_PREFERENCE.find((key) => metricKeys.includes(key)) || metricKeys[0] || "";
  const metricKey = (values.metric || defaultMetricKey).trim();
  if (!metricKey || !metricKeys.includes(metricKey)) {
    throw new Error(
      `Unknown metric: ${metricKey || "(none)"}. Available metrics: ${metricKeys.join(", ") || "(none)"}`,
    );
  }
  const metricDescription = isPlainObject(priors.metrics)
    ? safeText(priors.metrics[metricKey], 500)
    : null;
  const requestedModels = uniqueStrings(
    (values.model || [])
      .flatMap((item) => String(item).split(","))
      .map((item) => safeText(item, 200)),
  );
  const archetype = values.archetype === undefined ? null : safeText(values.archetype, 120);
  if (values.archetype !== undefined && !archetype) throw new Error("Invalid --archetype value");

  const priorModels = {};
  for (const [id, entry] of Object.entries(priors.models)) {
    const safeId = safeText(id, 200);
    if (safeId && isPlainObject(entry)) priorModels[safeId] = entry;
  }
  const priorIds = Object.keys(priorModels);

  const readResult = values["runs-dir"]
    ? readRuns(values["runs-dir"])
    : { available: false, observations: [], requested: false, skipped: 0 };
  let observations = readResult.observations;
  let omittedByArchetype = 0;
  let omittedByModel = 0;
  if (archetype) {
    const before = observations.length;
    observations = observations.filter((item) => item.task_archetype === archetype);
    omittedByArchetype = before - observations.length;
  }
  if (requestedModels.length > 0) {
    const before = observations.length;
    const requestedSet = new Set(requestedModels);
    observations = observations.filter((item) => item.model && requestedSet.has(item.model));
    omittedByModel = before - observations.length;
  }

  const excludedByArchetype = [];
  const candidateIds = [];
  const missingRequested = [];
  const addCandidate = (id) => {
    if (!candidateIds.includes(id)) candidateIds.push(id);
  };
  const priorIdsToConsider = requestedModels.length > 0 ? requestedModels : priorIds;
  for (const id of priorIdsToConsider) {
    const prior = priorModels[id];
    if (prior) {
      if (archetype) {
        const strengths = Array.isArray(prior.strengths) ? prior.strengths : [];
        if (!strengths.includes(archetype)) {
          excludedByArchetype.push(id);
          continue;
        }
      }
      addCandidate(id);
    } else {
      missingRequested.push(id);
      if (archetype) {
        excludedByArchetype.push(id);
      } else {
        addCandidate(id);
      }
    }
  }
  const localModelIds = uniqueStrings(observations.map((item) => item.model));
  const discoveredModelIds = localModelIds.filter((id) => !Object.hasOwn(priorModels, id));
  for (const id of discoveredModelIds) {
    if (requestedModels.length > 0 && !requestedModels.includes(id)) continue;
    if (archetype) {
      if (!excludedByArchetype.includes(id)) excludedByArchetype.push(id);
      continue;
    }
    addCandidate(id);
  }

  const rows = candidateIds.map((id) => {
    const prior = priorModels[id] || null;
    const localObservations = observations.filter((item) => item.model === id);
    const local = localObservations.length > 0 ? summarizeLocal(localObservations) : null;
    const score =
      prior && typeof prior[metricKey] === "number" && Number.isFinite(prior[metricKey])
        ? prior[metricKey]
        : null;
    const source = prior ? safeText(prior.source, 500) : null;
    const notes = prior ? safeText(prior.notes, 500) : null;
    const date = prior ? safeText(prior.updated_at, 80) : local?.latest_date || null;
    const priorVersion = safeText(priors.schema, 100);
    const version =
      local?.versions.executor.at(-1) || local?.versions.runner.at(-1) || priorVersion || null;
    const unknowns = [];
    if (prior) {
      if (score === null) unknowns.push(`${metricKey}_not_published`);
      for (const key of metricKeys) {
        if (key !== metricKey && prior[key] === null) unknowns.push(`${key}_unpublished`);
      }
      if (!source) unknowns.push("source_missing");
      if (!notes) unknowns.push("effort_notes_missing");
      if (!date) unknowns.push("date_missing");
    } else {
      unknowns.push("no_exact_prior_entry", "score_not_inherited");
    }
    if (local && local.unknown_cost_runs > 0) unknowns.push("local_cost_unknown");
    if (local?.cost_kind === "mixed") unknowns.push("local_cost_mixed");
    return {
      date,
      effort_notes: notes,
      engine: (prior && safeText(prior.engine, 80)) || local?.engines[0] || null,
      evidence_kind: prior
        ? safeText(prior.evidence_kind, 80) || "published_benchmark"
        : "discovered_unscored",
      exact_prior_id: prior ? id : null,
      family: prior ? safeText(prior.family, 120) : null,
      local,
      metric: metricKey,
      model: id,
      notes,
      prior_present: Boolean(prior),
      prior_version: priorVersion,
      quality_evidence: Boolean(prior && score !== null),
      score,
      source,
      strengths:
        prior && Array.isArray(prior.strengths)
          ? prior.strengths.filter((item) => typeof item === "string")
          : [],
      unknowns,
      updated_at: prior ? safeText(prior.updated_at, 80) : null,
      version,
    };
  });
  rows.sort((left, right) => {
    if (left.score !== null && right.score !== null && left.score !== right.score) {
      return right.score - left.score;
    }
    if (left.score === null && right.score !== null) return 1;
    if (left.score !== null && right.score === null) return -1;
    return left.model.localeCompare(right.model);
  });

  const localEvidence = buildLocalEvidence(readResult, observations, {
    archetype: omittedByArchetype,
    model: omittedByModel,
  });
  const discovered = rows.filter((row) => !row.prior_present);
  const report = {
    automatic_switching: false,
    discovered,
    coverage: {
      discovered_model_ids: discoveredModelIds,
      exact_prior_ids: rows.filter((row) => row.prior_present).map((row) => row.model),
      excluded_missing_archetype_ids: excludedByArchetype,
      local_missing_prior_ids: discoveredModelIds,
      matched_exact_prior_ids: priorIds.filter((id) => localModelIds.includes(id)),
      missing_exact_prior_ids: uniqueStrings([...missingRequested, ...discoveredModelIds]),
      requested_models: requestedModels,
      scored_ids: rows.filter((row) => row.score !== null).map((row) => row.model),
      unscored_ids: rows.filter((row) => row.score === null).map((row) => row.model),
    },
    filters: { archetype, models: requestedModels },
    local_evidence: localEvidence,
    metric: { description: metricDescription, key: metricKey },
    notes: [
      "Benchmark priors are external published evidence, not a local routing result.",
      "Local runs report quality, completion, and explicit acceptance separately.",
      "Read-only report; no automatic route switching.",
    ],
    priors: {
      schema: safeText(priors.schema, 100),
      updated_at: safeText(priors.updated_at, 80),
    },
    schema: ROUTE_EVIDENCE_SCHEMA,
    shortlist: rows,
    unknowns: [...new Set(localEvidence.unknowns)],
  };
  const output = values.json ? JSON.stringify(report, null, 2) : formatHuman(report);
  if (stdout && typeof stdout.write === "function") stdout.write(`${output}\n`);
  return { data: report, exitCode: 0, stdout: output };
}

export const routeEvidenceCli = routeEvidenceCommand;

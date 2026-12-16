/**
 * @module evaluate
 *
 * `ork evaluate`: Retrospectively compare two recorded routes (model plus harness
 * version) over local, per-instance SWE-bench-style results keyed by task ID.
 * Reads local JSON only; no inference, writes, downloads or policy changes.
 */
import fs from "node:fs";

export const EVALUATE_SCHEMA = "ork.evaluate.v1";
export const DEFAULT_TOP = 10;

const METADATA_KEYS = new Set([
  "harness",
  "harnessVersion",
  "harness_version",
  "metadata",
  "model",
]);
const CONTAINER_KEYS = ["instances", "tasks", "results"];
const TOP_LEVEL_KEYS = new Set(["schema", ...METADATA_KEYS, ...CONTAINER_KEYS]);
const META_OBJECT_KEYS = new Set([
  "harness",
  "harnessVersion",
  "harness_version",
  "model",
  "schema",
]);
const RECORD_KEYS = new Set([
  "accepted",
  "acceptance",
  "apiCalls",
  "api_calls",
  "category",
  "completed",
  "completion",
  "cost",
  "cost_usd",
  "harnessVersion",
  "harness_version",
  "legacy_cost",
  "legacy_cost_usd",
  "model",
  "resolved",
  "task_category",
  "verification",
  "verified",
]);

export const EVALUATE_HELP = `Usage: ork evaluate <baseline.json> <candidate.json> [options]
       ork evaluate --baseline <file> --candidate <file> [options]

Retrospectively compare two recorded routes (model and harness version) on local
per-instance JSON results keyed by task ID. No live calls or policy changes.

Each JSON file declares "model" and "harness_version" (at the top level or under
"metadata") and maps task IDs to {"cost": USD number or null, "api_calls": int,
"resolved": bool}. Results may live at the top level, under "instances",
"tasks" or "results", with optional "category".

Options:
  --baseline <file>                    Baseline candidate JSON file
  --candidate <file>                   Proposed alternative JSON file
  --baseline-model <id>                Baseline model when the file omits it
  --baseline-harness-version <ver>     Baseline harness version when the file omits it
  --candidate-model <id>               Candidate model when the file omits it
  --candidate-harness-version <ver>    Candidate harness version when the file omits it
  --top <N>                            Retry N tasks ranked by first-run calls (default: ${DEFAULT_TOP})
  --json                               Output structured JSON (schema: ${EVALUATE_SCHEMA})
  --help, -h                           Show this help message
`;

function inputError(message, exitCode = 2) {
  const error = new Error(message);
  error.exitCode = exitCode;
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function roundCost(value) {
  return Math.round((value + Number.EPSILON) * 1e9) / 1e9;
}

function formatUsd(value) {
  if (value === null) return "unknown";
  return value < 0 ? `-$${Math.abs(value).toFixed(4)} USD` : `$${value.toFixed(4)} USD`;
}

function formatTotalUsd(totalUsd, knownUsd, unknownTasks) {
  if (totalUsd !== null) return formatUsd(totalUsd);
  const unknown =
    unknownTasks > 0
      ? `, ${unknownTasks} unknown-cost ${unknownTasks === 1 ? "task" : "tasks"} excluded`
      : "";
  return `unknown (known subtotal ${formatUsd(knownUsd)}${unknown})`;
}

function formatRate(value) {
  return value === null ? "—" : `${(value * 100).toFixed(1)}%`;
}

function jsonStringEnd(text, start) {
  let end = start + 1;
  while (end < text.length && text[end] !== '"') {
    end += text[end] === "\\" ? 2 : 1;
  }
  return end;
}

/** Parse JSON while rejecting duplicate keys at any object depth. */
export function parseStrictJson(text, source = "<input>") {
  if (typeof text !== "string") {
    throw inputError(`Malformed JSON in ${source}: input is not text`);
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw inputError(`Malformed JSON in ${source}: ${error.message}`);
  }
  const stack = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      const end = jsonStringEnd(text, index);
      const decoded = JSON.parse(text.slice(index, end + 1));
      const top = stack.at(-1);
      if (top?.type === "object" && top.expectKey) {
        if (top.keys.has(decoded)) {
          throw inputError(`Duplicate key "${decoded}" in ${source}`);
        }
        top.keys.add(decoded);
        top.expectKey = false;
      }
      index = end + 1;
      continue;
    }
    advanceJsonStack(char, stack);
    index += 1;
  }
  return value;
}

function advanceJsonStack(char, stack) {
  switch (char) {
    case "{": {
      stack.push({ expectKey: true, keys: new Set(), type: "object" });
      break;
    }
    case "[": {
      stack.push({ type: "array" });
      break;
    }
    case "}":
    case "]": {
      stack.pop();
      break;
    }
    case ",": {
      const top = stack.at(-1);
      if (top?.type === "object") top.expectKey = true;

      break;
    }
    // No default
  }
}

function readMetadataValue(source, key, value) {
  if (value === undefined) return;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw inputError(`Malformed ${key} metadata in ${source}: expected a non-empty string`);
  }
  return value.trim();
}

function readHarnessVersion(source, object) {
  const values = [];
  for (const key of ["harness_version", "harnessVersion"]) {
    const value = readMetadataValue(source, key, object[key]);
    if (value !== undefined) values.push(value);
  }
  if (object.harness !== undefined) {
    if (isPlainObject(object.harness)) {
      for (const key of ["version", "harness_version", "harnessVersion"]) {
        const value = readMetadataValue(source, key, object.harness[key]);
        if (value !== undefined) values.push(value);
      }
    } else if (typeof object.harness !== "string" || object.harness.trim().length === 0) {
      throw inputError(`Malformed harness metadata in ${source}`);
    }
  }
  const unique = [...new Set(values)];
  if (unique.length > 1) {
    throw inputError(`Conflicting harness version metadata in ${source}`);
  }
  return unique[0];
}

function mergeMetadataField(source, field, ...values) {
  const unique = [...new Set(values.filter((value) => value !== undefined))];
  if (unique.length > 1) {
    throw inputError(`Conflicting ${field} metadata for ${source}`);
  }
  return unique[0] ?? null;
}

function parseCost(source, taskId, record) {
  const keys = ["cost", "cost_usd", "legacy_cost", "legacy_cost_usd"];
  const present = keys.filter((key) => record[key] !== undefined);
  if (present.length === 0) {
    throw inputError(`Malformed result "${taskId}" in ${source}: missing cost`);
  }
  const isLegacy = !present.includes("cost") && !present.includes("cost_usd");
  const values = present.map((key) => record[key]);
  const normalized = values.map((value) => {
    if (value === null) return null;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw inputError(
        `Malformed result "${taskId}" in ${source}: cost must be a non-negative number or null`,
      );
    }
    return value;
  });
  const unique = [...new Set(normalized.map((value) => (value === null ? "null" : value)))];
  if (unique.length > 1) {
    throw inputError(`Conflicting cost fields in result "${taskId}" in ${source}`);
  }
  return { cost: normalized[0], normalizedLegacyCost: isLegacy };
}

function parseApiCalls(source, taskId, record) {
  const present = ["api_calls", "apiCalls"].filter((key) => record[key] !== undefined);
  if (present.length === 0) {
    throw inputError(`Malformed result "${taskId}" in ${source}: missing api_calls`);
  }
  const values = present.map((key) => record[key]);
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw inputError(
        `Malformed result "${taskId}" in ${source}: api_calls must be a non-negative integer`,
      );
    }
  }
  if (new Set(values).size > 1) {
    throw inputError(`Conflicting api_calls fields in result "${taskId}" in ${source}`);
  }
  return values[0];
}

function parseOptionalBoolean(source, taskId, record, keys) {
  let result;
  for (const key of keys) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      throw inputError(`Malformed result "${taskId}" in ${source}: ${key} must be a boolean`);
    }
    if (result !== undefined && result !== value) {
      throw inputError(`Conflicting ${keys[0]} fields in result "${taskId}" in ${source}`);
    }
    result = value;
  }
  return result;
}

function parseRecord(source, taskId, raw) {
  if (!isPlainObject(raw)) {
    throw inputError(`Malformed result "${taskId}" in ${source}: expected an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!RECORD_KEYS.has(key)) {
      throw inputError(`Unknown field "${key}" in result "${taskId}" in ${source}`);
    }
  }
  const { cost, normalizedLegacyCost } = parseCost(source, taskId, raw);
  const apiCalls = parseApiCalls(source, taskId, raw);
  if (typeof raw.resolved !== "boolean") {
    throw inputError(`Malformed result "${taskId}" in ${source}: resolved must be a boolean`);
  }
  let category = raw.category;
  if (raw.task_category !== undefined) {
    if (
      typeof raw.task_category !== "string" ||
      raw.task_category.trim().length === 0 ||
      (category !== undefined && category !== raw.task_category)
    ) {
      throw inputError(`Malformed category fields in result "${taskId}" in ${source}`);
    }
    category = raw.task_category;
  }
  if (category !== undefined && (typeof category !== "string" || category.trim().length === 0)) {
    throw inputError(`Malformed result "${taskId}" in ${source}: category must be a string`);
  }
  const record = {
    apiCalls,
    category: category?.trim() ?? null,
    cost,
    normalizedLegacyCost,
    resolved: raw.resolved,
  };
  const statusFields = {
    accepted: ["accepted", "acceptance"],
    completed: ["completed", "completion"],
    verified: ["verified", "verification"],
  };
  for (const [name, keys] of Object.entries(statusFields)) {
    const value = parseOptionalBoolean(source, taskId, raw, keys);
    if (value !== undefined) record[name] = value;
  }
  return record;
}

function recordMetadata(source, record) {
  if (!isPlainObject(record)) return {};
  return {
    harnessVersion: readHarnessVersion(source, record),
    model: readMetadataValue(source, "model", record.model),
  };
}

/** Normalize one candidate file into {model, harnessVersion, instances}. */
export function normalizeCandidate(raw, source = "<candidate>", metadata = {}) {
  if (!isPlainObject(raw)) {
    throw inputError(`Malformed candidate in ${source}: expected a JSON object`);
  }
  const containers = CONTAINER_KEYS.filter((key) => raw[key] !== undefined);
  if (containers.length > 1) {
    throw inputError(`Malformed candidate in ${source}: multiple result containers`);
  }
  if (containers.length === 1) {
    for (const key of Object.keys(raw)) {
      if (!TOP_LEVEL_KEYS.has(key)) {
        throw inputError(`Unknown field "${key}" in ${source}`);
      }
    }
  }
  if (raw.schema !== undefined && (typeof raw.schema !== "string" || !raw.schema.trim())) {
    throw inputError(`Malformed schema in ${source}`);
  }
  let metadataObject = {};
  if (raw.metadata !== undefined) {
    if (!isPlainObject(raw.metadata)) {
      throw inputError(`Malformed metadata in ${source}: expected an object`);
    }
    for (const key of Object.keys(raw.metadata)) {
      if (!META_OBJECT_KEYS.has(key)) {
        throw inputError(`Unknown metadata field "${key}" in ${source}`);
      }
    }
    metadataObject = raw.metadata;
  }
  const topModel = readMetadataValue(source, "model", raw.model);
  const containerModel = readMetadataValue(source, "model", metadataObject.model);
  const flagModel = readMetadataValue(source, "model", metadata.model);
  const model = mergeMetadataField(source, "model", topModel, containerModel, flagModel);

  const topHarness = readHarnessVersion(source, raw);
  const containerHarness = readHarnessVersion(source, metadataObject);
  const flagHarness =
    metadata.harnessVersion === undefined
      ? undefined
      : readMetadataValue(source, "harness_version", metadata.harnessVersion);
  const harnessVersion = mergeMetadataField(
    source,
    "harness version",
    topHarness,
    containerHarness,
    flagHarness,
  );

  let rawTasks;
  if (containers.length === 1) {
    const container = containers[0];
    rawTasks = raw[container];
    if (!isPlainObject(rawTasks)) {
      throw inputError(`Malformed candidate in ${source}: "${container}" must be an object`);
    }
  } else {
    rawTasks = Object.create(null);
    for (const [key, value] of Object.entries(raw)) {
      if (METADATA_KEYS.has(key) || key === "schema") continue;
      rawTasks[key] = value;
    }
  }

  const instances = Object.create(null);
  const recordModels = new Set();
  const recordHarnesses = new Set();
  for (const [taskId, rawRecord] of Object.entries(rawTasks)) {
    if (!taskId.trim()) {
      throw inputError(`Malformed candidate in ${source}: empty task ID`);
    }
    const parsed = parseRecord(source, taskId, rawRecord);
    const perRecord = recordMetadata(source, rawRecord);
    if (perRecord.model !== undefined) recordModels.add(perRecord.model);
    if (perRecord.harnessVersion !== undefined) recordHarnesses.add(perRecord.harnessVersion);
    instances[taskId] = parsed;
  }
  if (recordModels.size > 1 || recordHarnesses.size > 1) {
    throw inputError(`Mixed harness or model metadata within ${source}`);
  }
  const recordModel = recordModels.size === 1 ? [...recordModels][0] : undefined;
  const recordHarness = recordHarnesses.size === 1 ? [...recordHarnesses][0] : undefined;
  const finalModel = mergeMetadataField(source, "model", model ?? undefined, recordModel);
  const finalHarness = mergeMetadataField(
    source,
    "harness version",
    harnessVersion ?? undefined,
    recordHarness,
  );
  if (!finalModel) {
    throw inputError(`Missing explicit model metadata in ${source}`);
  }
  if (!finalHarness) {
    throw inputError(`Missing explicit harness_version metadata in ${source}`);
  }
  if (Object.keys(instances).length === 0) {
    throw inputError(`Malformed candidate in ${source}: no task results`);
  }
  return { harnessVersion: finalHarness, instances, model: finalModel };
}

function loadCandidate(filePath, label, metadata = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw inputError(`Missing ${label} file`);
  }
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw inputError(`Unable to read ${label} file ${filePath}: ${error.message}`, 1);
  }
  return normalizeCandidate(parseStrictJson(text, `${label} file ${filePath}`), filePath, metadata);
}

export function parseEvaluateArgs(argv = []) {
  const args = Array.isArray(argv) ? [...argv] : [];
  if (args[0] === "evaluate" || args[0] === "help") args.shift();
  const parsed = {
    baseline: null,
    baselineMetadata: {},
    candidate: null,
    candidateMetadata: {},
    help: false,
    json: false,
    top: DEFAULT_TOP,
  };
  const positional = [];
  let index = 0;
  const takeValue = (inline, option) => {
    const value = inline === undefined ? args[++index] : inline;
    if (value === undefined || value === "" || (inline === undefined && value.startsWith("-"))) {
      throw inputError(`Missing value for ${option}`);
    }
    return value;
  };
  while (index < args.length) {
    const token = String(args[index] ?? "");
    const equals = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = equals === -1 ? token : token.slice(0, equals);
    const inline = equals === -1 ? undefined : token.slice(equals + 1);
    if (token === "--help" || token === "-h") {
      parsed.help = true;
      index += 1;
      continue;
    }
    if (token === "--json") {
      parsed.json = true;
      index += 1;
      continue;
    }
    if (name === "--top") {
      const raw = takeValue(inline, "--top");
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < 1) {
        throw inputError(`Invalid --top value: ${raw}`);
      }
      parsed.top = value;
      index += 1;
      continue;
    }
    const optionMap = {
      "--baseline": ["baseline", null],
      "--base": ["baseline", null],
      "--candidate": ["candidate", null],
      "--alternative": ["candidate", null],
      "--proposed": ["candidate", null],
      "--baseline-model": ["baselineMetadata", "model"],
      "--baseline-harness-version": ["baselineMetadata", "harnessVersion"],
      "--candidate-model": ["candidateMetadata", "model"],
      "--candidate-harness-version": ["candidateMetadata", "harnessVersion"],
    };
    if (Object.hasOwn(optionMap, name)) {
      const [field, nested] = optionMap[name];
      const value = takeValue(inline, name);
      if (nested) parsed[field][nested] = value;
      else {
        if (parsed[field] !== null) throw inputError(`Duplicate ${name} option`);
        parsed[field] = value;
      }
      index += 1;
      continue;
    }
    if (token.startsWith("-")) {
      throw inputError(`Unknown evaluate option: ${token}`);
    }
    positional.push(token);
    index += 1;
  }
  if (parsed.help) return parsed;
  for (const value of positional) {
    if (parsed.baseline === null) parsed.baseline = value;
    else if (parsed.candidate === null) parsed.candidate = value;
    else throw inputError(`Unknown evaluate argument: ${value}`);
  }
  if (!parsed.baseline) throw inputError("Missing baseline file");
  if (!parsed.candidate) throw inputError("Missing candidate file");
  return parsed;
}

function summarizeTasks(candidate, taskIds) {
  let resolved = 0;
  let totalApiCalls = 0;
  let knownCostUsd = 0;
  let unknownCostTasks = 0;
  let normalizedLegacyCostTasks = 0;
  const categories = Object.create(null);
  for (const taskId of taskIds) {
    const result = candidate.instances[taskId];
    if (result.resolved) resolved += 1;
    totalApiCalls += result.apiCalls;
    if (result.cost === null) unknownCostTasks += 1;
    else knownCostUsd += result.cost;
    if (result.normalizedLegacyCost) normalizedLegacyCostTasks += 1;
    const category = result.category ?? "uncategorized";
    if (categories[category] === undefined) {
      categories[category] = { resolved: 0, tasks: 0 };
    }
    categories[category].tasks += 1;
    if (result.resolved) categories[category].resolved += 1;
  }
  const tasks = taskIds.length;
  const roundedKnownCostUsd = roundCost(knownCostUsd);
  return {
    byCategory: categories,
    knownCostUsd: roundedKnownCostUsd,
    normalizedLegacyCostTasks,
    resolutionRate: tasks === 0 ? null : resolved / tasks,
    resolved,
    tasks,
    totalApiCalls,
    totalCostUsd: unknownCostTasks === 0 ? roundedKnownCostUsd : null,
    unknownCostTasks,
    unresolved: tasks - resolved,
  };
}

function taskDetail(candidate, taskId) {
  const result = candidate.instances[taskId];
  return {
    apiCalls: result.apiCalls,
    ...(result.accepted !== undefined && { accepted: result.accepted }),
    category: result.category,
    ...(result.completed !== undefined && { completed: result.completed }),
    costUsd: result.cost,
    normalizedLegacyCost: result.normalizedLegacyCost,
    resolved: result.resolved,
    ...(result.verified !== undefined && { verified: result.verified }),
  };
}

function compareTaskId(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function selectTopTasks(candidate, matched, limit) {
  return [...matched]
    .sort(
      (left, right) =>
        candidate.instances[right].apiCalls - candidate.instances[left].apiCalls ||
        compareTaskId(left, right),
    )
    .slice(0, limit);
}

function simulateRetry(first, firstLabel, replacement, replacementLabel, matched, limit, coverage) {
  const selectedIds = selectTopTasks(first, matched, limit);
  const selected = new Set(selectedIds);
  const details = new Map();
  const gains = [];
  const losses = [];
  let resolved = 0;
  let totalApiCalls = 0;
  let knownCostUsd = 0;
  let unknownCostTasks = 0;
  for (const taskId of matched) {
    const firstResult = first.instances[taskId];
    const replacementResult = replacement.instances[taskId];
    const isRetried = selected.has(taskId);
    const attempts = isRetried ? [firstResult, replacementResult] : [firstResult];
    const outcome = isRetried ? replacementResult.resolved : firstResult.resolved;
    if (outcome) resolved += 1;
    const apiCalls = attempts.reduce((sum, item) => sum + item.apiCalls, 0);
    totalApiCalls += apiCalls;
    const costKnown = attempts.every((item) => item.cost !== null);
    const costUsd = costKnown
      ? roundCost(attempts.reduce((sum, item) => sum + item.cost, 0))
      : null;
    if (costKnown) knownCostUsd += costUsd;
    else unknownCostTasks += 1;
    if (!isRetried) continue;
    if (!firstResult.resolved && replacementResult.resolved) gains.push(taskId);
    if (firstResult.resolved && !replacementResult.resolved) losses.push(taskId);
    details.set(taskId, {
      category: firstResult.category ?? replacementResult.category ?? null,
      costKnown,
      firstCallApiCalls: firstResult.apiCalls,
      firstCostUsd: firstResult.cost,
      firstResolved: firstResult.resolved,
      replacement: {
        apiCalls: replacementResult.apiCalls,
        costUsd: replacementResult.cost,
        resolved: replacementResult.resolved,
      },
      resolved: outcome,
      retried: isRetried,
      taskId,
      totalApiCalls: apiCalls,
      totalCostUsd: costUsd,
    });
  }
  const roundedKnownCostUsd = roundCost(knownCostUsd);
  return {
    first: { model: first.model, harnessVersion: first.harnessVersion, label: firstLabel },
    firstOnly: summarizeTasks(first, matched),
    gains,
    knownCostUsd: roundedKnownCostUsd,
    losses,
    missingCoverage: {
      ...coverage,
      count: coverage.missingFromBaseline.length + coverage.missingFromCandidate.length,
      note: "Unmatched task IDs are reported, not simulated as failures.",
    },
    order: [firstLabel, replacementLabel],
    replacement: {
      model: replacement.model,
      harnessVersion: replacement.harnessVersion,
      label: replacementLabel,
    },
    resolved,
    resolutionRate: matched.length === 0 ? null : resolved / matched.length,
    retries: selectedIds.length,
    retryAndReplace: true,
    tasks: matched.length,
    topTasks: selectedIds.map((taskId) => details.get(taskId)),
    totalApiCalls,
    totalCostUsd: unknownCostTasks === 0 ? roundedKnownCostUsd : null,
    unknownCostTasks,
  };
}

/** Evaluate two normalized candidates on matched task IDs. */
export function evaluateEvidence(baseline, candidate, { top = DEFAULT_TOP } = {}) {
  if (!Number.isSafeInteger(top) || top < 1) throw inputError(`Invalid top value: ${top}`);
  if (baseline.harnessVersion !== candidate.harnessVersion) {
    throw inputError(
      `Mismatched harness versions: baseline ${baseline.harnessVersion} vs candidate ${candidate.harnessVersion}`,
    );
  }
  if (baseline.model === candidate.model && baseline.harnessVersion === candidate.harnessVersion) {
    throw inputError("Misleading comparison: both candidates describe the same model and harness");
  }
  const baselineIds = Object.keys(baseline.instances).sort((left, right) =>
    left.localeCompare(right),
  );
  const candidateIds = Object.keys(candidate.instances).sort((left, right) =>
    left.localeCompare(right),
  );
  const baselineSet = new Set(baselineIds);
  const candidateSet = new Set(candidateIds);
  const matched = baselineIds.filter((taskId) => candidateSet.has(taskId));
  if (matched.length === 0) {
    throw inputError("Misleading comparison: candidates share no matched task IDs");
  }
  const missingFromBaseline = candidateIds.filter((taskId) => !baselineSet.has(taskId));
  const missingFromCandidate = baselineIds.filter((taskId) => !candidateSet.has(taskId));

  const baselineSummary = summarizeTasks(baseline, matched);
  const candidateSummary = summarizeTasks(candidate, matched);
  const baselineOnly = [];
  const candidateOnly = [];
  const bothResolved = [];
  const neitherResolved = [];
  let pairedKnownCostTasks = 0;
  let pairedBaselineCostUsd = 0;
  let pairedCandidateCostUsd = 0;
  for (const taskId of matched) {
    const left = baseline.instances[taskId];
    const right = candidate.instances[taskId];
    if (left.resolved && right.resolved) bothResolved.push(taskId);
    else if (left.resolved) baselineOnly.push(taskId);
    else if (right.resolved) candidateOnly.push(taskId);
    else neitherResolved.push(taskId);
    if (left.cost === null || right.cost === null) {
      continue;
    }

    pairedKnownCostTasks += 1;
    pairedBaselineCostUsd += left.cost;
    pairedCandidateCostUsd += right.cost;
  }
  const isPairedComplete = pairedKnownCostTasks === matched.length;
  const unionResolved = bothResolved.length + baselineOnly.length + candidateOnly.length;
  const regressions = baselineOnly.map((taskId) => {
    const left = baseline.instances[taskId];
    const right = candidate.instances[taskId];
    return {
      baseline: taskDetail(baseline, taskId),
      candidate: taskDetail(candidate, taskId),
      category: left.category ?? right.category ?? null,
      taskId,
    };
  });
  const improvements = candidateOnly.map((taskId) => ({
    baseline: taskDetail(baseline, taskId),
    candidate: taskDetail(candidate, taskId),
    category: baseline.instances[taskId].category ?? candidate.instances[taskId].category ?? null,
    taskId,
  }));
  const coverage = {
    baselineTasks: baselineIds.length,
    candidateTasks: candidateIds.length,
    matchedTasks: matched.length,
    missingFromBaseline,
    missingFromCandidate,
  };
  const baselineFirst = simulateRetry(
    baseline,
    "baseline",
    candidate,
    "candidate",
    matched,
    top,
    coverage,
  );
  const candidateFirst = simulateRetry(
    candidate,
    "candidate",
    baseline,
    "baseline",
    matched,
    top,
    coverage,
  );
  return {
    action: "evaluate",
    baseline: {
      harnessVersion: baseline.harnessVersion,
      model: baseline.model,
      ...baselineSummary,
    },
    candidate: {
      harnessVersion: candidate.harnessVersion,
      model: candidate.model,
      ...candidateSummary,
    },
    comparison: {
      matchedTasks: matched.length,
      resolutionDelta: candidateSummary.resolved - baselineSummary.resolved,
      resolutionRateDelta:
        candidateSummary.resolutionRate === null || baselineSummary.resolutionRate === null
          ? null
          : candidateSummary.resolutionRate - baselineSummary.resolutionRate,
      regressions,
      improvements,
    },
    complementarity: {
      baselineOnlyResolved: baselineOnly,
      bothResolved: bothResolved,
      candidateOnlyResolved: candidateOnly,
      neitherResolved: neitherResolved,
      unionResolved,
      unionResolutionRate: unionResolved / matched.length,
    },
    cost: {
      pairedKnownCostTasks,
      pairedUnknownCostTasks: matched.length - pairedKnownCostTasks,
      baselineTotalUsd: isPairedComplete ? roundCost(pairedBaselineCostUsd) : null,
      candidateTotalUsd: isPairedComplete ? roundCost(pairedCandidateCostUsd) : null,
      knownBaselineCostUsd: roundCost(pairedBaselineCostUsd),
      knownCandidateCostUsd: roundCost(pairedCandidateCostUsd),
      deltaUsd: isPairedComplete ? roundCost(pairedCandidateCostUsd - pairedBaselineCostUsd) : null,
      deltaComplete: isPairedComplete,
    },
    coverage,
    exitCode: 0,
    retrospective: {
      topN: top,
      ordering: "first-call-api-calls-desc-task-id",
      retryAndReplace: {
        baselineFirst,
        candidateFirst,
      },
    },
    schema: EVALUATE_SCHEMA,
    uncertainty: {
      discordantPairs: improvements.length + regressions.length,
      improvements: improvements.length,
      regressions: regressions.length,
      costComplete: isPairedComplete,
      pairedUnknownCostTasks: matched.length - pairedKnownCostTasks,
    },
  };
}

function formatIdList(ids) {
  return ids.length === 0 ? "" : ` [${ids.join(", ")}]`;
}

export function formatEvaluateReport(report) {
  const lines = [
    "Orkest Route Evaluation (local evidence, no policy change)",
    `Baseline: ${report.baseline.model} @ ${report.baseline.harnessVersion} — ${report.baseline.resolved}/${report.baseline.tasks} resolved (${formatRate(report.baseline.resolutionRate)}), calls ${report.baseline.totalApiCalls}, cost ${formatTotalUsd(report.baseline.totalCostUsd, report.baseline.knownCostUsd, report.baseline.unknownCostTasks)}`,
    `Candidate: ${report.candidate.model} @ ${report.candidate.harnessVersion} — ${report.candidate.resolved}/${report.candidate.tasks} resolved (${formatRate(report.candidate.resolutionRate)}), calls ${report.candidate.totalApiCalls}, cost ${formatTotalUsd(report.candidate.totalCostUsd, report.candidate.knownCostUsd, report.candidate.unknownCostTasks)}`,
    `Matched tasks: ${report.comparison.matchedTasks} · resolution delta ${report.comparison.resolutionDelta >= 0 ? "+" : ""}${report.comparison.resolutionDelta}`,
    `Paired regressions: ${report.comparison.regressions.length}`,
  ];
  for (const regression of report.comparison.regressions) {
    lines.push(
      `  - ${regression.taskId}${regression.category ? ` [${regression.category}]` : ""}: baseline resolved (${formatUsd(regression.baseline.costUsd)}), candidate unresolved (${formatUsd(regression.candidate.costUsd)})`,
    );
  }
  lines.push(`Paired improvements: ${report.comparison.improvements.length}`);
  for (const improvement of report.comparison.improvements) {
    lines.push(
      `  - ${improvement.taskId}${improvement.category ? ` [${improvement.category}]` : ""}: baseline unresolved, candidate resolved`,
    );
  }
  const { cost } = report;
  lines.push(
    "Complementarity:",
    `  union resolved ${report.complementarity.unionResolved}/${report.comparison.matchedTasks} (${formatRate(report.complementarity.unionResolutionRate)}) · both ${report.complementarity.bothResolved.length} · baseline-only ${report.complementarity.baselineOnlyResolved.length} · candidate-only ${report.complementarity.candidateOnlyResolved.length} · neither ${report.complementarity.neitherResolved.length}`,
    `Missing coverage: ${report.coverage.missingFromBaseline.length} missing from baseline${formatIdList(report.coverage.missingFromBaseline)}; ${report.coverage.missingFromCandidate.length} missing from candidate${formatIdList(report.coverage.missingFromCandidate)}`,
    `Paired cost: baseline ${formatTotalUsd(cost.baselineTotalUsd, cost.knownBaselineCostUsd, cost.pairedUnknownCostTasks)}, candidate ${formatTotalUsd(cost.candidateTotalUsd, cost.knownCandidateCostUsd, cost.pairedUnknownCostTasks)}, delta ${formatUsd(cost.deltaUsd)}`,
    `Uncertainty: discordant ${report.uncertainty.discordantPairs}, improvements ${report.uncertainty.improvements}, regressions ${report.uncertainty.regressions}${report.uncertainty.costComplete ? "" : ", incomplete cost coverage"}`,
    `Retrospective retry-and-replace (top ${report.retrospective.topN} by first-call api_calls descending, task ID ties):`,
  );
  const strategies = [
    report.retrospective.retryAndReplace.baselineFirst,
    report.retrospective.retryAndReplace.candidateFirst,
  ];
  for (const strategy of strategies) {
    lines.push(
      `  ${strategy.order.join(" -> ")}: resolved ${strategy.resolved}/${strategy.tasks} (${formatRate(strategy.resolutionRate)}), retries ${strategy.retries}, gains ${strategy.gains.length}${formatIdList(strategy.gains)}, losses ${strategy.losses.length}${formatIdList(strategy.losses)}, calls ${strategy.totalApiCalls}, summed cost ${formatTotalUsd(strategy.totalCostUsd, strategy.knownCostUsd, strategy.unknownCostTasks)}, missing coverage ${strategy.missingCoverage.count}`,
    );
    for (const task of strategy.topTasks) {
      lines.push(
        `    - ${task.taskId}: first calls ${task.firstCallApiCalls} (${formatUsd(task.firstCostUsd)}), ${task.firstResolved ? "resolved" : "unresolved"}; retry calls ${task.replacement.apiCalls} (${formatUsd(task.replacement.costUsd)}), ${task.replacement.resolved ? "resolved" : "unresolved"}; total calls ${task.totalApiCalls}, total cost ${task.costKnown ? formatUsd(task.totalCostUsd) : "unknown"}; final ${task.resolved ? "resolved" : "unresolved"}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/** CLI entry point for `ork evaluate`; the bin layer wires it to argv/stdout. */
export async function evaluateCommand(argv = [], { stdout = process.stdout } = {}) {
  const parsed = parseEvaluateArgs(argv);
  if (parsed.help) {
    if (stdout?.write) stdout.write(EVALUATE_HELP);
    return { action: "evaluate", exitCode: 0, help: true, schema: EVALUATE_SCHEMA };
  }
  const baseline = loadCandidate(parsed.baseline, "baseline", parsed.baselineMetadata);
  const candidate = loadCandidate(parsed.candidate, "candidate", parsed.candidateMetadata);
  const report = evaluateEvidence(baseline, candidate, { top: parsed.top });
  if (stdout?.write) {
    stdout.write(
      parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatEvaluateReport(report),
    );
  }
  return report;
}

export default evaluateCommand;

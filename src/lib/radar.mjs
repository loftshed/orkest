/**
 * @module radar
 *
 * Model Release Radar (`ork radar`): Compares live model catalogs from
 * supported harnesses (`claude`, `codex`, `agy`, `opencode`) against
 * `models-seen.json` and external scoreboard priors (`benchmarks.prior.json`),
 * resolves moving targets via `prior.family` and `families.json`, surfaces
 * catalog/family drift, and merges `DEGRADED` silent-nerf warnings from `telemetry.py`.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs, promisify } from "node:util";

import {
  auditCatalogDrift,
  knownEngines,
  loadFamiliesSchema,
  modelMatchesFamilySelector,
  nativeEngineForModel,
} from "./families-schema.mjs";
import {
  catalogRefreshReason,
  resolveExecutableOnPath,
  writeJsonAtomic,
  writePublicTariffCache,
} from "./model-catalog-sync.mjs";
import { shouldUseColor } from "./monitor/render.mjs";
import { cacheHome } from "./runtime-paths.mjs";
import { glyphSet, glyphTier, renderPanel, renderTable, tone, wrapText } from "./tui-box.mjs";

const execFileAsync = promisify(execFile);

export const DEFAULT_PRIORS_PATH = path.resolve(
  import.meta.dirname,
  "../../references/benchmarks.prior.json",
);

const TELEMETRY_SCRIPT_PATH = path.resolve(import.meta.dirname, "../../src/py/telemetry.py");

const RUN_AGENT_SCRIPT_PATH = path.resolve(import.meta.dirname, "../../src/py/run_agent.py");

const SEEN_SCHEMA = "orkest.models-seen.v1";

const METRIC_COLUMNS = Object.freeze([
  { key: "terminal_bench_4_1", label: "TB4.1" },
  { key: "deepswe_v1_1", label: "DeepSWE" },
  { key: "osworld_2_1", label: "OSW2.1" },
  { key: "frontier_swe_2", label: "FSWE2" },
  { key: "swe_bench_verified", label: "SWE" },
  { key: "livecodebench", label: "LCB" },
  { key: "aider_polyglot", label: "Aider" },
]);

export const RADAR_HELP = `ork radar [status|diff|priors|ack|sync] [--refresh] [--ack] [--json] [--line] [--priors <path>] [--runs-dir <dir>] [--width 120]
`;

function numericMetric(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function compareNullableDesc(left, right) {
  const a = numericMetric(left);
  const b = numericMetric(right);
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function formatPercentMetric(value) {
  const num = numericMetric(value);
  return num === null ? "—" : `${(num * 100).toFixed(1)}%`;
}

export function detectInstalledEngines(env = process.env) {
  const pathDirs = String(env?.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const harnesses = [...knownEngines(loadFamiliesSchema())];
  return harnesses.filter((engine) => pathDirs.some((dir) => existsSync(path.join(dir, engine))));
}

function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function mapModelArray(items) {
  return items
    .map((item) => {
      if (typeof item === "string") {
        return { id: item };
      }
      if (item && typeof item === "object" && typeof item.id === "string") {
        return { ...item };
      }
      if (item && typeof item === "object" && typeof item.model === "string") {
        return {
          ...item,
          id: item.model,
        };
      }
      return null;
    })
    .filter(Boolean);
}

function flatModels(catalog) {
  if (!catalog) return [];
  if (Array.isArray(catalog)) return mapModelArray(catalog);
  if (typeof catalog === "object") {
    if (Array.isArray(catalog.models)) return mapModelArray(catalog.models);
    if (Array.isArray(catalog.data)) return mapModelArray(catalog.data);
    if (catalog.models && typeof catalog.models === "object") {
      return Object.entries(catalog.models).map(([id, info]) => ({
        ...(typeof info === "object" && info !== null && info),
        id,
      }));
    }
    return Object.entries(catalog)
      .filter(
        ([key]) =>
          key !== "schema" &&
          key !== "updated_at" &&
          key !== "generated_at" &&
          key !== "acknowledged_at",
      )
      .map(([id, info]) => ({
        ...(typeof info === "object" && info !== null && info),
        id,
      }));
  }
  return [];
}

// A model ID is only unique within a harness profile. Never infer a profile from
// a model name, a prior or a legacy unscoped acknowledgement.
function identity({ engine, profile_scope: scope, id }) {
  return JSON.stringify([engine ?? null, scope ?? null, id]);
}

function catalogSnapshot(catalog, { source = "live", observedAt } = {}) {
  const scopes = new Map();
  const entries = [];
  const slots = catalog?.platforms;
  function add(scope, rows, info = {}) {
    const key = identity(scope);
    if (scopes.has(key)) {
      scopes.get(key).status = "partial";
      return;
    }
    const hidden = new Set();
    const retired = new Map();
    let status = source;
    const at = info.discovered_at ?? catalog?.generated_at ?? observedAt;
    if ((info.status && info.status !== "live") || info.error || rows.length === 0) {
      scopes.set(key, { ...scope, at, status: "unknown", hidden, retired });
      return;
    }
    if (
      info.partial ||
      info.complete === false ||
      info.has_more ||
      info.next_cursor ||
      info.nextCursor ||
      info.next_page_token
    )
      status = "partial";
    else if (info.cache?.status === "hit" && source === "live") status = "cached";
    for (const row of rows) {
      if (
        !row.id ||
        /\s/u.test(row.id) ||
        (row.engine && row.engine !== scope.engine) ||
        (row.profile_scope && row.profile_scope !== scope.profile_scope)
      ) {
        status = "partial";
        continue;
      }
      if (
        row.status === "retired" &&
        typeof row.retirement_source === "string" &&
        row.retirement_source.trim()
      )
        retired.set(row.id, row.retirement_source);
      else if (row.hidden || row.restricted || row.status === "retired") hidden.add(row.id);
      else entries.push({ ...row, ...scope });
    }
    if (status === "live" && hidden.size === rows.length) status = "restricted";
    scopes.set(key, { ...scope, at, status, hidden, retired });
  }
  if (slots) {
    for (const [name, slot] of Object.entries(slots)) {
      const inner = slot?.catalog ?? slot;
      const engine = inner?.engine ?? (Array.isArray(slots) ? null : name);
      if (!engine || !inner) continue;
      const scope = inner.profile_scope ?? slot.profile_scope;
      const items = Array.isArray(inner.models) ? inner.models : [];
      const rows = mapModelArray(items);
      add({ engine, ...(scope && { profile_scope: scope }) }, rows, {
        ...inner,
        discovered_at:
          inner.discovered_at ??
          (Number.isFinite(slot.cached_at_epoch)
            ? new Date(slot.cached_at_epoch * 1000).toJSON()
            : undefined),
        partial:
          catalog.partial ||
          catalog.complete === false ||
          inner.partial ||
          rows.length !== items.length ||
          inner.status !== "live" ||
          (!Array.isArray(slots) && engine !== name) ||
          (slot.profile_scope && slot.profile_scope !== scope),
      });
    }
  } else {
    const models = flatModels(catalog).map((row) => ({
      ...(catalog.engine && { engine: catalog.engine }),
      ...(catalog.profile_scope && { profile_scope: catalog.profile_scope }),
      ...row,
    }));
    const groups = Map.groupBy(models, ({ engine, profile_scope }) =>
      identity({ engine, profile_scope }),
    );
    for (const rows of groups.values()) {
      const { engine, profile_scope } = rows[0];
      const raw = Array.isArray(catalog) ? catalog : (catalog.models ?? catalog.data);
      add(
        { ...(engine && { engine }), ...(profile_scope && { profile_scope }) },
        rows,
        Array.isArray(raw) && raw.length !== models.length ? { partial: true } : catalog,
      );
    }
  }
  return { entries, scopes };
}

export function extractModelList(catalog) {
  return catalogSnapshot(catalog).entries;
}

function reconcileSeen(snapshot, previous, { ack = false, now = Date.now() } = {}) {
  const baseline = previous?.platforms ? extractModelList(previous) : flatModels(previous);
  const seen = new Map(baseline.map((row) => [identity(row), row]));
  const visible = new Set(snapshot.entries.map(identity));
  const observations = [];
  let isAcknowledged = false;
  let isChanged = false;
  if (ack) {
    for (const entry of snapshot.entries) {
      const { engine, profile_scope, id, composite, family_stem, vendor } = entry;
      const slot = snapshot.scopes.get(identity({ engine, profile_scope }));
      if (slot.status !== "live" || !(Date.parse(slot.at) <= now)) continue;
      isAcknowledged = true;
      // A positive sighting can replace the old unscoped key. Absence cannot.
      if (engine) seen.delete(identity({ id }));
      if (profile_scope) seen.delete(identity({ engine, id }));
      if (!seen.has(identity(entry)))
        seen.set(identity(entry), { engine, profile_scope, id, composite, family_stem, vendor });
    }
  }
  // A sourced retirement can be the first observation in a new profile.
  // Keep legacy identities separate. Never infer ownership from a matching name.
  for (const slot of snapshot.scopes.values()) {
    if (slot.status !== "live" || !(Date.parse(slot.at) <= now)) continue;
    for (const id of slot.retired.keys()) {
      const row = { engine: slot.engine, profile_scope: slot.profile_scope, id };
      const key = identity(row);
      if (visible.has(key) || slot.hidden.has(id)) continue;
      if (!seen.has(key)) seen.set(key, row);
      if (ack) isAcknowledged = true;
    }
  }
  for (const [key, row] of seen) {
    const { engine, profile_scope, id } = row;
    const slot = snapshot.scopes.get(identity({ engine, profile_scope }));
    const at = Date.parse(slot?.at);
    const isFresh = slot?.status === "live" && Number.isFinite(at) && at <= now;
    const isPresent = visible.has(key);
    const restricted = slot?.hidden.has(id);
    // Re-reading a snapshot must not turn one absence into two. A successful
    // observation is scoped to the provider's actual discovery time.
    if (isFresh && !restricted && (!row.checked_at || at > Date.parse(row.checked_at))) {
      const next = { ...row, checked_at: slot.at };
      if (isPresent) {
        next.last_seen_at = slot.at;
        next.misses = 0;
        delete next.retired_at;
        delete next.retirement_source;
      } else if (slot.retired.has(id)) {
        next.retired_at = slot.at;
        next.retirement_source = slot.retired.get(id);
      } else next.misses = Math.min(2, (row.misses || 0) + 1);
      seen.set(key, next);
      isChanged = true;
    }
    if (isPresent) continue;
    const record = seen.get(key);
    let status = "unknown";
    if (record.retired_at) status = "retired";
    else if (restricted) status = "restricted";
    else if ((isFresh || slot?.status === "cached") && record.misses >= 2) status = "missing";
    observations.push({
      engine,
      profile_scope,
      id,
      status,
      last_seen_at: record.last_seen_at,
      checked_at: record.checked_at,
      retirement_source: record.retirement_source,
    });
  }
  return { acknowledged: isAcknowledged, changed: isChanged, seen, observations };
}

export function loadBenchmarkPriors(priorsPath = DEFAULT_PRIORS_PATH) {
  const raw = readFileSync(priorsPath, "utf8");
  const parsed = JSON.parse(raw);
  if (
    !parsed ||
    !["orkest.benchmarks.prior.v1", "orkest.benchmarks.prior.v2"].includes(parsed.schema) ||
    typeof parsed.models !== "object"
  ) {
    throw new Error(`Invalid benchmark priors file: ${priorsPath}`);
  }
  return parsed;
}

function isCatalogMissingOrStale(cache, file, env) {
  if (!cache?.platforms) return true;
  const slots = Array.isArray(cache.platforms)
    ? cache.platforms.map((catalog) => ({
        catalog,
        cached_at_epoch:
          (Date.parse(catalog?.discovered_at ?? cache.generated_at) || statSync(file).mtimeMs) /
          1000,
      }))
    : Object.values(cache.platforms);
  const now = Date.now();
  const live = slots.filter((slot) => (slot?.catalog ?? slot)?.status === "live");
  return (
    live.length === 0 ||
    live.some((slot) => {
      const engine = (slot.catalog ?? slot).engine;
      const binary = engine ? resolveExecutableOnPath(engine, env) : null;
      return (slot.executable_path && !binary) || catalogRefreshReason(slot, binary, now);
    })
  );
}

async function refreshModelsCatalog({ cacheDir, env = process.env, refresh = false, execFn } = {}) {
  const args = [
    RUN_AGENT_SCRIPT_PATH,
    "models",
    "--include-hidden",
    "--engine",
    "codex",
    "--engine",
    "agy",
    "--engine",
    "opencode",
    "--engine",
    "claude",
    "--format",
    "json",
  ];
  if (refresh) args.push("--refresh");
  const childEnv = cacheDir
    ? { ...env, ORCHESTRATE_HOME: cacheDir, AGENT_EXECUTOR_HOME: cacheDir }
    : env;
  if (execFn) {
    return execFn(args, { env: childEnv });
  }
  const { stdout } = await execFileAsync("python3", args, { env: childEnv });
  return JSON.parse(stdout);
}

function resolvePriorMatch(entry, priorsMap, schema, resolvedSelectors = {}) {
  if (
    Object.hasOwn(priorsMap, entry.id) &&
    (!entry.engine || !priorsMap[entry.id]?.engine || priorsMap[entry.id].engine === entry.engine)
  ) {
    return { matchedBy: "exact", prior: priorsMap[entry.id], priorId: entry.id };
  }
  const entryEngine =
    entry.engine && entry.engine !== "unknown"
      ? entry.engine
      : nativeEngineForModel(entry.id, schema);
  const candidates = [];
  for (const [priorId, info] of Object.entries(priorsMap)) {
    if (!info?.family) continue;
    if (entryEngine && info.engine && info.engine !== entryEngine) continue;
    const isResolvedPrimary = resolvedSelectors[info.family] === entry.id;
    if (isResolvedPrimary || modelMatchesFamilySelector(entry.id, info.family, schema)) {
      candidates.push({
        isResolvedPrimary,
        prior: info,
        priorId,
        score: numericMetric(info.composite_prior),
      });
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (a.isResolvedPrimary !== b.isResolvedPrimary) return a.isResolvedPrimary ? -1 : 1;
    return compareNullableDesc(a.score, b.score);
  });
  return {
    matchedBy: "family",
    prior: candidates[0].prior,
    priorId: candidates[0].priorId,
  };
}

export function diffCatalogAgainstSeen(
  liveCatalog = [],
  seenCatalog = [],
  priors = loadBenchmarkPriors(),
  options = {},
) {
  const schema = options.schema || loadFamiliesSchema();
  const priorsMap =
    priors && typeof priors.models === "object" && !Array.isArray(priors.models)
      ? priors.models
      : priors || {};
  const snapshot = options.snapshot ?? catalogSnapshot(liveCatalog);
  const liveEntries = snapshot.entries;
  const { seen, observations } = options.reconciled ?? reconcileSeen(snapshot, seenCatalog);

  const audit = options.audit || auditCatalogDrift(liveEntries, schema);
  const resolvedSelectors = audit?.resolved_selectors || {};

  let telemetryGroups = [];
  if (Array.isArray(options?.telemetry?.groups)) {
    telemetryGroups = options.telemetry.groups;
  } else if (Array.isArray(options?.groups)) {
    telemetryGroups = options.groups;
  }

  const newModels = [];
  const models = [];
  const alerts = [];
  const alertedGroups = new Set();

  for (const entry of liveEntries) {
    const { id } = entry;
    const match = resolvePriorMatch(entry, priorsMap, schema, resolvedSelectors);
    // An exact public prior supplies a score, not evidence of access on a profile.
    const isNew =
      !seen.has(identity(entry)) && (Boolean(entry.profile_scope) || match?.matchedBy !== "exact");
    if (isNew) newModels.push(id);
    const prior = match?.prior || null;
    const matchingGroups = telemetryGroups.filter(
      (group) =>
        group &&
        (!group.engine || !entry.engine || group.engine === entry.engine) &&
        (entry.profile_scope ?? null) === (group.profile_scope ?? null) &&
        (group.model === id ||
          (Array.isArray(group.requested_models) && group.requested_models.includes(id)) ||
          (prior?.family &&
            Array.isArray(group.requested_models) &&
            group.requested_models.includes(prior.family))),
    );
    const degradedGroup = matchingGroups.find((group) => group.degraded === true);
    let health = "unknown";
    if (degradedGroup) health = "degraded";
    else if (matchingGroups.some((group) => group.degraded === false && group.quality_runs > 0))
      health = "healthy";
    const degradationDrop = degradedGroup ? degradedGroup.degradation_drop : 0;
    if (degradedGroup) {
      alertedGroups.add(degradedGroup);
      alerts.push({
        archetype: degradedGroup.task_archetype,
        degradation_drop: degradationDrop,
        engine: degradedGroup.engine,
        profile_scope: degradedGroup.profile_scope,
        model: id,
        rolling_14d_runs: degradedGroup.rolling_14d_runs,
        rolling_14d_success_rate: degradedGroup.rolling_14d_success_rate,
        status: "DEGRADED",
      });
    }
    let status = "tracked";
    if (isNew) status = "new";
    models.push({
      degradation_drop: degradationDrop,
      engine: entry.engine || prior?.engine || nativeEngineForModel(id, schema) || "unknown",
      ...(entry.profile_scope && { profile_scope: entry.profile_scope }),
      family: prior?.family || null,
      health,
      id,
      prior,
      priorId: match?.priorId || null,
      priorMatch: match?.matchedBy || null,
      status,
    });
  }

  for (const group of telemetryGroups) {
    if (!group || group.degraded !== true || alertedGroups.has(group)) continue;
    const hasAlert = alerts.some(
      (alert) =>
        alert.model === group.model &&
        alert.archetype === group.task_archetype &&
        alert.engine === group.engine &&
        alert.profile_scope === group.profile_scope,
    );
    if (!hasAlert) {
      alerts.push({
        archetype: group.task_archetype,
        degradation_drop: group.degradation_drop ?? 0,
        engine: group.engine,
        profile_scope: group.profile_scope,
        model: group.model,
        rolling_14d_runs: group.rolling_14d_runs,
        rolling_14d_success_rate: group.rolling_14d_success_rate,
        status: "DEGRADED",
      });
    }
  }

  const idsWith = (status) =>
    observations.filter((row) => row.status === status).map((row) => row.id);
  const deprecatedModels = idsWith("retired");

  return {
    alerts,
    audit,
    deprecatedModels,
    missingModels: idsWith("missing"),
    observations,
    scopes: snapshot.scopes
      .values()
      .map(({ engine, profile_scope, status, at }) => ({
        engine,
        profile_scope,
        status,
        at,
      }))
      .toArray(),
    models,
    newModels,
  };
}

export async function summarizeTelemetry(runsDir) {
  const targetDir = runsDir || path.join(cacheHome(), "runs-v1");
  if (!existsSync(targetDir)) {
    return { groups: [], runs: 0, schema: "agent-executor.telemetry.v1", skipped_results: 0 };
  }
  const { stdout } = await execFileAsync("python3", [
    TELEMETRY_SCRIPT_PATH,
    "summarize",
    "--runs-dir",
    targetDir,
  ]);
  return JSON.parse(stdout);
}

function buildArchetypePriors(priors) {
  const byArchetype = new Map();
  const modelEntries = Object.entries(priors.models || {});
  for (const [id, info] of modelEntries) {
    const strengths = info?.strengths || [];
    for (const archetype of strengths) {
      const current = byArchetype.get(archetype) || [];
      const row = {
        composite_prior: numericMetric(info.composite_prior),
        engine: info.engine,
        family: info.family,
        id,
      };
      for (const spec of METRIC_COLUMNS) {
        if (Object.hasOwn(info, spec.key)) {
          row[spec.key] = numericMetric(info[spec.key]);
        }
      }
      current.push(row);
      byArchetype.set(archetype, current);
    }
  }
  const result = {};
  for (const [archetype, list] of byArchetype) {
    list.sort((left, right) => compareNullableDesc(left.composite_prior, right.composite_prior));
    result[archetype] = list;
  }
  return result;
}

function activeMetricColumns(priorsModels) {
  const entries = Object.values(priorsModels || {});
  const present = METRIC_COLUMNS.filter((spec) =>
    entries.some((info) => info && Object.hasOwn(info, spec.key) && info[spec.key] !== undefined),
  );
  if (present.length > 0) return present;
  return METRIC_COLUMNS.filter((spec) =>
    ["swe_bench_verified", "livecodebench", "aider_polyglot"].includes(spec.key),
  );
}

function formatRadarLine(report) {
  const audit = report.audit || {};
  const unresolvedCount = audit.unresolved_tiers?.length || 0;
  const unmappedCount = audit.unmapped_models?.length || 0;
  let ackTag = "";
  if (report.ackRequested) ackTag = report.acknowledged ? " acked" : " ack skipped";
  return `radar: tracked=${report.diff.models.length} new=${report.diff.newModels.length} deprecated=${report.diff.deprecatedModels.length} missing=${report.diff.missingModels.length} unknown=${report.diff.observations.filter((row) => row.status === "unknown").length} alerts=${report.diff.alerts.length} unresolved=${unresolvedCount} unmapped=${unmappedCount}${ackTag}`;
}

function formatRadarText(subcommand, report, options = {}) {
  const tier = options.tier || glyphTier(options.env);
  const hasColor = Boolean(options.color);
  const width = Math.max(40, Math.min(1000, Number(options.width) || 120));
  const bodyWidth = Math.max(20, width - 6);
  const title = `Model Release Radar (${subcommand})`;

  if (subcommand === "priors") {
    const body = [tone("Archetype Priors:", "heading", hasColor)];
    const archetypeEntries = Object.entries(report.archetypes || {});
    for (const [archetype, entries] of archetypeEntries) {
      const summary = entries
        .map((item) => `${item.id} (${formatPercentMetric(item.composite_prior)})`)
        .join(", ");
      body.push(...wrapText(`  ${archetype}: ${summary}`, bodyWidth));
    }
    body.push("", tone("Model Scoreboard Priors:", "heading", hasColor));
    const modelsMap = report.priors.models || {};
    const metricCols = activeMetricColumns(modelsMap);
    const modelEntries = Object.entries(modelsMap).sort(([, a], [, b]) =>
      compareNullableDesc(a?.composite_prior, b?.composite_prior),
    );
    const tableRows = modelEntries.map(([id, info]) => [
      id,
      info.engine || "—",
      formatPercentMetric(info.composite_prior),
      ...metricCols.map((spec) => formatPercentMetric(info[spec.key])),
    ]);
    const metricWeight = metricCols.length > 0 ? 0.36 / metricCols.length : 0;
    const weights = [0.36, 0.14, 0.14, ...metricCols.map(() => metricWeight)];
    body.push(
      ...renderTable(
        ["Model", "Engine", "Composite", ...metricCols.map((spec) => spec.label)],
        tableRows,
        bodyWidth,
        {
          color: hasColor,
          tier,
          weights,
        },
      ),
    );
    return renderPanel(title, body, width, { color: hasColor, glyphs: glyphSet(tier) })
      .map((line) => line.trimEnd())
      .join("\n");
  }

  const body = [
    `Tracked models: ${report.diff.models.length} | New: ${report.diff.newModels.length} | Deprecated: ${report.diff.deprecatedModels.length}`,
  ];
  for (const { engine, status, at } of report.diff.scopes) {
    if (status === "live") continue;
    body.push(...wrapText(`${engine || "Catalog"}: ${status}${at ? " · " + at : ""}`, bodyWidth));
  }
  if (report.ackRequested && !report.acknowledged)
    body.push("No complete live catalog to acknowledge.");
  if (report.acknowledged && report.seenPath) {
    body.push(tone(`Acknowledged live catalog to ${report.seenPath}.`, "success", hasColor));
  }
  if (report.diff.newModels.length > 0) {
    body.push(
      ...wrapText(
        `${tone("New models:", "success bold", hasColor)} ${report.diff.newModels.join(", ")}`,
        bodyWidth,
      ),
    );
  }
  if (report.diff.deprecatedModels.length > 0) {
    body.push(
      ...wrapText(
        `${tone("Deprecated models:", "warning bold", hasColor)} ${report.diff.deprecatedModels.join(", ")}`,
        bodyWidth,
      ),
    );
  }
  for (const status of ["missing", "restricted", "unknown"]) {
    const rows = report.diff.observations.filter((row) => row.status === status);
    if (rows.length > 0)
      body.push(
        ...wrapText(
          `${status}: ${rows.map((row) => (row.engine ? row.engine + "/" + row.id : row.id)).join(", ")}`,
          bodyWidth,
        ),
      );
  }
  const audit = report.audit || { unresolved_tiers: [], unmapped_models: [] };
  if ((audit.unresolved_tiers?.length || 0) > 0 || (audit.unmapped_models?.length || 0) > 0) {
    body.push("", tone("Catalog & Family Drift:", "warning bold", hasColor));
    const unresolvedTiers = audit.unresolved_tiers || [];
    for (const item of unresolvedTiers) {
      body.push(
        ...wrapText(
          `  [UNRESOLVED] ${item.selector} (${item.engine}, target=${item.target}) -> None`,
          bodyWidth,
        ),
      );
    }
    const unmapped = audit.unmapped_models || [];
    for (const item of unmapped.slice(0, 10)) {
      body.push(...wrapText(`  [UNMAPPED] ${item.engine}: ${item.id}`, bodyWidth));
    }
    if (unmapped.length > 10) {
      body.push(`  ... (+${unmapped.length - 10} more unmapped live catalog IDs)`);
    }
  }
  if (report.diff.alerts.length > 0) {
    body.push("", tone("Silent-Nerf Telemetry Alerts:", "error bold", hasColor));
    for (const alert of report.diff.alerts) {
      const dropPct = ((alert.degradation_drop || 0) * 100).toFixed(1);
      body.push(
        ...wrapText(
          `  ${tone("[DEGRADED]", "error bold", hasColor)} ${alert.model} on ${alert.archetype}: 14d drop -${dropPct}% (${alert.rolling_14d_runs} runs)`,
          bodyWidth,
        ),
      );
    }
  } else if (
    report.diff.models.length === 0 ||
    report.diff.models.some((m) => m.health === "unknown")
  ) {
    body.push("Telemetry health unknown for models without matching runs.");
  } else {
    body.push(tone("Telemetry health: all tracked buckets healthy.", "success", hasColor));
  }
  return renderPanel(title, body, width, { color: hasColor, glyphs: glyphSet(tier) })
    .map((line) => line.trimEnd())
    .join("\n");
}

export async function radarCli(argv = [], options = {}) {
  const args = argv[0] === "radar" ? argv.slice(1) : [...argv];
  if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
    if (options.stdout && typeof options.stdout.write === "function") {
      options.stdout.write(RADAR_HELP);
    }
    return { data: null, exitCode: 0, stdout: RADAR_HELP };
  }
  let subcommand = "status";
  if (args[0] && !args[0].startsWith("-")) {
    subcommand = args.shift();
  }
  if (!["ack", "diff", "priors", "status", "sync"].includes(subcommand)) {
    throw new Error(
      `Unknown radar subcommand: ${subcommand}. Expected status, diff, priors, ack, or sync.`,
    );
  }
  const { values } = parseArgs({
    args,
    options: {
      ack: { type: "boolean" },
      help: { short: "h", type: "boolean" },
      json: { type: "boolean" },
      line: { type: "boolean" },
      "live-catalog": { type: "string" },
      priors: { type: "string" },
      refresh: { type: "boolean" },
      "runs-dir": { type: "string" },
      "seen-catalog": { type: "string" },
      width: { type: "string" },
    },
  });

  const env = options.env || process.env;
  const cacheDir = options.cacheDir || cacheHome(env);
  const modelsCachePath = path.join(cacheDir, "models-v1.json");
  const seenCachePath = path.join(cacheDir, "models-seen.json");
  const familiesSchema = options.schema || loadFamiliesSchema();
  const priors = options.priors || loadBenchmarkPriors(values.priors || options.priorsPath);

  let telemetry = options.telemetry;
  if (!telemetry) {
    if (subcommand === "priors") {
      telemetry = {
        groups: [],
        runs: 0,
        schema: "agent-executor.telemetry.v1",
        skipped_results: 0,
      };
    } else {
      try {
        telemetry = await summarizeTelemetry(
          values["runs-dir"] || options.runsDir || path.join(cacheDir, "runs-v1"),
        );
      } catch {
        telemetry = {
          groups: [],
          runs: 0,
          schema: "agent-executor.telemetry.v1",
          skipped_results: 0,
        };
      }
    }
  }

  const isAckRequested = subcommand === "ack" || Boolean(values.ack);
  let source = "live";
  let observedAt;
  let liveCatalog = options.liveCatalog;
  if (liveCatalog === undefined) {
    if (values["live-catalog"]) {
      liveCatalog = JSON.parse(readFileSync(values["live-catalog"], "utf8"));
      observedAt = statSync(values["live-catalog"]).mtime.toISOString();
    } else if (subcommand === "priors" && !values.refresh) {
      liveCatalog = readJsonFileSafe(modelsCachePath) || [];
      source = "cached";
    } else {
      const cached = readJsonFileSafe(modelsCachePath);
      const shouldForceRefresh = isAckRequested || Boolean(values.refresh) || subcommand === "sync";
      if (shouldForceRefresh || isCatalogMissingOrStale(cached, modelsCachePath, env)) {
        try {
          liveCatalog = await refreshModelsCatalog({
            cacheDir,
            env,
            execFn: options.refreshCatalog,
            refresh: shouldForceRefresh,
          });
        } catch {
          source = "offline";
          liveCatalog = cached || [];
        }
      } else {
        source = "cached";
        liveCatalog = cached;
      }
    }
  }

  let publicTariffs = null;
  if (subcommand === "sync" && options.fetchPublicTariffs !== false) {
    const fetchFn = options.fetchImpl || globalThis.fetch;
    if (typeof fetchFn === "function") {
      try {
        const resp = await fetchFn("https://openrouter.ai/api/v1/models", {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        });
        if (resp.ok) {
          const payload = await resp.json();
          publicTariffs = writePublicTariffCache(payload, { cacheDir, env });
        }
      } catch {
        // Offline or unreachable OpenRouter catalog never blocks local CLI catalog sync.
      }
    }
  }

  const supplied =
    options.seenCatalog ??
    (values["seen-catalog"] ? JSON.parse(readFileSync(values["seen-catalog"], "utf8")) : undefined);
  const seenCatalog =
    supplied ?? (existsSync(seenCachePath) ? JSON.parse(readFileSync(seenCachePath, "utf8")) : []);
  const now = Date.now();
  const snapshot = catalogSnapshot(liveCatalog, {
    source,
    observedAt: observedAt ?? (source === "live" ? new Date(now).toISOString() : undefined),
  });
  const reconciled = reconcileSeen(snapshot, seenCatalog, { ack: isAckRequested, now });
  const hasAcknowledged = reconciled.acknowledged;
  if (
    hasAcknowledged ||
    (supplied === undefined &&
      !values["live-catalog"] &&
      seenCatalog.schema === SEEN_SCHEMA &&
      reconciled.changed)
  ) {
    writeJsonAtomic(seenCachePath, {
      schema: SEEN_SCHEMA,
      acknowledged_at: hasAcknowledged ? new Date(now).toISOString() : seenCatalog.acknowledged_at,
      models: reconciled.seen.values().toArray(),
    });
  }
  const audit = options.audit || auditCatalogDrift(snapshot.entries, familiesSchema);
  const diff = diffCatalogAgainstSeen(liveCatalog, seenCatalog, priors, {
    snapshot,
    reconciled,
    audit,
    schema: familiesSchema,
    telemetry,
  });
  const archetypes = buildArchetypePriors(priors);
  const installedEngines = options.installedEngines || detectInstalledEngines(env);
  const report = {
    ackRequested: isAckRequested,
    acknowledged: hasAcknowledged,
    archetypes,
    audit,
    diff,
    installedEngines,
    priors,
    ...(publicTariffs && {
      publicTariffsCached: publicTariffs.count,
      publicTariffsPath: publicTariffs.path,
    }),
    schema: "orkest.radar.v1",
    ...(hasAcknowledged && { seenPath: seenCachePath }),
    subcommand,
    telemetry,
  };

  let output;
  if (values.json) {
    output = JSON.stringify(report, null, 2);
  } else if (values.line) {
    output = formatRadarLine(report);
  } else {
    output = formatRadarText(subcommand, report, {
      color: options.color ?? (options.stdout ? shouldUseColor(options.stdout) : false),
      env,
      tier: options.tier,
      width: values.width || options.width || options.stdout?.columns || 120,
    });
  }
  if (options.stdout && typeof options.stdout.write === "function") {
    options.stdout.write(`${output}\n`);
  }
  return {
    data: report,
    exitCode: 0,
    stdout: output,
  };
}

export const radarCommand = radarCli;

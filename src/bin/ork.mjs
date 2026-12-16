#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { ChiefView } from "../lib/chief-view.mjs";
import {
  catalogEntryForEngine,
  loadCachedModelCatalog,
  resolveFamilySelector,
} from "../lib/families-schema.mjs";
import { foundryCommand } from "../lib/foundry.mjs";
import {
  addMembers,
  createRoom,
  loadPresets,
  mailboxRoot,
  parseTeam,
  readRoom,
  requireActiveRoom,
  updateRoom,
  validateRoom,
} from "../lib/horde-room.mjs";
import {
  glyphSet,
  glyphTier,
  HordeView,
  progressBar,
  renderPanel,
  renderTable,
  wrapText,
} from "../lib/horde-view.mjs";
import { triggerBackgroundModelCatalogSync } from "../lib/model-catalog-sync.mjs";
import { apiSpending } from "../lib/monitor/api-spending.mjs";
import {
  jsonView,
  renderCompactReport,
  renderLine,
  renderReport,
  shouldUseColor,
} from "../lib/monitor/render.mjs";
import { getAccounts, loadConfig, paneAccounts } from "../lib/monitor/store.mjs";
import { coordinatorBrief, newRoom, observeRoom, writeCoordinatorBrief } from "../lib/rooms.mjs";
import { cacheHome, configPath, orkFastBin, runtimeReference } from "../lib/runtime-paths.mjs";
import { cachedQuota, loadChiefModule, readLiveChief, runHordeTui } from "./horde-tui.mjs";
import { roomsCommand } from "./rooms.mjs";

const COORDINATORS = new Set(["codex", "claude", "agy", "opencode"]);

const HELP = `ork agy|codex|claude [--model <model>] | ork opencode   (open a coordinator; enter your goal in the conversation)
  --harness-arg=<argument>      (pass an argument to the coordinator; repeat as needed)
ork horde ["objective"] [--engine codex|claude|agy|opencode] [--model <model>] [--max-agents 12] [--max-depth 3]
ork horde [toggle|open|close] [--chief]   (open or close the live Horde / Swarm View split pane)
ork horde --view --chief [--attach-room <id>] [--print|--json] [--width 120]   (machine-wide Chief overview)
ork horde [--team "claude:haiku*2@scout,agy:flash*2@builder,codex:luna:max@reviewer"]
ork horde --preset scout-swarm|bug-court|patch-race|heavy-trifecta
ork horde spawn --attach-room <id> --team <team> [--role <role>]
ork horde --attach-room <id> [--view|--print|--json]
ork horde --fixture <room.json> [--print|--json] [--width 120]
ork hall --help                 (manage swarm rooms, members, leads, roles, and dispatches)
ork next [step|status|settle|loop] [--room <id>] [--approve <slug>] [--dry-run] [--json]
ork foundry [status|run|groom] [--dry-run] [--json]
ork smelter [status|run] [--dry-run] [--json]
ork side [run|status] [--prompt <text>] [--dry-run] [--json]
ork advisor --help             (ask a specialist or return to the lead)
ork evidence --help            (compare exact models and local outcomes)
ork evaluate --help            (compare saved benchmark results offline)
ork work-store --help          (inspect or migrate the interactive board)
ork chief [status|bind|send|spawn|desk|view] [--json]   (machine-wide Chief desk; ork chief --help)
ork account [add|list|tag|remove|sync] [--json]   (universal accounts and profile federation; ork account --help)
ork cleanup [status|run] [--dry-run] [--json]
ork cleanup sessions [--json]
ork policy [show|allow|deny|reset] [--json]
ork update [run|check|status|enable|disable] [--check|--apply] [--auto] [--force] [--quiet] [--json] [-h|--help]
ork radar [status|diff|priors|ack|sync] [--refresh] [--ack] [--line|--json]
ork models [--engine <engine>] [--families] [--audit] [--refresh] [--json]
ork gate [--heavy] [--label <text>] -- <command>   (also: ork gate status|install|uninstall)
ork swarm [toggle|open|close] [--chief]   (alias for ork horde toggle|open|close)
ork factory [status|run|groom] [--dry-run] [--json]   (alias for ork foundry)
ork sync identity|pair|pull|view|serve --help   (replicate scoped project streams between paired hosts)
ork rooms --help                (alias for ork hall)
ork herdr-status                     (focused Herdr pane agent, plain text)
ork setup [--dry-run] [--trust-codex-hooks] [--trust-orkest-commands|--untrust-orkest-commands]   (install mailbox, hooks and shell wrapper shortcuts)
ork setup --trust-worktree [--cwd <repo>] [--json]   (review and approve the repository's .orkest/worktree.json setup command)
ork label [--lines 1|2] -- codex|claude|agy|opencode|kiro [arguments]   (tmux footer outside Herdr and for standalone Kiro)
ork progress --session ID --goal TEXT --task TEXT --stage working [--role ROLE]
ork mention                         (agent name picker, opened by Ctrl+Alt+A)
ork name [--model <model>] [--effort <level>] [--harness <harness>] [--short]
ork api routes|call|usage [--help]   (explicit direct APIs and usage reports)
ork routes [--archetype <name>] [--json] [--width 120]
ork balance set <openai|gemini> <currency> <amount>
ork quota [--details|--line [--width N]|--json [--no-spending|--spending-only] [--openai-since ISO] [--gemini-since ISO]] [--refresh]
ork telemetry [--runs-dir <directory>] [--json] [--width 120]

Interactive Horde opens a coordinator conversation alongside its swarm tree (default: Codex).
--attach-room reconnects; --view only observes. Subswarm leads use native subagents.
New members are queued for the coordinator to assign; --print and --json never launch models.
Use --cwd to choose the room's repository. Closing the view leaves workers running.
1–9 focus an agent; o opens its Herdr/tmux pane; p pins its detail; n advances the page; q exits the display.
? opens key help; g opens the coalesced room log; d previews the focused worker's read-only diff. Set ORK_GLYPHS=ascii|unicode|nerd to choose a glyph tier.
--chief lists every orchestrator and session on the machine: Enter opens a room, Tab or Backspace returns, f focuses its pane, C the Chief.
`;

const execute = promisify(execFile);
const scripts = fileURLToPath(new URL("../../src/py/", import.meta.url));
const defaultRoutesUrl = runtimeReference("routes.default.json");
const defaultFamiliesUrl = runtimeReference("families.json");
const ARCHETYPES = [
  "debug-invariants",
  "structural-refactor",
  "ui-design-system",
  "architecture-conductor",
  "mechanical-sweep",
  "independent-review",
  "web-research",
];

async function loadRoutesData(selected) {
  try {
    const [defaultRoutesRaw, defaultFamiliesRaw] = await Promise.all([
      readFile(defaultRoutesUrl, "utf8"),
      readFile(defaultFamiliesUrl, "utf8"),
    ]);
    const defaultRoutes = JSON.parse(defaultRoutesRaw);
    const defaultFamilies = JSON.parse(defaultFamiliesRaw);
    const cfgPath = configPath();
    let config = {};
    try {
      const cfgRaw = await readFile(cfgPath, "utf8");
      const parsed = JSON.parse(cfgRaw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`${cfgPath}: config must be a JSON object`);
      }
      config = parsed;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const effective = { ...defaultRoutes.routes };
    const routeOverrides = config.routes || {};
    for (const [role, route] of Object.entries(routeOverrides)) {
      if (!route || typeof route !== "object" || Array.isArray(route) || !route.engine) {
        throw new Error(`${cfgPath}: route ${role} needs at least an engine`);
      }
      effective[role] = { ...route };
    }
    const definitions = { ...defaultFamilies.families };
    const familyOverrides = config.families ?? {};
    if (
      typeof familyOverrides !== "object" ||
      familyOverrides === null ||
      Array.isArray(familyOverrides)
    ) {
      throw new Error("`families` in the config must be an object of family name -> rules");
    }
    for (const [name, family] of Object.entries(familyOverrides)) {
      if (
        !family ||
        typeof family !== "object" ||
        Array.isArray(family) ||
        !family.engine ||
        !family.tiers ||
        typeof family.tiers !== "object" ||
        Array.isArray(family.tiers)
      ) {
        throw new Error(`family ${name} in the config needs an engine and a tiers object`);
      }
      definitions[name] = family;
    }
    const rows = selected.map((archetype) => {
      const route = effective[archetype];
      if (!route || typeof route !== "object" || !route.engine || !route.model) {
        throw new Error(`route ${archetype} needs an engine and model`);
      }
      const alternates = route.alternates ?? [];
      if (
        !Array.isArray(alternates) ||
        alternates.some(
          (candidate) =>
            !candidate || typeof candidate !== "object" || !candidate.engine || !candidate.model,
        )
      ) {
        throw new Error(`route ${archetype} alternates must be an array of engine/model objects`);
      }
      const primary = Object.fromEntries(
        Object.entries(route).filter(([key]) => key !== "alternates"),
      );
      const cachedCatalog = loadCachedModelCatalog();
      const schemaForResolve = { ...defaultFamilies, families: definitions };
      const candidates = [primary, ...alternates.map((candidate) => ({ ...candidate }))].map(
        (candidate) => {
          const stripped = String(candidate.model).replace(/^latest:/u, "");
          const colonIndex = stripped.indexOf(":");
          const family = colonIndex === -1 ? stripped : stripped.slice(0, colonIndex);
          const rawTier = colonIndex === -1 ? "" : stripped.slice(colonIndex + 1);
          const definition = definitions[family] || {};
          const tier = rawTier || definition.default_tier || "";
          let resolvedModel = null;
          if (cachedCatalog && Object.hasOwn(definitions, family)) {
            const engineEntry = catalogEntryForEngine(cachedCatalog, candidate.engine);
            const availableIds = (engineEntry?.models || [])
              .filter((m) => !m?.hidden)
              .map((m) => m?.id)
              .filter(Boolean);
            if (availableIds.length > 0) {
              resolvedModel = resolveFamilySelector(family, tier, availableIds, schemaForResolve);
            }
          }
          return {
            ...candidate,
            ...(resolvedModel && { resolved_model: resolvedModel }),
            tier_strengths: definition.tier_strengths?.[tier] || [],
          };
        },
      );
      return { archetype, candidates };
    });
    return { schema: "ork.routes.v1", routes: rows };
  } catch (error) {
    throw new Error(`Could not read local routing data: ${error.message}`, {
      cause: error,
    });
  }
}

async function pythonJson(args) {
  try {
    const { stdout } = await execute("python3", args, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 30_000,
    });
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Could not read local routing data: ${error.stderr?.trim() || error.message}`, {
      cause: error,
    });
  }
}

function wrap(value, width) {
  return wrapText(value, width);
}

function framedLines(title, summary, body, width, { color = false, tier = glyphTier() } = {}) {
  return renderPanel(title, [summary, ...body], width, { color, glyphs: glyphSet(tier) })
    .map((line) => line.trimEnd())
    .join("\n");
}

function routeTable(data, width, options = {}) {
  const tier = options.tier || glyphTier();
  const summary = `${data.routes.length} archetypes · ordered routes from local configuration`;
  const bodyWidth = Math.max(4, width - 6);
  let body;
  if (width >= 80) {
    const tableRows = data.routes.flatMap(({ archetype, candidates }) =>
      candidates.map((candidate, index) => [
        index === 0 ? archetype : "",
        index === 0 ? "primary" : `alt ${index}`,
        `${candidate.engine} / ${candidate.model}${candidate.effort || candidate.variant ? ` / ${candidate.effort || candidate.variant}` : ""}`,
        candidate.tier_strengths.join(", ") || "No tier metadata",
      ]),
    );
    body = renderTable(
      ["Task archetype", "Rank", "Engine / model", "Tier strengths"],
      tableRows,
      bodyWidth,
      {
        weights: [0.24, 0.1, 0.28, 0.38],
        tier,
      },
    );
  } else if (width >= 64) {
    const compactRows = data.routes.flatMap(({ archetype, candidates }) =>
      candidates.map((candidate, index) => [
        `${archetype} · ${index === 0 ? "primary" : `alt ${index}`}`,
        `${candidate.engine} / ${candidate.model} / ${candidate.effort || candidate.variant || "default"}`,
        candidate.tier_strengths.join(", ") || "No tier metadata",
      ]),
    );
    body = renderTable(["Task / rank", "Route", "Strengths"], compactRows, bodyWidth, {
      weights: [0.34, 0.34, 0.32],
      tier,
    });
  } else {
    body = data.routes.flatMap(({ archetype, candidates }) => [
      archetype,
      ...candidates.flatMap((candidate, index) => [
        ...wrap(
          `  ${index === 0 ? "primary" : `alt ${index}`} · ${candidate.engine} / ${candidate.model} / ${candidate.effort || candidate.variant || "default"}`,
          bodyWidth,
        ),
        ...wrap(
          `  Strengths: ${candidate.tier_strengths.join(", ") || "No tier metadata"}`,
          bodyWidth,
        ),
      ]),
      "",
    ]);
  }
  return framedLines("Routes", summary, body, width, options);
}

const percent = (value) =>
  typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "--";

function telemetryTable(data, width, options = {}) {
  const tier = options.tier || glyphTier();
  const heading = `${data.runs} runs · ${data.skipped_results} skipped receipts`;
  const bodyWidth = Math.max(4, width - 6);
  if (data.groups.length === 0)
    return framedLines("Telemetry", heading, ["No local run receipts found."], width, options);
  const footer = "Wilson lower bound gives a conservative 95% acceptance estimate.";
  let body;
  if (width >= 80) {
    const rows = data.groups.map((group) => [
      `${group.task_archetype} · ${group.engine}/${group.model}/${group.effort}`,
      String(group.runs),
      `${progressBar(group.accepted_rate, 5, tier)} ${percent(group.accepted_rate)}`,
      percent(group.first_pass_rate),
      `${progressBar(group.wilson_lb_95, 5, tier)} ${percent(group.wilson_lb_95)}`,
      group.median_duration_ms == null ? "--" : `${(group.median_duration_ms / 1000).toFixed(1)}s`,
    ]);
    body = [
      ...renderTable(
        ["Task / model", "Runs", "Accepted", "First pass", "95% lower", "Median"],
        rows,
        bodyWidth,
        {
          weights: [0.29, 0.07, 0.18, 0.16, 0.18, 0.12],
          tier,
        },
      ),
      ...wrap(footer, bodyWidth),
    ];
  } else if (width >= 64) {
    const rows = data.groups.map((group) => [
      `${group.task_archetype} · ${group.engine}/${group.model}`,
      `${progressBar(group.accepted_rate, 4, tier)} ${percent(group.accepted_rate)}`,
      `${progressBar(group.wilson_lb_95, 4, tier)} ${percent(group.wilson_lb_95)}`,
    ]);
    body = [
      ...renderTable(["Task / model", "Accepted", "95% confidence"], rows, bodyWidth, {
        weights: [0.52, 0.23, 0.25],
        tier,
      }),
      ...wrap(footer, bodyWidth),
    ];
  } else {
    body = data.groups.flatMap((group) => [
      ...wrap(
        `${group.task_archetype} · ${group.engine}/${group.model}/${group.effort}`,
        bodyWidth,
      ),
      ...wrap(
        `Accepted ${progressBar(group.accepted_rate, 4, tier)} ${percent(group.accepted_rate)} · first pass ${percent(group.first_pass_rate)}`,
        bodyWidth,
      ),
      ...wrap(
        `95% confidence ${progressBar(group.wilson_lb_95, 4, tier)} ${percent(group.wilson_lb_95)} · ${group.runs} runs · median ${group.median_duration_ms == null ? "--" : `${(group.median_duration_ms / 1000).toFixed(1)}s`}`,
        bodyWidth,
      ),
      "",
    ]);
    body.push(...wrap(footer, bodyWidth));
  }
  return framedLines("Telemetry", heading, body, width, options);
}

async function summaryCommand(argv, stdout) {
  const command = argv[0];
  const common = { help: { type: "boolean", short: "h" }, json: { type: "boolean" } };
  const options =
    command === "quota"
      ? {
          ...common,
          "no-spending": { type: "boolean" },
          "spending-only": { type: "boolean" },
          "pane-cache": { type: "boolean" },
          "openai-since": { type: "string" },
          "gemini-since": { type: "string" },
          details: { type: "boolean" },
          line: { type: "boolean" },
          refresh: { type: "boolean" },
          width: { type: "string" },
        }
      : {
          ...common,
          width: { type: "string" },
          ...(command === "routes"
            ? { archetype: { type: "string" } }
            : { "runs-dir": { type: "string" } }),
        };
  const { values } = parseArgs({ args: argv.slice(1), options });
  if (values.help) {
    stdout.write(HELP);
    return;
  }
  if (command === "quota") {
    if (values.line && values.json) throw new Error("Choose --line or --json");
    if (values.details && (values.line || values.json))
      throw new Error("--details requires the quota report");
    if (values.width !== undefined && !values.line) throw new Error("--width applies to --line");
    const lineWidth = values.width === undefined ? undefined : Number(values.width);
    if (lineWidth !== undefined && (!Number.isSafeInteger(lineWidth) || lineWidth < 20))
      throw new Error("--width must be a whole number of columns, at least 20");
    const since = { openai: values["openai-since"], gemini: values["gemini-since"] };
    for (const timestamp of Object.values(since)) {
      if (timestamp === undefined) continue;
      if (!values.json || !Number.isFinite(Date.parse(timestamp))) {
        throw new Error("Spending windows require --json and an ISO timestamp");
      }
    }
    const spendingOnly = values["spending-only"];
    const skipSpending = values["no-spending"];
    if (
      (spendingOnly || skipSpending) &&
      (!values.json || values["pane-cache"] || (spendingOnly && skipSpending))
    )
      throw new Error("Choose one spending mode with --json, without --pane-cache");
    if (skipSpending && (since.openai || since.gemini))
      throw new Error("Spending windows cannot be combined with --no-spending");
    const config = loadConfig();
    if (spendingOnly) {
      const apiSpendingRows = config.apiSpending
        ? await apiSpending(config.apiSpending, { since })
        : [];
      stdout.write(JSON.stringify({ apiSpending: apiSpendingRows }) + "\n");
      return apiSpendingRows;
    }
    if (values["pane-cache"]) {
      if (!values.json || values.refresh)
        throw new Error("--pane-cache requires --json without --refresh");
      const accounts = paneAccounts(config);
      const { readPeerAccounts } = await import("../lib/chief.mjs");
      const sessions = Object.create(null);
      for (const peer of readPeerAccounts()) {
        if (!peer.accountHome) continue;
        const matches = accounts.filter((a) => a.accountHome === peer.accountHome);
        sessions[peer.session] = matches.length === 1 ? matches[0].id : null;
      }
      const readings = accounts.map(
        ({ id, label, provider, ok, fetchedAt, windows = [], pools = [] }) => ({
          id,
          label,
          provider,
          ok,
          fetchedAt,
          windows: windows.map(
            ({ id, windowMins, remainingPct, resetsAt, resetAwaitingRefresh }) => ({
              id,
              windowMins,
              remainingPct,
              resetsAt,
              resetAwaitingRefresh,
            }),
          ),
          pools: pools.map(({ id, windowIds }) => ({ id, windowIds })),
        }),
      );
      // Share the same local snapshot with the drawer. Never expose the full
      // account records (profile paths, errors or billing metadata).
      const { sections, exhausted } = jsonView(accounts);
      stdout.write(JSON.stringify({ accounts: readings, sessions, sections, exhausted }) + "\n");
      return accounts;
    }
    const accounts = await getAccounts({ force: values.refresh === true, config });
    triggerBackgroundModelCatalogSync();
    let output;
    if (values.json) {
      const snapshot = jsonView(accounts);
      if (!skipSpending && config.apiSpending)
        snapshot.apiSpending = await apiSpending(config.apiSpending, { since });
      output = JSON.stringify(snapshot, null, 2);
    } else if (values.line) output = renderLine(accounts, Date.now(), { width: lineWidth });
    else {
      const render = values.details ? renderReport : renderCompactReport;
      output = render(accounts, { color: shouldUseColor(stdout), width: stdout.columns });
    }
    stdout.write(`${output}\n`);
    return accounts;
  }
  const width = Number(values.width || stdout.columns || 120);
  if (!Number.isSafeInteger(width) || width < 40 || width > 1000)
    throw new Error("Width must be 40–1000");
  let data;
  if (command === "routes") {
    if (values.archetype && !ARCHETYPES.includes(values.archetype))
      throw new Error(`Unknown task archetype: ${values.archetype}`);
    const selected = values.archetype ? [values.archetype] : ARCHETYPES;
    triggerBackgroundModelCatalogSync();
    data = await loadRoutesData(selected);
  } else {
    const args = [path.join(scripts, "telemetry.py"), "summarize"];
    if (values["runs-dir"]) args.push("--runs-dir", values["runs-dir"]);
    data = await pythonJson(args);
  }
  let output;
  if (values.json) output = JSON.stringify(data, null, 2);
  else if (command === "routes")
    output = routeTable(data, width, { color: shouldUseColor(stdout), tier: glyphTier() });
  else output = telemetryTable(data, width, { color: shouldUseColor(stdout), tier: glyphTier() });
  stdout.write(`${output}\n`);
  return data;
}

async function optionalModuleCommand(moduleRelPath, exportName, argv, context, fallback) {
  let mod;
  try {
    mod = await import(new URL(moduleRelPath, import.meta.url));
  } catch (error) {
    if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  }
  const names = Array.isArray(exportName) ? exportName : [exportName];
  const handler =
    names.map((name) => mod?.[name]).find((fn) => typeof fn === "function") || mod?.default;
  if (typeof handler === "function") return handler(argv, context);
  return fallback(argv, context);
}

/**
 * The native accelerator, when it is safe to run: an executable `ork-fast*` regular file that the current
 * user owns and nobody else can write; the file itself may not be a symlink. The default location must also
 * resolve to itself (no symlinked cache or bin directory) and its bin directory must be private to the user.
 * An explicit ORK_FAST_BIN is the supported trusted override: only the file is checked, not its parents.
 */
export async function trustedOrkFast(env = process.env, { home = os.homedir() } = {}) {
  try {
    const candidate = path.resolve(orkFastBin(env, { home }));
    if (!path.basename(candidate).startsWith("ork-fast")) return null;
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isFile()) return null;
    if (
      info.mode & 0o022 ||
      (typeof process.getuid === "function" && info.uid !== process.getuid())
    ) {
      return null;
    }
    await access(candidate, fsConstants.X_OK);
    if (!env.ORK_FAST_BIN) {
      const managedRoot = path.resolve(cacheHome(env, { home }));
      for (const dir of [managedRoot, path.dirname(candidate)]) {
        const info = await lstat(dir);
        if (
          !info.isDirectory() ||
          info.mode & 0o022 ||
          (typeof process.getuid === "function" && info.uid !== process.getuid())
        )
          return null;
      }
      const expected = path.join(await realpath(managedRoot), "bin", "ork-fast");
      if ((await realpath(candidate)) !== expected) return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

const FAST_OUTPUT_LIMIT = 64 * 1024;
const FAST_TIMEOUT_MS = 2000;

/** Runs the native `herdr-status`; null means "use Python" (spawn failure, timeout, old binary, odd output). */
async function fastHerdrStatus(argv, env = process.env) {
  const binary = await trustedOrkFast(env);
  if (!binary) return null;
  const child = spawn(
    binary,
    ["herdr-status", "--fallback-script", path.join(scripts, "herdr_status.py"), ...argv],
    { detached: true, env, stdio: ["ignore", "pipe", "ignore"] },
  );
  const chunks = [];
  let size = 0;
  return new Promise((resolve) => {
    const abort = () => {
      clearTimeout(timer);
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group may already have exited.
        }
      }
      child.stdout.destroy();
      resolve(null);
    };
    const timer = setTimeout(abort, FAST_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > FAST_OUTPUT_LIMIT) abort();
      else chunks.push(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8");
      // Older binaries print usage and exit 1; a valid answer is exactly one line, success.
      resolve(
        code === 0 &&
          size <= FAST_OUTPUT_LIMIT &&
          text.length > 0 &&
          text.indexOf("\n") === text.length - 1
          ? text
          : null,
      );
    });
  });
}

/** Runs a terminal command, passing signals on and returning its exit code. */
function terminalCommand(script, argv) {
  const child = spawn("python3", [path.join(scripts, script), ...argv], { stdio: "inherit" });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handlers = signals.map((signal) => {
    const forward = () => child.kill(signal);
    process.on(signal, forward);
    return [signal, forward];
  });
  const detach = () => {
    for (const [signal, forward] of handlers) process.off(signal, forward);
  };
  return new Promise((resolve, reject) => {
    child.on("error", (error) => {
      detach();
      reject(error);
    });
    child.on("exit", (code, signal) => {
      detach();
      resolve(code ?? 128 + (os.constants.signals[signal] ?? 0));
    });
  });
}

export function coordinatorArguments(engine, prompt, harnessArgs = []) {
  if (!prompt) return [...harnessArgs];
  // Claude's Remote Control flag takes an optional title before the positional prompt.
  if (
    engine === "claude" &&
    ["--remote-control", "--rc"].includes(harnessArgs.at(-1)) &&
    !harnessArgs.includes("--")
  )
    return [...harnessArgs, "--", prompt];
  const promptFlag = { agy: "--prompt-interactive", opencode: "--prompt" }[engine];
  return [...harnessArgs, ...(promptFlag ? [promptFlag, prompt] : [prompt])];
}

/** Keep Orkest wrapper options outside the native harness argument boundary. */
export function resumeArguments(engine, args) {
  const native = [];
  let cwd;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--cwd") cwd = args[++i];
    else if (arg.startsWith("--cwd=")) cwd = arg.slice(6);
    else if (arg === "--harness-arg") native.push(args[++i]);
    else if (arg.startsWith("--harness-arg=")) native.push(arg.slice(14));
    else native.push(arg);
  }
  const boundary = native.indexOf("--");
  const options = boundary === -1 ? native : native.slice(0, boundary);
  const flags = new Set([
    "--resume",
    "-r",
    "--continue",
    "--session",
    "--session-id",
    "--conversation",
  ]);
  if (engine !== "codex") {
    flags.add("-s");
    flags.add("-c");
  }
  const resuming =
    options.some((arg) => typeof arg === "string" && flags.has(arg.split("=", 1)[0])) ||
    (engine === "codex" && options.includes("resume"));
  return resuming
    ? ["--resume-swarm", ...(cwd ? ["--cwd", cwd] : []), "--", engine, ...native]
    : null;
}

function usageError(message) {
  const error = new Error(message);
  error.exitCode = 2;
  return error;
}

/** `ork setup --trust-worktree --cwd <repo>`: the CLI adapter over the worktree-trust approval. */
export async function trustWorktreeCommand(
  args,
  { stdout = process.stdout, env = process.env, cwd = process.cwd(), approve } = {},
) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      options: {
        "trust-worktree": { type: "boolean" },
        cwd: { type: "string" },
        json: { type: "boolean" },
      },
    });
  } catch (error) {
    throw usageError(`ork setup --trust-worktree: ${error.message}`);
  }
  const { values } = parsed;
  if (values.cwd !== undefined && values.cwd.trim() === "")
    throw usageError("ork setup --trust-worktree: --cwd needs a repository path");
  const repoRoot = path.resolve(cwd, values.cwd ?? ".");
  const approveSetup = approve ?? (await import("../lib/worktree-trust.mjs")).approveWorktreeSetup;
  const result = await approveSetup(repoRoot, { env });
  if (values.json) {
    stdout.write(`${JSON.stringify(result ?? {}, null, 2)}\n`);
    return result;
  }
  const lines = [
    `Approved worktree setup for ${result.repo}`,
    `  argv: ${JSON.stringify(result.argv)}`,
    `  hash: ${result.configSha256}`,
  ];
  stdout.write(`${lines.join("\n")}\n`);
  return result;
}

export async function main(
  argv = process.argv.slice(2),
  { stdout = process.stdout, runTerminal = terminalCommand, runFast = fastHerdrStatus } = {},
) {
  if (argv[0] === "advisor") {
    process.exitCode = await runTerminal("advisor.py", argv.slice(1));
    return;
  }
  if (argv[0] === "evidence") {
    const { routeEvidenceCommand } = await import("../lib/route-evidence.mjs");
    return routeEvidenceCommand(argv.slice(1), { stdout });
  }
  if (argv[0] === "evaluate") {
    const { evaluateCommand } = await import("../lib/evaluate.mjs");
    return evaluateCommand(argv.slice(1), { stdout });
  }
  if (argv[0] === "work-store") {
    const { workStoreCommand } = await import("./work-store.mjs");
    return workStoreCommand(argv.slice(1), { stdout });
  }
  if (argv[0] === "balance") {
    const { BALANCE_USAGE, setWalletBalance } = await import("../lib/monitor/wallet.mjs");
    if (argv[1] === "--help" || argv[1] === "-h") {
      stdout.write(
        `${BALANCE_USAGE}\nGemini includes prepaid and eligible credits. No currency conversion.\n`,
      );
      return;
    }
    const reading = await setWalletBalance(argv.slice(1));
    stdout.write(`${JSON.stringify(reading)}\n`);
    return reading;
  }
  if (argv[0] === "sync") {
    process.exitCode = await runTerminal("replication_cli.py", argv.slice(1));
    return;
  }
  if (argv[0] === "api") {
    const { apiCommand } = await import("../lib/api-routing.mjs");
    return apiCommand(argv.slice(1), { stdout });
  }
  const engineShortcut = COORDINATORS.has(argv[0]) ? argv[0] : undefined;
  const resume = engineShortcut && resumeArguments(engineShortcut, argv.slice(1));
  if (resume) {
    process.exitCode = await runTerminal("agent_statusline_tmux.py", resume);
    return;
  }
  if (engineShortcut) argv = ["horde", ...argv.slice(1)];
  if (argv[0] === "setup") {
    // Worktree trust is its own action: it never installs, and the installer never sees the flag.
    if (argv.includes("--trust-worktree")) return trustWorktreeCommand(argv.slice(1), { stdout });
    process.exitCode = await runTerminal("install_mailbox.py", argv.slice(1));
    return;
  }
  if (argv[0] === "herdr-status") {
    // Extra arguments go straight to the Python entry: it then runs once, with its own output and exit code.
    const line = argv.length > 1 ? null : await runFast([]);
    if (line !== null) {
      stdout.write(line);
      process.exitCode = 0;
      return;
    }
    process.exitCode = await runTerminal("herdr_status.py", argv.slice(1));
    return;
  }
  if (argv[0] === "progress") {
    process.exitCode = await runTerminal("agent_progress.py", argv.slice(1));
    return;
  }
  if (argv[0] === "gate") {
    process.exitCode = await runTerminal("gate.py", argv.slice(1));
    return;
  }
  if (argv[0] === "label") {
    process.exitCode = await runTerminal("agent_statusline_tmux.py", argv.slice(1));
    return;
  }
  if (
    argv[0] === "swarm" ||
    (argv[0] === "horde" && ["toggle", "open", "close"].includes(argv[1]))
  ) {
    const rest = argv.slice(1);
    const action = ["toggle", "open", "close"].includes(rest[0]) ? rest.shift() : "toggle";
    process.exitCode = await runTerminal("agent_statusline_tmux.py", [
      "--toggle-swarm",
      action,
      ...rest,
    ]);
    return;
  }
  if (argv[0] === "next") {
    return optionalModuleCommand(
      "../lib/next.mjs",
      "nextCommand",
      argv.slice(1),
      { stdout },
      (args, { stdout: out }) => {
        if (args.includes("--help") || args.includes("-h")) {
          out.write(HELP);
          return;
        }
        const payload = {
          action: args[0] || "step",
          schema: "ork.next.v1",
          status: "noop",
        };
        out.write(`${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      },
    );
  }
  if (argv[0] === "cleanup" && argv[1] === "sessions") {
    return optionalModuleCommand(
      "../lib/session-audit.mjs",
      "sessionAuditCommand",
      argv.slice(2),
      { stdout },
      (args, { stdout: out }) => {
        if (args.includes("--help") || args.includes("-h")) {
          out.write("Usage: ork cleanup sessions [--json]\n");
          return;
        }
        const payload = {
          action: "sessions",
          schema: "ork.cleanup.sessions.v1",
          readOnly: true,
          exitCode: 1,
        };
        out.write(`${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      },
    );
  }
  if (argv[0] === "cleanup") {
    return optionalModuleCommand(
      "../lib/cleanup.mjs",
      "cleanupCommand",
      argv.slice(1),
      { stdout },
      (args, { stdout: out }) => {
        if (args.includes("--help") || args.includes("-h")) {
          out.write(HELP);
          return;
        }
        const payload = {
          action: args[0] || "status",
          schema: "ork.cleanup.v1",
          status: "clean",
        };
        out.write(`${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      },
    );
  }
  if (argv[0] === "side" || argv[0] === "side-mission") {
    return optionalModuleCommand(
      "../lib/side.mjs",
      "runSideCli",
      argv.slice(1),
      { stdout },
      (args, { stdout: out }) => {
        if (args.includes("--help") || args.includes("-h")) {
          out.write(HELP);
          return;
        }
        const payload = {
          action: args[0] || "status",
          schema: "ork.side.v1",
          status: "idle",
        };
        out.write(`${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      },
    );
  }
  if (argv[0] === "policy") {
    return optionalModuleCommand(
      "../lib/policy.mjs",
      ["policyCli", "runPolicyCli", "policyCommand"],
      argv.slice(1),
      { stdout },
      (args, { stdout: out }) => {
        if (args.includes("--help") || args.includes("-h")) {
          out.write(HELP);
          return;
        }
        const payload = {
          action: args[0] || "status",
          deny: [],
          schema: "ork.policy.v1",
        };
        out.write(`${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      },
    );
  }
  if (argv[0] === "update") {
    const result = await optionalModuleCommand(
      "../lib/update.mjs",
      ["updateCli", "runUpdateCli", "updateCommand"],
      argv.slice(1),
      { stdout },
      (args, { stdout: out }) => {
        if (args.includes("--help") || args.includes("-h")) {
          out.write(HELP);
          return;
        }
        const payload = {
          action: args[0] || "check",
          schema: "ork.update.v1",
          status: "up-to-date",
        };
        out.write(`${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      },
    );
    // An update whose post-install step did not finish still reports, but must not exit 0.
    if (Number.isSafeInteger(result?.exitCode) && result.exitCode > 0) {
      process.exitCode = result.exitCode;
    }
    return result;
  }
  if (argv[0] === "foundry" || argv[0] === "factory") {
    return foundryCommand(argv.slice(1), { stdout });
  }
  if (argv[0] === "smelter") {
    return optionalModuleCommand(
      "../lib/smelter.mjs",
      "smelterCommand",
      argv.slice(1),
      { stdout },
      (args, { stdout: out }) => {
        if (args.includes("--help") || args.includes("-h")) {
          out.write(HELP);
          return;
        }
        const payload = {
          schema: "ork.smelter.status.v1",
          status: "idle",
          action: args[0] || "status",
        };
        out.write(`${JSON.stringify(payload, null, 2)}\n`);
        return payload;
      },
    );
  }
  if (argv[0] === "radar") {
    return optionalModuleCommand(
      "../lib/radar.mjs",
      "radarCommand",
      argv.slice(1),
      { stdout },
      (args, { stdout: out }) => summaryCommand(["quota", ...args], out),
    );
  }
  if (argv[0] === "models") {
    const rest = argv.slice(1);
    if (rest.includes("--help") || rest.includes("-h")) {
      stdout.write(HELP);
      return;
    }
    const isFamilies = rest.includes("--families") || rest.includes("--audit");
    const useJson = rest.includes("--json");
    const filtered = rest.filter((arg) => arg !== "--families" && arg !== "--json");
    const pyArgs = isFamilies
      ? ["families", ...(useJson ? ["--format", "json"] : []), ...filtered]
      : ["models", ...(useJson ? ["--format", "json"] : []), ...filtered];
    const { stdout: out } = await execute(
      "python3",
      [path.join(scripts, "run_agent.py"), ...pyArgs],
      {
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      },
    );
    stdout.write(out);
    return;
  }
  if (argv[0] === "account") {
    const { accountCommand } = await import("../lib/accounts.mjs");
    process.exitCode = await accountCommand(argv.slice(1), { stdout });
    return;
  }
  if (argv[0] === "chief") {
    const { chiefCommand } = await import("./chief.mjs");
    return chiefCommand(argv.slice(1), { stdout, main });
  }
  if (argv[0] === "rooms" || argv[0] === "hall") return roomsCommand(argv.slice(1), { stdout });
  if (argv[0] === "mention") {
    process.exitCode = await runTerminal("peer_picker.py", argv.slice(1));
    return;
  }
  if (argv[0] === "name") {
    // A readable session name for the current checkout: claude --name "$(ork name --model opus-5.5)".
    const script = fileURLToPath(new URL("../../src/py/peer_mailbox.py", import.meta.url));
    const { stdout: name } = await execute("python3", [script, "name", ...argv.slice(1)], {
      timeout: 30_000,
    });
    stdout.write(name);
    return;
  }
  if (["routes", "quota", "telemetry"].includes(argv[0])) return summaryCommand(argv, stdout);
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      team: { type: "string" },
      preset: { type: "string" },
      "attach-room": { type: "string" },
      fixture: { type: "string" },
      print: { type: "boolean" },
      json: { type: "boolean" },
      width: { type: "string" },
      cwd: { type: "string" },
      engine: { type: "string" },
      model: { type: "string", short: "m" },
      role: { type: "string" },
      "harness-arg": { type: "string", multiple: true },
      "dangerously-skip-permissions": { type: "boolean" },
      "remote-control": { type: "boolean" },
      view: { type: "boolean" },
      chief: { type: "boolean" },
      "max-agents": { type: "string" },
      "max-depth": { type: "string" },
    },
  });
  if (values.help || positionals.length === 0) {
    stdout.write(HELP);
    return;
  }
  if (positionals[0] !== "horde")
    throw new Error("Expected ork horde or ork horde spawn; use --help");
  if (values.team && values.preset) throw new Error("Choose --team or --preset");
  if (values.json && values.print) throw new Error("Choose --json or --print");
  const width = Number(values.width || stdout.columns || 100);
  if (!Number.isSafeInteger(width) || width < 1 || width > 1000)
    throw new Error("Width must be 1–1000");
  const isSpawning = positionals[1] === "spawn";
  const objective = isSpawning ? "" : positionals.slice(1).join(" ").trim();
  if (objective.length > 12_000) throw new Error("Objective must be at most 12000 characters");
  if (isSpawning && positionals.length > 2) throw new Error("spawn does not take an objective");
  if (engineShortcut && values.engine && values.engine !== engineShortcut)
    throw new Error(`ork ${engineShortcut} selects ${engineShortcut}; omit --engine`);
  const engine = engineShortcut || values.engine || "codex";
  if (!COORDINATORS.has(engine)) throw new Error("Unsupported coordinator engine");
  const model = values.model?.trim() || undefined;
  if (values.model !== undefined && !model) throw new Error("--model requires a value");
  if (model && engine === "opencode")
    throw new Error(
      "OpenCode interactive sessions do not accept --model; choose the model inside OpenCode",
    );
  const maxAgents = Number(values["max-agents"] || 12);
  const maxDepth = Number(values["max-depth"] || 3);
  const rawHarnessArgs = values["harness-arg"] || [];
  const hasModelArg = rawHarnessArgs.some(
    (arg) =>
      arg === "--model" || arg.startsWith("--model=") || arg === "-m" || arg.startsWith("-m="),
  );
  const harnessArgs = [
    ...rawHarnessArgs,
    ...(model && !hasModelArg ? ["--model", model] : []),
    ...(values["dangerously-skip-permissions"] ? ["--dangerously-skip-permissions"] : []),
    ...(values["remote-control"] ? ["--remote-control"] : []),
  ];
  const resumeSwarm = resumeArguments(engine, harnessArgs);
  if (resumeSwarm && !values["attach-room"] && !values.json && !values.print) {
    process.exitCode = await runTerminal("agent_statusline_tmux.py", [
      ...resumeSwarm.slice(0, 1),
      ...(values.cwd ? ["--cwd", values.cwd] : []),
      ...resumeSwarm.slice(1),
    ]);
    return;
  }
  const isInteractive = Boolean(
    stdout.isTTY && !values.print && !values.json && !values.view && !values.fixture && !isSpawning,
  );
  const isNewSwarm = Boolean(
    isInteractive ||
    objective ||
    engineShortcut ||
    values.engine ||
    model ||
    harnessArgs.length > 0 ||
    values["max-agents"] ||
    values["max-depth"],
  );
  if (values.chief) {
    if (
      isSpawning ||
      objective ||
      engineShortcut ||
      values.engine ||
      model ||
      harnessArgs.length > 0 ||
      values["max-agents"] ||
      values["max-depth"] ||
      values.team ||
      values.preset ||
      values.cwd
    )
      throw new Error("--chief is a read-only overview; use ork chief spawn to start work");
    return chiefView(values, { stdout, width });
  }
  if (
    values["attach-room"] &&
    (objective ||
      engineShortcut ||
      values.engine ||
      model ||
      harnessArgs.length > 0 ||
      values["max-agents"] ||
      values["max-depth"])
  )
    throw new Error(
      "An attached room keeps its coordinator and limits; steer it through its conversation",
    );
  if (values.view && !values["attach-room"] && !values.fixture) {
    const envRoom = process.env.ORKEST_SWARM_ROOM?.trim();
    if (envRoom) values["attach-room"] = envRoom;
    else throw new Error("--view requires --attach-room or --fixture");
  }
  if (isSpawning && !values["attach-room"]) throw new Error("spawn requires --attach-room");
  if (
    values.fixture &&
    (isSpawning ||
      values["attach-room"] ||
      values.team ||
      values.preset ||
      values.cwd ||
      isNewSwarm)
  )
    throw new Error("--fixture is an offline view and cannot change or launch a room");
  const root = mailboxRoot();
  let room;
  let load;
  if (values.fixture) {
    load = async () => validateRoom(JSON.parse(await readFile(values.fixture, "utf8")));
  } else {
    let members;
    if (values.preset) {
      const preset = (await loadPresets())[values.preset];
      if (!preset) throw new Error(`Unknown preset: ${values.preset}`);
      members = parseTeam(preset.team);
    } else
      members =
        values.team || !isNewSwarm
          ? parseTeam(values.team || "claude:haiku,agy:flash,codex:luna:max")
          : [];
    if (values["attach-room"]) {
      room = await readRoom(values["attach-room"], root);
      if (!isSpawning && (values.team || values.preset || values.cwd))
        throw new Error("Use spawn to add agents; --attach-room alone observes the room");
      // Reattaching a coordinator resumes it; history opens only as a view.
      if (isSpawning || isInteractive) requireActiveRoom(room);
      if (isSpawning) {
        if (!values.team && !values.preset) throw new Error("spawn requires --team or --preset");
        if (values.cwd && path.resolve(values.cwd) !== room.cwd)
          throw new Error("An attached room keeps its repository");
        room = await updateRoom(
          room.id,
          (current) => {
            requireActiveRoom(current);
            addMembers(current, members, { workforceRole: values.role });
            return current;
          },
          { root },
        );
      }
    } else {
      if (isNewSwarm) {
        room = await newRoom(members, {
          cwd: values.cwd,
          root,
          engine,
          ...(model && { model }),
          objective,
          title: objective ? objective.replaceAll(/\s+/gu, " ").slice(0, 160) : "New swarm",
          swarm: { maxAgents, maxDepth },
        });
      } else {
        room = createRoom(members, { cwd: values.cwd });
        await updateRoom(room.id, () => room, { root, create: true });
      }
    }
    if (isInteractive && room.swarm) {
      const command = room.conductor.engine;
      await writeCoordinatorBrief(room, { root });
      const prompt = room.objective || command === "opencode" ? coordinatorBrief(room) : "";
      const initial = coordinatorArguments(command, prompt, harnessArgs);
      process.exitCode = await runTerminal(
        "agent_statusline_tmux.py",
        values["attach-room"]
          ? ["--attach-room", room.id]
          : ["--room", room.id, "--cwd", room.cwd, "--", command, ...initial],
      );
      return room;
    }
    load = () => observeRoom(room.id, { root });
  }
  room = await load();
  if (!values.fixture) {
    try {
      const accounts = await cachedQuota();
      if (accounts.length > 0) room.accounts = accounts;
    } catch (error) {
      room.quotaError = error.message;
    }
  }
  if (values.json) stdout.write(`${JSON.stringify(room, null, 2)}\n`);
  else if (values.print || !stdout.isTTY)
    stdout.write(
      `${new HordeView(room, { color: shouldUseColor(stdout), tier: glyphTier() })
        .render(width)
        .map((line) => line.trimEnd())
        .join("\n")}\n`,
    );
  else {
    const chief = values.fixture ? undefined : await roomChiefMode(room, root);
    await runHordeTui(load, { output: stdout, quota: !values.fixture, ...(chief && { chief }) });
  }
  return room;
}

function chiefLoaders(root, fixture) {
  return {
    loadRoom: (id) => observeRoom(id, { root }),
    loadStatus: fixture
      ? async () => JSON.parse(await readFile(fixture, "utf8"))
      : async () => {
          const chief = await loadChiefModule();
          if (typeof chief?.chiefStatus !== "function")
            throw new Error("Chief status is unavailable in this Orkest version");
          return chief.chiefStatus({ root, env: process.env, quota: true });
        },
  };
}

/** Room views offer the Chief overview on Tab; the Chief's own room (or a --chief request) opens on it. */
async function roomChiefMode(room, root) {
  const binding = await readLiveChief(process.env);
  const conductor = room?.conductor;
  const sessions = [conductor?.session?.id, conductor?.nativeSession].filter(Boolean);
  const isChiefDesk = Boolean(binding?.session && sessions.includes(binding.session));
  const isRequested = process.env.ORKEST_CHIEF_VIEW === "1";
  return {
    ...chiefLoaders(root),
    homeRoomId: room?.id,
    initialMode: isChiefDesk || isRequested ? "chief" : "room",
  };
}

/** `ork horde --view --chief` / `ork chief view`: the machine-wide overview, live or printed once. */
async function chiefView(values, { stdout, width }) {
  const root = mailboxRoot();
  const homeRoomId = values["attach-room"] || process.env.ORKEST_SWARM_ROOM?.trim() || undefined;
  const loaders = chiefLoaders(root, values.fixture);
  const status = await loaders.loadStatus();
  if (values.json) {
    stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return status;
  }
  if (values.print || !stdout.isTTY) {
    const rooms = Array.isArray(status?.rooms) ? status.rooms.length : 0;
    const sessions = Array.isArray(status?.standalone) ? status.standalone.length : 0;
    const view = new ChiefView(status, {
      color: shouldUseColor(stdout),
      tier: glyphTier(),
      height: Math.max(24, 24 + (rooms + sessions) * 2),
      fill: false,
    });
    stdout.write(
      `${view
        .render(width)
        .map((line) => line.trimEnd())
        .join("\n")
        .trimEnd()}\n`,
    );
    return status;
  }
  const home = homeRoomId && !values.fixture ? () => observeRoom(homeRoomId, { root }) : undefined;
  await runHordeTui(home, {
    output: stdout,
    quota: !values.fixture,
    chief: { ...loaders, homeRoomId: home ? homeRoomId : undefined, initialMode: "chief" },
  });
  return status;
}

let entry = "";
try {
  if (process.argv[1]) entry = await realpath(process.argv[1]);
} catch {
  /* An importing test runner may not have a filesystem entry point. */
}
if (entry === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`ork: ${error.message}`);
    // Commands mark usage errors with their own code (2); anything else is a plain failure.
    process.exitCode =
      Number.isSafeInteger(error.exitCode) && error.exitCode > 0 ? error.exitCode : 1;
  }
}

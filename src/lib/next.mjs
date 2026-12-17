/**
 * @module next
 *
 * The Autonomous Reconciler (`ork next`): Closed-loop state machine connecting
 * Horde rooms, Foundry disposable worktrees, and the 4-stage Smelter merge queue.
 *
 * Priority Waterfall:
 * - Tier 0: Deterministic Housekeeping (0 LLM tokens; auto-drained before Tier 1/2)
 * - Tier 3: Human Approval Gates (exit code 4; high blast radius, rebase conflicts, exhausted repairs)
 * - Tier 1: Smelter Convergence (merge verified worktrees before starting new work)
 * - Tier 2: Bounded Self-Repair (warm resume first, fresh fallback on crash) & Spare-Pool Foundry Dispatch
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  collectActiveWorktreeAllowPaths,
  countCommitsAhead,
  createFoundryAttempt,
  defaultExecAgent,
  defaultExecVerify,
  enforceScopedVerifyCommand,
  foundryLauncherAlive,
  foundryRun,
  foundryRunIdentity,
  hasWorktreeDirtyChanges,
  loadFactoryPolicy,
  loadFoundryState,
  matchesTaskSpec,
  planBatch,
  readRunnerReceipt,
  resolveFoundryStatePath,
  resolveTaskSpecPath,
  resolveWorktreeGitDir,
  resolveWorktreeHeadSha,
  routeCandidatesForRole,
  runFoundryWorker,
  updateFoundryAttempt,
  verifyBuilderWorktree,
  writeFoundryState,
} from "./foundry.mjs";
import { mailboxRoot, resolveWorktreeMarkerPath } from "./horde-room.mjs";
import { glyphSet, glyphTier, renderPanel, renderTable } from "./horde-view.mjs";
import { sendMacosHudToast } from "./macos-hud.mjs";
import { memberDisplayState } from "./member-state.mjs";
import {
  parseStrategy,
  pruneMergedWorktree,
  RECONCILABLE_PR_STATUSES,
  reconcilePullRequest,
} from "./merged-worktree.mjs";
import { buildLanes } from "./monitor/analyze.mjs";
import { shouldUseColor } from "./monitor/render.mjs";
import { getAccounts } from "./monitor/store.mjs";
import { observeRoom, recoverRoom } from "./rooms.mjs";
import { cacheHome } from "./runtime-paths.mjs";
import {
  alignCanonicalPath,
  classifyBlastRadius,
  SMELTER_INFRASTRUCTURE_RETRIES,
  smeltWorktree,
  verifyRoomIntegrationRecord,
} from "./smelter.mjs";
import { acquireWorkspaceLease, assertWorkspaceLease } from "./workspace-lease.mjs";

export const NEXT_SCHEMA = "ork.next.v1";
export const NEXT_LEDGER_SCHEMA = "ork.next.ledger.v1";
export const EXIT_HUMAN_APPROVAL = 4;
const STRATEGY_VALUES = new Set(["local", "pr"]);

export const NEXT_HELP = `ork next [step|run] [--room <id>] [--max-tier <0|1|2|3>] [--approve <slug>] [--strategy local|pr] [--dry-run] [--json] [--cwd <dir>]
ork next status|plan [--room <id>] [--include-github] [--json] [--cwd <dir>] [--width 120]
ork next settle [--room <id>] [--strategy local|pr] [--json] [--cwd <dir>]
ork next loop [--room <id>] [--max-tier <0|1|2|3>] [--max-steps 10] [--max-invocations 3] [--max-failures 2] [--strategy local|pr] [--json] [--cwd <dir>]
`;

const INFRASTRUCTURE_STATES = new Set([
  "gate_infrastructure_failure",
  "review_infrastructure_failure",
]);

const BLAST_ORDER = { high: 2, low: 0, medium: 1 };
const HEALTHY_REPAIR_STATES = new Set([
  "gate_failed",
  "review_changes_requested",
  "verification_failed",
]);
const REPAIRABLE_STATES = new Set([
  "gate_failed",
  "review_changes_requested",
  "verification_failed",
  "worker_failed",
]);

function readJsonIfExists(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function resolveRepoKey(repoRoot = process.cwd()) {
  const canonical = alignCanonicalPath(repoRoot);
  const base =
    path
      .basename(canonical)
      .replaceAll(/[^A-Za-z0-9_.-]/gu, "-")
      .slice(0, 40) || "repo";
  const digest = createHash("sha1").update(canonical).digest("hex").slice(0, 12);
  return `${base}-${digest}`;
}

export function resolveNextStateDir(repoRoot = process.cwd(), env = process.env) {
  return path.join(cacheHome(env), "next-v1", resolveRepoKey(repoRoot));
}

export async function acquireNextLock(repoRoot = process.cwd(), { env = process.env } = {}) {
  const lease = await acquireWorkspaceLease(repoRoot, { env, namespace: "next-locks" });
  if (!lease.acquired) throw new Error(`ork next is already running for ${path.resolve(repoRoot)}`);
  return lease;
}

export async function releaseNextLock(lockInfo) {
  await lockInfo?.release();
}

export function readNextLedger(repoRoot = process.cwd(), { env = process.env } = {}) {
  const stateDir = resolveNextStateDir(repoRoot, env);
  const ledgerPath = path.join(stateDir, "next-ledger.json");
  const existing = readJsonIfExists(ledgerPath);
  if (existing && existing.schema === NEXT_LEDGER_SCHEMA) {
    return existing;
  }
  return {
    history: [],
    repoRoot: alignCanonicalPath(repoRoot),
    schema: NEXT_LEDGER_SCHEMA,
    updatedAt: null,
    worktrees: {},
  };
}

export async function writeNextLedger(
  repoRoot = process.cwd(),
  patch = {},
  { env = process.env } = {},
) {
  const lease = await acquireWorkspaceLease(repoRoot, { env, namespace: "next-ledger" });
  if (!lease.acquired) throw new Error("Next ledger is busy");
  try {
    assertWorkspaceLease(lease);
    const stateDir = resolveNextStateDir(repoRoot, env);
    mkdirSync(stateDir, { mode: 0o700, recursive: true });
    const ledgerPath = path.join(stateDir, "next-ledger.json");
    const existing = readNextLedger(repoRoot, { env });
    const nowIso = new Date().toISOString();
    const nextHistory = Array.isArray(patch.history)
      ? patch.history.slice(-50)
      : [
          ...(existing.history || []),
          ...(patch.historyEntry ? [{ executedAt: nowIso, ...patch.historyEntry }] : []),
        ].slice(-50);
    const nextWorktrees = {
      ...existing.worktrees,
      ...patch.worktrees,
    };
    const updated = {
      history: nextHistory,
      repoRoot: alignCanonicalPath(repoRoot),
      schema: NEXT_LEDGER_SCHEMA,
      updatedAt: patch.updatedAt || nowIso,
      worktrees: nextWorktrees,
    };
    const temporaryPath = `${ledgerPath}.tmp-${randomUUID()}`;
    const descriptor = openSync(temporaryPath, "wx", 0o600);
    try {
      writeFileSync(descriptor, `${JSON.stringify(updated, null, 2)}\n`);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporaryPath, ledgerPath);
    const directory = openSync(stateDir, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    return updated;
  } finally {
    await lease.release();
  }
}

function parsePorcelainWorktrees(porcelainText) {
  const blocks = String(porcelainText || "")
    .trim()
    .split(/\r?\n\r?\n/u)
    .map((block) => block.trim())
    .filter(Boolean);
  const worktrees = [];
  for (const block of blocks) {
    const entry = { branch: null, detached: false, head: null, worktree: null };
    for (const rawLine of block.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        entry.worktree = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        entry.head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        entry.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "detached") {
        entry.detached = true;
      }
    }
    if (entry.worktree) worktrees.push(entry);
  }
  return worktrees;
}

function resolveGitSha(cwd, ref, execFileSyncFn = execFileSync) {
  try {
    const out = String(
      execFileSyncFn("git", ["rev-parse", ref], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }) ?? "",
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function discoverManagedWorktrees(
  repoRoot = process.cwd(),
  { execFileSyncFn = execFileSync, targetBranch = "main" } = {},
) {
  const resolvedRoot = path.resolve(repoRoot);
  const canonicalRoot = alignCanonicalPath(resolvedRoot);
  let porcelain;
  try {
    porcelain = String(
      execFileSyncFn("git", ["worktree", "list", "--porcelain"], {
        cwd: resolvedRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }) ?? "",
    );
  } catch {
    return [];
  }
  const rawEntries = parsePorcelainWorktrees(porcelain);
  const managed = [];
  const targetHeadSha = resolveGitSha(resolvedRoot, targetBranch, execFileSyncFn);

  for (const entry of rawEntries) {
    const worktreePath = path.resolve(entry.worktree);
    if (alignCanonicalPath(worktreePath) === canonicalRoot) continue;
    const gitDir = resolveWorktreeGitDir(worktreePath);
    const markerPath = resolveWorktreeMarkerPath(worktreePath) || path.join(gitDir, "orkest.json");
    const marker = readJsonIfExists(markerPath);
    if (!marker || typeof marker !== "object" || marker.disposable === false) continue;

    const taskSpecPath = resolveTaskSpecPath(worktreePath);
    const taskSpec =
      readJsonIfExists(taskSpecPath) ||
      readJsonIfExists(path.join(gitDir, "task-spec.json")) ||
      readJsonIfExists(path.join(worktreePath, ".orkest-task-spec.json"));
    const foundryStatePath = resolveFoundryStatePath(worktreePath);
    const loadedState = loadFoundryState(worktreePath);
    const foundryState = loadedState.state;
    const stateProblem = ["missing", "ok"].includes(loadedState.kind) ? null : loadedState;

    const counted = countCommitsAhead(worktreePath, targetBranch, { execFileSyncFn });
    const commitsAhead = counted.resolved
      ? counted.commitsAhead
      : Number(foundryState?.commitsAhead ?? 0);
    const dirtyCheck = hasWorktreeDirtyChanges(worktreePath, { execFileSyncFn });
    const allowPaths = taskSpec?.allow_paths ?? foundryState?.allowPaths ?? [];
    const blastRadius = foundryState?.blastRadius || classifyBlastRadius(allowPaths);
    const branch = entry.branch || marker.branch || foundryState?.branch || null;
    const head =
      entry.head ||
      foundryState?.headSha ||
      resolveWorktreeHeadSha(worktreePath, { execFileSyncFn });

    managed.push({
      allowPaths,
      archetype: taskSpec?.metadata?.archetype || marker.archetype || null,
      blastRadius,
      branch,
      commitsAhead,
      disposable: marker.disposable !== false,
      engine: marker.engine || taskSpec?.engine || foundryState?.lastRun?.engine || "codex",
      foundryState,
      foundryStatePath,
      stateProblem,
      gitDir,
      head,
      isDirty: dirtyCheck.isDirty,
      issue: marker.issue ?? taskSpec?.issue ?? foundryState?.issue?.number ?? null,
      marker,
      markerPath,
      parentCwd: marker.parentCwd || resolvedRoot,
      path: worktreePath,
      slug: marker.slug || foundryState?.worktreeSlug || path.basename(worktreePath),
      targetHeadSha,
      taskSpec,
      taskSpecPath,
      verifyCommand:
        foundryState?.verifyCommand ||
        taskSpec?.verify_command ||
        taskSpec?.development_checks?.[0] ||
        "./scripts/check.sh",
      worktreePath,
    });
  }

  return managed;
}

function blockedRepair(reason) {
  return { mode: "blocked", reason };
}

function resumeRoute(worktree, lastRun) {
  const { engine, sessionId, resultPath, accountId } = lastRun;
  if (
    [engine, sessionId, resultPath].some((v) => !(typeof v === "string" && v.trim())) ||
    !path.isAbsolute(resultPath) ||
    path.basename(resultPath) !== "result.json"
  )
    return blockedRepair("Missing engine, session or audited result for repair");
  const saved = readRunnerReceipt(resultPath);
  if (
    saved?.schema !== "agent-executor.result.v2" ||
    saved.engine !== engine ||
    saved.session_id !== sessionId ||
    !saved.repository ||
    alignCanonicalPath(saved.repository) !== alignCanonicalPath(worktree.worktreePath) ||
    typeof saved.model !== "string" ||
    !saved.model.trim() ||
    (lastRun.model && lastRun.model !== saved.model && lastRun.model !== saved.requested_model) ||
    (lastRun.profileScope && lastRun.profileScope !== saved.profile_scope) ||
    (lastRun.taskFingerprint && lastRun.taskFingerprint !== saved.task_fingerprint) ||
    (accountId ?? null) !== (saved.account_id ?? null) ||
    !saved.profile_scope ||
    !saved.task_fingerprint
  )
    return blockedRepair(
      "Repair receipt does not establish the previous session, checkout and model",
    );
  // Python validates scope, billing, profile, task, effort and verification before invoking the CLI.
  return {
    engine,
    model: saved.model,
    accountId,
    effort: saved.effort?.bound,
    variant: saved.variant,
  };
}

export function buildRepairDispatchSpec(worktree, foundryState = worktree?.foundryState) {
  const status = foundryState?.status || "verification_failed";
  const lastRun = foundryState?.lastRun || {};
  const hasWarmSession = HEALTHY_REPAIR_STATES.has(status);
  let failureContext;
  switch (status) {
    case "verification_failed": {
      failureContext = `Post-builder verification command (${worktree.verifyCommand}) failed:\n${foundryState?.verification?.output || "Verification exited non-zero"}`;
      break;
    }
    case "gate_failed": {
      failureContext = `Smelter Stage 2 heavy gate (${worktree.verifyCommand}) failed:\n${foundryState?.gateError || "Heavy gate exited non-zero"}`;
      break;
    }
    case "review_changes_requested": {
      failureContext = `Smelter Stage 3 cross-vendor cold review requested changes:\n${foundryState?.findings || "Address review findings"}`;
      break;
    }
    default: {
      failureContext = `Previous builder attempt failed (${foundryState?.verification?.reason || status}). Implement the task-spec cleanly within allow_paths.`;
      break;
    }
  }

  const prompt = [
    `Bounded self-repair attempt ${(foundryState?.attemptCount ?? 1) + 1} of ${foundryState?.maxAttempts ?? 2} for ${worktree.slug}.`,
    failureContext,
    `Fix the root cause strictly within allow_paths (${(worktree.allowPaths || []).join(", ") || "task scope"}) and ensure '${enforceScopedVerifyCommand(worktree.verifyCommand)}' passes.`,
  ].join("\n\n");

  const specPath = worktree.taskSpecPath || resolveTaskSpecPath(worktree.worktreePath);
  // Recomputed under the workspace lease. The runner also checks the bytes it parses.
  const digest = foundryState?.taskSpecSha256;
  if ((!hasWarmSession || digest != null) && !matchesTaskSpec(specPath, digest))
    return blockedRepair(
      "Task specification changed or lacks an original digest. Review before retrying.",
    );
  const taskArgs = ["--task-spec", specPath, ...(digest ? ["--expected-task-sha256", digest] : [])];
  const scopedVerify = enforceScopedVerifyCommand(worktree.verifyCommand);

  if (hasWarmSession) {
    const route = resumeRoute(worktree, lastRun);
    if (route.mode === "blocked") return route;
    const { engine, model, accountId, effort, variant } = route;
    const args = [
      "--cwd",
      worktree.worktreePath,
      ...taskArgs,
      "--engine",
      engine,
      "--model",
      model,
      ...(accountId ? ["--account", accountId] : []),
      ...(variant ? ["--variant", variant] : []),
      ...(!variant && effort ? ["--effort", effort] : []),
      "--session",
      lastRun.sessionId.trim(),
      "--resume-result",
      lastRun.resultPath.trim(),
      "--verify-command",
      scopedVerify,
      "--repair-context",
      prompt.slice(0, 16_384).replaceAll("\0", ""),
    ];
    return {
      args,
      engine,
      mode: "warm_resume",
      variant,
      effort,
      accountId,
      model,
      prompt,
      resumeResultPath: lastRun.resultPath.trim(),
      sessionId: lastRun.sessionId.trim(),
      status,
      verifyCommand: scopedVerify,
      worktreePath: worktree.worktreePath,
    };
  }

  // A pinned account must never silently become another provider's default.

  const currentEngine = lastRun.engine || worktree.engine;
  const altRoute = lastRun.accountId
    ? lastRun.engine &&
      lastRun.model && {
        engine: lastRun.engine,
        model: lastRun.model,
        account: lastRun.accountId,
        tags: [],
        effort: lastRun.effort,
        variant: lastRun.variant,
      }
    : routeCandidatesForRole(worktree.archetype || "debug-invariants").find(
        (candidate) => candidate.engine && candidate.model && candidate.engine !== currentEngine,
      );
  if (!altRoute || altRoute.tags.length > 0 || altRoute.claudeConfigDir)
    return blockedRepair(
      "No eligible alternate repair route without additional account constraints",
    );
  const args = [
    "--cwd",
    worktree.worktreePath,
    ...taskArgs,
    ...(worktree.archetype ? ["--task-archetype", worktree.archetype] : []),
    "--engine",
    altRoute.engine,
    ...(altRoute.account ? ["--account", altRoute.account] : []),
    "--model",
    altRoute.model,
    ...(altRoute.variant ? ["--variant", altRoute.variant] : []),
    ...(!altRoute.variant && altRoute.effort ? ["--effort", altRoute.effort] : []),
    "--verify-command",
    scopedVerify,
    "--repair-context",
    prompt.slice(0, 16_384).replaceAll("\0", ""),
  ];
  return {
    args,
    effort: altRoute.effort,
    variant: altRoute.variant,
    engine: altRoute.engine,
    mode: "fresh_reset",
    accountId: altRoute.account,
    model: altRoute.model,
    prompt,
    resumeResultPath: null,
    sessionId: null,
    status,
    verifyCommand: scopedVerify,
    worktreePath: worktree.worktreePath,
  };
}

function matchesApproveTarget(worktree, approveTarget) {
  if (!approveTarget || typeof approveTarget !== "string") return false;
  const cleaned = approveTarget.trim();
  if (!cleaned) return false;
  return (
    worktree.slug === cleaned ||
    worktree.branch === cleaned ||
    worktree.path === path.resolve(cleaned) ||
    path.basename(worktree.path) === cleaned ||
    (worktree.issue !== null && String(worktree.issue) === cleaned.replace(/^#/u, ""))
  );
}

function isSameRebaseConflict(worktree) {
  const state = worktree.foundryState;
  if (state?.status !== "rebase_conflict") return false;
  const conflictOn = state.rebase?.conflictOn;
  if (!conflictOn) return true;
  const isSameWorktreeSha =
    !conflictOn.worktreeHeadSha || !worktree.head || conflictOn.worktreeHeadSha === worktree.head;
  const isSameTargetSha =
    !conflictOn.targetHeadSha ||
    !worktree.targetHeadSha ||
    conflictOn.targetHeadSha === worktree.targetHeadSha;
  return isSameWorktreeSha && isSameTargetSha;
}

function hasStaleVerification(worktree) {
  const commit = worktree.foundryState?.verification?.candidate?.commit;
  return !commit || commit !== worktree.head || worktree.isDirty;
}

export async function evaluateNextCandidates({
  approve = null,
  cwd = process.cwd(),
  discoverWorktreesFn = discoverManagedWorktrees,
  env = process.env,
  execFileSyncFn = execFileSync,
  execGhFn = null,
  getAccountsFn = null,
  includeGithub = false,
  observeRoomFn = observeRoom,
  openIssues = null,
  policy: policyOverride = null,
  room = null,
  roomId = null,
  targetBranch = "main",
} = {}) {
  const repoRoot = path.resolve(cwd);
  const worktrees = await discoverWorktreesFn(repoRoot, { execFileSyncFn, targetBranch });

  let observedRoom = room;
  if (!observedRoom && roomId && typeof observeRoomFn === "function") {
    try {
      observedRoom = await observeRoomFn(roomId, { root: mailboxRoot() });
    } catch {
      observedRoom = null;
    }
  }

  const tier0 = [];
  const tier1 = [];
  const tier2 = [];
  const tier3 = [];
  const busy = [];

  if (observedRoom && Array.isArray(observedRoom.agents)) {
    const notRecovered = observedRoom.agents.filter(
      (agent) => agent.dispatch && ["review", "unknown"].includes(agent.status),
    );
    if (notRecovered.length > 0) {
      tier0.push({
        id: `tier0:recover_room:${observedRoom.id}`,
        kind: "recover_room",
        roomId: observedRoom.id,
        summary: `Recover ${notRecovered.length} finished room dispatch(es) in ${observedRoom.id}`,
        target: observedRoom.id,
        tier: 0,
      });
    }

    // An answered consultation keeps its question, and a finished member has nothing left to ask.
    const blockedAgents = observedRoom.agents.filter(
      (agent) =>
        !["finished", "answered"].includes(memberDisplayState(agent)) &&
        (agent.status === "blocked" || Boolean(agent.question)),
    );
    for (const agent of blockedAgents) {
      tier3.push({
        agentId: agent.id,
        id: `tier3:room_question:${agent.id}`,
        kind: "room_question",
        question: agent.question || agent.output?.at(-1) || "Agent is blocked awaiting input",
        roomId: observedRoom.id,
        summary: `Agent ${agent.id} is blocked: ${agent.question || "awaiting human guidance"}`,
        target: agent.id,
        tier: 3,
      });
    }
  }

  for (const wt of worktrees) {
    if (wt.stateProblem) {
      tier3.push({
        id: `tier3:state_unreadable:${wt.slug}`,
        kind: "state_unreadable",
        tier: 3,
        target: wt.slug,
        worktree: wt,
        reason: wt.stateProblem.error,
        summary: `Worktree ${wt.slug} has unreadable Foundry state (${wt.stateProblem.kind})`,
      });
      continue;
    }
    if (!wt.foundryState) continue; // Marker-only worktrees are unmanaged.
    const probe = await acquireWorkspaceLease(wt.worktreePath, { env });
    const isLeaseBusy = !probe.acquired;
    await probe.release();
    const status = wt.foundryState.status || null;
    const launcherBusy =
      ["launching", "running", "launch_uncertain"].includes(status) &&
      foundryLauncherAlive(wt.foundryState);
    if (
      isLeaseBusy ||
      (["launching", "running"].includes(status) && launcherBusy) ||
      (status === "launch_uncertain" && matchesApproveTarget(wt, approve) && launcherBusy)
    ) {
      busy.push({
        id: `busy:${wt.slug}`,
        kind: "busy",
        target: wt.slug,
        tier: null,
        summary: `Worktree ${wt.slug} is busy`,
        worktree: wt,
      });
      continue;
    }
    if (
      ["launching", "running"].includes(status) ||
      (status === "launch_uncertain" && matchesApproveTarget(wt, approve))
    ) {
      const kind =
        status === "launch_uncertain" ? "approve_launch_uncertain" : "settle_launch_uncertain";
      tier0.push({
        id: `tier0:${kind}:${wt.slug}`,
        kind,
        target: wt.slug,
        tier: 0,
        summary: `${kind} ${wt.slug}`,
        worktree: wt,
      });
      continue;
    }
    if (status === "launch_uncertain") {
      tier3.push({
        id: `tier3:launch_uncertain:${wt.slug}`,
        kind: "launch_uncertain",
        tier: 3,
        target: wt.slug,
        worktree: wt,
        summary: `Launch outcome uncertain for ${wt.slug}; resolve with --approve ${wt.slug}`,
      });
      continue;
    }

    if (status === "abandoned") continue;

    if (status === "merged") {
      if (wt.disposable) {
        tier0.push({
          id: `tier0:prune_merged_worktree:${wt.slug}`,
          kind: "prune_merged_worktree",
          summary: `Prune merged disposable worktree ${wt.slug} (${wt.branch})`,
          target: wt.slug,
          tier: 0,
          worktree: wt,
        });
      }
      continue;
    }

    if (status === "pr_opened") continue;

    if (RECONCILABLE_PR_STATUSES.includes(status)) {
      // An interrupted PR creation: retry discovery (no push, no create) before anything else.
      if (wt.foundryState.prReconcile) {
        tier1.push({
          blastRadius: wt.blastRadius,
          id: `tier1:reconcile_pr:${wt.slug}`,
          kind: "reconcile_pr",
          tier: 1,
          target: wt.slug,
          worktree: wt,
          summary: `Reconcile the pull request for ${wt.slug} (${status}); lookup only, no push or create`,
        });
      }
      continue;
    }
    if (INFRASTRUCTURE_STATES.has(status)) {
      const retry = wt.foundryState.infrastructureRetry;
      const failures = retry?.candidateCommit === wt.head ? retry.count : 0;
      if (failures <= SMELTER_INFRASTRUCTURE_RETRIES) {
        tier1.push({
          blastRadius: wt.blastRadius,
          id: `tier1:retry_infrastructure:${wt.slug}`,
          kind: "retry_infrastructure",
          tier: 1,
          target: wt.slug,
          worktree: wt,
          summary: `Retry ${wt.slug}: ${status} (automatic retry ${Math.max(1, failures)}/${SMELTER_INFRASTRUCTURE_RETRIES}; no code repair)`,
        });
      } else {
        tier3.push({
          id: `tier3:infrastructure_retry_exhausted:${wt.slug}`,
          kind: "infrastructure_retry_exhausted",
          tier: 3,
          target: wt.slug,
          worktree: wt,
          reason: `${status}: automatic infrastructure retries exhausted`,
          summary: `${wt.slug}: ${status}; ${SMELTER_INFRASTRUCTURE_RETRIES} infrastructure retries exhausted, candidate not marked failing`,
        });
      }
      continue;
    }
    if (status === "not_reviewed") {
      tier1.push({
        blastRadius: wt.blastRadius,
        id: `tier1:review_worktree:${wt.slug}`,
        kind: "smelt_worktree",
        tier: 1,
        target: wt.slug,
        worktree: wt,
        summary: `Review ${wt.slug}: not_reviewed; no clean review recorded`,
      });
      continue;
    }

    const attemptCount = wt.foundryState?.attemptCount ?? 1;
    const maxAttempts = wt.foundryState?.maxAttempts ?? 2;

    if (REPAIRABLE_STATES.has(status) && attemptCount >= maxAttempts) {
      tier0.push({
        id: `tier0:escalate_exhausted_worktree:${wt.slug}`,
        kind: "escalate_exhausted_worktree",
        summary: `Mark ${wt.slug} as needs_human after exhausting ${attemptCount}/${maxAttempts} attempts (${status})`,
        target: wt.slug,
        tier: 0,
        worktree: wt,
      });
      tier3.push({
        id: `tier3:needs_human:${wt.slug}`,
        kind: "needs_human",
        reason: `Exhausted ${attemptCount}/${maxAttempts} repair attempts (${status})`,
        summary: `Worktree ${wt.slug} exhausted ${attemptCount}/${maxAttempts} attempts (${status}) and requires human review`,
        target: wt.slug,
        tier: 3,
        worktree: wt,
      });
      continue;
    }

    if (
      ["needs_human", "scope_violated", "commit_failed", "verification_mutated_workspace"].includes(
        status,
      )
    ) {
      tier3.push({
        id: `tier3:${status}:${wt.slug}`,
        kind: status,
        reason:
          status === "scope_violated"
            ? `Modified files outside allow_paths: ${(wt.foundryState?.scopeViolations || []).join(", ")}`
            : wt.foundryState?.verification?.reason ||
              wt.foundryState?.reason ||
              "Escalated to human review",
        summary: `Worktree ${wt.slug} requires human intervention (${status})`,
        target: wt.slug,
        tier: 3,
        worktree: wt,
      });
      continue;
    }

    if (status === "rebase_conflict") {
      if (isSameRebaseConflict(wt)) {
        tier3.push({
          id: `tier3:rebase_conflict:${wt.slug}`,
          kind: "rebase_conflict",
          reason: `Rebase conflict onto ${targetBranch} (${wt.foundryState?.rebase?.conflictOn?.targetHeadSha || "HEAD"})`,
          summary: `Worktree ${wt.slug} has a rebase conflict with ${targetBranch}`,
          target: wt.slug,
          tier: 3,
          worktree: wt,
        });
        continue;
      }
      // Target branch or worktree HEAD moved! Re-eligible for smelting:
      tier1.push({
        blastRadius: wt.blastRadius,
        id: `tier1:smelt_worktree:${wt.slug}`,
        kind: "smelt_worktree",
        summary: `Retry smelting ${wt.slug} after ${targetBranch} advanced`,
        target: wt.slug,
        tier: 1,
        worktree: wt,
      });
      continue;
    }

    if (status === "awaiting_human_approval") {
      if (matchesApproveTarget(wt, approve)) {
        tier1.push({
          approveHighBlast: wt.foundryState?.candidate?.commit,
          blastRadius: wt.blastRadius,
          id: `tier1:smelt_approved:${wt.slug}`,
          kind: "smelt_approved",
          summary: `Smelt human-approved high-blast worktree ${wt.slug} into ${targetBranch}`,
          target: wt.slug,
          tier: 1,
          worktree: wt,
        });
      } else {
        tier3.push({
          blastRadius: wt.blastRadius,
          id: `tier3:awaiting_human_approval:${wt.slug}`,
          kind: "awaiting_human_approval",
          reason: `High blast radius change in ${wt.slug} requires --approve ${wt.slug}`,
          summary: `Worktree ${wt.slug} (blast=high) review=${wt.foundryState?.evidence?.review?.result || "not_reviewed"} and awaits 'ork next --approve ${wt.slug}'`,
          target: wt.slug,
          tier: 3,
          worktree: wt,
        });
      }
      continue;
    }

    if (
      (!status && (wt.commitsAhead > 0 || wt.isDirty)) ||
      (status === "verified" && hasStaleVerification(wt))
    ) {
      tier0.push({
        id: `tier0:reconcile_worktree_verify:${wt.slug}`,
        kind: "reconcile_worktree_verify",
        summary: `Run scoped verification on notIndexed worktree ${wt.slug}`,
        target: wt.slug,
        tier: 0,
        worktree: wt,
      });
      continue;
    }

    if (status === "verified" && wt.commitsAhead > 0) {
      tier1.push({
        blastRadius: wt.blastRadius,
        id: `tier1:smelt_worktree:${wt.slug}`,
        kind: "smelt_worktree",
        summary: `Smelt verified worktree ${wt.slug} (${wt.branch} -> ${targetBranch}, blast=${wt.blastRadius})`,
        target: wt.slug,
        tier: 1,
        worktree: wt,
      });
      continue;
    }

    if (!REPAIRABLE_STATES.has(status) || attemptCount >= maxAttempts) continue;

    const repairSpec = buildRepairDispatchSpec(wt, wt.foundryState);
    if (repairSpec.mode === "blocked") {
      tier3.push({
        id: `tier3:repair_blocked:${wt.slug}`,
        kind: "repair_blocked",
        reason: repairSpec.reason,
        summary: `${wt.slug}: ${repairSpec.reason}`,
        target: wt.slug,
        tier: 3,
        worktree: wt,
      });
      continue;
    }
    tier2.push({
      attemptNumber: attemptCount + 1,
      id: `tier2:repair_worktree:${wt.slug}`,
      kind: "repair_worktree",
      maxAttempts,
      repairMode: repairSpec.mode,
      repairSpec,
      summary: `Repair ${wt.slug} (${status}, attempt ${attemptCount + 1}/${maxAttempts}, mode=${repairSpec.mode})`,
      target: wt.slug,
      tier: 2,
      worktree: wt,
    });
  }

  tier1.sort((a, b) => {
    if (a.kind === "smelt_approved" && b.kind !== "smelt_approved") return -1;
    if (b.kind === "smelt_approved" && a.kind !== "smelt_approved") return 1;
    const blastDiff = (BLAST_ORDER[a.blastRadius] ?? 1) - (BLAST_ORDER[b.blastRadius] ?? 1);
    if (blastDiff !== 0) return blastDiff;
    return String(a.target).localeCompare(String(b.target));
  });

  if (
    includeGithub &&
    (Array.isArray(openIssues) || typeof execGhFn === "function" || getAccountsFn)
  ) {
    try {
      const accounts =
        typeof getAccountsFn === "function" ? await getAccountsFn() : await getAccounts();
      const filePolicy = await loadFactoryPolicy();
      let resolvedIssues = openIssues;
      if (!Array.isArray(resolvedIssues) && typeof execGhFn === "function") {
        resolvedIssues = await execGhFn(
          [
            "issue",
            "list",
            "--state",
            "open",
            "--limit",
            "100",
            "--json",
            "number,title,labels,body",
          ],
          { cwd: repoRoot },
        );
      }
      if (Array.isArray(resolvedIssues) && resolvedIssues.length > 0) {
        const policy = { ...filePolicy, openIssues: resolvedIssues, ...policyOverride };
        const lanes = buildLanes(accounts);
        const activeAllowPaths = worktrees
          .filter(
            (wt) =>
              !["abandoned", "merged"].includes(wt.foundryState?.status || "") &&
              Array.isArray(wt.allowPaths) &&
              wt.allowPaths.length > 0,
          )
          .map((wt) => wt.allowPaths);
        const extraActive = collectActiveWorktreeAllowPaths(repoRoot, { execFileSyncFn });
        const combinedActivePaths = [...activeAllowPaths, ...extraActive];
        const batch = planBatch(resolvedIssues, lanes, combinedActivePaths, policy);
        if (batch.length > 0) {
          const expiringMatches = batch.filter((match) => match.pool?.expiring === true);
          const isParallelExpiring = expiringMatches.length > 1;
          const selectedMatches = isParallelExpiring ? expiringMatches : [batch[0]];
          tier2.push({
            batch: selectedMatches,
            id: `tier2:dispatch_foundry:${selectedMatches.map((m) => `#${m.issue.number}`).join(",")}`,
            issueNumbers: selectedMatches.map((m) => m.issue.number),
            kind: "dispatch_foundry",
            parallelExpiring: isParallelExpiring,
            summary: isParallelExpiring
              ? `Dispatch ${selectedMatches.length} disjoint issues (${selectedMatches.map((m) => `#${m.issue.number}`).join(", ")}) in parallel across expiring pools`
              : `Dispatch ready issue #${batch[0].issue.number} (${batch[0].issue.title}) on ${batch[0].selectedRoute.engine}/${batch[0].selectedRoute.model}`,
            target: selectedMatches.map((m) => `#${m.issue.number}`).join(","),
            tier: 2,
          });
        }
      }
    } catch {
      /* Ignore GitHub / quota lookup failures during candidate discovery when offline. */
    }
  }

  // Durable continuation requests are shown, never executed here: the owning coordinator reserves one
  // (continuation_requests.py reserve) and then takes the ordinary next action.
  const continuations = Array.isArray(observedRoom?.continuations)
    ? observedRoom.continuations.map((entry) => ({ ...entry, roomId: observedRoom.id }))
    : [];
  const candidates = [...tier0, ...tier3, ...tier1, ...tier2, ...busy];
  return {
    candidates,
    continuations,
    busy,
    tier0,
    tier1,
    tier2,
    tier3,
    worktrees,
  };
}

export function sendHerdrApprovalNotification(
  title,
  body,
  { env = process.env, exec, execFileSyncFn, exists, platform = process.platform } = {},
) {
  if (env?.HERDR_ENV === "1") {
    try {
      const runner = execFileSyncFn || execFileSync;
      runner(
        env.HERDR_BIN_PATH || "herdr",
        ["notification", "show", title, "--body", String(body || ""), "--sound", "request"],
        {
          encoding: "utf8",
          env,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      return true;
    } catch {
      return false;
    }
  }
  if (platform === "darwin") {
    return sendMacosHudToast(
      {
        body: String(body || ""),
        sound: "request",
        status: "approval",
        title: String(title || "Orkest"),
      },
      { env, exec, exists, platform },
    );
  }
  return false;
}

function refreshWorktree(wt, { execFileSyncFn = execFileSync, targetBranch = "main" } = {}) {
  const loaded = loadFoundryState(wt.worktreePath);
  if (loaded.kind !== "ok")
    return { status: loaded.kind === "missing" ? "unmanaged" : "state_unreadable" };
  const counted = countCommitsAhead(wt.worktreePath, targetBranch, { execFileSyncFn });
  const dirty = hasWorktreeDirtyChanges(wt.worktreePath, { execFileSyncFn });
  return {
    worktree: {
      ...wt,
      foundryState: loaded.state,
      head: resolveWorktreeHeadSha(wt.worktreePath, { execFileSyncFn }),
      commitsAhead: counted.resolved ? counted.commitsAhead : wt.commitsAhead,
      isDirty: dirty.isDirty,
    },
  };
}

async function executeTier0Action(action, options = {}) {
  if (!action.worktree) return executeTier0Held(action, options);
  const lease = await acquireWorkspaceLease(action.worktree.worktreePath, { env: options.env });
  if (!lease.acquired) return { action, ok: false, status: "busy" };
  try {
    assertWorkspaceLease(lease);
    const fresh = refreshWorktree(action.worktree, options);
    if (!fresh.worktree) return { action, ok: false, status: fresh.status };
    const wt = fresh.worktree;
    const state = wt.foundryState;
    if (["approve_launch_uncertain", "settle_launch_uncertain"].includes(action.kind)) {
      if (foundryLauncherAlive(state)) return { action, ok: false, status: "busy" };
      const isApproving = action.kind === "approve_launch_uncertain";
      if (
        isApproving
          ? state.status !== "launch_uncertain"
          : !["launching", "running"].includes(state.status)
      ) {
        return { action, ok: false, status: "stale" };
      }
      const status = isApproving ? "worker_failed" : "launch_uncertain";
      const updated = writeFoundryState(wt.worktreePath, {
        ...updateFoundryAttempt(state, {
          status: isApproving ? "failed" : "uncertain",
          error: isApproving
            ? "Launch uncertainty resolved by human approval"
            : "Launcher exited without a usable result",
        }),
        ...(!isApproving &&
          state.attempt?.route && {
            lastRun: foundryRunIdentity(null, state.attempt.route, "uncertain"),
          }),
        ...(isApproving && {
          approval: {
            candidateCommit: wt.head,
            policy: "launch-uncertain",
            approvedBy: "cli ork next --approve",
            at: new Date().toISOString(),
          },
        }),
        status,
      });
      return { action, ok: true, status, foundryState: updated };
    }
    let isStillEligible = false;
    switch (action.kind) {
      case "prune_merged_worktree": {
        isStillEligible = state.status === "merged";
        break;
      }
      case "escalate_exhausted_worktree": {
        isStillEligible =
          REPAIRABLE_STATES.has(state.status) && state.attemptCount >= state.maxAttempts;
        break;
      }
      case "reconcile_worktree_verify": {
        {
          isStillEligible =
            !state.status || (state.status === "verified" && hasStaleVerification(wt));
          // No default
        }
        break;
      }
    }
    if (!isStillEligible) return { action, ok: false, status: "stale" };
    return await executeTier0Held(
      { ...action, worktree: wt },
      { ...options, workspaceLease: lease },
    );
  } finally {
    await lease.release();
  }
}

async function claimPrimaryAction(action, options) {
  if (action.kind === "dispatch_foundry") {
    const leases = [];
    const matches = action.batch || [];
    for (const match of matches) {
      const lease = await acquireWorkspaceLease(
        path.join(options.cwd, `issue-${match.issue.number}`),
        { env: options.env, namespace: "next-dispatch" },
      );
      if (!lease.acquired) {
        await Promise.all(leases.map((held) => held.release()));
        return { status: "busy" };
      }
      leases.push(lease);
    }
    return { action: { ...action, dispatchLeases: leases } };
  }
  const lease = await acquireWorkspaceLease(action.worktree.worktreePath, { env: options.env });
  if (!lease.acquired) return { status: "busy" };
  let isRetained = false;
  try {
    assertWorkspaceLease(lease);
    const fresh = refreshWorktree(action.worktree, options);
    if (!fresh.worktree) return fresh;
    const wt = fresh.worktree;
    const state = wt.foundryState;
    if (state.status !== action.worktree.foundryState.status) return { status: "stale" };
    if (action.kind === "repair_worktree") {
      if (!REPAIRABLE_STATES.has(state.status) || state.attemptCount >= state.maxAttempts)
        return { status: "stale" };
      const repairSpec = buildRepairDispatchSpec(wt, state);
      if (
        repairSpec.mode === "blocked" ||
        JSON.stringify(action.repairSpec?.args) !== JSON.stringify(repairSpec.args) ||
        action.worktree.foundryState.attempt?.id !== state.attempt?.id ||
        action.worktree.foundryState.attemptCount !== state.attemptCount ||
        action.worktree.head !== wt.head
      )
        return { status: "stale" };
      const launchingState = writeFoundryState(wt.worktreePath, {
        ...createFoundryAttempt(state, { intent: "repair", route: repairSpec }),
        status: "launching",
      });
      return { action: { ...action, worktree: wt, repairSpec, launchingState } };
    }
    if (action.kind === "retry_infrastructure") {
      const retry = state.infrastructureRetry;
      if (
        !INFRASTRUCTURE_STATES.has(state.status) ||
        (retry?.candidateCommit === wt.head && retry.count > SMELTER_INFRASTRUCTURE_RETRIES)
      )
        return { status: "stale" };
    }
    if (state.status === "verified" && hasStaleVerification(wt)) return { status: "stale" };
    isRetained = true;
    return { action: { ...action, worktree: wt, claimLease: lease } };
  } finally {
    if (!isRetained) await lease.release();
  }
}

async function executeTier0Held(
  action,
  {
    cwd = process.cwd(),
    env = process.env,
    execFileSyncFn = execFileSync,
    execVerifyFn = defaultExecVerify,
    pruneMergedFn = pruneMergedWorktree,
    recoverRoomFn = recoverRoom,
    workspaceLease,
    targetBranch = "main",
  } = {},
) {
  if (action.kind === "recover_room") {
    await recoverRoomFn(action.roomId, { root: mailboxRoot(env) });
    await writeNextLedger(
      cwd,
      {
        historyEntry: {
          actionId: action.id,
          kind: action.kind,
          status: "completed",
          summary: action.summary,
          target: action.target,
          tier: 0,
        },
      },
      { env },
    );
    return { action, ok: true, status: "completed" };
  }

  if (action.kind === "escalate_exhausted_worktree") {
    const wt = action.worktree;
    const prevStatus = wt.foundryState?.status || "verification_failed";
    const state = writeFoundryState(wt.worktreePath, {
      escalatedFrom: prevStatus,
      reason: `Exhausted ${wt.foundryState?.attemptCount ?? 2}/${wt.foundryState?.maxAttempts ?? 2} attempts (${prevStatus})`,
      status: "needs_human",
      targetBranch,
    });
    await writeNextLedger(
      cwd,
      {
        historyEntry: {
          actionId: action.id,
          kind: action.kind,
          status: "escalated",
          summary: action.summary,
          target: wt.slug,
          tier: 0,
        },
        worktrees: {
          [wt.slug]: {
            attemptCount: state.attemptCount,
            lastAction: action.kind,
            status: "needs_human",
            updatedAt: state.updatedAt,
          },
        },
      },
      { env },
    );
    return { action, foundryState: state, ok: true, status: "escalated" };
  }

  if (action.kind === "prune_merged_worktree") {
    const wt = action.worktree;
    // Recoverable only: the common helper quarantines a proven-merged worktree (branch, registration
    // and links preserved) or retains it. This path never removes a worktree or deletes a branch.
    const room = verifyRoomIntegrationRecord(wt.marker, wt.foundryState, {
      worktreePath: wt.worktreePath,
    });
    const pruned = await pruneMergedFn({
      repoRoot: cwd,
      worktreePath: wt.worktreePath,
      targetBranch: wt.foundryState?.targetBranch ?? targetBranch,
      env,
      execFileSyncFn,
      assertHeld: () => assertWorkspaceLease(workspaceLease),
      allowRoomId: room.ok && room.isRoomIntegrated ? wt.marker.roomId : undefined,
    });
    const status = pruned.pruned ? "pruned" : "prune_refused";
    await writeNextLedger(
      cwd,
      {
        historyEntry: {
          actionId: action.id,
          kind: action.kind,
          status,
          summary: action.summary,
          target: wt.slug,
          tier: 0,
          ...(pruned.pruned
            ? { quarantine: pruned.destination }
            : { reasons: pruned.reasons ?? [pruned.status] }),
        },
        worktrees: {
          [wt.slug]: {
            attemptCount: wt.foundryState?.attemptCount ?? 1,
            lastAction: action.kind,
            status,
            updatedAt: new Date().toISOString(),
          },
        },
      },
      { env },
    );
    return { action, ok: pruned.pruned, status, quarantine: pruned };
  }

  if (action.kind === "reconcile_worktree_verify") {
    const wt = action.worktree;
    const normalizedVerify = enforceScopedVerifyCommand(wt.verifyCommand);
    const checked = await verifyBuilderWorktree(wt.worktreePath, {
      issue: wt.issue,
      allowPaths: wt.allowPaths,
      targetBranch,
      command: normalizedVerify,
      execFileSyncFn,
      execVerifyFn,
      assertHeld: () => assertWorkspaceLease(workspaceLease),
    });
    const isVerifyOk = checked.verification.ok;
    const commitsAhead = checked.commitsAhead;
    const newStatus = checked.status;
    const state = writeFoundryState(wt.worktreePath, {
      attemptCount: wt.foundryState?.attemptCount ?? 1,
      branch: wt.branch,
      commitsAhead,
      headSha: resolveWorktreeHeadSha(wt.worktreePath, { execFileSyncFn }) || wt.head,
      issue: wt.issue ? { number: wt.issue, title: "" } : null,
      status: newStatus,
      targetBranch,
      verification: checked.verification,
      ...(checked.scopeViolations && { scopeViolations: checked.scopeViolations }),
      verifyCommand: normalizedVerify,
    });
    await writeNextLedger(
      cwd,
      {
        historyEntry: {
          actionId: action.id,
          kind: action.kind,
          status: newStatus,
          summary: action.summary,
          target: wt.slug,
          tier: 0,
        },
        worktrees: {
          [wt.slug]: {
            attemptCount: state.attemptCount,
            lastAction: action.kind,
            status: newStatus,
            updatedAt: state.updatedAt,
          },
        },
      },
      { env },
    );
    return { action, foundryState: state, ok: isVerifyOk, status: newStatus };
  }

  return { action, ok: true, status: "noop" };
}

async function reconcileClaimedPr(
  action,
  { cwd, env, execFileSyncFn, reconcilePrFn, targetBranch },
) {
  const wt = action.worktree;
  const room = verifyRoomIntegrationRecord(wt.marker, wt.foundryState, {
    worktreePath: wt.worktreePath,
  });
  try {
    return await reconcilePrFn({
      worktreePath: wt.worktreePath,
      baseBranch: wt.foundryState?.targetBranch ?? targetBranch,
      priorState: wt.foundryState,
      execFileSyncFn,
      env,
      assertHeld: () => assertWorkspaceLease(action.claimLease),
      owningRoomId: room.ok && room.isRoomIntegrated ? wt.marker.roomId : undefined,
      cwd,
    });
  } finally {
    await action.claimLease?.release();
  }
}

async function executePrimaryAction(
  action,
  {
    cwd = process.cwd(),
    env = process.env,
    execAgentFn = defaultExecAgent,
    execFileSyncFn = execFileSync,
    execGhFn,
    execVerifyFn = defaultExecVerify,
    gateRunner,
    getAccountsFn,
    notifyFn,
    openIssues,
    policy,
    provisionWorktreeFn,
    reconcilePrFn = reconcilePullRequest,
    reviewRunner,
    runnerScriptPath,
    smeltWorktreeFn = smeltWorktree,
    stdout = process.stdout,
    strategy: requestedStrategy,
    targetBranch = "main",
  } = {},
) {
  if (action.tier === 1) {
    const wt = action.worktree;
    // Effective strategy: an in-progress operation keeps its persisted choice; otherwise the explicit
    // request, then a persisted choice, then local (legacy ledgers have no strategy at all).
    const prior = readNextLedger(cwd, { env }).worktrees?.[wt.slug];
    const persisted = STRATEGY_VALUES.has(prior?.strategy) ? prior.strategy : undefined;
    const isInProgress = prior?.operation === "in_progress" && persisted !== undefined;
    if (isInProgress && requestedStrategy !== undefined && requestedStrategy !== persisted) {
      await action.claimLease?.release();
      const error = `strategy ${persisted} is in progress for ${wt.slug}; retry with --strategy ${persisted} or omit it`;
      return {
        action,
        error,
        exitCode: 2,
        ok: false,
        status: "strategy_conflict",
      };
    }
    const resumed = isInProgress ? persisted : (requestedStrategy ?? persisted ?? "local");
    const strategy = action.kind === "reconcile_pr" ? "pr" : resumed;
    const isStrategyStored = requestedStrategy !== undefined || persisted !== undefined;
    const strategyFields = (operation) =>
      isStrategyStored || strategy === "pr" ? { operation, strategy } : {};
    if (strategy === "pr") {
      await writeNextLedger(
        cwd,
        {
          worktrees: {
            [wt.slug]: {
              ...prior,
              ...strategyFields("in_progress"),
              updatedAt: new Date().toISOString(),
            },
          },
        },
        { env },
      );
    }
    const resumableStatuses = new Set(["pr_creating", "pr_unverified", "pr_lookup_failed"]);
    try {
      const smeltRes =
        action.kind === "reconcile_pr"
          ? await reconcileClaimedPr(action, {
              cwd,
              env,
              execFileSyncFn,
              reconcilePrFn,
              targetBranch,
            })
          : await smeltWorktreeFn(wt, {
              strategy,
              approveHighBlast: action.approveHighBlast,
              approvedBy: "cli ork next --approve",
              env,
              workspaceLease: action.claimLease,
              cwd,
              execFileSyncFn,
              gateRunner,
              reviewRunner,
              targetBranch,
            });
      const finalStatus = smeltRes.status || (smeltRes.ok ? "merged" : "failed");
      await writeNextLedger(
        cwd,
        {
          historyEntry: {
            actionId: action.id,
            kind: action.kind,
            status: finalStatus,
            summary: action.summary,
            target: wt.slug,
            tier: 1,
          },
          worktrees: {
            [wt.slug]: {
              attemptCount: wt.foundryState?.attemptCount ?? 1,
              lastAction: action.kind,
              ...strategyFields(resumableStatuses.has(finalStatus) ? "in_progress" : "settled"),
              status: finalStatus,
              updatedAt: new Date().toISOString(),
            },
          },
        },
        { env },
      );
      if (smeltRes.awaitingApproval || finalStatus === "awaiting_human_approval") {
        if (typeof notifyFn === "function") {
          notifyFn(`Orkest: Approval needed (${wt.slug})`, action.summary);
        } else {
          sendHerdrApprovalNotification(
            `Orkest: Approval needed (${wt.slug})`,
            `High blast radius worktree ${wt.slug} awaits 'ork next --approve ${wt.slug}'`,
            { env, execFileSyncFn },
          );
        }
        return {
          action,
          awaitingApproval: true,
          exitCode: EXIT_HUMAN_APPROVAL,
          ok: false,
          result: smeltRes,
          status: "awaiting_human_approval",
        };
      }
      return {
        action,
        exitCode: 0,
        ok: Boolean(smeltRes.ok),
        result: smeltRes,
        status: finalStatus,
      };
    } catch (error) {
      const loadedState = loadFoundryState(wt.worktreePath);
      const updatedState = loadedState.state;
      const stateProblem = ["missing", "ok"].includes(loadedState.kind) ? null : loadedState;
      const failureStatus = stateProblem
        ? "state_unreadable"
        : updatedState?.status || "smelt_failed";
      await writeNextLedger(
        cwd,
        {
          historyEntry: {
            actionId: action.id,
            error: error?.message || String(error),
            kind: action.kind,
            status: failureStatus,
            summary: action.summary,
            target: wt.slug,
            tier: 1,
          },
          worktrees: {
            [wt.slug]: {
              attemptCount: updatedState?.attemptCount ?? wt.foundryState?.attemptCount ?? 1,
              lastAction: action.kind,
              // A thrown PR operation may have pushed already, so it stays resumable with its choice.
              ...strategyFields(strategy === "pr" ? "in_progress" : "settled"),
              status: failureStatus,
              updatedAt: new Date().toISOString(),
            },
          },
        },
        { env },
      );
      if (["rebase_conflict", "scope_violated", "state_unreadable"].includes(failureStatus)) {
        if (typeof notifyFn === "function") {
          notifyFn(`Orkest: ${wt.slug} ${failureStatus}`, error?.message || action.summary);
        } else {
          sendHerdrApprovalNotification(
            `Orkest: ${wt.slug} ${failureStatus}`,
            error?.message || action.summary,
            { env, execFileSyncFn },
          );
        }
        return {
          action,
          error: error?.message || String(error),
          exitCode: EXIT_HUMAN_APPROVAL,
          ok: false,
          status: failureStatus,
        };
      }
      return {
        action,
        error: error?.message || String(error),
        exitCode: 1,
        ok: false,
        status: failureStatus,
      };
    } finally {
      await action.claimLease?.release();
    }
  }

  if (action.kind === "repair_worktree") {
    const wt = action.worktree;
    const repairSpec = action.repairSpec || buildRepairDispatchSpec(wt, wt.foundryState);
    const nextAttempt = action.launchingState.attemptCount;
    const maxAttempts = action.launchingState.maxAttempts;
    const { agentResult, outcome } = await runFoundryWorker(execAgentFn, repairSpec.args, {
      cwd: wt.worktreePath,
      env,
      repairSpec,
      runnerScriptPath,
      worktree: wt,
    });
    const finalLease =
      outcome === "busy" ? null : await acquireWorkspaceLease(wt.worktreePath, { env });
    if (!finalLease?.acquired)
      return {
        action,
        ok: false,
        exitCode: 1,
        status: "busy",
        error: `Workspace lease busy after repair: ${wt.worktreePath}`,
      };
    try {
      assertWorkspaceLease(finalLease);
      const current = loadFoundryState(wt.worktreePath);
      if (current.kind !== "ok")
        return {
          action,
          ok: false,
          exitCode: 1,
          status: current.kind === "missing" ? "unmanaged" : "state_unreadable",
        };
      if (current.state.attempt?.id !== action.launchingState.attempt.id) {
        return { action, ok: false, exitCode: 1, status: "stale" };
      }
      const rawAgentStatus = agentResult?.status || outcome;
      const didRepairBuilderSucceed = outcome === "finished";

      const dirtyCheck = hasWorktreeDirtyChanges(wt.worktreePath, { execFileSyncFn });
      const counted = countCommitsAhead(wt.worktreePath, targetBranch, { execFileSyncFn });
      let commitsAhead = counted.commitsAhead;
      const hasChanges = commitsAhead > 0 || dirtyCheck.isDirty;

      const checked =
        didRepairBuilderSucceed && (hasChanges || !counted.resolved)
          ? await verifyBuilderWorktree(wt.worktreePath, {
              issue: wt.issue,
              allowPaths: wt.allowPaths,
              targetBranch,
              command: repairSpec.verifyCommand,
              execFileSyncFn,
              execVerifyFn,
              assertHeld: () => assertWorkspaceLease(finalLease),
            })
          : {
              status: outcome === "uncertain" ? "launch_uncertain" : "worker_failed",
              commitsAhead: counted.resolved ? commitsAhead : null,
              verification: {
                ok: false,
                status: "not_run",
                command: repairSpec.verifyCommand,
                exitCode: null,
                output: "",
                verifiedAt: new Date().toISOString(),
              },
            };
      commitsAhead = checked.commitsAhead;
      const isVerifyOk = checked.verification.ok;
      let finalStatus = checked.status;
      if (
        ["verification_failed", "worker_failed"].includes(finalStatus) &&
        nextAttempt >= maxAttempts
      )
        finalStatus = "needs_human";

      assertWorkspaceLease(finalLease);
      const newState = writeFoundryState(wt.worktreePath, {
        ...updateFoundryAttempt(current.state, {
          status: outcome,
          error:
            agentResult?.error ||
            (outcome === "uncertain" ? "Runner result unavailable or ambiguous" : null),
        }),
        commitsAhead,
        headSha: resolveWorktreeHeadSha(wt.worktreePath, { execFileSyncFn }),
        lastRepair: {
          attemptNumber: nextAttempt,
          engine: repairSpec.engine,
          mode: repairSpec.mode,
          model: repairSpec.model,
          repairedAt: new Date().toISOString(),
          status: finalStatus,
        },
        lastRun: foundryRunIdentity(agentResult, repairSpec, rawAgentStatus),
        maxAttempts,
        ...(finalStatus === "needs_human" && {
          reason: `Exhausted ${nextAttempt}/${maxAttempts} attempts (repair failed)`,
        }),
        status: finalStatus,
        targetBranch,
        verification: checked.verification,
        ...(checked.scopeViolations && { scopeViolations: checked.scopeViolations }),
      });

      await writeNextLedger(
        cwd,
        {
          historyEntry: {
            actionId: action.id,
            attemptCount: nextAttempt,
            kind: action.kind,
            repairMode: repairSpec.mode,
            status: finalStatus,
            summary: action.summary,
            target: wt.slug,
            tier: 2,
          },
          worktrees: {
            [wt.slug]: {
              attemptCount: nextAttempt,
              lastAction: action.kind,
              repairMode: repairSpec.mode,
              status: finalStatus,
              updatedAt: newState.updatedAt,
            },
          },
        },
        { env },
      );

      if (finalStatus === "needs_human") {
        if (typeof notifyFn === "function") {
          notifyFn(
            `Orkest: ${wt.slug} needs human review`,
            `Exhausted ${nextAttempt}/${maxAttempts} repair attempts`,
          );
        } else {
          sendHerdrApprovalNotification(
            `Orkest: ${wt.slug} needs human review`,
            `Exhausted ${nextAttempt}/${maxAttempts} repair attempts`,
            { env, execFileSyncFn },
          );
        }
        return {
          action,
          exitCode: EXIT_HUMAN_APPROVAL,
          foundryState: newState,
          ok: false,
          repairSpec,
          status: "needs_human",
        };
      }

      return {
        action,
        exitCode: isVerifyOk ? 0 : 1,
        foundryState: newState,
        ok: isVerifyOk,
        repairSpec,
        status: finalStatus,
      };
    } finally {
      await finalLease.release();
    }
  }

  if (action.kind === "dispatch_foundry") {
    const matches = Array.isArray(action.batch) ? action.batch : [];
    const silenceStdout = { columns: stdout?.columns || 120, isTTY: false, write: () => {} };
    const dispatchOne = async (match) =>
      foundryRun(["--issue", String(match.issue.number), "--json"], {
        cwd,
        env,
        execAgentFn,
        execFileSyncFn,
        execGhFn:
          execGhFn ||
          (Array.isArray(openIssues)
            ? async () =>
                openIssues.find((i) => Number(i.number) === Number(match.issue.number)) ||
                openIssues
            : undefined),
        execVerifyFn,
        getAccountsFn,
        policy,
        provisionWorktreeFn,
        runnerScriptPath,
        stdout: silenceStdout,
        targetBranch,
      });

    let dispatchedResults;
    try {
      const settled = await Promise.allSettled(matches.map((match) => dispatchOne(match)));
      const failed = settled.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      dispatchedResults = settled
        .filter((result) => result.status === "fulfilled")
        .map((result) => result.value);
    } finally {
      await Promise.all((action.dispatchLeases || []).map((lease) => lease.release()));
    }

    const didAllVerify = dispatchedResults.every((res) => res?.status === "verified");
    const finalStatus = didAllVerify ? "verified" : dispatchedResults[0]?.status || "dispatched";

    await writeNextLedger(
      cwd,
      {
        historyEntry: {
          actionId: action.id,
          issueNumbers: action.issueNumbers,
          kind: action.kind,
          parallelExpiring: Boolean(action.parallelExpiring),
          status: finalStatus,
          summary: action.summary,
          target: action.target,
          tier: 2,
        },
      },
      { env },
    );

    return {
      action,
      dispatched: dispatchedResults,
      exitCode: didAllVerify ? 0 : 1,
      ok: didAllVerify,
      status: finalStatus,
    };
  }

  return { action, exitCode: 0, ok: true, status: "noop" };
}

function settlementStatus(evaluated, settledActions) {
  if (evaluated.busy.length > 0 || settledActions.some((action) => action.outcome === "busy"))
    return "busy";
  return settledActions.length > 0 ? "settled" : "noop";
}

function renderNextPanel(payload, width, options = {}) {
  const tier = options.tier || glyphTier();
  const bodyWidth = Math.max(20, width - 6);
  const nextSummary = payload.nextAction
    ? `Next: [Tier ${payload.nextAction.tier}] ${payload.nextAction.kind} -> ${payload.nextAction.summary}`
    : `Next: noop (${payload.status || "all worktrees settled"})`;
  const rows =
    Array.isArray(payload.candidates) && payload.candidates.length > 0
      ? payload.candidates.map((candidate) => [
          `T${candidate.tier}`,
          candidate.kind,
          candidate.target || "--",
          candidate.summary || "",
        ])
      : [["--", "noop", "--", "No pending actions across worktrees or backlog"]];
  const table = renderTable(["Tier", "Action", "Target", "Summary"], rows, bodyWidth, {
    tier,
    weights: [0.08, 0.24, 0.18, 0.5],
  });
  const continuationLines = (payload.continuations ?? []).map(
    (entry) =>
      `Continuation ${entry.key} (${entry.roomId}${entry.member ? ` · ${entry.member}` : ""}): ${entry.label}` +
      (entry.manualResume
        ? ` — not automated on this host; resume with ${entry.manualResume}`
        : "") +
      (entry.stopReason && !entry.manualResume ? ` — ${entry.stopReason}` : ""),
  );
  return renderPanel("Next", [nextSummary, ...continuationLines, ...table], width, {
    color: options.color,
    glyphs: glyphSet(tier),
  })
    .map((line) => line.trimEnd())
    .join("\n");
}

export async function nextCommand(
  argv = [],
  {
    cwd = process.cwd(),
    discoverWorktreesFn = discoverManagedWorktrees,
    env = process.env,
    execAgentFn = defaultExecAgent,
    execFileSyncFn = execFileSync,
    execGhFn,
    execVerifyFn = defaultExecVerify,
    gateRunner,
    getAccountsFn,
    notifyFn,
    observeRoomFn = observeRoom,
    openIssues,
    policy,
    provisionWorktreeFn,
    pruneMergedFn,
    reconcilePrFn,
    recoverRoomFn = recoverRoom,
    reviewRunner,
    room,
    runnerScriptPath,
    smeltWorktreeFn = smeltWorktree,
    stdout = process.stdout,
    targetBranch: defaultTargetBranch = "main",
  } = {},
) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args: argv,
    options: {
      approve: { type: "string" },
      cwd: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { short: "h", type: "boolean" },
      "include-github": { type: "boolean" },
      json: { type: "boolean" },
      "max-failures": { type: "string" },
      "max-invocations": { type: "string" },
      "max-steps": { type: "string" },
      "max-tier": { type: "string" },
      room: { type: "string" },
      strategy: { type: "string" },
      target: { type: "string" },
      "task-dir": { type: "string" },
      width: { type: "string" },
    },
  });

  if (values.help) {
    stdout.write(NEXT_HELP);
    return;
  }

  if (values["task-dir"] !== undefined) {
    const error = new Error(
      "--task-dir is not supported by ork next and cannot be honored; it would otherwise act on the current workspace. Run next in the task's repository with --cwd <dir> or use coordinator.py next --task-dir <dir>.",
    );
    error.exitCode = 2;
    error.code = "usage";
    throw error;
  }

  const mode = positionals[0] || "step";
  if (!["step", "run", "status", "plan", "settle", "loop"].includes(mode)) {
    throw new Error(`Unknown next subcommand: ${mode}`);
  }
  // Parsed once, before any lock or mutation; an invalid value exits with code 2.
  const requestedStrategy = parseStrategy(values.strategy);

  const effectiveCwd = path.resolve(values.cwd || cwd);
  const targetBranch = values.target || defaultTargetBranch || "main";
  const width = Number(values.width || stdout.columns || 120);
  if (!Number.isSafeInteger(width) || width < 40 || width > 1000) {
    throw new Error("Width must be 40–1000");
  }

  let maxTier = 2;
  if (mode === "settle") {
    maxTier = 0;
  } else if (values["max-tier"] !== undefined) {
    maxTier = Number(values["max-tier"]);
  }
  if (!Number.isSafeInteger(maxTier) || maxTier < 0 || maxTier > 3) {
    throw new Error("--max-tier must be 0, 1, 2, or 3");
  }

  const stripWorktreeField = (candidate) => {
    if (!candidate || typeof candidate !== "object") return null;
    const copy = { ...candidate };
    delete copy.worktree;
    delete copy.claimLease;
    delete copy.dispatchLeases;
    delete copy.launchingState;
    return copy;
  };

  const isDryRun = Boolean(values["dry-run"]);
  const isReadOnlyMode = mode === "status" || mode === "plan";
  const shouldIncludeGithub =
    Boolean(values["include-github"]) ||
    (!isReadOnlyMode && maxTier >= 2) ||
    Array.isArray(openIssues) ||
    typeof execGhFn === "function";

  if (isReadOnlyMode) {
    const evaluated = await evaluateNextCandidates({
      approve: values.approve || null,
      cwd: effectiveCwd,
      discoverWorktreesFn,
      env,
      execFileSyncFn,
      execGhFn,
      getAccountsFn,
      includeGithub: shouldIncludeGithub,
      observeRoomFn,
      openIssues,
      policy,
      room,
      roomId: values.room || null,
      targetBranch,
    });
    const nextAction =
      evaluated.tier0[0] ||
      evaluated.tier3[0] ||
      evaluated.tier1.find((c) => c.tier <= maxTier) ||
      evaluated.tier2.find((c) => c.tier <= maxTier) ||
      null;
    const payload = {
      candidates: evaluated.candidates.map((c) => stripWorktreeField(c)),
      maxTier,
      mode,
      nextAction: stripWorktreeField(nextAction),
      ok: true,
      schema: NEXT_SCHEMA,
      status: nextAction ? "ready" : "noop",
      targetBranch,
      tier3Gates: evaluated.tier3.map((c) => stripWorktreeField(c)),
      ...(evaluated.continuations?.length > 0 && { continuations: evaluated.continuations }),
      worktrees: evaluated.worktrees.map((wt) => ({
        allowPaths: wt.allowPaths,
        blastRadius: wt.blastRadius,
        branch: wt.branch,
        commitsAhead: wt.commitsAhead,
        engine: wt.engine,
        issue: wt.issue,
        path: wt.path,
        slug: wt.slug,
        stateProblem: wt.stateProblem ?? null,
        status: wt.stateProblem ? "state_unreadable" : wt.foundryState?.status || "unmanaged",
      })),
    };
    if (values.json) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stdout.write(
        `${renderNextPanel(payload, width, {
          color: shouldUseColor(stdout),
          tier: glyphTier(),
        })}\n`,
      );
    }
    return payload;
  }

  const runSingleStep = async () => {
    const lock = isDryRun ? null : await acquireNextLock(effectiveCwd, { env });
    try {
      const settledActions = [];
      let evaluated = await evaluateNextCandidates({
        approve: values.approve || null,
        cwd: effectiveCwd,
        discoverWorktreesFn,
        env,
        execFileSyncFn,
        execGhFn,
        getAccountsFn,
        includeGithub: shouldIncludeGithub,
        observeRoomFn,
        openIssues,
        policy,
        room,
        roomId: values.room || null,
        targetBranch,
      });

      if (!isDryRun && evaluated.tier0.length > 0) {
        for (const t0 of evaluated.tier0) {
          assertWorkspaceLease(lock);
          const settled = await executeTier0Action(t0, {
            cwd: effectiveCwd,
            env,
            execFileSyncFn,
            execVerifyFn,
            pruneMergedFn,
            recoverRoomFn,
            targetBranch,
          });
          settledActions.push({ ...stripWorktreeField(t0), outcome: settled.status });
        }
        evaluated = await evaluateNextCandidates({
          approve: values.approve || null,
          cwd: effectiveCwd,
          discoverWorktreesFn,
          env,
          execFileSyncFn,
          execGhFn,
          getAccountsFn,
          includeGithub: shouldIncludeGithub,
          observeRoomFn,
          openIssues,
          policy,
          room,
          roomId: values.room || null,
          targetBranch,
        });
      }

      if (maxTier === 0) {
        return {
          candidates: evaluated.candidates.map((c) => stripWorktreeField(c)),
          dryRun: isDryRun,
          executedAction: null,
          exitCode: 0,
          maxTier,
          mode,
          nextAction: stripWorktreeField(evaluated.tier0[0] || null),
          ok: true,
          schema: NEXT_SCHEMA,
          settledActions,
          status: settlementStatus(evaluated, settledActions),
          // Settlement reports and preserves any stored choice; it never rewrites it.
          strategy: requestedStrategy ?? null,
          targetBranch,
        };
      }

      const topTier1 = evaluated.tier1.find((c) => c.tier <= maxTier);
      const topTier2 = evaluated.tier2.find((c) => c.tier <= maxTier);
      const primaryCandidate = topTier1 || topTier2 || null;

      // If a Tier 3 human approval gate exists and there is no independent approved/disjoint work
      // or if the Tier 3 gate is the only remaining work, pause with exitCode 4:
      if (evaluated.tier3.length > 0 && !primaryCandidate) {
        const topGate = evaluated.tier3[0];
        const cleanGate = stripWorktreeField(topGate);
        if (!isDryRun) {
          if (typeof notifyFn === "function") {
            notifyFn(`Orkest: Approval needed (${topGate.target})`, topGate.summary);
          } else {
            sendHerdrApprovalNotification(
              `Orkest: Approval needed (${topGate.target})`,
              topGate.summary,
              { env, execFileSyncFn },
            );
          }
          process.exitCode = EXIT_HUMAN_APPROVAL;
        }
        return {
          candidates: evaluated.candidates.map((c) => stripWorktreeField(c)),
          dryRun: isDryRun,
          executedAction: null,
          exitCode: EXIT_HUMAN_APPROVAL,
          gate: cleanGate,
          maxTier,
          mode,
          nextAction: cleanGate,
          ok: false,
          schema: NEXT_SCHEMA,
          settledActions,
          status: "awaiting_human",
          targetBranch,
          tier3Gates: evaluated.tier3.map((c) => stripWorktreeField(c)),
        };
      }

      if (!primaryCandidate) {
        return {
          candidates: evaluated.candidates.map((c) => stripWorktreeField(c)),
          dryRun: isDryRun,
          executedAction: null,
          exitCode: 0,
          maxTier,
          mode,
          nextAction: null,
          ok: true,
          schema: NEXT_SCHEMA,
          settledActions,
          status: settlementStatus(evaluated, settledActions),
          targetBranch,
        };
      }

      const cleanPrimary = stripWorktreeField(primaryCandidate);
      if (isDryRun) {
        return {
          candidates: evaluated.candidates.map((c) => stripWorktreeField(c)),
          dryRun: true,
          executedAction: cleanPrimary,
          exitCode: 0,
          maxTier,
          mode,
          nextAction: cleanPrimary,
          ok: true,
          schema: NEXT_SCHEMA,
          settledActions,
          status: "dry-run",
          strategy: requestedStrategy ?? null,
          targetBranch,
        };
      }

      assertWorkspaceLease(lock);
      const claim = await claimPrimaryAction(primaryCandidate, {
        cwd: effectiveCwd,
        env,
        execFileSyncFn,
        targetBranch,
      });
      await releaseNextLock(lock);
      if (!claim.action)
        return {
          schema: NEXT_SCHEMA,
          mode,
          ok: false,
          exitCode: 1,
          status: claim.status,
          settledActions,
          executedAction: cleanPrimary,
        };
      const execution = await executePrimaryAction(claim.action, {
        cwd: effectiveCwd,
        env,
        execAgentFn,
        execFileSyncFn,
        execGhFn,
        execVerifyFn,
        gateRunner,
        getAccountsFn,
        notifyFn,
        openIssues,
        policy,
        provisionWorktreeFn,
        reconcilePrFn,
        reviewRunner,
        runnerScriptPath,
        smeltWorktreeFn,
        stdout,
        strategy: requestedStrategy,
        targetBranch,
      });

      if (execution.exitCode === EXIT_HUMAN_APPROVAL) {
        process.exitCode = EXIT_HUMAN_APPROVAL;
      } else if (execution.status === "busy" || execution.status === "strategy_conflict") {
        process.exitCode = execution.exitCode || 1;
      }

      return {
        candidates: evaluated.candidates.map((c) => stripWorktreeField(c)),
        dryRun: false,
        executedAction: cleanPrimary,
        execution: {
          ...(execution.repairSpec && { repairSpec: execution.repairSpec }),
          ...(execution.dispatched && { dispatched: execution.dispatched }),
          ...(execution.error && { error: execution.error }),
          ...((execution.result?.pr ?? execution.result?.stages?.smeltAndPrune?.pr) && {
            pr: execution.result.pr ?? execution.result.stages.smeltAndPrune.pr,
          }),
          status: execution.status,
        },
        exitCode: execution.exitCode ?? 0,
        maxTier,
        mode,
        nextAction: cleanPrimary,
        ok: execution.ok,
        schema: NEXT_SCHEMA,
        settledActions,
        status: execution.status,
        targetBranch,
      };
    } finally {
      if (lock) await releaseNextLock(lock);
    }
  };

  if (mode === "loop") {
    const maxSteps = Number(values["max-steps"] || 10);
    const maxInvocations = Number(values["max-invocations"] || 3);
    const maxFailures = Number(values["max-failures"] || 2);
    const steps = [];
    let invocationsUsed = 0;
    let failuresCount = 0;
    let finalExitCode = 0;
    let stopReason = "max_steps_reached";

    for (let stepIdx = 0; stepIdx < maxSteps; stepIdx++) {
      if (invocationsUsed >= maxInvocations) {
        stopReason = "max_invocations_reached";
        break;
      }
      const stepRes = await runSingleStep();
      steps.push(stepRes);

      if (stepRes.executedAction && stepRes.executedAction.tier >= 1) {
        invocationsUsed++;
      }
      if (stepRes.exitCode === EXIT_HUMAN_APPROVAL) {
        finalExitCode = EXIT_HUMAN_APPROVAL;
        stopReason = "awaiting_human";
        break;
      }
      if (!stepRes.ok) {
        failuresCount++;
        if (failuresCount >= maxFailures) {
          finalExitCode = 1;
          stopReason = "max_failures_reached";
          break;
        }
      }
      if (stepRes.status === "noop" || !stepRes.executedAction) {
        stopReason = "noop";
        break;
      }
    }

    const loopPayload = {
      exitCode: finalExitCode,
      failuresCount,
      invocationsUsed,
      maxFailures,
      maxInvocations,
      maxSteps,
      maxTier,
      mode: "loop",
      ok: finalExitCode === 0,
      schema: NEXT_SCHEMA,
      status: stopReason,
      steps,
      targetBranch,
    };
    if (values.json) {
      stdout.write(`${JSON.stringify(loopPayload, null, 2)}\n`);
    } else {
      stdout.write(
        `ork next loop: ${steps.length} step(s), ${invocationsUsed}/${maxInvocations} invocations, stop=${stopReason}\n`,
      );
    }
    return loopPayload;
  }

  const payload = await runSingleStep();
  if (values.json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(
      `${renderNextPanel(payload, width, {
        color: shouldUseColor(stdout),
        tier: glyphTier(),
      })}\n`,
    );
  }
  return payload;
}

export const nextCli = nextCommand;
export default nextCommand;

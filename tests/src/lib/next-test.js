import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  foundryRunIdentity,
  readFoundryState,
  writeFoundryState,
} from "../../../src/lib/foundry.mjs";
import {
  acquireNextLock,
  buildRepairDispatchSpec,
  EXIT_HUMAN_APPROVAL,
  NEXT_LEDGER_SCHEMA,
  NEXT_SCHEMA,
  nextCommand,
  readNextLedger,
  releaseNextLock,
  writeNextLedger,
} from "../../../src/lib/next.mjs";
import { retainFixtures } from "../../helpers/retain-fixtures.js";

const temporary = [];

async function makeTempDir(prefix = "ork-next-test-") {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  temporary.push(dir);
  return dir;
}

afterEach(async () => {
  process.exitCode = 0;
  await retainFixtures(temporary.splice(0));
});

async function createMockWorktree(
  rootDir,
  repoRoot,
  {
    allowPaths = ["plugins/orchestrate/lib/next.mjs"],
    branch = "feat/issue-101",
    disposable = true,
    engine = "codex",
    issue = 101,
    slug = "wt-101",
    statePatch = null,
    verifyCommand = "vitest run tests/plugins/orchestrate/next-test.js",
  } = {},
) {
  const wtPath = path.join(rootDir, slug);
  const runGit = (cwd, args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (!existsSync(path.join(repoRoot, ".git"))) {
    await mkdir(repoRoot, { recursive: true });
    runGit(repoRoot, ["init", "-b", "main"]);
    runGit(repoRoot, [
      "-c",
      "user.name=Next Test",
      "-c",
      "user.email=next@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    ]);
  }
  runGit(repoRoot, ["worktree", "add", "-b", branch, wtPath]);
  const dotGitText = readFileSync(path.join(wtPath, ".git"), "utf8");
  const gitDirMatch = /^gitdir:\s*(.+)$/mu.exec(dotGitText);
  const gitDir = path.resolve(wtPath, gitDirMatch[1].trim());
  await mkdir(path.join(gitDir, "orkest"), { recursive: true });
  await writeFile(
    path.join(gitDir, "orkest.json"),
    JSON.stringify({
      branch,
      disposable,
      engine,
      issue,
      parentCwd: repoRoot,
      slug,
    }),
  );
  await writeFile(
    path.join(gitDir, "orkest", "task-spec.json"),
    JSON.stringify({
      allow_paths: allowPaths,
      development_checks: [verifyCommand],
      objective: `Resolve #${issue}`,
      schema: "agent-executor.task-spec.v1",
      verify_command: verifyCommand,
    }),
  );
  if (statePatch) {
    writeFoundryState(wtPath, {
      branch,
      issue: { number: issue, title: `Issue ${issue}` },
      verifyCommand,
      worktreeSlug: slug,
      ...statePatch,
    });
  }
  return { branch, gitDir, issue, path: wtPath, slug, worktreePath: wtPath };
}

describe("ork next lock, ledger, and repair spec builder", () => {
  it("manages repo-scoped locks, releases dead holders, and persists bounded ledger history", async () => {
    const rootDir = await makeTempDir("ork-next-lock-");
    const repoRoot = path.join(rootDir, "repo");
    const cacheDir = path.join(rootDir, "cache");
    await mkdir(repoRoot, { recursive: true });
    const env = { ORCHESTRATE_HOME: cacheDir };

    const lock1 = await acquireNextLock(repoRoot, { env });
    expect(lock1.acquired).toBe(true);
    await expect(acquireNextLock(repoRoot, { env })).rejects.toThrow(/already running/u);
    await releaseNextLock(lock1);

    // Only the real holder's death releases ownership; PID metadata cannot reclaim it.
    const deadLock = await acquireNextLock(repoRoot, { env });
    expect(deadLock.acquired).toBe(true);
    process.kill(deadLock.pid, "SIGKILL");
    await releaseNextLock(deadLock);
    const recoveredLock = await acquireNextLock(repoRoot, { env });
    expect(recoveredLock.acquired).toBe(true);
    await releaseNextLock(recoveredLock);

    const updatedLedger = await writeNextLedger(
      repoRoot,
      {
        historyEntry: {
          actionId: "tier1:smelt_worktree:wt-101",
          kind: "smelt_worktree",
          status: "merged",
          summary: "Smelted wt-101",
          target: "wt-101",
          tier: 1,
        },
        worktrees: {
          "wt-101": { attemptCount: 1, lastAction: "smelt_worktree", status: "merged" },
        },
      },
      { env },
    );
    expect(updatedLedger.schema).toBe(NEXT_LEDGER_SCHEMA);
    expect(readNextLedger(repoRoot, { env }).history).toHaveLength(1);
    expect(readNextLedger(repoRoot, { env }).worktrees["wt-101"].status).toBe("merged");
  });

  it("uses warm session resume (--session --resume-result) for healthy repair states and fresh cross-vendor reset for worker_failed", async () => {
    const root = await makeTempDir("ork-resume-");
    const resultPath = path.join(root, "result.json");
    const receipt = {
      schema: "agent-executor.result.v2",
      repository: "/tmp/wt-101",
      engine: "codex",
      model: "gpt-example",
      requested_model: "gpt:sol",
      session_id: "session-101",
      profile_scope: "scope",
      task_fingerprint: "task",
    };
    await writeFile(resultPath, JSON.stringify(receipt));
    const specPath = path.join(root, "task-spec.json");
    await writeFile(specPath, "{}");
    const taskSpecSha256 = createHash("sha256").update("{}").digest("hex");
    const baseWorktree = {
      allowPaths: ["plugins/orchestrate/lib/next.mjs"],
      archetype: "debug-invariants",
      engine: "codex",
      slug: "wt-101",
      taskSpecPath: specPath,
      verifyCommand: "vitest run tests/plugins/orchestrate/next-test.js",
      worktreePath: "/tmp/wt-101",
    };

    const warmSpec = buildRepairDispatchSpec(baseWorktree, {
      attemptCount: 1,
      lastRun: {
        engine: "codex",
        model: "gpt:sol",
        resultPath,
        sessionId: "session-101",
        status: "completed",
      },
      maxAttempts: 2,
      status: "verification_failed",
      verification: { output: "AssertionError: expected 1 to be 2" },
    });

    expect(warmSpec.mode).toBe("warm_resume");
    expect(warmSpec.engine).toBe("codex");
    expect(warmSpec.sessionId).toBe("session-101");
    expect(warmSpec.resumeResultPath).toBe(resultPath);
    expect(warmSpec.args).toContain("--session");
    expect(warmSpec.args).toContain("session-101");
    expect(warmSpec.args).toContain("--resume-result");
    expect(warmSpec.args).toContain(resultPath);
    expect(warmSpec.prompt).toContain("AssertionError: expected 1 to be 2");

    const parsed = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        "import sys;sys.path.insert(0,'src/py');import run_agent; a=run_agent.parse_args(sys.argv[1:]);print(run_agent.repair_brief(a,'task'))",
        ...warmSpec.args,
      ],
      { encoding: "utf8" },
    );
    expect(parsed.status, parsed.stderr).toBe(0);
    expect(parsed.stdout).toContain("AssertionError: expected 1 to be 2");
    expect(warmSpec.model).toBe("gpt-example");
    expect(warmSpec.args).toContain("--repair-context");
    const lastRun = { engine: "codex", sessionId: "session-101", resultPath, accountId: "pinned" };
    expect(buildRepairDispatchSpec(baseWorktree, { lastRun }).mode).toBe("blocked");
    await writeFile(resultPath, JSON.stringify({ ...receipt, account_id: "pinned" }));
    const bound = buildRepairDispatchSpec(baseWorktree, { lastRun });
    expect(bound.model).toBe("gpt-example");
    expect(bound.args).toContain("pinned");
    for (const patch of [
      { engine: "claude" },
      { sessionId: "changed" },
      { model: "wrong" },
      { resultPath: "/missing/result.json" },
    ]) {
      expect(
        buildRepairDispatchSpec(baseWorktree, { lastRun: { ...lastRun, ...patch } }),
      ).toMatchObject({ mode: "blocked" });
    }
    expect(buildRepairDispatchSpec(baseWorktree, { lastRun, status: "worker_failed" }).mode).toBe(
      "blocked",
    );
    const pinned = buildRepairDispatchSpec(baseWorktree, {
      taskSpecSha256,
      lastRun: { ...lastRun, model: receipt.model },
      status: "worker_failed",
    });
    expect(pinned).toMatchObject({
      mode: "fresh_reset",
      accountId: "pinned",
      engine: "codex",
      model: receipt.model,
    });
    await writeFile(resultPath, JSON.stringify(receipt));
    // Review changes requested also uses warm resume when session exists:
    const reviewWarmSpec = buildRepairDispatchSpec(baseWorktree, {
      attemptCount: 1,
      findings: "- Missing null check in next.mjs",
      lastRun: {
        engine: "codex",
        model: "gpt:sol",
        resultPath,
        sessionId: "session-101",
        status: "completed",
      },
      maxAttempts: 2,
      status: "review_changes_requested",
    });
    expect(reviewWarmSpec.mode).toBe("warm_resume");
    expect(reviewWarmSpec.prompt).toContain("Missing null check in next.mjs");

    // worker_failed uses fresh_reset on an alternate cross-vendor route without --session:
    const freshSpec = buildRepairDispatchSpec(baseWorktree, {
      taskSpecSha256,
      attemptCount: 1,
      lastRun: {
        engine: "codex",
        model: "gpt:sol",
        resultPath,
        sessionId: "session-101",
        status: "failed",
      },
      maxAttempts: 2,
      status: "worker_failed",
      verification: { reason: "Builder timed out" },
    });
    const previous = foundryRunIdentity(
      { engine: "opencode", model: "example", account_id: "pinned", variant: "max" },
      {},
      "failed",
    );
    const failed = { lastRun: previous, status: "worker_failed" };
    expect(buildRepairDispatchSpec(baseWorktree, failed).mode).toBe("blocked");
    const retry = buildRepairDispatchSpec(baseWorktree, { ...failed, taskSpecSha256 });
    expect(retry.args).toEqual(
      expect.arrayContaining(["--variant", "max", "--expected-task-sha256", taskSpecSha256]),
    );
    expect(retry.args).not.toContain("--effort");
    await writeFile(specPath, '{"allow_paths":["."]}');
    expect(buildRepairDispatchSpec(baseWorktree, { ...failed, taskSpecSha256 }).mode).toBe(
      "blocked",
    );
    expect(freshSpec.mode).toBe("fresh_reset");
    expect(freshSpec.engine).not.toBe("codex");
    expect(freshSpec.args).not.toContain("--session");
    expect(freshSpec.args).not.toContain("--resume-result");
  });
});

describe("ork next 4-tier waterfall execution", () => {
  it("drains Tier 0 housekeeping (pruning merged worktrees and escalating exhausted repairs) and executes Tier 1 smelt before Tier 2", async () => {
    const rootDir = await makeTempDir("ork-next-tiers-");
    const repoRoot = path.join(rootDir, "repo");
    const cacheDir = path.join(rootDir, "cache");
    await mkdir(repoRoot, { recursive: true });
    const env = { ORCHESTRATE_HOME: cacheDir };

    const wtMerged = await createMockWorktree(rootDir, repoRoot, {
      branch: "feat/issue-100",
      issue: 100,
      slug: "wt-100",
      statePatch: { commitsAhead: 0, status: "merged" },
    });
    const wtVerifiedLow = await createMockWorktree(rootDir, repoRoot, {
      allowPaths: ["tests/plugins/orchestrate/next-test.js"],
      branch: "feat/issue-101",
      issue: 101,
      slug: "wt-101",
      statePatch: {
        blastRadius: "low",
        commitsAhead: 1,
        status: "verified",
        verification: { candidate: { commit: "3333333" } },
      },
    });
    const wtVerifiedMed = await createMockWorktree(rootDir, repoRoot, {
      allowPaths: ["plugins/orchestrate/lib/next.mjs"],
      branch: "feat/issue-102",
      issue: 102,
      slug: "wt-102",
      statePatch: {
        blastRadius: "medium",
        commitsAhead: 1,
        status: "verified",
        verification: { candidate: { commit: "2222222" } },
      },
    });

    let wasPrunedMerged = false;
    const removed = [];
    const prunedCalls = [];
    const porcelain = () =>
      [
        `worktree ${repoRoot}`,
        "HEAD 1111111",
        "branch refs/heads/main",
        "",
        ...(wasPrunedMerged
          ? []
          : [`worktree ${wtMerged.path}`, "HEAD 1111111", "branch refs/heads/feat/issue-100", ""]),
        `worktree ${wtVerifiedMed.path}`,
        "HEAD 2222222",
        "branch refs/heads/feat/issue-102",
        "",
        `worktree ${wtVerifiedLow.path}`,
        "HEAD 3333333",
        "branch refs/heads/feat/issue-101",
        "",
      ].join("\n");

    const execMock = (cmd, args, opts) => {
      if (cmd === "git" && args[0] === "worktree" && args[1] === "list") return porcelain();
      if (cmd === "git" && args[0] === "worktree" && args[1] === "remove") {
        removed.push(args);
        return "";
      }
      if (cmd === "git" && args[0] === "rev-list") {
        if (opts?.cwd === wtMerged.path) return "0\n";
        return "1\n";
      }
      if (cmd === "git" && ["status", "ls-files", "diff"].includes(args[0])) return "";
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD")
        return opts?.cwd === wtVerifiedLow.path ? "3333333\n" : "2222222\n";
      return "main-sha-1\n";
    };

    const stdout = { columns: 120, isTTY: false, write: () => {} };
    const statusPlan = await nextCommand(["status", "--json"], {
      cwd: repoRoot,
      env,
      execFileSyncFn: execMock,
      stdout,
    });
    expect(statusPlan.schema).toBe(NEXT_SCHEMA);
    expect(statusPlan.nextAction.kind).toBe("prune_merged_worktree");

    const smeltedSlugs = [];
    const stepRes = await nextCommand(["step", "--json"], {
      cwd: repoRoot,
      env,
      execFileSyncFn: execMock,
      pruneMergedFn: async (request) => {
        prunedCalls.push(request);
        wasPrunedMerged = true;
        return { pruned: true, status: "quarantined", destination: "/quarantine/wt-100" };
      },
      smeltWorktreeFn: async (wt) => {
        smeltedSlugs.push(wt.slug);
        writeFoundryState(wt.worktreePath, { status: "merged" });
        return { ok: true, pruned: true, status: "merged" };
      },
      stdout,
    });

    // Tier 0 auto-drained wt-100 prune, then Tier 1 smelted lowest-blast wt-101 first:
    expect(wasPrunedMerged).toBe(true);
    // The prune is a recoverable quarantine through the common helper: no remove, no branch delete.
    expect(removed).toEqual([]);
    expect(prunedCalls).toHaveLength(1);
    expect(prunedCalls[0]).toMatchObject({ worktreePath: wtMerged.path, targetBranch: "main" });
    expect(stepRes.settledActions).toEqual([
      expect.objectContaining({
        kind: "prune_merged_worktree",
        outcome: "pruned",
        target: "wt-100",
      }),
    ]);
    expect(stepRes.executedAction.kind).toBe("smelt_worktree");
    expect(stepRes.executedAction.target).toBe("wt-101");
    expect(smeltedSlugs).toEqual(["wt-101"]);
  });

  it("pauses with exitCode 4 on Tier 3 human approval gates and promotes awaiting_human_approval when --approve <slug> is given", async () => {
    const rootDir = await makeTempDir("ork-next-approve-");
    const repoRoot = path.join(rootDir, "repo");
    const cacheDir = path.join(rootDir, "cache");
    await mkdir(repoRoot, { recursive: true });
    const env = { ORCHESTRATE_HOME: cacheDir };

    const wtHigh = await createMockWorktree(rootDir, repoRoot, {
      allowPaths: ["plugins/orchestrate/bin/ork.mjs"],
      branch: "feat/issue-201",
      issue: 201,
      slug: "wt-201",
      statePatch: {
        blastRadius: "high",
        commitsAhead: 1,
        status: "awaiting_human_approval",
        candidate: { commit: "2222222" },
      },
    });

    const porcelain = [
      `worktree ${repoRoot}`,
      "HEAD 1111111",
      "branch refs/heads/main",
      "",
      `worktree ${wtHigh.path}`,
      "HEAD 2222222",
      "branch refs/heads/feat/issue-201",
      "",
    ].join("\n");

    const execMock = (cmd, args) => {
      if (cmd === "git" && args[0] === "worktree" && args[1] === "list") return porcelain;
      if (cmd === "git" && args[0] === "rev-list") return "1\n";
      if (cmd === "git" && ["status", "ls-files", "diff"].includes(args[0])) return "";
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD") return "2222222\n";
      return "main-sha-1\n";
    };

    const notifications = [];
    const stdout = { columns: 120, isTTY: false, write: () => {} };

    // Without --approve, ork next pauses with exitCode 4 and notifies:
    const pausedRes = await nextCommand(["step", "--json"], {
      cwd: repoRoot,
      env,
      execFileSyncFn: execMock,
      notifyFn: (title, body) => {
        notifications.push({ body, title });
      },
      stdout,
    });
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.exitCode).toBe(EXIT_HUMAN_APPROVAL);
    expect(pausedRes.status).toBe("awaiting_human");
    expect(pausedRes.gate.kind).toBe("awaiting_human_approval");
    expect(notifications).toHaveLength(1);

    process.exitCode = 0;
    let approvedCallOptions = null;
    const approvedRes = await nextCommand(["step", "--approve", "wt-201", "--json"], {
      cwd: repoRoot,
      env,
      execFileSyncFn: execMock,
      smeltWorktreeFn: async (wt, opts) => {
        approvedCallOptions = opts;
        writeFoundryState(wt.worktreePath, { status: "merged" });
        return { ok: true, pruned: true, status: "merged" };
      },
      stdout,
    });
    expect(approvedRes.ok).toBe(true);
    expect(approvedRes.exitCode).toBe(0);
    expect(approvedRes.executedAction.kind).toBe("smelt_approved");
    expect(approvedCallOptions.approveHighBlast).toBe("2222222");
  });

  it("performs bounded Tier 2 self-repair (maxAttempts=2) and escalates to needs_human on second failure", async () => {
    const rootDir = await makeTempDir("ork-next-repair-");
    const repoRoot = path.join(rootDir, "repo");
    const cacheDir = path.join(rootDir, "cache");
    await mkdir(repoRoot, { recursive: true });
    const env = { ORCHESTRATE_HOME: cacheDir };

    const wtFailed = await createMockWorktree(rootDir, repoRoot, {
      allowPaths: ["plugins/orchestrate/lib/next.mjs"],
      branch: "feat/issue-301",
      issue: 301,
      slug: "wt-301",
      statePatch: {
        attemptCount: 1,
        commitsAhead: 1,
        lastRun: {
          engine: "codex",
          model: "gpt:sol",
          resultPath: path.join(rootDir, "result.json"),
          sessionId: "session-301",
          status: "completed",
        },
        maxAttempts: 2,
        status: "verification_failed",
        verification: { output: "1 failing test in next-test.js" },
      },
    });

    const porcelain = [
      `worktree ${repoRoot}`,
      "HEAD 1111111",
      "branch refs/heads/main",
      "",
      `worktree ${wtFailed.path}`,
      "HEAD 2222222",
      "branch refs/heads/feat/issue-301",
      "",
    ].join("\n");

    const execMock = (cmd, args) => {
      if (cmd === "git" && args[0] === "worktree" && args[1] === "list") return porcelain;
      if (cmd === "git" && args[0] === "rev-list") return "1\n";
      if (cmd === "git" && ["status", "ls-files", "diff"].includes(args[0])) return "";
      return "2222222\n";
    };

    const stdout = { columns: 120, isTTY: false, write: () => {} };
    const capturedAgentArgs = [];

    // A mismatched receipt must not consume an attempt.
    const receipt = {
      schema: "agent-executor.result.v2",
      repository: wtFailed.path,
      engine: "codex",
      model: "gpt-example",
      requested_model: "gpt:sol",
      session_id: "wrong",
      profile_scope: "scope",
      task_fingerprint: "task",
    };
    await writeFile(path.join(rootDir, "result.json"), JSON.stringify(receipt));
    const blocked = await nextCommand(["step", "--json"], {
      cwd: repoRoot,
      env,
      execAgentFn: async (args) => {
        capturedAgentArgs.push(args);
      },
      execFileSyncFn: execMock,
      notifyFn: () => {},
      stdout,
    });
    expect(blocked.gate.kind).toBe("repair_blocked");
    expect(capturedAgentArgs).toHaveLength(0);
    expect(readFoundryState(wtFailed.path).attemptCount).toBe(1);
    process.exitCode = 0;
    await writeFile(
      path.join(rootDir, "result.json"),
      JSON.stringify({ ...receipt, session_id: "session-301" }),
    );
    // When repair attempt #2 fails verification, it immediately transitions to needs_human (exitCode 4):
    const failedRepair = await nextCommand(["step", "--json"], {
      cwd: repoRoot,
      env,
      execAgentFn: async (args) => {
        capturedAgentArgs.push(args);
        return { commitsAhead: 1, status: "completed" };
      },
      execFileSyncFn: execMock,
      execVerifyFn: async () => ({ exitCode: 1, ok: false, output: "Still failing" }),
      notifyFn: () => {},
      stdout,
    });

    expect(capturedAgentArgs).toHaveLength(1);
    expect(capturedAgentArgs[0]).toContain("--session");
    expect(capturedAgentArgs[0]).toContain("session-301");
    expect(failedRepair.status).toBe("needs_human");
    expect(readFoundryState(wtFailed.path).lastRun).toMatchObject({
      sessionId: null,
      resultPath: null,
    });
    expect(failedRepair.exitCode).toBe(EXIT_HUMAN_APPROVAL);
    expect(readFoundryState(wtFailed.path)).toMatchObject({
      attemptCount: 2,
      maxAttempts: 2,
      status: "needs_human",
    });

    // Subsequent `ork next step` refuses to retry a 3rd time and stays on Tier 3 needs_human:
    process.exitCode = 0;
    const thirdTry = await nextCommand(["step", "--json"], {
      cwd: repoRoot,
      env,
      execAgentFn: async (args) => {
        capturedAgentArgs.push(args);
        return { status: "completed" };
      },
      execFileSyncFn: execMock,
      notifyFn: () => {},
      stdout,
    });
    expect(capturedAgentArgs).toHaveLength(1);
    expect(thirdTry.status).toBe("awaiting_human");
    expect(thirdTry.exitCode).toBe(EXIT_HUMAN_APPROVAL);
    expect(thirdTry.gate.kind).toBe("needs_human");
  });

  it("dispatches disjoint issues in parallel across expiring pools and enforces loop budgets in ork next loop", async () => {
    const rootDir = await makeTempDir("ork-next-loop-");
    const repoRoot = path.join(rootDir, "repo");
    const cacheDir = path.join(rootDir, "cache");
    await mkdir(repoRoot, { recursive: true });
    const env = { ORCHESTRATE_HOME: cacheDir };

    const now = Date.now();
    const expiringAccounts = [
      {
        fetchedAt: now,
        id: "codex-work",
        label: "Codex Expiring",
        ok: true,
        pools: [{ families: ["gpt"], id: "codex", label: "Codex", windowIds: ["wk"] }],
        provider: "codex",
        route: "--engine codex",
        windows: [
          {
            id: "wk",
            label: "Weekly",
            remainingPct: 70,
            resetsAt: now + 60 * 60 * 1000,
            windowMins: 10_080,
          },
        ],
      },
      {
        fetchedAt: now,
        id: "claude-work",
        label: "Claude Expiring",
        ok: true,
        pools: [{ families: ["claude"], id: "claude", label: "Claude", windowIds: ["wk"] }],
        provider: "claude",
        route: "--engine claude",
        windows: [
          {
            id: "wk",
            label: "Weekly",
            remainingPct: 75,
            resetsAt: now + 60 * 60 * 1000,
            windowMins: 10_080,
          },
        ],
      },
    ];

    const makeIssue = (num, allowPath) => ({
      body: [
        "```json task-spec",
        JSON.stringify({
          allow_paths: [allowPath],
          development_checks: ["vitest run tests/plugins/orchestrate/next-test.js"],
          objective: `Resolve #${num}`,
          schema: "agent-executor.task-spec.v1",
        }),
        "```",
      ].join("\n"),
      labels: [{ name: "agent:ready" }, { name: "archetype:debug-invariants" }],
      number: num,
      state: "open",
      title: `Disjoint issue ${num}`,
    });

    const openIssues = [makeIssue(401, "plugins/a.mjs"), makeIssue(402, "plugins/b.mjs")];
    const stdout = { columns: 120, isTTY: false, write: () => {} };

    const planRes = await nextCommand(["plan", "--include-github", "--json"], {
      cwd: repoRoot,
      discoverWorktreesFn: async () => [],
      env,
      execFileSyncFn: () => "",
      getAccountsFn: async () => expiringAccounts,
      openIssues,
      stdout,
    });

    expect(planRes.nextAction).toMatchObject({
      issueNumbers: [401, 402],
      kind: "dispatch_foundry",
      parallelExpiring: true,
      tier: 2,
    });

    // Test ork next loop stopping on noop when no work remains:
    const loopRes = await nextCommand(["loop", "--max-steps", "3", "--json"], {
      cwd: repoRoot,
      discoverWorktreesFn: async () => [],
      env,
      execFileSyncFn: () => "",
      getAccountsFn: async () => [],
      openIssues: [],
      stdout,
    });
    expect(loopRes.mode).toBe("loop");
    expect(loopRes.status).toBe("noop");
    expect(loopRes.steps).toHaveLength(1);
  });
});

describe("Next distinguishes verification infrastructure from code repairs", () => {
  it.each(["gate_infrastructure_failure", "review_infrastructure_failure"])(
    "retries %s twice without repair or false review claims",
    async (status) => {
      const root = await makeTempDir("ork-next-infrastructure-retained-");
      const repo = path.join(root, "repo");
      await mkdir(repo);
      const env = { ...process.env, ORCHESTRATE_HOME: path.join(root, "cache") };
      const wt = await createMockWorktree(root, repo, {
        statePatch: {
          status,
          attemptCount: 2,
          maxAttempts: 2,
          infrastructureRetry: { candidateCommit: "candidate-sha", count: 1, maxRetries: 2 },
        },
      });
      const porcelain = `worktree ${repo}\nHEAD target-sha\nbranch refs/heads/main\n\nworktree ${wt.path}\nHEAD candidate-sha\nbranch refs/heads/${wt.branch}\n`;
      const execMock = (cmd, args) => {
        if (cmd === "git" && args[0] === "worktree" && args[1] === "list") return porcelain;
        if (cmd === "git" && args[0] === "rev-list") return "1\n";
        if (cmd === "git" && args[0] === "rev-parse")
          return args[1] === "HEAD" ? "candidate-sha\n" : "target-sha\n";
        return "";
      };
      const options = {
        cwd: repo,
        env,
        execFileSyncFn: execMock,
        stdout: { write() {} },
        notifyFn() {},
        smeltWorktreeFn: async (worktree) => {
          const state = readFoundryState(worktree.worktreePath);
          writeFoundryState(worktree.worktreePath, {
            status,
            infrastructureRetry: {
              ...state.infrastructureRetry,
              count: state.infrastructureRetry.count + 1,
            },
          });
          return { ok: false, status, retryable: true };
        },
      };
      for (const count of [2, 3]) {
        process.exitCode = 0;
        const result = await nextCommand(["step", "--json"], options);
        expect(result.executedAction).toMatchObject({ kind: "retry_infrastructure", tier: 1 });
        expect(readFoundryState(wt.path)).toMatchObject({
          status,
          attemptCount: 2,
          infrastructureRetry: { count },
        });
      }
      process.exitCode = 0;
      const exhausted = await nextCommand(["step", "--json"], options);
      expect(exhausted).toMatchObject({
        status: "awaiting_human",
        gate: { kind: "infrastructure_retry_exhausted" },
      });
      expect(exhausted.gate.summary).toContain("candidate not marked failing");
      expect(readFoundryState(wt.path)).toMatchObject({ status, attemptCount: 2 });
    },
  );
});

describe("ork next --strategy", () => {
  async function setup(prefix) {
    const rootDir = await makeTempDir(prefix);
    const repoRoot = path.join(rootDir, "repo");
    await mkdir(repoRoot, { recursive: true });
    const env = { ORCHESTRATE_HOME: path.join(rootDir, "cache") };
    const wt = await createMockWorktree(rootDir, repoRoot, {
      allowPaths: ["tests/plugins/orchestrate/next-test.js"],
      branch: "feat/issue-201",
      issue: 201,
      slug: "wt-201",
      statePatch: {
        blastRadius: "low",
        commitsAhead: 1,
        status: "verified",
        verification: { candidate: { commit: "3333333" } },
      },
    });
    const gitCalls = [];
    const ghCalls = [];
    const gh = { handler: null };
    const execMock = (cmd, args) => {
      if (cmd === "gh") {
        ghCalls.push(args);
        return gh.handler(args);
      }
      gitCalls.push([cmd, ...args]);
      if (cmd === "git" && args[0] === "remote") return "https://github.com/acme/widgets.git\n";
      if (cmd === "git" && args[0] === "worktree" && args[1] === "list")
        return [
          `worktree ${repoRoot}`,
          "HEAD 1111111",
          "branch refs/heads/main",
          "",
          `worktree ${wt.path}`,
          "HEAD 3333333",
          "branch refs/heads/feat/issue-201",
          "",
        ].join("\n");
      if (cmd === "git" && args[0] === "rev-list") return "1\n";
      if (cmd === "git" && ["status", "ls-files", "diff"].includes(args[0])) return "";
      if (cmd === "git" && args[0] === "rev-parse" && args[1] === "HEAD") return "3333333\n";
      return "main-sha-1\n";
    };
    const smelted = [];
    const results = [];
    const smeltWorktreeFn = async (_wt, options) => {
      smelted.push(options.strategy);
      return (
        results.shift() ?? { ok: true, status: options.strategy === "pr" ? "pr_opened" : "merged" }
      );
    };
    const run = (argv) =>
      nextCommand(argv, {
        cwd: repoRoot,
        env,
        execFileSyncFn: execMock,
        smeltWorktreeFn,
        stdout: { columns: 120, isTTY: false, write: () => {} },
      });
    return { env, gh, ghCalls, gitCalls, repoRoot, results, run, smelted, wt };
  }

  it("rejects an unknown strategy with exit code 2 before any evaluation or ledger write", async () => {
    const fixture = await setup("ork-next-strategy-bad-");
    for (const mode of ["step", "run", "loop", "settle", "status"]) {
      fixture.gitCalls.length = 0;
      await expect(fixture.run([mode, "--strategy", "squash", "--json"])).rejects.toMatchObject({
        exitCode: 2,
      });
      expect(fixture.gitCalls).toEqual([]);
    }
    expect(fixture.smelted).toEqual([]);
    expect(readNextLedger(fixture.repoRoot, { env: fixture.env }).worktrees).toEqual({});
  });

  it("keeps legacy behavior without the flag: local, and no new ledger fields", async () => {
    const fixture = await setup("ork-next-strategy-legacy-");
    const payload = await fixture.run(["step", "--json"]);
    expect(payload.status).toBe("merged");
    expect(fixture.smelted).toEqual(["local"]);
    const entry = readNextLedger(fixture.repoRoot, { env: fixture.env }).worktrees["wt-201"];
    expect(entry).not.toHaveProperty("strategy");
    expect(entry).not.toHaveProperty("operation");
  });

  it("forwards pr through step and loop and persists the choice with the operation", async () => {
    const fixture = await setup("ork-next-strategy-pr-");
    expect((await fixture.run(["step", "--strategy", "pr", "--json"])).status).toBe("pr_opened");
    expect(fixture.smelted).toEqual(["pr"]);
    expect(
      readNextLedger(fixture.repoRoot, { env: fixture.env }).worktrees["wt-201"],
    ).toMatchObject({
      operation: "settled",
      strategy: "pr",
    });
    const loop = await fixture.run(["loop", "--strategy", "pr", "--max-steps", "1", "--json"]);
    expect(loop.mode).toBe("loop");
    expect(fixture.smelted).toEqual(["pr", "pr"]);
    // The stored choice survives later runs that say nothing.
    await fixture.run(["run", "--json"]);
    expect(fixture.smelted.at(-1)).toBe("pr");
  });

  it("never flips an in-progress operation on retry and resumes with the stored choice", async () => {
    const fixture = await setup("ork-next-strategy-resume-");
    fixture.results.push({ ok: false, status: "pr_unverified" });
    const first = await fixture.run(["step", "--strategy", "pr", "--json"]);
    expect(first.status).toBe("pr_unverified");
    expect(
      readNextLedger(fixture.repoRoot, { env: fixture.env }).worktrees["wt-201"],
    ).toMatchObject({
      operation: "in_progress",
      strategy: "pr",
    });
    const conflict = await fixture.run(["step", "--strategy", "local", "--json"]);
    expect(conflict).toMatchObject({ ok: false, status: "strategy_conflict", exitCode: 2 });
    expect(process.exitCode).toBe(2);
    expect(fixture.smelted).toEqual(["pr"]);
    // The conflict released the claim: a retry that omits the flag resumes as pr and settles it.
    expect((await fixture.run(["step", "--json"])).status).toBe("pr_opened");
    expect(fixture.smelted).toEqual(["pr", "pr"]);
    // Once settled, an explicit different choice is allowed.
    expect((await fixture.run(["step", "--strategy", "local", "--json"])).status).toBe("merged");
    expect(fixture.smelted.at(-1)).toBe("local");
  });

  it("settle reports and preserves the stored choice without rewriting it", async () => {
    const fixture = await setup("ork-next-strategy-settle-");
    fixture.results.push({ ok: false, status: "pr_unverified" });
    await fixture.run(["step", "--strategy", "pr", "--json"]);
    const before = JSON.stringify(readNextLedger(fixture.repoRoot, { env: fixture.env }).worktrees);
    const settled = await fixture.run(["settle", "--strategy", "local", "--json"]);
    expect(settled.mode).toBe("settle");
    expect(JSON.stringify(readNextLedger(fixture.repoRoot, { env: fixture.env }).worktrees)).toBe(
      before,
    );
    expect(fixture.smelted).toEqual(["pr"]);
  });

  it("retries discovery for an interrupted PR creation without pushing or creating another", async () => {
    const fixture = await setup("ork-next-reconcile-");
    const marker = {
      repository: "acme/widgets",
      baseBranch: "main",
      headBranch: "feat/issue-201",
      headOid: "3333333",
      phase: "created_unverified",
      url: "https://github.com/acme/widgets/pull/73",
    };
    writeFoundryState(fixture.wt.path, { status: "pr_unverified", prReconcile: marker });
    await writeNextLedger(
      fixture.repoRoot,
      {
        worktrees: {
          "wt-201": { operation: "in_progress", status: "pr_unverified", strategy: "pr" },
        },
      },
      { env: fixture.env },
    );
    const remote = {
      number: 73,
      url: marker.url,
      state: "OPEN",
      baseRefName: "main",
      headRefName: marker.headBranch,
      headRefOid: "3333333",
      isCrossRepository: false,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:05:00Z",
    };
    let isListFailing = true;
    fixture.gh.handler = (args) => {
      if (args[0] === "repo") return JSON.stringify({ nameWithOwner: "acme/widgets" });
      if (args[1] === "list") {
        if (isListFailing) throw new Error("rate limited");
        return JSON.stringify([remote]);
      }
      if (args[1] === "view") throw new Error("rate limited");
      throw new Error(`unexpected gh ${args.join(" ")}`);
    };
    const failing = await fixture.run(["step", "--max-tier", "1", "--json"]);
    expect(failing.executedAction.kind).toBe("reconcile_pr");
    expect(failing.status).toBe("pr_lookup_failed");
    expect(readFoundryState(fixture.wt.path).pr).toBeUndefined();

    isListFailing = false;
    const refreshed = await fixture.run(["step", "--max-tier", "1", "--json"]);
    expect(refreshed.status).toBe("pr_opened");
    expect(refreshed.execution.pr).toMatchObject({ number: 73, state: "OPEN" });
    const state = readFoundryState(fixture.wt.path);
    expect(state.pr).toMatchObject({ number: 73, headOid: "3333333" });
    expect(state.prReconcile).toBeNull();
    expect(fixture.ghCalls.some((args) => args[1] === "create")).toBe(false);
    expect(fixture.gitCalls.some((call) => call[1] === "push")).toBe(false);
    expect(
      readNextLedger(fixture.repoRoot, { env: fixture.env }).worktrees["wt-201"],
    ).toMatchObject({
      operation: "settled",
      strategy: "pr",
    });
    // A settled PR is not a candidate again.
    expect((await fixture.run(["step", "--max-tier", "1", "--json"])).status).toBe("noop");
  });

  it("rejects an invalid --strategy through the real ork CLI with exit code 2 and no state", async () => {
    const rootDir = await makeTempDir("ork-next-cli-");
    const repoRoot = path.join(rootDir, "repo");
    await mkdir(repoRoot, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
    const cache = path.join(rootDir, "cache");
    const env = { ...process.env, HOME: path.join(rootDir, "home"), ORCHESTRATE_HOME: cache };
    await mkdir(env.HOME, { recursive: true });
    const ork = path.resolve("src/bin/ork.mjs");
    for (const mode of ["step", "run", "loop", "settle"]) {
      const result = spawnSync(
        "node",
        [ork, "next", mode, "--strategy", "squash", "--json", "--cwd", repoRoot],
        { cwd: repoRoot, encoding: "utf8", env },
      );
      expect(result.status, mode).toBe(2);
      expect(result.stderr).toMatch(/Unsupported strategy/u);
    }
    expect(existsSync(cache)).toBe(false);
    const good = spawnSync(
      "node",
      [ork, "next", "settle", "--strategy", "pr", "--json", "--cwd", repoRoot],
      { cwd: repoRoot, encoding: "utf8", env },
    );
    expect(good.status).toBe(0);
    expect(JSON.parse(good.stdout)).toMatchObject({ mode: "settle", strategy: "pr" });
  });

  it("reconciles an interrupted PR through a fresh ork process with no flag and no second creation", async () => {
    const rootDir = await makeTempDir("ork-next-restart-");
    const repoRoot = path.join(rootDir, "repo");
    await mkdir(repoRoot, { recursive: true });
    const env = {
      ...process.env,
      HOME: path.join(rootDir, "home"),
      ORCHESTRATE_HOME: path.join(rootDir, "cache"),
    };
    await mkdir(env.HOME, { recursive: true });
    const wt = await createMockWorktree(rootDir, repoRoot, {
      allowPaths: ["tests/plugins/orchestrate/next-test.js"],
      branch: "feat/issue-301",
      issue: 301,
      slug: "wt-301",
    });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], {
      cwd: repoRoot,
    });
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: wt.path,
      encoding: "utf8",
    }).trim();
    const url = "https://github.com/acme/widgets/pull/73";
    // The spawned `ork` follows env, so the in-process writer and reader must use the same profile.
    writeFoundryState(
      wt.path,
      {
        status: "pr_unverified",
        prReconcile: {
          repository: "acme/widgets",
          baseBranch: "main",
          headBranch: "feat/issue-301",
          headOid: head,
          phase: "created_unverified",
          url,
        },
      },
      { env },
    );
    await writeNextLedger(
      repoRoot,
      {
        worktrees: {
          "wt-301": { operation: "in_progress", status: "pr_unverified", strategy: "pr" },
        },
      },
      { env },
    );
    // A fake GitHub CLI on PATH: serves one OPEN PR from a JSON file and logs every call.
    const bin = path.join(rootDir, "bin");
    await mkdir(bin, { recursive: true });
    const remoteFile = path.join(rootDir, "remote.json");
    const callLog = path.join(rootDir, "gh-calls.log");
    await writeFile(
      remoteFile,
      JSON.stringify([
        {
          number: 73,
          url,
          state: "OPEN",
          baseRefName: "main",
          headRefName: "feat/issue-301",
          headRefOid: head,
          isCrossRepository: false,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:05:00Z",
        },
      ]),
    );
    const script = [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      String.raw`fs.appendFileSync(${JSON.stringify(callLog)}, process.argv.slice(2).join(" ") + "\n");`,
      "const [a, b] = process.argv.slice(2);",
      'if (a === "repo") console.log(JSON.stringify({ nameWithOwner: "acme/widgets" }));',
      `else if (a === "pr" && b === "list") console.log(fs.readFileSync(${JSON.stringify(remoteFile)}, "utf8"));`,
      "else process.exit(1);",
    ].join("\n");
    await writeFile(path.join(bin, "gh"), script, { mode: 0o755 });
    const ork = path.resolve("src/bin/ork.mjs");
    const run = () =>
      spawnSync("node", [ork, "next", "step", "--max-tier", "1", "--json", "--cwd", repoRoot], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...env, PATH: `${bin}:${process.env.PATH}` },
      });
    const first = run();
    expect(first.status, first.stderr).toBe(0);
    const payload = JSON.parse(first.stdout);
    expect(payload.executedAction.kind).toBe("reconcile_pr");
    expect(payload.status).toBe("pr_opened");
    expect(payload.execution.pr).toMatchObject({ number: 73, state: "OPEN", headOid: head });
    expect(readFoundryState(wt.path, { env }).pr).toMatchObject({ number: 73, url });
    const calls = readFileSync(callLog, "utf8");
    expect(calls).not.toMatch(/pr create/u);
    // The settled PR is not re-reconciled by yet another fresh process.
    expect(JSON.parse(run().stdout).status).toBe("noop");
    expect(readFileSync(callLog, "utf8")).toBe(calls);
  });
});

describe("ork next task selector handling", () => {
  it("refuses an ignored --task-dir before discovery, locks or mutations", async () => {
    const rootDir = await makeTempDir("ork-next-task-dir-");
    const repoRoot = path.join(rootDir, "repo");
    await mkdir(repoRoot, { recursive: true });
    const env = { ORCHESTRATE_HOME: path.join(rootDir, "cache") };
    let discovered = 0;
    for (const mode of ["step", "status", "plan", "settle", "loop", "run"]) {
      await expect(
        nextCommand([mode, "--task-dir", path.join(rootDir, "other-task"), "--json"], {
          cwd: repoRoot,
          env,
          discoverWorktreesFn: async () => {
            discovered += 1;
            return [];
          },
          stdout: { columns: 120, isTTY: false, write() {} },
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
    }
    expect(discovered).toBe(0);
    expect(existsSync(env.ORCHESTRATE_HOME)).toBe(false);
  });
});

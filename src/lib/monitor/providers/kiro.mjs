import { spawn } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { probeTimeoutError } from "../adaptive-probes.mjs";
import { childEnv, resolveBinary } from "../exec.mjs";
import { VERSION } from "../version.mjs";

const usageMethod = "_kiro/account/getUsage";

function remaining(total, used) {
  if (!Number.isFinite(total) || total < 0 || !Number.isFinite(used) || used < 0) {
    throw new Error("Kiro returned an incomplete credit breakdown");
  }
  return Math.max(0, total - used);
}

export function parseKiroUsage(result) {
  const data = result?.data;
  if (result?.success !== true || !Array.isArray(data?.usageBreakdowns)) {
    throw new TypeError("Kiro usage unavailable. Check kiro-cli whoami.");
  }
  const included = data.usageBreakdowns.find((row) => row?.resourceType === "CREDIT");
  if (!included) throw new Error("Kiro did not report a credit allowance");
  const isUnlimited = included.hasLimit === false;
  const planBalance = isUnlimited ? 0 : remaining(included.limit, included.used);
  let balance = planBalance;
  const resetDate = /^\d{4}-\d{2}-\d{2}$/.test(data.billingCycleReset)
    ? data.billingCycleReset
    : null;
  const notes = [
    isUnlimited ? "Monthly plan: unlimited" : `Monthly plan: ${planBalance.toFixed(2)} cr left`,
  ];
  for (const row of [...(data.bonusCredits ?? []), ...(data.addOnCredits ?? [])]) {
    if (row.daysUntilExpiry < 0) continue;
    const left = remaining(row.total, row.used);
    balance += left;
    if (left === 0) continue;
    const expiry = Number.isFinite(row.daysUntilExpiry)
      ? ` · expires in ${row.daysUntilExpiry}d`
      : "";
    notes.push(`${row.name ?? "Additional credits"}: ${left.toFixed(2)} cr left${expiry}`);
  }
  return {
    plan: data.planName,
    credits: {
      balance: isUnlimited ? null : balance,
      unlimited: isUnlimited,
      hasCredits: isUnlimited || balance > 0,
      resetDate,
    },
    notes,
  };
}

// Query the same account endpoint as /usage, without creating a chat or sending a prompt.
function readUsage(bin, env, cwd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ["acp", "--agent-engine=v3", "--workspace-trust=untrusted"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    let isSettled = false;
    const timer = setTimeout(
      () => finish(reject, probeTimeoutError("Kiro usage request timed out")),
      timeoutMs,
    );
    function finish(callback, value) {
      if (isSettled) return;
      isSettled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill("SIGKILL");
      callback(value);
    }
    function request(id, method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    }
    child.on("error", () => finish(reject, new Error("Could not start Kiro ACP")));
    child.on("close", () => finish(reject, new Error("Kiro ACP closed before reporting usage")));
    child.stdin.on("error", () => {});
    lines.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg?.method || (msg?.id !== 1 && msg?.id !== 2)) return;
      if (msg.error) {
        const detail =
          msg.error.code === -32_601
            ? "Update Kiro CLI to query account usage."
            : "Check kiro-cli whoami.";
        return finish(reject, new Error(`Kiro usage unavailable. ${detail}`));
      }
      if (msg.id === 1) {
        // Kiro 3.10.2 implements this read-only request but omits it from extensionMethods.
        return request(2, usageMethod, {});
      }
      finish(resolve, msg.result);
    });
    request(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "orkest-monitor", version: VERSION },
    });
  });
}

export async function fetchKiro({ command, env, timeoutMs }) {
  const executable = resolveBinary("kiro-cli", command);
  const cwd = await mkdtemp(path.join(tmpdir(), "orkest-kiro-usage-"));
  try {
    // An empty agent directory prevents ACP startup from migrating the user's V2 agent files.
    const isolated = childEnv({ ...env, KIRO_AGENT_CONFIG_DIR: cwd });
    return parseKiroUsage(await readUsage(executable, isolated, cwd, timeoutMs));
  } finally {
    try {
      await rmdir(cwd);
    } catch {
      // Leave the directory in place if Kiro saved anything there.
    }
  }
}

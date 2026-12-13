// Herdr Core (`hc`) and Herdr Desktop (`herdr-app`) terminal identity, CLI helpers,
// view state, and NDJSON lifecycle event subscription (`hc events --json`).

import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { enrichedEnv, findExecutable } from "./orca-context.mjs";
import { cacheHome } from "./runtime-paths.mjs";

export const HC_VIEW_SCHEMA = "orkest.herdr-core-view.v1";
export const HC_VIEW_TITLE_PREFIX = "Orkest Swarm";

const TERMINAL_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/u;
const PANE_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/u;
const LABEL_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/u;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** Validated `herdr-core` terminal address (e.g. `t7`, `review`, `vps/t3`), or "". */
export function hcTerminalId(value) {
  const raw = text(value);
  if (!raw || raw.includes("..") || raw.startsWith("-")) return "";
  return TERMINAL_ID_RE.test(raw) ? raw : "";
}

/** Validated `herdr-app` pane identifier, or "". */
export function hcPaneId(value) {
  const raw = text(value);
  if (!raw || raw.includes("..") || raw.startsWith("-")) return "";
  return PANE_ID_RE.test(raw) ? raw : "";
}

/** Canonicalize a Unix socket path so `/home` and `/var/home` spellings compare equal. */
export function canonicalHcSocket(value, { realpath = realpathSync } = {}) {
  const raw = text(value);
  if (!raw) return "";
  const expanded = raw.startsWith("~/") ? path.join(homedir(), raw.slice(2)) : raw;
  try {
    return realpath(expanded);
  } catch {
    return expanded;
  }
}

/** Default `herdr-core` Unix socket path for `env`. */
export function hcSocketPath(env = process.env) {
  const explicit = text(env?.HC_TERMINAL_SOCKET) || text(env?.HC_SOCKET);
  if (explicit) return explicit;
  const session = text(env?.HC_SESSION) || "default";
  const runtimeDir = text(env?.XDG_RUNTIME_DIR);
  if (runtimeDir) return path.join(runtimeDir, "herdr-core", `${session}.sock`);
  const stateDir =
    text(env?.XDG_STATE_HOME) || path.join(env?.HOME || homedir(), ".local", "state");
  return path.join(stateDir, "herdr-core", `${session}.sock`);
}

/** Resolve `herdr-core` (or `hc`) CLI binary path. */
export function resolveHcCli(env = process.env, { which = findExecutable } = {}) {
  const explicit = text(env?.HERDR_CORE_BIN) || text(env?.HC_BIN_PATH);
  if (explicit) return which(explicit, env);
  return which("herdr-core", env) || which("hc", env);
}

/** Resolve `herdr-app` Desktop CLI binary path. */
export function resolveHerdrAppCli(env = process.env, { which = findExecutable } = {}) {
  const explicit = text(env?.HERDR_APP_BIN);
  if (explicit) return which(explicit, env);
  return which("herdr-app", env);
}

/** Herdr Desktop config home (`~/.config/herdr-app` or `$HERDR_APP_HOME`). */
export function herdrAppHome(env = process.env) {
  const explicit = text(env?.HERDR_APP_HOME);
  if (explicit) {
    return explicit.startsWith("~/")
      ? path.join(env?.HOME || homedir(), explicit.slice(2))
      : explicit;
  }
  const xdg = text(env?.XDG_CONFIG_HOME);
  const base = xdg || path.join(env?.HOME || homedir(), ".config");
  return path.join(base, "herdr-app");
}

/** Whether the Herdr Desktop window socket exists locally. */
export function isHerdrAppRunning(env = process.env, { exists = existsSync } = {}) {
  try {
    const socket = path.join(herdrAppHome(env), "herdr-app.sock");
    return Boolean(exists(socket));
  } catch {
    return false;
  }
}

/** True when running inside a `herdr-core` terminal and not inside legacy Herdr TUI. */
export function isHerdrCoreActive(env = process.env) {
  if (text(env?.HERDR_ENV) === "1") return false;
  return Boolean(hcTerminalId(env?.HC_TERMINAL_ID));
}

/** Current `herdr-core` terminal context from PTY env, or null outside `herdr-core`. */
export function hcContext(env = process.env) {
  if (!isHerdrCoreActive(env)) return null;
  return {
    terminalId: hcTerminalId(env.HC_TERMINAL_ID),
    socket: canonicalHcSocket(hcSocketPath(env)),
    session: text(env.HC_SESSION) || "default",
    scope: text(env.HC_SCOPE),
    binary: resolveHcCli(env) || "herdr-core",
    appBinary: resolveHerdrAppCli(env) || "",
  };
}

/** Extract the recorded `herdr-core` terminal address for an agent, member, or progress object. */
export function agentHcTerminal(agent) {
  return hcTerminalId(
    agent?.hcTerminalId ||
      agent?.progress?.hcTerminalId ||
      agent?.hcCoordinatorTerminalId ||
      agent?.hcViewTerminalId,
  );
}

/** Extract the recorded `herdr-core` socket for an agent or room. */
export function agentHcSocket(agent) {
  return canonicalHcSocket(agent?.hcSocket || agent?.progress?.hcSocket);
}

/** Whether `agent` belongs to the local `herdr-core` session we can control from here. */
export function isCurrentHcAgent(agent, env = process.env) {
  if (!agentHcTerminal(agent)) return false;
  if (!isHerdrCoreActive(env) && !isHerdrAppRunning(env)) return false;
  const recorded = agentHcSocket(agent);
  if (!recorded) return true;
  const localSocket = canonicalHcSocket(hcSocketPath(env));
  return !localSocket || recorded === localSocket;
}

/** Invoke `herdr-core` CLI asynchronously and parse JSON unless `expectJson: false`. */
export function runHc(
  args,
  {
    binary,
    env = process.env,
    socket,
    session,
    timeoutMs = 5000,
    expectJson = true,
    exec = execFile,
  } = {},
) {
  const exe = binary || resolveHcCli(env);
  if (!exe) return Promise.resolve({ ok: false, data: null, error: "herdr-core CLI not found" });
  const argv = expectJson && !args.includes("--json") ? [...args, "--json"] : [...args];
  const childEnv = enrichedEnv({
    ...env,
    ...(socket && { HC_TERMINAL_SOCKET: socket, HC_SOCKET: socket }),
    ...(session && { HC_SESSION: session }),
  });
  return new Promise((resolve) => {
    exec(
      exe,
      argv,
      { env: childEnv, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout = "", stderr = "") => {
        if (error) {
          resolve({
            ok: false,
            data: null,
            error: text(stderr) || text(stdout) || error.message,
          });
          return;
        }
        if (!expectJson) {
          resolve({ ok: true, data: stdout, error: "" });
          return;
        }
        const trimmed = text(stdout);
        if (!trimmed) {
          resolve({ ok: true, data: {}, error: "" });
          return;
        }
        try {
          resolve({ ok: true, data: JSON.parse(trimmed), error: "" });
        } catch (parseError) {
          resolve({ ok: false, data: null, error: `invalid hc JSON: ${parseError.message}` });
        }
      },
    );
  });
}

/** Invoke `herdr-app` Desktop CLI safely (never bare `herdr-app`). */
export function runHerdrApp(
  args,
  { binary, env = process.env, timeoutMs = 5000, expectJson = true, exec = execFile } = {},
) {
  if (!Array.isArray(args) || args.length === 0) {
    return Promise.resolve({ ok: false, data: null, error: "refusing to invoke bare herdr-app" });
  }
  const exe = binary || resolveHerdrAppCli(env);
  if (!exe) return Promise.resolve({ ok: false, data: null, error: "herdr-app CLI not found" });
  return new Promise((resolve) => {
    exec(
      exe,
      args,
      { env: enrichedEnv(env), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout = "", stderr = "") => {
        if (error) {
          resolve({
            ok: false,
            data: null,
            error: text(stderr) || text(stdout) || error.message,
          });
          return;
        }
        if (!expectJson) {
          resolve({ ok: true, data: stdout, error: "" });
          return;
        }
        const trimmed = text(stdout);
        if (!trimmed) {
          resolve({ ok: true, data: {}, error: "" });
          return;
        }
        try {
          resolve({ ok: true, data: JSON.parse(trimmed), error: "" });
        } catch {
          resolve({ ok: true, data: trimmed, error: "" });
        }
      },
    );
  });
}

export async function hcGet(target, options = {}) {
  const tid = hcTerminalId(target);
  if (!tid) return null;
  const result = await runHc(["get", tid], options);
  return result.ok && result.data && typeof result.data === "object" ? result.data : null;
}

export async function hcList({ all = false, ...options } = {}) {
  const args = all ? ["ls", "--all"] : ["ls"];
  const result = await runHc(args, options);
  if (!result.ok) return [];
  if (Array.isArray(result.data)) return result.data;
  if (Array.isArray(result.data?.terminals)) return result.data.terminals;
  return [];
}

export async function hcRead(target, { lines = 120, ...options } = {}) {
  const tid = hcTerminalId(target);
  if (!tid) return null;
  const lineCount = String(Math.max(0, Math.trunc(lines)));
  const result = await runHc(["read", "--lines", lineCount, tid], {
    ...options,
    expectJson: false,
  });
  return result.ok ? String(result.data ?? "") : null;
}

export async function hcLabel(target, labels, options = {}) {
  const tid = hcTerminalId(target);
  if (!tid || !labels || typeof labels !== "object") return false;
  const pairs = [];
  for (const [key, value] of Object.entries(labels)) {
    if (!LABEL_KEY_RE.test(key)) continue;
    const clean = value == null ? "" : String(value).replaceAll(/\s+/gu, " ").trim();
    pairs.push(`${key}=${clean}`);
  }
  if (pairs.length === 0) return false;
  const result = await runHc(["label", tid, ...pairs], options);
  return result.ok;
}

export async function herdrAppDo(command, params = null, options = {}) {
  const args = ["do", command];
  if (params !== null && params !== undefined) args.push(JSON.stringify(params));
  return runHerdrApp(args, options);
}

/** Focus a `herdr-core` terminal inside Herdr Desktop (`agent.focus`, falling back to `pane.focus`). */
export async function herdrAppFocusTerminal(target, options = {}) {
  const tid = hcTerminalId(target);
  if (!tid) return { ok: false, error: "invalid terminal address" };
  const agentResult = await herdrAppDo("agent.focus", { terminal: tid }, options);
  if (agentResult.ok) return agentResult;
  return herdrAppDo("pane.focus", { terminal: tid }, options);
}

/** Close a Herdr Desktop pane by pane ID. */
export async function herdrAppClosePane(targetPane, options = {}) {
  const pid = hcPaneId(targetPane);
  if (!pid) return { ok: false, error: "invalid pane id" };
  return herdrAppDo("pane.close", { pane: pid }, options);
}

/** View state helpers for Herdr Desktop companion panes. */
export function hcViewsDirectory(socket, env = process.env) {
  const bucket = createHash("sha256")
    .update(canonicalHcSocket(socket || hcSocketPath(env)))
    .digest("hex")
    .slice(0, 24);
  return path.join(cacheHome(env, { home: env?.HOME || homedir() }), "herdr-core-views-v1", bucket);
}

export function hcViewStatePath(room, socket, env = process.env) {
  const key = createHash("sha256").update(String(room)).digest("hex");
  return path.join(hcViewsDirectory(socket, env), `${key}.json`);
}

export async function markHcViewClosed(stateFile) {
  if (!stateFile) return;
  try {
    const raw = await readFile(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    const updated = { ...parsed, closed: true, closedAt: new Date().toISOString() };
    await mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const temp = `${stateFile}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(updated)}\n`, { mode: 0o600 });
    await rename(temp, stateFile);
  } catch {
    // Best-effort close marker; never crash view exit.
  }
}

export async function closeHcCompanionPane(env = process.env, options = {}) {
  const stateFile = text(env?.ORKEST_HC_VIEW_STATE);
  if (!stateFile) return false;
  try {
    const data = JSON.parse(await readFile(stateFile, "utf8"));
    await markHcViewClosed(stateFile);
    if (data?.paneId) {
      const closed = await herdrAppClosePane(data.paneId, { env, ...options });
      if (closed.ok) return true;
    }
    if (data?.terminalId) {
      const killed = await runHc(["kill", data.terminalId], {
        env,
        socket: data.socket,
        ...options,
      });
      return killed.ok;
    }
  } catch {
    return false;
  }
  return false;
}

export async function removeTempFileQuietly(filePath) {
  try {
    await unlink(filePath);
  } catch {
    // Ignore cleanup errors.
  }
}

/**
 * Subscribe to live `herdr-core` NDJSON events via `hc events --json` with auto-reconnect.
 * Calls `onEvent(event)` whenever a terminal/status/label/doc change arrives.
 */
export function createHcLifecycleSubscriber({
  env = process.env,
  binary,
  socket,
  session,
  onEvent,
  onReconnect,
  spawnProcess = spawn,
  reconnectMs = 1500,
} = {}) {
  let child = null;
  let reconnectTimer = null;
  let isClosed = false;
  let hasConnectedOnce = false;

  const scheduleReconnect = () => {
    if (isClosed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, reconnectMs);
    reconnectTimer.unref?.();
  };

  const connect = () => {
    if (isClosed) return;
    const exe = binary || resolveHcCli(env);
    if (!exe) return;
    const childEnv = enrichedEnv({
      ...env,
      ...(socket && { HC_TERMINAL_SOCKET: socket, HC_SOCKET: socket }),
      ...(session && { HC_SESSION: session }),
    });
    let buffer = "";
    try {
      child = spawnProcess(exe, ["events", "--json"], {
        env: childEnv,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      scheduleReconnect();
      return;
    }
    if (hasConnectedOnce) onReconnect?.();
    hasConnectedOnce = true;

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          try {
            const event = JSON.parse(line);
            if (event && event.type !== "heartbeat") onEvent?.(event);
          } catch {
            // Ignore malformed NDJSON lines.
          }
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });
    child.on("error", () => {
      child = null;
      scheduleReconnect();
    });
    child.on("close", () => {
      child = null;
      scheduleReconnect();
    });
  };

  connect();

  return {
    setPaneIds() {
      // `hc events --json` streams all terminal changes on the core without per-pane resubscribe.
    },
    close() {
      isClosed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (!child) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      child = null;
    },
  };
}

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const SESSION_AUDIT_SCHEMA = "ork.cleanup.sessions.v1";
export const DORMANT_AFTER_MS = 60 * 60 * 1000;
export const REVIEW_AFTER_MS = 24 * 60 * 60 * 1000;
export const TMUX_PANE_FORMAT = [
  "#{session_id}",
  "#{session_name}",
  "#{session_attached}",
  "#{session_created}",
  "#{session_activity}",
  "#{window_id}",
  "#{window_index}",
  "#{window_activity}",
  "#{pane_id}",
  "#{pane_pid}",
].join("\t");

const TMUX_FIELDS = 10;
const AGENT_COMM_NAMES = new Set([
  "agy",
  "antigravity",
  "claude",
  "claude-code",
  "codex",
  "codex-cli",
  "gemini",
  "gemini-cli",
  "kiro",
  "opencode",
]);

const CLASSIFICATION_LABELS = Object.freeze({
  attached: "Attached",
  detached: "Detached <1h",
  dormant_1h: "Detached ≥1h",
  review_24h: "Review ≥24h",
  unknown: "Unknown",
});

export function sessionAuditHelpText() {
  return [
    "Usage: ork cleanup sessions [options]",
    "",
    "Read-only local tmux inventory for current-user Orkest sockets.",
    "It never attaches, signals, stops or changes sessions.",
    "",
    "Options:",
    "  --json                  Output structured JSON (schema: ork.cleanup.sessions.v1)",
    "  --help, -h              Show this help message",
  ].join("\n");
}

export function parseSessionAuditArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  let isJson = false;
  let isHelp = false;
  for (const value of args) {
    const token = String(value ?? "");
    if (token === "--json") {
      isJson = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      isHelp = true;
      continue;
    }
    const error = new Error(
      token.startsWith("-")
        ? `Unknown cleanup sessions option: ${token}`
        : `Unknown cleanup sessions argument: ${token}`,
    );
    error.exitCode = 2;
    throw error;
  }
  return { action: "sessions", json: isJson, help: isHelp };
}

function currentUid(context = {}) {
  if (Number.isSafeInteger(context.uid)) return context.uid;
  if (typeof process.getuid !== "function") return null;
  return process.getuid();
}

function readSocketEntries(fsImpl, directory) {
  try {
    return fsImpl.readdirSync(directory);
  } catch {
    return [];
  }
}

/** Only current-user sockets with the private label server format in the current user's tmux directory. */
export function discoverOrkestSockets({ directory, uid, fsImpl = fs }) {
  if (!directory || !Number.isSafeInteger(uid) || uid < 0) return [];
  const entries = readSocketEntries(fsImpl, directory);
  const names = entries
    .map((entry) => (typeof entry === "string" ? entry : entry?.name))
    .filter((name) => typeof name === "string" && /^orkest-label-[0-9a-f]{12}$/u.test(name))
    .sort((a, b) => a.localeCompare(b));
  const sockets = [];
  for (const name of names) {
    let stat;
    try {
      stat = fsImpl.lstatSync(path.join(directory, name));
    } catch {
      continue;
    }
    if (!stat || stat.uid !== uid) continue;
    if (typeof stat.isSymbolicLink === "function" && stat.isSymbolicLink()) continue;
    if (typeof stat.isSocket !== "function" || !stat.isSocket()) continue;
    sockets.push(name);
  }
  return sockets;
}

function parseInteger(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^\d+$/u.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function secondsToMs(value) {
  const seconds = parseInteger(value);
  if (seconds === null || seconds <= 0) return null;
  return seconds * 1000;
}

export function parseTmuxPanes(stdout, socket = "") {
  const panes = [];
  const text = typeof stdout === "string" ? stdout : "";
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const fields = line.split("\t");
    if (fields.length < TMUX_FIELDS) continue;
    const [
      sessionId,
      sessionName,
      attached,
      created,
      sessionActivity,
      windowId,
      windowIndex,
      windowActivity,
      paneId,
      panePid,
    ] = fields;
    const pid = parseInteger(panePid);
    if (!sessionId?.trim() || !paneId?.trim() || pid === null || pid <= 0) continue;
    panes.push({
      socket,
      sessionId: sessionId.trim(),
      sessionName: sessionName?.trim() || sessionId.trim(),
      sessionAttached: parseInteger(attached),
      sessionCreatedAtMs: secondsToMs(created),
      sessionActivityAtMs: secondsToMs(sessionActivity),
      windowId: windowId?.trim() || "",
      windowIndex: parseInteger(windowIndex),
      windowActivityAtMs: secondsToMs(windowActivity),
      paneId: paneId.trim(),
      panePid: pid,
    });
  }
  return panes;
}

function isServerGone(result) {
  return (
    !result?.error &&
    Number.isSafeInteger(result?.status) &&
    /^no server running on /mu.test(`${result.stderr || ""}\n${result.stdout || ""}`)
  );
}

export function parsePsOutput(stdout) {
  const rows = [];
  const text = typeof stdout === "string" ? stdout : "";
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*\S)\s*$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKb = Number(match[3]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    rows.push({
      pid,
      ppid: Number.isSafeInteger(ppid) && ppid > 0 ? ppid : 0,
      rssKb: Number.isFinite(rssKb) && rssKb > 0 ? rssKb : 0,
      comm: match[4].trim(),
    });
  }
  return rows;
}

/**
 * Collect raw local tmux pane records and one ps process snapshot.
 * All system access goes through injected fs/runSync so tests use synthetic fixtures only.
 */
export function collectSessionInventory(context = {}) {
  const nowMs = typeof context.nowMs === "number" ? context.nowMs : Date.now();
  const uid = currentUid(context);
  if (!Number.isSafeInteger(uid) || uid < 0) {
    return {
      generatedAtMs: nowMs,
      uid: null,
      sockets: [],
      processes: [],
      processSnapshotAvailable: false,
      issues: [{ kind: "uid_unavailable" }],
    };
  }
  const issues = [];
  const env = context.env ?? process.env;
  const fsImpl = context.fsImpl ?? fs;
  const runSync = context.runSync ?? spawnSync;
  const tmpRoot =
    typeof context.socketDirectory === "string"
      ? context.socketDirectory
      : path.join(env.TMUX_TMPDIR?.trim() || "/tmp", `tmux-${uid}`);
  const socketNames = discoverOrkestSockets({ directory: tmpRoot, uid, fsImpl });
  const sockets = [];
  const staleSockets = [];
  for (const name of socketNames) {
    let result;
    try {
      // -u: without a UTF-8 locale (a desktop app has none) tmux prints the tab separators as "_".
      result = runSync(
        "tmux",
        ["-u", "-N", "-L", name, "list-panes", "-a", "-F", TMUX_PANE_FORMAT],
        { encoding: "utf8", timeout: 5000, env },
      );
    } catch {
      issues.push({ kind: "tmux_unavailable", socket: name });
      continue;
    }
    if (!result || result.error || result.status !== 0) {
      // A server that exited leaves its socket file behind: nothing to review, nothing missed.
      if (isServerGone(result)) staleSockets.push(name);
      else issues.push({ kind: "tmux_unavailable", socket: name });
      continue;
    }
    const panes = parseTmuxPanes(result.stdout || "", name);
    if (panes.length === 0 && /\S/u.test(result.stdout || "")) {
      // The server answered in a form this scan cannot read, so its sessions are not confirmed.
      issues.push({ kind: "tmux_unavailable", socket: name });
      continue;
    }
    sockets.push({ name, panes });
  }

  let processes = [];
  let isProcessSnapshotAvailable = false;
  if (sockets.length > 0) {
    let psResult;
    try {
      psResult = runSync("ps", ["-axo", "pid=,ppid=,rss=,comm="], {
        encoding: "utf8",
        timeout: 5000,
        env,
      });
    } catch {
      psResult = null;
    }
    if (psResult && !psResult.error && psResult.status === 0) {
      processes = parsePsOutput(psResult.stdout || "");
      isProcessSnapshotAvailable = true;
    } else {
      issues.push({ kind: "ps_unavailable" });
    }
  }

  return {
    generatedAtMs: nowMs,
    uid,
    sockets,
    staleSockets,
    processes,
    processSnapshotAvailable: isProcessSnapshotAvailable,
    issues,
  };
}

/** Normalize a process comm to a known agent name without reading argv. */
export function agentNameForComm(comm) {
  const raw = typeof comm === "string" ? comm.trim() : "";
  if (!raw) return "";
  const base = path
    .basename(raw)
    .toLowerCase()
    .replace(/\.exe$/u, "");
  return AGENT_COMM_NAMES.has(base) ? base : "";
}

function buildChildrenByPid(processes) {
  const children = new Map();
  for (const process of processes) {
    if (!children.has(process.ppid)) children.set(process.ppid, []);
    children.get(process.ppid).push(process.pid);
  }
  for (const list of children.values()) list.sort((a, b) => a - b);
  return children;
}

function collectSubtree(rootPid, childrenByPid) {
  const seen = new Set();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const children = childrenByPid.get(pid) || [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return seen;
}

function rssBytesForPids(pids, processesByPid) {
  let total = 0;
  for (const pid of pids) {
    const process = processesByPid.get(pid);
    if (!process) continue;
    total += process.rssKb * 1024;
  }
  return total;
}

function safeComm(comm) {
  const base = path.basename(typeof comm === "string" ? comm.trim() : "");
  return base.slice(0, 80);
}

function isAgentRootPid(pid, subtree, processesByPid) {
  const process = processesByPid.get(pid);
  if (!process || !agentNameForComm(process.comm)) return false;
  const seen = new Set([pid]);
  let parent = process.ppid;
  while (subtree.has(parent) && !seen.has(parent)) {
    seen.add(parent);
    const parentProcess = processesByPid.get(parent);
    if (!parentProcess) break;
    if (agentNameForComm(parentProcess.comm)) return false;
    parent = parentProcess.ppid;
  }
  return true;
}

function maxTimestamp(values) {
  let latest = null;
  for (const value of values) {
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    if (latest === null || value > latest) latest = value;
  }
  return latest;
}

function minTimestamp(values) {
  let earliest = null;
  for (const value of values) {
    if (value === null || value === undefined || !Number.isFinite(value)) continue;
    if (earliest === null || value < earliest) earliest = value;
  }
  return earliest;
}

function analyzePane(pane, childrenByPid, processesByPid) {
  const subtree = collectSubtree(pane.panePid, childrenByPid);
  const processPids = new Set([...subtree].filter((pid) => processesByPid.has(pid)));
  const agentRoots = [...processPids]
    .filter((pid) => isAgentRootPid(pid, subtree, processesByPid))
    .sort((a, b) => a - b)
    .map((pid) => {
      const process = processesByPid.get(pid);
      const rootSubtree = collectSubtree(pid, childrenByPid);
      const rootPids = new Set([...rootSubtree].filter((item) => processesByPid.has(item)));
      return {
        pid,
        comm: safeComm(process?.comm),
        agent: agentNameForComm(process?.comm),
        treeRssBytes: rssBytesForPids(rootPids, processesByPid),
        processCount: rootPids.size,
      };
    });
  return {
    paneId: pane.paneId,
    panePid: pane.panePid,
    windowId: pane.windowId,
    windowIndex: pane.windowIndex,
    sessionAttached: pane.sessionAttached,
    sessionCreatedAtMs: pane.sessionCreatedAtMs,
    sessionActivityAtMs: pane.sessionActivityAtMs,
    windowActivityAtMs: pane.windowActivityAtMs,
    treeRssBytes: rssBytesForPids(processPids, processesByPid),
    processCount: processPids.size,
    agentRoots,
    processPids,
  };
}

function publicPane(pane) {
  return {
    paneId: pane.paneId,
    panePid: pane.panePid,
    windowId: pane.windowId,
    windowIndex: pane.windowIndex,
    sessionAttached: pane.sessionAttached,
    sessionCreatedAtMs: pane.sessionCreatedAtMs,
    sessionActivityAtMs: pane.sessionActivityAtMs,
    windowActivityAtMs: pane.windowActivityAtMs,
    treeRssBytes: pane.treeRssBytes,
    processCount: pane.processCount,
    agentRoots: pane.agentRoots,
  };
}

function attachmentForPanes(panes) {
  const counts = panes.map((pane) => pane.sessionAttached);
  if (counts.some((count) => count !== null && count > 0)) return true;
  if (counts.length > 0 && counts.every((count) => count === 0)) return false;
  return null;
}

function classifySession({ attached, latestActivityAtMs, nowMs }) {
  if (attached === true) return "attached";
  if (attached !== false || latestActivityAtMs === null) return "unknown";
  const ageMs = Math.max(0, nowMs - latestActivityAtMs);
  if (ageMs >= REVIEW_AFTER_MS) return "review_24h";
  if (ageMs >= DORMANT_AFTER_MS) return "dormant_1h";
  return "detached";
}

/** Pure planning pass over a raw inventory: grouping, conservative activity labels, agent roots, tree RSS. */
export function planSessionReview(inventory, { nowMs } = {}) {
  const source = inventory && typeof inventory === "object" ? inventory : {};
  let plannedAtMs = Date.now();
  if (typeof nowMs === "number") plannedAtMs = nowMs;
  else if (Number.isFinite(source.generatedAtMs)) plannedAtMs = source.generatedAtMs;
  const processes = Array.isArray(source.processes) ? source.processes : [];
  const isProcessSnapshotAvailable =
    source.processSnapshotAvailable === true ||
    (source.processSnapshotAvailable === undefined && processes.length > 0);
  const processesByPid = new Map(processes.map((process) => [process.pid, process]));
  const childrenByPid = buildChildrenByPid(processes);
  const groups = new Map();
  const sockets = Array.isArray(source.sockets) ? source.sockets : [];
  for (const socket of sockets) {
    const socketName = typeof socket?.name === "string" ? socket.name : "";
    const panes = Array.isArray(socket?.panes) ? socket.panes : [];
    for (const pane of panes) {
      const key = JSON.stringify([socketName, pane.sessionId]);
      if (!groups.has(key)) groups.set(key, { socket: socketName, panes: [] });
      groups.get(key).panes.push({ ...pane, socket: socketName });
    }
  }

  const sessionSets = [];
  const sessions = [];
  for (const group of groups.values()) {
    const analyzed = group.panes
      .map((pane) => analyzePane(pane, childrenByPid, processesByPid))
      .sort(
        (a, b) =>
          (a.windowIndex ?? 0) - (b.windowIndex ?? 0) ||
          String(a.paneId).localeCompare(String(b.paneId)),
      );
    const first = group.panes[0];
    const attached = attachmentForPanes(analyzed);
    const sessionCreatedAtMs = minTimestamp(analyzed.map((pane) => pane.sessionCreatedAtMs));
    const sessionActivityAtMs = maxTimestamp(analyzed.map((pane) => pane.sessionActivityAtMs));
    const windowActivityAtMs = maxTimestamp(analyzed.map((pane) => pane.windowActivityAtMs));
    const latestActivityAtMs = maxTimestamp([sessionActivityAtMs, windowActivityAtMs]);
    const classification = classifySession({ attached, latestActivityAtMs, nowMs: plannedAtMs });
    const sessionPids = new Set();
    const agentByPid = new Map();
    for (const pane of analyzed) {
      for (const pid of pane.processPids) sessionPids.add(pid);
      for (const root of pane.agentRoots) {
        if (!agentByPid.has(root.pid)) {
          agentByPid.set(root.pid, { ...root, paneId: pane.paneId });
        }
      }
    }
    sessionSets.push(sessionPids);
    let attachment = "unknown";
    if (attached === true) attachment = "attached";
    else if (attached === false) attachment = "detached";
    sessions.push({
      socket: group.socket,
      sessionId: first.sessionId,
      sessionName: first.sessionName,
      attachment,
      attached,
      createdAtMs: sessionCreatedAtMs,
      lifetimeMs:
        sessionCreatedAtMs === null ? null : Math.max(0, plannedAtMs - sessionCreatedAtMs),
      sessionActivityAtMs,
      windowActivityAtMs,
      latestActivityAtMs,
      activityAgeMs:
        latestActivityAtMs === null ? null : Math.max(0, plannedAtMs - latestActivityAtMs),
      classification,
      classificationLabel: CLASSIFICATION_LABELS[classification],
      treeRssBytes: rssBytesForPids(sessionPids, processesByPid),
      processCount: sessionPids.size,
      agentRoots: agentByPid
        .values()
        .toArray()
        .sort((a, b) => a.pid - b.pid),
      panes: analyzed.map(publicPane),
    });
  }
  sessions.sort(
    (a, b) =>
      a.socket.localeCompare(b.socket) || String(a.sessionId).localeCompare(String(b.sessionId)),
  );

  const byClassification = {
    attached: 0,
    detached: 0,
    dormant_1h: 0,
    review_24h: 0,
    unknown: 0,
  };
  for (const session of sessions) byClassification[session.classification] += 1;
  const allPids = new Set();
  const agentPids = new Set();
  for (const session of sessions) {
    for (const root of session.agentRoots) agentPids.add(root.pid);
  }
  for (const pids of sessionSets) for (const pid of pids) allPids.add(pid);
  const issues = Array.isArray(source.issues)
    ? source.issues
        .filter((issue) => issue && typeof issue === "object")
        .map((issue) => ({
          kind: typeof issue.kind === "string" ? issue.kind : "unknown",
          ...(typeof issue.socket === "string" && { socket: issue.socket }),
        }))
    : [];

  return {
    schema: SESSION_AUDIT_SCHEMA,
    action: "sessions",
    readOnly: true,
    generatedAt: new Date(plannedAtMs).toISOString(),
    exitCode: 0,
    thresholds: {
      dormantAfterMs: DORMANT_AFTER_MS,
      reviewAfterMs: REVIEW_AFTER_MS,
    },
    sockets: sockets
      .map((socket) => (typeof socket?.name === "string" ? socket.name : ""))
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b)),
    socketCount: sockets.length,
    staleSocketCount: Array.isArray(source.staleSockets) ? source.staleSockets.length : 0,
    sessionCount: sessions.length,
    processSnapshotAvailable: isProcessSnapshotAvailable,
    sessions,
    issues,
    summary: {
      totalSessions: sessions.length,
      byClassification,
      agentRootCount: agentPids.size,
      treeRssBytes: rssBytesForPids(allPids, processesByPid),
    },
    notes: [
      "Read-only report; nothing was signalled or changed.",
      "RSS is approximate summed process-tree memory, not an estimate of memory that would be freed.",
      "Activity uses the later of session and window activity; missing activity stays unknown.",
    ],
  };
}

export function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatApproxBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatSessionAuditReport(report) {
  const summary = report.summary;
  const lines = [
    "Orkest Session Cleanup Review (read-only)",
    `  Sockets scanned: ${report.socketCount} · Sessions: ${report.sessionCount}${report.staleSocketCount > 0 ? ` · Socket files left by exited servers: ${report.staleSocketCount}` : ""}`,
    `  Attached: ${summary.byClassification.attached} · Detached <1h: ${summary.byClassification.detached} · Quiet 1–24h: ${summary.byClassification.dormant_1h} · Review ≥24h: ${summary.byClassification.review_24h} · Unknown: ${summary.byClassification.unknown}`,
    report.processSnapshotAvailable
      ? `  Agent roots: ${summary.agentRootCount} · Process tree RSS: ≈ ${formatApproxBytes(summary.treeRssBytes)}`
      : "  Agent processes and memory unavailable",
  ];
  for (const session of report.sessions) {
    const agents = [...new Set(session.agentRoots.map((root) => root.agent).filter(Boolean))];
    const age =
      session.activityAgeMs === null
        ? "activity unknown"
        : `activity ${formatDurationMs(session.activityAgeMs)} ago`;
    const lifetime =
      session.lifetimeMs === null
        ? "lifetime unknown"
        : `lifetime ${formatDurationMs(session.lifetimeMs)}`;
    lines.push(
      `  ${session.socket} / ${session.sessionName} [${session.classificationLabel}] — ${age} · ${lifetime}${session.processCount ? ` · agents: ${agents.length > 0 ? agents.join(", ") : "none identified"} · RSS ≈ ${formatApproxBytes(session.treeRssBytes)}` : " · processes unavailable"}`,
    );
  }
  if (report.issues.length > 0) {
    const sockets = report.issues
      .filter((issue) => issue.kind === "tmux_unavailable" && issue.socket)
      .map((issue) => issue.socket);
    if (sockets.length > 0) lines.push(`  Unavailable sockets: ${sockets.join(", ")}`);
    if (report.issues.some((issue) => issue.kind === "ps_unavailable")) {
      lines.push("  Process snapshot unavailable");
    }
  }
  lines.push(...report.notes.map((note) => `  ${note}`));
  return lines.join("\n") + "\n";
}

export function sessionAuditCommand(argv = [], context = {}) {
  const parsed = parseSessionAuditArgs(argv);
  const stdout = context.stdout || process.stdout;
  if (parsed.help) {
    if (!context.silent && stdout?.write) stdout.write(`${sessionAuditHelpText()}\n`);
    return {
      schema: SESSION_AUDIT_SCHEMA,
      action: "sessions",
      help: true,
      exitCode: 0,
    };
  }
  const collect =
    typeof context.collectInventory === "function"
      ? context.collectInventory
      : collectSessionInventory;
  const inventory = collect(context);
  const report = planSessionReview(inventory, { nowMs: context.nowMs });
  if (!context.silent && stdout?.write) {
    stdout.write(
      parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatSessionAuditReport(report),
    );
  }
  return report;
}

export default sessionAuditCommand;

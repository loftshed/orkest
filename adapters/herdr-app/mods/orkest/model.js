// Pure view-model helpers for the Orkest Herdr Desktop GPUI mod.
// No `gpui-kit` or `herdr` runtime imports so this module is directly unit-testable in Node.

export const MODES = Object.freeze([
  { id: "swarm", label: "Swarm", shortcut: "1" },
  { id: "chief", label: "Chief", shortcut: "2" },
  { id: "peers", label: "Peers", shortcut: "3" },
  { id: "quota", label: "Quota", shortcut: "4" },
]);

const HARNESS_LABELS = Object.freeze({
  agy: "Agy",
  antigravity: "Agy",
  claude: "Claude",
  codex: "Codex",
  gemini: "Agy",
  kiro: "Kiro",
  opencode: "OpenCode",
});

const HARNESS_ICONS = Object.freeze({
  agy: { icon: "icons/antigravity.svg", tint: false },
  antigravity: { icon: "icons/antigravity.svg", tint: false },
  claude: { icon: "icons/claude.svg", tint: true },
  codex: { icon: "icons/codex.svg", tint: true },
  gemini: { icon: "icons/antigravity.svg", tint: false },
  kiro: { icon: "icons/kiro.svg", tint: false },
  opencode: { icon: "icons/opencode.svg", tint: true },
});

export function harnessIconSpec(harness, liveProgram = null) {
  if (liveProgram?.icon) {
    return { icon: String(liveProgram.icon), tint: Boolean(liveProgram.tint) };
  }
  const key = cleanText(String(harness || ""), 32).toLowerCase();
  return HARNESS_ICONS[key] || { icon: "icons/agent.svg", tint: true };
}

export function cleanText(value, limit = 140) {
  if (typeof value !== "string") return "";
  const compact = value.replaceAll(/\s+/gu, " ").trim();
  if (compact.length <= limit) return compact;
  return `${compact.slice(0, Math.max(1, limit - 1))}…`;
}

export function shortMartianName(fullName, fallback = "agent") {
  const clean = cleanText(fullName, 120);
  if (!clean) return fallback;
  const first = clean.split("-", 1)[0];
  return first || clean;
}

export function harnessLabel(harness) {
  const key = cleanText(String(harness || ""), 32).toLowerCase();
  return HARNESS_LABELS[key] || (key ? key[0].toUpperCase() + key.slice(1) : "Agent");
}

export function normalizeStatus(rawStatus, runtimeState) {
  const statusWord = rawStatus && typeof rawStatus === "object" ? rawStatus.state : rawStatus;
  const lower = cleanText(String(statusWord || ""), 32).toLowerCase();
  if (["blocked", "error", "failed", "waiting", "needs_input"].includes(lower)) return "blocked";
  if (
    ["working", "running", "busy", "active", "planning", "testing", "review", "starting"].includes(
      lower,
    )
  ) {
    return "working";
  }
  if (["done", "complete", "completed", "accepted", "supported", "finished"].includes(lower)) {
    return "done";
  }
  if (cleanText(String(runtimeState || ""), 32).toLowerCase() === "running") return "working";
  return "idle";
}

export function statusColorKey(status) {
  switch (status) {
    case "blocked": {
      return "blocked";
    }
    case "working": {
      return "working";
    }
    case "done": {
      return "done";
    }
    default: {
      return "idle";
    }
  }
}

export function statusLabel(status) {
  switch (status) {
    case "blocked": {
      return "Needs attention";
    }
    case "working": {
      return "Working";
    }
    case "done": {
      return "Done";
    }
    default: {
      return "Idle";
    }
  }
}

export function formatRelativeAge(timestampMs, nowMs = Date.now()) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const seconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (seconds < 45) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export function formatResetCountdown(isoOrMs, nowMs = Date.now()) {
  let target = NaN;
  if (typeof isoOrMs === "number") target = isoOrMs;
  else if (typeof isoOrMs === "string") target = Date.parse(isoOrMs);
  if (!Number.isFinite(target)) return "";
  const remainingSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (remainingSec < 60) return "<1m";
  const hours = Math.floor(remainingSec / 3600);
  const minutes = Math.floor((remainingSec % 3600) / 60);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
  }
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function cleanTerminalTaskTitle(rawTitle, cwd = "", branch = "") {
  let text = typeof rawTitle === "string" ? rawTitle.replaceAll(/\s+/gu, " ").trim() : "";
  // Strip trailing ` | <uuid>` suffixes (even if truncated with `...` or `…`) and leading status glyphs.
  text = text
    .replace(/\s*\|\s*[0-9a-f]{6,}[0-9a-f-….]*$/iu, "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}~/]+/u, "")
    .trim();
  const isShellPromptTitle = /^[^/\s]+@[^:\s]+:/u.test(text) || /^t\d+$/u.test(text);
  if (!text || isShellPromptTitle) {
    const repo = cwd ? cwd.replace(/\/+$/u, "").split("/").at(-1) || "" : "";
    return [repo, branch].filter(Boolean).join(" · ");
  }
  return cleanText(text, 120);
}

export function isRedundantHarnessBadge(shortName, harness) {
  const left = cleanText(shortName, 60).toLowerCase();
  const right = cleanText(harness, 32).toLowerCase();
  if (!left || !right || left === right || left.startsWith(right) || right.startsWith(left)) {
    return true;
  }
  return right === "agy" && left.startsWith("antigravity");
}

function isWithinFolder(candidateCwd, folder) {
  const child = cleanText(candidateCwd, 300).replace(/\/+$/u, "");
  const root = cleanText(folder, 300).replace(/\/+$/u, "");
  if (!child || !root) return false;
  return child === root || child.startsWith(`${root}/`);
}

/**
 * Merge live Herdr Core `terminals()` / `panes()` with Orkest room/peer snapshots into a unified
 * list of agent rows for the Swarm view.
 */
export function buildSwarmRows({
  room = null,
  spaceId = "",
  spaceFolder = "",
  spaceTabIds = [],
  terminals = [],
  panes = [],
  peers = [],
} = {}) {
  const terminalList = Array.isArray(terminals) ? terminals : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const peerList = Array.isArray(peers) ? peers : [];
  const tabIdSet = new Set(Array.isArray(spaceTabIds) ? spaceTabIds.filter(Boolean) : []);
  const terminalByAddress = new Map();
  for (const term of terminalList) {
    const addr = cleanText(term?.address || term?.id || "", 128);
    if (addr) terminalByAddress.set(addr, term);
  }
  const paneByTerminal = new Map();
  for (const pane of paneList) {
    if (pane?.terminal) paneByTerminal.set(pane.terminal, pane);
  }
  const peerBySession = new Map();
  for (const peer of peerList) {
    if (peer?.session) peerBySession.set(peer.session, peer);
  }

  const rows = [];
  const seenTerminals = new Set();
  const seenSessions = new Set();

  const pushRow = (row) => {
    if (row.terminal) seenTerminals.add(row.terminal);
    if (row.session) seenSessions.add(row.session);
    rows.push(row);
  };

  if (room && typeof room === "object") {
    const rawCoord = room.coordinator || room.conductor;
    const conductor = rawCoord && typeof rawCoord === "object" ? rawCoord : null;
    if (conductor) {
      const session = cleanText(conductor.session?.id || conductor.session || "", 128);
      const peer = peerBySession.get(session) || null;
      const terminal = cleanText(
        room.hcCoordinatorTerminalId || conductor.hcTerminalId || peer?.hcTerminalId || "",
        128,
      );
      const liveTerm = terminal ? terminalByAddress.get(terminal) : null;
      const labels = liveTerm?.labels || {};
      const fullName = cleanText(
        conductor.name || peer?.name || labels["orkest.agent"] || "Coordinator",
        120,
      );
      const status = normalizeStatus(
        liveTerm?.status || conductor.status || room.stage || peer?.state,
        conductor.runtimeState,
      );
      const rawHarness = conductor.engine || peer?.harness || labels["orkest.harness"];
      const iconSpec = harnessIconSpec(rawHarness, liveTerm?.program);
      pushRow({
        id: "conductor",
        depth: 0,
        role: "Coordinator",
        shortName: shortMartianName(fullName, "Coordinator"),
        fullName,
        harness: harnessLabel(rawHarness),
        icon: iconSpec.icon,
        iconTint: iconSpec.tint,
        model: cleanText(conductor.model || peer?.model || labels["orkest.model"] || "", 60),
        stage: cleanText(
          conductor.progress?.stage ||
            conductor.stage ||
            room.stage ||
            labels["orkest.stage"] ||
            "",
          40,
        ),
        task: cleanText(
          conductor.progress?.task ||
            conductor.task ||
            room.task ||
            labels["orkest.task"] ||
            room.objective ||
            "",
          120,
        ),
        status,
        terminal,
        pane: terminal ? paneByTerminal.get(terminal)?.pane || "" : "",
        hasPane: Boolean(terminal && paneByTerminal.has(terminal)),
        pinned: Boolean(liveTerm?.pinned),
        session,
        roomId: room.id || "",
        cwd: cleanText(liveTerm?.cwd || conductor.cwd || room.cwd || "", 200),
        branch: cleanText(liveTerm?.branch || conductor.branch || room.branch || "", 80),
      });
    }

    const roomAgents = Array.isArray(room.agents) ? room.agents : [];
    for (const agent of roomAgents) {
      if (!agent || typeof agent !== "object") continue;
      const session = cleanText(agent.session?.id || agent.nativeSession || "", 128);
      const peer = peerBySession.get(session) || null;
      const terminal = cleanText(
        agent.hcTerminalId || agent.progress?.hcTerminalId || peer?.hcTerminalId || "",
        128,
      );
      const liveTerm = terminal ? terminalByAddress.get(terminal) : null;
      const labels = liveTerm?.labels || {};
      const fullName = cleanText(
        agent.name ||
          agent.progress?.name ||
          peer?.name ||
          labels["orkest.agent"] ||
          agent.id ||
          "worker",
        120,
      );
      const status = normalizeStatus(
        liveTerm?.status || agent.progress?.stage || agent.status,
        agent.runtimeState,
      );
      const rawHarness = agent.engine || peer?.harness || labels["orkest.harness"];
      const iconSpec = harnessIconSpec(rawHarness, liveTerm?.program);
      pushRow({
        id: cleanText(agent.id || session || terminal || fullName, 128),
        depth: agent.parent && agent.parent !== "conductor" ? 2 : 1,
        role: agent.role === "lead" ? "Lead" : cleanText(agent.workforceRole || "", 32),
        shortName: shortMartianName(fullName, agent.id || "worker"),
        fullName,
        harness: harnessLabel(rawHarness),
        icon: iconSpec.icon,
        iconTint: iconSpec.tint,
        model: cleanText(agent.model || peer?.model || labels["orkest.model"] || "", 60),
        stage: cleanText(agent.progress?.stage || labels["orkest.stage"] || "", 40),
        task: cleanText(
          agent.progress?.task || agent.objective || labels["orkest.task"] || "",
          120,
        ),
        status,
        terminal,
        pane: terminal ? paneByTerminal.get(terminal)?.pane || "" : "",
        hasPane: Boolean(terminal && paneByTerminal.has(terminal)),
        pinned: Boolean(liveTerm?.pinned),
        session,
        roomId: room.id || "",
        cwd: cleanText(liveTerm?.cwd || agent.cwd || "", 200),
        branch: cleanText(liveTerm?.branch || agent.branch || "", 80),
      });
    }
  }

  // Also include live Herdr Core terminals carrying Orkest labels or agent status that aren't already in the room.
  const scopeFolder = cleanText(room?.cwd || spaceFolder || "", 300);
  const inScopeTerminals = new Set(seenTerminals);
  for (const pane of paneList) {
    if (pane?.terminal && tabIdSet.has(pane.tab)) {
      inScopeTerminals.add(pane.terminal);
    }
  }

  const candidateExtras = [];
  for (const term of terminalList) {
    const addr = cleanText(term?.address || term?.id || "", 128);
    if (!addr || seenTerminals.has(addr)) continue;
    const labels = term?.labels && typeof term.labels === "object" ? term.labels : {};
    const hasOrkestLabel = Boolean(labels["orkest.agent"] || labels["orkest.session"]);
    const isAgentProgram = Boolean(term?.program?.agent || term?.status);
    if (!hasOrkestLabel && !isAgentProgram) continue;
    const session = cleanText(labels["orkest.session"] || "", 128);
    if (session && seenSessions.has(session)) continue;
    const roomLabel = cleanText(labels["orkest.room"] || "", 128);
    if (room?.id && roomLabel && roomLabel !== room.id) continue;
    const pane = paneByTerminal.get(addr) || null;
    const effectiveCwd = cleanText(pane?.cwd || term?.cwd || "", 200);
    const effectiveBranch = cleanText(pane?.branch || term?.branch || "", 80);
    const isMatchingSpaceOrRoom = Boolean(
      (room?.id && roomLabel === room.id) ||
      inScopeTerminals.has(addr) ||
      (term?.parent && inScopeTerminals.has(term.parent)) ||
      (spaceId && labels["herdr.space"] === spaceId) ||
      (scopeFolder && isWithinFolder(effectiveCwd, scopeFolder)),
    );
    if (isMatchingSpaceOrRoom) inScopeTerminals.add(addr);
    candidateExtras.push({
      term,
      addr,
      labels,
      session,
      roomLabel,
      effectiveCwd,
      effectiveBranch,
      isMatchingSpaceOrRoom,
    });
  }

  const hasScopeFilter = Boolean(scopeFolder || spaceId || tabIdSet.size > 0);
  const scopedExtras = hasScopeFilter
    ? candidateExtras.filter(
        (item) =>
          item.isMatchingSpaceOrRoom ||
          Boolean(item.term?.parent && inScopeTerminals.has(item.term.parent)),
      )
    : candidateExtras;
  const extrasToRender =
    rows.length > 0 || scopedExtras.length > 0 ? scopedExtras : candidateExtras;

  for (const {
    term,
    addr,
    labels,
    session,
    roomLabel,
    effectiveCwd,
    effectiveBranch,
  } of extrasToRender) {
    const fullName = cleanText(
      labels["orkest.agent"] || term?.name || term?.program?.name || addr,
      120,
    );
    const rawHarness = labels["orkest.harness"] || term?.program?.key || "";
    const iconSpec = harnessIconSpec(rawHarness, term?.program);
    pushRow({
      id: `hc:${addr}`,
      depth:
        term?.parent && (seenTerminals.has(term.parent) || inScopeTerminals.has(term.parent))
          ? 1
          : 0,
      role: cleanText(labels["orkest.role"] || "", 32),
      shortName: shortMartianName(fullName, addr),
      fullName,
      harness: harnessLabel(rawHarness),
      icon: iconSpec.icon,
      iconTint: iconSpec.tint,
      model: cleanText(labels["orkest.model"] || "", 60),
      stage: cleanText(labels["orkest.stage"] || "", 40),
      task: cleanText(
        labels["orkest.task"] ||
          cleanTerminalTaskTitle(term?.title || "", effectiveCwd, effectiveBranch),
        120,
      ),
      status: normalizeStatus(term?.status, ""),
      terminal: addr,
      pane: paneByTerminal.get(addr)?.pane || "",
      hasPane: paneByTerminal.has(addr),
      pinned: Boolean(term?.pinned),
      session,
      roomId: roomLabel,
      cwd: effectiveCwd,
      branch: effectiveBranch,
    });
  }

  return rows;
}

export function summarizeCounts(rows) {
  const counts = { total: 0, working: 0, blocked: 0, done: 0, idle: 0 };
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    counts.total += 1;
    const key = ["blocked", "working", "done"].includes(row.status) ? row.status : "idle";
    counts[key] += 1;
  }
  return counts;
}

/**
 * Compute new `blocked` or `done` transitions that should fire a clickable desktop toast.
 */
export function detectNotificationTransitions(previousMap, rows) {
  const notifications = [];
  const nextMap = new Map();
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    const key = row.terminal || row.session || row.id;
    if (!key) continue;
    nextMap.set(key, row.status);
    if (!(previousMap instanceof Map) || previousMap.size === 0) continue;
    const prev = previousMap.get(key);
    if (prev === row.status) continue;
    if (row.status === "blocked") {
      notifications.push({
        key,
        title: `${row.shortName} needs attention`,
        body: row.task || `${row.harness} is waiting for input`,
        level: "warning",
        terminal: row.terminal,
      });
    } else if (row.status === "done" && prev === "working") {
      notifications.push({
        key,
        title: `${row.shortName} finished`,
        body: row.task || `${row.harness} completed its turn`,
        level: "success",
        terminal: row.terminal,
      });
    }
  }
  return { nextMap, notifications };
}

/**
 * Extract unified live peer list from `ork chief status --json` (`rooms` + `standalone`).
 */
export function extractPeersFromChiefStatus(chiefData) {
  if (!chiefData || typeof chiefData !== "object") return [];
  const seen = new Set();
  const peers = [];
  const pushPeer = (entry, fallbackRole = "") => {
    if (!entry || typeof entry !== "object") return;
    const session = cleanText(entry.session?.id || entry.session || "", 128);
    const name = cleanText(entry.name || session, 120);
    const key = session || name;
    if (!key || seen.has(key)) return;
    seen.add(key);
    const rawStatus = cleanText(entry.status || entry.stage || "", 32).toLowerCase();
    const isBusy = [
      "working",
      "running",
      "busy",
      "active",
      "testing",
      "planning",
      "review",
    ].includes(rawStatus);
    const repoName = cleanText(entry.repo?.name || "", 48);
    const taskText = cleanText(entry.task || entry.focus || "", 100);
    peers.push({
      session: key,
      name,
      harness: cleanText(entry.engine || entry.harness || "", 32),
      model: cleanText(entry.model || "", 60),
      role: fallbackRole,
      state: isBusy ? "busy" : "idle",
      focus: [repoName, entry.stage, taskText].filter(Boolean).join(" · ") || name,
      hcTerminalId: cleanText(entry.hcTerminalId || "", 128),
      cwd: cleanText(entry.cwd || entry.repo?.path || "", 200),
    });
  };

  const roomList = Array.isArray(chiefData.rooms) ? chiefData.rooms : [];
  for (const room of roomList) {
    const coord = room?.coordinator || room?.conductor;
    if (coord) {
      pushPeer(
        {
          ...coord,
          repo: room.repo,
          cwd: coord.cwd || room.cwd,
          stage: coord.stage || room.stage,
          task: coord.task || room.task || room.title,
        },
        "Coordinator",
      );
    }
  }
  const standaloneList = Array.isArray(chiefData.standalone) ? chiefData.standalone : [];
  for (const peer of standaloneList) {
    pushPeer(peer, "");
  }
  return peers;
}

/**
 * Normalize `ork quota --json` (`monitor.snapshot.v1`) or account snapshots into rows for the Quota tab.
 * `fiveHour` / `weekly` represent remaining quota percentage (0..100) when `isRemaining` is true.
 */
export function normalizeQuotaAccounts(payload, nowMs = Date.now()) {
  if (Array.isArray(payload?.sections)) {
    const accountMeta = new Map();
    const accountsList = Array.isArray(payload.accounts) ? payload.accounts : [];
    for (const acc of accountsList) {
      if (acc?.id) accountMeta.set(acc.id, acc);
    }
    const byPoolKey = new Map();
    const orderedRows = [];
    for (const section of payload.sections) {
      const windowMins = Number(section?.windowMins || 0);
      const isFiveHour = windowMins === 300 || section?.label === "5h";
      const isWeekly = windowMins === 10_080 || section?.label === "wk";
      if (!isFiveHour && !isWeekly) continue;
      const entries = Array.isArray(section?.entries) ? section.entries : [];
      for (const entry of entries) {
        if (!entry?.accountId) continue;
        const pool = cleanText(entry.pool || "all", 40);
        const key = `${entry.accountId}:${pool}`;
        if (!byPoolKey.has(key)) {
          const meta = accountMeta.get(entry.accountId) || {};
          const baseLabel = cleanText(meta.label || entry.label || entry.accountId, 40);
          const showPool =
            pool && pool !== "all" && !baseLabel.toLowerCase().includes(pool.toLowerCase());
          const newRow = {
            id: key,
            label: showPool ? `${baseLabel} · ${pool}` : baseLabel,
            provider: harnessLabel(meta.provider || entry.accountId),
            fiveHour: null,
            weekly: null,
            fiveReset: "",
            weekReset: "",
            expiringSoon: false,
            active: false,
            isRemaining: true,
          };
          byPoolKey.set(key, newRow);
          orderedRows.push(newRow);
        }
        const row = byPoolKey.get(key);
        const pct = clampPercent(entry.pct);
        const reset = formatResetCountdown(entry.resetsAt, nowMs);
        if (isFiveHour) {
          row.fiveHour = pct;
          row.fiveReset = reset;
        } else if (isWeekly) {
          row.weekly = pct;
          row.weekReset = reset;
        }
        if (entry.expiring) row.expiringSoon = true;
      }
    }
    return orderedRows;
  }

  let rawList = [];
  if (Array.isArray(payload?.accounts)) rawList = payload.accounts;
  else if (Array.isArray(payload)) rawList = payload;
  const items = [];
  for (const account of rawList) {
    if (!account || typeof account !== "object") continue;
    const label = cleanText(account.label || account.name || account.id || "Account", 48);
    const provider = cleanText(account.provider || account.harness || "", 24);
    const fiveHour = clampPercent(
      account.fiveHourPercent ??
        account.five_hour?.utilization ??
        account.sessionPercent ??
        account.pct5h,
    );
    const weekly = clampPercent(
      account.weeklyPercent ??
        account.seven_day?.utilization ??
        account.weekPercent ??
        account.pct7d,
    );
    const fiveReset = formatResetCountdown(
      account.fiveHourResetsAt ?? account.five_hour?.resets_at ?? account.resetsAt5h,
      nowMs,
    );
    const weekReset = formatResetCountdown(
      account.weeklyResetsAt ?? account.seven_day?.resets_at ?? account.resetsAt7d,
      nowMs,
    );
    if (fiveHour === null && weekly === null && Array.isArray(account.headline?.values)) {
      const headlineRem = clampPercent(account.headline.values[0]);
      items.push({
        id: cleanText(account.id || `${provider}:${label}`, 80),
        label,
        provider: harnessLabel(provider),
        fiveHour: null,
        weekly: headlineRem,
        fiveReset: "",
        weekReset: "",
        expiringSoon: false,
        active: false,
        isRemaining: true,
      });
      continue;
    }
    items.push({
      id: cleanText(account.id || `${provider}:${label}`, 80),
      label,
      provider: harnessLabel(provider),
      fiveHour,
      weekly,
      fiveReset,
      weekReset,
      expiringSoon: Boolean(
        account.expiringSoon || (weekly !== null && weekly < 65 && weekReset.endsWith("h")),
      ),
      active: Boolean(account.active || account.isCurrent),
      isRemaining: false,
    });
  }
  return items;
}

export function clampPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** Format `terminalRows()` output into plain readable lines for the live screen drawer. */
export function formatTerminalRows(snapshot, maxLines = 28) {
  if (!snapshot || !Array.isArray(snapshot.rows)) return [];
  const lines = snapshot.rows.map((row) =>
    Array.isArray(row?.cells)
      ? row.cells
          .map((cell) => cell?.text || " ")
          .join("")
          .trimEnd()
      : "",
  );
  while (lines.length > 0 && !lines.at(-1)) lines.pop();
  return lines.slice(-maxLines);
}

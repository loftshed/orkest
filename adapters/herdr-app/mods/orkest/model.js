// Pure view-model helpers for the Orkest Herdr Desktop GPUI mod.
// No `gpui-kit` or `herdr` runtime imports so this module is directly unit-testable in Node.

// An agent block can retain an agent while the user works in another pane.
export function activeTerminal(focus) {
  return focus?.shown || focus?.terminal || (!focus?.pane && focus?.agent) || "";
}

export function destination(command) {
  return ["quota", "usage"].includes(command) ? "usage" : "agents";
}

// Only the current OSC 7501 record can explain a live state. Exit reasons,
// task labels and room messages can survive a change of turn.
export function agentReport(term, status, since) {
  const report = term?.report;
  if (!report?.state || normalizeStatus(report.state) !== status) return {};
  if (term.status && normalizeStatus(term.status) !== status) return {};
  if (Number.isFinite(since) && Number.isFinite(term.status_ms) && term.status_ms < since)
    return {};
  const message = cleanText(report.msg, 320);
  if (status === "blocked") {
    const kind = {
      permission: "Permission needed",
      question: "Question",
      auth: "Sign-in required",
    }[report.kind];
    const reason = report.state === "error" ? "Error" : kind;
    return { attention: [reason, message].filter(Boolean).join(" · ") };
  }
  if (status === "working" || status === "done") return { activity: message };
  return {};
}

// Supplement the live status in expanded cards. A stage is a progress
// label, never the reason an agent is waiting.
export function agentDetails(row, hasChiefFailure = false) {
  const stage =
    !hasChiefFailure &&
    row.status === "working" &&
    ["planning", "testing", "review", "starting"].includes(row.stage)
      ? row.stage
      : "";
  const effort =
    row.effortLabel === "none" ? "No effort" : row.effortLabel && row.effortLabel + " effort";
  return [row.role, stage, effort].filter(Boolean);
}

export function filterIdle(rows, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter((row) =>
    [
      row.fullName,
      row.shortName,
      row.harness,
      row.model,
      row.cwd,
      row.space,
      row.branch,
      row.task,
      row.terminal,
    ].some((value) => value?.toLowerCase().includes(needle)),
  );
}

// Live space and pane membership outrank a shared working directory.
export function agentDirectory({
  space,
  allSpaces,
  terminals,
  panes,
  agents,
  rooms,
  peers,
  roomId,
}) {
  const live = new Map(agents.map((a) => [a.address, a]));
  const tabs = new Set((space?.tabs || []).map((tab) => tab.id));
  const byTerminal = new Map(terminals.map((term) => [term.address, term]));
  const paneTabs = new Map(panes.map((pane) => [pane.terminal, pane.tab]));
  const folder = space?.folder?.replace(/\/+$/u, "");
  function inSpace(terminal, cwd) {
    if (allSpaces || !space) return true;
    const seen = new Set();
    while (terminal && !seen.has(terminal)) {
      seen.add(terminal);
      const owner = live.get(terminal)?.space;
      if (owner) return owner === space.id;
      const tab = paneTabs.get(terminal);
      if (tab) return tabs.has(tab);
      const term = byTerminal.get(terminal);
      const label = term?.labels?.["herdr.space"];
      if (label) return label === space.id;
      terminal = term?.parent;
    }
    return Boolean(folder && (cwd === folder || cwd?.startsWith(folder + "/")));
  }
  const peerByTerminal = new Map(
    peers.filter((p) => p.hcTerminalId).map((p) => [p.hcTerminalId, p]),
  );
  const peerBySession = new Map(peers.map((p) => [p.session, p]));
  const rows = [];
  const addressBySession = new Map();
  for (const term of terminals) {
    const session = term.labels?.["orkest.session"];
    if (session) addressBySession.set(session, addressBySession.has(session) ? null : term.address);
  }
  const linked = new Set();
  const sessions = new Set();
  function add(row) {
    const peer = row.session ? peerBySession.get(row.session) : peerByTerminal.get(row.terminal);
    const session = row.session || peer?.session || "";
    const direct = row.terminal || peer?.hcTerminalId || "";
    const bound = byTerminal.get(direct)?.labels?.["orkest.session"];
    // Only rebind by session when there is exactly one match. A reused terminal
    // must never receive an action addressed to the previous session.
    const match = addressBySession.get(session);
    const terminal =
      bound === session && direct ? direct : match || (bound && session ? "" : direct);
    if (linked.has(terminal) || (!terminal && sessions.has(session))) return;
    if (terminal) linked.add(terminal);
    if (session) sessions.add(session);
    const agent = live.get(terminal);
    const paneName = cleanText(agent?.pane_name, 120);
    const cwd = row.cwd || peer?.cwd || byTerminal.get(terminal)?.cwd;
    if (!inSpace(terminal, cwd)) return;
    const id = JSON.stringify([terminal, session || row.fullName]);
    const term = byTerminal.get(terminal);
    const status = normalizeStatus(agent?.status || term?.status || row.status);
    const since = agent?.since ?? term?.status_ms;
    const startedAt =
      agentLifetimeSince(row) ?? agentLifetimeSince(peer) ?? agentLifetimeSince(term);
    rows.push({
      ...row,
      shortName: paneName || row.shortName,
      terminal,
      session,
      hasPane: paneTabs.has(terminal),
      cwd,
      id,
      key: id,
      space: agent?.space_name || "",
      status,
      since,
      startedAt,
      ...agentReport(term, status, since),
      branch: row.branch || peer?.branch || "",
      role: row.role || peer?.role || "",
      task: row.task || peer?.focus,
      model: row.model || peer?.model,
    });
  }
  const activeRooms = rooms.filter(
    (room) =>
      !["closed", "done", "complete", "completed", "cancelled", "failed"].includes(
        room.status || room.stage,
      ),
  );
  for (const room of activeRooms) {
    const roomRows = buildSwarmRows({ room, peers, panes, terminals, roomOnly: true });
    for (const row of roomRows) {
      add({ ...row, cwd: row.cwd || room.cwd });
    }
  }
  const extras = buildSwarmRows({ terminals, panes });
  for (const row of extras) add(row);
  for (const peer of peers) {
    const icon = harnessIconSpec(peer.harness);
    add({
      session: peer.session,
      terminal: peer.hcTerminalId,
      hasPane: paneTabs.has(peer.hcTerminalId),
      shortName: shortMartianName(peer.name),
      fullName: peer.name,
      icon: icon.icon,
      iconTint: icon.tint,
      harness: harnessLabel(peer.harness),
      status: peer.status || peer.state,
      cwd: peer.cwd,
      startedAt: peer.startedAt ?? null,
    });
  }
  const visibleRooms = activeRooms.filter(
    (room) =>
      rows.some((r) => r.roomId === room.id) || inSpace(room.hcCoordinatorTerminalId, room.cwd),
  );
  return {
    rooms: visibleRooms,
    rows:
      roomId && visibleRooms.some((r) => r.id === roomId)
        ? rows.filter((r) => r.roomId === roomId)
        : rows,
  };
}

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
  claude: { icon: "icons/claude.svg", tint: false },
  codex: { icon: "icons/codex.svg", tint: false },
  gemini: { icon: "icons/antigravity.svg", tint: false },
  kiro: { icon: "icons/kiro.svg", tint: false },
  openrouter: { icon: "icons/opencode.svg", tint: true },
  opencode: { icon: "icons/opencode.svg", tint: true },
});

const MARTIAN_COLOR_KEYS = Object.freeze(["ansi6", "ansi2", "ansi3", "ansi4", "ansi5", "ansi1"]);

const EFFORT_LEVELS = Object.freeze({
  high: { label: "high", level: 3 },
  low: { label: "low", level: 1 },
  max: { label: "max", level: 4 },
  med: { label: "med", level: 2 },
  medium: { label: "med", level: 2 },
  minimal: { label: "min", level: 1 },
  none: { label: "none", level: 0 },
  persistent: { label: "persist", level: 4 },
  ultra: { label: "max", level: 4 },
  xhigh: { label: "xhigh", level: 4 },
});

export function martianColorKey(name) {
  const short = shortMartianName(name, "agent").toLowerCase();
  let hash = 2_166_136_261;
  for (const ch of short) {
    hash ^= ch.codePointAt(0) || 0;
    hash = Math.imul(hash, 16_777_619);
  }
  return MARTIAN_COLOR_KEYS[(hash >>> 0) % MARTIAN_COLOR_KEYS.length];
}

export function botIconForStatus(status) {
  if (status === "blocked") return "mods/orkest/bot-alert.svg";
  if (status === "working") return "mods/orkest/bot-working.svg";
  return "mods/orkest/bot-idle.svg";
}

export function effectiveStage(rawStage, liveStatus) {
  const clean = cleanText(rawStage, 32).toLowerCase();
  if (
    liveStatus === "working" &&
    (!clean || ["complete", "completed", "done", "idle", "finished"].includes(clean))
  ) {
    return "working";
  }
  if (liveStatus === "blocked" && (!clean || clean === "idle")) {
    return "blocked";
  }
  return clean;
}

export function compactModelLabel(rawModel) {
  const text = cleanText(rawModel, 60).split("/").at(-1) || "";
  if (!text) return "";
  return text
    .replace(/^claude-/iu, "")
    .replace(/-\d{8}$/u, "")
    .replace(/\s*[\s([](none|low|medium|high|xhigh|max|minimal|ultra|persistent)[)\]]?\s*$/iu, "")
    .replace(/-(none|low|medium|high|xhigh|max|minimal|ultra|persistent)$/iu, "");
}

export function parseAgentIdentity(fullName, rawModel = "", rawEffort = "") {
  const cleanFull = cleanText(fullName, 120);
  let model = cleanText(rawModel, 80);
  const shortName = shortMartianName(cleanFull, "agent", model);
  let effortKey = cleanText(rawEffort, 20).toLowerCase();

  if (!effortKey && model) {
    const suffixMatch =
      /(?:[\s([](none|minimal|low|medium|high|xhigh|max|ultra|persistent)[)\]]?|-(none|minimal|low|medium|high|xhigh|max|ultra|persistent))\s*$/iu.exec(
        model,
      );
    if (suffixMatch) {
      effortKey = (suffixMatch[1] || suffixMatch[2] || "").toLowerCase();
      model = model.slice(0, suffixMatch.index).trim();
    }
  }

  // Martian routing names follow `<martian>-<model...>-<effort>-<repo>-<2hex>`.
  const parts = cleanFull.split("-");
  const tailHex = parts.at(-1) || "";
  if (parts.length >= 4 && /^[0-9a-f]{2}$/iu.test(tailHex)) {
    const effortIdx = parts.findLastIndex(
      (part, idx) =>
        idx > 0 && idx < parts.length - 1 && Object.hasOwn(EFFORT_LEVELS, part.toLowerCase()),
    );
    if (effortIdx > 0) {
      if (!effortKey) effortKey = parts[effortIdx].toLowerCase();
      if (!model && effortIdx > 1) {
        model = parts.slice(1, effortIdx).join("-");
      }
    }
  }

  const effortInfo = EFFORT_LEVELS[effortKey] || { label: "", level: 0 };
  const isMartian = parts.length >= 3 && /^[0-9a-f]{2}$/iu.test(tailHex);
  return {
    shortName,
    isMartian,
    modelShort: compactModelLabel(model),
    effortLabel: effortInfo.label,
    effortLevel: effortInfo.level,
  };
}

export function harnessIconSpec(harness, liveProgram = null) {
  // The launcher tints Claude on an orange tile. Standalone icons use the SVG's own orange.
  if (liveProgram?.icon === HARNESS_ICONS.claude.icon) return HARNESS_ICONS.claude;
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

export function shortMartianName(fullName, fallback = "agent", modelFallback = "") {
  const clean = cleanText(fullName, 120);
  if (!clean) return fallback;
  if (clean === "run" || clean.startsWith("run-")) {
    const hint = cleanText(modelFallback, 120);
    if (hint) {
      const lastSegment = hint.split("·").at(-1)?.trim() || hint;
      const tail = lastSegment.split("/").at(-1) || "";
      const shortModel = tail.replace(/-\d{4,}$/u, "");
      if (shortModel && shortModel !== "run") return shortModel;
    }
    return fallback !== "agent" && !/^t\d+$/u.test(fallback) ? fallback : "worker";
  }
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
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export function parseAgentTimestamp(value) {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/u.test(text)) {
    const numeric = Number(text);
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function agentLifetimeSince(row) {
  const candidates = [
    row?.startedAt,
    row?.startedAtMs,
    row?.started_ms,
    row?.startedMs,
    row?.started_at,
    row?.createdAt,
    row?.createdAtMs,
    row?.created_ms,
    row?.createdMs,
    row?.created_at,
    row?.created,
    row?.start_ms,
  ];
  for (const candidate of candidates) {
    const parsed = parseAgentTimestamp(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
}

// Status duration and lifetime are different readings. Keep both explicit.
export function agentAge(row, now = Date.now()) {
  const statusSince = parseAgentTimestamp(row?.since);
  const lifetimeSince = agentLifetimeSince(row);
  const elapsed = formatRelativeAge(statusSince, now);
  const statusAge = elapsed === "now" ? "<1m" : elapsed;
  const lifetimeAge = formatRelativeAge(lifetimeSince, now);
  const stateName = statusLabel(row?.status);
  const statusDetail = statusAge ? `${stateName} for ${statusAge}` : "";
  const lifetimeDetail = lifetimeAge ? `Lifetime ${lifetimeAge}` : "";
  return {
    statusAge,
    lifetimeAge,
    statusDetail,
    lifetimeDetail,
    detail: [statusDetail, lifetimeDetail].filter(Boolean).join(" · "),
    compactIdle: row?.status === "idle" && statusAge ? `idle ${statusAge}` : "",
  };
}

export function nextPollDelayMs({
  mode = "agents",
  hasActive = false,
  hasFailure = false,
  changed = false,
  idleStep = 0,
} = {}) {
  const activeMs = 5000;
  if (mode === "usage" || hasActive || changed) return activeMs;
  if (hasFailure) return 10_000;
  const idleDelays = [10_000, 20_000, 30_000];
  const step = Number.isFinite(idleStep) ? Math.trunc(idleStep) : 0;
  const index = Math.min(Math.max(0, step - 1), idleDelays.length - 1);
  return idleDelays[index];
}

export function formatApproxRss(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1;
  return `≈ ${value.toFixed(digits)} ${units[unit]}`;
}

const CLEANUP_REVIEW_LABELS = Object.freeze({
  detached: "Detached <1h",
  dormant_1h: "Detached ≥1h",
  review_24h: "Review ≥24h",
  unknown: "Detached · activity unknown",
});

// Only clearly detached local sessions belong in the compact review list.
export function cleanupReviewRows(report, now = Date.now()) {
  const sessions = Array.isArray(report?.sessions) ? report.sessions : [];
  return sessions
    .filter(
      (session) =>
        session &&
        session.attached === false &&
        session.attachment !== "unknown" &&
        Object.hasOwn(CLEANUP_REVIEW_LABELS, session.classification),
    )
    .sort((a, b) => {
      const aAge = Number.isFinite(a.activityAgeMs) ? a.activityAgeMs : -1;
      const bAge = Number.isFinite(b.activityAgeMs) ? b.activityAgeMs : -1;
      return (
        bAge - aAge || `${a.socket}:${a.sessionId}`.localeCompare(`${b.socket}:${b.sessionId}`)
      );
    })
    .map((session) => {
      const agents = [
        ...new Set(
          (Array.isArray(session.agentRoots) ? session.agentRoots : [])
            .map((root) => root?.agent || root?.comm)
            .filter(Boolean),
        ),
      ];
      const activityAt =
        session.latestActivityAtMs ??
        (Number.isFinite(session.activityAgeMs) ? now - session.activityAgeMs : null);
      const lifetimeAt =
        session.createdAtMs ??
        (Number.isFinite(session.lifetimeMs) ? now - session.lifetimeMs : null);
      return {
        key: `${session.socket}:${session.sessionId}`,
        socket: session.socket || "",
        session: session.sessionName || session.sessionId || "",
        classification: session.classification,
        label: CLEANUP_REVIEW_LABELS[session.classification],
        activityAge: formatRelativeAge(activityAt, now),
        lifetimeAge: formatRelativeAge(lifetimeAt, now),
        agents,
        treeRssBytes:
          Number.isFinite(session.treeRssBytes) && session.treeRssBytes > 0
            ? session.treeRssBytes
            : 0,
      };
    });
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
  return cleanText(text, 240);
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
  roomOnly = false,
  spaceId = "",
  spaceFolder = "",
  spaceTabIds = [],
  terminals = [],
  panes = [],
  peers = [],
  quotaAccounts = [],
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
    const identity = parseAgentIdentity(row.fullName, row.model || "", row.effort || "");
    const stage = effectiveStage(row.stage, row.status);
    const quota = quotaForHarness(row.rawHarness || row.harness, quotaAccounts);
    rows.push({
      ...row,
      shortName: identity.shortName || row.shortName,
      startedAt: agentLifetimeSince(row),
      stage,
      colorKey: martianColorKey(row.fullName),
      botIcon: botIconForStatus(row.status),
      isMartian: identity.isMartian,
      modelShort: identity.modelShort,
      effortLabel: identity.effortLabel,
      effortLevel: identity.effortLevel,
      quotaPct: quota ? quota.pct : null,
      quotaReset: quota ? quota.reset : "",
    });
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
        liveTerm?.status || conductor.status || peer?.state || room.stage,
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
        rawHarness: cleanText(rawHarness, 32),
        harness: harnessLabel(rawHarness),
        icon: iconSpec.icon,
        iconTint: iconSpec.tint,
        model: cleanText(conductor.model || peer?.model || labels["orkest.model"] || "", 60),
        effort: cleanText(conductor.effort || peer?.effort || labels["orkest.effort"] || "", 20),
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
          300,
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
        startedAt:
          agentLifetimeSince(conductor) ?? agentLifetimeSince(peer) ?? agentLifetimeSince(liveTerm),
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
        liveTerm?.status || agent.status || agent.progress?.stage,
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
        rawHarness: cleanText(rawHarness, 32),
        harness: harnessLabel(rawHarness),
        icon: iconSpec.icon,
        iconTint: iconSpec.tint,
        model: cleanText(agent.model || peer?.model || labels["orkest.model"] || "", 60),
        effort: cleanText(agent.effort || peer?.effort || labels["orkest.effort"] || "", 20),
        stage: cleanText(agent.progress?.stage || labels["orkest.stage"] || "", 40),
        task: cleanText(
          agent.progress?.task || agent.objective || labels["orkest.task"] || "",
          300,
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
        startedAt:
          agentLifetimeSince(agent) ??
          agentLifetimeSince(agent.progress) ??
          agentLifetimeSince(agent.session) ??
          agentLifetimeSince(peer) ??
          agentLifetimeSince(liveTerm),
      });
    }
  }

  if (roomOnly) return rows;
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

  for (const {
    term,
    addr,
    labels,
    session,
    roomLabel,
    effectiveCwd,
    effectiveBranch,
  } of scopedExtras) {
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
      rawHarness: cleanText(rawHarness, 32),
      harness: harnessLabel(rawHarness),
      icon: iconSpec.icon,
      iconTint: iconSpec.tint,
      model: cleanText(labels["orkest.model"] || "", 60),
      effort: cleanText(labels["orkest.effort"] || "", 20),
      stage: cleanText(labels["orkest.stage"] || "", 40),
      task: cleanText(
        labels["orkest.task"] ||
          cleanTerminalTaskTitle(term?.title || "", effectiveCwd, effectiveBranch),
        300,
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
      startedAt: agentLifetimeSince(term),
    });
  }

  return rows;
}

// Herdr owns seen state. Never infer a completion just because a terminal is idle.
export function attentionInbox(rows, agents, snoozes, now = Date.now()) {
  const byAddress = new Map(agents.map((agent) => [agent.address, agent]));
  const inbox = { waiting: [], recent: [], snoozed: [] };
  for (const row of rows) {
    const agent = byAddress.get(row.terminal);
    const status = normalizeStatus(agent?.status || row.status);
    const isWaiting = status === "blocked";
    const since = agent?.since ?? row.since;
    const isRecent =
      status === "done" && Number.isFinite(since) && since <= now && now - since < 60 * 60_000;
    if (!isWaiting && !isRecent) continue;
    const key = JSON.stringify([
      row.terminal,
      row.session || row.fullName,
      status,
      since,
      row.task,
    ]);
    const item = {
      ...row,
      status: isWaiting ? "blocked" : status,
      key,
      since,
      space: agent?.space_name || "",
      until: snoozes[key],
    };
    if (item.until > now) inbox.snoozed.push(item);
    else if (isWaiting) inbox.waiting.push(item);
    else inbox.recent.push(item);
  }
  inbox.waiting.sort((a, b) => (a.since || Infinity) - (b.since || Infinity));
  inbox.recent.sort((a, b) => b.since - a.since);
  return inbox;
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
    const taskText = cleanText(entry.task || entry.focus || "", 240);
    peers.push({
      session: key,
      name,
      harness: cleanText(entry.engine || entry.harness || "", 32),
      model: cleanText(entry.model || "", 60),
      role: fallbackRole,
      status: normalizeStatus(rawStatus),
      state: isBusy ? "busy" : "idle",
      focus: taskText || repoName,
      branch: cleanText(entry.branch, 100),
      hcTerminalId: cleanText(entry.hcTerminalId || "", 128),
      cwd: cleanText(entry.cwd || entry.repo?.path || "", 200),
      startedAt: parseAgentTimestamp(entry.startedAt ?? entry.createdAt),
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

function prettifyPoolSlug(pool) {
  const lower = cleanText(pool, 40).toLowerCase();
  if (lower === "gemini") return "Gemini";
  if (lower === "claude-gpt") return "Claude & GPT";
  if (lower === "codex") return "Codex";
  return pool;
}

function shortPoolCode(accountId, pool, shortBase, tag) {
  const base = cleanText(shortBase || accountId.slice(0, 2), 6).toUpperCase();
  const cleanTag = cleanText(tag || "", 4).toUpperCase();
  if (cleanTag) return `${base}·${cleanTag}`;
  const lowerPool = cleanText(pool, 24).toLowerCase();
  if (lowerPool === "gemini") return `${base}·G`;
  if (lowerPool === "claude-gpt") return `${base}·C`;
  return base;
}

const CURRENCY_SYMBOLS = { $: "USD", "€": "EUR", "£": "GBP" };

function creditLabels(credits) {
  const raw = cleanText(credits?.text || "", 40);
  const unit = String(credits?.unit || "").toUpperCase();
  const symbol = raw.match(/[$€£]/u)?.[0];
  const currency = /^[A-Z]{3}$/u.test(unit) ? unit : CURRENCY_SYMBOLS[symbol];
  const value = credits?.balance;
  if (currency) {
    // Keep the provider's precision, sign, grouping and sub-cent threshold.
    const digits = raw.replace(/^[A-Z]{3}\s+/u, "").replace(/[$€£]/u, "");
    const display = digits || (Number.isFinite(value) ? value.toFixed(2) : "");
    const text = display ? `${currency} ${display}` : "";
    const compact =
      value >= 1000 ? `${currency} ${(value / 1000).toFixed(1).replace(/\.0$/u, "")}k` : text;
    return { text, compact };
  }
  if (!Number.isFinite(value)) return { text: raw, compact: cleanText(raw, 12) };
  if (value >= 1000)
    return { text: raw, compact: `${(value / 1000).toFixed(1).replace(/\.0$/u, "")}k` };
  const compact = value >= 10 ? `${Math.round(value)}cr` : `${value.toFixed(1)}cr`;
  return { text: raw, compact };
}

export function parseBalanceReading(value, selectedCurrency = "USD") {
  const match = /^(?:([A-Z]{3})\s+|([$€£]))?(-?\d{1,12}(?:\.\d{1,4})?)(?:\s+([A-Z]{3}))?$/u.exec(
    value.trim().toUpperCase(),
  );
  if (!match) return null;
  const [, prefix, symbol, amount, suffix] = match;
  if ((prefix && suffix) || (symbol && symbol !== "$" && suffix)) return null;
  const currency =
    prefix ||
    suffix ||
    (symbol === "$" ? selectedCurrency : CURRENCY_SYMBOLS[symbol]) ||
    selectedCurrency;
  return `${currency} ${amount}`;
}

// Old desktop readings may only have a date. A later explicit clear must
// also win over a command-line reading on the next poll.
export function latestBalance(local, external) {
  const externalTime = Date.parse(external?.at);
  if (!Number.isFinite(externalTime) || !parseBalanceReading(String(external?.amount ?? ""))) {
    return local;
  }
  const localTime = Date.parse(local?.at || local?.date);
  return localTime >= externalTime ? local : external;
}

export function balanceEditor(reading) {
  const normalized = parseBalanceReading(String(reading?.amount ?? ""));
  const [currency, amount] = normalized?.split(" ") || ["USD", ""];
  return { currency, amount };
}

// Recompute from the original reading on each poll. Never compound an estimate.
export function walletBalance(reading, source) {
  const amount = parseBalanceReading(String(reading?.amount ?? ""));
  if (!amount) return null;
  const manual = { amount, status: "Manual", detail: reading.date };
  if (!reading.at) return { ...manual, detail: `${reading.date} · Save again to estimate` };
  if (!source) return { ...manual, detail: `${reading.date} · Spending not configured` };
  const costs = source.sinceReading;
  if (
    source.unavailable === true ||
    source.stale === true ||
    !costs ||
    costs.at !== reading.at ||
    costs.stale === true ||
    costs.unavailable ||
    !Number.isFinite(costs.amount)
  ) {
    return { ...manual, detail: `${reading.date} · Awaiting costs` };
  }
  const [unit, value] = amount.split(" ", 2);
  if (unit !== costs.unit) return { ...manual, detail: `${reading.date} · Currency mismatch` };
  const confirmed = Number(value);
  const remaining = Math.round((confirmed - costs.amount) * 100) / 100;
  return {
    amount: `${unit} ${remaining.toFixed(2)}`,
    status: "Estimated",
    detail: `Confirmed ${amount} · ${reading.date}`,
    latest: costs.latestUsage?.slice(0, 10),
  };
}

// Spend is cumulative and belongs to the account, independently of its wallet and limits.
export function normalizeApiUsage(payload, { includeSpending = true, stale = false } = {}) {
  const accounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
  const usage = accounts
    .filter(
      (account) =>
        /^[A-Z]{3}$/u.test(account?.apiUsage?.unit) && Number.isFinite(account.apiUsage.amount),
    )
    .map((account) => ({
      label: cleanText(account.label || account.id, 56),
      provider: harnessLabel(account.provider || account.id),
      amount: `${account.apiUsage.unit} ${account.apiUsage.amount.toFixed(2)}`,
      stale: account.ok === false ? "Stale" : "",
      period: "All time",
      source: "Provider API",
      fetchedAt: Date.parse(account.fetchedAt),
    }));
  if (!includeSpending || !Array.isArray(payload?.apiSpending)) return usage;
  for (const item of payload.apiSpending) {
    // A retained prior reading remains visible, but is marked stale and unusable as an estimate.
    const isRetained =
      item.unavailable === true &&
      item.stale === true &&
      Number.isFinite(item.amount) &&
      Boolean(item.unit);
    const isAvailable =
      isRetained || (!item.unavailable && Number.isFinite(item.amount) && Boolean(item.unit));
    const since = item.start ? `Since ${item.start.slice(0, 10)} UTC` : "Period unavailable";
    const period = item.latestUsage
      ? `Month to date · net · latest usage ${item.latestUsage.slice(0, 10)}`
      : since;
    usage.push({
      label: item.label,
      provider: item.label.split(" ", 1)[0],
      amount: isAvailable ? `${item.unit} ${item.amount.toFixed(2)}` : "Unavailable",
      stale: item.stale === true || stale ? "Stale" : "",
      source: item.label.startsWith("Gemini") ? "Cloud export" : "Costs API",
      fetchedAt: Date.parse(item.end),
      period,
    });
  }
  return usage;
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
    const laneByKey = new Map();
    const lanesList = Array.isArray(payload.lanes) ? payload.lanes : [];
    for (const lane of lanesList) {
      if (lane?.accountId) {
        laneByKey.set(`${lane.accountId}:${cleanText(lane.poolId || "all", 40)}`, lane);
      }
    }

    const byPoolKey = new Map();
    const orderedRows = [];
    const exhausted = Array.isArray(payload.exhausted) ? payload.exhausted : [];
    const sections = [
      ...payload.sections,
      ...exhausted.map((entry) => ({
        label: entry.window,
        entries: [{ ...entry, pct: 0 }],
      })),
    ];
    for (const section of sections) {
      const windowMins = Number(section?.windowMins || 0);
      const isFiveHour = windowMins === 300 || section?.label === "5h";
      const isWeekly = windowMins === 10_080 || ["wk", "7d"].includes(section?.label);

      const entries = Array.isArray(section?.entries) ? section.entries : [];
      for (const entry of entries) {
        if (!entry?.accountId) continue;
        const pool = cleanText(entry.pool || "all", 40);
        const key = `${entry.accountId}:${pool}`;
        const lane = laneByKey.get(key) || null;
        if (!byPoolKey.has(key)) {
          const meta = accountMeta.get(entry.accountId) || {};
          const baseLabel = cleanText(meta.label || entry.label || entry.accountId, 40);
          const showPool =
            pool && pool !== "all" && !baseLabel.toLowerCase().includes(pool.toLowerCase());
          const prettyLabel = cleanText(
            lane?.label || (showPool ? `${baseLabel} · ${prettifyPoolSlug(pool)}` : baseLabel),
            56,
          );
          const newRow = {
            id: key,
            otherWindows: [],
            accountId: entry.accountId,
            pool,
            shortCode: shortPoolCode(entry.accountId, pool, meta.short || entry.label, entry.tag),
            label: prettyLabel,
            provider: harnessLabel(meta.provider || entry.accountId),
            fiveHour: null,
            weekly: null,
            fiveReset: "",
            weekReset: "",
            pacePct: null,
            surplusPts: typeof lane?.surplusPts === "number" ? Math.round(lane.surplusPts) : null,
            advice: cleanText(lane?.advice || "", 120),
            expiringSoon: Boolean(lane?.expiring),
            active: false,
            isRemaining: true,
            isCredits: false,
            creditsText: "",
            creditsCompact: "",
          };
          byPoolKey.set(key, newRow);
          orderedRows.push(newRow);
        }
        const row = byPoolKey.get(key);
        // Sections omit rollover flags. Only infer a reset when all pools of
        // this duration agree, keeping independent windows and wallets intact.
        const windows = accountMeta.get(entry.accountId)?.windows;
        const duration = windowMins || { "5h": 300, wk: 10_080, "7d": 10_080 }[section.label];
        const matches =
          Array.isArray(windows) && duration
            ? windows.filter((w) => w.windowMins === duration)
            : [];
        if (
          entry.resetAwaitingRefresh ||
          Date.parse(entry.resetsAt) <= nowMs ||
          (matches.length > 0 && matches.every((w) => w.resetAwaitingRefresh))
        ) {
          row.stale = "Reset awaiting refresh";
          continue;
        }
        const pct = clampPercent(entry.pct);
        const reset = formatResetCountdown(entry.resetsAt, nowMs);
        if (isFiveHour) {
          row.fiveHour = pct;
          row.fiveReset = reset;
          row.fiveResetAt = entry.resetsAt;
        } else if (isWeekly) {
          row.weekly = pct;
          row.weekReset = reset;
          row.weekResetAt = entry.resetsAt;
          if (typeof entry.resetsAt === "string") {
            const remMs = Date.parse(entry.resetsAt) - nowMs;
            if (Number.isFinite(remMs) && remMs > 0) {
              row.pacePct = clampPercent((remMs / (7 * 86_400_000)) * 100);
            }
          }
          if (row.surplusPts === null && row.weekly !== null && row.pacePct !== null) {
            row.surplusPts = row.weekly - row.pacePct;
          }
        }
        if (!isFiveHour && !isWeekly) {
          row.otherWindows.push({
            windowLabel: section.label || "Other",
            percent: pct,
            reset,
            resetAt: entry.resetsAt,
          });
        }
        if (entry.expiring) row.expiringSoon = true;
      }
    }

    // A wallet can coexist with subscription windows and still matters at zero.
    for (const acc of accountsList) {
      if (!acc?.id) continue;
      const { text: creditsText, compact: creditsCompact } = creditLabels(acc.credits);
      if (!creditsText && orderedRows.some((row) => row.accountId === acc.id)) continue;
      const details = [];
      if (acc.credits?.resetDate) details.push(`Plan resets ${acc.credits.resetDate}`);
      if (acc.provider === "kiro" && Array.isArray(acc.notes)) {
        details.push(...acc.notes.map((note) => cleanText(note, 140)));
      }
      orderedRows.push({
        id: `${acc.id}:credits`,
        isApiWallet: ["openrouter", "openai", "gemini"].includes(acc.provider || acc.id),
        unavailable: !creditsText,
        details,
        depleted: acc.credits?.level === "out",
        accountId: acc.id,
        pool: "credits",
        shortCode: cleanText(acc.short || acc.id.slice(0, 2), 6).toUpperCase(),
        label: cleanText(acc.label || acc.id, 56),
        provider: harnessLabel(acc.provider || acc.id),
        fiveHour: null,
        weekly: null,
        fiveReset: "",
        weekReset: "",
        pacePct: null,
        surplusPts: null,
        advice: "",
        expiringSoon: false,
        active: false,
        isRemaining: true,
        isCredits: Boolean(creditsText),
        creditsText,
        creditsCompact,
      });
    }

    for (const row of orderedRows) {
      const account = accountMeta.get(row.accountId);
      row.fetchedAt = Date.parse(account?.fetchedAt);
      if (row.stale) {
        row.unavailable =
          row.fiveHour == null && row.weekly == null && row.otherWindows.length === 0;
        continue;
      }
      if (account?.ok !== false || row.unavailable) continue;
      const age = formatRelativeAge(Date.parse(account.fetchedAt), nowMs);
      row.stale = age ? `Stale · ${age}` : "Stale";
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
    const shortCode = cleanText(account.short || label.slice(0, 2), 6).toUpperCase();
    if (fiveHour === null && weekly === null && Array.isArray(account.headline?.values)) {
      const headlineRem = clampPercent(account.headline.values[0]);
      items.push({
        id: cleanText(account.id || `${provider}:${label}`, 80),
        shortCode,
        label,
        provider: harnessLabel(provider),
        fiveHour: null,
        weekly: headlineRem,
        fiveReset: "",
        weekReset: "",
        pacePct: null,
        surplusPts: null,
        advice: "",
        expiringSoon: false,
        active: false,
        isRemaining: true,
        isCredits: false,
        creditsText: "",
        creditsCompact: "",
      });
      continue;
    }
    items.push({
      id: cleanText(account.id || `${provider}:${label}`, 80),
      shortCode,
      label,
      provider: harnessLabel(provider),
      fiveHour,
      weekly,
      fiveReset,
      weekReset,
      fiveResetAt: account.fiveHourResetsAt ?? account.five_hour?.resets_at ?? account.resetsAt5h,
      weekResetAt: account.weeklyResetsAt ?? account.seven_day?.resets_at ?? account.resetsAt7d,
      pacePct: null,
      surplusPts: null,
      advice: "",
      expiringSoon: Boolean(
        account.expiringSoon || (weekly !== null && weekly < 65 && weekReset.endsWith("h")),
      ),
      active: Boolean(account.active || account.isCurrent),
      isRemaining: false,
      isCredits: false,
      creditsText: "",
      creditsCompact: "",
    });
  }
  return items;
}

export function quotaForHarness(rawHarness, quotaAccounts = []) {
  const key = cleanText(String(rawHarness || ""), 32).toLowerCase();
  const list = Array.isArray(quotaAccounts) ? quotaAccounts : [];
  if (!key || list.length === 0) return null;

  let match = null;
  switch (key) {
    case "claude": {
      match = list.find((acc) => acc.id?.startsWith("claude:") || acc.provider === "Claude");
      break;
    }
    case "codex": {
      match = list.find((acc) => acc.id?.startsWith("codex:") || acc.provider === "Codex");
      break;
    }
    case "agy:claude":
    case "antigravity:claude-gpt": {
      match =
        list.find((acc) => acc.id === "antigravity:claude-gpt") ||
        list.find((acc) => acc.id?.startsWith("antigravity:") || acc.provider === "Agy");
      break;
    }
    case "agy":
    case "antigravity":
    case "gemini": {
      match =
        list.find((acc) => acc.id === "antigravity:gemini") ||
        list.find((acc) => acc.id?.startsWith("antigravity:") || acc.provider === "Agy");
      break;
    }
    case "opencode":
    case "openrouter": {
      match = list.find(
        (acc) => acc.accountId === "openrouter" || acc.id?.startsWith("openrouter:"),
      );
      break;
    }
    case "kiro": {
      match = list.find((acc) => acc.accountId === "kiro" || acc.id?.startsWith("kiro:"));
      break;
    }
    default: {
      break;
    }
  }
  if (!match || match.stale) return null;
  if (match.isCredits) {
    return {
      short: match.shortCode || "OR",
      label: match.label,
      pct: null,
      isCredits: true,
      creditsText: match.creditsText,
      creditsCompact: match.creditsCompact || match.creditsText,
    };
  }
  const pct = match.weekly ?? match.fiveHour;
  if (pct === null || pct === undefined) return null;
  return {
    short: match.shortCode || "",
    label: match.label,
    pct,
    fiveHour: match.fiveHour,
    weekly: match.weekly,
    pacePct: match.pacePct ?? null,
    surplusPts: match.surplusPts ?? null,
    reset: match.weekReset || match.fiveReset || "",
    fiveReset: match.fiveReset || "",
    expiring: Boolean(match.expiringSoon),
    isRemaining: match.isRemaining !== false,
    isCredits: false,
  };
}

const HELPER_STATUSES = new Set(["working", "done", "stopped", "unknown"]);

/** The native helpers of one Chief status entry, cleaned for display. */
export function nativeHelpersOf(entry) {
  if (!Array.isArray(entry?.helpers)) return [];
  return entry.helpers.slice(0, 12).flatMap((helper) => {
    const session = cleanText(helper?.session || "", 128);
    if (!session) return [];
    const status = cleanText(String(helper.status || ""), 16).toLowerCase();
    return [
      {
        session,
        name: cleanText(helper.name || "", 120),
        kind: cleanText(helper.kind || "", 40),
        task: cleanText(helper.task || "", 160),
        model: cleanText(helper.model || "", 60),
        status: HELPER_STATUSES.has(status) ? status : "unknown",
        startedAt: parseAgentTimestamp(helper.startedAt),
        updatedAt: parseAgentTimestamp(helper.updatedAt),
      },
    ];
  });
}

export function buildTelemetrySnapshot(chiefData, quotaAccounts = []) {
  const agentsBySession = {};
  const agentsByShort = {};
  const peers = extractPeersFromChiefStatus(chiefData);
  for (const peer of peers) {
    const identity = parseAgentIdentity(peer.name, peer.model, "");
    const record = {
      session: peer.session,
      fullName: peer.name,
      shortName: identity.shortName,
      harness: peer.harness,
      modelShort: identity.modelShort,
      effortLabel: identity.effortLabel,
      effortLevel: identity.effortLevel,
      role: peer.role || "",
      colorKey: martianColorKey(peer.name),
    };
    if (peer.session) agentsBySession[peer.session] = record;
    if (identity.shortName) agentsByShort[identity.shortName] = record;
  }

  // A native helper has no terminal, so the sidebar and pane bar find it by its parent's.
  const helpersByTerminal = {};
  const standalone = Array.isArray(chiefData?.standalone) ? chiefData.standalone : [];
  for (const entry of standalone) {
    const terminal = cleanText(entry?.hcTerminalId || "", 128);
    const helpers = nativeHelpersOf(entry);
    if (terminal && helpers.length > 0) {
      helpersByTerminal[terminal] = { session: cleanText(entry.session || "", 128), helpers };
    }
  }

  const quotaByHarness = {};
  for (const key of [
    "claude",
    "codex",
    "agy",
    "agy:claude",
    "antigravity",
    "gemini",
    "opencode",
    "kiro",
  ]) {
    const q = quotaForHarness(key, quotaAccounts);
    if (q) quotaByHarness[key] = q;
  }

  const activeHarnesses = new Set(peers.map((p) => cleanText(p.harness || "", 24).toLowerCase()));
  const list = Array.isArray(quotaAccounts) ? quotaAccounts : [];
  const pctPools = [];
  const priorityCredits = [];
  const secondaryCredits = [];
  for (const acc of list) {
    if (!acc.isCredits) {
      pctPools.push(acc);
      continue;
    }
    const isPriority =
      activeHarnesses.has(acc.accountId) ||
      (acc.accountId === "openrouter" &&
        (!activeHarnesses.has("kiro") || activeHarnesses.has("opencode")));
    if (isPriority) priorityCredits.push(acc);
    else secondaryCredits.push(acc);
  }

  const fuelStrip = [];
  for (const acc of [...pctPools, ...priorityCredits, ...secondaryCredits]) {
    if (acc.unavailable) continue;
    if (acc.isCredits) {
      fuelStrip.push({
        id: acc.id,
        short: acc.shortCode || "OR",
        label: acc.label,
        isCredits: true,
        provider: acc.provider,
        fetchedAt: acc.fetchedAt,
        creditsText: acc.creditsCompact || acc.creditsText,
        fullCredits: acc.creditsText,
        stale: acc.stale,
      });
      continue;
    }
    const other = acc.otherWindows?.[0];
    const pct = acc.weekly ?? acc.fiveHour ?? other?.percent;
    if (pct === null || pct === undefined) continue;
    let windowLabel = other?.windowLabel;
    if (acc.weekly != null) windowLabel = "7d";
    else if (acc.fiveHour != null) windowLabel = "5h";
    fuelStrip.push({
      id: acc.id,
      short: acc.shortCode || acc.label.slice(0, 2).toUpperCase(),
      label: acc.label,
      pct,
      stale: acc.stale,
      windowLabel,
      provider: acc.provider,
      pool: acc.pool,
      fetchedAt: acc.fetchedAt,
      countdown: formatResetCountdown(acc.weekly == null ? acc.fiveResetAt : acc.weekResetAt),
      resetAt: acc.weekly == null ? acc.fiveResetAt : acc.weekResetAt,
      isRemaining: acc.isRemaining,
      fiveHour: acc.fiveHour,
      pacePct: acc.pacePct ?? null,
      surplusPts: acc.surplusPts ?? null,
      reset: acc.weekReset || acc.fiveReset || other?.reset || "",
      expiring: Boolean(acc.expiringSoon),
      isCredits: false,
    });
  }

  return {
    agentsBySession,
    agentsByShort,
    helpersByTerminal,
    quotaByHarness,
    fuelStrip,
  };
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

// Keep keyboard traversal in the same order as the expanded sidebar sections.
export function groupInbox(rows, inbox, idleExpanded, selectedKey) {
  const promoted = [...inbox.waiting, ...inbox.recent];
  const handled = new Set([...promoted, ...inbox.snoozed].map((item) => item.id));
  const others = rows.filter((row) => !handled.has(row.id));
  const idle = others.filter((row) => row.status === "idle");
  const active = others.filter((row) => row.status !== "idle");
  const expanded =
    idle.some((row) => row.key === selectedKey) ||
    (idleExpanded ??
      (idle.length <= 3 ||
        idle.some((row) => row.current) ||
        promoted.length + active.length === 0));
  return {
    ...inbox,
    active,
    idle,
    expanded,
    visible: [...promoted, ...active, ...(expanded ? idle : [])],
  };
}

// Legacy account rows report utilization. Monitor sections already report remaining quota.
export function quotaWindow(percent, remaining, reset, resetAt, now = Date.now()) {
  const at = typeof resetAt === "number" ? resetAt : Date.parse(resetAt);
  if (Number.isFinite(at) && at <= now)
    return { value: null, status: "Awaiting refresh", reset: "", countdown: "" };
  const countdown = formatResetCountdown(at, now) || reset || "";
  const amount = clampPercent(percent);
  const resetLabel = countdown ? "Resets in " + countdown : "";
  if (amount == null) return { value: null, status: "No data", reset: resetLabel, countdown };
  const value = remaining === false ? 100 - amount : amount;
  let status = "";
  if (value === 0) status = "Out";
  else if (value <= 15) status = "Low";
  return { value, status, reset: resetLabel || "Reset unknown", countdown };
}

// The closed drawer only summarizes the last snapshot. Never add provider polling here.
export function usageSummary(
  {
    quotaAccounts,
    quotaFailed,
    quotaUpdatedAt,
    quotaFetchedAtMs,
    isFetchingQuota,
    apiUsage,
    spendingFailed = false,
    spendingUpdatedAt = "",
    spendingFetchedAtMs = 0,
  },
  now = Date.now(),
) {
  if (quotaFailed) return { label: "Refresh failed", warning: true };
  if (isFetchingQuota) return { label: "Updating…" };
  if (spendingFailed) return { label: "Spending refresh failed", warning: true };
  if (!quotaUpdatedAt && !spendingUpdatedAt) return { label: "Quotas & balances" };
  if (quotaFetchedAtMs && now - quotaFetchedAtMs >= 300_000)
    return {
      label: "Cached · " + formatRelativeAge(quotaFetchedAtMs, now) + " ago",
      warning: true,
    };
  if (spendingFetchedAtMs && now - spendingFetchedAtMs >= 300_000)
    return {
      label: "Spending cached · " + formatRelativeAge(spendingFetchedAtMs, now) + " ago",
      warning: true,
    };
  if (!quotaUpdatedAt) return { label: "Balances & spend" };
  let lowest;
  let isMissing = false;
  for (const row of quotaAccounts) {
    if (row.stale) return { label: "Stale readings", warning: true };
    if (row.unavailable) isMissing = true;
    if (row.isCredits) continue;
    const windows = [
      ["5h", row.fiveHour, row.fiveResetAt],
      ["7d", row.weekly, row.weekResetAt],
      ...(row.otherWindows || []).map((item) => [item.windowLabel, item.percent, item.resetAt]),
    ];
    for (const [period, percent, resetAt] of windows) {
      if (percent == null) continue;
      const cell = quotaWindow(percent, row.isRemaining, "", resetAt, now);
      if (cell.value == null) return { label: "Reset pending", warning: true };
      if (!lowest || cell.value < lowest.value) lowest = { ...cell, period, account: row.label };
    }
  }
  if (lowest?.status)
    return {
      label: `${lowest.status} · ${lowest.period} ${lowest.value}%`,
      detail: lowest.account,
      warning: true,
    };
  if (isMissing || apiUsage.some((row) => row.amount === "Unavailable" || row.stale))
    return { label: "Missing readings", warning: true };
  if (lowest)
    return { label: `Min ${lowest.period} · ${lowest.value}% left`, detail: lowest.account };
  if (quotaAccounts.length > 0) return { label: "Balances & spend" };
  return { label: "No quota data", warning: true };
}

function freshnessMs(provider) {
  return provider === "Agy" ? 660_000 : 300_000;
}

const REMOTE_FIELDS = new Set(["at", "stale", "7d", "5h", "7dReset", "5hReset"]);

function unavailableRemote(hint) {
  return { label: "Remote · unavailable", hint, warning: true };
}

// Accept today's tuple and the v1 envelope before source hosts switch.
// A failed decode never falls through to a local account.
function usageLabel(parts, stale) {
  const lastValue = parts.findLastIndex((part) => part.endsWith("%"));
  if (lastValue !== -1) parts[lastValue] += " left";
  return (stale ? "Stale · " : "") + (parts.join(" · ") || "Remote");
}

function remoteUsage(labels, now) {
  if (labels["orkest.planner"] && labels["orkest.executor"])
    return unavailableRemote("The planner and executor may use different accounts.");
  const raw = labels["orkest.quota"];
  if (!raw) return unavailableRemote("No quota label from this remote session.");
  const invalid = "Invalid remote quota label.";
  if (typeof raw !== "string" || raw.length > 2048) return unavailableRemote(invalid);
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return unavailableRemote(invalid);
  }
  if (!Array.isArray(data)) {
    if (!data || typeof data !== "object" || data.version == null)
      return unavailableRemote(invalid);
    if (data.version !== 1) return unavailableRemote("Unsupported remote quota version.");
    if (Object.keys(data).length !== 5) return unavailableRemote(invalid);
    data = [data.session, data.harness, data.model, data.reading];
  }
  const [session, harness, model, row] = data;
  if (
    data.length !== 4 ||
    typeof session !== "string" ||
    !session ||
    typeof model !== "string" ||
    !model ||
    !["claude", "codex", "gemini"].includes(harness) ||
    !Number.isSafeInteger(row?.at) ||
    row.at <= 0 ||
    typeof row.stale !== "boolean" ||
    Object.keys(row).some(
      (field) =>
        !REMOTE_FIELDS.has(field) ||
        (field !== "stale" && row[field] != null && !Number.isFinite(row[field])),
    )
  )
    return unavailableRemote(invalid);
  if (
    session !== labels["orkest.session"] ||
    harness !== labels["orkest.harness"] ||
    model !== labels["orkest.model"]
  )
    return unavailableRemote("Remote reading belongs to another session, harness or model.");
  if (row.at > now) return unavailableRemote("Remote reading is dated in the future.");
  const expiresAt = row.at + 3_600_000;
  if (now >= expiresAt)
    return unavailableRemote("Remote reading expired after one hour. Waiting for a new label.");
  const staleAt = row.at + freshnessMs(harnessLabel(harness));
  const stale = row.stale || now >= staleAt;
  let validUntil = expiresAt;
  const parts = [];
  const resets = [];
  let warning = stale;
  for (const period of ["7d", "5h"]) {
    const pct = row[period];
    const at = row[period + "Reset"];
    if (at != null && (!Number.isSafeInteger(at) || at <= now)) {
      warning = true;
      parts.push(period + " stale");
      resets.push(period + " reset pending a new source reading.");
      continue;
    }
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;
    parts.push((formatResetCountdown(at, now) || period) + " " + Math.floor(pct) + "%");
    if (at != null) validUntil = Math.min(validUntil, at);
    resets.push(period + " " + quotaWindow(pct, true, "", at, now).reset);
    warning ||= pct <= 15;
  }
  if (parts.length === 0 && !stale)
    return unavailableRemote("Remote label has no valid quota windows.");
  const label = usageLabel(parts, stale);
  return {
    remoteSnapshot: { raw, session, harness, model, validUntil, staleAt: stale ? null : staleAt },
    label,
    warning,
    hint: [
      "Remote · " + model,
      label,
      ...resets,
      "Recorded " + formatRelativeAge(row.at, now),
    ].join("\n"),
  };
}

// The active terminal, not the selected card, owns the collapsed reading.
export function activeUsage(term, cache, now = Date.now()) {
  const labels = term?.labels || {};
  if (term?.machine || term?.address?.includes("/")) return remoteUsage(labels, now);
  const model = labels["orkest.model"] || term?.program?.name || "";
  const harness = String(labels["orkest.harness"] || term?.program?.key || term?.app || "")
    .toLowerCase()
    .replace("claude-code", "claude");
  const name = compactModelLabel(model) || harnessLabel(harness);
  const state = (text) => ({ label: text, hint: name + " · " + text, warning: text === "Stale" });
  if (cache === undefined) return state("Loading…");
  if (!cache || !term || (labels["orkest.planner"] && labels["orkest.executor"]))
    return state("Unavailable");
  const provider = harnessLabel(harness);
  const session = labels["orkest.session"];
  const account =
    session && Object.hasOwn(cache.sessions, session) ? cache.sessions[session] : undefined;
  const accounts = cache.accounts.filter(
    (a) => harnessLabel(a.provider) === provider && (account === undefined || a.id === account),
  );
  if (accounts.length !== 1) return state("Unavailable");
  const [row] = accounts;
  const age = now - row.fetchedAt;
  if (!Number.isFinite(row.fetchedAt)) return state("Unavailable");
  if (age < 0) return state("Stale");
  const isStale = row.ok === false || cache.readFailed || age >= freshnessMs(provider);
  let pool = "";
  switch (provider) {
    case "Codex": {
      pool = "codex";
      break;
    }
    case "Claude": {
      const family = /sonnet|opus|haiku/iu.exec(model)?.[0].toLowerCase();
      pool = row.pools.find((item) => item.id === family)?.id || "all";
      break;
    }
    case "Agy": {
      if (/claude|sonnet|opus|haiku|gpt/iu.test(model)) pool = "claude-gpt";
      else if (/gemini/iu.test(model)) pool = "gemini";
      break;
    }
    // No default
  }
  const selected = row.pools.find((item) => item.id === pool);
  if (!selected) return state("Unavailable");
  const windowFor = (minutes) => {
    const candidates = row.windows.filter(
      (w) =>
        selected.windowIds.includes(w.id) &&
        w.windowMins === minutes &&
        (w.remainingPct != null || w.resetAwaitingRefresh),
    );
    const valid = candidates.filter(
      (w) =>
        Number.isFinite(w.remainingPct) &&
        w.remainingPct >= 0 &&
        w.remainingPct <= 100 &&
        !w.resetAwaitingRefresh &&
        (w.resetsAt == null ||
          (typeof w.resetsAt === "number" ? w.resetsAt : Date.parse(w.resetsAt)) > now),
    );
    // A scoped Claude allowance and the account-wide allowance both apply.
    const limit = valid.sort((a, b) => a.remainingPct - b.remainingPct)[0];
    if (valid.length !== candidates.length) return { value: null, status: "Awaiting refresh" };
    return quotaWindow(limit?.remainingPct, true, "", limit?.resetsAt, now);
  };
  const five = windowFor(300);
  const week = windowFor(10_080);
  const values = [five, week];
  if (values.every((cell) => cell.value == null))
    return state(
      values.some((cell) => cell.status === "Awaiting refresh") ? "Stale" : "Unavailable",
    );
  const parts = values
    .map((cell, index) => {
      const period = index === 0 ? "5h" : "7d";
      if (cell.status === "Awaiting refresh") return period + " stale";
      if (cell.value == null) return "";
      return (cell.countdown || period) + " " + Math.round(cell.value) + "%";
    })
    .filter(Boolean);
  const label = usageLabel(parts, isStale);
  const isWarning = values.some(
    (cell) => cell.status === "Awaiting refresh" || (cell.value != null && cell.value <= 15),
  );
  return {
    label,
    warning: isStale || isWarning,
    localSnapshot: {
      session,
      harness: labels["orkest.harness"],
      model: labels["orkest.model"],
    },
    hint: [
      name,
      row.label,
      label,
      five.reset && "5h " + five.reset,
      week.reset && "7d " + week.reset,
      "Recorded " + formatRelativeAge(row.fetchedAt, now),
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

export function monitorRows(rows, status, query) {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (status && row.status !== status) return false;
    return (
      !needle ||
      [
        row.shortName,
        row.fullName,
        row.task,
        row.activity,
        row.attention,
        row.space,
        row.cwd,
        row.model,
        row.branch,
      ].some((text) => text?.toLowerCase().includes(needle))
    );
  });
}

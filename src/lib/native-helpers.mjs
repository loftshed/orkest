/**
 * Native helpers: what a session runs inside its own process, such as Claude Code's Agent tool or
 * an Antigravity subagent. They have no terminal, so the mailbox and the harness's own files are
 * the only record of them.
 */
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { readAgentActivity, readTranscriptActivity } from "./agent-activity.mjs";
import { readClaudeSubagentFromDir } from "./rooms.mjs";

/** A finished helper stays listed this long, so its result can still be read. */
export const HELPER_RECENT_MS = 15 * 60_000;
export const MAX_HELPERS = 8;

const AGENT_FILE = /^agent-([A-Za-z0-9_.-]+)\.(?:meta\.json|jsonl)$/u;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/u;

function line(value, max) {
  if (typeof value !== "string") return "";
  const text = value.replaceAll(/\s+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function engineOf(harness) {
  if (harness === "gemini" || harness === "antigravity") return "agy";
  return typeof harness === "string" && harness ? harness : null;
}

/** True for a peer that another session runs inside its own process. */
export function isNativeHelper(peer) {
  return Boolean(
    peer?.parentSession &&
    (peer.isSubagent === true || String(peer.session || "").startsWith("subagent-")),
  );
}

// The mailbox only knows a subagent's type, as the focus "native <type>".
function kindOf(peer) {
  return line(String(peer?.focus || "").replace(/^native\s+/iu, ""), 40);
}

function entry(peer, engine, fields) {
  return {
    session: fields.session || peer.session,
    name: line(peer?.name || "", 120),
    engine,
    kind: line(fields.kind || "", 40) || kindOf(peer),
    task: line(fields.task || peer?.subagentDescription || "", 160),
    model: line(fields.model || peer?.model || "", 60),
    status: fields.status,
    startedAt: fields.startedAt || peer?.startedAt || null,
    updatedAt: fields.updatedAt || peer?.lastSeenAt || null,
  };
}

function claudeStatus(info, peer) {
  if (info.interrupted) return "stopped";
  // A live peer wins over an old finished flag: a resumed subagent keeps its metadata.
  if (peer) return "working";
  return info.finished ? "done" : "unknown";
}

async function modified(file) {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Where Claude Code keeps `parent`'s subagents: beside its transcript, in a project folder named
 * after the directory the session started in. The mailbox follows the session's current
 * directory instead, so a session that moved is found by its transcript.
 */
async function claudeSubagentsDir(parent) {
  const session = parent.session;
  if (!SESSION_ID.test(session || "")) return "";
  const home =
    parent.accountHome || process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
  const projects = path.join(home, "projects");
  const repoRoot = path.basename(parent.repo || "") === ".git" ? path.dirname(parent.repo) : "";
  const likely = new Set(
    [parent.checkout, parent.cwd, repoRoot]
      .filter((dir) => typeof dir === "string" && dir.trim())
      .map((dir) => dir.replaceAll(/[^A-Za-z0-9-]/gu, "-")),
  );
  const owns = async (slug) => (await modified(path.join(projects, slug, `${session}.jsonl`))) > 0;
  let slug = "";
  for (const candidate of likely) {
    if (await owns(candidate)) {
      slug = candidate;
      break;
    }
  }
  if (!slug) {
    let all;
    try {
      all = await readdir(projects);
    } catch {
      return "";
    }
    const others = all.filter((candidate) => !likely.has(candidate));
    const owned = await Promise.all(others.map(owns));
    slug = others[owned.indexOf(true)] || "";
  }
  return slug ? path.join(projects, slug, session, "subagents") : "";
}

/** Claude Code keeps each subagent's metadata and transcript under its parent's project. */
async function claudeHelpers(parent, children, now, only = "") {
  const livePeers = new Map(
    children.map((peer) => [String(peer.session).replace(/^subagent-/u, ""), peer]),
  );
  const dir = await claudeSubagentsDir(parent);
  let entries = [];
  try {
    if (dir) entries = await readdir(dir);
  } catch {
    // A session that has started no subagent has no folder for them.
  }
  const ids = [...new Set(entries.map((name) => AGENT_FILE.exec(name)?.[1]).filter(Boolean))];
  const stamped = await Promise.all(
    ids.map(async (id) => ({
      id,
      // A subagent that has not written yet has only its metadata.
      mtimeMs:
        (await modified(path.join(dir, `agent-${id}.jsonl`))) ||
        (await modified(path.join(dir, `agent-${id}.meta.json`))),
    })),
  );
  const chosen = stamped
    .filter(({ id, mtimeMs }) =>
      only ? `subagent-${id}` === only : livePeers.has(id) || now - mtimeMs <= HELPER_RECENT_MS,
    )
    .toSorted(
      (left, right) =>
        Number(livePeers.has(right.id)) - Number(livePeers.has(left.id)) ||
        right.mtimeMs - left.mtimeMs,
    )
    .slice(0, MAX_HELPERS);
  const helpers = [];
  await Promise.all(
    chosen.map(async ({ id }) => {
      const info = await readClaudeSubagentFromDir(dir, id);
      if (!info) return;
      const peer = livePeers.get(id);
      livePeers.delete(id);
      helpers.push(
        entry(peer, "claude", {
          session: `subagent-${id}`,
          kind: info.agentType,
          task: info.description,
          model: info.model,
          status: claudeStatus(info, peer),
          startedAt: info.startedIso,
          updatedAt: info.lastActivityIso,
        }),
      );
    }),
  );
  // A live peer whose files are not there yet is still running.
  for (const peer of livePeers.values()) helpers.push(entry(peer, "claude", { status: "working" }));
  return helpers;
}

/**
 * One helper of `parent` with what it has done so far, however long ago it finished. Resolves
 * null when `parent` runs no helper with that session.
 */
export async function nativeHelper(parent, children = [], session = "", { now = Date.now() } = {}) {
  const engine = engineOf(parent?.harness);
  if (engine === "claude") {
    const helper = (await claudeHelpers(parent, children, now, session)).find(
      (candidate) => candidate.session === session,
    );
    if (!helper) return null;
    const transcript = path.join(
      await claudeSubagentsDir(parent),
      `agent-${session.replace(/^subagent-/u, "")}.jsonl`,
    );
    const { events, answer } = await readTranscriptActivity(transcript, "claude");
    return { ...helper, activity: events, answer };
  }
  const peer = children.find((candidate) => candidate.session === session);
  if (!peer) return null;
  const helperEngine = engineOf(peer.harness) || engine;
  const activity = await readAgentActivity({
    activitySource: { engine: helperEngine, session, accountHome: peer.accountHome },
  });
  return { ...entry(peer, helperEngine, { status: "working" }), activity, answer: "" };
}

/**
 * The helpers `parent` runs natively, oldest first. `children` are its live helper peers; a
 * Claude Code parent also lists the ones that finished in the last HELPER_RECENT_MS.
 */
export async function nativeHelpers(parent, children = [], { now = Date.now() } = {}) {
  const engine = engineOf(parent?.harness);
  const helpers =
    engine === "claude"
      ? await claudeHelpers(parent, children, now)
      : children
          .slice(0, MAX_HELPERS)
          .map((peer) => entry(peer, engineOf(peer.harness) || engine, { status: "working" }));
  return helpers.toSorted(
    (left, right) =>
      (Date.parse(left.startedAt) || 0) - (Date.parse(right.startedAt) || 0) ||
      left.session.localeCompare(right.session),
  );
}

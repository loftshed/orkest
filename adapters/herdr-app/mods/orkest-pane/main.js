// Low-key graphical GPUI Agent Bar (`orkest-pane`) for Herdr Desktop (`layouts/orkest.json`).
// Two rows keep the current task visible as pane width changes.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { Button, h_flex, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import { focused, home, panes, props, run, settings, shared, terminals, theme } from "herdr";

// Only existing HTTPS destinations from agent progress. Never infer a host from a ticket number.
export function taskLinks(task, goal) {
  const links = [];
  for (const match of [task, goal]
    .join(" ")
    .matchAll(
      /https:\/\/[\w.-]+(?::\d+)?\/(?:[\w.~-]+\/)*(pull|merge_requests|browse)\/(\d+|[A-Z][A-Z0-9_]*-\d+)(?=$|[\s),.;!?#/\]])/gu,
    )) {
    const [url, kind, id] = match;
    const isTicket = kind === "browse";
    if (isTicket !== id.includes("-") || links.some((link) => link.url === url)) continue;
    const prefix = { pull: "PR #", merge_requests: "MR !", browse: "" }[kind];
    links.push({ url, label: prefix + id });
  }
  return links;
}

// Keep the original text in the tooltip. Remove only standalone URLs with
// a visible button, never the prefix of a longer destination.
export function taskCaption(task, links) {
  if (links.length === 0) return task;
  const words = task.split(/\s+/u).filter((word) => links.every((link) => link.url !== word));
  return words.join(" ") || task;
}

const PRIMARY = 14;

// A pane can change sessions before the dock publishes its next snapshot.
export function terminalUsage(
  telemetry,
  address,
  term,
  harness,
  model,
  composite,
  now = Date.now(),
) {
  const reading = telemetry.byTerminal?.[address];
  if (term?.machine || address?.includes("/")) {
    const snapshot = reading?.remoteSnapshot;
    const labels = term?.labels;
    if (
      snapshot &&
      labels &&
      !composite &&
      (snapshot.validUntil == null || now < snapshot.validUntil) &&
      snapshot.raw === labels["orkest.quota"] &&
      snapshot.session === labels["orkest.session"] &&
      snapshot.harness === labels["orkest.harness"] &&
      snapshot.model === labels["orkest.model"]
    ) {
      if (snapshot.staleAt != null && now >= snapshot.staleAt)
        return {
          label: "Stale · " + reading.label,
          warning: true,
          hint: "Waiting for a newer remote reading.",
        };
      return reading;
    }
    if (!snapshot && reading?.label === "Remote · unavailable") return reading;
    return {
      label: "Remote · unavailable",
      hint: labels?.["orkest.quota"]
        ? "Waiting for a matching remote reading."
        : "No quota label from this remote session.",
    };
  }
  if (composite || reading?.remoteSnapshot) return null;
  const local = reading?.localSnapshot;
  if (
    local &&
    (!term ||
      local.session !== term.labels?.["orkest.session"] ||
      local.harness !== term.labels?.["orkest.harness"] ||
      local.model !== term.labels?.["orkest.model"])
  )
    return null;
  if (reading || telemetry.quotaFailed) return reading ?? null;
  return paneUsage(telemetry.fuelStrip, harness, model, now);
}

// Pane identity is not an account selector. Only offer an unambiguous,
// timestamped pool from the dock's existing snapshot, never fetch from a pane.
export function paneUsage(rows, harness, model, now = Date.now()) {
  if (!Array.isArray(rows)) return null;
  const key = harness.toLowerCase();
  let matches;
  if (["agy", "antigravity", "gemini"].includes(key)) {
    let pool;
    if (/claude|sonnet|opus|haiku|gpt/iu.test(model)) pool = "claude-gpt";
    else if (/gemini/iu.test(model)) pool = "gemini";
    else return null;
    matches = rows.filter((row) => row.provider === "Agy" && row.pool === pool);
  } else if (["claude", "codex", "kiro", "openrouter"].includes(key)) {
    matches = rows.filter((row) => row.provider?.toLowerCase() === key);
  } else return null;
  if (matches.length !== 1) return null;
  const [row] = matches;
  const age = now - row.fetchedAt;
  // Separately installed mods cannot import one another. Match dock freshness.
  const freshFor = row.provider === "Agy" ? 660_000 : 300_000;
  if (row.stale || !Number.isFinite(row.fetchedAt) || age < 0 || age >= freshFor) return null;
  const stamp = new Date(row.fetchedAt).toISOString().slice(11, 16) + " UTC";
  const details = [row.label, "Recorded " + stamp];
  if (row.isCredits) {
    if (!row.creditsText) return null;
    return {
      label: row.creditsText,
      hint: [...details, row.fullCredits || row.creditsText].join(" · "),
    };
  }
  if (
    !["5h", "7d"].includes(row.windowLabel) ||
    !Number.isFinite(row.pct) ||
    row.pct < 0 ||
    row.pct > 100
  )
    return null;
  const reset = typeof row.resetAt === "number" ? row.resetAt : Date.parse(row.resetAt);
  if (row.resetAt != null && (!Number.isFinite(reset) || reset <= now || reset > 8.64e15))
    return null;
  if (Number.isFinite(reset))
    details.push("Resets " + new Date(reset).toISOString().slice(5, 16).replace("T", " ") + " UTC");
  if (row.windowLabel === "7d" && Number.isFinite(row.surplusPts))
    details.push((row.surplusPts > 0 ? "+" : "") + row.surplusPts + " vs even pace");
  const left = row.isRemaining === false ? 100 - row.pct : row.pct;
  return {
    label: (row.countdown || row.windowLabel) + " " + Math.round(left) + "% left",
    hint: details.join(" · "),
  };
}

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

function renderProgramIcon(program, size, color) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(color)
    : image(program.icon).w(size).h(size).flex_none();
}

function formatFolder(cwd) {
  if (!cwd) return "";
  const homeDir = home();
  if (cwd === homeDir) return "~";
  if (cwd.startsWith(`${homeDir}/`)) return `~${cwd.slice(homeDir.length)}`;
  return cwd;
}

function repoBasename(cwd) {
  if (!cwd) return "";
  const trimmed = cwd.replace(/\/+$/u, "");
  return trimmed.split("/").at(-1) || trimmed;
}

function shortMartian(fullName, fallback) {
  if (typeof fullName !== "string" || !fullName.trim()) return fallback;
  const trimmed = fullName.trim();
  return trimmed.split("-", 1)[0] || trimmed;
}

function martianColorKey(name) {
  const short = shortMartian(name, "agent").toLowerCase();
  let hash = 2_166_136_261;
  for (const ch of short) {
    hash ^= ch.codePointAt(0) || 0;
    hash = Math.imul(hash, 16_777_619);
  }
  return MARTIAN_COLOR_KEYS[(hash >>> 0) % MARTIAN_COLOR_KEYS.length];
}

function parseIdentity(fullName, rawModel, rawEffort) {
  const cleanFull = typeof fullName === "string" ? fullName.trim() : "";
  let model = typeof rawModel === "string" ? rawModel.trim() : "";
  let effortKey = typeof rawEffort === "string" ? rawEffort.trim().toLowerCase() : "";

  if (model) {
    const suffix =
      /(?:[\s([](none|minimal|low|medium|high|xhigh|max|ultra|persistent)[)\]]?|-(none|minimal|low|medium|high|xhigh|max|ultra|persistent))\s*$/iu.exec(
        model,
      );
    if (suffix) {
      effortKey ||= (suffix[1] || suffix[2] || "").toLowerCase();
      model = model.slice(0, suffix.index).trim();
    }
  }

  const parts = cleanFull.split("-");
  const tailHex = parts.at(-1) || "";
  const isMartian = parts.length >= 3 && /^[0-9a-f]{2}$/iu.test(tailHex);
  if (parts.length >= 4 && isMartian) {
    const effortIdx = parts.findLastIndex(
      (part, idx) =>
        idx > 0 && idx < parts.length - 1 && Object.hasOwn(EFFORT_LEVELS, part.toLowerCase()),
    );
    if (effortIdx > 0) {
      if (!effortKey) effortKey = parts[effortIdx].toLowerCase();
      if (!model && effortIdx > 1) model = parts.slice(1, effortIdx).join("-");
    }
  }

  const cleanModel = (model.split("/").at(-1) || model)
    .replace(/^claude-/iu, "")
    .replace(/-\d{8}$/u, "");
  const effortInfo = EFFORT_LEVELS[effortKey] || { label: "", level: 0 };
  return {
    isMartian,
    modelShort: cleanModel,
    effortLabel: effortInfo.label,
    effortLevel: effortInfo.level,
  };
}

// A replacement belongs only to its host pane. A floating peek has no pane.
export function paneContext(source, focus, list) {
  const shown = source && focus?.pane === source.pane && focus?.shown;
  const address = shown || source?.terminal;
  const liveTerm = address ? list.find((item) => item.address === address) : null;
  if (!shown || shown === source.terminal) return { paneInfo: source, liveTerm };
  return {
    liveTerm,
    paneInfo: {
      ...source,
      terminal: shown,
      name: null,
      title: liveTerm?.title,
      cwd: liveTerm?.cwd,
      program: liveTerm?.program,
      status: liveTerm?.status,
    },
  };
}

export function resolveStage(rawStage, liveStatus) {
  if (liveStatus === "blocked") return "blocked";
  if (liveStatus === "idle" || liveStatus === "done") return liveStatus;
  const clean = typeof rawStage === "string" ? rawStage.trim().toLowerCase() : "";
  if (
    liveStatus === "working" &&
    (!clean || ["complete", "completed", "done", "idle", "finished"].includes(clean))
  ) {
    return "working";
  }
  if (["blocked", "waiting", "needs_input", "error", "failed"].includes(clean))
    return liveStatus || "";
  return clean;
}

function botIconPath(liveStatus, stage) {
  if (liveStatus === "blocked" || stage === "blocked") return "mods/orkest/bot-alert.svg";
  if (liveStatus === "working" || ["working", "testing", "review", "planning"].includes(stage)) {
    return "mods/orkest/bot-working.svg";
  }
  return "mods/orkest/bot-idle.svg";
}

function contrastInk(rgb) {
  const toLinear = (channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
  const blackContrast = (light + 0.05) / 0.05;
  const whiteContrast = 1.05 / (light + 0.05);
  return blackContrast >= whiteContrast ? 0 : 255;
}

function channels(background) {
  return [1, 3, 5].map((idx) => Number.parseInt(background.slice(idx, idx + 2), 16));
}

function programInk(baseTheme, background) {
  const rgb = channels(background);
  const ink = contrastInk(rgb);
  const mix = (weight) =>
    "#" +
    rgb
      .map((channel) =>
        Math.round(channel + (ink - channel) * weight)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("");
  const foreground = mix(1);
  return {
    ...baseTheme,
    foreground,
    muted: foreground,
    dim: mix(0.78),
    hover: mix(0.12),
    accent: foreground,
    working: foreground,
    blocked: foreground,
    done: foreground,
  };
}

export default class OrkestPane extends View {
  init() {
    this.isHovered = false;
    this.isCopied = false;
    this.barWidth = 720;
    this.copyTimer = null;
  }

  close() {
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
  }

  renderActionButton(t, id, iconName, label, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .tooltip(label)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(13));
  }

  usageButton(paneId, reading, t) {
    const label = reading?.label || "Usage";
    return Button.new("ph-usage-" + paneId)
      .tab_stop(true)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .h(22)
      .px(6)
      .rounded(5)
      .bg(t.background)
      .cursor_pointer()
      .text_size(PRIMARY)
      .font_medium()
      .text_color(reading?.warning ? t.blocked : t.foreground)
      .accessibility_label("Open Usage" + (reading ? " · " + label + " · " + reading.hint : ""))
      .tooltip([reading?.hint, "Open Usage"].filter(Boolean).join("\n"))
      .hover((style) => style.bg(t.hover).text_color(t.foreground))
      .focus((style) => style.border_2().border_color(t.accent))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run("layout.select", { stack: "panel-body", child: "orkest" });
        run("layout.show", { id: "panel" });
        run("orkest.usage");
      })
      .child(div().max_w(252).truncate().child(label));
  }

  renderEffortBadge(level, label, background, t) {
    if (!level) return div().text_size(PRIMARY).text_color(t.muted).child(label);
    const isMax = label === "max";
    const palette =
      contrastInk(channels(background)) === 0
        ? ["#00634d", "#154fa3", "#804200", "#a32648"]
        : ["#6ae1bd", "#80beff", "#ffc366", "#ff8f9c"];
    const ink = isMax ? "#211834" : palette[level - 1];
    const bars = h_flex()
      .items_end()
      .gap(1.5)
      .h(11)
      .children(
        [4, 6, 8, 10].map((height, index) =>
          div()
            .w(2)
            .h(height)
            .rounded(1)
            .bg(index < level ? ink : `${ink}38`),
        ),
      );
    return h_flex()
      .relative()
      .flex_none()
      .items_center()
      .justify_center()
      .h(20)
      .gap(5)
      .rounded(5)
      .tooltip(`Effort: ${label}`)
      .when(isMax, (el) =>
        el
          .w(58)
          .child(image("mods/orkest-pane/max-sheen.svg").absolute().top(0).left(0).w(58).h(20)),
      )
      .when(!isMax, (el) => el.px(6).border_1().border_color(`${ink}55`).bg(`${ink}18`))
      .child(bars)
      .child(div().text_size(PRIMARY).font_semibold().text_color(ink).child(label));
  }

  appendZoomPill(container, paneId, paneInfo, allPanes, t) {
    return container.child(
      h_flex()
        .id(`ph-zoomed-${paneId}`)
        .flex_none()
        .h(19)
        .px(6)
        .gap(4)
        .items_center()
        .rounded(5)
        .bg(`${t.accent}20`)
        .text_size(PRIMARY)
        .font_medium()
        .text_color(t.accent)
        .cursor_pointer()
        .hover((s) => s.bg(`${t.accent}32`))
        .tooltip("Show all panes")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("pane.zoom", { pane: paneId });
        })
        .child(svg("mods/pane/unzoom.svg").size(11))
        .child(`Zoomed · ${allPanes.filter((o) => o.tab === paneInfo.tab).length}`),
    );
  }

  appendHoverControls(container, paneId, paneInfo, t) {
    return container.child(
      h_flex()
        .flex_none()
        .items_center()
        .gap(2)
        .child(
          this.renderActionButton(t, `ph-r-${paneId}`, "split-right", "Split right", "pane.split", {
            direction: "right",
            pane: paneId,
          }),
        )
        .child(
          this.renderActionButton(t, `ph-d-${paneId}`, "split-down", "Split down", "pane.split", {
            direction: "down",
            pane: paneId,
          }),
        )
        .child(
          this.renderActionButton(
            t,
            `ph-z-${paneId}`,
            paneInfo.zoomed ? "unzoom" : "zoom",
            paneInfo.zoomed ? "Unzoom pane" : "Zoom pane",
            "pane.zoom",
            { pane: paneId },
          ),
        )
        .child(
          this.renderActionButton(t, `ph-x-${paneId}`, "close", "Close pane", "pane.close", {
            pane: paneId,
          }),
        ),
    );
  }

  renderPlainShellHeader(paneId, paneInfo, allPanes, t, background) {
    const fallbackTitle =
      paneInfo.title && paneInfo.title !== paneInfo.terminal && !/^t\d+$/u.test(paneInfo.title)
        ? paneInfo.title
        : null;
    const displayName =
      paneInfo.name ||
      ((paneInfo.program?.agent || paneInfo.program?.shell) && paneInfo.program.name) ||
      fallbackTitle ||
      paneInfo.program?.name ||
      "terminal";
    const pic = renderProgramIcon(paneInfo.program, 13, paneInfo.focused ? t.foreground : t.dim);
    const locationText = paneInfo.branch
      ? `${formatFolder(paneInfo.cwd)} · ${paneInfo.branch}`
      : formatFolder(paneInfo.cwd);

    return h_flex()
      .id(`pane-head-${paneId}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, (el) => el.bg(t.background))
      .text_size(PRIMARY)
      .on_hover((isHovered, cx) => {
        this.isHovered = isHovered;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: paneId }))
      .when(Boolean(pic), (el) =>
        el.child(
          div()
            .flex_none()
            .opacity(paneInfo.focused || background ? 1 : 0.6)
            .child(pic),
        ),
      )
      .child(
        div()
          .flex_none()
          .truncate()
          .max_w(220)
          .font_medium()
          .text_color(paneInfo.focused ? t.foreground : t.muted)
          .child(displayName),
      )
      .when(paneInfo.zoomed, (el) => this.appendZoomPill(el, paneId, paneInfo, allPanes, t))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(locationText))
      .when(this.isHovered, (el) => this.appendHoverControls(el, paneId, paneInfo, t));
  }

  render() {
    const paneId = props()?.pane;
    const allPanes = panes();
    const source = allPanes.find((item) => item.pane === paneId);
    const { paneInfo, liveTerm } = paneContext(source, focused(), terminals());
    if (!paneInfo) {
      return div();
    }

    const base = theme();
    const background = paneInfo.program_background;
    const t = base;

    const labels = liveTerm?.labels && typeof liveTerm.labels === "object" ? liveTerm.labels : {};

    const rawAgentName =
      typeof labels["orkest.agent"] === "string" ? labels["orkest.agent"].trim() : "";
    const isAgentPane = Boolean(
      rawAgentName || labels["orkest.session"] || paneInfo.program?.agent || paneInfo.status,
    );

    if (!isAgentPane) {
      return this.renderPlainShellHeader(
        paneId,
        paneInfo,
        allPanes,
        background ? programInk(base, background) : base,
        background,
      );
    }

    const telemetry = shared("orkest.telemetry") || {};
    const sessionKey =
      typeof labels["orkest.session"] === "string" ? labels["orkest.session"].trim() : "";
    // Short names can collide across spaces and machines.
    const sharedAgent =
      sessionKey && !paneInfo.terminal?.includes("/")
        ? telemetry?.agentsBySession?.[sessionKey]
        : null;

    const fullAgentName =
      rawAgentName || sharedAgent?.fullName || paneInfo.program?.name || "agent";
    const displayName =
      paneInfo.name || shortMartian(fullAgentName, paneInfo.program?.name || "agent");
    const rawRole =
      (typeof labels["orkest.role"] === "string" && labels["orkest.role"].trim()) ||
      sharedAgent?.role ||
      "";
    const rawModel =
      (typeof labels["orkest.model"] === "string" && labels["orkest.model"].trim()) ||
      sharedAgent?.modelShort ||
      "";
    const rawEffort =
      (typeof labels["orkest.effort"] === "string" && labels["orkest.effort"].trim()) ||
      sharedAgent?.effortLabel ||
      "";

    const identity = parseIdentity(fullAgentName, rawModel, rawEffort);
    const sigColor = t[martianColorKey(fullAgentName)] || t.accent;

    const rawStage =
      typeof labels["orkest.stage"] === "string" ? labels["orkest.stage"].trim() : "";
    const st = paneInfo.status === "error" ? "blocked" : paneInfo.status;
    const stage = resolveStage(rawStage, st);
    const field = (key) =>
      typeof labels["orkest." + key] === "string" ? labels["orkest." + key].trim() : "";
    const rawTask = field("task");
    const goal = field("goal");
    const planner = field("planner");
    const executor = field("executor");
    const repo = repoBasename(paneInfo.cwd);

    const cleanPaneTitle =
      paneInfo.title &&
      paneInfo.title !== paneInfo.terminal &&
      !/^t\d+$/u.test(paneInfo.title) &&
      !/^[^/\s]+@[^:\s]+:/u.test(paneInfo.title)
        ? paneInfo.title.replace(/\s*\|\s*[0-9a-f]{6,}[0-9a-f-….]*$/iu, "").trim()
        : "";
    const task = rawTask || cleanPaneTitle || goal || repo;
    const width = this.barWidth / (Number(settings().zoom) || 1);
    const available =
      width - (this.isHovered ? 94 : 0) - (paneInfo.zoomed && width >= 350 ? 96 : 0);
    const model = planner && executor ? planner + " → " + executor : identity.modelShort;
    const effort = identity.effortLabel || rawEffort;
    const state =
      { working: "Working", blocked: "Needs you", done: "Done", idle: "Idle" }[st] || "Unknown";
    const stateColor = st === "blocked" ? t.blocked : t.muted;
    const tint = paneInfo.focused ? sigColor : t.muted;
    const botTint = st === "blocked" ? t.blocked : tint;
    const details = [
      fullAgentName,
      state,
      rawRole,
      [model, effort].filter(Boolean).join(" · "),
      repo,
      stage,
      goal,
      task !== goal && task,
    ]
      .filter(Boolean)
      .join("\n");
    const harness = field("harness") || paneInfo.program?.key || sharedAgent?.harness || "";
    const reading = terminalUsage(
      telemetry,
      paneInfo.terminal,
      liveTerm,
      harness,
      model,
      planner && executor,
    );
    const isShowUsage = width >= 400;
    const taskWidth = width - (isShowUsage && reading?.label?.length > 20 ? 100 : 0);
    const links = taskLinks(rawTask, goal).slice(
      0,
      taskWidth >= 700 ? 2 : Number(taskWidth >= 360),
    );
    const showGoal = taskWidth >= 790 && goal && goal !== task && links.length === 0;
    const showStage =
      taskWidth >= 465 &&
      stage &&
      !["working", "complete", "done", "idle", "blocked"].includes(stage);
    const progIcon = renderProgramIcon(paneInfo.program, 14, t.dim);
    const headerBackground = paneInfo.focused ? t.raised : t.canvas;

    return v_flex()
      .id(`pane-head-${paneId}`)
      .size_full()
      .px(width < 420 ? 9 : 14)
      .justify_center()
      .gap(2)
      .border_l_4()
      .border_color(paneInfo.focused ? t.accent : t.border)
      .bg(headerBackground)
      .on_size_change(({ width }, cx) => {
        if (Math.abs(width - this.barWidth) < 4) return;
        this.barWidth = width;
        cx.notify();
      })
      .on_hover((isHovered, cx) => {
        this.isHovered = isHovered;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: paneId }))
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(8)
          .child(
            h_flex()
              .id(`ph-bot-${paneId}`)
              .flex_none()
              .h(25)
              .px(3)
              .gap(5)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .tooltip(
                rawAgentName ? `${rawAgentName} · click to copy` : `${displayName} · click to copy`,
              )
              .hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                cx.write_to_clipboard(rawAgentName || displayName);
                this.isCopied = true;
                this.copyTimer?.cancel?.();
                this.copyTimer = cx.timer.after(1200, (timerCx) => {
                  this.isCopied = false;
                  timerCx.notify();
                });
                cx.notify();
              })
              .child(svg(botIconPath(st, stage)).size(16).flex_none().text_color(botTint))
              .child(
                div()
                  .font_semibold()
                  .text_size(PRIMARY)
                  .text_color(paneInfo.focused ? t.foreground : t.muted)
                  .max_w(Math.min(168, Math.max(48, available * 0.29)))
                  .truncate()
                  .child(this.isCopied ? "Copied" : displayName),
              ),
          )

          .when(available >= 620 && Boolean(rawRole), (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(PRIMARY)
                .text_color(t.muted)
                .max_w(105)
                .px(5)
                .rounded(4)
                .border_1()
                .border_color(t.border)
                .truncate()
                .tooltip(rawRole)
                .child(rawRole),
            ),
          )
          .when(available >= 300 && Boolean(model || progIcon || effort), (el) =>
            el.child(
              h_flex()
                .min_w(0)
                .items_center()
                .gap(6)
                .tooltip([model, effort].filter(Boolean).join(" · "))
                .when(Boolean(progIcon), (inner) => inner.child(progIcon))
                .when(Boolean(model), (inner) =>
                  inner.child(
                    div()
                      .min_w(0)
                      .truncate()
                      .max_w(available * 0.34)
                      .font_medium()
                      .text_size(PRIMARY)
                      .text_color(t.dim)
                      .child(model),
                  ),
                )
                .when(available >= 390 && Boolean(effort), (inner) =>
                  inner.child(
                    this.renderEffortBadge(identity.effortLevel, effort, headerBackground, t),
                  ),
                ),
            ),
          )
          .child(div().flex_1())
          .when(available >= 530 && Boolean(repo) && task !== repo, (el) =>
            el.child(
              h_flex()
                .min_w(0)
                .items_center()
                .gap(4)
                .text_color(t.dim)
                .tooltip(paneInfo.cwd)
                .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none())
                .child(
                  div()
                    .min_w(0)
                    .max_w(available * 0.19)
                    .truncate()
                    .text_size(PRIMARY)
                    .child(repo),
                ),
            ),
          )
          .when(paneInfo.zoomed && width >= 350, (el) =>
            this.appendZoomPill(el, paneId, paneInfo, allPanes, t),
          )
          .when(available >= 135, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(6)
                .items_center()
                .text_size(PRIMARY)
                .when(st === "blocked", (el) => el.font_semibold())
                .text_color(stateColor)
                .accessibility_label(state)
                .when(st === "blocked", (el) =>
                  el.child(svg("mods/orkest/bot-alert.svg").size(14).text_color(stateColor)),
                )
                .when(st !== "blocked", (el) =>
                  el.child(div().size(6).rounded_full().bg(stateColor)),
                )
                .tooltip(state)
                .when(available >= 205, (line) => line.child(state)),
            ),
          )
          .when(this.isHovered, (el) => this.appendHoverControls(el, paneId, paneInfo, t)),
      )
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(8)
          .tooltip(details)
          .when(Boolean(showStage), (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(PRIMARY)
                .font_semibold()
                .text_color(t.accent)
                .max_w(width * 0.2)
                .truncate()
                .child(stage[0].toUpperCase() + stage.slice(1)),
            ),
          )
          .when(Boolean(showGoal), (el) =>
            el
              .child(
                div()
                  .min_w(0)
                  .max_w(width * 0.25)
                  .truncate()
                  .text_size(PRIMARY)
                  .text_color(t.muted)
                  .child(goal),
              )
              .child(div().text_size(PRIMARY).text_color(t.dim).child("›")),
          )
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(PRIMARY)
              .font_medium()
              .text_color(t.foreground)
              .child(taskCaption(task, links)),
          )
          .children(
            links.map(({ url, label }) =>
              Button.new("task-link-" + paneId + "-" + url)
                .tab_stop(true)
                .flex_none()
                .flex()
                .items_center()
                .h(22)
                .max_w(125)
                .px(6)
                .rounded(5)
                .bg(t.background)
                .text_size(PRIMARY)
                .font_semibold()
                .text_color(t.working)
                .cursor_pointer()
                .accessibility_label("Open " + label)
                .tooltip(url)
                .hover((style) => style.text_color(t.accent))
                .focus((style) => style.border_2().border_color(t.accent))
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  cx.open_url(url);
                })
                .child(
                  div()
                    .truncate()
                    .child(label + " ↗"),
                ),
            ),
          )
          .when(isShowUsage, (line) => line.child(this.usageButton(paneId, reading, t))),
      );
  }
}

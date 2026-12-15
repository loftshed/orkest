// Low-key graphical GPUI Agent Bar (`orkest-pane`) for Herdr Desktop (`layouts/orkest.json`).
// Two rows keep the current task visible as pane width changes.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { h_flex, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import {
  checking,
  exec,
  window as herdrWindow,
  home,
  panes,
  props,
  run,
  settings,
  shared,
  terminals,
  theme,
} from "herdr";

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

function resolveStage(rawStage, liveStatus) {
  const clean = typeof rawStage === "string" ? rawStage.trim().toLowerCase() : "";
  if (
    liveStatus === "working" &&
    (!clean || ["complete", "completed", "done", "idle", "finished"].includes(clean))
  ) {
    return "working";
  }
  if (liveStatus === "blocked") return "blocked";
  return clean;
}

function botIconPath(liveStatus, stage) {
  if (liveStatus === "blocked" || stage === "blocked") return "mods/orkest/bot-alert.svg";
  if (liveStatus === "working" || ["working", "testing", "review", "planning"].includes(stage)) {
    return "mods/orkest/bot-working.svg";
  }
  return "mods/orkest/bot-idle.svg";
}

function programInk(baseTheme, background) {
  const rgb = [1, 3, 5].map((idx) => Number.parseInt(background.slice(idx, idx + 2), 16));
  const toLinear = (channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
  const blackContrast = (light + 0.05) / 0.05;
  const whiteContrast = 1.05 / (light + 0.05);
  const ink = blackContrast >= whiteContrast ? 0 : 255;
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
    this.usageKey = "";
    this.usage = null;
    this.usageTimer = null;

    this.isHovered = false;
    this.isCopied = false;
    this.barWidth = 720;
    this.copyTimer = null;
  }

  close() {
    this.usageKey = "";
    this.usageTimer?.cancel?.();
    this.copyTimer?.cancel?.();
    this.copyTimer = null;
  }

  watchUsage(cx, session, terminal, model) {
    if (checking()) return;
    const key = session && terminal ? JSON.stringify([session, terminal, model]) : "";
    if (key === this.usageKey) return;
    this.usageTimer?.cancel?.();
    this.usageKey = key;
    this.usage = null;
    if (!key) return;
    const read = (timerCx) => {
      if (herdrWindow()?.visible === false || key !== this.usageKey) return;
      timerCx.spawn(async (asyncCx) => {
        let reading = null;
        try {
          const result = await exec(
            home() + "/.cache/orchestrate/bin/ork-fast",
            ["desktop-usage", session, terminal, model],
            { timeout: 2000 },
          );
          if (result.code === 0) reading = JSON.parse(result.stdout);
        } catch {
          /* Keep other pane controls available without a local cache. */
        }
        if (key !== this.usageKey) return;
        this.usage = reading;
        asyncCx.notify();
      });
    };
    read(cx);
    this.usageTimer = cx.timer.every(45_000, read);
  }

  renderUsage(t, width) {
    const reading = this.usage;
    const age = reading?.at ? Math.max(0, Math.floor((Date.now() - reading.at) / 60_000)) : null;
    const isExpired = age !== null && age >= 60;
    const stale = reading?.stale || isExpired;
    const windows = ["5h", "7d"].filter((key) => !isExpired && Number.isFinite(reading?.[key]));
    const credit = !isExpired && reading?.credit;
    const isEmpty = !credit && windows.length === 0;
    const values = windows.map((key) => key + " " + reading[key] + "%");
    const detail = isEmpty
      ? "No matching recent reading · Refresh in Usage"
      : [
          credit || values.join(" · "),
          "remaining",
          stale && "stale",
          age === 0 ? "just now" : age + "m ago",
        ]
          .filter(Boolean)
          .join(" · ");
    const isCompact = width < 520;
    const shown = isCompact ? windows.slice(-1) : windows;
    return h_flex()
      .flex_none()
      .gap(7)
      .items_center()
      .px(8)
      .h(23)
      .rounded(6)
      .bg(t.background)
      .tooltip(detail)
      .when(isEmpty, (el) => el.child(div().text_size(12).text_color(t.dim).child("Usage —")))
      .when(!isEmpty && stale, (el) =>
        el.child(div().text_size(12).text_color(t.accent).child("Stale")),
      )
      .when(Boolean(credit), (el) =>
        el.child(div().font_semibold().text_size(13).text_color(t.foreground).child(credit)),
      )
      .children(
        shown.map((key) => {
          const pct = reading[key];
          const color = pct <= 15 ? t.blocked : t.done;
          return h_flex()
            .items_center()
            .gap(5)
            .child(div().text_size(12).text_color(t.muted).child(key))
            .when(width >= 740, (inner) =>
              inner.child(
                div()
                  .w(32)
                  .h(5)
                  .rounded(3)
                  .bg(t.raised)
                  .when(pct > 0, (track) =>
                    track.child(
                      div()
                        .h(5)
                        .w(Math.max(2, Math.round(pct * 0.32)))
                        .rounded(3)
                        .bg(color),
                    ),
                  ),
              ),
            )
            .child(
              div()
                .font_semibold()
                .text_size(13)
                .text_color(pct <= 15 ? t.blocked : t.foreground)
                .child(pct + "%"),
            );
        }),
      )
      .when(!isEmpty, (el) => el.child(div().text_size(12).text_color(t.muted).child("left")));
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

  renderEffortBars(level, label, isFocused, t) {
    if (!level) return div();
    const heights = [4, 6, 8, 10];
    const litColor = isFocused ? t.muted : t.dim;
    return h_flex()
      .items_end()
      .gap(1.5)
      .h(11)
      .when(Boolean(label), (el) => el.tooltip(`Effort: ${label}`))
      .children(
        heights.map((barH, idx) =>
          div()
            .w(2)
            .h(barH)
            .rounded(1)
            .bg(idx < level ? litColor : `${t.muted}28`),
        ),
      );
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
        .text_size(10.5)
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
      .text_size(12)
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

  render(cx) {
    const paneId = props()?.pane;
    const allPanes = panes();
    const paneInfo = allPanes.find((item) => item.pane === paneId);
    if (!paneInfo) {
      this.watchUsage(cx, "");
      return div();
    }

    const base = theme();
    const background = paneInfo.program_background;
    const t = base;

    const liveTerm = paneInfo.terminal
      ? terminals().find((item) => item.address === paneInfo.terminal)
      : null;
    const labels = liveTerm?.labels && typeof liveTerm.labels === "object" ? liveTerm.labels : {};

    const rawAgentName =
      typeof labels["orkest.agent"] === "string" ? labels["orkest.agent"].trim() : "";
    const isAgentPane = Boolean(
      rawAgentName || labels["orkest.session"] || paneInfo.program?.agent || paneInfo.status,
    );

    if (!isAgentPane) {
      this.watchUsage(cx, "");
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
    const shortGuess = shortMartian(rawAgentName, "");
    const sharedAgent =
      (sessionKey && telemetry?.agentsBySession?.[sessionKey]) ||
      (shortGuess && telemetry?.agentsByShort?.[shortGuess]) ||
      null;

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
    const stage = resolveStage(rawStage, paneInfo.status);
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
    const available = width - (this.isHovered ? 94 : 0) - (paneInfo.zoomed ? 88 : 0);
    const model = planner && executor ? planner + " → " + executor : identity.modelShort;
    this.watchUsage(cx, sessionKey, paneInfo.terminal, rawModel || model);
    const effort = identity.effortLabel || rawEffort;
    const st = paneInfo.status;
    const state =
      { working: "Working", blocked: "Needs you", done: "Done", idle: "Idle" }[st] || "Unknown";
    const stateColor = t[st] || t.muted;
    const botTint = paneInfo.focused ? sigColor : t.muted;
    const details = [
      fullAgentName,
      rawRole,
      [model, effort].filter(Boolean).join(" · "),
      repo,
      stage,
      goal,
      task !== goal && task,
    ]
      .filter(Boolean)
      .join("\n");
    const showGoal = width >= 790 && goal && goal !== task;
    const showStage =
      width >= 465 && stage && !["working", "complete", "done", "idle", "blocked"].includes(stage);
    const progIcon = renderProgramIcon(paneInfo.program, 16, t.muted);

    return v_flex()
      .id(`pane-head-${paneId}`)
      .size_full()
      .px(width < 420 ? 9 : 14)
      .justify_center()
      .gap(3)
      .border_l_4()
      .border_color(paneInfo.focused ? sigColor : t.border)
      .bg(paneInfo.focused ? t.raised : t.canvas)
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
              .child(svg(botIconPath(st, stage)).size(17).flex_none().text_color(botTint))
              .child(
                div()
                  .font_semibold()
                  .text_size(16)
                  .text_color(paneInfo.focused ? t.foreground : t.muted)
                  .max_w(Math.min(168, Math.max(48, available * 0.29)))
                  .truncate()
                  .child(this.isCopied ? "Copied" : displayName),
              ),
          )

          .when(available >= 720 && Boolean(rawRole), (el) =>
            el.child(div().text_size(12).text_color(t.muted).max_w(95).truncate().child(rawRole)),
          )
          .when(available >= 320 && Boolean(model || progIcon), (el) =>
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
                      .text_size(14)
                      .text_color(t.foreground)
                      .child(model),
                  ),
                )
                .when(available >= 440 && Boolean(effort), (inner) =>
                  inner
                    .child(this.renderEffortBars(identity.effortLevel, effort, paneInfo.focused, t))
                    .child(div().text_size(13).text_color(t.muted).child(effort)),
                ),
            ),
          )
          .when(available >= 530 && Boolean(repo), (el) =>
            el.child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(14)
                .text_color(t.dim)
                .tooltip(paneInfo.cwd)
                .child("·  " + repo),
            ),
          )
          .when(available < 530 || !repo, (el) => el.child(div().flex_1()))
          .when(paneInfo.zoomed && width >= 350, (el) =>
            this.appendZoomPill(el, paneId, paneInfo, allPanes, t),
          )
          .when(available >= 205, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(6)
                .items_center()
                .text_size(14)
                .font_semibold()
                .text_color(stateColor)
                .child(div().size(7).rounded_full().bg(stateColor))
                .child(state),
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
                .text_size(12)
                .font_semibold()
                .text_color(t.accent)
                .child(stage.toUpperCase()),
            ),
          )
          .when(Boolean(showGoal), (el) =>
            el
              .child(
                div()
                  .min_w(0)
                  .max_w(width * 0.25)
                  .truncate()
                  .text_size(14)
                  .text_color(t.muted)
                  .child(goal),
              )
              .child(div().text_color(t.dim).child("›")),
          )
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(15)
              .font_medium()
              .text_color(t.foreground)
              .child(task),
          )
          .when(width >= 280, (el) => el.child(this.renderUsage(t, width))),
      );
  }
}

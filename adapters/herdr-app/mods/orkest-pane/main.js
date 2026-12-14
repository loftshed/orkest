// Low-key graphical GPUI Agent Bar (`orkest-pane`) for Herdr Desktop (`layouts/orkest.json`).
// Quiet, borderless 34px strip with subtle Martian bot glyph, monochrome 4-bar effort pips,
// calm task summary, and a thin graphical 7d quota fuel bar that only highlights when low.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { h_flex, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import { home, panes, props, run, settings, shared, terminals, theme } from "herdr";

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

  if (!effortKey && model) {
    const suffix =
      /(?:[\s([](none|minimal|low|medium|high|xhigh|max|ultra|persistent)[)\]]?|-(none|minimal|low|medium|high|xhigh|max|ultra|persistent))\s*$/iu.exec(
        model,
      );
    if (suffix) {
      effortKey = (suffix[1] || suffix[2] || "").toLowerCase();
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
    .replace(/-\d{8}$/u, "")
    .slice(0, 20);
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

  renderQuotaGauge(paneId, quota, t, isCompact) {
    if (!quota) return div();
    const rawFont = settings()?.font_family;
    const monoFont = typeof rawFont === "string" && rawFont.trim() ? rawFont.trim() : "";

    if (quota.isCredits && quota.creditsCompact) {
      return h_flex()
        .id(`ph-quota-${paneId}`)
        .flex_none()
        .px(5)
        .h(20)
        .gap(4)
        .items_center()
        .rounded(4)
        .cursor_pointer()
        .tooltip(
          `${quota.label || "Credits"}: ${quota.creditsText || quota.creditsCompact} remaining`,
        )
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("layout.select", { stack: "panel-body", child: "orkest" });
          run("layout.show", { id: "panel" });
          run("orkest.quota");
        })
        .child(
          div()
            .text_size(10)
            .text_color(t.dim)
            .when(Boolean(monoFont), (el) => el.font_family(monoFont))
            .child(`${quota.short || "OR"} ${quota.creditsCompact}`),
        );
    }

    if (typeof quota.pct !== "number") return div();
    const pct = Math.max(0, Math.min(100, Math.round(quota.pct)));
    let barColor = `${t.foreground}62`;
    if (pct <= 15) barColor = t.blocked;
    else if (pct <= 30) barColor = t.working;

    const trackWidth = isCompact ? 30 : 44;
    const fillPx = pct === 0 ? 0 : Math.max(2, Math.round((trackWidth * pct) / 100));
    const hasPace = typeof quota.pacePct === "number";
    const pacePx = hasPace
      ? Math.min(trackWidth - 1, Math.max(0, Math.round((trackWidth * quota.pacePct) / 100)))
      : 0;
    const hasActiveBurst = typeof quota.fiveHour === "number" && quota.fiveHour < 96;
    const burstFillPx = hasActiveBurst
      ? Math.max(2, Math.round((trackWidth * Math.max(0, Math.min(100, quota.fiveHour))) / 100))
      : 0;

    const tipParts = [quota.label, `7d: ${pct}% left`].filter(Boolean);
    if (typeof quota.surplusPts === "number") {
      const sign = quota.surplusPts >= 0 ? "+" : "";
      tipParts.push(`${sign}${quota.surplusPts} vs even pace`);
    }
    if (quota.reset) tipParts.push(`resets ${quota.reset}`);
    if (typeof quota.fiveHour === "number") tipParts.push(`5h: ${quota.fiveHour}% left`);

    return h_flex()
      .id(`ph-quota-${paneId}`)
      .flex_none()
      .px(5)
      .h(20)
      .gap(6)
      .items_center()
      .rounded(4)
      .cursor_pointer()
      .tooltip(tipParts.join(" · "))
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run("layout.select", { stack: "panel-body", child: "orkest" });
        run("layout.show", { id: "panel" });
        run("orkest.quota");
      })
      .when(!isCompact, (el) =>
        el.child(
          div()
            .text_size(9.5)
            .text_color(t.dim)
            .when(Boolean(monoFont), (inner) => inner.font_family(monoFont))
            .child("7d"),
        ),
      )
      .child(
        v_flex()
          .gap(2)
          .justify_center()
          .child(
            div()
              .relative()
              .w(trackWidth)
              .h(4)
              .rounded(2)
              .bg(`${t.foreground}14`)
              .child(div().h_full().w(fillPx).rounded(2).bg(barColor))
              .child(
                div()
                  .absolute()
                  .top(0)
                  .left(Math.round(trackWidth * 0.5))
                  .w(1)
                  .h_full()
                  .bg(`${t.background}58`),
              )
              .when(hasPace, (el) =>
                el.child(
                  div()
                    .absolute()
                    .top(-1)
                    .left(pacePx)
                    .w(1.5)
                    .h(6)
                    .rounded(1)
                    .bg(`${t.foreground}88`),
                ),
              ),
          )
          .when(hasActiveBurst, (el) =>
            el.child(
              div()
                .w(trackWidth)
                .h(2)
                .rounded(1)
                .bg(`${t.foreground}10`)
                .overflow_hidden()
                .child(
                  div()
                    .h_full()
                    .w(burstFillPx)
                    .rounded(1)
                    .bg(quota.fiveHour <= 20 ? t.working : `${t.muted}88`),
                ),
            ),
          ),
      )
      .child(
        div()
          .text_size(10.5)
          .text_color(pct <= 15 ? t.blocked : t.dim)
          .when(Boolean(monoFont), (el) => el.font_family(monoFont))
          .child(`${pct}%`),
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

  render() {
    const paneId = props()?.pane;
    const allPanes = panes();
    const paneInfo = allPanes.find((item) => item.pane === paneId);
    if (!paneInfo) return div();

    const base = theme();
    const background = paneInfo.program_background;
    const t = background ? programInk(base, background) : base;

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
      return this.renderPlainShellHeader(paneId, paneInfo, allPanes, t, background);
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
    const rawTask = typeof labels["orkest.task"] === "string" ? labels["orkest.task"].trim() : "";
    const cleanPaneTitle =
      paneInfo.title &&
      paneInfo.title !== paneInfo.terminal &&
      !/^t\d+$/u.test(paneInfo.title) &&
      !/^[^/\s]+@[^:\s]+:/u.test(paneInfo.title)
        ? paneInfo.title.replace(/\s*\|\s*[0-9a-f]{6,}[0-9a-f-….]*$/iu, "").trim()
        : "";
    const taskBody = rawTask || cleanPaneTitle || repoBasename(paneInfo.cwd);
    const subtitle =
      stage && !["working", "complete", "done", "idle"].includes(stage)
        ? `${stage} · ${taskBody}`
        : taskBody;

    const harnessKey = (
      (typeof labels["orkest.harness"] === "string" && labels["orkest.harness"].trim()) ||
      paneInfo.program?.key ||
      ""
    ).toLowerCase();
    const isAgyClaudePool =
      ["agy", "antigravity", "gemini"].includes(harnessKey) &&
      /claude|gpt|sonnet|opus|haiku/iu.test(`${rawModel} ${fullAgentName}`);
    const quota =
      (isAgyClaudePool && telemetry?.quotaByHarness?.["agy:claude"]) ||
      telemetry?.quotaByHarness?.[harnessKey] ||
      null;

    const zoom = Number(settings().zoom) || 1;
    const widthLogical = this.barWidth / zoom;
    const isMedium = widthLogical >= 430;
    const isWide = widthLogical >= 560;

    const progIcon = renderProgramIcon(paneInfo.program, 12, t.dim);
    const st = paneInfo.status;
    const botTint = paneInfo.focused ? sigColor : t.muted;

    return h_flex()
      .id(`pane-head-${paneId}`)
      .size_full()
      .px(14)
      .gap(7)
      .items_center()
      .when(!background, (el) => el.bg(t.background))
      .text_size(12)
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
          .id(`ph-bot-${paneId}`)
          .flex_none()
          .h(22)
          .px(4)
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
          .child(svg(botIconPath(st, stage)).size(13).flex_none().text_color(botTint))
          .child(
            div()
              .font_medium()
              .text_size(12.5)
              .text_color(paneInfo.focused ? t.foreground : t.muted)
              .max_w(130)
              .truncate()
              .child(this.isCopied ? "Copied" : displayName),
          ),
      )
      .when(Boolean(rawRole), (el) =>
        el.child(
          div()
            .flex_none()
            .px(5)
            .h(17)
            .flex()
            .items_center()
            .rounded(4)
            .bg(t.raised)
            .text_size(10)
            .text_color(t.dim)
            .child(rawRole),
        ),
      )
      .when(isMedium && Boolean(progIcon || identity.modelShort || identity.effortLevel), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .items_center()
            .gap(4)
            .when(Boolean(progIcon), (inner) =>
              inner.child(div().flex_none().opacity(0.75).child(progIcon)),
            )
            .when(isWide && Boolean(identity.modelShort), (inner) =>
              inner.child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .max_w(105)
                  .truncate()
                  .child(identity.modelShort),
              ),
            )
            .when(identity.effortLevel > 0, (inner) =>
              inner.child(
                this.renderEffortBars(
                  identity.effortLevel,
                  identity.effortLabel,
                  paneInfo.focused,
                  t,
                ),
              ),
            ),
        ),
      )
      .when(paneInfo.zoomed, (el) => this.appendZoomPill(el, paneId, paneInfo, allPanes, t))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(subtitle))
      .when(!this.isHovered, (el) => el.child(this.renderQuotaGauge(paneId, quota, t, !isWide)))
      .when(st === "working", (el) =>
        el.child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(11)
            .flex_none()
            .text_color(t.working)
            .spin(900),
        ),
      )
      .when(st === "blocked", (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(5)
            .bg(`${t.blocked}26`)
            .text_size(10.5)
            .font_semibold()
            .text_color(t.blocked)
            .child("Needs you"),
        ),
      )
      .when(st === "done", (el) => el.child(div().size(6).flex_none().rounded_full().bg(t.done)))
      .when(this.isHovered, (el) => this.appendHoverControls(el, paneId, paneInfo, t));
  }
}

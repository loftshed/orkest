// Orkest pane header mod (`orkest-pane`) for Herdr Desktop (`layouts/orkest.json`).
// Displays Orkest Martian short name, role pill, and live `stage · task` from `hc` labels while
// preserving 100% native Herdr pane header behavior for regular shells and tools.

import { h_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import { home, panes, props, run, terminals, theme } from "herdr";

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

function shortMartian(fullName, fallback) {
  if (typeof fullName !== "string" || !fullName.trim()) return fallback;
  const trimmed = fullName.trim();
  return trimmed.split("-", 1)[0] || trimmed;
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
  }

  renderActionButton(t, id, iconName, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${iconName}.svg`).size(14));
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
    const rawRole = typeof labels["orkest.role"] === "string" ? labels["orkest.role"].trim() : "";
    const rawStage =
      typeof labels["orkest.stage"] === "string" ? labels["orkest.stage"].trim() : "";
    const rawTask = typeof labels["orkest.task"] === "string" ? labels["orkest.task"].trim() : "";

    const fallbackTitle =
      paneInfo.title && paneInfo.title !== paneInfo.terminal && !/^t\d+$/u.test(paneInfo.title)
        ? paneInfo.title
        : null;
    const defaultName =
      paneInfo.name ||
      ((paneInfo.program?.agent || paneInfo.program?.shell) && paneInfo.program.name) ||
      fallbackTitle ||
      paneInfo.program?.name ||
      "terminal";
    const displayName =
      !paneInfo.name && rawAgentName ? shortMartian(rawAgentName, defaultName) : defaultName;

    const orkestProgress = [rawStage, rawTask].filter(Boolean).join(" · ");
    const locationText = paneInfo.branch
      ? `${formatFolder(paneInfo.cwd)} · ${paneInfo.branch}`
      : formatFolder(paneInfo.cwd);

    const pic = renderProgramIcon(paneInfo.program, 14, paneInfo.focused ? t.foreground : t.dim);
    const st = paneInfo.status;

    return h_flex()
      .id(`pane-head-${paneId}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, (el) => el.bg(t.background))
      .text_size(12.5)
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
          .when(Boolean(rawAgentName), (el) => el.tooltip(rawAgentName))
          .child(displayName),
      )
      .when(Boolean(rawRole), (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(5)
            .bg(t.raised)
            .text_size(10.5)
            .font_medium()
            .text_color(t.muted)
            .child(rawRole),
        ),
      )
      .when(paneInfo.zoomed, (el) =>
        el.child(
          h_flex()
            .id(`ph-zoomed-${paneId}`)
            .flex_none()
            .h(20)
            .px(7)
            .gap(5)
            .items_center()
            .rounded(6)
            .bg(`${t.accent}24`)
            .text_size(11)
            .font_medium()
            .text_color(t.accent)
            .cursor_pointer()
            .hover((s) => s.bg(`${t.accent}38`))
            .tooltip("Show all panes")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              run("pane.zoom", { pane: paneId });
            })
            .child(svg("mods/pane/unzoom.svg").size(12))
            .child(`Zoomed · ${allPanes.filter((o) => o.tab === paneInfo.tab).length} panes`),
        ),
      )
      .when(Boolean(orkestProgress), (el) =>
        el.child(
          div()
            .flex_initial()
            .min_w(0)
            .max_w(260)
            .truncate()
            .text_color(t.muted)
            .child(orkestProgress),
        ),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_color(t.dim)
          .child(orkestProgress && locationText ? `· ${locationText}` : locationText),
      )
      .when(st === "working", (el) =>
        el.child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(12)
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
      .when(st === "done", (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.isHovered, (el) =>
        el
          .child(
            this.renderActionButton(t, `ph-r-${paneId}`, "split-right", "pane.split", {
              direction: "right",
              pane: paneId,
            }),
          )
          .child(
            this.renderActionButton(t, `ph-d-${paneId}`, "split-down", "pane.split", {
              direction: "down",
              pane: paneId,
            }),
          )
          .child(
            this.renderActionButton(
              t,
              `ph-z-${paneId}`,
              paneInfo.zoomed ? "unzoom" : "zoom",
              "pane.zoom",
              { pane: paneId },
            ),
          )
          .child(
            this.renderActionButton(t, `ph-x-${paneId}`, "close", "pane.close", { pane: paneId }),
          ),
      );
  }
}

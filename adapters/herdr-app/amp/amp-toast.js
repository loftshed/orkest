// How notifications look. Anything can post one with notify({ title, body,
// level, icon, action }); replace this mod to restyle them all. Click to
// run its action (e.g. go to the agent) and dismiss it.
// Layout-aware: renders the Winamp instrument-panel toast when an AMP layout/theme
// is active, and falls back to the stock Herdr toast on all other layouts.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { h_flex, v_flex } from "gpui-base";
import { Background, div, image, PathBuilder, View } from "gpui-kit";
import { closeOverlay, layout, props, run, settings, shared, theme } from "herdr";

function ampThemeKey(t, cfg) {
  const raw = cfg?.font_family || cfg?.font;
  const mono = typeof raw === "string" && raw.trim() ? raw.trim() : "JetBrains Mono";
  const phosphor = typeof shared("amp.phosphor") === "string" ? shared("amp.phosphor") : "default";
  return [
    t?.chrome,
    t?.surface,
    t?.canvas,
    t?.raised,
    t?.border,
    t?.input,
    t?.working,
    t?.accent,
    t?.done,
    t?.blocked,
    t?.muted,
    t?.foreground,
    t?.selected,
    mono,
    phosphor,
  ].join("|");
}

function ampMonoFont(cfg) {
  const live = shared("amp.theme");
  const raw = cfg?.font_family || cfg?.font;
  const fallback = typeof raw === "string" && raw.trim() ? raw.trim() : "JetBrains Mono";
  return live?.mono && live.themeKey?.includes(`|${fallback}|`) ? live.mono : fallback;
}

function ampPalette(t) {
  const live = shared("amp.theme");
  if (live?.palette && live.themeKey === ampThemeKey(t, settings())) return live.palette;
  const bg = t.chrome || "#1b2029";
  const surf = t.surface || "#202631";
  const bdr = t.border || "#2e3746";
  const lcd = t.input || "#090c0f";
  const base = {
    isLight: false,
    faceFocusTop: surf,
    faceFocusBot: bg,
    sheenFocus: bdr,
    countBg: lcd,
    countBorder: bdr,
  };
  return new Proxy(base, { get: (obj, prop) => (Object.hasOwn(obj, prop) ? obj[prop] : bdr) });
}

const DOT = { error: "blocked", warning: "working", success: "done", info: "accent" };
const LEVEL_TAG = { error: "ALERT", warning: "NOTICE", success: "DONE", info: "INFO" };

const TOAST_RECT = PathBuilder.fill()
  .move_to("0%", "0%")
  .line_to("100%", "0%")
  .line_to("100%", "100%")
  .line_to("0%", "100%")
  .close()
  .build();

function isAmpActive() {
  const root = layout();
  if (!root || typeof root !== "object") return false;
  const th =
    typeof root.theme === "string" ? root.theme : root.theme?.dark || root.theme?.light || "";
  if (typeof th === "string" && th.startsWith("winamp-")) return true;
  const hasAmp = (node) => {
    if (!node || typeof node !== "object") return false;
    if (typeof node.mod === "string" && node.mod.startsWith("amp-")) return true;
    if (
      typeof node.content?.pane?.header?.mod === "string" &&
      node.content.pane.header.mod.startsWith("amp-")
    ) {
      return true;
    }
    return Array.isArray(node.children) && node.children.some(hasAmp);
  };
  return hasAmp(root);
}

export default class Toast extends View {
  renderAmp(t, p, login, command) {
    const pal = ampPalette(t);
    const mono = ampMonoFont(settings());
    const etched = (el) => (mono ? el.font_family(mono) : el);
    const levelColor = t[DOT[p.level] ?? "accent"] ?? t.accent;
    const levelTag = LEVEL_TAG[p.level] ?? "INFO";
    const text = (value) =>
      p.fitHeight
        ? div().whitespace_normal().child(value)
        : div()
            .truncate()
            .child(typeof value === "string" ? value.split("\n", 1)[0] : value);

    let indicator = div().size(6).rounded_full().flex_none().bg(levelColor);
    if (p.level === "error") {
      indicator = indicator.loop("opacity", {
        from: 0.35,
        to: 1,
        period: 850,
        easing: "ease-in-out",
      });
    }

    return div()
      .id("toast")
      .relative()
      .font_family(mono)
      .when(p.fitHeight, (el) => el.w_full().min_h(62).flex_none())
      .when(!p.fitHeight, (el) => el.size_full())
      .border_l_3()
      .border_color(levelColor)
      .cursor_pointer()
      .on_click(() => {
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        closeOverlay(p.overlay);
      })
      .child(
        globalThis.window
          .paint_path(
            TOAST_RECT,
            Background.linear_gradient(180, pal.faceFocusTop, pal.faceFocusBot),
          )
          .absolute()
          .top(0)
          .left(0)
          .size_full(),
      )
      .child(div().absolute().top(0).left(0).right(0).h(1).bg(pal.sheenFocus))
      .child(
        h_flex()
          .id("toast-inner")
          .when(p.fitHeight, (el) => el.w_full().min_h(62).py(10))
          .when(!p.fitHeight, (el) => el.size_full())
          .px(12)
          .gap(10)
          .items_center()
          .hover((s) => s.bg(t.hover))
          .child(
            h_flex()
              .w(18)
              .h(18)
              .flex_none()
              .items_center()
              .justify_center()
              .child(p.icon ? image(p.icon).w(16).h(16).flex_none() : indicator),
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(3)
              .overflow_hidden()
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .gap(8)
                  .child(
                    etched(
                      text(login ? `${login[1]} needs a login: run` : (p.title ?? ""))
                        .flex_1()
                        .min_w(0)
                        .font_bold()
                        .text_size(11.5)
                        .text_color(t.foreground),
                    ),
                  )
                  .child(
                    etched(
                      div()
                        .flex_none()
                        .text_size(9)
                        .font_semibold()
                        .text_color(levelColor)
                        .child(p.action?.name ? `${levelTag} ↗` : levelTag),
                    ),
                  ),
              )
              .when(!login && Boolean(p.body), (el) =>
                el.child(etched(text(p.body).text_size(10.5).text_color(t.muted))),
              )
              .when(Boolean(login), (el) =>
                el.child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(
                      etched(
                        div()
                          .flex_1()
                          .min_w(0)
                          .px(6)
                          .py(2)
                          .rounded(2)
                          .bg(pal.lcdBg)
                          .border_1()
                          .border_color(pal.countBorder)
                          .truncate()
                          .tooltip(command)
                          .text_size(10)
                          .text_color(pal.lcdInkFocus)
                          .child(command),
                      ),
                    )
                    .child(
                      etched(
                        div()
                          .id("toast-login-copy")
                          .flex_none()
                          .px(6)
                          .py(2)
                          .rounded(2)
                          .bg(pal.switchBg)
                          .border_1()
                          .border_color(pal.switchBorder)
                          .text_size(9.5)
                          .font_semibold()
                          .text_color(t.foreground)
                          .cursor_pointer()
                          .hover((s) => s.bg(t.hover).border_color(pal.rowHoverBorder))
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            cx.write_to_clipboard(command);
                            this.copied = true;
                            cx.notify();
                          })
                          .child(this.copied ? "COPIED" : "COPY"),
                      ),
                    ),
                ),
              ),
          ),
      );
  }

  render() {
    const t = theme();
    const p = props() ?? {};
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(
      p.body ?? "",
    );
    const command = login ? `hc machine login ${login[1]}` : null;
    if (isAmpActive()) {
      return this.renderAmp(t, p, login, command);
    }
    const text = (value) =>
      p.fitHeight
        ? div().child(value)
        : div()
            .truncate()
            .child(typeof value === "string" ? value.split("\n", 1)[0] : value);
    return h_flex()
      .id("toast")
      .when(p.fitHeight, (el) => el.w_full().min_h(70).flex_none().py(12))
      .when(!p.fitHeight, (el) => el.size_full())
      .px(18)
      .gap(12)
      .items_center()
      .bg(t.popover)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => {
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        closeOverlay(p.overlay);
      })
      .child(
        p.icon
          ? image(p.icon).w(18).h(18).flex_none()
          : div()
              .size(8)
              .rounded(4)
              .flex_none()
              .bg(t[DOT[p.level] ?? "accent"]),
      )
      .child(
        v_flex()
          .flex_1()
          .overflow_hidden()
          .child(
            text(login ? `${login[1]} needs a login: run` : (p.title ?? ""))
              .font_semibold()
              .text_size(13)
              .text_color(t.foreground),
          )
          .when(!login && Boolean(p.body), (el) =>
            el.child(text(p.body).text_size(12).text_color(t.muted)),
          )
          .when(Boolean(login), (el) =>
            el.child(
              h_flex()
                .gap(8)
                .items_center()
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .tooltip(command)
                    .text_size(12)
                    .text_color(t.muted)
                    .child(command),
                )
                .child(
                  div()
                    .id("toast-login-copy")
                    .flex_none()
                    .px(6)
                    .py(3)
                    .rounded(4)
                    .bg(t.raised)
                    .text_size(12)
                    .text_color(t.foreground)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      cx.write_to_clipboard(command);
                      this.copied = true;
                      cx.notify();
                    })
                    .child(this.copied ? "Copied" : "Copy"),
                ),
            ),
          ),
      );
  }
}

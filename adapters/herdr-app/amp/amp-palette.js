// Single source of truth for Herdr Amp theming and composable styling units (`shared("amp.theme")`).
// `amp-side` computes and publishes palette + design tokens + font via `publishAmpTheme`;
// `amp-orkest`, `amp-pane`, `amp-tabs`, and `toast` consume `shared("amp.theme")`
// directly so styling stays centralized with zero file syncing.

import { h_flex, v_flex } from "gpui-base";
import { Background, div, PathBuilder, svg } from "gpui-kit";

const AMP_FULL_RECT = PathBuilder.fill()
  .move_to("0%", "0%")
  .line_to("100%", "0%")
  .line_to("100%", "100%")
  .line_to("0%", "100%")
  .close()
  .build();

export function rgbOf(hex) {
  const clean = typeof hex === "string" && /^#[0-9a-f]{6}/iu.test(hex) ? hex : "#1d222b";
  return [1, 3, 5].map((i) => Number.parseInt(clean.slice(i, i + 2), 16));
}

export function mix(a, b, weight) {
  const ca = rgbOf(a);
  const cb = rgbOf(b);
  return (
    "#" +
    ca
      .map((v, i) =>
        Math.max(0, Math.min(255, Math.round(v + (cb[i] - v) * weight)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

export function luma(hex) {
  const [r, g, b] = rgbOf(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function inkOn(hex) {
  const lum = luma(hex);
  return (lum + 0.05) / 0.05 >= 1.05 / (lum + 0.05) ? "#000000" : "#ffffff";
}

export function ampMonoFont(cfg) {
  const raw = cfg?.font_family || cfg?.font;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "JetBrains Mono";
}

export const AMP_TOKENS = {
  radius: { sm: 1.5, md: 2 },
  type: {
    micro: 8.5,
    badge: 9.5,
    section: 10,
    label: 10.5,
    item: 11,
    cardTitle: 11.5,
    heading: 12.5,
  },
  header: {
    groupHeight: 23,
    usageBarHeight: 34,
    usageDockHeight: 44,
    usageDockExpandedHeight: 300,
    panelBarHeight: 35,
    grooveGap: 2.5,
  },
  control: {
    compactHeight: 24,
    height: 28,
  },
  gutter: {
    side: 8,
    panel: 10,
  },
  row: {
    pxSide: 10,
    pxPanel: 12,
    railWidth: 3,
  },
  agentRow: {
    iconSlot: 16,
    iconSize: 14,
    iconGap: 7,
    contentInset: 23,
    nameSize: 11,
    taskSize: 10.5,
    taskLineHeight: "15px",
    metaSize: 10,
    badgeSize: 9.5,
    actionHeight: 22,
  },
  gap: {
    section: 6,
  },
  badge: {
    px: 4,
  },
  motion: {
    fast: 140,
    normal: 200,
    slow: 260,
    easing: "ease-out",
    easingInOut: "ease-in-out",
    dockFrames: 12,
    shadeFrames: 8,
  },
  vis: {
    width: 34,
    height: 14,
    bands: 7,
    modes: ["spectrum", "wave", "vu", "spark", "off"],
  },
  phosphor: {
    presets: ["default", "amber", "cyan", "ice"],
    labels: { default: "GRN", amber: "GOLD", cyan: "CYAN", ice: "ICE" },
    titles: {
      default: "Classic Emerald",
      amber: "Hi-Fi Amber",
      cyan: "Pioneer Cyan",
      ice: "Studio White",
    },
  },
};

export const AMP_PHOSPHOR_PRESETS = Object.freeze({
  default: null,
  amber: { phosphor: "#f0a93a", peak: "#ff724c", done: "#f4c96b" },
  cyan: { phosphor: "#3be0d6", peak: "#f0b938", done: "#78f0e6" },
  ice: { phosphor: "#d6e4f0", peak: "#f0b938", done: "#b6d8e8" },
});

export function ampChevron(id, open, color, size = 11, isReducedMotion = false) {
  if (isReducedMotion) {
    return svg(
      open ? "mods/workspace-chrome/chevron-down.svg" : "mods/workspace-chrome/chevron-right.svg",
    )
      .size(size)
      .flex_none()
      .text_color(color);
  }
  const opts = { duration: AMP_TOKENS.motion.fast, easing: AMP_TOKENS.motion.easingInOut };
  return div()
    .relative()
    .size(size)
    .flex_none()
    .child(
      svg("mods/workspace-chrome/chevron-right.svg")
        .id(`${id}-closed`)
        .absolute()
        .top(0)
        .left(0)
        .size(size)
        .text_color(color)
        .opacity(open ? 0 : 1)
        .transition("opacity", opts),
    )
    .child(
      svg("mods/workspace-chrome/chevron-down.svg")
        .id(`${id}-open`)
        .absolute()
        .top(0)
        .left(0)
        .size(size)
        .text_color(color)
        .opacity(open ? 1 : 0)
        .transition("opacity", opts),
    );
}

export function ampAnimatedDrawer(
  id,
  height,
  open,
  isReducedMotion = false,
  duration = AMP_TOKENS.motion.normal,
) {
  let el = v_flex()
    .id(id)
    .w_full()
    .flex_none()
    .overflow_hidden()
    .opacity(open ? 1 : 0);
  if (height != null) el = el.h(height);
  if (!isReducedMotion) {
    el = el
      .transition("height", { duration, easing: AMP_TOKENS.motion.easingInOut })
      .transition("opacity", { duration, easing: AMP_TOKENS.motion.easing });
  }
  return el;
}

// Composable styling units shared across AMP views.
export function ampBrushedBg(top, bottom) {
  return globalThis.window
    .paint_path(AMP_FULL_RECT, Background.linear_gradient(180, top, bottom))
    .absolute()
    .top(0)
    .left(0)
    .size_full();
}

export function ampVfdGlassBg(p, { cell = false } = {}) {
  return div()
    .absolute()
    .top(0)
    .left(0)
    .size_full()
    .child(ampBrushedBg(cell ? p.vfdCellTop : p.vfdGlassTop, cell ? p.vfdCellBot : p.vfdGlassBot))
    .child(div().absolute().top(0).left(0).right(0).h(1).bg(p.vfdGlassSheen))
    .child(div().absolute().bottom(0).left(0).right(0).h(1).bg(p.vfdGlassWarmGlow));
}

// Directional 2-tone Winamp bevel overlays (top-left light source; inverts when pressed/inset).
export function ampExtrudedBevel(p, { isPressed = false } = {}) {
  const hi = isPressed ? p.rowBevelDark : p.rowBevelLight;
  const lo = isPressed ? p.rowBevelLight : p.rowBevelDark;
  return div()
    .absolute()
    .top(0)
    .left(0)
    .size_full()
    .child(
      div()
        .absolute()
        .top(0)
        .left(0)
        .right(0)
        .h(1)
        .bg(hi)
        .opacity(isPressed ? 0.65 : 0.42),
    )
    .child(
      div()
        .absolute()
        .top(0)
        .bottom(0)
        .left(0)
        .w(1)
        .bg(hi)
        .opacity(isPressed ? 0.5 : 0.3),
    )
    .child(
      div()
        .absolute()
        .bottom(0)
        .left(0)
        .right(0)
        .h(1)
        .bg(lo)
        .opacity(isPressed ? 0.35 : 0.72),
    )
    .child(
      div()
        .absolute()
        .top(0)
        .bottom(0)
        .right(0)
        .w(1)
        .bg(lo)
        .opacity(isPressed ? 0.25 : 0.55),
    );
}

export function ampRecessedFrame(
  content,
  p,
  { isFocused = false, radius = AMP_TOKENS.radius.md } = {},
) {
  return div()
    .w_full()
    .rounded(radius)
    .border_r_1()
    .border_b_1()
    .border_color(isFocused ? p.lcdInsetLight : p.switchBorder)
    .child(content.rounded(radius).border_t_1().border_l_1().border_color(p.lcdInsetDark));
}

export function ampGrooves(p, mx = 8, minW = 10) {
  return v_flex()
    .flex_1()
    .min_w(minW)
    .mx(mx)
    .gap(AMP_TOKENS.header.grooveGap)
    .justify_center()
    .child(div().w_full().h(1).bg(p.grooveHiIdle))
    .child(div().w_full().h(1).bg(p.grooveLoIdle));
}

export function ampCountBadge(text, color, p, mono) {
  let el = div()
    .flex_none()
    .px(AMP_TOKENS.badge.px)
    .rounded(AMP_TOKENS.radius.sm)
    .bg(p.countBg)
    .border_1()
    .border_color(p.countBorder)
    .text_size(AMP_TOKENS.type.badge)
    .font_semibold()
    .text_color(color)
    .child(String(text));
  if (mono) el = el.font_family(mono);
  return el;
}

export function ampSegmentedSwitch(id, options, value, p, t, mono, onSelect) {
  return h_flex()
    .id(id)
    .flex_none()
    .h(20)
    .p(1.5)
    .gap(1)
    .items_center()
    .rounded(AMP_TOKENS.radius.md)
    .bg(p.countBg)
    .border_1()
    .border_color(p.switchBorder)
    .children(
      options.map((opt) => {
        const isActive = opt.value === value;
        let btn = h_flex()
          .id(`${id}-${opt.value}`)
          .relative()
          .overflow_hidden()
          .flex_none()
          .h_full()
          .px(5)
          .items_center()
          .justify_center()
          .rounded(AMP_TOKENS.radius.sm)
          .text_size(AMP_TOKENS.type.micro)
          .font_semibold()
          .cursor_pointer()
          .tooltip(opt.tooltip || opt.label)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (!isActive) onSelect(opt.value, cx);
          })
          .when(isActive, (el) => el.child(ampExtrudedBevel(p)))
          .child(opt.label);
        if (mono) btn = btn.font_family(mono);
        return isActive
          ? btn.bg(p.switchBg).text_color(t.accent).border_1().border_color(p.rowActiveBorder)
          : btn.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground));
      }),
    );
}

export function ampStatusChip(
  p,
  mono,
  { label, color, bg = null, borderColor = null, indicator = null, tooltip = "" },
) {
  let el = h_flex()
    .flex_none()
    .h(17)
    .px(bg ? 5 : 2)
    .gap(4)
    .items_center()
    .rounded(AMP_TOKENS.radius.md)
    .text_size(AMP_TOKENS.type.micro)
    .font_semibold()
    .text_color(color);
  if (mono) el = el.font_family(mono);
  if (bg) el = el.bg(bg);
  if (borderColor) el = el.border_1().border_color(borderColor);
  if (tooltip) el = el.tooltip(tooltip);
  if (indicator) el = el.child(indicator);
  if (label) el = el.child(label);
  return el;
}

export function applySectionBand(el, p, { px = AMP_TOKENS.gutter.side, interactive = true } = {}) {
  let styled = el
    .w_full()
    .flex_none()
    .h(AMP_TOKENS.header.groupHeight)
    .px(px)
    .gap(AMP_TOKENS.gap.section)
    .items_center()
    .bg(p.groupHeaderBg)
    .border_t_1()
    .border_b_1()
    .border_color(p.groupHeaderBorder);
  if (interactive) {
    styled = styled
      .cursor_pointer()
      .hover((s) => s.bg(p.groupHeaderHoverBg).border_color(p.rowHoverBorder));
  }
  return styled;
}

export function applyListRow(
  el,
  p,
  {
    active = false,
    highlighted = false,
    bg = "#00000000",
    hoverBg = null,
    railColor = null,
    px = null,
    divided = true,
  } = {},
) {
  let styled = el.relative().w_full().flex_none();
  if (px != null) styled = styled.px(px);
  if (active || highlighted) {
    styled = styled
      .bg(active ? p.rowSelectedBg : p.cardActiveBg)
      .border_t_1()
      .border_b_1()
      .border_color(p.rowActiveBorder);
  } else {
    styled = styled.bg(bg);
    if (divided) styled = styled.border_b_1().border_color(p.rowSubtleBorder);
    if (hoverBg) styled = styled.hover((s) => s.bg(hoverBg));
  }
  if (railColor) {
    styled = styled.child(
      div().absolute().left(0).top(0).bottom(0).w(AMP_TOKENS.row.railWidth).bg(railColor),
    );
  }
  return styled;
}

export function ampThemeKey(t, cfg, phosphor = "default") {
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
    ampMonoFont(cfg),
    phosphor || "default",
  ].join("|");
}

export function ampPalette(t, phosphorPreset = "default") {
  const chrome = t.chrome || "#1b2029";
  const surface = t.surface || "#202631";
  const raised = t.raised || "#272f3d";
  const canvas = t.canvas || "#151921";
  const border = t.border || "#2e3746";
  const input = t.input || "#090c0f";
  const working = t.working || "#32db82";
  const accent = t.accent || "#ebb336";
  const done = t.done || "#6be86b";
  const blocked = t.blocked || "#ff5d6c";
  const isLight = luma(chrome) > 0.35;
  const override = Object.hasOwn(AMP_PHOSPHOR_PRESETS, phosphorPreset)
    ? AMP_PHOSPHOR_PRESETS[phosphorPreset]
    : null;

  // Recessed VFD/LCD glass always stays deep dark (even on brushed silver receivers).
  const lcdBg = luma(input) < 0.08 ? input : "#080b0f";
  const lcdSlotBg = mix(lcdBg, "#000000", 0.45);
  const basePhosphor = luma(working) < 0.24 ? mix(working, "#80ffe8", 0.46) : working;
  const lcdPhosphor = override?.phosphor ?? basePhosphor;
  const lcdPeak = override?.peak ?? (luma(accent) < 0.24 ? "#f0b938" : accent);
  const lcdMid = mix(lcdPhosphor, lcdPeak, 0.52);
  const lcdDone = override?.done ?? (luma(done) < 0.24 ? mix(done, "#8effa8", 0.42) : done);
  const lcdInkFocus = mix("#eef5f2", lcdPhosphor, 0.16);
  const lcdUnitFocus = mix(lcdPhosphor, "#8ba0a8", 0.54);
  const lcdUnitIdle = mix(lcdUnitFocus, lcdBg, 0.32);

  const barTop = mix(chrome, "#ffffff", isLight ? 0.32 : 0.06);
  const barBot = mix(chrome, "#000000", isLight ? 0.06 : 0.08);
  const faceFocusTop = mix(raised, "#ffffff", isLight ? 0.36 : 0.04);
  const switchBg = isLight ? mix(raised, "#ffffff", 0.25) : mix(surface, chrome, 0.32);

  return {
    isLight,
    barTop,
    barBot,
    faceFocusTop,
    faceFocusBot: isLight ? mix(chrome, "#000000", 0.05) : mix(canvas, chrome, 0.45),
    shadeFocusTop: mix(faceFocusTop, barTop, 0.35),
    faceIdleTop: isLight ? mix(chrome, "#ffffff", 0.14) : mix(canvas, chrome, 0.55),
    faceIdleBot: isLight ? mix(chrome, "#000000", 0.08) : mix(canvas, "#000000", 0.12),
    sheenFocus: isLight ? "#ffffff" : mix(border, "#ffffff", 0.18),
    sheenIdle: isLight ? mix(chrome, "#ffffff", 0.5) : mix(border, chrome, 0.35),
    grooveHiFocus: isLight ? "#ffffff" : mix(border, chrome, 0.15),
    grooveLoFocus: isLight ? mix(border, "#000000", 0.14) : mix(chrome, "#000000", 0.34),
    grooveHiIdle: isLight ? mix(chrome, "#ffffff", 0.5) : mix(border, chrome, 0.48),
    grooveLoIdle: isLight ? mix(border, "#000000", 0.08) : mix(chrome, "#000000", 0.28),
    lcdBg,
    lcdSlotBg,
    vfdGlassTop: mix(lcdBg, lcdPhosphor, 0.025),
    vfdGlassBot: mix(lcdBg, "#000000", 0.22),
    vfdGlassSheen: mix(lcdBg, "#ffffff", 0.045),
    vfdGlassWarmGlow: mix(lcdBg, lcdPhosphor, 0.035),
    vfdCellTop: mix(lcdBg, lcdPhosphor, 0.02),
    vfdCellBot: mix(lcdBg, "#000000", 0.3),
    vfdCellBorder: mix(lcdBg, lcdPhosphor, 0.14),
    vfdCellHoverBorder: mix(lcdBg, lcdPhosphor, 0.34),
    vfdSegmentOff: mix(lcdBg, lcdPhosphor, 0.08),
    lcdInsetDark: isLight ? mix(border, "#000000", 0.34) : "#040608",
    lcdInsetLight: isLight ? "#ffffff" : mix(border, chrome, 0.08),
    lcdInkFocus,
    lcdInkIdle: mix("#8fa0b3", lcdPhosphor, 0.08),
    lcdPhosphor,
    lcdPhosphorDim: mix(lcdPhosphor, lcdBg, 0.42),
    lcdMid,
    lcdPeak,
    lcdDone,
    lcdBlocked: blocked,
    lcdOff: mix(lcdPhosphor, lcdBg, 0.82),
    lcdSlotBorder: mix(lcdPhosphor, lcdBg, 0.72),
    lcdSlotHover: mix(lcdBg, lcdPhosphor, 0.12),
    lcdUnitFocus,
    lcdUnitIdle,
    lcdUnitDim: mix(lcdUnitIdle, lcdBg, 0.25),
    lcdDivider: mix(lcdPhosphor, lcdBg, 0.78),
    lcdWarningBorder: mix(blocked, lcdBg, 0.58),
    lcdQuotaWarnText: mix(lcdPeak, lcdUnitFocus, 0.35),
    lcdQuotaOkText: mix(lcdInkFocus, lcdUnitFocus, 0.45),
    sectionLabel: isLight
      ? mix(t.foreground || "#171d26", t.muted || "#3c4656", 0.35)
      : mix(t.muted || "#b4c0d0", t.foreground || "#eef3f7", 0.22),
    countBg: lcdBg,
    countBorder: isLight ? mix(border, "#000000", 0.15) : mix(border, lcdBg, 0.35),
    rowActiveBg: isLight
      ? mix(t.selected || "#bcc7d6", "#ffffff", 0.3)
      : mix(t.selected || "#233440", canvas, 0.35),
    rowSelectedBg: isLight
      ? mix(t.selected || "#bcc7d6", "#ffffff", 0.16)
      : mix(t.selected || "#233440", "#000000", 0.16),
    rowBevelDark: isLight ? mix(border, "#000000", 0.24) : "#070a0e",
    rowBevelLight: isLight ? "#ffffff" : mix(border, "#ffffff", 0.16),
    rowSubtleBorder: mix(border, chrome, isLight ? 0.45 : 0.55),
    rowActiveBorder: isLight
      ? mix(border, "#000000", 0.1)
      : mix(border, t.selected || "#233440", 0.25),
    rowHoverBorder: isLight ? border : mix(border, chrome, 0.15),
    switchBg,
    switchOnBg: isLight ? mix(chrome, "#000000", 0.09) : mix(canvas, "#000000", 0.22),
    switchBorder: isLight ? border : mix(border, chrome, 0.25),
    groupHeaderBg: isLight ? mix(chrome, "#000000", 0.09) : mix(canvas, lcdBg, 0.42),
    groupHeaderHoverBg: isLight ? mix(chrome, "#000000", 0.14) : mix(canvas, chrome, 0.45),
    groupHeaderBorder: isLight ? mix(border, chrome, 0.2) : mix(border, canvas, 0.45),
    filterOnBg: {
      blocked: mix(lcdBg, blocked, 0.18),
      working: mix(lcdBg, lcdPhosphor, 0.18),
    },
    filterOnHoverBg: {
      blocked: mix(lcdBg, blocked, 0.24),
      working: mix(lcdBg, lcdPhosphor, 0.24),
    },
    stateTintBg: {
      idle: switchBg,
      unknown: switchBg,
      working: mix(lcdBg, working, 0.1),
      blocked: mix(lcdBg, blocked, 0.1),
      done: mix(lcdBg, done, 0.1),
    },
    effortTiers: isLight
      ? ["#5c697a", "#3d4a5c", "#1b2430", "#a65900"]
      : ["#7e8ea3", "#9fb2c7", "#d8e4f0", lcdPeak],
    ledOff: isLight ? mix(border, "#000000", 0.18) : mix(border, chrome, 0.15),
    cardBg: isLight ? mix(raised, "#ffffff", 0.18) : surface,
    cardBorder: isLight ? border : mix(border, canvas, 0.25),
    cardActiveBg: isLight
      ? mix(t.selected || "#bcc7d6", "#ffffff", 0.26)
      : mix(t.selected || "#233440", canvas, 0.4),
    cardActiveBorder: isLight ? mix(border, "#000000", 0.12) : mix(border, "#ffffff", 0.08),
  };
}

const themeCache = new Map();
const AMP_TOKENS_SIG = JSON.stringify(AMP_TOKENS);

export function publishAmpTheme(t, cfg, readShared, writeShared) {
  const phosphor =
    typeof readShared("amp.phosphor") === "string" &&
    Object.hasOwn(AMP_PHOSPHOR_PRESETS, readShared("amp.phosphor"))
      ? readShared("amp.phosphor")
      : "default";
  const themeKey = ampThemeKey(t, cfg, phosphor);
  const current = readShared("amp.theme");
  const cached = themeCache.get(themeKey);
  if (cached && current?.sig === cached.sig) {
    return cached.result;
  }
  const palette = ampPalette(t, phosphor);
  const mono = ampMonoFont(cfg);
  const tokens = AMP_TOKENS;
  const sig = `${themeKey}::${AMP_TOKENS_SIG}`;
  if (current?.sig !== sig) {
    writeShared("amp.theme", { sig, themeKey, mono, phosphor, palette, tokens });
  }
  const result = { palette, mono, phosphor, tokens };
  themeCache.clear();
  themeCache.set(themeKey, { sig, result });
  return result;
}

// cspell:words luma
// Shared theme-aware Winamp hi-fi palette derivation for Herdr Amp mods.
// Adapts brushed metal gradients, engraved grooves, and dark recessed VFD/LCD glass
// across dark gunmetal, warm amber VFD, and light brushed-silver receiver colorways.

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

export function ampPalette(t) {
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

  // Recessed VFD/LCD glass always stays deep dark (even on brushed silver receivers).
  const lcdBg = luma(input) < 0.08 ? input : "#080b0f";
  const lcdSlotBg = mix(lcdBg, "#000000", 0.45);
  const lcdPhosphor = luma(working) < 0.24 ? mix(working, "#80ffe8", 0.46) : working;
  const lcdPeak = luma(accent) < 0.24 ? "#f0b938" : accent;
  const lcdMid = mix(lcdPhosphor, lcdPeak, 0.52);
  const lcdDone = luma(done) < 0.24 ? mix(done, "#8effa8", 0.42) : done;
  const lcdUnitFocus = mix(lcdPhosphor, "#8ba0a8", 0.54);

  return {
    isLight,
    barTop: mix(chrome, "#ffffff", isLight ? 0.32 : 0.06),
    barBot: mix(chrome, "#000000", isLight ? 0.06 : 0.08),
    faceFocusTop: mix(raised, "#ffffff", isLight ? 0.36 : 0.04),
    faceFocusBot: isLight ? mix(chrome, "#000000", 0.05) : mix(canvas, chrome, 0.45),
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
    lcdInsetDark: isLight ? mix(border, "#000000", 0.34) : "#040608",
    lcdInsetLight: isLight ? "#ffffff" : mix(border, chrome, 0.08),
    lcdInkFocus: mix("#eef5f2", lcdPhosphor, 0.16),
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
    lcdUnitIdle: mix(lcdUnitFocus, lcdBg, 0.32),
    lcdDivider: mix(lcdPhosphor, lcdBg, 0.78),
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
    switchBg: isLight ? mix(raised, "#ffffff", 0.25) : mix(surface, chrome, 0.32),
    switchOnBg: isLight ? mix(chrome, "#000000", 0.09) : mix(canvas, "#000000", 0.22),
    switchBorder: isLight ? border : mix(border, chrome, 0.25),
    ledOff: isLight ? mix(border, "#000000", 0.18) : mix(border, chrome, 0.15),
    cardBg: isLight ? mix(raised, "#ffffff", 0.18) : surface,
    cardBorder: isLight ? border : mix(border, canvas, 0.25),
    cardActiveBg: isLight
      ? mix(t.selected || "#bcc7d6", "#ffffff", 0.26)
      : mix(t.selected || "#233440", canvas, 0.4),
    cardActiveBorder: isLight ? mix(border, "#000000", 0.12) : mix(border, "#ffffff", 0.08),
  };
}

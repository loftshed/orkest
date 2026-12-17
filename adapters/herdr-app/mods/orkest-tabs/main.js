// Orkest workspace tab bar (`orkest-tabs`) for Herdr Desktop (`layouts/orkest.json`).
// Extends Herdr's native sheet tab strip with a live Orkest dock toggle beside Files and Changes.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { Button, h_flex, ScrollHandle, v_flex } from "gpui-base";
import { Background, div, image, PathBuilder, svg, View } from "gpui-kit";
import {
  checking,
  closeOverlay,
  window as herdrWindow,
  layout,
  nextCommand,
  openOverlay,
  panes,
  props,
  run,
  setShared,
  settings,
  shared,
  spaces,
  terminals,
  theme,
} from "herdr";

import {
  DEFAULT_SIDEBAR_WIDTH,
  findNode,
  hideSidebar,
  isExpandedWidth,
  railWidth,
  rememberWidth,
  resizeSidebar,
  showSidebar,
  SIDEBAR,
  sidebarMode,
  sidebarWidthKey,
  toggleSidebar,
} from "./sidebar.js";

const TAB_HEIGHT = 35;
const PANELS_STORAGE_KEY = "orkest.panels";

export function tabLabelMaxWidth(tabWidth, tabCount, isActive, isCompact, shouldSqueeze) {
  let chrome = 72;
  if (shouldSqueeze) chrome = 30;
  else if (isActive) chrome = 92;
  if (!Number.isFinite(tabWidth)) return isActive ? 360 : 220;
  const dragReserve = isCompact ? 0 : 48;
  const usable = Math.max(0, tabWidth - dragReserve);
  const count = Math.max(1, tabCount);
  const singleCap = Math.max(24, tabWidth - (isCompact ? 12 : 24) - chrome);
  if (count === 1) {
    return Math.min(460, singleCap, Math.max(24, usable - chrome));
  }
  const slot = usable / count;
  const share = Math.floor(slot * (isActive ? 1.15 : 0.95)) - chrome;
  const maxCap = isActive ? 340 : 240;
  const minFloor = isActive ? 160 : 130;
  return Math.min(singleCap, Math.max(Math.min(minFloor, singleCap), Math.min(maxCap, share)));
}

function cleanTitle(raw) {
  return (raw ?? "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .replace(/^\[ [!.] \] /u, "")
    .replace(/\s*\|\s*[0-9a-f]{6,}[0-9a-f-….]*$/iu, "")
    .trim();
}

function tabLabel(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : (prog ?? "Terminal");
  if (!lead?.program?.agent) return base;
  const live = cleanTitle(lead.title);
  const strippedPath = (lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "");
  const isPath = /^[~/]|^[A-Za-z]:\\/u.test(strippedPath);
  const isTelling = Boolean(
    live &&
    live !== lead.terminal &&
    live !== prog &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== lead.program.key,
  );
  return (tab.name === prog || !tab.named) && isTelling ? live : base;
}

function inkOn(hex) {
  const toLinear = (val) => {
    const norm = val / 255;
    return norm <= 0.04045 ? norm / 12.92 : ((norm + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [1, 3, 5].map((idx) => toLinear(Number.parseInt(hex.slice(idx, idx + 2), 16)));
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "#000000" : "#ffffff";
}

function mixColors(background, foreground, weight) {
  return (
    "#" +
    [1, 3, 5]
      .map((idx) => {
        const base = Number.parseInt(background.slice(idx, idx + 2), 16);
        const ink = Number.parseInt(foreground.slice(idx, idx + 2), 16);
        return Math.round(base + (ink - base) * weight)
          .toString(16)
          .padStart(2, "0");
      })
      .join("")
  );
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? (body?.active ?? null) : null;
}

function savedPanels() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PANELS_STORAGE_KEY) ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // Ignore malformed localStorage entries.
  }
  return {};
}

function orkestStatusSummary() {
  let hasBlocked = false;
  let hasWorking = false;
  for (const term of terminals()) {
    const labels = term?.labels;
    const isOrkestOrAgent = Boolean(
      labels?.["orkest.agent"] || labels?.["orkest.session"] || term?.program?.agent,
    );
    if (!isOrkestOrAgent) continue;
    const st = typeof term?.status === "object" ? term.status?.state : term?.status;
    if (st === "blocked") hasBlocked = true;
    else if (st === "working") hasWorking = true;
  }
  return { hasBlocked, hasWorking };
}

export default class OrkestTabs extends View {
  init(_props, cx) {
    this.isDisposed = false;
    if (props()?.hidden) {
      this.menu = {
        ids: props().hidden,
        at: 0,
        focus: cx.focus_handle(),
        scroll: ScrollHandle.new(),
      };
      this.menu.focus.focus();
      return;
    }
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.shown = [];
    this.widths = new Map();
    this.edges = { left: [], right: [] };

    if (checking()) return;
    this.startCommandLoop(cx);
  }

  close() {
    this.isDisposed = true;
    this.measuring?.cancel?.();
    this.measuring = null;
    this.menu?.focus?.release?.();
  }

  startCommandLoop(cx) {
    cx.spawn(async (asyncCx) => {
      while (!this.isDisposed) {
        const command = await nextCommand();
        if (this.isDisposed) return;
        const space = spaces().find((s) => s.active);
        const root = layout();
        const panel = findNode(root, "panel");
        const body = findNode(root, "panel-body");
        const isOrkestShown = Boolean(panel && !panel.hidden && body?.active === "orkest");
        if (command === "toggle") {
          this.choosePanel(space, isOrkestShown ? null : "orkest", asyncCx);
        } else if (command === "open") {
          this.choosePanel(space, "orkest", asyncCx);
        } else if (command === "close" && isOrkestShown) {
          this.choosePanel(space, null, asyncCx);
        }
        asyncCx.notify();
      }
    });
  }

  measure(cx) {
    if (this.shown.length === 0 || this.measuring) return;
    this.measuring = cx.timer.after(30, (timerCx) => {
      this.measuring = null;
      const next = this.hidden();
      const key = (edge) => `${edge.left}|${edge.right}`;
      if (key(next) === key(this.edges)) return;
      this.edges = next;
      timerCx.notify();
    });
  }

  hidden() {
    const off = this.scroll.offset().x;
    const view = this.scroll.viewport_size().width;
    const left = [];
    const right = [];
    if (view <= 0) return { left, right };
    let x = 0;
    for (const { id } of this.shown) {
      const width = this.widths.get(id);
      if (width === undefined) return this.edges;
      if (x < off - 1) left.unshift(id);
      else if (x + width > off + view + 1) right.push(id);
      x += width;
    }
    return { left, right };
  }

  savePanel(spaceId, value) {
    const panels = savedPanels();
    if (checking() || panels[spaceId] === value) return;
    localStorage.setItem(PANELS_STORAGE_KEY, JSON.stringify({ ...panels, [spaceId]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    cx.timer.after(1000, (timerCx) => {
      if (this.pending !== pending) return;
      this.pending = null;
      timerCx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = sidebarMode();
    this.sidebarMode = mode;
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    if (mode === "hide" && !isExpandedWidth(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(isExpandedWidth(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (isExpandedWidth(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  wheel(event) {
    if (event.delta_lines) {
      if (event.delta_lines.y) run(event.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const swipe = this.swipe;
    const now = Date.now();
    if (event.touch_phase === "started" || now - swipe.at > 250 || event.delta.y * swipe.acc < 0) {
      Object.assign(swipe, { acc: 0, steps: 0 });
    }
    swipe.at = now;
    swipe.acc += event.delta.y;
    const need = swipe.steps ? 60 : 20;
    if (Math.abs(swipe.acc) < need || now - swipe.last < 100) return;
    swipe.acc -= Math.sign(swipe.acc) * need;
    swipe.steps += 1;
    swipe.last = now;
    run(event.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const isSwitching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (isSwitching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  renderMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const allPanes = panes();
    const tabs = (spaces().find((s) => s.active)?.tabs ?? []).filter((tab) =>
      this.menu.ids.includes(tab.id),
    );
    const pick = (tab) => {
      close();
      run("tab.select", { id: tab.id });
    };
    return v_flex()
      .id("hidden-tabs")
      .track_focus(this.menu.focus)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .when(tabs.length > 9, (el) =>
        el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.menu.scroll),
      )
      .on_key_down((event, keyCx) => {
        if (event.key === "escape") {
          close();
        } else if ((event.key === "up" || event.key === "down") && tabs.length > 0) {
          this.menu.at =
            (this.menu.at + (event.key === "down" ? 1 : tabs.length - 1)) % tabs.length;
          if (tabs.length > 9) this.menu.scroll.scroll_to_item(this.menu.at);
        } else if (event.key === "enter") {
          const currentTab = tabs.at(this.menu.at);
          if (currentTab) pick(currentTab);
        } else {
          return;
        }
        keyCx.stop_propagation();
        keyCx.notify();
      })
      .children(
        tabs.map((tab, idx) => {
          const lead =
            allPanes.find((p) => p.tab === tab.id && p.program?.agent) ??
            allPanes.find((p) => p.tab === tab.id);
          const program = lead?.program;
          return h_flex()
            .id(`hidden-tab-${tab.id}`)
            .h(31)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .flex_none()
            .text_color(t.foreground)
            .when(idx === this.menu.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .cursor_pointer()
            .on_click(() => pick(tab))
            .child(
              div()
                .size(14)
                .flex_none()
                .when(Boolean(program?.icon), (el) =>
                  el.child(
                    program.tint
                      ? svg(program.icon).size(14).text_color(t.muted)
                      : image(program.icon).size(14),
                  ),
                ),
            )
            .child(div().flex_1().min_w(0).truncate().child(tabLabel(tab, lead)))
            .when(tab.status === "working", (el) =>
              el.child(
                svg("mods/workspace-chrome/spinner.svg")
                  .size(12)
                  .flex_none()
                  .text_color(t.working)
                  .spin(900),
              ),
            )
            .when(tab.status === "blocked" || tab.status === "done", (el) =>
              el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])),
            );
        }),
      );
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.renderMenu(t);
    const space = spaces().find((p) => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex((tab) => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout();
    const sidebar = findNode(root, SIDEBAR.id);
    const win = herdrWindow();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);

    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden)) {
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    }

    const zoom = Number(settings().zoom) || 1;
    const isMacFrameless =
      win?.platform === "macos" &&
      win.titlebar === "none" &&
      !win.fullscreen &&
      Boolean(root?.traffic_lights);
    const sidebarPx = sidebar?.hidden ? 0 : (sidebar?.size?.px ?? 0);
    const lightsPadding = isMacFrameless
      ? Math.max(0, (root.traffic_lights[0] + 64) / zoom - sidebarPx)
      : 0;

    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active !== -1) this.scroll.scroll_to_item(active);
    }

    const rawPanels = shared("workspace.panels");
    const basePanels = Array.isArray(rawPanels) ? rawPanels : ["files", "changes"];
    const enabled = ["orkest", ...basePanels.filter((name) => name !== "orkest")];

    const isWindows = win?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / zoom;
    const captions = win?.buttons ? 3 * (isWindows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const isCompact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(isCompact ? 4 : 11, lightsPadding);
    const right = isCompact ? 4 : 12;
    const captionWidth = win?.buttons && isCompact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;

    const panelWidths =
      (enabled.includes("orkest") ? 82 : 0) +
      (enabled.includes("files") ? 64 : 0) +
      (enabled.includes("changes") ? 86 : 0);
    const iconCount = enabled.filter((name) =>
      ["orkest", "files", "changes"].includes(name),
    ).length;
    const iconWidths = iconCount * 32;
    const hasPanelLabels = tabRoom >= 110 + panelWidths;
    const hasPanelIcons = hasPanelLabels || tabRoom >= 110 + iconWidths;
    let reservedPanelWidth = 0;
    if (hasPanelLabels) reservedPanelWidth = panelWidths;
    else if (hasPanelIcons) reservedPanelWidth = iconWidths;
    const tabWidth = tabRoom - reservedPanelWidth;
    const isNarrowTab = tabWidth < 145;

    const stop = (_e, stopCx) => stopCx.stop_propagation();
    const iconBtn = (id, iconEl, btnLabel, action, isRound = false, size = isRound ? 22 : 28) =>
      div()
        .id(id)
        .size(size)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(isRound ? size / 2 : 6)
        .when(isRound, (el) => el.bg(t.raised))
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label(btnLabel)
        .tooltip(btnLabel)
        .on_mouse_down("left", stop)
        .on_click(action)
        .child(iconEl);

    const onSheet = allPanes.filter((p) => p.tab === selected);
    const primaryPane = onSheet.find((p) => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null);
    const sheetColor = primaryPane?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mixColors(sheetColor, sheetInk, 0.78);
    const foot = (side) =>
      svg(`mods/orkest-tabs/foot-${side}.svg`)
        .size(9)
        .absolute()
        .bottom(0)
        .text_color(sheetColor ?? t.background);

    const renderTabItem = (tabInfo, idx) => {
      const lead =
        allPanes.find((p) => p.tab === tabInfo.id && p.program?.agent) ??
        allPanes.find((p) => p.tab === tabInfo.id);
      const program = lead?.program;
      const name = tabLabel(tabInfo, lead);
      const hasProgramSheet = Boolean(tabInfo.active && sheetColor);
      const ink = tabInfo.active ? (sheetInk ?? t.foreground) : t.muted;
      const shouldSqueeze = Boolean(tabInfo.active && isNarrowTab);
      const labelMaxW = tabLabelMaxWidth(
        tabWidth,
        shown.length,
        tabInfo.active,
        isCompact,
        shouldSqueeze,
      );
      const tabEl = h_flex()
        .id(`tab-${tabInfo.id}`)
        .h(TAB_HEIGHT)
        .px(shouldSqueeze ? 4 : 13)
        .gap(shouldSqueeze ? 4 : 7)
        .rounded_t(9)
        .items_center()
        .flex_none()
        .text_size(12.5)
        .tooltip(name)
        .when(tabInfo.active, (el) =>
          el
            .bg(sheetColor ?? t.background)
            .font_medium()
            .when(Number.isFinite(tabWidth), (inner) =>
              inner.max_w(Math.max(0, tabWidth - (isCompact ? 0 : 18))),
            ),
        )
        .when(!hasProgramSheet, (el) => el.hover((s) => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (event, downCx) => {
          downCx.stop_propagation();
          this.pressed = tabInfo.id;
          if (event.click_count === 2) run("tab.rename", { id: tabInfo.id });
        })
        .on_mouse_up("left", () => {
          const from = this.pressed;
          this.pressed = null;
          if (from && from !== tabInfo.id && shown.some((item) => item.id === from)) {
            run("tab.move", { id: from, index: idx + 1 });
          } else {
            run("tab.select", { id: tabInfo.id });
          }
        })
        .on_mouse_down("right", (_e, rightCx) => {
          rightCx.stop_propagation();
          openOverlay({
            mod: "menu",
            kind: "popup",
            width: 200,
            props: { tab: "tab", target: { id: tabInfo.id, space: space.id } },
          });
        })
        .when(Boolean(program?.icon), (el) =>
          el.child(
            div()
              .flex_none()
              .opacity(tabInfo.active ? 1 : 0.6)
              .child(
                program.tint
                  ? svg(program.icon).size(14).text_color(ink)
                  : image(program.icon).size(14),
              ),
          ),
        )
        .child(div().min_w(0).max_w(labelMaxW).truncate().child(name))
        .when(!shouldSqueeze && Boolean(tabInfo.zoomed), (el) =>
          el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)),
        )
        .when(!shouldSqueeze && tabInfo.status === "working", (el) =>
          el.child(
            svg("mods/workspace-chrome/spinner.svg")
              .size(12)
              .flex_none()
              .text_color(t.working)
              .spin(900),
          ),
        )
        .when(!shouldSqueeze && (tabInfo.status === "blocked" || tabInfo.status === "done"), (el) =>
          el.child(div().size(6).rounded(3).bg(t[tabInfo.status])),
        )
        .when(tabInfo.active && !shouldSqueeze, (el) =>
          el.child(
            div()
              .id(`close-${tabInfo.id}`)
              .flex_none()
              .text_color(closeInk ?? t.dim)
              .hover((s) => s.text_color(ink))
              .accessibility_label("Close tab")
              .tooltip("Close tab")
              .on_mouse_down("left", stop)
              .on_click((_e, closeCx) => {
                closeCx.stop_propagation();
                run("tab.close", { id: tabInfo.id });
              })
              .child(svg("mods/pane/close.svg").size(12)),
          ),
        );

      return h_flex()
        .id(`tab-slot-${tabInfo.id}`)
        .relative()
        .h(TAB_HEIGHT)
        .items_start()
        .flex_none()
        .when(tabInfo.active && !isCompact, (el) => el.px(9))
        .on_size_change((size, sizeCx) => {
          this.widths.set(tabInfo.id, size.width / (Number(settings().zoom) || 1));
          if (idx <= active) {
            this.scroll.scroll_to_item(active);
            sizeCx.notify();
          }
          this.measure(sizeCx);
        })
        .child(tabEl)
        .when(tabInfo.active && !isCompact, (el) => el.child(foot("left").left(0)))
        .when(tabInfo.active && !isCompact, (el) => el.child(foot("right").right(0)));
    };

    this.shown = shown;
    const ids = new Set(shown.map((tab) => tab.id));
    for (const id of this.widths.keys()) {
      if (!ids.has(id)) this.widths.delete(id);
    }
    if (shown.length === 0) {
      this.measuring?.cancel?.();
      this.measuring = null;
      this.edges = { left: [], right: [] };
    }
    const shape = `${[...ids]}|${selected}|${this.rowWidth}`;
    if (shape !== this.shape) {
      this.shape = shape;
      this.measure(cx);
    }

    const hiddenLeft = this.edges.left.filter((id) => ids.has(id));
    const hiddenRight = this.edges.right.filter((id) => ids.has(id));

    const more = (side, hiddenIds) =>
      div()
        .h(TAB_HEIGHT)
        .self_end()
        .flex_none()
        .flex()
        .items_center()
        .when(side === "left", (el) => el.mr(4))
        .when(side === "right", (el) => el.ml(4).mr(6))
        .child(
          h_flex()
            .id(`more-${side}`)
            .h(22)
            .px(7)
            .items_center()
            .rounded(11)
            .text_size(11.5)
            .font_medium()
            .bg(t.raised)
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .accessibility_label(`${hiddenIds.length} more tabs`)
            .tooltip(`${hiddenIds.length} more`)
            .on_mouse_down("left", stop)
            .on_click(() =>
              openOverlay({
                mod: "orkest-tabs",
                kind: "popup",
                width: 220,
                height: Math.min(310, hiddenIds.length * 31 + 10),
                props: { hidden: hiddenIds },
              }),
            )
            .child(side === "left" ? `‹ ${hiddenIds.length}` : `${hiddenIds.length} ›`),
        );

    const rect = PathBuilder.fill()
      .move_to("0%", "0%")
      .line_to("100%", "0%")
      .line_to("100%", "100%")
      .line_to("0%", "100%")
      .close()
      .build();
    const fade = (side) =>
      div()
        .absolute()
        .top(0)
        .h_full()
        .w(36)
        .when(side === "left", (el) => el.left(0))
        .when(side === "right", (el) => el.right(0))
        .child(
          globalThis.window
            .paint_path(
              rect,
              Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome),
            )
            .absolute()
            .top(0)
            .left(0)
            .size_full(),
        );

    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);
    const orkestSummary = orkestStatusSummary();

    const panelButton = (id, btnLabel, iconPath, dotColor = null) => {
      const isOn = Boolean(panel && !panel.hidden && body?.active === id);
      return h_flex()
        .id(`panel-${id}`)
        .h(28)
        .px(9)
        .gap(6)
        .flex_none()
        .items_center()
        .rounded(7)
        .accessibility_label(btnLabel)
        .when(!hasPanelLabels, (el) => el.tooltip(btnLabel))
        .text_size(12.5)
        .when(isOn, (el) => el.bg(t.selected))
        .text_color(isOn ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click((_e, clickCx) => this.choosePanel(space, isOn ? null : id, clickCx))
        .child(
          svg(iconPath)
            .size(14)
            .when(id === "orkest" && isOn, (el) => el.text_color(t.accent)),
        )
        .when(hasPanelLabels, (el) => el.child(btnLabel))
        .when(Boolean(dotColor), (el) => el.child(div().size(6).rounded_full().bg(dotColor)));
    };

    let orkestDot = null;
    if (orkestSummary.hasBlocked) orkestDot = t.blocked;
    else if (orkestSummary.hasWorking && !(panel && !panel.hidden && body?.active === "orkest")) {
      orkestDot = t.working;
    }

    const windowIcon = (name) =>
      svg(`mods/tabs/win-${name}.svg`).size(isWindows && !isCompact ? 16 : 14);
    let captionSize = 22;
    if (isCompact) captionSize = 20;
    else if (isWindows) captionSize = 28;

    return h_flex()
      .id("sheet-tab-row")
      .relative()
      .size_full()
      .min_w(0)
      .pl(left)
      .pr(right)
      .on_size_change(({ width }, sizeCx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        sizeCx.notify();
      })
      .on_window_mouse_move((event) => {
        if (event.pressed_button !== "left") this.pressed = null;
      })
      .on_mouse_up("left", () => {
        this.pressed = null;
      })
      .on_scroll_wheel((event, wheelCx) => {
        this.wheel(event);
        this.measure(wheelCx);
      })
      .when(Boolean(sidebar?.hidden), (el) =>
        el.child(
          h_flex()
            .h(TAB_HEIGHT)
            .self_end()
            .flex_none()
            .items_center()
            .child(
              Button.new("restore-sidebar")
                .size(28)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(6)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .focus((s) => s.bg(t.selected))
                .accessibility_label("Show sidebar")
                .tooltip("Show sidebar")
                .on_mouse_down("left", stop)
                .on_click(toggleSidebar)
                .child(svg("mods/workspace-chrome/sidebar.svg").size(15)),
            ),
        ),
      )
      .when(hiddenLeft.length > 0, (el) => el.child(more("left", hiddenLeft)))
      .child(
        div()
          .relative()
          .flex_initial()
          .min_w(0)
          .h_full()
          .child(
            h_flex()
              .id("tab-scroll")
              .h_full()
              .items_end()
              .overflow_x_scroll()
              .track_scroll(this.scroll)
              .on_size_change((_size, scrollCx) => {
                if (active !== -1) {
                  this.scroll.scroll_to_item(active);
                  scrollCx.notify();
                }
                this.measure(scrollCx);
              })
              .children(shown.map((item, idx) => renderTabItem(item, idx))),
          )
          .when(hiddenLeft.length > 0, (el) => el.child(fade("left")))
          .when(hiddenRight.length > 0, (el) => el.child(fade("right"))),
      )
      .when(hiddenRight.length > 0, (el) => el.child(more("right", hiddenRight)))
      .child(
        div()
          .h(TAB_HEIGHT)
          .self_end()
          .flex_none()
          .flex()
          .items_center()
          .child(
            iconBtn("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () =>
              openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }),
            ),
          ),
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .h(TAB_HEIGHT)
          .self_end()
          .flex_none()
          .items_center()
          .gap(2)
          .when(hasPanelIcons && enabled.includes("orkest"), (el) =>
            el.child(panelButton("orkest", "Orkest", "mods/orkest/orkest.svg", orkestDot)),
          )
          .when(hasPanelIcons && enabled.includes("files"), (el) =>
            el.child(panelButton("files", "Files", "mods/files/file.svg")),
          )
          .when(hasPanelIcons && enabled.includes("changes"), (el) =>
            el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")),
          )
          .when(Boolean(win?.buttons), (el) =>
            el.child(
              h_flex()
                .ml(isCompact ? 0 : 14)
                .gap(isCompact ? 4 : 8)
                .flex_none()
                .child(
                  iconBtn(
                    "minimize",
                    windowIcon("min"),
                    "Minimize",
                    () => run("window.minimize"),
                    !isWindows,
                    captionSize,
                  ),
                )
                .child(
                  iconBtn(
                    "maximize",
                    windowIcon(win.maximized ? "restore" : "max"),
                    win.maximized ? "Restore" : "Maximize",
                    () => run("window.maximize"),
                    !isWindows,
                    captionSize,
                  ),
                )
                .child(
                  iconBtn(
                    "close-window",
                    windowIcon("close"),
                    "Close window",
                    () => run("window.close"),
                    !isWindows,
                    captionSize,
                  ),
                ),
            ),
          ),
      );
  }
}

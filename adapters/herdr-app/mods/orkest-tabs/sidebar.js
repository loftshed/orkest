// Sidebar layout state helpers for the Orkest workspace tab bar (`orkest-tabs`).

import { window as herdrWindow, layout, layoutOptions, run, setShared, shared } from "herdr";

export const SIDEBAR = Object.freeze({ id: "sidebar" });
export const DEFAULT_SIDEBAR_WIDTH = 268;
const MARGIN = Object.freeze({ id: "sheet-left-margin" });

export function isExpandedWidth(width) {
  return typeof width === "number" && width >= 160;
}

export function railWidth() {
  return herdrWindow()?.platform === "macos" ? 76 : 44;
}

export function sidebarMode() {
  return layoutOptions().sidebar_button === "hide" ? "hide" : "rail";
}

export function sidebarWidthKey(name = shared("layout")) {
  return JSON.stringify(["sidebar.width", name]);
}

export function resizeSidebar(px) {
  run("layout.resize", { ...SIDEBAR, px });
}

export function hideSidebar() {
  run("layout.hide", SIDEBAR);
  run("layout.show", MARGIN);
}

export function showSidebar() {
  run("layout.show", SIDEBAR);
  run("layout.hide", MARGIN);
}

export function rememberWidth(root, sidebar) {
  if (!sidebar || (!sidebar.hidden && isExpandedWidth(sidebar.size?.px))) return;
  const key = sidebarWidthKey();
  if (isExpandedWidth(shared(key))) return;
  const source = root?.cloned_from?.name;
  const inherited = [
    sidebar.size?.px,
    source ? shared(sidebarWidthKey(source)) : null,
    shared("sidebar.width"),
  ].find((w) => isExpandedWidth(w));
  if (inherited !== undefined) setShared(key, inherited);
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  const children = node?.children ?? [];
  for (const child of children) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export function toggleSidebar() {
  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  if (sidebar.hidden || !isExpandedWidth(width)) {
    rememberWidth(root, sidebar);
    const remembered = shared(sidebarWidthKey());
    let targetWidth = DEFAULT_SIDEBAR_WIDTH;
    if (isExpandedWidth(width)) targetWidth = width;
    else if (isExpandedWidth(remembered)) targetWidth = remembered;
    resizeSidebar(targetWidth);
    if (sidebar.hidden) showSidebar();
    return;
  }
  setShared(sidebarWidthKey(), width);
  if (sidebarMode() === "hide") hideSidebar();
  else resizeSidebar(railWidth());
}

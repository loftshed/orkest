// Orkest native GPUI mod for Herdr Desktop (`herdr-app`).
// Modes: Swarm | Chief | Peers | Quota. Uses 100% semantic `theme()` tokens and native GPUI components.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { Button, h_flex, Input, InputState, Tab, Tabs, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import {
  checking,
  closeOverlay,
  exec,
  hc,
  window as herdrWindow,
  home,
  nextCommand,
  notify,
  openOverlay,
  panes,
  props,
  run,
  setAgentOrder,
  setBadge,
  setShared,
  settings,
  spaces,
  terminalRows,
  terminals,
  theme,
} from "herdr";

import {
  botIconForStatus,
  buildSwarmRows,
  buildTelemetrySnapshot,
  cleanText,
  detectNotificationTransitions,
  extractPeersFromChiefStatus,
  formatTerminalRows,
  harnessIconSpec,
  isRedundantHarnessBadge,
  martianColorKey,
  MODES,
  normalizeQuotaAccounts,
  parseAgentIdentity,
  shortMartianName,
  statusLabel,
  summarizeCounts,
} from "./model.js";

const POLL_MS = 5000;
const QUOTA_TTL_MS = 45_000;

function parseJsonSafe(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function repoBasename(dir) {
  if (typeof dir !== "string" || !dir.trim()) return "";
  const trimmed = dir.replace(/\/+$/u, "");
  const parts = trimmed.split("/");
  return parts.at(-1) || trimmed;
}

export default class OrkestMod extends View {
  init(initialProps, cx) {
    const startProps = initialProps || props() || {};
    this.isBare = startProps.bare === true;
    this.mode = MODES.some((m) => m.id === startProps.mode) ? startProps.mode : "swarm";
    this.requestedRoom = typeof startProps.room === "string" ? startProps.room.trim() : "";
    this.overlayId = typeof startProps.overlay === "string" ? startProps.overlay : "";
    this.mailboxRoot =
      typeof startProps.mailboxRoot === "string" && startProps.mailboxRoot.trim()
        ? startProps.mailboxRoot.trim()
        : `${home()}/.cache/orchestrate/mailbox-v1`;

    this.focusHandle = cx.focus_handle();
    this.steerInput = InputState.new({ placeholder: "Message or steer selected agent…" });
    this.missionInput = InputState.new({ placeholder: "New mission goal for Chief…" });
    this.peerInput = InputState.new({ placeholder: "Send mailbox message to selected peer…" });

    this.rooms = [];
    this.activeRoomId = this.requestedRoom;
    this.isRoomManuallyPinned = Boolean(this.requestedRoom);
    this.lastSpaceId = "";
    this.chiefStatus = null;
    this.peers = [];
    this.quotaAccounts = [];
    this.quotaFetchedAtMs = 0;
    this.quotaUpdatedAt = "";
    this.selectedId = "";
    this.selectedPeerSession = "";
    this.showScreen = false;
    this.screenLines = [];
    this.screenLoading = false;
    this.bannerText = "";
    this.bannerLevel = "info";
    this.isRefreshing = false;
    this.isFetchingQuota = false;
    this.isSending = false;
    this.lastStatusMap = new Map();
    this.lastBadge = null;
    this.lastAgentOrderKey = "";
    this.lastTelemetryJson = "";
    this.fuelStrip = [];
    this.wasWindowVisible = herdrWindow()?.visible !== false;
    this.isDisposed = false;
    this.pollTimer = null;

    this.steerInput.on("submit", (_ev, eventCx) => {
      this.sendSteerMessage(eventCx);
    });
    this.peerInput.on("submit", (_ev, eventCx) => {
      this.sendPeerMessage(eventCx);
    });
    this.missionInput.on("submit", (_ev, eventCx) => {
      this.spawnMission(eventCx);
    });

    // `herdr-app check` executes `init()` for real: skip background processes and watches during check.
    if (checking()) return;

    this.startCommandLoop(cx);
    /* eslint-disable-next-line unicorn/no-array-method-this-argument -- GPUI Timer.every(ms, callback), not Array#every. */
    this.pollTimer = cx.timer.every(POLL_MS, (timerCx) => {
      if (this.isDisposed || herdrWindow()?.visible === false) return;
      timerCx.spawn(async (asyncCx) => {
        await this.refreshAll(asyncCx);
      });
    });
    cx.spawn(async (asyncCx) => {
      await this.refreshAll(asyncCx);
    });
  }

  close() {
    this.isDisposed = true;
    this.pollTimer?.cancel?.();
    this.pollTimer = null;
    this.steerInput?.release?.();
    this.missionInput?.release?.();
    this.peerInput?.release?.();
    this.focusHandle?.release?.();
  }

  async applyCommand(command, asyncCx) {
    switch (command) {
      case "focus": {
        this.focusHandle?.focus?.();
        return;
      }
      case "swarm":
      case "chief":
      case "peers":
      case "quota": {
        this.mode = command;
        this.focusHandle?.focus?.();
        asyncCx.notify();
        await this.refreshAll(asyncCx);
        return;
      }
      case "window": {
        this.openFloatingDesk();
        return;
      }
      case "refresh": {
        await this.refreshAll(asyncCx);
        return;
      }
      default: {
        return;
      }
    }
  }

  startCommandLoop(cx) {
    cx.spawn(async (asyncCx) => {
      while (!this.isDisposed) {
        const command = await nextCommand();
        if (this.isDisposed) return;
        await this.applyCommand(command, asyncCx);
        asyncCx.notify();
      }
    });
  }

  syncAgentOrder(rows) {
    if (checking()) return;
    const addresses = [...new Set(rows.map((r) => r.terminal).filter(Boolean))];
    const orderKey = addresses.join("|");
    if (orderKey === this.lastAgentOrderKey) return;
    this.lastAgentOrderKey = orderKey;
    setAgentOrder(addresses);
  }

  async execOrk(args, timeout = 8000) {
    const candidates = [`${home()}/.local/bin/ork`, "ork"];
    for (const bin of candidates) {
      try {
        return await exec(bin, args, { timeout });
      } catch {
        // Try fallback candidate on PATH if ~/.local/bin/ork is absent.
      }
    }
    return { code: 1, stdout: "", stderr: "ork CLI not found" };
  }

  async runOrkJson(args) {
    const result = await this.execOrk(args, 7000);
    if (result.code !== 0) return null;
    return parseJsonSafe(result.stdout);
  }

  publishTelemetry() {
    const snapshot = buildTelemetrySnapshot(this.chiefStatus, this.quotaAccounts);
    this.fuelStrip = snapshot.fuelStrip || [];
    const serialized = JSON.stringify(snapshot);
    if (serialized === this.lastTelemetryJson) return;
    this.lastTelemetryJson = serialized;
    setShared("orkest.telemetry", snapshot);
  }

  async refreshAll(cx, { forceQuota = false } = {}) {
    if (this.isRefreshing || this.isDisposed) return;
    this.isRefreshing = true;
    cx.notify();
    try {
      const now = Date.now();
      const shouldFetchQuota =
        forceQuota ||
        this.quotaAccounts.length === 0 ||
        now - this.quotaFetchedAtMs >= QUOTA_TTL_MS;

      const chiefData = await this.runOrkJson(["chief", "status", "--no-quota", "--json"]);
      if (chiefData && typeof chiefData === "object") {
        this.chiefStatus = chiefData;
        const list = Array.isArray(chiefData.rooms) ? chiefData.rooms : [];
        this.rooms = list;
        this.peers = extractPeersFromChiefStatus(chiefData);
        if (this.requestedRoom && list.some((r) => r.id === this.requestedRoom)) {
          this.activeRoomId = this.requestedRoom;
        } else if (!this.activeRoomId || list.every((r) => r.id !== this.activeRoomId)) {
          this.activeRoomId = list[0]?.id || "";
        }
      }

      if (!checking() && chiefData) {
        this.publishTelemetry();
      }

      if (shouldFetchQuota && !this.isFetchingQuota) {
        this.isFetchingQuota = true;
        cx.spawn(async (quotaCx) => {
          try {
            const quotaData = await this.runOrkJson(["quota", "--json"]);
            if (quotaData && !this.isDisposed) {
              this.quotaAccounts = normalizeQuotaAccounts(quotaData);
              this.quotaFetchedAtMs = Date.now();
              const stamp = new Date(this.quotaFetchedAtMs);
              this.quotaUpdatedAt = `${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
              if (!checking()) this.publishTelemetry();
              quotaCx.notify();
            }
          } finally {
            this.isFetchingQuota = false;
          }
        });
      }

      const rows = this.currentSwarmRows();
      this.syncAgentOrder(rows);
      const { nextMap, notifications } = detectNotificationTransitions(this.lastStatusMap, rows);
      this.lastStatusMap = nextMap;
      for (const note of notifications) {
        notify({
          title: note.title,
          body: note.body,
          level: note.level,
          ...(note.terminal && {
            action: { name: "agent.focus", args: { terminal: note.terminal } },
          }),
        });
      }

      const counts = summarizeCounts(rows);
      const nextBadge = counts.blocked > 0 ? String(counts.blocked) : null;
      if (nextBadge !== this.lastBadge) {
        this.lastBadge = nextBadge;
        setBadge(nextBadge);
      }

      if (this.showScreen) {
        await this.refreshSelectedScreen(cx);
      }
    } finally {
      this.isRefreshing = false;
      cx.notify();
    }
  }

  activeSpace() {
    const list = spaces();
    return Array.isArray(list) ? list.find((s) => s.active) || null : null;
  }

  activeRoom() {
    const space = this.activeSpace();
    if (space && space.id !== this.lastSpaceId) {
      if (this.lastSpaceId) this.isRoomManuallyPinned = false;
      this.lastSpaceId = space.id;
    }
    if (this.isRoomManuallyPinned && this.activeRoomId) {
      const pinned = this.rooms.find((r) => r.id === this.activeRoomId);
      if (pinned) return pinned;
    }
    const spaceFolder = cleanText(space?.folder || "", 300).replace(/\/+$/u, "");
    if (spaceFolder) {
      const matching = this.rooms.find((r) => {
        const roomCwd = cleanText(r?.cwd || "", 300).replace(/\/+$/u, "");
        return (
          roomCwd &&
          (roomCwd === spaceFolder ||
            roomCwd.startsWith(`${spaceFolder}/`) ||
            spaceFolder.startsWith(`${roomCwd}/`))
        );
      });
      if (matching) {
        this.activeRoomId = matching.id;
        return matching;
      }
      // Active space has no Orkest room of its own: show its live Herdr agents without borrowing another repo's room banner.
      return null;
    }
    return this.rooms.find((r) => r.id === this.activeRoomId) || this.rooms[0] || null;
  }

  currentSwarmRows() {
    const space = this.activeSpace();
    const spaceTabs = Array.isArray(space?.tabs) ? space.tabs.map((tab) => tab.id) : [];
    return buildSwarmRows({
      room: this.activeRoom(),
      spaceId: space?.id || "",
      spaceFolder: space?.folder || "",
      spaceTabIds: spaceTabs,
      terminals: terminals(),
      panes: panes(),
      peers: this.peers,
      quotaAccounts: this.quotaAccounts,
    });
  }

  selectedRow(rows) {
    if (rows.length === 0) return null;
    return rows.find((row) => row.id === this.selectedId) || rows[0];
  }

  setBanner(text, level = "info") {
    this.bannerText = cleanText(text, 120);
    this.bannerLevel = level;
  }

  openFloatingDesk() {
    openOverlay({
      mod: "orkest",
      kind: "window",
      key: "orkest-desk",
      keep: true,
      width: 480,
      height: 640,
      props: {
        mode: this.mode,
        room: this.activeRoomId,
        mailboxRoot: this.mailboxRoot,
      },
    });
  }

  async refreshSelectedScreen(cx) {
    const rows = this.currentSwarmRows();
    const row = this.selectedRow(rows);
    if (!row?.terminal) {
      this.screenLines = [];
      return;
    }
    const direct = terminalRows(row.terminal, 0, 128);
    if (direct) {
      this.screenLines = formatTerminalRows(direct, 24);
      return;
    }
    this.screenLoading = true;
    cx.notify();
    try {
      const res = await hc(["read", "--lines", "40", row.terminal]);
      this.screenLines = res.code === 0 ? res.stdout.split("\n").slice(-24) : [];
    } catch {
      this.screenLines = [];
    } finally {
      this.screenLoading = false;
      cx.notify();
    }
  }

  sendSteerMessage(cx) {
    const text = cleanText(this.steerInput.value(), 2000);
    if (!text || this.isSending) return;
    const rows = this.currentSwarmRows();
    const row = this.selectedRow(rows);
    if (!row) return;
    this.isSending = true;
    this.steerInput.set_value("");
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        if (row.terminal) {
          const res = await hc(["send", "--if", "idle", row.terminal, text, "--json"]);
          if (res.code === 0) {
            this.setBanner(`Sent to ${row.shortName}`, "done");
          } else {
            this.setBanner(`${row.shortName} is busy — queued via mailbox`, "info");
            const target = row.session || row.fullName;
            if (target) {
              await this.execOrk(["chief", "send", "--to", target, text], 8000);
            }
          }
        } else if (row.session || row.fullName) {
          const target = row.session || row.fullName;
          const res = await this.execOrk(["chief", "send", "--to", target, text], 8000);
          this.setBanner(
            res.code === 0 ? `Delivered to ${row.shortName}` : `Couldn't send to ${row.shortName}`,
            res.code === 0 ? "done" : "blocked",
          );
        }
      } catch {
        this.setBanner(`Couldn't reach ${row.shortName}`, "blocked");
      } finally {
        this.isSending = false;
        asyncCx.notify();
      }
    });
  }

  sendPeerMessage(cx) {
    const text = cleanText(this.peerInput.value(), 2000);
    const peer =
      this.peers.find((p) => p.session === this.selectedPeerSession) || this.peers[0] || null;
    if (!text || !peer?.name || this.isSending) return;
    this.isSending = true;
    this.peerInput.set_value("");
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        const target = peer.session || peer.name;
        const res = await this.execOrk(["chief", "send", "--to", target, text], 8000);
        this.setBanner(
          res.code === 0
            ? `Sent to ${shortMartianName(peer.name)}`
            : `Couldn't message ${shortMartianName(peer.name)}`,
          res.code === 0 ? "done" : "blocked",
        );
      } catch {
        this.setBanner("Couldn't send peer message", "blocked");
      } finally {
        this.isSending = false;
        asyncCx.notify();
      }
    });
  }

  spawnMission(cx) {
    const goal = cleanText(this.missionInput.value(), 1000);
    if (!goal || this.isSending) return;
    this.isSending = true;
    this.missionInput.set_value("");
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        const space = this.activeSpace();
        const focusedPane = panes().find((p) => p.focused);
        const targetCwd = space?.folder || focusedPane?.cwd || home();
        const res = await this.execOrk(
          ["chief", "spawn", "--cwd", targetCwd, "--goal", goal, "--interactive"],
          15_000,
        );
        this.setBanner(
          res.code === 0 ? "Mission spawned" : cleanText(res.stderr || "Spawn failed", 100),
          res.code === 0 ? "done" : "blocked",
        );
        await this.refreshAll(asyncCx);
      } catch {
        this.setBanner("Couldn't spawn mission", "blocked");
      } finally {
        this.isSending = false;
        asyncCx.notify();
      }
    });
  }

  handleKeyDown(event, cx) {
    const key = event?.key || "";
    if (key === "1") {
      this.mode = "swarm";
      cx.notify();
      return;
    }
    if (key === "2") {
      this.mode = "chief";
      cx.notify();
      return;
    }
    if (key === "3") {
      this.mode = "peers";
      cx.notify();
      return;
    }
    if (key === "4") {
      this.mode = "quota";
      cx.notify();
      return;
    }
    if (key === "r") {
      cx.spawn(async (asyncCx) => {
        await this.refreshAll(asyncCx);
      });
      return;
    }
    if (key === "escape") {
      if (this.showScreen) {
        this.showScreen = false;
        cx.notify();
      } else if (this.overlayId) {
        closeOverlay(this.overlayId);
      }
      return;
    }
    if (this.mode !== "swarm") return;
    const rows = this.currentSwarmRows();
    if (rows.length === 0) return;
    const currentIdx = Math.max(
      0,
      rows.findIndex((r) => r.id === this.selectedId),
    );
    switch (key) {
      case "down":
      case "j": {
        this.selectedId = rows[(currentIdx + 1) % rows.length].id;
        cx.notify();
        break;
      }
      case "up":
      case "k": {
        this.selectedId = rows[(currentIdx - 1 + rows.length) % rows.length].id;
        cx.notify();
        break;
      }
      case "enter": {
        const row = rows[currentIdx];
        if (row?.terminal) run("agent.focus", { terminal: row.terminal });
        break;
      }
      case "p": {
        const row = rows[currentIdx];
        if (row?.terminal) run("terminal.peek", { terminal: row.terminal });
        break;
      }
      case "s": {
        this.showScreen = !this.showScreen;
        cx.notify();
        if (this.showScreen) {
          cx.spawn(async (asyncCx) => {
            await this.refreshSelectedScreen(asyncCx);
          });
        }
        break;
      }
    }
  }

  renderEmblem(t) {
    return svg("mods/orkest/orkest.svg").size(15).flex_none().text_color(t.accent);
  }

  renderHarnessIcon(iconPath, tint, size, color) {
    if (!iconPath) return div().size(size).flex_none();
    return tint
      ? svg(iconPath).size(size).flex_none().text_color(color)
      : image(iconPath).size(size).flex_none();
  }

  renderStatusIndicator(status, t) {
    switch (status) {
      case "working": {
        return svg("mods/workspace-chrome/spinner.svg")
          .size(12)
          .flex_none()
          .text_color(t.working)
          .spin(900);
      }
      case "blocked": {
        return div()
          .flex_none()
          .px("6px")
          .h(18)
          .flex()
          .items_center()
          .rounded(5)
          .bg(`${t.blocked}26`)
          .text_size(10.5)
          .font_semibold()
          .text_color(t.blocked)
          .child("Needs you");
      }
      case "done": {
        return div().size(7).flex_none().rounded_full().bg(t.done);
      }
      default: {
        return div().size(7).flex_none().rounded_full().bg(t.idle);
      }
    }
  }

  renderEffortPips(level, label, isEmphasized, t) {
    if (!level) return div();
    const heights = [4, 6, 8, 10];
    const litColor = isEmphasized ? t.muted : t.dim;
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

  renderStageBadge(stage, status, t) {
    const isWorking =
      status === "working" || ["working", "testing", "review", "planning"].includes(stage);
    const isBlocked = status === "blocked" || stage === "blocked";
    const isDone =
      !isWorking && !isBlocked && (status === "done" || ["complete", "done"].includes(stage));

    if (isBlocked) {
      return div()
        .flex_none()
        .px("6px")
        .h(18)
        .flex()
        .items_center()
        .rounded(5)
        .bg(`${t.blocked}26`)
        .text_size(10.5)
        .font_semibold()
        .text_color(t.blocked)
        .child("Needs you");
    }

    if (isWorking) {
      const label = stage && stage !== "working" ? stage : "";
      return h_flex()
        .flex_none()
        .items_center()
        .gap("5px")
        .when(Boolean(label), (el) =>
          el.child(div().text_size(10.5).text_color(t.dim).child(label)),
        )
        .child(
          svg("mods/workspace-chrome/spinner.svg")
            .size(11)
            .flex_none()
            .text_color(t.working)
            .spin(900),
        );
    }

    return div()
      .size(6)
      .flex_none()
      .rounded_full()
      .bg(isDone ? t.done : `${t.muted}45`);
  }

  monoFontFamily() {
    const raw = settings()?.font_family;
    return typeof raw === "string" && raw.trim() ? raw.trim() : "";
  }

  quotaBarColor(pct, isRemaining, t, { quiet = true } = {}) {
    if (isRemaining) {
      if (pct <= 15) return t.blocked;
      if (pct <= 30) return t.working;
      return quiet ? `${t.foreground}62` : `${t.accent}cc`;
    }
    if (pct >= 85) return t.blocked;
    if (pct >= 65) return t.working;
    return quiet ? `${t.foreground}62` : `${t.accent}cc`;
  }

  renderFuelStrip(t) {
    if (!Array.isArray(this.fuelStrip) || this.fuelStrip.length === 0) return div();
    const mono = this.monoFontFamily();

    return h_flex()
      .w_full()
      .px("10px")
      .pb("8px")
      .pt("1px")
      .gap("4px")
      .items_stretch()
      .children(
        this.fuelStrip.map((fuel) => {
          const isLow = !fuel.isCredits && typeof fuel.pct === "number" && fuel.pct <= 15;
          const isMid =
            !fuel.isCredits && typeof fuel.pct === "number" && fuel.pct > 15 && fuel.pct <= 30;
          let valueText = "—";
          if (fuel.isCredits) valueText = fuel.creditsText || "—";
          else if (typeof fuel.pct === "number") valueText = `${fuel.pct}%`;

          let valueColor = t.muted;
          if (isLow) valueColor = t.blocked;
          else if (isMid) valueColor = t.working;

          const tipParts = [fuel.label || fuel.short];
          if (fuel.isCredits) {
            tipParts.push(`${fuel.fullCredits || fuel.creditsText} credit balance`);
          } else if (typeof fuel.pct === "number") {
            tipParts.push(`7d: ${fuel.pct}% left`);
            if (typeof fuel.surplusPts === "number") {
              const sign = fuel.surplusPts >= 0 ? "+" : "";
              tipParts.push(`${sign}${fuel.surplusPts} vs pace`);
            }
            if (fuel.reset) tipParts.push(`resets ${fuel.reset}`);
          }

          const pct = typeof fuel.pct === "number" ? Math.max(0, Math.min(100, fuel.pct)) : 0;
          const barColor = this.quotaBarColor(pct, true, t, { quiet: true });
          const hasPace = !fuel.isCredits && typeof fuel.pacePct === "number";

          return Button.new(`fuel-${fuel.id || fuel.short}`)
            .flex_1()
            .min_w(0)
            .px("4px")
            .py("4px")
            .gap("4px")
            .flex()
            .flex_col()
            .rounded(5)
            .tooltip(tipParts.join(" · "))
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => {
              cx.stop_propagation();
              this.mode = "quota";
              cx.notify();
            })
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .gap("2px")
                .child(
                  div()
                    .text_size(9.5)
                    .text_color(t.dim)
                    .truncate()
                    .when(Boolean(mono), (el) => el.font_family(mono))
                    .child(fuel.short),
                )
                .child(
                  div()
                    .text_size(9.5)
                    .font_medium()
                    .text_color(valueColor)
                    .whitespace_nowrap()
                    .when(Boolean(mono), (el) => el.font_family(mono))
                    .child(valueText),
                ),
            )
            .child(
              fuel.isCredits
                ? h_flex()
                    .w_full()
                    .h(4)
                    .items_center()
                    .gap(2)
                    .child(div().flex_1().h(1).bg(`${t.foreground}24`))
                    .child(div().flex_1().h(1).bg(`${t.foreground}24`))
                    .child(div().flex_1().h(1).bg(`${t.foreground}24`))
                : div()
                    .relative()
                    .w_full()
                    .h(4)
                    .rounded(2)
                    .bg(`${t.foreground}14`)
                    .child(div().h_full().w(`${pct}%`).rounded(2).bg(barColor))
                    .child(
                      div().absolute().top(0).left("50%").w(1).h_full().bg(`${t.background}58`),
                    )
                    .when(hasPace, (el) =>
                      el.child(
                        div()
                          .absolute()
                          .top(-1)
                          .left(`${Math.max(2, Math.min(98, fuel.pacePct))}%`)
                          .w(1.5)
                          .h(6)
                          .rounded(1)
                          .bg(`${t.foreground}88`),
                      ),
                    ),
            );
        }),
      );
  }

  renderQuietButton(id, childContent, t, onClick, { primary = false, disabled = false } = {}) {
    return Button.new(id)
      .disabled(disabled)
      .flex()
      .items_center()
      .justify_center()
      .gap("4px")
      .px("8px")
      .py("4px")
      .rounded(6)
      .border_1()
      .border_color(primary ? t.solid : t.border)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .text_xs()
      .font_weight(primary ? 600 : 500)
      .hover((el) => el.bg(primary ? t.accent : t.hover))
      .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
      .on_click((ev, cx) => {
        cx.stop_propagation();
        onClick(ev, cx);
      })
      .child(childContent);
  }

  renderHeader(t, counts) {
    const rowBg = this.isBare ? t.background : t.chrome;
    const refreshChild = this.isRefreshing
      ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.muted).spin(900)
      : "Refresh";

    return v_flex()
      .w_full()
      .bg(rowBg)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .h(this.isBare ? 32 : 38)
          .px(this.isBare ? "14px" : "12px")
          .items_center()
          .justify_between()
          .gap("8px")
          .child(
            h_flex()
              .items_center()
              .gap("7px")
              .min_w(0)
              .child(this.renderEmblem(t))
              .child(
                div()
                  .text_size(this.isBare ? 12.5 : 13.5)
                  .font_weight(this.isBare ? 500 : 600)
                  .text_color(t.foreground)
                  .child("Orkest"),
              )
              .child(
                counts.blocked > 0
                  ? div()
                      .flex_none()
                      .px("6px")
                      .h(18)
                      .flex()
                      .items_center()
                      .rounded(5)
                      .bg(`${t.blocked}26`)
                      .text_size(10.5)
                      .font_semibold()
                      .text_color(t.blocked)
                      .child(`${counts.blocked} waiting`)
                  : div()
                      .text_xs()
                      .text_color(t.dim)
                      .child(counts.working > 0 ? `${counts.working} active` : "Quiet"),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap("4px")
              .child(
                this.renderQuietButton("ork-refresh", refreshChild, t, (_e, cx) => {
                  cx.spawn(async (asyncCx) => {
                    await this.refreshAll(asyncCx, { forceQuota: this.mode === "quota" });
                  });
                }),
              )
              .child(
                this.overlayId
                  ? this.renderQuietButton("ork-close", "Close", t, () => {
                      closeOverlay(this.overlayId);
                    })
                  : this.renderQuietButton("ork-float", "Pop out…", t, () => {
                      this.openFloatingDesk();
                    }),
              ),
          ),
      )
      .child(
        div()
          .w_full()
          .px(this.isBare ? "10px" : "12px")
          .pb("8px")
          .pt(this.isBare ? "2px" : "0px")
          .child(
            Tabs.new("orkest-modes")
              .h_flex()
              .w_full()
              .gap("2px")
              .p("2px")
              .rounded(7)
              .bg(t.canvas)
              .border_1()
              .border_color(t.border)
              .children(
                MODES.map((mode) => {
                  const isSelected = this.mode === mode.id;
                  return Tab.new(`mode-${mode.id}`)
                    .selected(isSelected)
                    .flex_1()
                    .flex()
                    .items_center()
                    .justify_center()
                    .py("4px")
                    .px("8px")
                    .rounded(5)
                    .bg(isSelected ? t.selected : t.canvas)
                    .text_color(isSelected ? t.foreground : t.muted)
                    .text_xs()
                    .font_weight(isSelected ? 600 : 500)
                    .hover((el) => (isSelected ? el : el.bg(t.hover).text_color(t.foreground)))
                    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                    .on_click((_ev, cx) => {
                      cx.stop_propagation();
                      this.mode = mode.id;
                      cx.notify();
                      if (
                        mode.id === "quota" &&
                        (this.quotaAccounts.length === 0 ||
                          Date.now() - this.quotaFetchedAtMs >= QUOTA_TTL_MS)
                      ) {
                        cx.spawn(async (asyncCx) => {
                          await this.refreshAll(asyncCx, { forceQuota: true });
                        });
                      }
                    })
                    .child(mode.label);
                }),
              ),
          ),
      )
      .child(this.renderFuelStrip(t));
  }

  renderSwarm(t, rows, counts) {
    const room = this.activeRoom();
    const selected = this.selectedRow(rows);
    const space = this.activeSpace();
    const rowBaseBg = this.isBare ? t.background : t.surface;
    const summaryTitle = room
      ? cleanText(room.title || room.id, 64)
      : cleanText(space?.name || "Active workspace", 48);

    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        room
          ? h_flex()
              .w_full()
              .px("12px")
              .py("6px")
              .items_center()
              .justify_between()
              .gap("8px")
              .border_b_1()
              .border_color(t.border)
              .bg(rowBaseBg)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_xs()
                  .font_medium()
                  .text_color(t.muted)
                  .child(summaryTitle),
              )
              .child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .whitespace_nowrap()
                  .child(`${counts.working}/${counts.total}`),
              )
          : div(),
      )
      .child(
        rows.length === 0
          ? v_flex()
              .flex_1()
              .items_center()
              .justify_center()
              .p("24px")
              .gap("10px")
              .child(
                div()
                  .text_sm()
                  .font_weight(600)
                  .text_color(t.foreground)
                  .child("No active agents yet"),
              )
              .child(
                div()
                  .text_xs()
                  .text_color(t.muted)
                  .child("Start an agent in Herdr Desktop or launch one below."),
              )
              .child(
                h_flex()
                  .gap("8px")
                  .child(
                    this.renderQuietButton("start-claude", "Start Claude", t, () => {
                      run("terminal.open", { argv: ["claude"], place: "tab" });
                    }),
                  )
                  .child(
                    this.renderQuietButton("start-codex", "Start Codex", t, () => {
                      run("terminal.open", { argv: ["codex", "--no-daemon"], place: "tab" });
                    }),
                  ),
              )
          : v_flex()
              .flex_1()
              .min_h(0)
              .w_full()
              .p("6px")
              .gap("2px")
              .overflow_y_scrollbar()
              .children(
                rows.map((row) => {
                  const isSelected = selected?.id === row.id;
                  const sigColor = t[row.colorKey] || t.accent;
                  const botTint = isSelected || row.status === "working" ? sigColor : t.muted;
                  const leftPad = row.depth > 0 ? `${8 + row.depth * 14}px` : "8px";
                  const subtitle =
                    row.task ||
                    [row.modelShort || row.model, row.branch].filter(Boolean).join(" · ") ||
                    statusLabel(row.status);
                  const shouldShowHarnessTag =
                    !row.role && !isRedundantHarnessBadge(row.shortName, row.harness);

                  return Button.new(`agent-row-${row.id}`)
                    .w_full()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap("3px")
                    .pl(leftPad)
                    .pr("8px")
                    .py("6px")
                    .rounded(7)
                    .bg(isSelected ? t.selected : rowBaseBg)
                    .hover((el) => (isSelected ? el : el.bg(t.hover)))
                    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                    .on_click((_ev, cx) => {
                      cx.stop_propagation();
                      this.selectedId = row.id;
                      cx.notify();
                      if (this.showScreen) {
                        cx.spawn(async (asyncCx) => {
                          await this.refreshSelectedScreen(asyncCx);
                        });
                      }
                    })
                    .child(
                      h_flex()
                        .w_full()
                        .items_center()
                        .justify_between()
                        .gap("6px")
                        .child(
                          h_flex()
                            .flex_1()
                            .min_w(0)
                            .items_center()
                            .gap("6px")
                            .child(svg(row.botIcon).size(13).flex_none().text_color(botTint))
                            .child(
                              div()
                                .text_size(12.5)
                                .font_medium()
                                .text_color(t.foreground)
                                .truncate()
                                .child(row.shortName),
                            )
                            .when(Boolean(row.role), (el) =>
                              el.child(
                                div()
                                  .px("5px")
                                  .py("1px")
                                  .rounded(4)
                                  .bg(t.raised)
                                  .text_size(10)
                                  .text_color(t.dim)
                                  .whitespace_nowrap()
                                  .child(row.role),
                              ),
                            )
                            .when(shouldShowHarnessTag, (el) =>
                              el.child(this.renderHarnessIcon(row.icon, row.iconTint, 12, t.dim)),
                            )
                            .when(row.effortLevel > 0, (el) =>
                              el.child(
                                this.renderEffortPips(
                                  row.effortLevel,
                                  row.effortLabel,
                                  isSelected,
                                  t,
                                ),
                              ),
                            ),
                        )
                        .child(this.renderStageBadge(row.stage, row.status, t)),
                    )
                    .child(
                      div()
                        .w_full()
                        .pl("19px")
                        .text_xs()
                        .text_color(t.dim)
                        .truncate()
                        .child(subtitle),
                    );
                }),
              ),
      )
      .child(selected ? this.renderAgentInspector(t, selected) : div());
  }

  renderScreenChildren(t) {
    if (this.screenLoading) {
      return [div().text_xs().text_color(t.muted).child("Reading terminal…")];
    }
    if (this.screenLines.length === 0) {
      return [div().text_xs().text_color(t.muted).child("No screen output yet")];
    }
    return this.screenLines.map((line) =>
      div()
        .text_xs()
        .text_color(t.foreground)
        .child(line || " "),
    );
  }

  renderAgentInspector(t, row) {
    return v_flex()
      .w_full()
      .bg(this.isBare ? t.surface : t.chrome)
      .border_t_1()
      .border_color(t.border)
      .p("10px")
      .gap("8px")
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap("6px")
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_xs()
              .font_weight(600)
              .text_color(t.foreground)
              .tooltip(row.fullName)
              .child(row.shortName),
          )
          .child(
            h_flex()
              .items_center()
              .gap("4px")
              .child(
                row.terminal
                  ? this.renderQuietButton("act-focus", "Focus", t, () => {
                      run("agent.focus", { terminal: row.terminal });
                    })
                  : div(),
              )
              .child(
                row.terminal
                  ? this.renderQuietButton("act-peek", "Peek", t, () => {
                      run("terminal.peek", { terminal: row.terminal });
                    })
                  : div(),
              )
              .child(
                row.terminal
                  ? this.renderQuietButton(
                      "act-keep-park",
                      row.hasPane ? "Park" : "Keep",
                      t,
                      () => {
                        run(row.hasPane ? "terminal.park" : "terminal.keep", {
                          terminal: row.terminal,
                        });
                      },
                    )
                  : div(),
              )
              .child(
                row.terminal
                  ? this.renderQuietButton(
                      "act-screen",
                      this.showScreen ? "Hide" : "Screen",
                      t,
                      (_e, cx) => {
                        this.showScreen = !this.showScreen;
                        cx.notify();
                        if (this.showScreen) {
                          cx.spawn(async (asyncCx) => {
                            await this.refreshSelectedScreen(asyncCx);
                          });
                        }
                      },
                    )
                  : div(),
              ),
          ),
      )
      .child(
        this.showScreen
          ? v_flex()
              .w_full()
              .max_h(160)
              .p("8px")
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .overflow_y_scrollbar()
              .children(this.renderScreenChildren(t))
          : div(),
      )
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap("6px")
          .child(
            Input.new(this.steerInput)
              .flex_1()
              .min_w(0)
              .px("8px")
              .py("5px")
              .rounded(6)
              .bg(t.canvas)
              .border_1()
              .border_color(t.input)
              .text_color(t.foreground)
              .text_xs(),
          )
          .child(
            this.renderQuietButton(
              "act-send",
              this.isSending
                ? svg("mods/workspace-chrome/spinner.svg")
                    .size(12)
                    .text_color(t.solid_foreground)
                    .spin(900)
                : "Send",
              t,
              (_e, cx) => {
                this.sendSteerMessage(cx);
              },
              { primary: true, disabled: this.isSending },
            ),
          ),
      );
  }

  renderChief(t) {
    const rooms = this.rooms;
    const rowBaseBg = this.isBare ? t.background : t.surface;
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        rooms.length === 0
          ? v_flex()
              .flex_1()
              .items_center()
              .justify_center()
              .p("24px")
              .gap("6px")
              .child(
                div()
                  .text_sm()
                  .font_weight(600)
                  .text_color(t.foreground)
                  .child("No active swarm rooms"),
              )
              .child(
                div()
                  .text_xs()
                  .text_color(t.muted)
                  .child("Enter a goal below to spawn a new room orchestrator."),
              )
          : v_flex()
              .flex_1()
              .min_h(0)
              .w_full()
              .overflow_y_scrollbar()
              .children(
                rooms.map((room) => {
                  const blocked = Number(room?.counts?.blocked || 0);
                  const working = Number(room?.counts?.working || room?.counts?.running || 0);
                  const done = Number(room?.counts?.done || room?.counts?.completed || 0);
                  let roomStatus = "idle";
                  if (blocked > 0) roomStatus = "blocked";
                  else if (working > 0) roomStatus = "working";
                  else if (done > 0) roomStatus = "done";
                  return Button.new(`chief-room-${room.id}`)
                    .w_full()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap("4px")
                    .px("12px")
                    .py("9px")
                    .border_b_1()
                    .border_color(t.border)
                    .bg(room.id === this.activeRoomId ? t.selected : rowBaseBg)
                    .hover((el) => el.bg(t.hover))
                    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                    .on_click((_ev, cx) => {
                      cx.stop_propagation();
                      this.activeRoomId = room.id;
                      this.isRoomManuallyPinned = true;
                      this.mode = "swarm";
                      cx.notify();
                    })
                    .child(
                      h_flex()
                        .w_full()
                        .items_center()
                        .justify_between()
                        .gap("8px")
                        .child(
                          h_flex()
                            .flex_1()
                            .min_w(0)
                            .items_center()
                            .gap("6px")
                            .child(this.renderStatusIndicator(roomStatus, t))
                            .child(
                              div()
                                .text_sm()
                                .font_weight(600)
                                .text_color(t.foreground)
                                .truncate()
                                .child(cleanText(room.title || room.id, 60)),
                            ),
                        )
                        .child(
                          div()
                            .text_xs()
                            .text_color(blocked > 0 ? t.blocked : t.muted)
                            .whitespace_nowrap()
                            .child(
                              blocked > 0
                                ? `${blocked} blocked`
                                : `${working} active · ${done} done`,
                            ),
                        ),
                    )
                    .child(
                      div()
                        .w_full()
                        .pl("18px")
                        .text_xs()
                        .text_color(t.muted)
                        .truncate()
                        .child(
                          [
                            repoBasename(room.cwd),
                            shortMartianName(
                              room.coordinator?.name || room.conductor?.name || "",
                              "",
                            ),
                          ]
                            .filter(Boolean)
                            .join(" · "),
                        ),
                    );
                }),
              ),
      )
      .child(
        h_flex()
          .w_full()
          .p("10px")
          .gap("6px")
          .bg(this.isBare ? t.surface : t.chrome)
          .border_t_1()
          .border_color(t.border)
          .child(
            Input.new(this.missionInput)
              .flex_1()
              .min_w(0)
              .px("8px")
              .py("5px")
              .rounded(6)
              .bg(t.canvas)
              .border_1()
              .border_color(t.input)
              .text_color(t.foreground)
              .text_xs(),
          )
          .child(
            this.renderQuietButton(
              "chief-spawn",
              "Spawn",
              t,
              (_e, cx) => {
                this.spawnMission(cx);
              },
              { primary: true, disabled: this.isSending },
            ),
          ),
      );
  }

  renderPeers(t) {
    const selectedPeer =
      this.peers.find((p) => p.session === this.selectedPeerSession) || this.peers[0] || null;
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        this.peers.length === 0
          ? v_flex()
              .flex_1()
              .items_center()
              .justify_center()
              .p("24px")
              .child(
                div()
                  .text_xs()
                  .text_color(t.muted)
                  .child("No live Orkest peers registered on this machine."),
              )
          : v_flex()
              .flex_1()
              .min_h(0)
              .w_full()
              .p("6px")
              .gap("2px")
              .overflow_y_scrollbar()
              .children(
                this.peers.map((peer) => {
                  const isSelected = selectedPeer?.session === peer.session;
                  const isBusy = peer.state === "busy";
                  const fullName = cleanText(peer.name || peer.session, 120);
                  const sigColor = t[martianColorKey(fullName)] || t.accent;
                  const botTint = isSelected || isBusy ? sigColor : t.muted;
                  const identity = parseAgentIdentity(fullName, peer.model || "", "");
                  const iconSpec = harnessIconSpec(peer.harness);
                  const peerRowBg = this.isBare ? t.background : t.surface;
                  return Button.new(`peer-${peer.session}`)
                    .w_full()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap("3px")
                    .px("8px")
                    .py("6px")
                    .rounded(7)
                    .bg(isSelected ? t.selected : peerRowBg)
                    .hover((el) => (isSelected ? el : el.bg(t.hover)))
                    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                    .on_click((_ev, cx) => {
                      cx.stop_propagation();
                      this.selectedPeerSession = peer.session;
                      cx.notify();
                    })
                    .child(
                      h_flex()
                        .w_full()
                        .items_center()
                        .justify_between()
                        .gap("8px")
                        .child(
                          h_flex()
                            .flex_1()
                            .min_w(0)
                            .items_center()
                            .gap("6px")
                            .child(
                              svg(botIconForStatus(isBusy ? "working" : "idle"))
                                .size(13)
                                .flex_none()
                                .text_color(botTint),
                            )
                            .child(
                              div()
                                .text_size(12.5)
                                .font_medium()
                                .text_color(t.foreground)
                                .truncate()
                                .child(shortMartianName(fullName)),
                            )
                            .child(this.renderHarnessIcon(iconSpec.icon, iconSpec.tint, 12, t.dim))
                            .when(identity.effortLevel > 0, (el) =>
                              el.child(
                                this.renderEffortPips(
                                  identity.effortLevel,
                                  identity.effortLabel,
                                  isSelected,
                                  t,
                                ),
                              ),
                            ),
                        )
                        .child(
                          h_flex()
                            .gap("4px")
                            .child(
                              this.renderQuietButton(
                                `copy-${peer.session}`,
                                "Copy",
                                t,
                                (_e, cx) => {
                                  cx.write_to_clipboard(fullName);
                                  this.setBanner(`Copied ${fullName}`, "done");
                                  cx.notify();
                                },
                              ),
                            )
                            .child(
                              peer.hcTerminalId
                                ? this.renderQuietButton(
                                    `focus-${peer.session}`,
                                    "Focus",
                                    t,
                                    () => {
                                      run("agent.focus", { terminal: peer.hcTerminalId });
                                    },
                                  )
                                : div(),
                            ),
                        ),
                    )
                    .child(
                      div()
                        .w_full()
                        .pl("19px")
                        .text_xs()
                        .text_color(t.dim)
                        .truncate()
                        .child(cleanText(peer.focus || fullName, 100)),
                    );
                }),
              ),
      )
      .child(
        selectedPeer
          ? h_flex()
              .w_full()
              .p("10px")
              .gap("6px")
              .bg(this.isBare ? t.surface : t.chrome)
              .border_t_1()
              .border_color(t.border)
              .child(
                Input.new(this.peerInput)
                  .flex_1()
                  .min_w(0)
                  .px("8px")
                  .py("5px")
                  .rounded(6)
                  .bg(t.canvas)
                  .border_1()
                  .border_color(t.input)
                  .text_color(t.foreground)
                  .text_xs(),
              )
              .child(
                this.renderQuietButton(
                  "peer-send",
                  "Send",
                  t,
                  (_e, cx) => {
                    this.sendPeerMessage(cx);
                  },
                  { primary: true, disabled: this.isSending },
                ),
              )
          : div(),
      );
  }

  renderInstrumentTrack(percent, { heightPx, fillColor, pacePct = null, t }) {
    const pct = Math.max(0, Math.min(100, percent));
    const hasPace = typeof pacePct === "number";
    return div()
      .relative()
      .flex_1()
      .min_w(0)
      .h(heightPx)
      .rounded(heightPx / 2)
      .bg(`${t.foreground}14`)
      .child(
        div()
          .h_full()
          .w(`${pct}%`)
          .rounded(heightPx / 2)
          .bg(fillColor),
      )
      .child(div().absolute().top(0).left("25%").w(1).h_full().bg(`${t.background}66`))
      .child(div().absolute().top(0).left("50%").w(1).h_full().bg(`${t.background}66`))
      .child(div().absolute().top(0).left("75%").w(1).h_full().bg(`${t.background}66`))
      .when(hasPace, (el) =>
        el.child(
          div()
            .absolute()
            .top(-2)
            .left(`${Math.max(1, Math.min(99, pacePct))}%`)
            .w(1.5)
            .h(heightPx + 4)
            .rounded(1)
            .bg(`${t.foreground}b5`),
        ),
      );
  }

  renderQuotaWindowRow({ windowLabel, percent, reset, isRemaining, isPrimary, pacePct, mono, t }) {
    if (percent === null || percent === undefined) return div();
    const fillColor = this.quotaBarColor(percent, isRemaining, t, { quiet: !isPrimary });
    const isCritical = isRemaining ? percent <= 15 : percent >= 85;
    let pctColor = t.dim;
    if (isCritical) pctColor = t.blocked;
    else if (isPrimary) pctColor = t.foreground;

    const readout = reset ? `${percent}% · ${reset}` : `${percent}%`;
    return h_flex()
      .w_full()
      .items_center()
      .gap("10px")
      .child(
        div()
          .w(20)
          .flex_none()
          .text_size(10.5)
          .text_color(t.dim)
          .when(Boolean(mono), (el) => el.font_family(mono))
          .child(windowLabel),
      )
      .child(
        this.renderInstrumentTrack(percent, {
          heightPx: isPrimary ? 6 : 4,
          fillColor,
          pacePct: isPrimary ? pacePct : null,
          t,
        }),
      )
      .child(
        div()
          .w(98)
          .flex_none()
          .text_right()
          .whitespace_nowrap()
          .text_size(10.5)
          .text_color(pctColor)
          .when(Boolean(mono), (el) => el.font_family(mono))
          .child(readout),
      );
  }

  renderQuotaPaceBadge(acc, mono, t) {
    if (acc.expiringSoon) {
      return div()
        .px("6px")
        .py("1px")
        .rounded(4)
        .bg(`${t.done}1c`)
        .text_size(10)
        .text_color(t.done)
        .when(Boolean(mono), (el) => el.font_family(mono))
        .child("use before reset");
    }
    if (typeof acc.surplusPts === "number") {
      const sign = acc.surplusPts >= 0 ? "+" : "";
      const isBehind = acc.surplusPts <= -25;
      return div()
        .text_size(10)
        .text_color(isBehind ? t.working : t.dim)
        .when(Boolean(mono), (el) => el.font_family(mono))
        .child(`${sign}${acc.surplusPts} pace`);
    }
    return div();
  }

  renderQuota(t) {
    if (this.quotaAccounts.length === 0) {
      return v_flex()
        .flex_1()
        .items_center()
        .justify_center()
        .p("24px")
        .gap("6px")
        .child(
          div()
            .text_sm()
            .font_weight(600)
            .text_color(t.foreground)
            .child("No quota readings cached"),
        )
        .child(div().text_xs().text_color(t.muted).child("Click Refresh to query `ork quota`."));
    }

    const mono = this.monoFontFamily();
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scrollbar()
      .child(
        h_flex()
          .w_full()
          .px("14px")
          .py("7px")
          .items_center()
          .justify_between()
          .border_b_1()
          .border_color(t.border)
          .text_size(10.5)
          .text_color(t.dim)
          .child(div().child("Remaining · │ marks even 7d pace"))
          .when(Boolean(this.quotaUpdatedAt), (el) =>
            el.child(
              div()
                .when(Boolean(mono), (inner) => inner.font_family(mono))
                .child(this.quotaUpdatedAt),
            ),
          ),
      )
      .children(
        this.quotaAccounts.map((acc) => {
          if (acc.isCredits) {
            return h_flex()
              .w_full()
              .px("14px")
              .py("11px")
              .items_center()
              .justify_between()
              .border_b_1()
              .border_color(t.border)
              .child(
                v_flex()
                  .gap("2px")
                  .child(
                    div().text_size(12.5).font_medium().text_color(t.foreground).child(acc.label),
                  )
                  .child(div().text_size(10.5).text_color(t.dim).child("Credit balance")),
              )
              .child(
                div()
                  .text_size(12.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .when(Boolean(mono), (el) => el.font_family(mono))
                  .child(acc.creditsText),
              );
          }

          return v_flex()
            .w_full()
            .px("14px")
            .py("11px")
            .gap("7px")
            .border_b_1()
            .border_color(t.border)
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .gap("8px")
                .child(
                  h_flex()
                    .items_center()
                    .gap("6px")
                    .min_w(0)
                    .child(
                      div()
                        .text_size(12.5)
                        .font_medium()
                        .text_color(t.foreground)
                        .truncate()
                        .child(acc.label),
                    )
                    .when(!isRedundantHarnessBadge(acc.label, acc.provider), (el) =>
                      el.child(div().text_xs().text_color(t.dim).child(acc.provider)),
                    ),
                )
                .child(this.renderQuotaPaceBadge(acc, mono, t)),
            )
            .child(
              this.renderQuotaWindowRow({
                windowLabel: "7d",
                percent: acc.weekly,
                reset: acc.weekReset,
                isRemaining: Boolean(acc.isRemaining),
                isPrimary: true,
                pacePct: acc.pacePct,
                mono,
                t,
              }),
            )
            .child(
              this.renderQuotaWindowRow({
                windowLabel: "5h",
                percent: acc.fiveHour,
                reset: acc.fiveReset,
                isRemaining: Boolean(acc.isRemaining),
                isPrimary: false,
                pacePct: null,
                mono,
                t,
              }),
            );
        }),
      );
  }

  render(cx) {
    const isWindowVisible = herdrWindow()?.visible !== false;
    if (!checking() && isWindowVisible && !this.wasWindowVisible) {
      cx.spawn(async (asyncCx) => {
        await this.refreshAll(asyncCx);
      });
    }
    this.wasWindowVisible = isWindowVisible;

    const t = theme();
    const rows = this.currentSwarmRows();
    this.syncAgentOrder(rows);
    const counts = summarizeCounts(rows);

    let body;
    switch (this.mode) {
      case "chief": {
        body = this.renderChief(t);
        break;
      }
      case "peers": {
        body = this.renderPeers(t);
        break;
      }
      case "quota": {
        body = this.renderQuota(t);
        break;
      }
      default: {
        body = this.renderSwarm(t, rows, counts);
      }
    }

    return v_flex()
      .id("orkest")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(this.isBare ? t.background : t.surface)
      .text_color(t.foreground)
      .track_focus(this.focusHandle)
      .on_key_down((ev, keyCx) => {
        this.handleKeyDown(ev, keyCx);
      })
      .child(this.renderHeader(t, counts))
      .child(
        this.bannerText
          ? h_flex()
              .w_full()
              .items_center()
              .justify_between()
              .px("12px")
              .py("5px")
              .bg(t.raised)
              .border_b_1()
              .border_color(t.border)
              .child(
                div()
                  .text_xs()
                  .text_color(this.bannerLevel === "blocked" ? t.blocked : t.muted)
                  .truncate()
                  .child(this.bannerText),
              )
              .child(
                this.renderQuietButton("banner-dismiss", "×", t, (_e, dismissCx) => {
                  this.bannerText = "";
                  dismissCx.notify();
                }),
              )
          : div(),
      )
      .child(body);
  }
}

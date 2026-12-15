// Orkest native GPUI mod for Herdr Desktop (`herdr-app`).
// Modes: Inbox | Swarm | Chief | Peers | Quota. Uses 100% semantic `theme()` tokens and native GPUI components.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { Button, h_flex, Input, InputState, Tab, Tabs, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import {
  agents,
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
  setBadge,
  setShared,
  settings,
  spaces,
  terminalRows,
  terminals,
  theme,
} from "herdr";

import {
  attentionInbox,
  botIconForStatus,
  buildSwarmRows,
  buildTelemetrySnapshot,
  cleanText,
  detectNotificationTransitions,
  extractPeersFromChiefStatus,
  formatRelativeAge,
  formatResetCountdown,
  formatTerminalRows,
  harnessIconSpec,
  isRedundantHarnessBadge,
  martianColorKey,
  MODES,
  normalizeApiUsage,
  normalizeQuotaAccounts,
  parseAgentIdentity,
  parseBalanceReading,
  shortMartianName,
  statusLabel,
  summarizeCounts,
  walletBalance,
} from "./model.js";

const API_WALLETS = [
  {
    id: "openai",
    label: "OpenAI API",
    url: "https://platform.openai.com/settings/organization/billing/overview",
  },
  { id: "gemini", label: "Gemini API", url: "https://aistudio.google.com/billing" },
];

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
    this.mode = startProps.room ? "swarm" : "inbox";
    if (MODES.some((m) => m.id === startProps.mode)) this.mode = startProps.mode;
    this.inboxKey = "";
    this.showSnoozed = false;
    this.inboxInput = InputState.new({ placeholder: "Steer this agent…" });
    this.inboxInput.on("submit", (_event, eventCx) => this.sendSteerMessage(eventCx));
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

    this.editingWallet = null;
    this.balanceInput = InputState.new({ placeholder: "USD 25.00" });
    this.balanceInput.on("submit", (_event, eventCx) => this.saveBalance(eventCx));

    this.rooms = [];
    this.activeRoomId = this.requestedRoom;
    this.isRoomManuallyPinned = Boolean(this.requestedRoom);
    this.lastSpaceId = "";
    this.chiefStatus = null;
    this.peers = [];
    this.quotaAccounts = [];
    this.apiUsage = [];
    this.apiSpending = [];
    this.showUsageStats = false;
    this.quotaFetchedAtMs = 0;
    this.quotaUpdatedAt = "";
    this.selectedId = "";
    this.selectedPeerSession = "";
    this.showScreen = false;
    this.screenLines = [];
    this.screenTerminal = "";
    this.screenLoading = false;
    this.bannerText = "";
    this.bannerLevel = "info";
    this.isRefreshing = false;
    this.isFetchingQuota = false;
    this.isSending = false;
    this.lastStatusMap = new Map();
    this.lastBadge = null;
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
    this.inboxInput?.release?.();
    this.steerInput?.release?.();
    this.missionInput?.release?.();
    this.peerInput?.release?.();
    this.balanceInput?.release?.();
    this.focusHandle?.release?.();
  }

  async applyCommand(command, asyncCx) {
    switch (command) {
      case "focus": {
        this.focusHandle?.focus?.();
        return;
      }
      case "inbox":
      case "swarm":
      case "chief":
      case "peers":
      case "usage":
      case "quota": {
        this.showUsageStats = command === "usage";
        this.mode = this.showUsageStats ? "quota" : command;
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

  async runOrkJson(args, timeout = 7000) {
    const result = await this.execOrk(args, timeout);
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
            const args = ["quota", "--json"];
            for (const wallet of API_WALLETS) {
              const reading = parseJsonSafe(localStorage.getItem(`orkest.balance.${wallet.id}`));
              if (Number.isFinite(Date.parse(reading?.at))) {
                args.push(`--${wallet.id}-since`, reading.at);
              }
            }
            if (forceQuota) args.push("--refresh");
            const quotaData = await this.runOrkJson(args, 45_000);
            this.apiSpending = Array.isArray(quotaData?.apiSpending) ? quotaData.apiSpending : [];
            if (!quotaData && !this.isDisposed) {
              this.setBanner("Quota refresh failed. Check ork quota.", "blocked");
            }
            if (quotaData && !this.isDisposed) {
              this.quotaAccounts = normalizeQuotaAccounts(quotaData);
              this.apiUsage = normalizeApiUsage(quotaData);
              this.quotaFetchedAtMs = Date.now();
              const stamp = new Date(this.quotaFetchedAtMs);
              this.quotaUpdatedAt = `${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
              if (!checking()) this.publishTelemetry();
            }
          } finally {
            this.isFetchingQuota = false;
            if (!this.isDisposed) quotaCx.notify();
          }
        });
      }

      const rows = this.currentSwarmRows();
      const { nextMap, notifications } = detectNotificationTransitions(this.lastStatusMap, rows);
      this.lastStatusMap = nextMap;
      // Herdr already posts lifecycle notifications for native agents.
      const nativeAgents = new Set(
        terminals()
          .filter((term) => term.status)
          .map((term) => term.address),
      );
      for (const note of notifications) {
        if (nativeAgents.has(note.terminal)) continue;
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

  focusSession(terminal) {
    if (!terminal) {
      this.setBanner("This agent has no linked Herdr terminal.");
      return;
    }
    this.bannerText = "";
    const pane = panes().find((candidate) => candidate.terminal === terminal);
    if (pane) {
      run("pane.focus", { pane: pane.pane });
    } else {
      run("agent.focus", { terminal });
    }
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
    const row =
      this.mode === "inbox"
        ? this.inboxSelection(this.inbox())
        : this.selectedRow(this.currentSwarmRows());
    if (!row?.terminal) {
      this.screenLines = [];
      return;
    }
    this.screenTerminal = row.terminal;
    const direct = terminalRows(row.terminal, 0, 128);
    if (direct) {
      this.screenLines = formatTerminalRows(direct, 24);
      return;
    }
    this.screenLoading = true;
    cx.notify();
    try {
      const res = await hc(["read", "--lines", "40", row.terminal]);
      if (this.screenTerminal !== row.terminal) return;
      this.screenLines = res.code === 0 ? res.stdout.split("\n").slice(-24) : [];
    } catch {
      this.screenLines = [];
    } finally {
      this.screenLoading = false;
      cx.notify();
    }
  }

  sendSteerMessage(cx) {
    const isInbox = this.mode === "inbox";
    const input = isInbox ? this.inboxInput : this.steerInput;
    const text = cleanText(input.value(), 2000);
    if (!text || this.isSending) return;
    const row = isInbox
      ? this.inboxSelection(this.inbox())
      : this.selectedRow(this.currentSwarmRows());
    if (!row) return;
    this.isSending = true;
    if (!isInbox) input.set_value("");
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        if (row.terminal) {
          const res = await hc(["send", "--if", "idle", row.terminal, text, "--json"]);
          if (res.code === 0) {
            this.setBanner(`Sent to ${row.shortName}`, "done");
          } else {
            if (isInbox && !row.session) {
              this.setBanner("Agent busy. Open the session to respond.", "blocked");
              return;
            }
            const target = row.session || row.fullName;
            const delivery = await this.execOrk(["chief", "send", "--to", target, text], 8000);
            if (delivery.code !== 0) throw new Error("Mailbox delivery failed");
            this.setBanner(`Queued for ${row.shortName}`, "info");
          }
          if (isInbox && this.inboxKey === row.key && cleanText(input.value(), 2000) === text) {
            input.set_value("");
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
    if (key === "5") {
      this.mode = "inbox";
      cx.notify();
      return;
    }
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
      this.showUsageStats = false;
      this.mode = "quota";
      cx.notify();
      return;
    }
    if (key === "r") {
      cx.spawn(async (asyncCx) => {
        await this.refreshAll(asyncCx, { forceQuota: this.mode === "quota" });
      });
      return;
    }
    if (key === "escape") {
      if (this.showUsageStats) {
        this.showUsageStats = false;
        cx.notify();
      } else if (this.showScreen) {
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
        if (row?.terminal) this.focusSession(row.terminal);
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
      .flex_wrap()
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
          if (fuel.stale) {
            tipParts.push(fuel.stale);
            valueText = "Stale";
            valueColor = t.accent;
          }
          if (fuel.isCredits) {
            tipParts.push(`${fuel.fullCredits || fuel.creditsText} credit balance`);
          } else if (typeof fuel.pct === "number") {
            tipParts.push(`${fuel.windowLabel} · ${fuel.pct}% left`);
            if (typeof fuel.surplusPts === "number") {
              const sign = fuel.surplusPts >= 0 ? "+" : "";
              tipParts.push(`${sign}${fuel.surplusPts} vs pace`);
            }
            if (fuel.reset) tipParts.push(`resets ${fuel.reset}`);
          }

          const pct = typeof fuel.pct === "number" ? Math.max(0, Math.min(100, fuel.pct)) : 0;
          const barColor = this.quotaBarColor(pct, true, t, { quiet: true });
          const hasPace = !fuel.stale && !fuel.isCredits && typeof fuel.pacePct === "number";

          return Button.new(`fuel-${fuel.id || fuel.short}`)
            .flex_1()
            .flex_basis(80)
            .min_w(72)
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
              fuel.isCredits || fuel.stale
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
    const activity = counts.working > 0 ? `${counts.working} active` : "Quiet";
    const context = this.mode === "inbox" ? "All spaces" : activity;
    const checked = this.quotaUpdatedAt ? `Checked ${this.quotaUpdatedAt}` : "Checking…";
    const refreshChild =
      this.isRefreshing || this.isFetchingQuota
        ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.muted).spin(900)
        : "Refresh";

    return v_flex()
      .w_full()
      .bg(t.chrome)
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
                counts.blocked > 0 && this.mode !== "quota"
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
                      .child(this.mode === "quota" ? checked : context),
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
              .bg(t.input)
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
                    .px("3px")
                    .rounded(5)
                    .bg(isSelected ? t.selected : t.canvas)
                    .text_color(isSelected ? t.foreground : t.muted)
                    .text_xs()
                    .font_weight(isSelected ? 600 : 500)
                    .hover((el) => (isSelected ? el : el.bg(t.hover).text_color(t.foreground)))
                    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                    .on_click((_ev, cx) => {
                      cx.stop_propagation();
                      this.showUsageStats = false;
                      this.mode = mode.id;
                      cx.notify();
                      if (
                        mode.id === "quota" &&
                        (this.quotaAccounts.length === 0 ||
                          Date.now() - this.quotaFetchedAtMs >= QUOTA_TTL_MS)
                      ) {
                        cx.spawn(async (asyncCx) => {
                          await this.refreshAll(asyncCx);
                        });
                      }
                    })
                    .child(mode.label);
                }),
              ),
          ),
      )
      .when(this.mode === "inbox", (el) => el.child(this.renderHealth(t)))
      .when(this.mode !== "quota" && this.mode !== "inbox", (el) =>
        el.child(this.renderFuelStrip(t)),
      );
  }

  inbox() {
    const rows = buildSwarmRows({ terminals: terminals(), panes: panes() });
    const snoozes = parseJsonSafe(localStorage.getItem("inbox.snoozes")) || {};
    return attentionInbox(rows, agents(), snoozes);
  }

  inboxSelection(inbox) {
    return [...inbox.waiting, ...inbox.recent].find((item) => item.key === this.inboxKey);
  }

  renderHealth(t) {
    const pools = this.fuelStrip.filter((item) => !item.isCredits && !item.stale);
    const low = pools.filter((item) => Math.min(item.pct, item.fiveHour ?? 100) <= 15);
    const stale = this.quotaAccounts.filter((item) => item.stale || item.unavailable);
    const labels = [this.quotaFetchedAtMs ? `${pools.length} pools` : "Checking…"];
    if (low.length > 0) labels.push(`${low.length} low`);
    if (stale.length > 0) labels.push(`${stale.length} stale or missing`);
    return h_flex()
      .id("inbox-health")
      .w_full()
      .px(14)
      .py(7)
      .gap(6)
      .items_center()
      .bg(t.canvas)
      .hover((el) => el.bg(t.hover))
      .cursor_pointer()
      .on_click((_event, cx) => {
        this.mode = "quota";
        cx.notify();
      })
      .child(div().text_xs().font_medium().child("Quota"))
      .child(div().flex_1().text_size(11).text_color(t.dim).child(labels.join(" · ")))
      .children(
        pools.slice(0, 8).map((item) =>
          div()
            .id(`health-${item.id}`)
            .tooltip(`${item.label} · ${item.pct}% remaining`)
            .w(6)
            .h(12)
            .rounded(2)
            .bg(low.includes(item) ? t.blocked : t.done),
        ),
      );
  }

  renderInbox(t, inbox) {
    const selected = this.inboxSelection(inbox);
    const groups = [
      ["Needs you", inbox.waiting, t.blocked],
      ["Finished in the last hour", inbox.recent, t.done],
    ];
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .px(10)
          .gap(5)
          .when(inbox.waiting.length === 0 && inbox.recent.length === 0, (el) =>
            el.child(
              div().py(14).text_sm().text_color(t.muted).child("Nothing needs your attention"),
            ),
          )
          .children(
            groups
              .filter(([, items]) => items.length)
              .map(([title, items, color]) =>
                v_flex()
                  .w_full()
                  .gap(4)
                  .child(
                    h_flex()
                      .items_center()
                      .gap(6)
                      .pt(10)
                      .pb(3)
                      .child(div().size(6).rounded_full().bg(color))
                      .child(div().text_xs().font_semibold().child(title))
                      .child(div().text_xs().text_color(t.dim).child(String(items.length))),
                  )
                  .children(
                    items.map((item) => this.renderInboxItem(t, item, selected?.key === item.key)),
                  ),
              ),
          )
          .when(inbox.snoozed.length > 0, (el) =>
            el
              .child(
                this.renderQuietButton(
                  "toggle-snoozed",
                  `${this.showSnoozed ? "Hide" : "Show"} snoozed (${inbox.snoozed.length})`,
                  t,
                  (_ev, cx) => {
                    this.showSnoozed = !this.showSnoozed;
                    cx.notify();
                  },
                ),
              )
              .when(this.showSnoozed, (list) =>
                list.children(inbox.snoozed.map((item) => this.renderInboxItem(t, item, false))),
              ),
          ),
      )
      .when(Boolean(selected), (el) => el.child(this.renderAgentInspector(t, selected)));
  }

  renderInboxItem(t, item, isSelected) {
    const isSnoozed = item.until > Date.now();
    const repo = repoBasename(item.cwd);
    const context = [...new Set([item.space, repo, item.branch].filter(Boolean))].join(" · ");
    const age = isSnoozed ? formatResetCountdown(item.until) : formatRelativeAge(item.since);
    return v_flex()
      .w_full()
      .p(9)
      .rounded(7)
      .gap(5)
      .bg(isSelected ? t.selected : t.surface)
      .id(`inbox-${item.id}`)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click(() => this.focusSession(item.terminal))
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(this.renderHarnessIcon(item.icon, item.iconTint, 14, t.muted))
          .child(
            div()
              .min_w(0)
              .flex_1()
              .truncate()
              .text_size(13)
              .font_semibold()
              .tooltip(item.fullName)
              .child(item.shortName),
          )
          .child(div().text_size(11).text_color(t.dim).child(age)),
      )
      .when(Boolean(context), (el) =>
        el.child(div().truncate().text_size(11).text_color(t.dim).child(context)),
      )
      .when(Boolean(item.task), (el) =>
        el.child(div().text_xs().text_color(t.muted).child(item.task)),
      )
      .child(
        h_flex()
          .items_center()
          .gap(5)
          .pt(2)
          .child(
            this.renderQuietButton(
              `open-${item.id}`,
              "Open",
              t,
              () => this.focusSession(item.terminal),
              { primary: true },
            ),
          )
          .when(!isSnoozed, (el) =>
            el.child(
              this.renderQuietButton(
                `details-${item.id}`,
                isSelected ? "Hide" : "Details",
                t,
                (_ev, cx) => {
                  if (this.inboxKey !== item.key) this.inboxInput.set_value("");
                  this.inboxKey = isSelected ? "" : item.key;
                  this.showScreen = false;
                  this.screenLines = [];
                  cx.notify();
                },
              ),
            ),
          )
          .child(div().flex_1())
          .child(
            this.renderQuietButton(
              `snooze-${item.id}`,
              isSnoozed ? "Restore" : "Snooze 15m",
              t,
              (_ev, cx) => {
                const snoozes = parseJsonSafe(localStorage.getItem("inbox.snoozes")) || {};
                const now = Date.now();
                for (const key of Object.keys(snoozes)) {
                  if (snoozes[key] <= now) delete snoozes[key];
                }
                if (isSnoozed) delete snoozes[item.key];
                else snoozes[item.key] = now + 15 * 60_000;
                localStorage.setItem("inbox.snoozes", JSON.stringify(snoozes));
                cx.notify();
              },
            ),
          ),
      );
  }

  renderSwarm(t, rows, counts) {
    const room = this.activeRoom();
    const selected = this.selectedRow(rows);
    const space = this.activeSpace();
    const rowBaseBg = this.isBare ? t.chrome : t.surface;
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
                      this.focusSession(row.terminal);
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
        this.showScreen && this.screenTerminal === row.terminal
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
            Input.new(this.mode === "inbox" ? this.inboxInput : this.steerInput)
              .flex_1()
              .min_w(0)
              .px("8px")
              .py("5px")
              .rounded(6)
              .bg(t.input)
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
    const rowBaseBg = this.isBare ? t.chrome : t.surface;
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
              .bg(t.input)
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
                  const peerRowBg = this.isBare ? t.chrome : t.surface;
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
                      this.focusSession(peer.hcTerminalId);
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

  renderQuotaCell(percent, reset, acc, mono, t) {
    const cell = v_flex().w(76).flex_none().items_end().gap(2);
    if (percent == null) return cell.child(div().text_xs().text_color(t.dim).child("—"));
    const color = this.quotaBarColor(percent, acc.isRemaining, t, { quiet: false });
    return cell
      .tooltip(reset ? `Resets in ${reset}` : "Reset time unavailable")
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(5)
          .child(
            div()
              .flex_1()
              .h(4)
              .rounded(2)
              .bg(`${t.foreground}20`)
              .child(div().h_full().w(`${percent}%`).rounded(2).bg(color)),
          )
          .child(
            div()
              .w(34)
              .text_right()
              .text_size(12)
              .font_semibold()
              .text_color(acc.stale ? t.muted : t.foreground)
              .when(Boolean(mono), (el) => el.font_family(mono))
              .child(`${percent}%`),
          ),
      )
      .when(Boolean(reset), (el) =>
        el.child(div().text_size(11).text_color(t.muted).child(`↻ ${reset}`)),
      );
  }

  renderQuotaPool(acc, mono, t) {
    const [name, ...parts] = acc.label.split(" · ");
    if (parts.length > 1 && parts.at(-1) === "all models") parts.pop();
    const subtitle = parts.join(" · ");
    const hints = [acc.label, acc.advice];
    if (acc.expiringSoon) hints.push("Use before reset");
    if (typeof acc.surplusPts === "number") hints.push(`${acc.surplusPts} vs pace`);
    const status = acc.stale || (acc.unavailable ? "Unavailable" : "");
    const hasStandard = acc.fiveHour != null || acc.weekly != null;
    return v_flex()
      .w_full()
      .flex_none()
      .px(12)
      .py(6)
      .gap(3)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .when(hasStandard, (row) => row.items_start())
          .gap(10)
          .child(
            v_flex()
              .min_w(0)
              .flex_1()
              .tooltip(hints.filter(Boolean).join(" · "))
              .child(this.renderQuotaLabel({ ...acc, label: name }, t))
              .when(Boolean(subtitle), (el) =>
                el.child(div().pl(21).truncate().text_size(11).text_color(t.muted).child(subtitle)),
              ),
          )
          .when(hasStandard, (el) =>
            el
              .child(this.renderQuotaCell(acc.fiveHour, acc.fiveReset, acc, mono, t))
              .child(this.renderQuotaCell(acc.weekly, acc.weekReset, acc, mono, t)),
          )
          .when(!hasStandard && Boolean(status), (el) =>
            el.child(div().text_size(11).text_color(t.accent).child(status)),
          ),
      )
      .when(hasStandard && Boolean(status), (el) =>
        el.child(div().pl(21).text_size(11).text_color(t.accent).child(status)),
      )
      .children(
        (acc.otherWindows || []).map((item) =>
          h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .pl(21)
            .child(div().text_xs().text_color(t.muted).child(item.windowLabel))
            .child(this.renderQuotaCell(item.percent, item.reset, acc, mono, t)),
        ),
      );
  }

  saveBalance(cx) {
    if (!this.editingWallet) return;
    const value = this.balanceInput.value().trim();
    const amount = parseBalanceReading(value);
    if (value && !amount) {
      this.setBanner("Enter an amount such as USD 25.00, or leave blank to clear.", "blocked");
      cx.notify();
      return;
    }
    if (amount) {
      const at = new Date().toISOString();
      localStorage.setItem(
        this.editingWallet,
        JSON.stringify({ amount, at, date: at.slice(0, 10) }),
      );
    } else {
      localStorage.removeItem(this.editingWallet);
    }
    this.editingWallet = null;
    this.quotaFetchedAtMs = 0;
    this.bannerText = "";
    cx.notify();
  }

  renderApiWallet(wallet, t) {
    const key = `orkest.balance.${wallet.id}`;
    const reading = parseJsonSafe(localStorage.getItem(key));
    const balance = walletBalance(
      reading,
      this.apiSpending.find((item) => item.label === wallet.label),
    );
    const isEditing = this.editingWallet === key;
    const action = balance ? "Edit" : "Set balance";
    return v_flex()
      .w_full()
      .flex_none()
      .px(12)
      .py(6)
      .gap(4)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap(6)
          .child(
            Button.new(`billing-${wallet.id}`)
              .text_size(12.5)
              .font_medium()
              .text_color(t.foreground)
              .tooltip("Open billing dashboard")
              .hover((el) => el.text_color(t.accent))
              .on_click((_event, cx) => cx.open_url(wallet.url))
              .child(`${wallet.label} ↗`),
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .when(!isEditing && !balance, (el) =>
                el.child(
                  div()
                    .text_size(10.5)
                    .text_color(t.muted)
                    .tooltip(
                      "API keys cannot read prepaid credit. Open billing to check your balance.",
                    )
                    .child("Manual"),
                ),
              )
              .when(!isEditing && Boolean(balance), (el) =>
                el.child(div().text_size(13).font_semibold().child(balance.amount)),
              )
              .child(
                this.renderQuietButton(
                  `edit-${wallet.id}`,
                  isEditing ? "Cancel" : action,
                  t,
                  (_ev, cx) => {
                    this.editingWallet = isEditing ? null : key;
                    this.balanceInput.set_value(reading?.amount || "");
                    if (!isEditing) this.balanceInput.focus();
                    cx.notify();
                  },
                ),
              ),
          ),
      )
      .when(isEditing, (row) =>
        row.child(
          h_flex()
            .w_full()
            .gap(6)
            .items_center()
            .child(
              Input.new(this.balanceInput)
                .flex_1()
                .min_w(0)
                .px(8)
                .py(5)
                .rounded(5)
                .bg(t.input)
                .text_xs(),
            )
            .child(
              this.renderQuietButton("save-balance", "Save", t, (_ev, cx) => this.saveBalance(cx)),
            ),
        ),
      )
      .when(!isEditing && Boolean(balance), (row) =>
        row
          .child(
            div().text_size(11).text_color(t.muted).child(`${balance.status} · ${balance.detail}`),
          )
          .when(Boolean(balance.latest), (el) =>
            el.child(
              div().text_size(11).text_color(t.dim).child(`Latest usage · ${balance.latest}`),
            ),
          ),
      );
  }

  renderQuota(t) {
    const mono = this.monoFontFamily();
    const balances = this.quotaAccounts.filter((acc) => acc.isCredits);
    const credits = balances.filter((acc) => !acc.isPrepaidApi);
    const prepaid = balances.filter((acc) => acc.isPrepaidApi);
    const renderBalance = (acc) =>
      this.renderAmount(
        acc,
        acc.creditsText,
        acc.depleted ? t.blocked : t.done,
        t,
        mono,
        acc.details,
      );
    const usage = this.apiUsage;
    const windows = this.quotaAccounts.filter((acc) => !acc.isCredits);
    const heading = (title, control) =>
      h_flex()
        .w_full()
        .flex_none()
        .px(12)
        .py(6)
        .bg(t.canvas)
        .items_center()
        .justify_between()
        .child(div().text_xs().font_semibold().text_color(t.foreground).child(title))
        .child(control);
    const toggleStats = this.renderQuietButton(
      "toggle-usage",
      this.showUsageStats ? "Back to quota" : "Usage stats",
      t,
      (_event, cx) => {
        this.showUsageStats = !this.showUsageStats;
        cx.notify();
      },
    );
    if (this.showUsageStats) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .w_full()
        .overflow_y_scrollbar()
        .child(heading("API spending", toggleStats))
        .when(usage.length === 0, (el) =>
          el.child(div().p(14).text_xs().text_color(t.dim).child("No spending data available")),
        )
        .children(
          usage.map((acc) => this.renderAmount(acc, acc.amount, t.working, t, mono, [acc.period])),
        );
    }
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scrollbar()
      .when(windows.length > 0, (el) =>
        el.child(
          heading(
            "Remaining",
            h_flex()
              .gap(10)
              .children(
                ["5 hours", "7 days"].map((label) =>
                  div().w(76).text_right().text_xs().font_medium().text_color(t.muted).child(label),
                ),
              ),
          ),
        ),
      )
      .children(windows.map((acc) => this.renderQuotaPool(acc, mono, t)))
      .when(credits.length > 0, (el) =>
        el.child(heading("Credit balances", div())).children(credits.map(renderBalance)),
      )
      .child(heading("Prepaid API balances", toggleStats))
      .children(prepaid.map(renderBalance))
      .children(
        API_WALLETS.filter((wallet) => balances.every((acc) => acc.accountId !== wallet.id)).map(
          (wallet) => this.renderApiWallet(wallet, t),
        ),
      );
  }

  renderQuotaLabel(acc, t) {
    const icon = harnessIconSpec(acc.provider);
    return h_flex()
      .min_w(0)
      .gap(7)
      .items_center()
      .child(this.renderHarnessIcon(icon.icon, icon.tint, 14, t.muted))
      .child(
        div()
          .min_w(0)
          .truncate()
          .text_size(12.5)
          .font_medium()
          .text_color(t.foreground)
          .child(acc.label),
      );
  }

  renderAmount(acc, amount, color, t, mono, details = []) {
    const canExpand = Boolean(acc.isCredits) && details.length > 0;
    const isExpanded = canExpand && this.expandedCredit === acc.id;
    const row = canExpand
      ? Button.new(`credit-${acc.id}`)
          .flex()
          .flex_col()
          .hover((el) => el.bg(t.hover))
          .on_click((_event, cx) => {
            this.expandedCredit = isExpanded ? null : acc.id;
            cx.notify();
          })
      : v_flex();
    return row
      .w_full()
      .flex_none()
      .px(12)
      .py(7)
      .gap(4)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .items_center()
              .gap(4)
              .child(this.renderQuotaLabel(acc, t))
              .when(canExpand, (el) =>
                el.child(
                  div()
                    .text_color(t.muted)
                    .child(isExpanded ? "⌃" : "⌄"),
                ),
              ),
          )
          .when(acc.isCredits && !acc.stale, (el) =>
            el.child(div().text_size(10.5).text_color(t.muted).child("Live")),
          )
          .child(
            div()
              .flex_none()
              .text_size(13)
              .font_semibold()
              .text_color(acc.stale ? t.accent : color)
              .when(Boolean(mono), (value) => value.font_family(mono))
              .child(amount),
          ),
      )
      .when(Boolean(acc.stale), (row) =>
        row.child(div().text_xs().text_color(t.accent).child(acc.stale)),
      )
      .when(!canExpand || isExpanded, (el) =>
        el.children(
          details.map((line) => div().pl(21).text_size(11).text_color(t.muted).child(line)),
        ),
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
    if (this.mode !== "quota") this.showUsageStats = false;
    const inbox = this.mode === "inbox" ? this.inbox() : null;
    const rows = inbox ? [] : this.currentSwarmRows();
    const counts = summarizeCounts(rows);

    let body;
    switch (this.mode) {
      case "inbox": {
        body = this.renderInbox(t, inbox);
        break;
      }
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
      .bg(this.isBare ? t.chrome : t.surface)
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

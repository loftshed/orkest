// Orkest native GPUI mod for Herdr Desktop (`herdr-app`).
// Agents and Usage share a single dock or floating view.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { Button, h_flex, Input, InputState, ScrollHandle, Toggle, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import {
  agents,
  appHome,
  checking,
  closeOverlay,
  exec,
  focused,
  hc,
  window as herdrWindow,
  home,
  nextCommand,
  notify,
  openOverlay,
  panes,
  props,
  readTextFile,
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
  agentDirectory,
  attentionInbox,
  balanceEditor,
  buildTelemetrySnapshot,
  cleanText,
  destination,
  detectNotificationTransitions,
  extractPeersFromChiefStatus,
  formatRelativeAge,
  formatResetCountdown,
  formatTerminalRows,
  groupInbox,
  harnessIconSpec,
  latestBalance,
  normalizeApiUsage,
  normalizeQuotaAccounts,
  parseBalanceReading,
  quotaWindow,
  statusLabel,
  summarizeCounts,
  usageSummary,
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
    this.mode = destination(startProps.mode);
    this.allSpaces = Boolean(
      startProps.allSpaces || startProps.room || startProps.mode === "peers",
    );
    this.showMission = startProps.mode === "chief";
    this.mailOnly = false;
    this.inboxKey = "";
    this.showSnoozed = false;
    this.idleExpanded = null;
    this.inboxInput = InputState.new({ placeholder: "Message…" });
    this.inboxInput.on("submit", (_event, eventCx) => this.sendSteerMessage(eventCx));
    this.requestedRoom = typeof startProps.room === "string" ? startProps.room.trim() : "";
    this.overlayId = typeof startProps.overlay === "string" ? startProps.overlay : "";
    this.mailboxRoot =
      typeof startProps.mailboxRoot === "string" && startProps.mailboxRoot.trim()
        ? startProps.mailboxRoot.trim()
        : `${home()}/.cache/orchestrate/mailbox-v1`;

    this.focusHandle = cx.focus_handle();
    this.drawerFocus = cx.focus_handle();
    this.agentScroll = ScrollHandle.new();
    this.deckHeight = 0;
    this.deckWidth = 0;
    this.missionInput = InputState.new({ placeholder: "New mission goal for Chief…" });

    this.externalBalances = new Map();
    this.editingWallet = null;
    this.balanceCurrency = "USD";
    this.balanceInput = InputState.new({ placeholder: "0.00" });
    this.balanceInput.on("submit", (_event, eventCx) => this.saveBalance(eventCx));

    for (const input of [this.balanceInput, this.missionInput, this.inboxInput]) {
      input.on("focus", (_event, eventCx) => {
        this.focusedInput = input;
        eventCx.notify();
      });
      input.on("blur", (_event, eventCx) => {
        if (this.focusedInput === input) this.focusedInput = null;
        eventCx.notify();
      });
    }
    this.rooms = [];
    this.lastSpaceId = "";
    this.chiefStatus = null;
    this.peers = [];
    this.quotaAccounts = [];
    this.apiUsage = [];
    this.apiSpending = [];
    this.quotaFetchedAtMs = 0;
    this.quotaUpdatedAt = "";
    this.quotaFailed = false;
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
    this.wasWindowVisible = herdrWindow()?.visible !== false;
    this.isDisposed = false;
    this.pollTimer = null;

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
    this.missionInput?.release?.();
    this.balanceInput?.release?.();
    this.focusHandle?.release?.();
    this.drawerFocus?.release?.();
    this.agentScroll.release();
  }

  async applyCommand(command, asyncCx) {
    switch (command) {
      case "focus": {
        this.focusHandle?.focus?.();
        return;
      }
      case "agents":
      case "inbox":
      case "swarm":
      case "chief":
      case "peers":
      case "usage":
      case "quota": {
        this.navigate(command);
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
      await this.refreshBalances();
      if (this.isDisposed) return;
      const now = Date.now();
      const shouldFetchQuota =
        forceQuota ||
        (this.mode === "usage" &&
          (this.quotaFetchedAtMs === 0 || now - this.quotaFetchedAtMs >= QUOTA_TTL_MS));

      const chiefData = await this.runOrkJson(["chief", "status", "--no-quota", "--json"]);
      if (chiefData && typeof chiefData === "object") {
        this.chiefStatus = chiefData;
        const list = Array.isArray(chiefData.rooms) ? chiefData.rooms : [];
        this.rooms = list;
        this.peers = extractPeersFromChiefStatus(chiefData);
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
              const reading = this.walletReading(wallet.id);
              if (Number.isFinite(Date.parse(reading?.at))) {
                args.push(`--${wallet.id}-since`, reading.at);
              }
            }
            if (forceQuota) args.push("--refresh");
            const quotaData = await this.runOrkJson(args, 45_000);
            if (this.isDisposed) return;
            if (
              !Array.isArray(quotaData?.sections) &&
              !Array.isArray(quotaData?.accounts) &&
              !Array.isArray(quotaData)
            ) {
              this.quotaFailed = true;
              return;
            }
            const accounts = normalizeQuotaAccounts(quotaData);
            const usage = normalizeApiUsage(quotaData);
            this.apiSpending = Array.isArray(quotaData.apiSpending) ? quotaData.apiSpending : [];
            this.quotaAccounts = accounts;
            this.apiUsage = usage;
            this.quotaFailed = false;
            this.quotaFetchedAtMs = Date.now();
            const stamp = new Date(this.quotaFetchedAtMs);
            this.quotaUpdatedAt = `${stamp.getMonth() + 1}/${stamp.getDate()} · ${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
            if (!checking()) this.publishTelemetry();
          } catch {
            this.quotaFailed = true;
          } finally {
            this.isFetchingQuota = false;
            if (!this.isDisposed) quotaCx.notify();
          }
        });
      }

      const { rows } = this.directory(true);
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

      if (this.mode === "agents" && this.showScreen) {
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

  selectAgent(item) {
    this.inboxKey = item?.key || "";
    this.inboxInput.set_value("");
    this.mailOnly = false;
    this.showScreen = false;
    this.screenLines = [];
    this.screenTerminal = "";
  }

  navigate(command) {
    this.mode = destination(command);
    if (this.mode === "agents") {
      this.editingWallet = null;
      this.showMission = command === "chief";
    }
    if (!["peers", "swarm", "inbox"].includes(command)) {
      return;
    }

    this.allSpaces = command !== "swarm";
    this.requestedRoom = "";
    this.selectAgent(null);
  }

  directory(isGlobal = false) {
    const space = this.activeSpace();
    if (!isGlobal && space?.id !== this.lastSpaceId) {
      if (this.lastSpaceId && !this.allSpaces) {
        this.requestedRoom = "";
        this.selectAgent(null);
      }
      this.lastSpaceId = space?.id;
    }
    return agentDirectory({
      space,
      allSpaces: isGlobal || this.allSpaces,
      roomId: isGlobal ? "" : this.requestedRoom,
      terminals: terminals(),
      panes: panes(),
      agents: agents(),
      rooms: this.rooms,
      peers: this.peers,
    });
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
        room: this.requestedRoom,
        allSpaces: this.allSpaces,
        mailboxRoot: this.mailboxRoot,
      },
    });
  }

  async refreshSelectedScreen(cx) {
    const row = this.inboxSelection(this.inbox());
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
    const row = this.inboxSelection(this.inbox());
    const input = this.inboxInput;
    const text = cleanText(input.value(), 2000);
    if (!row || !text || this.isSending) return;
    const mailbox = this.mailOnly || !row.terminal;
    if (mailbox && !row.session) return;
    this.isSending = true;
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        let queued = mailbox;
        if (!queued) {
          const res = await hc(["send", "--if", "idle", row.terminal, text, "--json"]);
          queued = res.code !== 0;
        }
        if (queued) {
          if (!row.session) {
            this.setBanner("Agent busy. Open the session to respond.", "blocked");
            return;
          }
          const res = await this.execOrk(["chief", "send", "--to", row.session, text], 8000);
          if (res.code !== 0) throw new Error("Mailbox delivery failed");
        }
        this.setBanner(queued ? `Queued for ${row.shortName}` : `Sent to ${row.shortName}`, "done");
        if (this.inboxKey === row.key && cleanText(input.value(), 2000) === text)
          input.set_value("");
      } catch {
        this.setBanner(`Couldn't reach ${row.shortName}`, "blocked");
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

  toggleUsage(open, cx) {
    this.mode = open ? "usage" : "agents";
    if (!open) this.editingWallet = null;
    this.drawerFocus.focus();
    cx.notify();
    if (
      open &&
      (!this.quotaFetchedAtMs ||
        this.quotaFailed ||
        Date.now() - this.quotaFetchedAtMs >= QUOTA_TTL_MS)
    ) {
      cx.spawn(async (asyncCx) => {
        await this.refreshAll(asyncCx);
      });
    }
  }

  handleKeyDown(event, cx) {
    const key = event?.key || "";
    const atRoot = this.focusHandle.is_focused();
    const atDrawer = this.drawerFocus?.is_focused();
    if (key === "escape" && !atRoot && (!atDrawer || this.editingWallet)) {
      cx.stop_propagation();
      if (this.mode === "usage") {
        this.editingWallet = null;
        this.drawerFocus.focus();
      } else this.focusHandle.focus();
      cx.notify();
      return;
    }
    if (!atRoot && !atDrawer) return;
    if (key === "4" || (key === "escape" && this.mode === "usage" && !this.editingWallet)) {
      cx.stop_propagation();
      this.toggleUsage(this.mode !== "usage", cx);
      return;
    }
    // Enter and Space on the native toggle belong to GPUI.
    if (atDrawer && (key === "enter" || key === "space")) return;
    const shortcut = { 1: "agents", 2: "chief", 3: "peers", 5: "inbox" }[key];
    if (shortcut) {
      this.navigate(shortcut);
      this.focusHandle.focus();
      cx.notify();
      return;
    }
    if (key === "r") {
      cx.spawn(async (asyncCx) => {
        await this.refreshAll(asyncCx, { forceQuota: this.mode === "usage" });
      });
      return;
    }
    if (key === "escape") {
      if (this.editingWallet) {
        this.editingWallet = null;
        cx.notify();
      } else if (this.showMission) {
        this.showMission = false;
        cx.notify();
      } else if (this.showScreen) {
        this.showScreen = false;
        cx.notify();
      } else if (this.overlayId) {
        closeOverlay(this.overlayId);
      }
      return;
    }
    if (this.mode !== "agents") return;
    const rows = this.inbox().visible;
    if (rows.length === 0) return;
    const currentIdx = rows.findIndex((r) => r.key === this.inboxKey);
    switch (key) {
      case "down":
      case "j": {
        this.selectAgent(rows[(currentIdx + 1) % rows.length]);
        cx.notify();
        break;
      }
      case "up":
      case "k": {
        this.selectAgent(
          rows[(currentIdx === -1 ? rows.length - 1 : currentIdx - 1 + rows.length) % rows.length],
        );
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

  renderHarnessIcon(iconPath, tint, size, color) {
    if (!iconPath) return div().size(size).flex_none();
    return tint
      ? svg(iconPath).size(size).flex_none().text_color(color)
      : image(iconPath).size(size).flex_none();
  }

  monoFontFamily() {
    const raw = settings()?.font_family;
    return typeof raw === "string" && raw.trim() ? raw.trim() : "";
  }

  control(id, t) {
    return Button.new(id)
      .tab_stop(true)
      .cursor_pointer()
      .focus((style) =>
        style.bg(t.selected).text_color(t.foreground).border_2().border_color(t.accent),
      );
  }

  renderQuietButton(id, childContent, t, onClick, { primary = false, disabled = false } = {}) {
    return this.control(id, t)
      .disabled(disabled)
      .tab_stop(!disabled)
      .flex()
      .items_center()
      .justify_center()
      .gap("4px")
      .px(7)
      .h(29)
      .flex_none()
      .rounded(6)
      .border_1()
      .border_color(primary ? t.accent : t.border)
      .bg(primary ? t.accent : t.raised)
      .text_color(primary ? t.background : t.foreground)
      .text_size(12.5)
      .font_weight(primary ? 600 : 500)
      .hover((el) => el.bg(t.selected).text_color(t.foreground))
      .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
      .on_click((ev, cx) => {
        cx.stop_propagation();
        onClick(ev, cx);
      })
      .child(childContent);
  }

  renderHeader(t, counts) {
    const refreshing = this.isFetchingQuota;
    return h_flex()
      .w_full()
      .flex_none()
      .h(44)
      .px(10)
      .gap(5)
      .items_center()
      .border_b_1()
      .border_color(t.border)
      .child(
        div()
          .min_w(0)
          .truncate()
          .text_size(15)
          .font_semibold()
          .child(`${counts.total} ${counts.total === 1 ? "agent" : "agents"}`),
      )
      .when(counts.blocked > 0 && this.mode === "usage", (el) =>
        el.child(
          div()
            .text_size(12)
            .font_semibold()
            .text_color(t.blocked)
            .child(`· ${counts.blocked} waiting`),
        ),
      )
      .when(counts.working > 0 && this.mode === "agents", (el) =>
        el.child(div().text_size(12).text_color(t.working).child(`· ${counts.working} active`)),
      )
      .child(div().flex_1())
      .child(
        this.renderQuietButton(
          "ork-refresh",
          refreshing ? "Updating" : "Refresh",
          t,
          (_e, cx) => {
            cx.spawn(async (asyncCx) => {
              await this.refreshAll(asyncCx, { forceQuota: this.mode === "usage" });
            });
          },
          { disabled: refreshing },
        ).accessibility_label("Refresh"),
      )
      .child(
        this.overlayId
          ? this.renderQuietButton("ork-close", "Close", t, () => closeOverlay(this.overlayId))
          : this.renderQuietButton("ork-float", "Pop out", t, () => this.openFloatingDesk()),
      );
  }

  renderUsageToggle(t) {
    const isOpen = this.mode === "usage";
    const summary = usageSummary(this);
    const action = isOpen ? "Collapse" : "Expand";
    const summaryText =
      this.deckWidth >= 380 && summary.detail
        ? summary.label + " · " + summary.detail
        : summary.label;
    const hint = [action + " usage", summary.detail, summary.label, this.quotaUpdatedAt]
      .filter(Boolean)
      .join(" · ");
    const toggle = Toggle.new("usage-toggle")
      .pressed(isOpen)
      .track_focus(this.drawerFocus)
      .tab_stop(true)
      .accessibility_label(hint)
      .cursor_pointer()
      .flex()
      .items_center()
      .w_full()
      .h(42)
      .flex_none()
      .gap(8)
      .px(12)
      .bg(t.raised)
      .text_color(t.foreground)
      .border_t_1()
      .border_color(t.border)
      .hover((style) => style.bg(t.selected))
      .focus((style) => style.border_2().border_color(t.accent))
      .on_change((next, cx) => this.toggleUsage(next, cx))
      .child(div().text_size(15).font_semibold().child("Usage"))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(12.5)
          .text_color(summary.warning ? t.blocked : t.muted)
          .child(isOpen ? "" : summaryText),
      )
      .child(
        div()
          .flex_none()
          .text_size(13)
          .font_semibold()
          .text_color(t.accent)
          .child(isOpen ? "Collapse ▾" : "Expand ▴"),
      );
    return div().flex_none().w_full().h(42).tooltip(hint).child(toggle);
  }

  inbox() {
    const { rows, rooms } = this.directory();
    const snoozes = parseJsonSafe(localStorage.getItem("inbox.snoozes")) || {};
    const current = focused()?.agent;
    for (const row of rows) row.current = Boolean(current && current === row.terminal);
    const inbox = attentionInbox(rows, agents(), snoozes);
    return { rows, rooms, ...groupInbox(rows, inbox, this.idleExpanded, this.inboxKey) };
  }

  inboxSelection(inbox) {
    return inbox.visible.find((item) => item.key === this.inboxKey);
  }

  renderInbox(t, inbox) {
    const selected = this.inboxSelection(inbox);
    const group = (title, items, color) =>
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
            .child(div().text_size(14).font_semibold().child(title))
            .child(div().text_size(12.5).text_color(t.dim).child(String(items.length))),
        )
        .children(items.map((item) => this.renderInboxItem(t, item, selected?.key === item.key)));
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.agentScroll)
          .px(10)
          .gap(5)
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .pt(8)
              .children(
                ["This space", "All spaces"].map((label, index) =>
                  this.renderQuietButton(
                    "scope-" + index,
                    label,
                    t,
                    (_ev, cx) => {
                      this.allSpaces = Boolean(index);
                      this.idleExpanded = null;
                      this.requestedRoom = "";
                      this.selectAgent(null);
                      cx.notify();
                    },
                    { primary: this.allSpaces === Boolean(index) },
                  ),
                ),
              )
              .child(div().flex_1())
              .child(
                this.renderQuietButton(
                  "mission",
                  this.showMission ? "Cancel" : "New mission",
                  t,
                  (_ev, cx) => {
                    this.showMission = !this.showMission;
                    cx.notify();
                  },
                ),
              ),
          )
          .when(this.showMission, (el) => el.child(this.renderMission(t)))
          .when(inbox.visible.length === 0 && inbox.idle.length === 0, (el) =>
            el.child(
              div()
                .py(14)
                .text_sm()
                .text_color(t.muted)
                .child(
                  inbox.snoozed.length > 0
                    ? "All visible agents snoozed"
                    : "No agents in this scope",
                ),
            ),
          )
          .when(inbox.waiting.length > 0, (el) =>
            el.child(group("Needs you", inbox.waiting, t.blocked)),
          )
          .when(inbox.recent.length > 0, (el) =>
            el.child(group("Recent completions", inbox.recent, t.done)),
          )
          .when(inbox.rooms.length > 0, (el) =>
            el.child(div().pt(9).text_size(14).font_semibold().child("Active rooms")).children(
              inbox.rooms.map((room) =>
                this.renderQuietButton(
                  "room-" + room.id,
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .tooltip(room.title || room.task || room.id)
                    .child(
                      (this.requestedRoom === room.id ? "✓ " : "") +
                        (room.title || room.task || room.id),
                    ),
                  t,
                  (_ev, cx) => {
                    this.requestedRoom = this.requestedRoom === room.id ? "" : room.id;
                    this.selectAgent(null);
                    cx.notify();
                  },
                  { primary: this.requestedRoom === room.id },
                ),
              ),
            ),
          )
          .when(inbox.active.length > 0, (el) =>
            el.child(group("Directory", inbox.active, t.working)),
          )
          .when(inbox.idle.length > 0, (el) =>
            el
              .child(
                this.control("idle-toggle", t)
                  .flex()
                  .justify_start()
                  .w_full()
                  .items_center()
                  .gap(6)
                  .h(30)
                  .mt(4)
                  .cursor_pointer()
                  .hover((style) => style.bg(t.hover))
                  .on_click((_ev, cx) => {
                    this.idleExpanded = !inbox.expanded;
                    if (!this.idleExpanded && inbox.idle.some((row) => row.key === this.inboxKey))
                      this.selectAgent(null);
                    cx.notify();
                  })
                  .child(
                    svg(
                      inbox.expanded
                        ? "mods/workspace-chrome/chevron-down.svg"
                        : "mods/workspace-chrome/chevron-right.svg",
                    )
                      .size(14)
                      .text_color(t.dim),
                  )
                  .child(div().text_size(14).font_semibold().child("Idle"))
                  .child(div().text_size(12).text_color(t.dim).child(String(inbox.idle.length))),
              )
              .when(inbox.expanded, (list) =>
                list.children(
                  inbox.idle.map((item) =>
                    this.renderInboxItem(t, item, selected?.key === item.key),
                  ),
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
    const isEvent = item.key !== item.id;
    const repo = repoBasename(item.cwd);
    const context = [
      ...new Set(
        [this.allSpaces && item.space, repo, item.modelShort || item.model || item.harness].filter(
          Boolean,
        ),
      ),
    ].join(" · ");
    const age = isSnoozed ? formatResetCountdown(item.until) : formatRelativeAge(item.since);
    return v_flex()
      .w_full()
      .px(8)
      .py(6)
      .rounded(6)
      .gap(3)
      .bg(isSelected ? t.selected : t.canvas)
      .when(isEvent || isSelected, (el) =>
        el.border_l(3).border_color(isEvent ? t[item.status] : t.accent),
      )
      .id(`inbox-${item.id}`)
      .tooltip(item.terminal ? "Open session" : "Show details")
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_click((_ev, cx) => {
        if (item.terminal) this.focusSession(item.terminal);
        else if (!isSnoozed) {
          this.selectAgent(item);
          cx.notify();
        }
      })
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(this.renderHarnessIcon(item.icon, item.iconTint, 16, t.muted))
          .child(
            div()
              .min_w(0)
              .truncate()
              .text_size(14)
              .font_semibold()
              .tooltip(item.fullName)
              .child(item.shortName),
          )
          .child(div().flex_1())
          .when(item.current, (el) =>
            el.child(div().text_size(12).font_semibold().text_color(t.accent).child("Current")),
          )
          .child(
            div()
              .flex_none()
              .font_semibold()
              .text_size(12)
              .text_color(t[item.status] || t.dim)
              .child(item.status === "blocked" ? "Waiting" : statusLabel(item.status)),
          )

          .when(!isSnoozed, (el) =>
            el.child(
              this.control(`details-${item.id}`, t)
                .size(28)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(5)
                .accessibility_label(
                  `${isSelected ? "Hide" : "Show"} details for ${item.shortName}`,
                )
                .tooltip(isSelected ? "Hide details" : "Show details and mailbox")
                .bg(isSelected ? t.chrome : t.raised)
                .hover((style) => style.bg(t.selected))
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  this.selectAgent(isSelected ? null : item);
                  cx.notify();
                })
                .child(
                  svg(
                    isSelected
                      ? "mods/workspace-chrome/chevron-down.svg"
                      : "mods/workspace-chrome/chevron-right.svg",
                  )
                    .size(14)
                    .text_color(t.foreground),
                ),
            ),
          ),
      )
      .when(Boolean(item.task), (el) =>
        el.child(
          div()
            .text_size(13)
            .text_color(item.status === "idle" ? t.dim : t.foreground)
            .tooltip(item.task)
            .when(!isSelected && !isEvent && !item.current, (text) => text.truncate())
            .child(item.task),
        ),
      )
      .when(Boolean(context || age), (el) =>
        el.child(
          h_flex()
            .items_center()
            .gap(6)
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12)
                .text_color(t.dim)
                .tooltip(context)
                .child(context),
            )
            .when(Boolean(age), (row) =>
              row.child(div().flex_none().text_size(12).text_color(t.dim).child(age)),
            ),
        ),
      )
      .when(isEvent, (actions) =>
        actions.child(
          h_flex()
            .items_center()
            .gap(5)
            .pt(2)
            .when(Boolean(item.terminal), (el) =>
              el.child(
                this.renderQuietButton(
                  `open-${item.id}`,
                  "Open",
                  t,
                  () => this.focusSession(item.terminal),
                  { primary: true },
                ),
              ),
            )
            .child(div().flex_1())
            .when(isEvent, (el) =>
              el.child(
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
            ),
        ),
      );
  }

  renderScreenChildren(t) {
    if (this.screenLoading) {
      return [div().text_size(12.5).text_color(t.muted).child("Reading terminal…")];
    }
    if (this.screenLines.length === 0) {
      return [div().text_size(12.5).text_color(t.muted).child("No screen output yet")];
    }
    return this.screenLines.map((line) =>
      div()
        .text_size(12.5)
        .text_color(t.foreground)
        .child(line || " "),
    );
  }

  renderAgentInspector(t, row) {
    const sendLabel = this.mailOnly || !row.terminal ? "Mail" : "Send";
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
              .text_size(14)
              .font_weight(600)
              .text_color(t.accent)
              .tooltip(row.fullName)
              .child(row.shortName),
          )
          .child(
            this.renderQuietButton("copy-name", "Copy", t, (_ev, cx) => {
              cx.write_to_clipboard(row.fullName);
              this.setBanner("Name copied", "done");
              cx.notify();
            }),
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
          .when(Boolean(row.session && row.terminal), (el) =>
            el.child(
              this.renderQuietButton(
                "mail-only",
                this.mailOnly ? "Mailbox" : "Steer",
                t,
                (_ev, cx) => {
                  this.mailOnly = !this.mailOnly;
                  cx.notify();
                },
                { primary: this.mailOnly },
              ),
            ),
          )
          .child(this.renderInput(this.inboxInput, t))
          .child(
            this.renderQuietButton(
              "act-send",
              this.isSending
                ? svg("mods/workspace-chrome/spinner.svg")
                    .size(12)
                    .text_color(t.solid_foreground)
                    .spin(900)
                : sendLabel,
              t,
              (_e, cx) => {
                this.sendSteerMessage(cx);
              },
              { primary: true, disabled: this.isSending },
            ),
          ),
      );
  }

  renderInput(input, t) {
    return Input.new(input)
      .flex_1()
      .min_w(0)
      .px(8)
      .py(5)
      .rounded(6)
      .bg(t.input)
      .border_1()
      .border_color(this.focusedInput === input ? t.accent : t.border)
      .text_color(t.foreground)
      .text_size(13);
  }

  renderMission(t) {
    return h_flex()
      .w_full()
      .gap(5)
      .child(this.renderInput(this.missionInput, t))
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
      );
  }

  renderQuotaCell(label, percent, reset, resetAt, acc, t) {
    const cell = quotaWindow(percent, acc.isRemaining, reset, resetAt);
    const isMissing = cell.value == null;
    const color = cell.status ? t.blocked : t.working;
    return v_flex()
      .flex_1()
      .min_w(0)
      .gap(3)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .h(22)
          .gap(5)
          .child(div().text_size(13).font_semibold().text_color(t.muted).child(label))
          .child(div().flex_1())
          .when(Boolean(cell.status), (el) =>
            el.child(
              div()
                .text_size(12)
                .font_semibold()
                .text_color(isMissing ? t.dim : color)
                .child(cell.status),
            ),
          )
          .when(!isMissing, (el) =>
            el.child(
              div()
                .text_size(15)
                .font_bold()
                .text_color(cell.status ? color : t.foreground)
                .child(cell.value + "%"),
            ),
          ),
      )
      .child(
        div()
          .w_full()
          .h(6)
          .rounded(3)
          .bg(t.input)
          .when(cell.value > 0, (el) =>
            el.child(
              div()
                .h_full()
                .rounded(3)
                .w(cell.value + "%")
                .bg(color),
            ),
          ),
      )
      .when(Boolean(cell.reset), (el) =>
        el.child(div().text_size(12).text_color(t.dim).child(cell.reset)),
      );
  }

  renderQuotaPool(acc, t) {
    const age = formatRelativeAge(acc.fetchedAt) || "age unknown";
    const status = acc.stale?.split(" · ", 1)[0] || (acc.unavailable ? "Unavailable" : "");
    const other = acc.otherWindows || [];
    const isStandard = acc.fiveHour != null || acc.weekly != null || other.length === 0;
    return v_flex()
      .w_full()
      .flex_none()
      .px(12)
      .py(9)
      .gap(5)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .gap(8)
          .items_center()
          .child(
            div()
              .min_w(0)
              .flex_1()
              .tooltip([acc.label, acc.accountId, acc.advice].filter(Boolean).join(" · "))
              .child(this.renderQuotaLabel(acc, t)),
          )
          .child(
            div()
              .flex_none()
              .text_size(12)
              .text_color(t.dim)
              .child("Monitor · " + age),
          ),
      )
      .when(Boolean(status), (el) =>
        el.child(div().text_size(12).font_semibold().text_color(t.accent).child(status)),
      )
      .when(isStandard && !acc.unavailable, (el) =>
        el.child(
          h_flex()
            .w_full()
            .items_start()
            .gap(16)
            .child(this.renderQuotaCell("5h", acc.fiveHour, acc.fiveReset, acc.fiveResetAt, acc, t))
            .child(this.renderQuotaCell("7d", acc.weekly, acc.weekReset, acc.weekResetAt, acc, t)),
        ),
      )
      .children(
        other.map((item) =>
          h_flex()
            .w_full()
            .child(
              this.renderQuotaCell(
                item.windowLabel,
                item.percent,
                item.reset,
                item.resetAt,
                acc,
                t,
              ),
            ),
        ),
      );
  }

  walletReading(id) {
    const local = parseJsonSafe(localStorage.getItem(`orkest.balance.${id}`));
    const reading = latestBalance(local, this.externalBalances.get(id));
    return reading?.amount == null ? null : reading;
  }

  async refreshBalances() {
    for (const { id } of API_WALLETS) {
      let raw;
      try {
        raw = await readTextFile(`${appHome()}/data/orkest/balance-${id}.json`);
      } catch {
        continue;
      }
      const previous = this.walletReading(id);
      this.externalBalances.set(id, parseJsonSafe(raw));
      const current = this.walletReading(id);
      if (previous?.at !== current?.at || previous?.amount !== current?.amount) {
        this.quotaFetchedAtMs = 0;
      }
    }
  }

  saveBalance(cx) {
    if (!this.editingWallet) return;
    const value = this.balanceInput.value().trim();
    const amount = parseBalanceReading(value, this.balanceCurrency);
    if (value && !amount) {
      this.setBanner("Enter 25.00 in the selected currency, or leave blank to clear.", "blocked");
      cx.notify();
      return;
    }
    const at = new Date().toISOString();
    localStorage.setItem(this.editingWallet, JSON.stringify({ amount, at, date: at.slice(0, 10) }));
    this.editingWallet = null;
    this.focusHandle.focus();
    this.quotaFetchedAtMs = 0;
    this.bannerText = "";
    cx.notify();
  }

  renderApiWallet(wallet, t) {
    const key = `orkest.balance.${wallet.id}`;
    const reading = this.walletReading(wallet.id);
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
            this.control(`billing-${wallet.id}`, t)
              .flex()
              .items_center()
              .h(29)
              .accessibility_label("Open " + wallet.label + " billing dashboard")
              .text_size(12.5)
              .font_medium()
              .text_color(t.working)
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
                    .text_size(12)
                    .text_color(t.muted)
                    .tooltip("API keys cannot read your balance. Open billing to check it.")
                    .child("Not set"),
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
                    const editor = balanceEditor(reading);
                    this.balanceCurrency = editor.currency;
                    this.balanceInput.set_value(editor.amount);
                    if (!isEditing) this.balanceInput.focus();
                    cx.notify();
                  },
                ),
              ),
          ),
      )
      .when(wallet.id === "gemini", (row) =>
        row.child(div().text_size(12).text_color(t.muted).child("Prepaid + eligible credits")),
      )
      .when(isEditing, (row) =>
        row.child(
          h_flex()
            .w_full()
            .gap(6)
            .items_center()
            .children(
              [...new Set(["USD", "CAD", this.balanceCurrency])].map((currency) =>
                this.renderQuietButton(
                  `currency-${wallet.id}-${currency}`,
                  currency,
                  t,
                  (_event, cx) => {
                    this.balanceCurrency = currency;
                    this.balanceInput.focus();
                    cx.notify();
                  },
                  { primary: this.balanceCurrency === currency },
                ),
              ),
            )
            .child(this.renderInput(this.balanceInput, t))
            .child(
              this.renderQuietButton("save-balance", "Save", t, (_ev, cx) => this.saveBalance(cx)),
            ),
        ),
      )
      .when(!isEditing && Boolean(balance), (row) =>
        row
          .child(
            div().text_size(12).text_color(t.muted).child(`${balance.status} · ${balance.detail}`),
          )
          .when(Boolean(balance.latest), (el) =>
            el.child(
              div().text_size(12).text_color(t.dim).child(`Latest usage · ${balance.latest}`),
            ),
          ),
      );
  }

  renderQuota(t) {
    const mono = this.monoFontFamily();
    const balances = this.quotaAccounts.filter((acc) => acc.isCredits);
    const credits = balances.filter((acc) => !acc.isApiWallet);
    const apiBalances = balances.filter((acc) => acc.isApiWallet);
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
    const heading = (title) =>
      h_flex()
        .w_full()
        .flex_none()
        .px(12)
        .py(6)
        .bg(t.canvas)
        .items_center()
        .justify_between()
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(title));
    const isWide = this.deckWidth >= 640;
    const column = () =>
      v_flex()
        .min_w(0)
        .when(isWide, (el) => el.flex_1())
        .when(!isWide, (el) => el.w_full().flex_none());
    const wallets = column()
      .child(heading("API balances"))
      .children(apiBalances.map(renderBalance))
      .children(
        API_WALLETS.filter((wallet) => balances.every((acc) => acc.accountId !== wallet.id)).map(
          (wallet) => this.renderApiWallet(wallet, t),
        ),
      );
    const spending = column()
      .child(heading("API spending"))
      .when(usage.length === 0, (el) =>
        el.child(div().p(12).text_size(13).text_color(t.muted).child("No spending reports")),
      )
      .children(
        usage.map((acc) =>
          this.renderAmount(acc, acc.amount, t.working, t, mono, [
            [acc.source, formatRelativeAge(acc.fetchedAt), acc.period].filter(Boolean).join(" · "),
          ]),
        ),
      );
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scrollbar()
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .px(12)
          .py(7)
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(12)
              .text_color(t.muted)
              .child(
                this.quotaUpdatedAt
                  ? "Last successful refresh · " + this.quotaUpdatedAt
                  : "No successful refresh yet",
              ),
          )
          .when(this.isFetchingQuota, (el) =>
            el.child(div().text_size(12).text_color(t.working).child("Updating…")),
          ),
      )
      .when(this.quotaFailed, (el) =>
        el.child(
          div()
            .px(12)
            .pb(8)
            .text_size(13)
            .font_semibold()
            .text_color(t.blocked)
            .child(
              this.quotaUpdatedAt
                ? "Refresh failed · showing stale data"
                : "Refresh failed · try again",
            ),
        ),
      )
      .child(heading("Quota remaining"))
      .when(windows.length === 0, (el) =>
        el.child(
          div()
            .p(12)
            .text_size(13)
            .text_color(t.dim)
            .child(this.isFetchingQuota ? "Loading quotas…" : "No quota readings"),
        ),
      )
      .children(windows.map((acc) => this.renderQuotaPool(acc, t)))
      .when(credits.length > 0, (el) =>
        el.child(heading("Credit balances")).children(credits.map(renderBalance)),
      )
      .child(
        (isWide ? h_flex().items_start().gap(12) : v_flex())
          .w_full()
          .flex_none()
          .child(wallets)
          .child(spending),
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
          .text_size(14)
          .font_semibold()
          .text_color(t.foreground)
          .tooltip(acc.label)
          .child(acc.label),
      );
  }

  renderAmount(acc, amount, color, t, mono, details = []) {
    const canExpand = Boolean(acc.isCredits) && details.length > 0;
    const isExpanded = canExpand && this.expandedCredit === acc.id;
    const row = canExpand
      ? this.control(`credit-${acc.id}`, t)
          .items_start()
          .accessibility_label((isExpanded ? "Hide " : "Show ") + acc.label + " details")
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
                    .text_size(12)
                    .child(isExpanded ? "Hide ▴" : "Details ▾"),
                ),
              ),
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
      .when(acc.isCredits, (el) =>
        el.child(
          div()
            .pl(21)
            .text_size(12)
            .text_color(t.dim)
            .child("Provider · " + (formatRelativeAge(acc.fetchedAt) || "age unknown")),
        ),
      )
      .when(Boolean(acc.stale), (row) =>
        row.child(div().text_size(12.5).text_color(t.accent).child(acc.stale)),
      )
      .when(!canExpand || isExpanded, (el) =>
        el.children(
          details.map((line) => div().pl(21).text_size(12).text_color(t.muted).child(line)),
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
    const inbox = this.inbox();
    const counts = summarizeCounts(inbox.rows);
    return (
      v_flex()
        .id("orkest")
        .size_full()
        .min_h(0)
        .overflow_hidden()
        .bg(this.isBare ? t.chrome : t.surface)
        .text_color(t.foreground)
        .track_focus(this.focusHandle)
        .tab_stop(true)
        .focus((style) => style.border_1().border_color(t.accent))
        .on_key_down((ev, keyCx) => this.handleKeyDown(ev, keyCx))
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
                    .text_size(12.5)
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
        .child(
          v_flex()
            .id("desk-body")
            .w_full()
            .flex_1()
            .min_h(0)
            .overflow_hidden()
            .on_size_change(({ height, width }, sizeCx) => {
              const zoom = Number(settings().zoom) || 1;
              this.deckHeight = Math.floor(height / zoom);
              this.deckWidth = Math.floor(width / zoom);
              sizeCx.notify();
            })
            .child(
              v_flex()
                .flex_1()
                .min_h(0)
                .overflow_hidden()
                .when(this.mode === "agents", (el) => el.child(this.renderInbox(t, inbox))),
            )
            .child(
              v_flex()
                .id("usage-drawer")
                .w_full()
                .flex_none()
                .overflow_hidden()
                .h(this.mode === "usage" ? this.deckHeight : 0)
                .transition("height", { duration: 170, easing: "ease-in-out" })
                .when(this.mode === "usage", (el) => el.child(this.renderQuota(t))),
            ),
        )
        // Keep the hit target outside the animated area so repeated clicks land in place.
        .child(this.renderUsageToggle(t))
    );
  }
}

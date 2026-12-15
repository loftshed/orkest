// Orkest native GPUI mod for Herdr Desktop (`herdr-app`).
// Agents and Usage share a single dock or floating view.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import { Button, h_flex, Input, InputState, Tab, Tabs, v_flex } from "gpui-base";
import { div, image, svg, View } from "gpui-kit";
import {
  agents,
  appHome,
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
  MODES,
  normalizeApiUsage,
  normalizeQuotaAccounts,
  parseBalanceReading,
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
    this.missionInput = InputState.new({ placeholder: "New mission goal for Chief…" });

    this.externalBalances = new Map();
    this.editingWallet = null;
    this.balanceCurrency = "USD";
    this.balanceInput = InputState.new({ placeholder: "0.00" });
    this.balanceInput.on("submit", (_event, eventCx) => this.saveBalance(eventCx));

    this.rooms = [];
    this.lastSpaceId = "";
    this.chiefStatus = null;
    this.peers = [];
    this.quotaAccounts = [];
    this.apiUsage = [];
    this.apiSpending = [];
    this.quotaFetchedAtMs = 0;
    this.quotaUpdatedAt = "";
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
            this.apiSpending = Array.isArray(quotaData?.apiSpending) ? quotaData.apiSpending : [];
            this.quotaFailed = !quotaData;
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
    this.showMission = command === "chief";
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

  handleKeyDown(event, cx) {
    const key = event?.key || "";
    const shortcut = { 1: "agents", 2: "chief", 3: "peers", 4: "usage", 5: "inbox" }[key];
    if (shortcut) {
      this.navigate(shortcut);
      if (shortcut === "usage")
        cx.spawn(async (asyncCx) => {
          await this.refreshAll(asyncCx);
        });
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
      if (this.showMission) {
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

  renderEmblem(t) {
    return svg("mods/orkest/orkest.svg").size(15).flex_none().text_color(t.accent);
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
      .border_color(primary ? t.accent : t.border)
      .bg(primary ? t.selected : t.raised)
      .text_color(t.foreground)
      .text_xs()
      .font_weight(primary ? 600 : 500)
      .hover((el) => el.bg(t.hover))
      .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
      .on_click((ev, cx) => {
        cx.stop_propagation();
        onClick(ev, cx);
      })
      .child(childContent);
  }

  renderHeader(t, counts) {
    const context =
      counts.working > 0
        ? `${counts.working} active`
        : `${counts.total} agent${counts.total === 1 ? "" : "s"}`;
    const fallback = this.isFetchingQuota || this.isRefreshing ? "Checking…" : "No reading";
    const checked = this.quotaUpdatedAt ? `Checked ${this.quotaUpdatedAt}` : fallback;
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
                  .text_size(this.isBare ? 15 : 16)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child("Orkest"),
              )
              .child(
                counts.blocked > 0 && this.mode !== "usage"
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
                      .child(this.mode === "usage" ? checked : context),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap("4px")
              .child(
                this.renderQuietButton("ork-refresh", refreshChild, t, (_e, cx) => {
                  cx.spawn(async (asyncCx) => {
                    await this.refreshAll(asyncCx, { forceQuota: this.mode === "usage" });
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
          .pb(0)
          .pt(this.isBare ? "2px" : "0px")
          .child(
            Tabs.new("orkest-modes")
              .h_flex()
              .w_full()
              .gap(6)
              .children(
                MODES.map((mode) => {
                  const isSelected = this.mode === mode.id;
                  return Tab.new(`mode-${mode.id}`)
                    .selected(isSelected)
                    .flex_1()
                    .flex()
                    .items_center()
                    .justify_center()
                    .py("5px")
                    .px("1px")
                    .border_b(2)
                    .border_color(isSelected ? t.accent : t.chrome)
                    .text_color(isSelected ? t.accent : t.muted)
                    .text_size(14)
                    .font_weight(isSelected ? 600 : 500)
                    .hover((el) => (isSelected ? el : el.bg(t.hover).text_color(t.foreground)))
                    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                    .on_click((_ev, cx) => {
                      cx.stop_propagation();
                      this.navigate(mode.id);
                      cx.notify();
                      if (
                        mode.id === "usage" &&
                        (this.quotaAccounts.length === 0 ||
                          Date.now() - this.quotaFetchedAtMs >= QUOTA_TTL_MS)
                      ) {
                        cx.spawn(async (asyncCx) => {
                          await this.refreshAll(asyncCx);
                        });
                      }
                    })
                    .child(
                      mode.id === "usage" &&
                        (this.quotaFailed ||
                          this.quotaAccounts.some((acc) => acc.stale || acc.unavailable))
                        ? "Usage · Check data"
                        : mode.label,
                    );
                }),
              ),
          ),
      );
  }

  inbox() {
    const { rows, rooms } = this.directory();
    const snoozes = parseJsonSafe(localStorage.getItem("inbox.snoozes")) || {};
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
            .child(div().text_xs().text_color(t.dim).child(String(items.length))),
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
                h_flex()
                  .id("idle-toggle")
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
          .when(!isEvent && item.status !== "idle", (el) =>
            el.child(
              div()
                .flex_none()
                .font_semibold()
                .text_size(12)
                .text_color(t[item.status] || t.dim)
                .child(statusLabel(item.status)),
            ),
          )
          .when(Boolean(age), (el) =>
            el.child(div().flex_none().text_size(12).text_color(t.dim).child(age)),
          )
          .when(!isSnoozed, (el) =>
            el.child(
              Button.new(`details-${item.id}`)
                .size(24)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(5)
                .accessibility_label(`Details for ${item.shortName}`)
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
            .when(!isSelected && !isEvent, (text) => text.truncate())
            .child(item.task),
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
          .child(
            Input.new(this.inboxInput)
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

  renderMission(t) {
    return h_flex()
      .w_full()
      .gap(5)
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
    const age = formatRelativeAge(acc.fetchedAt) || "age unknown";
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
      .when(!status, (el) =>
        el.child(
          div()
            .pl(21)
            .text_size(11)
            .text_color(t.dim)
            .child("Monitor · " + age),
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
                    .tooltip("API keys cannot read your balance. Open billing to check it.")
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
        row.child(div().text_size(11).text_color(t.muted).child("Prepaid + eligible credits")),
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
    const heading = (title, control) =>
      h_flex()
        .w_full()
        .flex_none()
        .px(12)
        .py(6)
        .bg(t.canvas)
        .items_center()
        .justify_between()
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(title))
        .child(control);
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scrollbar()
      .when(this.quotaFailed, (el) =>
        el.child(
          div()
            .p(10)
            .text_size(12)
            .text_color(t.blocked)
            .child("Refresh failed · readings may be stale"),
        ),
      )
      .when(windows.length > 0, (el) =>
        el.child(
          heading(
            "Quota left",
            h_flex()
              .gap(10)
              .children(
                ["5 hours", "7 days"].map((label) =>
                  div()
                    .w(76)
                    .text_right()
                    .text_size(12)
                    .font_medium()
                    .text_color(t.muted)
                    .child(label),
                ),
              ),
          ),
        ),
      )
      .children(windows.map((acc) => this.renderQuotaPool(acc, mono, t)))
      .when(credits.length > 0, (el) =>
        el.child(heading("Credit balances", div())).children(credits.map(renderBalance)),
      )
      .child(heading("API balances", div()))
      .children(apiBalances.map(renderBalance))
      .children(
        API_WALLETS.filter((wallet) => balances.every((acc) => acc.accountId !== wallet.id)).map(
          (wallet) => this.renderApiWallet(wallet, t),
        ),
      )
      .when(usage.length > 0, (el) =>
        el
          .child(heading("API spending", div()))
          .children(
            usage.map((acc) =>
              this.renderAmount(acc, acc.amount, t.working, t, mono, [
                [acc.source, formatRelativeAge(acc.fetchedAt), acc.period]
                  .filter(Boolean)
                  .join(" · "),
              ]),
            ),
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
            el.child(
              div()
                .text_size(10.5)
                .text_color(t.muted)
                .child("Provider · " + (formatRelativeAge(acc.fetchedAt) || "age unknown")),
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
    const inbox = this.mode === "agents" ? this.inbox() : null;
    const counts = summarizeCounts(inbox?.rows || []);
    const body = inbox ? this.renderInbox(t, inbox) : this.renderQuota(t);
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

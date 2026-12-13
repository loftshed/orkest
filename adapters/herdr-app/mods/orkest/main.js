// Orkest native GPUI mod for Herdr Desktop (`herdr-app`).
// Modes: Swarm | Chief | Peers | Quota. Uses 100% semantic `theme()` tokens and native GPUI components.
/* eslint-disable unicorn/max-nested-calls -- GPUI fluent element trees compose nested .child(...) calls. */

import {
  Button,
  h_flex,
  Input,
  InputState,
  Progress,
  ProgressIndicator,
  ProgressTrack,
  Tab,
  Tabs,
  v_flex,
} from "gpui-base";
import { div, View } from "gpui-kit";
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
  setBadge,
  terminalRows,
  terminals,
  theme,
  watchFolder,
} from "herdr";

import {
  buildSwarmRows,
  cleanText,
  detectNotificationTransitions,
  formatTerminalRows,
  harnessLabel,
  MODES,
  normalizeQuotaAccounts,
  shortMartianName,
  statusColorKey,
  statusLabel,
  summarizeCounts,
} from "./model.js";

const POLL_MS = 4000;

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
    this.chiefStatus = null;
    this.peers = [];
    this.quotaAccounts = [];
    this.quotaUpdatedAt = "";
    this.selectedId = "";
    this.selectedPeerSession = "";
    this.showScreen = false;
    this.screenLines = [];
    this.screenLoading = false;
    this.bannerText = "";
    this.bannerLevel = "info";
    this.isRefreshing = false;
    this.isSending = false;
    this.lastStatusMap = new Map();
    this.lastBadge = null;
    this.isDisposed = false;
    this.isPolling = false;
    this.folderWatch = null;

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
    this.startFolderWatch(cx);
    this.ensurePolling(cx);
    cx.spawn(async (asyncCx) => {
      await this.refreshAll(asyncCx);
    });
  }

  close() {
    this.isDisposed = true;
    this.isPolling = false;
    this.folderWatch?.cancel?.();
    this.folderWatch = null;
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

  startFolderWatch(cx) {
    cx.spawn(async (asyncCx) => {
      while (!this.isDisposed) {
        try {
          this.folderWatch = watchFolder(this.mailboxRoot);
          const changed = await this.folderWatch;
          this.folderWatch = null;
          if (this.isDisposed) return;
          if (Array.isArray(changed) && changed.length > 0) {
            await this.refreshAll(asyncCx);
          }
        } catch {
          this.folderWatch = null;
          await asyncCx.sleep(POLL_MS * 2);
        }
      }
    });
  }

  ensurePolling(cx) {
    if (this.isPolling || this.isDisposed || checking()) return;
    const win = herdrWindow();
    if (win && win.visible === false) return;
    this.isPolling = true;
    cx.spawn(async (asyncCx) => {
      while (!this.isDisposed) {
        await asyncCx.sleep(POLL_MS);
        if (this.isDisposed) break;
        const currentWin = herdrWindow();
        if (currentWin && currentWin.visible === false) {
          this.isPolling = false;
          return;
        }
        await this.refreshAll(asyncCx);
      }
      this.isPolling = false;
    });
  }

  async runOrkJson(args) {
    try {
      const result = await exec("ork", args, { timeout: 6000 });
      if (result.code !== 0) return null;
      return parseJsonSafe(result.stdout);
    } catch {
      return null;
    }
  }

  async refreshAll(cx) {
    if (this.isRefreshing || this.isDisposed) return;
    this.isRefreshing = true;
    cx.notify();
    try {
      const [chiefData, peersData, quotaData] = await Promise.all([
        this.runOrkJson(["chief", "status", "--json"]),
        this.runOrkJson(["mailbox", "peers", "--json"]),
        this.mode === "quota" || this.quotaAccounts.length === 0
          ? this.runOrkJson(["monitor", "--json"])
          : Promise.resolve(null),
      ]);

      if (chiefData && typeof chiefData === "object") {
        this.chiefStatus = chiefData;
        const list = Array.isArray(chiefData.rooms) ? chiefData.rooms : [];
        this.rooms = list;
        if (this.requestedRoom && list.some((r) => r.id === this.requestedRoom)) {
          this.activeRoomId = this.requestedRoom;
        } else if (!this.activeRoomId || list.every((r) => r.id !== this.activeRoomId)) {
          this.activeRoomId = list[0]?.id || "";
        }
      }
      if (peersData) {
        if (Array.isArray(peersData.peers)) this.peers = peersData.peers;
        else if (Array.isArray(peersData)) this.peers = peersData;
        else this.peers = [];
      }
      if (quotaData) {
        this.quotaAccounts = normalizeQuotaAccounts(quotaData);
        this.quotaUpdatedAt = new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });
      }

      const rows = this.currentSwarmRows();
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

  activeRoom() {
    return this.rooms.find((r) => r.id === this.activeRoomId) || this.rooms[0] || null;
  }

  currentSwarmRows() {
    return buildSwarmRows({
      room: this.activeRoom(),
      terminals: terminals(),
      panes: panes(),
      peers: this.peers,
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
            if (row.fullName) {
              await exec("ork", ["mailbox", "send", "--to", row.fullName, "--message", text], {
                timeout: 8000,
              });
            }
          }
        } else if (row.fullName) {
          const res = await exec(
            "ork",
            ["mailbox", "send", "--to", row.fullName, "--message", text],
            { timeout: 8000 },
          );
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
        const res = await exec("ork", ["mailbox", "send", "--to", peer.name, "--message", text], {
          timeout: 8000,
        });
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
        const res = await exec("ork", ["chief", "spawn", "--goal", goal, "--interactive"], {
          timeout: 15_000,
        });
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
    // Minimal 3-dot orbital emblem using semantic theme colors (no emoji, no raw hex).
    return h_flex()
      .items_center()
      .gap("3px")
      .px("6px")
      .py("4px")
      .rounded(999)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .child(div().w(6).h(6).rounded_full().bg(t.accent))
      .child(div().w(5).h(5).rounded_full().bg(t.working))
      .child(div().w(4).h(4).rounded_full().bg(t.done));
  }

  renderQuietButton(id, label, t, onClick, { primary = false, disabled = false } = {}) {
    return Button.new(id)
      .disabled(disabled)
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
      .child(label);
  }

  renderHeader(t, counts) {
    return v_flex()
      .w_full()
      .bg(t.chrome)
      .border_b_1()
      .border_color(t.border)
      .px("12px")
      .py("10px")
      .gap("8px")
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap("8px")
          .child(
            h_flex()
              .items_center()
              .gap("8px")
              .min_w(0)
              .child(this.renderEmblem(t))
              .child(div().text_sm().font_weight(600).text_color(t.foreground).child("Orkest"))
              .child(
                counts.blocked > 0
                  ? h_flex()
                      .items_center()
                      .gap("4px")
                      .px("6px")
                      .py("2px")
                      .rounded_full()
                      .bg(t.raised)
                      .border_1()
                      .border_color(t.blocked)
                      .child(div().w(6).h(6).rounded_full().bg(t.blocked))
                      .child(
                        div()
                          .text_xs()
                          .font_weight(600)
                          .text_color(t.blocked)
                          .child(`${counts.blocked} waiting`),
                      )
                  : div()
                      .text_xs()
                      .text_color(t.muted)
                      .child(counts.working > 0 ? `${counts.working} active` : "Quiet"),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap("4px")
              .child(
                this.renderQuietButton(
                  "ork-refresh",
                  this.isRefreshing ? "…" : "Refresh",
                  t,
                  (_e, cx) => {
                    cx.spawn(async (asyncCx) => {
                      await this.refreshAll(asyncCx);
                    });
                  },
                ),
              )
              .child(
                this.overlayId
                  ? this.renderQuietButton("ork-close", "Close", t, () => {
                      closeOverlay(this.overlayId);
                    })
                  : this.renderQuietButton("ork-float", "Float", t, () => {
                      this.openFloatingDesk();
                    }),
              ),
          ),
      )
      .child(
        Tabs.new("orkest-modes")
          .h_flex()
          .w_full()
          .gap("4px")
          .p("3px")
          .rounded(8)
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
                  if (mode.id === "quota" && this.quotaAccounts.length === 0) {
                    cx.spawn(async (asyncCx) => {
                      await this.refreshAll(asyncCx);
                    });
                  }
                })
                .child(mode.label);
            }),
          ),
      );
  }

  renderSwarm(t, rows, counts) {
    const room = this.activeRoom();
    const selected = this.selectedRow(rows);

    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .child(
        room
          ? v_flex()
              .w_full()
              .px("12px")
              .py("8px")
              .gap("4px")
              .border_b_1()
              .border_color(t.border)
              .bg(t.surface)
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap("8px")
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_sm()
                      .font_weight(600)
                      .text_color(t.foreground)
                      .child(cleanText(room.title || room.id, 64)),
                  )
                  .child(
                    div()
                      .text_xs()
                      .text_color(t.muted)
                      .whitespace_nowrap()
                      .child(`${counts.working} working · ${counts.total} total`),
                  ),
              )
              .child(
                h_flex()
                  .items_center()
                  .gap("6px")
                  .text_xs()
                  .text_color(t.muted)
                  .child(repoBasename(room.cwd) || "workspace")
                  .child(room.branch ? `· ${room.branch}` : ""),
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
              .overflow_y_scrollbar()
              .children(
                rows.map((row) => {
                  const isSelected = selected?.id === row.id;
                  const dotColor = t[statusColorKey(row.status)] || t.idle;
                  const indent = row.depth > 0 ? `${12 + row.depth * 14}px` : "12px";
                  return Button.new(`agent-row-${row.id}`)
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap("3px")
                    .pl(indent)
                    .pr("12px")
                    .py("8px")
                    .border_b_1()
                    .border_color(t.border)
                    .bg(isSelected ? t.selected : t.surface)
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
                        .gap("8px")
                        .child(
                          h_flex()
                            .flex_1()
                            .min_w(0)
                            .items_center()
                            .gap("6px")
                            .child(div().w(7).h(7).flex_shrink_0().rounded_full().bg(dotColor))
                            .child(
                              div()
                                .text_sm()
                                .font_weight(600)
                                .text_color(t.foreground)
                                .truncate()
                                .child(row.shortName),
                            )
                            .child(
                              div()
                                .px("5px")
                                .py("1px")
                                .rounded(4)
                                .bg(t.raised)
                                .text_xs()
                                .text_color(t.muted)
                                .whitespace_nowrap()
                                .child(row.harness),
                            )
                            .child(
                              row.role
                                ? div()
                                    .text_xs()
                                    .text_color(t.dim)
                                    .whitespace_nowrap()
                                    .child(row.role)
                                : div(),
                            ),
                        )
                        .child(
                          div()
                            .text_xs()
                            .text_color(row.status === "blocked" ? t.blocked : t.muted)
                            .whitespace_nowrap()
                            .child(statusLabel(row.status)),
                        ),
                    )
                    .child(
                      div()
                        .w_full()
                        .pl("13px")
                        .text_xs()
                        .text_color(t.muted)
                        .truncate()
                        .child(
                          [row.stage, row.task || row.model || row.branch]
                            .filter(Boolean)
                            .join(" · ") || "Standing by",
                        ),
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
      .bg(t.chrome)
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
              .child(row.fullName),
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
              .bg(t.input)
              .border_1()
              .border_color(t.border)
              .text_color(t.foreground)
              .text_xs(),
          )
          .child(
            this.renderQuietButton(
              "act-send",
              this.isSending ? "…" : "Send",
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
                  let dotColor = t.idle;
                  if (blocked > 0) dotColor = t.blocked;
                  else if (working > 0) dotColor = t.working;
                  return Button.new(`chief-room-${room.id}`)
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap("4px")
                    .px("12px")
                    .py("9px")
                    .border_b_1()
                    .border_color(t.border)
                    .bg(room.id === this.activeRoomId ? t.selected : t.surface)
                    .hover((el) => el.bg(t.hover))
                    .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                    .on_click((_ev, cx) => {
                      cx.stop_propagation();
                      this.activeRoomId = room.id;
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
                            .child(div().w(7).h(7).flex_shrink_0().rounded_full().bg(dotColor))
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
                        .pl("13px")
                        .text_xs()
                        .text_color(t.muted)
                        .truncate()
                        .child(
                          [repoBasename(room.cwd), room.conductor?.name]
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
          .bg(t.chrome)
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
              .border_color(t.border)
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
              .overflow_y_scrollbar()
              .children(
                this.peers.map((peer) => {
                  const isSelected = selectedPeer?.session === peer.session;
                  const isBusy = peer.state === "busy";
                  const fullName = cleanText(peer.name || peer.session, 120);
                  return Button.new(`peer-${peer.session}`)
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap("3px")
                    .px("12px")
                    .py("8px")
                    .border_b_1()
                    .border_color(t.border)
                    .bg(isSelected ? t.selected : t.surface)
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
                              div()
                                .w(7)
                                .h(7)
                                .flex_shrink_0()
                                .rounded_full()
                                .bg(isBusy ? t.working : t.idle),
                            )
                            .child(
                              div()
                                .text_sm()
                                .font_weight(600)
                                .text_color(t.foreground)
                                .truncate()
                                .child(shortMartianName(fullName)),
                            )
                            .child(
                              div()
                                .px("5px")
                                .py("1px")
                                .rounded(4)
                                .bg(t.raised)
                                .text_xs()
                                .text_color(t.muted)
                                .child(harnessLabel(peer.harness)),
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
                        .pl("13px")
                        .text_xs()
                        .text_color(t.muted)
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
              .bg(t.chrome)
              .border_t_1()
              .border_color(t.border)
              .child(
                Input.new(this.peerInput)
                  .flex_1()
                  .min_w(0)
                  .px("8px")
                  .py("5px")
                  .rounded(6)
                  .bg(t.input)
                  .border_1()
                  .border_color(t.border)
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

  renderQuotaBar(id, label, percent, reset, t) {
    const pct = percent === null ? 0 : percent;
    let fillColor = t.accent;
    if (pct >= 85) fillColor = t.blocked;
    else if (pct >= 60) fillColor = t.working;
    let valueLabel = "—";
    if (percent !== null) valueLabel = reset ? `${percent}% · resets ${reset}` : `${percent}%`;
    return v_flex()
      .w_full()
      .gap("3px")
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .text_xs()
          .child(div().text_color(t.muted).child(label))
          .child(div().text_color(t.foreground).font_weight(500).child(valueLabel)),
      )
      .child(
        Progress.new(id)
          .value(pct)
          .w_full()
          .child(
            ProgressTrack.new()
              .w_full()
              .h(6)
              .rounded_full()
              .bg(t.canvas)
              .overflow_hidden()
              .child(ProgressIndicator.new().h_full().w(`${pct}%`).rounded_full().bg(fillColor)),
          ),
      );
  }

  renderQuota(t) {
    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_y_scrollbar()
      .p("12px")
      .gap("10px")
      .children(
        this.quotaAccounts.length === 0
          ? [
              v_flex()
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
                .child(
                  div()
                    .text_xs()
                    .text_color(t.muted)
                    .child("Click Refresh to query `ork monitor`."),
                ),
            ]
          : this.quotaAccounts.map((acc) =>
              v_flex()
                .w_full()
                .p("10px")
                .gap("8px")
                .rounded(8)
                .bg(t.raised)
                .border_1()
                .border_color(acc.active ? t.accent : t.border)
                .child(
                  h_flex()
                    .w_full()
                    .items_center()
                    .justify_between()
                    .child(
                      h_flex()
                        .items_center()
                        .gap("6px")
                        .child(
                          div()
                            .text_sm()
                            .font_weight(600)
                            .text_color(t.foreground)
                            .child(acc.label),
                        )
                        .child(div().text_xs().text_color(t.muted).child(acc.provider)),
                    )
                    .child(
                      acc.expiringSoon
                        ? div()
                            .px("6px")
                            .py("2px")
                            .rounded_full()
                            .bg(t.surface)
                            .text_xs()
                            .text_color(t.done)
                            .child("Spend soon")
                        : div(),
                    ),
                )
                .child(
                  this.renderQuotaBar(`q5-${acc.id}`, "5h window", acc.fiveHour, acc.fiveReset, t),
                )
                .child(
                  this.renderQuotaBar(`q7-${acc.id}`, "7d window", acc.weekly, acc.weekReset, t),
                ),
            ),
      );
  }

  render(cx) {
    // Restart polling if the window became visible again after hiding.
    if (!checking()) this.ensurePolling(cx);

    const t = theme();
    const rows = this.currentSwarmRows();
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
      .size_full()
      .bg(t.surface)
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

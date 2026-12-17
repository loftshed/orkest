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
  activeTerminal,
  activeUsage,
  agentAge,
  agentDetails,
  agentDirectory,
  attentionInbox,
  balanceEditor,
  buildTelemetrySnapshot,
  cleanText,
  cleanupReviewRows,
  destination,
  detectNotificationTransitions,
  extractPeersFromChiefStatus,
  formatApproxRss,
  formatRelativeAge,
  formatResetCountdown,
  formatTerminalRows,
  groupInbox,
  harnessIconSpec,
  latestBalance,
  monitorRows,
  nextPollDelayMs,
  normalizeApiUsage,
  normalizeQuotaAccounts,
  parseBalanceReading,
  quotaWindow,
  statusLabel,
  summarizeCounts,
  walletBalance,
} from "./model.js";

// Use weight for section labels and emphasis, not additional point sizes.
const TYPE = { title: 14, body: 13, meta: 12 };
const GUTTER = 10;
const CONTROL_HEIGHT = 28;
const BAR_HEIGHT = 40;
const DRAWER_MS = 145;

const API_WALLETS = [
  {
    id: "openai",
    label: "OpenAI API",
    url: "https://platform.openai.com/settings/organization/billing/overview",
  },
  { id: "gemini", label: "Gemini API", url: "https://aistudio.google.com/billing" },
];

const POLL_MS = 5000;

const MAX_SPLIT_CHECKS = 8;

const SPLIT_USAGE_FLAGS = new Set(["--no-spending", "--spending-only"]);

const readFlights = new Map();

function isSplitUsageArgs(args) {
  return (
    Array.isArray(args) && args[0] === "quota" && args.some((arg) => SPLIT_USAGE_FLAGS.has(arg))
  );
}

const STATUS_READ = ["chief", "status", "--no-quota", "--json"];

function isCoalescibleRead(args) {
  return (
    args === STATUS_READ || (Array.isArray(args) && args[0] === "quota" && args.includes("--json"))
  );
}

function flagRejected(result) {
  const text = `${result?.stderr || ""}\n${result?.stdout || ""}`;
  return /unknown (?:option|flag)|unexpected option|invalid option|ERR_PARSE_ARGS/iu.test(text);
}

function isAvailableSpending(item) {
  return (
    item?.unavailable !== true &&
    item?.stale !== true &&
    Number.isFinite(item?.amount) &&
    Boolean(item?.unit)
  );
}

function spendingKey(item) {
  const source = typeof item?.sourceId === "string" ? item.sourceId.trim() : "";
  const start = Date.parse(item?.start);
  if (!source || !Number.isFinite(start)) return "";
  const period = new Date(start);
  return `${source}\0${period.getUTCFullYear()}-${period.getUTCMonth() + 1}`;
}

const QUOTA_TTL_MS = 45_000;

const QUOTA_TIMEOUT_MS = 45_000;

const SPENDING_TIMEOUT_MS = 45_000;

function parseJsonSafe(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isQuotaSnapshot(data) {
  return (
    Boolean(data) &&
    (Array.isArray(data) || Array.isArray(data.sections) || Array.isArray(data.accounts))
  );
}

function isSpendingResponse(data) {
  return Boolean(data) && Array.isArray(data.apiSpending);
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
    this.reduceMotion = settings().reduce_motion === true;
    this.inspectorHeight = 0;
    this.allSpaces = Boolean(
      startProps.allSpaces || startProps.room || startProps.mode === "peers",
    );
    this.showMission = startProps.mode === "chief";
    this.mailOnly = false;
    this.inboxKey = "";
    this.openGroups = parseJsonSafe(localStorage.getItem("monitor.groups")) || {};
    this.scopeId = "";
    this.statusFilter = "";
    this.menu = "";
    this.launchId = this.showMission && !this.allSpaces ? this.activeSpace()?.id : "";
    this.composing = false;
    this.agentSearch = InputState.new({ placeholder: "Search agents…" });
    this.agentSearch.on("change", (_event, eventCx) => eventCx.notify());
    this.screenRequest = 0;
    this.inboxInput = InputState.new({ placeholder: "Message…" });
    this.inboxInput.on("submit", (_event, eventCx) => this.sendAgentMessage(eventCx));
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
    this.missionInput = InputState.new({ placeholder: "What should the agent do?" });

    this.externalBalances = new Map();
    this.editingWallet = null;
    this.balanceCurrency = "USD";
    this.balanceInput = InputState.new({ placeholder: "0.00" });
    this.balanceInput.on("submit", (_event, eventCx) => this.saveBalance(eventCx));

    for (const input of [this.balanceInput, this.missionInput, this.inboxInput, this.agentSearch]) {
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
    this.accountApiUsage = [];
    this.apiUsage = [];
    this.apiSpending = [];
    this.quotaFetchedAtMs = 0;
    this.quotaUpdatedAt = "";
    this.quotaFailed = false;
    this.quotaRetryAt = 0;
    this.spendingFetchedAtMs = 0;
    this.spendingUpdatedAt = "";
    this.spendingFailed = false;
    this.spendingRetryAt = 0;
    this.isFetchingSpending = false;
    this.quotaActive = 0;
    this.spendingActive = 0;
    this.quotaReadSeq = 0;
    this.spendingReadSeq = 0;
    this.quotaAppliedSeq = 0;
    this.spendingAppliedSeq = 0;
    this.usageModes = new Map();
    this.splitFlagChecks = new Map();
    this.showScreen = false;
    this.screenLines = [];
    this.screenTerminal = "";
    this.screenLoading = false;
    this.bannerText = "";
    this.bannerLevel = "info";
    this.isRefreshing = false;
    this.chiefFailed = false;
    this.isFetchingQuota = false;
    this.isSending = false;
    this.lastStatusMap = new Map();
    this.lastBadge = null;
    this.lastTelemetryJson = "";
    this.wasWindowVisible = herdrWindow()?.visible !== false;
    this.isDisposed = false;
    this.pollTimer = null;

    this.pollBackoffStep = 0;
    this.pollChanged = false;
    this.lastActivityKey = "";
    this.lastRows = [];
    this.cleanupOpen = false;
    this.cleanupLoading = false;
    this.cleanupError = false;
    this.cleanupReport = null;

    this.missionInput.on("change", (_ev, eventCx) => eventCx.notify());
    this.inboxInput.on("change", (_ev, eventCx) => eventCx.notify());
    // `herdr-app check` executes `init()` for real: skip background processes and watches during check.
    if (checking()) return;

    // Desktop currently has no typed motion preference. Read the local Mac
    // setting once per mount, never on a space's machine or during mod checks.
    if (!this.reduceMotion && herdrWindow()?.platform === "macos") {
      cx.spawn(async () => {
        try {
          const result = await exec(
            "/usr/bin/defaults",
            ["read", "com.apple.universalaccess", "reduceMotion"],
            { timeout: 1500 },
          );
          this.reduceMotion = /^(1|true|yes)$/iu.test(result.stdout.trim());
        } catch {
          // The preference may be unavailable on this host.
        }
      });
    }
    this.startCommandLoop(cx);
    /* eslint-disable-next-line unicorn/no-array-method-this-argument -- GPUI Timer.every(ms, callback). */
    this.pollTimer = cx.timer.every(POLL_MS, (timerCx) => {
      if (this.isDisposed || herdrWindow()?.visible === false || Date.now() + 250 < this.nextPollAt)
        return;
      timerCx.spawn(async (asyncCx) => this.refreshAll(asyncCx));
    });
    cx.spawn(async (asyncCx) => {
      await this.refreshAll(asyncCx);
    });
  }

  pollDelayMs() {
    const hasActive = this.lastRows.some(
      (row) => row.status === "working" || row.status === "blocked",
    );
    return nextPollDelayMs({
      mode: this.mode,
      hasActive,
      hasFailure: Boolean(this.chiefFailed && !this.chiefStatus),
      changed: this.pollChanged,
      idleStep: this.pollBackoffStep,
    });
  }

  refreshSoon(cx, { forceQuota = false, forceSpending = forceQuota } = {}) {
    this.pollBackoffStep = 0;
    this.pollChanged = false;

    cx.spawn(async (asyncCx) => {
      await this.refreshAll(asyncCx, { forceQuota, forceSpending });
    });
  }

  close() {
    this.isDisposed = true;
    this.drawerExit?.cancel();
    this.pollTimer?.cancel?.();
    this.pollTimer = null;

    this.peekTimer?.cancel?.();
    this.agentSearch.release();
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
        this.pollBackoffStep = 0;
        this.pollChanged = false;

        await this.refreshAll(asyncCx);
        return;
      }
      case "window": {
        this.openFloatingDesk();
        return;
      }
      case "refresh": {
        this.pollBackoffStep = 0;
        this.pollChanged = false;

        await this.refreshAll(asyncCx, { forceQuota: this.mode === "usage" });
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
    const candidates = this.orkBin ? [this.orkBin] : [`${home()}/.local/bin/ork`, "ork"];
    for (const bin of candidates) {
      try {
        const result = await exec(bin, args, { timeout });
        this.orkBin = bin;
        return result;
      } catch {
        // A timed-out mutation may have succeeded. Never launch or send twice.
        if (args[0] === "chief" && ["spawn", "send"].includes(args[1]))
          throw new Error("Delivery unconfirmed");
      }
    }
    return { code: 1, stdout: "", stderr: "ork CLI not found" };
  }

  async runOrkJson(args, timeout = 7000) {
    const result = await this.execOrk(args, timeout);
    if (isSplitUsageArgs(args)) this.recordSplitCheck(args, flagRejected(result));
    if (result?.code !== 0) return null;
    return parseJsonSafe(result?.stdout);
  }

  async readPaneCache() {
    this.cacheChecked = Date.now();
    try {
      const data = await this.runCoalescedRead(["quota", "--json", "--pane-cache"], 7000);
      if (!Array.isArray(data?.accounts) || !data.sessions) throw new Error("Cache unavailable");
      this.paneCache = data;
      if (!this.quotaUpdatedAt && Array.isArray(data.sections)) {
        const accounts = data.accounts.map((account) => ({
          ...account,
          fetchedAt: Number.isFinite(account.fetchedAt)
            ? new Date(account.fetchedAt).toISOString()
            : null,
        }));
        this.quotaAccounts = normalizeQuotaAccounts({ ...data, accounts });
        this.showingCache = this.quotaAccounts.some((row) => Number.isFinite(row.fetchedAt));
      }
    } catch {
      this.paneCache = this.paneCache ? { ...this.paneCache, readFailed: true } : null;
    }
  }

  publishTelemetry() {
    const snapshot = buildTelemetrySnapshot(this.chiefStatus, this.quotaAccounts);
    snapshot.quotaFailed = this.quotaFailed;
    snapshot.spendingFailed = this.spendingFailed;
    snapshot.byTerminal = Object.fromEntries(
      terminals().map((term) => [term.address, activeUsage(term, this.paneCache)]),
    );
    const serialized = JSON.stringify(snapshot);
    if (serialized === this.lastTelemetryJson) return;
    this.lastTelemetryJson = serialized;
    setShared("orkest.telemetry", snapshot);
  }

  usageStamp(ms) {
    const stamp = new Date(ms);
    return `${stamp.getMonth() + 1}/${stamp.getDate()} · ${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
  }

  usageRuntimeLegacy() {
    const modes = (this.usageModes ||= new Map());
    return modes.get(this.orkBin || "") === "legacy";
  }

  setUsageRuntimeLegacy(legacy) {
    const modes = (this.usageModes ||= new Map());
    modes.set(this.orkBin || "", legacy ? "legacy" : "split");
  }

  usageRuntimeSplit() {
    const modes = this.usageModes;
    return (modes instanceof Map ? modes.get(this.orkBin || "") : undefined) === "split";
  }

  walletSinceArgs() {
    const args = [];
    for (const wallet of API_WALLETS) {
      const reading = this.walletReading(wallet.id);
      if (Number.isFinite(Date.parse(reading?.at))) {
        args.push(`--${wallet.id}-since`, reading.at);
      }
    }
    return args;
  }

  walletSinceKey() {
    return JSON.stringify(
      API_WALLETS.map((wallet) => {
        const reading = this.walletReading(wallet.id);
        return Number.isFinite(Date.parse(reading?.at)) ? reading.at : "";
      }),
    );
  }

  legacyUsageArgs(force) {
    const args = ["quota", "--json", ...this.walletSinceArgs()];
    if (force) args.push("--refresh");
    return args;
  }

  usageRuntimeKey() {
    if (this.usageRuntimeLegacy()) return "legacy";
    if (this.usageRuntimeSplit()) return "split";
    return "";
  }

  // Overlapping status and quota reads share one CLI process within compatible desktop
  // views (same runtime, binary and account context). Forced reads have
  // different args and therefore stay distinct from ordinary refreshes.
  runCoalescedRead(args, timeout) {
    if (!isCoalescibleRead(args)) return this.runOrkJson(args, timeout);
    const key = JSON.stringify([
      this.orkBin || "",
      args === STATUS_READ ? this.mailboxRoot : this.usageRuntimeKey(),
      home(),
      appHome(),
      args,
    ]);
    const existing = readFlights.get(key);
    if (existing) {
      if (isSplitUsageArgs(args)) existing.views.add(this);
      return existing.promise;
    }
    const flight = { views: new Set() };
    flight.promise = (async () => {
      try {
        const data = await this.runOrkJson(args, timeout);
        // A legacy CLI flag rejection applies to every compatible waiter.
        for (const view of flight.views) view.recordSplitCheck(args, this.splitFlagsRejected(args));
        return data;
      } finally {
        if (readFlights.get(key) === flight) readFlights.delete(key);
      }
    })();
    readFlights.set(key, flight);
    return flight.promise;
  }

  // An older CLI rejects the split flags. Only lock compatibility to that
  // runtime when its response proves the flags were unknown.
  recordSplitCheck(args, rejected) {
    const checks = (this.splitFlagChecks ||= new Map());
    const key = JSON.stringify(args);
    checks.delete(key);
    checks.set(key, rejected);
    while (checks.size > MAX_SPLIT_CHECKS) checks.delete(checks.keys().next().value);
  }

  splitFlagsRejected(args) {
    if (!isSplitUsageArgs(args)) return false;
    const checks = this.splitFlagChecks;
    if (!(checks instanceof Map)) return false;
    return checks.get(JSON.stringify(args)) === true;
  }

  rebuildApiUsage() {
    const accountUsage = Array.isArray(this.accountApiUsage) ? this.accountApiUsage : [];
    const spendingUsage = normalizeApiUsage(
      { apiSpending: Array.isArray(this.apiSpending) ? this.apiSpending : [] },
      { stale: Boolean(this.spendingFailed) },
    );
    this.apiUsage = [...accountUsage, ...spendingUsage];
  }

  applyApiSpending(items, at) {
    const list = Array.isArray(items) ? items : [];
    const priorByKey = new Map();
    const previous = Array.isArray(this.apiSpending) ? this.apiSpending : [];
    for (const item of previous) {
      const key = spendingKey(item);
      if (key) priorByKey.set(key, item);
    }
    this.apiSpending = list.map((item) => {
      if (item?.unavailable !== true) return item;
      const key = spendingKey(item);
      const prior = key ? priorByKey.get(key) : null;
      if (
        prior &&
        Number.isFinite(prior.amount) &&
        prior.unit &&
        (prior.unavailable !== true || prior.stale === true)
      ) {
        return { ...prior, unavailable: true, stale: true };
      }
      return item;
    });
    if (list.length > 0 && !list.some(isAvailableSpending)) {
      this.markSpendingFailure();
      return false;
    }
    this.spendingFailed = false;
    this.spendingRetryAt = 0;
    this.spendingFetchedAtMs = at;
    this.spendingUpdatedAt = this.usageStamp(at);
    this.rebuildApiUsage();
    return true;
  }

  applyQuotaSnapshot(quotaData, at, { legacy = false, sinceKey } = {}) {
    this.quotaAccounts = normalizeQuotaAccounts(quotaData);
    this.accountApiUsage = normalizeApiUsage(quotaData, { includeSpending: false });
    this.showingCache = false;
    this.quotaFailed = false;
    this.quotaRetryAt = 0;
    this.quotaFetchedAtMs = at;
    this.quotaUpdatedAt = this.usageStamp(at);
    if (legacy && sinceKey !== undefined && sinceKey !== this.walletSinceKey()) {
      this.spendingFetchedAtMs = 0;
      this.rebuildApiUsage();
    } else if (legacy) {
      this.applyApiSpending(Array.isArray(quotaData.apiSpending) ? quotaData.apiSpending : [], at);
    } else {
      this.rebuildApiUsage();
    }
  }

  applySpendingResponse(spendingData, { at = Date.now(), sinceKey } = {}) {
    if (!Array.isArray(spendingData?.apiSpending)) {
      this.markSpendingFailure();
      return "failed";
    }
    if (sinceKey !== undefined && sinceKey !== this.walletSinceKey()) {
      this.spendingFetchedAtMs = 0;
      return "superseded";
    }
    return this.applyApiSpending(spendingData.apiSpending, at) ? "applied" : "failed";
  }

  markQuotaFailure() {
    this.quotaFailed = true;
    if (this.paneCache) this.paneCache = { ...this.paneCache, readFailed: true };
    this.quotaRetryAt = Date.now() + QUOTA_TTL_MS;
  }

  markSpendingFailure() {
    this.spendingFailed = true;
    this.spendingRetryAt = Date.now() + QUOTA_TTL_MS;
    this.rebuildApiUsage();
  }

  spawnQuotaRefresh(cx, { force = false, legacy = false } = {}) {
    const seq = (this.quotaReadSeq = (this.quotaReadSeq || 0) + 1);
    this.isFetchingQuota = true;
    this.quotaActive = (this.quotaActive || 0) + 1;
    if (legacy) {
      this.isFetchingSpending = true;
      this.spendingActive = (this.spendingActive || 0) + 1;
    }
    cx.spawn(async (quotaCx) => {
      try {
        let splitArgs = null;
        let data;
        let usedLegacy = legacy;
        let sinceKey = this.walletSinceKey();
        if (legacy) {
          data = await this.runCoalescedRead(this.legacyUsageArgs(force), QUOTA_TIMEOUT_MS);
        } else {
          splitArgs = ["quota", "--json", "--no-spending"];
          if (force) splitArgs.push("--refresh");
          data = await this.runCoalescedRead(splitArgs, QUOTA_TIMEOUT_MS);
          if (this.isDisposed) return;
          if (isQuotaSnapshot(data) && Array.isArray(data.apiSpending)) {
            usedLegacy = true;
            this.setUsageRuntimeLegacy(true);
          } else if (isQuotaSnapshot(data)) {
            this.setUsageRuntimeLegacy(false);
          } else if (!this.usageRuntimeSplit() && this.splitFlagsRejected(splitArgs)) {
            sinceKey = this.walletSinceKey();
            data = await this.runCoalescedRead(this.legacyUsageArgs(force), QUOTA_TIMEOUT_MS);
            if (this.isDisposed) return;
            if (isQuotaSnapshot(data)) {
              usedLegacy = true;
              if (this.splitFlagsRejected(splitArgs)) this.setUsageRuntimeLegacy(true);
            }
          }
        }
        if (this.isDisposed || seq < (this.quotaAppliedSeq || 0)) return;
        this.quotaAppliedSeq = seq;
        if (isQuotaSnapshot(data)) {
          this.applyQuotaSnapshot(data, Date.now(), { legacy: usedLegacy, sinceKey });
          await this.readPaneCache();
        } else {
          this.markQuotaFailure();
          if (legacy || usedLegacy) this.markSpendingFailure();
        }
        if (!checking() && !this.isDisposed) this.publishTelemetry();
      } catch {
        if (!this.isDisposed && seq >= (this.quotaAppliedSeq || 0)) {
          this.quotaAppliedSeq = seq;
          this.markQuotaFailure();
          if (legacy) this.markSpendingFailure();
          if (!checking()) this.publishTelemetry();
        }
      } finally {
        this.quotaActive = Math.max(0, (this.quotaActive || 1) - 1);
        this.isFetchingQuota = this.quotaActive > 0;
        if (legacy) {
          this.spendingActive = Math.max(0, (this.spendingActive || 1) - 1);
          this.isFetchingSpending = this.spendingActive > 0;
        }
        if (!this.isDisposed) quotaCx.notify();
      }
    });
  }

  spawnSpendingRefresh(cx, { force = false } = {}) {
    const seq = (this.spendingReadSeq = (this.spendingReadSeq || 0) + 1);
    let sinceKey = this.walletSinceKey();
    this.isFetchingSpending = true;
    this.spendingActive = (this.spendingActive || 0) + 1;
    cx.spawn(async (spendingCx) => {
      try {
        const args = ["quota", "--json", "--spending-only", ...this.walletSinceArgs()];
        if (force) args.push("--refresh");
        let data = await this.runCoalescedRead(args, SPENDING_TIMEOUT_MS);
        if (this.isDisposed) return;
        if (
          !isSpendingResponse(data) &&
          !this.usageRuntimeSplit() &&
          this.splitFlagsRejected(args)
        ) {
          sinceKey = this.walletSinceKey();
          const legacyData = await this.runCoalescedRead(
            this.legacyUsageArgs(force),
            SPENDING_TIMEOUT_MS,
          );
          if (this.isDisposed) return;
          if (isQuotaSnapshot(legacyData)) {
            data = {
              apiSpending: Array.isArray(legacyData.apiSpending) ? legacyData.apiSpending : [],
            };
            if (this.splitFlagsRejected(args)) this.setUsageRuntimeLegacy(true);
          } else {
            data = null;
          }
        }
        if (this.isDisposed || seq < (this.spendingAppliedSeq || 0)) return;
        this.spendingAppliedSeq = seq;
        const outcome = this.applySpendingResponse(data, { at: Date.now(), sinceKey });
        if (outcome !== "superseded" && !checking() && !this.isDisposed) {
          this.publishTelemetry();
        }
      } catch {
        if (!this.isDisposed && seq >= (this.spendingAppliedSeq || 0)) {
          this.spendingAppliedSeq = seq;
          this.markSpendingFailure();
          if (!checking()) this.publishTelemetry();
        }
      } finally {
        this.spendingActive = Math.max(0, (this.spendingActive || 1) - 1);
        this.isFetchingSpending = this.spendingActive > 0;
        if (!this.isDisposed) spendingCx.notify();
      }
    });
  }

  async refreshAll(cx, { forceQuota = false, forceSpending = forceQuota } = {}) {
    if (this.isDisposed) return;
    if (this.isRefreshing) {
      if (forceQuota) this.pendingForceQuota = true;
      if (forceSpending) this.pendingForceSpending = true;
      return;
    }
    const nowStarted = Date.now();
    this.isRefreshing = true;
    if (forceQuota || forceSpending) {
      this.pollBackoffStep = 0;
      this.pollChanged = false;
    }
    cx.notify();
    try {
      if (this.mode === "usage") await this.refreshBalances();
      if (this.isDisposed) return;
      const now = Date.now();
      const quotaFetched = this.quotaFetchedAtMs || 0;
      const spendingFetched = this.spendingFetchedAtMs || 0;
      const shouldFetchQuota =
        forceQuota ||
        (this.mode === "usage" &&
          now >= (this.quotaRetryAt || 0) &&
          (quotaFetched === 0 || now - quotaFetched >= QUOTA_TTL_MS));
      const shouldFetchSpending =
        forceSpending ||
        (this.mode === "usage" &&
          now >= (this.spendingRetryAt || 0) &&
          (spendingFetched === 0 || now - spendingFetched >= QUOTA_TTL_MS));

      if (
        (!this.cacheChecked && !this.quotaUpdatedAt) ||
        (this.cacheChecked &&
          now - this.cacheChecked >= QUOTA_TTL_MS &&
          !this.isFetchingQuota &&
          !this.isFetchingSpending &&
          !shouldFetchQuota &&
          !shouldFetchSpending)
      ) {
        await this.readPaneCache();
        cx.notify();
      }
      if (this.isDisposed) return;
      const chiefData = await this.runCoalescedRead(STATUS_READ, 7000);
      this.chiefFailed = !chiefData || typeof chiefData !== "object";
      if (!this.chiefFailed) {
        this.chiefStatus = chiefData;
        const list = Array.isArray(chiefData.rooms) ? chiefData.rooms : [];
        this.rooms = list;
        this.peers = extractPeersFromChiefStatus(chiefData);
      }

      if (!checking()) {
        this.publishTelemetry();
      }

      if (this.usageRuntimeLegacy()) {
        if (
          (shouldFetchQuota || shouldFetchSpending) &&
          (forceQuota || forceSpending || !this.isFetchingQuota)
        ) {
          this.spawnQuotaRefresh(cx, { force: forceQuota || forceSpending, legacy: true });
        }
      } else {
        if (shouldFetchQuota && (forceQuota || !this.isFetchingQuota)) {
          this.spawnQuotaRefresh(cx, { force: forceQuota });
        }
        if (shouldFetchSpending && (forceSpending || !this.isFetchingSpending)) {
          this.spawnSpendingRefresh(cx, { force: forceSpending });
        }
      }

      const { rows } = this.directory(true);
      const activityKey = JSON.stringify(
        rows.map((row) => [
          row.terminal,
          row.session,
          row.status,
          row.stage,
          row.activity,
          row.attention,
          row.task,
          row.current,
        ]),
      );
      const isChanged = activityKey !== this.lastActivityKey;
      this.lastActivityKey = activityKey;
      this.lastRows = rows;
      this.pollChanged = isChanged;
      const counts = summarizeCounts(rows);
      const hasActive = counts.working > 0 || counts.blocked > 0;
      if (isChanged || hasActive || this.mode === "usage" || forceQuota || forceSpending) {
        this.pollBackoffStep = 0;
      } else {
        this.pollBackoffStep = Math.min(4, (this.pollBackoffStep || 0) + 1);
      }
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

      const nextBadge = counts.blocked > 0 ? String(counts.blocked) : null;
      if (nextBadge !== this.lastBadge) {
        this.lastBadge = nextBadge;
        setBadge(nextBadge);
      }

      if (this.showScreen) {
        await this.refreshSelectedScreen(cx);
      }
    } finally {
      this.nextPollAt = nowStarted + this.pollDelayMs();
      this.isRefreshing = false;
      cx.notify();
      if (!this.isDisposed && (this.pendingForceQuota || this.pendingForceSpending)) {
        const isForceQuota = Boolean(this.pendingForceQuota);
        const isForceSpending = Boolean(this.pendingForceSpending);
        this.pendingForceQuota = false;
        this.pendingForceSpending = false;
        cx.spawn(async (forceCx) => {
          await this.refreshAll(forceCx, {
            forceQuota: isForceQuota,
            forceSpending: isForceSpending,
          });
        });
      }
    }
  }

  activeSpace() {
    const list = spaces();
    return Array.isArray(list) ? list.find((s) => s.active) || null : null;
  }

  selectAgent(item) {
    // Drafts are view-local and keyed by both terminal and session. Never
    // carry a draft or its delivery mode into a different conversation.
    const drafts = (this.drafts ??= new Map());
    if (this.inboxKey) {
      const text = this.inboxInput.value();
      if (text) drafts.set(this.inboxKey, { text, mailOnly: this.mailOnly });
      else drafts.delete(this.inboxKey);
    }
    this.inspectorHeight = 0;
    this.inboxKey = item?.key || "";
    const draft = drafts.get(this.inboxKey);
    this.moreActions = false;
    this.composing = false;
    this.screenRequest++;
    this.screenLoading = false;
    this.screenError = false;
    this.inboxInput.set_value(draft?.text || "");
    this.mailOnly = Boolean(draft?.mailOnly);
    this.showScreen = false;
    this.screenLines = [];
    this.screenTerminal = "";
  }

  navigate(command) {
    this.mode = destination(command);
    if (this.mode === "agents") {
      this.editingWallet = null;
      this.showMission = command === "chief";
      this.launchId = this.allSpaces ? "" : this.scopeId || this.activeSpace()?.id;
      this.menu = "";
    }
    if (!["peers", "swarm", "inbox"].includes(command)) {
      return;
    }

    this.allSpaces = command !== "swarm";
    this.scopeId = "";
    this.requestedRoom = "";
    this.selectAgent(null);
  }

  directory(isGlobal = false) {
    const space =
      !isGlobal && this.scopeId
        ? spaces().find((item) => item.id === this.scopeId)
        : this.activeSpace();
    if (!isGlobal && this.scopeId && !space) return { rows: [], rooms: [] };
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
    const matches = panes().filter((candidate) => candidate.terminal === terminal);
    const pane =
      matches.find((item) => item.focused) ||
      matches.find((item) => item.tab === focused()?.tab) ||
      matches[0];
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

  openPeek(row, cx) {
    if (!row?.terminal || this.peekTerminal) return;
    this.peekTerminal = row.terminal;
    cx.notify();
    // terminal.peek is a host command, with no completion promise. Show the
    // handoff until focus reaches the terminal or the pending hint expires.
    const clear = (context) => {
      this.peekTerminal = "";
      if (!this.isDisposed) context.notify();
    };
    try {
      run("terminal.peek", { terminal: row.terminal });
      this.peekTimer = cx.timer.after(4000, clear);
    } catch {
      this.setBanner("Couldn’t open the terminal preview.", "blocked");
      clear(cx);
    }
  }

  toggleScreen(cx) {
    this.showScreen = !this.showScreen;
    this.screenRequest++;
    this.screenLoading = false;
    this.screenTerminal = "";
    this.screenLines = [];
    this.screenError = false;
    if (this.showScreen) cx.spawn(async (asyncCx) => this.refreshSelectedScreen(asyncCx));
    cx.notify();
  }

  async refreshSelectedScreen(cx) {
    const row = this.inboxSelection(this.inbox());
    if (!row?.terminal || !this.showScreen || this.screenLoading) return;
    const request = ++this.screenRequest;
    this.screenTerminal = row.terminal;
    this.screenLoading = true;
    cx.notify();
    try {
      let direct = terminalRows(row.terminal, 0, 128);
      if (direct?.total > 128) direct = terminalRows(row.terminal, direct.total - 128, 128);
      const result = direct ? null : await hc(["read", "--lines", "40", row.terminal]);
      if (request !== this.screenRequest || this.isDisposed) return;
      if (!direct && result?.code !== 0) throw new Error("Read failed");
      const output = result?.stdout?.trimEnd();
      this.screenLines = output ? output.split("\n").slice(-24) : formatTerminalRows(direct, 24);
      this.screenError = false;
    } catch {
      if (request !== this.screenRequest || this.isDisposed) return;
      this.screenLines = [];
      this.screenError = true;
    } finally {
      if (request === this.screenRequest && !this.isDisposed) {
        this.screenLoading = false;
        cx.notify();
      }
    }
  }

  sendAgentMessage(cx) {
    const row = this.inboxSelection(this.inbox());
    const input = this.inboxInput;
    const text = input.value().trim();
    if (text.length > 2000) {
      this.setBanner("Message exceeds 2,000 characters", "blocked");
      cx.notify();
      return;
    }
    if (!row || !text || this.isSending) return;
    const mailbox = this.mailOnly || !row.terminal;
    if (mailbox && !row.session) return;
    this.isSending = true;
    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        let queued = mailbox;
        if (!queued) {
          const res = await hc(["send", "--if", "idle", "--json", "--", row.terminal, text]);
          queued = res.code !== 0;
        }
        if (queued) {
          if (!row.session) {
            this.setBanner("Agent busy. Open the session to respond.", "blocked");
            return;
          }
          const res = await this.execOrk(["chief", "send", "--to", row.session, "--", text], 8000);
          if (res.code !== 0) {
            this.setBanner(
              res.stderr?.includes("AGENT_MAILBOX_SESSION")
                ? "Mailbox needs a sender session. Open the agent to reply."
                : "Mailbox delivery failed. Draft kept.",
              "blocked",
            );
            return;
          }
        }
        this.setBanner(queued ? `Mailed to ${row.shortName}` : `Sent to ${row.shortName}`, "done");
        if (this.drafts?.get(row.key)?.text.trim() === text) this.drafts.delete(row.key);
        if (this.inboxKey === row.key && input.value().trim() === text) {
          input.set_value("");
          this.composing = false;
          this.focusHandle?.focus();
        }
      } catch {
        this.setBanner(`Couldn't reach ${row.shortName}`, "blocked");
      } finally {
        this.isSending = false;
        asyncCx.notify();
      }
    });
  }

  spawnMission(cx) {
    const goal = this.missionInput.value().trim();
    if (goal.length > 1000) {
      this.setBanner("Task exceeds 1,000 characters", "blocked");
      cx.notify();
      return;
    }
    const destination = spaces().find((space) => space.id === this.launchId);
    if (!goal || this.isSending || !destination?.folder || destination.machine != null) return;
    this.isSending = true;

    cx.notify();
    cx.spawn(async (asyncCx) => {
      try {
        const res = await this.execOrk(
          [
            "chief",
            "spawn",
            "--cwd",
            destination.folder,
            "--goal=" + goal,
            "--interactive",
            "--herdr-space",
            destination.id,
          ],
          90_000,
        );
        if (res.code === 0) {
          this.setBanner("Started in " + destination.name, "done");
          this.missionInput.set_value("");
          this.showMission = false;
          this.focusHandle.focus();
        } else this.setBanner(cleanText(res.stderr || "Could not start agent", 160), "blocked");
        this.pollBackoffStep = 0;
        this.pollChanged = false;

        await this.refreshAll(asyncCx);
      } catch {
        this.setBanner("Could not confirm launch. Check the space before retrying.", "blocked");
      } finally {
        this.isSending = false;
        asyncCx.notify();
      }
    });
  }

  drawer(id, height) {
    return v_flex()
      .id(id)
      .w_full()
      .flex_none()
      .overflow_hidden()
      .h(height)
      .when(!this.reduceMotion, (el) =>
        el.transition("height", { duration: DRAWER_MS, easing: "ease-in-out" }),
      );
  }

  toggleUsage(open, cx) {
    // Keep the last reading painted through collapse. GPUI owns the animation.
    this.drawerExit?.cancel();
    this.drawerExit = null;
    if (!open && !this.reduceMotion && cx.timer) {
      this.drawerExit = cx.timer.after(DRAWER_MS + 20, (endCx) => {
        this.drawerExit = null;
        endCx.notify();
      });
    }
    this.mode = open ? "usage" : "agents";
    if (open) this.nextPollAt = 0;
    if (!open) this.editingWallet = null;
    this.drawerFocus.focus();

    cx.notify();
    const now = Date.now();
    const spendingMs = this.spendingFetchedAtMs;
    const spendingStale =
      spendingMs === 0 ||
      this.spendingFailed ||
      (Number.isFinite(spendingMs) && now - spendingMs >= QUOTA_TTL_MS);
    if (
      open &&
      (!this.quotaFetchedAtMs ||
        this.quotaFailed ||
        now - this.quotaFetchedAtMs >= QUOTA_TTL_MS ||
        spendingStale)
    ) {
      this.refreshSoon(cx);
    }
  }

  toggleCleanupReview(cx) {
    this.showAllDetached = false;
    this.cleanupOpen = !this.cleanupOpen;
    if (this.cleanupOpen && !this.cleanupLoading) {
      cx.spawn((asyncCx) => this.loadCleanupReview(asyncCx));
    }
    cx.notify();
  }

  async loadCleanupReview(cx) {
    if (this.cleanupLoading || this.isDisposed) return;
    this.cleanupLoading = true;
    this.cleanupError = false;
    cx.notify?.();
    try {
      const report = await this.runOrkJson(["cleanup", "sessions", "--json"], 15_000);
      if (this.isDisposed) return;
      if (!report || !Array.isArray(report.sessions)) {
        this.cleanupError = true;
        this.cleanupReport = null;
      } else {
        this.cleanupReport = report;
        this.cleanupError = false;
      }
    } catch {
      if (!this.isDisposed) this.cleanupError = true;
    } finally {
      if (!this.isDisposed) {
        this.cleanupLoading = false;
        cx.notify?.();
      }
    }
  }

  handleKeyDown(event, cx) {
    const key = event?.key || "";
    if (
      key === "escape" &&
      this.mode !== "usage" &&
      (this.menu || this.composing || this.moreActions || this.showMission) &&
      !this.editingWallet
    ) {
      cx.stop_propagation();
      if (this.menu) this.menu = "";
      else if (this.moreActions) this.moreActions = false;
      else if (this.composing) this.composing = false;
      else this.showMission = false;
      this.focusHandle.focus();
      cx.notify();
      return;
    }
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
      this.refreshSoon(cx, { forceQuota: this.mode === "usage" });
      return;
    }
    if (key === "escape") {
      if (this.editingWallet) {
        this.editingWallet = null;
        cx.notify();
      } else if (this.showScreen) {
        this.toggleScreen(cx);
        cx.notify();
      } else if (this.cleanupOpen) {
        this.cleanupOpen = false;
        cx.notify();
      } else if (this.overlayId) {
        closeOverlay(this.overlayId);
      }
      return;
    }
    const inbox = this.inbox();
    const rows = inbox.visible;
    if (rows.length === 0) return;
    const currentIdx = this.inboxKey
      ? rows.findIndex((r) => r.key === this.inboxKey)
      : rows.findIndex((r) => r.current);
    switch (key) {
      case "down":
      case "j": {
        this.selectAgent(rows[(currentIdx + 1) % rows.length]);
        this.revealSelection(inbox);
        cx.notify();
        break;
      }
      case "up":
      case "k": {
        this.selectAgent(
          rows[(currentIdx === -1 ? rows.length - 1 : currentIdx - 1 + rows.length) % rows.length],
        );
        this.revealSelection(inbox);
        cx.notify();
        break;
      }
      case "space": {
        const row = rows[currentIdx];
        if (row) {
          cx.stop_propagation();
          this.selectAgent(this.inboxKey ? null : row);
          cx.notify();
        }
        break;
      }
      case "enter": {
        const row = rows[currentIdx];
        if (row?.terminal) this.focusSession(row.terminal);
        break;
      }
      case "p": {
        const row = rows[currentIdx];
        this.openPeek(row, cx);
        break;
      }
      case "s": {
        if (rows[currentIdx]?.terminal) {
          if (!this.inboxKey) this.selectAgent(rows[currentIdx]);
          this.toggleScreen(cx);
        }
        break;
      }
    }
  }

  revealSelection(inbox, key = this.inboxKey) {
    let index = 1;
    for (const section of inbox.sections) {
      index++;
      if (!section.open) continue;
      const offset = section.items.findIndex((item) => item.key === key);
      if (offset !== -1) {
        this.agentScroll.scroll_to_item(index + offset);
        return;
      }
      index += section.items.length;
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
    const highlight = primary && !disabled;
    return this.control(id, t)
      .disabled(disabled)
      .tab_stop(!disabled)
      .flex()
      .items_center()
      .justify_center()
      .gap("4px")
      .px(7)
      .h(CONTROL_HEIGHT)
      .flex_none()
      .rounded(6)
      .border_1()
      .border_color(highlight ? t.accent : t.border)
      .bg(highlight ? t.accent : t.raised)
      .text_color(highlight ? t.background : t.foreground)
      .when(disabled, (el) => el.text_color(t.dim))
      .text_size(TYPE.body)
      .font_weight(primary ? 600 : 500)
      .hover((el) => el.bg(t.selected).text_color(t.foreground))
      .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
      .on_click((ev, cx) => {
        cx.stop_propagation();
        onClick(ev, cx);
      })
      .child(childContent);
  }

  iconButton(id, icon, label, t, onClick, isDisabled = false) {
    return this.control(id, t)
      .size(CONTROL_HEIGHT)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .accessibility_label(label)
      .tooltip(label)
      .disabled(isDisabled)
      .tab_stop(!isDisabled)
      .text_color(isDisabled ? t.accent : t.muted)
      .hover((el) => el.bg(t.hover).text_color(t.foreground))
      .on_click((event, cx) => {
        cx.stop_propagation();
        onClick(event, cx);
      })
      .child(svg("mods/" + icon + ".svg").size(15));
  }

  renderHeader(t, counts) {
    const refreshing = this.isFetchingQuota || this.isRefreshing;
    const label = this.mode === "usage" ? "Refresh agents and usage (R)" : "Refresh agents (R)";
    return h_flex()
      .w_full()
      .flex_none()
      .h(BAR_HEIGHT)
      .px(GUTTER)
      .gap(5)
      .items_center()
      .child(
        div()
          .text_size(TYPE.title)
          .font_semibold()
          .child(counts.total === 1 ? "1 agent" : counts.total + " agents"),
      )
      .when(Boolean(counts.blocked || counts.working), (el) =>
        el.child(
          div()
            .min_w(0)
            .truncate()
            .text_size(TYPE.meta)
            .text_color(counts.blocked ? t.blocked : t.muted)
            .child(
              counts.blocked
                ? "· " + counts.blocked + " waiting"
                : "· " + counts.working + " active",
            ),
        ),
      )
      .child(div().flex_1())
      .child(
        this.iconButton(
          "ork-refresh",
          refreshing ? "workspace-chrome/clock" : "orkest/refresh",
          refreshing ? "Updating…" : label,
          t,
          (_e, cx) => this.refreshSoon(cx, { forceQuota: this.mode === "usage" }),
          refreshing,
        ),
      )
      .child(
        this.overlayId
          ? this.iconButton("ork-close", "workspace-chrome/x", "Close desk", t, () =>
              closeOverlay(this.overlayId),
            )
          : this.iconButton("ork-float", "orkest/pop-out", "Open floating desk", t, () =>
              this.openFloatingDesk(),
            ),
      );
  }

  renderUsageToggle(t) {
    const isOpen = this.mode === "usage";
    const focus = focused();
    const address = activeTerminal(focus);
    const term = terminals().find((item) => item.address === address);
    const summary = activeUsage(term, this.paneCache);
    const summaryText = summary.label;
    const hint = (isOpen ? "Collapse" : "Expand") + " usage · " + summary.hint;
    const toggle = Toggle.new("usage-toggle")
      .pressed(isOpen)
      .track_focus(this.drawerFocus)
      .tab_stop(true)
      .accessibility_label(hint)
      .cursor_pointer()
      .flex()
      .items_center()
      .w_full()
      .h(BAR_HEIGHT)
      .flex_none()
      .bg(t.raised)
      .text_color(t.foreground)
      .border_t_1()
      .border_color(t.border)
      .focus((style) => style.border_2().border_color(t.accent))
      .on_change((next, cx) => this.toggleUsage(next, cx))
      .child(
        h_flex()
          .id("usage-hover")
          .flex_1()
          .min_w(0)
          .h(CONTROL_HEIGHT)
          .items_center()
          .gap(8)
          .mx(4)
          .px(GUTTER - 4)
          .rounded(6)
          .hover((style) => style.bg(t.selected))
          .child(div().text_size(TYPE.title).font_semibold().child("Usage"))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(TYPE.meta)
              .text_color(summary.warning ? t.blocked : t.muted)
              .child(isOpen ? "" : summaryText),
          )
          .child(
            div()
              .flex_none()
              .text_size(TYPE.body)
              .font_semibold()
              .text_color(t.accent)
              .child(
                svg("mods/workspace-chrome/chevron-" + (isOpen ? "down" : "right") + ".svg").size(
                  15,
                ),
              ),
          ),
      );
    return div().flex_none().w_full().h(BAR_HEIGHT).tooltip(hint).child(toggle);
  }

  inbox() {
    const directory = this.directory();
    const query = this.agentSearch.value();
    const rows = monitorRows(directory.rows, this.statusFilter, query);
    const focus = focused();
    const current = activeTerminal(focus);
    for (const row of rows) row.current = Boolean(current && current === row.terminal);
    const snoozes = parseJsonSafe(localStorage.getItem("inbox.snoozes")) || {};
    const grouped = groupInbox(
      rows,
      attentionInbox(rows, agents(), snoozes),
      this.openGroups.idle,
      this.inboxKey,
    );
    // A snooze belongs to a particular event. Inspection follows the agent across turns.
    for (const item of [...grouped.waiting, ...grouped.recent, ...grouped.snoozed]) {
      item.eventKey = item.key;
      item.key = item.id;
    }
    const rooms = query || this.statusFilter ? [] : directory.rooms;
    const sections = [
      ["waiting", "Needs you", grouped.waiting, true],
      ["recent", "Recent completions", grouped.recent, true],
      ["working", "In progress", grouped.active.filter((row) => row.status === "working"), true],
      [
        "completed",
        "Earlier completions",
        grouped.active.filter((row) => row.status === "done"),
        true,
      ],
      ["idle", "Idle", grouped.idle, grouped.expanded],
      ["snoozed", "Snoozed", grouped.snoozed, false],
      ["rooms", "Active rooms", rooms, true],
    ]
      .filter((section) => section[2].length)
      .map(([id, title, items, initial]) => ({
        id,
        title,
        items,
        open: this.openGroups[id] ?? initial,
      }));
    const visible = sections
      .filter((section) => section.open && !["rooms", "snoozed"].includes(section.id))
      .flatMap((section) => section.items);
    return { rows, sections, visible, current };
  }

  followFocus(inbox) {
    const previous = this.lastTerminal;
    this.lastTerminal = inbox.current;
    if (
      !inbox.current ||
      previous === inbox.current ||
      this.composing ||
      this.showScreen ||
      this.moreActions ||
      this.inboxInput.value()
    )
      return;
    const active = inbox.visible.find((row) => row.current);
    // Keep a closed inspector closed. A focus change never opens a folded
    // section, changes scope, or sends focus back to the terminal.
    if (this.inboxKey && this.inboxKey !== active?.key) this.selectAgent(active);
    if (active && previous !== undefined) this.revealSelection(inbox, active.key);
  }

  inboxSelection(inbox) {
    return inbox.visible.find((item) => item.key === this.inboxKey);
  }

  toggleGroup(section, cx) {
    this.openGroups[section.id] = !section.open;
    if (section.open && section.items.some((item) => item.key === this.inboxKey))
      this.selectAgent(null);
    localStorage.setItem("monitor.groups", JSON.stringify(this.openGroups));
    cx.notify();
  }

  sectionToggle(t, section) {
    const { id, title, items, open } = section;
    const label = (open ? "Collapse " : "Expand ") + title + " (" + items.length + ")";
    return this.control("group-" + id, t)
      .flex()
      .items_center()
      .w_full()
      .flex_none()
      .h(CONTROL_HEIGHT)
      .mt(3)
      .px(4)
      .gap(6)
      .rounded(6)
      .accessibility_label(label)
      .tooltip(label)
      .hover((style) => style.bg(t.hover))
      .on_click((_ev, cx) => this.toggleGroup(section, cx))
      .child(
        svg("mods/workspace-chrome/chevron-" + (open ? "down" : "right") + ".svg")
          .size(17)
          .text_color(t.foreground),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(TYPE.title)
          .font_semibold()
          .text_color(id === "waiting" ? t.blocked : t.foreground)
          .child(title),
      )
      .when(!open && items.some((item) => item.current), (el) =>
        el.child(this.agentLabel("Current", t.accent)),
      )
      .child(div().text_size(TYPE.meta).text_color(t.muted).child(String(items.length)));
  }

  chooseScope(id, cx) {
    this.scopeId = id === "all" ? "" : id;
    this.allSpaces = id === "all";
    this.requestedRoom = "";
    this.menu = "";
    this.selectAgent(null);
    cx.notify();
  }

  choice(t, id, label, action, isSelected = false) {
    return this.control(id, t)
      .flex()
      .w_full()
      .h(CONTROL_HEIGHT)
      .justify_start()
      .flex_none()
      .px(6)
      .items_center()
      .rounded(5)
      .text_size(TYPE.body)
      .text_color(isSelected ? t.accent : t.foreground)
      .hover((style) => style.bg(t.hover))
      .accessibility_label(label)
      .on_click((_ev, cx) => action(cx))
      .child(
        div()
          .min_w(0)
          .truncate()
          .child((isSelected ? "✓ " : "") + label),
      );
  }

  monitorControls(t) {
    if (this.showMission) return this.renderMission(t).pb(7).border_b_1().border_color(t.border);
    const list = spaces();
    const scope = this.scopeId
      ? list.find((space) => space.id === this.scopeId)
      : this.activeSpace();
    const statuses = [
      ["", "All statuses"],
      ["blocked", "Needs you"],
      ["working", "Working"],
      ["done", "Done"],
      ["idle", "Idle"],
    ];
    const filter = (id, title) =>
      this.renderQuietButton(
        id,
        div()
          .min_w(0)
          .truncate()
          .child(title + " ▾"),
        t,
        (_ev, cx) => {
          this.menu = this.menu === id ? "" : id;
          cx.notify();
        },
      )
        .flex_1()
        .min_w(0)
        .accessibility_label("Filter by " + id + ": " + title);
    const name = this.allSpaces ? "All spaces" : scope?.name || "No space";
    return v_flex()
      .w_full()
      .flex_none()
      .gap(5)
      .pb(6)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .gap(5)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(TYPE.title)
              .font_semibold()
              .tooltip(name)
              .child(name),
          )
          .child(
            this.renderQuietButton("mission", "+ New agent", t, (_ev, cx) => {
              this.launchId = this.allSpaces ? "" : scope?.id;
              this.showMission = true;
              this.menu = "";
              cx.notify();
            }),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .gap(5)
          .child(filter("space", this.scopeId || this.allSpaces ? "Change space" : "This space"))
          .child(
            filter(
              "status",
              statuses.find(([id]) => id === this.statusFilter)?.[1] || "Unknown status",
            ),
          ),
      )
      .when(this.menu === "space", (el) =>
        el.children(
          [
            ["", "This space"],
            ["all", "All spaces"],
            ...list.map((space) => [space.id, space.name]),
          ].map(([id, title]) =>
            this.choice(
              t,
              "scope-" + (id || "current"),
              title,
              (cx) => this.chooseScope(id, cx),
              id === (this.allSpaces ? "all" : this.scopeId),
            ),
          ),
        ),
      )
      .when(this.menu === "status", (el) =>
        el.children(
          statuses.map(([id, title]) =>
            this.choice(
              t,
              "status-" + (id || "all"),
              title,
              (cx) => {
                this.statusFilter = id;
                this.menu = "";
                this.selectAgent(null);
                cx.notify();
              },
              this.statusFilter === id,
            ),
          ),
        ),
      )
      .child(
        h_flex()
          .w_full()
          .gap(4)
          .child(
            this.renderInput(this.agentSearch, t).accessibility_label("Search all agent statuses"),
          )
          .when(Boolean(this.agentSearch.value()), (el) =>
            el.child(
              this.renderQuietButton("clear-search", "Clear", t, (_ev, cx) => {
                this.agentSearch.set_value("");
                cx.notify();
              }),
            ),
          ),
      )
      .when(Boolean(this.requestedRoom), (el) =>
        el.child(
          this.choice(t, "clear-room", "Clear room filter", (cx) => {
            this.requestedRoom = "";
            cx.notify();
          }),
        ),
      );
  }

  renderCleanupReview(t) {
    const rows = cleanupReviewRows(this.cleanupReport);
    const close = this.iconButton(
      "cleanup-close",
      "workspace-chrome/x",
      "Close cleanup review",
      t,
      (_e, cx) => {
        this.cleanupOpen = false;
        cx.notify();
      },
    );
    const header = h_flex()
      .w_full()
      .items_center()
      .gap(6)
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(TYPE.body)
          .font_semibold()
          .child("Detached sessions"),
      )
      .child(this.agentLabel("Read-only", t.muted))
      .child(
        this.iconButton(
          "cleanup-refresh",
          "orkest/refresh",
          this.cleanupLoading ? "Reading local sessions…" : "Reload cleanup review",
          t,
          (_e, cx) => cx.spawn((asyncCx) => this.loadCleanupReview(asyncCx)),
          this.cleanupLoading,
        ),
      )
      .child(close);
    const panel = v_flex()
      .w_full()
      .flex_none()
      .gap(4)
      .p(6)
      .rounded(6)
      .bg(t.canvas)
      .border_1()
      .border_color(t.border)
      .child(header);
    if (this.cleanupLoading) {
      return panel.child(
        div().text_size(TYPE.meta).text_color(t.muted).child("Reading local sessions…"),
      );
    }
    if (this.cleanupError) {
      return panel.child(
        h_flex()
          .w_full()
          .items_center()
          .gap(6)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .text_size(TYPE.meta)
              .text_color(t.blocked)
              .child("Couldn’t read local sessions."),
          )
          .child(
            this.renderQuietButton("cleanup-retry", "Retry", t, (_ev, cx) =>
              cx.spawn((asyncCx) => this.loadCleanupReview(asyncCx)),
            ),
          ),
      );
    }
    const issues = this.cleanupReport?.issues || [];
    if (issues.length > 0)
      panel.child(
        div()
          .text_size(TYPE.meta)
          .text_color(t.blocked)
          .child(`Partial scan · ${issues.length} unavailable`),
      );
    if (rows.length === 0) {
      return panel.child(
        div()
          .text_size(TYPE.meta)
          .text_color(t.muted)
          .child(
            issues.length > 0 ? "No detached sessions confirmed" : "No detached local sessions",
          ),
      );
    }
    const visible = this.showAllDetached ? rows : rows.slice(0, 5);
    return panel
      .children(
        visible.map((row) => {
          const meta = [
            row.activityAge
              ? `Activity ${row.activityAge === "now" ? "now" : row.activityAge + " ago"}`
              : "Activity unknown",
            row.treeRssBytes > 0 ? `${formatApproxRss(row.treeRssBytes)} RSS` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          return v_flex()
            .w_full()
            .flex_none()
            .gap(1)
            .tooltip(
              [
                row.socket,
                row.lifetimeAge ? `Lifetime ${row.lifetimeAge}` : "",
                "Approximate process-tree RSS",
              ]
                .filter(Boolean)
                .join(" · "),
            )
            .child(
              div()
                .w_full()
                .truncate()
                .text_size(TYPE.body)
                .font_medium()
                .text_color(t.foreground)
                .child(
                  [
                    row.agents.join(", ") || row.session,
                    row.socket.slice(-6),
                    row.classification === "review_24h" ? "Review" : "",
                  ]
                    .filter(Boolean)
                    .join(" · "),
                ),
            )
            .child(div().w_full().truncate().text_size(TYPE.meta).text_color(t.muted).child(meta));
        }),
      )
      .when(rows.length > visible.length, (el) =>
        el.child(
          this.renderQuietButton(
            "cleanup-all",
            `Show all ${rows.length} sessions`,
            t,
            (_ev, cx) => {
              this.showAllDetached = true;
              cx.notify();
            },
          ),
        ),
      );
  }

  renderInbox(t, inbox) {
    const selected = this.inboxSelection(inbox);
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
          .px(GUTTER)
          .gap(5)
          .child(this.monitorControls(t))
          .when(inbox.sections.length === 0, (el) =>
            el.child(
              div().py(14).text_size(TYPE.body).text_color(t.muted).child("No matching agents"),
            ),
          )
          .children(
            inbox.sections.flatMap((section) => {
              const header = this.sectionToggle(t, section);
              if (!section.open) return [header];
              if (section.id === "rooms")
                return [
                  header,
                  ...section.items.map((room) =>
                    this.choice(
                      t,
                      "room-" + room.id,
                      room.title || room.task || room.id,
                      (cx) => {
                        this.requestedRoom = this.requestedRoom === room.id ? "" : room.id;
                        this.selectAgent(null);
                        cx.notify();
                      },
                      this.requestedRoom === room.id,
                    ),
                  ),
                ];
              return [
                header,
                ...section.items.map((item) =>
                  this.renderInboxItem(t, item, selected?.key === item.key),
                ),
              ];
            }),
          )
          .child(
            this.cleanupOpen
              ? this.renderCleanupReview(t)
              : this.renderQuietButton("cleanup-review", "Review detached sessions", t, (_ev, cx) =>
                  this.toggleCleanupReview(cx),
                ).tooltip("Read-only review of local tmux sessions"),
          ),
      );
  }

  agentLabel(text, color, isTime = false) {
    return div()
      .flex_none()
      .text_size(TYPE.meta)
      .text_color(color)
      .when(!isTime, (el) => el.font_semibold())
      .when(Boolean(text), (el) =>
        el
          .flex()
          .items_center()
          .h(18)
          .px(5)
          .rounded(4)
          .bg(color + (isTime ? "10" : "0a"))
          .border_1()
          .border_color(color + (isTime ? "2b" : "50")),
      )
      .child(text);
  }

  renderMetadata(t, location, model, context, tight) {
    return v_flex()
      .flex_1()
      .min_w(0)
      .gap(2)
      .tooltip(context)
      .text_size(TYPE.meta)
      .text_color(t.muted)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(tight ? 3 : 6)
          .when(location.length > 0, (line) =>
            line.children([
              svg("mods/workspace-chrome/folder.svg").size(13).flex_none(),
              div().min_w(0).truncate().font_medium().child(location.join(" / ")),
            ]),
          )
          .when(Boolean(model), (line) =>
            line.children([
              tight && location.length > 0
                ? div().flex_none().child("·")
                : svg("mods/workspace-chrome/layers.svg").size(13).flex_none(),
              div().min_w(38).truncate().child(model),
            ]),
          ),
      );
  }

  renderInboxItem(t, item, isSelected) {
    const isSnoozed = item.until > Date.now();
    const isEvent = Boolean(item.eventKey);
    const repo = repoBasename(item.cwd);
    let report = item.activity;
    if (item.status === "blocked") {
      let next = "Review session";
      if (item.attention?.startsWith("Permission needed")) next = "Review request";
      if (item.attention?.startsWith("Question")) next = "Reply in session";
      if (item.attention?.startsWith("Sign-in required")) next = "Sign in";
      report = [item.attention || "Reason unavailable", item.terminal && next]
        .filter(Boolean)
        .join(" · ");
    }
    const location = [...new Set([this.allSpaces && item.space, repo].filter(Boolean))];
    const model = item.modelShort || item.model || item.harness;
    const details = isSelected ? agentDetails(item, this.chiefFailed) : [];
    const branch = isSelected && item.branch;
    const context = [...new Set([...location, model, ...details, branch].filter(Boolean))].join(
      " · ",
    );
    const timing = isSnoozed ? null : agentAge(item);
    const age = isSnoozed ? formatResetCountdown(item.until) : timing.statusAge;
    const ageTooltip = isSnoozed ? "Time until restored" : timing.detail || "Status duration";
    const compactAge = isSnoozed ? age : timing.compactIdle || timing.statusAge;
    let footerAge = age;
    if (!isSnoozed) footerAge = timing.statusAge ? `for ${timing.statusAge}` : "";
    const isTight = isEvent && this.deckWidth < 330;
    const isCompact = item.status === "idle" && !isSelected && !item.current;
    const isShowFooter = Boolean(context || (!isCompact && (age || isEvent)));
    const surface = isEvent ? t.surface : t.canvas;
    const isNeedsYou = item.status === "blocked";
    const status = isNeedsYou ? "Needs you" : statusLabel(item.status);
    const edge = item.current ? t.accent : t.muted;
    const row = v_flex()
      .w_full()
      .flex_none()
      .rounded(6)
      .bg(isSelected ? t.selected : surface)
      .when(isNeedsYou || item.current || isSelected, (el) =>
        el.border_l(3).border_color(isNeedsYou ? t.blocked : edge),
      );
    const card = v_flex()
      .w_full()
      .pl(isSelected || isNeedsYou || item.current ? 5 : 8)
      .pr(8)
      .py(isCompact ? 4 : 6)
      .gap(2)
      .rounded(6)
      .id(`inbox-${item.id}`)
      .when(!isSnoozed, (card) =>
        card
          .tooltip(isSelected ? "Hide actions" : "Show actions and details")
          .cursor_pointer()
          .hover((el) => el.bg(t.hover))
          .on_click((_ev, cx) => {
            this.selectAgent(isSelected ? null : item);
            cx.notify();
          }),
      )
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(this.renderHarnessIcon(item.icon, item.iconTint, 16, t.muted))
          .child(
            this.control("session-" + item.id, t)
              .min_w(0)
              .rounded(4)
              .flex()
              .items_center()
              .gap(3)
              .accessibility_label(
                (item.terminal ? "Open session for " : "Details for ") +
                  item.shortName +
                  (item.current ? " · Current" : "") +
                  " · " +
                  status,
              )
              .tooltip(item.fullName + (item.terminal ? " · Open session" : ""))
              .hover((el) => el.bg(t.hover))
              .on_click((_ev, cx) => {
                cx.stop_propagation();
                if (item.terminal) this.focusSession(item.terminal);
                else {
                  this.selectAgent(item);
                  cx.notify();
                }
              })
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(TYPE.title)
                  .font_bold()
                  .text_color(t.foreground)
                  .child(item.shortName),
              )
              .when(Boolean(item.terminal), (el) =>
                el.child(div().text_size(TYPE.body).text_color(t.muted).child("↗")),
              ),
          )
          .child(div().flex_1())
          .when(item.current, (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(TYPE.meta)
                .font_semibold()
                .text_color(t.accent)
                .tooltip("Current session")
                .child(this.deckWidth >= 330 ? "Current" : "◆"),
            ),
          )
          .child(
            isCompact
              ? this.agentLabel(compactAge, t.muted, true).when(Boolean(compactAge), (el) =>
                  el.tooltip(ageTooltip),
                )
              : div()
                  .flex_none()
                  .text_size(TYPE.meta)
                  .text_color(isNeedsYou ? t.blocked : t.muted)
                  .when(isNeedsYou, (el) => el.font_semibold())
                  .child(status),
          )
          .when(!isSnoozed, (el) =>
            el.child(
              this.control(`details-${item.id}`, t)
                .size(CONTROL_HEIGHT)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(6)
                .accessibility_label(
                  `${isSelected ? "Hide" : "Show"} details for ${item.shortName}`,
                )
                .tooltip(isSelected ? "Hide actions" : "Show actions and details")
                .bg(isSelected ? t.chrome : surface)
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
      .when(Boolean(report), (el) =>
        el.child(
          div()
            .w_full()
            .whitespace_normal()
            .line_height("18px")
            .text_size(TYPE.body)
            .font_medium()
            .text_color(t.foreground)
            .child(report),
        ),
      )
      .when(Boolean(item.task && item.task !== report && item.task !== context), (el) =>
        el.child(
          div()
            .w_full()
            .text_size(TYPE.body)
            .line_height("18px")
            .text_color(report ? t.muted : t.foreground)
            .tooltip(item.task)
            .when(isCompact, (text) => text.truncate())
            .when(!isCompact, (text) => text.whitespace_normal())
            .child(item.task),
        ),
      )
      .when(isShowFooter, (el) =>
        el.child(
          h_flex()
            .w_full()
            .items_center()
            .gap(isTight ? 3 : 5)
            .mt(2)
            .child(this.renderMetadata(t, location, model, context, isTight))
            .when(!isCompact && Boolean(footerAge), (line) =>
              line.child(this.agentLabel(footerAge, t.muted, true).tooltip(ageTooltip)),
            )
            .when(!isCompact && isEvent, (line) =>
              line.child(this.snoozeButton(item, isSnoozed, t)),
            ),
        ),
      )
      .when(details.length > 0, (el) =>
        el.child(
          div()
            .w_full()
            .text_size(TYPE.meta)
            .text_color(t.muted)
            .whitespace_normal()
            .line_height("16px")
            .child(details.join(" · ")),
        ),
      )
      .when(isSelected && !isSnoozed && Boolean(timing.lifetimeDetail), (el) =>
        el.child(
          div()
            .w_full()
            .text_size(TYPE.meta)
            .text_color(t.muted)
            .whitespace_normal()
            .line_height("16px")
            .child(timing.lifetimeDetail),
        ),
      )
      .when(Boolean(branch), (el) =>
        el.child(
          h_flex()
            .w_full()
            .items_center()
            .gap(6)
            .text_color(t.muted)
            .tooltip(branch)
            .child(svg("mods/workspace-chrome/git-branch.svg").size(13).flex_none())
            .child(div().flex_1().min_w(0).truncate().text_size(TYPE.meta).child(branch)),
        ),
      );
    // Measure the natural height inside the clip so wrapped hints, More and
    // inline screen output can resize without hard-coding their line count.
    return row.child(card).child(
      this.drawer("actions-" + item.key, isSelected ? this.inspectorHeight || 84 : 0).when(
        isSelected,
        (el) =>
          el.child(
            this.renderAgentInspector(t, item)
              .flex_none()
              .on_size_change(({ height }, cx) => {
                const next = Math.ceil(height / (Number(settings().zoom) || 1));
                if (!(next > 0) || next === this.inspectorHeight) {
                  return;
                }

                this.inspectorHeight = next;
                cx.notify();
              }),
          ),
      ),
    );
  }

  snoozeButton(item, restore, t) {
    const act = (_event, cx) => {
      const snoozes = parseJsonSafe(localStorage.getItem("inbox.snoozes")) || {};
      const now = Date.now();
      for (const key of Object.keys(snoozes)) if (snoozes[key] <= now) delete snoozes[key];
      if (restore) delete snoozes[item.eventKey];
      else snoozes[item.eventKey] = now + 15 * 60_000;
      localStorage.setItem("inbox.snoozes", JSON.stringify(snoozes));
      if (item.key === this.inboxKey) this.selectAgent(null);
      cx.notify();
    };
    return restore
      ? this.renderQuietButton("restore-" + item.id, "Restore", t, act).tooltip(
          "Show this event again",
        )
      : this.iconButton(
          "snooze-" + item.id,
          "workspace-chrome/clock",
          "Snooze for 15 minutes · hides this event only",
          t,
          act,
        );
  }

  renderScreenChildren(t) {
    if (this.screenError)
      return [
        div().text_size(TYPE.meta).text_color(t.blocked).child("Couldn’t read terminal output."),
      ];
    if (this.screenLoading && this.screenLines.length === 0) {
      return [div().text_size(TYPE.meta).text_color(t.muted).child("Reading terminal…")];
    }
    if (this.screenLines.length === 0) {
      return [div().text_size(TYPE.meta).text_color(t.muted).child("No screen output yet")];
    }
    return this.screenLines.map((line) =>
      div()
        .text_size(TYPE.body)
        .text_color(t.foreground)
        .child(line || " "),
    );
  }

  actionButton(...args) {
    return this.renderQuietButton(...args).w(82);
  }

  renderAgentInspector(t, row) {
    const isPending = this.peekTerminal === row.terminal && Boolean(row.terminal);
    const mailbox = this.mailOnly || !row.terminal;
    const sendLabel = mailbox ? "Mail" : "Send";
    const delivery = row.session
      ? "Submits to an idle terminal. Otherwise uses mail, which can wake the agent."
      : "Only sends when the terminal is idle.";
    return v_flex()
      .w_full()
      .p(8)
      .pl(5)
      .gap(6)
      .border_t_1()
      .border_color(t.border)
      .when(!this.composing, (container) =>
        container.child(
          h_flex()
            .w_full()
            .items_center()
            .gap(5)
            .when(Boolean(row.session || row.terminal), (el) =>
              el.child(
                this.renderQuietButton("compose", "Message", t, (_ev, cx) => {
                  this.composing = true;
                  this.moreActions = false;
                  cx.notify();
                  this.inboxInput.focus();
                }).accessibility_label("Message " + row.shortName),
              ),
            )
            .when(Boolean(row.terminal), (el) =>
              el.child(
                this.choice(t, "act-peek", isPending ? "Opening…" : "Preview", (cx) =>
                  this.openPeek(row, cx),
                )
                  .flex_1()
                  .min_w(0)
                  .disabled(Boolean(this.peekTerminal))
                  .tooltip("Preview live terminal (P)"),
              ),
            )
            .child(
              this.iconButton(
                "more-actions",
                "orkest/more",
                this.moreActions ? "Close more actions" : "More actions",
                t,
                (_ev, cx) => {
                  this.moreActions = !this.moreActions;
                  cx.notify();
                },
              ),
            ),
        ),
      )
      .when(this.moreActions, (el) =>
        el.child(
          this.choice(t, "copy-name", "Copy agent name", (cx) => {
            cx.write_to_clipboard(row.fullName);
            this.setBanner("Name copied", "done");
            this.moreActions = false;
            cx.notify();
          }),
        ),
      )
      .when(this.moreActions && Boolean(row.terminal), (el) =>
        el
          .child(
            h_flex()
              .items_center()
              .gap(7)
              .child(
                this.actionButton(
                  "act-screen",
                  this.showScreen ? "Hide screen" : "Screen",
                  t,
                  (_e, cx) => this.toggleScreen(cx),
                ),
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .whitespace_normal()
                  .text_size(TYPE.meta)
                  .text_color(t.muted)
                  .child("Recent output here (S)"),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap(7)
              .child(
                this.actionButton("act-keep-park", row.hasPane ? "Park" : "Keep", t, () =>
                  run(row.hasPane ? "terminal.park" : "terminal.keep", { terminal: row.terminal }),
                ),
              )
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .whitespace_normal()
                  .text_size(TYPE.meta)
                  .text_color(t.muted)
                  .child(
                    row.hasPane ? "Hide the pane and keep it running" : "Give this terminal a pane",
                  ),
              ),
          ),
      )
      .when(
        this.showScreen && this.screenTerminal === row.terminal && Boolean(row.terminal),
        (el) =>
          el.child(
            v_flex()
              .w_full()
              .max_h(150)
              .p(7)
              .rounded(5)
              .bg(t.background)
              .overflow_y_scrollbar()
              .children(this.renderScreenChildren(t)),
          ),
      )
      .when(this.composing, (el) =>
        el
          .child(
            h_flex()
              .w_full()
              .items_center()
              .gap(5)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(TYPE.body)
                  .font_semibold()
                  .child("To " + row.shortName)
                  .tooltip(row.fullName),
              )
              .child(
                this.renderQuietButton("cancel-message", "Cancel", t, (_ev, cx) => {
                  this.composing = false;
                  this.focusHandle.focus();
                  cx.notify();
                }),
              ),
          )
          .child(
            h_flex()
              .w_full()
              .gap(5)
              .child(
                this.renderInput(this.inboxInput, t).accessibility_label(
                  "Message to " + row.shortName,
                ),
              )
              .child(
                this.renderQuietButton(
                  "act-send",
                  this.isSending ? "Sending…" : sendLabel,
                  t,
                  (_ev, cx) => this.sendAgentMessage(cx),
                  { primary: true, disabled: this.isSending || !this.inboxInput.value().trim() },
                ),
              ),
          )
          .when(Boolean(row.terminal && row.session), (line) =>
            line.child(
              Toggle.new("mail-only")
                .pressed(this.mailOnly)
                .tab_stop(true)
                .cursor_pointer()
                .flex()
                .items_center()
                .gap(6)
                .h(26)
                .px(3)
                .rounded(4)
                .text_color(this.mailOnly ? t.accent : t.muted)
                .text_size(TYPE.body)
                .focus((style) => style.border_2().border_color(t.accent))
                .hover((style) => style.bg(t.hover))
                .on_change((next, cx) => {
                  this.mailOnly = next;
                  cx.notify();
                })
                .accessibility_label("Mailbox only")
                .child(
                  div()
                    .size(15)
                    .rounded(3)
                    .border_1()
                    .border_color(t.muted)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(this.mailOnly ? "✓" : ""),
                )
                .child("Mailbox only"),
            ),
          )
          .child(
            div()
              .whitespace_normal()
              .text_size(TYPE.meta)
              .text_color(t.muted)
              .child(mailbox ? "Sends via mailbox only. May wake the agent." : delivery),
          ),
      );
  }

  renderInput(input, t) {
    return Input.new(input)
      .flex_1()
      .min_w(0)
      .h(CONTROL_HEIGHT)
      .px(7)
      .py(4)
      .rounded(6)
      .bg(t.input)
      .border_1()
      .border_color(this.focusedInput === input ? t.accent : t.border)
      .text_color(t.foreground)
      .text_size(TYPE.body);
  }

  renderMission(t) {
    const list = spaces().filter((space) => space.machine == null && space.folder);
    const target = list.find((space) => space.id === this.launchId);
    const isPicking = !target || this.menu === "destination";
    return v_flex()
      .w_full()
      .flex_none()
      .gap(5)
      .child(div().text_size(TYPE.title).font_semibold().child("New agent"))
      .child(
        div()
          .text_size(TYPE.meta)
          .text_color(t.muted)
          .child("Chief starts a room coordinator in a new tab.")
          .whitespace_normal(),
      )
      .when(!target, (el) =>
        el.child(div().text_size(TYPE.body).font_semibold().child("Choose a local space")),
      )
      .when(Boolean(target), (el) =>
        el.child(
          this.choice(t, "destination", "Space · " + target.name + " ▾", (cx) => {
            this.menu = isPicking ? "" : "destination";
            cx.notify();
          }),
        ),
      )
      .when(isPicking, (el) =>
        el.children(
          list.map((space) =>
            this.choice(
              t,
              "target-" + space.id,
              space.name + " · " + space.folder,
              (cx) => {
                this.launchId = space.id;
                this.menu = "";
                cx.notify();
                this.missionInput.focus();
              },
              space.id === target?.id,
            ).tooltip(space.folder),
          ),
        ),
      )
      .when(list.length === 0, (el) =>
        el.child(div().text_color(t.muted).child("No local spaces with a folder")),
      )
      .when(Boolean(target) && !isPicking, (el) =>
        el.child(
          div().text_size(TYPE.meta).text_color(t.muted).whitespace_normal().child(target.folder),
        ),
      )
      .child(div().text_size(TYPE.body).font_semibold().child("Task"))
      .child(
        h_flex()
          .w_full()
          .child(
            this.renderInput(this.missionInput, t).accessibility_label("Task for the new agent"),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(6)
          .child(
            this.renderQuietButton(
              "cancel-start",
              "Cancel",
              t,
              (_ev, cx) => {
                this.showMission = false;
                this.menu = "";
                this.focusHandle.focus();
                cx.notify();
              },
              { disabled: this.isSending },
            ),
          )
          .child(
            this.renderQuietButton(
              "chief-spawn",
              this.isSending ? "Starting…" : "Start agent",
              t,
              (_ev, cx) => this.spawnMission(cx),
              {
                primary: true,
                disabled:
                  !target || isPicking || this.isSending || !this.missionInput.value().trim(),
              },
            ),
          ),
      );
  }

  renderQuotaCell(label, percent, reset, resetAt, acc, t) {
    const cell = quotaWindow(percent, acc.isRemaining, reset, resetAt);
    const value = cell.value;
    const isWarning = value != null && value <= 15;
    const tone = isWarning ? t.blocked : t.working;
    const missing = cell.status === "No data" ? "No data" : "Pending";
    const text = value == null ? missing : value + "%";
    const detail = [label, text, cell.status !== text && cell.status, cell.reset]
      .filter(Boolean)
      .join(" · ");
    const valueColor = isWarning ? t.blocked : t.foreground;
    const isStandard = label === "5h" || label === "7d";
    const caption =
      cell.countdown && isStandard
        ? cell.countdown
        : [label, cell.countdown].filter(Boolean).join(" · ");
    return h_flex()
      .flex_1()
      .min_w(0)
      .h(24)
      .px(5)
      .gap(4)
      .items_center()
      .rounded(6)
      .bg(t.canvas)
      .tooltip(detail)
      .accessibility_label(detail)
      .child(
        div().flex_none().text_size(TYPE.meta).font_medium().text_color(t.muted).child(caption),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .h(9)
          .rounded(4)
          .bg(t.border)
          .when(value > 0, (el) =>
            el.child(
              div()
                .w(value + "%")
                .h_full()
                .rounded(4)
                .bg(tone),
            ),
          ),
      )
      .child(
        div()
          .text_size(TYPE.meta)
          .flex_none()
          .font_semibold()
          .text_color(value == null ? t.muted : valueColor)
          .child(text),
      );
  }

  renderQuotaPool(acc, t) {
    const age = formatRelativeAge(acc.fetchedAt) || "Age unknown";
    const status = acc.stale?.split(" · ", 1)[0] || (acc.unavailable ? "Unavailable" : "");
    const other = acc.otherWindows || [];
    const hasFive = acc.fiveHour != null || acc.fiveResetAt != null || Boolean(acc.fiveReset);
    const hasWeek = acc.weekly != null || acc.weekResetAt != null || Boolean(acc.weekReset);
    const isStandard = hasFive || hasWeek;
    return v_flex()
      .w_full()
      .flex_none()
      .px(GUTTER)
      .py(6)
      .gap(4)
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
              .text_size(TYPE.meta)
              .text_color(status === "Stale" ? t.accent : t.muted)
              .tooltip("Monitor · " + age)
              .child(status === "Stale" ? "Stale · " + age : age),
          ),
      )
      .when(Boolean(status && status !== "Stale"), (el) =>
        el.child(div().text_size(TYPE.meta).font_semibold().text_color(t.accent).child(status)),
      )
      .when(!isStandard && other.length === 0 && !acc.unavailable, (el) =>
        el.child(div().text_size(TYPE.meta).text_color(t.muted).child("No data")),
      )
      .when(isStandard && !acc.unavailable, (el) =>
        el.child(
          h_flex()
            .w_full()
            .items_start()
            .gap(8)
            .when(hasFive, (line) =>
              line.child(
                this.renderQuotaCell("5h", acc.fiveHour, acc.fiveReset, acc.fiveResetAt, acc, t),
              ),
            )
            .when(hasWeek, (line) =>
              line.child(
                this.renderQuotaCell("7d", acc.weekly, acc.weekReset, acc.weekResetAt, acc, t),
              ),
            ),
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
      if (previous?.at === current?.at && previous?.amount === current?.amount) {
        continue;
      }

      this.quotaFetchedAtMs = 0;
      this.spendingFetchedAtMs = 0;
      this.spendingRetryAt = 0;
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
    this.spendingFetchedAtMs = 0;
    this.spendingRetryAt = 0;
    this.bannerText = "";
    cx.notify();
  }

  walletSpendingSource(label) {
    const source = (this.apiSpending || []).find((item) => item.label === label);
    return source && this.spendingFailed ? { ...source, stale: true } : source;
  }

  renderApiWallet(wallet, t) {
    const key = `orkest.balance.${wallet.id}`;
    const reading = this.walletReading(wallet.id);
    const balance = walletBalance(reading, this.walletSpendingSource(wallet.label));
    const isEditing = this.editingWallet === key;
    const action = balance ? "Edit" : "Set balance";
    return v_flex()
      .w_full()
      .flex_none()
      .px(GUTTER)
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
              .h(CONTROL_HEIGHT)
              .accessibility_label("Open " + wallet.label + " billing dashboard")
              .text_size(TYPE.meta)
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
                    .text_size(TYPE.meta)
                    .text_color(t.muted)
                    .tooltip("API keys cannot read your balance. Open billing to check it.")
                    .child("Not set"),
                ),
              )
              .when(!isEditing && Boolean(balance), (el) =>
                el.child(div().text_size(TYPE.body).font_semibold().child(balance.amount)),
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
        row.child(
          div().text_size(TYPE.meta).text_color(t.muted).child("Prepaid + eligible credits"),
        ),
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
            div()
              .text_size(TYPE.meta)
              .text_color(t.muted)
              .child(`${balance.status} · ${balance.detail}`),
          )
          .when(Boolean(balance.latest), (el) =>
            el.child(
              div()
                .text_size(TYPE.meta)
                .text_color(t.dim)
                .child(`Latest usage · ${balance.latest}`),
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
    const cacheLabel = this.showingCache ? "Cached quotas" : "No successful refresh yet";
    const windows = this.quotaAccounts.filter((acc) => !acc.isCredits);
    const heading = (title) =>
      h_flex()
        .w_full()
        .flex_none()
        .px(GUTTER)
        .py(6)
        .bg(t.canvas)
        .items_center()
        .justify_between()
        .child(div().text_size(TYPE.body).font_semibold().text_color(t.foreground).child(title));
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
      .when(Boolean(this.spendingFailed), (el) =>
        el.child(
          div()
            .px(GUTTER)
            .pb(6)
            .text_size(TYPE.meta)
            .text_color(t.blocked)
            .child(
              this.spendingUpdatedAt || (this.apiSpending || []).length > 0
                ? "Spending refresh failed · showing stale data"
                : "Spending refresh failed · try again",
            ),
        ),
      )
      .when(usage.length === 0, (el) =>
        el.child(div().p(12).text_size(TYPE.body).text_color(t.muted).child("No spending reports")),
      )
      .children(
        usage.map((acc) =>
          this.renderAmount(acc, acc.amount, t.working, t, mono, [
            [
              acc.source,
              formatRelativeAge(acc.fetchedAt),
              acc.period,
              acc.stale || (this.spendingFailed ? "Stale" : ""),
            ]
              .filter(Boolean)
              .join(" · "),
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
          .px(GUTTER)
          .py(7)
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(TYPE.meta)
              .text_color(t.muted)
              .child(
                this.quotaUpdatedAt
                  ? "Last successful refresh · " + this.quotaUpdatedAt
                  : cacheLabel,
              ),
          )
          .when(this.isFetchingQuota || this.isFetchingSpending, (el) =>
            el.child(div().text_size(TYPE.meta).text_color(t.working).child("Updating…")),
          ),
      )
      .when(this.quotaFailed, (el) =>
        el.child(
          div()
            .px(GUTTER)
            .pb(8)
            .text_size(TYPE.body)
            .font_semibold()
            .text_color(t.blocked)
            .child(
              this.quotaUpdatedAt || this.showingCache
                ? "Quota refresh failed · showing stale data"
                : "Quota refresh failed · try again",
            ),
        ),
      )
      .child(heading("Quota remaining"))
      .when(windows.length === 0, (el) =>
        el.child(
          div()
            .p(12)
            .text_size(TYPE.body)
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
          .text_size(TYPE.body)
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
          .on_click((_event, cx) => {
            this.expandedCredit = isExpanded ? null : acc.id;
            cx.notify();
          })
      : v_flex();
    return row
      .w_full()
      .flex_none()
      .px(GUTTER)
      .pt(canExpand ? 2 : 7)
      .pb(7)
      .gap(4)
      .border_b_1()
      .border_color(t.border)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .when(canExpand, (line) =>
            line
              .id("credit-hover-" + acc.id)
              .h(CONTROL_HEIGHT)
              .rounded(6)
              .hover((style) => style.bg(t.hover)),
          )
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
                    .text_size(TYPE.meta)
                    .child(isExpanded ? "Hide ▴" : "Details ▾"),
                ),
              ),
          )
          .child(
            div()
              .flex_none()
              .text_size(TYPE.body)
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
            .text_size(TYPE.meta)
            .text_color(t.dim)
            .child("Provider · " + (formatRelativeAge(acc.fetchedAt) || "age unknown")),
        ),
      )
      .when(Boolean(acc.stale), (row) =>
        row.child(div().text_size(TYPE.meta).text_color(t.accent).child(acc.stale)),
      )
      .when(!canExpand || isExpanded, (el) =>
        el.children(
          details.map((line) => div().pl(21).text_size(TYPE.meta).text_color(t.muted).child(line)),
        ),
      );
  }

  render(cx) {
    const isWindowVisible = herdrWindow()?.visible !== false;
    if (!checking() && isWindowVisible && !this.wasWindowVisible) {
      this.refreshSoon(cx);
    }
    this.wasWindowVisible = isWindowVisible;

    if (this.peekTerminal && focused()?.terminal === this.peekTerminal && !focused()?.pane) {
      this.peekTimer?.cancel?.();
      this.peekTerminal = "";
    }
    const t = theme();
    const inbox = this.inbox();
    this.followFocus(inbox);
    const counts = summarizeCounts(inbox.rows);
    const selected = this.inboxSelection(inbox);
    const drawerHeight = Math.round(this.deckHeight * (selected ? 0.5 : 0.6));
    return (
      v_flex()
        .id("orkest")
        .size_full()
        .min_h(0)
        .overflow_hidden()
        .bg(this.isBare ? t.chrome : t.surface)
        .text_color(t.foreground)
        .text_size(TYPE.body)
        .track_focus(this.focusHandle)
        .tab_stop(true)
        .focus((style) => style.border_1().border_color(t.accent))
        .on_key_down((ev, keyCx) => this.handleKeyDown(ev, keyCx))
        .child(this.renderHeader(t, counts))
        .when(this.chiefFailed, (el) =>
          el.child(
            div()
              .px(GUTTER)
              .pb(4)
              .text_size(TYPE.meta)
              .text_color(t.blocked)
              .child("Couldn’t refresh Orkest · room data may be stale"),
          ),
        )
        .when(Boolean(this.peekTerminal && selected?.terminal !== this.peekTerminal), (el) =>
          el.child(
            div()
              .px(GUTTER)
              .pb(4)
              .text_size(TYPE.meta)
              .text_color(t.muted)
              .child("Opening live preview…"),
          ),
        )
        .child(
          this.bannerText
            ? h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .px(GUTTER)
                .py("5px")
                .bg(t.raised)
                .border_b_1()
                .border_color(t.border)
                .child(
                  div()
                    .text_size(TYPE.meta)
                    .text_color(this.bannerLevel === "blocked" ? t.blocked : t.muted)
                    .truncate()
                    .child(this.bannerText),
                )
                .child(
                  this.iconButton(
                    "banner-dismiss",
                    "workspace-chrome/x",
                    "Dismiss",
                    t,
                    (_e, dismissCx) => {
                      this.bannerText = "";
                      dismissCx.notify();
                    },
                  ),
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
            .child(v_flex().flex_1().min_h(0).overflow_hidden().child(this.renderInbox(t, inbox)))
            .child(
              this.drawer("usage-drawer", this.mode === "usage" ? drawerHeight : 0)
                .bg(t.surface)
                .when(this.mode === "usage" || Boolean(this.drawerExit), (el) =>
                  el.child(
                    v_flex()
                      .w_full()
                      .flex_none()
                      .h(drawerHeight)
                      .border_t(2)
                      .border_color(t.border)
                      .child(this.renderQuota(t)),
                  ),
                ),
            ),
        )
        // Keep the hit target outside the animated area so repeated clicks land in place.
        .child(this.renderUsageToggle(t))
    );
  }
}

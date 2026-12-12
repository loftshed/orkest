#!/usr/bin/env node
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { expandHome } from "../lib/monitor/exec.mjs";
import { detectConfig } from "../lib/monitor/init.mjs";
import { serveMcp, summarizeLanes } from "../lib/monitor/mcp.mjs";
import { registerMcp } from "../lib/monitor/register.mjs";
import {
  jsonView,
  renderCompactReport,
  renderLine,
  renderReport,
  shouldUseColor,
} from "../lib/monitor/render.mjs";
import {
  CACHE_DIR,
  CONFIG_PATH,
  getAccounts,
  loadConfig,
  writeConfig,
} from "../lib/monitor/store.mjs";
import { VERSION } from "../lib/monitor/version.mjs";

const HELP = `monitor: remaining quota and balances across your AI accounts

Usage:
  monitor [show]             compact quota and balance overview
  monitor watch              live view (d = details, r = refresh, q = quit)
  monitor json               machine-readable snapshot (used by the menu bar app)
  monitor line               one-line summary for tmux or a status line: each window named,
                             its reset time and the data age [--width N]
  monitor recommend          ranked pools to use next  [--family claude|gpt|gemini]
  monitor mcp                run as an MCP server on stdio
  monitor init               detect this machine's accounts and write the config [--force] [--dry-run]
  monitor config             show config and cache locations
  monitor mcp-install        register the MCP server in Claude Code profiles, Codex, agy,
                             Gemini CLI and OpenCode
                             [--dry-run] [--command <launcher path>]
  monitor mcp-uninstall      remove those registrations
  monitor --version

Options:
  -r, --refresh              ignore the cache and query every provider now
  --max-age <seconds>        reuse cached data younger than this (default from config, 180)
  --interval <seconds>       watch: how often to re-query providers (default 120)
  --family <name>            recommend: claude, gpt or gemini
  --width <columns>          line: use the terse form when the labeled one is wider
  --details                  show and watch: include reset history and routing recommendations
  --no-color                 plain output
`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      refresh: { type: "boolean", short: "r" },
      "max-age": { type: "string" },
      interval: { type: "string" },
      width: { type: "string" },
      family: { type: "string" },
      json: { type: "boolean" },
      command: { type: "string" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
      version: { type: "boolean", short: "v" },
      "no-color": { type: "boolean" },
      details: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
} catch (error) {
  console.error(`monitor: ${error.message}\n\n${HELP}`);
  process.exit(2);
}
const { values, positionals } = parsed;

// Reject non-numeric durations: NaN would make every cache entry look fresh forever.
function seconds(name) {
  if (values[name] === undefined) return;
  const value = Number(values[name]);
  if (!Number.isFinite(value) || value < 0) {
    console.error(`monitor: --${name} must be a number of seconds, got "${values[name]}"`);
    process.exit(2);
  }
  return value;
}

const command = positionals[0] ?? "show";
const maxAgeSeconds = seconds("max-age");
const color = !values["no-color"] && shouldUseColor();

async function show() {
  const accounts = await getAccounts({ force: values.refresh, maxAgeSeconds });
  const render = values.details ? renderReport : renderCompactReport;
  console.log(render(accounts, { color, width: process.stdout.columns }));
}

async function recommend() {
  const view = jsonView(await getAccounts({ force: values.refresh, maxAgeSeconds }));
  const lanes = values.family
    ? view.lanes.filter((l) => l.families.includes(values.family))
    : view.lanes;
  if (values.json) return console.log(JSON.stringify(lanes, null, 2));
  if (lanes.length === 0)
    return console.log(
      `No configured account serves the "${values.family}" family (try claude, gpt or gemini).`,
    );
  console.log(summarizeLanes(lanes));
}

async function watch() {
  const interval = Math.max(30, seconds("interval") ?? 120);
  const out = process.stdout;
  let accounts = null;
  let isRefreshing = false;
  let details = values.details;
  let timer;
  const draw = () => {
    if (!accounts) return;
    const footer = `d ${details ? "compact" : "details"} · r refresh · q quit`;
    const render = details ? renderReport : renderCompactReport;
    out.write(
      `\u{1B}[H\u{1B}[2J${render(accounts, { color, refreshing: isRefreshing, footer, width: out.columns })}\n`,
    );
  };
  const refresh = async (isForced = false) => {
    if (isRefreshing) return;
    isRefreshing = true;
    draw();
    try {
      accounts = await getAccounts({ force: isForced, maxAgeSeconds: interval });
    } finally {
      isRefreshing = false;
    }
    draw();
  };
  const quit = (reason) => {
    clearInterval(timer);
    out.write("\u{1B}[?25h\u{1B}[?1049l");
    if (process.env.MONITOR_DEBUG) console.error(`monitor watch: quit (${reason})`);
    process.exit(0);
  };
  out.write("\u{1B}[?1049h\u{1B}[?25l");
  process.on("SIGINT", () => quit("SIGINT"));
  process.on("SIGTERM", () => quit("SIGTERM"));
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    // Keys can arrive batched in one chunk (pasted, or piped through a pty), so look at each one.
    process.stdin.on("data", (chunk) => {
      for (const k of chunk.toString()) {
        if (k === "q" || k === "\u{3}") return quit(`key ${JSON.stringify(k)}`);
        if (k === "r") {
          refresh(true);
          continue;
        }
        if (k !== "d") continue;
        details = !details;
        draw();
      }
    });
  }
  out.on("resize", draw);
  accounts = await getAccounts({ maxAgeSeconds: interval });
  draw();
  // Redraw every 30s so countdowns stay current; re-query only once data is older than the interval.
  timer = setInterval(() => refresh(false), 30_000);
}

function config() {
  console.log(`config: ${CONFIG_PATH}\ncache:  ${CACHE_DIR}\n`);
  console.log(JSON.stringify(loadConfig(), null, 2));
}

function init() {
  const detected = detectConfig();
  if (values["dry-run"] || (existsSync(CONFIG_PATH) && !values.force)) {
    if (!values["dry-run"])
      console.error(
        `${CONFIG_PATH} already exists; pass --force to replace it. Detected on this machine:\n`,
      );
    return console.log(JSON.stringify(detected, null, 2));
  }
  writeConfig(detected);
  console.log(
    `wrote ${CONFIG_PATH} with ${detected.accounts.length} account(s): ${detected.accounts.map((a) => a.id).join(", ")}`,
  );
  console.log(
    "Edit labels, short names and routes there; see config.example.json for a two-Claude-profile setup.",
  );
}

try {
  if (values.version) console.log(VERSION);
  else if (values.help || command === "help") console.log(HELP);
  else
    switch (command) {
      case "show": {
        await show();
        break;
      }
      case "watch": {
        await watch();
        break;
      }
      case "json": {
        const snapshot = await getAccounts({ force: values.refresh, maxAgeSeconds });
        console.log(JSON.stringify(jsonView(snapshot), null, 2));
        break;
      }
      case "line": {
        const width = values.width === undefined ? undefined : Number(values.width);
        if (width !== undefined && (!Number.isSafeInteger(width) || width < 20)) {
          console.error(`monitor: --width must be a whole number of columns, at least 20`);
          process.exit(2);
        }
        console.log(
          renderLine(await getAccounts({ force: values.refresh, maxAgeSeconds }), Date.now(), {
            width,
          }),
        );
        break;
      }
      case "recommend": {
        await recommend();
        break;
      }
      case "mcp": {
        serveMcp();
        break;
      }
      case "config": {
        config();
        break;
      }
      case "mcp-install":
      case "mcp-uninstall": {
        const launcher = expandHome(values.command ?? "~/.local/bin/monitor");
        await registerMcp(loadConfig(), {
          launcher,
          dryRun: values["dry-run"],
          remove: command === "mcp-uninstall",
        });

        break;
      }
      case "init": {
        init();
        break;
      }
      default: {
        console.error(`Unknown command "${command}"\n\n${HELP}`);
        process.exitCode = 2;
      }
    }
} catch (error) {
  console.error(`monitor: ${error.message}`);
  process.exitCode = 1;
}

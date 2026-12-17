#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  exportWorkStore,
  migrateWorkStore,
  rollbackWorkStore,
  workStoreBridge,
  workStoreStatus,
} from "../lib/work-store.mjs";

const PUBLIC = new Set(["migrate", "status", "export", "rollback", "help"]);
const INTERNAL = new Set(["apply", "get", "list", "snapshot_item", "states"]);
const HELP =
  "Usage: work-store.mjs status --base ROOT | export --base ROOT --output NEW_FILE | migrate --base ROOT --quiesced | rollback --base ROOT --quiesced | help\n";

function parseInput(input) {
  const raw = input ?? readFileSync(0, "utf8");
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("request must be a JSON object");
    return value;
  } catch (error) {
    throw new Error(`invalid work-store request: ${error.message}`, { cause: error });
  }
}

function parsePublic(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      base: { type: "string" },
      output: { type: "string" },
      quiesced: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (positionals.length > 0 && !PUBLIC.has(positionals[0]))
    throw new Error(`Unknown work-store command: ${positionals[0]}`);
  if (values.help || positionals[0] === "help") return { help: true };
  if (positionals.length !== 1) throw new Error(HELP.trim());
  if (!values.base) throw new Error("--base is required");
  const command = positionals[0];
  if (command === "export" && !values.output) throw new Error("export requires --output NEW_FILE");
  if (command !== "export" && values.output !== undefined)
    throw new Error("--output requires export");
  return { command, output: values.output, base: values.base, quiesced: values.quiesced === true };
}

function parseBridge(argv) {
  if (argv.length === 0 || argv[0].startsWith("-"))
    throw new Error("work-store bridge operation is required");
  if (!INTERNAL.has(argv[0])) throw new Error(`Unknown work-store bridge operation: ${argv[0]}`);
  const operation = argv[0];
  const rest = argv.slice(1);
  let base;
  if (rest.length > 0 && !rest[0].startsWith("-")) base = rest.shift();
  else {
    const { values } = parseArgs({
      args: rest,
      options: { base: { type: "string" } },
    });
    base = values.base;
  }
  if (!base) throw new Error("--base is required");
  if (rest.length > 0) throw new Error("unexpected bridge arguments");
  return { operation, base };
}

export async function workStoreCommand(
  argv = process.argv.slice(2),
  { stdout = process.stdout } = {},
) {
  const parsed = parsePublic([...argv]);
  if (parsed.help) {
    stdout.write(HELP);
    return { help: true };
  }
  let result;
  if (parsed.command === "status") {
    result = workStoreStatus(parsed.base);
  } else if (parsed.command === "export") {
    result = exportWorkStore(parsed.base, parsed.output);
  } else {
    if (!parsed.quiesced)
      throw new Error(
        `quiescence_confirmation_required: stop every workboard reader and writer, then pass --quiesced`,
      );
    result =
      parsed.command === "migrate"
        ? migrateWorkStore(parsed.base, { quiesced: true })
        : rollbackWorkStore(parsed.base, { quiesced: true });
  }
  stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

function runBridge(argv) {
  const parsed = parseBridge(argv);
  const request = parseInput();
  const payload = { ...request };
  delete payload.operation;
  delete payload.op;
  const result = workStoreBridge(parsed.base, parsed.operation, payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result;
}

async function runEntry(argv) {
  if (INTERNAL.has(argv[0])) return runBridge(argv);
  return workStoreCommand(argv);
}

function isEntry() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    await runEntry(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

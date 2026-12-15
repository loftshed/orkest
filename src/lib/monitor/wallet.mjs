import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { herdrAppHome } from "../herdr-core-context.mjs";

export const BALANCE_USAGE = "ork balance set <openai|gemini> <currency> <amount>";

// HERDR owns localStorage. Publish a separate atomic reading per wallet so
// neither a running mod nor a second provider can be overwritten by a stale copy.
export async function setWalletBalance(args, { env = process.env, now = new Date() } = {}) {
  const [action, wallet, currency, amount] = args;
  if (
    args.length !== 4 ||
    action !== "set" ||
    !["openai", "gemini"].includes(wallet) ||
    !/^[a-z]{3}$/iu.test(currency) ||
    !/^-?\d{1,12}(?:\.\d{1,4})?$/u.test(amount)
  ) {
    throw new Error(`Usage: ${BALANCE_USAGE} (example: ork balance set gemini CAD 12.50)`);
  }
  const at = now.toISOString();
  const reading = { amount: `${currency.toUpperCase()} ${amount}`, at, date: at.slice(0, 10) };
  const dir = path.join(herdrAppHome(env), "data", "orkest");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `balance-${wallet}.json`);
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(reading)}\n`, { flag: "wx", mode: 0o600 });
  try {
    await rename(temp, target);
  } catch (error) {
    await unlink(temp);
    throw error;
  }
  return { wallet, ...reading };
}

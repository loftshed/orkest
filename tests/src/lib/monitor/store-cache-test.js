import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test, vi } from "vitest";

// publishQuota() opens SQLite in a synchronous FULL write. Cache-hit reads must not reach it.
const publishCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../../src/lib/monitor/publish-quota.mjs", () => ({
  publishQuota: () => {
    publishCalls.count += 1;
  },
}));

const dir = mkdtempSync(path.join(tmpdir(), "monitor-store-cache-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const rateLimits = `{ rateLimitsByLimitId: { codex: { limitId: "codex", planType: "pro",
  primary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } } }`;

function fakeCodex(name) {
  const filePath = path.join(dir, name);
  writeFileSync(
    filePath,
    String.raw`#!/usr/bin/env node
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === 1) out({ id: 1, result: {} });
  if (m.id === 2) out({ id: 2, result: ${rateLimits} });
});
`,
  );
  chmodSync(filePath, 0o755);
  return filePath;
}

function countingHome(home) {
  const env = {};
  let reads = 0;
  Object.defineProperty(env, "HOME", {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return home;
    },
  });
  return { env, reads: () => reads };
}

test("a pure cache-hit read resolves each account probe once and publishes no quota", async () => {
  const home = path.join(dir, "probe-home");
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  const cache = path.join(dir, "probe-cache");
  mkdirSync(cache, { recursive: true });
  const accountHome = path.join(realpathSync(home), ".codex");
  const now = Date.now();
  writeFileSync(
    path.join(cache, "snapshot.json"),
    JSON.stringify({
      version: 1,
      updatedAt: now,
      accounts: {
        cx: { id: "cx", provider: "codex", accountHome, ok: true, fetchedAt: now, windows: [] },
      },
    }),
  );
  const previousCacheDir = process.env.MONITOR_CACHE_DIR;
  process.env.MONITOR_CACHE_DIR = cache;
  try {
    const store = await import(`../../../../src/lib/monitor/store.mjs?probe-once`);
    const { env, reads } = countingHome(home);
    publishCalls.count = 0;
    const accounts = await store.getAccounts({
      maxAgeSeconds: 100_000,
      config: {
        replicationScope: "room:test",
        env,
        accounts: [{ id: "cx", provider: "codex", label: "Codex" }],
      },
    });
    expect(accounts[0]).toMatchObject({ id: "cx", accountHome });
    expect(reads(), "probe resolved once for stale check and result mapping").toBe(1);
    expect(publishCalls.count, "cache-hit reads publish no quota observation").toBe(0);
  } finally {
    if (previousCacheDir === undefined) delete process.env.MONITOR_CACHE_DIR;
    else process.env.MONITOR_CACHE_DIR = previousCacheDir;
  }
});

test("a refresh publishes once and the following cache hit publishes nothing", async () => {
  const home = path.join(dir, "refresh-home");
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  const cache = path.join(dir, "refresh-cache");
  mkdirSync(cache, { recursive: true });
  const previousCacheDir = process.env.MONITOR_CACHE_DIR;
  process.env.MONITOR_CACHE_DIR = cache;
  try {
    const store = await import(`../../../../src/lib/monitor/store.mjs?publish-once`);
    const config = {
      replicationScope: "room:test",
      env: { HOME: home },
      accounts: [
        {
          id: "cx",
          provider: "codex",
          label: "Codex",
          command: fakeCodex("codex-refresh"),
        },
      ],
    };
    publishCalls.count = 0;
    const fresh = await store.getAccounts({ force: true, config });
    expect(fresh[0]).toMatchObject({ id: "cx", ok: true });
    expect(publishCalls.count, "fresh data is published").toBe(1);
    publishCalls.count = 0;
    const cached = await store.getAccounts({ maxAgeSeconds: 100_000, config });
    expect(cached[0]).toMatchObject({ id: "cx", ok: true });
    expect(publishCalls.count, "the cache hit after a refresh publishes nothing").toBe(0);
  } finally {
    if (previousCacheDir === undefined) delete process.env.MONITOR_CACHE_DIR;
    else process.env.MONITOR_CACHE_DIR = previousCacheDir;
  }
});

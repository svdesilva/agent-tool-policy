import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { parsePolicy } from "../src/policy.js";
import { RedisStore } from "../src/redis.js";
import { type CounterStore, MemoryStore } from "../src/store.js";

const policy = (rules: unknown[], extra: Record<string, unknown> = {}) => parsePolicy({ version: 2, name: "t", rules, ...extra });

/** Just enough of Redis, in memory, to exercise RedisStore without a server. */
function fakeRedis() {
  const strings = new Map<string, string>();
  const zsets = new Map<string, { score: number; member: string }[]>();
  const ttls = new Map<string, number>();
  const sent: string[][] = [];
  const score = (s: string, edge: number) => (s === "+inf" ? Infinity : s === "-inf" ? -Infinity : s.startsWith("(") ? Number(s.slice(1)) + edge : Number(s));
  const command = async (args: string[]): Promise<unknown> => {
    sent.push(args);
    const [name, key = "", ...rest] = args;
    switch (name) {
      case "GET":
        return strings.get(key) ?? null;
      case "INCR": {
        const n = Number(strings.get(key) ?? 0) + 1;
        strings.set(key, String(n));
        return n;
      }
      case "ZADD": {
        const set = zsets.get(key) ?? [];
        set.push({ score: Number(rest[0]), member: rest[1]! });
        set.sort((a, b) => a.score - b.score);
        zsets.set(key, set);
        return 1;
      }
      case "ZRANGEBYSCORE": {
        const [min, max] = [score(rest[0]!, 1e-9), score(rest[1]!, -1e-9)];
        return (zsets.get(key) ?? []).filter((e) => e.score >= min && e.score <= max).map((e) => e.member);
      }
      case "ZREMRANGEBYSCORE": {
        const [min, max] = [score(rest[0]!, 1e-9), score(rest[1]!, -1e-9)];
        zsets.set(key, (zsets.get(key) ?? []).filter((e) => e.score < min || e.score > max));
        return 0;
      }
      case "PEXPIRE":
        ttls.set(key, Number(rest[0]));
        return 1;
      case "SCAN": {
        const prefix = rest[1]!.replace(/\*$/, "").replace(/\\(.)/g, "$1");
        return ["0", [...strings.keys(), ...zsets.keys()].filter((k) => k.startsWith(prefix))];
      }
      case "DEL":
        for (const k of [key, ...rest]) strings.delete(k), zsets.delete(k);
        return 1;
      default:
        throw new Error(`fake redis: ${name} not supported`);
    }
  };
  return { command, strings, zsets, ttls, sent };
}

describe("MemoryStore", () => {
  it("keeps sliding windows and counters", () => {
    const s = new MemoryStore();
    s.push("w", 1000, 500);
    s.push("w", 1400, 500);
    expect(s.recent("w", 1000)).toEqual([1400]);
    s.push("w", 1600, 500);
    expect(s.recent("w", 0)).toEqual([1400, 1600]);
    expect(s.get("c")).toBe(0);
    expect(s.incr("c")).toBe(1);
    s.clear();
    expect(s.get("c")).toBe(0);
    expect(s.recent("w", 0)).toEqual([]);
  });
});

describe("Engine with a store", () => {
  it("uses the store it is given", () => {
    const store = new MemoryStore();
    const e = new Engine(policy([{ tool: "*", effect: "allow" }], { budget: { maxCallsPerSession: 5 } }), { store });
    e.decide({ tool: "a", context: { sessionId: "s1" } });
    expect(e.store).toBe(store);
    expect(store.get("budget:s1")).toBe(1);
  });

  it("decideAsync matches decide for the in-memory store", async () => {
    let now = 0;
    const p = policy([{ tool: "q", effect: "allow", limit: { calls: 2, per: "1m" } }], { budget: { maxCallsPerSession: 3 } });
    const a = new Engine(p, { now: () => now });
    const b = new Engine(p, { now: () => now });
    for (const t of [0, 10_000, 20_000, 70_000, 80_000]) {
      now = t;
      expect(await b.decideAsync({ tool: "q" })).toEqual(a.decide({ tool: "q" }));
    }
  });

  it("explains how to use an asynchronous store from the synchronous API", () => {
    const store: CounterStore = { recent: async () => [], push: async () => {}, get: async () => 0, incr: async () => 1, clear: async () => {} };
    const e = new Engine(policy([{ tool: "q", effect: "allow", limit: { calls: 1, per: "1m" } }]), { store });
    expect(() => e.decide({ tool: "q" })).toThrow(/use decideAsync\(\) and evaluateAsync\(\)/);
    // Calls that need no counters still work synchronously.
    expect(e.evaluate({ tool: "other" }).effect).toBe("deny");
  });
});

describe("RedisStore", () => {
  it("shares a global rate limit between two engines, as two processes would", async () => {
    const redis = fakeRedis();
    let now = 1_000_000;
    const p = policy([{ tool: "q", effect: "allow", limit: { calls: 2, per: "1m", scope: "global" } }]);
    const one = new Engine(p, { now: () => now, store: new RedisStore({ command: redis.command }) });
    const two = new Engine(p, { now: () => now, store: new RedisStore({ command: redis.command }) });
    expect((await one.decideAsync({ tool: "q" })).effect).toBe("allow");
    now += 20_000;
    expect((await two.decideAsync({ tool: "q" })).effect).toBe("allow");
    now += 1_000;
    expect(await one.decideAsync({ tool: "q" })).toMatchObject({ effect: "deny", source: "rate_limit", retryAfterMs: 39_000 });
    now += 39_000;
    expect((await two.decideAsync({ tool: "q" })).effect).toBe("allow");
    expect(redis.ttls.get("tool-policy:limit:0:global:*")).toBe(60_000);
  });

  it("shares session budgets and can expire them", async () => {
    const redis = fakeRedis();
    const p = policy([{ tool: "*", effect: "allow" }], { budget: { maxCallsPerSession: 2 } });
    const store = () => new RedisStore({ command: redis.command, prefix: "app:", budgetTtlMs: 3_600_000 });
    const one = new Engine(p, { store: store() });
    const two = new Engine(p, { store: store() });
    const call = { tool: "a", context: { sessionId: "s" } };
    await one.decideAsync(call);
    await two.decideAsync(call);
    expect(await one.decideAsync(call)).toMatchObject({ effect: "deny", source: "budget" });
    expect(redis.strings.get("app:budget:s")).toBe("2");
    expect(redis.ttls.get("app:budget:s")).toBe(3_600_000);
  });

  it("evaluateAsync reads without writing", async () => {
    const redis = fakeRedis();
    const e = new Engine(policy([{ tool: "q", effect: "allow", limit: { calls: 1, per: "1h" } }]), { store: new RedisStore({ command: redis.command }) });
    await e.evaluateAsync({ tool: "q" });
    expect(redis.sent.map((c) => c[0])).toEqual(["ZRANGEBYSCORE"]);
  });

  it("clears only its own prefix", async () => {
    const redis = fakeRedis();
    const mine = new RedisStore({ command: redis.command, prefix: "mine:" });
    const theirs = new RedisStore({ command: redis.command, prefix: "theirs:" });
    await mine.incr("budget:s");
    await theirs.incr("budget:s");
    await mine.push("limit:0", 10, 100);
    await mine.clear();
    expect(await mine.get("budget:s")).toBe(0);
    expect(await mine.recent("limit:0", 0)).toEqual([]);
    expect(await theirs.get("budget:s")).toBe(1);
  });
});

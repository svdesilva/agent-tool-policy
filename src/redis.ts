/**
 * A Redis {@link CounterStore}, so rate limits and budgets hold across processes.
 *
 * It needs no Redis client dependency: pass a function that sends one raw command.
 *
 * ```ts
 * import { RedisStore } from "@svdesilva/agent-tool-policy/redis";
 *
 * // node-redis
 * const store = new RedisStore({ command: (args) => client.sendCommand(args) });
 * // ioredis
 * const store = new RedisStore({ command: ([name, ...rest]) => redis.call(name!, ...rest) });
 *
 * const engine = new Engine(policy, { store });
 * await engine.decideAsync(call); // guard() does this for you
 * ```
 */

import { randomUUID } from "node:crypto";
import type { CounterStore } from "./store.js";

/** Send one Redis command, such as `["INCR", "key"]`, and resolve with its reply. */
export type RedisCommand = (args: string[]) => Promise<unknown>;

export interface RedisStoreOptions {
  command: RedisCommand;
  /** Prefix for every key this store writes. Default `"tool-policy:"`. */
  prefix?: string;
  /** Expire session budget counters this long after their last call. Default: never. */
  budgetTtlMs?: number;
}

export class RedisStore implements CounterStore {
  private readonly command: RedisCommand;
  private readonly prefix: string;
  private readonly budgetTtlMs: number | undefined;

  constructor(opts: RedisStoreOptions) {
    this.command = opts.command;
    this.prefix = opts.prefix ?? "tool-policy:";
    this.budgetTtlMs = opts.budgetTtlMs;
  }

  /** Windows are sorted sets scored by time; members are `<time>-<uuid>` so equal times do not collide. */
  async recent(key: string, since: number): Promise<number[]> {
    const members = (await this.command(["ZRANGEBYSCORE", this.prefix + key, `(${since}`, "+inf"])) as string[] | null;
    return (members ?? []).map((m) => Number(String(m).split("-", 1)[0]));
  }

  async push(key: string, time: number, windowMs: number): Promise<void> {
    const k = this.prefix + key;
    await this.command(["ZADD", k, String(time), `${time}-${randomUUID()}`]);
    await this.command(["ZREMRANGEBYSCORE", k, "-inf", String(time - windowMs)]);
    await this.command(["PEXPIRE", k, String(windowMs)]);
  }

  async get(key: string): Promise<number> {
    const value = await this.command(["GET", this.prefix + key]);
    return value === null || value === undefined ? 0 : Number(value);
  }

  async incr(key: string): Promise<number> {
    const k = this.prefix + key;
    const value = Number(await this.command(["INCR", k]));
    if (this.budgetTtlMs !== undefined) await this.command(["PEXPIRE", k, String(this.budgetTtlMs)]);
    return value;
  }

  /** Delete every key under this store's prefix. */
  async clear(): Promise<void> {
    const match = this.prefix.replace(/[*?[\]\\]/g, "\\$&") + "*";
    let cursor = "0";
    do {
      const [next, keys] = (await this.command(["SCAN", cursor, "MATCH", match, "COUNT", "100"])) as [string, string[]];
      if (keys.length > 0) await this.command(["DEL", ...keys]);
      cursor = String(next);
    } while (cursor !== "0");
  }
}

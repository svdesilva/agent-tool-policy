/**
 * Where the engine keeps rate-limit windows and session budgets.
 *
 * The default {@link MemoryStore} is synchronous and lives in one process. A shared
 * store (such as the Redis store in `@svdesilva/agent-tool-policy/redis`) may be
 * asynchronous; use `Engine.decideAsync` and `Engine.evaluateAsync` with it.
 */

export type MaybePromise<T> = T | Promise<T>;

export interface CounterStore {
  /** Times (ms) recorded under `key` that are later than `since`, oldest first. */
  recent(key: string, since: number): MaybePromise<number[]>;
  /** Record `time` under `key`. Entries older than `time - windowMs` may be dropped. */
  push(key: string, time: number, windowMs: number): MaybePromise<void>;
  /** The current value of a counter, 0 when it was never incremented. */
  get(key: string): MaybePromise<number>;
  /** Add one to a counter and return the new value. */
  incr(key: string): MaybePromise<number>;
  /** Forget everything this store holds. */
  clear(): MaybePromise<void>;
}

/** Counters in a Map: zero setup, one process, lost on restart. */
export class MemoryStore implements CounterStore {
  private readonly windows = new Map<string, number[]>();
  private readonly counters = new Map<string, number>();

  recent(key: string, since: number): number[] {
    return (this.windows.get(key) ?? []).filter((t) => t > since);
  }

  push(key: string, time: number, windowMs: number): void {
    const times = this.recent(key, time - windowMs);
    times.push(time);
    this.windows.set(key, times);
  }

  get(key: string): number {
    return this.counters.get(key) ?? 0;
  }

  incr(key: string): number {
    const next = this.get(key) + 1;
    this.counters.set(key, next);
    return next;
  }

  clear(): void {
    this.windows.clear();
    this.counters.clear();
  }
}

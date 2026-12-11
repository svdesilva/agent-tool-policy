/** Evaluate tool calls against a policy. */

import { readPath, satisfies, toolPattern } from "./match.js";
import type { Effect, Policy, Rule } from "./policy.js";
import { type CounterStore, MemoryStore } from "./store.js";

export interface CallContext {
  sessionId?: string;
  userId?: string;
  roles?: string[];
  [key: string]: unknown;
}

export interface ToolCall {
  tool: string;
  args?: Record<string, unknown>;
  context?: CallContext;
}

export type DecisionSource = "rule" | "default" | "rate_limit" | "budget";

export interface Decision {
  effect: Effect;
  /** Why: a matching rule, the policy default, a rule's rate limit, or the session budget. */
  source: DecisionSource;
  /** Human-readable, safe to show to the model so it can change course. */
  reason: string;
  rule?: { index: number; id?: string | undefined };
  approvers?: string[];
  /** For rate limits: how long until the call would be allowed. */
  retryAfterMs?: number;
}

export interface RuleTrace {
  index: number;
  id?: string | undefined;
  toolMatched: boolean;
  /** Each `when` path and whether it held. Empty when the tool did not match. */
  conditions: { path: string; value: unknown; held: boolean }[];
  matched: boolean;
}

export interface EngineOptions {
  /** Clock in milliseconds, for tests. */
  now?: () => number;
  /**
   * Where rate-limit windows and session budgets are kept. Defaults to a
   * {@link MemoryStore}. With an asynchronous store, use {@link Engine.decideAsync}
   * and {@link Engine.evaluateAsync}.
   */
  store?: CounterStore;
}

/** A call matched an allow or approve rule; what is left is to read the counters. */
interface Pending {
  call: ToolCall;
  index: number;
  rule: Rule;
  /** Rate-limit window to read, when the rule has a limit. */
  window?: { key: string; since: number };
  /** Session budget counter to read, when the policy has a budget. */
  budget?: { key: string; max: number };
}

export class Engine {
  readonly store: CounterStore;
  private readonly patterns: RegExp[][];
  private readonly now: () => number;

  constructor(
    readonly policy: Policy,
    opts: EngineOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.store = opts.store ?? new MemoryStore();
    this.patterns = policy.rules.map((r) => (Array.isArray(r.tool) ? r.tool : [r.tool]).map(toolPattern));
  }

  /**
   * Decide a call and count it against limits and budgets when it goes through
   * (allow) or is sent for approval. Use {@link evaluate} to ask without counting.
   * Needs a synchronous store, such as the default in-memory one.
   */
  decide(call: ToolCall): Decision {
    const decision = this.evaluate(call);
    if (decision.effect !== "deny") {
      for (const op of this.recordOps(call, decision)) sync(op());
    }
    return decision;
  }

  /** {@link decide} for any store, including asynchronous shared ones. */
  async decideAsync(call: ToolCall): Promise<Decision> {
    const decision = await this.evaluateAsync(call);
    if (decision.effect !== "deny") {
      for (const op of this.recordOps(call, decision)) await op();
    }
    return decision;
  }

  /** Decide a call without changing any counters. Needs a synchronous store. */
  evaluate(call: ToolCall): Decision {
    const p = this.plan(call);
    if (!("index" in p)) return p;
    const times = p.window ? sync(this.store.recent(p.window.key, p.window.since)) : [];
    const used = p.budget ? sync(this.store.get(p.budget.key)) : 0;
    return this.conclude(p, times, used);
  }

  /** {@link evaluate} for any store, including asynchronous shared ones. */
  async evaluateAsync(call: ToolCall): Promise<Decision> {
    const p = this.plan(call);
    if (!("index" in p)) return p;
    const times = p.window ? await this.store.recent(p.window.key, p.window.since) : [];
    const used = p.budget ? await this.store.get(p.budget.key) : 0;
    return this.conclude(p, times, used);
  }

  /** Every rule's verdict on a call, for `explain`. */
  trace(call: ToolCall): RuleTrace[] {
    const root = { args: call.args ?? {}, context: call.context ?? {} };
    return this.policy.rules.map((rule, index) => {
      const toolMatched = this.patterns[index]!.some((p) => p.test(call.tool));
      const conditions = toolMatched
        ? Object.entries(rule.when ?? {}).map(([path, c]) => {
            const value = readPath(root, path);
            return { path, value, held: satisfies(value, c) };
          })
        : [];
      return { index, id: rule.id, toolMatched, conditions, matched: toolMatched && conditions.every((c) => c.held) };
    });
  }

  /** Forget all counters, for example between test cases. Returns a promise for asynchronous stores. */
  reset(): void | Promise<void> {
    return this.store.clear();
  }

  /** Everything that can be decided without counters: a final decision, or what to read next. */
  private plan(call: ToolCall): Decision | Pending {
    const index = this.firstMatch(call);
    if (index === -1) {
      const effect = this.policy.default;
      return {
        effect,
        source: "default",
        reason:
          effect === "deny"
            ? `No rule allows ${call.tool}; the policy denies unlisted tools.`
            : `No rule matches ${call.tool}; the policy default is ${effect}.`,
      };
    }
    const rule = this.policy.rules[index]!;
    if (rule.effect === "deny") {
      return { effect: "deny", source: "rule", rule: { index, id: rule.id }, reason: rule.reason ?? `${call.tool} is denied by rule ${label(rule, index)}.` };
    }
    const pending: Pending = { call, index, rule };
    if (rule.limit) pending.window = { key: this.windowKey(index, rule, call), since: this.now() - rule.limit.per };
    const max = this.policy.budget?.maxCallsPerSession;
    if (max !== undefined) pending.budget = { key: budgetKey(call), max };
    return pending;
  }

  private conclude({ call, index, rule, budget }: Pending, times: number[], used: number): Decision {
    const ref = { index, id: rule.id };
    if (rule.limit && times.length >= rule.limit.calls) {
      const retryAfterMs = times[times.length - rule.limit.calls]! + rule.limit.per - this.now();
      return {
        effect: "deny",
        source: "rate_limit",
        rule: ref,
        retryAfterMs,
        reason: `${call.tool} is limited to ${rule.limit.calls} calls per ${formatMs(rule.limit.per)}; try again in ${formatMs(retryAfterMs)}.`,
      };
    }
    if (budget && used >= budget.max) {
      return { effect: "deny", source: "budget", reason: `This session has used its budget of ${budget.max} tool calls.` };
    }
    const decision: Decision = {
      effect: rule.effect,
      source: "rule",
      rule: ref,
      reason: rule.reason ?? (rule.effect === "approve" ? `${call.tool} needs a human to approve it.` : `${call.tool} is allowed by rule ${label(rule, index)}.`),
    };
    if (rule.approvers) decision.approvers = rule.approvers;
    return decision;
  }

  private firstMatch(call: ToolCall): number {
    const root = { args: call.args ?? {}, context: call.context ?? {} };
    return this.policy.rules.findIndex(
      (rule, index) =>
        this.patterns[index]!.some((p) => p.test(call.tool)) &&
        Object.entries(rule.when ?? {}).every(([path, c]) => satisfies(readPath(root, path), c)),
    );
  }

  private windowKey(index: number, rule: Rule, call: ToolCall): string {
    const scope = rule.limit?.scope ?? "session";
    const who = scope === "global" ? "*" : scope === "user" ? (call.context?.userId ?? "anonymous") : sessionKey(call);
    return `limit:${index}:${scope}:${who}`;
  }

  /** The store writes for a call that went through. */
  private recordOps(call: ToolCall, decision: Decision): (() => unknown)[] {
    const ops: (() => unknown)[] = [() => this.store.incr(budgetKey(call))];
    if (decision.rule === undefined) return ops;
    const index = decision.rule.index;
    const rule = this.policy.rules[index]!;
    if (rule.limit) {
      const key = this.windowKey(index, rule, call);
      const now = this.now();
      ops.push(() => this.store.push(key, now, rule.limit!.per));
    }
    return ops;
  }
}

/** Unwrap a store result on the synchronous path, or explain what to use instead. */
function sync<T>(value: T | Promise<T>): T {
  if (value && typeof (value as { then?: unknown }).then === "function") {
    throw new TypeError("This engine's counter store is asynchronous; use decideAsync() and evaluateAsync() instead of decide() and evaluate().");
  }
  return value as T;
}

function budgetKey(call: ToolCall): string {
  return `budget:${sessionKey(call)}`;
}

function sessionKey(call: ToolCall): string {
  return call.context?.sessionId ?? "default";
}

function label(rule: Rule, index: number): string {
  return rule.id ? `"${rule.id}"` : `#${index + 1}`;
}

export function formatMs(ms: number): string {
  if (ms % 86_400_000 === 0) return plural(ms / 86_400_000, "day");
  if (ms % 3_600_000 === 0) return plural(ms / 3_600_000, "hour");
  if (ms % 60_000 === 0) return plural(ms / 60_000, "minute");
  if (ms >= 1000) return plural(Math.ceil(ms / 1000), "second");
  return `${ms} ms`;
}

function plural(n: number, unit: string): string {
  return n === 1 ? unit : `${n} ${unit}s`;
}

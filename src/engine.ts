/** Evaluate tool calls against a policy. */

import { readPath, satisfies, toolPattern } from "./match.js";
import type { Effect, Policy, Rule } from "./policy.js";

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
}

export class Engine {
  private readonly patterns: RegExp[][];
  private readonly windows = new Map<string, number[]>();
  private readonly sessionCalls = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    readonly policy: Policy,
    opts: EngineOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.patterns = policy.rules.map((r) => (Array.isArray(r.tool) ? r.tool : [r.tool]).map(toolPattern));
  }

  /**
   * Decide a call and count it against limits and budgets when it goes through
   * (allow) or is sent for approval. Use {@link evaluate} to ask without counting.
   */
  decide(call: ToolCall): Decision {
    const decision = this.evaluate(call);
    if (decision.effect !== "deny") this.record(call, decision);
    return decision;
  }

  /** Decide a call without changing any counters. */
  evaluate(call: ToolCall): Decision {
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
    const ref = { index, id: rule.id };
    if (rule.effect === "deny") {
      return { effect: "deny", source: "rule", rule: ref, reason: rule.reason ?? `${call.tool} is denied by rule ${label(rule, index)}.` };
    }
    if (rule.limit) {
      const retryAfterMs = this.retryAfter(index, rule, call);
      if (retryAfterMs > 0) {
        return {
          effect: "deny",
          source: "rate_limit",
          rule: ref,
          retryAfterMs,
          reason: `${call.tool} is limited to ${rule.limit.calls} calls per ${formatMs(rule.limit.per)}; try again in ${formatMs(retryAfterMs)}.`,
        };
      }
    }
    const max = this.policy.budget?.maxCallsPerSession;
    if (max !== undefined && (this.sessionCalls.get(sessionKey(call)) ?? 0) >= max) {
      return { effect: "deny", source: "budget", reason: `This session has used its budget of ${max} tool calls.` };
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

  /** Forget all counters, for example between test cases. */
  reset(): void {
    this.windows.clear();
    this.sessionCalls.clear();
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
    return `${index}:${scope}:${who}`;
  }

  private retryAfter(index: number, rule: Rule, call: ToolCall): number {
    const limit = rule.limit!;
    const now = this.now();
    const times = (this.windows.get(this.windowKey(index, rule, call)) ?? []).filter((t) => t > now - limit.per);
    if (times.length < limit.calls) return 0;
    return times[times.length - limit.calls]! + limit.per - now;
  }

  private record(call: ToolCall, decision: Decision): void {
    const session = sessionKey(call);
    this.sessionCalls.set(session, (this.sessionCalls.get(session) ?? 0) + 1);
    if (decision.rule === undefined) return;
    const rule = this.policy.rules[decision.rule.index]!;
    if (!rule.limit) return;
    const key = this.windowKey(decision.rule.index, rule, call);
    const now = this.now();
    const times = (this.windows.get(key) ?? []).filter((t) => t > now - rule.limit!.per);
    times.push(now);
    this.windows.set(key, times);
  }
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

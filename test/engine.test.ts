import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { parsePolicy } from "../src/policy.js";

const policy = (rules: unknown[], extra: Record<string, unknown> = {}) => parsePolicy({ version: 2, name: "t", rules, ...extra });

describe("Engine.evaluate", () => {
  it("lets the first matching rule decide", () => {
    const e = new Engine(
      policy([
        { id: "deny-big", tool: "pay", effect: "deny", when: { "args.amount": { gt: 100 } } },
        { id: "allow", tool: "pay", effect: "allow" },
      ]),
    );
    expect(e.evaluate({ tool: "pay", args: { amount: 500 } })).toMatchObject({ effect: "deny", rule: { id: "deny-big" } });
    expect(e.evaluate({ tool: "pay", args: { amount: 50 } })).toMatchObject({ effect: "allow", rule: { id: "allow" } });
  });

  it("falls back to the default, which is deny unless set", () => {
    expect(new Engine(policy([{ tool: "a", effect: "allow" }])).evaluate({ tool: "b" })).toMatchObject({ effect: "deny", source: "default" });
    expect(new Engine(policy([{ tool: "a", effect: "deny" }], { default: "approve" })).evaluate({ tool: "b" }).effect).toBe("approve");
  });

  it("matches tool globs exactly, not as substrings", () => {
    const e = new Engine(policy([{ tool: "crm.get*", effect: "allow" }]));
    expect(e.evaluate({ tool: "crm.getAccount" }).effect).toBe("allow");
    expect(e.evaluate({ tool: "xcrm.getAccount" }).effect).toBe("deny");
    expect(e.evaluate({ tool: "crm_getAccount" }).effect).toBe("deny");
  });

  it("reads conditions from context as well as arguments", () => {
    const e = new Engine(policy([{ tool: "admin.*", effect: "allow", when: { "context.roles": { contains: "admin" } } }]));
    expect(e.evaluate({ tool: "admin.reset", context: { roles: ["admin"] } }).effect).toBe("allow");
    expect(e.evaluate({ tool: "admin.reset", context: { roles: ["viewer"] } }).effect).toBe("deny");
    expect(e.evaluate({ tool: "admin.reset" }).effect).toBe("deny");
  });

  it("carries approvers and the rule's reason", () => {
    const e = new Engine(policy([{ tool: "x", effect: "approve", approvers: ["lead"], reason: "Ask a lead." }]));
    expect(e.evaluate({ tool: "x" })).toEqual({ effect: "approve", source: "rule", rule: { index: 0, id: undefined }, approvers: ["lead"], reason: "Ask a lead." });
  });
});

describe("limits and budgets", () => {
  it("rate-limits per session with a sliding window and says when to retry", () => {
    let now = 0;
    const e = new Engine(policy([{ tool: "q", effect: "allow", limit: { calls: 2, per: "1m" } }]), { now: () => now });
    const call = { tool: "q", context: { sessionId: "s1" } };
    expect(e.decide(call).effect).toBe("allow");
    now = 10_000;
    expect(e.decide(call).effect).toBe("allow");
    now = 20_000;
    expect(e.decide(call)).toMatchObject({ effect: "deny", source: "rate_limit", retryAfterMs: 40_000 });
    expect(e.decide({ tool: "q", context: { sessionId: "s2" } }).effect).toBe("allow");
    now = 60_001;
    expect(e.decide(call).effect).toBe("allow");
  });

  it("does not count calls when only evaluating", () => {
    const e = new Engine(policy([{ tool: "q", effect: "allow", limit: { calls: 1, per: "1h" } }]));
    for (let i = 0; i < 5; i++) expect(e.evaluate({ tool: "q" }).effect).toBe("allow");
  });

  it("shares a global limit across sessions", () => {
    const e = new Engine(policy([{ tool: "q", effect: "allow", limit: { calls: 1, per: "1h", scope: "global" } }]), { now: () => 0 });
    expect(e.decide({ tool: "q", context: { sessionId: "a" } }).effect).toBe("allow");
    expect(e.decide({ tool: "q", context: { sessionId: "b" } }).source).toBe("rate_limit");
  });

  it("enforces the session budget across tools", () => {
    const e = new Engine(policy([{ tool: "*", effect: "allow" }], { budget: { maxCallsPerSession: 2 } }));
    e.decide({ tool: "a" });
    e.decide({ tool: "b" });
    expect(e.decide({ tool: "c" })).toMatchObject({ effect: "deny", source: "budget" });
    e.reset();
    expect(e.decide({ tool: "c" }).effect).toBe("allow");
  });
});

describe("trace", () => {
  it("shows which conditions held for each rule the tool matched", () => {
    const e = new Engine(policy([{ id: "r", tool: "pay", effect: "allow", when: { "args.amount": { lte: 10 } } }]));
    const [t] = e.trace({ tool: "pay", args: { amount: 50 } });
    expect(t).toEqual({ index: 0, id: "r", toolMatched: true, matched: false, conditions: [{ path: "args.amount", value: 50, held: false }] });
  });
});

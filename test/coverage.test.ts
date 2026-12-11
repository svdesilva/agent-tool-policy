import { describe, expect, it } from "vitest";
import { parsePolicy } from "../src/policy.js";
import { coverage, type TestCase } from "../src/testing.js";

const policy = parsePolicy({
  version: 2,
  name: "t",
  rules: [
    { id: "big", tool: "pay", effect: "deny", when: { "args.amount": { gt: 100 } } },
    { id: "small", tool: "pay", effect: "allow", limit: { calls: 1, per: "1h" } },
    { tool: "admin.*", effect: "deny" },
  ],
});

const tc = (name: string, tool: string, args: Record<string, unknown> = {}, repeat = 1): TestCase => ({
  name,
  call: { tool, args },
  repeat,
  expect: "deny",
});

describe("coverage", () => {
  it("credits each case to the first rule that matches it", () => {
    const cov = coverage(policy, [tc("big pay", "pay", { amount: 500 }), tc("small pay", "pay", { amount: 5 })]);
    expect(cov.rules.map((r) => r.cases)).toEqual([["big pay"], ["small pay"], []]);
    expect(cov.unreached).toEqual([{ index: 2, id: undefined, cases: [] }]);
  });

  it("counts a rule as reached even when its rate limit denies the call", () => {
    const cov = coverage(policy, [tc("second small pay", "pay", { amount: 5 }, 2)]);
    expect(cov.rules[1]!.cases).toEqual(["second small pay"]);
  });

  it("lists tools that only ever fall through to the default", () => {
    const cov = coverage(policy, [tc("unknown", "email.send"), tc("unknown again", "email.send"), tc("admin", "admin.drop")]);
    expect(cov.defaultOnly).toEqual([{ tool: "email.send", cases: ["unknown", "unknown again"] }]);
  });

  it("does not list a tool that some case matches by rule", () => {
    const cov = coverage(policy, [tc("small pay", "pay", { amount: 5 }), tc("pay with no args", "pay")]);
    expect(cov.defaultOnly).toEqual([]);
  });
});

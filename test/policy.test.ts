import { describe, expect, it } from "vitest";
import { loadPolicy, parseDuration, parsePolicyYaml, PolicyError } from "../src/policy.js";

describe("policy validation", () => {
  it("loads the example policies", async () => {
    expect((await loadPolicy("policies/support-agent.yaml")).rules).toHaveLength(5);
    expect((await loadPolicy("policies/coding-agent.yaml")).default).toBe("deny");
  });

  it("reports every problem with its path", () => {
    const bad = `
version: 2
name: x
rules:
  - tool: a
    effect: maybe
  - tool: b
    effect: deny
    limit: { calls: 1, per: 1m }
  - tool: c
    effect: allow
    when: { args.n: { between: [1, 2] } }
`;
    try {
      parsePolicyYaml(bad, "bad.yaml");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(PolicyError);
      const issues = (e as PolicyError).issues.join("\n");
      expect(issues).toContain("rules.0.effect");
      expect(issues).toContain("a deny rule cannot have a limit");
      expect(issues).toContain("rules.2.when");
    }
  });

  it("rejects paths outside args and context, and broken regexes", () => {
    expect(() => parsePolicyYaml("version: 2\nname: x\nrules: [{tool: a, effect: allow, when: {amount: 1}}]")).toThrow(/args\. or context\./);
    expect(() => parsePolicyYaml('version: 2\nname: x\nrules: [{tool: a, effect: allow, when: {args.p: {matches: "("}}}]')).toThrow(/regular expression/);
  });

  it("rejects unknown keys so typos do not silently widen access", () => {
    expect(() => parsePolicyYaml("version: 2\nname: x\nrules: [{tool: a, effect: deny, wen: {args.a: 1}}]")).toThrow(/wen/);
  });

  it("parses durations", () => {
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(() => parseDuration("soon")).toThrow();
  });
});

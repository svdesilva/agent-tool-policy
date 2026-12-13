import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";

async function run(...argv: string[]) {
  const lines: string[] = [];
  const code = await main(argv, (s) => lines.push(s), (s) => lines.push(s));
  return { code, text: lines.join("\n") };
}

describe("cli", () => {
  it("runs the example policy tests", async () => {
    const r = await run("test", "policies/support-agent.yaml", "policies/support-agent.test.yaml");
    expect(r.code).toBe(0);
    expect(r.text).toContain("10 passed, 0 failed");
    expect((await run("test", "policies/coding-agent.yaml", "policies/coding-agent.test.yaml")).code).toBe(0);
  });

  it("explains a decision rule by rule", async () => {
    const r = await run("explain", "policies/support-agent.yaml", "billing.issueRefund", "--args", '{"amount":900,"currency":"USD"}');
    expect(r.text).toContain("DENY  Refunds over 200");
    expect(r.text).toContain("✗ args.amount = 900");
    expect(r.text).toContain("→ rule 3 refund-large");
  });

  it("diffs a proposed policy against a set of calls", async () => {
    const r = await run("diff", "policies/support-agent.yaml", "examples/support-agent.proposed.yaml", "examples/calls.jsonl");
    expect(r.text).toContain("2 of 8 calls change");
    expect(r.text).toContain("| deny | **approve** |");
  });

  it("reports rule coverage and fails under --strict when a rule is unreached", async () => {
    const r = await run("coverage", "policies/support-agent.yaml", "policies/support-agent.test.yaml", "--strict");
    expect(r.code).toBe(0);
    expect(r.text).toContain("5 of 5 rules reached by 10 cases");
    expect(r.text).toContain("calendar.createEvent  (tools nobody listed are denied)");

    const partial = await run("coverage", "policies/coding-agent.yaml", "policies/support-agent.test.yaml", "--strict");
    expect(partial.code).toBe(1);
    expect(partial.text).toContain("0 of 6 rules reached");
    expect(partial.text).toContain("✗ rule 1 no-secrets  no case reaches it");
    expect((await run("coverage", "policies/coding-agent.yaml", "policies/support-agent.test.yaml")).code).toBe(0);
  });

  it("shows which file each rule came from when a policy extends another", async () => {
    const v = await run("validate", "examples/extends/data-team.yaml");
    expect(v.text).toContain("4 rules, default deny, merged from examples/extends/org-baseline.yaml, examples/extends/data-team.yaml");

    const r = await run("explain", "examples/extends/data-team.yaml", "fs.read", "--args", '{"path":"./notes.md"}');
    expect(r.text).toContain("ALLOW");
    expect(r.text).toContain('rule 1 no-secrets  ✗ args.path = "./notes.md"  [examples/extends/org-baseline.yaml]');
    expect(r.text).toContain("→ rule 3 warehouse-reads  [examples/extends/data-team.yaml]");
    expect(r.text).toContain("rules 1-2  examples/extends/org-baseline.yaml");
    expect(r.text).toContain("rules 3-4  examples/extends/data-team.yaml");

    const plain = await run("explain", "policies/support-agent.yaml", "kb.search");
    expect(plain.text).not.toContain("Rule order");
  });

  it("fails clearly on a bad file", async () => {
    const r = await run("validate", "nope.yaml");
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/ENOENT|no such file/);
  });

  it("needs a policy and a server command for mcp-proxy", async () => {
    const r = await run("mcp-proxy", "--policy", "policies/support-agent.yaml");
    expect(r.code).toBe(1);
    expect(r.text).toContain("Usage: tool-policy mcp-proxy --policy <policy.yaml> -- <server command>");
    expect((await run("mcp-proxy", "--", "node", "server.js")).code).toBe(1);
  });
});

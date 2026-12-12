import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { loadPolicy, parsePolicyYaml, PolicyError, ruleOrigins } from "../src/policy.js";

async function files(entries: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tool-policy-extends-"));
  for (const [name, text] of Object.entries(entries)) await writeFile(join(dir, name), text);
  return dir;
}

const base = `version: 2
name: base
default: allow
rules:
  - { id: no-drop, tool: "db.drop*", effect: deny }
budget: { maxCallsPerSession: 50 }
audit: { redact: [args.token] }
`;

async function issuesOf(path: string): Promise<string> {
  try {
    await loadPolicy(path);
  } catch (e) {
    expect(e).toBeInstanceOf(PolicyError);
    return (e as PolicyError).issues.join("\n");
  }
  throw new Error("expected a PolicyError");
}

describe("extends", () => {
  it("puts base rules first, so a team policy cannot loosen a baseline deny", async () => {
    const dir = await files({
      "base.yaml": base,
      "team.yaml": `version: 2
name: team
extends: base.yaml
rules:
  - { id: db-all, tool: "db.*", effect: allow }
budget: { maxCallsPerSession: 80 }
audit: { redact: [args.email] }
`,
    });
    const p = await loadPolicy(join(dir, "team.yaml"));
    expect(p.name).toBe("team");
    expect(p.rules.map((r) => r.id)).toEqual(["no-drop", "db-all"]);
    expect(p.default).toBe("deny");
    expect(p.budget?.maxCallsPerSession).toBe(50);
    expect(p.audit?.redact).toEqual(["args.token", "args.email"]);
    expect(p.extends).toBeUndefined();

    const engine = new Engine(p);
    expect(engine.evaluate({ tool: "db.dropTable" }).effect).toBe("deny");
    expect(engine.evaluate({ tool: "db.query" }).effect).toBe("allow");
  });

  it("resolves nested and multiple bases relative to each file, in the order listed", async () => {
    const dir = await files({
      "org.yaml": base,
      "security.yaml": "version: 2\nname: security\nrules: [{ id: no-shell, tool: shell.run, effect: deny }]\n",
      "dept.yaml": "version: 2\nname: dept\nextends: [org.yaml, ./security.yaml]\nrules: [{ id: dept-read, tool: kb.search, effect: allow }]\n",
      "team.yaml": "version: 2\nname: team\nextends: dept.yaml\n",
    });
    const p = await loadPolicy(join(dir, "team.yaml"));
    expect(p.rules.map((r) => r.id)).toEqual(["no-drop", "no-shell", "dept-read"]);
    expect(ruleOrigins(p).map((o) => [o.file.endsWith("org.yaml"), o.from, o.to])).toEqual([
      [true, 0, 0],
      [false, 1, 1],
      [false, 2, 2],
    ]);
  });

  it("rejects cycles, a base extended twice, duplicate rule ids and missing files", async () => {
    const dir = await files({
      "a.yaml": "version: 2\nname: a\nextends: b.yaml\n",
      "b.yaml": "version: 2\nname: b\nextends: a.yaml\nrules: [{ tool: x, effect: allow }]\n",
      "base.yaml": base,
      "left.yaml": "version: 2\nname: left\nextends: base.yaml\n",
      "diamond.yaml": "version: 2\nname: d\nextends: [left.yaml, base.yaml]\n",
      "dup.yaml": "version: 2\nname: dup\nextends: base.yaml\nrules: [{ id: no-drop, tool: y, effect: allow }]\n",
      "missing.yaml": "version: 2\nname: m\nextends: nowhere.yaml\n",
    });
    expect(await issuesOf(join(dir, "a.yaml"))).toMatch(/cycle: .*a\.yaml -> .*b\.yaml -> .*a\.yaml/);
    expect(await issuesOf(join(dir, "diamond.yaml"))).toMatch(/base\.yaml is extended more than once/);
    expect(await issuesOf(join(dir, "dup.yaml"))).toMatch(/rule id "no-drop" is defined in both/);
    expect(await issuesOf(join(dir, "missing.yaml"))).toMatch(/cannot read .*nowhere\.yaml/);
  });

  it("needs rules unless the policy extends another, and needs a file to resolve extends", () => {
    expect(() => parsePolicyYaml("version: 2\nname: x\nrules: []")).toThrow(/at least one rule/);
    expect(() => parsePolicyYaml("version: 2\nname: x\nextends: base.yaml")).toThrow(/loadPolicy/);
  });

  it("leaves policies without extends attributed to their own file", async () => {
    const p = await loadPolicy("policies/support-agent.yaml");
    expect(ruleOrigins(p)).toEqual([{ file: "policies/support-agent.yaml", from: 0, to: 4 }]);
  });
});

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { coverage, parseCases, runCases } from "../src/testing.js";
import { type Policy, parsePolicy } from "../src/policy.js";

/**
 * The docs promise that their examples are real: every v2 policy validates, every
 * block of test cases passes against the policy above it on the same page, and every
 * relative link points at a file that exists.
 */

const DOCS = "docs";
const pages = readdirSync(DOCS).filter((f) => f.endsWith(".md"));

function yamlBlocks(text: string): string[] {
  return [...text.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map((m) => m[1]!);
}

describe("docs", () => {
  it("has the pages the index links to", () => {
    expect(pages).toEqual(expect.arrayContaining(["README.md", "rules.md", "cookbook.md", "migrating-from-v1.md"]));
  });

  for (const page of pages) {
    const file = join(DOCS, page);
    const text = readFileSync(file, "utf8");

    it(`${page}: every YAML example parses, and every case passes against the policy above it`, () => {
      let policy: Policy | undefined;
      for (const [i, block] of yamlBlocks(text).entries()) {
        const value = YAML.parse(block) as Record<string, unknown>;
        const where = `${file} yaml block ${i + 1}`;
        if (value.version === 2) {
          policy = parsePolicy(value, where);
        } else if ("cases" in value) {
          expect(policy, `${where}: cases need a policy block before them`).toBeDefined();
          const cases = parseCases(value, where);
          const failed = runCases(policy!, cases).filter((r) => !r.passed);
          expect(failed.map((r) => `${r.name}: expected ${r.expected}, got ${r.actual.effect} (${r.actual.reason})`)).toEqual([]);
          // A recipe's cases should exercise every rule in it.
          expect(coverage(policy!, cases).unreached.map((r) => r.id ?? `#${r.index + 1}`), `${where}: rules with no case`).toEqual([]);
        }
      }
    });

    it(`${page}: relative links resolve`, () => {
      const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((l) => !/^[a-z]+:/i.test(l) && !l.startsWith("#"));
      const missing = links.filter((l) => !existsSync(resolve(dirname(file), l.split("#")[0]!)));
      expect(missing).toEqual([]);
    });
  }

  it("rejects a v1 policy, as the migration page says", () => {
    const v1 = yamlBlocks(readFileSync(join(DOCS, "migrating-from-v1.md"), "utf8")).find((b) => /^version: 1$/m.test(b))!;
    expect(() => parsePolicy(YAML.parse(v1))).toThrow(/version/);
  });
});

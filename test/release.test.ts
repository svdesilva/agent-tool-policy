import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
// @ts-expect-error: plain ESM script with no type declarations
import { releaseProblems } from "../scripts/release-check.mjs";

const pkg = { name: "@svdesilva/agent-tool-policy", version: "0.3.0", publishConfig: { access: "public" } };
const changelog = "# Changelog\n\n## [Unreleased]\n\n## [0.3.0] - 2026-12-20\n\n### Added\n- x\n";

describe("release check", () => {
  it("passes when the tag, package.json and CHANGELOG agree", () => {
    expect(releaseProblems("v0.3.0", pkg, changelog)).toEqual([]);
    expect(releaseProblems("v1.0.0-rc.1", { ...pkg, version: "1.0.0-rc.1" }, "## [1.0.0-rc.1]\n")).toEqual([]);
  });

  it("names every mismatch", () => {
    expect(releaseProblems("0.3.0", pkg, changelog)).toEqual(['tag "0.3.0" is not v<semver>, such as v0.3.0']);
    expect(releaseProblems("v0.3.1", pkg, changelog)).toEqual([
      "tag v0.3.1 does not match package.json version 0.3.0",
      'CHANGELOG.md has no "## [0.3.1]" section',
    ]);
    expect(releaseProblems("v0.3.0", { ...pkg, publishConfig: undefined }, "## [0.3.00]")).toHaveLength(2);
  });

  it("holds for this repository's own package.json", () => {
    const own = JSON.parse(readFileSync("package.json", "utf8"));
    expect(releaseProblems(`v${own.version}`, own, readFileSync("CHANGELOG.md", "utf8"))).toEqual([]);
  });
});

describe("release workflow", () => {
  const wf = YAML.parse(readFileSync(".github/workflows/release.yml", "utf8"));
  const job = wf.jobs.publish;

  it("runs only for v* tags and only once NPM_PUBLISH is true", () => {
    expect(wf.on).toEqual({ push: { tags: ["v*"] } });
    expect(job.if).toBe("vars.NPM_PUBLISH == 'true'");
  });

  it("publishes through OIDC with no stored token", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
    expect(JSON.stringify(wf)).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN/);
  });

  it("checks the tag and runs every check before publishing", () => {
    const runs: string[] = job.steps.map((s: { run?: string }) => s.run).filter(Boolean);
    const publish = runs.findIndex((r) => r.startsWith("npm publish"));
    expect(publish).toBe(runs.length - 1);
    for (const step of ["release-check.mjs", "npm ci", "npm run typecheck", "npm test", "npm run build", "npm run policy:test"]) {
      expect(runs.slice(0, publish).some((r) => r.includes(step)), step).toBe(true);
    }
  });
});

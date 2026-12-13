/** tool-policy: validate, explain, test and diff agent tool policies. */

import { parseArgs } from "node:util";
import { Engine, type ToolCall } from "./engine.js";
import { jsonlAudit } from "./guard.js";
import { runMcpProxy } from "./mcp.js";
import { loadPolicy, PolicyError, ruleOrigins } from "./policy.js";
import { coverage, diffPolicies, loadCalls, loadCases, runCases } from "./testing.js";

const HELP = `tool-policy: decide which tools an agent may call, and prove it.

Usage
  tool-policy validate <policy.yaml>...
  tool-policy explain <policy.yaml> <tool> [--args '{"amount": 120}'] [--context '{"userId": "u1"}']
  tool-policy test <policy.yaml> <cases.yaml>
  tool-policy coverage <policy.yaml> <cases.yaml> [--strict]
  tool-policy diff <before.yaml> <after.yaml> <calls.yaml|calls.jsonl>
  tool-policy mcp-proxy --policy <policy.yaml> [--context JSON] [--audit audit.jsonl] -- <server command>...
`;

export async function main(argv: string[], out = console.log, err = console.error): Promise<number> {
  // Everything after "--" belongs to the MCP server command, flags included.
  const dash = argv.indexOf("--");
  const server = dash === -1 ? [] : argv.slice(dash + 1);
  const { values, positionals } = parseArgs({
    args: dash === -1 ? argv : argv.slice(0, dash),
    allowPositionals: true,
    options: {
      args: { type: "string" },
      context: { type: "string" },
      strict: { type: "boolean" },
      policy: { type: "string" },
      audit: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || values.help) {
    out(HELP);
    return command || values.help ? 0 : 1;
  }
  try {
    switch (command) {
      case "validate": {
        if (rest.length === 0) throw new Error("Give at least one policy file.");
        for (const path of rest) {
          const p = await loadPolicy(path);
          const origins = ruleOrigins(p);
          const merged = origins.length > 1 ? `, merged from ${[...new Set(origins.map((o) => o.file))].join(", ")}` : "";
          out(`ok  ${path}: "${p.name}", ${p.rules.length} rules, default ${p.default}${merged}`);
        }
        return 0;
      }
      case "explain": {
        const [path, tool] = rest;
        if (!path || !tool) throw new Error("Usage: tool-policy explain <policy.yaml> <tool> [--args JSON]");
        const policy = await loadPolicy(path);
        const engine = new Engine(policy);
        const call: ToolCall = {
          tool,
          args: values.args ? (JSON.parse(values.args) as Record<string, unknown>) : {},
          context: values.context ? (JSON.parse(values.context) as Record<string, unknown>) : {},
        };
        const d = engine.evaluate(call);
        const origins = ruleOrigins(policy);
        const layered = origins.length > 1;
        out(`${d.effect.toUpperCase()}  ${d.reason}`);
        for (const t of engine.trace(call)) {
          if (!t.toolMatched) continue;
          const name = t.id ? `${t.index + 1} ${t.id}` : `${t.index + 1}`;
          const conds = t.conditions.map((c) => `${c.held ? "✓" : "✗"} ${c.path} = ${JSON.stringify(c.value)}`).join("  ");
          const from = layered ? `  [${policy.ruleSources![t.index]}]` : "";
          out(`  ${t.matched ? "→" : " "} rule ${name}${conds ? `  ${conds}` : ""}${from}`);
          if (t.matched) break;
        }
        if (layered) {
          out("\nRule order after extends:");
          for (const o of origins) out(`  ${o.from === o.to ? `rule ${o.from + 1}` : `rules ${o.from + 1}-${o.to + 1}`}  ${o.file}`);
        }
        return 0;
      }
      case "test": {
        const [policyPath, casesPath] = rest;
        if (!policyPath || !casesPath) throw new Error("Usage: tool-policy test <policy.yaml> <cases.yaml>");
        const results = runCases(await loadPolicy(policyPath), await loadCases(casesPath));
        for (const r of results) {
          out(`${r.passed ? "pass" : "FAIL"}  ${r.name}`);
          if (!r.passed) {
            out(`      expected ${r.expected}; got ${r.actual.effect}${r.actual.rule?.id ? `, rule ${r.actual.rule.id}` : ""}, via ${r.actual.source}`);
          }
        }
        const failed = results.filter((r) => !r.passed).length;
        out(`\n${results.length - failed} passed, ${failed} failed`);
        return failed ? 1 : 0;
      }
      case "coverage": {
        const [policyPath, casesPath] = rest;
        if (!policyPath || !casesPath) throw new Error("Usage: tool-policy coverage <policy.yaml> <cases.yaml> [--strict]");
        const policy = await loadPolicy(policyPath);
        const cases = await loadCases(casesPath);
        const cov = coverage(policy, cases);
        const reached = cov.rules.length - cov.unreached.length;
        out(`${reached} of ${cov.rules.length} rules reached by ${cases.length} cases`);
        for (const r of cov.rules) {
          const name = r.id ? `${r.index + 1} ${r.id}` : `${r.index + 1}`;
          out(`  ${r.cases.length ? "✓" : "✗"} rule ${name}${r.cases.length ? `  (${r.cases.length} ${r.cases.length === 1 ? "case" : "cases"})` : "  no case reaches it"}`);
        }
        if (cov.defaultOnly.length) {
          out(`\nTools decided only by the default (${policy.default}):`);
          for (const t of cov.defaultOnly) out(`  ${t.tool}  (${t.cases.join("; ")})`);
        }
        return values.strict && cov.unreached.length ? 1 : 0;
      }
      case "diff": {
        const [beforePath, afterPath, callsPath] = rest;
        if (!beforePath || !afterPath || !callsPath) throw new Error("Usage: tool-policy diff <before.yaml> <after.yaml> <calls>");
        const calls = await loadCalls(callsPath);
        const changes = diffPolicies(await loadPolicy(beforePath), await loadPolicy(afterPath), calls);
        if (changes.length === 0) {
          out(`No decision changes across ${calls.length} calls.`);
          return 0;
        }
        out(`${changes.length} of ${calls.length} calls change:\n`);
        out("| Tool | Arguments | Context | Before | After |");
        out("|---|---|---|---|---|");
        for (const c of changes) {
          const ctx = c.call.context && Object.keys(c.call.context).length ? `\`${JSON.stringify(c.call.context)}\`` : "";
          out(`| \`${c.call.tool}\` | \`${JSON.stringify(c.call.args ?? {})}\` | ${ctx} | ${c.before.effect} | **${c.after.effect}** |`);
        }
        return 0;
      }
      case "mcp-proxy": {
        const [command, ...args] = server;
        if (!values.policy || !command) throw new Error("Usage: tool-policy mcp-proxy --policy <policy.yaml> -- <server command>...");
        // stdout carries the MCP protocol, so nothing else may be printed there.
        const engine = new Engine(await loadPolicy(values.policy));
        return await runMcpProxy(engine, command, args, {
          ...(values.context ? { context: JSON.parse(values.context) as Record<string, unknown> } : {}),
          ...(values.audit ? { audit: jsonlAudit(values.audit) } : {}),
        });
      }
      default:
        err(`Unknown command ${command}.\n${HELP}`);
        return 1;
    }
  } catch (e) {
    err(e instanceof PolicyError ? e.message : `tool-policy: ${(e as Error).message}`);
    return 1;
  }
}

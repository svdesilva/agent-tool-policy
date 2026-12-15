# Changelog

## [Unreleased]

### Added
- `tool-policy coverage <policy> <cases> [--strict]`: which rules a test suite reaches, which it never does, and which tools are decided only by the default. `--strict` exits 1 on an unreached rule. `coverage()` is exported for programmatic use.
- A coding-agent test case for `write-workspace`, the one example rule no case reached; `npm run policy:test` now checks coverage of both example policies.
- `CounterStore` interface for rate-limit windows and session budgets, with `MemoryStore` as the default (`new Engine(policy, { store })`).
- `RedisStore` in the optional `@svdesilva/agent-tool-policy/redis` subpath export, so limits and budgets hold across processes. It takes a raw command function, so it works with node-redis or ioredis and adds no dependency.
- `Engine.decideAsync` and `Engine.evaluateAsync` for asynchronous stores.
- `extends:` layers a policy on one or more base files (resolved relative to it, recursively). Base rules come first, so a baseline `deny` cannot be loosened; the smallest session budget applies and audit redactions are combined. Cycles, a file extended twice and duplicate rule ids across files are errors. `tool-policy explain` marks the file each rule came from and prints the merged rule order; `validate` lists the merged files. `ruleOrigins()` and `Policy.ruleSources` expose the same for programmatic use. Example in `examples/extends/`.
- `tool-policy mcp-proxy --policy p.yaml -- <server command>`: enforces a policy in front of any stdio MCP server. Refused `tools/call` requests never reach the server and come back as `isError` tool results with the policy's reason; `--context` and `--audit` set call context and write JSONL audit records. `runMcpProxy()` and `McpPolicyFilter` are exported, with an `onApprove` hook for `approve` rules.

- Docs in `docs/`: a rule reference, a cookbook (refund limits, a coding agent, data access) with test cases for each recipe, and migration notes from v1. A test parses every policy in the docs, runs every block of cases against it, requires each recipe's cases to reach every rule, and checks relative links.
- `parseCases()` validates test cases that are already parsed, for checking cases kept outside a file.

### Changed
- `guard()` now decides through `decideAsync`, so it works with any store.
- `Engine.reset()` returns the store's `clear()` result, a promise for asynchronous stores.

## [0.2.0] - 2026-12-09

A rewrite from a schema validator into a runtime policy engine.

### Added
- Policy format v2: ordered `allow` / `deny` / `approve` rules with tool globs, argument and context conditions, per-rule rate limits (session, user or global), session budgets, and audit redaction.
- `Engine` with `decide`, `evaluate` and `trace`; `guard()` to enforce a policy around tool functions with an approval hook and audit records; `ToolDeniedError.toToolResult()` for the model.
- `tool-policy` CLI: `validate`, `explain`, `test` (YAML test cases) and `diff` (decision changes between two policies as a Markdown table).
- Example policies for a support agent and a coding agent, each with a test suite; an agent-loop example.
- CI runs the policy suites and posts a decision diff on pull requests that change a policy.

### Changed
- Policies are strict: unknown keys, invalid regexes and condition paths outside `args.` and `context.` are errors.

### Removed
- Policy format v1 (`defaults.denyToolNameRegex`, `requiresApproval`). Move each tool to a rule; denied patterns become `deny` rules.

# Changelog

## [Unreleased]

### Added
- `tool-policy coverage <policy> <cases> [--strict]`: which rules a test suite reaches, which it never does, and which tools are decided only by the default. `--strict` exits 1 on an unreached rule. `coverage()` is exported for programmatic use.
- A coding-agent test case for `write-workspace`, the one example rule no case reached; `npm run policy:test` now checks coverage of both example policies.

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

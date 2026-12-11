# Backlog

One pull request per item, in order, each with tests, docs and a CHANGELOG entry.

- [x] 01 cli/coverage: `tool-policy coverage <policy> <cases>` lists rules no case reaches and tools matched only by the default.
- [ ] 02 engine/store: a `CounterStore` interface for limits and budgets, the in-memory store as default, and a Redis store in an optional subpath export.
- [ ] 01 cli/coverage: `tool-policy coverage <policy> <cases>` lists rules no case reaches and tools matched only by the default.
- [x] 02 engine/store: a `CounterStore` interface for limits and budgets, the in-memory store as default, and a Redis store in an optional subpath export.
- [ ] 03 policy/includes: `extends:` to layer a team policy on an org baseline, with the merged rule order shown by `explain`.
- [ ] 04 mcp/proxy: `tool-policy mcp-proxy --policy p.yaml -- <server command>` that enforces a policy in front of any stdio MCP server.
- [ ] 05 guard/approvals: a Slack approval helper (interactive message, timeout, audit of who approved).
- [ ] 06 docs/site: a short docs site with the rule reference, cookbook (refund limits, coding agents, data access) and migration notes from v1.
- [ ] 07 ci/npm-publish: publish `@svdesilva/agent-tool-policy` with npm trusted publishing on `v*` tags, gated on a repository variable.
- [ ] 08 release/v0.3.0: version bump, CHANGELOG, release notes.

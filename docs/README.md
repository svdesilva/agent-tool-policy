# agent-tool-policy docs

Short pages for writing, testing and reviewing tool policies. The [project README](../README.md) covers installation, `guard()`, shared counter stores, `extends` and the MCP proxy.

| Page | Read it when |
|---|---|
| [Rule reference](rules.md) | You are writing or reviewing a policy and need the exact meaning of a key or operator. |
| [Cookbook](cookbook.md) | You want a starting point: refund limits, a coding agent, data access. Each recipe comes with test cases. |
| [Migrating from v1](migrating-from-v1.md) | You have a `version: 1` policy from agent-tool-policy 0.1. |

## How a call is decided

1. Rules are checked top to bottom. A rule matches when one of its `tool` patterns matches the tool name **and** every `when` condition holds.
2. The first matching rule decides. If it is `deny`, the call is refused.
3. If it is `allow` or `approve`, the rule's rate limit is checked, then the session budget. Either can still refuse the call.
4. If no rule matches, the policy `default` applies (`deny` unless you say otherwise).

Every decision carries a `source` (`rule`, `default`, `rate_limit` or `budget`) and a `reason` that is safe to show to the model.

## Checked examples

Every YAML policy and every block of test cases in these pages is parsed and run by `test/docs.test.ts`, and relative links are checked, so the examples cannot drift from the code.

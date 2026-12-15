# Migrating from v1

Version 0.1 shipped a `version: 1` format and a validator; it described policy but enforced nothing. From 0.2 on, policies are `version: 2` and are enforced at runtime, and version 1 files fail validation. There is no automatic converter: a v1 file is short, and rewriting it by hand is the moment to decide what each tool should really be allowed to do.

## A v1 file

```yaml
version: 1
metadata:
  name: default-example
  owner: platform
defaults:
  denyToolNameRegex:
    - "^filesystem\\.delete"
    - "^shell\\."
tools:
  - name: crm.lookupAccount
    requiresApproval: false
    rateLimitPerMinute: 120
  - name: billing.issueRefund
    requiresApproval: true
    approverRoles:
      - billing-admin
escalation:
  onPolicyDeny: handoff.humanReview
  onRateLimit: respond.retryAfter
```

## The same policy in v2

```yaml
version: 2
name: default-example
description: Owned by platform.
default: deny

rules:
  - id: no-delete
    tool: "filesystem.delete*"
    effect: deny

  - id: no-shell
    tool: "shell.*"
    effect: deny

  - id: crm-lookup
    tool: crm.lookupAccount
    effect: allow
    limit: { calls: 120, per: 1m }

  - id: refunds
    tool: billing.issueRefund
    effect: approve
    approvers: [billing-admin]
```

```yaml
cases:
  - name: lookups are allowed
    call: { tool: crm.lookupAccount, args: { accountId: acc_1 } }
    expect: allow
    rule: crm-lookup

  - name: the 121st lookup in a minute is rate limited
    call: { tool: crm.lookupAccount }
    repeat: 121
    expect: deny
    source: rate_limit

  - name: refunds need a billing admin
    call: { tool: billing.issueRefund, args: { amount: 30 } }
    expect: approve
    rule: refunds

  - name: deleting files is denied
    call: { tool: filesystem.deleteFile, args: { path: ./notes.txt } }
    expect: deny
    rule: no-delete

  - name: shell commands are denied
    call: { tool: shell.run, args: { command: ls } }
    expect: deny
    rule: no-shell

  - name: tools v1 did not list are denied too
    call: { tool: calendar.createEvent }
    expect: deny
    source: default
```

## Key by key

| v1 | v2 |
|---|---|
| `version: 1` | `version: 2` |
| `metadata.name` | `name` |
| `metadata.owner` | No field. Put it in `description`, a comment, or a CODEOWNERS entry for the file. |
| `defaults.denyToolNameRegex` | One `deny` rule per pattern, placed first. Tool patterns are globs, not regular expressions: `^shell\.` becomes `shell.*`. A v1 regex that matched anywhere in the name, such as `delete`, becomes `*delete*`. |
| `tools[].name` with `requiresApproval: false` | A rule with `effect: allow`. |
| `tools[].name` with `requiresApproval: true` | A rule with `effect: approve`. |
| `tools[].approverRoles` | `approvers` on the approve rule. |
| `tools[].rateLimitPerMinute: n` | `limit: { calls: n, per: 1m }`. Add `scope: user` or `scope: global` if per-session counting is not what you meant. |
| `escalation.onPolicyDeny` | Code, not policy: catch `ToolDeniedError` and route it, or return `err.toToolResult()` to the model. |
| `escalation.onRateLimit` | Code: a rate-limited decision has `source: rate_limit` and `retryAfterMs`. |

## Behaviour that changed

- **Unlisted tools.** v1 had no notion of a default; v2 denies any tool no rule matches unless you set `default`. If an agent relied on unlisted tools, list them.
- **Conditions.** v2 rules can look at arguments and context (`when: { args.amount: { lte: 200 } }`). Split a v1 tool entry into several rules when the right answer depends on the input. See the [cookbook](cookbook.md).
- **Strictness.** Unknown keys are errors in v2. Remove any extra keys v1 tolerated.
- **Validation.** Replace `npx tsx src/validate.ts policy.yaml` with `tool-policy validate policy.yaml`, and add a test file run by `tool-policy test` so the rewrite is checked.

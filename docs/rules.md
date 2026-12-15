# Rule reference

A policy is a YAML file. Unknown keys are errors everywhere, so a typo fails validation instead of silently widening access. Check a file with `tool-policy validate <policy.yaml>`.

```yaml
version: 2
name: reference-example
description: Every top-level key, once.
default: deny

rules:
  - id: lookups
    tool: ["crm.lookup*", "orders.get*"]
    effect: allow
    limit: { calls: 60, per: 1m, scope: user }

  - id: refund
    tool: billing.issueRefund
    effect: approve
    approvers: [support-lead]
    when:
      args.amount: { gt: 0, lte: 200 }
    reason: Refunds need a support lead.

budget:
  maxCallsPerSession: 100
audit:
  redact: [args.card]
```

## Top-level keys

| Key | Required | Meaning |
|---|---|---|
| `version` | yes | Always `2`. Version 1 files are rejected; see [Migrating from v1](migrating-from-v1.md). |
| `name` | yes | Shown by the CLI. |
| `description` | no | Free text. |
| `extends` | no | A file or list of files to layer this policy on, relative to this file. Their rules come first. Read such a policy with `loadPolicy(path)`; `parsePolicy` refuses it. Details in the [README](../README.md#layer-a-team-policy-on-an-org-baseline). |
| `default` | no | Effect for calls no rule matches: `deny` (the default), `allow` or `approve`. |
| `rules` | yes, unless `extends` is set | Ordered list of rules. The first match decides. |
| `budget.maxCallsPerSession` | no | Positive integer. Once a session has made this many allowed or approval-bound calls, every further call is refused with source `budget`. |
| `audit.redact` | no | Argument paths, such as `args.customer.email`, replaced with `"[redacted]"` in audit records written by `guard()` and the MCP proxy. |

## Rule keys

| Key | Required | Meaning |
|---|---|---|
| `id` | no, but recommended | Letters, digits, `_`, `.` and `-`, starting with a letter or digit. Test cases, `coverage` and `explain` refer to rules by id. Ids must be unique across an `extends` chain. |
| `tool` | yes | A pattern or a list of patterns. `*` matches any run of characters; everything else is literal and case-sensitive. `crm.*` matches `crm.lookup` and `crm.a.b`, not `crm`. The whole name must match. |
| `effect` | yes | `allow` runs the call. `deny` refuses it. `approve` asks a human through your `onApprove` hook; without one, the call is refused. |
| `when` | no | Map of path to condition. Every condition must hold for the rule to match. |
| `reason` | no | Text returned with the decision. Write it for the model: say what to do instead. |
| `approvers` | no | Names passed to `onApprove` in `decision.approvers`. Only on `approve` rules. |
| `limit` | no | `{ calls, per, scope }`. Not allowed on `deny` rules. |

### Paths

Condition paths start with `args.` (the tool input) or `context.` (what your code passes as call context: `sessionId`, `userId`, `roles` or any other key), followed by one or more keys made of letters, digits, `_` and `-`. Nested objects are read key by key; a missing key reads as absent. Array indexes are not supported.

### Conditions

A condition is either a bare value, which means `eq`, or an object of one or more operators that must all hold.

| Operator | Holds when |
|---|---|
| `eq: v` | The value equals `v`. Objects and arrays are compared by content. |
| `ne: v` | The value does not equal `v`. An absent value is not equal to anything. |
| `in: [a, b]` | The value equals one of the items. |
| `notIn: [a, b]` | The value equals none of the items. An absent value passes. |
| `lt`, `lte`, `gt`, `gte` | The value is a number and compares as stated. Strings and absent values never pass. |
| `matches: "re"` | The value is a string and the JavaScript regular expression matches anywhere in it. Anchor with `^` and `$` when you mean the whole string. Invalid patterns are validation errors. |
| `contains: v` | The value is a string containing the string `v`, or an array with an item equal to `v`. |
| `exists: true` | The value is present (it may be `null`). `exists: false` holds only when it is absent. |

Since absent values pass `ne` and `notIn`, pair them with `exists: true` when the argument must be present, as in `{ exists: true, notIn: [prod] }`.

### Limits

| Key | Meaning |
|---|---|
| `calls` | Positive integer: how many calls the window holds. |
| `per` | Window length: milliseconds as a number, or a duration string with `ms`, `s`, `m`, `h` or `d`, such as `30s` or `1h`. |
| `scope` | `session` (the default) counts per `context.sessionId`; `user` per `context.userId`; `global` across every call to the rule. Calls with no session id share the session `default`; calls with no user id share the user `anonymous`. |

The window slides: a call is refused when `calls` calls already happened in the last `per`, and the decision's `retryAfterMs` says when the oldest of them leaves the window. Calls are counted when they are allowed or sent for approval, not when they are refused. Each rule keeps its own window.

## Decisions

| `source` | When |
|---|---|
| `rule` | A rule matched and nothing else refused the call. `rule.index` and `rule.id` say which one. |
| `default` | No rule matched. |
| `rate_limit` | The matching rule's limit is used up. The effect is `deny`, with `retryAfterMs`. |
| `budget` | The session budget is used up. The effect is `deny`. |

## Test cases

A test file is a list of calls with the decision each must get. Run it with `tool-policy test <policy.yaml> <cases.yaml>`, and check that every rule is exercised with `tool-policy coverage --strict`. Each case runs against a fresh engine. These cases run against the policy at the top of this page:

```yaml
cases:
  - name: lookups are allowed
    call: { tool: crm.lookupAccount, args: { accountId: acc_1 }, context: { userId: u1 } }
    expect: allow
    rule: lookups

  - name: the 61st lookup in a minute is rate limited
    call: { tool: orders.getStatus, context: { userId: u1 } }
    repeat: 61
    expect: deny
    source: rate_limit

  - name: a refund waits for a support lead
    call: { tool: billing.issueRefund, args: { amount: 40 } }
    expect: approve
    rule: refund

  - name: a refund of zero matches no rule
    call: { tool: billing.issueRefund, args: { amount: 0 } }
    expect: deny
    source: default
```

| Key | Meaning |
|---|---|
| `name` | Shown in the output. |
| `call` | `{ tool, args, context }`. |
| `expect` | `allow`, `deny` or `approve`. |
| `rule` | Optional: the id of the rule that must decide. |
| `source` | Optional: `rule`, `default`, `rate_limit` or `budget`. |
| `repeat` | Optional: make the call this many times; the expectation applies to the last one. |

# agent-tool-policy

**Decide which tools an AI agent may call, and prove it in code review.**

Giving an agent tools is easy. Deciding *which calls, with which arguments, how often, and when a human must say yes* is the product problem, and it usually ends up as a sentence in a system prompt. A prompt is a request, not a guarantee. This library moves that decision into a small policy file that is enforced at runtime, unit-tested like code and diffed in pull requests.

```yaml
version: 2
name: support-agent
default: deny                      # tools nobody listed are refused

rules:
  - id: reads
    tool: ["crm.lookup*", "orders.get*", "kb.search"]
    effect: allow
    limit: { calls: 60, per: 1m }

  - id: refund-small
    tool: billing.issueRefund
    effect: approve                # a human must say yes
    approvers: [support-lead]
    when:
      args.amount: { gt: 0, lte: 200 }
      args.currency: { in: [USD, EUR, GBP] }

  - id: refund-large
    tool: billing.issueRefund
    effect: deny
    reason: Refunds over 200, or in other currencies, go through the finance queue.

budget:
  maxCallsPerSession: 100
audit:
  redact: [args.card, args.customer.email]
```

The first rule whose tool pattern and `when` conditions match decides the call, like a firewall. Full example: [`policies/support-agent.yaml`](policies/support-agent.yaml).

## What you get

- **Runtime enforcement** with `guard()`: wrap your tool functions once; denied calls never run, approve calls wait for your `onApprove` hook, and refusals come back as text the model can read and recover from.
- **Argument conditions** on `args.*` and `context.*`: `eq`, `ne`, `in`, `notIn`, `lt`, `lte`, `gt`, `gte`, `matches`, `contains`, `exists`.
- **Rate limits** per session, per user or global, with a sliding window and a `retryAfterMs` the agent can act on. **Session budgets** cap total calls whatever the rules say. Counters live in memory or in a shared store such as Redis.
- **Audit records** for every call, with sensitive argument paths redacted.
- **Policy tests**: YAML cases that pin the decision, the rule and the reason. Run them in CI.
- **Policy diffs**: run two versions of a policy over a set of real or sample calls and get a Markdown table of every decision that changes. Paste it in the PR.
- **Strict validation**: unknown keys, bad regexes and paths that cannot match are errors, so a typo never silently widens access.

## Use it

```ts
import { Engine, guard, jsonlAudit, loadPolicy, ToolDeniedError } from "@svdesilva/agent-tool-policy";

const engine = new Engine(await loadPolicy("policies/support-agent.yaml"));
const tools = guard(engine, { "crm.lookupAccount": lookupAccount, "billing.issueRefund": issueRefund }, {
  context: () => ({ sessionId, userId }),
  onApprove: (call, decision) => askAHuman(call, decision),              // resolve true to run it; Slack helper below
  audit: jsonlAudit("audit.jsonl"),
});

// inside your agent loop, for each tool request from the model
try {
  result = JSON.stringify(await tools[name](input));
} catch (err) {
  if (err instanceof ToolDeniedError) result = err.toToolResult();      // "Tool call refused by policy: ..."
  else throw err;
}
```

It does not care which model or framework produced the call: Anthropic `tool_use`, OpenAI function calls and MCP tool requests all reduce to a name and an input. See [`examples/agent-loop.ts`](examples/agent-loop.ts).

### Ask for approval in Slack

`approve` rules need a human. The Slack helper ships as an optional subpath with no Slack SDK dependency: it posts an interactive message with **Approve** and **Deny** buttons, waits for a click or a timeout, then updates the message with the outcome.

```ts
import { slackApprover } from "@svdesilva/agent-tool-policy/slack";

const slack = slackApprover({
  token: process.env.SLACK_BOT_TOKEN!,               // bot token with chat:write
  signingSecret: process.env.SLACK_SIGNING_SECRET!,  // verifies button clicks
  channel: "C0123456789",
  approvers: { "support-lead": ["U0AAAAAAA", "U0BBBBBBB"] }, // rule approver role -> Slack user ids
  timeoutMs: 5 * 60_000,                             // default; no answer means no
  redact: engine.policy.audit?.redact,               // hide the same argument paths as the audit log
});
const tools = guard(engine, myTools, { onApprove: slack.onApprove, audit: jsonlAudit("audit.jsonl") });

// at your Slack app's interactivity request URL; pass the raw, unparsed body
const { status, body } = await slack.handleRequest(rawBody, req.headers);
```

When a rule's approver role is mapped, only those users can answer; anyone else gets an ephemeral "not an approver" reply and the request stays open. Unmapped roles mean anyone in the channel can answer. A timeout, a failed Slack call or `slack.close()` refuses the call, so it fails closed. Using Socket Mode or Bolt instead of an HTTP endpoint? Pass the verified `block_actions` payload to `slack.handleAction(payload)`.

Each audit record for an `approve` decision says who answered: `approved`, `approver` (the Slack user id) and `approvalNote` (for example `Approved in Slack by lee`, or `No answer in Slack within 5 minutes`). Your own hooks get the same fields by resolving `{ approved, by, note }` instead of a boolean.

### Share limits across processes

Rate limits and budgets live in a `CounterStore`. The default keeps them in memory, which is right for a single process. When several workers serve the same agents, give every engine the same shared store. The Redis store ships as an optional subpath and needs no Redis client dependency: pass a function that sends one command.

```ts
import { RedisStore } from "@svdesilva/agent-tool-policy/redis";

const store = new RedisStore({
  command: (args) => client.sendCommand(args),               // node-redis; with ioredis: ([c, ...a]) => redis.call(c!, ...a)
  prefix: "tool-policy:",                                     // default
  budgetTtlMs: 24 * 3_600_000,                                // optional: let idle session budgets expire
});
const engine = new Engine(policy, { store });
await engine.decideAsync(call);                               // guard() already does this
```

A shared store is asynchronous, so use `decideAsync` and `evaluateAsync` with it; `decide` and `evaluate` throw a clear error if the store returns a promise. Reading a window and recording a call are separate round trips, so under heavy concurrency a limit can be exceeded by the number of calls in flight. To use another backend, implement the five methods of `CounterStore` (`recent`, `push`, `get`, `incr`, `clear`).

### Layer a team policy on an org baseline

A policy can `extends:` one or more other files, resolved relative to it. The bases' rules come first, in the order listed, then the file's own rules. Since the first match wins, a baseline `deny` cannot be loosened by a team policy that extends it.

```yaml
# examples/extends/data-team.yaml
version: 2
name: data-team-agent
extends: ./org-baseline.yaml      # or a list: [../org.yaml, ../security.yaml]

rules:
  - id: warehouse-reads
    tool: ["warehouse.query", "fs.read"]
    effect: allow
```

`name`, `description` and `default` come from the extending file (`default` is `deny` unless it says otherwise). The session budget is the smallest one set anywhere in the chain, and audit redaction paths are combined. Bases can extend other files; cycles, a file extended twice in one chain, and a rule id defined in two files are errors. `extends` names files, so use `loadPolicy(path)` rather than `parsePolicy`.

`explain` shows which file each rule came from and the merged order:

```console
$ tool-policy explain examples/extends/data-team.yaml fs.read --args '{"path":"./.env"}'
DENY  Secrets and keys are off limits to every agent.
  → rule 1 no-secrets  ✓ args.path = "./.env"  [examples/extends/org-baseline.yaml]

Rule order after extends:
  rules 1-2  examples/extends/org-baseline.yaml
  rules 3-4  examples/extends/data-team.yaml
```

### Put a policy in front of an MCP server

`tool-policy mcp-proxy` enforces a policy in front of any stdio MCP server without changing the server or the client. Point the client at the proxy and put the server's own command after `--`:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@svdesilva/agent-tool-policy", "mcp-proxy", "--policy", "policies/coding-agent.yaml",
               "--audit", "audit.jsonl", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
```

Every message passes through unchanged except `tools/call`. An allowed call goes on to the server; a refused one never reaches it, and the client gets a tool result with `isError: true` and the policy's reason (`Tool call refused by policy: ...`), so the model can change course. The CLI has no approval channel, so `approve` rules refuse the call; use `runMcpProxy(engine, command, args, { onApprove })` from code to ask a human. Each proxy run is one session for budgets and session-scoped limits; pass `--context '{"userId":"u1"}'` for user-scoped limits. `--audit` appends one JSON line per tool call, with `executed` meaning the call was forwarded. JSON-RPC batches that contain a `tools/call` are refused rather than checked one by one.

## Review a policy change

```console
$ tool-policy test policies/support-agent.yaml policies/support-agent.test.yaml
pass  account lookups are allowed
pass  a small refund waits for a human
pass  a large refund is refused outright
...
pass  the sixth email in an hour from the same user is rate limited
10 passed, 0 failed

$ tool-policy coverage policies/support-agent.yaml policies/support-agent.test.yaml
5 of 5 rules reached by 10 cases
  ✓ rule 1 reads  (1 case)
  ✓ rule 2 refund-small  (1 case)
  ✓ rule 3 refund-large  (3 cases)
  ✓ rule 4 email-customer  (2 cases)
  ✓ rule 5 no-infra  (1 case)

Tools decided only by the default (deny):
  calendar.createEvent  (tools nobody listed are denied)

$ tool-policy explain policies/support-agent.yaml billing.issueRefund --args '{"amount":900,"currency":"USD"}'
DENY  Refunds over 200, or in other currencies, go through the finance queue.
    rule 2 refund-small  ✗ args.amount = 900  ✓ args.currency = "USD"
  → rule 3 refund-large

$ tool-policy diff policies/support-agent.yaml examples/support-agent.proposed.yaml examples/calls.jsonl
2 of 8 calls change:
```

| Tool | Arguments | Context | Before | After |
|---|---|---|---|---|
| `billing.issueRefund` | `{"amount":350,"currency":"EUR"}` |  | deny | **approve** |
| `calendar.createEvent` | `{"title":"Onboarding call"}` | `{"roles":["scheduler"]}` | deny | **allow** |

`coverage` credits each case to the first rule that matches its call (rate limits and budgets do not change that), lists rules no case reaches, and lists tools whose every case falls through to the policy default. With `--strict` it exits 1 when any rule is unreached, so a new rule cannot land without a test.

This repository's CI runs the diff on every pull request that touches `policies/` and writes the table to the job summary, so reviewers see behaviour changes rather than YAML changes.

## Design choices

| Choice | Why | Cost |
|---|---|---|
| First match wins, default deny | Predictable, reviewable, same mental model as firewalls and IAM | Rule order matters; tests catch mistakes |
| YAML in the repo, not a service | Changes go through review and history; no new infrastructure | No live editing; ship a deploy to change policy |
| Conditions on arguments, not just tool names | "Refunds" is too coarse; "refunds over 200" is the real rule | Policies need to know argument shapes |
| `approve` as a first-class effect | Human-in-the-loop is a decision outcome, not an afterthought | You provide the approval channel (a Slack helper is included) |
| In-memory counters by default, pluggable `CounterStore` | Zero infrastructure for single-process agents; Redis when you scale out | Shared stores are async and check-then-record, so limits are approximate under heavy concurrency |

## Not in scope

Prompt-injection detection, output filtering, and content moderation. This library governs **actions**; pair it with an evaluation suite such as [celesta](https://github.com/svdesilva/celesta) for output quality.

## Development

```bash
npm install
npm test             # vitest
npm run typecheck
npm run policy:test  # the example policy suites
```

## Roadmap

1. A docs site with a rule reference and cookbook.

## License

MIT

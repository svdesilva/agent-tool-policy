/**
 * Wiring a policy into an agent loop. The model proposes tool calls; the guard decides,
 * asks a human when the policy says so, and turns refusals into tool results the model
 * can read and recover from. Works the same for Anthropic tool_use blocks, OpenAI
 * function calls or MCP tool requests: all that changes is how you read name and input.
 */
import { Engine, guard, jsonlAudit, loadPolicy, ToolDeniedError } from "../src/index.js";

const engine = new Engine(await loadPolicy("policies/support-agent.yaml"));

const tools = guard(
  engine,
  {
    "crm.lookupAccount": async (args: { accountId: string }) => ({ id: args.accountId, plan: "Pro" }),
    "billing.issueRefund": async (args: { amount: number; currency: string }) => ({ refunded: args.amount }),
  },
  {
    context: { sessionId: "session-1", userId: "agent-7" },
    // Replace with a Slack button, a ticket, or a CLI prompt.
    onApprove: async (call, decision) => {
      console.log(`approval needed from ${decision.approvers?.join(", ")}: ${call.tool} ${JSON.stringify(call.args)}`);
      return true;
    },
    audit: jsonlAudit("audit.jsonl"),
  },
);

/** What your loop does with each tool request from the model. */
async function runToolCall(name: string, input: Record<string, unknown>): Promise<string> {
  const tool = tools[name as keyof typeof tools] as ((a: unknown) => Promise<unknown>) | undefined;
  if (!tool) return `Unknown tool ${name}.`;
  try {
    return JSON.stringify(await tool(input));
  } catch (err) {
    if (err instanceof ToolDeniedError) return err.toToolResult();
    throw err;
  }
}

console.log(await runToolCall("crm.lookupAccount", { accountId: "acc_42" }));
console.log(await runToolCall("billing.issueRefund", { amount: 120, currency: "USD" }));
console.log(await runToolCall("billing.issueRefund", { amount: 900, currency: "USD" }));

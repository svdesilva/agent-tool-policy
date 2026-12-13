/**
 * Enforce a policy in front of any stdio MCP server.
 *
 * The proxy sits between an MCP client and a server it starts as a child process.
 * Every message passes through unchanged except `tools/call` requests: those are
 * decided against the policy first. Allowed calls go on to the server; refused
 * ones never reach it, and the client gets a tool result with `isError: true`
 * and the policy's reason, so the model can read it and change course.
 *
 * ```console
 * tool-policy mcp-proxy --policy policies/coding-agent.yaml -- npx -y @modelcontextprotocol/server-filesystem .
 * ```
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { CallContext, Decision, Engine, ToolCall } from "./engine.js";
import { type AuditRecord, redact } from "./guard.js";

export interface McpProxyOptions {
  /** Context for every call. A random `sessionId` is added unless one is given, so budgets cover one proxy run. */
  context?: CallContext;
  /** Ask a human. Resolve true to forward the call. Without it, approve decisions are refused. */
  onApprove?: (call: ToolCall, decision: Decision) => boolean | Promise<boolean>;
  /** Receives one record per `tools/call`; `executed` means the call was forwarded to the server. */
  audit?: (record: AuditRecord) => void;
}

/** What to do with one line from the client: send it on to the server, or answer the client directly. */
export type FilterResult = { forward: string } | { reply: string };

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown; arguments?: unknown };
}

/** The decision half of the proxy, without any processes: one client line in, one action out. */
export class McpPolicyFilter {
  readonly context: CallContext;

  constructor(
    readonly engine: Engine,
    private readonly opts: McpProxyOptions = {},
  ) {
    this.context = { sessionId: randomUUID(), ...opts.context };
  }

  async fromClient(line: string): Promise<FilterResult> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return { forward: line }; // not ours to judge; the server will reject it
    }
    if (Array.isArray(message)) {
      // JSON-RPC batches: refuse any that would smuggle a tool call past the policy.
      if (message.some(isToolCall)) {
        return { reply: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "tool-policy mcp-proxy does not accept tools/call inside a batch." } }) };
      }
      return { forward: line };
    }
    if (!isToolCall(message)) return { forward: line };

    const name = message.params?.name;
    const rawArgs = message.params?.arguments;
    if (typeof name !== "string") return { forward: line }; // malformed; let the server answer
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
    const call: ToolCall = { tool: name, args, context: this.context };
    const decision = await this.engine.decideAsync(call);

    let approved: boolean | undefined;
    let refusal: string | undefined;
    if (decision.effect === "deny") {
      refusal = decision.reason + (decision.retryAfterMs ? ` Retry after ${Math.ceil(decision.retryAfterMs / 1000)}s.` : "");
    } else if (decision.effect === "approve") {
      approved = this.opts.onApprove ? await this.opts.onApprove(call, decision) : false;
      if (!approved) refusal = this.opts.onApprove ? `${name} was not approved.` : `${name} needs approval and no approver is configured.`;
    }

    this.opts.audit?.({
      time: new Date().toISOString(),
      tool: name,
      args: redact(args, this.engine.policy.audit?.redact ?? []),
      sessionId: this.context.sessionId,
      userId: this.context.userId,
      decision,
      ...(approved === undefined ? {} : { approved }),
      executed: refusal === undefined,
    });

    if (refusal === undefined) return { forward: line };
    return {
      reply: JSON.stringify({
        jsonrpc: "2.0",
        id: message.id ?? null,
        result: { content: [{ type: "text", text: `Tool call refused by policy: ${refusal}` }], isError: true },
      }),
    };
  }
}

export interface McpProxyIo {
  stdin: Readable;
  stdout: Writable;
}

/**
 * Start `command` as an MCP server and relay newline-delimited JSON-RPC between it and
 * `io` (the process's own stdin and stdout by default), deciding every `tools/call`.
 * Resolves with the server's exit code. The server's stderr is passed through.
 */
export function runMcpProxy(
  engine: Engine,
  command: string,
  args: string[],
  opts: McpProxyOptions = {},
  io: McpProxyIo = { stdin: process.stdin, stdout: process.stdout },
): Promise<number> {
  const filter = new McpPolicyFilter(engine, opts);
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const toClient = (line: string) => io.stdout.write(line + "\n");

  return new Promise((resolve, reject) => {
    const fromServer = createInterface({ input: child.stdout! });
    fromServer.on("line", toClient);

    // Lines are decided one at a time so the server sees them in the order the client sent them.
    let queue = Promise.resolve();
    const fromClient = createInterface({ input: io.stdin });
    fromClient.on("line", (line) => {
      queue = queue
        .then(() => filter.fromClient(line))
        .then((r) => {
          if ("reply" in r) toClient(r.reply);
          else if (child.stdin!.writable) child.stdin!.write(r.forward + "\n");
        })
        .catch((e: unknown) => {
          process.stderr.write(`tool-policy mcp-proxy: ${(e as Error).message}\n`);
        });
    });
    fromClient.on("close", () => {
      void queue.then(() => child.stdin!.end());
    });
    child.stdin!.on("error", () => {}); // the server exited; its exit code says why

    child.on("error", (e) => {
      fromClient.close();
      reject(new Error(`could not start ${command}: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      fromClient.close();
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}

function isToolCall(m: unknown): m is JsonRpcMessage {
  return !!m && typeof m === "object" && (m as JsonRpcMessage).method === "tools/call";
}

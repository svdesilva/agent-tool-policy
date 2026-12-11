/**
 * Enforce a policy around real tool functions, whatever agent framework calls them.
 *
 * ```ts
 * const tools = guard(engine, { "crm.lookupAccount": lookup, "billing.issueRefund": refund }, {
 *   context: () => ({ sessionId, userId }),
 *   onApprove: async (call, decision) => askInSlack(call, decision.approvers),
 *   audit: jsonlAudit("audit.jsonl"),
 * });
 * await tools["billing.issueRefund"]({ amount: 120 }); // runs only if the policy and a human agree
 * ```
 */

import { appendFileSync } from "node:fs";
import type { CallContext, Decision, Engine, ToolCall } from "./engine.js";

export interface AuditRecord {
  time: string;
  tool: string;
  args: Record<string, unknown>;
  sessionId?: string | undefined;
  userId?: string | undefined;
  decision: Decision;
  /** For approve decisions: what the approver said. */
  approved?: boolean;
  /** Whether the tool function actually ran. */
  executed: boolean;
}

export interface GuardOptions {
  /** Context for each call: session, user, roles. */
  context?: CallContext | (() => CallContext);
  /** Ask a human. Resolve true to run the tool. Without it, approve decisions are refused. */
  onApprove?: (call: ToolCall, decision: Decision) => boolean | Promise<boolean>;
  /** Receives one record per call, with redacted arguments. */
  audit?: (record: AuditRecord) => void;
}

/** Thrown when the policy refuses a call. `toToolResult()` gives text to hand back to the model. */
export class ToolDeniedError extends Error {
  constructor(
    readonly call: ToolCall,
    readonly decision: Decision,
  ) {
    super(decision.reason);
    this.name = "ToolDeniedError";
  }

  toToolResult(): string {
    const retry = this.decision.retryAfterMs ? ` Retry after ${Math.ceil(this.decision.retryAfterMs / 1000)}s.` : "";
    return `Tool call refused by policy: ${this.decision.reason}${retry}`;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTool = (...args: any[]) => unknown;

/** The guarded tools: same names and arguments, always async, may throw {@link ToolDeniedError}. */
export type Guarded<T extends Record<string, AnyTool>> = {
  [K in keyof T]: (
    args: Parameters<T[K]> extends [] ? Record<string, unknown> | void : Parameters<T[K]>[0],
  ) => Promise<Awaited<ReturnType<T[K]>>>;
};

export function guard<T extends Record<string, AnyTool>>(engine: Engine, tools: T, opts: GuardOptions = {}): Guarded<T> {
  const out: Record<string, AnyTool> = {};
  for (const [name, fn] of Object.entries(tools)) {
    out[name] = (async (args: Record<string, unknown> = {}) => {
      const context = typeof opts.context === "function" ? opts.context() : (opts.context ?? {});
      const call: ToolCall = { tool: name, args, context };
      const decision = await engine.decideAsync(call);
      const record = (extra: Pick<AuditRecord, "executed"> & { approved?: boolean }) =>
        opts.audit?.({
          time: new Date().toISOString(),
          tool: name,
          args: redact(args, engine.policy.audit?.redact ?? []),
          sessionId: context.sessionId,
          userId: context.userId,
          decision,
          ...extra,
        });

      if (decision.effect === "deny") {
        record({ executed: false });
        throw new ToolDeniedError(call, decision);
      }
      if (decision.effect === "approve") {
        const approved = opts.onApprove ? await opts.onApprove(call, decision) : false;
        if (!approved) {
          record({ executed: false, approved });
          const reason = opts.onApprove ? `${name} was not approved.` : `${name} needs approval and no approver is configured.`;
          throw new ToolDeniedError(call, { ...decision, effect: "deny", reason });
        }
        record({ executed: true, approved });
        return (fn as (a: unknown) => unknown)(args);
      }
      record({ executed: true });
      return (fn as (a: unknown) => unknown)(args);
    }) as AnyTool;
  }
  return out as Guarded<T>;
}

/** Append audit records as JSON lines. */
export function jsonlAudit(path: string): (record: AuditRecord) => void {
  return (record) => appendFileSync(path, JSON.stringify(record) + "\n");
}

/** Replace `args.x.y` paths with "[redacted]" in a copy of the arguments. */
export function redact(args: Record<string, unknown>, paths: string[]): Record<string, unknown> {
  if (paths.length === 0) return args;
  const copy = structuredClone(args);
  for (const path of paths) {
    const keys = path.replace(/^args\./, "").split(".");
    let node: unknown = copy;
    for (const key of keys.slice(0, -1)) node = node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined;
    const last = keys.at(-1)!;
    if (node && typeof node === "object" && last in node) (node as Record<string, unknown>)[last] = "[redacted]";
  }
  return copy;
}

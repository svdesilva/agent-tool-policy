import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import { type AuditRecord, guard, redact, ToolDeniedError } from "../src/guard.js";
import { loadPolicy } from "../src/policy.js";

const engine = async () => new Engine(await loadPolicy("policies/support-agent.yaml"));

describe("guard", () => {
  it("runs allowed tools and refuses denied ones with a message for the model", async () => {
    const ran: string[] = [];
    const tools = guard(await engine(), {
      "crm.lookupAccount": async (a: { accountId: string }) => ran.push(a.accountId),
      "shell.exec": async () => ran.push("shell"),
    });
    await tools["crm.lookupAccount"]({ accountId: "acc_1" });
    const err = await tools["shell.exec"]({} as never).catch((e: unknown) => e);
    expect(ran).toEqual(["acc_1"]);
    expect(err).toBeInstanceOf(ToolDeniedError);
    expect((err as ToolDeniedError).toToolResult()).toMatch(/^Tool call refused by policy: The support agent never changes/);
  });

  it("asks the approver and only runs on yes", async () => {
    const asked: string[][] = [];
    let answer = false;
    let refunds = 0;
    const tools = guard(
      await engine(),
      { "billing.issueRefund": async () => ++refunds },
      { onApprove: (_call, d) => (asked.push(d.approvers ?? []), answer) },
    );
    await expect(tools["billing.issueRefund"]({ amount: 50, currency: "USD" } as never)).rejects.toThrow(/was not approved/);
    answer = true;
    await tools["billing.issueRefund"]({ amount: 50, currency: "USD" } as never);
    expect(refunds).toBe(1);
    expect(asked).toEqual([["support-lead"], ["support-lead"]]);
  });

  it("records who answered when the approver returns an ApprovalResult", async () => {
    const records: AuditRecord[] = [];
    const tools = guard(
      await engine(),
      { "billing.issueRefund": async () => "ok" },
      { onApprove: () => ({ approved: false, by: "lead-1", note: "Over the weekly cap" }), audit: (r) => records.push(r) },
    );
    await expect(tools["billing.issueRefund"]({ amount: 50, currency: "USD" } as never)).rejects.toThrow("billing.issueRefund was not approved. Over the weekly cap.");
    expect(records[0]).toMatchObject({ approved: false, approver: "lead-1", approvalNote: "Over the weekly cap", executed: false });
  });

  it("refuses approve decisions when no approver is configured", async () => {
    const tools = guard(await engine(), { "billing.issueRefund": async () => 1 });
    await expect(tools["billing.issueRefund"]({ amount: 50, currency: "USD" } as never)).rejects.toThrow(/no approver is configured/);
  });

  it("writes a redacted audit record for every call", async () => {
    const records: AuditRecord[] = [];
    const tools = guard(
      await engine(),
      { "crm.lookupAccount": async () => "ok", "billing.issueRefund": async () => "ok" },
      { audit: (r) => records.push(r), context: { sessionId: "s1", userId: "agent-7" } },
    );
    await tools["crm.lookupAccount"]({ accountId: "a", card: "4242", customer: { email: "x@y.z", id: 1 } } as never);
    await tools["billing.issueRefund"]({ amount: 999, currency: "USD" } as never).catch(() => {});
    expect(records.map((r) => [r.tool, r.decision.effect, r.executed])).toEqual([
      ["crm.lookupAccount", "allow", true],
      ["billing.issueRefund", "deny", false],
    ]);
    expect(records[0]!.args).toEqual({ accountId: "a", card: "[redacted]", customer: { email: "[redacted]", id: 1 } });
    expect(records[0]!.sessionId).toBe("s1");
  });

  it("redact leaves the original untouched", () => {
    const args = { a: { b: 1 } };
    expect(redact(args, ["args.a.b"])).toEqual({ a: { b: "[redacted]" } });
    expect(args.a.b).toBe(1);
  });
});

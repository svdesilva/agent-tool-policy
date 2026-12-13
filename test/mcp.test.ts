import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine.js";
import type { AuditRecord } from "../src/guard.js";
import { McpPolicyFilter, runMcpProxy } from "../src/mcp.js";
import { loadPolicy } from "../src/policy.js";

const policy = await loadPolicy("policies/support-agent.yaml");
const call = (id: number, name: string, args: Record<string, unknown> = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("McpPolicyFilter", () => {
  it("forwards allowed tool calls and every other message unchanged", async () => {
    const f = new McpPolicyFilter(new Engine(policy));
    const allowed = call(1, "crm.lookupAccount", { id: "a1" });
    expect(await f.fromClient(allowed)).toEqual({ forward: allowed });
    const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(await f.fromClient(list)).toEqual({ forward: list });
    expect(await f.fromClient("not json")).toEqual({ forward: "not json" });
  });

  it("answers refused calls itself with an error result the model can read", async () => {
    const f = new McpPolicyFilter(new Engine(policy));
    const r = await f.fromClient(call(7, "billing.issueRefund", { amount: 900, currency: "USD" }));
    expect("reply" in r).toBe(true);
    const reply = JSON.parse((r as { reply: string }).reply);
    expect(reply.id).toBe(7);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toBe("Tool call refused by policy: Refunds over 200, or in other currencies, go through the finance queue.");

    const unlisted = JSON.parse(((await f.fromClient(call(8, "calendar.createEvent"))) as { reply: string }).reply);
    expect(unlisted.result.content[0].text).toContain("No rule allows calendar.createEvent");
  });

  it("refuses approve decisions without an approver, and forwards them when one approves", async () => {
    const refund = call(3, "billing.issueRefund", { amount: 50, currency: "USD" });
    const none = await new McpPolicyFilter(new Engine(policy)).fromClient(refund);
    expect((none as { reply: string }).reply).toContain("needs approval and no approver is configured");

    const asked: string[] = [];
    const yes = new McpPolicyFilter(new Engine(policy), { onApprove: (c, d) => (asked.push(`${c.tool} ${d.approvers}`), true) });
    expect(await yes.fromClient(refund)).toEqual({ forward: refund });
    expect(asked).toEqual(["billing.issueRefund support-lead"]);

    const no = await new McpPolicyFilter(new Engine(policy), { onApprove: () => false }).fromClient(refund);
    expect((no as { reply: string }).reply).toContain("billing.issueRefund was not approved.");
  });

  it("counts rate limits per proxy session", async () => {
    const f = new McpPolicyFilter(new Engine(policy), { context: { userId: "u1" } });
    const email = (id: number) => call(id, "email.send", { to: "a@example.com" });
    for (let i = 0; i < 5; i++) expect("forward" in (await f.fromClient(email(i)))).toBe(true);
    const sixth = await f.fromClient(email(5));
    expect((sixth as { reply: string }).reply).toMatch(/limited to 5 calls per hour.*Retry after \d+s\./);
    expect(f.context.sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses batches that contain a tool call", async () => {
    const f = new McpPolicyFilter(new Engine(policy));
    const batch = JSON.stringify([JSON.parse(call(1, "shell.exec", { cmd: "rm -rf /" }))]);
    const r = JSON.parse(((await f.fromClient(batch)) as { reply: string }).reply);
    expect(r.error.code).toBe(-32600);
    const harmless = JSON.stringify([{ jsonrpc: "2.0", method: "notifications/initialized" }]);
    expect(await f.fromClient(harmless)).toEqual({ forward: harmless });
  });

  it("writes an audit record per tool call with redacted arguments", async () => {
    const records: AuditRecord[] = [];
    const f = new McpPolicyFilter(new Engine(policy), { context: { sessionId: "s1" }, audit: (r) => records.push(r) });
    await f.fromClient(call(1, "crm.lookupAccount", { card: "4242" }));
    await f.fromClient(call(2, "iam.createUser"));
    await f.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
    expect(records.map((r) => [r.tool, r.decision.effect, r.executed, r.sessionId])).toEqual([
      ["crm.lookupAccount", "allow", true, "s1"],
      ["iam.createUser", "deny", false, "s1"],
    ]);
    expect(records[0]!.args).toEqual({ card: "[redacted]" });
  });
});

describe("runMcpProxy", () => {
  it("relays a session with a real stdio server and blocks refused calls before they reach it", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: unknown[] = [];
    stdout.on("data", (b: Buffer) => b.toString().split("\n").filter(Boolean).forEach((l) => lines.push(JSON.parse(l))));

    const server = fileURLToPath(new URL("./fixtures/echo-mcp-server.mjs", import.meta.url));
    const done = runMcpProxy(new Engine(policy), process.execPath, [server], {}, { stdin, stdout });
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    stdin.write(call(2, "crm.lookupAccount", { id: "a1" }) + "\n");
    stdin.write(call(3, "db.writeRow", { table: "users" }) + "\n");
    stdin.end();

    expect(await done).toBe(0);
    const byId = new Map(lines.map((l) => [(l as { id: number }).id, l as { result: { content?: { text: string }[]; isError?: boolean } }]));
    expect(byId.get(1)!.result).toHaveProperty("serverInfo");
    expect(byId.get(2)!.result.content![0]!.text).toBe("ran crm.lookupAccount");
    expect(byId.get(3)!.result.isError).toBe(true);
    expect(byId.get(3)!.result.content![0]!.text).toContain("never changes infrastructure");
  });

  it("rejects when the server command cannot be started", async () => {
    const io = { stdin: new PassThrough(), stdout: new PassThrough() };
    await expect(runMcpProxy(new Engine(policy), "./no-such-mcp-server", [], {}, io)).rejects.toThrow("could not start ./no-such-mcp-server");
  });
});

import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "../src/engine.js";
import { type AuditRecord, guard } from "../src/guard.js";
import { loadPolicy } from "../src/policy.js";
import { APPROVE_ACTION, DENY_ACTION, slackApprover, type SlackApproverOptions, verifySlackSignature } from "../src/slack.js";

interface Sent {
  url: string;
  body: Record<string, unknown>;
  auth: string | undefined;
}

/** A fake Slack Web API that records every request. */
function fakeSlack(reply: (method: string) => Record<string, unknown> = () => ({ ok: true, channel: "C1", ts: "1700000000.000100" })) {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ url, body: JSON.parse(String(init.body)), auth: headers.authorization });
    return new Response(JSON.stringify(reply(url.split("/").at(-1)!)), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { sent, fetchFn };
}

const NOW = 1_765_000_000_000;
const SECRET = "test-signing-secret";

function approver(fetchFn: typeof fetch, extra: Partial<SlackApproverOptions> = {}) {
  return slackApprover({ token: "xoxb-test", channel: "C1", signingSecret: SECRET, fetch: fetchFn, now: () => NOW, ...extra });
}

/** The request id carried by the Approve button of the first posted message. */
function requestId(sent: Sent[]): string {
  const blocks = sent.find((s) => s.url.endsWith("chat.postMessage"))!.body.blocks as { type: string; elements?: { value: string }[] }[];
  return blocks.find((b) => b.type === "actions")!.elements![0]!.value;
}

function click(action: string, id: string, userId: string, extra: Record<string, unknown> = {}) {
  return { type: "block_actions", user: { id: userId, username: "lee" }, actions: [{ action_id: action, value: id }], ...extra };
}

const call = { tool: "billing.issueRefund", args: { amount: 350, currency: "EUR", card: "4242" }, context: { sessionId: "s1" } };
const decision = { effect: "approve" as const, source: "rule" as const, reason: "Refunds over 200 need a lead.", approvers: ["support-lead"] };

afterEach(() => vi.useRealTimers());

describe("slackApprover", () => {
  it("posts an interactive message and resolves with who approved", async () => {
    const { sent, fetchFn } = fakeSlack();
    const slack = approver(fetchFn, { redact: ["args.card"] });
    const answer = slack.onApprove(call, decision);
    await vi.waitFor(() => expect(slack.pending).toBe(1));

    const post = sent[0]!;
    expect(post.url).toBe("https://slack.com/api/chat.postMessage");
    expect(post.auth).toBe("Bearer xoxb-test");
    const text = JSON.stringify(post.body.blocks);
    expect(text).toContain("billing.issueRefund");
    expect(text).toContain("Refunds over 200 need a lead.");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain("4242");
    expect(text).toContain("support-lead");

    expect(await slack.handleAction(click(APPROVE_ACTION, requestId(sent), "U1"))).toBe(true);
    expect(await answer).toEqual({ approved: true, by: "U1", note: "Approved in Slack by lee" });
    expect(slack.pending).toBe(0);

    const update = sent.find((s) => s.url.endsWith("chat.update"))!;
    expect(update.body).toMatchObject({ channel: "C1", ts: "1700000000.000100" });
    const updated = JSON.stringify(update.body.blocks);
    expect(updated).toContain("Approved by <@U1>");
    expect(updated).not.toContain(APPROVE_ACTION); // buttons removed
  });

  it("resolves not approved when someone clicks Deny", async () => {
    const { sent, fetchFn } = fakeSlack();
    const slack = approver(fetchFn);
    const answer = slack.onApprove(call, decision);
    await vi.waitFor(() => expect(slack.pending).toBe(1));
    await slack.handleAction(click(DENY_ACTION, requestId(sent), "U2"));
    expect(await answer).toMatchObject({ approved: false, by: "U2" });
    expect(JSON.stringify(sent.at(-1)!.body.blocks)).toContain("Denied by <@U2>");
  });

  it("refuses after the timeout", async () => {
    vi.useFakeTimers();
    const { sent, fetchFn } = fakeSlack();
    const slack = approver(fetchFn, { timeoutMs: 60_000 });
    const answer = slack.onApprove(call, decision);
    await vi.waitFor(() => expect(slack.pending).toBe(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await answer).toEqual({ approved: false, note: "No answer in Slack within 1 minute" });
    expect(JSON.stringify(sent.at(-1)!.body.blocks)).toContain("No answer in Slack within 1 minute");
    // a late click changes nothing
    expect(await slack.handleAction(click(APPROVE_ACTION, requestId(sent), "U1"))).toBe(false);
  });

  it("only lets mapped users answer for a role, and tells others", async () => {
    const { sent, fetchFn } = fakeSlack();
    const slack = approver(fetchFn, { approvers: { "support-lead": ["ULEAD"] } });
    const answer = slack.onApprove(call, decision);
    await vi.waitFor(() => expect(slack.pending).toBe(1));
    expect(JSON.stringify(sent[0]!.body.blocks)).toContain("<@ULEAD>");

    const id = requestId(sent);
    expect(await slack.handleAction(click(APPROVE_ACTION, id, "UOTHER", { response_url: "https://hooks.slack.test/r1" }))).toBe(false);
    expect(slack.pending).toBe(1);
    expect(sent.at(-1)).toMatchObject({ url: "https://hooks.slack.test/r1", body: { response_type: "ephemeral" } });

    await slack.handleAction(click(APPROVE_ACTION, id, "ULEAD"));
    expect(await answer).toMatchObject({ approved: true, by: "ULEAD" });
  });

  it("fails closed when Slack rejects the message", async () => {
    const { fetchFn } = fakeSlack(() => ({ ok: false, error: "channel_not_found" }));
    const slack = approver(fetchFn);
    expect(await slack.onApprove(call, decision)).toEqual({ approved: false, note: "Slack chat.postMessage failed: channel_not_found" });
    expect(slack.pending).toBe(0);
  });

  it("close() refuses every open request", async () => {
    const { fetchFn } = fakeSlack();
    const slack = approver(fetchFn);
    const answers = [slack.onApprove(call, decision), slack.onApprove(call, decision)];
    await vi.waitFor(() => expect(slack.pending).toBe(2));
    await slack.close();
    expect((await Promise.all(answers)).map((a) => a.approved)).toEqual([false, false]);
  });

  it("verifies signed requests to the interactivity URL", async () => {
    const { sent, fetchFn } = fakeSlack();
    const slack = approver(fetchFn);
    const answer = slack.onApprove(call, decision);
    await vi.waitFor(() => expect(slack.pending).toBe(1));

    const body = new URLSearchParams({ payload: JSON.stringify(click(APPROVE_ACTION, requestId(sent), "U1")) }).toString();
    const ts = String(Math.floor(NOW / 1000));
    const sig = "v0=" + createHmac("sha256", SECRET).update(`v0:${ts}:${body}`).digest("hex");

    expect(await slack.handleRequest(body, { "x-slack-request-timestamp": ts, "x-slack-signature": "v0=bad" })).toEqual({ status: 401, body: "invalid signature" });
    expect(slack.pending).toBe(1);
    expect(await slack.handleRequest(body, { "x-slack-request-timestamp": ts, "x-slack-signature": sig })).toEqual({ status: 200, body: "" });
    expect(await answer).toMatchObject({ approved: true, by: "U1" });
  });

  it("rejects stale signatures", () => {
    const ts = String(Math.floor(NOW / 1000) - 10 * 60);
    const sig = "v0=" + createHmac("sha256", SECRET).update(`v0:${ts}:x`).digest("hex");
    expect(verifySlackSignature(SECRET, ts, "x", sig, NOW)).toBe(false);
    expect(verifySlackSignature(SECRET, ts, "x", sig, NOW - 10 * 60 * 1000)).toBe(true);
  });

  it("puts the approver in guard()'s audit record", async () => {
    const { sent, fetchFn } = fakeSlack();
    const slack = approver(fetchFn);
    const records: AuditRecord[] = [];
    const engine = new Engine(await loadPolicy("policies/support-agent.yaml"));
    const tools = guard(engine, { "billing.issueRefund": async () => "refunded" }, { onApprove: slack.onApprove, audit: (r) => records.push(r) });

    const result = tools["billing.issueRefund"]({ amount: 50, currency: "USD" } as never);
    await vi.waitFor(() => expect(slack.pending).toBe(1));
    await slack.handleAction(click(APPROVE_ACTION, requestId(sent), "U9"));
    expect(await result).toBe("refunded");
    expect(records[0]).toMatchObject({ tool: "billing.issueRefund", approved: true, approver: "U9", approvalNote: "Approved in Slack by lee", executed: true });
  });
});

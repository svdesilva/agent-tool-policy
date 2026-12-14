/**
 * Ask for approval in Slack: an interactive message with Approve and Deny buttons,
 * a timeout, and a record of who answered.
 *
 * It needs no Slack SDK: messages go out through the Web API with `fetch`, and
 * button clicks come back through your Slack app's interactivity URL.
 *
 * ```ts
 * import { slackApprover } from "@svdesilva/agent-tool-policy/slack";
 *
 * const slack = slackApprover({
 *   token: process.env.SLACK_BOT_TOKEN!,
 *   signingSecret: process.env.SLACK_SIGNING_SECRET!,
 *   channel: "C0123456789",
 *   approvers: { "support-lead": ["U0AAAAAAA"] },
 *   timeoutMs: 5 * 60_000,
 * });
 * const tools = guard(engine, myTools, { onApprove: slack.onApprove, audit: jsonlAudit("audit.jsonl") });
 *
 * // your HTTP server, at the app's interactivity request URL (needs the raw body):
 * const { status, body } = await slack.handleRequest(rawBody, headers);
 * ```
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { type Decision, formatMs, type ToolCall } from "./engine.js";
import { type ApprovalResult, redact } from "./guard.js";

export const APPROVE_ACTION = "tool_policy_approve";
export const DENY_ACTION = "tool_policy_deny";

export interface SlackApproverOptions {
  /** Bot token (`xoxb-...`) with `chat:write`. */
  token: string;
  /** Channel to post requests in. */
  channel: string;
  /** Signing secret, required by {@link SlackApprover.handleRequest} to verify Slack's requests. */
  signingSecret?: string;
  /**
   * Map each approver role a rule names (`approvers: [support-lead]`) to the Slack user ids
   * allowed to answer for it. When a decision names at least one mapped role, only those
   * users can answer; anyone else is told so and the request stays open. Without a mapping,
   * anyone in the channel can answer.
   */
  approvers?: Record<string, string[]>;
  /** How long to wait for an answer before refusing. Default 5 minutes. */
  timeoutMs?: number;
  /** Argument paths to hide in the message, such as `engine.policy.audit?.redact`. */
  redact?: string[];
  /** Web API base URL. Default `https://slack.com/api`. */
  apiUrl?: string;
  /** For tests. */
  fetch?: typeof fetch;
  /** Clock in milliseconds, for tests. */
  now?: () => number;
}

/** The subset of a Slack `block_actions` payload this helper reads. */
export interface SlackActionPayload {
  type: string;
  user?: { id: string; username?: string; name?: string };
  actions?: { action_id: string; value?: string }[];
  response_url?: string;
}

export interface SlackApprover {
  /** Pass as `onApprove` to `guard()` or `runMcpProxy()`. */
  onApprove: (call: ToolCall, decision: Decision) => Promise<ApprovalResult>;
  /** Verify and handle a raw request to the interactivity URL. Respond with the returned status and body. */
  handleRequest: (rawBody: string, headers: Record<string, string | string[] | undefined>) => Promise<{ status: number; body: string }>;
  /** Handle an already verified payload, for example from Socket Mode. Returns false if it was not for an open request. */
  handleAction: (payload: SlackActionPayload) => Promise<boolean>;
  /** Number of requests waiting for an answer. */
  readonly pending: number;
  /** Refuse every open request (for shutdown). */
  close: () => Promise<void>;
}

interface Pending {
  call: ToolCall;
  allowed: string[] | undefined;
  channel: string;
  ts: string;
  timer: ReturnType<typeof setTimeout>;
  finish: (result: ApprovalResult, by?: string) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const MAX_REQUEST_AGE_S = 5 * 60;

export function slackApprover(opts: SlackApproverOptions): SlackApprover {
  const doFetch = opts.fetch ?? fetch;
  const apiUrl = (opts.apiUrl ?? "https://slack.com/api").replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const open = new Map<string, Pending>();

  async function api(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await doFetch(`${apiUrl}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", authorization: `Bearer ${opts.token}` },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, unknown>;
    if (!json.ok) throw new Error(`Slack ${method} failed: ${String(json.error ?? res.status)}`);
    return json;
  }

  function allowedUsers(decision: Decision): string[] | undefined {
    if (!opts.approvers) return undefined;
    const mapped = (decision.approvers ?? []).filter((role) => role in opts.approvers!);
    if (mapped.length === 0) return undefined;
    return [...new Set(mapped.flatMap((role) => opts.approvers![role]!))];
  }

  async function onApprove(call: ToolCall, decision: Decision): Promise<ApprovalResult> {
    const id = randomUUID();
    const allowed = allowedUsers(decision);
    const args = redact(call.args ?? {}, opts.redact ?? []);
    let posted: Record<string, unknown>;
    try {
      posted = await api("chat.postMessage", {
        channel: opts.channel,
        text: `Approval needed: ${call.tool}`,
        blocks: requestBlocks(id, call, decision, args, allowed, timeoutMs),
      });
    } catch (err) {
      // Fail closed: no message means no one can approve.
      return { approved: false, note: (err as Error).message };
    }
    const channel = String(posted.channel ?? opts.channel);
    const ts = String(posted.ts);

    return new Promise<ApprovalResult>((resolve) => {
      const finish = async (result: ApprovalResult, by?: string) => {
        const entry = open.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        open.delete(id);
        resolve(result);
        const outcome = result.approved ? `:white_check_mark: Approved by <@${by}>` : by ? `:x: Denied by <@${by}>` : `:hourglass: ${result.note ?? "Not approved"}`;
        await api("chat.update", {
          channel,
          ts,
          text: `${call.tool}: ${result.approved ? "approved" : "not approved"}`,
          blocks: [...requestBlocks(id, call, decision, args, allowed, timeoutMs).slice(0, -1), contextBlock(`${outcome} at ${new Date(now()).toISOString()}`)],
        }).catch(() => {});
      };
      const timer = setTimeout(() => void finish({ approved: false, note: `No answer in Slack within ${duration(timeoutMs)}` }), timeoutMs);
      timer.unref?.();
      open.set(id, { call, allowed, channel, ts, timer, finish });
    });
  }

  async function handleAction(payload: SlackActionPayload): Promise<boolean> {
    if (payload.type !== "block_actions" || !payload.user) return false;
    const action = payload.actions?.find((a) => a.action_id === APPROVE_ACTION || a.action_id === DENY_ACTION);
    const entry = action?.value ? open.get(action.value) : undefined;
    if (!action || !entry) return false;
    const user = payload.user;
    if (entry.allowed && !entry.allowed.includes(user.id)) {
      if (payload.response_url) {
        await doFetch(payload.response_url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text: `You are not an approver for ${entry.call.tool}.` }),
        }).catch(() => {});
      }
      return false;
    }
    const approved = action.action_id === APPROVE_ACTION;
    const name = user.username ?? user.name;
    await entry.finish({ approved, by: user.id, note: `${approved ? "Approved" : "Denied"} in Slack${name ? ` by ${name}` : ""}` }, user.id);
    return true;
  }

  async function handleRequest(rawBody: string, headers: Record<string, string | string[] | undefined>) {
    if (!opts.signingSecret) return { status: 500, body: "signingSecret is not configured" };
    const header = (name: string) => {
      const value = headers[name] ?? headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    };
    const timestamp = header("x-slack-request-timestamp");
    const signature = header("x-slack-signature");
    if (!timestamp || !signature || !verifySlackSignature(opts.signingSecret, timestamp, rawBody, signature, now())) {
      return { status: 401, body: "invalid signature" };
    }
    const raw = new URLSearchParams(rawBody).get("payload");
    let payload: SlackActionPayload;
    try {
      payload = JSON.parse(raw ?? "") as SlackActionPayload;
    } catch {
      return { status: 400, body: "missing payload" };
    }
    await handleAction(payload);
    return { status: 200, body: "" };
  }

  async function close() {
    await Promise.all([...open.values()].map((p) => p.finish({ approved: false, note: "Approver closed before an answer" })));
  }

  return {
    onApprove,
    handleRequest,
    handleAction,
    get pending() {
      return open.size;
    },
    close,
  };
}

/** Check Slack's `x-slack-signature` (v0 HMAC-SHA256) and reject requests older than five minutes. */
export function verifySlackSignature(signingSecret: string, timestamp: string, rawBody: string, signature: string, nowMs = Date.now()): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs / 1000 - ts) > MAX_REQUEST_AGE_S) return false;
  const expected = "v0=" + createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requestBlocks(id: string, call: ToolCall, decision: Decision, args: Record<string, unknown>, allowed: string[] | undefined, timeoutMs: number) {
  let json = JSON.stringify(args, null, 2);
  if (json.length > 2500) json = json.slice(0, 2500) + "\n…";
  const who = allowed ? allowed.map((u) => `<@${u}>`).join(", ") : (decision.approvers ?? []).map(escape).join(", ") || "anyone in this channel";
  const session = [call.context?.sessionId && `session \`${escape(String(call.context.sessionId))}\``, call.context?.userId && `user \`${escape(String(call.context.userId))}\``]
    .filter(Boolean)
    .join(", ");
  return [
    { type: "section", text: { type: "mrkdwn", text: `*Approval needed:* \`${escape(call.tool)}\`\n${escape(decision.reason)}` } },
    { type: "section", text: { type: "mrkdwn", text: "```" + escape(json) + "```" } },
    contextBlock(`Approvers: ${who}${session ? ` · ${session}` : ""} · expires in ${duration(timeoutMs)}`),
    {
      type: "actions",
      elements: [
        { type: "button", style: "primary", action_id: APPROVE_ACTION, value: id, text: { type: "plain_text", text: "Approve" } },
        { type: "button", style: "danger", action_id: DENY_ACTION, value: id, text: { type: "plain_text", text: "Deny" } },
      ],
    },
  ];
}

function contextBlock(text: string) {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** `formatMs` reads "per minute"; here it needs "1 minute". */
function duration(ms: number): string {
  const text = formatMs(ms);
  return /^\d/.test(text) ? text : `1 ${text}`;
}

/**
 * The policy file format and its loader.
 *
 * A policy is an ordered list of rules. The first rule whose tool pattern and `when`
 * conditions match a call decides it, like a firewall. Calls that match no rule get
 * the policy's `default` effect, which should almost always be `deny`.
 */

import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";

export const EFFECTS = ["allow", "deny", "approve"] as const;
export type Effect = (typeof EFFECTS)[number];

const operator = z
  .object({
    eq: z.unknown(),
    ne: z.unknown(),
    in: z.array(z.unknown()),
    notIn: z.array(z.unknown()),
    lt: z.number(),
    lte: z.number(),
    gt: z.number(),
    gte: z.number(),
    matches: z.string(),
    contains: z.unknown(),
    exists: z.boolean(),
  })
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, "a condition needs at least one operator");

/** Either an operator object or a bare value, which means `eq`. */
const condition = z.union([operator, z.string(), z.number(), z.boolean(), z.null()]);

const duration = z
  .union([z.number().int().positive(), z.string().regex(/^\d+(ms|s|m|h|d)$/, "use a duration like 30s, 1m, 1h or 1d")])
  .transform((v) => (typeof v === "number" ? v : parseDuration(v)));

const rule = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/i).optional(),
    tool: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    effect: z.enum(EFFECTS),
    when: z.record(z.string(), condition).optional(),
    reason: z.string().optional(),
    approvers: z.array(z.string()).optional(),
    limit: z
      .object({
        calls: z.number().int().positive(),
        per: duration,
        /** Count calls per session, per user, or across everything. */
        scope: z.enum(["session", "user", "global"]).default("session"),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.effect === "deny" && (r.limit || r.approvers)) {
      ctx.addIssue({ code: "custom", message: "a deny rule cannot have a limit or approvers" });
    }
    if (r.approvers && r.effect !== "approve") {
      ctx.addIssue({ code: "custom", message: "approvers only make sense on an approve rule" });
    }
  });

export const policySchema = z
  .object({
    version: z.literal(2),
    name: z.string().min(1),
    description: z.string().optional(),
    default: z.enum(EFFECTS).default("deny"),
    rules: z.array(rule).min(1),
    budget: z
      .object({
        /** Hard cap on tool calls in one session, whatever the rules say. */
        maxCallsPerSession: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    audit: z
      .object({
        /** Argument paths replaced with "[redacted]" in audit records, e.g. `args.card`. */
        redact: z.array(z.string()).default([]),
      })
      .strict()
      .optional(),
  })
  .strict();

export type Policy = z.output<typeof policySchema>;
export type Rule = Policy["rules"][number];
export type Condition = z.output<typeof condition>;

export class PolicyError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(`${message}\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "PolicyError";
  }
}

/** Validate a parsed policy object. Throws a {@link PolicyError} listing every problem. */
export function parsePolicy(value: unknown, source = "policy"): Policy {
  const result = policySchema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`);
    throw new PolicyError(`${source} is not a valid policy:`, issues);
  }
  for (const [index, r] of result.data.rules.entries()) {
    for (const [path, c] of Object.entries(r.when ?? {})) {
      if (!/^(args|context)(\.[\w-]+)+$/.test(path)) {
        throw new PolicyError(`${source} is not a valid policy:`, [
          `rules.${index}.when.${path}: paths start with args. or context., e.g. args.amount`,
        ]);
      }
      if (c && typeof c === "object" && "matches" in c && typeof c.matches === "string") {
        try {
          new RegExp(c.matches);
        } catch {
          throw new PolicyError(`${source} is not a valid policy:`, [`rules.${index}.when.${path}.matches: not a valid regular expression`]);
        }
      }
    }
  }
  return result.data;
}

export function parsePolicyYaml(text: string, source = "policy"): Policy {
  let value: unknown;
  try {
    value = YAML.parse(text);
  } catch (err) {
    throw new PolicyError(`${source} is not valid YAML:`, [(err as Error).message]);
  }
  return parsePolicy(value, source);
}

export async function loadPolicy(path: string): Promise<Policy> {
  return parsePolicyYaml(await readFile(path, "utf8"), path);
}

export function parseDuration(s: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(s);
  if (!m) throw new Error(`Not a duration: ${s}`);
  const n = Number(m[1]);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "ms" | "s" | "m" | "h" | "d"];
  return n * unit;
}

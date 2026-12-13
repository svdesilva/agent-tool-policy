/**
 * The policy file format and its loader.
 *
 * A policy is an ordered list of rules. The first rule whose tool pattern and `when`
 * conditions match a call decides it, like a firewall. Calls that match no rule get
 * the policy's `default` effect, which should almost always be `deny`.
 */

import { readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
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
    /** Policy files to layer this one on, relative to this file. Their rules come first. */
    extends: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    default: z.enum(EFFECTS).default("deny"),
    rules: z.array(rule).default([]),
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
  .strict()
  .superRefine((p, ctx) => {
    if (p.rules.length === 0 && !p.extends) {
      ctx.addIssue({ code: "custom", path: ["rules"], message: "a policy needs at least one rule, or extends another policy" });
    }
  });

export type Policy = z.output<typeof policySchema> & {
  /**
   * For each rule, in order, the file it came from. Set by {@link loadPolicy};
   * differs from the loaded file only for rules inherited through `extends`.
   */
  ruleSources?: string[];
};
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

/**
 * Validate a parsed policy object. Throws a {@link PolicyError} listing every problem.
 * `extends` names files, so a policy that uses it must be read with {@link loadPolicy}.
 */
export function parsePolicy(value: unknown, source = "policy"): Policy {
  const policy = parseLayer(value, source);
  if (policy.extends) {
    throw new PolicyError(`${source} is not a valid policy:`, ["extends: names other files; load this policy with loadPolicy(path)"]);
  }
  return policy;
}

/** Validate one file's policy without resolving `extends`. */
function parseLayer(value: unknown, source: string): Policy {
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

function readYaml(text: string, source: string): unknown {
  try {
    return YAML.parse(text);
  } catch (err) {
    throw new PolicyError(`${source} is not valid YAML:`, [(err as Error).message]);
  }
}

export function parsePolicyYaml(text: string, source = "policy"): Policy {
  return parsePolicy(readYaml(text, source), source);
}

/**
 * Read a policy file and resolve its `extends` chain. Each base is loaded (and its own
 * bases, recursively), then the rules are merged in order: every base's rules in the
 * order listed, then this file's. The first match still wins, so a baseline's `deny`
 * rules cannot be loosened by a team policy that extends it.
 *
 * Merging: `name`, `description` and `default` come from this file; the session budget
 * is the smallest set anywhere; audit redaction paths are combined. Each file may appear
 * once in the chain, and rule ids must be unique across it.
 */
export async function loadPolicy(path: string): Promise<Policy> {
  const policy = await loadLayer(resolve(path), path, [], new Set());
  const seenIds = new Map<string, string>();
  const issues: string[] = [];
  policy.rules.forEach((r, i) => {
    if (!r.id) return;
    const first = seenIds.get(r.id);
    if (first !== undefined) issues.push(`rule id "${r.id}" is defined in both ${first} and ${policy.ruleSources![i]}`);
    else seenIds.set(r.id, policy.ruleSources![i]!);
  });
  if (issues.length) throw new PolicyError(`${path} is not a valid policy:`, issues);
  return policy;
}

async function loadLayer(file: string, label: string, chain: string[], seen: Set<string>): Promise<Policy & { ruleSources: string[] }> {
  if (chain.includes(file)) {
    throw new PolicyError(`${label} is not a valid policy:`, [`extends forms a cycle: ${[...chain, file].map(display).join(" -> ")}`]);
  }
  if (seen.has(file)) {
    throw new PolicyError(`${label} is not a valid policy:`, [`${display(file)} is extended more than once; extend it in one place`]);
  }
  seen.add(file);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (chain.length === 0) throw err;
    throw new PolicyError(`${display(chain.at(-1)!)} is not a valid policy:`, [`extends: cannot read ${label}`]);
  }
  const layer = parseLayer(readYaml(text, label), label);
  const bases: (Policy & { ruleSources: string[] })[] = [];
  const names = layer.extends === undefined ? [] : Array.isArray(layer.extends) ? layer.extends : [layer.extends];
  for (const name of names) {
    const target = resolve(dirname(file), name);
    bases.push(await loadLayer(target, display(target), [...chain, file], seen));
  }
  const own = label;
  const layers = [...bases, { ...layer, ruleSources: layer.rules.map(() => own) }];

  const budgets = layers.map((l) => l.budget?.maxCallsPerSession).filter((n): n is number => n !== undefined);
  const redact = [...new Set(layers.flatMap((l) => l.audit?.redact ?? []))];
  const merged: Policy & { ruleSources: string[] } = {
    version: layer.version,
    name: layer.name,
    default: layer.default,
    rules: layers.flatMap((l) => l.rules),
    ruleSources: layers.flatMap((l) => l.ruleSources),
  };
  if (layer.description !== undefined) merged.description = layer.description;
  if (budgets.length) merged.budget = { ...layer.budget, maxCallsPerSession: Math.min(...budgets) };
  else if (layer.budget) merged.budget = layer.budget;
  if (layers.some((l) => l.audit)) merged.audit = { redact };
  return merged;
}

function display(file: string): string {
  const rel = relative(process.cwd(), file);
  return rel && !rel.startsWith("..") ? rel : file;
}

/** Consecutive runs of rules that came from the same file, for showing merged order. */
export function ruleOrigins(policy: Policy): { file: string; from: number; to: number }[] {
  const runs: { file: string; from: number; to: number }[] = [];
  (policy.ruleSources ?? []).forEach((file, i) => {
    const last = runs.at(-1);
    if (last && last.file === file) last.to = i;
    else runs.push({ file, from: i, to: i });
  });
  return runs;
}

export function parseDuration(s: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(s);
  if (!m) throw new Error(`Not a duration: ${s}`);
  const n = Number(m[1]);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "ms" | "s" | "m" | "h" | "d"];
  return n * unit;
}

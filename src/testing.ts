/**
 * Policy tests and policy diffs: the two things a reviewer needs before merging a
 * change to what an agent may do.
 */

import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";
import { type Decision, Engine, type ToolCall } from "./engine.js";
import { EFFECTS, type Policy } from "./policy.js";

const call = z.object({
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});

const casesSchema = z.object({
  cases: z
    .array(
      z.object({
        name: z.string().min(1),
        call,
        /** Make the same call this many times; the expectation applies to the last one. */
        repeat: z.number().int().positive().default(1),
        expect: z.enum(EFFECTS),
        /** Optionally pin which rule decides, by id. */
        rule: z.string().optional(),
        source: z.enum(["rule", "default", "rate_limit", "budget"]).optional(),
      }),
    )
    .min(1),
});

export type TestCase = z.output<typeof casesSchema>["cases"][number];

export interface CaseResult {
  name: string;
  passed: boolean;
  expected: string;
  actual: Decision;
}

export async function loadCases(path: string): Promise<TestCase[]> {
  const parsed = casesSchema.safeParse(YAML.parse(await readFile(path, "utf8")));
  if (!parsed.success) {
    throw new Error(`${path}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data.cases;
}

/** Run each case against a fresh engine so cases never affect each other. */
export function runCases(policy: Policy, cases: TestCase[], now: () => number = () => 0): CaseResult[] {
  return cases.map((c) => {
    const engine = new Engine(policy, { now });
    let decision!: Decision;
    for (let i = 0; i < c.repeat; i++) decision = engine.decide(c.call as ToolCall);
    const expected = [c.expect, c.rule && `rule ${c.rule}`, c.source && `via ${c.source}`].filter(Boolean).join(", ");
    const passed =
      decision.effect === c.expect &&
      (c.rule === undefined || decision.rule?.id === c.rule) &&
      (c.source === undefined || decision.source === c.source);
    return { name: c.name, passed, expected, actual: decision };
  });
}

export interface DiffEntry {
  call: ToolCall;
  before: Decision;
  after: Decision;
}

/** Calls whose effect changes between two policies. Counters are not involved. */
export function diffPolicies(before: Policy, after: Policy, calls: ToolCall[]): DiffEntry[] {
  const a = new Engine(before);
  const b = new Engine(after);
  const out: DiffEntry[] = [];
  for (const c of calls) {
    const x = a.evaluate(c);
    const y = b.evaluate(c);
    if (x.effect !== y.effect) out.push({ call: c, before: x, after: y });
  }
  return out;
}

/** Read calls from a cases YAML file or from JSON lines of `{tool, args, context}`. */
export async function loadCalls(path: string): Promise<ToolCall[]> {
  const text = await readFile(path, "utf8");
  if (/\.ya?ml$/i.test(path)) return (await loadCases(path)).map((c) => c.call as ToolCall);
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l, i) => {
      const parsed = call.safeParse(JSON.parse(l));
      if (!parsed.success) throw new Error(`${path}:${i + 1}: expected {"tool": ..., "args": {...}}`);
      return parsed.data as ToolCall;
    });
}

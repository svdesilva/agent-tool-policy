/** Tool-name patterns and argument conditions. Pure functions. */

import type { Condition } from "./policy.js";

/** `*` matches any run of characters; everything else is literal. Case-sensitive. */
export function toolPattern(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Read `args.customer.id` style paths from a call. Missing segments give `undefined`. */
export function readPath(root: Record<string, unknown>, path: string): unknown {
  let value: unknown = root;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Does `value` satisfy every operator in `condition`? A bare value means equality. */
export function satisfies(value: unknown, condition: Condition): boolean {
  if (condition === null || typeof condition !== "object") return equal(value, condition);
  const c = condition as Record<string, unknown>;
  for (const [op, expected] of Object.entries(c)) {
    switch (op) {
      case "eq":
        if (!equal(value, expected)) return false;
        break;
      case "ne":
        if (equal(value, expected)) return false;
        break;
      case "in":
        if (!(expected as unknown[]).some((e) => equal(value, e))) return false;
        break;
      case "notIn":
        if ((expected as unknown[]).some((e) => equal(value, e))) return false;
        break;
      case "lt":
        if (!(typeof value === "number" && value < (expected as number))) return false;
        break;
      case "lte":
        if (!(typeof value === "number" && value <= (expected as number))) return false;
        break;
      case "gt":
        if (!(typeof value === "number" && value > (expected as number))) return false;
        break;
      case "gte":
        if (!(typeof value === "number" && value >= (expected as number))) return false;
        break;
      case "matches":
        if (!(typeof value === "string" && new RegExp(expected as string).test(value))) return false;
        break;
      case "contains":
        if (typeof value === "string") {
          if (!(typeof expected === "string" && value.includes(expected))) return false;
        } else if (Array.isArray(value)) {
          if (!value.some((v) => equal(v, expected))) return false;
        } else return false;
        break;
      case "exists":
        if ((value !== undefined) !== expected) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a && b && typeof a === "object" && typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

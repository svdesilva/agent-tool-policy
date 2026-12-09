import { describe, expect, it } from "vitest";
import { readPath, satisfies, toolPattern } from "../src/match.js";

describe("satisfies", () => {
  it.each([
    [5, { gt: 1, lte: 5 }, true],
    [6, { gt: 1, lte: 5 }, false],
    ["5", { gt: 1 }, false],
    ["USD", { in: ["USD", "EUR"] }, true],
    ["JPY", { notIn: ["USD", "EUR"] }, true],
    ["a@b.c", { matches: "@b\\.c$" }, true],
    [["x", "y"], { contains: "y" }, true],
    ["hello world", { contains: "wor" }, true],
    [undefined, { exists: false }, true],
    [null, { exists: true }, true],
    [true, true, true],
    ["main", "main", true],
    [{ a: 1 }, { eq: { a: 1 } }, true],
    [3, { ne: 3 }, false],
  ])("%j against %j is %s", (value, condition, expected) => {
    expect(satisfies(value, condition as never)).toBe(expected);
  });
});

describe("readPath and toolPattern", () => {
  it("reads nested paths and tolerates gaps", () => {
    const root = { args: { customer: { id: 7 } } };
    expect(readPath(root, "args.customer.id")).toBe(7);
    expect(readPath(root, "args.order.id")).toBeUndefined();
  });

  it("escapes regex characters other than *", () => {
    expect(toolPattern("a.b(1)").test("a.b(1)")).toBe(true);
    expect(toolPattern("a.b").test("axb")).toBe(false);
    expect(toolPattern("mcp__github__*").test("mcp__github__create_issue")).toBe(true);
  });
});

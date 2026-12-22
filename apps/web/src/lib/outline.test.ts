import { describe, expect, it } from "vitest";
import { focusedText, focusOn, modelOutline, outlineRows } from "./outline.ts";

const text = "version: 1\nentities:\n  orders:\n    table: orders\n    description: Purchases\n  customers:\n    table: people\nmetrics:\n  - { name: n, sql: '1' }";

describe("model outline", () => {
  it("counts problems per item and filters by name or content", () => {
    const items = modelOutline(text)!;
    expect(items.map((i) => [i.name, i.from, i.to])).toEqual([
      ["orders", 3, 5],
      ["customers", 6, 7],
      ["n", 9, 9],
    ]);
    const problems = [
      { severity: "error" as const, message: "x", path: "", line: 4 },
      { severity: "warning" as const, message: "y", path: "", line: 9 },
    ];
    expect(outlineRows(items, text, problems).map((r) => [r.errors, r.warnings])).toEqual([
      [1, 0],
      [0, 0],
      [0, 1],
    ]);
    expect(outlineRows(items, text, [], "PEOPLE").map((r) => r.name)).toEqual(["customers"]);
    expect(outlineRows(items, text, [], "ord").map((r) => r.name)).toEqual(["orders"]);
  });

  it("edits one item and leaves the text around it", () => {
    for (const item of modelOutline(text)!) {
      const f = focusOn(text, item);
      const part = focusedText(text, f)!;
      expect(part.split("\n").length).toBe(item.to - item.from + 1);
      expect(f.before + part + f.after).toBe(text);
    }
    const f = focusOn(text, modelOutline(text)![0]!);
    const next = f.before + "  orders:\n    table: o2" + f.after;
    expect(focusedText(next, f)).toBe("  orders:\n    table: o2");
    expect(modelOutline(next)!.map((i) => i.name)).toEqual(["orders", "customers", "n"]);
    expect(focusedText("something else", f)).toBeNull();
  });
});

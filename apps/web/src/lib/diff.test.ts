import { describe, expect, it } from "vitest";
import { diffLines, withContext } from "./diff.ts";

describe("diffLines", () => {
  it("marks added and removed lines", () => {
    const d = diffLines("a\nb\nc", "a\nx\nc\nd");
    expect(d.filter((l) => l.kind === "add").map((l) => l.text)).toEqual(["x", "d"]);
    expect(d.filter((l) => l.kind === "del").map((l) => l.text)).toEqual(["b"]);
    expect(d.filter((l) => l.kind === "same").map((l) => l.text)).toEqual(["a", "c"]);
  });

  it("collapses unchanged runs", () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n");
    const after = before.replace("l10", "changed");
    const c = withContext(diffLines(before, after), 2);
    expect(c[0]).toEqual({ kind: "gap", count: 8 });
    expect(c.at(-1)).toEqual({ kind: "gap", count: 7 });
  });
});

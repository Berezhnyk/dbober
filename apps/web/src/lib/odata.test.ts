import { describe, expect, it } from "vitest";
import type { AzureEntity } from "./api.ts";
import { afterPrefix, conditionsToText, learnProperties, mainType, parseFilter, suggest, toConditions, toLiteral, type Condition } from "./odata.ts";

const entity = (partitionKey: string, rowKey: string, properties: AzureEntity["properties"]): AzureEntity => ({ partitionKey, rowKey, properties });
const known = learnProperties(
  [],
  [
    entity("eu", "1", {
      Name: { type: "String", value: "Olena" },
      Age: { type: "Int32", value: "34" },
      Active: { type: "Boolean", value: "true" },
      Since: { type: "DateTime", value: "2024-03-12T09:15:00Z" },
      Points: { type: "Int64", value: "1520500000" },
      Spent: { type: "Int32", value: "310" },
      Device: { type: "Guid", value: "a455c695-df98-5678-aaaa-81d3367e5a34" },
    }),
    entity("us", "2", { Name: { type: "String", value: "O'Neil" }, Spent: { type: "Double", value: "75.99" } }),
  ],
);
const first = (text: string) => parseFilter(text, known).problems[0];
const fixed = (text: string) => {
  const f = first(text)?.fix;
  return f && text.slice(0, f.from) + f.insert + text.slice(f.to);
};
const rows = (text: string) => toConditions(parseFilter(text, known).node, known);
const labels = (text: string, pos = text.length) => suggest(text, pos, known, new Date("2026-12-22T18:00:00Z"))?.options.map((o) => o.label);

describe("properties", () => {
  it("collects types and values, and keeps what it knew", () => {
    expect(known.map((p) => p.name).slice(0, 4)).toEqual(["PartitionKey", "RowKey", "Timestamp", "Name"]);
    expect(known[0]!.values).toEqual(["eu", "us"]);
    // A whole Double arrives as Int32.
    expect(mainType(known.find((p) => p.name === "Spent"))).toBe("Double");
    expect(learnProperties(known, [])).toEqual(known);
  });
});

describe("literals", () => {
  it.each([
    ["String", "O'Neil", "'O''Neil'"],
    ["Int32", "30", "30"],
    ["Int32", "30.5", "30.5"],
    ["Int32", "3000000000", "3000000000L"],
    ["Int64", "30", "30L"],
    ["Double", "30", "30.0"],
    ["Double", "1e5", "1e5"],
    ["Double", "3,5", null],
    ["Boolean", "yes", null],
    ["DateTime", "2026-01-31", "datetime'2026-01-31T00:00:00Z'"],
    ["DateTime", "2026-01-31T10:20", "datetime'2026-01-31T10:20:00Z'"],
    ["DateTime", "2026-01-31T10:20:05.1234567Z", "datetime'2026-01-31T10:20:05.1234567Z'"],
    ["DateTime", "2026-01-31T10:20+02:00", "datetime'2026-01-31T10:20:00+02:00'"],
    ["DateTime", "soon", null],
    ["Guid", "a455c695-df98-5678-aaaa-81d3367e5a34", "guid'a455c695-df98-5678-aaaa-81d3367e5a34'"],
  ] as const)("%s %s", (type, value, out) => expect(toLiteral(type, value)).toBe(out));

  it("finds the end of a prefix", () => {
    expect(afterPrefix("ab")).toBe("ac");
    expect(afterPrefix("a\u{10ffff}")).toBe("b");
    expect(afterPrefix("\ud7ff")).toBe("\ue000");
  });
});

describe("parseFilter", () => {
  it.each([
    "PartitionKey eq 'eu'",
    "Age gt -30 and (Active or not (Name eq 'O''Neil'))",
    "Points ge 5L and Spent lt 10.5",
    "30 lt Age",
    "Active",
    "Since ge datetime'2024-01-01T00:00:00Z' and Device ne guid'a455c695-df98-5678-aaaa-81d3367e5a34'",
  ])("accepts %s", (text) => {
    const r = parseFilter(text, known);
    expect(r.problems).toEqual([]);
    expect(r.node).not.toBeNull();
  });

  it.each([
    ["Age = 30", "Age eq 30"],
    ["Age>=30", "Age ge 30"],
    ["Name eq \"Olena\"", "Name eq 'Olena'"],
    ["Name eq Olena", "Name eq 'Olena'"],
    ["Name EQ 'x'", "Name eq 'x'"],
    ["Name eq 'x", "Name eq 'x'"],
    ["Age eq 1 && Age eq 2", "Age eq 1 and Age eq 2"],
    ["name eq 'x'", "Name eq 'x'"],
    ["Age eq '34'", "Age eq 34"],
    ["Points eq '34'", "Points eq 34L"],
    ["Since gt 2024-01-01", "Since gt datetime'2024-01-01T00:00:00Z'"],
    ["Since gt '2024-01-01'", "Since gt datetime'2024-01-01T00:00:00Z'"],
    ["startswith(Name, 'Ol')", "Name ge 'Ol' and Name lt 'Om'"],
    ["Name startswith 'Ol'", "Name ge 'Ol' and Name lt 'Om'"],
    ["(Age eq 1", "(Age eq 1)"],
  ])("fixes %s", (text, out) => expect(fixed(text)).toBe(out));

  it("explains what the service can't do", () => {
    expect(first("contains(Name, 'x')")?.message).toMatch(/can't search inside text/);
    expect(first("Name like 'x'")?.message).toMatch(/can't search inside text/);
    expect(first("Nickname eq 'x'")).toMatchObject({ severity: "info" });
    expect(first(Array(16).fill("Age eq 1").join(" or "))?.message).toMatch(/at most 15/);
  });

  it("tells unfinished text from wrong text", () => {
    for (const t of ["Name", "Name eq", "Name eq 'a", "Name eq 'a' and", "(Name eq 'a'"]) expect(first(t)?.unfinished, t).toBe(true);
    expect(first("Name eq 'a')")?.unfinished).toBeUndefined();
  });

  it("copes with any characters", () => {
    for (const t of ["#", "Name eq #x", "a.b eq 1", "%%%", "'", "12abc eq 1", ",", "-"]) expect(parseFilter(t, known).node, t).toBeNull();
  });
});

describe("conditions", () => {
  const c = (property: string, type: Condition["type"], op: Condition["op"], value = ""): Condition => ({ property, type, op, value });

  it("writes and reads back", () => {
    const all = [c("PartitionKey", "String", "startsWith", "e'"), c("Age", "Int32", "ge", "30"), c("Name", "String", "notEmpty"), c("Spent", "Double", "lt", "100"), c("Active", "Boolean", "eq", "true")];
    const and = conditionsToText(all, "and");
    expect(and).toBe("PartitionKey ge 'e''' and PartitionKey lt 'e(' and Age ge 30 and Name ne '' and Spent lt 100.0 and Active eq true");
    const or = conditionsToText(all, "or");
    expect(or).toMatch(/^\(PartitionKey ge 'e''' and PartitionKey lt 'e\('\) or Age ge 30 or /);
    for (const [text, join] of [[and, "and"], [or, "or"]] as const) {
      const back = rows(text)!;
      expect(back.join).toBe(join);
      expect(conditionsToText(back.conditions, join)).toBe(text);
      expect(back.conditions[0]).toEqual(all[0]);
    }
  });

  it("does not take text with ' and ' in it for a range", () => {
    expect(conditionsToText([c("Name", "String", "eq", "salt and pepper"), c("Age", "Int32", "eq", "1")], "or")).toBe("Name eq 'salt and pepper' or Age eq 1");
  });

  it("leaves out rows without a usable value", () => {
    expect(conditionsToText([c("Name", "String", "eq"), c("Age", "Int32", "gt", "old"), c("Age", "Int32", "gt", "3")], "and")).toBe("Age gt 3");
  });

  it("leaves nested filters to the text", () => {
    expect(rows("Age eq 1 and (Age eq 2 or Age eq 3)")).toBeNull();
    expect(rows("not (Age eq 1)")).toBeNull();
    expect(rows("")).toEqual({ join: "and", conditions: [] });
  });
});

describe("suggest", () => {
  it("offers what can come next", () => {
    expect(labels("")).toContain("PartitionKey");
    expect(labels("na")).toEqual(["Name"]);
    expect(labels("Age ")).toEqual(["eq", "ne", "gt", "ge", "lt", "le"]);
    expect(labels("Active ")).toEqual(["eq", "ne"]);
    expect(labels("Active eq ")).toEqual(["true", "false"]);
    expect(labels("PartitionKey eq ")).toEqual(["'eu'", "'us'"]);
    expect(labels("PartitionKey eq 'eu' ")).toEqual(["and", "or"]);
    expect(labels("PartitionKey eq 'eu' and (Ag")).toEqual(["Age"]);
    expect(labels("Since ge ")?.[0]).toBe("Today");
    expect(labels("Age =")).toEqual(["eq"]);
  });

  it("puts what was typed first, and leaves finished values alone", () => {
    expect(labels("PartitionKey eq e")).toEqual(["'e'", "'eu'"]);
    expect(labels("PartitionKey eq 'e")).toEqual(["'e'", "'eu'"]);
    expect(labels("PartitionKey eq 'e'")).toBeUndefined();
    expect(labels("Age eq 3")).toBeUndefined();
  });

  it("replaces the whole word under the cursor", () => {
    expect(suggest("Nam eq 'x'", 2, known)).toMatchObject({ from: 0, to: 3 });
  });
});

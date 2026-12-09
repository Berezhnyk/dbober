import { describe, expect, it } from "vitest";
import { toCsv, toJson } from "./export.ts";

const fields = [
  { name: "id", type: "long" },
  { name: "note", type: "string" },
];

describe("export", () => {
  it("quotes CSV cells that need it and writes NULL as empty", () => {
    expect(toCsv(fields, [[1, 'say "hi", ok'], [2, null]])).toBe('id,note\r\n1,"say ""hi"", ok"\r\n2,');
  });
  it("writes JSON objects keyed by column", () => {
    expect(JSON.parse(toJson(fields, [[1, "a"]]))).toEqual([{ id: 1, note: "a" }]);
  });
});

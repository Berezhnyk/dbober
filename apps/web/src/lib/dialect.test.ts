import { expect, it } from "vitest";
import { firstRows } from "./dialect.ts";

it("writes a table's first query in the connection's SQL", () => {
  expect(firstRows("mysql", "shop", "orders")).toBe("SELECT *\nFROM `orders`\nLIMIT 100;");
  expect(firstRows("delta", "main", "orders")).toBe('SELECT *\nFROM "orders"\nLIMIT 100;');
  expect(firstRows("delta", "gold", "orders")).toBe('SELECT *\nFROM "gold"."orders"\nLIMIT 100;');
  expect(firstRows("fabric", "dbo", "orders")).toBe("SELECT TOP (100) *\nFROM [orders];");
  expect(firstRows("fabric", "gold", "a]b")).toBe("SELECT TOP (100) *\nFROM [gold].[a]]b];");
});

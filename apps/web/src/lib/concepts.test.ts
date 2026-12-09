import { describe, expect, test } from "vitest";
import { emptyConcept, freeName, readModel, writeConcept } from "./concepts.ts";

const YAML = `# the shop
version: 1
entities:
  customers:
    connection: shop
    table: customers
    primary_key: id
    dimensions:
      - { name: country, column: country }
  orders:
    connection: shop
    table: orders # one row per order
    primary_key: id
    dimensions:
      - { name: status, column: status }
concepts:
  customer:
    synonyms: [client]
    represented_by: [{ entity: customers, key: id }]
  order:
    represented_by: [{ entity: orders }]
    relations:
      - { name: placed_by, concept: customer, cardinality: many_to_one }
`;

describe("concepts", () => {
  test("reads concepts and entities", () => {
    const m = readModel(YAML);
    expect(m.ok).toBe(true);
    expect(m.entities.map((e) => e.name)).toEqual(["customers", "orders"]);
    expect(m.concepts[0]!.synonyms).toEqual(["client"]);
    expect(m.concepts[1]!.relations[0]).toMatchObject({ name: "placed_by", concept: "customer" });
  });

  test("writes one concept and keeps comments elsewhere", () => {
    const m = readModel(YAML);
    const c = { ...m.concepts[0]!, label: "Customer", attributes: [{ name: "country", entity: "customers", dimension: "country" }] };
    const out = writeConcept(YAML, "customer", c);
    expect(out).toContain("# the shop");
    expect(out).toContain("# one row per order");
    expect(out).toContain("label: Customer");
    expect(out).toContain("country: { entity: customers, dimension: country }");
    expect(readModel(out).concepts[0]!.attributes).toEqual([{ name: "country", entity: "customers", dimension: "country" }]);
  });

  test("renames and removes concepts, updating relations", () => {
    const m = readModel(YAML);
    const renamed = writeConcept(YAML, "customer", { ...m.concepts[0]!, name: "client" });
    expect(readModel(renamed).concepts[1]!.relations[0]!.concept).toBe("client");
    const removed = writeConcept(renamed, "client", null);
    const after = readModel(removed);
    expect(after.concepts.map((c) => c.name)).toEqual(["order"]);
    expect(after.concepts[0]!.relations).toEqual([]);
  });

  test("adds the first concept to a model without any", () => {
    const base = "version: 1\nentities:\n  t: { connection: a, table: t, primary_key: id }\n";
    const out = writeConcept(base, "thing", emptyConcept("thing", readModel(base).entities[0]));
    expect(readModel(out).concepts[0]!.represented_by).toEqual([{ entity: "t", key: "id" }]);
    expect(freeName("Thing", ["thing"])).toBe("thing_2");
  });
});

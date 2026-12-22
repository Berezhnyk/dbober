import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { describeChanges } from "../src/agent-insights.ts";
import { diffLines } from "../src/diff.ts";
import { hitLine, isLargeModel, modelIndex, searchModel } from "../src/model-index.ts";
import { editParts, ModelEditError, modelOutline, pickParts } from "../src/model-parts.ts";
import { draftModel, hasErrors, parseModel } from "../src/semantic.ts";
import type { Relations } from "../src/types.ts";

const shop = readFileSync(new URL("../../../demo/projects/shop-model.yaml", import.meta.url), "utf8");
const lines = (text: string) => text.split("\n");
const changed = (a: string, b: string) => diffLines(a, b).filter((l) => l.kind !== "same").map((l) => `${l.kind === "add" ? "+" : "-"}${l.text}`);

test("the outline gives every item its lines", () => {
  const items = modelOutline(shop)!;
  const orders = items.find((i) => i.name === "orders")!;
  assert.equal(lines(shop)[orders.from - 1], "  orders:");
  assert.ok(items.some((i) => i.section === "metrics" && i.name === "refund_rate" && i.from === i.to));
  assert.ok(items.some((i) => i.section === "glossary" && i.name === "active customer"));
  assert.equal(lines(shop)[items.find((i) => i.section === "concepts" && i.name === "Product")!.from - 1], "  Product:");
  assert.equal(modelOutline("a: [1"), null);
});

test("picked parts are complete, valid YAML", () => {
  const { yaml, missing } = pickParts(shop, ["orders", "concepts.Order", "metrics", "nope"]);
  assert.deepEqual(missing, ["nope"]);
  const whole = parseModel(shop).model!;
  const { model } = parseModel(yaml);
  assert.deepEqual({ ...model!.entities.orders, joins: [] }, { ...whole.entities.orders, joins: [] });
  assert.deepEqual(Object.keys(model!.entities), ["orders"]);
  assert.deepEqual(model!.metrics, whole.metrics);
  assert.match(yaml, /^concepts:\n {2}Order:$/m);
});

test("an edit touches only the lines of what changes", () => {
  const { yaml, changes } = editParts(shop, "metrics:\n- name: refund_rate\n  sql: '1'\nglossary:\n  - { term: churned, definition: Gone }\nentities:\n  returns:\n    connection: shop\n    table: returns\n");
  assert.deepEqual(changes.map((c) => `${c.kind} ${c.section}.${c.name}`), ["added entities.returns", "changed metrics.refund_rate", "added glossary.churned"]);
  assert.deepEqual(changed(shop, yaml), [
    "+  returns:",
    "+    connection: shop",
    "+    table: returns",
    `-  - { name: refund_rate, sql: "COUNT(CASE WHEN status = 'refunded' THEN 1 END) / COUNT(*)", format: percent }`,
    "+  - name: refund_rate",
    "+    sql: '1'",
    "+  - { term: churned, definition: Gone }",
  ]);
});

test("items can be removed and renamed, and unchanged ones are ignored", () => {
  const same = pickParts(shop, ["customers", "metrics", "concepts"]).yaml;
  assert.deepEqual(editParts(shop, same), { yaml: shop, changes: [] });
  const { yaml } = editParts(shop, "metrics:\n  - { name: refunds, sql: COUNT(*) }", ["metrics.refund_rate", "concepts.Category"]);
  const { model } = parseModel(yaml);
  assert.deepEqual(model!.metrics.map((m) => m.name), ["average_order_value", "refunds"]);
  assert.ok(!model!.concepts.some((c) => c.name === "Category"));
  assert.match(yaml, /# The ontology: business concepts/);
});

test("empty, missing, last and flow sections can be edited", () => {
  const cases = [
    "version: 1\nentities:\n  a: { connection: x, table: a }\nmetrics: []\nglossary: []\n",
    "version: 1\nentities:\n  a:\n    connection: x\n    table: a",
    "version: 1\nmetrics:\nentities:\n  a:\n    connection: x\n    table: a\n\n# the end\n",
    "version: 1\nmetrics: [{ name: old, sql: '1' }]\nentities: { a: { connection: x, table: a } }\n",
    "version: 1\r\nentities:\r\n  a:\r\n    connection: x\r\n    table: a\r\n",
    "version: 1\nmetrics:\n- name: old\n  sql: |\n    1\n    # not a comment\nentities:\n    a:\n        connection: x\n        table: a\n",
  ];
  for (const base of cases) {
    const { yaml } = editParts(base, "description: Better\nentities:\n  b: { connection: x, table: b }\n  a:\n    connection: x\n    table: a2\nmetrics:\n  - { name: m, sql: '2' }\nglossary:\n  - { term: t, definition: d }\n");
    const { model } = parseModel(yaml);
    assert.ok(model, yaml);
    assert.equal(model.description, "Better", yaml);
    assert.equal(model.entities.a?.table, "a2", yaml);
    assert.equal(model.entities.b?.table, "b", yaml);
    assert.equal(model.metrics.at(-1)?.name, "m", yaml);
    assert.equal(model.glossary[0]?.term, "t", yaml);
  }
  assert.match(editParts(cases[2]!, "metrics:\n  - { name: m, sql: '2' }").yaml, /# the end/);
  const first = editParts("version: 1\n", "entities:\n  a:\n    connection: x\n    table: a\n").yaml;
  assert.equal(parseModel(first).model?.entities.a?.table, "a");
  // Taking everything out of a section and adding to it again.
  const swapped = editParts(cases[1]!, "entities:\n  c: { connection: x, table: c }", ["a"]).yaml;
  assert.deepEqual(Object.keys(parseModel(swapped).model!.entities), ["c"]);
});

test("edits that make no sense are refused", () => {
  const bad = (fragment: string, remove?: string[]) => assert.throws(() => editParts(shop, fragment, remove), ModelEditError);
  bad("entities: [");
  bad("orders:\n  table: x");
  bad("metrics:\n  - { sql: '1' }");
  bad("entities:\n  - orders");
  bad("", ["entities.unicorn"]);
  bad("entities:\n  orders: { table: x }", ["orders"]);
});

const TYPES = ["varchar(80)", "int", "decimal(10,2)", "datetime", "varchar(20)", "tinyint(1)"];
function schema(count: number): Relations {
  const tables = Array.from({ length: count }, (_, i) => ({
    name: `table_${i}`,
    columns: [{ name: "id", type: "int", key: "PRI", nullable: false }, ...Array.from({ length: 14 }, (_, j) => ({ name: `column_${j}`, type: TYPES[j % 6]!, key: "", nullable: true }))],
  }));
  const foreignKeys = tables.slice(1).map((t, i) => ({ name: `fk${i}`, table: t.name, columns: ["column_1"], refSchema: "shop", refTable: tables[i]!.name, refColumns: ["id"], onUpdate: "", onDelete: "" }));
  return { schema: "shop", tables, foreignKeys } as unknown as Relations;
}
const connection = { connectionId: "c1", alias: "shop", database: "shop" };

test("a large model becomes a short index that search and single reads complete", () => {
  const draft = draftModel("Big", [{ connection, relations: schema(200) }]);
  const yaml = editParts(draft, "entities:\n  invoices:\n    connection: shop\n    table: inv_hdr\n    description: Bills sent to clients\n    dimensions:\n      - { name: due_date, column: due, type: time }\nconcepts:\n  Bill:\n    synonyms: [statement]\n    represented_by: [{ entity: invoices }]\n").yaml;
  assert.ok(isLargeModel(yaml));
  assert.ok(!isLargeModel(shop));
  const { model, problems } = parseModel(yaml);
  assert.equal(hasErrors(problems), false);
  const index = modelIndex(model!);
  assert.ok(index.length < yaml.length / 10, `${index.length} of ${yaml.length}`);
  assert.match(index, /- invoices \(shop: inv_hdr\): Bills sent to clients/);
  assert.doesNotMatch(index, /TODO/);
  assert.equal(searchModel(model!, "Which bills have a due date this month?")[0]!.ref, "entities.invoices");
  assert.match(searchModel(model!, "show me every statement").map(hitLine).join("\n"), /entities\.invoices/);
  assert.deepEqual(searchModel(model!, "how are you"), []);
  assert.ok(lines(pickParts(yaml, ["table_150"]).yaml).length < 30);
});

test("a huge index is cut with a pointer to search", () => {
  const { model } = parseModel(draftModel("Huge", [{ connection, relations: schema(3000) }]));
  const index = modelIndex(model!);
  assert.ok(index.length < 45_000);
  assert.match(index, /more entities\. Find them with search_semantic_model/);
});

test("drafts take one line per column, only the picked tables, and join what the model has", () => {
  const relations = schema(5);
  const base = draftModel("Shop", [{ connection, relations, only: new Set(["table_0"]) }]);
  assert.deepEqual(Object.keys(parseModel(base).model!.entities), ["table_0"]);
  assert.match(base, /^ {6}- \{ name: column_0, column: column_0, type: string \}$/m);
  const existing = { model: parseModel(base.replace(/table_0:/, "customers:")).model!, connections: [connection] };
  const more = draftModel("Shop", [{ connection, relations, only: new Set(["table_1", "table_3"]) }], [], existing);
  const added = parseModel(editParts(base.replace(/table_0:/, "customers:"), more).yaml);
  assert.deepEqual(added.problems.filter((p) => p.severity === "error"), []);
  assert.deepEqual(Object.keys(added.model!.entities), ["customers", "table_1", "table_3"]);
  assert.equal(added.model!.entities.table_1!.joins[0]!.on, "table_1.column_1 = customers.id");
  assert.deepEqual(added.model!.entities.table_3!.joins, [], "table_2 was not picked");
});

test("the approval card shows what changes", () => {
  const text = describeChanges(editParts(shop, "metrics:\n  - { name: refund_rate, sql: '1' }\n  - { name: x, sql: '1' }", ["glossary.net revenue"]).changes);
  assert.match(text, /Changed metrics\.refund_rate \(\+1 -1\)\n- - \{ name: refund_rate/);
  assert.match(text, /Added metrics\.x \(1 line\)/);
  assert.match(text, /Removed glossary\.net revenue/);
});

test("the diff of two large models stays right and quick", () => {
  const a = lines(draftModel("Big", [{ connection, relations: schema(600) }]));
  const b = [...a];
  b[5] += " x";
  b.splice(5000, 3, "new");
  b[b.length - 5] += " y";
  const started = performance.now();
  const d = diffLines(a.join("\n"), b.join("\n"));
  assert.ok(performance.now() - started < 2000);
  assert.deepEqual(d.filter((l) => l.kind !== "add").map((l) => l.text), a);
  assert.deepEqual(d.filter((l) => l.kind !== "del").map((l) => l.text), b);
  assert.ok(d.filter((l) => l.kind !== "same").length < 20);
});

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SecretBox } from "../src/crypto.ts";
import { AzureStorageService } from "../src/azure.ts";
import { MySqlService } from "../src/mysql.ts";
import { ProjectService, slug } from "../src/projects.ts";
import { fillParams, normalizeSpec, placeholders, ReportSpecError } from "../src/reports.ts";
import { draftModel, parseModel, splitTable } from "../src/semantic.ts";
import { Store } from "../src/store.ts";
import type { Relations } from "../src/types.ts";

const MODEL = `version: 1
name: Shop
entities:
  orders:
    connection: shop
    table: shop.orders
    primary_key: id
    dimensions:
      - { name: status, column: status }
      - { name: placed_at, type: time }
    measures:
      - { name: revenue, sql: SUM(total), format: currency }
      - { name: order_count, sql: COUNT(*) }
    joins:
      - { entity: customers, on: orders.customer_id = customers.id, type: many_to_one }
  customers:
    connection: shop
    table: customers
metrics:
  - { name: average_order_value, sql: revenue / order_count }
glossary:
  - { term: active customer, definition: Ordered in the last 90 days }
`;

test("a valid semantic model parses without errors", () => {
  const { model, problems } = parseModel(MODEL, ["shop"]);
  assert.deepEqual(problems.filter((p) => p.severity === "error"), []);
  assert.equal(model?.entities.orders?.measures.length, 2);
  assert.equal(model?.entities.orders?.dimensions[1]?.column, "placed_at");
  assert.equal(model?.metrics[0]?.name, "average_order_value");
});

test("semantic model problems point at their line", () => {
  const bad = MODEL.replace("connection: shop\n    table: customers", "connection: crm\n    table: customers").replace("{ name: order_count, sql: COUNT(*) }", "{ name: revenue, sql: COUNT(*) }");
  const { problems } = parseModel(bad, ["shop"]);
  const alias = problems.find((p) => p.message.includes('"crm"'));
  assert.ok(alias, "unknown alias reported");
  assert.equal(alias.line, bad.split("\n").findIndex((l) => l.includes("connection: crm")) + 1);
  assert.ok(problems.some((p) => p.message.includes('"revenue" is defined twice')));
});

test("YAML syntax errors and wrong shapes are reported", () => {
  assert.equal(parseModel("entities: [").problems[0]?.severity, "error");
  assert.ok(parseModel("").problems[0]?.message.includes("empty"));
  assert.ok(parseModel("version: 1\nentities:\n  x:\n    table: t\n    joins:\n      - { entity: nope, on: a = b }").problems.some((p) => p.message.includes('"nope" is not defined')));
});

test("splitTable uses the default database", () => {
  assert.deepEqual(splitTable("shop.orders", null), { database: "shop", table: "orders" });
  assert.deepEqual(splitTable("orders", "shop"), { database: "shop", table: "orders" });
});

test("a draft model from the schema is valid", () => {
  const relations: Relations = {
    schema: "shop",
    tables: [
      { name: "customers", type: "table", columns: [{ name: "id", type: "int", key: "PRI", nullable: false }, { name: "country", type: "char(2)", key: "", nullable: false }] },
      {
        name: "orders",
        type: "table",
        columns: [
          { name: "id", type: "int unsigned", key: "PRI", nullable: false },
          { name: "customer_id", type: "int unsigned", key: "MUL", nullable: false },
          { name: "total", type: "decimal(10,2)", key: "", nullable: false },
          { name: "placed_at", type: "datetime", key: "", nullable: false },
        ],
      },
    ],
    foreignKeys: [{ name: "fk", table: "orders", columns: ["customer_id"], refSchema: "shop", refTable: "customers", refColumns: ["id"], onUpdate: "", onDelete: "" }],
  };
  const yaml = draftModel("Shop", [{ connection: { connectionId: "c1", alias: "shop", database: "shop" }, relations }]);
  const { model, problems } = parseModel(yaml, ["shop"]);
  assert.deepEqual(problems.filter((p) => p.severity === "error"), []);
  assert.equal(model?.entities.orders?.joins[0]?.on, "orders.customer_id = customers.id");
  assert.ok(model?.entities.orders?.measures.some((m) => m.sql === "SUM(total)"));
});

const SPEC = {
  title: "Sales",
  params: [{ name: "start", type: "date", default: "2026-01-01" }],
  widgets: [
    { id: "rev", type: "kpi", query: { connection: "shop", sql: "SELECT SUM(total) AS revenue FROM orders WHERE placed_at >= {{start}}" }, format: "currency" },
    { type: "chart", kind: "line", query: { connection: "shop", sql: "SELECT 1 AS m, 2 AS v" }, x: "m", y: "v" },
    { type: "text", markdown: "Hello" },
  ],
};

test("report specs are normalized", () => {
  const spec = normalizeSpec(SPEC, ["shop"]);
  assert.equal(spec.widgets.length, 3);
  assert.ok(spec.widgets[1]!.id);
  assert.deepEqual((spec.widgets[1] as { y: string[] }).y, ["v"]);
});

test("report specs with problems are refused with every problem listed", () => {
  const bad = {
    title: "",
    widgets: [
      { type: "kpi", query: { connection: "crm", sql: "DELETE FROM orders" } },
      { type: "chart", kind: "radar", query: { connection: "shop", sql: "SELECT {{missing}}" } },
    ],
  };
  assert.throws(
    () => normalizeSpec(bad, ["shop"]),
    (e: Error) => e instanceof ReportSpecError && /title/.test(e.message) && /crm/.test(e.message) && /read-only/.test(e.message) && /kind must be one of/.test(e.message) && /\{\{missing\}\}/.test(e.message),
  );
});

test("report parameters are escaped", () => {
  const params = [
    { name: "start", type: "date" as const, default: "2026-01-01" },
    { name: "country", type: "text" as const },
    { name: "n", type: "number" as const },
    { name: "status", type: "select" as const, options: ["paid", "shipped"], default: "paid" },
  ];
  const sql = "WHERE a >= {{start}} AND c = {{ country }} AND n > {{n}} AND s = {{status}}";
  assert.deepEqual(placeholders(sql), ["start", "country", "n", "status"]);
  assert.equal(fillParams(sql, params, {}), "WHERE a >= '2026-01-01' AND c = NULL AND n > NULL AND s = 'paid'");
  assert.equal(
    fillParams(sql, params, { start: "2026-02-01; DROP", country: "x' OR '1'='1", n: "5 OR 1", status: "evil" }),
    "WHERE a >= NULL AND c = 'x\\' OR \\'1\\'=\\'1' AND n > NULL AND s = 'paid'",
  );
});

test("projects, model versions, reports and conversations are stored", () => {
  const store = new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("t"));
  const projects = new ProjectService(store, new MySqlService(store), new AzureStorageService(store), { maxRows: 100, queryTimeoutMs: 1000 });
  const conn = store.createConnection({ name: "Shop DB", host: "h", port: 3306, user: "u", color: "none", readOnly: false, ssl: { enabled: false } });

  const input = projects.cleanInput({ name: " Sales ", connections: [{ connectionId: conn.id, database: "shop" }] });
  assert.equal(input.connections?.[0]?.alias, "shop_db");
  assert.throws(() => projects.cleanInput({ name: "x", connections: [{ connectionId: conn.id }, { connectionId: conn.id }] }), /used twice/);
  assert.throws(() => projects.cleanInput({ name: "" }), /name/);

  const p = store.createProject(input);
  assert.equal(p.name, "Sales");
  assert.equal(p.modelVersion, 0);

  const v1 = store.addModelVersion(p.id, "version: 1", "first", []);
  const v2 = store.addModelVersion(p.id, "broken", "oops", [{ severity: "error", message: "bad", path: "" }]);
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  assert.equal(store.getModelVersion(p.id)?.version, 2);
  assert.equal(store.getModelVersion(p.id, undefined, true)?.version, 1, "latest valid version");
  assert.deepEqual(
    store.listModelVersions(p.id).map((v) => [v.version, v.valid, v.errorCount]),
    [
      [2, false, 1],
      [1, true, 0],
    ],
  );

  const spec = normalizeSpec(SPEC, ["shop_db", "shop"]);
  const r = store.createReport(p.id, spec, "sess-1");
  const r2 = store.updateReport(r.id, { ...spec, title: "Sales v2" }, "renamed")!;
  assert.equal(r2.version, 2);
  assert.equal(store.getReportVersion(r.id, 1)?.title, "Sales");
  assert.equal(store.listReportVersions(r.id).length, 2);
  assert.equal(store.getProject(p.id)?.reportCount, 1);

  store.recordConversation("sess-1", p.id, 1);
  store.recordConversation("sess-1", p.id, 2);
  assert.equal(store.listConversations(p.id)[0]?.modelVersion, 1, "the first record wins");

  // Deleting the connection takes it out of the project; deleting the project removes the rest.
  store.deleteConnection(conn.id);
  assert.equal(store.getProject(p.id)?.connections.length, 0);
  store.deleteProject(p.id);
  assert.equal(store.getReport(r.id), undefined);
  assert.equal(store.listModelVersions(p.id).length, 0);
  store.close();
});

test("slug", () => {
  assert.equal(slug("Shop DB (prod)"), "shop_db_prod");
});

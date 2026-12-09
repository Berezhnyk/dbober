import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { AgentUser, ToolContext, ToolDefinition } from "@klymbak/server";
import { createInsightsTools } from "../src/agent-insights.ts";
import { aggregate, describeAzureQuery, fillODataParams, neededProperties, parseGroup } from "../src/azure-aggregate.ts";
import { AzureStorageService, azuriteConnectionString } from "../src/azure.ts";
import { SecretBox } from "../src/crypto.ts";
import { MySqlService } from "../src/mysql.ts";
import { KnowledgeService } from "../src/knowledge.ts";
import { fillQueryParams, ProjectService } from "../src/projects.ts";
import { normalizeSpec } from "../src/reports.ts";
import { draftModel, parseModel } from "../src/semantic.ts";
import { Store } from "../src/store.ts";
import type { AzureEntity, ReportSpec } from "../src/types.ts";

const e = (pk: string, rk: string, ts: string, props: Record<string, [string, string]>): AzureEntity => ({
  partitionKey: pk,
  rowKey: rk,
  timestamp: ts,
  properties: Object.fromEntries(Object.entries(props).map(([k, [type, value]]) => [k, { type: type as never, value }])),
});

const ENTITIES = [
  e("kyiv", "1", "2026-12-01T10:00:00Z", { Temp: ["Double", "20.5"], Battery: ["Int32", "80"], Model: ["String", "A"] }),
  e("kyiv", "2", "2026-12-01T23:59:00Z", { Temp: ["Double", "22.5"], Battery: ["Int32", "40"], Model: ["String", "B"] }),
  e("prague", "3", "2026-12-02T08:00:00Z", { Temp: ["Double", "18"], Model: ["String", "A"] }),
  e("prague", "4", "2026-12-08T08:00:00Z", { Battery: ["Int32", "10"], Model: ["String", "A"] }),
];

test("aggregates Azure entities by property and time bucket", () => {
  const byCity = aggregate(ENTITIES, {
    groupBy: ["PartitionKey"],
    measures: [
      { name: "n", agg: "count" },
      { name: "avg_temp", agg: "avg", property: "Temp" },
      { name: "battery", agg: "sum", property: "Battery" },
      { name: "models", agg: "count_distinct", property: "Model" },
      { name: "with_temp", agg: "count", property: "Temp" },
    ],
  });
  assert.deepEqual(
    byCity.fields.map((f) => `${f.name}:${f.type}`),
    ["PartitionKey:string", "n:int", "avg_temp:double", "battery:double", "models:int", "with_temp:int"],
  );
  assert.deepEqual(byCity.rows, [
    ["kyiv", 2, 21.5, 120, 2, 2],
    ["prague", 2, 18, 10, 1, 1],
  ]);

  const byDay = aggregate(ENTITIES, { groupBy: ["Timestamp:day"], measures: [{ name: "n", agg: "count" }], orderBy: "n desc", limit: 2 });
  assert.equal(byDay.fields[0]!.name, "Timestamp_day");
  assert.deepEqual(byDay.rows, [
    ["2026-12-01", 2],
    ["2026-12-02", 1],
  ]);
  const byWeek = aggregate(ENTITIES, { groupBy: ["Timestamp:week"], measures: [{ name: "n", agg: "count" }] });
  assert.deepEqual(byWeek.rows, [
    ["2026-11-30", 3],
    ["2026-12-07", 1],
  ]);

  const totals = aggregate([], { measures: [{ name: "n", agg: "count" }, { name: "max", agg: "max", property: "Temp" }] });
  assert.deepEqual(totals.rows, [[0, null]]);

  const listing = aggregate(ENTITIES.slice(0, 1), { select: ["RowKey", "Temp"] });
  assert.deepEqual(listing.rows, [["1", 20.5]]);
  assert.throws(() => aggregate(ENTITIES, { groupBy: ["Model"], measures: [{ name: "n", agg: "count" }], orderBy: "nope" }), /not a result column/);
  assert.throws(() => parseGroup("Timestamp:decade"), /not a time bucket/);
  assert.deepEqual(neededProperties({ groupBy: ["Timestamp:day", "Model"], measures: [{ name: "n", agg: "count" }] }), ["Timestamp", "Model"]);
  assert.deepEqual(neededProperties({ measures: [{ name: "n", agg: "count" }] }), ["PartitionKey"]);
});

test("fills report params into OData filters as literals", () => {
  const params = [
    { name: "city", type: "text" as const, default: "kyiv" },
    { name: "start", type: "date" as const, default: "2026-12-01" },
    { name: "min", type: "number" as const },
  ];
  assert.equal(
    fillODataParams("PartitionKey eq {{city}} and Timestamp ge {{start}} and Battery gt {{min}}", params, { city: "o'hara", min: "5" }),
    "PartitionKey eq 'o''hara' and Timestamp ge datetime'2026-12-01T00:00:00Z' and Battery gt 5",
  );
  assert.equal(fillODataParams("Timestamp ge {{start}}", params, { start: "') or true" }), "Timestamp ge datetime'1970-01-01T00:00:00Z'");
  const spec = { title: "x", widgets: [], params } as ReportSpec;
  assert.equal(fillQueryParams({ connection: "iot", table: "Devices", filter: "PartitionKey eq {{city}}" }, spec, {}).filter, "PartitionKey eq 'kyiv'");
  assert.match(describeAzureQuery({ table: "Devices", groupBy: ["Model"], measures: [{ name: "n", agg: "count" }] }), /TABLE Devices\nAGGREGATE count\(\*\) AS n\nGROUP BY Model/);
});

test("report specs take Azure table queries on Azure connections", () => {
  const conns = [
    { alias: "shop", kind: "mysql" as const },
    { alias: "iot", kind: "azure-storage" as const },
  ];
  const spec = normalizeSpec(
    {
      title: "Fleet",
      params: [{ name: "city", type: "text", default: "kyiv" }],
      widgets: [
        { id: "n", type: "kpi", query: { connection: "iot", table: "Devices", filter: "PartitionKey eq {{city}}", measures: [{ name: "n", agg: "count" }] }, value: "n" },
        { id: "list", type: "table", query: { connection: "iot", table: "Devices", select: "RowKey, Temp", limit: 10 } },
      ],
    },
    conns,
  );
  assert.deepEqual(spec.widgets[0]!.query, { connection: "iot", table: "Devices", filter: "PartitionKey eq {{city}}", measures: [{ name: "n", agg: "count" }] });
  assert.deepEqual(spec.widgets[1]!.query, { connection: "iot", table: "Devices", select: ["RowKey", "Temp"], limit: 10 });

  const bad = (query: unknown) => () => normalizeSpec({ title: "x", widgets: [{ id: "a", type: "table", query }] }, conns);
  assert.throws(bad({ connection: "iot", sql: "SELECT 1" }), /table is required[\s\S]*instead of sql/);
  assert.throws(bad({ connection: "iot", table: "D", groupBy: ["Model"] }), /groupBy needs at least one measure/);
  assert.throws(bad({ connection: "iot", table: "D", measures: [{ name: "t", agg: "avg" }] }), /needs a property/);
  assert.throws(bad({ connection: "iot", table: "D", measures: [{ name: "t", agg: "median", property: "x" }] }), /agg must be one of/);
  assert.throws(bad({ connection: "iot", table: "D", filter: "PartitionKey eq {{nope}}" }), /\{\{nope\}\}, which is not in params/);
  assert.throws(bad({ connection: "shop", table: "orders" }), /sql is required/);
});

const AZURE_MODEL = `version: 1
entities:
  devices:
    connection: iot
    table: Devices
    filter: PartitionKey ne 'test'
    dimensions:
      - { name: city, property: PartitionKey, type: string }
      - { name: firmware, property: Firmware }
      - { name: seen, property: Timestamp, type: time }
    measures:
      - { name: devices, agg: count }
      - { name: avg_temperature, agg: avg, property: Temperature, format: number }
`;

test("parses Azure entities in the semantic model", () => {
  const conns = [{ alias: "iot", kind: "azure-storage" as const }];
  const { model, problems } = parseModel(AZURE_MODEL, conns);
  assert.deepEqual(problems, []);
  const devices = model!.entities.devices!;
  assert.equal(devices.source, "azure");
  assert.equal(devices.filter, "PartitionKey ne 'test'");
  assert.deepEqual(devices.dimensions.map((d) => d.property), ["PartitionKey", "Firmware", "Timestamp"]);
  assert.deepEqual(devices.measures[1], { name: "avg_temperature", agg: "avg", property: "Temperature", description: undefined, format: "number" });

  const broken = parseModel(
    `version: 1
entities:
  devices:
    connection: iot
    table: Devices
    dimensions:
      - { name: city, sql: "UPPER(PartitionKey)" }
    measures:
      - { name: total, sql: "SUM(x)" }
      - { name: avg_t, agg: avg }
    joins:
      - { entity: devices, on: a = b }
`,
    conns,
  ).problems;
  assert.ok(broken.some((p) => p.severity === "error" && p.line === 7 && /no SQL/.test(p.message)));
  assert.ok(broken.some((p) => p.severity === "error" && p.line === 9 && /no SQL/.test(p.message)));
  assert.ok(broken.some((p) => p.severity === "error" && p.line === 10 && /needs the property/.test(p.message)));
  assert.ok(broken.some((p) => p.severity === "warning" && /can't be joined/.test(p.message)));

  // agg on a MySQL entity is an error.
  const mysql = parseModel("version: 1\nentities:\n  o:\n    connection: shop\n    table: orders\n    measures:\n      - { name: n, agg: count }\n", ["shop"]).problems;
  assert.ok(mysql.some((p) => p.severity === "error" && /MySQL table/.test(p.message)));
});

test("drafts Azure entities from a sample of properties", () => {
  const yaml = draftModel("Fleet", [], [
    {
      connection: { connectionId: "c", alias: "iot", database: null },
      table: "Devices",
      properties: [
        { name: "PartitionKey", type: "String" },
        { name: "RowKey", type: "String" },
        { name: "Temperature", type: "Double" },
        { name: "Battery", type: "Int32" },
        { name: "LastSeen", type: "DateTime" },
      ],
    },
  ]);
  const { model, problems } = parseModel(yaml, [{ alias: "iot", kind: "azure-storage" }]);
  assert.equal(problems.filter((p) => p.severity === "error").length, 0, yaml);
  const entity = Object.values(model!.entities)[0]!;
  assert.equal(entity.source, "azure");
  assert.ok(entity.measures.some((m) => m.agg === "count"));
  assert.ok(entity.measures.some((m) => m.agg === "avg" && m.property === "Temperature"));
});

const host = process.env.DBOBER_TEST_AZURITE;

describe("Azure tables in projects (Azurite)", { skip: host ? false : "set DBOBER_TEST_AZURITE=127.0.0.1 to run" }, () => {
  const store = new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("test"));
  const azure = new AzureStorageService(store);
  const projects = new ProjectService(store, new MySqlService(store), azure, { maxRows: 100, queryTimeoutMs: 10_000, azureScanLimit: 1000 });
  const conn = store.createConnection({
    kind: "azure-storage",
    name: "Fleet storage",
    host: "",
    port: 0,
    user: "",
    password: azuriteConnectionString(host),
    color: "none",
    ssl: { enabled: false },
    azure: { auth: "connectionString" },
    readOnly: false,
  });
  const table = `Fleet${Date.now().toString(36)}`;
  const project = store.createProject({ name: "Fleet", connections: [{ connectionId: conn.id, alias: "iot", database: null }] });
  const user = { id: `project:${project.id}`, name: "You", roles: ["member"], projectId: project.id } as AgentUser;
  const { tools } = createInsightsTools({ store, projects, knowledge: new KnowledgeService(store, projects), agentMaxRows: 50 });
  const tool = (name: string) => tools.find((t) => t.name === name) as ToolDefinition<any>;
  const ctx = { user, sessionId: "s1", progress() {}, signal: new AbortController().signal } as unknown as ToolContext;
  const text = (r: unknown) => (typeof r === "string" ? r : (r as { text: string }).text);

  after(async () => {
    await azure.deleteTable(conn.id, table).catch(() => {});
    store.close();
  });

  test("aggregates a live table, marks scans past the limit partial and checks the model", async () => {
    await azure.createTable(conn.id, table);
    const changes = Array.from({ length: 30 }, (_, i) => ({
      kind: "insert" as const,
      entity: {
        partitionKey: i % 3 === 0 ? "kyiv" : "prague",
        rowKey: `d${String(i).padStart(3, "0")}`,
        properties: { Temperature: { type: "Double" as const, value: String(18.5 + (i % 5)) }, Firmware: { type: "String" as const, value: `2.${i % 2}` } },
      },
    }));
    await azure.applyEntityChanges(conn.id, table, changes);

    const data = await projects.query(projects.project(project.id), {
      connection: "iot",
      table,
      filter: "PartitionKey eq 'kyiv'",
      groupBy: ["Firmware"],
      measures: [{ name: "n", agg: "count" }, { name: "t", agg: "max", property: "Temperature" }],
    });
    const listed = await projects.query(projects.project(project.id), { connection: "iot", table, filter: "RowKey eq 'd003'", select: ["PartitionKey", "RowKey", "Firmware"] });
    assert.deepEqual(listed.rows, [["kyiv", "d003", "2.1"]]);
    assert.deepEqual(data.rows, [
      ["2.0", 5, 22.5],
      ["2.1", 5, 22.5],
    ]);
    assert.equal(data.scanned, 10);
    assert.equal(data.partial, false);
    assert.match(data.sql, /^TABLE Fleet/);

    const small = new ProjectService(store, new MySqlService(store), azure, { maxRows: 100, queryTimeoutMs: 10_000, azureScanLimit: 12 });
    const partial = await small.query(projects.project(project.id), { connection: "iot", table, measures: [{ name: "n", agg: "count" }] });
    assert.deepEqual(partial.rows, [[12]]);
    assert.equal(partial.partial, true);

    await assert.rejects(projects.query(projects.project(project.id), { connection: "iot", sql: "SELECT 1" }), /send table/);

    const model = AZURE_MODEL.replace("Devices", table);
    const ok = await projects.validate(projects.project(project.id), model);
    assert.deepEqual(ok.problems, []);
    const missing = await projects.validate(projects.project(project.id), model.replace("Firmware", "Firmwar"));
    assert.ok(missing.problems.some((p) => p.severity === "warning" && /"Firmwar" was not seen/.test(p.message)));
    const noTable = await projects.validate(projects.project(project.id), AZURE_MODEL.replace("Devices", "NoSuchTable"));
    assert.ok(noTable.problems.some((p) => p.severity === "error" && /was not found/.test(p.message)));

    const draft = await projects.draft(projects.project(project.id));
    assert.match(draft, new RegExp(`table: ${table}`));
  });

  test("insights tools read, describe and query Azure tables and dry-run Azure widgets", async () => {
    assert.match(text(await tool("list_tables").execute({ connection: "iot" }, ctx)), new RegExp(table));
    assert.match(text(await tool("describe_table").execute({ connection: "iot", table }, ctx)), /Temperature Double/);
    const out = text(await tool("run_query").execute({ connection: "iot", table, groupBy: ["PartitionKey"], measures: [{ name: "n", agg: "count" }] }, ctx));
    assert.match(out, /Read 30 entities/);
    assert.match(out, /kyiv\t10/);

    const created = await tool("create_report").execute(
      {
        spec: {
          title: "Fleet",
          widgets: [
            { id: "n", type: "kpi", query: { connection: "iot", table, measures: [{ name: "n", agg: "count" }] }, value: "n" },
            { id: "bad", type: "chart", kind: "bar", query: { connection: "iot", table, groupBy: ["Firmware"], measures: [{ name: "n", agg: "count" }] }, x: "Firmware", y: ["count"] },
          ],
        },
      },
      ctx,
    );
    assert.match(text(created), /bad: the query has no column count/);
  });
});

/**
 * Protected data: what agents and reports may not see. The guard's own rules run everywhere; each
 * engine is tried for real when its DBOBER_TEST_* variable is set (see the other tests).
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentUser, ToolContext, ToolDefinition } from "@klymbak/server";
import { Connection, Request } from "tedious";
import { createDbTools } from "../src/agent.ts";
import { createInsightsTools } from "../src/agent-insights.ts";
import { AzureStorageService, azuriteConnectionString } from "../src/azure.ts";
import { createBackup, restoreBackup } from "../src/backup.ts";
import { SecretBox } from "../src/crypto.ts";
import { DeltaService, DUCKDB_VERSION, duckPlatform } from "../src/delta.ts";
import { SqlEngines } from "../src/engines.ts";
import { FabricService } from "../src/fabric.ts";
import { GuardedSql } from "../src/guarded.ts";
import { KnowledgeService } from "../src/knowledge.ts";
import { createMcpTools } from "../src/mcp-tools.ts";
import { DbError } from "../src/mysql.ts";
import { ProjectService } from "../src/projects.ts";
import { maskValue, parseChange, Protection, safeEntity } from "../src/protection.ts";
import { ProtectionAdmin } from "../src/protection-admin.ts";
import { blockedReports } from "../src/protection-impact.ts";
import { parseConnection } from "../src/connections/index.ts";
import { sensitiveByName } from "../src/sensitive-names.ts";
import { checkDuckTree, guardRead, guardWrite, GuardRefusal, type GuardContext, type ProtectedTable } from "../src/sql-guard.ts";
import type { SqlDialect } from "../src/sql.ts";
import { Store } from "../src/store.ts";
import type { ProtectionChange, ProtectionLevel, QueryResult } from "../src/types.ts";

const newStore = () => new Store(mkdtempSync(join(tmpdir(), "dbober-protect-")), SecretBox.fromSecret("test"));
const newDelta = (store: Store, extensionDir = "") => new DeltaService(store, { extensionDir, dataDir: tmpdir(), localRoots: extensionDir ? [] : "off", memoryLimit: "512MB", threads: 2 });
const field = (database: string, item: string, name: string, level: ProtectionLevel | null = "hidden"): ProtectionChange => ({ scope: "field", database, item, field: name, level });
const whole = (scope: "table" | "container" | "queue", database: string, item: string): ProtectionChange => ({ scope, database, item, field: "", level: "hidden" });
const toolCtx = (extra: object = {}) => ({ toolCallId: "t", progress() {}, signal: new AbortController().signal, ...extra }) as unknown as ToolContext;
const textOf = (out: unknown) => (typeof out === "string" ? out : String((out as { text?: string }).text));
const parse = (env: string | undefined) => /^([^:]+):([^@]*)@([^:]+):(\d+)$/.exec(env ?? "");

const customers: ProtectedTable = {
  schema: "shop",
  name: "customers",
  hidden: false,
  fields: new Map([
    ["email", { name: "email", level: "hidden" }],
    ["phone", { name: "phone", level: "partial" }],
  ]),
};
const salaries: ProtectedTable = { schema: "shop", name: "salaries", hidden: true, fields: new Map() };
const ctx = (dialect: SqlDialect, extra: Partial<GuardContext> = {}): GuardContext => ({
  dialect,
  current: "shop",
  tables: [customers, salaries],
  tainted: [{ schema: "shop", name: "customer_emails", kind: "view", via: "shop.customers" }],
  columns: async () => ["id", "email", "phone", "country"],
  codeKey: "abc",
  ...extra,
});

describe("the query guard", () => {
  const refused = async (sql: string, c: GuardContext, why?: RegExp) => assert.rejects(guardRead(sql, c), (e) => e instanceof GuardRefusal && (!why || why.test(e.message)), sql);

  test("a query on other tables is left as it is", async () => {
    for (const d of ["mysql", "tsql", "duckdb"] as const) {
      const sql = "SELECT o.id, 'customers' AS label FROM orders o -- customers\nWHERE o.note = 'it''s'";
      assert.equal((await guardRead(sql, ctx(d))).sql, sql);
    }
  });

  test("a protected table is swapped for a safe one with the same name", async () => {
    const { sql } = await guardRead("SELECT * FROM shop.customers c JOIN orders o ON o.customer_id = c.id", ctx("mysql"));
    assert.match(sql, /^WITH `customers` AS \(SELECT `id`, CASE .* AS `phone`, `country` FROM `shop`\.`customers`\) SELECT \* FROM `customers` c/);
    assert.ok(!sql.includes("email"));
    const nested = await guardRead("WITH x AS (SELECT * FROM customers) SELECT * FROM x", ctx("mysql"));
    assert.match(nested.sql, /^WITH `customers` AS \(.*\), x AS \(SELECT \* FROM `customers`\)/);
    const duck = await guardRead('FROM "shop"."Customers"', ctx("duckdb"));
    assert.equal(duck.sql, 'FROM "customers"');
    assert.match(duck.setup[0]!, /^CREATE OR REPLACE TEMP VIEW "customers" AS SELECT "id"/);
  });

  test("names are found however they are written", async () => {
    for (const sql of ["SELECT * FROM `shop`.`customers`", "SELECT * FROM shop . customers", "SELECT * FROM shop./* x */customers", "SELECT * FROM SHOP.CUSTOMERS", "SELECT * FROM (customers)", "SELECT 1 UNION SELECT id FROM customers"])
      assert.equal((await guardRead(sql, ctx("mysql"))).used.length, 1, sql);
    for (const sql of ["SELECT * FROM [shop].[customers]", 'SELECT * FROM "shop"."customers"', "SELECT * FROM lake.shop.customers", "SELECT * FROM [customers]"])
      assert.equal((await guardRead(sql, ctx("tsql", { catalog: "lake" }))).used.length, 1, sql);
  });

  test("hidden tables, views on protected tables and ways around are refused", async () => {
    const my = ctx("mysql");
    await refused("SELECT * FROM salaries", my, /shop\.salaries is protected/);
    await refused("SELECT * FROM customer_emails", my, /view that reads shop\.customers/);
    await refused("SELECT /*! * FROM customers */", my);
    await refused("TABLE customers", my);
    await refused("USE shop", my);
    await refused("SHOW PROCESSLIST", my);
    await refused("SHOW ENGINE INNODB STATUS", my);
    await refused("SHOW WARNINGS", my);
    await refused("SELECT * FROM information_schema.column_statistics", my);
    await refused("SELECT * FROM performance_schema.events_statements_history", my);
    await refused("SELECT LOAD_FILE('/var/lib/mysql/shop/customers.ibd')", my);
    await refused("EXPLAIN ANALYZE SELECT * FROM customers", my);
    await refused("EXPLAIN FORMAT=JSON SELECT * FROM customers WHERE id = 1", my);
    await refused("SELECT 1; SELECT * FROM customers", my);
    await refused("WITH customers AS (SELECT * FROM shop.customers) SELECT * FROM customers", my, /another name/);
    await refused("SELECT * FROM customers", ctx("mysql", { current: undefined }), /database/);
    const ms = ctx("tsql");
    await refused("SELECT * FROM customers SELECT * FROM shop.customers", ms);
    await refused("SELECT id FROM customers WHERE 1=1(SELECT 2)", ms);
    await refused("DECLARE @a int = 1 SELECT * FROM customers", ms);
    await refused("SELECT * FROM sys.dm_exec_query_stats", ms);
    await refused("SELECT * FROM queryinsights.exec_requests_history", ms);
    await refused("SELECT * FROM lake.sys.dm_exec_requests", ctx("tsql", { catalog: "lake" }));
  });

  test("a rule for a field that is gone closes the table", async () => {
    await refused("SELECT id FROM customers", ctx("mysql", { columns: async () => ["id", "mail", "phone"] }), /no such field any more/);
  });

  test("statements that change data can't touch a protected table", () => {
    const c = ctx("mysql");
    guardWrite("UPDATE orders SET status = 'paid' WHERE id = 1", c);
    for (const sql of [
      "UPDATE customers SET country = 'CZ'",
      "INSERT INTO copy SELECT * FROM shop.customers",
      "CREATE VIEW v AS SELECT * FROM customers",
      "DELETE FROM orders WHERE customer_id IN (SELECT id FROM customers)",
      "RENAME TABLE customers TO c2",
      "DROP TABLE salaries",
      "CREATE PROCEDURE p() SELECT 1",
      "GRANT SELECT ON *.* TO x",
      "CALL leak()",
      "SET @x = 1",
    ])
      assert.throws(() => guardWrite(sql, c), GuardRefusal, sql);
  });

  test("DuckDB can only read the lake's tables", () => {
    const lake = [{ schema: "main", name: "orders" }];
    const from = (node: object) => ({ statements: [{ node: { from_table: node } }] });
    checkDuckTree(from({ type: "BASE_TABLE", table_name: "orders", schema_name: "main", catalog_name: "" }), lake, []);
    checkDuckTree(from({ type: "TABLE_FUNCTION", function: { function_name: "range" } }), lake, []);
    for (const node of [
      { type: "TABLE_FUNCTION", function: { function_name: "read_parquet" } },
      { type: "TABLE_FUNCTION", function: { function_name: "duckdb_views" } },
      { type: "BASE_TABLE", table_name: "/lake/customers/part-0.parquet", schema_name: "", catalog_name: "" },
      { type: "BASE_TABLE", table_name: "duckdb_views", schema_name: "", catalog_name: "" },
      { type: "BASE_TABLE", table_name: "views", schema_name: "information_schema", catalog_name: "" },
      { type: "BASE_TABLE", table_name: "customers", schema_name: "main", catalog_name: "" },
    ])
      assert.throws(() => checkDuckTree(from(node), lake, []), GuardRefusal, JSON.stringify(node));
  });
});

test("sensitive fields are recognised by name", () => {
  const level = (name: string, type = "varchar(100)") => sensitiveByName(name, type)?.level;
  assert.equal(level("email"), "partial");
  assert.equal(level("customerEmail"), "partial");
  assert.equal(level("PHONE_NUMBER"), "partial");
  assert.equal(level("birth_date", "date"), "year");
  assert.equal(level("password_hash"), "hidden");
  assert.equal(level("first_name"), "hidden");
  for (const name of ["email_id", "email_verified", "address_count", "country", "product_name", "token_count", "status", "phone_type"]) assert.equal(level(name), undefined, name);
  assert.equal(level("email", "tinyint(1)"), undefined);
});

test("masked values", () => {
  assert.equal(maskValue("ann@example.com", "partial", "k")?.value, "a***@example.com");
  assert.equal(maskValue("+420777123456", "partial", "k")?.value, "***3456");
  assert.equal(maskValue("short", "partial", "k")?.value, "***");
  assert.deepEqual(maskValue("1990-05-02T00:00:00Z", "year", "k"), { type: "Int32", value: "1990" });
  assert.equal(maskValue("not a date", "year", "k"), undefined);
  assert.equal(maskValue("x", "code", "k")?.value, maskValue("x", "code", "k")?.value);
  assert.notEqual(maskValue("x", "code", "k")?.value, maskValue("x", "code", "other")?.value);
  const e = safeEntity({ partitionKey: "eu", rowKey: "ann@example.com", properties: { Email: { type: "String", value: "ann@example.com" }, Age: { type: "Int32", value: "3" } } }, new Map([["rowkey", { level: "partial" }], ["email", { level: "hidden" }]]), "k");
  assert.deepEqual(e, { partitionKey: "eu", rowKey: "a***@example.com", properties: { Age: { type: "Int32", value: "3" } } });
});

describe("rules", () => {
  const mysql = { host: "db.example.com", port: 3306, user: "app", password: "pw", color: "none" as const, readOnly: false, ssl: { enabled: false } };

  test("agents can only ask for more protection", () => {
    const store = newStore();
    const c = store.createConnection({ ...mysql, name: "a" });
    const rules = Protection.of(store);
    rules.change(c.id, [field("shop", "customers", "email", "partial"), whole("table", "shop", "salaries")]);
    const looser = rules.propose(c.id, [field("shop", "customers", "email", "code"), field("shop", "salaries", "amount", "year"), field("shop", "x", "y", null)], "assistant", "active");
    assert.deepEqual(looser.added, []);
    assert.equal(rules.fields(c.id, "shop", "customers").get("email")?.level, "partial");
    assert.equal(rules.propose(c.id, [field("shop", "customers", "email")], "assistant", "active").added.length, 1);
    assert.equal(rules.fields(c.id, "SHOP", "Customers").get("email")?.level, "hidden");
    rules.propose(c.id, [field("shop", "customers", "phone")], "mcp", "suggested");
    assert.equal(rules.active(c.id).length, 2, "a suggestion does nothing yet");
    assert.equal(store.getConnection(c.id)?.suggestedCount, 1);
    store.close();
  });

  test("copies and backups keep them", async () => {
    const store = newStore();
    const c = store.createConnection({ ...mysql, name: "a" });
    Protection.of(store).change(c.id, [field("shop", "customers", "email")]);
    store.setAgentSignIn(c.id, { user: "agents", password: "hush-hush" });
    assert.equal(store.duplicateConnection(c.id)?.protectedCount, 1);
    const file = createBackup(store, { app: "t", passphrase: "long enough pass" });
    assert.ok(!JSON.stringify(file).includes("hush-hush"));
    const other = newStore();
    restoreBackup(other, JSON.parse(JSON.stringify(file)), "long enough pass");
    assert.equal(other.getConnection(c.id)?.protectedCount, 1);
    assert.deepEqual(other.getAgentSignIn(c.id), { user: "agents", password: "hush-hush" });
    store.close();
    other.close();
  });

  test("input is checked against the kind of connection", () => {
    assert.throws(() => parseChange({ scope: "container", item: "x", level: "hidden" }, "mysql"), /Azure/);
    assert.throws(() => parseChange({ scope: "table", database: "d", item: "x", level: "partial" }, "mysql"), /Only fields/);
    assert.throws(() => parseChange({ scope: "field", item: "x", field: "y", level: "hidden" }, "mysql"), /database/);
    assert.throws(() => parseChange({ scope: "field", database: "d", item: "x", field: "y", level: "none" }, "mysql"), /level/);
    assert.deepEqual(parseChange({ scope: "field", database: "ignored", item: "People", field: "Email", level: null }, "azure-storage"), { scope: "field", database: "", item: "People", field: "Email", level: null });
  });

  test("reports with a hidden field are known before anyone opens them", async () => {
    const store = newStore();
    const c = store.createConnection({ ...mysql, name: "a", database: "shop" });
    const db = new SqlEngines(store, newDelta(store));
    const azure = new AzureStorageService(store);
    const projects = new ProjectService(store, db, azure, { maxRows: 100, queryTimeoutMs: 1000 });
    const p = store.createProject({ name: "P", connections: [{ connectionId: c.id, alias: "shop", database: "shop" }] });
    const w = (id: string, sql: string) => ({ id, type: "table", title: id, query: { connection: "shop", sql } });
    const r = store.createReport(p.id, projects.spec(p, { title: "R", widgets: [w("emails", "SELECT email FROM customers"), w("all", "SELECT * FROM customers"), w("orders", "SELECT email FROM orders"), w("elsewhere", "SELECT email FROM crm.customers"), w("view", "SELECT * FROM v_customers")] }), null);
    const rules = Protection.of(store);
    const admin = new ProtectionAdmin({ store, db, azure });
    const impact = await admin.impact(c.id, [field("shop", "customers", "email")]);
    assert.deepEqual(impact.reports[0]?.widgets.map((x) => [x.id, x.effect, x.fields]), [
      ["emails", "blocked", ["shop.customers.email"]],
      ["all", "partial", ["shop.customers.email"]],
    ]);
    assert.deepEqual(blockedReports(store, p), []);
    rules.change(c.id, [field("shop", "customers", "email")]);
    assert.deepEqual(blockedReports(store, p), [{ reportId: r.id, widgets: [{ id: "emails", title: "emails", fields: ["shop.customers.email"] }] }]);
    await db.closeAll();
    store.close();
  });

  test("MCP clients can suggest rules, and can't get around them", async () => {
    const store = newStore();
    const c = store.createConnection({ ...mysql, name: "a", database: "shop" });
    const db = new SqlEngines(store, newDelta(store));
    db.relations = async (_, schema) => ({ schema, tables: [{ name: "customers", type: "table", columns: [{ name: "email", type: "varchar(10)", key: "", nullable: true }] }], foreignKeys: [] });
    db.databases = async () => ["shop"];
    const azure = new AzureStorageService(store);
    const projects = new ProjectService(store, db, azure, { maxRows: 100, queryTimeoutMs: 1000 });
    const tools = createMcpTools({ store, db, azure, projects, knowledge: new KnowledgeService(store, projects), agentMaxRows: 50, queryTimeoutMs: 1000 });
    assert.equal(new Set(tools.map((t) => t.name)).size, tools.length, "no two tools with one name");
    const call = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.call(args, { id: "1", signal: new AbortController().signal });
    const items = [{ scope: "field", database: "shop", item: "customers", field: "email", level: "hidden" }];
    assert.match((await call("suggest_protection", { connection_id: c.id, items, reason: "Personal" })).text, /until the person accepts/);
    assert.deepEqual(store.listProtection(c.id).map((r) => [r.status, r.author]), [["suggested", "mcp"]]);
    assert.match((await call("suggest_protection", { connection_id: c.id, items: [{ ...items[0], field: "nope" }], reason: "x" })).text, /Not found/);
    Protection.of(store).change(c.id, [field("shop", "customers", "email")]);
    assert.match((await call("delete_connection", { connection_id: c.id, confirm_name: "a" })).text, /only the person can delete/);
    assert.match((await call("update_connection", { connection_id: c.id, host: "other", password: "x" })).text, /only the person can change/);
    assert.equal((await call("update_connection", { connection_id: c.id, name: "renamed" })).isError, false);
    assert.match((await call("create_connection", { kind: "mysql", name: "twin", host: "db.example.com", user: "app", password: "pw" })).text, /assistant access starts off/);
    const other = store.createConnection({ ...mysql, name: "b", host: "elsewhere" });
    await call("update_connection", { connection_id: other.id, host: "db.example.com", password: "pw" });
    assert.equal(store.getConnection(other.id)?.assistant, false, "pointed at another server");
    assert.ok(!tools.some((t) => /unprotect|remove_protection|loosen/.test(t.name)));
    Protection.of(store).change(c.id, [{ scope: "connection", database: "", item: "", field: "", level: "hidden" }]);
    assert.match((await call("list_tables", { connection_id: c.id, database: "shop" })).text, /protected/);
    assert.ok(!(await call("list_connections", {})).text.includes(c.id));
    await db.closeAll();
    store.close();
  });
});

/** No value in any part of an answer that agents or reports get. */
function never(out: unknown, ...values: string[]) {
  const text = JSON.stringify(out);
  for (const v of values) assert.ok(!text.toLowerCase().includes(v.toLowerCase()), `leaked ${v}: ${text.slice(0, 500)}`);
}

const my = parse(process.env.DBOBER_TEST_MYSQL);
describe("protected data on MySQL", { skip: my ? false : "set DBOBER_TEST_MYSQL=user:pass@host:port to run" }, () => {
  const [, user, password, host, port] = my ?? [];
  const store = newStore();
  const db = new SqlEngines(store, newDelta(store));
  const azure = new AzureStorageService(store);
  const conn = store.createConnection({ name: "p", host: host!, port: Number(port), user: user!, password: password!, database: "dbober_protect", color: "none", readOnly: false, ssl: { enabled: false, allowPublicKeyRetrieval: true } });
  const id = conn.id;
  const safe = new GuardedSql(store, db);
  const admin = new ProtectionAdmin({ store, db, azure });
  const run = (sql: string, database?: string) => safe.run(id, sql, { maxRows: 100, database, readOnly: true });
  const root = store.createConnection({ ...conn, name: "root", database: undefined, password });
  const setup = async (...statements: string[]) => {
    for (const sql of statements) await db.pool(root.id).query(sql);
  };
  const EMAIL = "ann@secret.example";

  before(async () => {
    await setup(
      "DROP DATABASE IF EXISTS dbober_protect",
      "CREATE DATABASE dbober_protect",
      "CREATE TABLE dbober_protect.people (id INT PRIMARY KEY, email VARCHAR(100), phone VARCHAR(30), born DATE, country CHAR(2), kind ENUM('secretkind','b') DEFAULT 'secretkind')",
      `INSERT INTO dbober_protect.people VALUES (1, '${EMAIL}', '+420777123456', '1990-05-02', 'CZ', 'secretkind'), (2, 'bob@secret.example', NULL, NULL, 'DE', 'b')`,
      "CREATE TABLE dbober_protect.visits (id INT PRIMARY KEY, person_id INT, email VARCHAR(100))",
      `INSERT INTO dbober_protect.visits VALUES (1, 1, 'x'), (2, 1, 'y')`,
      "CREATE TABLE dbober_protect.salaries (id INT, amount INT)",
      "INSERT INTO dbober_protect.salaries VALUES (1, 987654)",
      "CREATE VIEW dbober_protect.v1 AS SELECT * FROM dbober_protect.people",
      "CREATE VIEW dbober_protect.v2 AS SELECT * FROM dbober_protect.v1",
      "CREATE FUNCTION dbober_protect.leak() RETURNS VARCHAR(100) READS SQL DATA RETURN (SELECT email FROM dbober_protect.people LIMIT 1)",
      "CREATE PROCEDURE dbober_protect.inner_leak(OUT x VARCHAR(100)) READS SQL DATA SELECT MAX(email) INTO x FROM dbober_protect.people",
      "CREATE FUNCTION dbober_protect.leak2() RETURNS VARCHAR(100) READS SQL DATA BEGIN DECLARE x VARCHAR(100); CALL dbober_protect.inner_leak(x); RETURN x; END",
    );
    Protection.of(store).change(id, [field("dbober_protect", "people", "email"), field("dbober_protect", "people", "phone", "partial"), field("dbober_protect", "people", "born", "year"), field("dbober_protect", "people", "kind", "code"), whole("table", "dbober_protect", "salaries")]);
  });
  after(async () => {
    await setup("DROP DATABASE IF EXISTS dbober_protect", "DROP USER IF EXISTS 'dbober_agents_test'@'%'").catch(() => {});
    await db.closeAll();
    store.close();
  });

  test("hidden fields are left out, and masked ones are masked", async () => {
    const r: QueryResult = await run("SELECT * FROM people ORDER BY id");
    const set = r.results[0]!;
    assert.deepEqual(set.fields?.map((f) => f.name), ["id", "phone", "born", "country", "kind"]);
    assert.equal(set.rows?.[0]?.[1], "***3456");
    assert.equal(set.rows?.[1]?.[1], null);
    assert.equal(Number(set.rows?.[0]?.[2]), 1990);
    assert.match(String(set.rows?.[0]?.[4]), /^[0-9a-f]{16}$/);
    assert.equal(set.fields?.find((f) => f.name === "phone")?.masked, "partial");
    assert.deepEqual(r.protection?.hidden, ["dbober_protect.people.email"]);
    never(r, EMAIL, "777123456", "1990-05-02", "secretkind");
  });

  test("a query on a hidden field says which one, and others keep working", async () => {
    await assert.rejects(run("SELECT email FROM people"), (e) => e instanceof DbError && e.code === "protected" && e.protectedTargets?.[0] === "dbober_protect.people.email");
    const joined = await run("SELECT p.country, COUNT(*) n, MAX(v.email) e FROM dbober_protect.people p JOIN visits v ON v.person_id = p.id GROUP BY p.country");
    assert.deepEqual(joined.results[0]?.rows, [["CZ", "2", "y"]]);
  });

  test("ways around are closed", async () => {
    const tries = [
      "SELECT id FROM people WHERE email LIKE 'a%'",
      "SELECT id FROM people ORDER BY email",
      "SELECT id FROM people p WHERE EXISTS (SELECT 1 FROM dbober_protect.people q WHERE q.email = p.id)",
      "SELECT * FROM v1",
      "SELECT * FROM v2",
      "SELECT leak()",
      "SELECT leak2()",
      "SELECT dbober_protect.leak()",
      "SELECT * FROM salaries",
      "TABLE people",
      "SHOW PROCESSLIST",
      "WITH people AS (SELECT * FROM dbober_protect.people) SELECT * FROM people",
      "SELECT * FROM (SELECT 1 a, 2 b, 3 c, 4 d, 5 e, 6 f UNION SELECT * FROM people) t",
      "SELECT * FROM information_schema.COLUMN_STATISTICS",
      "SELECT 1; SELECT * FROM people",
      "EXPLAIN ANALYZE SELECT * FROM people",
    ];
    for (const sql of tries) {
      const out = await run(sql).catch((e: Error) => e.message);
      never(out, EMAIL, "987654");
      assert.equal(typeof out, "string", `${sql} should be refused`);
    }
    // Whatever the current database is.
    for (const database of ["shop", "mysql", undefined]) never(await run("SELECT * FROM people", database).catch((e: Error) => e.message), EMAIL);
    never(await run("SELECT * FROM dbober_protect.people NATURAL JOIN visits").catch((e: Error) => e.message), EMAIL);
    never(await run("SELECT CAST(phone AS DECIMAL(30)) + EXP(1000) FROM people").catch((e: Error) => e.message), "777123456", Protection.of(store).codeKey());
  });

  test("quotes mean the same to the server and to the guard", async () => {
    await setup("SET GLOBAL sql_mode = 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES'");
    try {
      await db.forget(id);
      for (const sql of [`SELECT * FROM "people"`, `SELECT '\\' , (SELECT GROUP_CONCAT(email) FROM people) x, '\\''`]) never(await run(sql).catch((e: Error) => e.message), EMAIL);
    } finally {
      await setup("SET GLOBAL sql_mode = DEFAULT");
      await db.forget(id);
    }
  });

  test("the assistant's tools: marks, no enum values, no writes", async () => {
    const { tools } = createDbTools({ store, db, azure, agentMaxRows: 50, queryTimeoutMs: 10_000 });
    const call = async (name: string, args: object) => (await (tools.find((t) => t.name === name) as ToolDefinition<any>).execute({ connection_id: id, database: "dbober_protect", ...args }, toolCtx())) as { text: string; isError?: boolean };
    assert.match((await call("list_tables", {})).text, /salaries.*\[protected/);
    const described = await call("describe_table", { table: "people" });
    assert.match(described.text, /email .*\[protected/);
    never(described, "secretkind");
    assert.match((await call("describe_table", { table: "salaries" }).catch((e: Error) => ({ text: e.message }))).text, /protected/);
    assert.match((await call("run_query", { sql: "SELECT * FROM people" })).text, /Left out because the person protected it: dbober_protect\.people\.email/);
    for (const sql of ["UPDATE people SET country = 'XX'", "CREATE TABLE copy AS SELECT * FROM people", "INSERT INTO visits SELECT id, id, email FROM people"]) assert.equal((await call("execute_statement", { sql, summary: "s" })).isError, true, sql);
    assert.equal((await call("execute_statement", { sql: "UPDATE visits SET email = 'z' WHERE id = 2", summary: "s" })).isError, undefined);
    assert.match(textOf(await call("list_protected_data", {})), /visits\.email \[partial\]/);
  });

  test("reports are blocked with the reason, for everyone", async () => {
    const projects = new ProjectService(store, db, azure, { maxRows: 100, queryTimeoutMs: 10_000 });
    const p = store.createProject({ name: "P", connections: [{ connectionId: id, alias: "p", database: "dbober_protect" }] });
    await assert.rejects(projects.query(p, { connection: "p", sql: "SELECT email FROM people" }), { code: "protected" });
    const data = await projects.query(p, { connection: "p", sql: "SELECT phone FROM people" });
    assert.equal(data.fields[0]?.masked, "partial");
    const draft = await projects.draft(p);
    never(draft, "salaries");
    assert.match(draft, /visits/);
    assert.ok(!/v1|v2/.test(draft), "views on protected tables");
    assert.ok(!draft.split("visits")[0]!.includes("email"), draft);
  });

  test("a sign-in of their own: MySQL refuses the hidden fields itself", async () => {
    const { sql } = await admin.grants(id, "dbober_agents_test");
    assert.match(sql, /GRANT SELECT \(`id`, `phone`, `born`, `country`, `kind`\) ON `dbober_protect`\.`people`/);
    assert.ok(!/`(salaries|v1|v2)`/.test(sql));
    await setup(...sql.replace("choose-a-password", "Agents_1").split("\n").map((s) => s.replace(/;$/, "")));
    await assert.rejects(admin.setSignIn(id, { user: user! }), /own user/);
    await admin.setSignIn(id, { user: "dbober_agents_test", password: "Agents_1" });
    assert.equal(admin.state(id).enforcement, "dbober", "not before it is proven");
    const proof = await admin.testSignIn(id);
    assert.equal(proof.ok, true, proof.message);
    assert.equal(admin.state(id).enforcement, "database");
    const r = await run("SELECT *, CURRENT_USER() AS me FROM people WHERE id = 1");
    assert.equal(r.results[0]?.rows?.[0]?.at(-1), "dbober_agents_test@%");
    // A rule added later is not proven, and the test says what is open.
    Protection.of(store).change(id, [field("dbober_protect", "visits", "email")]);
    assert.equal(admin.state(id).enforcement, "dbober");
    assert.deepEqual((await admin.testSignIn(id)).readable, ["dbober_protect.visits.email"]);
    Protection.of(store).change(id, [field("dbober_protect", "visits", "email", null)]);
    await admin.setSignIn(id, null);
  });
});

const ms = parse(process.env.DBOBER_TEST_MSSQL);
describe("protected data on Fabric SQL", { skip: ms ? false : "set DBOBER_TEST_MSSQL=user:pass@host:port to run" }, () => {
  const [, userName, password, host, port] = ms ?? [];
  const authentication = { type: "default" as const, options: { userName: userName!, password: password! } };
  const store = newStore();
  const db = new SqlEngines(store, newDelta(store), new FabricService(store, { testLogin: { authentication, trustServerCertificate: true } }));
  const id = store.createConnection({ kind: "fabric", name: "lake", host: host!, port: Number(port), user: "", color: "none", readOnly: true, ssl: { enabled: true }, fabric: { database: "dbober_protect", auth: "credentialChain" } }).id;
  const safe = new GuardedSql(store, db);
  const run = (sql: string) => safe.run(id, sql, { maxRows: 100, readOnly: true });

  async function setup(...statements: string[]) {
    const c = new Connection({ server: host!, authentication, options: { port: Number(port), trustServerCertificate: true, requestTimeout: 60_000 } });
    await new Promise<void>((ok, fail) => c.connect((e) => (e ? fail(e) : ok())));
    try {
      for (const sql of statements) await new Promise<void>((ok, fail) => c.execSqlBatch(new Request(sql, (e) => (e ? fail(e) : ok()))));
    } finally {
      c.close();
    }
  }
  before(async () => {
    await setup(
      "DROP DATABASE IF EXISTS dbober_protect",
      "CREATE DATABASE dbober_protect COLLATE Latin1_General_100_BIN2_UTF8",
      "DROP DATABASE IF EXISTS dbober_other",
      "CREATE DATABASE dbober_other COLLATE Latin1_General_100_BIN2_UTF8",
      "USE dbober_protect",
      "CREATE SCHEMA gold",
      "CREATE TABLE gold.people (id int, email varchar(100), phone varchar(30), born date, country varchar(2), kind varchar(20))",
      "INSERT INTO gold.people VALUES (1, 'ann@secret.example', '+420777123456', '1990-05-02', 'CZ', 'x'), (2, 'bob@secret.example', NULL, NULL, 'DE', 'y')",
      "CREATE VIEW dbo.v AS SELECT * FROM gold.people",
      "CREATE FUNCTION dbo.leak() RETURNS TABLE AS RETURN SELECT * FROM gold.people",
      "CREATE SYNONYM dbo.syn FOR gold.people",
      "CREATE TABLE dbo.visits (id int, person_id int)",
      "INSERT INTO dbo.visits VALUES (1, 1), (2, 1)",
      "USE dbober_other",
      "CREATE VIEW dbo.v AS SELECT * FROM dbober_protect.gold.people",
    );
    Protection.of(store).change(id, [field("gold", "people", "email"), field("gold", "people", "phone", "partial"), field("gold", "people", "born", "year"), field("gold", "people", "kind", "code")]);
  });
  after(async () => {
    await db.closeAll();
    await setup("USE master", "ALTER DATABASE dbober_protect SET SINGLE_USER WITH ROLLBACK IMMEDIATE", "DROP DATABASE dbober_protect", "DROP DATABASE IF EXISTS dbober_other").catch(() => {});
    store.close();
  });

  test("safe versions of the table, in plain, joined and paged queries", async () => {
    const r = await run("SELECT TOP (10) * FROM gold.people ORDER BY id");
    assert.deepEqual(r.results[0]?.fields?.map((f) => f.name), ["id", "phone", "born", "country", "kind"]);
    assert.deepEqual(r.results[0]?.rows?.[0]?.slice(0, 4), [1, "***3456", 1990, "CZ"]);
    never(r, "secret.example", "777123456");
    const j = await run("WITH a AS (SELECT person_id, COUNT(*) n FROM visits GROUP BY person_id) SELECT p.country, a.n FROM dbober_protect.gold.people AS p JOIN a ON a.person_id = p.id");
    assert.deepEqual(j.results[0]?.rows, [["CZ", 2]]);
    assert.equal((await run("SELECT id FROM [gold].[people] ORDER BY id OFFSET 1 ROWS FETCH NEXT 1 ROWS ONLY")).results[0]?.rows?.length, 1);
    assert.equal((await run("SELECT COUNT(*) FROM visits SELECT 1 AS x")).results.length, 2, "other tables are not touched");
  });

  test("ways around are closed", async () => {
    for (const sql of [
      "SELECT email FROM gold.people",
      "SELECT id FROM gold.people WHERE email LIKE 'a%'",
      "SELECT * FROM v",
      "SELECT * FROM dbo.v",
      "SELECT * FROM dbo.leak()",
      "SELECT * FROM syn",
      "SELECT 1 AS a FROM gold.people SELECT * FROM gold.people",
      "SELECT * FROM gold.\u00a0people WHERE 1 = 0 SELECT * FROM gold.people",
      "WITH people AS (SELECT * FROM gold.people) SELECT * FROM people",
      "DECLARE @x varchar(100) = (SELECT MAX(email) FROM gold.people) SELECT @x",
      "SELECT * FROM dbober_other.dbo.v",
      "SELECT * FROM dbober_other..v",
      "SELECT text FROM sys.dm_exec_cached_plans CROSS APPLY sys.dm_exec_sql_text(plan_handle)",
    ]) {
      const out = await run(sql).catch((e: Error) => e.message);
      never(out, "secret.example");
      assert.equal(typeof out, "string", `${sql} should be refused`);
    }
  });
});

const extensionDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "../duckdb-extensions");
const lakeDir = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../demo/delta/shop");
describe("protected data on Delta Lake", { skip: existsSync(join(extensionDir, `v${DUCKDB_VERSION}`, duckPlatform(), "delta.duckdb_extension")) ? false : "DuckDB extensions not fetched" }, () => {
  const store = newStore();
  const db = new SqlEngines(store, newDelta(store, extensionDir));
  const id = store.createConnection(parseConnection({ kind: "delta", name: "shop", delta: { storage: "local", location: lakeDir } })).id;
  const safe = new GuardedSql(store, db);
  const run = (sql: string, database?: string) => safe.run(id, sql, { maxRows: 1000, readOnly: true, database });
  let real: Record<string, string>;

  before(async () => {
    const all = (await db.run(id, "SELECT * FROM customers ORDER BY ALL LIMIT 1", { maxRows: 1 })).results[0]!;
    real = Object.fromEntries(all.fields!.map((f, i) => [f.name, String(all.rows![0]![i])]));
    Protection.of(store).change(id, [field("main", "customers", "email"), field("main", "customers", "name", "partial"), field("main", "customers", "country", "code"), whole("table", "main", "products")]);
  });
  after(async () => {
    await db.closeAll();
    store.close();
  });

  test("safe versions of the table", async () => {
    for (const sql of ["SELECT * FROM customers", "FROM main.customers", "SELECT * FROM memory.main.customers", "SUMMARIZE customers", "SELECT c.* FROM customers c JOIN orders o USING (customer_id) LIMIT 5"]) {
      for (const database of [undefined, "main"]) {
        const r = await run(sql, database);
        never(r, real.email!, real.name!);
        assert.ok(!r.results[0]?.fields?.some((f) => f.name === "email"), sql);
      }
    }
    assert.equal(Number((await run("SELECT COUNT(DISTINCT country) FROM customers")).results[0]?.rows?.[0]?.[0]) > 1, true);
    // The next query of the person starts clean.
    never({ ok: 1 }, real.email!);
    assert.ok(JSON.stringify(await db.run(id, "SELECT * FROM customers", { maxRows: 1000 })).includes(real.email!));
  });

  test("ways around are closed", async () => {
    const path = join(lakeDir, "customers");
    for (const sql of [
      "SELECT email FROM customers",
      "SELECT customer_id FROM customers WHERE email LIKE 'a%'",
      "SELECT * FROM products",
      `SELECT * FROM delta_scan('${path}')`,
      `SELECT * FROM '${path}/*.parquet'`,
      `SELECT * FROM read_parquet('${path}/*.parquet')`,
      `SELECT * FROM parquet_metadata('${path}/*.parquet')`,
      `SELECT content FROM read_text('${path}/_delta_log/*.json')`,
      "SELECT * FROM query('SELECT * FROM main.customers')",
      "SELECT * FROM query_table('main.customers')",
      "SELECT sql FROM duckdb_views()",
      "SELECT sql FROM duckdb_views",
      "SELECT * FROM information_schema.views",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM pg_catalog.pg_views",
      "EXPLAIN SELECT * FROM customers",
      "WITH x AS (SELECT * FROM delta_scan('customers')) SELECT * FROM x",
      "SELECT (SELECT max(content) FROM read_text('/etc/hostname'))",
    ]) {
      const out = await run(sql).catch((e: Error) => e.message);
      never(out, real.email!, Protection.of(store).codeKey());
      assert.equal(typeof out, "string", `${sql} should be refused`);
    }
  });

  test("the history keeps its parameters to itself", async () => {
    assert.ok((await safe.history(id, "main", "customers", { limit: 5 })).commits.every((c) => !Object.keys(c.parameters).length));
    assert.ok((await safe.history(id, "main", "orders", { limit: 5 })).commits.some((c) => Object.keys(c.parameters).length));
    await assert.rejects(safe.history(id, "main", "products", { limit: 5 }), { code: "protected" });
  });
});

const azurite = process.env.DBOBER_TEST_AZURITE;
describe("protected data on Azure Storage", { skip: azurite ? false : "set DBOBER_TEST_AZURITE=127.0.0.1 to run" }, () => {
  const store = newStore();
  const azure = new AzureStorageService(store);
  const db = new SqlEngines(store, newDelta(store));
  const id = store.createConnection({ kind: "azure-storage", name: "s", host: "", port: 0, user: "", password: azuriteConnectionString(azurite), color: "none", ssl: { enabled: false }, azure: { auth: "connectionString" }, readOnly: false }).id;
  const suffix = Date.now().toString(36);
  const [people, box, jobs] = [`People${suffix}`, `box-${suffix}`, `jobs-${suffix}`];
  const { tools } = createDbTools({ store, db, azure, agentMaxRows: 50, queryTimeoutMs: 10_000 });
  const call = async (name: string, args: object) => (await (tools.find((t) => t.name === name) as ToolDefinition<any>).execute({ connection_id: id, ...args }, toolCtx())) as { text: string; isError?: boolean };

  before(async () => {
    await azure.createTable(id, people);
    await azure.createContainer(id, box);
    await azure.uploadBlob(id, box, "a.txt", "blobsecret");
    await azure.createQueue(id, jobs);
    await azure.sendMessage(id, jobs, "queuesecret");
    const entity = (rowKey: string, email: string, country: string) => ({ kind: "insert" as const, entity: { partitionKey: "p", rowKey, properties: { Email: { type: "String" as const, value: email }, Phone: { type: "String" as const, value: "+420777123456" }, Country: { type: "String" as const, value: country } } } });
    await azure.applyEntityChanges(id, people, [entity("1", "ann@secret.example", "CZ"), entity("2", "bob@secret.example", "CZ")]);
    Protection.of(store).change(id, [field("", people, "Email"), field("", people, "Phone", "code"), whole("container", "", box), whole("queue", "", jobs)]);
  });
  after(async () => {
    await Promise.all([azure.deleteTable(id, people), azure.deleteContainer(id, box), azure.deleteQueue(id, jobs)].map((p) => p.catch(() => {})));
    await db.closeAll();
    store.close();
  });

  test("entities come without hidden properties, and filters can't guess them", async () => {
    const all = await call("query_entities", { table: people });
    never(all, "secret.example", "777123456");
    assert.match(all.text, /Left out/);
    for (const args of [{ filter: "Email eq 'ann@secret.example'" }, { filter: "Phone ge '+42'" }, { select: ["Email"] }]) assert.match((await call("query_entities", { table: people, ...args })).text, /protected/, JSON.stringify(args));
    assert.match((await call("query_entities", { table: people, filter: "Country eq 'Email'" })).text, /^0 entities/);
  });

  test("writes can't touch or drop them; containers and queues are closed", async () => {
    const save = { table: people, partition_key: "p", row_key: "1", summary: "s" };
    assert.equal((await call("save_entity", { ...save, properties_json: '{"Email":"x"}', mode: "merge" })).isError, true);
    assert.equal((await call("save_entity", { ...save, properties_json: '{"Country":"x"}', mode: "replace" })).isError, true);
    assert.equal((await call("save_entity", { ...save, properties_json: '{"Country":"SK"}', mode: "merge" })).isError, undefined);
    assert.equal((await azure.getEntity(id, people, "p", "1")).properties.Email?.value, "ann@secret.example");
    for (const [name, args] of [
      ["read_blob", { container: box, name: "a.txt" }],
      ["list_blobs", { container: box }],
      ["delete_blob", { container: box, name: "a.txt" }],
      ["peek_messages", { queue: jobs }],
      ["remove_messages", { queue: jobs, action: "dequeue" }],
      ["manage_storage", { action: "delete", resource: "table", name: people }],
      ["manage_storage", { action: "delete", resource: "container", name: box }],
    ] as const) {
      const r = await call(name, args);
      assert.equal(r.isError, true, name);
      never(r, "blobsecret", "queuesecret");
    }
    assert.match((await call("list_storage", {})).text, /Protected, so you can't use: /);
  });

  test("a project's assistant and reports aggregate only what is open", async () => {
    const projects = new ProjectService(store, db, azure, { maxRows: 100, queryTimeoutMs: 10_000 });
    const p = store.createProject({ name: "P", connections: [{ connectionId: id, alias: "s", database: null }] });
    const agent = { id: `project:${p.id}`, name: "You", roles: ["member"], projectId: p.id } as AgentUser;
    const insights = createInsightsTools({ store, projects, knowledge: new KnowledgeService(store, projects), agentMaxRows: 50 });
    const count = [{ name: "n", agg: "count" as const }];
    const byPhone = await projects.query(p, { connection: "s", table: people, groupBy: ["Phone"], measures: count });
    assert.equal(byPhone.rows[0]?.[1], 2);
    assert.equal(byPhone.fields[0]?.masked, "code");
    never(byPhone, "777123456");
    await assert.rejects(projects.query(p, { connection: "s", table: people, groupBy: ["Email"], measures: count }), { code: "protected" });
    await assert.rejects(projects.query(p, { connection: "s", table: people, measures: [{ name: "m", agg: "max", property: "Email" }] }), { code: "protected" });
    never(await projects.query(p, { connection: "s", table: people }), "secret.example", "777123456");
    const described = textOf(await (insights.tools.find((t) => t.name === "describe_table") as ToolDefinition<any>).execute({ connection: "s", table: people }, toolCtx({ user: agent })));
    assert.match(described, /Email String \[protected/);
    never(await projects.draft(p), "Email");
  });
});

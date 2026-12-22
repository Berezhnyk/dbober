/**
 * Fabric SQL connections against a SQL Server, which speaks the same protocol and enough of the
 * same T-SQL. The Microsoft Entra sign-in and Fabric's own limits are not covered here.
 *   docker run -d -p 1433:1433 -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD=... mcr.microsoft.com/mssql/server:2022-latest
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ToolContext, ToolDefinition } from "@klymbak/server";
import { Connection, Request } from "tedious";
import { createDbTools } from "../src/agent.ts";
import { AzureStorageService } from "../src/azure.ts";
import { SecretBox } from "../src/crypto.ts";
import { DeltaService } from "../src/delta.ts";
import { SqlEngines } from "../src/engines.ts";
import { FabricService } from "../src/fabric.ts";
import { ProjectService } from "../src/projects.ts";
import { Store } from "../src/store.ts";

const target = process.env.DBOBER_TEST_MSSQL;
const match = target ? /^([^:]+):([^@]*)@([^:]+):(\d+)$/.exec(target) : null;

const newStore = () => new Store(mkdtempSync(join(tmpdir(), "dbober-fabric-")), SecretBox.fromSecret("test"));
const noDelta = (store: Store) => new DeltaService(store, { extensionDir: "", dataDir: tmpdir(), localRoots: "off", memoryLimit: "256MB", threads: 1 });
const input = (host: string, port: number) => ({
  kind: "fabric" as const,
  name: "lakehouse",
  host,
  port,
  user: "",
  color: "none" as const,
  readOnly: true,
  ssl: { enabled: true },
  fabric: { database: "dbober_fabric", auth: "credentialChain" as const },
});

test("a saved Fabric connection keeps its settings, and refuses a server that is not Fabric's", async () => {
  const store = newStore();
  const db = new SqlEngines(store, noDelta(store));
  const c = store.createConnection(input("evil.example.com", 1433));
  assert.deepEqual(store.getConnection(c.id)?.fabric, { database: "dbober_fabric", auth: "credentialChain" });
  assert.equal(store.duplicateConnection(c.id)?.fabric?.database, "dbober_fabric");
  await assert.rejects(db.databases(c.id), { code: "bad_host" });
  store.close();
});

describe("Fabric SQL", { skip: match ? false : "set DBOBER_TEST_MSSQL=user:pass@host:port to run" }, () => {
  const [, userName, password, host, port] = match ?? [];
  const authentication = { type: "default" as const, options: { userName: userName!, password: password! } };
  const store = newStore();
  const fabric = new FabricService(store, { testLogin: { authentication, trustServerCertificate: true } });
  const db = new SqlEngines(store, noDelta(store), fabric);
  const conn = store.createConnection(input(host!, Number(port)));
  const id = conn.id;

  /** Runs setup statements, which DBober itself refuses. */
  async function admin(...statements: string[]) {
    const c = new Connection({ server: host!, authentication, options: { port: Number(port), trustServerCertificate: true, requestTimeout: 60_000 } });
    await new Promise<void>((ok, fail) => c.connect((e) => (e ? fail(e) : ok())));
    try {
      for (const sql of statements) await new Promise<void>((ok, fail) => c.execSqlBatch(new Request(sql, (e) => (e ? fail(e) : ok()))));
    } finally {
      c.close();
    }
  }

  before(async () => {
    await admin(
      "DROP DATABASE IF EXISTS dbober_fabric",
      "CREATE DATABASE dbober_fabric COLLATE Latin1_General_100_BIN2_UTF8",
      "USE dbober_fabric",
      "CREATE SCHEMA gold",
      "CREATE TABLE gold.device (id int NOT NULL CONSTRAINT pk_device PRIMARY KEY, name varchar(50))",
      `CREATE TABLE dbo.[odd ]] name] (id bigint NOT NULL, device_id int CONSTRAINT fk_device REFERENCES gold.device (id), amount decimal(38,10), small decimal(9,2),
         at datetime2(6), day date, clock time(3), ok bit, raw varbinary(8), [Text] varchar(max))`,
      "INSERT INTO gold.device VALUES (1, 'Měřič'), (2, 'o''hm')",
      `INSERT INTO dbo.[odd ]] name] VALUES (9007199254740993, 1, 1234567890123456789012345678.0123456789, 1.5, '2026-12-22 10:11:12.123456', '2026-12-22', '01:02:03.450', 1, 0x01ff, 'žluť'),
         (2, 2, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL)`,
      "CREATE TABLE dbo.big (n int NOT NULL, day varchar(10))",
      "INSERT INTO dbo.big SELECT TOP (300000) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), '2026-12-2' + CAST(ABS(CHECKSUM(NEWID())) % 3 AS varchar(1)) FROM sys.all_columns a CROSS JOIN sys.all_columns b",
      "CREATE VIEW gold.names AS SELECT name FROM gold.device",
    );
  });
  after(async () => {
    await db.closeAll();
    await admin("ALTER DATABASE dbober_fabric SET SINGLE_USER WITH ROLLBACK IMMEDIATE", "DROP DATABASE dbober_fabric");
    store.close();
  });

  test("tests a connection", async () => {
    assert.match((await db.test(conn)).summary, /Connected to dbober_fabric .* 4 tables and views/);
    await assert.rejects(db.test({ ...conn, fabric: { ...conn.fabric!, database: "nope" } }), /database "nope" exists/);
  });

  test("reads schemas, tables, keys and views", async () => {
    assert.deepEqual(await db.databases(id), ["dbo", "gold"]);
    assert.deepEqual(
      (await db.tables(id, "gold")).map((t) => [t.name, t.type]),
      [["device", "table"], ["names", "view"]],
    );
    const t = await db.table(id, "dbo", "odd ] name");
    assert.deepEqual(
      t.columns.map((c) => c.type),
      ["bigint", "int", "decimal(38,10)", "decimal(9,2)", "datetime2(6)", "date", "time(3)", "bit", "varbinary(8)", "varchar(max)"],
    );
    assert.deepEqual([t.foreignKeys[0]?.refSchema, t.foreignKeys[0]?.refTable, t.foreignKeys[0]?.columns], ["gold", "device", ["device_id"]]);
    assert.match(t.ddl, /CREATE TABLE \[dbo\]\.\[odd \]\] name\]/);
    const device = await db.table(id, "gold", "device");
    assert.deepEqual(device.primaryKey, ["id"]);
    assert.equal(device.referencedBy[0]?.table, "odd ] name");
    assert.match((await db.table(id, "gold", "names")).ddl, /CREATE VIEW/);
    const r = await db.relations(id, "dbo");
    assert.equal(r.foreignKeys.length, 1);
    assert.equal(r.tables.find((x) => x.name === "big")?.columns.length, 2);
    await assert.rejects(db.table(id, "dbo", "nope"), { code: "not_found" });
  });

  test("shows rows with exact values", async () => {
    const p = await db.rows(id, "dbo", "odd ] name", { orderBy: "id", orderDir: "desc" });
    assert.deepEqual(p.rows[0], ["9007199254740993", 1, "1234567890123456789012345678.0123456789", 1.5, "2026-12-22 10:11:12.123456", "2026-12-22", "01:02:03.45", true, "0x01ff", "žluť"]);
    assert.equal(p.total, 2);
    assert.equal(p.sql, "SELECT TOP (100) * FROM [dbo].[odd ]] name] ORDER BY [id] DESC");
  });

  test("filters, sorts and pages, and counts afterwards", async () => {
    const first = await db.rows(id, "dbo", "big", { limit: 50 });
    assert.deepEqual([first.rows.length, first.total, first.countLater], [50, null, true]);
    assert.equal(await db.countRows(id, "dbo", "big", {}), 300_000);
    assert.deepEqual((await db.rows(id, "dbo", "big", { limit: 2, offset: 10, orderBy: "n" })).rows.map((r) => r[0]), [11, 12]);
    assert.equal((await db.rows(id, "dbo", "big", { limit: 2, offset: 10 })).rows.length, 2);
    const filter = (column: string, op: "=" | "like" | ">=" | "is null", value?: string) => db.rows(id, "dbo", "big", { filters: [{ column, op, value }] });
    assert.equal((await filter("n", "=", "7")).total, 1);
    assert.equal((await filter("n", "=", "seven")).total, 0);
    assert.equal((await filter("n", "like", "12345%")).total, 11);
    assert.equal((await filter("day", "=", "' OR 1=1 --")).total, 0);
    assert.equal((await db.rows(id, "gold", "device", { filters: [{ column: "name", op: "=", value: "Měřič" }] })).total, 1);
    await assert.rejects(filter("nope", "=", "1"), /Unknown column/);
  });

  test("runs scripts, stops at the row limit, and keeps the connection usable", async () => {
    const t0 = performance.now();
    const r = await db.run(id, "DECLARE @n int = 5;\nSELECT n FROM big WHERE n <= @n ORDER BY n;\nSELECT a.* FROM big a CROSS JOIN big b", { maxRows: 3 });
    assert.deepEqual(r.results.map((s) => [s.rows?.length, s.truncated]), [[3, true], [3, true]]);
    assert.ok(performance.now() - t0 < 10_000);
    const again = await db.run(id, "SELECT 1 AS a, 'x' AS a", { maxRows: 3 });
    assert.deepEqual(again.results[0]?.rows, [[1, "x"]]);
    await assert.rejects(db.run(id, "SELECT 1;\nSELECT * FROM nope", { maxRows: 3 }), { code: "208", statementOffset: 10 });
  });

  test("refuses writes everywhere", async () => {
    for (const sql of ["DROP TABLE big", "SELECT 1 DROP TABLE big", "SELECT * INTO big2 FROM big", "SELECT 1; DELETE FROM big"])
      await assert.rejects(db.run(id, sql, { maxRows: 1 }), { code: "read_only" });
    await assert.rejects(db.applyRowChanges(id, "dbo", "big", [{ kind: "delete", key: { n: 1 } }]), { code: "read_only" });
    await assert.rejects(db.executeInTransaction(id, "dbo", ["DELETE FROM big"]), { code: "read_only" });
    await assert.rejects(db.applyStructure(id, "dbo", { kind: "dropTable", table: "big" }), { code: "read_only" });
    assert.equal(await db.countRows(id, "dbo", "big", {}), 300_000);
  });

  const SLOW = "SELECT COUNT_BIG(*) FROM big a CROSS JOIN big b CROSS JOIN big c WHERE a.n + b.n + c.n = 7";

  test("stops a query when asked and at its time limit", async () => {
    const work = db.run(id, SLOW, { maxRows: 1, runId: "r1" });
    setTimeout(() => void db.cancel("r1"), 500);
    await assert.rejects(work, { code: "stopped" });
    await assert.rejects(db.run(id, SLOW, { maxRows: 1, timeoutMs: 500 }), { code: "timeout" });
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    await assert.rejects(db.run(id, SLOW, { maxRows: 1, signal: stop.signal }), { code: "stopped" });
    assert.equal(await db.cancel("r1"), false);
  });

  test("more work than connections waits its turn, and a closed connection is replaced", async () => {
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => db.run(id, `SELECT ${i} AS i`, { maxRows: 1 })));
    assert.deepEqual(many.map((r) => r.results[0]?.rows?.[0]?.[0]), Array.from({ length: 20 }, (_, i) => i));
    await admin("ALTER DATABASE dbober_fabric SET SINGLE_USER WITH ROLLBACK IMMEDIATE", "ALTER DATABASE dbober_fabric SET MULTI_USER");
    assert.deepEqual((await db.run(id, "SELECT 1 AS a", { maxRows: 1 })).results[0]?.rows, [[1]]);
  });

  test("works for the assistant and in projects", async () => {
    const azure = new AzureStorageService(store);
    const { tools } = createDbTools({ store, db, azure, agentMaxRows: 50, queryTimeoutMs: 10_000 });
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (tools.find((t) => t.name === name) as ToolDefinition<any>).execute({ connection_id: id, ...args }, { progress() {}, signal: new AbortController().signal, toolCallId: "t" } as unknown as ToolContext)) as { text: string; isError?: boolean };
    assert.match((await call("run_query", { sql: "FROM gold.device SELECT TOP (1) name ORDER BY id" })).text, /Měřič|Incorrect syntax/);
    assert.match((await call("run_query", { sql: "SELECT TOP (1) [name] FROM gold.device ORDER BY id" })).text, /Měřič/);
    assert.equal((await call("run_query", { sql: "SELECT 1 DELETE FROM big" })).isError, true);
    assert.match((await call("execute_statement", { sql: "DELETE FROM big", summary: "x" })).text, /Fabric SQL error read_only/);

    const projects = new ProjectService(store, db, azure, { maxRows: 100, queryTimeoutMs: 10_000 });
    const project = store.createProject(projects.cleanInput({ name: "p", connections: [{ connectionId: id, alias: "lake" }] }));
    assert.equal(project.connections[0]?.database, "dbo");
    assert.equal((await projects.query(project, { connection: "lake", sql: "SELECT TOP (2) n FROM big" })).rows.length, 2);
    await assert.rejects(projects.query(project, { connection: "lake", sql: "SELECT * INTO x FROM big" }), { code: "read_only" });
    assert.ok((await projects.draftTables(project))[0]?.tables.some((t) => t.database === "gold" && t.name === "device"));
  });
});

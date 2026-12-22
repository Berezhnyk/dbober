/**
 * Runs against a real MySQL when DBOBER_TEST_MYSQL is set, e.g. "root:root@127.0.0.1:3307".
 * The server needs the demo schema (demo/mysql-init). CI starts one; locally:
 *   docker compose --profile demo up -d mysql-demo && DBOBER_TEST_MYSQL=root:root@127.0.0.1:3307 pnpm test
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ToolContext, ToolDefinition } from "@klymbak/server";
import { createDbTools } from "../src/agent.ts";
import { AzureStorageService } from "../src/azure.ts";
import { SecretBox } from "../src/crypto.ts";
import { DeltaService } from "../src/delta.ts";
import { SqlEngines } from "../src/engines.ts";
import { Store } from "../src/store.ts";

const target = process.env.DBOBER_TEST_MYSQL;
const match = target ? /^([^:]+):([^@]*)@([^:]+):(\d+)$/.exec(target) : null;

describe("MySQL", { skip: match ? false : "set DBOBER_TEST_MYSQL=user:pass@host:port to run" }, () => {
  const [, user, password, host, port] = match ?? [];
  const store = new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("test"));
  const db = new SqlEngines(store, new DeltaService(store, { extensionDir: "", dataDir: tmpdir(), localRoots: "off", memoryLimit: "256MB", threads: 1 }));
  const base = { host: host!, port: Number(port), user: user!, password: password!, color: "none" as const, ssl: { enabled: false, allowPublicKeyRetrieval: true } };
  const rw = store.createConnection({ ...base, name: "rw", readOnly: false });
  const ro = store.createConnection({ ...base, name: "ro", readOnly: true });
  const { tools, hooks } = createDbTools({ store, db, azure: new AzureStorageService(store), agentMaxRows: 50, queryTimeoutMs: 10_000 });
  const tool = (name: string) => tools.find((t) => t.name === name) as ToolDefinition<any>;
  const ctx = { progress() {}, signal: new AbortController().signal } as unknown as ToolContext;
  const table = `dbober_test_${Date.now()}`;

  before(async () => {
    await db.run(rw.id, "CREATE DATABASE IF NOT EXISTS dbober_test", { maxRows: 10 });
  });
  after(async () => {
    await db.run(rw.id, "DROP DATABASE IF EXISTS dbober_test", { maxRows: 10 }).catch(() => {});
    await db.closeAll();
    store.close();
  });

  test("tests a connection", async () => {
    const r = await db.test({ ...base, name: "t", readOnly: false });
    assert.match(r.version, /^\d+\.\d+/);
  });

  test("reads the schema of the demo database", async () => {
    assert.ok((await db.databases(rw.id)).includes("shop"));
    const tables = await db.tables(rw.id, "shop");
    assert.ok(tables.some((t) => t.name === "product_sales" && t.type === "view"));
    const orders = await db.table(rw.id, "shop", "orders");
    assert.deepEqual(orders.primaryKey, ["id"]);
    assert.equal(orders.foreignKeys[0]?.refTable, "customers");
    assert.ok(orders.referencedBy.some((fk) => fk.table === "order_items"));
    assert.match(orders.ddl, /CREATE TABLE `orders`/);
    const rel = await db.relations(rw.id, "shop");
    assert.ok(rel.foreignKeys.some((fk) => fk.table === "categories" && fk.refTable === "categories"));
  });

  test("runs scripts, caps rows and reports errors with partial results", async () => {
    const r = await db.run(rw.id, "SELECT * FROM orders; SELECT COUNT(*) FROM customers", { database: "shop", maxRows: 10 });
    assert.equal(r.results.length, 2);
    assert.equal(r.results[0]?.rows?.length, 10);
    assert.equal(r.results[0]?.truncated, true);
    await assert.rejects(db.run(rw.id, "SELECT 1; SELECT nope FROM orders", { database: "shop", maxRows: 10 }), (e: any) => {
      assert.equal(e.code, "ER_BAD_FIELD_ERROR");
      assert.equal(e.partial.length, 1);
      return true;
    });
  });

  test("read-only connections refuse writes", async () => {
    await assert.rejects(db.run(ro.id, "DELETE FROM shop.orders", { maxRows: 10 }), /read-only/);
    await assert.rejects(db.applyRowChanges(ro.id, "shop", "orders", [{ kind: "delete", key: { id: 1 } }]), /read-only/);
    const r = await db.run(ro.id, "SELECT 1", { maxRows: 10 });
    assert.equal(r.results[0]?.rows?.[0]?.[0], "1");
  });

  test("structure changes and row edits", async () => {
    const create = db.structureSql("dbober_test", {
      kind: "createTable",
      table,
      columns: [
        { name: "id", type: "INT UNSIGNED", nullable: false, autoIncrement: true },
        { name: "label", type: "VARCHAR(40)", nullable: true, default: "it's" },
      ],
      primaryKey: ["id"],
    });
    assert.match(create, /DEFAULT 'it\\'s'/);
    await db.applyStructure(rw.id, "dbober_test", { kind: "createTable", table, columns: [{ name: "id", type: "INT", nullable: false, autoIncrement: true }, { name: "label", type: "VARCHAR(40)", nullable: true }], primaryKey: ["id"] });
    await db.applyStructure(rw.id, "dbober_test", { kind: "addColumn", table, column: { name: "n", type: "INT", nullable: true }, after: "id" });
    assert.throws(() => db.structureSql("dbober_test", { kind: "addColumn", table, column: { name: "x", type: "INT; DROP TABLE t", nullable: true } }));

    await db.applyRowChanges(rw.id, "dbober_test", table, [
      { kind: "insert", values: { label: "a", n: 1 } },
      { kind: "insert", values: { label: "b'; DROP TABLE x; --", n: 2 } },
    ]);
    let page = await db.rows(rw.id, "dbober_test", table, { orderBy: "id" });
    assert.equal(page.total, 2);
    assert.deepEqual(page.fields.map((f) => f.name), ["id", "n", "label"]);
    assert.deepEqual(page.fields.map((f) => f.nullable), [false, true, true]);
    await db.applyRowChanges(rw.id, "dbober_test", table, [
      { kind: "update", key: { id: 1 }, values: { label: null } },
      { kind: "delete", key: { id: 2 } },
    ]);
    page = await db.rows(rw.id, "dbober_test", table, { filters: [{ column: "label", op: "is null" }] });
    assert.equal(page.total, 1);
    await assert.rejects(db.rows(rw.id, "dbober_test", table, { orderBy: "nope" }), /Unknown column/);
  });

  test("a full page leaves the total to a count of its own", async () => {
    const total = Number((await db.run(rw.id, "SELECT COUNT(*) FROM shop.orders", { maxRows: 1 })).results[0]!.rows![0]![0]);
    const first = await db.rows(rw.id, "shop", "orders", { limit: 5 });
    assert.equal(first.rows.length, 5);
    assert.deepEqual([first.total, first.countLater], [null, true]);
    assert.equal(await db.countRows(rw.id, "shop", "orders", {}), total);

    // The last page knows the total; one past the end does not.
    const last = await db.rows(rw.id, "shop", "orders", { limit: 5, offset: total - 2 });
    assert.deepEqual([last.total, last.countLater], [total, false]);
    const past = await db.rows(rw.id, "shop", "orders", { limit: 5, offset: total + 5 });
    assert.deepEqual([past.total, past.countLater], [null, true]);

    const filters = [{ column: "id", op: "<=" as const, value: "7" }];
    assert.equal((await db.rows(rw.id, "shop", "orders", { limit: 5, filters })).total, null);
    assert.equal(await db.countRows(rw.id, "shop", "orders", { filters }), 7);
    await assert.rejects(db.countRows(rw.id, "shop", "orders", { filters: [{ column: "nope", op: "is null" }] }), /Unknown column/);
    await assert.rejects(db.countRows(rw.id, "shop", "nope", {}), /not found/);
  });

  test("a count stops in MySQL when the reader leaves or the time is up", async () => {
    // Each row of the view sleeps, so counting it takes minutes.
    await db.run(rw.id, "CREATE OR REPLACE VIEW dbober_test.slow_rows AS SELECT id FROM shop.orders WHERE SLEEP(5) = 0", { maxRows: 1 });
    const running = async () =>
      Number((await db.run(rw.id, "SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE INFO LIKE 'SELECT COUNT(*) AS n FROM `dbober_test`.`slow_rows`%'", { maxRows: 1 })).results[0]!.rows![0]![0]);
    const until = async (n: number) => {
      for (let i = 0; i < 40 && (await running()) !== n; i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(await running(), n);
    };
    const leave = new AbortController();
    const counting = assert.rejects(db.countRows(rw.id, "dbober_test", "slow_rows", {}, { signal: leave.signal }));
    await until(1);
    leave.abort();
    await counting;
    await until(0);

    const started = performance.now();
    await assert.rejects(db.countRows(rw.id, "dbober_test", "slow_rows", {}, { timeoutMs: 200 }));
    assert.ok(performance.now() - started < 4_000, "stopped by the timeout");
    await until(0);
  });

  test("agent tools: reads run, writes need approval, read-only connections are guarded", async () => {
    const read = await tool("run_query").execute({ connection_id: rw.id, database: "shop", sql: "SELECT id, status FROM orders ORDER BY id" }, ctx);
    assert.ok(typeof read === "object" && read.text?.startsWith("50 row(s) (cut off at the row limit)"));
    const refused = await tool("run_query").execute({ connection_id: rw.id, sql: "DELETE FROM shop.orders" }, ctx);
    assert.ok(typeof refused === "object" && refused.isError);

    const exec = tool("execute_statement");
    const approval = typeof exec.approval === "function" ? await exec.approval({ connection_id: rw.id, sql: "DELETE FROM orders", summary: "x" }, ctx) : null;
    assert.ok(approval && typeof approval === "object" && approval.risk === "high" && approval.edit);
    const guard = hooks.find((h) => h.name === "read-only-connections")!.preToolUse!({ tool: exec, args: { connection_id: ro.id }, toolCallId: "1", ctx });
    assert.equal((guard as { decision?: string })?.decision, "deny");
    const ok = await exec.execute({ connection_id: rw.id, database: "dbober_test", sql: `INSERT INTO \`${table}\` (label) VALUES ('from agent')`, summary: "add a row" }, ctx);
    assert.ok(typeof ok === "object" && /1 row\(s\) affected/.test(ok.text ?? ""));

    const listed = await tool("list_connections").execute({}, ctx);
    const rows = JSON.parse(String(typeof listed === "object" ? listed.text : listed)) as Record<string, unknown>[];
    assert.ok(rows.length >= 2 && rows.every((r) => !("password" in r)));
  });
});

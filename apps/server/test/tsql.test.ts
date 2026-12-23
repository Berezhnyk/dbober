import assert from "node:assert/strict";
import type { execFile } from "node:child_process";
import { test } from "node:test";
import { azureCliToken } from "../src/azure-cli.ts";
import { maskSql } from "../src/log-mask.ts";
import { fillParams } from "../src/reports.ts";
import { parseConnection } from "../src/connections/index.ts";
import { splitStatements } from "../src/sql.ts";
import { bracket, isReadOnlyTsql, splitTsql } from "../src/tsql.ts";

test("splits T-SQL on ; and GO, not inside strings, brackets or comments", () => {
  const script = "SELECT 'a;''b\\'; SELECT [x;]]y] /* ; /* ; */ ; */ -- ;\nFROM t\nGO\nselect \"q;\" ;; -- end";
  const parts = splitTsql(script);
  assert.deepEqual(
    parts.map((p) => p.sql),
    ["SELECT 'a;''b\\'", "SELECT [x;]]y] /* ; /* ; */ ; */ -- ;\nFROM t", 'select "q;"'],
  );
  for (const p of parts) assert.ok(script.startsWith(p.sql, p.offset));
  assert.deepEqual(splitStatements("SELECT [it's]; SELECT 1", "tsql").length, 2);
  assert.equal(splitTsql("SELECT go FROM t").length, 1);
});

test("allows plain reads", () => {
  for (const sql of [
    "SELECT 1",
    "(SELECT 1) UNION ALL (SELECT 2)",
    "FROM dbo.t SELECT *",
    "WITH x AS (SELECT 1 AS a) SELECT * FROM x",
    "DECLARE @update date = '2026-01-01'",
    "SELECT [delete], \"drop\", t.[into] FROM t -- DROP TABLE t",
    "SELECT 'DROP TABLE t', updated_at, #set FROM t /* EXEC x */",
    "SELECT * FROM a INNER MERGE JOIN b ON a.id = b.id OPTION (MERGE JOIN)",
    "SELECT CASE WHEN a = 1 THEN 'x' ELSE 'y' END FROM t ORDER BY a OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
  ])
    assert.equal(isReadOnlyTsql(sql), true, sql);
});

test("refuses writes, also those hidden behind a read without a ;", () => {
  for (const sql of [
    "DROP TABLE t",
    "sp_rename 'a', 'b'",
    "EXEC sp_who",
    "SELECT * INTO copy FROM t",
    "SELECT 1 DROP TABLE t",
    "SELECT 1DROP TABLE t",
    "SELECT 1e5TRUNCATE TABLE t",
    "SELECT 0xTRUNCATE TABLE t",
    "SELECT $DROP TABLE t",
    "SELECT 'a'DELETE FROM t",
    "SELECT [a]UPDATE t SET a = 1",
    "SELECT 'it''s' /* /* */ */ DELETE t",
    "WITH x AS (SELECT 1 AS a) DELETE FROM t",
    "DECLARE @s varchar(9) = 'x' EXEC(@s)",
    "SELECT 1 MERGE t USING s ON 1 = 1 WHEN MATCHED THEN DELETE",
    "SELECT * FROM OPENROWSET(BULK 'https://x/y', FORMAT = 'CSV') r",
    "SELECT 1\u00a0DROP TABLE t",
    "SET QUOTED_IDENTIFIER OFF",
    "",
  ])
    assert.equal(isReadOnlyTsql(sql), false, sql);
});

test("quotes names and report parameters for T-SQL, and masks values in the log", () => {
  assert.equal(bracket("a]b"), "[a]]b]");
  assert.equal(fillParams("SELECT {{x}}", [{ name: "x", type: "text" }], { x: "o'\\" }, "tsql"), "SELECT 'o''\\'");
  assert.equal(maskSql("SELECT TOP (10) [it's] FROM t WHERE a = N'secret'", "tsql"), "SELECT TOP (?) [it's] FROM t WHERE a = N?");
});

const fabric = { kind: "fabric", host: "abc-def.datawarehouse.fabric.microsoft.com", fabric: { database: "lh_demo" } };

test("reads a Fabric connection from what Fabric's settings show", () => {
  const c = parseConnection(fabric);
  assert.deepEqual([c.name, c.host, c.port, c.readOnly, c.fabric?.auth], ["lh_demo", fabric.host, 1433, true, "credentialChain"]);
  const long = parseConnection({ ...fabric, host: `Data Source=tcp:${fabric.host.toUpperCase()},1433;Initial Catalog=lh_demo;Encrypt=True` });
  assert.deepEqual([long.host, long.port], [fabric.host, 1433]);
});

test("never sends the Azure sign-in to a server that is not Fabric's", () => {
  for (const host of ["evil.com", "x.fabric.microsoft.com.evil.com", "evil.com/x.fabric.microsoft.com", "evilfabric.microsoft.com", "x@evil.com,1433", "evil.com\\x.fabric.microsoft.com", ""])
    assert.throws(() => parseConnection({ ...fabric, host }), /Fabric/, host);
  assert.throws(() => parseConnection({ ...fabric, fabric: { database: "x", tenantId: "a & calc" } }), /tenant id/);
  assert.throws(() => parseConnection({ ...fabric, fabric: {} }), /database/);
});

test("asks the Azure CLI for a SQL token, in the tenant when one is set", async () => {
  let args: string[] = [];
  const run = ((_file: string, a: string[], _options: unknown, done: (e: null, out: string, err: string) => void) => {
    args = a;
    done(null, JSON.stringify({ accessToken: "t", expires_on: 2_000_000_000 }), "");
  }) as unknown as typeof execFile;
  const token = await azureCliToken("https://database.windows.net", { tenantId: "contoso.com" }, run);
  assert.equal(token.token, "t");
  assert.deepEqual(args.slice(2), ["--resource", "https://database.windows.net", "--output", "json", "--tenant", "contoso.com"]);
  await assert.rejects(azureCliToken("https://database.windows.net", { tenantId: "a&calc" }, run), /tenant id/);
});

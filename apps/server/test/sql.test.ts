import assert from "node:assert/strict";
import { test } from "node:test";
import { firstKeyword, isReadOnly, quoteId, splitStatements, statementKind, withRowLimit } from "../src/sql.ts";

test("splitStatements respects strings, identifiers and comments", () => {
  const script = "SELECT 'a;b' AS x; -- c;d\nSELECT `we;ird` FROM t /* ; */;\n\nSELECT \"q\\\";\" ;";
  assert.deepEqual(
    splitStatements(script).map((s) => s.sql),
    ["SELECT 'a;b' AS x", "-- c;d\nSELECT `we;ird` FROM t /* ; */", 'SELECT "q\\";"'],
  );
  assert.deepEqual(splitStatements("  ;; -- only a comment\n"), []);
  assert.equal(splitStatements("select 1;\n  select 2").at(1)?.offset, 12);
});

test("isReadOnly accepts reads and rejects writes", () => {
  for (const sql of ["SELECT 1", "  (SELECT 1)", "show tables", "EXPLAIN SELECT * FROM t", "DESCRIBE t", "WITH x AS (SELECT 1) SELECT * FROM x", "/* hi */ SELECT 'delete'"]) {
    assert.equal(isReadOnly(sql), true, sql);
  }
  for (const sql of [
    "DELETE FROM t",
    "UPDATE t SET a = 1",
    "insert into t values (1)",
    "DROP TABLE t",
    "SELECT * FROM t INTO OUTFILE '/tmp/x'",
    "SELECT * FROM t FOR UPDATE",
    "WITH x AS (SELECT 1) DELETE FROM t",
    "/*!40101 DROP TABLE t */ SELECT 1",
    "SET GLOBAL read_only = 0",
    "CALL p()",
  ]) {
    assert.equal(isReadOnly(sql), false, sql);
  }
});

test("withRowLimit only touches unlimited SELECTs", () => {
  assert.equal(withRowLimit("SELECT * FROM t;", 10), "SELECT * FROM t\nLIMIT 10");
  assert.equal(withRowLimit("SELECT * FROM t LIMIT 5", 10), "SELECT * FROM t LIMIT 5");
  assert.equal(withRowLimit("SELECT * FROM t LIMIT 5, 10", 10), "SELECT * FROM t LIMIT 5, 10");
  assert.equal(withRowLimit("SELECT * FROM (SELECT * FROM t LIMIT 5) x", 10), "SELECT * FROM (SELECT * FROM t LIMIT 5) x\nLIMIT 10");
  assert.equal(withRowLimit("SHOW TABLES", 10), "SHOW TABLES");
  assert.equal(withRowLimit("SELECT * FROM t WHERE a = 'limit 1'", 10), "SELECT * FROM t WHERE a = 'limit 1'\nLIMIT 10");
});

test("helpers", () => {
  assert.equal(quoteId("a`b"), "`a``b`");
  assert.equal(firstKeyword("-- x\n  select 1"), "SELECT");
  assert.equal(statementKind("DROP TABLE t"), "ddl");
  assert.equal(statementKind("delete from t"), "dml");
  assert.equal(statementKind("select 1"), "read");
});

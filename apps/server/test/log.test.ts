import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { SecretBox } from "../src/crypto.ts";
import { createLogsApi, describeAzureCall, describeSqlCall, exportText } from "../src/log-export.ts";
import { maskMessage, maskSql, redactSecrets, stackFrames } from "../src/log-mask.ts";
import { EventLog } from "../src/log.ts";
import { DbError, toDbError } from "../src/mysql.ts";
import { parseConnection } from "../src/connections/index.ts";
import { Store } from "../src/store.ts";

const dir = () => mkdtempSync(join(tmpdir(), "dbober-log-"));
const opened = (slowMs = 1_000) => {
  const d = dir();
  const log = new EventLog();
  log.open(d, { slowMs });
  return { log, d };
};

describe("masking", () => {
  test("a query keeps its shape and loses its values", () => {
    assert.equal(maskSql("SELECT `a`, t1.col2 FROM shop.orders t1\n WHERE email = 'bob@x.com' AND total > 12.50 LIMIT 10, 20"), "SELECT `a`, t1.col2 FROM shop.orders t1 WHERE email = ? AND total > ? LIMIT 10, 20");
    assert.equal(maskSql("INSERT INTO t VALUES (1, 'a', NULL), (2, 'b', NULL)"), "INSERT INTO t VALUES (?, …, NULL), (?, …, NULL)");
    assert.equal(maskSql("SELECT * FROM t WHERE id IN (1,2,3) AND h = 0xFF AND f = .5 AND e = 1e5"), "SELECT * FROM t WHERE id IN (?, …) AND h = ? AND f = .? AND e = ?");
    assert.equal(maskSql("SELECT 1 -- for bob\n, 2 /* secret */ # x"), "SELECT ?, …");
  });

  test("quotes inside values, and values never closed, do not leak", () => {
    for (const sql of ["SELECT 'it''s secret'", "SELECT 'it\\'s secret'", 'SELECT "secret"', "SELECT 'secret", "SELECT 1, 'a''secret"]) assert.doesNotMatch(maskSql(sql), /secret/, sql);
  });

  test("DuckDB: double quotes are names, a backslash is a character, dollar quotes are values", () => {
    assert.equal(maskSql(`SELECT "First Name" FROM t WHERE p = 'C:\\' AND q = 'secret'`, "duckdb"), `SELECT "First Name" FROM t WHERE p = ? AND q = ?`);
    assert.equal(maskSql("SELECT $$secret$$, $x$secret$x$", "duckdb"), "SELECT ?, …");
    assert.equal(maskSql("SELECT E'a\\'secret'", "duckdb"), "SELECT E?");
  });

  test("error messages keep names and lose values", () => {
    assert.equal(maskMessage("Unknown column 'emial' in 'field list'"), "Unknown column 'emial' in 'field list'");
    assert.equal(maskMessage("Table 'shop.nope' doesn't exist"), "Table 'shop.nope' doesn't exist");
    assert.equal(maskMessage("Duplicate entry 'O'Brien' for key 'users.name'"), "Duplicate entry ? for key 'users.name'");
    assert.equal(maskMessage("Incorrect integer value: 'it's' for column 'age' at row 1"), "Incorrect integer value: ? for column 'age' at row 1");
    assert.equal(maskMessage("You have an error in your SQL syntax; check the manual near 'x = 'bob'' at line 1"), "You have an error in your SQL syntax; check the manual near ? at line 1");
    assert.equal(maskMessage(`Conversion Error: Could not convert string 'bob' to INT32\n\nLINE 1: SELECT 'bob'::INT`), "Conversion Error: Could not convert string ? to INT32");
    assert.equal(maskMessage("Access denied for user 'root'@'10.0.0.1' (using password: YES)").includes("'root'@'10.0.0.1'"), true);
  });

  test("credentials are recognised by their shape", () => {
    for (const text of [
      "http://localhost:8080/#token=hunter2hunter2",
      "mysql://root:hunter2hunter2@db/shop",
      "DefaultEndpointsProtocol=https;AccountName=a;AccountKey=hunter2hunter2==;EndpointSuffix=x",
      "https://a.blob.core.windows.net/c?sv=1&sig=hunter2hunter2%3D&se=2",
      "Authorization: Bearer hunter2hunter2",
      'SECRET "hunter2" password: "hunter2hunter2"',
      '{"client_secret":"hunter2hunter2"}',
      "OPENAI_API_KEY=hunter2hunter2",
      "invalid key sk-ant-hunter2hunter2hunter2",
    ])
      assert.doesNotMatch(redactSecrets(text), /hunter2hunter2/, text);
  });

  test("stack traces keep only their frames, without the home folder", () => {
    const frames = stackFrames(`Error: secret\nsecond secret bob@x.com\n    at run (${homedir()}/app/x.ts:1:2)\n    at y`)!;
    assert.equal(frames, "at run (~/app/x.ts:1:2)\nat y");
    assert.equal(stackFrames("load@http://127.0.0.1:1/assets/a.js:1:2\nbob@x.com"), "load@http://127.0.0.1:1/assets/a.js:1:2");
  });
});

describe("the event log", () => {
  const service = {
    connectionName: () => "sync",
    async run(_id: string, _sql: string, options?: { wait?: number; error?: unknown }) {
      if (options?.wait) await new Promise((r) => setTimeout(r, options.wait));
      if (options?.error) throw options.error;
      return { results: [{ rows: [[1], [2]] }] };
    },
  };
  const describeCall = describeSqlCall(() => ({ name: "Production", kind: "mysql" }) as never);

  test("slow calls are logged with their query, fast ones are not", async () => {
    const { log, d } = opened(30);
    const watched = log.watch(service, describeCall);
    assert.equal(watched.connectionName(), "sync");
    await watched.run("c", "SELECT 1");
    await log.withSource("POST /query", () => watched.run("c", "SELECT * FROM t WHERE a = 'x'", { wait: 50 }));
    const entries = log.entries();
    assert.equal(entries.length, 1);
    const [e] = entries;
    assert.equal(e!.kind, "slow");
    assert.equal(e!.connection, "Production");
    assert.equal(e!.sql, "SELECT * FROM t WHERE a = ?");
    assert.equal(e!.rows, 2);
    assert.equal(e!.source, "POST /query");
    assert.ok(e!.durationMs! >= 45);
    if (process.platform !== "win32") assert.equal(statSync(join(d, "events.jsonl")).mode & 0o777, 0o600);
  });

  test("a failure is logged once, and the caller still gets the same error", async () => {
    const { log } = opened();
    const watched = log.watch(service, describeCall);
    const error = new DbError("Unknown column 'x' in 'field list'", { code: "ER_BAD_FIELD_ERROR" });
    await assert.rejects(watched.run("c", "SELECT x", { error }), (e) => e === error);
    log.failed(error);
    log.failed(new DbError("wrapped", { cause: error }));
    assert.deepEqual(
      log.entries().map((e) => [e.kind, e.level, e.code]),
      [["failed", "error", "ER_BAD_FIELD_ERROR"]],
    );
  });

  test("a bug dressed up as a database error is an exception with a stack; a stopped query is not an error", () => {
    const { log } = opened();
    log.failed(toDbError(new TypeError("Cannot read properties of undefined (reading 'rows')")));
    log.failed(new DbError("You stopped this query.", { code: "stopped" }));
    const [bug, stopped] = log.entries();
    assert.equal(bug!.kind, "exception");
    assert.equal(bug!.message, "TypeError: Cannot read properties of undefined (reading 'rows')");
    assert.match(bug!.stack!, /^at /);
    assert.deepEqual([stopped!.kind, stopped!.level], ["stopped", "info"]);
  });

  test("a query the time limit ended is a failure, one a person ended is not", () => {
    const { log } = opened();
    const interrupted = () => new DbError("Query execution was interrupted", { code: "ER_QUERY_INTERRUPTED" });
    log.failed(interrupted(), { durationMs: 210, timeoutMs: 200 });
    log.failed(interrupted(), { durationMs: 90, timeoutMs: 200 });
    log.failed(new DbError("You stopped this query.", { code: "stopped" }), { durationMs: 210, timeoutMs: 200 });
    assert.deepEqual(log.entries().map((e) => [e.kind, e.message]), [["failed", "Stopped at the 0.2 s time limit"], ["stopped", "Query execution was interrupted"], ["stopped", "You stopped this query."]]);
    assert.equal("timeoutMs" in log.entries()[0]!, false);
  });

  test("the file rotates, and a line cut short is skipped", () => {
    const { log, d } = opened();
    const text = "word ".repeat(390);
    for (let i = 0; i < 3_500; i++) log.server(text);
    const total = statSync(join(d, "events.jsonl")).size + statSync(join(d, "events.old.jsonl")).size;
    assert.ok(total < 6_100_000, String(total));
    writeFileSync(join(d, "events.jsonl"), `${JSON.stringify({ kind: "server", message: "ok" })}\n{"kind":"ser`);
    assert.equal(log.entries().at(-1)!.message, "ok");
  });

  test("a folder that can't be written does not break anything", async () => {
    const file = join(dir(), "file");
    writeFileSync(file, "");
    const log = new EventLog();
    log.open(join(file, "logs"), { slowMs: 0 });
    await log.watch(service, describeCall).run("c", "SELECT 1");
    assert.deepEqual(log.entries(), []);
  });

  test("arguments that can hold data or secrets are never described", () => {
    const sql = describeSqlCall(() => undefined);
    const azure = describeAzureCall(() => undefined);
    const text = JSON.stringify([
      sql("test", [{ password: "secret" }]),
      sql("applyRowChanges", ["c", "db", "t", [{ values: "secret" }]]),
      sql("executeInTransaction", ["c", "db", ["UPDATE t SET a = 'x'"]]),
      azure("sendMessage", ["c", "queue", "secret"]),
      azure("getEntity", ["c", "table", "secret", "secret"]),
      azure("test", [{ password: "secret" }]),
    ]);
    assert.doesNotMatch(text, /secret/);
  });
});

describe("the export", () => {
  test("has the events, the slowest queries and the shell's log, and none of the saved secrets", async () => {
    const { log, d } = opened(10);
    const store = new Store(d, SecretBox.fromSecret("k"));
    store.createConnection(parseConnection({ name: "Prod", host: "db.internal", user: "app", password: "correct horse battery" }));
    log.slow("Slow query", { sql: "SELECT * FROM orders WHERE id = 5", durationMs: 2_400, connection: "Prod" });
    log.slow("Slow query", { sql: "SELECT * FROM orders WHERE id = 6", durationMs: 1_600, connection: "Prod" });
    log.silent("refresh the model list", new Error("login failed with correct horse battery"));
    const shellLog = join(d, "server.log");
    writeFileSync(shellLog, "--- DBober starting\n  sql: 'SELECT secretvalue',\nFATAL ERROR: heap out of memory\n");
    const deps = { log, store, version: "9.9.9", desktop: true, inDocker: false, shellLog };
    const text = exportText(deps);
    assert.match(text, /DBober 9\.9\.9 \(desktop app\)/);
    assert.match(text, /2 x, slowest 2\.4 s, average 2\.0 s, on Prod\n {2}SELECT \* FROM orders WHERE id = \?/);
    assert.match(text, /\[silent\] login failed with \[hidden\]/);
    assert.match(text, /heap out of memory/);
    assert.doesNotMatch(text, /correct horse|secretvalue|db\.internal/);

    const api = createLogsApi(deps);
    const exported = (await (await api.request("/logs/export")).json()) as { name: string; content: string };
    assert.match(exported.name, /^dbober-logs-[\d-]+\.txt$/);
    const page = (await (await api.request("/logs")).json()) as { entries: { kind: string }[]; total: number };
    assert.equal(page.total, 3);
    assert.equal(page.entries[0]!.kind, "silent");
  });

  test("errors in the page are logged, masked and limited", async () => {
    const { log, d } = opened();
    const api = createLogsApi({ log, store: new Store(d, SecretBox.fromSecret("k")), version: "1", desktop: false, inDocker: false });
    const send = (body: unknown) => api.request("/logs/ui", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await send({})).status, 400);
    assert.equal((await send({ name: "SyntaxError", message: `Unexpected token 'b', "bob" is not valid JSON`, where: "window" })).status, 204);
    assert.equal(log.entries()[0]!.message, "SyntaxError: Unexpected token ?, ? is not valid JSON");
    for (let i = 0; i < 100; i++) await send({ message: `e${i}` });
    assert.equal(log.entries().length, 60);
    assert.ok(!readFileSync(join(d, "events.jsonl"), "utf8").includes("bob"));
  });
});

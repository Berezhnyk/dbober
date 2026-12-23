/**
 * Delta Lake tests read the sample lake in demo/delta/shop. They need DuckDB's extensions
 * (`pnpm --filter server fetch-duckdb-extensions`) and are skipped without them.
 * With DBOBER_TEST_AZURITE (see azure.test.ts) the lake is also read from Azurite.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { SecretBox } from "../src/crypto.ts";
import { DeltaService, DUCKDB_VERSION, duckPlatform, misreadColumns, secretStatement } from "../src/delta.ts";
import { SqlEngines } from "../src/engines.ts";
import { parseConnection } from "../src/connections/index.ts";
import { Store } from "../src/store.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const lakeDir = resolve(here, "../../../demo/delta/shop");
const extensionDir = resolve(here, "../duckdb-extensions");
const haveExtensions = existsSync(join(extensionDir, `v${DUCKDB_VERSION}`, duckPlatform(), "delta.duckdb_extension"));

test("parses Delta Lake connections: always read-only, secrets kept out of the options", () => {
  const s3 = parseConnection({
    kind: "delta",
    name: "",
    password: "s3cret",
    readOnly: false,
    delta: { storage: "s3", location: "s3://bucket/lake/", auth: "keys", keyId: "AKIA", endpoint: "http://minio:9000/", urlStyle: "path", useSsl: false, accountName: "ignored" },
  });
  assert.equal(s3.kind, "delta");
  assert.equal(s3.readOnly, true);
  assert.equal(s3.name, "lake");
  assert.deepEqual(s3.delta, {
    storage: "s3",
    location: "s3://bucket/lake/",
    discover: true,
    depth: 2,
    auth: "keys",
    region: undefined,
    endpoint: "minio:9000",
    urlStyle: "path",
    useSsl: false,
    keyId: "AKIA",
  });
  assert.throws(() => parseConnection({ kind: "delta", name: "x", delta: { storage: "s3", location: "/tmp/lake" } }), /s3:\/\/bucket/);
  assert.throws(() => parseConnection({ kind: "delta", name: "x", delta: { storage: "local", location: "s3://x/y" } }), /folder path/);
  assert.throws(() => parseConnection({ kind: "delta", name: "x", delta: { storage: "ftp", location: "x" } }), /stored/);
  assert.throws(() => parseConnection({ kind: "delta", name: "x", delta: { storage: "local", location: "/l", depth: 9 } }), /depth/);
  assert.throws(() => parseConnection({ kind: "delta", name: "x", delta: { storage: "local", location: "/l", discover: false } }), /list at least one/);
  const az = parseConnection({ kind: "delta", name: "a", delta: { storage: "azure", location: "abfss://c@acct.dfs.core.windows.net/x", auth: "servicePrincipal", accountName: "acct", tenantId: "t", clientId: "c" } });
  assert.deepEqual(az.delta, { storage: "azure", location: "abfss://c@acct.dfs.core.windows.net/x", discover: true, depth: 2, auth: "servicePrincipal", accountName: "acct", tenantId: "t", clientId: "c" });
});

test("builds scoped DuckDB secrets and escapes their values", () => {
  const sql = secretStatement({ storage: "s3", location: "s3://b/l", auth: "keys", keyId: "k", endpoint: "h:9000", urlStyle: "path", useSsl: false }, "s3://b/l", "it's");
  assert.equal(sql, "CREATE SECRET dbober_lake (TYPE s3, PROVIDER 'config', KEY_ID 'k', SECRET 'it''s', REGION 'us-east-1', ENDPOINT 'h:9000', URL_STYLE 'path', USE_SSL false, SCOPE 's3://b/l/')");
  assert.match(secretStatement({ storage: "azure", location: "az://c/x", auth: "accountKey", accountName: "a" }, "az://c/x", "KEY")!, /CONNECTION_STRING 'DefaultEndpointsProtocol=https;AccountName=a;AccountKey=KEY;/);
  assert.equal(secretStatement({ storage: "local", location: "/x", auth: "none" }, "/x", undefined), null);
  assert.throws(() => secretStatement({ storage: "gcs", location: "gs://b", auth: "hmac" }, "gs://b", undefined), /HMAC/);
});

describe("Delta Lake on the demo lake", { skip: haveExtensions ? false : "DuckDB extensions not fetched" }, () => {
  let store: Store;
  let engines: SqlEngines;
  let id: string;

  before(() => {
    const dir = mkdtempSync(join(tmpdir(), "dbober-delta-"));
    store = new Store(dir, SecretBox.fromSecret("k"));
    engines = new SqlEngines(store, new DeltaService(store, { extensionDir, dataDir: dir, localRoots: [], memoryLimit: "512MB", threads: 2 }));
    id = store.createConnection(parseConnection({ kind: "delta", name: "shop", delta: { storage: "local", location: lakeDir } })).id;
  });

  after(async () => {
    await engines.closeAll();
    store.close();
  });

  test("finds the tables and describes them from the transaction log", async () => {
    assert.deepEqual(await engines.databases(id), ["main"]);
    assert.deepEqual(
      (await engines.tables(id, "main")).map((t) => t.name),
      ["customers", "orders", "products"],
    );
    const orders = await engines.table(id, "main", "orders");
    assert.equal(orders.engine, "Delta");
    assert.equal(orders.rows, 487);
    assert.equal(orders.delta?.version, 3);
    assert.deepEqual(orders.delta?.partitionColumns, ["order_month"]);
    assert.equal(orders.delta?.description, "Shop orders");
    assert.equal(orders.columns.find((c) => c.name === "order_month")?.extra, "partition column");
    assert.match(orders.ddl, /USING DELTA\nPARTITIONED BY \("order_month"\)/);
    const products = await engines.table(id, "main", "products");
    assert.ok(products.columns.some((c) => c.name === "in_stock"), "schema change from version 1");
  });

  test("pages, filters and sorts rows, and travels back in time", async () => {
    const page = await engines.rows(id, "main", "orders", { limit: 5, orderBy: "order_id", orderDir: "asc" });
    assert.equal(page.rows.length, 5);
    assert.equal(page.total, 487);
    assert.equal(page.fields[0]!.name, "order_id");
    assert.equal(typeof page.rows[0]![0], "number");
    const status = { filters: [{ column: "status", op: "=" as const, value: "cancelled" }] };
    // A full page of a filtered table comes without waiting for the count, which is asked for after.
    const filtered = await engines.rows(id, "main", "orders", { ...status, limit: 5 });
    assert.equal(filtered.rows.length, 5);
    assert.equal(filtered.total, null);
    assert.equal(filtered.countLater, true);
    assert.match(filtered.sql, /FROM "main"."orders" WHERE/);
    const cancelled = (await engines.countRows(id, "main", "orders", status))!;
    assert.ok(cancelled > 0);
    // A page that is not full is the last one, so it has the total.
    const all = await engines.rows(id, "main", "orders", { ...status, limit: 1000 });
    assert.equal(all.total, cancelled);
    assert.equal(all.countLater, false);
    const old = await engines.countRows(id, "main", "orders", { ...status, asOf: { version: 1 } });
    assert.ok(old! > cancelled, "version 3 deleted early cancelled orders");
    const numeric = await engines.rows(id, "main", "orders", { filters: [{ column: "order_id", op: "<=", value: "10" }] });
    assert.ok(numeric.total! <= 10);
    const like = await engines.rows(id, "main", "customers", { filters: [{ column: "email", op: "like", value: "cz.%" }] });
    assert.ok(like.total! > 0);
    await assert.rejects(engines.rows(id, "main", "orders", { orderBy: "nope" }), /Unknown column/);
    await assert.rejects(engines.countRows(id, "main", "orders", status, { signal: AbortSignal.abort() }), { code: "interrupted" });
  });

  test("lists the commits of a table", async () => {
    const h = await engines.delta.history(id, "main", "orders");
    assert.deepEqual(
      h.commits.map((c) => [c.version, c.operation]),
      [
        [3, "DELETE"],
        [2, "UPDATE"],
        [1, "WRITE"],
        [0, "WRITE"],
      ],
    );
    assert.ok(h.commits[0]!.timestamp);
    assert.equal(h.more, false);
    const older = await engines.delta.history(id, "main", "orders", { limit: 2, before: 2 });
    assert.deepEqual(older.commits.map((c) => c.version), [1, 0]);
  });

  test("runs SELECT with joins, but nothing that writes or leaves the lake", async () => {
    const r = await engines.run(id, "SELECT c.country, count(*) AS n FROM orders o JOIN customers c USING (customer_id) GROUP BY ALL ORDER BY n DESC; SELECT 1 AS one", { maxRows: 100 });
    assert.equal(r.results.length, 2);
    assert.deepEqual(r.results[0]!.fields!.map((f) => f.name), ["country", "n"]);
    const limited = await engines.run(id, "SELECT * FROM orders", { maxRows: 10 });
    assert.equal(limited.results[0]!.rows!.length, 10);
    assert.equal(limited.results[0]!.truncated, true);
    const travel = await engines.run(id, `SELECT count(*) AS n FROM delta_scan('${lakeDir}/orders', version => 0)`, { maxRows: 10 });
    assert.equal(travel.results[0]!.rows![0]![0], 300);
    for (const sql of [
      "CREATE TABLE t (a INT)",
      "INSERT INTO orders VALUES (1)",
      `COPY (SELECT 1) TO '${lakeDir}/x.csv'`,
      `ATTACH '${lakeDir}/orders' AS o (TYPE delta)`,
      "SET enable_external_access = true",
      "INSTALL spatial",
      `SELECT write_blob('${lakeDir}/x.bin', 'x'::BLOB)`,
    ]) {
      await assert.rejects(engines.run(id, sql, { maxRows: 10 }), /read-only/, sql);
    }
    await assert.rejects(engines.run(id, "SELECT * FROM read_text('/etc/passwd')", { maxRows: 10 }), /only read inside its own location/);
    await assert.rejects(engines.run(id, "SELECT * FROM read_csv('http://169.254.169.254/latest')", { maxRows: 10 }), /only read inside its own location/);
    assert.equal(existsSync(join(lakeDir, "x.csv")), false);
    await assert.rejects(engines.rowChangesSql(id, "main", "orders", []), /read-only/);
  });

  test("a stopped or timed-out query lets go, and the next one runs", async () => {
    const slow = "SELECT count(*) FROM range(10000000000) a, orders";
    const stop = new AbortController();
    const started = Date.now();
    const running = engines.run(id, slow, { maxRows: 10, signal: stop.signal });
    setTimeout(() => stop.abort(), 200);
    await assert.rejects(running, { code: "stopped" });
    assert.ok(Date.now() - started < 2_000);
    await assert.rejects(engines.run(id, slow, { maxRows: 10, timeoutMs: 300 }), (e: { code?: string }) => e.code === "interrupted" || e.code === "timeout");
    const after = await engines.run(id, "SELECT count(*) AS n FROM main.orders", { maxRows: 10 });
    assert.equal(after.results[0]!.rows![0]![0], 487);
  });

  test("relations list the tables without foreign keys", async () => {
    const rel = await engines.relations(id, "main");
    assert.equal(rel.tables.length, 3);
    assert.deepEqual(rel.foreignKeys, []);
  });

  test("tests settings and refuses DBober's own data folder", async () => {
    const result = await engines.test(parseConnection({ kind: "delta", name: "t", delta: { storage: "local", location: lakeDir } }));
    assert.match(result.summary, /Found 3 Delta tables/);
    const dir = mkdtempSync(join(tmpdir(), "dbober-delta-data-"));
    const guarded = new DeltaService(store, { extensionDir, dataDir: dir, localRoots: [], memoryLimit: "512MB", threads: 1 });
    await assert.rejects(guarded.test(parseConnection({ kind: "delta", name: "t", delta: { storage: "local", location: tmpdir() } })), /own data folder/);
    const fenced = new DeltaService(store, { extensionDir, dataDir: dir, localRoots: ["/lake"], memoryLimit: "512MB", threads: 1 });
    await assert.rejects(fenced.test(parseConnection({ kind: "delta", name: "t", delta: { storage: "local", location: lakeDir } })), /must be inside \/lake/);
    const off = new DeltaService(store, { extensionDir, dataDir: dir, localRoots: "off", memoryLimit: "512MB", threads: 1 });
    await assert.rejects(off.test(parseConnection({ kind: "delta", name: "t", delta: { storage: "local", location: lakeDir } })), /turned off/);
  });

  test("lists tables by hand and in schemas", async () => {
    const conn = store.createConnection(
      parseConnection({
        kind: "delta",
        name: "manual",
        delta: { storage: "local", location: lakeDir, discover: false, tables: [{ name: "o", path: "orders", schema: "sales" }, { name: "p", path: `${lakeDir}/products` }] },
      }),
    );
    assert.deepEqual(await engines.databases(conn.id), ["main", "sales"]);
    const r = await engines.run(conn.id, "SELECT count(*) FROM sales.o", { maxRows: 1 });
    assert.equal(r.results[0]!.rows![0]![0], 487);
    assert.deepEqual((await engines.tables(conn.id, "main")).map((t) => t.name), ["p"]);
  });

  test("an Azure CLI token is shared at start, and replaced in place before it runs out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dbober-delta-token-"));
    const service = new DeltaService(store, { extensionDir, dataDir: dir, localRoots: [], memoryLimit: "512MB", threads: 1, azureChain: "cli;env" });
    let calls = 0;
    let lifetime = 60_000;
    let fail = false;
    service.cliToken = async () => {
      calls++;
      const failing = fail;
      // As slow as the real CLI, so a renewal is still under way when the test goes on.
      await new Promise((r) => setTimeout(r, 300));
      if (failing) throw new Error("az login needed");
      return { token: `t${calls}`, expiresAt: Date.now() + lifetime };
    };
    const lake = (name: string) =>
      store.createConnection(
        parseConnection({
          kind: "delta",
          name,
          // Nothing answers here: the table's view fails in the background, which is fine.
          delta: { storage: "azure", location: "abfss://c@127.0.0.1.dfs.invalid/x", auth: "credentialChain", accountName: "acct", discover: false, tables: [{ name: "t", path: "t" }] },
        }),
      ).id;
    const [a, b] = [lake("a"), lake("b")];
    const opened = await Promise.all([service.tables(a, "main"), service.tables(b, "main")]);
    assert.deepEqual(opened.map((t) => t.length), [1, 1]);
    // One az run to open both. Its token has under 5 minutes left, so each lake then fetched its own.
    assert.equal(calls, 3);
    // It still works for a while, and a new one was just fetched: no more az runs, nobody waits.
    await service.tables(a, "main");
    assert.equal(calls, 3);
    // Run out: the next use waits for a new token, and says so when there is none.
    lifetime = 3_600_000;
    const open = await (service as unknown as { lakes: Map<string, Promise<{ cli: { token: string; expiresAt: number }; renewing?: Promise<void> }>> }).lakes.get(a)!;
    // Let the renewal from the opening finish, or the next use would wait for that one.
    await open.renewing;
    open.cli.expiresAt = Date.now() - 1;
    fail = true;
    await assert.rejects(service.tables(a, "main"), /az login needed/);
    fail = false;
    assert.equal((await service.tables(a, "main")).length, 1);
    assert.equal(open.cli.token, "t5");
    await service.closeAll();
  });

  const azurite = process.env.DBOBER_TEST_AZURITE;
  test("reads the lake from Azure Blob Storage (Azurite)", { skip: azurite ? false : "DBOBER_TEST_AZURITE not set" }, async () => {
    const { BlobServiceClient } = await import("@azure/storage-blob");
    const { azuriteConnectionString } = await import("../src/azure.ts");
    const cs = azuriteConnectionString(azurite!);
    const container = BlobServiceClient.fromConnectionString(cs).getContainerClient("deltatest");
    await container.createIfNotExists();
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    for (const file of walk(lakeDir)) await container.getBlockBlobClient(`shop/${relative(lakeDir, file).replaceAll("\\", "/")}`).uploadData(readFileSync(file));
    const conn = store.createConnection(
      parseConnection({ kind: "delta", name: "az", password: cs, delta: { storage: "azure", location: "az://deltatest/shop", auth: "connectionString" } }),
    );
    assert.deepEqual((await engines.tables(conn.id, "main")).map((t) => t.name), ["customers", "orders", "products"]);
    const r = await engines.run(conn.id, "SELECT count(*) FROM orders", { maxRows: 1 });
    assert.equal(r.results[0]!.rows![0]![0], 487);
    assert.equal((await engines.delta.history(conn.id, "main", "orders")).commits.length, 4);
  });
});

test("azure account comes from an abfss location, OneLake included", async () => {
  const { azureAccountFromLocation, secretStatement } = await import("../src/delta.ts");
  assert.equal(azureAccountFromLocation("abfss://ws-id@onelake.dfs.fabric.microsoft.com/lh-id/Tables"), "onelake");
  assert.equal(azureAccountFromLocation("abfss://data@MyAcct.dfs.core.windows.net/lake"), "myacct");
  assert.equal(azureAccountFromLocation("az://container/path"), undefined);
  const sql = secretStatement(
    { storage: "azure", location: "abfss://ws@onelake.dfs.fabric.microsoft.com/lh/Tables", discover: true, auth: "credentialChain" },
    "abfss://ws@onelake.dfs.fabric.microsoft.com/lh/Tables",
    undefined,
  );
  assert.match(sql ?? "", /ACCOUNT_NAME 'onelake'/);
  assert.doesNotMatch(sql ?? "", /CHAIN/);
  const desktop = secretStatement({ storage: "azure", location: "az://c/x", auth: "credentialChain", accountName: "a" }, "az://c/x", undefined, "cli;env");
  assert.match(desktop ?? "", /CHAIN 'cli;env'/);
});

test("desktop PATH gains the login shell's folders", async () => {
  const { addLoginShellPath } = await import("../src/desktop.ts");
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SHELL: "/bin/sh" };
  addLoginShellPath(env);
  if (process.platform !== "win32") assert.ok(env.PATH!.split(":").includes("/opt/homebrew/bin"));
  assert.ok(env.PATH!.startsWith("/usr/bin:/bin"));
});

test("a 404 from Data Lake Storage counts as not found", async () => {
  const { isPathNotFound } = await import("../src/delta.ts");
  assert.ok(isPathNotFound(new Error("Invalid Error: 404 The specified path does not exist.\nThe specified path does not exist.")));
  assert.ok(!isPathNotFound(new Error("Invalid Error: 403 This request is not authorized")));
});

test("Azure CLI tokens are read from old and new CLI output", async () => {
  const { parseCliToken } = await import("../src/azure-cli.ts");
  const fresh = parseCliToken(JSON.stringify({ accessToken: "t1", expires_on: 1765843200, expiresOn: "2025-12-16 00:00:00.000000" }));
  assert.deepEqual(fresh, { token: "t1", expiresAt: 1765843200_000 });
  const old = parseCliToken(JSON.stringify({ accessToken: "t2", expiresOn: "2025-12-16 00:00:00.000000" }));
  assert.equal(old.token, "t2");
  assert.ok(Number.isFinite(old.expiresAt));
  assert.throws(() => parseCliToken("{}"), /accessToken/);
});

test("an Azure CLI token becomes an access_token secret", async () => {
  const { secretStatement } = await import("../src/delta.ts");
  const o = { storage: "azure" as const, location: "abfss://ws@onelake.dfs.fabric.microsoft.com/lh/Tables", auth: "credentialChain" as const };
  const sql = secretStatement(o, o.location, undefined, undefined, "tok'en")!;
  assert.match(sql, /PROVIDER 'access_token', ACCESS_TOKEN 'tok''en', ACCOUNT_NAME 'onelake'/);
  assert.doesNotMatch(sql, /credential_chain/);
});

test("abfss and az locations split into container and path", async () => {
  const { azureRoot } = await import("../src/delta-azure.ts");
  const one = azureRoot("abfss://ws-id@onelake.dfs.fabric.microsoft.com/lh-id/Tables");
  assert.deepEqual(one, {
    root: { prefix: "abfss://ws-id@onelake.dfs.fabric.microsoft.com", container: "ws-id", blobUrl: "https://onelake.blob.fabric.microsoft.com" },
    path: "lh-id/Tables",
  });
  assert.deepEqual(azureRoot("az://lake/shop"), { root: { prefix: "az://lake", container: "lake" }, path: "shop" });
});

const field = (name: string, physical = name) => ({ name, type: "string", nullable: true, metadata: { "delta.columnMapping.id": 1, "delta.columnMapping.physicalName": physical } });

test("knows which partition columns DuckDB misreads", () => {
  const check = (fields: ReturnType<typeof field>[], partition: string[], mode: string | undefined = "name") => misreadColumns(JSON.stringify({ fields }), partition, mode);
  assert.deepEqual(check([field("id"), field("updated_at", "col-1"), field("date")], ["date"]), ["date"]);
  assert.deepEqual(check([field("a"), field("b", "col-1"), field("c"), field("date")], ["a", "c"]), ["a", "c"]);
  assert.deepEqual(check([field("updated_at", "col-1"), field("id"), field("date")], ["date"]), []);
  assert.deepEqual(check([field("id"), field("date", "col-1"), field("x", "col-2")], ["date"]), []);
  assert.deepEqual(check([field("id", "col-1"), field("date")], []), []);
  assert.deepEqual(check([field("id", "col-1"), field("date")], ["date"], "none"), []);
  assert.deepEqual(misreadColumns("{}", [], undefined), []);
});

test("warns where DuckDB misreads a partition column", { skip: haveExtensions ? false : "DuckDB extensions not fetched" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-misread-"));
  const lake = join(dir, "lake");
  mkdirSync(join(dir, "data"));
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const duck = await (await DuckDBInstance.create(":memory:")).connect();
  // "name" is called col-1 in the files of `renamed`, and still name in those of `plain`.
  for (const [table, physical] of [["renamed", "col-1"], ["plain", "name"]] as const) {
    mkdirSync(join(lake, table, "_delta_log"), { recursive: true });
    const file = join(lake, table, "part-0.parquet");
    await duck.run(`COPY (SELECT 'a' AS "${physical}") TO '${file}' (FORMAT parquet)`);
    const actions = [
      { protocol: { minReaderVersion: 3, minWriterVersion: 7, readerFeatures: ["columnMapping"], writerFeatures: ["columnMapping"] } },
      {
        metaData: {
          id: "1",
          format: { provider: "parquet", options: {} },
          schemaString: JSON.stringify({ type: "struct", fields: [field("name", physical), { ...field("date"), metadata: { "delta.columnMapping.id": 2, "delta.columnMapping.physicalName": "date" } }] }),
          partitionColumns: ["date"],
          configuration: { "delta.columnMapping.mode": "name", "delta.columnMapping.maxColumnId": "2" },
          createdTime: 1,
        },
      },
      { add: { path: "part-0.parquet", partitionValues: { date: "2026-12-22" }, size: statSync(file).size, modificationTime: 1, dataChange: true } },
    ];
    writeFileSync(join(lake, table, "_delta_log", `${"0".repeat(20)}.json`), actions.map((a) => JSON.stringify(a)).join("\n"));
  }
  duck.closeSync();

  const store = new Store(join(dir, "data"), SecretBox.fromSecret("k"));
  const engines = new SqlEngines(store, new DeltaService(store, { extensionDir, dataDir: join(dir, "data"), localRoots: [], memoryLimit: "512MB", threads: 2 }));
  try {
    const { id } = store.createConnection(parseConnection({ kind: "delta", name: "l", delta: { storage: "local", location: lake } }));
    const run = (sql: string) => engines.run(id, sql, { maxRows: 10 });
    // When this fails, DuckDB has fixed it: remove misreadColumns and its warnings.
    assert.deepEqual((await run("SELECT name, date FROM renamed")).results[0]!.rows, [["a", null]]);
    assert.deepEqual((await run("SELECT name, date FROM plain")).results[0]!.rows, [["a", "2026-12-22"]]);

    assert.match((await engines.delta.warnings(id, "main", "renamed"))[0]!, /partition column "date" of main\.renamed/);
    assert.deepEqual(await engines.delta.warnings(id, "main", "plain"), []);
    assert.equal((await engines.table(id, "main", "renamed")).warnings?.length, 1);
    assert.equal((await engines.table(id, "main", "plain")).warnings, undefined);
    // These files have no row count in the log.
    assert.equal((await engines.table(id, "main", "plain")).rows, null);
    assert.equal((await engines.rows(id, "main", "plain", {})).total, 1);
    assert.equal((await run("SELECT * FROM renamed")).warnings?.length, 1);
    assert.equal((await run("SELECT name FROM renamed WHERE date = '2026-12-22'")).warnings?.length, 1);
    assert.equal((await run("SELECT name, count(*) FROM renamed GROUP BY ALL")).warnings, undefined);
    assert.equal((await run("SELECT * FROM plain")).warnings, undefined);
  } finally {
    await engines.closeAll();
    store.close();
  }
});

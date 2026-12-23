/**
 * Unit tests always run. The Azure Storage tests run against Azurite when DBOBER_TEST_AZURITE
 * is set to its host (e.g. "127.0.0.1"); locally:
 *   docker compose --profile demo up -d azurite && DBOBER_TEST_AZURITE=127.0.0.1 pnpm test
 * or `npx azurite --inMemoryPersistence` in another terminal.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import type { ToolContext, ToolDefinition } from "@klymbak/server";
import { createDbTools } from "../src/agent.ts";
import { parseProperties } from "../src/agent-azure.ts";
import { AzureStorageService, azuriteConnectionString, decode, toSdkEntity } from "../src/azure.ts";
import { SecretBox } from "../src/crypto.ts";
import { DeltaService } from "../src/delta.ts";
import { SqlEngines } from "../src/engines.ts";
import { parseConnection } from "../src/connections/index.ts";
import { Store } from "../src/store.ts";

test("parses Azure Storage connections and keeps their secret out of the saved options", () => {
  const input = parseConnection({ kind: "azure-storage", name: "", password: "key==", azure: { auth: "accountKey", accountName: "myaccount", tenantId: "ignored" } });
  assert.equal(input.kind, "azure-storage");
  assert.equal(input.name, "myaccount");
  assert.deepEqual(input.azure, { auth: "accountKey", accountName: "myaccount", endpointSuffix: undefined });
  assert.throws(() => parseConnection({ kind: "azure-storage", name: "x", azure: { auth: "sas" } }), /account name/);
  assert.throws(() => parseConnection({ kind: "azure-storage", name: "x", azure: { auth: "sas", accountName: "Bad_Name" } }), /lowercase/);
  assert.throws(() => parseConnection({ kind: "azure-storage", name: "x", azure: { auth: "magic" } }), /sign in/);
  const entra = parseConnection({ kind: "azure-storage", name: "x", azure: { auth: "entra", accountName: "acct", entraMethod: "clientSecret", tenantId: "t", clientId: "c" } });
  assert.equal(entra.azure?.entraMethod, "clientSecret");
  assert.equal(parseConnection({ name: "m", host: "h", user: "u" }).kind, "mysql");
});

test("old databases gain the connection kind column, and Azure secrets are encrypted", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-"));
  const old = new DatabaseSync(join(dir, "dbober.sqlite"));
  old.exec(`CREATE TABLE connections (id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT NOT NULL,
    password TEXT, database TEXT, color TEXT NOT NULL DEFAULT 'none', read_only INTEGER NOT NULL DEFAULT 0,
    ssl TEXT NOT NULL DEFAULT '{"enabled":false}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO connections (id, name, host, port, user, created_at, updated_at) VALUES ('a', 'old', 'h', 3306, 'u', 'now', 'now');`);
  old.close();
  const store = new Store(dir, SecretBox.fromSecret("k"));
  assert.equal(store.getConnection("a")?.kind, "mysql");
  const created = store.createConnection(parseConnection({ kind: "azure-storage", name: "az", password: "AccountKey=secret", azure: { auth: "connectionString" } }));
  assert.equal(created.kind, "azure-storage");
  assert.deepEqual(created.azure, { auth: "connectionString" });
  assert.equal(JSON.stringify(created).includes("secret"), false);
  const raw = store.db.prepare("SELECT password FROM connections WHERE id = ?").get(created.id) as { password: string };
  assert.ok(raw.password.startsWith("v1:"));
  assert.equal(store.getPassword(created.id), "AccountKey=secret");
  store.close();
});

test("checks entity property values against their types", () => {
  const e = toSdkEntity({
    partitionKey: "p",
    rowKey: "r",
    properties: {
      s: { type: "String", value: "x" },
      i: { type: "Int32", value: "42" },
      l: { type: "Int64", value: "9007199254740993" },
      d: { type: "Double", value: "1.5" },
      b: { type: "Boolean", value: "TRUE" },
      t: { type: "DateTime", value: "2026-12-09T10:00:00Z" },
      g: { type: "Guid", value: "6F0C7A4E-1B1F-4A63-9F68-7D6E8E2AD2B1" },
    },
  });
  assert.deepEqual(e.l, { value: "9007199254740993", type: "Int64" });
  assert.equal(e.b, true);
  assert.deepEqual(e.t, { value: "2026-12-09T10:00:00.000Z", type: "DateTime" });
  assert.deepEqual(e.g, { value: "6f0c7a4e-1b1f-4a63-9f68-7d6e8e2ad2b1", type: "Guid" });
  const bad = (type: string, value: string) => () => toSdkEntity({ partitionKey: "p", rowKey: "r", properties: { x: { type: type as "String", value } } });
  assert.throws(bad("Int32", "1.5"), /whole number/);
  assert.throws(bad("Int32", "3000000000"), /Int64/);
  assert.throws(bad("Boolean", "yes"), /true or false/);
  assert.throws(bad("Guid", "nope"), /GUID/);
  assert.throws(bad("DateTime", "someday"), /date/);
  assert.throws(() => toSdkEntity({ partitionKey: "a/b", rowKey: "r", properties: {} }), /can't contain/);
  assert.throws(() => toSdkEntity({ partitionKey: "p", rowKey: "r", properties: { "bad name": { type: "String", value: "" } } }), /not a valid property name/);
});

test("reads the assistant's property JSON and decodes base64 queue messages", () => {
  assert.deepEqual(parseProperties('{"Name":"Ann","Age":30,"Big":5000000000,"Score":1.5,"On":true,"When":{"type":"DateTime","value":"2026-01-01T00:00:00Z"},"RowKey":"x"}'), {
    Name: { type: "String", value: "Ann" },
    Age: { type: "Int32", value: "30" },
    Big: { type: "Int64", value: "5000000000" },
    Score: { type: "Double", value: "1.5" },
    On: { type: "Boolean", value: "true" },
    When: { type: "DateTime", value: "2026-01-01T00:00:00Z" },
  });
  assert.throws(() => parseProperties("[1]"), /object/);
  assert.throws(() => parseProperties('{"x":{"type":"Decimal","value":"1"}}'), /unknown type/);
  assert.equal(decode(Buffer.from('{"orderId":1}').toString("base64")), '{"orderId":1}');
  assert.equal(decode("plain text"), undefined);
  assert.equal(decode(Buffer.from([0xff, 0x00, 0x10, 0x80]).toString("base64")), undefined);
});

const host = process.env.DBOBER_TEST_AZURITE;

describe("Azure Storage (Azurite)", { skip: host ? false : "set DBOBER_TEST_AZURITE=127.0.0.1 to run" }, () => {
  const store = new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("test"));
  const azure = new AzureStorageService(store);
  const base = { kind: "azure-storage" as const, host: "", port: 0, user: "", password: azuriteConnectionString(host), color: "none" as const, ssl: { enabled: false }, azure: { auth: "connectionString" as const } };
  const rw = store.createConnection({ ...base, name: "rw", readOnly: false });
  const ro = store.createConnection({ ...base, name: "ro", readOnly: true });
  const { tools, hooks } = createDbTools({ store, db: new SqlEngines(store, new DeltaService(store, { extensionDir: "", dataDir: tmpdir(), localRoots: "off", memoryLimit: "256MB", threads: 1 })), azure, agentMaxRows: 50, queryTimeoutMs: 10_000 });
  const tool = (name: string) => tools.find((t) => t.name === name) as ToolDefinition<any>;
  const ctx = { progress() {}, signal: new AbortController().signal } as unknown as ToolContext;
  const suffix = Date.now().toString(36);
  const table = `T${suffix}`;
  const container = `c-${suffix}`;
  const queue = `q-${suffix}`;

  after(async () => {
    await azure.deleteTable(rw.id, table).catch(() => {});
    await azure.deleteContainer(rw.id, container).catch(() => {});
    await azure.deleteQueue(rw.id, queue).catch(() => {});
    store.close();
  });

  test("tests the connection and lists resources", async () => {
    const r = await azure.test({ ...base, name: "t", readOnly: false });
    assert.equal(r.version, "devstoreaccount1");
    assert.equal(r.warnings, undefined);
    await azure.createTable(rw.id, table);
    await azure.createContainer(rw.id, container);
    await azure.createQueue(rw.id, queue);
    const res = await azure.resources(rw.id);
    assert.ok(Array.isArray(res.tables) && res.tables.includes(table));
    assert.ok(Array.isArray(res.containers) && res.containers.includes(container));
    assert.ok(Array.isArray(res.queues) && res.queues.includes(queue));
  });

  test("round-trips typed entities, merges, filters and pages", async () => {
    await azure.applyEntityChanges(rw.id, table, [
      { kind: "insert", entity: { partitionKey: "a", rowKey: "1", properties: { Name: { type: "String", value: "Ann" }, Big: { type: "Int64", value: "9007199254740993" }, Age: { type: "Int32", value: "30" } } } },
      { kind: "insert", entity: { partitionKey: "a", rowKey: "2", properties: { Name: { type: "String", value: "Bob" }, Age: { type: "Int32", value: "40" } } } },
      { kind: "insert", entity: { partitionKey: "b", rowKey: "1", properties: { Name: { type: "String", value: "Cy" } } } },
    ]);
    const page = await azure.queryEntities(rw.id, table, { filter: "PartitionKey eq 'a' and Age ge 30" });
    assert.equal(page.entities.length, 2);
    assert.deepEqual(page.entities[0]!.properties.Big, { type: "Int64", value: "9007199254740993" });
    const first = page.entities[0]!;
    await azure.applyEntityChanges(rw.id, table, [{ kind: "update", mode: "merge", entity: { partitionKey: "a", rowKey: "1", etag: first.etag, properties: { Age: { type: "Int32", value: "31" } } } }]);
    const merged = await azure.getEntity(rw.id, table, "a", "1");
    assert.equal(merged.properties.Age!.value, "31");
    assert.equal(merged.properties.Big!.type, "Int64");
    // The old etag no longer matches.
    await assert.rejects(azure.applyEntityChanges(rw.id, table, [{ kind: "update", mode: "merge", entity: { ...first, properties: {} } }]), (e: Error & { status?: number }) => e.status === 409);
    const p1 = await azure.queryEntities(rw.id, table, { top: 2 });
    assert.equal(p1.entities.length, 2);
    assert.ok(p1.continuationToken);
    const p2 = await azure.queryEntities(rw.id, table, { top: 2, continuationToken: p1.continuationToken });
    assert.equal(p2.entities.length, 1);
    await assert.rejects(azure.queryEntities(rw.id, "Nope" + suffix, {}), (e: Error & { status?: number }) => e.status === 404 && !e.message.startsWith("{"));
  });

  test("lists blobs by folder, reads, streams and deletes them", async () => {
    await azure.uploadBlob(rw.id, container, "a/b/one.json", '{"x":1}');
    await azure.uploadBlob(rw.id, container, "top.txt", "hello");
    const root = await azure.listBlobs(rw.id, container);
    assert.deepEqual(root.prefixes, ["a/"]);
    assert.deepEqual(root.blobs.map((b) => b.name), ["top.txt"]);
    assert.equal(root.blobs[0]!.contentType, "text/plain; charset=utf-8");
    const flat = await azure.listBlobs(rw.id, container, { flat: true });
    assert.equal(flat.blobs.length, 2);
    const text = await azure.readBlobText(rw.id, container, "a/b/one.json", 3);
    assert.deepEqual([text.text, text.truncated, text.contentType], ['{"x', true, "application/json"]);
    const dl = await azure.downloadBlob(rw.id, container, "top.txt");
    assert.equal(await new Response(dl.stream).text(), "hello");
    const details = await azure.blob(rw.id, container, "top.txt");
    assert.equal(details.size, 5);
    await azure.deleteBlob(rw.id, container, "top.txt");
    assert.equal((await azure.listBlobs(rw.id, container)).blobs.length, 0);
  });

  test("peeks, sends, dequeues and clears queue messages", async () => {
    await azure.sendMessage(rw.id, queue, '{"n":1}', { base64: true });
    await azure.sendMessage(rw.id, queue, "two");
    const peeked = await azure.peekMessages(rw.id, queue);
    assert.deepEqual(peeked.map((m) => m.decoded ?? m.messageText), ['{"n":1}', "two"]);
    assert.equal((await azure.queue(rw.id, queue)).approximateMessagesCount, 2);
    const removed = await azure.dequeueMessages(rw.id, queue, 1);
    assert.equal(removed[0]!.decoded, '{"n":1}');
    await azure.clearQueue(rw.id, queue);
    assert.equal((await azure.peekMessages(rw.id, queue)).length, 0);
  });

  test("read-only connections refuse writes in the service and in the assistant", async () => {
    await assert.rejects(azure.sendMessage(ro.id, queue, "x"), /read-only/);
    await assert.rejects(azure.uploadBlob(ro.id, container, "x.txt", "x"), /read-only/);
    await assert.rejects(azure.applyEntityChanges(ro.id, table, [{ kind: "delete", partitionKey: "a", rowKey: "1" }]), /read-only/);
    const guard = hooks.find((h) => h.name === "read-only-azure-connections")!;
    const decision = await guard.preToolUse!({ tool: tool("send_message"), args: { connection_id: ro.id } } as never);
    assert.equal((decision as { decision: string }).decision, "deny");
    assert.equal(await guard.preToolUse!({ tool: tool("send_message"), args: { connection_id: rw.id } } as never), undefined);
  });

  test("assistant tools read and write", async () => {
    const list = await tool("list_storage").execute({ connection_id: rw.id }, ctx);
    assert.match((list as { text: string }).text, new RegExp(table));
    const save = await tool("save_entity").execute(
      { connection_id: rw.id, table, partition_key: "z", row_key: "9", properties_json: '{"Name":"Zed","Score":2.5}', mode: "insert", summary: "" },
      ctx,
    );
    assert.ok(!(save as { isError?: boolean }).isError, JSON.stringify(save));
    const q = (await tool("query_entities").execute({ connection_id: rw.id, table, filter: "PartitionKey eq 'z'" }, ctx)) as { text: string };
    assert.match(q.text, /Score:Double=2.5/);
    await tool("write_blob").execute({ connection_id: rw.id, container, name: "notes/n.md", content: "# hi", summary: "" }, ctx);
    const read = (await tool("read_blob").execute({ connection_id: rw.id, container, name: "notes/n.md" }, ctx)) as { text: string };
    assert.match(read.text, /# hi/);
    const blobs = (await tool("list_blobs").execute({ connection_id: rw.id, container }, ctx)) as { text: string };
    assert.match(blobs.text, /notes\/ \(folder\)/);
    await tool("send_message").execute({ connection_id: rw.id, queue, text: "hey", base64: true, summary: "" }, ctx);
    const peek = (await tool("peek_messages").execute({ connection_id: rw.id, queue }, ctx)) as { text: string };
    assert.match(peek.text, /hey \(decoded from base64\)/);
    const missing = (await tool("read_blob").execute({ connection_id: rw.id, container, name: "missing.txt" }, ctx)) as { isError?: boolean };
    assert.equal(missing.isError, true);
  });
});

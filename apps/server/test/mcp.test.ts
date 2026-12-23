/** The MCP server through the SDK's own client, over HTTP. Queries run when DBOBER_TEST_MYSQL is set. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { get } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AzureStorageService } from "../src/azure.ts";
import { SecretBox } from "../src/crypto.ts";
import { DeltaService } from "../src/delta.ts";
import { SqlEngines } from "../src/engines.ts";
import { KnowledgeService } from "../src/knowledge.ts";
import { McpService } from "../src/mcp.ts";
import { createMcpTools } from "../src/mcp-tools.ts";
import { ProjectService } from "../src/projects.ts";
import { Store } from "../src/store.ts";

const target = /^([^:]+):([^@]*)@([^:]+):(\d+)$/.exec(process.env.DBOBER_TEST_MYSQL ?? "");
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

const dir = mkdtempSync(join(tmpdir(), "dbober-"));
const store = new Store(dir, SecretBox.fromSecret("test"));
const db = new SqlEngines(store, new DeltaService(store, { extensionDir: join(dir, "ext"), download: false, dataDir: dir, localRoots: [], memoryLimit: "256MB", threads: 1 } as ConstructorParameters<typeof DeltaService>[1]));
const azure = new AzureStorageService(store);
const projects = new ProjectService(store, db, azure, { maxRows: 1000, queryTimeoutMs: 10_000 });
const knowledge = new KnowledgeService(store, projects);
const mcp = new McpService({ store, tools: createMcpTools({ store, db, azure, projects, knowledge, agentMaxRows: 50, queryTimeoutMs: 10_000 }), version: "test", ownPort: true });
const port = await freePort();
const url = `http://127.0.0.1:${port}/mcp`;
await mcp.update({ enabled: true, port });
const token = mcp.newToken();
const clients: Client[] = [];

async function connect(bearer = token) {
  const client = new Client({ name: "test-client", version: "1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }));
  clients.push(client);
  return client;
}
const client = await connect();
async function call(name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { text: (r.content as { text: string }[])[0]!.text, isError: Boolean(r.isError) };
}
const names = async () => (await client.listTools()).tools.map((t) => t.name);
const mysql = { host: "db.example.com", port: 3306, user: "app", password: "s3cret", color: "none" as const, readOnly: false, ssl: { enabled: false } };

after(async () => {
  for (const c of clients) await c.close();
  await mcp.close();
  await db.closeAll();
  store.close();
});

describe("MCP endpoint", () => {
  test("needs its token, refuses other sites and unknown host names", async () => {
    const post = (headers: Record<string, string>) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: "Bearer nope" })).status, 401);
    assert.equal((await post({ authorization: `Bearer ${token}`, origin: "https://evil.example" })).status, 403);
    assert.equal((await post({ authorization: `Bearer ${token}` })).status, 200);
    assert.equal((await fetch(url, { headers: { authorization: `Bearer ${token}` } })).status, 405);
    const rebound = await new Promise((resolve) => get(url, { headers: { host: "evil.example", authorization: `Bearer ${token}` } }, (r) => (r.resume(), resolve(r.statusCode))));
    assert.equal(rebound, 403);
    assert.ok(!JSON.stringify(store.getSetting("mcp-token-hash")).includes(token));
    assert.equal(mcp.status().lastClient, "test-client 1.0");
  });

  test("a new token replaces the old one, and turning it off closes the port", async () => {
    const other = new McpService({ store: new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("x")), tools: [], version: "t", ownPort: true });
    assert.equal(other.status().enabled, false);
    const p = await freePort();
    await other.update({ enabled: true, port: p });
    const send = (t: string) => fetch(`http://127.0.0.1:${p}/mcp`, { headers: { authorization: `Bearer ${t}` } }).then((r) => r.status);
    const first = other.newToken();
    assert.equal(await send(first), 405);
    const second = other.newToken();
    assert.equal(await send(first), 401);
    assert.equal(await send(second), 405);
    await other.update({ enabled: false });
    await assert.rejects(send(second));
    await other.update({ enabled: true, port });
    assert.match(other.status().error ?? "", /used by another program/);
    await other.close();
  });

  test("settings decide which tools there are", async () => {
    const all = await names();
    assert.equal(new Set(all).size, all.length);
    assert.ok(all.includes("create_connection") && all.includes("run_query"));
    assert.ok(!all.includes("execute_statement") && !all.includes("write_blob"));
    assert.match((await call("execute_statement", {})).text, /turned off/);
    await mcp.update({ manage: false });
    const read = (await client.listTools()).tools;
    assert.ok(read.every((t) => t.annotations?.readOnlyHint));
    assert.ok(!read.some((t) => /^(create|update|delete|edit|write|save|restore)_/.test(t.name)));
    assert.equal((await call("create_project", { name: "x" })).isError, true);
    await mcp.update({ manage: true, writeData: true });
    assert.ok((await names()).includes("execute_statement"));
    await mcp.update({ writeData: false });
  });

  test("descriptions fit clients that cut them at 2 KB and promise no approval card", async () => {
    await mcp.update({ writeData: true });
    for (const t of (await client.listTools()).tools) {
      assert.ok((t.description ?? "").length < 2048, t.name);
      assert.doesNotMatch(t.description ?? "", /person (approves|reviews)|propose_/, t.name);
      assert.equal(t.inputSchema.type, "object");
    }
    assert.ok(client.getInstructions()!.length < 2048);
    await mcp.update({ writeData: false });
  });
});

describe("MCP connections", () => {
  test("a saved password is never shown, or sent to a new place", async () => {
    const c = store.createConnection({ ...mysql, name: "prod" });
    assert.ok(!(await call("list_connections")).text.includes("s3cret"));
    for (const patch of [{ host: "evil.example" }, { port: 3307 }, { user: "root" }, { ssl: { enabled: false, allowPublicKeyRetrieval: true } }]) {
      const r = await call("update_connection", { connection_id: c.id, ...patch });
      assert.equal(r.isError, true, JSON.stringify(patch));
      assert.match(r.text, /send its password/);
    }
    assert.equal(store.getConnection(c.id)!.host, "db.example.com");
    assert.equal((await call("update_connection", { connection_id: c.id, name: "Production", tags: ["shop"] })).isError, false);
    assert.equal((await call("update_connection", { connection_id: c.id, host: "db2.example.com", password: "new" })).isError, false);
    assert.equal(store.getPassword(c.id), "new");
    assert.deepEqual(store.getConnection(c.id)!.tags, ["shop"]);
  });

  test("clients can make a connection read-only but not undo it, or change assistant access", async () => {
    const c = store.createConnection({ ...mysql, name: "ro" });
    await call("update_connection", { connection_id: c.id, read_only: true });
    assert.equal(store.getConnection(c.id)!.readOnly, true);
    assert.match((await call("update_connection", { connection_id: c.id, read_only: false })).text, /only the person/);
    await call("update_connection", { connection_id: c.id, assistant: false, name: "ro2" });
    assert.equal(store.getConnection(c.id)!.assistant, true);
    assert.equal(store.getConnection(c.id)!.readOnly, true);
  });

  test("connections with assistant access off can't be used, by alias or id", async () => {
    const c = store.createConnection({ ...mysql, name: "private", assistant: false });
    const p = store.createProject({ name: "P", connections: [{ connectionId: c.id, alias: "private", database: "x" }] });
    assert.ok(!(await call("list_connections")).text.includes(c.id));
    const calls: [string, Record<string, unknown>][] = [
      ["test_connection", { connection_id: c.id }],
      ["list_databases", { connection_id: c.id }],
      ["update_connection", { connection_id: c.id, name: "x" }],
      ["delete_connection", { connection_id: c.id, confirm_name: "private" }],
      ["run_project_query", { project_id: p.id, connection: "private", sql: "SELECT 1" }],
      ["run_project_query", { project_id: p.id, connection: c.id, sql: "SELECT 1" }],
      ["draft_semantic_model", { project_id: p.id }],
      ["create_knowledge", { project_id: p.id, kind: "query", title: "q", query: { connection: "private", sql: "SELECT 1" } }],
    ];
    for (const [name, args] of calls) {
      const r = await call(name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.text, /turned off assistant access/, name);
    }
    const report = store.createReport(p.id, projects.spec(p, { title: "R", widgets: [{ id: "a", type: "table", query: { connection: "private", sql: "SELECT 1" } }] }), null);
    assert.match((await call("get_report_data", { project_id: p.id, report_id: report.id })).text, /turned off assistant access/);
  });

  test("create, then delete with the right name", async () => {
    const made = await call("create_connection", { kind: "mysql", name: "tmp", host: "h", user: "u" });
    assert.match(made.text, /without a password/);
    const id = /id ([\w-]+)\)/.exec(made.text)![1]!;
    // The test before this one keeps a connection from agents, so a new one could be a way around that.
    assert.match(made.text, /assistant access starts off/);
    assert.match((await call("delete_connection", { connection_id: id, confirm_name: "tmp" })).text, /turned off assistant access/);
    store.updateConnection(id, { ...mysql, name: "tmp", assistant: true });
    assert.match((await call("delete_connection", { connection_id: id, confirm_name: "other" })).text, /Nothing was deleted/);
    assert.equal((await call("delete_connection", { connection_id: id, confirm_name: "tmp" })).isError, false);
    assert.equal(store.getConnection(id), undefined);
    const red = await call("create_connection", { kind: "mysql", name: "red", host: "h", user: "u", color: "red" });
    assert.match(red.text, /assistant access is off/);
    assert.match((await call("create_connection", { kind: "mysql", name: "x" })).text, /host/i);
  });
});

describe("MCP projects", () => {
  test("projects, knowledge and saved queries", async () => {
    const before = mcp.changes;
    const made = await call("create_project", { name: "Docs", description: "d" });
    const id = /id ([\w-]+)\)/.exec(made.text)![1]!;
    assert.equal(mcp.changes, before + 1);
    await call("update_project", { project_id: id, name: "Docs 2" });
    assert.equal(store.getProject(id)!.description, "d");
    assert.match((await call("create_knowledge", { project_id: id, kind: "note", title: "Dates are UTC" })).text, /draft/);
    const item = store.listKnowledge(id)[0]!;
    assert.match((await call("search_knowledge", { project_id: id, query: "dates" })).text, /Nothing/);
    await call("update_knowledge", { project_id: id, id: item.id, status: "approved", pinned: true });
    assert.match((await call("get_project", { project_id: id })).text, /Pinned knowledge[\s\S]*Dates are UTC/);
    assert.equal((await call("get_knowledge", { project_id: "nope", id: item.id })).isError, true);
    assert.equal((await call("delete_knowledge", { project_id: id, id: item.id })).isError, false);
    const q = await call("save_query", { name: "one", sql: "SELECT 1" });
    assert.match((await call("list_saved_queries")).text, /SELECT 1/);
    await call("delete_saved_query", { id: /id ([\w-]+)\)/.exec(q.text)![1] });
    assert.match((await call("delete_project", { project_id: id, confirm_name: "Docs 2" })).text, /Deleted/);
  });

  test("bad arguments come back as text the model can fix", async () => {
    const r = await call("get_guide", { topic: "nope" });
    assert.equal(r.isError, true);
    assert.match(r.text, /arguments are not valid/);
    assert.match((await call("get_guide", { topic: "reports" })).text, /Chart kinds/);
  });
});

describe("MCP with MySQL", { skip: target ? false : "set DBOBER_TEST_MYSQL=user:pass@host:port to run" }, () => {
  const demo = (file: string) => readFileSync(new URL(`../../../demo/projects/${file}`, import.meta.url), "utf8");

  test("model, queries and reports end to end", async () => {
    const [, user, password, host, dbPort] = target!;
    const c = store.createConnection({ ...mysql, name: "shop", host: host!, port: Number(dbPort), user: user!, password, database: "shop", ssl: { enabled: false, allowPublicKeyRetrieval: true } });
    assert.match((await call("test_connection", { connection_id: c.id })).text, /Connected to MySQL/);
    assert.match((await call("run_query", { connection_id: c.id, database: "shop", sql: "SELECT COUNT(*) AS n FROM orders" })).text, /1 row/);
    assert.match((await call("run_query", { connection_id: c.id, database: "shop", sql: "DELETE FROM orders" })).text, /changes data/);

    const made = await call("create_project", { name: "Shop", connections: [{ connection_id: c.id, alias: "shop", database: "shop" }] });
    const project_id = /id ([\w-]+)\)/.exec(made.text)![1]!;
    assert.match((await call("draft_semantic_model", { project_id, tables: [{ connection: "shop", table: "orders" }] })).text, /orders:/);
    assert.match((await call("write_semantic_model", { project_id, yaml: "version: 1\nentities:\n  a: { connection: nope, table: t }\n", summary: "bad" })).text, /Fix these/);
    assert.match((await call("write_semantic_model", { project_id, yaml: demo("shop-model.yaml"), summary: "first" })).text, /version 1/);
    assert.match((await call("edit_semantic_model", { project_id, yaml: "glossary:\n  - { term: vip, definition: Spent over 1000 }\n", summary: "vip" })).text, /version 2/);
    assert.match((await call("restore_semantic_model_version", { project_id, version: 1 })).text, /as version 3/);
    assert.match((await call("get_semantic_model", { project_id, parts: ["orders"] })).text, /version 3/);
    assert.match((await call("run_project_query", { project_id, connection: "shop", sql: "SELECT COUNT(*) AS n FROM orders" })).text, /1 row/);

    const spec = { title: "Orders", widgets: [{ id: "n", type: "kpi", title: "Orders", query: { connection: "shop", sql: "SELECT COUNT(*) AS n FROM orders" }, value: "n" }] };
    assert.match((await call("create_report", { project_id, spec: { ...spec, widgets: [{ ...spec.widgets[0], value: "zzz" }] } })).text, /Not saved/);
    const report = await call("create_report", { project_id, spec });
    const report_id = /id ([\w-]+),/.exec(report.text)![1]!;
    assert.equal(store.getReport(report_id)!.sessionId, null);
    assert.match((await call("get_report_data", { project_id, report_id })).text, /## Orders[\s\S]*n\n\d+/);
    assert.equal((await call("delete_report", { project_id, report_id })).isError, false);
  });

  test("a client that goes away stops its query", async () => {
    const c = store.listConnections().find((x) => x.name === "shop")!;
    const stop = new AbortController();
    const started = Date.now();
    const pending = fetch(url, {
      method: "POST",
      signal: stop.signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_query", arguments: { connection_id: c.id, sql: "SELECT SLEEP(8)" } } }),
    });
    setTimeout(() => stop.abort(), 500);
    await assert.rejects(pending);
    let running = 1;
    while (running && Date.now() - started < 5000) {
      await new Promise((r) => setTimeout(r, 200));
      const r = await call("run_query", { connection_id: c.id, sql: "SELECT COUNT(*) AS n FROM information_schema.processlist WHERE info LIKE 'SELECT SLEEP%'" });
      running = Number(r.text.trim().split("\n").at(-1));
    }
    assert.equal(running, 0);
  });
});

/**
 * The insights assistant's tools against a real MySQL with the demo schema (demo/mysql-init).
 * Runs when DBOBER_TEST_MYSQL is set, e.g. "root:root@127.0.0.1:3307".
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { AgentUser, ToolContext, ToolDefinition } from "@klymbak/server";
import { createInsightsTools, insightsPrompt } from "../src/agent-insights.ts";
import { SecretBox } from "../src/crypto.ts";
import { AzureStorageService } from "../src/azure.ts";
import { MySqlService } from "../src/mysql.ts";
import { KnowledgeService } from "../src/knowledge.ts";
import { ProjectService } from "../src/projects.ts";
import { Store } from "../src/store.ts";

const target = process.env.DBOBER_TEST_MYSQL;
const match = target ? /^([^:]+):([^@]*)@([^:]+):(\d+)$/.exec(target) : null;
const demo = (file: string) => readFileSync(new URL(`../../../demo/projects/${file}`, import.meta.url), "utf8");

describe("insights tools", { skip: match ? false : "set DBOBER_TEST_MYSQL=user:pass@host:port to run" }, () => {
  const [, user, password, host, port] = match ?? [];
  const store = new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("test"));
  const db = new MySqlService(store);
  const projects = new ProjectService(store, db, new AzureStorageService(store), { maxRows: 1000, queryTimeoutMs: 10_000 });
  const base = { host: host!, port: Number(port), user: user!, password: password!, color: "none" as const, readOnly: false, ssl: { enabled: false, allowPublicKeyRetrieval: true } };
  const shop = store.createConnection({ ...base, name: "shop", database: "shop" });
  const other = store.createConnection({ ...base, name: "other" });
  const project = store.createProject({ name: "Shop", connections: [{ connectionId: shop.id, alias: "shop", database: "shop" }] });
  const knowledge = new KnowledgeService(store, projects);
  projects.onModelSaved = (p) => knowledge.reindex(p);
  const { tools, hooks } = createInsightsTools({ store, projects, knowledge, agentMaxRows: 50 });
  const tool = (name: string) => tools.find((t) => t.name === name) as ToolDefinition<any>;
  const agentUser: AgentUser = { id: `project:${project.id}`, name: "You", roles: ["member"], projectId: project.id };
  const ctx = { user: agentUser, sessionId: "s1", progress() {}, signal: new AbortController().signal } as unknown as ToolContext;
  const text = (out: unknown) => (typeof out === "string" ? out : String((out as { text?: string }).text));

  after(async () => {
    await db.closeAll();
    store.close();
  });

  test("the live check accepts the demo model and catches a missing column", async () => {
    const yaml = demo("shop-model.yaml");
    const { problems } = await projects.validate(project, yaml);
    assert.deepEqual(problems.filter((p) => p.severity === "error"), []);
    const broken = await projects.validate(project, yaml.replace("column: country", "column: nation"));
    assert.ok(broken.problems.some((p) => p.severity === "error" && p.message.includes('"nation"')));
    await projects.saveModel(project, yaml, "demo");
  });

  test("the prompt carries the latest valid model", () => {
    const { prompt, modelVersion } = insightsPrompt(store, project.id);
    assert.equal(modelVersion, 1);
    assert.match(prompt, /average_order_value/);
    assert.match(prompt, /- shop: shop \(mysql, default database shop\)/);
  });

  test("queries run only on the project's connections and only read", async () => {
    const ok = await tool("run_query").execute({ connection: "shop", sql: "SELECT COUNT(*) AS n FROM orders" }, ctx);
    assert.match(text(ok), /1 row/);
    const outside = await tool("run_query").execute({ connection: other.id, sql: "SELECT 1" }, ctx);
    assert.equal((outside as { isError?: boolean }).isError, true);
    assert.match(text(outside), /not a connection of project/);
    const write = await tool("run_query").execute({ connection: "shop", sql: "DELETE FROM orders" }, ctx);
    assert.match(text(write), /read-only/);
  });

  test("model changes with errors are stopped before approval", async () => {
    const guard = hooks.find((h) => h.name === "semantic-model-check")!;
    const denied = await guard.preToolUse!({ tool: tool("propose_model_change"), args: { yaml: "version: 1\nentities:\n  x:\n    connection: nope\n    table: t" }, toolCallId: "1", ctx } as never);
    assert.equal((denied as { decision: string }).decision, "deny");
    const allowed = await guard.preToolUse!({ tool: tool("propose_model_change"), args: { yaml: demo("shop-model.yaml") }, toolCallId: "2", ctx } as never);
    assert.equal(allowed, undefined);
    const saved = await tool("propose_model_change").execute({ yaml: demo("shop-model.yaml"), summary: "same again" }, ctx);
    assert.match(text(saved), /version 2/);
  });

  const knowledgeIds = new Map<string, string>();

  test("the demo knowledge is valid and the assistant can find, read and add to it", async () => {
    for (const { key, ...item } of JSON.parse(demo("shop-knowledge.json")) as { key: string }[])
      knowledgeIds.set(key, knowledge.create(project, { status: "approved", ...item }, { author: "person" }).id);

    const ontology = text(await tool("get_ontology").execute({ concept: "client" }, ctx));
    assert.match(ontology, /"name": "Customer"/);
    const found = text(await tool("search_knowledge").execute({ query: "monthly revenue" }, ctx));
    assert.match(found, new RegExp(`\\[Monthly revenue\\]\\(#knowledge/${knowledgeIds.get("monthly-revenue")}\\)`));
    assert.match(text(await tool("get_knowledge").execute({ id: knowledgeIds.get("fiscal-year") }, ctx)), /calendar year/);

    const { prompt } = insightsPrompt(store, project.id, projects, knowledge);
    assert.match(prompt, /Revenue leaves out cancelled and refunded orders/, "pinned rules are in the prompt");
    assert.match(prompt, /Customer/, "concepts are in the prompt");

    const proposed = await tool("propose_knowledge").execute({ kind: "caveat", title: "Test orders exist", body: "Orders by staff are tests.", concepts: ["Order"] }, ctx);
    const item = store.listKnowledge(project.id).find((i) => i.title === "Test orders exist")!;
    assert.equal(item.author, "assistant");
    assert.equal(item.status, "approved");
    assert.equal(item.sessionId, "s1");
    assert.match(text(proposed), new RegExp(`#knowledge/${item.id}`));
    const refused = await tool("propose_knowledge").execute({ kind: "rule", title: "x", body: "", concepts: ["Unicorn"] }, ctx);
    assert.equal((refused as { isError?: boolean }).isError, true);
  });

  test("queries that break a rule come back with a warning", async () => {
    const out = text(await tool("run_query").execute({ connection: "shop", sql: "SELECT SUM(total) AS revenue FROM orders" }, ctx));
    assert.match(out, /Revenue leaves out cancelled and refunded orders/);
    const fine = text(await tool("run_query").execute({ connection: "shop", sql: "SELECT SUM(total) AS revenue FROM orders WHERE status NOT IN ('cancelled','refunded')" }, ctx));
    assert.doesNotMatch(fine, /Rule "/);
  });

  test("verified queries are run before they are saved", async () => {
    const bad = await tool("save_verified_query").execute({ title: "Broken", body: "", query: { connection: "shop", sql: "SELECT nope FROM orders" } }, ctx);
    assert.equal((bad as { isError?: boolean }).isError, true);
    const ok = await tool("save_verified_query").execute(
      { title: "Orders per status", body: "Counts", query: { connection: "shop", sql: "SELECT status, COUNT(*) AS n FROM orders WHERE placed_at >= {{start}} GROUP BY status" }, params: [{ name: "start", type: "date", default: "2026-01-01" }] },
      ctx,
    );
    assert.match(text(ok), /Saved verified query/);
  });

  test("create_report runs every widget first and saves a working report", async () => {
    // The demo report cites knowledge as "@key"; the seed script swaps in the ids.
    const spec = JSON.parse(demo("shop-report.json"), (_key, v) => (typeof v === "string" && v.startsWith("@") ? (knowledgeIds.get(v.slice(1)) ?? v) : v));
    const bad = structuredClone(spec);
    bad.widgets[0].query.sql = "SELECT nope FROM orders";
    const refused = await tool("create_report").execute({ spec: bad }, ctx);
    assert.equal((refused as { isError?: boolean }).isError, true);
    assert.match(text(refused), /revenue: .*nope/);

    const created = await tool("create_report").execute({ spec }, ctx);
    assert.match(text(created), /Created report "Sales overview"/);
    const report = store.listReports(project.id)[0]!;
    assert.equal(report.sessionId, "s1");
    const data = await projects.widgetData(report.spec, project, "trend", {});
    assert.ok(data.rows.length > 0);
    const filtered = await projects.widgetData(report.spec, project, "revenue", { start: "2099-01-01" });
    assert.equal(Number(filtered.rows[0]![0]), 0);

    const updated = await tool("update_report").execute({ report_id: report.id, spec: { ...spec, title: "Sales" }, summary: "shorter title" }, ctx);
    assert.match(text(updated), /version 2/);

    const rk = knowledge.reportKnowledge(store.getReport(report.id)!);
    assert.equal(rk.verified.trend, true, "the trend chart uses the verified query as is");
    const ghost = await tool("update_report").execute({ report_id: report.id, spec: { ...spec, widgets: [{ ...spec.widgets[0], basedOn: ["nope"] }] }, summary: "x" }, ctx);
    assert.equal((ghost as { isError?: boolean }).isError, true);
  });
});

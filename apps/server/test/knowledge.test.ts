/**
 * The ontology (concepts in the model) and the knowledge layer: parsing and checks, drafting
 * concepts, knowledge validation, full-text search with synonyms, rule checks and report citations.
 * No database is needed: queries are only validated, not run.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { AzureStorageService } from "../src/azure.ts";
import { SecretBox } from "../src/crypto.ts";
import { ftsQuery, KnowledgeService } from "../src/knowledge.ts";
import { MySqlService } from "../src/mysql.ts";
import { conceptsIn, draftConcepts } from "../src/ontology.ts";
import { ProjectService } from "../src/projects.ts";
import { parseModel } from "../src/semantic.ts";
import { Store } from "../src/store.ts";
import type { ReportSpec } from "../src/types.ts";

const demo = (file: string) => readFileSync(new URL(`../../../demo/projects/${file}`, import.meta.url), "utf8");
const SHOP = [{ alias: "shop", kind: "mysql" as const }];

describe("ontology", () => {
  test("the demo models' concepts parse without problems", () => {
    const shop = parseModel(demo("shop-model.yaml"), SHOP);
    assert.deepEqual(shop.problems, []);
    assert.deepEqual(
      shop.model!.concepts.map((c) => c.name),
      ["Customer", "Order", "Product", "Category"],
    );
    const order = shop.model!.concepts.find((c) => c.name === "Order")!;
    assert.equal(order.values.status!.refunded, "Money returned; not revenue");
    assert.equal(order.relations[0]!.concept, "Customer");
    assert.equal(order.represented_by[0]!.key, "id");

    const fleet = parseModel(demo("fleet-model.yaml"), [{ alias: "iot", kind: "azure-storage" }]);
    assert.deepEqual(fleet.problems, []);
    assert.deepEqual(fleet.model!.concepts[0]!.hierarchies, [{ name: "location", levels: ["sensor", "city"] }]);
  });

  test("concept checks point at the broken part", () => {
    const yaml = `${demo("shop-model.yaml")}
  Broken:
    synonyms: [client]
    represented_by: [{ entity: nowhere }]
    attributes:
      size: { entity: orders, dimension: size }
    hierarchies:
      h: [size, missing]
    relations:
      - { concept: Ghost, cardinality: lots }
`;
    const { problems } = parseModel(yaml, SHOP);
    const at = (path: string) => problems.filter((p) => p.path.startsWith(path)).map((p) => `${p.severity}: ${p.message}`);
    assert.match(at("concepts.Broken.synonyms.0").join(), /also a synonym of "Customer"/);
    assert.match(at("concepts.Broken.represented_by.0.entity").join(), /error: Entity "nowhere" is not defined/);
    assert.match(at("concepts.Broken.attributes.size.dimension").join(), /error: Entity "orders" has no dimension "size"/);
    assert.match(at("concepts.Broken.hierarchies.h.1").join(), /"missing" is not an attribute/);
    assert.match(at("concepts.Broken.relations.0.concept").join(), /Concept "Ghost" is not defined/);
    assert.match(at("concepts.Broken.relations.0.cardinality").join(), /warning: Cardinality "lots"/);
    for (const p of problems) assert.ok(p.line, `${p.path} has a line`);
  });

  test("questions find concepts by name, label, synonym and plural", () => {
    const { model } = parseModel(demo("shop-model.yaml"), SHOP);
    const names = (q: string) => conceptsIn(q, model!.concepts).map((c) => c.name);
    assert.deepEqual(names("How many clients bought tents?"), ["Customer"]);
    assert.ok(names("orders per product group").includes("Category"));
    assert.deepEqual(names("Revenue by country"), []);
  });

  test("drafting adds a concept per uncovered entity and keeps what is there", () => {
    const base = demo("shop-model.yaml").split("\nconcepts:")[0]!;
    const withCustomer = `${base}\n# keep me\nconcepts:\n  Client:\n    represented_by: [customers]\n`;
    const { model } = parseModel(withCustomer, SHOP);
    const out = draftConcepts(withCustomer, model!.entities, model!.concepts, (entity, column) => (entity === "orders" && column === "status" ? ["paid", "refunded"] : undefined));
    assert.match(out, /# keep me/);
    const drafted = parseModel(out, SHOP);
    assert.deepEqual(drafted.problems.filter((p) => p.severity === "error"), []);
    const names = drafted.model!.concepts.map((c) => c.name);
    assert.ok(names.includes("Client") && names.includes("Order") && names.includes("Product"));
    assert.ok(!names.includes("Customer"), "customers is already covered by Client");
    const order = drafted.model!.concepts.find((c) => c.name === "Order")!;
    assert.deepEqual(Object.keys(order.values.status ?? {}), ["paid", "refunded"]);
    assert.ok(order.relations.some((r) => r.concept === "Client" && r.via === "orders.customer_id = customers.id"));
  });
});

describe("knowledge", () => {
  const store = new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("test"));
  const projects = new ProjectService(store, new MySqlService(store), new AzureStorageService(store), { maxRows: 100, queryTimeoutMs: 1000 });
  const knowledge = new KnowledgeService(store, projects);
  projects.onModelSaved = (p) => knowledge.reindex(p);
  const conn = store.createConnection({ name: "shop", host: "127.0.0.1", port: 3306, user: "x", password: "", database: "shop", color: "none", readOnly: true, ssl: { enabled: false } });
  const project = store.createProject({ name: "Shop", connections: [{ connectionId: conn.id, alias: "shop", database: "shop" }] });
  const items = JSON.parse(demo("shop-knowledge.json")) as { key: string }[];
  const ids = new Map<string, string>();

  after(() => store.close());

  test("links to concepts need a valid model", () => {
    assert.throws(() => knowledge.create(project, { kind: "rule", title: "x", concepts: ["Order"] }, { author: "person" }), /no valid semantic model/);
    store.addModelVersion(project.id, demo("shop-model.yaml"), "demo", []);
    knowledge.reindex(project);
  });

  test("the demo items are valid; bad input says what is wrong", () => {
    for (const { key, ...item } of items) ids.set(key, knowledge.create(project, { status: "approved", ...item }, { author: "person" }).id);
    assert.equal(store.listKnowledge(project.id, { status: "draft" }).length, 1);
    assert.equal(knowledge.pinned(project).length, 1);

    const bad = () => knowledge.create(project, { kind: "query", title: "", concepts: ["Nope"], query: { connection: "other", sql: "DELETE FROM orders" } }, { author: "person" });
    assert.throws(bad, (e: Error) => /title is required/.test(e.message) && /Unknown concept\(s\): Nope/.test(e.message) && /other/.test(e.message));
    assert.throws(() => knowledge.create(project, { kind: "gossip", title: "x" }, { author: "person" }), /kind must be one of/);
  });

  test("search matches words, prefixes and concept synonyms, approved only", () => {
    const titles = (q: string, drafts = false) => knowledge.search(project, q, { includeDrafts: drafts }).map((h) => h.item.title);
    assert.ok(titles("revenue").slice(0, 2).includes("Revenue leaves out cancelled and refunded orders"));
    assert.ok(titles("refun").includes("Revenue leaves out cancelled and refunded orders"), "prefix match");
    // "clients" is a synonym of Customer, which the active customer definition links to.
    assert.ok(titles("how many clients are there").includes("Active customer"));
    assert.ok(!titles("zip refunds spring").includes("Why refunds rose in spring"), "drafts stay out");
    assert.ok(titles("zip refunds spring", true).includes("Why refunds rose in spring"));
    assert.equal(ftsQuery("the of and"), "");
    const hit = knowledge.search(project, "fiscal")[0]!;
    assert.match(hit.snippet, /\u0001fiscal\u0002/i);
  });

  test("question context lists concepts and matching items as links, without pinned ones", () => {
    const context = knowledge.contextFor(project, "What is the monthly revenue per client?");
    assert.match(context, /Concepts in this question: Customer \(customers\)/);
    assert.match(context, new RegExp(`\\[Monthly revenue\\]\\(#knowledge/${ids.get("monthly-revenue")}\\)`));
    assert.doesNotMatch(context, /Revenue leaves out cancelled/, "pinned items are in the system prompt already");
  });

  test("rules warn about queries that break them, only when they apply", () => {
    const warn = (sql: string) => knowledge.ruleWarnings(project, { connection: "shop", sql });
    assert.equal(warn("SELECT SUM(total) FROM orders").length, 1);
    assert.match(warn("SELECT SUM(total) FROM orders")[0]!, /that use total should include: NOT IN \('cancelled','refunded'\)/);
    assert.deepEqual(warn("SELECT SUM(o.total) FROM `orders` o WHERE o.status not in ('cancelled', 'refunded')"), []);
    assert.deepEqual(warn("SELECT COUNT(*) FROM orders"), [], "the rule is about total only");
    assert.deepEqual(warn("SELECT SUM(total) FROM orders_archive"), [], "another table");
  });

  test("edits keep revisions and re-index; reports see verified queries and changes", () => {
    const queryId = ids.get("monthly-revenue")!;
    const ruleId = ids.get("revenue-rule")!;
    const verified = store.getKnowledge(queryId)!.query!;
    const spec: ReportSpec = {
      title: "R",
      params: [{ name: "start", type: "date", default: "2026-01-01" }],
      widgets: [
        { id: "a", type: "table", query: verified, verifiedQuery: queryId, basedOn: [ruleId] },
        { id: "b", type: "table", query: { ...verified, sql: `${verified.sql} LIMIT 5` }, verifiedQuery: queryId },
      ],
    };
    const report = store.createReport(project.id, spec, null);
    let rk = knowledge.reportKnowledge(report);
    assert.deepEqual(rk.verified, { a: true, b: false });
    assert.deepEqual(rk.stale, []);
    assert.deepEqual(knowledge.citedBy(project, ruleId), [{ id: report.id, title: "R" }]);

    const updated = knowledge.update(project, ruleId, { body: "Also leave out test orders." }, "test orders");
    assert.equal(updated.revision, 2);
    assert.deepEqual(
      store.knowledgeRevisions(ruleId).map((r) => r.note),
      ["test orders", "Created"],
    );
    rk = knowledge.reportKnowledge({ ...report, updatedAt: "2000-01-01T00:00:00.000Z" });
    assert.ok(rk.stale.includes(ruleId));
    assert.ok(knowledge.search(project, "test orders").some((h) => h.item.id === ruleId));

    store.deleteKnowledge(ruleId);
    assert.ok(!knowledge.search(project, "test orders").some((h) => h.item.id === ruleId), "deleted items leave the index");
  });
});

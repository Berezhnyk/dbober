import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SecretBox } from "../src/crypto.ts";
import { Store } from "../src/store.ts";
import type { ReportSpec } from "../src/types.ts";

function store() {
  return new Store(mkdtempSync(join(tmpdir(), "dbober-dup-")), SecretBox.fromSecret("k"));
}

test("duplicating a connection copies settings and the secret, not history", () => {
  const s = store();
  const c = s.createConnection({ name: "Prod", host: "db", port: 3306, user: "app", password: "s3cret", database: "shop", color: "red", readOnly: true, ssl: { enabled: false } });
  s.addHistory({ connectionId: c.id, database: "shop", sql: "SELECT 1", durationMs: 1, rows: 1, error: null });
  const copy = s.duplicateConnection(c.id)!;
  assert.notEqual(copy.id, c.id);
  assert.equal(copy.name, "Prod (copy)");
  assert.equal(copy.host, "db");
  assert.equal(copy.readOnly, true);
  assert.equal(copy.color, "red");
  assert.equal(s.getPassword(copy.id), "s3cret");
  assert.equal(s.listHistory(copy.id).length, 0);
  assert.equal(s.duplicateConnection(c.id)!.name, "Prod (copy 2)");
  assert.equal(s.duplicateConnection(copy.id)!.name, "Prod (copy 3)");
  assert.equal(s.duplicateConnection(c.id, "Staging")!.name, "Staging");
  assert.equal(s.duplicateConnection("nope"), undefined);
});

test("duplicating a project copies model versions, knowledge and reports with remapped ids", () => {
  const s = store();
  const c = s.createConnection({ name: "Shop", host: "db", port: 3306, user: "app", color: "none", readOnly: false, ssl: { enabled: false } });
  const p = s.createProject({ name: "Sales", description: "d", color: "blue", connections: [{ connectionId: c.id, alias: "shop", database: "shop" }] });
  s.addModelVersion(p.id, "version: 1\nname: A\n", "first", []);
  s.addModelVersion(p.id, "version: 1\nname: B\n", "second", []);
  const item = s.createKnowledge(p.id, { kind: "rule", title: "Exclude refunds", body: "Refunded orders do not count", status: "approved" }, { author: "assistant", sessionId: "sess-1" });
  s.updateKnowledge(item.id, { kind: "rule", title: "Exclude refunds", body: "Refunded and cancelled orders do not count", status: "approved" }, "edit");
  const spec: ReportSpec = { title: "Revenue", widgets: [{ id: "w1", type: "text", markdown: "hi", basedOn: [item.id] }] };
  const report = s.createReport(p.id, spec, "sess-1");
  s.updateReport(report.id, { ...spec, title: "Revenue v2" }, "rename");
  s.recordConversation("sess-1", p.id, 2);

  const copy = s.duplicateProject(p.id)!;
  assert.equal(copy.name, "Sales (copy)");
  assert.equal(copy.color, "blue");
  assert.deepEqual(copy.connections, p.connections);
  assert.equal(copy.modelVersion, 2);
  assert.equal(s.listModelVersions(copy.id).length, 2);
  assert.equal(s.getModelVersion(copy.id, 1)!.yaml, "version: 1\nname: A\n");

  const k = s.listKnowledge(copy.id)[0]!;
  assert.notEqual(k.id, item.id);
  assert.equal(k.projectId, copy.id);
  assert.equal(k.revision, 2);
  assert.equal(k.sessionId, null);
  const revs = s.knowledgeRevisions(k.id);
  const latest = revs[0]!;
  assert.equal(revs.length, 2);
  assert.equal(latest.item.id, k.id);
  assert.equal(latest.item.projectId, copy.id);
  assert.equal(s.searchKnowledge(copy.id, "refunds").length, 1);
  assert.equal(s.searchKnowledge(p.id, "refunds").length, 1);

  const r = s.listReports(copy.id)[0]!;
  assert.notEqual(r.id, report.id);
  assert.equal(r.version, 2);
  assert.equal(r.spec.title, "Revenue v2");
  assert.equal(r.sessionId, null);
  assert.deepEqual(r.spec.widgets[0]!.basedOn, [k.id]);
  assert.deepEqual(s.getReportVersion(r.id, 1)!.widgets[0]!.basedOn, [k.id]);
  assert.equal(s.listConversations(copy.id).length, 0);

  // The original is untouched and deleting it leaves the copy intact.
  assert.deepEqual(s.listReports(p.id)[0]!.spec.widgets[0]!.basedOn, [item.id]);
  s.deleteProject(p.id);
  assert.equal(s.listKnowledge(copy.id).length, 1);
  assert.equal(s.searchKnowledge(copy.id, "refunds").length, 1);
  assert.equal(s.listReports(copy.id).length, 1);
});

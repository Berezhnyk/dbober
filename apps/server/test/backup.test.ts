import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BackupError, createBackup, restoreBackup } from "../src/backup.ts";
import { SecretBox } from "../src/crypto.ts";
import { Store } from "../src/store.ts";

function store(key: string) {
  return new Store(mkdtempSync(join(tmpdir(), "dbober-backup-")), SecretBox.fromSecret(key));
}

function filled() {
  const s = store("source-key");
  const c = s.createConnection({ name: "Shop", host: "db", port: 3306, user: "app", password: "s3cret", color: "red", readOnly: true, assistant: false, ssl: { enabled: false } });
  const none = s.createConnection({ name: "No password", host: "db2", port: 3306, user: "app", color: "none", readOnly: false, ssl: { enabled: false } });
  s.saveQuery({ connectionId: c.id, name: "Top", sql: "SELECT 1" });
  const p = s.createProject({ name: "Analytics", connections: [{ connectionId: c.id, alias: "shop", database: "shop" }] });
  s.addModelVersion(p.id, "version: 1\nname: Analytics\n", "first", []);
  s.createReport(p.id, { title: "Sales", widgets: [] } as never, null);
  s.createKnowledge(p.id, { kind: "note", title: "Revenue excludes refunds", body: "Always." } as never, { author: "person" });
  return { s, c, none, p };
}

test("a backup with a passphrase restores everything, passwords included, under another key", () => {
  const { s, c, p } = filled();
  const backup = createBackup(s, { passphrase: "long passphrase", app: "test" });
  const raw = JSON.stringify(backup);
  assert.ok(!raw.includes("s3cret"), "the password is not in the file in the clear");

  const t = store("another-key");
  const r = restoreBackup(t, JSON.parse(raw), "long passphrase");
  assert.equal(r.added.connections, 2);
  assert.equal(r.added.projects, 1);
  assert.equal(r.withoutSecrets, 0);
  assert.equal(t.getPassword(c.id), "s3cret");
  const restored = t.getConnection(c.id)!;
  assert.equal(restored.readOnly, true);
  assert.equal(restored.assistant, false);
  assert.equal(t.getProject(p.id)!.connections[0]!.alias, "shop");
  assert.equal(t.listModelVersions(p.id).length, 1);
  assert.equal(t.listReports(p.id).length, 1);
  assert.equal(t.listKnowledge(p.id).length, 1);
  assert.equal(t.listSavedQueries().length, 1);

  // Restoring again adds nothing and keeps what is there.
  const again = restoreBackup(t, JSON.parse(raw), "long passphrase");
  assert.equal(again.added.connections, 0);
  assert.ok(again.skipped > 0);
});

test("a wrong passphrase is refused before anything is written", () => {
  const { s } = filled();
  const backup = createBackup(s, { passphrase: "long passphrase", app: "test" });
  const t = store("k");
  assert.throws(() => restoreBackup(t, backup, "not it at all"), /passphrase does not match/);
  assert.equal(t.listConnections().length, 0);
});

test("without a passphrase, passwords stay out and restored connections ask for them again", () => {
  const { s, c } = filled();
  const backup = createBackup(s, { app: "test" });
  assert.equal(backup.secrets, undefined);
  const t = store("k");
  const r = restoreBackup(t, backup);
  assert.equal(r.added.connections, 2);
  assert.equal(r.withoutSecrets, 1, "only the connection that had a password");
  assert.equal(t.getPassword(c.id), undefined);
  assert.equal(t.getConnection(c.id)!.hasPassword, false);
});

test("short passphrases and foreign files are refused", () => {
  const { s } = filled();
  assert.throws(() => createBackup(s, { passphrase: "short", app: "test" }), /at least 8/);
  assert.throws(() => restoreBackup(store("k"), { hello: 1 }), /not a DBober backup/);
  assert.throws(() => restoreBackup(store("k"), { format: "dbober-backup", version: 99, tables: {} }), /newer DBober/);
});

test("a backup with passwords asks for its passphrase instead of quietly dropping them", () => {
  const { s, c } = filled();
  const backup = createBackup(s, { passphrase: "long passphrase", app: "test" });
  const t = store("k");
  assert.throws(
    () => restoreBackup(t, backup),
    (e: unknown) => e instanceof BackupError && e.code === "passphrase_required",
  );
  assert.equal(t.listConnections().length, 0, "nothing is written");

  const r = restoreBackup(t, backup, "", { withoutSecrets: true });
  assert.equal(r.added.connections, 2);
  assert.equal(r.withoutSecrets, 1);
  assert.equal(t.getPassword(c.id), undefined);
});

test("restoring again with the passphrase fills in passwords a first restore left out, and nothing else", () => {
  const { s, c, none } = filled();
  const backup = createBackup(s, { passphrase: "long passphrase", app: "test" });
  const t = store("k");
  restoreBackup(t, backup, "", { withoutSecrets: true });
  const base = { host: "db", port: 3306, user: "app", color: "red" as const, readOnly: true, assistant: false, ssl: { enabled: false } };
  t.updateConnection(c.id, { ...base, name: "Renamed here" });

  const filledIds: string[] = [];
  const r = restoreBackup(t, backup, "long passphrase", { filled: filledIds });
  assert.equal(r.added.connections, 0);
  assert.equal(r.secretsFilled, 1);
  assert.deepEqual(filledIds, [c.id]);
  assert.equal(t.getPassword(c.id), "s3cret");
  assert.equal(t.getConnection(c.id)!.name, "Renamed here", "other settings stay as they are");
  assert.equal(t.getPassword(none.id), undefined);

  // A password set here is never replaced by the backup's.
  t.updateConnection(c.id, { ...base, name: "Renamed here", password: "changed" });
  assert.equal(restoreBackup(t, backup, "long passphrase").secretsFilled, 0);
  assert.equal(t.getPassword(c.id), "changed");
});

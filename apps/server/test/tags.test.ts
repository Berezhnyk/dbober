import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SecretBox } from "../src/crypto.ts";
import { parseConnection, parseTags } from "../src/connections/index.ts";
import { Store } from "../src/store.ts";

const base = { name: "Prod", host: "db", port: 3306, user: "app", color: "none" as const, readOnly: false, ssl: { enabled: false } };

test("connection tags are saved, updated, duplicated and default to none", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-tags-"));
  const s = new Store(dir, SecretBox.fromSecret("k"));
  const plain = s.createConnection(base);
  assert.deepEqual(plain.tags, []);
  const c = s.createConnection({ ...base, tags: ["production", "Client A"] });
  assert.deepEqual(c.tags, ["production", "Client A"]);
  assert.deepEqual(s.duplicateConnection(c.id)!.tags, ["production", "Client A"]);
  assert.deepEqual(s.updateConnection(c.id, { ...base, tags: ["staging"] })!.tags, ["staging"]);
  assert.deepEqual(s.updateConnection(c.id, base)!.tags, []);
  s.close();
});

test("an older database gets the tags column", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-tags-old-"));
  const old = new DatabaseSync(join(dir, "dbober.sqlite"));
  old.exec(`CREATE TABLE connections (id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT NOT NULL,
    password TEXT, database TEXT, color TEXT NOT NULL DEFAULT 'none', read_only INTEGER NOT NULL DEFAULT 0,
    ssl TEXT NOT NULL DEFAULT '{"enabled":false}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  old.exec("INSERT INTO connections (id, name, host, port, user, created_at, updated_at) VALUES ('a', 'Old', 'h', 3306, 'u', 'x', 'x')");
  old.close();
  const s = new Store(dir, SecretBox.fromSecret("k"));
  assert.deepEqual(s.getConnection("a")!.tags, []);
  s.close();
});

test("tags are trimmed, single-spaced and unique ignoring case", () => {
  assert.deepEqual(parseTags(["  prod ", "Prod", "client   A", "", null]), ["prod", "client A"]);
  assert.deepEqual(parseTags(undefined), []);
  assert.throws(() => parseTags("prod"), /list/);
  assert.throws(() => parseTags(["x".repeat(41)]), /40 characters/);
  assert.throws(() => parseTags(Array.from({ length: 13 }, (_, i) => `t${i}`)), /12 tags/);
  assert.deepEqual(parseConnection({ ...base, tags: ["a"] }).tags, ["a"]);
  assert.deepEqual(parseConnection({ kind: "azure-storage", name: "az", azure: { auth: "connectionString" }, tags: ["cloud"] }).tags, ["cloud"]);
  assert.deepEqual(parseConnection({ kind: "delta", name: "lake", delta: { storage: "local", location: "/lake" }, tags: ["lake"] }).tags, ["lake"]);
});

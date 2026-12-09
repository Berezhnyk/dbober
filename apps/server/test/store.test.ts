import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SecretBox } from "../src/crypto.ts";
import { Store } from "../src/store.ts";

const input = {
  name: "Local",
  host: "localhost",
  port: 3306,
  user: "root",
  password: "s3cret!",
  color: "green" as const,
  readOnly: false,
  ssl: { enabled: false },
};

test("SecretBox round-trips and detects tampering", () => {
  const box = SecretBox.fromSecret("key");
  const sealed = box.encrypt("hello");
  assert.notEqual(sealed, "hello");
  assert.equal(box.decrypt(sealed), "hello");
  assert.throws(() => SecretBox.fromSecret("other").decrypt(sealed));
  const parts = sealed.split(":");
  parts[3] = Buffer.from("x").toString("base64");
  assert.throws(() => box.decrypt(parts.join(":")));
});

test("a generated key file survives restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-"));
  const sealed = SecretBox.fromDataDir(dir).encrypt("pw");
  assert.equal(SecretBox.fromDataDir(dir).decrypt(sealed), "pw");
});

test("connections keep passwords encrypted and out of API objects", () => {
  const dir = mkdtempSync(join(tmpdir(), "dbober-"));
  const store = new Store(dir, SecretBox.fromSecret("k"));
  const created = store.createConnection(input);
  assert.equal(created.hasPassword, true);
  assert.equal("password" in created, false);
  assert.equal(store.getPassword(created.id), "s3cret!");
  store.close();
  assert.equal(readFileSync(join(dir, "dbober.sqlite")).includes(Buffer.from("s3cret!")), false);

  const reopened = new Store(dir, SecretBox.fromSecret("k"));
  // Undefined keeps the password, "" clears it.
  reopened.updateConnection(created.id, { ...input, name: "Renamed", password: undefined });
  assert.equal(reopened.getPassword(created.id), "s3cret!");
  assert.equal(reopened.getConnection(created.id)?.name, "Renamed");
  reopened.updateConnection(created.id, { ...input, password: "" });
  assert.equal(reopened.getPassword(created.id), undefined);
  reopened.addHistory({ connectionId: created.id, database: null, sql: "select 1", durationMs: 1, rows: 1, error: null });
  assert.equal(reopened.listHistory(created.id).length, 1);
  assert.equal(reopened.deleteConnection(created.id), true);
  assert.equal(reopened.listHistory(created.id).length, 0);
  reopened.close();
});

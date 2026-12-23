import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SecretBox } from "../src/crypto.ts";
import { DbError } from "../src/mysql.ts";
import { parseConnection } from "../src/connections/index.ts";
import { createApi, type ApiDeps } from "../src/routes.ts";
import { Store } from "../src/store.ts";

const newStore = () => new Store(mkdtempSync(join(tmpdir(), "dbober-")), SecretBox.fromSecret("k"));
const texts = (store: Store, id: string, table: string) => store.listFilters(id, table).map((f) => f.filter);

test("filters are kept per table, newest first, without repeats and up to 50", () => {
  const store = newStore();
  store.addFilter("c", "Customers", "a");
  store.addFilter("c", "Customers", "b");
  store.addFilter("c", "Customers", "a");
  store.addFilter("c", "Devices", "d");
  assert.deepEqual(texts(store, "c", "Customers"), ["a", "b"]);
  for (let i = 0; i < 60; i++) store.addFilter("c", "Customers", `n${i}`);
  assert.equal(texts(store, "c", "Customers").length, 50);
  assert.deepEqual(texts(store, "c", "Devices"), ["d"]);
});

test("the API remembers only filters that worked, and forgets on request", async () => {
  const store = newStore();
  const { id } = store.createConnection(parseConnection({ kind: "azure-storage", name: "az", password: "x", azure: { auth: "connectionString" } }));
  const azure = {
    queryEntities: async (_id: string, _table: string, q: { filter?: string }) => {
      if (q.filter === "bad") throw new DbError("The query condition is invalid.");
      return { entities: [], columns: [] };
    },
    deleteTable: async () => {},
    forget: () => {},
  };
  const api = createApi({ store, azure, db: { forget: async () => {} }, maxRows: 10, queryTimeoutMs: 1000 } as unknown as ApiDeps);
  const url = `/connections/${id}/azure/tables/Customers`;
  const query = (body: object) => api.request(`${url}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  for (const q of [{ filter: " Age gt 1 " }, { filter: "bad" }, {}, { filter: "Name eq 'a&b'" }, { filter: "Age gt 1", continuationToken: "t" }]) await query(q);
  assert.deepEqual(texts(store, id, "Customers"), ["Name eq 'a&b'", "Age gt 1"]);

  assert.equal((await api.request(`${url}/filters?filter=${encodeURIComponent("Name eq 'a&b'")}`, { method: "DELETE" })).status, 204);
  assert.deepEqual(((await (await api.request(`${url}/filters`)).json()) as { filter: string }[]).map((f) => f.filter), ["Age gt 1"]);
  await api.request(`${url}/filters`, { method: "DELETE" });
  assert.deepEqual(texts(store, id, "Customers"), []);

  await query({ filter: "Age gt 1" });
  await api.request(url, { method: "DELETE" });
  assert.deepEqual(texts(store, id, "Customers"), []);
  await query({ filter: "Age gt 1" });
  store.deleteConnection(id);
  assert.deepEqual(texts(store, id, "Customers"), []);
});

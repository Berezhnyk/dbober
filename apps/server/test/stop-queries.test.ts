/** Stopping queries: one at a time from the assistant's chat, by the run's Stop, and by the time limit. */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ToolContext } from "@klymbak/server";
import { createDbTools } from "../src/agent.ts";
import { agentQueries, STOPPED_TEXT } from "../src/agent-queries.ts";
import { AzureStorageService } from "../src/azure.ts";
import { parseConnection } from "../src/connections/index.ts";
import { SecretBox } from "../src/crypto.ts";
import type { DeltaService } from "../src/delta.ts";
import { SqlEngines } from "../src/engines.ts";
import { Store } from "../src/store.ts";
import type { QueryResult } from "../src/types.ts";

/** A Delta engine whose queries never finish and ignore cancel, like a scan stuck on remote files. */
function stuckEngine() {
  const cancelled: string[] = [];
  const started: string[] = [];
  const delta = {
    run: (_id: string, _sql: string, options: { runId?: string }) => {
      started.push(options.runId ?? "");
      return new Promise<QueryResult>(() => {});
    },
    cancel: (runId: string) => {
      cancelled.push(runId);
      return true;
    },
    connection: () => ({ name: "lake" }),
  } as unknown as DeltaService;
  const store = new Store(mkdtempSync(join(tmpdir(), "dbober-stop-")), SecretBox.fromSecret("k"));
  const { id } = store.createConnection(parseConnection({ kind: "delta", name: "lake", delta: { storage: "local", location: "/lake" } }));
  return { db: new SqlEngines(store, delta), store, id, cancelled, started };
}

test("an aborted signal answers at once and cancels the query in the engine", async () => {
  const { db, id, cancelled, started } = stuckEngine();
  const stop = new AbortController();
  const run = db.run(id, "SELECT 1", { maxRows: 10, signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(run, { code: "stopped" });
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0], started[0], "cancels the run it started");
});

test("a query that does not let go of its time limit is given up on", async () => {
  const { db, id, cancelled } = stuckEngine();
  const t0 = Date.now();
  // 1 ms limit + the 5 s grace.
  await assert.rejects(db.run(id, "SELECT 1", { maxRows: 10, timeoutMs: 1 }), { code: "timeout" });
  assert.ok(Date.now() - t0 < 7_000);
  assert.equal(cancelled.length, 1);
});

test("run_query can be stopped on its own, or by stopping the run", async () => {
  const { db, store, id, cancelled } = stuckEngine();
  const { tools } = createDbTools({ store, db, azure: new AzureStorageService(store), agentMaxRows: 50, queryTimeoutMs: 600_000 });
  const runQuery = tools.find((t) => t.name === "run_query")!;
  const run = new AbortController();
  const ctx = (toolCallId: string) => ({ toolCallId, progress() {}, signal: run.signal }) as unknown as ToolContext;

  // The person stops this query: the tool answers so the assistant can carry on.
  const one = runQuery.execute({ connection_id: id, sql: "SELECT * FROM big" }, ctx("call-1")) as Promise<{ text: string; isError: boolean }>;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(agentQueries.stop("call-1"), true);
  const stopped = await one;
  assert.equal(stopped.isError, true);
  assert.equal(stopped.text, STOPPED_TEXT);
  assert.equal(agentQueries.stop("call-1"), false, "no longer running");
  assert.equal(cancelled.length, 1);

  // The run's Stop: the tool lets go too (the run is over, so the text does not matter).
  const two = runQuery.execute({ connection_id: id, sql: "SELECT * FROM big" }, ctx("call-2")) as Promise<{ text: string }>;
  await new Promise((r) => setTimeout(r, 10));
  run.abort();
  const aborted = await two;
  assert.notEqual(aborted.text, STOPPED_TEXT);
  assert.equal(cancelled.length, 2);
  store.close();
});

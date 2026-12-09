import { Hono, type Context } from "hono";
import { DbError, errorBody, toDbError, type MySqlService } from "./mysql.ts";
import type { Store } from "./store.ts";
import type { ConnectionColor, ConnectionInput, RowChange, RowsQuery, StructureChange } from "./types.ts";

const COLORS: ConnectionColor[] = ["none", "green", "blue", "violet", "amber", "red"];

export interface ApiDeps {
  store: Store;
  db: MySqlService;
  maxRows: number;
  queryTimeoutMs: number;
}

/** The REST API the web UI uses. Mounted under /api. */
export function createApi({ store, db, maxRows, queryTimeoutMs }: ApiDeps) {
  const api = new Hono();

  api.onError((error, c) => {
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not valid JSON." }, 400);
    const e = error instanceof DbError ? error : toDbError(error);
    if (!(error instanceof DbError) && !(error as { sqlMessage?: string }).sqlMessage && !(error as { code?: string }).code) {
      console.error(error);
    }
    return c.json(errorBody(e), e.status as 400);
  });

  // Connections -----------------------------------------------------------------

  api.get("/connections", (c) => c.json(store.listConnections()));

  api.post("/connections", async (c) => {
    const input = parseConnection(await c.req.json());
    return c.json(store.createConnection(input), 201);
  });

  api.put("/connections/:id", async (c) => {
    const id = c.req.param("id");
    const input = parseConnection(await c.req.json());
    const updated = store.updateConnection(id, input);
    if (!updated) throw new DbError("Connection not found", { status: 404 });
    await db.forget(id);
    return c.json(updated);
  });

  api.delete("/connections/:id", async (c) => {
    const id = c.req.param("id");
    await db.forget(id);
    if (!store.deleteConnection(id)) throw new DbError("Connection not found", { status: 404 });
    return c.body(null, 204);
  });

  api.post("/connections/test", async (c) => {
    const body = (await c.req.json()) as { connection: unknown; savedId?: string };
    const input = parseConnection(body.connection);
    return c.json(await db.test(input, body.savedId));
  });

  // Schema ------------------------------------------------------------------------

  api.get("/connections/:id/databases", async (c) =>
    c.json(await db.databases(c.req.param("id"), c.req.query("system") === "1")),
  );

  api.get("/connections/:id/databases/:db/tables", async (c) => c.json(await db.tables(c.req.param("id"), c.req.param("db"))));

  api.get("/connections/:id/databases/:db/tables/:table", async (c) =>
    c.json(await db.table(c.req.param("id"), c.req.param("db"), c.req.param("table"))),
  );

  api.get("/connections/:id/databases/:db/relations", async (c) => c.json(await db.relations(c.req.param("id"), c.req.param("db"))));

  // Queries -----------------------------------------------------------------------

  api.post("/connections/:id/query", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json()) as { sql?: string; database?: string | null; runId?: string };
    const sql = String(body.sql ?? "");
    const database = body.database || null;
    try {
      const result = await db.run(id, sql, { database, maxRows, timeoutMs: queryTimeoutMs, runId: body.runId });
      const rows = result.results.reduce((n, r) => n + (r.rows?.length ?? r.affectedRows ?? 0), 0);
      store.addHistory({ connectionId: id, database, sql, durationMs: result.durationMs, rows, error: null });
      return c.json(result);
    } catch (error) {
      const e = toDbError(error);
      if (e.status !== 404) store.addHistory({ connectionId: id, database, sql, durationMs: null, rows: null, error: e.message });
      throw e;
    }
  });

  api.post("/connections/:id/cancel", async (c) => {
    const { runId } = (await c.req.json()) as { runId: string };
    return c.json({ cancelled: await db.cancel(String(runId)) });
  });

  api.get("/connections/:id/history", (c) =>
    c.json(store.listHistory(c.req.param("id"), c.req.query("search") ?? "", Number(c.req.query("limit") ?? 200))),
  );

  api.delete("/connections/:id/history", (c) => {
    store.clearHistory(c.req.param("id"));
    return c.body(null, 204);
  });

  // Table data --------------------------------------------------------------------

  const tablePath = "/connections/:id/databases/:db/tables/:table";

  api.post(`${tablePath}/rows`, async (c) => {
    const q = (await c.req.json().catch(() => ({}))) as RowsQuery;
    return c.json(await db.rows(c.req.param("id"), c.req.param("db"), c.req.param("table"), q));
  });

  api.post(`${tablePath}/changes/preview`, async (c) => {
    const { changes } = (await c.req.json()) as { changes: RowChange[] };
    return c.json({ statements: await db.rowChangesSql(c.req.param("id"), c.req.param("db"), c.req.param("table"), changes) });
  });

  api.post(`${tablePath}/changes`, async (c) => {
    const { changes } = (await c.req.json()) as { changes: RowChange[] };
    const id = c.req.param("id");
    const result = await db.applyRowChanges(id, c.req.param("db"), c.req.param("table"), changes);
    logStatements(store, id, c.req.param("db"), result.statements);
    return c.json(result);
  });

  // Structure ---------------------------------------------------------------------

  api.post("/connections/:id/databases/:db/structure/preview", async (c) => {
    const { change } = (await c.req.json()) as { change: StructureChange };
    return c.json({ sql: db.structureSql(c.req.param("db"), change) });
  });

  api.post("/connections/:id/databases/:db/structure", async (c) => {
    const { change } = (await c.req.json()) as { change: StructureChange };
    const id = c.req.param("id");
    const result = await db.applyStructure(id, c.req.param("db"), change);
    logStatements(store, id, c.req.param("db"), [result.sql]);
    return c.json(result);
  });

  // Saved queries -----------------------------------------------------------------

  api.get("/saved-queries", (c) => c.json(store.listSavedQueries()));

  api.post("/saved-queries", async (c) => {
    const body = (await c.req.json()) as { id?: string; connectionId?: string | null; name?: string; sql?: string };
    if (!body.name?.trim()) throw new DbError("A saved query needs a name");
    return c.json(store.saveQuery({ id: body.id, connectionId: body.connectionId ?? null, name: body.name.trim(), sql: String(body.sql ?? "") }));
  });

  api.delete("/saved-queries/:id", (c) => {
    store.deleteSavedQuery(c.req.param("id"));
    return c.body(null, 204);
  });

  api.notFound((c: Context) => c.json({ error: "Not found" }, 404));

  return api;
}

function logStatements(store: Store, connectionId: string, database: string, statements: string[]) {
  for (const sql of statements) store.addHistory({ connectionId, database, sql, durationMs: null, rows: null, error: null });
}

export function parseConnection(value: unknown): ConnectionInput {
  const v = (value ?? {}) as Record<string, unknown>;
  const name = String(v.name ?? "").trim();
  const host = String(v.host ?? "").trim();
  const user = String(v.user ?? "").trim();
  const port = Number(v.port ?? 3306);
  if (!name) throw new DbError("Give the connection a name.");
  if (!host) throw new DbError("Enter a host.");
  if (!user) throw new DbError("Enter a user name.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DbError("The port must be a number from 1 to 65535.");
  const color = COLORS.includes(v.color as ConnectionColor) ? (v.color as ConnectionColor) : "none";
  const ssl = (v.ssl ?? {}) as Record<string, unknown>;
  return {
    name,
    host,
    port,
    user,
    password: v.password === undefined || v.password === null ? undefined : String(v.password),
    database: v.database ? String(v.database).trim() : undefined,
    color,
    readOnly: Boolean(v.readOnly),
    ssl: {
      enabled: Boolean(ssl.enabled),
      rejectUnauthorized: ssl.rejectUnauthorized === undefined ? true : Boolean(ssl.rejectUnauthorized),
      ca: ssl.ca ? String(ssl.ca) : undefined,
      allowPublicKeyRetrieval: Boolean(ssl.allowPublicKeyRetrieval),
    },
  };
}

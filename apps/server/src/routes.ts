import { Readable } from "node:stream";
import { Hono, type Context } from "hono";
import { agentQueries } from "./agent-queries.ts";
import type { AzureStorageService } from "./azure.ts";
import { TENANT } from "./azure-cli.ts";
import type { SqlEngines } from "./engines.ts";
import { FABRIC_HOST } from "./fabric.ts";
import { log } from "./log.ts";
import { DbError, errorBody, toDbError } from "./mysql.ts";
import type { Store } from "./store.ts";
import type {
  AzureAuth,
  ConnectionColor,
  ConnectionInput,
  DeltaAuth,
  DeltaStorage,
  DeltaTableRef,
  EntityChange,
  EntityQuery,
  EntraMethod,
  RowChange,
  RowsQuery,
  StructureChange,
} from "./types.ts";

const COLORS: ConnectionColor[] = ["none", "green", "blue", "violet", "amber", "red"];

export interface ApiDeps {
  store: Store;
  db: SqlEngines;
  azure: AzureStorageService;
  maxRows: number;
  queryTimeoutMs: number;
}

/** The REST API the web UI uses. Mounted under /api. */
export function createApi({ store, db, azure, maxRows, queryTimeoutMs }: ApiDeps) {
  /** The editor's running queries by run id, so Cancel answers right away. */
  const editorRuns = new Map<string, AbortController>();
  const api = new Hono();

  api.onError((error, c) => {
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not valid JSON." }, 400);
    const e = error instanceof DbError ? error : toDbError(error);
    if (!(error instanceof DbError) && !(error as { sqlMessage?: string }).sqlMessage && !(error as { code?: string }).code) log.exception(error);
    else log.failed(error);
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
    azure.forget(id);
    return c.json(updated);
  });

  api.post("/connections/:id/duplicate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const copy = store.duplicateConnection(c.req.param("id"), typeof body.name === "string" ? body.name : undefined);
    if (!copy) throw new DbError("Connection not found", { status: 404 });
    return c.json(copy, 201);
  });

  api.delete("/connections/:id", async (c) => {
    const id = c.req.param("id");
    await db.forget(id);
    azure.forget(id);
    if (!store.deleteConnection(id)) throw new DbError("Connection not found", { status: 404 });
    return c.body(null, 204);
  });

  api.post("/connections/test", async (c) => {
    const body = (await c.req.json()) as { connection: unknown; savedId?: string };
    const input = parseConnection(body.connection);
    return c.json(input.kind === "azure-storage" ? await azure.test(input, body.savedId) : await db.test(input, body.savedId));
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
      const stop = new AbortController();
      if (body.runId) editorRuns.set(String(body.runId), stop);
      let result;
      try {
        result = await db.run(id, sql, { database, maxRows, timeoutMs: queryTimeoutMs, runId: body.runId, signal: stop.signal });
      } finally {
        if (body.runId && editorRuns.get(String(body.runId)) === stop) editorRuns.delete(String(body.runId));
      }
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
    const run = editorRuns.get(String(runId));
    // Aborting answers the waiting request at once and cancels the query in the engine.
    if (run) run.abort();
    return c.json({ cancelled: run ? true : await db.cancel(String(runId)) });
  });

  // Stops one query an assistant is running, without stopping the assistant.
  api.post("/agent-queries/:id/stop", (c) => c.json({ stopped: agentQueries.stop(c.req.param("id")) }));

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

  // The total of a page that came without one. Stops counting when the browser stops waiting.
  api.post(`${tablePath}/rows/count`, async (c) => {
    const q = (await c.req.json().catch(() => ({}))) as RowsQuery;
    const total = await db.countRows(c.req.param("id"), c.req.param("db"), c.req.param("table"), q, { timeoutMs: queryTimeoutMs, signal: c.req.raw.signal });
    return c.json({ total });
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

  // Delta Lake --------------------------------------------------------------------

  api.get(`${tablePath}/delta-history`, async (c) => {
    const before = c.req.query("before");
    return c.json(
      await db.delta.history(c.req.param("id"), c.req.param("db"), c.req.param("table"), {
        limit: Number(c.req.query("limit") ?? 50),
        before: before === undefined ? undefined : Number(before),
      }),
    );
  });

  // Azure Storage -----------------------------------------------------------------

  const az = "/connections/:id/azure";
  const name = (c: Context) => {
    const value = c.req.query("name");
    if (!value) throw new DbError("Pass the blob name as ?name=");
    return value;
  };
  const bodyName = async (c: Context) => String(((await c.req.json().catch(() => ({}))) as { name?: string }).name ?? "").trim();

  api.get(`${az}/resources`, async (c) => c.json(await azure.resources(c.req.param("id")!)));

  api.post(`${az}/tables`, async (c) => {
    await azure.createTable(c.req.param("id")!, await bodyName(c));
    return c.body(null, 204);
  });
  api.delete(`${az}/tables/:table`, async (c) => {
    await azure.deleteTable(c.req.param("id")!, c.req.param("table")!);
    store.removeFilters(c.req.param("id")!, c.req.param("table")!);
    return c.body(null, 204);
  });
  api.post(`${az}/tables/:table/query`, async (c) => {
    const q = (await c.req.json().catch(() => ({}))) as EntityQuery;
    const page = await azure.queryEntities(c.req.param("id")!, c.req.param("table")!, q);
    // Only filters the service accepted are worth offering again.
    if (q.filter?.trim() && !q.continuationToken) store.addFilter(c.req.param("id")!, c.req.param("table")!, q.filter.trim());
    return c.json(page);
  });
  api.get(`${az}/tables/:table/filters`, (c) => c.json(store.listFilters(c.req.param("id")!, c.req.param("table")!)));
  // One filter with ?filter=, otherwise the table's whole filter history.
  api.delete(`${az}/tables/:table/filters`, (c) => {
    store.removeFilters(c.req.param("id")!, c.req.param("table")!, c.req.query("filter"));
    return c.body(null, 204);
  });
  api.post(`${az}/tables/:table/changes`, async (c) => {
    const { changes } = (await c.req.json()) as { changes: EntityChange[] };
    return c.json(await azure.applyEntityChanges(c.req.param("id")!, c.req.param("table")!, changes));
  });

  api.post(`${az}/containers`, async (c) => {
    await azure.createContainer(c.req.param("id")!, await bodyName(c));
    return c.body(null, 204);
  });
  api.delete(`${az}/containers/:container`, async (c) => {
    await azure.deleteContainer(c.req.param("id")!, c.req.param("container")!);
    return c.body(null, 204);
  });
  api.get(`${az}/containers/:container/blobs`, async (c) =>
    c.json(
      await azure.listBlobs(c.req.param("id")!, c.req.param("container")!, {
        prefix: c.req.query("prefix"),
        continuationToken: c.req.query("token"),
        pageSize: c.req.query("pageSize") ? Number(c.req.query("pageSize")) : undefined,
        flat: c.req.query("flat") === "1",
      }),
    ),
  );
  api.get(`${az}/containers/:container/blob`, async (c) => c.json(await azure.blob(c.req.param("id")!, c.req.param("container")!, name(c))));
  api.get(`${az}/containers/:container/blob/text`, async (c) =>
    c.json(await azure.readBlobText(c.req.param("id")!, c.req.param("container")!, name(c), Math.min(Number(c.req.query("max") ?? 262_144), 4 * 1024 * 1024))),
  );
  api.get(`${az}/containers/:container/blob/content`, async (c) => {
    const blobName = name(c);
    const r = await azure.downloadBlob(c.req.param("id")!, c.req.param("container")!, blobName);
    const file = blobName.split("/").pop() || "blob";
    const inline = c.req.query("inline") === "1" && /^image\/(png|jpeg|gif|webp|avif)$/.test(r.contentType);
    const headers: Record<string, string> = {
      "content-type": inline ? r.contentType : r.contentType.startsWith("text/html") || r.contentType.includes("svg") ? "application/octet-stream" : r.contentType,
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    };
    if (r.size != null) headers["content-length"] = String(r.size);
    return new Response(r.stream, { headers });
  });
  api.put(`${az}/containers/:container/blob`, async (c) => {
    const body = c.req.raw.body ? Readable.fromWeb(c.req.raw.body as import("node:stream/web").ReadableStream) : Buffer.alloc(0);
    return c.json(await azure.uploadBlob(c.req.param("id")!, c.req.param("container")!, name(c), body, c.req.query("contentType") || undefined), 201);
  });
  api.delete(`${az}/containers/:container/blob`, async (c) => {
    await azure.deleteBlob(c.req.param("id")!, c.req.param("container")!, name(c));
    return c.body(null, 204);
  });

  api.post(`${az}/queues`, async (c) => {
    await azure.createQueue(c.req.param("id")!, await bodyName(c));
    return c.body(null, 204);
  });
  api.delete(`${az}/queues/:queue`, async (c) => {
    await azure.deleteQueue(c.req.param("id")!, c.req.param("queue")!);
    return c.body(null, 204);
  });
  api.get(`${az}/queues/:queue`, async (c) => c.json(await azure.queue(c.req.param("id")!, c.req.param("queue")!)));
  api.get(`${az}/queues/:queue/messages`, async (c) => c.json(await azure.peekMessages(c.req.param("id")!, c.req.param("queue")!, Number(c.req.query("count") ?? 32))));
  api.post(`${az}/queues/:queue/messages`, async (c) => {
    const body = (await c.req.json()) as { text?: string; base64?: boolean; ttlSeconds?: number; visibilityDelaySeconds?: number };
    if (typeof body.text !== "string") throw new DbError("A message needs text.");
    return c.json(await azure.sendMessage(c.req.param("id")!, c.req.param("queue")!, body.text, body), 201);
  });
  api.post(`${az}/queues/:queue/dequeue`, async (c) => {
    const { count } = (await c.req.json().catch(() => ({}))) as { count?: number };
    return c.json(await azure.dequeueMessages(c.req.param("id")!, c.req.param("queue")!, count ?? 1));
  });
  api.delete(`${az}/queues/:queue/messages`, async (c) => {
    await azure.clearQueue(c.req.param("id")!, c.req.param("queue")!);
    return c.body(null, 204);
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

const DELTA_STORAGE: DeltaStorage[] = ["local", "s3", "azure", "gcs"];
const DELTA_AUTH: Record<DeltaStorage, DeltaAuth[]> = {
  local: ["none"],
  s3: ["keys", "anonymous"],
  azure: ["connectionString", "accountKey", "servicePrincipal", "credentialChain", "anonymous"],
  gcs: ["hmac"],
};
const DELTA_SCHEMES: Record<Exclude<DeltaStorage, "local">, RegExp> = {
  s3: /^s3:\/\/[^/]+/i,
  gcs: /^(gs|gcs):\/\/[^/]+/i,
  azure: /^(az|azure|abfss):\/\/[^/]+/i,
};

/** Reads the server from what Fabric's settings show as the SQL connection string: a bare host, or a whole string. */
function fabricServer(text: string): { host: string; port?: number } {
  const server = /(?:^|;)\s*(?:data source|server|address)\s*=\s*([^;]+)/i.exec(text)?.[1] ?? text;
  const [host = "", port] = server.trim().replace(/^tcp:/i, "").replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "").split(/[,:]/);
  return { host: host.trim().toLowerCase(), port: port ? Number(port) : undefined };
}

function parseFabricConnection(v: Record<string, unknown>): ConnectionInput {
  const f = (v.fabric ?? {}) as Record<string, unknown>;
  const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  const { host, port = Number(v.port) || 1433 } = fabricServer(String(v.host ?? ""));
  if (!host) throw new DbError("Enter the server: the SQL connection string from the endpoint's settings in Fabric.");
  if (!FABRIC_HOST.test(host)) throw new DbError("That is not a Fabric SQL endpoint. Its name ends in .fabric.microsoft.com.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DbError("The port must be a number from 1 to 65535.");
  const database = text(f.database);
  if (!database) throw new DbError("Enter the database: the name of the lakehouse or warehouse.");
  const auth = f.auth === "servicePrincipal" ? "servicePrincipal" : "credentialChain";
  const tenantId = text(f.tenantId);
  const clientId = auth === "servicePrincipal" ? text(f.clientId) : undefined;
  if (tenantId && !TENANT.test(tenantId)) throw new DbError("The tenant id is a GUID or a domain name.");
  if (auth === "servicePrincipal" && (!tenantId || !clientId)) throw new DbError("A service principal needs its tenant id and client id.");
  return {
    kind: "fabric",
    name: String(v.name ?? "").trim() || database,
    host,
    port,
    user: "",
    password: auth === "credentialChain" ? "" : v.password === undefined || v.password === null ? undefined : String(v.password),
    color: COLORS.includes(v.color as ConnectionColor) ? (v.color as ConnectionColor) : "none",
    readOnly: true,
    assistant: v.assistant === undefined ? true : Boolean(v.assistant),
    tags: parseTags(v.tags),
    ssl: { enabled: true },
    fabric: { database, auth, tenantId, clientId },
  };
}

function parseDeltaConnection(v: Record<string, unknown>): ConnectionInput {
  const d = (v.delta ?? {}) as Record<string, unknown>;
  const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  const storage = d.storage as DeltaStorage;
  if (!DELTA_STORAGE.includes(storage)) throw new DbError("Choose where the lake is stored.");
  const location = text(d.location);
  if (!location) throw new DbError(storage === "local" ? "Enter the lake's folder." : "Enter the lake's location.");
  if (storage !== "local" && !DELTA_SCHEMES[storage].test(location)) {
    const example = { s3: "s3://bucket/path", gcs: "gs://bucket/path", azure: "abfss://container@account.dfs.core.windows.net/path or az://container/path" }[storage];
    throw new DbError(`The location looks like ${example}.`);
  }
  if (storage === "local" && /^[a-z][a-z0-9+.-]*:\/\//i.test(location)) throw new DbError("A local lake is a folder path, such as /lake or C:\\lake.");
  const auth = (DELTA_AUTH[storage].includes(d.auth as DeltaAuth) ? d.auth : DELTA_AUTH[storage][0]) as DeltaAuth;
  const depth = d.depth === undefined ? 2 : Number(d.depth);
  if (!Number.isInteger(depth) || depth < 0 || depth > 3) throw new DbError("The search depth is 0 to 3 folder levels.");
  const tables: DeltaTableRef[] = [];
  for (const raw of Array.isArray(d.tables) ? (d.tables as Record<string, unknown>[]) : []) {
    const name = text(raw?.name);
    const path = text(raw?.path);
    if (!name && !path) continue;
    if (!name || !path) throw new DbError("Each listed table needs a name and a path.");
    const schema = text(raw.schema);
    tables.push({ name, path, ...(schema ? { schema } : {}) });
  }
  const discover = d.discover === undefined ? true : Boolean(d.discover);
  if (!discover && !tables.length) throw new DbError("Turn on table discovery or list at least one table.");
  const endpoint = text(d.endpoint)?.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const name = String(v.name ?? "").trim() || location.replace(/\/+$/, "").split(/[/\\]/).filter(Boolean).at(-1) || "";
  if (!name) throw new DbError("Give the connection a name.");
  const accountName = text(d.accountName);
  return {
    kind: "delta",
    name,
    host: "",
    port: 0,
    user: "",
    password: v.password === undefined || v.password === null ? undefined : String(v.password),
    color: COLORS.includes(v.color as ConnectionColor) ? (v.color as ConnectionColor) : "none",
    // Delta Lake connections only read.
    readOnly: true,
    assistant: v.assistant === undefined ? true : Boolean(v.assistant),
    tags: parseTags(v.tags),
    ssl: { enabled: false },
    delta: {
      storage,
      location,
      discover,
      depth,
      ...(tables.length ? { tables } : {}),
      auth,
      ...(storage === "s3"
        ? {
            region: text(d.region),
            endpoint,
            urlStyle: d.urlStyle === "path" ? ("path" as const) : d.urlStyle === "vhost" ? ("vhost" as const) : undefined,
            useSsl: d.useSsl === false ? false : undefined,
            keyId: auth === "keys" ? text(d.keyId) : undefined,
          }
        : {}),
      ...(storage === "gcs" ? { keyId: text(d.keyId) } : {}),
      ...(storage === "azure"
        ? {
            accountName,
            ...(auth === "servicePrincipal" ? { tenantId: text(d.tenantId), clientId: text(d.clientId) } : {}),
          }
        : {}),
    },
  };
}

const MAX_TAGS = 12;
const MAX_TAG_LENGTH = 40;

/** Trimmed, single-spaced, unique (ignoring case) tags, in the order given. */
export function parseTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DbError("Tags must be a list of names.");
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const tag = String(raw ?? "").replace(/\s+/g, " ").trim();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) throw new DbError(`Keep each tag under ${MAX_TAG_LENGTH} characters.`);
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  if (tags.length > MAX_TAGS) throw new DbError(`A connection can have up to ${MAX_TAGS} tags.`);
  return tags;
}

const AZURE_AUTH: AzureAuth[] = ["connectionString", "accountKey", "sas", "entra"];
const ENTRA_METHODS: EntraMethod[] = ["default", "clientSecret", "managedIdentity"];

export function parseConnection(value: unknown): ConnectionInput {
  const v = (value ?? {}) as Record<string, unknown>;
  if (v.kind === "azure-storage") return parseAzureConnection(v);
  if (v.kind === "delta") return parseDeltaConnection(v);
  if (v.kind === "fabric") return parseFabricConnection(v);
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
    kind: "mysql",
    name,
    host,
    port,
    user,
    password: v.password === undefined || v.password === null ? undefined : String(v.password),
    database: v.database ? String(v.database).trim() : undefined,
    color,
    readOnly: Boolean(v.readOnly),
    assistant: v.assistant === undefined ? true : Boolean(v.assistant),
    tags: parseTags(v.tags),
    ssl: {
      enabled: Boolean(ssl.enabled),
      rejectUnauthorized: ssl.rejectUnauthorized === undefined ? true : Boolean(ssl.rejectUnauthorized),
      ca: ssl.ca ? String(ssl.ca) : undefined,
      allowPublicKeyRetrieval: Boolean(ssl.allowPublicKeyRetrieval),
    },
  };
}

function parseAzureConnection(v: Record<string, unknown>): ConnectionInput {
  const a = (v.azure ?? {}) as Record<string, unknown>;
  const auth = a.auth as AzureAuth;
  if (!AZURE_AUTH.includes(auth)) throw new DbError("Choose how to sign in to the storage account.");
  const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  const accountName = text(a.accountName);
  if (auth !== "connectionString" && !accountName) throw new DbError("Enter the storage account name.");
  if (accountName && !/^[a-z0-9]{3,24}$/.test(accountName)) throw new DbError("A storage account name is 3 to 24 lowercase letters and digits.");
  const endpointSuffix = text(a.endpointSuffix);
  if (endpointSuffix && !/^[a-z0-9.-]+$/i.test(endpointSuffix)) throw new DbError("The endpoint suffix is a DNS suffix such as core.windows.net.");
  const entraMethod = ENTRA_METHODS.includes(a.entraMethod as EntraMethod) ? (a.entraMethod as EntraMethod) : "default";
  const name = String(v.name ?? "").trim() || accountName || "";
  if (!name) throw new DbError("Give the connection a name.");
  return {
    kind: "azure-storage",
    name,
    host: "",
    port: 0,
    user: "",
    password: v.password === undefined || v.password === null ? undefined : String(v.password),
    color: COLORS.includes(v.color as ConnectionColor) ? (v.color as ConnectionColor) : "none",
    readOnly: Boolean(v.readOnly),
    assistant: v.assistant === undefined ? true : Boolean(v.assistant),
    tags: parseTags(v.tags),
    ssl: { enabled: false },
    azure: {
      auth,
      accountName,
      endpointSuffix,
      ...(auth === "entra" ? { entraMethod, tenantId: text(a.tenantId), clientId: text(a.clientId) } : {}),
    },
  };
}

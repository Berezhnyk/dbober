import type { AzureStorageService } from "./azure.ts";
import type { DeltaService } from "./delta.ts";
import type { SqlEngines } from "./engines.ts";
import { log } from "./log.ts";
import { DbError, toDbError, type MySqlService, type QueryGuard, type QueryOptions } from "./mysql.ts";
import { findTainted, fromRefusal, odataNames, protectedError, protectedTables, Protection, readsAll, safeEntity } from "./protection.ts";
import { checkDuckTree, guardRead, guardWrite, hiddenInError, mentionsName, normalizeName, targetName, type GuardContext, type ProtectedTable, type TaintedObject } from "./sql-guard.ts";
import { dialectOf, mayRead, splitStatements } from "./sql.ts";
import type { Store } from "./store.ts";
import type { AzureResources, ColumnInfo, EntitiesPage, EntityChange, EntityQuery, ProtectionLevel, ProtectionNote, QueryResult, Relations, TableDetails, TableSummary } from "./types.ts";

/**
 * The databases and storage accounts as agents and reports see them. The tools of both assistants,
 * the MCP server and every report get these two classes and never the services behind them, so the
 * rules hold whoever asks. They only have the methods those callers need: a new one has to be
 * written here, with its check. The person's own grid and editor use the services directly.
 */

/** Columns and view definitions change rarely, and are needed for every query. */
const CACHE_MS = 30_000;
const MAX_DEFINITIONS = 20_000;

interface Cached<T> {
  at: number;
  version: number;
  value: Promise<T>;
}

export class GuardedSql {
  private readonly db: MySqlService;
  private readonly store: Store;
  private readonly rules: Protection;
  private readonly cache = new Map<string, Cached<unknown>>();

  constructor(store: Store, db: MySqlService) {
    this.store = store;
    this.db = db;
    this.rules = Protection.of(store);
  }

  connection(id: string) {
    return this.db.connection(id);
  }

  isDelta(id: string): boolean {
    return this.store.getConnection(id)?.kind === "delta";
  }

  async databases(id: string): Promise<string[]> {
    this.rules.checkConnection(id);
    return this.db.databases(id);
  }

  /** Hidden tables stay in the list, marked: an agent may know that they exist. */
  async tables(id: string, schema: string): Promise<TableSummary[]> {
    this.rules.checkConnection(id);
    const list = await this.db.tables(id, schema);
    const closed = await this.closed(id, schema);
    return closed.size ? list.map((t) => (closed.has(normalizeName(t.name)) ? { ...t, protected: true, comment: "" } : t)) : list;
  }

  async table(id: string, schema: string, table: string): Promise<TableDetails> {
    this.rules.checkConnection(id);
    if (this.rules.isClosed(id, "table", schema, table)) throw protectedError(`${schema}.${table} is protected: agents and reports can't use it.`, [`${schema}.${table}`]);
    const t = await this.db.table(id, schema, table);
    const fields = this.rules.fields(id, schema, table);
    if (!fields.size) return t;
    return { ...t, columns: t.columns.map((c) => plainColumn(c, fields)), ddl: "" };
  }

  async relations(id: string, schema: string): Promise<Relations> {
    this.rules.checkConnection(id);
    const r = await this.db.relations(id, schema);
    const closed = await this.closed(id, schema);
    return {
      ...r,
      tables: r.tables.map((t) => {
        const fields = this.rules.fields(id, schema, t.name);
        return { ...t, ...(closed.has(normalizeName(t.name)) ? { protected: true } : {}), ...(fields.size ? { columns: t.columns.map((c) => plainColumn(c, fields)) } : {}) };
      }),
    };
  }

  /** The commits of a Delta table. Their parameters quote values, such as the filter of a DELETE. */
  async history(id: string, schema: string, table: string, options: { limit: number }): Promise<Awaited<ReturnType<DeltaService["history"]>>> {
    this.rules.checkConnection(id);
    if (this.rules.isClosed(id, "table", schema, table)) throw protectedError(`${schema}.${table} is protected: agents and reports can't use it.`, [`${schema}.${table}`]);
    const h = await (this.db as SqlEngines).delta.history(id, schema, table, options);
    if (!this.rules.fields(id, schema, table).size) return h;
    return { ...h, commits: h.commits.map((c) => ({ ...c, parameters: {} })) };
  }

  /** Runs one statement so that it can't see protected data, or refuses it and says why. */
  async run(id: string, sql: string, options: Omit<QueryOptions, "guard">): Promise<QueryResult> {
    this.rules.checkConnection(id);
    const conn = this.store.getConnection(id);
    // The engine reports it.
    if (!conn) return this.db.run(id, sql, options);
    const dialect = dialectOf(conn.kind);
    const database = options.database ?? conn.database ?? undefined;
    const tables = protectedTables(this.rules.active(id));
    const read = mayRead(sql, dialect);
    const signIn = dialect === "mysql" && read && Boolean(this.store.getAgentSignIn(id));
    if (!tables.length) return this.db.run(id, sql, { ...options, ...(signIn ? { database, guard: { agentSignIn: true } } : {}) });

    if (splitStatements(sql, dialect).length !== 1) throw protectedError("Send one statement at a time on a connection with protected data.", []);
    const codeKey = this.rules.codeKey();
    const ctx: GuardContext = {
      dialect,
      current: dialect === "mysql" ? database : dialect === "tsql" ? "dbo" : (options.database ?? "main"),
      catalog: conn.fabric?.database,
      tables,
      tainted: await this.tainted(id, tables),
      otherCatalogs: dialect === "tsql" ? await this.otherCatalogs(id, conn.fabric?.database) : undefined,
      columns: (t) => this.columnNames(id, t),
      codeKey,
    };
    const guard: QueryGuard = dialect === "mysql" ? { plainQuotes: true, agentSignIn: signIn } : {};
    if (!read) {
      try {
        guardWrite(sql, ctx);
      } catch (error) {
        throw fromRefusal(error);
      }
      return this.db.run(id, sql, { ...options, database, guard });
    }
    let used: ProtectedTable[] = [];
    try {
      const safe = await guardRead(sql, ctx);
      used = safe.used;
      if (dialect === "duckdb") {
        guard.setup = safe.setup;
        guard.checkTree = (tree, lake) => {
          try {
            checkDuckTree(tree, lake, tables);
          } catch (error) {
            throw fromRefusal(error);
          }
        };
      }
      const result = await this.db.run(id, safe.sql, { ...options, database, readOnly: true, guard });
      return used.length ? annotate(result, noteFor(sql, used, dialect)) : result;
    } catch (error) {
      throw this.explain(error, used, codeKey);
    }
  }

  /** Errors in terms of the rules, and never with the key of the codes in them. */
  private explain(error: unknown, used: ProtectedTable[], codeKey: string): unknown {
    const refused = fromRefusal(error);
    if (refused !== error) return refused;
    const e = toDbError(error);
    if (e.code === "protected") return e;
    const hidden = hiddenInError(e.message, used);
    if (hidden.length) return protectedError(`${hidden.join(" and ")} ${hidden.length > 1 ? "are" : "is"} protected: agents and reports can't use ${hidden.length > 1 ? "them" : "it"}. Leave ${hidden.length > 1 ? "them" : "it"} out of the query.`, hidden, error);
    if (!e.message.includes(codeKey)) return error;
    // The database quoted a piece of the changed query.
    return new DbError(e.message.replaceAll(codeKey, "…"), { code: e.code, sqlState: e.sqlState, status: e.status });
  }

  /** What can't be read in a schema: hidden tables, and views on protected ones. */
  private async closed(id: string, schema: string): Promise<Set<string>> {
    const hidden = this.rules.active(id).filter((r) => r.scope === "table").map((r) => ({ schema: r.database, name: r.item }));
    // Only for the marks in a list, so a failure here doesn't have to stop it: a query checks again.
    const views = (await this.tainted(id).catch((error: unknown) => (log.silent("look for views on protected tables", error), []))).filter((o) => o.kind === "view");
    return new Set([...hidden, ...views].filter((o) => normalizeName(o.schema) === normalizeName(schema)).map((o) => normalizeName(o.name)));
  }

  private cached<T>(id: string, key: string, load: () => Promise<T>): Promise<T> {
    const version = this.rules.version(id);
    const path = `${id}\u0000${key}`;
    const hit = this.cache.get(path) as Cached<T> | undefined;
    if (hit && hit.version === version && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = load();
    this.cache.set(path, { at: Date.now(), version, value });
    // A failure is not worth remembering.
    value.catch(() => this.cache.delete(path));
    return value;
  }

  private columnNames(id: string, t: ProtectedTable): Promise<string[]> {
    return this.cached(id, `columns:${t.schema}.${t.name}`, async () => (await this.db.columns(id, t.schema, t.name)).map((c) => c.name));
  }

  /** Fabric: the other lakehouses and warehouses one query could reach. */
  private otherCatalogs(id: string, own: string | undefined): Promise<Set<string>> {
    return this.cached(id, "catalogs", async () => {
      const rows = (await this.db.run(id, "SELECT name FROM sys.databases", { maxRows: MAX_DEFINITIONS, readOnly: true })).results[0]?.rows ?? [];
      return new Set(rows.map((r) => normalizeName(String(r[0]))).filter((n) => n !== normalizeName(own ?? "")));
    });
  }

  /** Views and functions that read protected tables: they would show the real values. */
  tainted(id: string, tables = protectedTables(this.rules.active(id))): Promise<TaintedObject[]> {
    const dialect = dialectOf(this.store.getConnection(id)?.kind);
    if (dialect === "duckdb" || !tables.length) return Promise.resolve([]);
    const names = tables.map((t) => targetName(t)).sort().join(",");
    return this.cached(id, `tainted:${names}`, async () => {
      const read = async (sql: string) => {
        const set = (await this.db.run(id, sql, { maxRows: MAX_DEFINITIONS, readOnly: true })).results[0];
        if (set?.truncated) throw protectedError("This server has too many views to check which of them read protected tables.", []);
        return (set?.rows ?? []).map((r) => ({ schema: String(r[0]), name: String(r[1]), kind: r[2] === "view" ? ("view" as const) : ("function" as const), definition: r[3] == null || r[3] === "" ? null : String(r[3]) }));
      };
      if (dialect === "mysql") {
        const views = await read("SELECT TABLE_SCHEMA, TABLE_NAME, 'view', VIEW_DEFINITION FROM information_schema.VIEWS WHERE TABLE_SCHEMA NOT IN ('sys', 'mysql', 'information_schema', 'performance_schema')");
        // Procedures too: a function can call one.
        const routines = await read("SELECT ROUTINE_SCHEMA, ROUTINE_NAME, 'function', ROUTINE_DEFINITION FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA NOT IN ('sys', 'mysql')");
        return findTainted([...views, ...routines], tables, "mysql");
      }
      const modules = await read(
        "SELECT s.name, o.name, CASE WHEN o.type = 'V' THEN 'view' ELSE 'function' END, m.definition FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id LEFT JOIN sys.sql_modules m ON m.object_id = o.object_id WHERE o.type IN ('V', 'FN', 'IF', 'TF') AND o.is_ms_shipped = 0",
      );
      // Fabric has no synonyms, but another server might.
      const synonyms = await read("SELECT s.name, y.name, 'view', y.base_object_name FROM sys.synonyms y JOIN sys.schemas s ON s.schema_id = y.schema_id").catch((error: unknown) => {
        if (/invalid object name|not supported/i.test(toDbError(error).message)) return [];
        throw error;
      });
      return findTainted([...modules, ...synonyms], tables, "tsql");
    });
  }
}

/** A column without what could give away values: enum members and defaults. */
function plainColumn<T extends { name: string; type: string; default?: ColumnInfo["default"] }>(c: T, fields: Map<string, { level: ProtectionLevel }>): T {
  const level = fields.get(c.name.toLowerCase())?.level;
  if (!level) return c;
  return { ...c, protected: level, type: c.type.replace(/^(enum|set)\s*\(.*$/is, "$1"), ...("default" in c ? { default: null } : {}) };
}

/** What the rules did to a query: which fields are missing from its `*`, and which are masked. */
function noteFor(sql: string, used: ProtectedTable[], dialect: ReturnType<typeof dialectOf>): ProtectionNote {
  const all = readsAll(sql, dialect);
  const note: ProtectionNote = { hidden: [], masked: [] };
  for (const t of used) {
    for (const f of t.fields.values()) {
      if (f.level === "hidden") {
        if (all) note.hidden.push(targetName(t, f.name));
      } else if (all || mentionsName(sql, dialect, f.name)) note.masked.push({ field: targetName(t, f.name), level: f.level });
    }
  }
  return note;
}

function annotate(result: QueryResult, note: ProtectionNote): QueryResult {
  if (!note.hidden.length && !note.masked.length) return result;
  const levels = new Map(note.masked.map((m) => [m.field.split(".").at(-1)!.toLowerCase(), m.level]));
  return {
    ...result,
    protection: note,
    results: result.results.map((set) => (set.fields ? { ...set, fields: set.fields.map((f) => (levels.has(f.name.toLowerCase()) ? { ...f, masked: levels.get(f.name.toLowerCase())! } : f)) } : set)),
  };
}

// Azure Storage -----------------------------------------------------------------------------

const KEYS = new Set(["partitionkey", "rowkey"]);

export class GuardedAzure {
  private readonly azure: AzureStorageService;
  private readonly rules: Protection;

  constructor(store: Store, azure: AzureStorageService) {
    this.azure = azure;
    this.rules = Protection.of(store);
  }

  connection(id: string) {
    return this.azure.connection(id);
  }

  private open(id: string, scope: "table" | "container" | "queue", name: string) {
    this.rules.checkConnection(id);
    if (this.rules.isClosed(id, scope, "", name)) throw protectedError(`The ${scope} "${name}" is protected: agents and reports can't use it.`, [name]);
  }

  /** The table's protected fields, once it is clear that the table itself is open. */
  private fields(id: string, table: string) {
    this.open(id, "table", table);
    return this.rules.fields(id, "", table);
  }

  /** A filter on a protected property would tell its value by what it finds, one guess at a time. */
  private checkFilter(table: string, filter: string | undefined, fields: Map<string, { name: string }>) {
    const hit = [...new Set(odataNames(filter ?? "").map((n) => fields.get(n.toLowerCase())?.name).filter((n) => n !== undefined))];
    if (hit.length) throw protectedError(`${hit.map((f) => `${table}.${f}`).join(" and ")} can't be used in a filter: ${hit.length > 1 ? "they are" : "it is"} protected from agents and reports.`, hit.map((f) => `${table}.${f}`));
  }

  private checkHidden(table: string, names: string[], fields: Map<string, { name: string; level: ProtectionLevel }>) {
    const hit = [...new Set(names.map((n) => fields.get(n.toLowerCase())).filter((f) => f?.level === "hidden").map((f) => `${table}.${f!.name}`))];
    if (hit.length) throw protectedError(`${hit.join(" and ")} ${hit.length > 1 ? "are" : "is"} protected: agents and reports can't use ${hit.length > 1 ? "them" : "it"}.`, hit);
  }

  async resources(id: string): Promise<AzureResources> {
    this.rules.checkConnection(id);
    return this.azure.resources(id);
  }

  /** The names agents may see but not open, for list_storage. */
  closed(id: string): { scope: string; name: string }[] {
    return this.rules.active(id).filter((r) => r.scope === "table" || r.scope === "container" || r.scope === "queue").map((r) => ({ scope: r.scope, name: r.item }));
  }

  isClosed(id: string, table: string): boolean {
    return this.rules.isClosed(id, "table", "", table);
  }

  async listTables(id: string): Promise<string[]> {
    this.rules.checkConnection(id);
    return this.azure.listTables(id);
  }

  async queryEntities(id: string, table: string, q: EntityQuery = {}): Promise<EntitiesPage & { protection?: ProtectionNote }> {
    const fields = this.fields(id, table);
    if (!fields.size) return this.azure.queryEntities(id, table, q);
    this.checkFilter(table, q.filter, fields);
    this.checkHidden(table, q.select ?? [], fields);
    const page = await this.azure.queryEntities(id, table, q);
    const key = this.rules.codeKey();
    const names = ["PartitionKey", "RowKey", "Timestamp", ...page.columns.map((c) => c.name)];
    const columns = page.columns.flatMap((c) => {
      const level = fields.get(c.name.toLowerCase())?.level;
      return !level ? [c] : level === "hidden" ? [] : [{ name: c.name, type: level === "year" ? ("Int32" as const) : ("String" as const) }];
    });
    return {
      ...page,
      entities: page.entities.map((e) => safeEntity(e, fields, key)),
      columns,
      // The token holds the next entity's keys.
      continuationToken: [...KEYS].some((k) => fields.has(k)) ? undefined : page.continuationToken,
      protection: entityNote(table, names, fields),
    };
  }

  async scanEntities(id: string, table: string, options: Parameters<AzureStorageService["scanEntities"]>[2]): Promise<Awaited<ReturnType<AzureStorageService["scanEntities"]>> & { protection?: ProtectionNote }> {
    const fields = this.fields(id, table);
    if (!fields.size) return this.azure.scanEntities(id, table, options);
    this.checkFilter(table, options.filter, fields);
    this.checkHidden(table, options.select ?? [], fields);
    const { entities, truncated } = await this.azure.scanEntities(id, table, options);
    const key = this.rules.codeKey();
    const names = options.select?.length ? options.select : ["PartitionKey", "RowKey", ...new Set(entities.flatMap((e) => Object.keys(e.properties)))];
    return { entities: entities.map((e) => safeEntity(e, fields, key)), truncated, protection: entityNote(table, names, fields) };
  }

  /** The property names and types in the first entities. Names are not secret, values are. */
  async sample(id: string, table: string, filter: string | undefined, top: number): Promise<{ sampled: number; columns: { name: string; type: string; protected?: ProtectionLevel }[] }> {
    const fields = this.fields(id, table);
    this.checkFilter(table, filter, fields);
    const page = await this.azure.queryEntities(id, table, { filter, top });
    return {
      sampled: page.entities.length,
      columns: page.columns.map((c) => {
        const level = fields.get(c.name.toLowerCase())?.level;
        return level ? { ...c, protected: level } : c;
      }),
    };
  }

  async applyEntityChanges(id: string, table: string, changes: EntityChange[]) {
    const fields = this.fields(id, table);
    if (fields.size) {
      const refuse = (why: string, names: string[]) => {
        throw protectedError(`${why} The person can do this in DBober's table view.`, names.map((n) => `${table}.${n}`));
      };
      const keys = [...KEYS].map((k) => fields.get(k)?.name).filter((n) => n !== undefined);
      if (keys.length) refuse(`${table} has a protected key, so an agent can't change its entities.`, keys);
      for (const c of changes) {
        if (c.kind === "delete") continue;
        const named = Object.keys(c.entity.properties).filter((n) => fields.has(n.toLowerCase()));
        if (named.length) refuse(`${named.join(" and ")} ${named.length > 1 ? "are" : "is"} protected, so an agent can't write ${named.length > 1 ? "them" : "it"}.`, named);
        if (c.kind !== "insert" && c.mode === "replace") refuse(`Replacing an entity of ${table} would remove its protected properties without anyone noticing. Use merge.`, [...fields.values()].map((f) => f.name));
      }
    }
    return this.azure.applyEntityChanges(id, table, changes);
  }

  async createTable(id: string, name: string) {
    this.open(id, "table", name);
    return this.azure.createTable(id, name);
  }
  async deleteTable(id: string, name: string) {
    const fields = this.fields(id, name);
    if (fields.size) throw protectedError(`${name} has protected data, so an agent can't delete it. The person can.`, [name]);
    return this.azure.deleteTable(id, name);
  }
  async createContainer(id: string, name: string) {
    this.open(id, "container", name);
    return this.azure.createContainer(id, name);
  }
  async deleteContainer(id: string, name: string) {
    this.open(id, "container", name);
    return this.azure.deleteContainer(id, name);
  }
  async listBlobs(id: string, container: string, options: Parameters<AzureStorageService["listBlobs"]>[2]) {
    this.open(id, "container", container);
    return this.azure.listBlobs(id, container, options);
  }
  async readBlobText(id: string, container: string, name: string, maxBytes: number) {
    this.open(id, "container", container);
    return this.azure.readBlobText(id, container, name, maxBytes);
  }
  async uploadBlob(id: string, container: string, name: string, body: string, contentType?: string) {
    this.open(id, "container", container);
    return this.azure.uploadBlob(id, container, name, body, contentType);
  }
  async deleteBlob(id: string, container: string, name: string) {
    this.open(id, "container", container);
    return this.azure.deleteBlob(id, container, name);
  }
  async createQueue(id: string, name: string) {
    this.open(id, "queue", name);
    return this.azure.createQueue(id, name);
  }
  async deleteQueue(id: string, name: string) {
    this.open(id, "queue", name);
    return this.azure.deleteQueue(id, name);
  }
  async queue(id: string, name: string) {
    this.open(id, "queue", name);
    return this.azure.queue(id, name);
  }
  async peekMessages(id: string, name: string, count: number) {
    this.open(id, "queue", name);
    return this.azure.peekMessages(id, name, count);
  }
  async sendMessage(id: string, name: string, text: string, options: { base64?: boolean }) {
    this.open(id, "queue", name);
    return this.azure.sendMessage(id, name, text, options);
  }
  async dequeueMessages(id: string, name: string, count: number) {
    this.open(id, "queue", name);
    return this.azure.dequeueMessages(id, name, count);
  }
  async clearQueue(id: string, name: string) {
    this.open(id, "queue", name);
    return this.azure.clearQueue(id, name);
  }
}

function entityNote(table: string, names: string[], fields: Map<string, { name: string; level: ProtectionLevel }>): ProtectionNote {
  const seen = names.map((n) => fields.get(n.toLowerCase())).filter((f) => f !== undefined);
  return {
    hidden: seen.filter((f) => f.level === "hidden").map((f) => `${table}.${f.name}`),
    masked: seen.filter((f) => f.level !== "hidden").map((f) => ({ field: `${table}.${f.name}`, level: f.level })),
  };
}

/** Tells an agent why values in a result may be wrong. */
export function warningText(warnings: string[] | undefined): string {
  return warnings?.length ? `\n\nWARNING, tell the person: ${warnings.join("\nWARNING: ")}` : "";
}

/** What a result was changed by, in one line for an agent. */
export function noteText(note: ProtectionNote | undefined): string {
  if (!note) return "";
  const parts = [
    note.hidden.length ? `Left out because the person protected ${note.hidden.length > 1 ? "them" : "it"}: ${note.hidden.join(", ")}.` : "",
    note.masked.length ? `Masked, so these are not the real values: ${note.masked.map((m) => `${m.field} (${{ partial: "partly", year: "year only", code: "a code, the same for the same value", hidden: "" }[m.level]})`).join(", ")}.` : "",
  ].filter(Boolean);
  return parts.length ? `\nProtected data: ${parts.join(" ")}` : "";
}

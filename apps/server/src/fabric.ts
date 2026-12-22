import { ClientSecretCredential, DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import type { Connection as TdsConnection, ConnectionConfiguration } from "tedious";
import { azureCliToken, type CliToken } from "./azure-cli.ts";
import { log } from "./log.ts";
import { DbError, toJsonValue, type QueryOptions } from "./mysql.ts";
import type { Store } from "./store.ts";
import { bracket, isReadOnlyTsql, splitTsql, tsqlLiteral } from "./tsql.ts";
import type {
  ColumnInfo,
  Connection,
  ConnectionInput,
  ConnectionTestResult,
  FabricOptions,
  ForeignKey,
  QueryResult,
  Relations,
  ResultSet,
  RowsPage,
  RowsQuery,
  TableDetails,
  TableSummary,
} from "./types.ts";

export interface FabricConfig {
  /** Which Azure sign-ins the default chain tries, e.g. "cli;env" (the desktop app). Unset: the Azure SDK's own chain. */
  azureChain?: string;
  /** Replaces the Microsoft Entra sign-in and the host check, for tests on a plain SQL Server. */
  testLogin?: Pick<ConnectionConfiguration, "authentication"> & { trustServerCertificate: boolean };
}

const RESOURCE = "https://database.windows.net";
/** A token is only ever sent to Fabric: these servers get the person's own Azure SQL sign-in. */
export const FABRIC_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.fabric\.microsoft\.com$/i;
const RENEW_BEFORE_MS = 5 * 60_000;
/** The endpoint can take a while to wake up. */
const CONNECT_MS = 45_000;
/** Limit for reading the schema and a page of rows. */
const READ_MS = 120_000;
/** Fabric closes connections that were idle for 15 minutes. */
const IDLE_MS = 5 * 60_000;
const MAX_SESSIONS = 6;
/** Errors Microsoft says to retry: the endpoint moved, or closed the session. */
const TRANSIENT = new Set([24804, 6005, 6008]);
const DEFAULT_SCHEMA = "dbo";
const SYSTEM_SCHEMAS = ["sys", "INFORMATION_SCHEMA", "queryinsights", "guest"];
const TEXT = /^(var)?char|^n(var)?char|^(n)?text|^uniqueidentifier/i;

/** What the driver tells about a result column. */
interface ColumnMetadata {
  colName: string;
  type: { name: string };
  dataLength?: number;
}

/** One TDS connection. It runs one request at a time. */
interface Session {
  tds: TdsConnection;
  dead: boolean;
  idleTimer?: NodeJS.Timeout;
}

interface Pool {
  idle: Session[];
  open: number;
  waiting: (() => void)[];
  closed: boolean;
  token?: Promise<CliToken>;
}

interface Run {
  stopped: boolean;
  session?: Session;
}

/**
 * Microsoft Fabric over SQL: a lakehouse's SQL analytics endpoint, or a warehouse. Fabric's own
 * engine reads the files, so tables that are slow to open as Delta files are quick here. DBober
 * only reads: every statement is checked first. What the UI calls a database is a schema of the
 * one lakehouse the connection names.
 */
export class FabricService {
  private readonly pools = new Map<string, Pool>();
  private readonly running = new Map<string, Run>();
  private readonly store: Store;
  private readonly config: FabricConfig;

  constructor(store: Store, config: FabricConfig = {}) {
    this.store = store;
    this.config = config;
  }

  isFabric(id: string): boolean {
    return this.store.getConnection(id)?.kind === "fabric";
  }

  async forget(id: string) {
    const pool = this.pools.get(id);
    this.pools.delete(id);
    if (!pool) return;
    pool.closed = true;
    for (const s of pool.idle.splice(0)) close(s);
    for (const wake of pool.waiting.splice(0)) wake();
  }

  async closeAll() {
    await Promise.all([...this.pools.keys()].map((id) => this.forget(id)));
  }

  // Sign-in and connections -------------------------------------------------------------

  private async token(options: FabricOptions, secret: string | undefined): Promise<CliToken> {
    let credential: TokenCredential;
    if (options.auth === "servicePrincipal") {
      if (!options.tenantId || !options.clientId || !secret) throw new DbError("A service principal needs its tenant id, client id and client secret.", { code: "azure_sign_in" });
      credential = new ClientSecretCredential(options.tenantId, options.clientId, secret);
    } else {
      const chain = (this.config.azureChain ?? "").split(";").map((s) => s.trim());
      if (chain[0] === "cli") {
        try {
          return await azureCliToken(RESOURCE, { label: "Fabric SQL", tenantId: options.tenantId });
        } catch (error) {
          if (!chain.includes("env") || !process.env.AZURE_CLIENT_ID || !process.env.AZURE_TENANT_ID) throw error;
          log.silent("sign in with the Azure CLI (using AZURE_* instead)", error);
        }
      }
      credential = new DefaultAzureCredential({ tenantId: options.tenantId });
    }
    try {
      const token = await credential.getToken(`${RESOURCE}/.default`);
      if (!token) throw new Error("no token came back");
      return { token: token.token, expiresAt: token.expiresOnTimestamp };
    } catch (error) {
      throw new DbError(`Could not sign in to Microsoft Entra ID: ${(error as Error).message}`, { code: "azure_sign_in", cause: error });
    }
  }

  private async connect(conn: Pick<ConnectionInput, "host" | "port">, options: FabricOptions, token: () => Promise<CliToken>): Promise<Session> {
    const test = this.config.testLogin;
    if (!test && !FABRIC_HOST.test(conn.host)) throw new DbError("The server is not a Fabric SQL endpoint: its name ends in .fabric.microsoft.com.", { code: "bad_host" });
    const authentication = test?.authentication ?? { type: "azure-active-directory-access-token", options: { token: (await token()).token } };
    const { Connection } = await import("tedious");
    const tds = new Connection({
      server: conn.host,
      authentication,
      options: {
        port: conn.port,
        database: options.database,
        encrypt: true,
        trustServerCertificate: test?.trustServerCertificate ?? false,
        connectTimeout: CONNECT_MS,
        requestTimeout: READ_MS,
        appName: "DBober",
      },
    });
    const session: Session = { tds, dead: false };
    // The server closes idle connections; without a listener the error would end the process.
    tds.on("error", () => (session.dead = true));
    tds.on("end", () => (session.dead = true));
    try {
      await new Promise<void>((resolve, reject) => tds.connect((error) => (error ? reject(error) : resolve())));
    } catch (error) {
      close(session);
      throw connectError(error, conn, options);
    }
    return session;
  }

  private pool(id: string): Pool {
    let pool = this.pools.get(id);
    if (!pool) this.pools.set(id, (pool = { idle: [], open: 0, waiting: [], closed: false }));
    return pool;
  }

  private async acquire(id: string, pool: Pool): Promise<Session> {
    while (pool.open >= MAX_SESSIONS) {
      await new Promise<void>((wake) => pool.waiting.push(wake));
      if (pool.closed) throw new DbError("The connection was changed. Try again.", { code: "closed" });
    }
    pool.open++;
    for (let s = pool.idle.pop(); s; s = pool.idle.pop()) {
      clearTimeout(s.idleTimer);
      if (!s.dead) return s;
    }
    try {
      const conn = this.store.getConnection(id);
      if (!conn?.fabric) throw new DbError("Connection not found", { status: 404, code: "not_found" });
      return await this.connect(conn, conn.fabric, () => this.sharedToken(pool, conn));
    } catch (error) {
      this.freed(pool);
      throw error;
    }
  }

  /** Connections opened together share one sign-in, until shortly before it runs out. */
  private async sharedToken(pool: Pool, conn: Connection): Promise<CliToken> {
    const now = await pool.token?.catch(() => undefined);
    if (now && now.expiresAt - Date.now() > RENEW_BEFORE_MS) return now;
    const token = (pool.token = this.token(conn.fabric!, this.store.getPassword(conn.id)));
    try {
      return await token;
    } catch (error) {
      if (pool.token === token) pool.token = undefined;
      throw error;
    }
  }

  private freed(pool: Pool) {
    pool.open--;
    pool.waiting.shift()?.();
  }

  private release(pool: Pool, session: Session) {
    if (session.dead || pool.closed) close(session);
    else {
      session.idleTimer = setTimeout(() => {
        pool.idle = pool.idle.filter((s) => s !== session);
        close(session);
      }, IDLE_MS).unref();
      pool.idle.push(session);
    }
    this.freed(pool);
  }

  /** Runs `fn` on a connection. Everything here only reads, so a lost connection is worth a second try. */
  private async withSession<T>(id: string, fn: (s: Session) => Promise<T>, run?: Run): Promise<T> {
    const pool = this.pool(id);
    for (let attempt = 0; ; attempt++) {
      const session = await this.acquire(id, pool);
      try {
        if (run?.stopped) throw stopped();
        if (run) run.session = session;
        return await fn(session);
      } catch (error) {
        const e = error as { code?: string; number?: number };
        const lost = session.dead || TRANSIENT.has(Number(e.number));
        if (!lost || attempt > 0 || run?.stopped || e.code === "timeout") throw requestError(error);
        log.silent("use a Fabric connection that was closed (trying a new one)", error);
        // The others are likely as old as this one.
        session.dead = true;
        for (const s of pool.idle.splice(0)) (clearTimeout(s.idleTimer), close(s));
      } finally {
        if (run) run.session = undefined;
        this.release(pool, session);
      }
    }
  }

  async test(input: ConnectionInput, savedId?: string): Promise<ConnectionTestResult> {
    if (!input.fabric) throw new DbError("Missing Fabric settings.");
    const options = input.fabric;
    const secret = input.password ?? (savedId ? this.store.getPassword(savedId) : undefined);
    const started = performance.now();
    const session = await this.connect(input, options, () => this.token(options, secret));
    try {
      const [row] = await read(session, `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE ${notSystem("TABLE_SCHEMA")}`);
      const n = Number(row?.n ?? 0);
      const latencyMs = Math.round(performance.now() - started);
      return {
        version: "Fabric SQL",
        latencyMs,
        summary: `Connected to ${options.database} in ${latencyMs} ms and found ${n} table${n === 1 ? "" : "s"} and views.`,
        warnings: n ? undefined : ["No tables found. Check the database name, and that this sign-in may read the lakehouse."],
      };
    } catch (error) {
      throw requestError(error);
    } finally {
      close(session);
    }
  }

  // Schema ------------------------------------------------------------------------------

  private query(id: string, sql: string): Promise<Record<string, unknown>[]> {
    return this.withSession(id, (s) => read(s, sql));
  }

  /** The schemas that hold tables, "dbo" first. */
  async databases(id: string, includeSystem = false): Promise<string[]> {
    const rows = await this.query(id, `SELECT DISTINCT TABLE_SCHEMA AS name FROM INFORMATION_SCHEMA.TABLES${includeSystem ? "" : ` WHERE ${notSystem("TABLE_SCHEMA")}`}`);
    const names = new Set([DEFAULT_SCHEMA, ...rows.map((r) => String(r.name))]);
    return [...names].sort((a, b) => (a === DEFAULT_SCHEMA ? -1 : b === DEFAULT_SCHEMA ? 1 : a.localeCompare(b)));
  }

  async tables(id: string, schema: string): Promise<TableSummary[]> {
    const rows = await this.query(id, `SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ${tsqlLiteral(schema)} ORDER BY TABLE_NAME`);
    return rows.map((r) => summary(String(r.name), r.type));
  }

  private async columnRows(id: string, schema: string, table?: string): Promise<{ table: string; column: ColumnInfo }[]> {
    const rows = await this.query(
      id,
      `SELECT TABLE_NAME AS tname, COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS len, NUMERIC_PRECISION AS prec, NUMERIC_SCALE AS scale,
              DATETIME_PRECISION AS dprec, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, ORDINAL_POSITION AS pos
         FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ${tsqlLiteral(schema)}${table === undefined ? "" : ` AND TABLE_NAME = ${tsqlLiteral(table)}`}
        ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    );
    return rows.map((r) => ({
      table: String(r.tname),
      column: {
        name: String(r.name),
        type: columnType(r),
        nullable: r.nullable === "YES",
        default: r.dflt == null ? null : String(r.dflt),
        key: "",
        extra: "",
        comment: "",
        position: Number(r.pos),
      },
    }));
  }

  async columns(id: string, schema: string, table: string): Promise<ColumnInfo[]> {
    return (await this.columnRows(id, schema, table)).map((r) => r.column);
  }

  private async existingColumns(id: string, schema: string, table: string): Promise<ColumnInfo[]> {
    const columns = await this.columns(id, schema, table);
    if (!columns.length) throw new DbError(`Table ${schema}.${table} not found`, { status: 404, code: "not_found" });
    return columns;
  }

  /** Primary keys and foreign keys. Fabric keeps them as unenforced hints, so a table opens without them too. */
  private async keys(id: string, schema: string): Promise<{ primary: Map<string, { name: string; columns: string[] }>; foreign: ForeignKey[] }> {
    const primary = new Map<string, { name: string; columns: string[] }>();
    const foreign = new Map<string, ForeignKey>();
    try {
      const [pks, fks] = await Promise.all([
        this.query(
          id,
          `SELECT t.name AS tname, k.name AS name, c.name AS col
             FROM sys.key_constraints k
             JOIN sys.tables t ON t.object_id = k.parent_object_id
             JOIN sys.schemas s ON s.schema_id = t.schema_id
             JOIN sys.index_columns i ON i.object_id = t.object_id AND i.index_id = k.unique_index_id
             JOIN sys.columns c ON c.object_id = t.object_id AND c.column_id = i.column_id
            WHERE k.type = 'PK' AND s.name = ${tsqlLiteral(schema)} ORDER BY t.name, i.key_ordinal`,
        ),
        this.query(
          id,
          `SELECT f.object_id AS id, f.name AS name, t.name AS tname, c.name AS col, rs.name AS rschema, rt.name AS rtable, rc.name AS rcol,
                  f.update_referential_action_desc AS on_update, f.delete_referential_action_desc AS on_delete
             FROM sys.foreign_keys f
             JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id
             JOIN sys.tables t ON t.object_id = f.parent_object_id
             JOIN sys.schemas s ON s.schema_id = t.schema_id
             JOIN sys.columns c ON c.object_id = t.object_id AND c.column_id = k.parent_column_id
             JOIN sys.tables rt ON rt.object_id = f.referenced_object_id
             JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
             JOIN sys.columns rc ON rc.object_id = rt.object_id AND rc.column_id = k.referenced_column_id
            WHERE s.name = ${tsqlLiteral(schema)} OR rs.name = ${tsqlLiteral(schema)} ORDER BY t.name, f.name, k.constraint_column_id`,
        ),
      ]);
      for (const r of pks) {
        const key = primary.get(String(r.tname)) ?? { name: String(r.name), columns: [] };
        key.columns.push(String(r.col));
        primary.set(String(r.tname), key);
      }
      for (const r of fks) {
        const fk: ForeignKey = foreign.get(String(r.id)) ?? {
          name: String(r.name),
          table: String(r.tname),
          columns: [],
          refSchema: String(r.rschema),
          refTable: String(r.rtable),
          refColumns: [],
          onUpdate: String(r.on_update).replaceAll("_", " "),
          onDelete: String(r.on_delete).replaceAll("_", " "),
        };
        fk.columns.push(String(r.col));
        fk.refColumns.push(String(r.rcol));
        foreign.set(String(r.id), fk);
      }
    } catch (error) {
      log.silent(`read the keys of ${schema}`, error);
    }
    return { primary, foreign: [...foreign.values()] };
  }

  async table(id: string, schema: string, table: string): Promise<TableDetails> {
    const at = `TABLE_SCHEMA = ${tsqlLiteral(schema)} AND TABLE_NAME = ${tsqlLiteral(table)}`;
    const [columns, [info], keys] = await Promise.all([
      this.existingColumns(id, schema, table),
      this.query(id, `SELECT TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES WHERE ${at}`),
      this.keys(id, schema),
    ]);
    const primary = keys.primary.get(table);
    for (const c of columns) if (primary?.columns.includes(c.name)) c.key = "PRI";
    const base = summary(table, info?.type);
    let ddl = tableDdl(schema, table, columns, primary);
    if (base.type === "view") {
      const [view] = await this.query(id, `SELECT OBJECT_DEFINITION(OBJECT_ID(${tsqlLiteral(`${bracket(schema)}.${bracket(table)}`)})) AS ddl`);
      ddl = String(view?.ddl ?? "-- This sign-in may not read the view's definition.");
    }
    return {
      ...base,
      schema,
      columns,
      indexes: primary ? [{ name: primary.name, unique: true, columns: primary.columns, type: "NOT ENFORCED" }] : [],
      foreignKeys: keys.foreign.filter((f) => f.table === table),
      referencedBy: keys.foreign.filter((f) => f.refTable === table && f.refSchema === schema),
      primaryKey: primary?.columns ?? [],
      ddl,
    };
  }

  async relations(id: string, schema: string): Promise<Relations> {
    const [tables, columns, keys] = await Promise.all([this.tables(id, schema), this.columnRows(id, schema), this.keys(id, schema)]);
    return {
      schema,
      tables: tables.map((t) => ({
        name: t.name,
        type: t.type,
        columns: columns
          .filter((c) => c.table === t.name)
          .map(({ column: c }) => ({ name: c.name, type: c.type, nullable: c.nullable, key: keys.primary.get(t.name)?.columns.includes(c.name) ? "PRI" : "" })),
      })),
      foreignKeys: keys.foreign,
    };
  }

  // Queries -----------------------------------------------------------------------------

  /**
   * Runs a script statement by statement. `database` is ignored: T-SQL has no way to change the
   * default schema, so tables outside dbo are written schema.table. A DECLARE also applies to the
   * statements after it.
   */
  async run(id: string, script: string, options: QueryOptions): Promise<QueryResult> {
    const statements = splitTsql(script);
    if (!statements.length) throw new DbError("Nothing to run", { code: "empty" });
    if (statements.some((s) => !isReadOnlyTsql(s.sql))) throw readOnly();
    const started = performance.now();
    const run: Run = { stopped: false };
    if (options.runId) this.running.set(options.runId, run);
    try {
      return await this.withSession(
        id,
        async (session) => {
          const results: ResultSet[] = [];
          let declared = "";
          for (const statement of statements) {
            try {
              if (run.stopped) throw stopped();
              const sets = await exec(session, declared + statement.sql, { maxRows: options.maxRows, timeoutMs: options.timeoutMs });
              if (sets.length) results.push(...sets);
              else declared += `${statement.sql};\n`;
            } catch (error) {
              throw Object.assign(requestError(error), { statementOffset: statement.offset, partial: results });
            }
          }
          return { results, durationMs: Math.round(performance.now() - started) };
        },
        run,
      );
    } finally {
      if (options.runId) this.running.delete(options.runId);
    }
  }

  cancel(runId: string): boolean {
    const run = this.running.get(runId);
    if (!run) return false;
    stop(run);
    return true;
  }

  // Table data --------------------------------------------------------------------------

  async rows(id: string, schema: string, table: string, q: RowsQuery): Promise<RowsPage> {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 1000);
    const offset = Math.max(q.offset ?? 0, 0);
    const columns = await this.existingColumns(id, schema, table);
    if (q.orderBy && !columns.some((c) => c.name === q.orderBy)) throw new DbError(`Unknown column ${q.orderBy}`);
    const from = `${bracket(schema)}.${bracket(table)}${where(columns, q.filters)}`;
    const order = q.orderBy ? ` ORDER BY ${bracket(q.orderBy)} ${q.orderDir === "desc" ? "DESC" : "ASC"}` : "";
    const page = (what: string) =>
      offset ? `SELECT ${what} FROM ${from}${order || " ORDER BY (SELECT NULL)"} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY` : `SELECT TOP (${limit}) ${what} FROM ${from}${order}`;
    // The driver reads decimals as floating point, which has 15 to 17 digits: longer ones come as text.
    const long = (c: ColumnInfo) => Number(/^(?:decimal|numeric)\((\d+)/i.exec(c.type)?.[1] ?? 0) > 15;
    const exact = columns.some(long) ? columns.map((c) => (long(c) ? `CAST(${bracket(c.name)} AS varchar(50)) AS ${bracket(c.name)}` : bracket(c.name))).join(", ") : "*";
    const [set] = await this.withSession(id, (s) => exec(s, page(exact), { maxRows: limit }));
    const rows = set?.rows ?? [];
    const total = rows.length < limit && (rows.length > 0 || offset === 0) ? offset + rows.length : null;
    const byName = new Map(columns.map((c) => [c.name, c]));
    return {
      fields: (set?.fields ?? []).map((f) => ({ name: f.name, type: byName.has(f.name) ? byName.get(f.name)!.type.replace(/\(.*/, "") : f.type, nullable: byName.get(f.name)?.nullable ?? true })),
      rows,
      total,
      countLater: total == null,
      primaryKey: [],
      sql: page("*"),
    };
  }

  async count(id: string, schema: string, table: string, q: RowsQuery, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<number | null> {
    const run: Run = { stopped: Boolean(options.signal?.aborted) };
    const onAbort = () => stop(run);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const columns = await this.existingColumns(id, schema, table);
      const sql = `SELECT COUNT_BIG(*) AS n FROM ${bracket(schema)}.${bracket(table)}${where(columns, q.filters)}`;
      const [set] = await this.withSession(id, (s) => exec(s, sql, { maxRows: 1, timeoutMs: options.timeoutMs }), run);
      const n = set?.rows?.[0]?.[0];
      return n == null ? null : Number(n);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }
}

// Requests --------------------------------------------------------------------------------

/** Runs one batch. Once `maxRows` is passed the server is told to stop, so a big table is never read whole. */
async function exec(session: Session, sql: string, options: { maxRows: number; timeoutMs?: number }): Promise<ResultSet[]> {
  const { Request } = await import("tedious");
  const sets: (ResultSet & { fields: NonNullable<ResultSet["fields"]>; rows: unknown[][] })[] = [];
  let full = false;
  await new Promise<void>((resolve, reject) => {
    const request = new Request(sql, (error) => (error && !(full && (error as { code?: string }).code === "ECANCEL") ? reject(error) : resolve()));
    request.setTimeout(options.timeoutMs ?? READ_MS);
    request.on("columnMetadata", (columns) => {
      if (!full) sets.push({ fields: (columns as ColumnMetadata[]).map((c) => ({ name: c.colName, type: typeName(c) })), rows: [], truncated: false });
    });
    request.on("row", (cells: { value: unknown; metadata: ColumnMetadata }[]) => {
      const set = sets.at(-1);
      if (full || !set) return;
      if (set.rows.length >= options.maxRows) {
        full = set.truncated = true;
        session.tds.cancel();
        return;
      }
      set.rows.push(cells.map((c) => cellValue(c.value, typeName(c.metadata))));
    });
    session.tds.execSqlBatch(request);
  });
  return sets;
}

/** Rows as objects, for DBober's own catalog queries. */
async function read(session: Session, sql: string): Promise<Record<string, unknown>[]> {
  const [set] = await exec(session, sql, { maxRows: 200_000 });
  return (set?.rows ?? []).map((r) => Object.fromEntries(set!.fields!.map((f, i) => [f.name, r[i]])));
}

function stop(run: Run) {
  run.stopped = true;
  run.session?.tds.cancel();
}

function close(session: Session) {
  session.dead = true;
  clearTimeout(session.idleTimer);
  session.tds.close();
}

// SQL ---------------------------------------------------------------------------------------

function notSystem(column: string): string {
  return `${column} NOT IN (${SYSTEM_SCHEMAS.map(tsqlLiteral).join(", ")})`;
}

function where(columns: ColumnInfo[], filters: RowsQuery["filters"]): string {
  if (!filters?.length) return "";
  const parts = filters.map((f) => {
    const column = columns.find((c) => c.name === f.column);
    if (!column) throw new DbError(`Unknown column ${f.column}`);
    const name = bracket(f.column);
    const value = tsqlLiteral(f.value ?? "");
    const text = TEXT.test(column.type);
    switch (f.op) {
      case "is null":
      case "is not null":
        return `${name} ${f.op.toUpperCase()}`;
      case "=":
      case "!=":
      case "<":
      case ">":
      case "<=":
      case ">=":
        // A value that is no number or date matches nothing, instead of failing the query.
        return `${name} ${f.op} ${text ? value : `TRY_CAST(${value} AS ${column.type})`}`;
      case "like":
      case "not like":
        return `${text ? name : `CAST(${name} AS varchar(8000))`} ${f.op.toUpperCase()} ${value}`;
      default:
        throw new DbError(`Unknown filter ${String(f.op)}`);
    }
  });
  return ` WHERE ${parts.join(" AND ")}`;
}

function summary(name: string, type: unknown): TableSummary {
  return { name, type: type === "VIEW" ? "view" : "table", engine: "Fabric", rows: null, dataBytes: null, comment: "" };
}

function columnType(r: Record<string, unknown>): string {
  const type = String(r.type);
  if (r.len != null && /char|binary/i.test(type)) return `${type}(${Number(r.len) === -1 ? "max" : r.len})`;
  if (/^(decimal|numeric)$/i.test(type)) return `${type}(${r.prec},${r.scale})`;
  if (/^(datetime2|time|datetimeoffset)$/i.test(type) && r.dprec != null) return `${type}(${r.dprec})`;
  return type;
}

function tableDdl(schema: string, table: string, columns: ColumnInfo[], primary?: { name: string; columns: string[] }): string {
  const name = `${bracket(schema)}.${bracket(table)}`;
  const lines = columns.map((c) => `  ${bracket(c.name)} ${c.type} ${c.nullable ? "NULL" : "NOT NULL"}`);
  const key = primary ? `\n\nALTER TABLE ${name} ADD CONSTRAINT ${bracket(primary.name)}\n  PRIMARY KEY NONCLUSTERED (${primary.columns.map(bracket).join(", ")}) NOT ENFORCED;` : "";
  return `-- Put together by DBober from the table's columns.\nCREATE TABLE ${name} (\n${lines.join(",\n")}\n);${key}`;
}

// Values --------------------------------------------------------------------------------------

/** The driver's type names (IntN, DateTime2, ...) as SQL names. */
function typeName(c: ColumnMetadata): string {
  const name = c.type.name;
  const bytes = c.dataLength;
  switch (name) {
    case "IntN":
      return bytes === 1 ? "tinyint" : bytes === 2 ? "smallint" : bytes === 8 ? "bigint" : "int";
    case "FloatN":
      return bytes === 4 ? "real" : "float";
    case "BitN":
      return "bit";
    case "DateTimeN":
      return bytes === 4 ? "smalldatetime" : "datetime";
    case "MoneyN":
      return bytes === 4 ? "smallmoney" : "money";
    case "DecimalN":
    case "NumericN":
      return "decimal";
    default:
      return name.toLowerCase();
  }
}

/** Dates as text in the form the other engines use. The driver gives UTC dates, with the digits below a millisecond apart. */
function cellValue(value: unknown, type: string): unknown {
  if (!(value instanceof Date)) return toJsonValue(value);
  const iso = value.toISOString();
  if (type === "date") return iso.slice(0, 10);
  const below = Math.round(((value as Date & { nanosecondsDelta?: number }).nanosecondsDelta ?? 0) * 1e7);
  const fraction = `${iso.slice(20, 23)}${String(below).padStart(4, "0")}`.replace(/0+$/, "");
  const time = `${iso.slice(11, 19)}${fraction ? `.${fraction}` : ""}`;
  if (type === "time") return time;
  return `${iso.slice(0, 10)} ${time}${type === "datetimeoffset" ? " +00:00" : ""}`;
}

// Errors --------------------------------------------------------------------------------------

function stopped() {
  return new DbError("The query was stopped.", { code: "stopped" });
}

function readOnly() {
  return new DbError("Fabric SQL connections are read-only in DBober: only SELECT, WITH and DECLARE run here.", { code: "read_only", status: 403 });
}

function requestError(error: unknown): DbError {
  if (error instanceof DbError) return error;
  const e = error as { message?: string; code?: string; number?: number };
  if (e.code === "ECANCEL") return stopped();
  if (e.code === "ETIMEOUT") return new DbError("The query ran past its time limit and was stopped.", { code: "timeout", cause: error });
  return new DbError(e.message || String(error), { code: e.number ? String(e.number) : e.code, cause: error });
}

function connectError(error: unknown, conn: Pick<ConnectionInput, "host" | "port">, options: FabricOptions): DbError {
  const e = error as { message?: string; code?: string };
  const message = e.message || String(error);
  let hint = "";
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) hint = " Check the server name.";
  else if (e.code === "ETIMEOUT" || e.code === "ESOCKET") hint = ` Fabric answers on TCP port ${conn.port}, which a firewall or VPN may block.`;
  else if (e.code === "ELOGIN") hint = ` Check that the database "${options.database}" exists there and that this sign-in can open it in Fabric.`;
  return new DbError(`Could not connect to Fabric: ${message}${/[.!?]$/.test(message) ? "" : "."}${hint}`, { code: e.code, status: e.code === "ELOGIN" ? 400 : 502, cause: error });
}

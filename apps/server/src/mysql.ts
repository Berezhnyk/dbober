import mysql, { type SqlValue, type FieldPacket, type Pool, type PoolConnection, type PoolOptions } from "mysql2/promise";
import { log } from "./log.ts";
import { isReadOnly, qualified, quoteId, returnsRows, splitStatements, withRowLimit } from "./sql.ts";
import type { Store } from "./store.ts";
import type {
  ColumnDraft,
  ColumnInfo,
  Connection,
  ConnectionInput,
  ConnectionTestResult,
  ForeignKey,
  IndexInfo,
  QueryError,
  QueryResult,
  Relations,
  ResultField,
  ResultSet,
  RowChange,
  RowsPage,
  RowsQuery,
  StructureChange,
  TableDetails,
  TableSummary,
} from "./types.ts";

type Row = Record<string, unknown>;

export class DbError extends Error {
  readonly code?: string;
  readonly sqlState?: string;
  readonly status: number;
  /** With code "protected": what the query may not use. */
  readonly protectedTargets?: string[];
  constructor(message: string, options: { code?: string; sqlState?: string; status?: number; protectedTargets?: string[]; /** The error this one explains, for the log. */ cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = options.code;
    this.sqlState = options.sqlState;
    this.status = options.status ?? 400;
    this.protectedTargets = options.protectedTargets;
  }
}

export interface QueryOptions {
  database?: string | null;
  /** Max rows per result set. */
  maxRows: number;
  /** Reject anything but reads, and run in a READ ONLY session. */
  readOnly?: boolean;
  timeoutMs?: number;
  /** Lets the caller cancel the query by id. */
  runId?: string;
  /** Stops the query when aborted. The call rejects right away, without waiting for the engine. */
  signal?: AbortSignal;
  /** Set for agents and reports on a connection with protected data, or with a sign-in of their own. */
  guard?: QueryGuard;
}

/** How the engine helps to keep protected data out. See guarded.ts. */
export interface QueryGuard {
  /** MySQL: use the agents' own sign-in. */
  agentSignIn?: boolean;
  /** MySQL: read quotes the way the guard read them, whatever the server's sql_mode says. */
  plainQuotes?: boolean;
  /** DuckDB: safe versions of protected tables, as temporary views. */
  setup?: string[];
  /** DuckDB: checks its own parse of the query. */
  checkTree?: (tree: unknown, tables: { schema: string; name: string }[]) => void;
}

const SYSTEM_SCHEMAS = new Set(["information_schema", "mysql", "performance_schema", "sys"]);

/** Opens and caches a pool per saved connection, and runs everything DBober does against MySQL. */
export class MySqlService {
  private readonly pools = new Map<string, Pool>();
  /** In a container, a refused "localhost" gets a hint about host.docker.internal. */
  inDocker = false;
  private readonly running = new Map<string, { connectionId: string; threadId: number; agent: boolean }>();
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  // Pools ---------------------------------------------------------------------

  private options(conn: Pick<ConnectionInput, "host" | "port" | "user" | "database" | "ssl">, password?: string): PoolOptions {
    return {
      host: conn.host,
      port: conn.port,
      user: conn.user,
      password,
      database: conn.database || undefined,
      ssl: conn.ssl?.enabled ? { rejectUnauthorized: conn.ssl.rejectUnauthorized ?? true, ca: conn.ssl.ca || undefined } : undefined,
      allowPublicKeyRetrieval: Boolean(conn.ssl?.allowPublicKeyRetrieval),
      connectionLimit: 6,
      maxIdle: 2,
      idleTimeout: 60_000,
      connectTimeout: 10_000,
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      multipleStatements: false,
      enableKeepAlive: true,
      charset: "utf8mb4",
    };
  }

  private withHostHint(error: DbError, host: string | undefined): DbError {
    const hint = dockerHostHint(error, host, this.inDocker);
    return hint ? new DbError(`${error.message}. ${hint}`, { code: error.code, sqlState: error.sqlState, status: error.status }) : error;
  }

  connection(id: string): Connection {
    const conn = this.store.getConnection(id);
    if (!conn) throw new DbError("Connection not found", { status: 404, code: "not_found" });
    return conn;
  }

  /** `agent`: the pool of the agents' own sign-in, where the connection has one. */
  pool(id: string, agent = false): Pool {
    const signIn = agent ? this.store.getAgentSignIn(id) : undefined;
    const key = signIn ? `${id}#agent` : id;
    let pool = this.pools.get(key);
    if (!pool) {
      const conn = this.connection(id);
      if (conn.kind !== "mysql") throw new DbError(`"${conn.name}" is ${conn.kind === "delta" ? "a Delta Lake" : conn.kind === "fabric" ? "a Fabric SQL" : "an Azure Storage"} connection, not MySQL.`, { code: "wrong_kind" });
      pool = mysql.createPool(signIn ? this.options({ ...conn, user: signIn.user }, signIn.password) : this.options(conn, this.store.getPassword(id)));
      this.pools.set(key, pool);
    }
    return pool;
  }

  /** Closes a connection's pool, e.g. after it was edited or deleted. */
  async forget(id: string) {
    const pools = [id, `${id}#agent`].map((key) => {
      const pool = this.pools.get(key);
      this.pools.delete(key);
      return pool;
    });
    await Promise.all(pools.map((pool) => pool?.end().catch(() => {})));
  }

  async closeAll() {
    await Promise.all([...this.pools.keys()].map((id) => this.forget(id)));
  }

  /** Tries a connection without saving it. A missing password falls back to the saved one. */
  async test(input: ConnectionInput, savedId?: string): Promise<ConnectionTestResult> {
    const password = input.password ?? (savedId ? this.store.getPassword(savedId) : undefined);
    const started = performance.now();
    let conn: mysql.Connection | undefined;
    try {
      const { connectionLimit, maxIdle, idleTimeout, ...options } = this.options(input, password);
      void connectionLimit, maxIdle, idleTimeout;
      conn = await mysql.createConnection(options);
      const [rows] = await conn.query<mysql.RowDataPacket[]>("SELECT VERSION() AS version");
      const version = String(rows[0]?.version ?? "");
      const latencyMs = Math.round(performance.now() - started);
      return { version, latencyMs, summary: `Connected to MySQL ${version} in ${latencyMs} ms.` };
    } catch (error) {
      throw this.withHostHint(toDbError(error), input.host);
    } finally {
      await conn?.end().catch(() => {});
    }
  }

  private async withConnection<T>(id: string, database: string | null | undefined, fn: (c: PoolConnection) => Promise<T>, agent = false): Promise<T> {
    let c: PoolConnection;
    try {
      c = await this.pool(id, agent).getConnection();
    } catch (error) {
      if (agent && this.store.getAgentSignIn(id)) throw new DbError(`The sign-in for agents and reports did not work: ${toDbError(error).message.replace(/\.+$/, "")}. The person can fix it in Protected data.`, { code: toDbError(error).code, cause: error });
      const e = this.withHostHint(toDbError(error), this.store.getConnection(id)?.host);
      throw missingPasswordHint(e, this.store.getConnection(id)?.hasPassword);
    }
    try {
      if (database) await c.query(`USE ${quoteId(database)}`);
      return await fn(c);
    } catch (error) {
      throw toDbError(error);
    } finally {
      c.release();
    }
  }

  // Schema --------------------------------------------------------------------

  async databases(id: string, includeSystem = false): Promise<string[]> {
    return this.withConnection(id, null, async (c) => {
      const [rows] = await c.query<mysql.RowDataPacket[]>("SHOW DATABASES");
      return rows.map((r) => String(Object.values(r)[0])).filter((name) => includeSystem || !SYSTEM_SCHEMAS.has(name));
    });
  }

  async tables(id: string, schema: string): Promise<TableSummary[]> {
    return this.withConnection(id, null, async (c) => {
      // MySQL 8 caches table statistics for a day by default; fresh row estimates are worth the small cost.
      await c.query("SET SESSION information_schema_stats_expiry = 0").catch(() => {});
      const [rows] = await c.query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rows_estimate,
                DATA_LENGTH AS data_bytes, TABLE_COMMENT AS comment
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
        [schema],
      );
      return rows.map(toSummary);
    });
  }

  async columns(id: string, schema: string, table: string): Promise<ColumnInfo[]> {
    return this.withConnection(id, null, (c) => this.columnsOn(c, schema, table));
  }

  private async columnsOn(c: PoolConnection, schema: string, table: string): Promise<ColumnInfo[]> {
    const [rows] = await c.query<mysql.RowDataPacket[]>(
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
              COLUMN_KEY AS col_key, EXTRA AS extra, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [schema, table],
    );
    return rows.map((r) => ({
      name: String(r.name),
      type: String(r.type),
      nullable: r.nullable === "YES",
      default: r.dflt == null ? null : String(r.dflt),
      key: (String(r.col_key ?? "") as ColumnInfo["key"]) || "",
      extra: String(r.extra ?? ""),
      comment: String(r.comment ?? ""),
      position: Number(r.pos),
    }));
  }

  private async foreignKeysOn(c: PoolConnection, schema: string, where: "table" | "referenced" | "schema", table?: string): Promise<ForeignKey[]> {
    const filter =
      where === "table"
        ? "k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ?"
        : where === "referenced"
          ? "k.REFERENCED_TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME = ?"
          : "k.TABLE_SCHEMA = ?";
    const params = where === "schema" ? [schema] : [schema, table];
    const [rows] = await c.query<mysql.RowDataPacket[]>(
      `SELECT k.CONSTRAINT_NAME AS name, k.TABLE_SCHEMA AS tschema, k.TABLE_NAME AS tname, k.COLUMN_NAME AS col,
              k.REFERENCED_TABLE_SCHEMA AS rschema, k.REFERENCED_TABLE_NAME AS rtable, k.REFERENCED_COLUMN_NAME AS rcol,
              r.UPDATE_RULE AS on_update, r.DELETE_RULE AS on_delete
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
        WHERE ${filter} AND k.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      params,
    );
    const byName = new Map<string, ForeignKey>();
    for (const r of rows) {
      const key = `${r.tschema}.${r.tname}.${r.name}`;
      let fk = byName.get(key);
      if (!fk) {
        fk = {
          name: String(r.name),
          table: String(r.tname),
          columns: [],
          refSchema: String(r.rschema),
          refTable: String(r.rtable),
          refColumns: [],
          onUpdate: String(r.on_update),
          onDelete: String(r.on_delete),
        };
        byName.set(key, fk);
      }
      fk.columns.push(String(r.col));
      fk.refColumns.push(String(r.rcol));
    }
    return [...byName.values()];
  }

  async table(id: string, schema: string, table: string): Promise<TableDetails> {
    return this.withConnection(id, null, async (c) => {
      const [summaryRows] = await c.query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rows_estimate,
                DATA_LENGTH AS data_bytes, TABLE_COMMENT AS comment
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
        [schema, table],
      );
      if (!summaryRows[0]) throw new DbError(`Table ${schema}.${table} not found`, { status: 404, code: "not_found" });
      const summary = toSummary(summaryRows[0]);
      const columns = await this.columnsOn(c, schema, table);
      const [indexRows] = await c.query<mysql.RowDataPacket[]>(
        `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col, INDEX_TYPE AS type
           FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        [schema, table],
      );
      const indexes = new Map<string, IndexInfo>();
      for (const r of indexRows) {
        const name = String(r.name);
        const index = indexes.get(name) ?? { name, unique: Number(r.non_unique) === 0, columns: [], type: String(r.type) };
        index.columns.push(String(r.col ?? "(expression)"));
        indexes.set(name, index);
      }
      const foreignKeys = await this.foreignKeysOn(c, schema, "table", table);
      const referencedBy = await this.foreignKeysOn(c, schema, "referenced", table);
      const [ddlRows] = await c.query<mysql.RowDataPacket[]>(
        `SHOW CREATE ${summary.type === "view" ? "VIEW" : "TABLE"} ${qualified(schema, table)}`,
      );
      const ddlRow: Row = ddlRows[0] ?? {};
      const ddl = String(ddlRow["Create Table"] ?? ddlRow["Create View"] ?? "");
      return {
        ...summary,
        schema,
        columns,
        indexes: [...indexes.values()],
        foreignKeys,
        referencedBy,
        primaryKey: indexes.get("PRIMARY")?.columns ?? [],
        ddl,
      };
    });
  }

  async relations(id: string, schema: string): Promise<Relations> {
    return this.withConnection(id, null, async (c) => {
      const [tableRows] = await c.query<mysql.RowDataPacket[]>(
        "SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
        [schema],
      );
      const [colRows] = await c.query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME AS tname, COLUMN_NAME AS name, COLUMN_TYPE AS type, COLUMN_KEY AS col_key, IS_NULLABLE AS nullable
           FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        [schema],
      );
      const byTable = new Map<string, Relations["tables"][number]>();
      for (const r of tableRows) {
        byTable.set(String(r.name), { name: String(r.name), type: r.type === "VIEW" ? "view" : "table", columns: [] });
      }
      for (const r of colRows) {
        byTable.get(String(r.tname))?.columns.push({
          name: String(r.name),
          type: String(r.type),
          key: (String(r.col_key ?? "") as ColumnInfo["key"]) || "",
          nullable: r.nullable === "YES",
        });
      }
      return { schema, tables: [...byTable.values()], foreignKeys: await this.foreignKeysOn(c, schema, "schema") };
    });
  }

  // Queries -------------------------------------------------------------------

  /** Runs a script statement by statement on one session. Stops at the first error. */
  async run(id: string, script: string, options: QueryOptions): Promise<QueryResult> {
    const conn = this.connection(id);
    const readOnly = options.readOnly || conn.readOnly;
    const statements = splitStatements(script);
    if (statements.length === 0) throw new DbError("Nothing to run", { code: "empty" });
    if (readOnly) {
      const write = statements.find((s) => !isReadOnly(s.sql));
      if (write) {
        throw new DbError(
          conn.readOnly
            ? `"${conn.name}" is a read-only connection, so only reads can run on it.`
            : "Only read-only statements are allowed here.",
          { code: "read_only", status: 403 },
        );
      }
    }
    const started = performance.now();
    const agent = Boolean(options.guard?.agentSignIn);
    return this.withConnection(id, options.database, async (c) => {
      const threadId = c.threadId;
      if (options.runId && threadId != null) this.running.set(options.runId, { connectionId: id, threadId, agent });
      let sqlMode: string | undefined;
      if (options.guard?.plainQuotes) {
        const [rows] = await c.query<mysql.RowDataPacket[]>("SELECT @@SESSION.sql_mode AS mode");
        const mode = String(rows[0]?.mode ?? "");
        const plain = mode.split(",").filter((m) => !["ANSI", "ANSI_QUOTES", "NO_BACKSLASH_ESCAPES"].includes(m));
        if (plain.join(",") !== mode) {
          await c.query("SET SESSION sql_mode = ?", [plain.join(",")]);
          sqlMode = mode;
        }
      }
      if (readOnly) await c.query("SET SESSION TRANSACTION READ ONLY");
      if (options.timeoutMs) await c.query(`SET SESSION max_execution_time = ${Math.max(0, Math.floor(options.timeoutMs))}`);
      const results: ResultSet[] = [];
      try {
        for (const statement of statements) {
          const sql = withRowLimit(statement.sql, options.maxRows + 1);
          try {
            if (returnsRows(statement.sql)) {
              const [rows, fields] = await c.query({ sql, rowsAsArray: true, timeout: options.timeoutMs });
              results.push(toResultSet(rows as unknown[][], fields as FieldPacket[], options.maxRows));
            } else {
              const [header] = await c.query({ sql, timeout: options.timeoutMs });
              results.push(toWriteResult(header));
            }
          } catch (error) {
            const e = toDbError(error);
            (e as DbError & { statementOffset?: number }).statementOffset = statement.offset;
            (e as DbError & { partial?: ResultSet[] }).partial = results;
            throw e;
          }
        }
      } finally {
        if (options.runId) this.running.delete(options.runId);
        if (readOnly) await c.query("SET SESSION TRANSACTION READ WRITE").catch(() => {});
        if (options.timeoutMs) await c.query("SET SESSION max_execution_time = 0").catch(() => {});
        if (sqlMode !== undefined) await c.query("SET SESSION sql_mode = ?", [sqlMode]).catch(() => {});
      }
      return { results, durationMs: Math.round(performance.now() - started) };
    }, agent);
  }

  /** Stops a running query with KILL QUERY on another session. */
  async cancel(runId: string): Promise<boolean> {
    const run = this.running.get(runId);
    if (!run) return false;
    await this.withConnection(run.connectionId, null, (c) => c.query(`KILL QUERY ${Number(run.threadId)}`), run.agent);
    return true;
  }

  // Table data ------------------------------------------------------------------

  /**
   * A page of a table, as soon as its rows are there. InnoDB keeps no row count, so counting reads
   * a whole index: unless this page ends the table, the total is null with `countLater` set, and
   * countRows() finds it out.
   */
  async rows(id: string, schema: string, table: string, q: RowsQuery): Promise<RowsPage> {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 1000);
    const offset = Math.max(q.offset ?? 0, 0);
    return this.withConnection(id, null, async (c) => {
      const columns = await this.columnsOn(c, schema, table);
      if (columns.length === 0) throw new DbError(`Table ${schema}.${table} not found`, { status: 404, code: "not_found" });
      const { whereSql, params } = filterSql(columns, q.filters);
      let order = "";
      if (q.orderBy) {
        if (!columns.some((col) => col.name === q.orderBy)) throw new DbError(`Unknown column ${q.orderBy}`);
        order = ` ORDER BY ${quoteId(q.orderBy)} ${q.orderDir === "desc" ? "DESC" : "ASC"}`;
      }
      const from = qualified(schema, table);
      const sql = `SELECT * FROM ${from}${whereSql}${order} LIMIT ${limit} OFFSET ${offset}`;
      const [rows, fields] = await c.query({ sql, values: params, rowsAsArray: true });
      const loaded = (rows as unknown[][]).length;
      // A page that is not full ends the table (or the filter's matches), so the total is known.
      const total = loaded < limit && (loaded > 0 || offset === 0) ? offset + loaded : null;
      const primaryKey = columns.filter((col) => col.key === "PRI").map((col) => col.name);
      return {
        fields: (fields as FieldPacket[]).map((f) => {
          const column = columns.find((col) => col.name === f.name);
          return { ...toField(f), nullable: column ? column.nullable : true };
        }),
        rows: (rows as unknown[][]).map((r) => r.map(toJsonValue)),
        total,
        countLater: total == null,
        primaryKey,
        sql: mysql.format(sql, params as SqlValue[]),
      };
    });
  }

  /** Counts a table's rows, with filters. Stops in MySQL too when the signal aborts or the time is up. */
  async countRows(id: string, schema: string, table: string, q: RowsQuery, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<number | null> {
    const { timeoutMs, signal } = options;
    return this.withConnection(id, null, async (c) => {
      const columns = await this.columnsOn(c, schema, table);
      if (columns.length === 0) throw new DbError(`Table ${schema}.${table} not found`, { status: 404, code: "not_found" });
      const { whereSql, params } = filterSql(columns, q.filters);
      if (signal?.aborted) throw new DbError("The count was stopped.", { code: "stopped" });
      let killing: Promise<void> | undefined;
      const stop = () => {
        killing ??= this.killQuery(id, c.threadId).catch((error: unknown) => log.silent(`stop the count of ${schema}.${table}`, error));
      };
      const timer = timeoutMs ? setTimeout(stop, timeoutMs) : undefined;
      signal?.addEventListener("abort", stop, { once: true });
      try {
        const [rows] = await c.query<mysql.RowDataPacket[]>({ sql: `SELECT COUNT(*) AS n FROM ${qualified(schema, table)}${whereSql}`, values: params });
        return rows[0] ? Number(rows[0].n) : null;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        // A late kill must not hit whatever this connection runs next.
        await killing;
      }
    });
  }

  /** KILL QUERY on a connection of its own, so it works while the pool is busy. */
  private async killQuery(id: string, threadId: number | null) {
    if (threadId == null) return;
    const { connectionLimit, maxIdle, idleTimeout, ...options } = this.options(this.connection(id), this.store.getPassword(id));
    void connectionLimit, maxIdle, idleTimeout;
    const c = await mysql.createConnection(options);
    try {
      await c.query(`KILL QUERY ${Number(threadId)}`);
    } finally {
      await c.end().catch(() => {});
    }
  }

  /** The SQL for a set of row changes, as it will run. */
  async rowChangesSql(id: string, schema: string, table: string, changes: RowChange[]): Promise<string[]> {
    const columns = await this.columns(id, schema, table);
    if (columns.length === 0) throw new DbError(`Table ${schema}.${table} not found`, { status: 404, code: "not_found" });
    const names = new Set(columns.map((c) => c.name));
    const hasPk = columns.some((c) => c.key === "PRI");
    const check = (obj: Record<string, unknown>) => {
      for (const key of Object.keys(obj)) if (!names.has(key)) throw new DbError(`Unknown column ${key}`);
    };
    const from = qualified(schema, table);
    const whereFor = (key: Record<string, unknown>) => {
      const keys = Object.keys(key);
      if (keys.length === 0) throw new DbError("A row change needs the row's key");
      return mysql.format(` WHERE ${keys.map((k) => `${quoteId(k)} <=> ?`).join(" AND ")}`, keys.map((k) => key[k] as SqlValue));
    };
    return changes.map((change) => {
      if (change.kind === "insert") {
        check(change.values);
        const keys = Object.keys(change.values);
        if (keys.length === 0) return `INSERT INTO ${from} () VALUES ()`;
        return mysql.format(
          `INSERT INTO ${from} (${keys.map(quoteId).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
          keys.map((k) => change.values[k] as SqlValue),
        );
      }
      check(change.key);
      if (change.kind === "update") {
        check(change.values);
        const keys = Object.keys(change.values);
        if (keys.length === 0) throw new DbError("Nothing to update");
        const set = mysql.format(keys.map((k) => `${quoteId(k)} = ?`).join(", "), keys.map((k) => change.values[k] as SqlValue));
        return `UPDATE ${from} SET ${set}${whereFor(change.key)}${hasPk ? "" : " LIMIT 1"}`;
      }
      return `DELETE FROM ${from}${whereFor(change.key)}${hasPk ? "" : " LIMIT 1"}`;
    });
  }

  /** Applies row changes in one transaction. */
  async applyRowChanges(id: string, schema: string, table: string, changes: RowChange[]): Promise<{ statements: string[]; affectedRows: number }> {
    const conn = this.connection(id);
    if (conn.readOnly) throw new DbError(`"${conn.name}" is a read-only connection.`, { code: "read_only", status: 403 });
    const statements = await this.rowChangesSql(id, schema, table, changes);
    return this.executeInTransaction(id, schema, statements);
  }

  async executeInTransaction(id: string, schema: string | null, statements: string[]) {
    return this.withConnection(id, schema, async (c) => {
      let affectedRows = 0;
      await c.beginTransaction();
      try {
        for (const sql of statements) {
          const [header] = await c.query(sql);
          affectedRows += Number((header as mysql.ResultSetHeader).affectedRows ?? 0);
        }
        await c.commit();
      } catch (error) {
        await c.rollback().catch(() => {});
        throw error;
      }
      return { statements, affectedRows };
    });
  }

  // Structure -----------------------------------------------------------------

  structureSql(schema: string, change: StructureChange): string {
    const t = qualified(schema, change.table);
    switch (change.kind) {
      case "createTable": {
        if (change.columns.length === 0) throw new DbError("A table needs at least one column");
        const lines = change.columns.map((col) => `  ${columnDefinition(col)}`);
        if (change.primaryKey.length) lines.push(`  PRIMARY KEY (${change.primaryKey.map(quoteId).join(", ")})`);
        let sql = `CREATE TABLE ${t} (\n${lines.join(",\n")}\n)`;
        if (change.engine) sql += ` ENGINE=${safeWord(change.engine)}`;
        if (change.comment) sql += ` COMMENT=${mysql.escape(change.comment)}`;
        return sql;
      }
      case "dropTable":
        return `DROP TABLE ${t}`;
      case "truncateTable":
        return `TRUNCATE TABLE ${t}`;
      case "renameTable":
        return `RENAME TABLE ${t} TO ${qualified(schema, change.to)}`;
      case "addColumn":
        return `ALTER TABLE ${t} ADD COLUMN ${columnDefinition(change.column)}${
          change.after === null ? " FIRST" : change.after ? ` AFTER ${quoteId(change.after)}` : ""
        }`;
      case "modifyColumn":
        return `ALTER TABLE ${t} CHANGE COLUMN ${quoteId(change.column)} ${columnDefinition(change.to)}`;
      case "dropColumn":
        return `ALTER TABLE ${t} DROP COLUMN ${quoteId(change.column)}`;
      case "addIndex":
        if (change.columns.length === 0) throw new DbError("An index needs at least one column");
        return `CREATE ${change.unique ? "UNIQUE " : ""}INDEX ${quoteId(change.name)} ON ${t} (${change.columns.map(quoteId).join(", ")})`;
      case "dropIndex":
        return change.name === "PRIMARY" ? `ALTER TABLE ${t} DROP PRIMARY KEY` : `DROP INDEX ${quoteId(change.name)} ON ${t}`;
      case "addForeignKey":
        return `ALTER TABLE ${t} ADD CONSTRAINT ${quoteId(change.name)} FOREIGN KEY (${change.columns.map(quoteId).join(", ")}) REFERENCES ${qualified(
          schema,
          change.refTable,
        )} (${change.refColumns.map(quoteId).join(", ")})${change.onDelete ? ` ON DELETE ${referentialAction(change.onDelete)}` : ""}${
          change.onUpdate ? ` ON UPDATE ${referentialAction(change.onUpdate)}` : ""
        }`;
      case "dropForeignKey":
        return `ALTER TABLE ${t} DROP FOREIGN KEY ${quoteId(change.name)}`;
    }
  }

  async applyStructure(id: string, schema: string, change: StructureChange): Promise<{ sql: string }> {
    const conn = this.connection(id);
    if (conn.readOnly) throw new DbError(`"${conn.name}" is a read-only connection.`, { code: "read_only", status: 403 });
    const sql = this.structureSql(schema, change);
    await this.withConnection(id, schema, (c) => c.query(sql));
    return { sql };
  }
}

// Helpers ---------------------------------------------------------------------

const TYPE_PATTERN = /^[A-Za-z]+( ?\(\s*\d+(\s*,\s*\d+)?\s*\)| ?\((\s*'(?:[^'\\]|\\.|'')*'\s*,?)+\))?( unsigned| zerofill| binary)*( (character set|charset) [a-z0-9_]+)?( collate [a-z0-9_]+)?$/i;

function columnDefinition(col: ColumnDraft): string {
  if (!col.name) throw new DbError("A column needs a name");
  if (!TYPE_PATTERN.test(col.type.trim())) throw new DbError(`"${col.type}" is not a column type DBober understands`);
  let sql = `${quoteId(col.name)} ${col.type.trim()} ${col.nullable ? "NULL" : "NOT NULL"}`;
  if (col.default != null && col.default !== "") {
    const d = col.default.trim();
    sql += /^(CURRENT_TIMESTAMP(\(\d?\))?|NULL|-?\d+(\.\d+)?)$/i.test(d) ? ` DEFAULT ${d}` : ` DEFAULT ${mysql.escape(col.default)}`;
  }
  if (col.autoIncrement) sql += " AUTO_INCREMENT";
  if (col.comment) sql += ` COMMENT ${mysql.escape(col.comment)}`;
  return sql;
}

function referentialAction(action: string): string {
  const a = action.toUpperCase().trim();
  if (!["RESTRICT", "CASCADE", "SET NULL", "NO ACTION", "SET DEFAULT"].includes(a)) throw new DbError(`Unknown action ${action}`);
  return a;
}

function safeWord(word: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(word)) throw new DbError(`Invalid value ${word}`);
  return word;
}

function toSummary(r: Row): TableSummary {
  return {
    name: String(r.name),
    type: r.type === "VIEW" ? "view" : "table",
    engine: r.engine == null ? null : String(r.engine),
    rows: r.rows_estimate == null ? null : Number(r.rows_estimate),
    dataBytes: r.data_bytes == null ? null : Number(r.data_bytes),
    comment: String(r.comment ?? ""),
  };
}

const TYPE_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries((mysql as unknown as { Types: Record<string, number> }).Types ?? {}).map(([name, code]) => [code, name.toLowerCase()]),
);

function toField(f: FieldPacket): ResultField {
  const field: ResultField = { name: f.name, type: TYPE_NAMES[f.columnType ?? -1] ?? "unknown" };
  if (f.orgTable) field.table = f.orgTable;
  return field;
}

/** JSON-safe cell values: binary as 0x hex (capped), JSON columns as text. */
export function toJsonValue(value: unknown): unknown {
  if (value == null) return null;
  if (Buffer.isBuffer(value)) {
    const max = 512;
    const hex = value.subarray(0, max).toString("hex");
    return `0x${hex}${value.length > max ? `… (${value.length} bytes)` : ""}`;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

function toResultSet(rows: unknown[][], fields: FieldPacket[], maxRows: number): ResultSet {
  const truncated = rows.length > maxRows;
  return {
    fields: (fields ?? []).map(toField),
    rows: (truncated ? rows.slice(0, maxRows) : rows).map((r) => r.map(toJsonValue)),
    truncated,
  };
}

function toWriteResult(header: unknown): ResultSet {
  const h = header as Partial<mysql.ResultSetHeader>;
  return { affectedRows: Number(h.affectedRows ?? 0), insertId: h.insertId ? Number(h.insertId) : undefined, info: h.info || undefined };
}

export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0"]);

/** "Access denied" for a connection with no saved password, e.g. one restored from a backup without its passphrase. */
export function missingPasswordHint(error: DbError, hasPassword: boolean | undefined): DbError {
  if (error.code !== "ER_ACCESS_DENIED_ERROR" || hasPassword !== false) return error;
  return new DbError(`${error.message}. This connection has no saved password. Edit it to add one.`, {
    code: error.code,
    sqlState: error.sqlState,
    status: error.status,
  });
}

/** The hint for "connection refused" on localhost inside Docker, or undefined. */
export function dockerHostHint(error: DbError, host: string | undefined, inDocker: boolean): string | undefined {
  if (!inDocker || error.code !== "ECONNREFUSED" || !host || !LOCAL_HOSTS.has(host.trim().toLowerCase())) return undefined;
  return "DBober runs in Docker, where localhost is DBober's own container. For a server on your machine use host.docker.internal; for another container, use its service name.";
}

/** The WHERE clause for the grid's column filters, with its parameters. */
function filterSql(columns: ColumnInfo[], filters: RowsQuery["filters"]): { whereSql: string; params: unknown[] } {
  const names = new Set(columns.map((col) => col.name));
  const where: string[] = [];
  const params: unknown[] = [];
  for (const f of filters ?? []) {
    if (!names.has(f.column)) throw new DbError(`Unknown column ${f.column}`);
    const col = quoteId(f.column);
    switch (f.op) {
      case "is null":
        where.push(`${col} IS NULL`);
        break;
      case "is not null":
        where.push(`${col} IS NOT NULL`);
        break;
      case "=":
      case "!=":
      case "<":
      case ">":
      case "<=":
      case ">=":
        where.push(`${col} ${f.op} ?`);
        params.push(f.value ?? "");
        break;
      case "like":
        where.push(`${col} LIKE ?`);
        params.push(f.value ?? "");
        break;
      case "not like":
        where.push(`${col} NOT LIKE ?`);
        params.push(f.value ?? "");
        break;
      default:
        throw new DbError(`Unknown filter ${String(f.op)}`);
    }
  }
  const whereSql = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  return { whereSql, params };
}

export function toDbError(error: unknown): DbError {
  if (error instanceof DbError) return error;
  const e = error as { message?: string; code?: string; sqlState?: string; errno?: number; sqlMessage?: string };
  const message = e.sqlMessage || e.message || String(error);
  const status = e.code === "ECONNREFUSED" || e.code === "ENOTFOUND" || e.code === "ETIMEDOUT" ? 502 : 400;
  return new DbError(message, { code: e.code, sqlState: e.sqlState, status, cause: error });
}

export function errorBody(error: DbError): QueryError & { statementOffset?: number; partial?: ResultSet[] } {
  const extra = error as DbError & { statementOffset?: number; partial?: ResultSet[] };
  return { error: error.message, code: error.code, sqlState: error.sqlState, position: extra.statementOffset, partial: extra.partial, ...(error.protectedTargets ? { protectedTargets: error.protectedTargets } : {}) };
}

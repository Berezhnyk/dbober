import { randomUUID } from "node:crypto";
import { typeOf } from "./connections/index.ts";
import type { DeltaService } from "./delta.ts";
import { FabricService } from "./fabric.ts";
import { log } from "./log.ts";
import { DbError, MySqlService, type QueryOptions } from "./mysql.ts";
import type { Store } from "./store.ts";
import type { ColumnInfo, ConnectionInput, ConnectionKind, ConnectionTestResult, QueryResult, Relations, RowChange, RowsPage, RowsQuery, TableDetails, TableSummary } from "./types.ts";

/** What an engine other than MySQL offers. All of them only read. */
export interface ReadEngine {
  test(input: ConnectionInput, savedId?: string): Promise<ConnectionTestResult>;
  databases(id: string, includeSystem?: boolean): Promise<string[]>;
  tables(id: string, schema: string): Promise<TableSummary[]>;
  columns(id: string, schema: string, table: string): Promise<ColumnInfo[]>;
  table(id: string, schema: string, table: string): Promise<TableDetails>;
  relations(id: string, schema: string): Promise<Relations>;
  run(id: string, script: string, options: QueryOptions): Promise<QueryResult>;
  /** False when the run is not one of this engine's. */
  cancel(runId: string): boolean;
  rows(id: string, schema: string, table: string, q: RowsQuery): Promise<RowsPage>;
  /** The total of a page that came with `countLater`. */
  count(id: string, schema: string, table: string, q: RowsQuery, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<number | null>;
  forget(id: string): Promise<void>;
  closeAll(): Promise<void>;
}

/**
 * The SQL connections. Everything that browses or queries tables (the API, the assistants, projects
 * and reports) talks to this, and each call goes to the engine of the connection's kind: one of
 * `engines`, or MySQL.
 */
export class SqlEngines extends MySqlService {
  readonly delta: DeltaService;
  private readonly engines: Partial<Record<ConnectionKind, ReadEngine>>;

  constructor(store: Store, delta: DeltaService, fabric = new FabricService(store)) {
    super(store);
    this.delta = delta;
    this.engines = { delta, fabric };
  }

  /** The engine of a connection that is not MySQL's. */
  private engine(id: string): ReadEngine | undefined {
    const kind = this.store.getConnection(id)?.kind;
    return kind && this.engines[kind];
  }

  override async forget(id: string) {
    await Promise.all([super.forget(id), ...Object.values(this.engines).map((e) => e.forget(id))]);
  }

  override async closeAll() {
    await Promise.all([super.closeAll(), ...Object.values(this.engines).map((e) => e.closeAll())]);
  }

  override test(input: ConnectionInput, savedId?: string): Promise<ConnectionTestResult> {
    return this.engines[input.kind ?? "mysql"]?.test(input, savedId) ?? super.test(input, savedId);
  }

  override databases(id: string, includeSystem = false): Promise<string[]> {
    return this.engine(id)?.databases(id, includeSystem) ?? super.databases(id, includeSystem);
  }

  override tables(id: string, schema: string): Promise<TableSummary[]> {
    return this.engine(id)?.tables(id, schema) ?? super.tables(id, schema);
  }

  override columns(id: string, schema: string, table: string): Promise<ColumnInfo[]> {
    return this.engine(id)?.columns(id, schema, table) ?? super.columns(id, schema, table);
  }

  override table(id: string, schema: string, table: string): Promise<TableDetails> {
    return this.engine(id)?.table(id, schema, table) ?? super.table(id, schema, table);
  }

  override relations(id: string, schema: string): Promise<Relations> {
    return this.engine(id)?.relations(id, schema) ?? super.relations(id, schema);
  }

  /** On engines other than MySQL `database` is ignored: tables are always `schema.table` (or just `table` in the default schema). */
  override run(id: string, script: string, options: QueryOptions): Promise<QueryResult> {
    if (!options.signal && !options.timeoutMs) return this.engineRun(id, script, options);
    return this.guarded(id, script, options);
  }

  private engineRun(id: string, script: string, options: QueryOptions): Promise<QueryResult> {
    return this.engine(id)?.run(id, script, options) ?? super.run(id, script, options);
  }

  /**
   * Stopping a query asks the engine to cancel it, but an engine can take its time: DuckDB only
   * checks for an interrupt between chunks, so a Delta scan stuck reading remote files ran on for
   * many minutes. Here the caller gets its answer right away when the signal aborts, and at most
   * a few seconds after the timeout; the engine finishes cancelling in the background.
   */
  private guarded(id: string, script: string, options: QueryOptions): Promise<QueryResult> {
    const runId = options.runId ?? randomUUID();
    const { signal, timeoutMs } = options;
    if (signal?.aborted) return Promise.reject(stopped());
    const work = this.engineRun(id, script, { ...options, runId });
    return new Promise<QueryResult>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const stop = (error: DbError) =>
        finish(() => {
          this.cancel(runId).catch((error: unknown) => log.silent("cancel a query in the engine", error));
          reject(error);
        });
      const onAbort = () => stop(stopped());
      signal?.addEventListener("abort", onAbort, { once: true });
      // The engines enforce the timeout themselves; this only catches one that does not let go.
      const timer = timeoutMs ? setTimeout(() => stop(timedOut(timeoutMs)), timeoutMs + TIMEOUT_GRACE_MS) : undefined;
      work.then(
        (result) => finish(() => resolve(result)),
        (error) => finish(() => reject(error)),
      );
    });
  }

  override async cancel(runId: string): Promise<boolean> {
    return Object.values(this.engines).some((e) => e.cancel(runId)) || super.cancel(runId);
  }

  override rows(id: string, schema: string, table: string, q: RowsQuery): Promise<RowsPage> {
    return this.engine(id)?.rows(id, schema, table, q) ?? super.rows(id, schema, table, q);
  }

  /** The total of a page that came with `countLater`. */
  override countRows(id: string, schema: string, table: string, q: RowsQuery, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<number | null> {
    return this.engine(id)?.count(id, schema, table, q, options) ?? super.countRows(id, schema, table, q, options);
  }

  override async rowChangesSql(id: string, schema: string, table: string, changes: RowChange[]): Promise<string[]> {
    if (this.engine(id)) throw this.readOnlyError(id);
    return super.rowChangesSql(id, schema, table, changes);
  }

  override async executeInTransaction(id: string, schema: string | null, statements: string[]) {
    if (this.engine(id)) throw this.readOnlyError(id);
    return super.executeInTransaction(id, schema, statements);
  }

  private readOnlyError(id: string) {
    return new DbError(`${typeOf(this.store.getConnection(id)?.kind).label} connections are read-only.`, { code: "read_only", status: 403 });
  }
}

/** How long past its timeout a query may take to stop before the caller stops waiting. */
const TIMEOUT_GRACE_MS = 5_000;

function stopped() {
  return new DbError("You stopped this query.", { code: "stopped" });
}

function timedOut(ms: number) {
  return new DbError(`The query ran past the ${Math.round(ms / 1000)} s time limit and was stopped.`, { code: "timeout" });
}

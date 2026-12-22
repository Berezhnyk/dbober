import { randomUUID } from "node:crypto";
import type { DeltaService } from "./delta.ts";
import { FabricService } from "./fabric.ts";
import { log } from "./log.ts";
import { DbError, MySqlService, type QueryOptions } from "./mysql.ts";
import type { Store } from "./store.ts";
import type { ColumnInfo, ConnectionInput, ConnectionTestResult, QueryResult, Relations, RowChange, RowsPage, RowsQuery, TableDetails, TableSummary } from "./types.ts";

/**
 * The SQL connections: MySQL, Delta Lake through DuckDB, and Microsoft Fabric. Everything that browses or queries
 * tables (the API, the assistants, projects and reports) talks to this, and each call goes to
 * the engine of the connection's kind. Delta Lake and Fabric connections are read-only.
 */
export class SqlEngines extends MySqlService {
  readonly delta: DeltaService;
  readonly fabric: FabricService;

  constructor(store: Store, delta: DeltaService, fabric = new FabricService(store)) {
    super(store);
    this.delta = delta;
    this.fabric = fabric;
  }

  private isDelta(id: string) {
    return this.delta.isDelta(id);
  }

  override async forget(id: string) {
    await Promise.all([super.forget(id), this.delta.forget(id), this.fabric.forget(id)]);
  }

  override async closeAll() {
    await Promise.all([super.closeAll(), this.delta.closeAll(), this.fabric.closeAll()]);
  }

  override test(input: ConnectionInput, savedId?: string): Promise<ConnectionTestResult> {
    if (input.kind === "fabric") return this.fabric.test(input, savedId);
    return input.kind === "delta" ? this.delta.test(input, savedId) : super.test(input, savedId);
  }

  override databases(id: string, includeSystem = false): Promise<string[]> {
    if (this.fabric.isFabric(id)) return this.fabric.databases(id, includeSystem);
    return this.isDelta(id) ? this.delta.databases(id) : super.databases(id, includeSystem);
  }

  override tables(id: string, schema: string): Promise<TableSummary[]> {
    if (this.fabric.isFabric(id)) return this.fabric.tables(id, schema);
    return this.isDelta(id) ? this.delta.tables(id, schema) : super.tables(id, schema);
  }

  override columns(id: string, schema: string, table: string): Promise<ColumnInfo[]> {
    if (this.fabric.isFabric(id)) return this.fabric.columns(id, schema, table);
    return this.isDelta(id) ? this.delta.columns(id, schema, table) : super.columns(id, schema, table);
  }

  override table(id: string, schema: string, table: string): Promise<TableDetails> {
    if (this.fabric.isFabric(id)) return this.fabric.table(id, schema, table);
    return this.isDelta(id) ? this.delta.table(id, schema, table) : super.table(id, schema, table);
  }

  override relations(id: string, schema: string): Promise<Relations> {
    if (this.fabric.isFabric(id)) return this.fabric.relations(id, schema);
    return this.isDelta(id) ? this.delta.relations(id, schema) : super.relations(id, schema);
  }

  /** On Delta Lake and Fabric `database` is ignored: tables are always `schema.table` (or just `table` in main or dbo). */
  override run(id: string, script: string, options: QueryOptions): Promise<QueryResult> {
    if (!options.signal && !options.timeoutMs) return this.engineRun(id, script, options);
    return this.guarded(id, script, options);
  }

  private engineRun(id: string, script: string, options: QueryOptions): Promise<QueryResult> {
    if (this.fabric.isFabric(id)) return this.fabric.run(id, script, options);
    return this.isDelta(id) ? this.delta.run(id, script, options) : super.run(id, script, options);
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
    return this.fabric.cancel(runId) || this.delta.cancel(runId) || super.cancel(runId);
  }

  override rows(id: string, schema: string, table: string, q: RowsQuery): Promise<RowsPage> {
    if (this.fabric.isFabric(id)) return this.fabric.rows(id, schema, table, q);
    return this.isDelta(id) ? this.delta.rows(id, schema, table, q) : super.rows(id, schema, table, q);
  }

  /** The total of a page that came with `countLater`. */
  override countRows(id: string, schema: string, table: string, q: RowsQuery, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<number | null> {
    if (this.fabric.isFabric(id)) return this.fabric.count(id, schema, table, q, options);
    return this.isDelta(id) ? this.delta.count(id, schema, table, q, options) : super.countRows(id, schema, table, q, options);
  }

  override async rowChangesSql(id: string, schema: string, table: string, changes: RowChange[]): Promise<string[]> {
    if (this.isDelta(id) || this.fabric.isFabric(id)) throw readOnly();
    return super.rowChangesSql(id, schema, table, changes);
  }

  override async executeInTransaction(id: string, schema: string | null, statements: string[]) {
    if (this.isDelta(id) || this.fabric.isFabric(id)) throw readOnly();
    return super.executeInTransaction(id, schema, statements);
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

function readOnly() {
  return new DbError("Delta Lake and Fabric SQL connections are read-only.", { code: "read_only", status: 403 });
}

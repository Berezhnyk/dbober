/**
 * Delta Lake connections: an embedded DuckDB per lake with the official `delta` extension
 * (built on delta-kernel-rs). Read-only: only SELECT and EXPLAIN statements run, and DuckDB can
 * reach nothing but the lake's own folders (allowed_directories + enable_external_access off,
 * then the configuration is locked).
 */
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { azureCliToken, type CliToken } from "./azure-cli.ts";
import { createAzureLister, eachLimited, type AzureLister } from "./delta-azure.ts";
import { DUCKDB_VERSION, duckPlatform, fetchExtensions, haveExtensions } from "./duckdb-extensions.ts";
import { log } from "./log.ts";
import { DbError, toJsonValue, type QueryGuard } from "./mysql.ts";
import { firstKeyword, splitStatements, stripComments } from "./sql.ts";
import type { Store } from "./store.ts";
import type {
  ColumnInfo,
  Connection,
  ConnectionInput,
  ConnectionTestResult,
  DeltaCommit,
  DeltaHistory,
  DeltaLakeOptions,
  DeltaTableInfo,
  QueryResult,
  Relations,
  ResultField,
  ResultSet,
  RowsPage,
  RowsQuery,
  TableDetails,
  TableSummary,
} from "./types.ts";

/** Extensions loaded per storage kind (delta always). */
const STORAGE_EXTENSIONS = { local: [], s3: ["httpfs"], gcs: ["httpfs"], azure: ["azure"] } as const;

export { DUCKDB_VERSION, duckPlatform };

export interface DeltaConfig {
  /** Folder with v<version>/<platform>/<name>.duckdb_extension files. */
  extensionDir: string;
  /**
   * The CHAIN of an Azure "default credential chain" secret. The delta extension reads tables with
   * its own client, which only asks the Azure CLI when the chain names it, so the desktop app sets
   * "cli;env". Unset: DuckDB's default chain (environment, managed identity, Azure CLI).
   */
  azureChain?: string;
  /** Download missing extensions into extensionDir (the desktop app). */
  download?: boolean;
  /** DBober's own data folder, which a local lake may never include. */
  dataDir: string;
  /** "off" refuses local lakes; otherwise a list of folders local lakes must be inside (empty: anywhere). */
  localRoots: string[] | "off";
  memoryLimit: string;
  threads: number;
  /** Running in Docker: local folders are inside the container. */
  inDocker?: boolean;
}

interface LakeTable {
  schema: string;
  name: string;
  path: string;
}

/** A table's view: made in the background, or right away for whoever needs it first. */
interface TableView {
  /** Settles when the view is there, or failed (with why). */
  done: Promise<void>;
  /** Makes the view now, if nobody did yet. */
  start: () => Promise<void>;
}

interface Lake {
  instance: DuckDBInstance;
  /**
   * A second DuckDB for table previews. It only runs SQL that DBober writes, so its settings stay
   * unlocked: a preview turns Parquet prefetching off where that saves downloading whole files.
   */
  preview: DuckDBInstance;
  location: string;
  options: DeltaLakeOptions;
  tables: Map<string, LakeTable>;
  discoveredAt: number;
  /** The Azure CLI token the lake is signed in with, replaced in place before it runs out. */
  cli?: CliToken;
  /** A new token being fetched. */
  renewing?: Promise<void>;
  /** Not before this time: when to ask for a new token again. */
  renewAfter: number;
  /** Lists Azure folders with the Azure SDK (DuckDB's listing fails on OneLake). */
  azure?: AzureLister;
  /** Per table (schema.name key). */
  views: Map<string, TableView>;
  /** Tables whose view failed; the next discovery tries again. */
  failedViews: Set<string>;
  /** Per table path: whether DuckDB misreads its partition columns, and when that was read from the log. */
  misreads: Map<string, { at: number; columns: Promise<string[]> }>;
  /** Skip creating views (a connection test only lists tables). */
  listOnly?: boolean;
}

/** Lists the files matching a glob of literal and "*" segments. */
type Glob = (pattern: string) => Promise<string[]>;

function duckGlob(c: DuckDBConnection): Glob {
  return async (pattern) => (await c.runAndReadAll(`SELECT file FROM glob(${literal(pattern)})`)).getRowsJson().map(([f]) => String(f));
}

type DuckApi = typeof import("@duckdb/node-api");
let duckApi: Promise<DuckApi> | undefined;

/** Loaded on first use, so a platform without DuckDB binaries still runs everything else. */
function duck(): Promise<DuckApi> {
  duckApi ??= import("@duckdb/node-api").catch((error: unknown) => {
    duckApi = undefined;
    throw new DbError(`Delta Lake support is not available on this system: DuckDB could not be loaded (${(error as Error).message}).`, {
      code: "duckdb_missing",
      status: 501,
    });
  });
  return duckApi;
}

/** A new token is fetched when the current one has less than this left. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** Lakes opened within this time of each other share one Azure CLI token. */
const SHARE_TOKEN_MS = 60_000;
/** Views made at the same time in the background, leaving room for what the person opens. */
const BACKGROUND_VIEWS = 2;
/** Rows per file from which a preview reads the first pages instead of whole row groups. */
const LARGE_FILE_ROWS = 250_000;
/** A file's rows in delta_list_files, which gives the largest 64-bit number for a file without a count. */
const FILE_ROWS = "nullif(cardinality, 18446744073709551615)";
/** A table's columns are looked at again after this time: someone may rename one. */
const MISREADS_TTL_MS = 10 * 60_000;
/** A finished query waits this long at most to learn whether its tables are misread. */
const MISREADS_WAIT_MS = 15_000;
/** Opening a lake or a table slower than this is logged with where the time went. */
const SLOW_MS = 2_000;

/** Statement types that may run (DuckDB's StatementType: SELECT = 1, EXPLAIN = 4). */
const READ_STATEMENTS = new Set([1, 4]);
/** First words of statements that only read. EXPLAIN is checked on what it explains. */
const READ_KEYWORDS = new Set(["SELECT", "WITH", "FROM", "TABLE", "VALUES", "DESCRIBE", "DESC", "SHOW", "SUMMARIZE", "PIVOT", "UNPIVOT"]);
/** Functions that write files even inside a SELECT. */
const WRITING_FUNCTIONS = /(^|[^\w$])["`]?(write_blob|delta_set_transaction_version)["`]?\s*\(/i;

export class DeltaService {
  private readonly store: Store;
  private readonly config: DeltaConfig;
  private readonly lakes = new Map<string, Promise<Lake>>();
  private readonly running = new Map<string, { c: DuckDBConnection; stopped: boolean }>();
  private downloading?: Promise<unknown>;
  private sharedToken?: { at: number; token: Promise<CliToken> };
  /** Gets an Azure CLI token; replaceable in tests. */
  cliToken: () => Promise<CliToken> = () => azureCliToken();

  constructor(store: Store, config: DeltaConfig) {
    this.store = store;
    this.config = config;
  }

  connection(id: string): Connection {
    const conn = this.store.getConnection(id);
    if (!conn) throw new DbError("Connection not found", { status: 404, code: "not_found" });
    if (conn.kind !== "delta" || !conn.delta) throw new DbError(`"${conn.name}" is not a Delta Lake connection.`, { code: "wrong_kind" });
    return conn;
  }

  // Lakes -------------------------------------------------------------------------

  private async lake(id: string): Promise<Lake> {
    let opening = this.lakes.get(id);
    if (!opening) {
      const conn = this.connection(id);
      opening = this.open(conn.delta!, this.store.getPassword(id));
      const mine = opening;
      mine.catch(() => {
        if (this.lakes.get(id) === mine) this.lakes.delete(id);
      });
      this.lakes.set(id, opening);
    }
    const lake = await opening;
    await this.renew(lake);
    return lake;
  }

  /**
   * Replaces a token that is about to run out, keeping the lake and its views. While the old token
   * still works nobody waits for the new one.
   */
  private async renew(lake: Lake): Promise<void> {
    if (!lake.cli) return;
    const left = lake.cli.expiresAt - Date.now();
    if (left > RENEW_BEFORE_MS) return;
    if (!lake.renewing && (left <= 0 || Date.now() >= lake.renewAfter)) {
      lake.renewAfter = Date.now() + 60_000;
      lake.renewing = (async () => {
        const cli = await this.cliToken();
        const sql = secretStatement(lake.options, lake.location, undefined, undefined, cli.token)!.replace(/^CREATE SECRET/, "CREATE OR REPLACE SECRET");
        for (const instance of [lake.instance, lake.preview]) await withInstance(instance, (c) => c.run(sql));
        // The Azure SDK reads the token from this same object.
        Object.assign(lake.cli!, cli);
      })().finally(() => (lake.renewing = undefined));
      lake.renewing.catch((error: unknown) => log.silent("renew the Azure sign-in", error));
    }
    if (left > 30_000) return;
    try {
      await lake.renewing;
    } catch (error) {
      throw toDeltaError(error);
    }
  }

  async forget(id: string) {
    const lake = this.lakes.get(id);
    this.lakes.delete(id);
    // The person may have signed in as someone else.
    this.sharedToken = undefined;
    const open = await lake?.catch(() => undefined);
    if (open) closeLake(open);
  }

  async closeAll() {
    await Promise.all([...this.lakes.keys()].map((id) => this.forget(id)));
  }

  /** Starts a DuckDB for the lake, signs in to its storage, fences it in and finds its tables. */
  private async open(options: DeltaLakeOptions, secret: string | undefined, listOnly = false): Promise<Lake> {
    const { DuckDBInstance } = await duck();
    const location = this.checkLocation(options);
    const extensionDir = this.config.extensionDir;
    if (!haveExtensions(extensionDir)) await this.fetchExtensions();
    const started = performance.now();
    const marks: string[] = [];
    let last = started;
    const mark = (what: string) => {
      const now = performance.now();
      marks.push(`${what} ${seconds(now - last)}`);
      last = now;
    };
    const signIn = this.azureCliSignIn(options);
    signIn.catch(() => undefined);
    const instances: DuckDBInstance[] = [];
    try {
      // The Azure CLI takes a second or more to answer; DuckDB starts meanwhile.
      const start = async () => {
        const instance = await DuckDBInstance.create(":memory:", {
          extension_directory: extensionDir,
          autoinstall_known_extensions: "false",
          autoload_known_extensions: "false",
          allow_community_extensions: "false",
          memory_limit: this.config.memoryLimit,
          threads: String(this.config.threads),
        });
        instances.push(instance);
        await withInstance(instance, async (c) => {
          for (const ext of ["delta", ...STORAGE_EXTENSIONS[options.storage]]) await c.run(`LOAD ${ext}`);
        });
        return instance;
      };
      const instance = await start();
      const preview = await start();
      mark("DuckDB");
      const cli = await signIn;
      if (cli) mark("Azure sign-in");
      const secretSql = secretStatement(options, location, secret, this.duckChain(), cli?.token);
      const allowed = [location, ...(options.tables ?? []).map((t) => tablePath(location, t.path, options.storage))].map((p) => (p.endsWith("/") ? p : `${p}/`));
      for (const i of instances) {
        await withInstance(i, async (c) => {
          if (secretSql) await c.run(secretSql);
          await c.run(`SET allowed_directories = [${allowed.map(literal).join(", ")}]`);
          await c.run("SET enable_external_access = false");
          if (i === instance) await c.run("SET lock_configuration = true");
        });
      }
      const lake: Lake = {
        instance,
        preview,
        location,
        options,
        tables: new Map(),
        discoveredAt: 0,
        cli: cli && { ...cli },
        renewAfter: 0,
        views: new Map(),
        failedViews: new Set(),
        misreads: new Map(),
        listOnly,
      };
      if (options.storage === "azure") lake.azure = createAzureLister(options, location, secret, lake.cli);
      await this.discover(lake);
      mark(`listing ${lake.tables.size} tables`);
      const total = performance.now() - started;
      if (total > SLOW_MS) console.log(`Opened the Delta lake ${location} in ${seconds(total)} (${marks.join(", ")})`);
      return lake;
    } catch (error) {
      this.sharedToken = undefined;
      for (const instance of instances) instance.closeSync();
      throw toDeltaError(error);
    }
  }

  /** One `az` run for lakes opened together (the app reopens every expanded connection at start). */
  private sharedCliToken(): Promise<CliToken> {
    if (!this.sharedToken || Date.now() - this.sharedToken.at > SHARE_TOKEN_MS) this.sharedToken = { at: Date.now(), token: this.cliToken() };
    return this.sharedToken.token;
  }

  /**
   * For an Azure lake on the default credential chain, when the chain starts with the Azure CLI
   * (the desktop app): a token from `az`, or nothing when AZURE_* variables can sign in instead.
   */
  private async azureCliSignIn(options: DeltaLakeOptions): Promise<CliToken | undefined> {
    if (options.storage !== "azure" || options.auth !== "credentialChain") return undefined;
    const chain = (this.config.azureChain ?? "").split(";").map((s) => s.trim());
    if (chain[0] !== "cli") return undefined;
    try {
      return await this.sharedCliToken();
    } catch (error) {
      if (chain.includes("env") && process.env.AZURE_CLIENT_ID && process.env.AZURE_TENANT_ID) {
        log.silent("sign in with the Azure CLI (using AZURE_* instead)", error);
        return undefined;
      }
      throw error;
    }
  }

  /** The chain DuckDB uses itself: DBober asks the Azure CLI on its own (see azureCliSignIn). */
  private duckChain(): string | undefined {
    const chain = this.config.azureChain?.split(";").map((s) => s.trim()).filter(Boolean);
    if (!chain || chain[0] !== "cli") return this.config.azureChain;
    return chain.slice(1).join(";") || undefined;
  }

  /** Gets missing extensions once (the desktop app), or explains how to get them. */
  private async fetchExtensions() {
    const platformDir = join(this.config.extensionDir, `v${DUCKDB_VERSION}`, duckPlatform());
    if (!this.config.download) {
      throw new DbError(
        `Delta Lake support needs DuckDB's extensions in ${platformDir}. Run "pnpm --filter server fetch-duckdb-extensions" (the Docker image includes them).`,
        { code: "duckdb_extensions_missing", status: 501 },
      );
    }
    console.log(`Downloading DuckDB's Delta Lake extensions (about 45 MB) to ${platformDir}…`);
    this.downloading ??= fetchExtensions({ dir: this.config.extensionDir, quiet: true }).finally(() => (this.downloading = undefined));
    try {
      await this.downloading;
    } catch (error) {
      throw new DbError(`Could not download DuckDB's Delta Lake extensions from pypi.org: ${(error as Error).message}`, { code: "duckdb_extensions_missing", status: 502 });
    }
  }

  /** The lake root, normalized (no trailing slash), after checking it is allowed. */
  private checkLocation(options: DeltaLakeOptions): string {
    const raw = options.location.trim();
    if (options.storage !== "local") return raw.replace(/\/+$/, "");
    if (this.config.localRoots === "off") {
      throw new DbError("Local Delta Lake folders are turned off on this DBober server (DBOBER_DELTA_LOCAL_ROOTS=off).", { status: 403, code: "local_off" });
    }
    const path = resolve(raw);
    const inside = (child: string, parent: string) => {
      const r = relative(parent, child);
      return r === "" || (!r.startsWith("..") && !isAbsolute(r));
    };
    const data = resolve(this.config.dataDir);
    if (inside(path, data) || inside(data, path)) {
      throw new DbError("A Delta Lake folder cannot include DBober's own data folder.", { status: 403, code: "location_forbidden" });
    }
    if (this.config.localRoots.length && !this.config.localRoots.some((root) => inside(path, resolve(root)))) {
      throw new DbError(`Local Delta Lake folders must be inside ${this.config.localRoots.join(" or ")} on this DBober server.`, {
        status: 403,
        code: "location_forbidden",
      });
    }
    if (!existsSync(path)) throw new DbError(`The folder ${path} does not exist${this.config.inDocker ? " in DBober's container (mount it under /lake)" : ""}.`, { code: "not_found" });
    return sep === "\\" ? path.replaceAll("\\", "/") : path;
  }

  /** Finds folders holding a _delta_log under the location, and makes a view for each. */
  private async discover(lake: Lake) {
    const { options, location } = lake;
    const found = new Map<string, LakeTable>();
    const add = (t: LakeTable) => {
      if (!found.has(key(t.schema, t.name))) found.set(key(t.schema, t.name), t);
    };
    const c = await lake.instance.connect();
    try {
      if (options.discover !== false) {
        const depth = Math.min(Math.max(options.depth ?? 2, 0), 3);
        const dirs = new Set<string>();
        let missing = 0;
        if (lake.azure) for (const dir of await lake.azure.findTables(location, depth)) dirs.add(dir);
        for (let d = 0; d <= depth && !lake.azure; d++) {
          const pattern = `${location}/${"*/".repeat(d)}_delta_log/*`;
          let rows: unknown[][];
          try {
            rows = (await duckGlob(c)(pattern)).map((f: string) => [f]);
          } catch (error) {
            // Data Lake Storage (and OneLake) answers 404 when the folder a pattern starts in is
            // missing, such as <location>/_delta_log for a folder of tables: no matches at that depth.
            if (!isPathNotFound(error)) throw error;
            missing++;
            continue;
          }
          for (const [file] of rows) {
            const dir = String(file).replaceAll("\\", "/").replace(/\/_delta_log\/[^/]*$/, "");
            dirs.add(dir);
          }
          // A table's folder holds data, not more tables.
          if (d === 0 && dirs.size) break;
        }
        if (missing > depth) throw new DbError(`${location} was not found. Check the location (for Fabric, the ABFS path from the lakehouse's Tables › Properties).`);
        const tableDirs = [...dirs].filter((dir) => ![...dirs].some((other) => other !== dir && dir.startsWith(`${other}/`)));
        for (const dir of tableDirs.sort()) {
          const rel = dir === location ? "" : dir.slice(location.length + 1);
          const parts = rel ? rel.split("/") : [lastSegment(location)];
          add(parts.length === 1 ? { schema: "main", name: parts[0]!, path: dir } : { schema: parts[0]!, name: parts.slice(1).join("/"), path: dir });
        }
      }
      for (const t of options.tables ?? []) {
        add({ schema: t.schema?.trim() || "main", name: t.name.trim(), path: tablePath(location, t.path, options.storage) });
      }
      for (const schema of new Set([...found.values()].map((t) => t.schema))) {
        if (schema !== "main") await c.run(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)}`);
      }
      // Drop views of tables that are gone.
      for (const [k, t] of lake.tables) if (!found.has(k)) await c.run(`DROP VIEW IF EXISTS ${ident(t.schema)}.${ident(t.name)}`);
    } finally {
      c.closeSync();
    }
    const previous = lake.tables;
    lake.tables = found;
    lake.discoveredAt = Date.now();
    for (const k of [...lake.views.keys()]) if (!found.has(k)) lake.views.delete(k);
    if (lake.listOnly) return;
    // Each view reads its table's log to learn the columns, which over the network takes a moment per
    // table. So the tables are listed right away, and views are made in the background, a few at a
    // time; whatever needs a table waits for its view (see ready()).
    const pending = [...found.entries()].filter(([k, t]) => previous.get(k)?.path !== t.path || !lake.views.has(k) || lake.failedViews.has(k));
    for (const [k, t] of pending) {
      let settle!: { resolve: () => void; reject: (error: unknown) => void };
      const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
      done.catch(() => undefined);
      let started = false;
      const start = async () => {
        if (started) return done.catch(() => undefined);
        started = true;
        try {
          await withInstance(lake.instance, (vc) =>
            vc.run(`CREATE OR REPLACE VIEW ${ident(t.schema)}.${ident(t.name)} AS SELECT * FROM delta_scan(${literal(t.path)})`),
          );
          lake.failedViews.delete(k);
          settle.resolve();
        } catch (error) {
          lake.failedViews.add(k);
          log.silent(`set up the view of ${t.schema}.${t.name}`, error);
          settle.reject(toDeltaError(error));
        }
      };
      lake.views.set(k, { done, start });
    }
    const queue = pending.map(([k]) => lake.views.get(k)!);
    void eachLimited(queue, BACKGROUND_VIEWS, (view) => view.start());
  }

  /** Waits for the views a statement needs, ahead of the background queue: one table's, or (no table given) all of them. */
  private async ready(lake: Lake, schema?: string, table?: string): Promise<void> {
    if (schema !== undefined && table !== undefined) {
      const view = lake.views.get(key(schema, table));
      await view?.start();
      await view?.done;
      return;
    }
    // A failed view only fails statements that use it, so wait for all and ignore failures here.
    await eachLimited([...lake.views.values()], 6, (view) => view.start());
  }

  private async withConnection<T>(id: string, fn: (c: DuckDBConnection, lake: Lake) => Promise<T>): Promise<T> {
    const lake = await this.lake(id);
    const c = await lake.instance.connect();
    try {
      return await fn(c, lake);
    } catch (error) {
      throw toDeltaError(error);
    } finally {
      c.closeSync();
    }
  }

  private async lakeTable(id: string, schema: string, table: string, needsView = true): Promise<{ lake: Lake; table: LakeTable }> {
    const lake = await this.lake(id);
    const t = lake.tables.get(key(schema, table));
    if (!t) throw new DbError(`Table ${schema}.${table} not found`, { status: 404, code: "not_found" });
    if (needsView) await this.ready(lake, schema, table);
    return { lake, table: t };
  }

  // Connection test -----------------------------------------------------------------

  async test(input: ConnectionInput, savedId?: string): Promise<ConnectionTestResult> {
    if (!input.delta) throw new DbError("Missing Delta Lake settings.");
    const secret = input.password ?? (savedId ? this.store.getPassword(savedId) : undefined);
    const started = performance.now();
    // A test should see the current sign-in, not one from a minute ago.
    this.sharedToken = undefined;
    const lake = await this.open(input.delta, secret, true);
    try {
      const latencyMs = Math.round(performance.now() - started);
      const n = lake.tables.size;
      return {
        version: `DuckDB ${DUCKDB_VERSION} · delta`,
        latencyMs,
        summary: n
          ? `Found ${n} Delta table${n === 1 ? "" : "s"} in ${lake.location} in ${latencyMs} ms.`
          : `Reached ${lake.location} in ${latencyMs} ms, but found no Delta tables (folders with a _delta_log) there.`,
        warnings: n ? undefined : ["No Delta tables found. Check the location, the search depth, or list tables by hand."],
      };
    } finally {
      closeLake(lake);
    }
  }

  // Schema ---------------------------------------------------------------------------

  /** Schemas: "main" for tables directly under the location, else the first folder. Looks for new tables again. */
  async databases(id: string): Promise<string[]> {
    const lake = await this.lake(id);
    if (Date.now() - lake.discoveredAt > 5_000) await this.discover(lake).catch((e: unknown) => Promise.reject(toDeltaError(e)));
    const schemas = [...new Set([...lake.tables.values()].map((t) => t.schema))];
    return schemas.sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : a.localeCompare(b)));
  }

  async tables(id: string, schema: string): Promise<TableSummary[]> {
    const lake = await this.lake(id);
    return [...lake.tables.values()]
      .filter((t) => t.schema === schema)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({ name: t.name, type: "table", engine: "Delta", rows: null, dataBytes: null, comment: "" }));
  }

  async columns(id: string, schema: string, table: string): Promise<ColumnInfo[]> {
    await this.lakeTable(id, schema, table);
    return this.withConnection(id, (c) => describe(c, schema, table, []));
  }

  async table(id: string, schema: string, table: string): Promise<TableDetails> {
    const { lake, table: t } = await this.lakeTable(id, schema, table);
    return this.withConnection(id, async (c) => {
      const info = await tableInfo(c, lake.azure?.glob ?? duckGlob(c), t.path);
      const columns = await describe(c, schema, table, info.partitionColumns, info.columnComments);
      const delta = info.delta;
      let rows: number | null = null;
      try {
        const r = await c.runAndReadAll(`SELECT count(*), count(${FILE_ROWS}), sum(${FILE_ROWS}) FROM delta_list_files(${literal(t.path)})`);
        const [files, counted, cardinality] = r.getRows()[0] ?? [];
        delta.files = files == null ? null : Number(files);
        rows = cardinality == null || counted !== files ? null : Number(cardinality);
      } catch {
        // Older writers leave out row counts; the table still opens.
      }
      return {
        schema,
        name: table,
        type: "table",
        engine: "Delta",
        rows,
        dataBytes: null,
        comment: delta.description ?? "",
        columns,
        indexes: [],
        foreignKeys: [],
        referencedBy: [],
        primaryKey: [],
        ddl: deltaDdl(schema, table, columns, delta),
        delta,
        ...(info.misread.length ? { warnings: [misreadWarning(t, info.misread)] } : {}),
      };
    });
  }

  /** The partition columns of a table that DuckDB misreads (see misreadColumns), from its log. */
  private misread(lake: Lake, t: LakeTable): Promise<string[]> {
    const known = lake.misreads.get(t.path);
    if (known && Date.now() - known.at < MISREADS_TTL_MS) return known.columns;
    const columns = withInstance(lake.instance, async (c) => (await tableInfo(c, lake.azure?.glob ?? duckGlob(c), t.path)).misread);
    lake.misreads.set(t.path, { at: Date.now(), columns });
    columns.catch((error: unknown) => {
      if (lake.misreads.get(t.path)?.columns === columns) lake.misreads.delete(t.path);
      log.silent(`check the partition columns of ${t.schema}.${t.name}`, error);
    });
    return columns;
  }

  /** What not to trust in a table's rows. Apart from the rows, because it reads the table's log. */
  async warnings(id: string, schema: string, table: string): Promise<string[]> {
    const { lake, table: t } = await this.lakeTable(id, schema, table, false);
    try {
      const columns = await this.misread(lake, t);
      return columns.length ? [misreadWarning(t, columns)] : [];
    } catch (error) {
      throw toDeltaError(error);
    }
  }

  /** Warnings for the tables a script reads, where it reads a column that is misread. */
  private async scriptWarnings(lake: Lake, tables: LakeTable[], script: string): Promise<string[]> {
    const text = script.toLowerCase().replace(/count\s*\(\s*\*\s*\)/g, "");
    const found = await Promise.all(
      tables.map(async (t) => {
        const columns = await this.misread(lake, t).catch(() => []);
        const all = text.includes("*") || !/\bselect\b/.test(text) || /\bsummarize\b/.test(text);
        return columns.length && (all || columns.some((c) => mentions(text, c.toLowerCase()))) ? [misreadWarning(t, columns)] : [];
      }),
    );
    return found.flat();
  }

  /** Delta has no foreign keys: tables and columns only. */
  async relations(id: string, schema: string): Promise<Relations> {
    const tables = (await this.tables(id, schema)).map((t) => t.name);
    const lake = await this.lake(id);
    await this.ready(lake);
    const out: Relations["tables"] = tables.map((name) => ({ name, type: "table", columns: [] }));
    // Describing a table reads its log again, so a few at a time.
    await eachLimited(out, 6, async (t) => {
      try {
        const columns = await withInstance(lake.instance, (c) => describe(c, schema, t.name, []));
        t.columns = columns.map(({ name, type, key, nullable }) => ({ name, type, key, nullable }));
      } catch (error) {
        // A table that cannot be read is listed without columns.
        log.silent(`read the columns of ${schema}.${t.name}`, error);
      }
    });
    return { schema, tables: out, foreignKeys: [] };
  }

  /** The table's commits, newest first. `before` pages to older ones. */
  async history(id: string, schema: string, table: string, options: { limit?: number; before?: number } = {}): Promise<DeltaHistory> {
    const { lake, table: t } = await this.lakeTable(id, schema, table, false);
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    return this.withConnection(id, async (c) => {
      const log = await logFiles(lake.azure?.glob ?? duckGlob(c), t.path);
      const versions = log.commits.filter((v) => options.before == null || v < options.before);
      const page = versions.slice(0, limit);
      const texts = await readLogFiles(c, t.path, page);
      const commits = page.map((version) => toCommit(version, texts.get(version) ?? ""));
      return { commits, more: versions.length > page.length, oldestAvailable: log.commits.at(-1) ?? null };
    });
  }

  // Queries ---------------------------------------------------------------------------

  /** `database` picks the schema that unqualified table names resolve in. */
  async run(id: string, script: string, options: { maxRows: number; timeoutMs?: number; runId?: string; database?: string | null; guard?: QueryGuard }): Promise<QueryResult> {
    const statements = splitStatements(script);
    if (statements.length === 0) throw new DbError("Nothing to run", { code: "empty" });
    const conn = this.connection(id);
    const started = performance.now();
    return this.withConnection(id, async (c, lake) => {
      // Armed before waiting for views, so a stop or the time limit also covers that wait.
      const run = { c, stopped: false };
      if (options.runId) this.running.set(options.runId, run);
      const timer = options.timeoutMs ? setTimeout(() => this.stop(run), options.timeoutMs) : undefined;
      const results: ResultSet[] = [];
      try {
        // The safe versions of protected tables name the real ones, with their schema.
        const everything = [script, ...(options.guard?.setup ?? [])].join("\n");
        // Looked up while the query runs.
        const warned = this.scriptWarnings(lake, this.usedBy(lake, everything, options.database), everything);
        await this.readyFor(lake, everything, options.database);
        if (run.stopped) throw new DbError("The query was stopped.", { code: "interrupted" });
        if (options.database) {
          if (![...lake.tables.values()].some((t) => t.schema === options.database)) throw new DbError(`There is no schema "${options.database}" in this lake.`, { code: "not_found" });
          await c.run(`USE ${ident(options.database)}`);
        }
        for (const sql of options.guard?.setup ?? []) await c.run(sql);
        for (const statement of statements) {
          try {
            if (options.guard?.checkTree) options.guard.checkTree(await parseTree(c, statement.sql), [...lake.tables.values()]);
            results.push(await runRead(c, statement.sql, options.maxRows, conn.name));
          } catch (error) {
            const e = toDeltaError(error);
            (e as DbError & { statementOffset?: number }).statementOffset = statement.offset;
            (e as DbError & { partial?: ResultSet[] }).partial = results;
            throw e;
          }
        }
        const durationMs = Math.round(performance.now() - started);
        const warnings = await within(warned, MISREADS_WAIT_MS, []);
        return { results, durationMs, ...(warnings.length ? { warnings } : {}) };
      } finally {
        if (timer) clearTimeout(timer);
        if (options.runId) this.running.delete(options.runId);
      }
    });
  }

  /**
   * Waits for the views a script uses: those whose table name appears in it. Waiting for every
   * view meant one query on a big lake sat behind the setup of tables it never reads.
   */
  private async readyFor(lake: Lake, script: string, database?: string | null): Promise<void> {
    const used = this.usedBy(lake, script, database);
    if (used.length === 0) return this.ready(lake);
    await Promise.all(used.map((t) => lake.views.get(key(t.schema, t.name))?.start()));
  }

  private usedBy(lake: Lake, script: string, database?: string | null): LakeTable[] {
    const text = script.toLowerCase();
    return [...lake.tables.values()].filter(
      (t) => (mentions(text, t.name.toLowerCase()) && (t.schema === "main" || t.schema === database || mentions(text, t.schema.toLowerCase()))) || text.includes(t.path.toLowerCase()),
    );
  }

  private stop(run: { c: DuckDBConnection; stopped: boolean }) {
    run.stopped = true;
    run.c.interrupt();
  }

  cancel(runId: string): boolean {
    const run = this.running.get(runId);
    if (!run) return false;
    this.stop(run);
    return true;
  }

  /**
   * A page of a table, as soon as its rows are there. The total comes along when the table's log
   * has it; otherwise it is null with `countLater` set, and count() finds it out.
   */
  async rows(id: string, schema: string, table: string, q: RowsQuery): Promise<RowsPage> {
    const { lake, table: t } = await this.lakeTable(id, schema, table, false);
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 1000);
    const offset = Math.max(q.offset ?? 0, 0);
    const started = performance.now();
    try {
      return await withInstance(lake.preview, async (c) => {
        const { scan, view, where } = await source(c, t, q);
        let total: number | null = null;
        let largeFiles = false;
        if (!where && q.asOf?.version == null && !q.asOf?.timestamp) {
          const log = await logTotals(c, t.path);
          total = log.rows;
          largeFiles = log.rowsPerFile >= LARGE_FILE_ROWS;
        }
        const logMs = performance.now() - started;
        let order = "";
        if (q.orderBy) {
          const types = await columnTypes(c, scan);
          if (!types.has(q.orderBy)) throw new DbError(`Unknown column ${q.orderBy}`);
          order = ` ORDER BY ${ident(q.orderBy)} ${q.orderDir === "desc" ? "DESC" : "ASC"} NULLS LAST`;
        }
        // DuckDB normally fetches every column of a whole row group at once, on every thread: for
        // large files that is hundreds of MB to show 100 rows. Without prefetching it reads only
        // the first pages. Small files are quicker fetched whole, and sorting reads everything.
        const pages = largeFiles && !order && offset + limit <= 10_000;
        await c.run(`SET disable_parquet_prefetching = ${pages}`);
        const rest = `${where}${order} LIMIT ${limit} OFFSET ${offset}`;
        const reader = await c.runAndReadAll(`SELECT * FROM ${scan}${rest}`);
        const got = reader.currentRowCount;
        // The last page tells the total by itself.
        if (total == null && got < limit && (got > 0 || offset === 0)) total = offset + got;
        const ms = performance.now() - started;
        if (ms > SLOW_MS) console.log(`Read rows of ${schema}.${table} in ${seconds(ms)} (transaction log ${seconds(logMs)}, rows ${seconds(ms - logMs)}${pages ? ", by page" : ""})`);
        return {
          fields: toFields(reader.columnNames(), reader.columnTypes().map(String)).map((f) => ({ ...f, nullable: true })),
          rows: convertRows(reader.getRowsJson(), reader.columnTypes().map(String)),
          total,
          countLater: total == null,
          primaryKey: [],
          sql: `SELECT * FROM ${view}${rest}`,
        };
      });
    } catch (error) {
      throw toDeltaError(error);
    }
  }

  /** Counts a table's rows, with filters or at an older version: this can read every file. */
  async count(id: string, schema: string, table: string, q: RowsQuery, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<number> {
    const { lake, table: t } = await this.lakeTable(id, schema, table, false);
    const c = await lake.instance.connect();
    const run = { c, stopped: false };
    const stop = () => this.stop(run);
    const timer = options.timeoutMs ? setTimeout(stop, options.timeoutMs) : undefined;
    options.signal?.addEventListener("abort", stop, { once: true });
    try {
      const { scan, where } = await source(c, t, q);
      if (run.stopped || options.signal?.aborted) throw new DbError("The count was stopped.", { code: "interrupted" });
      return Number((await c.runAndReadAll(`SELECT count(*) FROM ${scan}${where}`)).getRows()[0]?.[0] ?? 0);
    } catch (error) {
      throw toDeltaError(error);
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      c.closeSync();
    }
  }
}

/** The promise's value, or `otherwise` when it takes too long. */
async function within<T>(promise: Promise<T>, ms: number, otherwise: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(otherwise), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// Table previews ----------------------------------------------------------------------

async function withInstance<T>(instance: DuckDBInstance, fn: (c: DuckDBConnection) => Promise<T>): Promise<T> {
  const c = await instance.connect();
  try {
    return await fn(c);
  } finally {
    c.closeSync();
  }
}

function closeLake(lake: Lake) {
  lake.instance.closeSync();
  lake.preview.closeSync();
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

async function columnTypes(c: DuckDBConnection, from: string): Promise<Map<string, string>> {
  return new Map((await c.runAndReadAll(`DESCRIBE SELECT * FROM ${from}`)).getRowObjectsJson().map((r) => [String(r.column_name), String(r.column_type)]));
}

/** What a preview reads: the table's files directly, so it does not wait for the table's view. */
async function source(c: DuckDBConnection, t: LakeTable, q: RowsQuery): Promise<{ scan: string; view: string; where: string }> {
  const asOf = q.asOf?.version != null || q.asOf?.timestamp;
  const scan = `delta_scan(${literal(t.path)}${asOf ? `, ${asOfArg(q.asOf!)}` : ""})`;
  const view = asOf ? scan : `${ident(t.schema)}.${ident(t.name)}`;
  const where = q.filters?.length ? filterSql(q.filters, await columnTypes(c, scan)) : "";
  return { scan, view, where };
}

function filterSql(filters: NonNullable<RowsQuery["filters"]>, types: Map<string, string>): string {
  const where = filters.map((f) => {
    const type = types.get(f.column);
    if (!type) throw new DbError(`Unknown column ${f.column}`);
    const col = ident(f.column);
    const value = f.value ?? "";
    switch (f.op) {
      case "is null":
      case "is not null":
        return `${col} ${f.op.toUpperCase()}`;
      case "=":
      case "!=":
      case "<":
      case ">":
      case "<=":
      case ">=":
        return `${col} ${f.op} ${/^(VARCHAR|STRING|TEXT)$/i.test(type) ? literal(value) : `TRY_CAST(${literal(value)} AS ${type})`}`;
      case "like":
      case "not like":
        return `CAST(${col} AS VARCHAR) ${f.op.toUpperCase()} ${literal(value)}`;
      default:
        throw new DbError(`Unknown filter ${String(f.op)}`);
    }
  });
  return ` WHERE ${where.join(" AND ")}`;
}

/** Row count and typical file size from the table's log. No row count when any file's is missing. */
async function logTotals(c: DuckDBConnection, path: string): Promise<{ rows: number | null; rowsPerFile: number }> {
  try {
    const r = await c.runAndReadAll(`SELECT count(*), count(${FILE_ROWS}), sum(${FILE_ROWS}) FROM delta_list_files(${literal(path)})`);
    const [files = 0, counted = 0, rows = 0] = (r.getRows()[0] ?? []).map((v) => Number(v ?? 0));
    return { rows: files === counted ? rows : null, rowsPerFile: counted ? rows / counted : 0 };
  } catch {
    // Older writers leave out row counts; the table still opens.
    return { rows: null, rowsPerFile: 0 };
  }
}

// SQL helpers -------------------------------------------------------------------------

function key(schema: string, table: string) {
  return `${schema}\u0000${table}`;
}

export function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function lastSegment(location: string): string {
  return location.replace(/\/+$/, "").split(/[/\\]/).filter(Boolean).at(-1)?.replace(/^[a-z0-9]+:$/i, "") || "table";
}

function tablePath(location: string, path: string, storage: DeltaLakeOptions["storage"]): string {
  const p = path.trim().replace(/\/+$/, "");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return p;
  if (storage === "local" && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p))) return resolve(p).replaceAll("\\", "/");
  return `${location}/${p.replace(/^\/+/, "")}`;
}

function asOfArg(asOf: NonNullable<RowsQuery["asOf"]>): string {
  if (asOf.version != null) {
    if (!Number.isInteger(asOf.version) || asOf.version < 0) throw new DbError("A table version is a whole number from 0.");
    return `version => ${asOf.version}`;
  }
  const ts = String(asOf.timestamp ?? "");
  if (Number.isNaN(Date.parse(ts))) throw new DbError("Give the time as an ISO 8601 date and time.");
  return `timestamp => TIMESTAMPTZ ${literal(new Date(ts).toISOString())}`;
}

/**
 * The storage account in an abfss:// location: `container@account.dfs.core.windows.net`, or
 * `onelake` for Microsoft Fabric (`workspace@onelake.dfs.fabric.microsoft.com`).
 */
export function azureAccountFromLocation(location: string): string | undefined {
  const m = /^abfss:\/\/[^@/]+@([a-z0-9]+)\.(dfs|blob)\./i.exec(location.trim());
  return m?.[1]?.toLowerCase();
}

/** The secret DuckDB uses for the lake's storage, scoped to the lake. */
export function secretStatement(
  o: DeltaLakeOptions,
  location: string,
  secret: string | undefined,
  azureChain?: string,
  azureToken?: string,
): string | null {
  const parts: string[] = [];
  const set = (name: string, value: string | undefined | boolean) => {
    if (value === undefined || value === "") return;
    parts.push(`${name} ${typeof value === "boolean" ? String(value) : literal(value)}`);
  };
  const scope = location.endsWith("/") ? location : `${location}/`;
  switch (o.storage) {
    case "local":
      return null;
    case "s3":
      set("PROVIDER", "config");
      if (o.auth === "keys") {
        if (!o.keyId || !secret) throw new DbError("Enter the access key id and secret access key.");
        set("KEY_ID", o.keyId);
        set("SECRET", secret);
      }
      set("REGION", o.region || "us-east-1");
      set("ENDPOINT", o.endpoint);
      if (o.urlStyle) set("URL_STYLE", o.urlStyle);
      if (o.useSsl === false) set("USE_SSL", false);
      set("SCOPE", scope);
      return `CREATE SECRET dbober_lake (TYPE s3, ${parts.join(", ")})`;
    case "gcs":
      if (!o.keyId || !secret) throw new DbError("Enter the HMAC key id and secret.");
      set("KEY_ID", o.keyId);
      set("SECRET", secret);
      set("SCOPE", scope);
      return `CREATE SECRET dbober_lake (TYPE gcs, ${parts.join(", ")})`;
    case "azure":
      o = { ...o, accountName: o.accountName || azureAccountFromLocation(location) };
      switch (o.auth) {
        case "connectionString":
          if (!secret) throw new DbError("Enter the connection string.");
          set("CONNECTION_STRING", secret);
          break;
        case "accountKey":
          if (!o.accountName || !secret) throw new DbError("Enter the storage account name and key.");
          set("CONNECTION_STRING", `DefaultEndpointsProtocol=https;AccountName=${o.accountName};AccountKey=${secret};EndpointSuffix=core.windows.net`);
          break;
        case "servicePrincipal":
          if (!o.accountName || !o.tenantId || !o.clientId || !secret) throw new DbError("Enter the account name, tenant id, client id and client secret.");
          set("PROVIDER", "service_principal");
          set("TENANT_ID", o.tenantId);
          set("CLIENT_ID", o.clientId);
          set("CLIENT_SECRET", secret);
          set("ACCOUNT_NAME", o.accountName);
          break;
        case "credentialChain":
          if (!o.accountName) throw new DbError("Enter the storage account name.");
          if (azureToken) {
            set("PROVIDER", "access_token");
            set("ACCESS_TOKEN", azureToken);
          } else {
            set("PROVIDER", "credential_chain");
            set("CHAIN", azureChain);
          }
          set("ACCOUNT_NAME", o.accountName);
          break;
        default:
          if (!o.accountName) throw new DbError("Enter the storage account name.");
          set("PROVIDER", "config");
          set("ACCOUNT_NAME", o.accountName);
      }
      set("SCOPE", scope);
      return `CREATE SECRET dbober_lake (TYPE azure, ${parts.join(", ")})`;
  }
}

/** A storage "not found" answer, such as Data Lake Storage's 404 PathNotFound. */
export function isPathNotFound(error: unknown): boolean {
  const message = (error as Error)?.message ?? String(error);
  return /\b404\b|PathNotFound|specified path does not exist|ContainerNotFound|BlobNotFound/i.test(message);
}

/** Whether `name` appears in `text` as a whole identifier (quoted or not). */
function mentions(text: string, name: string): boolean {
  let at = text.indexOf(name);
  while (at !== -1) {
    const before = text[at - 1] ?? " ";
    const after = text[at + name.length] ?? " ";
    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) return true;
    at = text.indexOf(name, at + 1);
  }
  return false;
}

function toDeltaError(error: unknown): DbError {
  if (error instanceof DbError) return error;
  const message = (error as Error)?.message ?? String(error);
  // "Permission Error: Cannot access file ... - file system operations are disabled by configuration"
  if (/disabled by configuration/i.test(message)) {
    return new DbError(`${message.split("\n")[0]}. A Delta Lake connection can only read inside its own location and tables.`, { code: "outside_lake", status: 403 });
  }
  if (/INTERRUPT/i.test(message)) return new DbError("The query was stopped.", { code: "interrupted" });
  if (/ChainedTokenCredential|AzureCliCredential|Azure Cli not installed|get-access-token/i.test(message)) {
    return new DbError(
      `${message.split("\n")[0]} The default credential chain found no Azure sign-in. Sign in with \`az login\` (Azure CLI) on this computer and try again, ` +
        "or set AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET, or use a service principal. In Docker the Azure CLI on your computer is not visible.",
      { code: "azure_sign_in" },
    );
  }
  const [, kind] = /^([A-Za-z ]+ Error):/.exec(message) ?? [];
  return new DbError(message.replace(/\n+LINE \d+:[\s\S]*$/, "").trim(), { code: kind?.toLowerCase().replaceAll(" ", "_"), cause: error });
}

/** DuckDB's own parse of a query. It has one for SELECT, DESCRIBE, SHOW and SUMMARIZE; EXPLAIN is parsed without its first word. */
async function parseTree(c: DuckDBConnection, sql: string): Promise<unknown> {
  // Not stripComments(): what is checked has to be what runs.
  const text = sql.replace(/^\s*EXPLAIN(\s+ANALY[SZ]E)?\b/i, "").replace(/;\s*$/, "");
  const [[json] = []] = (await c.runAndReadAll(`SELECT json_serialize_sql(${literal(text)})`)).getRowsJson();
  const tree = JSON.parse(String(json)) as { error?: boolean; error_message?: string };
  if (tree.error) throw new DbError(`This lake has protected data, and the query can't be checked against it${tree.error_message ? `: ${tree.error_message}` : ""}. Write it as one SELECT.`, { code: "protected", status: 403 });
  return tree;
}

async function runRead(c: DuckDBConnection, sql: string, maxRows: number, connectionName: string): Promise<ResultSet> {
  const readOnly = () =>
    new DbError(`"${connectionName}" is a read-only Delta Lake connection, so only SELECT, DESCRIBE, SHOW and EXPLAIN can run on it.`, {
      code: "read_only",
      status: 403,
    });
  const explained = stripComments(sql).replace(/^[\s(]*EXPLAIN(\s+ANALY[SZ]E)?\b/i, "");
  if (!READ_KEYWORDS.has(firstKeyword(explained)) || WRITING_FUNCTIONS.test(sql)) throw readOnly();
  const extracted = await c.extractStatements(sql);
  if (extracted.count !== 1) throw new DbError("Run one statement at a time.");
  const prepared = await extracted.prepare(0);
  if (!READ_STATEMENTS.has(prepared.statementType)) throw readOnly();
  const reader = await prepared.streamAndReadUntil(maxRows + 1);
  const types = reader.columnTypes().map(String);
  const rows = reader.getRowsJson();
  const truncated = rows.length > maxRows;
  return { fields: toFields(reader.columnNames(), types), rows: convertRows(truncated ? rows.slice(0, maxRows) : rows, types), truncated };
}

function toFields(names: string[], types: string[]): ResultField[] {
  return names.map((name, i) => ({ name, type: types[i]!.toLowerCase() }));
}

const INTEGER_TYPES = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|UTINYINT|USMALLINT|UINTEGER|UBIGINT|UHUGEINT)$/;

/** DuckDB's JSON rows as the grid expects them: safe integers as numbers, nested values as JSON text. */
function convertRows(rows: unknown[][], types: string[]): unknown[][] {
  return rows.map((row) =>
    row.map((value, i) => {
      if (value == null) return null;
      const type = types[i] ?? "";
      if (typeof value === "string" && INTEGER_TYPES.test(type)) {
        const n = Number(value);
        return Number.isSafeInteger(n) ? n : value;
      }
      if (type === "INTERVAL" && typeof value === "object") return formatInterval(value as { months: number; days: number; micros: string });
      return toJsonValue(value);
    }),
  );
}

function formatInterval(v: { months: number; days: number; micros: string }): string {
  const parts: string[] = [];
  const years = Math.trunc(v.months / 12);
  const months = v.months % 12;
  if (years) parts.push(`${years} year${Math.abs(years) === 1 ? "" : "s"}`);
  if (months) parts.push(`${months} month${Math.abs(months) === 1 ? "" : "s"}`);
  if (v.days) parts.push(`${v.days} day${Math.abs(v.days) === 1 ? "" : "s"}`);
  const micros = BigInt(v.micros);
  if (micros || !parts.length) {
    const neg = micros < 0n;
    const abs = neg ? -micros : micros;
    const s = abs / 1_000_000n;
    const frac = abs % 1_000_000n;
    const hh = String(s / 3600n).padStart(2, "0");
    const mm = String((s / 60n) % 60n).padStart(2, "0");
    const ss = String(s % 60n).padStart(2, "0");
    parts.push(`${neg ? "-" : ""}${hh}:${mm}:${ss}${frac ? `.${String(frac).padStart(6, "0").replace(/0+$/, "")}` : ""}`);
  }
  return parts.join(" ");
}

async function describe(c: DuckDBConnection, schema: string, table: string, partitionColumns: string[], comments: Record<string, string> = {}): Promise<ColumnInfo[]> {
  const reader = await c.runAndReadAll(`DESCRIBE ${ident(schema)}.${ident(table)}`);
  return reader.getRowObjectsJson().map((r, i) => {
    const name = String(r.column_name);
    return {
      name,
      type: String(r.column_type),
      nullable: r.null !== "NO",
      default: null,
      key: "",
      extra: partitionColumns.includes(name) ? "partition column" : "",
      comment: comments[name] ?? "",
      position: i + 1,
    };
  });
}

// Transaction log -------------------------------------------------------------------

interface LogListing {
  /** Commit versions with a JSON file, newest first. */
  commits: number[];
  /** Newest checkpoint: its version and files. */
  checkpoint: { version: number; files: string[] } | null;
}

async function logFiles(glob: Glob, path: string): Promise<LogListing> {
  const files = await glob(`${path}/_delta_log/*`);
  const commits: number[] = [];
  const checkpoints = new Map<number, string[]>();
  for (const file of files) {
    const name = String(file).replaceAll("\\", "/").split("/").at(-1)!;
    const commit = /^(\d{20})\.json$/.exec(name);
    if (commit) commits.push(Number(commit[1]));
    const checkpoint = /^(\d{20})\.checkpoint(\.[^/]*)?\.(parquet|json)$/.exec(name);
    if (checkpoint) {
      const v = Number(checkpoint[1]);
      checkpoints.set(v, [...(checkpoints.get(v) ?? []), String(file)]);
    }
  }
  commits.sort((a, b) => b - a);
  const newest = Math.max(-1, ...checkpoints.keys());
  return { commits, checkpoint: newest >= 0 ? { version: newest, files: checkpoints.get(newest)! } : null };
}

function logFile(path: string, version: number): string {
  return `${path}/_delta_log/${String(version).padStart(20, "0")}.json`;
}

async function readLogFiles(c: DuckDBConnection, path: string, versions: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!versions.length) return out;
  const files = versions.map((v) => logFile(path, v));
  const reader = await c.runAndReadAll(`SELECT filename, content FROM read_text([${files.map(literal).join(", ")}])`);
  for (const [filename, content] of reader.getRowsJson()) {
    const m = /(\d{20})\.json$/.exec(String(filename));
    if (m) out.set(Number(m[1]), String(content));
  }
  return out;
}

function actions(text: string): Record<string, unknown>[] {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

function toCommit(version: number, text: string): DeltaCommit {
  const info = (actions(text).find((a) => a.commitInfo)?.commitInfo ?? {}) as Record<string, unknown>;
  const parse = (v: unknown): Record<string, unknown> => {
    if (v && typeof v === "object") return v as Record<string, unknown>;
    return {};
  };
  const params = Object.fromEntries(
    Object.entries(parse(info.operationParameters)).map(([k, v]) => {
      if (typeof v !== "string") return [k, v];
      try {
        return [k, JSON.parse(v)];
      } catch {
        return [k, v];
      }
    }),
  );
  const ts = typeof info.timestamp === "number" ? new Date(info.timestamp).toISOString() : null;
  const engine = (info.engineInfo ?? info.clientVersion ?? null) as string | null;
  return {
    version,
    timestamp: ts,
    operation: (info.operation as string) ?? null,
    parameters: params,
    metrics: parse(info.operationMetrics),
    engine,
    user: (info.userName as string) ?? null,
  };
}

/**
 * The partition columns DuckDB's delta extension (2.0.0) misreads, or none. When the column right
 * before a partition column was renamed (its name in the data files differs: Delta's column mapping),
 * the extension mixes up the partition values without an error: they come back NULL, or as another
 * partition column's. Which of them are hit varies, so once one is, none is trusted. Tables
 * generated with 400 random mixes of columns matched this rule exactly.
 */
export function misreadColumns(schemaString: string, partitionColumns: string[], mapping: string | undefined): string[] {
  if (!partitionColumns.length || !mapping || mapping === "none") return [];
  const { fields = [] } = JSON.parse(schemaString) as { fields?: { name: string; metadata?: Record<string, unknown> }[] };
  const renamed = (f: (typeof fields)[number]) => (f.metadata?.["delta.columnMapping.physicalName"] ?? f.name) !== f.name;
  const partition = new Set(partitionColumns);
  const hit = fields.some((f, i) => i > 0 && partition.has(f.name) && !partition.has(fields[i - 1]!.name) && renamed(fields[i - 1]!));
  return hit ? partitionColumns : [];
}

function misreadWarning(t: LakeTable, columns: string[]): string {
  const names = columns.map((c) => `"${c}"`).join(", ");
  const one = columns.length === 1;
  const instead = /\.fabric\.microsoft\.com\//i.test(t.path) ? "Read this table through a Fabric SQL connection instead." : "To rely on this table, read it with another tool.";
  return `Don't trust the partition column${one ? "" : "s"} ${names} of ${t.schema}.${t.name} here: DuckDB can show ${one ? "it" : "them"} empty or with wrong values, because another column was renamed. Filters and groups on ${one ? "it" : "them"} can miss rows. ${instead}`;
}

/** Protocol, metadata and latest commit time from the log: newest JSON commits first, else the checkpoint. */
async function tableInfo(
  c: DuckDBConnection,
  glob: Glob,
  path: string,
): Promise<{ delta: DeltaTableInfo; partitionColumns: string[]; columnComments: Record<string, string>; misread: string[] }> {
  const log = await logFiles(glob, path);
  let metaData: Record<string, unknown> | undefined;
  let protocol: Record<string, unknown> | undefined;
  let lastCommitAt: string | null = null;
  const newer = log.commits.filter((v) => !log.checkpoint || v > log.checkpoint.version);
  for (let i = 0; i < newer.length && (!metaData || !protocol); i += 20) {
    const batch = newer.slice(i, i + 20);
    const texts = await readLogFiles(c, path, batch);
    for (const v of batch) {
      for (const a of actions(texts.get(v) ?? "")) {
        if (a.metaData && !metaData) metaData = a.metaData as Record<string, unknown>;
        if (a.protocol && !protocol) protocol = a.protocol as Record<string, unknown>;
        if (a.commitInfo && lastCommitAt == null && typeof (a.commitInfo as { timestamp?: unknown }).timestamp === "number") {
          lastCommitAt = new Date((a.commitInfo as { timestamp: number }).timestamp).toISOString();
        }
      }
    }
  }
  if ((!metaData || !protocol) && log.checkpoint) {
    const files = log.checkpoint.files;
    if (files.every((f) => f.endsWith(".parquet"))) {
      const reader = await c.runAndReadAll(
        `SELECT to_json(metaData)::VARCHAR, to_json(protocol)::VARCHAR FROM read_parquet([${files.map(literal).join(", ")}], union_by_name = true) WHERE metaData IS NOT NULL OR protocol IS NOT NULL`,
      );
      for (const [m, p] of reader.getRowsJson()) {
        if (m && !metaData) metaData = JSON.parse(String(m)) as Record<string, unknown>;
        if (p && !protocol) protocol = JSON.parse(String(p)) as Record<string, unknown>;
      }
    } else {
      const reader = await c.runAndReadAll(`SELECT content FROM read_text([${files.map(literal).join(", ")}])`);
      for (const [text] of reader.getRowsJson()) {
        for (const a of actions(String(text))) {
          if (a.metaData && !metaData) metaData = a.metaData as Record<string, unknown>;
          if (a.protocol && !protocol) protocol = a.protocol as Record<string, unknown>;
        }
      }
    }
  }
  const partitionColumns = Array.isArray(metaData?.partitionColumns) ? (metaData.partitionColumns as string[]) : [];
  const columnComments: Record<string, string> = {};
  try {
    const schema = JSON.parse(String(metaData?.schemaString ?? "{}")) as { fields?: { name: string; metadata?: Record<string, unknown> }[] };
    for (const f of schema.fields ?? []) if (typeof f.metadata?.comment === "string") columnComments[f.name] = f.metadata.comment;
  } catch {
    // No schema string: no comments.
  }
  const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const properties = Object.fromEntries(Object.entries((metaData?.configuration ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  const misread = misreadColumns(String(metaData?.schemaString ?? "{}"), partitionColumns, properties["delta.columnMapping.mode"]);
  const versions = [...log.commits, log.checkpoint?.version ?? -1];
  return {
    partitionColumns,
    columnComments,
    misread,
    delta: {
      path,
      version: versions.length ? Math.max(...versions) : null,
      partitionColumns,
      description: (metaData?.description as string) || null,
      properties,
      minReaderVersion: (protocol?.minReaderVersion as number) ?? null,
      minWriterVersion: (protocol?.minWriterVersion as number) ?? null,
      readerFeatures: strings(protocol?.readerFeatures),
      writerFeatures: strings(protocol?.writerFeatures),
      files: null,
      createdAt: typeof metaData?.createdTime === "number" ? new Date(metaData.createdTime).toISOString() : null,
      lastCommitAt,
    },
  };
}

function deltaDdl(schema: string, table: string, columns: ColumnInfo[], delta: DeltaTableInfo): string {
  const lines = columns.map((c) => `  ${ident(c.name)} ${c.type}${c.nullable ? "" : " NOT NULL"}${c.comment ? ` COMMENT ${literal(c.comment)}` : ""}`);
  let ddl = `-- Delta table, version ${delta.version ?? "?"}\nCREATE TABLE ${ident(schema)}.${ident(table)} (\n${lines.join(",\n")}\n)\nUSING DELTA`;
  if (delta.partitionColumns.length) ddl += `\nPARTITIONED BY (${delta.partitionColumns.map(ident).join(", ")})`;
  ddl += `\nLOCATION ${literal(delta.path)}`;
  if (delta.description) ddl += `\nCOMMENT ${literal(delta.description)}`;
  const props = Object.entries(delta.properties);
  if (props.length) ddl += `\nTBLPROPERTIES (\n${props.map(([k, v]) => `  ${literal(k)} = ${literal(v)}`).join(",\n")}\n)`;
  return `${ddl};`;
}

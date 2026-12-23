import { aggregate, describeAzureQuery, fillODataParams, neededProperties } from "./azure-aggregate.ts";
import type { AzureStorageService } from "./azure.ts";
import { editParts } from "./model-parts.ts";
import { GuardedAzure, GuardedSql } from "./guarded.ts";
import { DbError, type MySqlService } from "./mysql.ts";
import { fillParams, normalizeSpec, type SpecConnection, type SqlDialect } from "./reports.ts";
import { draftConcepts, enumValues } from "./ontology.ts";
import { checkAgainstSchema, draftModel, parseModel, splitTable, type AzureTableSample, type SemanticModel } from "./semantic.ts";
import { dialectOf, mayRead, splitStatements } from "./sql.ts";
import type { Store } from "./store.ts";
import type { ConnectionKind, DraftSource, DraftTable, ModelProblem, ModelVersion, Project, ProjectConnection, ProjectInput, ProtectionLevel, Relations, ReportQuery, ReportSpec, WidgetData } from "./types.ts";

/** Entities read at most for one Azure aggregation. */
const DEFAULT_AZURE_SCAN_LIMIT = 50_000;

/** Logic shared by the projects API and the insights assistant. */
export class ProjectService {
  private readonly store: Store;
  /** What a report or a project's assistant reads goes through the protection rules. */
  private readonly db: GuardedSql;
  private readonly azure: GuardedAzure;
  private readonly maxRows: number;
  private readonly timeoutMs: number;
  readonly azureScanLimit: number;
  /** Called after a model version is saved, e.g. to re-index knowledge with new synonyms. */
  onModelSaved?: (project: Project) => void;
  private readonly modelCache = new Map<string, { version: number; model: SemanticModel | null }>();

  constructor(store: Store, db: MySqlService, azure: AzureStorageService, options: { maxRows: number; queryTimeoutMs: number; azureScanLimit?: number }) {
    this.store = store;
    this.db = new GuardedSql(store, db);
    this.azure = new GuardedAzure(store, azure);
    this.maxRows = options.maxRows;
    this.timeoutMs = options.queryTimeoutMs;
    this.azureScanLimit = options.azureScanLimit ?? DEFAULT_AZURE_SCAN_LIMIT;
  }

  /** The databases and accounts as reports and assistants may see them. */
  get guarded(): { db: GuardedSql; azure: GuardedAzure } {
    return { db: this.db, azure: this.azure };
  }

  kindOf(pc: ProjectConnection): ConnectionKind {
    return this.store.getConnection(pc.connectionId)?.kind ?? "mysql";
  }

  /** How SQL literals are written for a project connection (by alias or id). */
  dialect(project: Project, ref: string): SqlDialect {
    const pc = project.connections.find((c) => c.alias === ref || c.connectionId === ref);
    return dialectOf(pc && this.kindOf(pc));
  }

  /** The project's connections with their kinds, for checking models and report specs. */
  specConnections(project: Project): SpecConnection[] {
    return project.connections.map((c) => ({ alias: c.alias, kind: this.kindOf(c) }));
  }

  project(id: string): Project {
    const project = this.store.getProject(id);
    if (!project) throw new DbError("Project not found", { status: 404, code: "not_found" });
    return project;
  }

  /** Checks a project's name and connections. Aliases default to a slug of the connection name. */
  cleanInput(input: unknown): ProjectInput {
    const body = (input ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new DbError("Give the project a name.", { status: 400 });
    const connections: ProjectConnection[] = [];
    if (body.connections !== undefined) {
      if (!Array.isArray(body.connections)) throw new DbError("connections must be a list.", { status: 400 });
      const aliases = new Set<string>();
      for (const raw of body.connections as Record<string, unknown>[]) {
        const connectionId = String(raw?.connectionId ?? "");
        const conn = this.store.getConnection(connectionId);
        if (!conn) throw new DbError(`Connection ${connectionId} does not exist.`, { status: 400 });
        let alias = slug(typeof raw.alias === "string" && raw.alias.trim() ? raw.alias : conn.name);
        if (!alias) alias = "db";
        if (aliases.has(alias)) throw new DbError(`The alias "${alias}" is used twice. Each connection in a project needs its own alias.`, { status: 400 });
        aliases.add(alias);
        const database = typeof raw.database === "string" && raw.database.trim() ? raw.database.trim() : conn.kind === "delta" ? "main" : conn.kind === "fabric" ? "dbo" : null;
        connections.push({ connectionId, alias, database });
      }
    }
    const COLORS = ["none", "green", "blue", "violet", "amber", "red"];
    const color = COLORS.includes(String(body.color)) ? (body.color as ProjectInput["color"]) : "none";
    return {
      name,
      description: typeof body.description === "string" ? body.description.trim() : "",
      color,
      ...(body.connections !== undefined ? { connections } : {}),
    };
  }

  /** A project connection by alias or connection id. */
  resolve(project: Project, ref: string): ProjectConnection {
    const pc = project.connections.find((c) => c.alias === ref) ?? project.connections.find((c) => c.connectionId === ref);
    if (!pc) {
      throw new DbError(`"${ref}" is not a connection of project "${project.name}". Use one of: ${project.connections.map((c) => c.alias).join(", ") || "(none)"}.`, {
        status: 400,
        code: "not_in_project",
      });
    }
    return pc;
  }

  /**
   * Runs a query on a project connection: one read-only statement on a SQL connection, or a table query
   * on Azure Storage (filtered by the service, then grouped and aggregated here).
   */
  async query(project: Project, q: ReportQuery, options: { maxRows?: number; signal?: AbortSignal } = {}): Promise<WidgetData> {
    const pc = this.resolve(project, q.connection);
    const kind = this.kindOf(pc);
    if (kind === "azure-storage") return this.azureQuery(pc, q, options.maxRows ?? this.maxRows, options.signal);
    if (!q.sql) throw new DbError(`"${pc.alias}" is a ${{ mysql: "MySQL", delta: "Delta Lake", fabric: "Fabric SQL" }[kind]} connection: send sql.`, { status: 400 });
    if (splitStatements(q.sql, dialectOf(kind)).length !== 1) throw new DbError("Send exactly one statement.", { status: 400 });
    if (!mayRead(q.sql, dialectOf(kind))) throw new DbError("Only read-only statements (SELECT, WITH, SHOW) can run here.", { status: 403, code: "read_only" });
    const result = await this.db.run(pc.connectionId, q.sql, {
      database: q.database ?? pc.database ?? undefined,
      maxRows: options.maxRows ?? this.maxRows,
      readOnly: true,
      timeoutMs: this.timeoutMs,
      signal: options.signal,
    });
    const set = result.results[0] ?? {};
    return { fields: set.fields ?? [], rows: set.rows ?? [], truncated: Boolean(set.truncated), durationMs: result.durationMs, sql: q.sql, ...(result.protection ? { protection: result.protection } : {}) };
  }

  async tables(pc: ProjectConnection, database: string) {
    return this.db.tables(pc.connectionId, database);
  }

  async table(pc: ProjectConnection, database: string, table: string) {
    return this.db.table(pc.connectionId, database, table);
  }

  async azureTables(pc: ProjectConnection): Promise<string[]> {
    return this.azure.listTables(pc.connectionId);
  }

  private async azureQuery(pc: ProjectConnection, q: ReportQuery, maxRows: number, signal?: AbortSignal): Promise<WidgetData> {
    if (!q.table) throw new DbError(`"${pc.alias}" is an Azure Storage connection: send table (and optionally filter, groupBy, measures), not sql.`, { status: 400 });
    if (q.groupBy?.length && !q.measures?.length) throw new DbError("groupBy needs at least one measure.", { status: 400 });
    const started = performance.now();
    // Plain entity listings stop at the row limit; aggregations read up to the scan limit.
    const limit = q.measures?.length ? this.azureScanLimit : Math.min(maxRows, q.limit ?? maxRows);
    const { entities, truncated, protection } = await this.azure.scanEntities(pc.connectionId, q.table, { filter: q.filter, select: neededProperties(q), limit, signal });
    let result;
    try {
      result = aggregate(entities, q);
    } catch (error) {
      throw new DbError((error as Error).message, { status: 400, cause: error });
    }
    const rows = result.rows.slice(0, maxRows);
    const masked = new Map(protection?.masked.map((m) => [m.field.slice(q.table!.length + 1), m.level]));
    return {
      fields: masked.size ? result.fields.map((f) => (masked.has(f.name) ? { ...f, masked: masked.get(f.name)! } : f)) : result.fields,
      rows,
      truncated: rows.length < result.rows.length || (!q.measures?.length && truncated),
      durationMs: Math.round(performance.now() - started),
      sql: describeAzureQuery(q),
      scanned: entities.length,
      partial: Boolean(q.measures?.length) && truncated,
      ...(protection && (protection.hidden.length || protection.masked.length) ? { protection } : {}),
    };
  }

  /** Data for one widget of a saved report, with parameter values filled in. */
  async widgetData(spec: ReportSpec, project: Project, widgetId: string, values: Record<string, unknown>): Promise<WidgetData> {
    const widget = spec.widgets.find((w) => w.id === widgetId);
    if (!widget) throw new DbError("Widget not found", { status: 404 });
    if (!widget.query) return { fields: [], rows: [], truncated: false, durationMs: 0, sql: "" };
    return this.query(project, fillQueryParams(widget.query, spec, values, this.dialect(project, widget.query.connection)), { maxRows: widget.type === "table" ? Math.min(this.maxRows, 5000) : 1000 });
  }

  spec(project: Project, input: unknown): ReportSpec {
    return normalizeSpec(input, this.specConnections(project));
  }

  /** Structural check plus, when asked, a check of tables and columns against the live schema. */
  async validate(project: Project, yaml: string, live = true): Promise<{ model: SemanticModel | null; problems: ModelProblem[] }> {
    const { model, problems } = parseModel(yaml, this.specConnections(project));
    if (model && live) {
      problems.push(...(await checkAgainstSchema(yaml, model, project.connections, (id, database) => this.db.relations(id, database), (id, table, filter) => this.sampleAzure(id, table, filter))));
    }
    problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    return { model, problems };
  }

  async saveModel(project: Project, yaml: string, message: string): Promise<ModelVersion> {
    const { problems } = await this.validate(project, yaml);
    const saved = this.store.addModelVersion(project.id, yaml, message.trim(), problems);
    this.onModelSaved?.(project);
    return saved;
  }

  /** The latest valid model, parsed (cached per version). */
  latestModel(project: Project): SemanticModel | null {
    const v = this.store.getModelVersion(project.id, undefined, true);
    if (!v) return null;
    const cached = this.modelCache.get(project.id);
    if (cached?.version === v.version) return cached.model;
    const model = parseModel(v.yaml, this.specConnections(project)).model;
    this.modelCache.set(project.id, { version: v.version, model });
    return model;
  }

  /** Adds a concept for every entity no concept covers yet, keeping the rest of the YAML. */
  async draftConcepts(project: Project, yaml: string): Promise<string> {
    const { model, problems } = parseModel(yaml, this.specConnections(project));
    if (!model) throw new DbError(`Fix the model first: ${problems.find((p) => p.severity === "error")?.message ?? "it could not be read"}`, { status: 400 });
    if (!Object.keys(model.entities).length) throw new DbError("Add entities to the model first; concepts are drafted from them.", { status: 400 });
    const schemas = new Map<string, Awaited<ReturnType<MySqlService["relations"]>>>();
    for (const entity of Object.values(model.entities)) {
      if (entity.source !== "sql") continue;
      const pc = project.connections.find((c) => c.alias === entity.connection);
      const { database } = splitTable(entity.table, pc?.database ?? null);
      const key = `${pc?.connectionId}:${database}`;
      if (!pc || !database || schemas.has(key)) continue;
      try {
        schemas.set(key, await this.db.relations(pc.connectionId, database));
      } catch {
        /* values are a bonus; draft without them */
      }
    }
    return draftConcepts(yaml, model.entities, model.concepts, (name, column) => {
      const e = model.entities[name]!;
      return enumValues([...schemas.values()], splitTable(e.table, null).table, column);
    });
  }

  /** Properties seen in the first entities of an Azure table, or null when there is no such table. */
  async sampleAzure(connectionId: string, table: string, filter?: string, top = 200): Promise<{ properties: Set<string>; sampled: number; types: Map<string, string>; protected: Map<string, ProtectionLevel> } | null> {
    try {
      const { columns, sampled } = await this.azure.sample(connectionId, table, filter, top);
      const types = new Map(columns.map((c) => [c.name, c.type]));
      return { properties: new Set(types.keys()), sampled, types, protected: new Map(columns.flatMap((c) => (c.protected ? [[c.name, c.protected] as const] : []))) };
    } catch (error) {
      if (error instanceof DbError && (error.status === 404 || error.code === "TableNotFound" || error.code === "ResourceNotFound")) return null;
      throw error;
    }
  }

  /** The databases a draft describes on a connection: a Delta Lake's schemas are its top folders, a Fabric lakehouse has its own. */
  private async draftDatabases(pc: ProjectConnection): Promise<string[]> {
    if (this.kindOf(pc) === "delta" || this.kindOf(pc) === "fabric") return this.db.databases(pc.connectionId);
    return pc.database ? [pc.database] : [];
  }

  /** The tables a draft can describe, per connection, and the entities of `yaml` that already use them. */
  async draftTables(project: Project, yaml = ""): Promise<DraftSource[]> {
    const entities = Object.entries(parseModel(yaml, this.specConnections(project)).model?.entities ?? {});
    return Promise.all(
      project.connections.map(async (pc): Promise<DraftSource> => {
        const kind = this.kindOf(pc);
        const mine = entities.filter(([, e]) => e.connection === pc.alias);
        try {
          if (kind === "azure-storage") {
            const tables = (await this.azure.listTables(pc.connectionId)).filter((t) => !this.azure.isClosed(pc.connectionId, t));
            return { connection: pc.alias, kind, tables: tables.map((name) => ({ name, database: null, rows: null, entity: mine.find(([, e]) => e.table === name)?.[0] ?? null })) };
          }
          const databases = await this.draftDatabases(pc);
          if (!databases.length) return { connection: pc.alias, kind, tables: [], error: "Pick a default database for this connection in the project first." };
          const lists = await Promise.all(databases.map(async (database) => ({ database, tables: await this.db.tables(pc.connectionId, database) })));
          return {
            connection: pc.alias,
            kind,
            tables: lists.flatMap(({ database, tables }) =>
              tables.filter((t) => !t.protected).map((t) => ({
                name: t.name,
                database,
                rows: t.rows ?? null,
                entity:
                  mine.find(([, e]) => {
                    const at = splitTable(e.table, pc.database);
                    return at.table.toLowerCase() === t.name.toLowerCase() && at.database?.toLowerCase() === database.toLowerCase();
                  })?.[0] ?? null,
              })),
            ),
          };
        } catch (error) {
          return { connection: pc.alias, kind, tables: [], error: (error as Error).message };
        }
      }),
    );
  }

  /**
   * A model built from the tables of the project's connections (Azure tables from a sample of
   * entities): all of them, or the picked ones. With `yaml`, the new entities are added to it.
   */
  async draft(project: Project, options: { tables?: DraftTable[]; yaml?: string } = {}): Promise<string> {
    const { tables, yaml } = options;
    if (tables && !tables.length) throw new DbError("Pick at least one table.", { status: 400 });
    const wanted = (pc: ProjectConnection, database: string | null) => tables?.filter((t) => t.connection === pc.alias && (t.database ?? null) === database).map((t) => t.table);
    let existing: { model: SemanticModel; connections: ProjectConnection[] } | undefined;
    if (yaml?.trim()) {
      const { model, problems } = parseModel(yaml, this.specConnections(project));
      if (!model) throw new DbError(`Fix the model first: ${problems.find((p) => p.severity === "error")?.message ?? "it could not be read"}`, { status: 400 });
      existing = { model, connections: project.connections };
    }
    const sources = [];
    const azureTables: AzureTableSample[] = [];
    for (const pc of project.connections) {
      if (tables && !tables.some((t) => t.connection === pc.alias)) continue;
      if (this.kindOf(pc) === "azure-storage") {
        for (const table of wanted(pc, null) ?? (await this.azure.listTables(pc.connectionId)).filter((t) => !this.azure.isClosed(pc.connectionId, t))) {
          const sample = await this.sampleAzure(pc.connectionId, table);
          if (sample) azureTables.push({ connection: pc, table, properties: [...sample.types].filter(([name]) => sample.protected.get(name) !== "hidden").map(([name, type]) => ({ name, type })) });
        }
        continue;
      }
      const databases = await this.draftDatabases(pc);
      if (!databases.length) throw new DbError(`Pick a default database for "${pc.alias}" first, so DBober knows which tables to describe.`, { status: 400 });
      for (const database of databases) {
        const only = wanted(pc, database);
        if (only && !only.length) continue;
        sources.push({ connection: pc, relations: withoutHidden(await this.db.relations(pc.connectionId, database)), ...(only ? { only: new Set(only) } : {}) });
      }
    }
    if (!sources.length && !azureTables.length) throw new DbError(tables ? "None of these tables were found." : "Add a connection with tables to the project first.", { status: 400 });
    const draft = draftModel(project.name, sources, azureTables, existing);
    if (!existing) return draft;
    return editParts(yaml!, draft).yaml;
  }
}

/** A model has no use for tables and fields that no report can read. Masked numbers and dates are text or a year, not amounts. */
function withoutHidden(r: Relations): Relations {
  return {
    ...r,
    tables: r.tables
      .filter((t) => !t.protected)
      .map((t) => ({ ...t, columns: t.columns.filter((c) => c.protected !== "hidden").map((c) => (c.protected && c.key !== "PRI" ? { ...c, type: "varchar(255)" } : c)) })),
  };
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/** Fills report parameters into a widget query: escaped SQL literals, or OData literals for Azure filters. */
export function fillQueryParams(q: ReportQuery, spec: ReportSpec, values: Record<string, unknown>, dialect: SqlDialect = "mysql"): ReportQuery {
  const params = spec.params ?? [];
  return {
    ...q,
    ...(q.sql ? { sql: fillParams(q.sql, params, values, dialect) } : {}),
    ...(q.filter ? { filter: fillODataParams(q.filter, params, values) } : {}),
  };
}

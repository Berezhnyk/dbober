import { DbError, type MySqlService } from "./mysql.ts";
import { fillParams, normalizeSpec } from "./reports.ts";
import { checkAgainstSchema, draftModel, parseModel, type SemanticModel } from "./semantic.ts";
import { isReadOnly, splitStatements } from "./sql.ts";
import type { Store } from "./store.ts";
import type { ModelProblem, ModelVersion, Project, ProjectConnection, ProjectInput, ReportQuery, ReportSpec, WidgetData } from "./types.ts";

/** Logic shared by the projects API and the insights assistant. */
export class ProjectService {
  private readonly store: Store;
  private readonly db: MySqlService;
  private readonly maxRows: number;
  private readonly timeoutMs: number;

  constructor(store: Store, db: MySqlService, options: { maxRows: number; queryTimeoutMs: number }) {
    this.store = store;
    this.db = db;
    this.maxRows = options.maxRows;
    this.timeoutMs = options.queryTimeoutMs;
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
        const database = typeof raw.database === "string" && raw.database.trim() ? raw.database.trim() : null;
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
    const conn = this.store.getConnection(pc.connectionId);
    if (conn?.kind === "azure-storage") throw new DbError(`"${pc.alias}" is an Azure Storage connection; only MySQL connections can be queried.`, { status: 400 });
    return pc;
  }

  /** Runs one read-only statement on a project connection. */
  async query(project: Project, q: ReportQuery, options: { maxRows?: number } = {}): Promise<WidgetData> {
    const pc = this.resolve(project, q.connection);
    if (splitStatements(q.sql).length !== 1) throw new DbError("Send exactly one statement.", { status: 400 });
    if (!isReadOnly(q.sql)) throw new DbError("Only read-only statements (SELECT, WITH, SHOW) can run here.", { status: 403, code: "read_only" });
    const result = await this.db.run(pc.connectionId, q.sql, {
      database: q.database ?? pc.database ?? undefined,
      maxRows: options.maxRows ?? this.maxRows,
      readOnly: true,
      timeoutMs: this.timeoutMs,
    });
    const set = result.results[0] ?? {};
    return { fields: set.fields ?? [], rows: set.rows ?? [], truncated: Boolean(set.truncated), durationMs: result.durationMs, sql: q.sql };
  }

  async tables(pc: ProjectConnection, database: string) {
    return this.db.tables(pc.connectionId, database);
  }

  async table(pc: ProjectConnection, database: string, table: string) {
    return this.db.table(pc.connectionId, database, table);
  }

  /** Data for one widget of a saved report, with parameter values filled in. */
  async widgetData(spec: ReportSpec, project: Project, widgetId: string, values: Record<string, unknown>): Promise<WidgetData> {
    const widget = spec.widgets.find((w) => w.id === widgetId);
    if (!widget) throw new DbError("Widget not found", { status: 404 });
    if (!widget.query) return { fields: [], rows: [], truncated: false, durationMs: 0, sql: "" };
    const sql = fillParams(widget.query.sql, spec.params ?? [], values);
    return this.query(project, { ...widget.query, sql }, { maxRows: widget.type === "table" ? Math.min(this.maxRows, 5000) : 1000 });
  }

  spec(project: Project, input: unknown): ReportSpec {
    return normalizeSpec(input, project.connections.map((c) => c.alias));
  }

  /** Structural check plus, when asked, a check of tables and columns against the live schema. */
  async validate(project: Project, yaml: string, live = true): Promise<{ model: SemanticModel | null; problems: ModelProblem[] }> {
    const { model, problems } = parseModel(yaml, project.connections.map((c) => c.alias));
    if (model && live) {
      const mysql = project.connections.filter((c) => this.store.getConnection(c.connectionId)?.kind !== "azure-storage");
      problems.push(...(await checkAgainstSchema(yaml, model, mysql, (id, database) => this.db.relations(id, database))));
    }
    problems.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    return { model, problems };
  }

  async saveModel(project: Project, yaml: string, message: string): Promise<ModelVersion> {
    const { problems } = await this.validate(project, yaml);
    return this.store.addModelVersion(project.id, yaml, message.trim(), problems);
  }

  /** A first model built from the tables of the project's MySQL connections. */
  async draft(project: Project): Promise<string> {
    const sources = [];
    for (const pc of project.connections) {
      if (this.store.getConnection(pc.connectionId)?.kind === "azure-storage") continue;
      const databases = pc.database ? [pc.database] : [];
      if (!databases.length) throw new DbError(`Pick a default database for "${pc.alias}" first, so DBober knows which tables to describe.`, { status: 400 });
      for (const database of databases) sources.push({ connection: pc, relations: await this.db.relations(pc.connectionId, database) });
    }
    if (!sources.length) throw new DbError("Add a MySQL connection to the project first.", { status: 400 });
    return draftModel(project.name, sources);
  }
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

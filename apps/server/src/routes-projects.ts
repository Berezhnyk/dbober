import { Hono } from "hono";
import { log } from "./log.ts";
import { DbError, errorBody, toDbError } from "./mysql.ts";
import type { KnowledgeService } from "./knowledge.ts";
import { fillQueryParams, type ProjectService } from "./projects.ts";
import { ReportSpecError } from "./reports.ts";
import type { Store } from "./store.ts";
import type { DraftTable, ReportParam, ReportQuery, ReportSpec } from "./types.ts";

/** Projects, semantic model versions and reports. Mounted under /api. */
export function createProjectsApi({ store, projects, knowledge }: { store: Store; projects: ProjectService; knowledge: KnowledgeService }) {
  const api = new Hono();

  api.onError((error, c) => {
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not valid JSON." }, 400);
    if (error instanceof ReportSpecError) return c.json({ error: error.message, code: "invalid_report" }, 400);
    const e = error instanceof DbError ? error : toDbError(error);
    if (!(error instanceof DbError) && !(error as { sqlMessage?: string }).sqlMessage) log.exception(error);
    else log.failed(error);
    return c.json(errorBody(e), e.status as 400);
  });

  const report = (id: string) => {
    const r = store.getReport(id);
    if (!r) throw new DbError("Report not found", { status: 404, code: "not_found" });
    return r;
  };

  // Projects ------------------------------------------------------------------------

  api.get("/projects", (c) => c.json(store.listProjects()));

  api.post("/projects", async (c) => c.json(store.createProject(projects.cleanInput(await c.req.json())), 201));

  api.get("/projects/:id", (c) => c.json(projects.project(c.req.param("id"))));

  api.put("/projects/:id", async (c) => {
    const id = c.req.param("id");
    projects.project(id);
    return c.json(store.updateProject(id, projects.cleanInput(await c.req.json())));
  });

  api.post("/projects/:id/duplicate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const copy = store.duplicateProject(c.req.param("id"), typeof body.name === "string" ? body.name : undefined);
    if (!copy) throw new DbError("Project not found", { status: 404 });
    return c.json(copy, 201);
  });

  api.delete("/projects/:id", (c) => {
    if (!store.deleteProject(c.req.param("id"))) throw new DbError("Project not found", { status: 404 });
    return c.body(null, 204);
  });

  // Semantic model ------------------------------------------------------------------

  api.get("/projects/:id/model", (c) => {
    const project = projects.project(c.req.param("id"));
    const v = c.req.query("version");
    return c.json(store.getModelVersion(project.id, v ? Number(v) : undefined) ?? null);
  });

  api.get("/projects/:id/model/versions", (c) => c.json(store.listModelVersions(projects.project(c.req.param("id")).id)));

  api.post("/projects/:id/model", async (c) => {
    const project = projects.project(c.req.param("id"));
    const { yaml, message } = (await c.req.json()) as { yaml?: string; message?: string };
    if (typeof yaml !== "string" || !yaml.trim()) throw new DbError("The model is empty.", { status: 400 });
    return c.json(await projects.saveModel(project, yaml, String(message ?? "")), 201);
  });

  api.post("/projects/:id/model/validate", async (c) => {
    const project = projects.project(c.req.param("id"));
    const { yaml, live } = (await c.req.json()) as { yaml?: string; live?: boolean };
    const { problems } = await projects.validate(project, String(yaml ?? ""), live !== false);
    return c.json({ problems });
  });

  /** The tables a draft can describe, marking those the given YAML already has. */
  api.post("/projects/:id/model/draft-tables", async (c) => {
    const { yaml } = (await c.req.json().catch(() => ({}))) as { yaml?: string };
    return c.json(await projects.draftTables(projects.project(c.req.param("id")), String(yaml ?? "")));
  });

  /** Drafts entities for the picked tables (all without `tables`), added to `yaml` when given. Saves nothing. */
  api.post("/projects/:id/model/draft", async (c) => {
    const project = projects.project(c.req.param("id"));
    const { tables, yaml } = (await c.req.json().catch(() => ({}))) as { tables?: DraftTable[]; yaml?: string };
    if (tables !== undefined && !Array.isArray(tables)) throw new DbError("tables must be a list.", { status: 400 });
    return c.json({ yaml: await projects.draft(project, { tables, yaml }) });
  });

  /** Adds concepts for the entities of the given YAML that no concept covers yet. Saves nothing. */
  api.post("/projects/:id/model/draft-concepts", async (c) => {
    const project = projects.project(c.req.param("id"));
    const { yaml } = (await c.req.json()) as { yaml?: string };
    return c.json({ yaml: await projects.draftConcepts(project, String(yaml ?? "")) });
  });

  // Knowledge -----------------------------------------------------------------------

  api.get("/projects/:id/knowledge", (c) => {
    const project = projects.project(c.req.param("id"));
    const q = c.req.query("q");
    if (q) return c.json(knowledge.search(project, q, { limit: 50, includeDrafts: true }).map((h) => ({ ...h.item, snippet: h.snippet })));
    return c.json(store.listKnowledge(project.id, { status: c.req.query("status"), kind: c.req.query("kind") }));
  });

  api.post("/projects/:id/knowledge", async (c) => {
    const project = projects.project(c.req.param("id"));
    const body = (await c.req.json()) as Record<string, unknown>;
    return c.json(knowledge.create(project, { status: "approved", ...body }, { author: "person" }), 201);
  });

  api.get("/projects/:id/knowledge/:item", (c) => {
    const project = projects.project(c.req.param("id"));
    const item = knowledge.item(project, c.req.param("item"));
    return c.json({ item, revisions: store.knowledgeRevisions(item.id), citedBy: knowledge.citedBy(project, item.id) });
  });

  api.put("/projects/:id/knowledge/:item", async (c) => {
    const project = projects.project(c.req.param("id"));
    const { note, ...body } = (await c.req.json()) as Record<string, unknown> & { note?: string };
    return c.json(knowledge.update(project, c.req.param("item"), body, String(note ?? "")));
  });

  api.delete("/projects/:id/knowledge/:item", (c) => {
    const project = projects.project(c.req.param("id"));
    store.deleteKnowledge(knowledge.item(project, c.req.param("item")).id);
    return c.body(null, 204);
  });

  api.get("/projects/:id/conversations", (c) => c.json(store.listConversations(projects.project(c.req.param("id")).id)));

  /**
   * Runs one widget query on a project connection, for previewing widgets: read-only SQL on MySQL,
   * or a table query on Azure Storage. Report params are filled with their defaults (or values).
   */
  api.post("/projects/:id/query", async (c) => {
    const project = projects.project(c.req.param("id"));
    const body = (await c.req.json()) as ReportQuery & { params?: ReportParam[]; values?: Record<string, unknown> };
    if (!body.connection || (!body.sql && !body.table)) throw new DbError("Send connection and sql (MySQL, Delta Lake, Fabric) or table (Azure Storage).", { status: 400 });
    const { params, values, ...query } = body;
    const filled = fillQueryParams(query, { title: "", widgets: [], params: Array.isArray(params) ? params : [] }, values ?? {}, projects.dialect(project, query.connection));
    return c.json(await projects.query(project, filled, { maxRows: 1000 }));
  });

  // Reports -------------------------------------------------------------------------

  api.get("/projects/:id/reports", (c) => c.json(store.listReports(projects.project(c.req.param("id")).id)));

  api.post("/projects/:id/reports", async (c) => {
    const project = projects.project(c.req.param("id"));
    const { spec } = (await c.req.json()) as { spec?: unknown };
    return c.json(store.createReport(project.id, projects.spec(project, spec), null), 201);
  });

  api.get("/reports/:id", (c) => {
    const r = report(c.req.param("id"));
    return c.json({ report: r, project: projects.project(r.projectId) });
  });

  api.put("/reports/:id", async (c) => {
    const r = report(c.req.param("id"));
    const { spec, message } = (await c.req.json()) as { spec?: unknown; message?: string };
    return c.json(store.updateReport(r.id, projects.spec(projects.project(r.projectId), spec), String(message ?? "Edited")));
  });

  api.delete("/reports/:id", (c) => {
    if (!store.deleteReport(c.req.param("id"))) throw new DbError("Report not found", { status: 404 });
    return c.body(null, 204);
  });

  /** The knowledge a report cites: items, which widgets use their verified query as is, and what changed since. */
  api.get("/reports/:id/knowledge", (c) => c.json(knowledge.reportKnowledge(report(c.req.param("id")))));

  api.get("/reports/:id/versions", (c) => c.json(store.listReportVersions(report(c.req.param("id")).id)));

  api.get("/reports/:id/versions/:version", (c) => {
    const spec = store.getReportVersion(report(c.req.param("id")).id, Number(c.req.param("version")));
    if (!spec) throw new DbError("Version not found", { status: 404 });
    return c.json(spec);
  });

  /** Data for one widget. `spec` previews unsaved edits; it is validated like a saved one. */
  api.post("/reports/:id/data", async (c) => {
    const r = report(c.req.param("id"));
    const project = projects.project(r.projectId);
    const body = (await c.req.json()) as { widgetId?: string; params?: Record<string, unknown>; spec?: unknown };
    const spec: ReportSpec = body.spec ? projects.spec(project, body.spec) : r.spec;
    return c.json(await projects.widgetData(spec, project, String(body.widgetId ?? ""), body.params ?? {}));
  });

  return api;
}

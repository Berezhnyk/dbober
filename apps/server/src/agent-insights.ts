import { join } from "node:path";
import {
  createAgentServer,
  defineTool,
  fileStorage,
  lmStudio,
  ollama,
  Type,
  ui,
  type AgentUser,
  type Hook,
  type OpenAICompatibleProviderConfig,
  type TableColumn,
  type UiBlock,
} from "@klymbak/server";
import { agentQueries, STOPPED_TEXT } from "./agent-queries.ts";
import { projectAccessHook } from "./assistant-access.ts";
import type { PasswordAuth } from "./auth.ts";
import { DbError, toDbError, type MySqlService } from "./mysql.ts";
import { formatItem, KNOWLEDGE_KINDS, type KnowledgeService } from "./knowledge.ts";
import { conceptSummary } from "./ontology.ts";
import { fillQueryParams, type ProjectService } from "./projects.ts";
import { ReportSpecError } from "./reports.ts";
import { hasErrors, modelSummary, parseModel } from "./semantic.ts";
import type { Store } from "./store.ts";
import type { Project, ReportQuery, ReportSpec, WidgetData } from "./types.ts";

export interface InsightsDeps {
  store: Store;
  db: MySqlService;
  projects: ProjectService;
  knowledge: KnowledgeService;
  auth: PasswordAuth;
  dataDir: string;
  agentMaxRows: number;
  lmStudioUrl?: string;
  ollamaUrl?: string;
  defaultModel?: string;
}

/** The header the web UI sends to say which project a conversation belongs to. */
export const PROJECT_HEADER = "x-dbober-project";

const BASE_PROMPT = `You are DBober's data analyst. You help people get insights from the databases of one project, using the project's semantic model: a YAML description of the entities (tables), their dimensions and measures, joins, metrics and a glossary of business terms.

How to work:
- The semantic model is the agreed meaning of the data. Use its measures, metrics and glossary definitions instead of inventing your own (if "revenue" is SUM(total) on paid orders, use exactly that). Quote the measure or metric you used.
- If you do not have the model in front of you, call get_semantic_model first.
- Entities say which connection alias and table they live on. For MySQL connections, write MySQL 8 SQL against those tables and run it with run_query. Read-only only: you cannot change data.
- Delta Lake connections run DuckDB SQL (not MySQL): quote identifiers with double quotes, use date_trunc('month', ts), strftime(ts, '%Y-%m'), ILIKE, GROUP BY ALL. Tables are schema.table, where the schema is "main" unless the model says otherwise. Read the table as it was with FROM delta_scan('<path from describe_table>', version => 3).
- Azure Storage connections (entities with source: azure) have no SQL. Query them with run_query using table, an optional OData filter, groupBy and measures instead of sql. DBober reads the matching entities (up to a scan limit) and aggregates them itself, so always narrow with a filter on PartitionKey or Timestamp when you can, and say so when a result is marked partial. You cannot join an Azure table with anything else in one query: run two queries and combine the answers yourself.
- If a question needs a table or column the model does not describe, use list_tables and describe_table, answer carefully, and say the model does not cover it. Offer to extend the model with propose_model_change.
- Answer in business terms first (the number, the trend, what stands out), then show how you got it. Round sensibly and name units and time ranges.
- When a result is worth seeing as a chart, pass visualize to run_query.
- When the person wants something to keep, share or revisit, build a report with create_report: a standalone page of widgets that re-run their queries whenever it is opened. Good reports have 2-4 KPI widgets on top (width 3 each), then charts (width 6 or 12), then a detail table. Use params with {{name}} placeholders for things like date ranges, and give them sensible defaults. Every widget query must run on its own; create_report runs them all once and tells you which ones fail.
- To change an existing report, get_report it, then update_report with the full new spec.
- Never ask for or reveal passwords.

Concepts (the ontology): the model's concepts name the business things people ask about, with synonyms, the entities that hold them (represented_by, with the key that identifies one), relations, hierarchies, what coded values mean, and units. Map the person's words to concepts through their synonyms, filter on coded values by their meaning, use relations and their via to join, and drill along hierarchies. When a concept lives in two sources (MySQL and Azure), query each source and combine the answers yourself by the shared key. Call get_ontology for the details of a concept.

Knowledge: the team keeps reviewed rules, definitions, caveats, verified queries and notes. Pinned ones are below; others that match a question arrive with it, and search_knowledge finds more. Rules and definitions win over your own assumptions. Prefer a verified query that answers the question (fill its params) over writing a new one. Mention any caveat that touches the data you used.
- End every answer that uses data with one line: "Based on:" followed by the measures, metrics and knowledge items you relied on. Write knowledge items as the Markdown links they come with, exactly: [Title](#knowledge/<id>).
- When the person corrects you or states how something should be counted ("revenue excludes refunds", "fiscal year starts in April"), call propose_knowledge so the team can keep it. They review it before it counts. Do not propose what the model or an approved item already says.
- When the person confirms a result is right and it answers a question likely to come back, offer save_verified_query.

Report spec (JSON):
{ "title": "...", "description": "...",
  "params": [{ "name": "start", "label": "From", "type": "date", "default": "2026-01-01" }],
  "widgets": [
    { "id": "revenue", "type": "kpi", "title": "Revenue", "width": 3, "query": { "connection": "<alias>", "sql": "SELECT SUM(total) AS revenue, ... AS previous FROM ... WHERE created_at >= {{start}}" }, "value": "revenue", "compare": "previous", "compareLabel": "vs previous period", "format": "currency", "currency": "USD" },
    { "id": "trend", "type": "chart", "kind": "line", "title": "Revenue by month", "width": 8, "query": { ... }, "x": "month", "y": ["revenue"] },
    { "id": "mix", "type": "chart", "kind": "donut", "width": 4, "query": { ... }, "x": "status", "y": ["orders"] },
    { "id": "by_country", "type": "chart", "kind": "bar", "query": { ... }, "x": "month", "y": ["revenue"], "series": "country", "stacked": true },
    { "id": "notes", "type": "text", "markdown": "Paid orders since {{start}}: **{{orders}}**", "query": { ... } },
    { "id": "top", "type": "table", "title": "Top customers", "query": { ... }, "pageSize": 10 }
  ] }
Any widget may also carry "basedOn": ["<knowledge id>", ...] (the rules, definitions and caveats it follows) and "verifiedQuery": "<knowledge id>" when its query is a verified query used as is. Always fill them when they apply: the report shows them to readers.
Azure Table queries use the same widgets, with a different query:
    { "connection": "<azure alias>", "table": "Devices", "filter": "PartitionKey eq {{site}} and Timestamp ge {{start}}",
      "groupBy": ["Timestamp:day", "Model"], "measures": [{ "name": "devices", "agg": "count" }, { "name": "avg_temp", "agg": "avg", "property": "Temperature" }],
      "orderBy": "devices desc", "limit": 20 }
  groupBy entries are property names, or property:bucket (hour, day, week, month, year) for time buckets; the output column of "Timestamp:day" is "Timestamp_day". Measures: count, count_distinct, sum, avg, min, max (all but count need property). Without measures, the query lists entities (use select for the columns). {{param}} placeholders inside an OData filter become quoted OData literals (datetime'...' for date params), so do not quote them yourself.
Chart kinds: line, bar, area, pie, donut. Formats: number, integer, currency, percent (0.25 = 25%), text, date. A text widget's {{column}} placeholders read the first row of its query. width is out of 12 (default 12).`;

function projectOf(user: AgentUser): string {
  const id = user.projectId;
  if (typeof id !== "string") throw new DbError("This conversation is not attached to a project.");
  return id;
}

export function createInsightsTools({ store, projects, knowledge, agentMaxRows }: Pick<InsightsDeps, "store" | "projects" | "knowledge" | "agentMaxRows">) {
  const project = (user: AgentUser) => projects.project(projectOf(user));
  const connectionArg = Type.String({ description: "Connection alias from the project (see the semantic model or list_project_connections)." });
  const fail = (error: unknown) => {
    const e = toDbError(error);
    return { text: `${e.code && e.code !== "error" ? `${e.code}: ` : ""}${e.message}`, isError: true };
  };

  const getModel = defineTool({
    name: "get_semantic_model",
    label: "Read the semantic model",
    description: "The project's semantic model (YAML): entities, dimensions, measures, joins, metrics and glossary. The latest valid version unless a version number is given.",
    readOnly: true,
    parameters: Type.Object({ version: Type.Optional(Type.Number()) }),
    execute: ({ version }, ctx) => {
      const p = project(ctx.user);
      const v = version != null ? store.getModelVersion(p.id, version) : (store.getModelVersion(p.id, undefined, true) ?? store.getModelVersion(p.id));
      if (!v) return `Project "${p.name}" has no semantic model yet. Work from the schema (list_tables, describe_table) and suggest one with propose_model_change.`;
      return `Semantic model of "${p.name}", version ${v.version}${v.valid ? "" : " (has errors)"}:\n\n${v.yaml}`;
    },
  });

  const listConnections = defineTool({
    name: "list_project_connections",
    label: "List project connections",
    description: "The connections of this project: alias (used in the model and in queries), name, type and default database.",
    readOnly: true,
    parameters: Type.Object({}),
    execute: (_, ctx) => {
      const p = project(ctx.user);
      const rows = p.connections.map((pc) => {
        const c = store.getConnection(pc.connectionId);
        return {
          alias: pc.alias,
          name: c?.name ?? "?",
          type: c?.kind ?? "?",
          database: pc.database ?? "",
          read_only: c?.readOnly ? "yes" : "no",
          assistant_access: c?.assistant === false ? "off (you can't query it)" : "on",
        };
      });
      return { text: JSON.stringify(rows), ui: ui.table({ title: `Connections in ${p.name}`, columns: Object.keys(rows[0] ?? { alias: 1 }).map((k) => ({ key: k, label: k })), rows }) };
    },
  });

  const listTables = defineTool({
    name: "list_tables",
    label: "List tables",
    description: "Tables and views in a database of a project connection (the connection's default database when omitted). For an Azure Storage connection, its tables.",
    readOnly: true,
    parameters: Type.Object({ connection: connectionArg, database: Type.Optional(Type.String()) }),
    execute: async ({ connection, database }, ctx) => {
      try {
        const pc = projects.resolve(project(ctx.user), connection);
        if (projects.kindOf(pc) === "azure-storage") return (await projects.azureTables(pc)).join("\n") || "No tables.";
        const db = database ?? pc.database;
        if (!db) return { text: "Name the database: this connection has no default.", isError: true };
        const tables = await projects.tables(pc, db);
        return tables.map((t) => `${t.name}${t.type === "view" ? " (view)" : ""} ~${t.rows ?? "?"} rows${t.comment ? ` — ${t.comment}` : ""}`).join("\n") || "No tables.";
      } catch (error) {
        return fail(error);
      }
    },
  });

  const describeTable = defineTool({
    name: "describe_table",
    label: "Describe table",
    description: "Columns, keys and foreign keys of a table on a project connection. For an Azure table, the properties seen in a sample of its entities (Azure tables have no fixed schema).",
    readOnly: true,
    parameters: Type.Object({ connection: connectionArg, database: Type.Optional(Type.String()), table: Type.String() }),
    execute: async ({ connection, database, table }, ctx) => {
      try {
        const pc = projects.resolve(project(ctx.user), connection);
        if (projects.kindOf(pc) === "azure-storage") {
          const sample = await projects.sampleAzure(pc.connectionId, table);
          if (!sample) return { text: `There is no table "${table}" on ${pc.alias}.`, isError: true };
          return [
            `${table} (Azure table, properties seen in the first ${sample.sampled} entities; other entities may have more)`,
            ...[...sample.types].map(([name, type]) => `- ${name} ${type}${name === "PartitionKey" || name === "RowKey" ? " [key]" : ""}`),
          ].join("\n");
        }
        const db = database ?? pc.database;
        if (!db) return { text: "Name the database: this connection has no default.", isError: true };
        const t = await projects.table(pc, db, table);
        return [
          `${db}.${t.name} ~${t.rows ?? "?"} rows`,
          ...t.columns.map((c) => `- ${c.name} ${c.type}${c.nullable ? "" : " NOT NULL"}${c.key ? ` [${c.key}]` : ""}${c.comment ? ` — ${c.comment}` : ""}`),
          ...t.foreignKeys.map((f) => `FK (${f.columns.join(", ")}) -> ${f.refTable}(${f.refColumns.join(", ")})`),
          ...(t.delta
            ? [`Delta table at ${t.delta.path}, version ${t.delta.version ?? "?"}, partitioned by ${t.delta.partitionColumns.join(", ") || "nothing"}. Query it as ${db}.${t.name} with DuckDB SQL.`]
            : []),
        ].join("\n");
      } catch (error) {
        return fail(error);
      }
    },
  });

  const runQuery = defineTool({
    name: "run_query",
    label: "Run query",
    description: `Run one read-only SQL statement on a MySQL or Delta Lake (DuckDB SQL) project connection, or a table query (table, filter, groupBy, measures) on an Azure Storage connection. At most ${agentMaxRows} rows come back. Pass visualize to show the result as a chart too.`,
    readOnly: true,
    parameters: Type.Object({
      connection: connectionArg,
      database: Type.Optional(Type.String()),
      sql: Type.Optional(Type.String({ description: "MySQL and Delta Lake connections: the statement." })),
      table: Type.Optional(Type.String({ description: "Azure connections: the table." })),
      filter: Type.Optional(Type.String({ description: "Azure: OData filter, e.g. PartitionKey eq 'eu' and Timestamp ge datetime'2026-01-01T00:00:00Z'." })),
      groupBy: Type.Optional(Type.Array(Type.String(), { description: "Azure: properties to group by, or property:day/week/month/... for time buckets." })),
      measures: Type.Optional(
        Type.Array(
          Type.Object({ name: Type.String(), agg: Type.String({ description: "count, count_distinct, sum, avg, min or max" }), property: Type.Optional(Type.String()) }),
          { description: "Azure: aggregations. Without measures the entities themselves are listed." },
        ),
      ),
      select: Type.Optional(Type.Array(Type.String(), { description: "Azure: properties to list when there are no measures." })),
      orderBy: Type.Optional(Type.String({ description: "Azure: an output column, optionally followed by desc." })),
      limit: Type.Optional(Type.Number({ description: "Azure: rows to keep after sorting." })),
      visualize: Type.Optional(
        Type.Object({
          kind: Type.Union([Type.Literal("bar"), Type.Literal("line"), Type.Literal("area")]),
          x: Type.String({ description: "Column for the x axis." }),
          y: Type.Array(Type.String(), { description: "Numeric columns, one series each." }),
          title: Type.Optional(Type.String()),
        }),
      ),
    }),
    execute: async ({ connection, database, sql, table, filter, groupBy, measures, select, orderBy, limit, visualize }, ctx) => {
      ctx.progress("Running…");
      const running = agentQueries.start(ctx.toolCallId, ctx.signal);
      try {
        const q = sql ? { connection, database, sql } : { connection, table, filter, groupBy, measures: measures as ReportQuery["measures"], select, orderBy, limit };
        const p = project(ctx.user);
        const data = await projects.query(p, q, { maxRows: agentMaxRows, signal: running.signal });
        const warnings = knowledge.ruleWarnings(p, q as ReportQuery);
        const blocks: UiBlock[] = [resultTable(data), ui.actions([{ label: "Save as verified query", kind: "event", event: "save-verified-query", payload: { query: q } }])];
        if (visualize) {
          const rows = toObjects(data);
          blocks.unshift(
            ui.chart({
              title: visualize.title,
              kind: visualize.kind,
              x: { key: visualize.x, label: visualize.x },
              series: visualize.y.map((k) => ({ key: k, label: k, format: "number" })),
              data: rows.map((r) => ({ ...r, ...Object.fromEntries(visualize.y.map((k) => [k, Number(r[k])])) })),
            }),
          );
        }
        return { text: `${summarize(data)}${warnings.length ? `\n\nCheck these rules before you rely on this result:\n- ${warnings.join("\n- ")}` : ""}`, ui: blocks };
      } catch (error) {
        if (running.signal.aborted && !ctx.signal.aborted) return { text: STOPPED_TEXT, isError: true };
        return fail(error);
      } finally {
        running.done();
      }
    },
  });

  const proposeModel = defineTool({
    name: "propose_model_change",
    label: "Update the semantic model",
    description:
      "Save a new version of the semantic model. Send the complete YAML (not a patch) and a one-line summary of what changed. The person reviews and may edit the YAML before it is saved; older versions are kept.",
    sequential: true,
    parameters: Type.Object({
      yaml: Type.String({ description: "The complete new model." }),
      summary: Type.String({ description: "What changed, in one line. Saved as the version note." }),
    }),
    approval: ({ summary }) => ({ title: "Save a new semantic model version", description: summary, risk: "low", edit: [{ name: "yaml", label: "Model (YAML)" }] }),
    execute: async ({ yaml, summary }, ctx) => {
      const p = project(ctx.user);
      const saved = await projects.saveModel(p, yaml, summary);
      const errors = saved.problems.filter((x) => x.severity === "error");
      return {
        text: errors.length
          ? `Saved as version ${saved.version}, but it has errors so conversations keep using the last valid version:\n${errors.map((e) => `- line ${e.line ?? "?"}: ${e.message}`).join("\n")}`
          : `Saved as version ${saved.version}.`,
        ui: [
          ui.alert(errors.length ? "warning" : "success", errors.length ? `Version ${saved.version} saved with ${errors.length} error(s)` : `Semantic model version ${saved.version} saved`),
          ui.actions([{ label: "Open the model", kind: "event", event: "open-model", payload: { projectId: p.id, version: saved.version } }]),
        ],
      };
    },
  });

  /** Model changes with YAML or structure errors go back to the model before anyone is asked. */
  const modelGuard: Hook = {
    name: "semantic-model-check",
    tools: ["propose_model_change"],
    preToolUse: ({ args, ctx }) => {
      const p = store.getProject(String(ctx.user.projectId));
      const { problems } = parseModel(String(args.yaml ?? ""), p ? projects.specConnections(p) : undefined);
      if (hasErrors(problems)) {
        return {
          decision: "deny",
          reason: `Fix these before proposing the model:\n${problems
            .filter((x) => x.severity === "error")
            .map((x) => `- line ${x.line ?? "?"} (${x.path || "root"}): ${x.message}`)
            .join("\n")}`,
        };
      }
      return undefined;
    },
  };

  /** Runs every widget once so broken SQL is caught before a report is saved. */
  async function dryRun(p: Project, spec: ReportSpec): Promise<string[]> {
    const failures: string[] = [];
    for (const w of spec.widgets) {
      for (const id of [...(w.basedOn ?? []), ...(w.verifiedQuery ? [w.verifiedQuery] : [])]) {
        const item = store.getKnowledge(id);
        if (!item || item.projectId !== p.id) failures.push(`${w.id}: knowledge item ${id} does not exist in this project.`);
        else if (id === w.verifiedQuery && item.kind !== "query") failures.push(`${w.id}: ${id} is a ${item.kind}, not a verified query; cite it in basedOn instead.`);
      }
    }
    await Promise.all(
      spec.widgets.map(async (w) => {
        if (!w.query) return;
        try {
          const data = await projects.query(p, fillQueryParams(w.query, spec, {}, projects.dialect(p, w.query.connection)), { maxRows: 50 });
          const names = data.fields.map((f) => f.name);
          const need = w.type === "chart" ? [w.x, ...w.y, ...(w.series ? [w.series] : [])] : w.type === "kpi" ? [w.value, w.compare].filter(Boolean) : [];
          const missing = need.filter((n) => n && !names.includes(n!));
          if (missing.length) failures.push(`${w.id}: the query has no column ${missing.join(", ")} (it returns ${names.join(", ") || "nothing"}).`);
        } catch (error) {
          failures.push(`${w.id}: ${toDbError(error).message}`);
        }
      }),
    );
    return failures;
  }

  /** Rules a saved report's widgets may break: reported to the assistant, not blocking. */
  function withRuleWarnings<T extends { text: string }>(out: T, p: Project, spec: ReportSpec): T {
    const warnings = spec.widgets.flatMap((w) => (w.query ? knowledge.ruleWarnings(p, w.query).map((x) => `${w.id}: ${x}`) : []));
    return warnings.length ? { ...out, text: `${out.text}\nCheck these widgets against the team's rules and update the report if they apply:\n- ${warnings.join("\n- ")}` } : out;
  }

  const specArg = Type.Object(
    {
      title: Type.String(),
      description: Type.Optional(Type.String()),
      params: Type.Optional(Type.Array(Type.Any())),
      widgets: Type.Array(Type.Any(), { description: "Widgets in order, see the report spec in your instructions." }),
    },
    { description: "The full report spec." },
  );

  const reportOutput = (reportId: string, title: string, verb: string, version: number) => ({
    text: `${verb} report "${title}" (id ${reportId}, version ${version}). It is at /r/${reportId}.`,
    ui: [
      ui.alert("success", `${verb} report "${title}"`),
      ui.actions([
        { label: "Open report", kind: "event", event: "open-report", payload: { reportId }, tone: "accent" },
        { label: "Open in a new window", kind: "link", href: `/r/${reportId}` },
      ]),
    ],
  });

  const createReport = defineTool({
    name: "create_report",
    label: "Create report",
    description: "Save a new report: a standalone page of widgets (KPI labels, charts, tables, text) that re-run their queries when opened. Every widget query is run once first; failures come back for you to fix.",
    sequential: true,
    parameters: Type.Object({ spec: specArg }),
    execute: async ({ spec }, ctx) => {
      const p = project(ctx.user);
      try {
        const clean = projects.spec(p, spec);
        const failures = await dryRun(p, clean);
        if (failures.length) return { text: `Not saved. Fix these widgets:\n- ${failures.join("\n- ")}`, isError: true };
        const report = store.createReport(p.id, clean, ctx.sessionId, "Created in a conversation");
        return withRuleWarnings(reportOutput(report.id, clean.title, "Created", report.version), p, clean);
      } catch (error) {
        if (error instanceof ReportSpecError) return { text: error.message, isError: true };
        return fail(error);
      }
    },
  });

  const updateReport = defineTool({
    name: "update_report",
    label: "Update report",
    description: "Save a new version of an existing report with the full new spec. Older versions are kept.",
    sequential: true,
    parameters: Type.Object({ report_id: Type.String(), spec: specArg, summary: Type.String({ description: "What changed, one line." }) }),
    execute: async ({ report_id, spec, summary }, ctx) => {
      const p = project(ctx.user);
      const existing = store.getReport(report_id);
      if (!existing || existing.projectId !== p.id) return { text: "No such report in this project.", isError: true };
      try {
        const clean = projects.spec(p, spec);
        const failures = await dryRun(p, clean);
        if (failures.length) return { text: `Not saved. Fix these widgets:\n- ${failures.join("\n- ")}`, isError: true };
        const report = store.updateReport(report_id, clean, summary)!;
        return withRuleWarnings(reportOutput(report.id, clean.title, "Updated", report.version), p, clean);
      } catch (error) {
        if (error instanceof ReportSpecError) return { text: error.message, isError: true };
        return fail(error);
      }
    },
  });

  const listReports = defineTool({
    name: "list_reports",
    label: "List reports",
    description: "The project's saved reports: id, title, version, widget count.",
    readOnly: true,
    parameters: Type.Object({}),
    execute: (_, ctx) => {
      const reports = store.listReports(project(ctx.user).id);
      return reports.length ? reports.map((r) => `${r.id}: "${r.spec.title}" v${r.version}, ${r.spec.widgets.length} widgets`).join("\n") : "No reports yet.";
    },
  });

  const getReport = defineTool({
    name: "get_report",
    label: "Read report",
    description: "The full spec of a saved report, to change it with update_report.",
    readOnly: true,
    parameters: Type.Object({ report_id: Type.String() }),
    execute: ({ report_id }, ctx) => {
      const r = store.getReport(report_id);
      if (!r || r.projectId !== project(ctx.user).id) return { text: "No such report in this project.", isError: true };
      return JSON.stringify(r.spec, null, 2);
    },
  });

  const getOntology = defineTool({
    name: "get_ontology",
    label: "Read concepts",
    description: "The concepts of the semantic model: synonyms, entities and keys, attributes, hierarchies, relations, coded values and units. All of them, or one by name.",
    readOnly: true,
    parameters: Type.Object({ concept: Type.Optional(Type.String()) }),
    execute: ({ concept }, ctx) => {
      const model = projects.latestModel(project(ctx.user));
      if (!model?.concepts.length) return "The model defines no concepts yet. Work from the entities, and suggest concepts with propose_model_change if they would help.";
      const list = concept ? model.concepts.filter((c) => c.name === concept || c.synonyms.some((s) => s.toLowerCase() === concept.toLowerCase())) : model.concepts;
      if (!list.length) return { text: `No concept "${concept}". Concepts: ${model.concepts.map((c) => c.name).join(", ")}.`, isError: true };
      return JSON.stringify(list, null, 1);
    },
  });

  const searchKnowledge = defineTool({
    name: "search_knowledge",
    label: "Search knowledge",
    description: "Search the team's approved knowledge (rules, definitions, caveats, verified queries, notes) by words. Returns items with their ids and links to cite.",
    readOnly: true,
    parameters: Type.Object({
      query: Type.String({ description: "Words to look for, e.g. 'revenue refunds'." }),
      kind: Type.Optional(Type.Union(KNOWLEDGE_KINDS.map((k) => Type.Literal(k)))),
    }),
    execute: ({ query, kind }, ctx) => {
      const hits = knowledge.search(project(ctx.user), query, { limit: 8, kind });
      return hits.length ? hits.map((h) => `- ${formatItem(h.item)}`).join("\n") : "Nothing in the knowledge library matches.";
    },
  });

  const getKnowledge = defineTool({
    name: "get_knowledge",
    label: "Read a knowledge item",
    description: "One knowledge item in full, by id.",
    readOnly: true,
    parameters: Type.Object({ id: Type.String() }),
    execute: ({ id }, ctx) => {
      try {
        const item = knowledge.item(project(ctx.user), id);
        return `${formatItem(item)}\nStatus: ${item.status}. Tags: ${item.tags.join(", ") || "none"}. Concepts: ${item.concepts.join(", ") || "none"}.\n\n${item.body}`;
      } catch (error) {
        return fail(error);
      }
    },
  });

  const proposeKnowledge = defineTool({
    name: "propose_knowledge",
    label: "Propose knowledge",
    description:
      "Propose a rule, definition, caveat or note for the team's knowledge library, after the person corrected you or stated how something works. The person reviews and may edit it; approved items guide every later conversation.",
    sequential: true,
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("rule"), Type.Literal("definition"), Type.Literal("caveat"), Type.Literal("note")]),
      title: Type.String({ description: "A short statement, e.g. 'Revenue excludes refunded orders'." }),
      body: Type.String({ description: "The details in Markdown: what it means, where it applies, the source (who said it, in which conversation)." }),
      concepts: Type.Optional(Type.Array(Type.String(), { description: "Concept names it is about." })),
      entities: Type.Optional(Type.Array(Type.String(), { description: "Entity names it is about." })),
      tags: Type.Optional(Type.Array(Type.String())),
      enforce: Type.Optional(
        Type.Object(
          {
            entities: Type.Array(Type.String()),
            contains: Type.String({ description: "Text every query on these entities should include, e.g. status <> 'refunded'." }),
            when: Type.Optional(Type.String({ description: "Only check queries that also contain this text, e.g. the column the rule is about (total)." })),
          },
          { description: "Rules only: a check DBober runs on queries." },
        ),
      ),
    }),
    approval: ({ kind, title }) => ({ title: `Add a ${kind} to the project's knowledge`, description: title, risk: "low", edit: [{ name: "title", label: "Title", multiline: false }, { name: "body", label: "Details" }] }),
    execute: (args, ctx) => {
      const p = project(ctx.user);
      try {
        // Approval in the chat is the review, so the item is approved right away.
        const item = knowledge.create(p, { ...args, status: "approved" }, { author: "assistant", sessionId: ctx.sessionId, note: "Proposed in a conversation and approved there" });
        return {
          text: `Saved ${item.kind} "${item.title}" as ${item.id}. Cite it as [${item.title}](#knowledge/${item.id}).`,
          ui: [ui.alert("success", `Added to knowledge: ${item.title}`), ui.actions([{ label: "Open", kind: "event", event: "open-knowledge", payload: { projectId: p.id, itemId: item.id } }])],
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const saveVerifiedQuery = defineTool({
    name: "save_verified_query",
    label: "Save verified query",
    description: "Save a query the person confirmed as right, with the question it answers, so later conversations and reports reuse it. Use {{param}} placeholders with params for parts that change, such as dates.",
    sequential: true,
    parameters: Type.Object({
      title: Type.String({ description: "The question it answers, e.g. 'Monthly revenue'." }),
      body: Type.String({ description: "What it returns, its columns and anything to know when reusing it." }),
      query: Type.Any({ description: "The query, as in a report widget: { connection, sql } or { connection, table, filter, groupBy, measures, ... }." }),
      params: Type.Optional(Type.Array(Type.Any(), { description: "Parameters its placeholders use, as in a report spec." })),
      concepts: Type.Optional(Type.Array(Type.String())),
      tags: Type.Optional(Type.Array(Type.String())),
    }),
    approval: ({ title }) => ({ title: "Save a verified query", description: title, risk: "low", edit: [{ name: "title", label: "Question", multiline: false }, { name: "body", label: "Notes" }] }),
    execute: async (args, ctx) => {
      const p = project(ctx.user);
      try {
        const input = knowledge.normalize(p, { ...args, kind: "query", status: "approved" });
        await projects.query(p, fillQueryParams(input.query!, { title: "", widgets: [], params: input.params ?? [] }, {}, projects.dialect(p, input.query!.connection)), { maxRows: 5 });
        const item = knowledge.create(p, input, { author: "assistant", sessionId: ctx.sessionId, note: "Saved from a conversation" });
        return {
          text: `Saved verified query ${item.id}. In reports, set "verifiedQuery": "${item.id}" on widgets that use it as is.`,
          ui: [ui.alert("success", `Verified query saved: ${item.title}`), ui.actions([{ label: "Open", kind: "event", event: "open-knowledge", payload: { projectId: p.id, itemId: item.id } }])],
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  return {
    tools: [
      getModel,
      getOntology,
      searchKnowledge,
      getKnowledge,
      listConnections,
      listTables,
      describeTable,
      runQuery,
      proposeModel,
      proposeKnowledge,
      saveVerifiedQuery,
      createReport,
      updateReport,
      listReports,
      getReport,
    ],
    hooks: [projectAccessHook(store, (user) => (typeof user.projectId === "string" ? store.getProject(user.projectId) : undefined)), modelGuard],
  };
}

/** The prompt for a project's conversation: base rules, the project and its latest valid model. */
export function insightsPrompt(store: Store, projectId: string, projects?: ProjectService, knowledge?: KnowledgeService): { prompt: string; modelVersion: number | null } {
  const p = store.getProject(projectId);
  if (!p) return { prompt: BASE_PROMPT, modelVersion: null };
  const model = store.getModelVersion(p.id, undefined, true);
  const connections = p.connections.map((pc) => {
    const c = store.getConnection(pc.connectionId);
    return `- ${pc.alias}: ${c?.name ?? "?"} (${c?.kind ?? "?"}${pc.database ? `, default database ${pc.database}` : ""}${c?.readOnly ? ", read-only" : ""}${c?.assistant === false ? ", assistant access off: do not query it" : ""})`;
  });
  let modelText = "This project has no valid semantic model yet. Work from the schema and suggest a model with propose_model_change.";
  if (model) {
    const parsed = parseModel(model.yaml, projects?.specConnections(p)).model;
    modelText = `Semantic model, version ${model.version}${parsed ? `\n${modelSummary(parsed)}` : ""}\n\n\`\`\`yaml\n${model.yaml}\n\`\`\``;
    if (parsed?.concepts.length) modelText += `\n\nConcepts:\n${conceptSummary(parsed.concepts)}`;
  }
  const pinned = knowledge?.pinned(p) ?? [];
  if (pinned.length) modelText += `\n\nPinned knowledge (always applies):\n${pinned.map((i) => `- ${formatItem(i)}`).join("\n")}`;
  return {
    prompt: `${BASE_PROMPT}\n\n## Project: ${p.name}\n${p.description ? `${p.description}\n` : ""}\nConnections:\n${connections.join("\n") || "- none yet"}\n\n${modelText}`,
    modelVersion: model?.version ?? null,
  };
}

/** The insights assistant: one klymbak agent whose conversations are scoped per project. */
export function createInsightsAgent(deps: InsightsDeps) {
  const { store, auth, dataDir, lmStudioUrl, ollamaUrl, defaultModel } = deps;
  const { tools, hooks } = createInsightsTools(deps);
  const custom: OpenAICompatibleProviderConfig[] = [];
  if (lmStudioUrl) custom.push(lmStudio({ baseUrl: lmStudioUrl }));
  if (ollamaUrl) custom.push(ollama({ baseUrl: ollamaUrl }));

  const recordHook: Hook = {
    name: "record-conversation",
    sessionStart: ({ ctx }) => {
      const projectId = String(ctx.user.projectId ?? "");
      if (!projectId) return;
      store.recordConversation(ctx.sessionId, projectId, insightsPrompt(store, projectId, deps.projects, deps.knowledge).modelVersion);
    },
  };

  // Each question brings the concepts it mentions and the knowledge that matches it.
  const knowledgeHook: Hook = {
    name: "knowledge-context",
    userPromptSubmit: ({ prompt, ctx }) => {
      const project = store.getProject(String(ctx.user.projectId ?? ""));
      if (!project) return;
      const context = deps.knowledge.contextFor(project, prompt);
      return context ? { context } : undefined;
    },
  };

  return createAgentServer({
    app: {
      name: "Insights",
      description: "Ask questions about this project's data. Answers follow the semantic model, and useful answers can become reports.",
      suggestions: ["What are the key numbers this month?", "How has revenue trended over the last 12 months?", "Which customers buy the most?", "Build me a sales overview report"],
    },
    systemPrompt: ({ user }) => insightsPrompt(store, String(user.projectId ?? ""), deps.projects, deps.knowledge).prompt,
    models: {
      custom,
      default: defaultModel
        ? [defaultModel]
        : ["anthropic/claude-sonnet-5-5", "openai/gpt-5.5", "google/gemini-3.8-flash", "openrouter/anthropic/claude-sonnet-5.5"],
    },
    tools,
    hooks: [recordHook, knowledgeHook, ...hooks],
    schedules: false,
    storage: fileStorage(join(dataDir, "insights")),
    // Each project is its own "user", so a project lists only its own conversations.
    auth: (request) => {
      if (!auth.isAuthenticated(request)) return null;
      const projectId = request.headers.get(PROJECT_HEADER) ?? new URL(request.url).searchParams.get("project");
      if (!projectId || !store.getProject(projectId)) return null;
      return { id: `project:${projectId}`, name: "You", roles: ["member"], projectId };
    },
  });
}

function toObjects(data: WidgetData): Record<string, unknown>[] {
  return data.rows.map((r) => Object.fromEntries(data.fields.map((f, i) => [f.name, r[i]])));
}

function summarize(data: WidgetData): string {
  const header = data.fields.map((f) => f.name).join("\t");
  const lines: string[] = [];
  let size = 0;
  for (const row of data.rows) {
    const line = row.map((v) => (v == null ? "NULL" : String(v).replace(/\s+/g, " ").slice(0, 200))).join("\t");
    size += line.length;
    if (size > 12_000) {
      lines.push(`… ${data.rows.length - lines.length} more rows not shown to you (the person sees them).`);
      break;
    }
    lines.push(line);
  }
  const scan = data.scanned != null ? ` Read ${data.scanned} entities${data.partial ? " and stopped at the scan limit, so the result is PARTIAL: narrow the filter" : ""}.` : "";
  return `${data.rows.length} row(s)${data.truncated ? " (cut off at the row limit)" : ""} in ${data.durationMs} ms.${scan}\n${header}\n${lines.join("\n")}`;
}

function resultTable(data: WidgetData) {
  const keys = data.fields.map((_, i) => `c${i}`);
  const columns: TableColumn[] = data.fields.map((f, i) => ({
    key: keys[i]!,
    label: f.name,
    align: /int|decimal|float|double|long|short|tiny|newdecimal/.test(f.type) ? "right" : undefined,
  }));
  const rows = data.rows.map((r) => Object.fromEntries(r.map((v, i) => [keys[i]!, v])));
  const sql = data.sql.replace(/\s+/g, " ");
  return ui.table({ title: sql.length > 80 ? `${sql.slice(0, 77)}…` : sql, columns, rows });
}

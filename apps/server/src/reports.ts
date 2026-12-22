import { randomUUID } from "node:crypto";
import mysql from "mysql2";
import { AZURE_AGGS, parseGroup } from "./azure-aggregate.ts";
import { dialectOf, isReadOnly, mayRead, splitStatements, type SqlDialect } from "./sql.ts";
import type { AzureMeasure, ConnectionKind, ReportParam, ReportQuery, ReportSpec, ReportWidget } from "./types.ts";

/** A project connection as specs see it: its alias and what it talks to. */
export interface SpecConnection {
  alias: string;
  kind: ConnectionKind;
}

const WIDGET_TYPES = ["text", "kpi", "chart", "table"] as const;
const CHART_KINDS = ["line", "bar", "area", "pie", "donut"] as const;
const FORMATS = ["number", "integer", "currency", "percent", "text", "date"] as const;
const PARAM_TYPES = ["date", "text", "number", "select"] as const;

export class ReportSpecError extends Error {}

/**
 * Checks a report spec from the API or the assistant and returns a clean copy.
 * Throws ReportSpecError with every problem found, phrased so the assistant can fix them.
 */
export function normalizeSpec(input: unknown, connections?: (string | SpecConnection)[]): ReportSpec {
  const conns = connections?.map((c) => (typeof c === "string" ? { alias: c, kind: "mysql" as ConnectionKind } : c));
  const errors: string[] = [];
  const spec = obj(input);
  const title = str(spec.title);
  if (!title) errors.push("title is required.");

  const params = parseParams(spec.params, errors);
  const paramNames = new Set(params.map((p) => p.name));

  const ids = new Set<string>();
  const widgets: ReportWidget[] = [];
  arr(spec.widgets).forEach((raw, i) => {
    const w = obj(raw);
    const where = `widgets[${i}]`;
    const type = str(w.type) as ReportWidget["type"];
    if (!WIDGET_TYPES.includes(type)) return errors.push(`${where}.type must be one of ${WIDGET_TYPES.join(", ")}.`);
    let id = str(w.id) ?? randomUUID().slice(0, 8);
    if (ids.has(id)) id = `${id}-${i}`;
    ids.add(id);
    const width = w.width == null ? undefined : Math.min(12, Math.max(2, Math.round(Number(w.width)) || 12));
    const query = w.query == null ? undefined : checkQuery(w.query, `${where}.query`, errors, conns, paramNames);
    const basedOn = strings(w.basedOn);
    const verifiedQuery = str(w.verifiedQuery);
    const base = { id, title: str(w.title), width, ...(query ? { query } : {}), ...(basedOn.length ? { basedOn } : {}), ...(verifiedQuery ? { verifiedQuery } : {}) };
    const format = str(w.format) as (typeof FORMATS)[number] | undefined;
    if (format && !FORMATS.includes(format)) errors.push(`${where}.format must be one of ${FORMATS.join(", ")}.`);

    if (type === "text") {
      const markdown = str(w.markdown);
      if (!markdown) errors.push(`${where}.markdown is required for a text widget.`);
      widgets.push({ ...base, type, markdown: markdown ?? "" });
      return;
    }
    if (!query) {
      if (w.query == null) errors.push(`${where}.query is required for a ${type} widget.`);
      return;
    }
    if (type === "kpi") {
      widgets.push({
        ...base,
        type,
        query,
        value: str(w.value),
        compare: str(w.compare),
        compareLabel: str(w.compareLabel),
        format,
        currency: str(w.currency),
        invert: w.invert === true ? true : undefined,
      });
    } else if (type === "chart") {
      const kind = str(w.kind) as (typeof CHART_KINDS)[number];
      if (!CHART_KINDS.includes(kind)) errors.push(`${where}.kind must be one of ${CHART_KINDS.join(", ")}.`);
      const x = str(w.x);
      if (!x) errors.push(`${where}.x (the category or time column) is required.`);
      const y = (Array.isArray(w.y) ? w.y : w.y == null ? [] : [w.y]).map((v) => String(v)).filter(Boolean);
      if (!y.length) errors.push(`${where}.y needs at least one numeric column.`);
      const series = str(w.series);
      if (series && y.length > 1) errors.push(`${where}: use a single y column together with series.`);
      widgets.push({
        ...base,
        type,
        query,
        kind,
        x: x ?? "",
        y,
        series,
        stacked: w.stacked === true ? true : undefined,
        horizontal: w.horizontal === true ? true : undefined,
        format,
        currency: str(w.currency),
      });
    } else {
      const pageSize = w.pageSize == null ? undefined : Math.min(500, Math.max(5, Math.round(Number(w.pageSize)) || 25));
      widgets.push({ ...base, type, query, pageSize });
    }
  });

  if (errors.length) throw new ReportSpecError(`The report spec has problems:\n- ${errors.join("\n- ")}`);
  return { title: title!, description: str(spec.description), ...(params.length ? { params } : {}), widgets };
}

/** Checks report (or verified query) parameters. */
function parseParams(raw: unknown, errors: string[]): ReportParam[] {
  const params: ReportParam[] = [];
  arr(raw).forEach((rawP, i) => {
    const p = obj(rawP);
    const name = str(p.name);
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return errors.push(`params[${i}].name must be an identifier.`);
    const type = (str(p.type) ?? "text") as ReportParam["type"];
    if (!PARAM_TYPES.includes(type)) errors.push(`params[${i}].type must be one of ${PARAM_TYPES.join(", ")}.`);
    const options = arr(p.options).map((o) => String(o));
    if (type === "select" && !options.length) errors.push(`params[${i}] is a select and needs options.`);
    params.push({ name, label: str(p.label), type, default: p.default == null ? undefined : String(p.default), ...(options.length ? { options } : {}) });
  });
  return params;
}

/** Checks one query on its own, for verified queries. Throws ReportSpecError with every problem. */
export function normalizeQuery(raw: unknown, connections: SpecConnection[], rawParams?: unknown): { query: ReportQuery; params: ReportParam[] } {
  const errors: string[] = [];
  const params = parseParams(rawParams, errors);
  const query = checkQuery(raw, "query", errors, connections, new Set(params.map((p) => p.name)));
  if (errors.length || !query) throw new ReportSpecError(`The query has problems:\n- ${(errors.length ? errors : ["query is required."]).join("\n- ")}`);
  return { query, params };
}

function checkQuery(raw: unknown, where: string, errors: string[], conns: SpecConnection[] | undefined, params: Set<string>): ReportQuery | undefined {
  const q = obj(raw);
  const connection = str(q.connection);
  // Keep checking after a bad connection so every problem is reported at once.
  if (!connection) errors.push(`${where}.connection is required (a project connection alias).`);
  const conn = conns?.find((c) => c.alias === connection);
  if (connection && conns && !conn) errors.push(`${where}.connection "${connection}" is not in this project. Use one of: ${conns.map((c) => c.alias).join(", ")}.`);
  const azure = conn ? conn.kind === "azure-storage" : q.table != null && q.sql == null;
  const uses = (text: string) => {
    for (const name of placeholders(text)) if (!params.has(name)) errors.push(`${where} uses {{${name}}}, which is not in params.`);
  };

  if (!azure) {
    const sql = str(q.sql);
    if (!sql) {
      errors.push(`${where}.sql is required${conn ? ` for the SQL connection "${connection}"` : ""}.`);
      return undefined;
    }
    const dialect = dialectOf(conn?.kind);
    const reads = (text: string) => (dialect === "tsql" ? mayRead(text, dialect) : isReadOnly(text));
    if (splitStatements(sql, dialect).length !== 1) errors.push(`${where}.sql must be exactly one statement.`);
    else if (!reads(fillParams(sql, [], {}, dialect))) errors.push(`${where}.sql must be read-only (SELECT, WITH, SHOW).`);
    uses(sql);
    return connection ? { connection, database: str(q.database), sql } : undefined;
  }

  const table = str(q.table);
  if (!table) errors.push(`${where}.table is required for the Azure Storage connection "${connection}" (Azure Tables have no SQL).`);
  if (q.sql != null) errors.push(`${where}: "${connection}" is Azure Storage, so use table, filter, groupBy and measures instead of sql.`);
  const filter = str(q.filter);
  if (filter) uses(filter);
  const groupBy = strings(q.groupBy);
  for (const g of groupBy) {
    try {
      parseGroup(g);
    } catch (e) {
      errors.push(`${where}.groupBy: ${(e as Error).message}`);
    }
  }
  const measures: AzureMeasure[] = [];
  arr(q.measures).forEach((rawM, i) => {
    const m = obj(rawM);
    const name = str(m.name);
    const agg = str(m.agg) as AzureMeasure["agg"];
    const property = str(m.property);
    if (!name) errors.push(`${where}.measures[${i}].name is required.`);
    if (!AZURE_AGGS.includes(agg)) errors.push(`${where}.measures[${i}].agg must be one of ${AZURE_AGGS.join(", ")}.`);
    else if (agg !== "count" && !property) errors.push(`${where}.measures[${i}] (${agg}) needs a property.`);
    if (name && AZURE_AGGS.includes(agg)) measures.push({ name, agg, ...(property ? { property } : {}) });
  });
  if (groupBy.length && !measures.length) errors.push(`${where}: groupBy needs at least one measure (e.g. { name: "count", agg: "count" }).`);
  const select = strings(q.select);
  const limit = q.limit == null ? undefined : Math.max(0, Math.round(Number(q.limit)) || 0);
  if (!table || !connection) return undefined;
  return {
    connection,
    table,
    ...(filter ? { filter } : {}),
    ...(groupBy.length ? { groupBy } : {}),
    ...(measures.length ? { measures } : {}),
    ...(select.length && !measures.length ? { select } : {}),
    ...(str(q.orderBy) ? { orderBy: str(q.orderBy) } : {}),
    ...(limit != null ? { limit } : {}),
  };
}

function strings(v: unknown): string[] {
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  return arr(v).map((x) => String(x).trim()).filter(Boolean);
}

export type { SqlDialect };

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export function placeholders(sql: string): string[] {
  return [...new Set([...sql.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/**
 * Replaces {{name}} with the escaped parameter value (a quoted string, a number, or NULL),
 * so report viewers can filter without being able to inject SQL.
 */
export function fillParams(sql: string, params: ReportParam[], values: Record<string, unknown>, dialect: SqlDialect = "mysql"): string {
  // DuckDB (Delta Lake) and T-SQL (Fabric) strings know no backslash escapes: only quotes are doubled.
  const escape = (v: string | null) => (v == null ? "NULL" : dialect !== "mysql" ? `'${v.replaceAll("'", "''")}'` : mysql.escape(v));
  return sql.replace(PLACEHOLDER, (_, name: string) => {
    const param = params.find((p) => p.name === name);
    const raw = Object.hasOwn(values, name) ? values[name] : param?.default;
    if (raw == null || raw === "") return "NULL";
    if (param?.type === "number") {
      const n = Number(raw);
      return Number.isFinite(n) ? String(n) : "NULL";
    }
    if (param?.type === "select" && param.options && !param.options.includes(String(raw))) return escape(param.default ?? null);
    if (param?.type === "date" && !/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(String(raw))) return "NULL";
    return escape(String(raw));
  });
}

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string | undefined {
  if (typeof v === "number") return String(v);
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

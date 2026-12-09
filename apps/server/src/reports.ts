import { randomUUID } from "node:crypto";
import mysql from "mysql2";
import { isReadOnly, splitStatements } from "./sql.ts";
import type { ReportParam, ReportQuery, ReportSpec, ReportWidget } from "./types.ts";

const WIDGET_TYPES = ["text", "kpi", "chart", "table"] as const;
const CHART_KINDS = ["line", "bar", "area", "pie", "donut"] as const;
const FORMATS = ["number", "integer", "currency", "percent", "text", "date"] as const;
const PARAM_TYPES = ["date", "text", "number", "select"] as const;

export class ReportSpecError extends Error {}

/**
 * Checks a report spec from the API or the assistant and returns a clean copy.
 * Throws ReportSpecError with every problem found, phrased so the assistant can fix them.
 */
export function normalizeSpec(input: unknown, aliases?: string[]): ReportSpec {
  const errors: string[] = [];
  const spec = obj(input);
  const title = str(spec.title);
  if (!title) errors.push("title is required.");

  const params: ReportParam[] = [];
  arr(spec.params).forEach((raw, i) => {
    const p = obj(raw);
    const name = str(p.name);
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return errors.push(`params[${i}].name must be an identifier.`);
    const type = (str(p.type) ?? "text") as ReportParam["type"];
    if (!PARAM_TYPES.includes(type)) errors.push(`params[${i}].type must be one of ${PARAM_TYPES.join(", ")}.`);
    const options = arr(p.options).map((o) => String(o));
    if (type === "select" && !options.length) errors.push(`params[${i}] is a select and needs options.`);
    params.push({ name, label: str(p.label), type, default: p.default == null ? undefined : String(p.default), ...(options.length ? { options } : {}) });
  });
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
    const query = w.query == null ? undefined : checkQuery(w.query, `${where}.query`, errors, aliases, paramNames);
    const base = { id, title: str(w.title), width, ...(query ? { query } : {}) };
    const format = str(w.format) as (typeof FORMATS)[number] | undefined;
    if (format && !FORMATS.includes(format)) errors.push(`${where}.format must be one of ${FORMATS.join(", ")}.`);

    if (type === "text") {
      const markdown = str(w.markdown);
      if (!markdown) errors.push(`${where}.markdown is required for a text widget.`);
      widgets.push({ ...base, type, markdown: markdown ?? "" });
      return;
    }
    if (!query) return errors.push(`${where}.query is required for a ${type} widget.`);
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

function checkQuery(raw: unknown, where: string, errors: string[], aliases: string[] | undefined, params: Set<string>): ReportQuery | undefined {
  const q = obj(raw);
  const connection = str(q.connection);
  const sql = str(q.sql);
  if (!connection) errors.push(`${where}.connection is required (a project connection alias).`);
  else if (aliases && !aliases.includes(connection)) errors.push(`${where}.connection "${connection}" is not in this project. Use one of: ${aliases.join(", ")}.`);
  if (!sql) errors.push(`${where}.sql is required.`);
  else {
    if (splitStatements(sql).length !== 1) errors.push(`${where}.sql must be exactly one statement.`);
    else if (!isReadOnly(fillParams(sql, [], {}))) errors.push(`${where}.sql must be read-only (SELECT, WITH, SHOW).`);
    for (const name of placeholders(sql)) if (!params.has(name)) errors.push(`${where}.sql uses {{${name}}}, which is not in params.`);
  }
  if (!connection || !sql) return undefined;
  return { connection, database: str(q.database), sql };
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export function placeholders(sql: string): string[] {
  return [...new Set([...sql.matchAll(PLACEHOLDER)].map((m) => m[1]!))];
}

/**
 * Replaces {{name}} with the escaped parameter value (a quoted string, a number, or NULL),
 * so report viewers can filter without being able to inject SQL.
 */
export function fillParams(sql: string, params: ReportParam[], values: Record<string, unknown>): string {
  return sql.replace(PLACEHOLDER, (_, name: string) => {
    const param = params.find((p) => p.name === name);
    const raw = Object.hasOwn(values, name) ? values[name] : param?.default;
    if (raw == null || raw === "") return "NULL";
    if (param?.type === "number") {
      const n = Number(raw);
      return Number.isFinite(n) ? String(n) : "NULL";
    }
    if (param?.type === "select" && param.options && !param.options.includes(String(raw))) return mysql.escape(param.default ?? null);
    if (param?.type === "date" && !/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(String(raw))) return "NULL";
    return mysql.escape(String(raw));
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

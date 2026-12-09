import type { AzureEntity, AzureMeasure, EdmType, ReportParam, ResultField } from "./types.ts";

/**
 * Grouping and aggregates over Azure Table entities, computed in DBober because the service
 * itself can only filter. Kept free of I/O so it is easy to test.
 */

export const AZURE_AGGS = ["count", "count_distinct", "sum", "avg", "min", "max"] as const;
export const TIME_BUCKETS = ["hour", "day", "week", "month", "year"] as const;
type Bucket = (typeof TIME_BUCKETS)[number];

/** PartitionKey, RowKey and Timestamp read like properties. */
export function valueOf(entity: AzureEntity, property: string): { type: EdmType; value: string } | undefined {
  if (property === "PartitionKey") return { type: "String", value: entity.partitionKey };
  if (property === "RowKey") return { type: "String", value: entity.rowKey };
  if (property === "Timestamp") return entity.timestamp ? { type: "DateTime", value: entity.timestamp } : undefined;
  return entity.properties[property];
}

const NUMERIC: EdmType[] = ["Int32", "Int64", "Double"];

function typed(p: { type: EdmType; value: string } | undefined): unknown {
  if (!p) return null;
  if (NUMERIC.includes(p.type)) return Number(p.value);
  if (p.type === "Boolean") return p.value === "true";
  return p.value;
}

export function parseGroup(spec: string): { property: string; bucket?: Bucket; name: string } {
  const [property, bucket] = spec.split(":").map((s) => s.trim()) as [string, string | undefined];
  if (bucket && !TIME_BUCKETS.includes(bucket as Bucket)) throw new Error(`"${bucket}" is not a time bucket. Use ${TIME_BUCKETS.join(", ")}.`);
  return { property, bucket: bucket as Bucket | undefined, name: bucket ? `${property}_${bucket}` : property };
}

function bucketOf(value: string, bucket: Bucket): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  const iso = d.toISOString();
  if (bucket === "year") return iso.slice(0, 4);
  if (bucket === "month") return iso.slice(0, 7);
  if (bucket === "day") return iso.slice(0, 10);
  if (bucket === "hour") return `${iso.slice(0, 13)}:00`;
  // ISO week: the Monday it starts on.
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

export interface AggregateSpec {
  groupBy?: string[];
  measures?: AzureMeasure[];
  select?: string[];
  orderBy?: string;
  limit?: number;
}

/** The properties a query needs from the service, for $select. Undefined means all of them. */
export function neededProperties(spec: AggregateSpec): string[] | undefined {
  // System properties are selected by name too: the service leaves out whatever $select does not list.
  if (!spec.measures?.length) return spec.select?.length ? spec.select : undefined;
  const names = new Set<string>();
  for (const g of spec.groupBy ?? []) names.add(parseGroup(g).property);
  for (const m of spec.measures) if (m.property) names.add(m.property);
  // An empty $select would return everything; asking for PartitionKey keeps the payload small.
  return names.size ? [...names] : ["PartitionKey"];
}

export function aggregate(entities: AzureEntity[], spec: AggregateSpec): { fields: ResultField[]; rows: unknown[][] } {
  let fields: ResultField[];
  let rows: unknown[][];

  if (!spec.measures?.length) {
    const columns = spec.select?.length
      ? spec.select
      : ["PartitionKey", "RowKey", ...[...new Set(entities.flatMap((e) => Object.keys(e.properties)))]];
    const typeOf = (c: string) => entities.map((e) => valueOf(e, c)?.type).find(Boolean) ?? "String";
    fields = columns.map((c) => ({ name: c, type: fieldType(typeOf(c)) }));
    rows = entities.map((e) => columns.map((c) => typed(valueOf(e, c))));
  } else {
    const groups = (spec.groupBy ?? []).map(parseGroup);
    const buckets = new Map<string, { key: unknown[]; items: AzureEntity[] }>();
    for (const e of entities) {
      const key = groups.map((g) => {
        const v = valueOf(e, g.property);
        if (!v) return null;
        return g.bucket ? bucketOf(v.value, g.bucket) : typed(v);
      });
      const k = JSON.stringify(key);
      let b = buckets.get(k);
      if (!b) buckets.set(k, (b = { key, items: [] }));
      b.items.push(e);
    }
    if (!groups.length && !buckets.size) buckets.set("[]", { key: [], items: [] });
    const groupTypes = groups.map((g) => (g.bucket ? "String" : (entities.map((e) => valueOf(e, g.property)?.type).find(Boolean) ?? "String")));
    fields = [
      ...groups.map((g, i) => ({ name: g.name, type: fieldType(groupTypes[i]!) })),
      ...spec.measures.map((m) => ({ name: m.name, type: m.agg === "count" || m.agg === "count_distinct" ? "int" : "double" })),
    ];
    rows = [...buckets.values()].map((b) => [...b.key, ...spec.measures!.map((m) => measure(b.items, m))]);
    if (!spec.orderBy) rows.sort((a, b) => compare(a.slice(0, groups.length), b.slice(0, groups.length)));
  }

  if (spec.orderBy) {
    const [name, dir] = spec.orderBy.trim().split(/\s+/);
    const i = fields.findIndex((f) => f.name === name);
    if (i < 0) throw new Error(`orderBy: "${name}" is not a result column (${fields.map((f) => f.name).join(", ")}).`);
    const sign = dir?.toLowerCase() === "desc" ? -1 : 1;
    rows.sort((a, b) => sign * compare([a[i]], [b[i]]));
  }
  if (spec.limit != null && spec.limit >= 0) rows = rows.slice(0, spec.limit);
  return { fields, rows };
}

function measure(items: AzureEntity[], m: AzureMeasure): number | string | null {
  if (m.agg === "count") return m.property ? items.filter((e) => valueOf(e, m.property!) != null).length : items.length;
  const values = items.map((e) => valueOf(e, m.property ?? "")).filter((v): v is { type: EdmType; value: string } => v != null);
  if (m.agg === "count_distinct") return new Set(values.map((v) => v.value)).size;
  const numbers = values.map((v) => Number(v.value)).filter((n) => Number.isFinite(n));
  if (m.agg === "min" || m.agg === "max") {
    // Dates and strings compare as text; numbers as numbers.
    if (values.length && !NUMERIC.includes(values[0]!.type)) {
      const sorted = values.map((v) => v.value).sort();
      return (m.agg === "min" ? sorted[0] : sorted.at(-1)) ?? null;
    }
    if (!numbers.length) return null;
    return m.agg === "min" ? Math.min(...numbers) : Math.max(...numbers);
  }
  if (!numbers.length) return null;
  const sum = numbers.reduce((a, b) => a + b, 0);
  return m.agg === "sum" ? round(sum) : round(sum / numbers.length);
}

function round(n: number) {
  return Math.round(n * 1e6) / 1e6;
}

function compare(a: unknown[], b: unknown[]): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x == null) return 1;
    if (y == null) return -1;
    if (typeof x === "number" && typeof y === "number") return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

/** Field types the report widgets understand ("int" and "double" align right and format as numbers). */
function fieldType(t: EdmType): string {
  if (t === "Int32" || t === "Int64") return "int";
  if (t === "Double") return "double";
  if (t === "DateTime") return "datetime";
  if (t === "Boolean") return "boolean";
  return "string";
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** Fills {{name}} in an OData filter with OData literals: 'text' (quotes doubled), numbers, datetime'...'. */
export function fillODataParams(filter: string, params: ReportParam[], values: Record<string, unknown>): string {
  return filter.replace(PLACEHOLDER, (_, name: string) => {
    const param = params.find((p) => p.name === name);
    let raw = Object.hasOwn(values, name) ? values[name] : param?.default;
    if (param?.type === "select" && param.options && !param.options.includes(String(raw))) raw = param.default;
    if (raw == null || raw === "") return "''";
    if (param?.type === "number") {
      const n = Number(raw);
      return Number.isFinite(n) ? String(n) : "0";
    }
    if (param?.type === "date") {
      const s = String(raw);
      if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?Z?)?$/.test(s)) return "datetime'1970-01-01T00:00:00Z'";
      return `datetime'${s.length === 10 ? `${s}T00:00:00Z` : s.endsWith("Z") ? s : `${s}Z`}'`;
    }
    return `'${String(raw).replace(/'/g, "''")}'`;
  });
}

/** A one-line description of an Azure query, shown where SQL would be. */
export function describeAzureQuery(q: { table?: string; filter?: string; groupBy?: string[]; measures?: AzureMeasure[]; select?: string[]; orderBy?: string; limit?: number }): string {
  const parts = [`TABLE ${q.table}`];
  if (q.filter) parts.push(`FILTER ${q.filter}`);
  if (q.measures?.length) parts.push(`AGGREGATE ${q.measures.map((m) => `${m.agg}(${m.property ?? "*"}) AS ${m.name}`).join(", ")}`);
  if (q.groupBy?.length) parts.push(`GROUP BY ${q.groupBy.join(", ")}`);
  if (!q.measures?.length && q.select?.length) parts.push(`SELECT ${q.select.join(", ")}`);
  if (q.orderBy) parts.push(`ORDER BY ${q.orderBy}`);
  if (q.limit != null) parts.push(`LIMIT ${q.limit}`);
  return parts.join("\n");
}

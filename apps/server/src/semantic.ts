import { Document, isSeq, LineCounter, parseDocument, visit } from "yaml";
import { AZURE_AGGS } from "./azure-aggregate.ts";
import { parseConcepts, type SemanticConcept } from "./ontology.ts";
import type { ConnectionKind, ModelProblem, ProjectConnection, Relations } from "./types.ts";

/** A project connection as the model sees it. A bare string is a MySQL alias. */
export type ModelConnection = string | { alias: string; kind: ConnectionKind };

/**
 * DBober's semantic model: a small YAML description of what the data means, kept per project.
 * The insights assistant reads it to answer in business terms and to write SQL that matches
 * the agreed definitions. It is guidance for the assistant, not a query compiler.
 */
export interface SemanticModel {
  version: number;
  name?: string;
  description?: string;
  entities: Record<string, SemanticEntity>;
  metrics: SemanticMetric[];
  glossary: { term: string; definition: string }[];
  /** The ontology layer: business concepts mapped to entities. */
  concepts: SemanticConcept[];
}

export interface SemanticEntity {
  connection: string;
  /** "sql" for MySQL tables; "azure" for Azure Storage tables, aggregated in DBober. */
  source: "sql" | "azure";
  /** "table" or "database.table"; for Azure, the table name. */
  table: string;
  /** Azure: an OData filter that always applies, e.g. PartitionKey ne 'test'. */
  filter?: string;
  description?: string;
  primary_key?: string;
  dimensions: { name: string; column?: string; property?: string; sql?: string; type?: string; description?: string }[];
  measures: { name: string; sql?: string; agg?: string; property?: string; description?: string; format?: string }[];
  joins: { entity: string; on: string; type?: string }[];
}

export interface SemanticMetric {
  name: string;
  sql: string;
  description?: string;
  format?: string;
}

export const DIMENSION_TYPES = ["string", "number", "time", "boolean"];
export const JOIN_TYPES = ["many_to_one", "one_to_many", "one_to_one", "many_to_many"];
export const FORMATS = ["number", "integer", "currency", "percent", "text", "date"];

export interface ParsedModel {
  model: SemanticModel | null;
  problems: ModelProblem[];
}

type Path = (string | number)[];

/** Parses and checks a model's YAML. Connection aliases are checked when given. */
export function parseModel(yaml: string, connections?: ModelConnection[]): ParsedModel {
  const conns = connections?.map((c) => (typeof c === "string" ? { alias: c, kind: "mysql" as ConnectionKind } : c));
  const aliases = conns?.map((c) => c.alias);
  const lineCounter = new LineCounter();
  const doc = parseDocument(yaml, { lineCounter, prettyErrors: false, uniqueKeys: true });
  const problems: ModelProblem[] = [];

  for (const e of doc.errors) {
    const pos = e.linePos?.[0];
    problems.push({ severity: "error", message: e.message.split("\n")[0]!, path: "", line: pos?.line, column: pos?.col });
  }
  if (problems.length) return { model: null, problems };

  const at = (path: Path) => locate(doc, lineCounter, path);
  const add = (severity: ModelProblem["severity"], path: Path, message: string) =>
    problems.push({ severity, message, path: path.join("."), ...at(path) });

  const root = doc.toJS() as unknown;
  if (root == null || (typeof root === "object" && Object.keys(root).length === 0)) {
    add("error", [], "The model is empty. Start with `version: 1` and an `entities:` section.");
    return { model: null, problems };
  }
  if (!isObject(root)) {
    add("error", [], "The model must be a YAML mapping with keys such as version, entities and metrics.");
    return { model: null, problems };
  }

  for (const key of Object.keys(root)) {
    if (!["version", "name", "description", "entities", "metrics", "glossary", "concepts"].includes(key)) add("warning", [key], `Unknown key "${key}" is ignored.`);
  }
  if (root.version === undefined) add("warning", ["version"], "Add `version: 1` so the format can evolve.");
  else if (root.version !== 1) add("error", ["version"], "Only `version: 1` is supported.");

  const model: SemanticModel = {
    version: 1,
    name: optString(root.name),
    description: optString(root.description),
    entities: {},
    metrics: [],
    glossary: [],
    concepts: [],
  };
  const names = new Set<string>();

  const entities = root.entities;
  if (entities === undefined) add("error", ["entities"], "Add an `entities:` section describing at least one table.");
  else if (!isObject(entities)) add("error", ["entities"], "`entities` must be a mapping of entity name to its table.");
  else {
    for (const [name, raw] of Object.entries(entities)) {
      const base: Path = ["entities", name];
      if (!isIdentifier(name)) add("warning", base, `Entity name "${name}" should be a simple identifier (letters, digits, _).`);
      if (!isObject(raw)) {
        add("error", base, `Entity "${name}" must be a mapping with connection and table.`);
        continue;
      }
      const connection = optString(raw.connection);
      const table = optString(raw.table);
      if (!connection) add("error", [...base, "connection"], `Entity "${name}" needs a connection (the alias given in the project).`);
      else if (aliases && !aliases.includes(connection))
        add("error", [...base, "connection"], `"${connection}" is not a connection of this project. Use one of: ${aliases.join(", ") || "(none added yet)"}.`);
      if (!table) add("error", [...base, "table"], `Entity "${name}" needs a table.`);

      const kind = conns?.find((c) => c.alias === connection)?.kind;
      // Without connection kinds (no project), an entity with agg measures or a filter reads as Azure.
      const azure = kind ? kind === "azure-storage" : raw.filter != null || (Array.isArray(raw.measures) && raw.measures.some((m) => isObject(m) && m.agg != null));
      const entity: SemanticEntity = {
        connection: connection ?? "",
        source: azure ? "azure" : "sql",
        table: table ?? "",
        ...(optString(raw.filter) ? { filter: optString(raw.filter) } : {}),
        description: optString(raw.description),
        primary_key: optString(raw.primary_key),
        dimensions: [],
        measures: [],
        joins: [],
      };
      const fieldNames = new Set<string>();
      const seen = (path: Path, field: string) => {
        if (fieldNames.has(field)) add("error", path, `"${field}" is defined twice in entity "${name}".`);
        fieldNames.add(field);
      };

      list(raw.dimensions, [...base, "dimensions"], add, (d, path) => {
        const dn = optString(d.name);
        if (!dn) return add("error", path, "A dimension needs a name.");
        seen([...path, "name"], dn);
        const type = optString(d.type);
        if (type && !DIMENSION_TYPES.includes(type)) add("warning", [...path, "type"], `Type "${type}" is not one of ${DIMENSION_TYPES.join(", ")}.`);
        if (azure) {
          if (d.sql) add("error", [...path, "sql"], `Dimension "${dn}" is on an Azure table, which has no SQL. Use property: <name>.`);
          const property = optString(d.property) ?? optString(d.column) ?? dn;
          entity.dimensions.push({ name: dn, property, type, description: optString(d.description) });
          return;
        }
        if (!d.column && !d.sql) add("warning", path, `Dimension "${dn}" has neither column nor sql; the column "${dn}" is assumed.`);
        entity.dimensions.push({ name: dn, column: optString(d.column) ?? (d.sql ? undefined : dn), sql: optString(d.sql), type, description: optString(d.description) });
      });
      list(raw.measures, [...base, "measures"], add, (m, path) => {
        const mn = optString(m.name);
        if (!mn) return add("error", path, "A measure needs a name.");
        seen([...path, "name"], mn);
        const format = optString(m.format);
        if (format && !FORMATS.includes(format)) add("warning", [...path, "format"], `Format "${format}" is not one of ${FORMATS.join(", ")}.`);
        if (azure) {
          const agg = optString(m.agg);
          const property = optString(m.property);
          if (m.sql) add("error", [...path, "sql"], `Measure "${mn}" is on an Azure table, which has no SQL. Use agg (${AZURE_AGGS.join(", ")}) and property.`);
          else if (!agg || !(AZURE_AGGS as readonly string[]).includes(agg)) add("error", [...path, "agg"], `Measure "${mn}" needs agg: one of ${AZURE_AGGS.join(", ")}.`);
          else if (agg !== "count" && !property) add("error", [...path, "property"], `Measure "${mn}" (${agg}) needs the property it aggregates.`);
          entity.measures.push({ name: mn, agg: agg ?? "", ...(property ? { property } : {}), description: optString(m.description), format });
          return;
        }
        if (m.agg) add("error", [...path, "agg"], `Measure "${mn}" is on a MySQL table: write it as sql, e.g. SUM(total).`);
        const sql = optString(m.sql);
        if (!sql) add("error", [...path, "sql"], `Measure "${mn}" needs sql, e.g. SUM(total).`);
        entity.measures.push({ name: mn, sql: sql ?? "", description: optString(m.description), format });
      });
      if (azure && raw.filter != null && !optString(raw.filter)) add("warning", [...base, "filter"], "The filter is empty.");
      if (azure && Array.isArray(raw.joins) && raw.joins.length)
        add("warning", [...base, "joins"], "Azure tables can't be joined in queries; describe the relation in the description instead. These joins are ignored.");
      if (!azure) list(raw.joins, [...base, "joins"], add, (j, path) => {
        const target = optString(j.entity);
        const on = optString(j.on);
        if (!target) add("error", [...path, "entity"], "A join needs the entity it joins to.");
        else if (!Object.hasOwn(entities, target)) add("error", [...path, "entity"], `Entity "${target}" is not defined in this model.`);
        if (!on) add("error", [...path, "on"], "A join needs an `on` condition, e.g. orders.customer_id = customers.id.");
        const type = optString(j.type);
        if (type && !JOIN_TYPES.includes(type)) add("warning", [...path, "type"], `Join type "${type}" is not one of ${JOIN_TYPES.join(", ")}.`);
        entity.joins.push({ entity: target ?? "", on: on ?? "", type });
      });
      model.entities[name] = entity;
      names.add(name);
    }
  }

  list(root.metrics, ["metrics"], add, (m, path) => {
    const mn = optString(m.name);
    if (!mn) return add("error", path, "A metric needs a name.");
    if (names.has(mn)) add("error", [...path, "name"], `"${mn}" is already used by another entity or metric.`);
    names.add(mn);
    const sql = optString(m.sql);
    if (!sql) add("error", [...path, "sql"], `Metric "${mn}" needs sql.`);
    model.metrics.push({ name: mn, sql: sql ?? "", description: optString(m.description), format: optString(m.format) });
  });
  list(root.glossary, ["glossary"], add, (g, path) => {
    const term = optString(g.term);
    const definition = optString(g.definition);
    if (!term || !definition) return add("warning", path, "A glossary entry needs a term and a definition.");
    model.glossary.push({ term, definition });
  });
  model.concepts = parseConcepts(root.concepts, model.entities, add, new Set(model.metrics.map((m) => m.name)));

  return { model, problems };
}

export const hasErrors = (problems: ModelProblem[]) => problems.some((p) => p.severity === "error");

/** Where a path points in the source, 1-based. */
function locate(doc: Document, lc: LineCounter, path: Path): { line?: number; column?: number } {
  for (let n = path.length; n >= 0; n--) {
    const node = n === 0 ? doc.contents : (doc.getIn(path.slice(0, n), true) as { range?: [number, number, number] } | undefined);
    const offset = (node as { range?: [number, number, number] } | null | undefined)?.range?.[0];
    if (offset != null) {
      const pos = lc.linePos(offset);
      return { line: pos.line, column: pos.col };
    }
  }
  return {};
}

function list(
  value: unknown,
  path: Path,
  add: (s: ModelProblem["severity"], p: Path, m: string) => void,
  each: (item: Record<string, unknown>, path: Path) => void,
) {
  if (value === undefined || value === null) return;
  if (!Array.isArray(value)) return add("error", path, `\`${path.at(-1)}\` must be a list.`);
  value.forEach((item, i) => {
    if (!isObject(item)) add("error", [...path, i], "Each entry must be a mapping, e.g. { name: x, sql: ... }.");
    else each(item, [...path, i]);
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function optString(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}
function isIdentifier(s: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
}

/** Splits "db.table" into its parts, using the connection's default database otherwise. */
export function splitTable(table: string, fallback: string | null): { database: string | null; table: string } {
  const clean = table.replace(/`/g, "");
  const dot = clean.indexOf(".");
  return dot > 0 ? { database: clean.slice(0, dot), table: clean.slice(dot + 1) } : { database: fallback, table: clean };
}

/**
 * Checks a parsed model against the live schema: tables and plain columns must exist.
 * `schema(alias, database)` returns the database's relations, or throws when it cannot be read.
 */
export async function checkAgainstSchema(
  yaml: string,
  model: SemanticModel,
  connections: ProjectConnection[],
  schema: (connectionId: string, database: string) => Promise<Relations>,
  /** Azure: properties seen in a sample of the table, or null when the table does not exist. */
  sampleAzure?: (connectionId: string, table: string, filter?: string) => Promise<{ properties: Set<string>; sampled: number } | null>,
): Promise<ModelProblem[]> {
  const lineCounter = new LineCounter();
  const doc = parseDocument(yaml, { lineCounter });
  const problems: ModelProblem[] = [];
  const add = (severity: ModelProblem["severity"], path: Path, message: string) =>
    problems.push({ severity, message, path: path.join("."), ...locate(doc, lineCounter, path) });
  const cache = new Map<string, Promise<Relations>>();

  for (const [name, entity] of Object.entries(model.entities)) {
    const conn = connections.find((c) => c.alias === entity.connection);
    if (!conn || !entity.table) continue;
    if (entity.source === "azure") {
      if (!sampleAzure) continue;
      let sample: Awaited<ReturnType<typeof sampleAzure>>;
      try {
        sample = await sampleAzure(conn.connectionId, entity.table, entity.filter);
      } catch (error) {
        const message = (error as Error).message;
        if (entity.filter && /filter|syntax|invalid/i.test(message)) add("error", ["entities", name, "filter"], `The service rejected the filter: ${message}`);
        else add("warning", ["entities", name, "connection"], `Could not read "${entity.table}" on "${conn.alias}" to check this entity: ${message}`);
        continue;
      }
      if (!sample) {
        add("error", ["entities", name, "table"], `Table "${entity.table}" was not found in the storage account.`);
        continue;
      }
      const known = new Set([...sample.properties, "PartitionKey", "RowKey", "Timestamp"]);
      const where = `the first ${sample.sampled} entities of ${entity.table}`;
      // Entities need not share properties, so a missing one is a warning, not an error.
      entity.dimensions.forEach((d, i) => {
        if (d.property && sample.sampled && !known.has(d.property)) add("warning", ["entities", name, "dimensions", i], `Property "${d.property}" was not seen in ${where}.`);
      });
      entity.measures.forEach((m, i) => {
        if (m.property && sample.sampled && !known.has(m.property)) add("warning", ["entities", name, "measures", i], `Property "${m.property}" was not seen in ${where}.`);
      });
      for (const c of model.concepts) {
        c.represented_by.forEach((r, i) => {
          if (r.entity === name && r.key && sample.sampled && !known.has(r.key))
            add("warning", ["concepts", c.name, "represented_by", i], `Key property "${r.key}" was not seen in ${where}.`);
        });
      }
      continue;
    }
    const { database, table } = splitTable(entity.table, conn.database);
    if (!database) {
      add("error", ["entities", name, "table"], `Write the table as database.table, or set a default database for "${conn.alias}" in the project.`);
      continue;
    }
    const key = `${conn.connectionId}:${database}`;
    if (!cache.has(key)) cache.set(key, schema(conn.connectionId, database));
    let rel: Relations;
    try {
      rel = await cache.get(key)!;
    } catch (error) {
      add("warning", ["entities", name, "connection"], `Could not read ${database} on "${conn.alias}" to check this entity: ${(error as Error).message}`);
      continue;
    }
    const t = rel.tables.find((x) => x.name.toLowerCase() === table.toLowerCase());
    if (!t) {
      add("error", ["entities", name, "table"], `Table "${table}" was not found in ${database}.`);
      continue;
    }
    const cols = new Set(t.columns.map((c) => c.name.toLowerCase()));
    for (const c of model.concepts) {
      c.represented_by.forEach((r, i) => {
        if (r.entity === name && r.key && !cols.has(r.key.toLowerCase()))
          add("error", ["concepts", c.name, "represented_by", i], `Key column "${r.key}" was not found in ${database}.${t.name}.`);
      });
    }
    entity.dimensions.forEach((d, i) => {
      if (d.column && !d.sql && !cols.has(d.column.toLowerCase()))
        add("error", ["entities", name, "dimensions", i], `Column "${d.column}" was not found in ${database}.${t.name}.`);
    });
    if (entity.primary_key && !cols.has(entity.primary_key.toLowerCase()))
      add("warning", ["entities", name, "primary_key"], `Column "${entity.primary_key}" was not found in ${database}.${t.name}.`);
  }
  return problems;
}

export interface AzureTableSample {
  connection: ProjectConnection;
  table: string;
  properties: { name: string; type: string }[];
}

/**
 * A starting model from the project's tables, columns and foreign keys, one line per column. With
 * `existing`, the draft is meant to be added to that model: its entity names are left alone, and
 * foreign keys to its tables become joins.
 */
export function draftModel(
  projectName: string,
  sources: { connection: ProjectConnection; relations: Relations; /** The tables to describe; all when left out. */ only?: Set<string> }[],
  azure: AzureTableSample[] = [],
  existing?: { model: SemanticModel; connections: ProjectConnection[] },
): string {
  const entities: Record<string, unknown> = {};
  const used = new Set<string>();
  const entityOf = new Map<string, string>();
  for (const [name, e] of Object.entries(existing?.model.entities ?? {})) {
    used.add(name);
    const connection = existing!.connections.find((c) => c.alias === e.connection);
    const { database, table } = splitTable(e.table, connection?.database ?? null);
    if (connection && e.source === "sql" && !entityOf.has(`${connection.connectionId}:${database}:${table}`)) entityOf.set(`${connection.connectionId}:${database}:${table}`, name);
  }
  // Metrics share the entities' namespace.
  for (const m of existing?.model.metrics ?? []) used.add(m.name);
  const unique = (base: string, alias: string) => {
    let name = used.has(base) ? `${alias}_${base}` : base;
    for (let i = 2; used.has(name); i++) name = `${alias}_${base}_${i}`;
    used.add(name);
    return name;
  };
  const picked = (s: (typeof sources)[number]) => s.relations.tables.filter((t) => !s.only || s.only.has(t.name));

  for (const source of sources) {
    const { connection, relations } = source;
    for (const t of picked(source)) {
      const name = unique(t.name.replace(/[^A-Za-z0-9_]/g, "_"), connection.alias);
      entityOf.set(`${connection.connectionId}:${relations.schema}:${t.name}`, name);
    }
  }

  for (const source of sources) {
    const { connection, relations } = source;
    const multiDb = sources.filter((s) => s.connection.connectionId === connection.connectionId).length > 1 || connection.database !== relations.schema;
    for (const t of picked(source)) {
      const name = entityOf.get(`${connection.connectionId}:${relations.schema}:${t.name}`)!;
      const pk = t.columns.find((c) => c.key === "PRI")?.name;
      const fkCols = new Set(relations.foreignKeys.filter((f) => f.table === t.name).flatMap((f) => f.columns));
      const dimensions: Record<string, unknown>[] = [];
      const measures: Record<string, unknown>[] = [{ name: `${singular(name)}_count`, sql: "COUNT(*)", description: `Number of ${t.name}` }];
      for (const c of t.columns) {
        if (c.name === pk || fkCols.has(c.name)) continue;
        const kind = columnKind(c.type);
        if (kind === "number" && !/(^|_)(id|code|zip|year)$/i.test(c.name)) {
          measures.push({ name: `total_${c.name}`, sql: `SUM(${quote(c.name)})`, format: /price|amount|total|revenue|cost/i.test(c.name) ? "currency" : "number" });
        } else if (kind !== "other") {
          dimensions.push({ name: c.name, column: c.name, type: kind === "number" ? "number" : kind });
        }
      }
      const joins = relations.foreignKeys
        .filter((f) => f.table === t.name && f.refSchema === relations.schema)
        .map((f) => {
          const target = entityOf.get(`${connection.connectionId}:${relations.schema}:${f.refTable}`);
          if (!target) return null;
          const on = f.columns.map((col, i) => `${name}.${col} = ${target}.${f.refColumns[i]}`).join(" AND ");
          return { entity: target, on, type: "many_to_one" };
        })
        .filter(Boolean);
      entities[name] = {
        connection: connection.alias,
        table: multiDb ? `${relations.schema}.${t.name}` : t.name,
        description: `TODO: what one row of ${t.name} means`,
        ...(pk ? { primary_key: pk } : {}),
        ...(dimensions.length ? { dimensions } : {}),
        measures,
        ...(joins.length ? { joins } : {}),
      };
    }
  }

  for (const { connection, table, properties } of azure) {
    const name = unique(table.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9_]/g, "_").toLowerCase(), connection.alias);
    const dimensions: Record<string, unknown>[] = [{ name: "partition", property: "PartitionKey", type: "string" }];
    const measures: Record<string, unknown>[] = [{ name: `${singular(name)}_count`, agg: "count", description: `Number of ${table} entities` }];
    for (const p of properties) {
      const snake = p.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
      if (p.type === "Double") measures.push({ name: `avg_${snake}`, agg: "avg", property: p.name });
      else if (p.type === "Int32" || p.type === "Int64") measures.push({ name: `total_${snake}`, agg: "sum", property: p.name });
      else if (p.type === "String" || p.type === "Boolean" || p.type === "DateTime")
        dimensions.push({ name: snake, property: p.name, type: p.type === "DateTime" ? "time" : p.type === "Boolean" ? "boolean" : "string" });
    }
    entities[name] = {
      connection: connection.alias,
      table,
      description: `TODO: what one ${table} entity means (Azure table; aggregated by DBober, so no joins)`,
      dimensions,
      measures,
    };
  }

  const doc = new Document(existing ? { entities } : { version: 1, name: projectName, description: "TODO: what this data is about", entities, metrics: [], glossary: [] });
  // Dimensions, measures and joins take one line each.
  visit(doc, {
    Seq: (_, seq) => {
      for (const item of seq.items) if (item && typeof item === "object" && "items" in item && !isSeq(item)) (item as { flow?: boolean }).flow = true;
    },
  });
  const header = "# Generated from the live schema. Review descriptions, drop what is not useful and add metrics.\n";
  return (existing ? "" : header) + doc.toString({ lineWidth: 0, flowCollectionPadding: true });
}

function columnKind(type: string): "number" | "time" | "string" | "boolean" | "other" {
  const t = type.toLowerCase();
  if (/^tinyint\(1\)/.test(t) || t.startsWith("bool")) return "boolean";
  if (/^(tinyint|smallint|mediumint|int|bigint|hugeint|ubigint|uinteger|usmallint|utinyint|uhugeint|decimal|numeric|float|double|real)/.test(t)) return "number";
  if (/^(date|datetime|timestamp|time|year)/.test(t)) return "time";
  if (/^(char|varchar|enum|set|tinytext|text|string|uuid)/.test(t)) return "string";
  return "other";
}

function singular(name: string) {
  return name.endsWith("ies") ? `${name.slice(0, -3)}y` : name.endsWith("s") && !name.endsWith("ss") ? name.slice(0, -1) : name;
}

function quote(name: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name}\``;
}

/** One line per entity, for listings. */
export function modelSummary(model: SemanticModel): string {
  const lines: string[] = [];
  for (const [name, e] of Object.entries(model.entities)) {
    lines.push(`- ${name} (${e.connection}: ${e.source === "azure" ? "Azure table " : ""}${e.table}${e.filter ? ` where ${e.filter}` : ""}): ${e.measures.length} measures, ${e.dimensions.length} dimensions`);
  }
  if (model.metrics.length) lines.push(`- metrics: ${model.metrics.map((m) => m.name).join(", ")}`);
  if (model.concepts.length) lines.push(`- concepts: ${model.concepts.map((c) => c.name).join(", ")}`);
  return lines.join("\n");
}

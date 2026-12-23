import { quoteId, type SqlDialect } from "./sql.ts";
import { bracket } from "./tsql.ts";
import type { ProtectionLevel } from "./types.ts";

/**
 * Keeps protected data out of free-form SQL that an agent or a report runs.
 *
 * DBober does not try to follow a field through a query. Instead every protected table a query
 * names is swapped for a safe version of itself: a CTE (MySQL, Fabric) or a temporary view (DuckDB)
 * with the table's own name, where hidden fields are missing and masked ones are masked. The rest of
 * the query is left as written, so `*`, aliases, nested queries and filters all work on safe data.
 *
 * That holds as long as nothing reaches the real table another way. So names are matched loosely,
 * qualified names lose their schema (`shop.customers` becomes `customers`), and whatever this file
 * can't be sure about is refused.
 */

export class GuardRefusal extends Error {
  /** The protected things it is about, e.g. "shop.customers.email". */
  readonly targets: string[];
  constructor(message: string, targets: string[] = []) {
    super(message);
    this.targets = targets;
  }
}

/** A table with at least one rule. */
export interface ProtectedTable {
  schema: string;
  name: string;
  /** The whole table is off limits. */
  hidden: boolean;
  /** Lower-case field name to level. */
  fields: Map<string, { name: string; level: ProtectionLevel }>;
}

/** A view, function or synonym that reads a protected table, so it can't be used either. */
export interface TaintedObject {
  schema: string;
  name: string;
  kind: "view" | "function";
  via: string;
}

export interface GuardContext {
  dialect: SqlDialect;
  /** The schema unqualified names resolve in; undefined when it is not known. */
  current?: string;
  /** Fabric: the lakehouse the connection is on, as in lakehouse.schema.table. */
  catalog?: string;
  /** Fabric: other lakehouses in reach. Their views could read protected tables, and can't be checked. */
  otherCatalogs?: Set<string>;
  tables: ProtectedTable[];
  tainted: TaintedObject[];
  /** The table's columns, in order. */
  columns: (table: ProtectedTable) => Promise<string[]>;
  /** Secret mixed into codes, so they can't be looked up in a table of hashed emails. */
  codeKey: string;
}

export interface GuardedQuery {
  sql: string;
  /** DuckDB: statements to run first, on the same connection. */
  setup: string[];
  used: ProtectedTable[];
}

// Tokens ------------------------------------------------------------------------------

interface Token {
  kind: "word" | "quoted" | "string" | "number" | "punct";
  /** A name without its quotes. */
  value: string;
  start: number;
  end: number;
}

/** What a name is made of. MySQL takes any character past ASCII; only T-SQL has @ and # in names. */
const WORD: Record<SqlDialect, RegExp> = {
  mysql: /[A-Za-z0-9_$\u0080-\uffff]/,
  tsql: /[\p{L}\p{M}\p{N}_$@#]/u,
  duckdb: /[\p{L}\p{M}\p{N}_$]/u,
};
/** Skipped between tokens. Control and format characters count, so they can't pull a name apart unseen. */
const BLANK: Record<SqlDialect, RegExp> = { mysql: /[\u0000- ]/, tsql: /[\s\p{C}\p{Z}]/u, duckdb: /[\s\p{C}\p{Z}]/u };

/** Splits a statement into tokens, leaving comments out. Refuses text whose end can't be found. */
export function tokenize(sql: string, dialect: SqlDialect): Token[] {
  const out: Token[] = [];
  const word = WORD[dialect];
  const n = sql.length;
  let i = 0;
  const push = (kind: Token["kind"], start: number, value = sql.slice(start, i)) => out.push({ kind, value, start, end: i });
  /** Reads up to the closing quote; `i` is on the opening one. */
  const quoted = (close: string, backslash: boolean) => {
    let value = "";
    i++;
    for (;;) {
      if (i >= n) throw new GuardRefusal("The query has a quote that is never closed.");
      const c = sql[i]!;
      if (backslash && c === "\\") {
        value += sql.slice(i, i + 2);
        i += 2;
      } else if (c === close && sql[i + 1] === close) {
        value += close;
        i += 2;
      } else if (c === close) {
        i++;
        return value;
      } else {
        value += c;
        i++;
      }
    }
  };
  while (i < n) {
    const c = sql[i]!;
    const start = i;
    if (BLANK[dialect].test(c)) {
      i++;
    } else if ((c === "-" && sql[i + 1] === "-" && (dialect !== "mysql" || i + 2 >= n || /[\s\u0000-\u001f]/.test(sql[i + 2]!))) || (c === "#" && dialect === "mysql")) {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && sql[i + 1] === "*") {
      if (dialect === "mysql" && /^\/\*M?!/.test(sql.slice(i, i + 4))) throw new GuardRefusal("Comments that MySQL runs as code (/*! ... */) can't be used on a connection with protected data.");
      let depth = 1;
      i += 2;
      while (i < n && depth) {
        if (sql.startsWith("*/", i)) (depth--, (i += 2));
        else if (dialect !== "mysql" && sql.startsWith("/*", i)) (depth++, (i += 2));
        else i++;
      }
      if (depth) throw new GuardRefusal("The query has a comment that is never closed.");
    } else if (c === "'") {
      const before = out.at(-1);
      const escapes = dialect === "mysql" || (dialect === "duckdb" && before?.kind === "word" && before.end === i && before.value.toLowerCase() === "e");
      push("string", start, quoted("'", escapes));
    } else if (c === '"') {
      const value = quoted('"', dialect === "mysql");
      push(dialect === "mysql" ? "string" : "quoted", start, value);
    } else if (c === "`" && dialect === "mysql") {
      push("quoted", start, quoted("`", false));
    } else if (c === "[" && dialect === "tsql") {
      push("quoted", start, quoted("]", false));
    } else if (dialect === "duckdb" && c === "$" && /^\$(?:[A-Za-z_]\w*)?\$/.test(sql.slice(i, i + 80))) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 80))![0];
      const end = sql.indexOf(tag, i + tag.length);
      if (end === -1) throw new GuardRefusal("The query has a quote that is never closed.");
      i = end + tag.length;
      push("string", start, sql.slice(start + tag.length, end));
    } else if (dialect !== "mysql" && /[0-9]/.test(c)) {
      // A number can touch the next word: "SELECT 1SELECT 2" is two statements in T-SQL.
      i += /^(?:0x[0-9a-f]*|\d[\d_]*(?:\.\d*)?(?:e[+-]?\d*)?)/i.exec(sql.slice(i))![0].length;
      push("number", start);
    } else if (word.test(c)) {
      while (i < n && word.test(sql[i]!)) i++;
      push("word", start);
    } else {
      i++;
      push("punct", start);
    }
  }
  return out;
}

/** Names as the engines compare them, erring on the side of "the same". */
export function normalizeName(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trimEnd();
}

interface Chain {
  /** The names between the dots; T-SQL may leave one empty (lakehouse..table). */
  parts: { value: string; start: number; end: number }[];
  first: number;
  last: number;
}

const isName = (t: Token | undefined): t is Token => t?.kind === "word" || t?.kind === "quoted";
const isDot = (t: Token | undefined) => t?.kind === "punct" && t.value === ".";

/** The dotted names of a statement: every word is one, keywords too. */
function chains(tokens: Token[]): Chain[] {
  const out: Chain[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (isDot(t)) {
      // ".customers" is a table of the current schema in MySQL and T-SQL. ".5" is a number.
      if (isName(tokens[i + 1]) && !/^\d/.test(tokens[i + 1]!.value)) throw new GuardRefusal("Write table names without a leading dot.");
      continue;
    }
    if (!isName(t)) continue;
    if (t.kind === "word" && /^\d+$/.test(t.value) && isDot(tokens[i + 1])) {
      // "1.name" is a number and then a name.
      i++;
      continue;
    }
    const parts = [{ value: t.value, start: t.start, end: t.end }];
    const first = i;
    while (isDot(tokens[i + 1])) {
      const next = tokens[i + 2];
      if (isName(next)) {
        parts.push({ value: next.value, start: next.start, end: next.end });
        i += 2;
      } else if (isDot(next)) {
        const at = tokens[i + 1]!.end;
        parts.push({ value: "", start: at, end: at });
        i += 1;
      } else break;
    }
    out.push({ parts, first, last: i });
  }
  return out;
}

const quoteName = (name: string, dialect: SqlDialect) => (dialect === "mysql" ? quoteId(name) : dialect === "tsql" ? bracket(name) : `"${name.replaceAll('"', '""')}"`);

export const targetName = (t: { schema: string; name: string }, field?: string) => [t.schema, t.name, field].filter(Boolean).join(".");

// System tables -----------------------------------------------------------------------

/** What describes tables. The rest can hold values: histograms, running queries, buffers. */
const MYSQL_SCHEMA_TABLES = new Set(
  "tables columns statistics key_column_usage referential_constraints table_constraints check_constraints schemata views routines partitions engines character_sets collations".split(" "),
);
const TSQL_SYS_TABLES = new Set(
  "tables columns all_columns schemas objects all_objects views all_views types indexes index_columns foreign_keys foreign_key_columns key_constraints check_constraints default_constraints databases partitions computed_columns".split(" "),
);

function checkSystem(parts: string[], dialect: SqlDialect) {
  const refuse = (what: string) => {
    throw new GuardRefusal(`${what} can show values from protected fields, so it can't be read on a connection with protected data.`);
  };
  if (dialect === "mysql") {
    if (["mysql", "performance_schema", "sys"].includes(parts[0]!) && parts.length > 1) refuse(parts.slice(0, 2).join("."));
    if (parts[0] === "information_schema" && parts.length > 1 && !MYSQL_SCHEMA_TABLES.has(parts[1]!)) refuse(parts.slice(0, 2).join("."));
  } else if (dialect === "tsql") {
    // Anywhere but at the end: lakehouse.sys.x and sys.x.
    parts.slice(0, -1).forEach((p, i) => {
      if (p === "sys" && !TSQL_SYS_TABLES.has(parts[i + 1]!)) refuse(`sys.${parts[i + 1]}`);
      if (p === "queryinsights") refuse(`queryinsights.${parts[i + 1]}`);
    });
  }
}

// Mentions ----------------------------------------------------------------------------

interface Edit {
  start: number;
  end: number;
  text: string;
}

interface Mentions {
  used: ProtectedTable[];
  edits: Edit[];
}

/** Finds the protected tables a statement names, and how to name their safe versions instead. */
function findMentions(tokens: Token[], ctx: Omit<GuardContext, "columns" | "codeKey">): Mentions {
  const { dialect } = ctx;
  const tables = ctx.tables.map((t) => ({ t, schema: normalizeName(t.schema), name: normalizeName(t.name) }));
  const tainted = ctx.tainted.map((o) => ({ o, schema: normalizeName(o.schema), name: normalizeName(o.name) }));
  const current = ctx.current === undefined ? undefined : normalizeName(ctx.current);
  const catalog = ctx.catalog === undefined ? undefined : normalizeName(ctx.catalog);
  const used = new Map<string, ProtectedTable>();
  const edits: Edit[] = [];
  /** Names on their own that belong to a table used elsewhere in the query, as in customers.id. */
  const loose: { part: Chain["parts"][number]; name: string }[] = [];

  const use = (t: ProtectedTable) => {
    const name = normalizeName(t.name);
    const other = used.get(name);
    if (other && other !== t) throw new GuardRefusal(`${targetName(other)} and ${targetName(t)} have the same name and protected fields, so one query can't use both. Run two queries.`, [targetName(other), targetName(t)]);
    used.set(name, t);
  };

  for (const chain of chains(tokens)) {
    let parts = chain.parts;
    let names = parts.map((p) => normalizeName(p.value));
    checkSystem(names, dialect);
    if (names.length >= 3 && ctx.otherCatalogs?.has(names[0]!))
      throw new GuardRefusal(`${chain.parts[0]!.value} is another lakehouse or warehouse, and a connection with protected data can only read its own. Use a connection to that one. If it is a schema here, give the table an alias.`);
    // Own catalog in front: lakehouse.schema.table, lakehouse..table, memory.main.table.
    if (dialect === "tsql" && names.length >= 3 && names[0] === catalog) {
      parts = parts.slice(1);
      names = names.slice(1);
    } else if (dialect === "tsql" && names.length >= 4 && tables.some((x) => names[2] === x.schema && names[3] === x.name)) {
      throw new GuardRefusal("Write the table as schema.table.");
    } else if (dialect === "duckdb" && names.length >= 3 && tables.some((x) => names[1] === x.schema && names[2] === x.name)) {
      parts = parts.slice(1);
      names = names.slice(1);
    }
    if (dialect === "tsql" && names.length >= 2 && names[0] === "") names[0] = "dbo";
    const start = chain.parts[0]!.start;

    if (names.length >= 2) {
      const view = tainted.find((x) => x.schema === names[0] && x.name === names[1]);
      if (view) throw taintRefusal(view.o);
      const hit = tables.find((x) => x.schema === names[0] && x.name === names[1]);
      if (hit) {
        use(hit.t);
        edits.push({ start, end: parts[1]!.end, text: quoteName(hit.t.name, dialect) });
        continue;
      }
    }
    // The name alone, or in front of a column.
    const calls = names.length === 1 && isCall(tokens, chain.last);
    const view = tainted.find((x) => x.name === names[0] && (x.o.kind === "function" ? calls : !calls) && (current === undefined || x.schema === current));
    if (view) throw taintRefusal(view.o);
    const mine = tables.filter((x) => x.name === names[0]);
    if (!mine.length) continue;
    const here = mine.find((x) => x.schema === current);
    if (here) {
      use(here.t);
      edits.push({ start, end: parts[0]!.end, text: quoteName(here.t.name, dialect) });
    } else loose.push({ part: parts[0]!, name: names[0]! });
  }
  for (const { part, name } of loose) {
    const t = used.get(name);
    if (t) edits.push({ start: part.start, end: part.end, text: quoteName(t.name, dialect) });
    else if (current === undefined) {
      const one = tables.find((x) => x.name === name)!.t;
      throw new GuardRefusal(`Write the table with its database, as in ${targetName(one)}, or name the database.`, [targetName(one)]);
    }
  }
  return { used: [...used.values()], edits };
}

/** The protected tables a statement would use, without running or changing it. */
export function protectedUse(sql: string, ctx: Omit<GuardContext, "columns" | "codeKey">): { used: ProtectedTable[]; refused?: GuardRefusal } {
  try {
    return { used: findMentions(tokenize(sql, ctx.dialect), ctx).used };
  } catch (error) {
    if (error instanceof GuardRefusal) return { used: [], refused: error };
    throw error;
  }
}

const isCall = (tokens: Token[], last: number) => tokens[last + 1]?.kind === "punct" && tokens[last + 1]!.value === "(";

function taintRefusal(o: TaintedObject) {
  return new GuardRefusal(`${targetName(o)} is a ${o.kind} that reads ${o.via}, which has protected data, so agents and reports can't use it. Query the table itself.`, [o.via]);
}

/** Whether a definition (of a view or function) names one of these tables, in any way. */
export function namesAny(definition: string, dialect: SqlDialect, names: Set<string>): string | undefined {
  let tokens: Token[];
  try {
    tokens = tokenize(definition, dialect);
  } catch {
    return [...names][0];
  }
  return tokens.filter((t) => t.kind !== "punct" && t.kind !== "number").map((t) => normalizeName(t.value)).find((v) => names.has(v));
}

// Masks -------------------------------------------------------------------------------

/** The SQL that turns a column into what its level lets through. */
export function maskSql(column: string, level: ProtectionLevel, dialect: SqlDialect, codeKey: string): string {
  const c = quoteName(column, dialect);
  const key = `'${codeKey}'`;
  if (level === "partial") {
    const text = dialect === "mysql" ? `CAST(${c} AS CHAR)` : dialect === "tsql" ? `CAST(${c} AS varchar(8000))` : `CAST(${c} AS VARCHAR)`;
    const domain = dialect === "mysql" ? `SUBSTRING_INDEX(${text}, '@', -1)` : dialect === "tsql" ? `SUBSTRING(${text}, CHARINDEX('@', ${text}) + 1, 8000)` : `split_part(${text}, '@', 2)`;
    const length = dialect === "mysql" ? `CHAR_LENGTH(${text})` : dialect === "tsql" ? `LEN(${text})` : `length(${text})`;
    return (
      `CASE WHEN ${c} IS NULL THEN NULL` +
      ` WHEN ${text} LIKE '_%@_%' AND ${text} NOT LIKE '%@%@%' AND ${text} NOT LIKE '% %' THEN CONCAT(LEFT(${text}, 1), '***@', ${domain})` +
      ` WHEN ${length} >= 8 THEN CONCAT('***', RIGHT(${text}, 4)) ELSE '***' END`
    );
  }
  if (level === "year") {
    if (dialect === "mysql") return `YEAR(${c})`;
    if (dialect === "tsql") return `YEAR(TRY_CAST(${c} AS date))`;
    return `year(TRY_CAST(left(CAST(${c} AS VARCHAR), 10) AS DATE))`;
  }
  if (level === "code") {
    if (dialect === "mysql") return `CASE WHEN ${c} IS NULL THEN NULL ELSE LEFT(SHA2(CONCAT(${key}, CAST(${c} AS CHAR)), 256), 16) END`;
    if (dialect === "tsql") return `CASE WHEN ${c} IS NULL THEN NULL ELSE LOWER(LEFT(CONVERT(varchar(64), HASHBYTES('SHA2_256', CONCAT(${key}, CAST(${c} AS varchar(8000)))), 2), 16)) END`;
    return `CASE WHEN ${c} IS NULL THEN NULL ELSE left(sha256(${key} || CAST(${c} AS VARCHAR)), 16) END`;
  }
  throw new Error(`No mask for ${level}`);
}

/** SELECT that reads a table without its hidden fields and with the others masked. */
async function safeSelect(t: ProtectedTable, ctx: GuardContext): Promise<string> {
  const all = await ctx.columns(t);
  const found = new Set(all.map((c) => c.toLowerCase()));
  const gone = [...t.fields].filter(([key]) => !found.has(key)).map(([, f]) => f.name);
  if (gone.length) {
    throw new GuardRefusal(
      `${targetName(t)} has a protection rule for ${gone.join(", ")}, but no such field any more. It may have been renamed, so the table stays closed until the person updates the rule in Protected data.`,
      gone.map((f) => targetName(t, f)),
    );
  }
  const list: string[] = [];
  for (const name of all) {
    const level = t.fields.get(name.toLowerCase())?.level;
    const q = quoteName(name, ctx.dialect);
    if (!level) list.push(q);
    else if (level !== "hidden") list.push(`${maskSql(name, level, ctx.dialect, ctx.codeKey)} AS ${q}`);
  }
  if (!list.length) throw new GuardRefusal(`Every field of ${targetName(t)} is hidden from agents and reports.`, [targetName(t)]);
  // DuckDB: with its catalog, or "main.customers" would be the temporary view itself.
  return `SELECT ${list.join(", ")} FROM ${ctx.dialect === "duckdb" ? "memory." : ""}${quoteName(t.schema, ctx.dialect)}.${quoteName(t.name, ctx.dialect)}`;
}

// Statements --------------------------------------------------------------------------

function refuseHidden(used: ProtectedTable[]) {
  const closed = used.filter((t) => t.hidden).map((t) => targetName(t));
  if (closed.length) throw new GuardRefusal(`${closed.join(" and ")} ${closed.length > 1 ? "are" : "is"} protected: agents and reports can't read ${closed.length > 1 ? "them" : "it"}.`, closed);
}

const upper = (t: Token | undefined) => (t?.kind === "word" ? t.value.toUpperCase() : undefined);

function oneStatement(tokens: Token[]) {
  if (tokens.some((t) => t.kind === "punct" && t.value === ";")) throw new GuardRefusal("Send one statement at a time on a connection with protected data.");
}

/** A read-only statement, changed so that it only sees safe versions of protected tables. */
export async function guardRead(sql: string, ctx: GuardContext): Promise<GuardedQuery> {
  const { dialect } = ctx;
  const text = sql.trim().replace(/;\s*$/, "");
  const tokens = tokenize(text, dialect);
  oneStatement(tokens);
  const keywords = tokens.map(upper);
  const first = keywords.find((k) => k !== undefined) ?? "";

  if (dialect === "mysql") {
    if (first === "USE") throw new GuardRefusal("USE can't run on a connection with protected data. Pass the database, or write database.table.");
    if (first === "SHOW") {
      checkShow(keywords);
      return { sql: text, setup: [], used: [] };
    }
    if (tokens.some((t, i) => upper(t) === "LOAD_FILE" && isCall(tokens, i))) throw new GuardRefusal("LOAD_FILE can't be used on a connection with protected data.");
    if (ctx.current && ["mysql", "performance_schema", "sys", "information_schema"].includes(normalizeName(ctx.current)))
      throw new GuardRefusal(`Write system tables with their schema, as in information_schema.TABLES, and pass another database.`);
    if (["EXPLAIN", "DESCRIBE", "DESC"].includes(first)) {
      const at = tokens.findIndex((t) => upper(t) === "SELECT" || upper(t) === "WITH");
      if (at === -1) {
        if (keywords.some((k) => k === "CONNECTION" || k === "TABLE" || k === "ANALYZE")) throw new GuardRefusal("Only EXPLAIN SELECT and DESCRIBE <table> work on a connection with protected data.");
        return { sql: text, setup: [], used: [] };
      }
      const from = tokens[at - 1]?.value === "(" ? tokens[at - 1]!.start : tokens[at]!.start;
      const inner = await guardRead(text.slice(from), ctx);
      // The other formats, and ANALYZE, print conditions with values the server has already looked up.
      if (inner.used.length && keywords.slice(0, at).some((k) => k === "ANALYZE" || k === "FORMAT")) throw new GuardRefusal("Only plain EXPLAIN works on tables with protected fields: the other forms can print their values.");
      return { ...inner, sql: inner.used.length ? `EXPLAIN FORMAT=TRADITIONAL ${inner.sql}` : text };
    }
  }

  const { used, edits } = findMentions(tokens, ctx);
  if (!used.length) return { sql: text, setup: [], used: [] };
  refuseHidden(used);
  if (dialect === "duckdb" && first === "EXPLAIN") throw new GuardRefusal("EXPLAIN can't be used on tables with protected fields.");
  if (dialect === "mysql" && keywords.includes("TABLE")) throw new GuardRefusal("Write SELECT * FROM <table> instead of TABLE <table> on tables with protected fields.");
  if (dialect === "tsql") checkOneSelect(tokens);
  if (dialect !== "duckdb") {
    for (const c of chains(tokens)) {
      const t = c.parts.length === 1 && used.find((u) => normalizeName(u.name) === normalizeName(c.parts[0]!.value));
      if (t && upper(tokens[c.last + 1]) === "AS" && tokens[c.last + 2]?.value === "(") throw new GuardRefusal(`Give the WITH query another name than "${t.name}": that table has protected fields.`, [targetName(t)]);
    }
  }

  const safe: { t: ProtectedTable; select: string }[] = [];
  for (const t of used) safe.push({ t, select: await safeSelect(t, ctx) });
  let body = text;
  if (dialect === "duckdb") {
    body = applyEdits(text, edits);
    return { sql: body, setup: safe.map(({ t, select }) => `CREATE OR REPLACE TEMP VIEW ${quoteName(t.name, dialect)} AS ${select}`), used };
  }
  const list = safe.map(({ t, select }) => `${quoteName(t.name, dialect)} AS (${select})`).join(", ");
  const lead = tokens[0]!;
  if (upper(lead) === "WITH") {
    const at = dialect === "mysql" && upper(tokens[1]) === "RECURSIVE" ? tokens[1]!.end : lead.end;
    edits.push({ start: at, end: at, text: ` ${list},` });
  } else edits.push({ start: lead.start, end: lead.start, text: `WITH ${list} ` });
  body = applyEdits(text, edits);
  return { sql: body, setup: [], used };
}

function applyEdits(text: string, edits: Edit[]): string {
  let out = text;
  // Later ones first, so positions stay right. An insertion comes before a replacement at the same place.
  for (const e of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

const SHOW_ALLOWED = new Set("TABLES DATABASES SCHEMAS COLUMNS FIELDS INDEX INDEXES KEYS CREATE TABLE VARIABLES STATUS ENGINES CHARACTER CHARSET COLLATION PRIVILEGES".split(" "));

/** SHOW also has running queries, the last deadlock and the last warnings, which quote values. */
function checkShow(keywords: (string | undefined)[]) {
  const words = keywords.filter((k): k is string => k !== undefined);
  const what = words.slice(1).find((w) => !["FULL", "EXTENDED", "GLOBAL", "SESSION", "LOCAL"].includes(w)) ?? "";
  if (!SHOW_ALLOWED.has(what) || words.includes("SELECT")) throw new GuardRefusal(`SHOW ${what} can't be used on a connection with protected data.`);
}

/** Words and signs a parenthesised SELECT can follow without starting a statement of its own. */
const BEFORE_SUBQUERY = new Set("FROM JOIN APPLY IN EXISTS ANY SOME ALL UNION EXCEPT INTERSECT AS AND OR NOT WHERE ON HAVING WHEN THEN ELSE CASE SELECT DISTINCT LIKE BETWEEN BY".split(" "));

/**
 * A T-SQL batch needs no `;` between statements, and a CTE only covers the first. So the text has
 * to be one SELECT: another one is only allowed in parentheses or after UNION, EXCEPT or INTERSECT.
 */
function checkOneSelect(tokens: Token[]) {
  const refuse = () => {
    throw new GuardRefusal("Send one SELECT at a time on tables with protected fields.");
  };
  if (!["SELECT", "WITH"].includes(upper(tokens[0]) ?? "") && tokens[0]?.value !== "(") throw new GuardRefusal("Only SELECT works on tables with protected fields; write the value in place of DECLARE.");
  let depth = 0;
  // "(SELECT 1) SELECT 2" starts with one already.
  let selects = tokens[0]?.value === "(" ? 1 : 0;
  tokens.forEach((t, i) => {
    const prev = tokens[i - 1];
    if (t.kind === "punct" && t.value === "(") {
      let j = i + 1;
      while (tokens[j]?.kind === "punct" && tokens[j]!.value === "(") j++;
      const query = ["SELECT", "WITH"].includes(upper(tokens[j]) ?? "");
      if (depth === 0 && i > 0 && query && !(prev?.kind === "punct" && prev.value !== ")") && !BEFORE_SUBQUERY.has(upper(prev) ?? "")) refuse();
      depth++;
    } else if (t.kind === "punct" && t.value === ")") {
      depth--;
      if (depth < 0) refuse();
    } else if (depth === 0) {
      const w = upper(t);
      if (w === "SELECT") {
        const joined = ["UNION", "EXCEPT", "INTERSECT"].includes(upper(prev) ?? "") || (upper(prev) === "ALL" && upper(tokens[i - 2]) === "UNION");
        if (selects++ > 0 && !joined) refuse();
      } else if (w === "WITH" && i > 0 && tokens[i + 1]?.value !== "(") refuse();
      else if (w === "DECLARE") refuse();
    }
  });
}

const WRITES = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME"]);

/** A statement that changes data. It can't be given a safe version, so it may not touch protected tables at all. */
export function guardWrite(sql: string, ctx: GuardContext) {
  const tokens = tokenize(sql.trim().replace(/;\s*$/, ""), ctx.dialect);
  oneStatement(tokens);
  const words = tokens.map(upper);
  const first = words.find((k) => k !== undefined) ?? "";
  if (!WRITES.has(first) || (["CREATE", "ALTER"].includes(first) && words.slice(1, 12).some((w) => ["PROCEDURE", "FUNCTION", "TRIGGER", "EVENT", "USER"].includes(w ?? ""))))
    throw new GuardRefusal(`${first} statements like this can't run for an agent on a connection with protected data. The person can run it in the SQL editor.`);
  if (words.some((w, i) => w === "LOAD_FILE" && isCall(tokens, i))) throw new GuardRefusal("LOAD_FILE can't be used on a connection with protected data.");
  const { used } = findMentions(tokens, ctx);
  if (used.length) {
    const names = used.map((t) => targetName(t));
    throw new GuardRefusal(`${names.join(" and ")} ${names.length > 1 ? "have" : "has"} protected data, so an agent can't change ${names.length > 1 ? "them" : "it"}. The person can run this in the SQL editor.`, names);
  }
}

// Afterwards --------------------------------------------------------------------------

/** The hidden fields an "unknown column" error is really about. */
export function hiddenInError(message: string, used: ProtectedTable[]): string[] {
  if (!/unknown column|invalid column name|could not be bound|not found in FROM clause|does not have a column|referenced column/i.test(message)) return [];
  const words = new Set((message.match(/[\p{L}\p{N}_$@#]+/gu) ?? []).map((w) => w.toLowerCase()));
  return used.flatMap((t) => [...t.fields].filter(([key, f]) => f.level === "hidden" && words.has(key)).map(([, f]) => targetName(t, f.name)));
}

/** For reports and checks without running anything: does the text use this name? */
export function mentionsName(sql: string, dialect: SqlDialect, name: string): boolean {
  try {
    const wanted = normalizeName(name);
    return tokenize(sql, dialect).some((t) => isName(t) && normalizeName(t.value) === wanted);
  } catch {
    return sql.toLowerCase().includes(name.toLowerCase());
  }
}

// DuckDB ------------------------------------------------------------------------------

const DUCK_FUNCTIONS = new Set("range generate_series unnest repeat_row json_each json_tree duckdb_columns duckdb_tables duckdb_schemas".split(" "));

/**
 * DuckDB can also read files by name, through functions and through the catalog. So its own parse of
 * the final query is checked: only the lake's tables, and never a protected one by its full name.
 */
export function checkDuckTree(tree: unknown, lake: { schema: string; name: string }[], tables: ProtectedTable[]) {
  const known = new Set(lake.map((t) => `${normalizeName(t.schema)}\u0000${normalizeName(t.name)}`));
  const names = new Set(lake.map((t) => normalizeName(t.name)));
  const closed = new Set(tables.map((t) => `${normalizeName(t.schema)}\u0000${normalizeName(t.name)}`));
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const o = node as Record<string, unknown>;
    if (o.type === "TABLE_FUNCTION") {
      const fn = String((o.function as Record<string, unknown> | undefined)?.function_name ?? "").toLowerCase();
      if (!DUCK_FUNCTIONS.has(fn))
        throw new GuardRefusal(`${fn || "That function"} reads files directly, which goes around the protection rules of this lake. Query the tables by name${fn === "delta_scan" ? "; older versions can't be read while the lake has protected data" : ""}.`);
    }
    if (o.type === "BASE_TABLE") {
      const name = normalizeName(String(o.table_name ?? ""));
      const schema = normalizeName(String(o.schema_name ?? ""));
      const catalog = normalizeName(String(o.catalog_name ?? ""));
      if (schema || catalog) {
        // Not views: their text has the key of the codes in it.
        const system = schema === "information_schema" && ["tables", "columns", "schemata"].includes(name);
        const path = `${schema}\u0000${name}`;
        if (!system && (!known.has(path) || closed.has(path) || (catalog && catalog !== "memory"))) throw new GuardRefusal(`Write ${targetName({ schema, name })} as schema.table, with a table of this lake.`);
      } else if (/^(pg_|duckdb_|sqlite_|pragma_)/.test(name) && !names.has(name)) throw new GuardRefusal(`${name} can't be read on a lake with protected data.`);
      else if (/[./:\\*?]/.test(name) && !names.has(name)) throw new GuardRefusal("Files can't be read directly on a lake with protected data. Query the tables by name.");
    }
    Object.values(o).forEach(walk);
  };
  walk(tree);
}

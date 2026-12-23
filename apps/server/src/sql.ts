/** SQL text helpers: quoting, statement splitting and classification. MySQL dialect; tsql.ts has Fabric's. */

import { typeOf } from "./connections/index.ts";
import { isReadOnlyTsql, splitTsql } from "./tsql.ts";
import type { ConnectionKind } from "./types.ts";

/** The SQL a connection speaks: MySQL, DuckDB for Delta Lake, T-SQL for Fabric. */
export type SqlDialect = "mysql" | "duckdb" | "tsql";

export function dialectOf(kind: ConnectionKind | undefined): SqlDialect {
  return typeOf(kind).dialect ?? "mysql";
}

export interface SqlStatement {
  sql: string;
  /** Where the statement starts in the script. */
  offset: number;
}

export function quoteId(name: string): string {
  return "`" + name.replace(/`/g, "``") + "`";
}

export function qualified(schema: string, table: string): string {
  return `${quoteId(schema)}.${quoteId(table)}`;
}

/**
 * Splits a script into statements on `;`, respecting quotes, backticks and comments.
 * Returns each statement trimmed with its start offset in the original text.
 */
export function splitStatements(script: string, dialect: SqlDialect = "mysql"): SqlStatement[] {
  if (dialect === "tsql") return splitTsql(script);
  const out: SqlStatement[] = [];
  let start = 0;
  let i = 0;
  const n = script.length;
  const push = (end: number) => {
    const raw = script.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const sql = raw.trim();
    if (sql && stripComments(sql).trim()) out.push({ sql, offset: start + lead });
  };
  while (i < n) {
    const c = script[i]!;
    const next = script[i + 1];
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < n) {
        if (script[i] === "\\" && c !== "`") i += 2;
        else if (script[i] === c && script[i + 1] === c) i += 2;
        else if (script[i] === c) break;
        else i++;
      }
      i++;
    } else if ((c === "-" && next === "-" && /\s/.test(script[i + 2] ?? " ")) || c === "#") {
      while (i < n && script[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(script[i] === "*" && script[i + 1] === "/")) i++;
      i += 2;
    } else if (c === ";") {
      push(i);
      start = i + 1;
      i++;
    } else i++;
  }
  push(n);
  return out;
}

/** Removes comments (keeps strings intact). */
export function stripComments(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === "'" || c === '"' || c === "`") {
      const begin = i;
      i++;
      while (i < n) {
        if (sql[i] === "\\" && c !== "`") i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
      out += sql.slice(begin, i);
    } else if ((c === "-" && next === "-" && /\s/.test(sql[i + 2] ?? " ")) || c === "#") {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      // MySQL executable comments (/*! ... */) are code, so keep their body.
      const end = sql.indexOf("*/", i + 2);
      const body = sql.slice(i + 2, end === -1 ? n : end);
      if (body.startsWith("!")) out += " " + body.replace(/^!\d*/, "") + " ";
      else out += " ";
      i = end === -1 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Text with string literals blanked, for keyword checks that must not match inside strings. */
function withoutStrings(sql: string): string {
  return stripComments(sql).replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"/g, "''");
}

export function firstKeyword(sql: string): string {
  const m = /^[\s(]*([A-Za-z]+)/.exec(stripComments(sql));
  return (m?.[1] ?? "").toUpperCase();
}

const READ_KEYWORDS = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "WITH", "TABLE", "VALUES", "HELP", "USE"]);

/**
 * True when a statement only reads. Conservative: anything unknown counts as a write.
 * Callers that run "read-only" statements also run them in a READ ONLY session as a second guard.
 */
export function isReadOnly(sql: string): boolean {
  const keyword = firstKeyword(sql);
  if (!READ_KEYWORDS.has(keyword)) return false;
  const text = withoutStrings(sql).toUpperCase();
  if (/\bINTO\s+(OUTFILE|DUMPFILE)\b/.test(text)) return false;
  if (/\bFOR\s+UPDATE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/.test(text)) return false;
  if (keyword === "WITH" && /\b(INSERT|UPDATE|DELETE|REPLACE)\b/.test(text)) return false;
  if (keyword === "EXPLAIN" && /\bANALYZE\b/.test(text) && /\b(INSERT|UPDATE|DELETE|REPLACE)\b/.test(text)) return false;
  return true;
}

/** Whether a query may run where only reads are allowed. Delta Lake checks its own, with DuckDB's parser. */
export function mayRead(sql: string, dialect: SqlDialect): boolean {
  return dialect === "duckdb" || (dialect === "tsql" ? isReadOnlyTsql(sql) : isReadOnly(sql));
}

/** True for statements that return rows. */
export function returnsRows(sql: string): boolean {
  return ["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "WITH", "TABLE", "VALUES", "HELP"].includes(firstKeyword(sql));
}

/**
 * For a plain SELECT without a top-level LIMIT, appends `LIMIT n` so a client never pulls a
 * whole table by accident (as MySQL Workbench does). Anything else is returned unchanged.
 */
export function withRowLimit(sql: string, limit: number): string {
  const keyword = firstKeyword(sql);
  if (keyword !== "SELECT" && keyword !== "WITH" && keyword !== "TABLE") return sql;
  const body = stripComments(sql).trim().replace(/;\s*$/, "");
  const flat = withoutStrings(body).toUpperCase();
  if (/\bLIMIT\s+\d+(\s*(,|OFFSET)\s*\d+)?\s*$/.test(flat)) return sql;
  if (/\bINTO\b|\bFOR\s+UPDATE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|\bFOR\s+SHARE\b/.test(flat)) return sql;
  // A trailing LIMIT inside a parenthesised subquery is not top-level, which the regex above already ignores.
  return `${body}\nLIMIT ${limit}`;
}

/** Statements that change data or schema, with a rough category for approval cards. */
export function statementKind(sql: string): "read" | "dml" | "ddl" | "other" {
  if (isReadOnly(sql)) return "read";
  const keyword = firstKeyword(sql);
  if (["INSERT", "UPDATE", "DELETE", "REPLACE", "LOAD", "CALL"].includes(keyword)) return "dml";
  if (["CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "GRANT", "REVOKE"].includes(keyword)) return "ddl";
  return "other";
}

/** T-SQL text helpers for Fabric SQL connections. The MySQL ones are in sql.ts. */

import type { SqlStatement } from "./sql.ts";

export function bracket(name: string): string {
  return `[${name.replaceAll("]", "]]")}]`;
}

/** Fabric stores text as UTF-8 varchar, so a plain literal holds any text and compares without a conversion. */
export function tsqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** The end of the string, quoted name or comment that starts at `i`, or undefined when none does. */
function skip(s: string, i: number): { end: number; kind: "string" | "name" | "comment" } | undefined {
  const c = s[i];
  if (c === "'" || c === '"' || c === "[") {
    const close = c === "[" ? "]" : c;
    let j = i + 1;
    while (j < s.length) {
      if (s[j] !== close) j++;
      else if (s[j + 1] === close) j += 2;
      else break;
    }
    return { end: Math.min(j + 1, s.length), kind: c === "'" ? "string" : "name" };
  }
  if (c === "-" && s[i + 1] === "-") {
    const end = s.indexOf("\n", i);
    return { end: end === -1 ? s.length : end, kind: "comment" };
  }
  if (c === "/" && s[i + 1] === "*") {
    // Block comments nest in T-SQL.
    let depth = 1;
    let j = i + 2;
    while (j < s.length && depth) {
      if (s[j] === "/" && s[j + 1] === "*") (depth++, (j += 2));
      else if (s[j] === "*" && s[j + 1] === "/") (depth--, (j += 2));
      else j++;
    }
    return { end: Math.min(j, s.length), kind: "comment" };
  }
  return undefined;
}

/** The statement's code: no comments, strings as '' and quoted names as []. */
function codeOnly(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const part = skip(sql, i);
    if (part) {
      out += part.kind === "string" ? "''" : part.kind === "name" ? "[]" : " ";
      i = part.end;
    } else out += sql[i++];
  }
  return out;
}

/** Splits a script on `;` and on lines that only say GO. */
export function splitTsql(script: string): SqlStatement[] {
  const out: SqlStatement[] = [];
  let start = 0;
  let i = 0;
  const push = (end: number) => {
    const raw = script.slice(start, end);
    const sql = raw.trim();
    if (sql && codeOnly(sql).trim()) out.push({ sql, offset: start + raw.length - raw.trimStart().length });
  };
  while (i < script.length) {
    const part = skip(script, i);
    if (part) {
      i = part.end;
      continue;
    }
    const go = i === 0 || script[i - 1] === "\n" ? /^[ \t]*GO[ \t]*(?=\r?\n|$)/i.exec(script.slice(i, i + 100)) : null;
    const length = go ? go[0].length : script[i] === ";" ? 1 : 0;
    if (length) {
      push(i);
      start = i + length;
    }
    i += length || 1;
  }
  push(script.length);
  return out;
}

const READS = new Set(["SELECT", "WITH", "FROM", "DECLARE"]);

/**
 * Reserved words that start, or belong to, a statement that is not a plain read. A T-SQL batch
 * needs no `;` between statements ("SELECT 1 DROP TABLE t" is two), so these are refused anywhere
 * in the code. A column with such a name has to be written in brackets, which are left out here.
 */
const REFUSED = new Set(
  `ADD ALTER BACKUP BEGIN BULK CHECKPOINT COMMIT CREATE DBCC DELETE DENY DROP EXEC EXECUTE GOTO GRANT IF INSERT INTO KILL
   MERGE OPENDATASOURCE OPENQUERY OPENROWSET RECONFIGURE RESTORE REVERT REVOKE ROLLBACK SAVE SET SHUTDOWN TRIGGER TRUNCATE
   UPDATE UPDATETEXT USE WAITFOR WHILE WRITETEXT`.split(/\s+/),
);

/** True when a statement (or a batch without `;`) only reads. Anything unknown counts as a write. */
export function isReadOnlyTsql(sql: string): boolean {
  const code = codeOnly(sql)
    // Join hints: INNER MERGE JOIN, OPTION (MERGE JOIN), OPTION (MERGE UNION).
    .replace(/\bMERGE(?=\s+(JOIN|UNION)\b)/gi, " ")
    // A number can touch the next word: "SELECT 1DROP TABLE t" is two statements.
    .replace(/(?<![\p{L}\p{N}_@#$])(?:0x[0-9a-f]*|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d*)?)/giu, " 0 ");
  const words = (code.match(/[\p{L}_@#][\p{L}\p{N}_@#$]*/gu) ?? []).map((w) => w.toUpperCase());
  return READS.has(words[0] ?? "") && !words.some((w) => REFUSED.has(w));
}

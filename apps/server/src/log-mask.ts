import { homedir } from "node:os";
import type { SqlDialect } from "./sql.ts";

/**
 * What keeps the event log safe to pass on: the values in a query, the values databases quote in
 * their error messages, and anything that looks like a credential are replaced before a line is
 * written. Table and column names stay, since a log without them explains nothing.
 */

export type { SqlDialect };

const MAX_SQL_READ = 100_000;
const MAX_SQL = 4_000;

/** A query on one line with every literal as `?`. Comments go too; LIMIT and OFFSET keep their numbers. */
export function maskSql(sql: string, dialect: SqlDialect = "mysql"): string {
  const s = sql.slice(0, MAX_SQL_READ);
  const n = s.length;
  let out = "";
  let word = "";
  let i = 0;
  /** The position after a quoted text; the end of the input when it is not closed. */
  const quoted = (from: number, quote: string, backslash: boolean) => {
    let j = from + 1;
    while (j < n) {
      if (backslash && s[j] === "\\") j += 2;
      else if (s[j] === quote && s[j + 1] === quote) j += 2;
      else if (s[j] === quote) return j + 1;
      else j++;
    }
    return n;
  };
  while (i < n) {
    const c = s[i]!;
    const next = s[i + 1];
    if (c === "'" || (c === '"' && dialect === "mysql")) {
      i = quoted(i, c, dialect === "mysql" || /^e$/i.test(word));
      out += "?";
      word = "";
    } else if (c === '"' || c === "`") {
      const end = quoted(i, c, false);
      out += s.slice(i, end);
      i = end;
      word = "";
    } else if (dialect === "tsql" && c === "[") {
      const end = quoted(i, "]", false);
      out += s.slice(i, end);
      i = end;
      word = "";
    } else if (dialect === "duckdb" && c === "$" && /^\$(?:[A-Za-z_]\w*)?\$/.test(s.slice(i, i + 64))) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(s.slice(i, i + 64))![0];
      const end = s.indexOf(tag, i + tag.length);
      i = end === -1 ? n : end + tag.length;
      out += "?";
      word = "";
    } else if ((c === "-" && next === "-") || (c === "#" && dialect === "mysql")) {
      const end = s.indexOf("\n", i);
      i = end === -1 ? n : end;
    } else if (c === "/" && next === "*") {
      const end = s.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out += " ";
    } else if (/[\p{L}\p{N}_$@]/u.test(c)) {
      const token = /^(?:\d+(?:\.\d*)?e[+-]?\d+(?![\w$])|\d[\d_]*\.\d*(?![\w$])|[\p{L}\p{N}_$@]+)/iu.exec(s.slice(i, i + 1_000))?.[0] ?? c;
      const number = /^(?:0x[0-9a-f]+|0b[01]+|\d[\d_]*(?:\.\d*)?(?:e[+-]?\d+)?)$/i.test(token);
      // `t.1` is not a number, `.5` is.
      const isPart = out.endsWith(".") && /[\p{L}\p{N}_$`"]\.$/u.test(out);
      if (number && !isPart) out += /^(limit|offset)$/i.test(word) ? token : "?";
      else {
        out += token;
        word = token;
      }
      i += token.length;
    } else {
      // "LIMIT 10, 20" and "LIMIT 10;" keep the word they belong to.
      if (!/[\s,]/.test(c)) word = "";
      out += c;
      i++;
    }
  }
  const flat = out
    .replace(/\s+/g, " ")
    .replace(/\?(?:\s*,\s*\?)+/g, "?, …")
    .replace(/\(\?, …\)(?:\s*,\s*\(\?, …\))+/g, "(?, …), …")
    .trim();
  return flat.length > MAX_SQL ? `${flat.slice(0, MAX_SQL)}… (cut)` : flat;
}

/** Words that come before a quoted name, not a value: "Unknown column 'x' in 'field list'". */
const NAME_BEFORE = /(?:\b(?:column|columns|table|tables|view|key|index|constraint|database|schema|catalog|function|procedure|trigger|field|user|variable|parameter|container|queue|in|reading|engine|collation|charset)|@)\s*$/i;

/** An error message with the values a database quotes back replaced by `?`. */
export function maskMessage(message: string): string {
  return redactSecrets(message)
    // DuckDB shows the query under its message.
    .replace(/\n*LINE \d+:[\s\S]*$/, "")
    .replace(/Duplicate entry '[\s\S]*' for key/g, "Duplicate entry ? for key")
    .replace(/\bvalue: '[\s\S]*' for\b/g, "value: ? for")
    .replace(/\bnear '[\s\S]*' at line/g, "near ? at line")
    .replace(/\b(with value|value) -?\d[\d.]*/gi, "$1 ?")
    .replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`\\]|\\.)*`/g, (text, at: number, all: string) => (NAME_BEFORE.test(all.slice(Math.max(0, at - 40), at)) ? text : "?"));
}

const HOME = homedir();

/** Credentials that can show up in any text, by their shape. */
export function redactSecrets(text: string): string {
  let out = text
    .replace(/#token=[^\s"'&]+/gi, "#token=[hidden]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']*:[^\s/@"']+@/gi, "$1[hidden]@")
    .replace(/\b(Bearer|Basic|SharedKey(?:Lite)?)\s+[A-Za-z0-9+/_.=:~-]{8,}/gi, "$1 [hidden]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[hidden]")
    .replace(/\b(?:sk|pk|gsk|ghp|gho|github_pat|xai|AIza|AKIA|ASIA)[-_]?[A-Za-z0-9_-]{16,}/g, "[hidden]")
    .replace(
      /(["']?\b(?:[\w-]*(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?key|account[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token)|pwd|SharedAccessSignature|sig|authorization)["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&"'}]+)/gi,
      "$1[hidden]",
    );
  // Stack traces and paths name the person's home folder.
  if (HOME.length > 3) out = out.replaceAll(HOME, "~");
  return out;
}

/** The frames of a stack trace. Its first lines repeat the message, unmasked, so they are left out. */
export function stackFrames(stack: string | undefined, limit = 20): string | undefined {
  const frames = (stack ?? "").split("\n").filter((l) => /^\s*at \S/.test(l) || /^[^\s@]*@(?:https?|file|tauri|blob|node):/.test(l));
  if (!frames.length) return undefined;
  return redactSecrets(
    frames
      .slice(0, limit)
      .map((l) => l.trim())
      .join("\n"),
  ).slice(0, 4_000);
}

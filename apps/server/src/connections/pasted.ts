/** Reading connection strings that people paste. */

/**
 * The settings in "Server=db;Uid=app;Pwd=x" (ADO.NET, ODBC, JDBC for SQL Server), by name in lower
 * case without spaces. A value may be in quotes or braces, where a ; is part of it.
 */
export function pairsIn(input: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const m of input.matchAll(/(?:^|;)\s*([a-z][a-z0-9 _-]*?)\s*=\s*("(?:[^"]|"")*"|'(?:[^']|'')*'|\{(?:[^}]|\}\})*\}|[^;]*)/gi)) {
    let value = m[2]!.trim();
    const quote = value[0];
    if (value.length > 1 && (quote === '"' || quote === "'") && value.endsWith(quote)) value = value.slice(1, -1).replaceAll(quote + quote, quote);
    else if (quote === "{" && value.endsWith("}")) value = value.slice(1, -1).replaceAll("}}", "}");
    pairs.set(m[1]!.toLowerCase().replace(/[\s_-]/g, ""), value);
  }
  return pairs;
}

/** The first of these settings that has a value. */
export function firstOf(pairs: Map<string, string>, ...names: string[]): string | undefined {
  for (const name of names) if (pairs.get(name)) return pairs.get(name);
  return undefined;
}

export function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

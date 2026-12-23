import { dialectOf } from "../../../server/src/sql.ts";
import { typeOf } from "../../../server/src/connections/index.ts";
import type { ConnectionKind } from "./api.ts";

/** The schema that a table name without one is looked up in, on engines where a "database" is a schema. */
export function defaultSchema(kind: ConnectionKind | undefined): string | null {
  return typeOf(kind).defaultSchema;
}

/** A table as it is written in a query on this kind of connection. MySQL queries run in the table's database. */
export function tableRef(kind: ConnectionKind | undefined, schema: string, table: string): string {
  const dialect = dialectOf(kind);
  if (dialect === "mysql") return `\`${table}\``;
  const quote = (name: string) => (dialect === "tsql" ? `[${name.replaceAll("]", "]]")}]` : `"${name.replaceAll('"', '""')}"`);
  return schema === defaultSchema(kind) ? quote(table) : `${quote(schema)}.${quote(table)}`;
}

/** A first query on a table: its first 100 rows. */
export function firstRows(kind: ConnectionKind | undefined, schema: string, table: string): string {
  const from = tableRef(kind, schema, table);
  return dialectOf(kind) === "tsql" ? `SELECT TOP (100) *\nFROM ${from};` : `SELECT *\nFROM ${from}\nLIMIT 100;`;
}

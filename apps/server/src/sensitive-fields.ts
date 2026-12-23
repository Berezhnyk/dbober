import { sensitiveByName } from "./sensitive-names.ts";
import type { ConnectionKind, Relations, SensitiveField } from "./types.ts";

/** What the search reads: names and types, never values. Both the services and their guarded versions fit. */
export interface SchemaSource {
  databases(id: string): Promise<string[]>;
  relations(id: string, database: string): Promise<Relations>;
  azureTables(id: string): Promise<string[]>;
  azureColumns(id: string, table: string): Promise<{ name: string; type: string }[]>;
}

/** Each database or Azure table is a call of its own. */
const MAX_PLACES = 30;

/** Fields whose names look like personal or secret data. Views are left out: a rule on their table covers them. */
export async function findSensitive(source: SchemaSource, id: string, kind: ConnectionKind, database?: string): Promise<{ fields: SensitiveField[]; notSearched: number }> {
  const fields: SensitiveField[] = [];
  const check = (db: string, item: string, columns: { name: string; type: string }[]) => {
    for (const c of columns) {
      const hit = sensitiveByName(c.name, c.type);
      if (hit) fields.push({ scope: "field", database: db, item, field: c.name, ...hit });
    }
  };
  const all = kind === "azure-storage" ? await source.azureTables(id) : database ? [database] : await source.databases(id);
  const places = all.slice(0, MAX_PLACES);
  await Promise.all(
    places.map(async (place) => {
      if (kind === "azure-storage") return check("", place, await source.azureColumns(id, place).catch(() => []));
      for (const t of (await source.relations(id, place)).tables) if (t.type === "table") check(place, t.name, t.columns);
    }),
  );
  fields.sort((a, b) => a.database.localeCompare(b.database) || a.item.localeCompare(b.item) || a.field.localeCompare(b.field));
  return { fields, notSearched: all.length - places.length };
}

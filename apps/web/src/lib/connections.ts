import { CONNECTION_KINDS, CONNECTION_TYPES, SECRET, typeOf, type ConnectionType, type FormField, type FormFold, type FormItem, type FormValues } from "../../../server/src/connections/index.ts";
import type { ConnectionKind } from "./api.ts";

export { CONNECTION_TYPES, SECRET, typeOf };
export type * from "../../../server/src/connections/type.ts";

/** The types that match a search, by group, in the picker's order. */
export function searchTypes(query: string): { name: string; types: ConnectionType[] }[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<string, ConnectionType[]>();
  for (const type of CONNECTION_KINDS.map((k) => CONNECTION_TYPES[k])) {
    const text = `${type.label} ${type.hint} ${type.group} ${type.keywords ?? ""}`.toLowerCase();
    if (words.every((w) => text.includes(w))) groups.set(type.group, [...(groups.get(type.group) ?? []), type]);
  }
  const order = ["Databases", "Warehouses and lakes", "Storage"];
  return [...groups].map(([name, types]) => ({ name, types })).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
}

export interface Detected {
  kind: ConnectionKind;
  values: FormValues;
  summary: string;
}

/** Reads a pasted connection string or address. Null when no type knows it. */
export function detectConnection(text: string): Detected | null {
  // As copied from a .env file or from code: DATABASE_URL="mysql://…"
  const input = text
    .trim()
    .replace(/^(?:export\s+)?[A-Z][A-Z0-9_]*=(?=\S)/, "")
    .replace(/^(["'])(.*)\1$/, "$2")
    .trim();
  if (!input) return null;
  for (const kind of CONNECTION_KINDS) {
    const found = CONNECTION_TYPES[kind].form.detect(input);
    if (found) return { kind, ...found };
  }
  return null;
}

/** An address or connection string, rather than words to search for. */
export const looksLikeAddress = (text: string) => /^\s*[a-z][a-z0-9+.:-]*:\/\/|=[^;]*;/i.test(text);

export const isFold = (item: FormItem): item is FormFold => "fold" in item;
export const isField = (item: FormItem): item is FormField => "key" in item;

export function secretField(items: FormItem[], values: FormValues): FormField | undefined {
  return items.filter(isField).find((f) => f.key === SECRET && (!f.show || f.show(values)));
}


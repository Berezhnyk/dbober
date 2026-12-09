import { isMap, isPair, isScalar, isSeq, parseDocument, type Document } from "yaml";

/**
 * Reading and writing the `concepts:` section of a semantic model's YAML for the visual editor.
 * The YAML stays the source of truth: every edit rewrites one concept in place and keeps the rest of
 * the document (comments included) as it was.
 */

export interface ConceptRelationDraft {
  name: string;
  concept: string;
  cardinality: string;
  via: string;
  description: string;
}

export interface ConceptDraft {
  name: string;
  label: string;
  description: string;
  synonyms: string[];
  represented_by: { entity: string; key: string }[];
  attributes: { name: string; entity: string; dimension: string }[];
  hierarchies: { name: string; levels: string[] }[];
  relations: ConceptRelationDraft[];
  values: { field: string; entries: { value: string; meaning: string }[] }[];
  units: { field: string; unit: string }[];
}

export interface EntityInfo {
  name: string;
  source: "sql" | "azure";
  connection: string;
  table: string;
  primaryKey: string;
  dimensions: string[];
  measures: string[];
}

export interface ModelRead {
  ok: boolean;
  error?: string;
  concepts: ConceptDraft[];
  entities: EntityInfo[];
}

export const CARDINALITIES = ["many_to_one", "one_to_many", "one_to_one", "many_to_many"];

/** Concepts and entities as the editor shows them. Tolerates half-written concepts. */
export function readModel(text: string, azureAliases: string[] = []): ModelRead {
  const doc = parseDocument(text);
  if (doc.errors.length) return { ok: false, error: doc.errors[0]!.message.split("\n")[0], concepts: [], entities: [] };
  const root = (doc.toJS() ?? {}) as Record<string, unknown>;
  if (typeof root !== "object" || Array.isArray(root)) return { ok: false, error: "The model must be a YAML mapping.", concepts: [], entities: [] };
  const entities: EntityInfo[] = Object.entries(obj(root.entities)).map(([name, raw]) => {
    const e = obj(raw);
    const connection = str(e.connection);
    const measures = arr(e.measures).map((m) => str(obj(m).name)).filter(Boolean);
    const azure = azureAliases.includes(connection) || arr(e.measures).some((m) => obj(m).agg != null);
    return {
      name,
      source: azure ? "azure" : "sql",
      connection,
      table: str(e.table),
      primaryKey: str(e.primary_key),
      dimensions: arr(e.dimensions).map((d) => str(obj(d).name)).filter(Boolean),
      measures,
    };
  });
  const concepts = Object.entries(obj(root.concepts)).map(([name, raw]) => toDraft(name, obj(raw)));
  return { ok: true, concepts, entities };
}

function toDraft(name: string, c: Record<string, unknown>): ConceptDraft {
  const reps = Array.isArray(c.represented_by) ? c.represented_by : c.represented_by ? [c.represented_by] : [];
  return {
    name,
    label: str(c.label),
    description: str(c.description),
    synonyms: (Array.isArray(c.synonyms) ? c.synonyms : c.synonyms ? [c.synonyms] : []).map(String),
    represented_by: reps.map((r) => (typeof r === "string" ? { entity: r, key: "" } : { entity: str(obj(r).entity), key: str(obj(r).key) })),
    attributes: Object.entries(obj(c.attributes)).map(([an, av]) => {
      const a = typeof av === "string" ? { dimension: av } : obj(av);
      return { name: an, entity: str(a.entity), dimension: str(a.dimension) || an };
    }),
    hierarchies: Object.entries(obj(c.hierarchies)).map(([hn, hv]) => ({ name: hn, levels: arr(hv).map(String) })),
    relations: arr(c.relations).map((r) => {
      const x = obj(r);
      return { name: str(x.name), concept: str(x.concept), cardinality: str(x.cardinality), via: str(x.via), description: str(x.description) };
    }),
    values: Object.entries(obj(c.values)).map(([field, m]) => ({ field, entries: Object.entries(obj(m)).map(([value, meaning]) => ({ value, meaning: str(meaning) })) })),
    units: Object.entries(obj(c.units)).map(([field, unit]) => ({ field, unit: str(unit) })),
  };
}

/** The YAML value of a concept: empty parts left out so the file stays short. */
export function toYamlValue(c: ConceptDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c.label.trim()) out.label = c.label.trim();
  if (c.description.trim()) out.description = c.description.trim();
  const synonyms = c.synonyms.map((s) => s.trim()).filter(Boolean);
  if (synonyms.length) out.synonyms = synonyms;
  const reps = c.represented_by.filter((r) => r.entity).map((r) => (r.key.trim() ? { entity: r.entity, key: r.key.trim() } : { entity: r.entity }));
  out.represented_by = reps;
  const attrs = c.attributes.filter((a) => a.name.trim() && a.dimension);
  if (attrs.length) out.attributes = Object.fromEntries(attrs.map((a) => [a.name.trim(), { ...(a.entity ? { entity: a.entity } : {}), dimension: a.dimension }]));
  const hs = c.hierarchies.filter((h) => h.name.trim() && h.levels.length);
  if (hs.length) out.hierarchies = Object.fromEntries(hs.map((h) => [h.name.trim(), h.levels]));
  const rels = c.relations.filter((r) => r.concept);
  if (rels.length)
    out.relations = rels.map((r) => ({
      name: r.name.trim() || `has_${r.concept}`,
      concept: r.concept,
      ...(r.cardinality ? { cardinality: r.cardinality } : {}),
      ...(r.via.trim() ? { via: r.via.trim() } : {}),
      ...(r.description.trim() ? { description: r.description.trim() } : {}),
    }));
  const values = c.values.filter((v) => v.field && v.entries.some((e) => e.value.trim()));
  if (values.length) out.values = Object.fromEntries(values.map((v) => [v.field, Object.fromEntries(v.entries.filter((e) => e.value.trim()).map((e) => [e.value.trim(), e.meaning.trim()]))]));
  const units = c.units.filter((u) => u.field && u.unit.trim());
  if (units.length) out.units = Object.fromEntries(units.map((u) => [u.field, u.unit.trim()]));
  return out;
}

/**
 * Writes one concept (or removes it with `concept: null`). Renaming updates relations that point at it.
 * Returns the new YAML.
 */
export function writeConcept(text: string, name: string, concept: ConceptDraft | null): string {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error("Fix the YAML first.");
  let concepts = doc.get("concepts", true);
  if (!isMap(concepts)) {
    if (!concept) return text;
    doc.set("concepts", doc.createNode({}));
    concepts = doc.get("concepts", true);
  }
  const map = concepts as NonNullable<ReturnType<Document["createNode"]>> & { items: { key: unknown; value: unknown }[] };
  const index = map.items.findIndex((p) => isPair(p) && isScalar(p.key) && String(p.key.value) === name);

  if (!concept) {
    if (index >= 0) map.items.splice(index, 1);
    renameRelations(doc, name, null);
  } else {
    const node = doc.createNode(toYamlValue(concept));
    flowLeaves(node, 0);
    if (index >= 0) {
      const pair = map.items[index] as { key: unknown; value: unknown };
      if (concept.name !== name) pair.key = doc.createNode(concept.name);
      pair.value = node;
    } else {
      map.items.push(doc.createPair(concept.name, node) as never);
    }
    if (concept.name !== name) renameRelations(doc, name, concept.name);
  }
  return doc.toString({ lineWidth: 0, flowCollectionPadding: true });
}

/** Points relations at a renamed concept, or drops relations to a removed one. */
function renameRelations(doc: Document, from: string, to: string | null) {
  const concepts = doc.get("concepts", true);
  if (!isMap(concepts)) return;
  for (const pair of concepts.items) {
    const c = pair.value;
    if (!isMap(c)) continue;
    const rels = c.get("relations", true);
    if (!isSeq(rels)) continue;
    rels.items = rels.items.filter((r) => {
      if (!isMap(r) || String(r.get("concept")) !== from) return true;
      if (to == null) return false;
      r.set("concept", to);
      return true;
    });
    if (!rels.items.length) c.delete("relations");
  }
}

/** Lists of scalars and small mappings read best on one line, like the rest of the model. */
function flowLeaves(node: unknown, depth: number) {
  if (!node || typeof node !== "object" || !("items" in node)) return;
  const items = (node as { items: unknown[] }).items;
  const valueOf = (it: unknown) => (isPair(it) ? it.value : it);
  const allScalar = items.every((it) => {
    const v = valueOf(it);
    return !v || typeof v !== "object" || !("items" in v);
  });
  if (depth >= 1 && allScalar) (node as { flow?: boolean }).flow = true;
  for (const it of items) flowLeaves(valueOf(it), depth + 1);
}

export function emptyConcept(name: string, entity?: EntityInfo): ConceptDraft {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, " "),
    description: "",
    synonyms: [],
    represented_by: entity ? [{ entity: entity.name, key: entity.source === "azure" ? "RowKey" : entity.primaryKey }] : [],
    attributes: [],
    hierarchies: [],
    relations: [],
    values: [],
    units: [],
  };
}

/** A name not used by another concept: base, base_2, base_3… */
export function freeName(base: string, taken: string[]): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "concept";
  if (!taken.includes(clean)) return clean;
  for (let i = 2; ; i++) if (!taken.includes(`${clean}_${i}`)) return `${clean}_${i}`;
}

export function singular(name: string) {
  return name.endsWith("ies") ? `${name.slice(0, -3)}y` : name.endsWith("s") && !name.endsWith("ss") ? name.slice(0, -1) : name;
}

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string {
  return v == null ? "" : typeof v === "object" ? "" : String(v);
}

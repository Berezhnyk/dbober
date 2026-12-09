import { isMap, parseDocument, type Document } from "yaml";
import type { SemanticEntity } from "./semantic.ts";
import type { ModelProblem, Relations } from "./types.ts";

/**
 * The ontology layer of a semantic model: business concepts (Customer, Order, Sensor), the entities
 * that hold them in each source, how they relate, their synonyms, what coded values mean and their
 * units. It lives in the model YAML under `concepts:` so it is versioned with the rest of the model.
 */
export interface SemanticConcept {
  name: string;
  label?: string;
  description?: string;
  synonyms: string[];
  /** The entities that hold this concept, each with the key that identifies one instance. */
  represented_by: { entity: string; key?: string }[];
  /** Named attributes, each a dimension of one of the concept's entities. */
  attributes: { name: string; entity: string; dimension: string; description?: string }[];
  /** Drill paths over attributes, finest first, e.g. geography: [city, country, region]. */
  hierarchies: { name: string; levels: string[] }[];
  relations: ConceptRelation[];
  /** What coded values mean, per attribute or dimension: values.status.cancelled = "Cancelled before shipping". */
  values: Record<string, Record<string, string>>;
  /** Units per attribute, dimension or measure: units.total = USD. */
  units: Record<string, string>;
}

export interface ConceptRelation {
  name: string;
  concept: string;
  cardinality?: string;
  /** How the link is made, e.g. orders.customer_id = customers.id, or a shared key across sources. */
  via?: string;
  description?: string;
}

export const CARDINALITIES = ["one_to_one", "one_to_many", "many_to_one", "many_to_many"];

type Path = (string | number)[];
type Add = (severity: ModelProblem["severity"], path: Path, message: string) => void;

/** The parts of an entity the ontology checks refer to. */
export interface EntityShape {
  source: "sql" | "azure";
  primary_key?: string;
  dimensions: { name: string }[];
  measures: { name: string }[];
  joins: { entity: string }[];
}

/** Parses and checks the `concepts:` section against the model's entities. */
export function parseConcepts(raw: unknown, entities: Record<string, EntityShape>, add: Add, taken: Set<string>): SemanticConcept[] {
  if (raw == null) return [];
  if (!isObject(raw)) {
    add("error", ["concepts"], "`concepts` must be a mapping of concept name to its definition.");
    return [];
  }
  const concepts: SemanticConcept[] = [];
  const names = new Set(Object.keys(raw));
  const synonymOwner = new Map<string, string>();

  for (const [name, value] of Object.entries(raw)) {
    const base: Path = ["concepts", name];
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) add("warning", base, `Concept name "${name}" should be a simple identifier (letters, digits, _).`);
    if (!isObject(value)) {
      add("error", base, `Concept "${name}" must be a mapping with represented_by and, optionally, synonyms, attributes and relations.`);
      continue;
    }
    for (const key of Object.keys(value)) {
      if (!["label", "description", "synonyms", "represented_by", "attributes", "hierarchies", "relations", "values", "units"].includes(key))
        add("warning", [...base, key], `Unknown key "${key}" is ignored.`);
    }
    const c: SemanticConcept = {
      name,
      label: str(value.label),
      description: str(value.description),
      synonyms: [],
      represented_by: [],
      attributes: [],
      hierarchies: [],
      relations: [],
      values: {},
      units: {},
    };

    // Synonyms: plain words people use for the concept. One word means one concept.
    const synonyms = value.synonyms == null ? [] : Array.isArray(value.synonyms) ? value.synonyms : [value.synonyms];
    synonyms.forEach((s, i) => {
      const word = str(s);
      if (!word) return;
      const key = word.toLowerCase();
      const owner = synonymOwner.get(key);
      if (owner && owner !== name) add("warning", [...base, "synonyms", i], `"${word}" is also a synonym of "${owner}"; the assistant can't tell which one is meant.`);
      else if (names.has(key) && key !== name.toLowerCase()) add("warning", [...base, "synonyms", i], `"${word}" is the name of another concept.`);
      synonymOwner.set(key, name);
      c.synonyms.push(word);
    });

    // Entities that hold the concept.
    const reps = value.represented_by == null ? [] : Array.isArray(value.represented_by) ? value.represented_by : [value.represented_by];
    if (!reps.length) add("warning", base, `Concept "${name}" has no represented_by, so the assistant can't tell where its data is.`);
    reps.forEach((r, i) => {
      const path = [...base, "represented_by", i];
      const rep = typeof r === "string" ? { entity: r } : isObject(r) ? r : null;
      const entity = str(rep?.entity);
      if (!entity) return add("error", path, "Each represented_by entry needs an entity.");
      const shape = entities[entity];
      if (!shape) return add("error", [...path, "entity"], `Entity "${entity}" is not defined in this model.`);
      const key = str(rep?.key) ?? (shape.source === "azure" ? undefined : shape.primary_key);
      c.represented_by.push({ entity, ...(key ? { key } : {}) });
    });
    const repEntities = new Set(c.represented_by.map((r) => r.entity));

    // Attributes: name -> { entity, dimension }.
    if (value.attributes != null) {
      if (!isObject(value.attributes)) add("error", [...base, "attributes"], "`attributes` must be a mapping of attribute name to { entity, dimension }.");
      else
        for (const [an, av] of Object.entries(value.attributes)) {
          const path = [...base, "attributes", an];
          const a = isObject(av) ? av : typeof av === "string" ? { dimension: av } : null;
          if (!a) {
            add("error", path, `Attribute "${an}" must be { entity, dimension }.`);
            continue;
          }
          const entity = str(a.entity) ?? (c.represented_by.length === 1 ? c.represented_by[0]!.entity : undefined);
          const dimension = str(a.dimension) ?? an;
          if (!entity) {
            add("error", path, `Attribute "${an}" needs an entity (the concept has ${c.represented_by.length ? "several" : "no"} entities).`);
            continue;
          }
          const shape = entities[entity];
          if (!shape) add("error", [...path, "entity"], `Entity "${entity}" is not defined in this model.`);
          else {
            if (!repEntities.has(entity)) add("warning", [...path, "entity"], `"${entity}" is not in this concept's represented_by.`);
            if (!shape.dimensions.some((d) => d.name === dimension)) add("error", [...path, "dimension"], `Entity "${entity}" has no dimension "${dimension}".`);
          }
          c.attributes.push({ name: an, entity, dimension, description: str(a.description) });
        }
    }
    const attrNames = new Set(c.attributes.map((a) => a.name));

    // Hierarchies: name -> [attribute, ...], finest first.
    if (value.hierarchies != null) {
      if (!isObject(value.hierarchies)) add("error", [...base, "hierarchies"], "`hierarchies` must be a mapping of name to a list of attributes, finest first.");
      else
        for (const [hn, hv] of Object.entries(value.hierarchies)) {
          const path = [...base, "hierarchies", hn];
          if (!Array.isArray(hv) || hv.length < 2) {
            add("error", path, `Hierarchy "${hn}" must list at least two attributes, finest first, e.g. [city, country].`);
            continue;
          }
          const levels = hv.map((l) => String(l));
          const seen = new Set<string>();
          levels.forEach((l, i) => {
            if (seen.has(l)) add("error", [...path, i], `"${l}" appears twice in hierarchy "${hn}".`);
            seen.add(l);
            if (!attrNames.has(l)) add("error", [...path, i], `"${l}" is not an attribute of "${name}". Define it under attributes first.`);
          });
          c.hierarchies.push({ name: hn, levels });
        }
    }

    // Relations to other concepts.
    const rels = value.relations == null ? [] : Array.isArray(value.relations) ? value.relations : null;
    if (!rels) add("error", [...base, "relations"], "`relations` must be a list.");
    else
      rels.forEach((r, i) => {
        const path = [...base, "relations", i];
        if (!isObject(r)) return add("error", path, "Each relation must be { name, concept, cardinality, via }.");
        const target = str(r.concept);
        const rn = str(r.name) ?? (target ? `has_${target}` : "");
        if (!target) return add("error", [...path, "concept"], "A relation needs the concept it points to.");
        if (!names.has(target)) add("error", [...path, "concept"], `Concept "${target}" is not defined.`);
        const cardinality = str(r.cardinality);
        if (cardinality && !CARDINALITIES.includes(cardinality)) add("warning", [...path, "cardinality"], `Cardinality "${cardinality}" is not one of ${CARDINALITIES.join(", ")}.`);
        c.relations.push({ name: rn, concept: target, cardinality, via: str(r.via), description: str(r.description) });
      });

    // Coded values and units, keyed by attribute, dimension or measure.
    const fieldOf = (key: string) =>
      attrNames.has(key) ||
      c.represented_by.some((rep) => {
        const e = entities[rep.entity];
        return e?.dimensions.some((d) => d.name === key) || e?.measures.some((m) => m.name === key);
      });
    if (value.values != null) {
      if (!isObject(value.values)) add("error", [...base, "values"], "`values` must map an attribute to { value: meaning }.");
      else
        for (const [field, meanings] of Object.entries(value.values)) {
          const path = [...base, "values", field];
          if (!isObject(meanings)) {
            add("error", path, `values.${field} must map each value to its meaning, e.g. { cancelled: Cancelled before shipping }.`);
            continue;
          }
          if (!fieldOf(field)) add("warning", path, `"${field}" is not an attribute, dimension or measure of "${name}".`);
          c.values[field] = Object.fromEntries(Object.entries(meanings).map(([k, v]) => [k, str(v) ?? ""]));
        }
    }
    if (value.units != null) {
      if (!isObject(value.units)) add("error", [...base, "units"], "`units` must map a field to its unit, e.g. { total: USD }.");
      else
        for (const [field, unit] of Object.entries(value.units)) {
          if (!fieldOf(field)) add("warning", [...base, "units", field], `"${field}" is not an attribute, dimension or measure of "${name}".`);
          c.units[field] = str(unit) ?? "";
        }
    }

    if (taken.has(name)) add("error", [...base], `"${name}" is already used by a metric.`);
    concepts.push(c);
  }

  // A relation between SQL entities in the same model should follow a join, or say how with via.
  for (const c of concepts) {
    c.relations.forEach((r, i) => {
      if (r.via) return;
      const target = concepts.find((x) => x.name === r.concept);
      if (!target) return;
      const from = c.represented_by.map((x) => x.entity).filter((e) => entities[e]?.source === "sql");
      const to = target.represented_by.map((x) => x.entity).filter((e) => entities[e]?.source === "sql");
      if (!from.length || !to.length) return;
      const joined = from.some((a) => to.some((b) => entities[a]?.joins.some((j) => j.entity === b) || entities[b]?.joins.some((j) => j.entity === a)));
      if (!joined) add("warning", ["concepts", c.name, "relations", i], `No join links ${c.name} and ${r.concept}; add a join to the entities or say how in via.`);
    });
  }
  return concepts;
}

/** One line per concept, for the assistant's prompt. */
export function conceptSummary(concepts: SemanticConcept[]): string {
  return concepts
    .map((c) => {
      const parts = [`- ${c.label ?? c.name} (${c.name})`];
      if (c.synonyms.length) parts.push(`also called ${c.synonyms.join(", ")}`);
      if (c.represented_by.length) parts.push(`in ${c.represented_by.map((r) => `${r.entity}${r.key ? ` by ${r.key}` : ""}`).join(" and ")}`);
      if (c.relations.length) parts.push(`relations: ${c.relations.map((r) => `${r.name} -> ${r.concept}${r.cardinality ? ` (${r.cardinality})` : ""}`).join(", ")}`);
      return parts.join("; ");
    })
    .join("\n");
}

/** Concept names, labels and synonyms, for matching words in a question. */
export function conceptTerms(concepts: SemanticConcept[]): Map<string, string> {
  const terms = new Map<string, string>();
  for (const c of concepts) {
    for (const t of [c.name, c.label, ...c.synonyms]) if (t) terms.set(t.toLowerCase(), c.name);
  }
  return terms;
}

/** The concepts a question mentions, by name, label or synonym (whole words, simple plurals). */
export function conceptsIn(text: string, concepts: SemanticConcept[]): SemanticConcept[] {
  const words = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}_ ]+/gu, " ")} `;
  const hit = new Set<string>();
  for (const [term, name] of conceptTerms(concepts)) {
    const t = term.replace(/_/g, " ");
    if (words.includes(` ${t} `) || words.includes(` ${t}s `) || words.includes(` ${t}es `)) hit.add(name);
  }
  return concepts.filter((c) => hit.has(c.name));
}

/**
 * Adds a concept per entity that no concept represents yet: relations from joins, values from
 * MySQL ENUM columns. Keeps the rest of the YAML (comments included) as it is.
 */
export function draftConcepts(
  yaml: string,
  entities: Record<string, SemanticEntity>,
  existing: SemanticConcept[],
  enums: (entity: string, column: string) => string[] | undefined = () => undefined,
): string {
  const doc = parseDocument(yaml);
  const covered = new Set(existing.flatMap((c) => c.represented_by.map((r) => r.entity)));
  const nameOf = new Map<string, string>();
  const used = new Set(existing.map((c) => c.name));
  for (const e of Object.keys(entities)) {
    const existingConcept = existing.find((c) => c.represented_by.some((r) => r.entity === e));
    if (existingConcept) {
      nameOf.set(e, existingConcept.name);
      continue;
    }
    let n = pascal(singular(e));
    if (used.has(n)) n = pascal(e);
    used.add(n);
    nameOf.set(e, n);
  }

  const added: [string, Record<string, unknown>][] = [];
  for (const [e, shape] of Object.entries(entities)) {
    if (covered.has(e)) continue;
    const name = nameOf.get(e)!;
    const concept: Record<string, unknown> = {
      label: title(name),
      description: `TODO: what one ${title(name).toLowerCase()} is`,
      synonyms: [],
      represented_by: [{ entity: e, ...(shape.source === "azure" ? { key: "RowKey" } : shape.primary_key ? { key: shape.primary_key } : {}) }],
    };
    const relations = shape.joins
      .filter((j) => nameOf.has(j.entity))
      .map((j) => ({ name: `has_${snake(nameOf.get(j.entity)!)}`, concept: nameOf.get(j.entity), cardinality: j.type ?? "many_to_one", via: j.on }));
    if (relations.length) concept.relations = relations;
    const values: Record<string, Record<string, string>> = {};
    for (const d of shape.dimensions) {
      const options = enums(e, d.column ?? d.name);
      if (options?.length) values[d.name] = Object.fromEntries(options.map((o) => [o, "TODO: what this value means"]));
    }
    if (Object.keys(values).length) concept.values = values;
    added.push([name, concept]);
  }
  if (!added.length) return yaml;

  if (!isMap(doc.get("concepts", true))) doc.set("concepts", doc.createNode({}));
  for (const [name, concept] of added) doc.setIn(["concepts", name], doc.createNode(concept, { flow: false }));
  flowLeaves(doc);
  return doc.toString({ lineWidth: 0, flowCollectionPadding: true });
}

/** order_items -> OrderItems; names of concepts read like types. */
function pascal(name: string) {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");
}

/** OrderItem -> order_item. */
function snake(name: string) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** Short lists and mappings of scalars read best on one line, like the rest of the model. */
function flowLeaves(doc: Document) {
  const concepts = doc.get("concepts", true);
  if (!isMap(concepts)) return;
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || !("items" in node)) return;
    const items = (node as { items: unknown[] }).items;
    const scalars = items.every((it) => {
      const v = it && typeof it === "object" && "value" in it ? (it as { value: unknown }).value : it;
      return !v || typeof v !== "object" || !("items" in v);
    });
    if (depth >= 2 && scalars) (node as { flow?: boolean }).flow = true;
    for (const it of items) {
      const v = it && typeof it === "object" && "value" in it ? (it as { value: unknown }).value : it;
      visit(v, depth + 1);
    }
  };
  for (const pair of concepts.items) visit(pair.value, 1);
}

/** Values of MySQL ENUM columns, from a schema read. */
export function enumValues(relations: Relations[], table: string, column: string): string[] | undefined {
  for (const r of relations) {
    const t = r.tables.find((x) => x.name.toLowerCase() === table.toLowerCase());
    const c = t?.columns.find((x) => x.name.toLowerCase() === column.toLowerCase());
    const m = c?.type.match(/^enum\((.*)\)$/i);
    if (m) return [...m[1]!.matchAll(/'((?:[^']|'')*)'/g)].map((x) => x[1]!.replace(/''/g, "'"));
  }
  return undefined;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}
function singular(name: string) {
  return name.endsWith("ies") ? `${name.slice(0, -3)}y` : name.endsWith("s") && !name.endsWith("ss") ? name.slice(0, -1) : name;
}
function title(name: string) {
  const s = snake(name).replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}


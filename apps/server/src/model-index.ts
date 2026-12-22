import { conceptsIn, conceptSummary, type SemanticConcept } from "./ontology.ts";
import type { SemanticEntity, SemanticModel } from "./semantic.ts";

/**
 * How the assistant sees a model too large to read whole: an index with one line per entity, and a
 * search over names, descriptions, columns and synonyms. It then reads the entities it needs.
 */

/** Models longer than this (characters of YAML, about 6,000 tokens) are given as an index. */
export const LARGE_MODEL_CHARS = 24_000;
/** The longest index of entities put in the instructions, and the longest list of each other section. */
const MAX_INDEX_CHARS = 40_000;
const MAX_SECTION_CHARS = 16_000;

export const isLargeModel = (yaml: string) => yaml.length > LARGE_MODEL_CHARS;

const short = (text: string | undefined, max: number) => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (!t || /^TODO\b/.test(t)) return "";
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

function entityLine(name: string, e: SemanticEntity, detail: boolean): string {
  const where = `${e.connection}: ${e.source === "azure" ? "Azure table " : ""}${e.table}`;
  if (!detail) return `- ${name} (${where})`;
  const about = short(e.description, 140);
  const joins = [...new Set(e.joins.map((j) => j.entity))];
  return `- ${name} (${where})${about ? `: ${about}` : ""}${joins.length ? ` [joins ${joins.join(", ")}]` : ""}`;
}

/** The first of these texts that fits, or the last one cut at a line with a note on what is missing. */
function fit(max: number, note: (left: number) => string, ...variants: string[][]): string {
  for (const lines of variants) {
    const text = lines.join("\n");
    if (text.length <= max) return text;
  }
  const lines = variants.at(-1)!;
  let size = 0;
  let n = 0;
  while (n < lines.length && size + lines[n]!.length + 1 <= max) size += lines[n++]!.length + 1;
  return [...lines.slice(0, n), note(lines.length - n)].join("\n");
}

export function modelIndex(model: SemanticModel): string {
  const more = (what: string) => (left: number) => `… and ${left} more ${what}. Find them with search_semantic_model.`;
  const entities = Object.entries(model.entities);
  const parts = [
    `Entities (${entities.length}):\n${fit(
      MAX_INDEX_CHARS,
      more("entities"),
      entities.map(([n, e]) => entityLine(n, e, true)),
      entities.map(([n, e]) => entityLine(n, e, false)),
    )}`,
  ];
  if (model.description && short(model.description, 1000)) parts.unshift(short(model.description, 1000));
  if (model.metrics.length)
    parts.push(
      `Metrics (${model.metrics.length}):\n${fit(
        MAX_SECTION_CHARS,
        more("metrics"),
        model.metrics.map((m) => `- ${m.name} = ${m.sql.replace(/\s+/g, " ")}${m.format ? ` (${m.format})` : ""}${short(m.description, 200) ? `: ${short(m.description, 200)}` : ""}`),
        model.metrics.map((m) => `- ${m.name}`),
      )}`,
    );
  if (model.glossary.length)
    parts.push(
      `Glossary (${model.glossary.length}):\n${fit(
        MAX_SECTION_CHARS,
        more("terms"),
        model.glossary.map((g) => `- ${g.term}: ${g.definition.replace(/\s+/g, " ")}`),
        model.glossary.map((g) => `- ${g.term}`),
      )}`,
    );
  if (model.concepts.length)
    parts.push(
      `Concepts (${model.concepts.length}):\n${fit(
        MAX_SECTION_CHARS,
        more("concepts"),
        conceptSummary(model.concepts).split("\n"),
        model.concepts.map((c) => `- ${c.name}${c.synonyms.length ? ` (also ${c.synonyms.join(", ")})` : ""}`),
      )}`,
    );
  return parts.join("\n\n");
}

export interface ModelHit {
  /** A reference get_semantic_model takes, e.g. entities.orders. */
  ref: string;
  score: number;
  about: string;
  /** Dimensions and measures whose name or description matches. */
  fields: string[];
}

const STOP = new Set(
  "a an and are as at be by can could did do does for from had has have how i in is it its last list many me most much my of on or our per please show that the their them there these this to total was we were what when where which who why will with you your number compare between over than then".split(" "),
);

/** Words of a text, lower case, camelCase and snake_case split, simple plurals folded. */
function words(text: string): string[] {
  return text
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** The parts of a model that match a question or some words, best first. */
export function searchModel(model: SemanticModel, query: string, limit = 12): ModelHit[] {
  const wanted = [...new Set(words(query))].filter((w) => w.length > 1 && !STOP.has(w));
  const concepts = conceptsIn(query, model.concepts);
  const viaConcept = new Map<string, SemanticConcept>();
  for (const c of concepts) for (const r of c.represented_by) viaConcept.set(r.entity, c);
  if (!wanted.length && !concepts.length) return [];

  const matched = (text: string | undefined) => {
    const have = new Set(words(text ?? ""));
    return wanted.filter((w) => have.has(w));
  };
  const hits: ModelHit[] = [];
  const add = (ref: string, about: string, texts: [string | undefined, number][], fields: { name: string; description?: string }[] = [], bonus = 0) => {
    // Each word counts once, where it matters most.
    const best = new Map<string, number>();
    const count = (text: string | undefined, weight: number) => {
      const m = matched(text);
      for (const w of m) best.set(w, Math.max(best.get(w) ?? 0, weight));
      return m.length > 0;
    };
    for (const [text, weight] of texts) count(text, weight);
    const names = fields.filter((f) => [count(f.name, 2), count(f.description, 1)].some(Boolean)).map((f) => f.name);
    const score = [...best.values()].reduce((a, b) => a + b, bonus);
    if (score) hits.push({ ref, score, about, fields: names.slice(0, 8) });
  };

  for (const [name, e] of Object.entries(model.entities)) {
    const concept = viaConcept.get(name);
    add(
      `entities.${name}`,
      short(e.description, 140),
      [
        [name, 4],
        [e.table, 4],
        [e.description, 2],
      ],
      [...e.measures, ...e.dimensions],
      concept ? 5 : 0,
    );
  }
  for (const m of model.metrics) add(`metrics.${m.name}`, short(m.description, 140) || m.sql, [[m.name, 4], [m.description, 2]]);
  for (const g of model.glossary) add(`glossary.${g.term}`, short(g.definition, 140), [[g.term, 4], [g.definition, 1]]);
  for (const c of model.concepts) add(`concepts.${c.name}`, short(c.description, 140), [[c.name, 4], [c.label, 4], [c.synonyms.join(" "), 4], [c.description, 1]]);
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export const hitLine = (h: ModelHit) => `- ${h.ref}${h.about ? `: ${h.about}` : ""}${h.fields.length ? ` [${h.fields.join(", ")}]` : ""}`;

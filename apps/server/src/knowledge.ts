import { DbError } from "./mysql.ts";
import { conceptsIn } from "./ontology.ts";
import type { ProjectService } from "./projects.ts";
import { normalizeQuery, ReportSpecError } from "./reports.ts";
import type { SemanticModel } from "./semantic.ts";
import type { Store } from "./store.ts";
import type { KnowledgeHit, KnowledgeInput, KnowledgeItem, KnowledgeKind, Project, Report, ReportQuery } from "./types.ts";

export const KNOWLEDGE_KINDS: KnowledgeKind[] = ["rule", "definition", "caveat", "query", "note"];
const STATUSES = ["draft", "approved", "archived"] as const;
const MAX_BODY = 20_000;

const STOPWORDS = new Set(
  "a an the and or of to in on for by with from at as is are was were be been it its this that these those what which who how many much me my our we you your i do does did show give list tell about per vs than over under into all any each".split(
    " ",
  ),
);

/** What a report cites from the knowledge library, and whether any of it changed since. */
export interface ReportKnowledge {
  items: KnowledgeItem[];
  /** Widget id -> true when its query is exactly its verified query. */
  verified: Record<string, boolean>;
  /** Items cited by the report that changed or were archived after the report was saved. */
  stale: string[];
}

/**
 * The knowledge layer of a project: reviewed rules, definitions, caveats, verified queries and notes.
 * Only approved items reach conversations. Search is SQLite FTS5 over titles, bodies, tags and the
 * concepts (with their synonyms) each item is linked to.
 */
export class KnowledgeService {
  private readonly store: Store;
  private readonly projects: ProjectService;

  constructor(store: Store, projects: ProjectService) {
    this.store = store;
    this.projects = projects;
  }

  /** Checks an item from the API or the assistant. Concepts and entities must exist in the latest valid model. */
  normalize(project: Project, raw: unknown, fallback?: KnowledgeItem): KnowledgeInput {
    const b = (raw ?? {}) as Record<string, unknown>;
    const errors: string[] = [];
    const pick = <T>(key: string, def: T): unknown => (key in b ? b[key] : def);

    const kind = String(pick("kind", fallback?.kind ?? "note")) as KnowledgeKind;
    if (!KNOWLEDGE_KINDS.includes(kind)) errors.push(`kind must be one of ${KNOWLEDGE_KINDS.join(", ")}.`);
    const title = String(pick("title", fallback?.title ?? "") ?? "").trim();
    if (!title) errors.push("title is required.");
    else if (title.length > 200) errors.push("title must be 200 characters or fewer.");
    const body = String(pick("body", fallback?.body ?? "") ?? "");
    if (body.length > MAX_BODY) errors.push(`body must be ${MAX_BODY.toLocaleString("en")} characters or fewer.`);
    const status = String(pick("status", fallback?.status ?? "draft")) as KnowledgeInput["status"];
    if (!STATUSES.includes(status as (typeof STATUSES)[number])) errors.push(`status must be one of ${STATUSES.join(", ")}.`);
    const tags = list(pick("tags", fallback?.tags ?? [])).map((t) => t.toLowerCase());
    const concepts = list(pick("concepts", fallback?.concepts ?? []));
    const entities = list(pick("entities", fallback?.entities ?? []));
    const model = this.projects.latestModel(project);
    if (concepts.length || entities.length) {
      if (!model) errors.push("The project has no valid semantic model, so items can't link to concepts or entities yet.");
      else {
        const unknownConcepts = concepts.filter((c) => !model.concepts.some((x) => x.name === c));
        if (unknownConcepts.length) errors.push(`Unknown concept(s): ${unknownConcepts.join(", ")}. Use one of: ${model.concepts.map((c) => c.name).join(", ") || "(none defined)"}.`);
        const unknownEntities = entities.filter((e) => !model.entities[e]);
        if (unknownEntities.length) errors.push(`Unknown entit${unknownEntities.length > 1 ? "ies" : "y"}: ${unknownEntities.join(", ")}.`);
      }
    }
    const pinned = Boolean(pick("pinned", fallback?.pinned ?? false));

    let query: ReportQuery | undefined;
    let params: KnowledgeInput["params"];
    const rawQuery = pick("query", fallback?.query);
    if (kind === "query") {
      if (!rawQuery) errors.push("A verified query needs its query.");
      else
        try {
          ({ query, params } = normalizeQuery(rawQuery, this.projects.specConnections(project), pick("params", fallback?.params)));
        } catch (error) {
          if (error instanceof ReportSpecError) errors.push(error.message.replace(/^The query has problems:\n- /, "").replace(/\n- /g, " "));
          else throw error;
        }
    }

    let enforce: KnowledgeInput["enforce"];
    const rawEnforce = pick("enforce", fallback?.enforce);
    if (kind === "rule" && rawEnforce && typeof rawEnforce === "object") {
      const e = rawEnforce as Record<string, unknown>;
      const contains = String(e.contains ?? "").trim();
      const on = list(e.entities);
      if (contains || on.length) {
        if (!contains) errors.push("enforce.contains is required: the text a query must include, e.g. a filter.");
        if (!on.length) errors.push("enforce.entities is required: the entities whose queries must include it.");
        else if (model) {
          const unknown = on.filter((x) => !model.entities[x]);
          if (unknown.length) errors.push(`enforce.entities: unknown ${unknown.join(", ")}.`);
        }
        const when = String(e.when ?? "").trim();
        if (contains && on.length) enforce = { entities: on, contains, ...(when ? { when } : {}) };
      }
    }

    if (errors.length) throw new DbError(`The knowledge item has problems:\n- ${errors.join("\n- ")}`, { status: 400, code: "invalid_knowledge" });
    return {
      kind,
      title,
      body,
      tags,
      concepts,
      entities,
      status,
      pinned: pinned && kind !== "query",
      ...(query ? { query } : {}),
      ...(params?.length ? { params } : {}),
      ...(enforce ? { enforce } : {}),
    };
  }

  create(project: Project, raw: unknown, meta: { author: "person" | "assistant"; sessionId?: string | null; note?: string }): KnowledgeItem {
    const input = this.normalize(project, raw);
    return this.store.createKnowledge(project.id, input, { ...meta, terms: this.terms(project, input) });
  }

  update(project: Project, id: string, raw: unknown, note = ""): KnowledgeItem {
    const current = this.item(project, id);
    const input = this.normalize(project, raw, current);
    return this.store.updateKnowledge(id, input, note, this.terms(project, input))!;
  }

  item(project: Project, id: string): KnowledgeItem {
    const item = this.store.getKnowledge(id);
    if (!item || item.projectId !== project.id) throw new DbError("Knowledge item not found", { status: 404, code: "not_found" });
    return item;
  }

  /** Words search should match besides the item's own: its concepts' labels and synonyms. */
  private terms(project: Project, input: Pick<KnowledgeInput, "concepts" | "entities">, model = this.projects.latestModel(project)): string {
    if (!model) return "";
    const linked = model.concepts.filter((c) => input.concepts?.includes(c.name) || c.represented_by.some((r) => input.entities?.includes(r.entity)));
    return linked.flatMap((c) => [c.name, c.label ?? "", ...c.synonyms]).join(" ");
  }

  /** Re-indexes every item, e.g. after the model's synonyms changed. */
  reindex(project: Project) {
    const model = this.projects.latestModel(project);
    for (const item of this.store.listKnowledge(project.id)) this.store.indexKnowledge(item, this.terms(project, item, model));
  }

  /** Approved items matching free text, best first. Concepts the text mentions (by synonym too) widen the search. */
  search(project: Project, text: string, options: { limit?: number; includeDrafts?: boolean; kind?: string } = {}): KnowledgeHit[] {
    const model = this.projects.latestModel(project);
    const match = ftsQuery(text, model);
    if (!match) return [];
    const hits = this.store.searchKnowledge(project.id, match, { limit: (options.limit ?? 8) * 2, status: options.includeDrafts ? undefined : "approved" });
    return hits.filter((h) => (!options.kind || h.item.kind === options.kind) && h.item.status !== "archived").slice(0, options.limit ?? 8);
  }

  /** Approved items that go into every conversation. */
  pinned(project: Project): KnowledgeItem[] {
    return this.store.listKnowledge(project.id, { status: "approved" }).filter((i) => i.pinned);
  }

  /**
   * Context for one question: the concepts it mentions and the knowledge that matches it,
   * as Markdown with links the chat turns into chips.
   */
  contextFor(project: Project, question: string): string {
    const model = this.projects.latestModel(project);
    const pinnedIds = new Set(this.pinned(project).map((i) => i.id));
    const hits = this.search(project, question, { limit: 5 }).filter((h) => !pinnedIds.has(h.item.id));
    const parts: string[] = [];
    const mentioned = model ? conceptsIn(question, model.concepts) : [];
    if (mentioned.length) {
      parts.push(
        `Concepts in this question: ${mentioned
          .map((c) => `${c.name} (${c.represented_by.map((r) => r.entity).join(", ") || "no entity"}${Object.keys(c.values).length ? `; coded values: ${Object.keys(c.values).join(", ")}` : ""})`)
          .join("; ")}. See get_ontology for details.`,
      );
    }
    if (hits.length) {
      parts.push("Knowledge that may apply (approved by the team; follow it and cite what you use):");
      for (const h of hits) parts.push(`- ${formatItem(h.item)}`);
    }
    return parts.join("\n");
  }

  /** Approved rules whose check a query misses. */
  ruleWarnings(project: Project, query: ReportQuery): string[] {
    const model = this.projects.latestModel(project);
    if (!model) return [];
    const text = normalizeText([query.sql, query.filter].filter(Boolean).join(" "));
    const warnings: string[] = [];
    for (const rule of this.store.listKnowledge(project.id, { status: "approved", kind: "rule" })) {
      if (!rule.enforce) continue;
      const touches = rule.enforce.entities.some((name) => {
        const e = model.entities[name];
        if (!e || e.connection !== query.connection) return false;
        if (e.source === "azure") return query.table === e.table;
        const table = e.table.split(".").pop()!.replace(/`/g, "").toLowerCase();
        return new RegExp(`(^|[^a-z0-9_])${table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9_]|$)`).test(text);
      });
      const applies = !rule.enforce.when || text.includes(normalizeText(rule.enforce.when));
      if (touches && applies && !text.includes(normalizeText(rule.enforce.contains)))
        warnings.push(
          `Rule "${rule.title}" (${rule.id}) says queries on ${rule.enforce.entities.join(", ")}${rule.enforce.when ? ` that use ${rule.enforce.when}` : ""} should include: ${rule.enforce.contains}`,
        );
    }
    return warnings;
  }

  /** Reports that cite an item. */
  citedBy(project: Project, id: string): { id: string; title: string }[] {
    return this.store
      .listReports(project.id)
      .filter((r) => r.spec.widgets.some((w) => w.basedOn?.includes(id) || w.verifiedQuery === id))
      .map((r) => ({ id: r.id, title: r.spec.title }));
  }

  reportKnowledge(report: Report): ReportKnowledge {
    const ids = new Set(report.spec.widgets.flatMap((w) => [...(w.basedOn ?? []), ...(w.verifiedQuery ? [w.verifiedQuery] : [])]));
    const items = [...ids].map((id) => this.store.getKnowledge(id)).filter((i): i is KnowledgeItem => Boolean(i && i.projectId === report.projectId));
    const verified: Record<string, boolean> = {};
    for (const w of report.spec.widgets) {
      if (!w.verifiedQuery) continue;
      const item = items.find((i) => i.id === w.verifiedQuery);
      verified[w.id] = Boolean(item && item.status === "approved" && item.query && sameQuery(item.query, w.query));
    }
    const stale = items.filter((i) => i.updatedAt > report.updatedAt || i.status === "archived").map((i) => i.id);
    return { items, verified, stale };
  }
}

/** One item as the assistant sees it: a Markdown link the chat turns into a chip, then the content. */
export function formatItem(item: KnowledgeItem): string {
  const head = `[${item.title}](#knowledge/${item.id}) (${item.kind}${item.pinned ? ", pinned" : ""})`;
  const body = item.body.trim().replace(/\s+/g, " ").slice(0, 600);
  const query = item.query ? ` Query: ${JSON.stringify(item.query)}${item.params?.length ? ` with params ${JSON.stringify(item.params)}` : ""}` : "";
  const enforce = item.enforce ? ` Queries on ${item.enforce.entities.join(", ")}${item.enforce.when ? ` that use ${item.enforce.when}` : ""} must include: ${item.enforce.contains}` : "";
  return `${head}: ${body}${query}${enforce}`;
}

/** Turns a question into an FTS5 query: its words as prefixes, OR-ed, plus the concepts it names. */
export function ftsQuery(text: string, model?: SemanticModel | null): string {
  const words = text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
  const terms = new Set(words.map((w) => `"${w}"*`));
  if (model) for (const c of conceptsIn(text, model.concepts)) terms.add(`"${c.name.toLowerCase()}"`);
  return [...terms].slice(0, 32).join(" OR ");
}

function sameQuery(a: ReportQuery, b: ReportQuery | undefined): boolean {
  if (!b) return false;
  const clean = (q: ReportQuery) => JSON.stringify(Object.fromEntries(Object.entries(q).filter(([, v]) => v != null && v !== "").sort(([x], [y]) => x.localeCompare(y))));
  return clean(a) === clean(b);
}

function normalizeText(s: string) {
  return s
    .toLowerCase()
    .replace(/[`"]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([,()=<>])\s*/g, "$1")
    .trim();
}

function list(v: unknown): string[] {
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  return Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim()).filter(Boolean))] : [];
}

import { isMap, isPair, isScalar, isSeq, LineCounter, parseDocument, stringify, type Document, type YAMLMap, type YAMLSeq } from "yaml";

/**
 * Working on parts of a semantic model's YAML: finding entities, concepts, metrics and glossary terms
 * in the text, reading some of them, and changing some of them while every other line stays as it was.
 * Used by the assistant's tools and by the model editor's outline, so it depends on nothing but yaml.
 */

export const SECTIONS = ["entities", "metrics", "glossary", "concepts"] as const;
export type ModelSection = (typeof SECTIONS)[number];

export interface ModelItem {
  section: ModelSection;
  name: string;
  /** First and last line in the text, 1-based and inclusive. */
  from: number;
  to: number;
}

export interface ModelChange {
  section: ModelSection | "model";
  name: string;
  kind: "added" | "changed" | "removed";
  before: string;
  after: string;
}

/** A change that can't be applied, with a message for whoever asked for it. */
export class ModelEditError extends Error {}

/** Entities and concepts are mappings by name; metrics and glossary terms are lists of named entries. */
const LIST_KEY: Partial<Record<ModelSection, string>> = { metrics: "name", glossary: "term" };
/** Top-level texts that can be changed along with the sections. */
const HEADER_KEYS = ["name", "description"];

interface Item extends ModelItem {
  /** Column the item starts at (its key, or its dash). */
  indent: number;
  /** Index in the section. */
  index: number;
}

interface Section {
  from: number;
  to: number;
  /** Written one item per line or more; a flow section ({...} or [...]) can't be edited by line. */
  block: boolean;
  items: Item[];
}

interface Parsed {
  doc: Document;
  root: Record<string, unknown>;
  lines: string[];
  sections: Partial<Record<ModelSection, Section>>;
  /** Lines of the other top-level keys. */
  keys: Map<string, { from: number; to: number }>;
}

function parse(yaml: string, what: string): Parsed {
  const text = yaml.replace(/\r\n/g, "\n");
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, prettyErrors: false });
  const error = doc.errors[0];
  if (error) throw new ModelEditError(`${what} is not valid YAML${error.linePos ? ` (line ${error.linePos[0].line})` : ""}: ${error.message.split("\n")[0]}`);
  const root = (doc.toJS() ?? {}) as Record<string, unknown>;
  if (typeof root !== "object" || Array.isArray(root)) throw new ModelEditError(`${what} must be a YAML mapping.`);

  const lines = text.split("\n");
  const sections: Parsed["sections"] = {};
  const keys: Parsed["keys"] = new Map();
  const lineOf = (offset: number) => lc.linePos(offset).line;
  /** The last line a node writes to, without the blank lines and comments after it. */
  const endLine = (start: number, ...ranges: ([number, number, number] | null | undefined)[]) => {
    let end = Math.max(start, ...ranges.map((r) => (r ? r[1] : 0)));
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    let line = lineOf(Math.max(start, end - 1));
    const first = lineOf(start);
    while (line > first && /^\s*(#.*)?$/.test(lines[line - 1]!)) line--;
    return line;
  };

  if (isMap(doc.contents)) {
    for (const pair of doc.contents.items) {
      if (!isScalar(pair.key) || !pair.key.range) continue;
      const key = String(pair.key.value);
      const start = pair.key.range[0];
      const value = pair.value as { range?: [number, number, number] | null } | null;
      const span = { from: lineOf(start), to: endLine(start, pair.key.range, value?.range) };
      if (!(SECTIONS as readonly string[]).includes(key)) {
        keys.set(key, span);
        continue;
      }
      const name = key as ModelSection;
      const collection = isMap(value) || isSeq(value) ? (value as YAMLMap | YAMLSeq) : null;
      const items: Item[] = [];
      let block = !doc.contents.flow && (!collection || !collection.flow);
      collection?.items.forEach((it, index) => {
        const label = LIST_KEY[name] ? (isMap(it) ? it.get(LIST_KEY[name]!) : undefined) : isPair(it) && isScalar(it.key) ? it.key.value : undefined;
        const first = isPair(it) ? (it.key as { range?: [number, number, number] }).range : (it as { range?: [number, number, number] }).range;
        if (!first) return;
        const last = isPair(it) ? (it.value as { range?: [number, number, number] } | null)?.range : undefined;
        const from = lineOf(first[0]);
        const indent = lines[from - 1]!.search(/\S/);
        // Items must start their own line for line edits.
        const lead = lines[from - 1]!.slice(0, lc.linePos(first[0]).col - 1);
        if (!(LIST_KEY[name] ? /^\s*-\s*$/ : /^\s*$/).test(lead)) block = false;
        if (label != null) items.push({ section: name, name: String(label), from, to: endLine(first[0], first, last), indent, index });
      });
      sections[name] = { ...span, block, items };
    }
  }
  return { doc, root, lines, sections, keys };
}

/** Where every entity, metric, glossary term and concept is, in the order of the text. Null while the YAML can't be read. */
export function modelOutline(yaml: string): ModelItem[] | null {
  try {
    return SECTIONS.flatMap((s) => parse(yaml, "The model").sections[s]?.items ?? []).map(({ section, name, from, to }) => ({ section, name, from, to }));
  } catch {
    return null;
  }
}

/**
 * Items by reference: "entities.orders", a bare name ("orders", an entity before a concept, metric or
 * term), or a whole section ("metrics"). Unknown references are listed in `missing`.
 */
export function findItems<T extends { section: ModelSection; name: string }>(items: T[], refs: string[]): { found: T[]; missing: string[] } {
  const found = new Set<T>();
  const missing: string[] = [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  for (const raw of refs) {
    const ref = raw.trim();
    const dot = ref.indexOf(".");
    const section = (SECTIONS as readonly string[]).includes(ref.slice(0, dot)) ? ref.slice(0, dot) : null;
    const byName = section
      ? items.find((i) => i.section === section && same(i.name, ref.slice(dot + 1).trim()))
      : (["entities", "concepts", "metrics", "glossary"] as const).map((s) => items.find((i) => i.section === s && same(i.name, ref))).find(Boolean);
    if (byName) found.add(byName);
    else if ((SECTIONS as readonly string[]).includes(ref)) items.filter((i) => i.section === ref).forEach((i) => found.add(i));
    else missing.push(ref);
  }
  return { found: [...found], missing };
}

const dedent = (lines: string[], indent: number) => lines.map((l) => (/^\s*$/.test(l.slice(0, indent)) ? l.slice(indent) : l.trimStart()));
const shift = (text: string, indent: number) => text.split("\n").map((l) => (l ? " ".repeat(indent) + l : l));

/** An item's own YAML, starting at column 0. */
function itemText(p: Parsed, item: Item): string {
  if (p.sections[item.section]!.block) return dedent(p.lines.slice(item.from - 1, item.to), item.indent).join("\n");
  const value = LIST_KEY[item.section] ? (p.root[item.section] as unknown[])[item.index] : (p.root[item.section] as Record<string, unknown>)[item.name];
  return stringify(LIST_KEY[item.section] ? [value] : { [item.name]: value }, { lineWidth: 0 }).trimEnd();
}

/** The YAML of some items, under their section keys, comments included. */
export function pickParts(yaml: string, refs: string[]): { yaml: string; missing: string[] } {
  const p = parse(yaml, "The model");
  const { found, missing } = findItems(
    SECTIONS.flatMap((s) => p.sections[s]?.items ?? []),
    refs,
  );
  const out: string[] = [];
  for (const s of SECTIONS) {
    const items = found.filter((i) => i.section === s);
    if (items.length) out.push(`${s}:`, ...items.flatMap((i) => shift(itemText(p, i), 2)));
  }
  return { yaml: out.join("\n"), missing };
}

/**
 * Changes parts of a model. `fragment` is a partial model: every entity, concept, metric and glossary
 * term in it replaces the one with the same name, or is added. `remove` names items to take out.
 */
export function editParts(yaml: string, fragment: string, remove: string[] = []): { yaml: string; changes: ModelChange[] } {
  const base = parse(yaml, "The model");
  const frag = parse(fragment, "The change");
  for (const key of Object.keys(frag.root)) {
    if (key !== "version" && !HEADER_KEYS.includes(key) && !(SECTIONS as readonly string[]).includes(key))
      throw new ModelEditError(`"${key}" is not a section of the model. Put entities, metrics, glossary terms and concepts under ${SECTIONS.map((s) => `${s}:`).join(", ")}.`);
  }

  const changes: ModelChange[] = [];
  /** Line edits: replace `count` lines at `at` (0-based). */
  const edits: { at: number; count: number; lines: string[] }[] = [];
  const expected = structuredClone(base.root);
  const lines = [...base.lines];
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();

  const { found, missing } = findItems(
    SECTIONS.flatMap((s) => base.sections[s]?.items ?? []),
    remove,
  );
  if (missing.length) throw new ModelEditError(`Nothing to remove called ${missing.join(", ")}.`);
  const removed = new Set(found);

  for (const key of HEADER_KEYS) {
    if (frag.root[key] === undefined || frag.root[key] === base.root[key]) continue;
    const span = frag.keys.get(key)!;
    const text = frag.lines.slice(span.from - 1, span.to);
    const old = base.keys.get(key);
    const at = old ? old.from - 1 : (base.keys.get("version")?.to ?? 0);
    edits.push({ at, count: old ? old.to - old.from + 1 : 0, lines: text });
    changes.push({ section: "model", name: key, kind: old ? "changed" : "added", before: old ? base.lines.slice(old.from - 1, old.to).join("\n") : "", after: text.join("\n") });
    expected[key] = frag.root[key];
  }

  for (const s of SECTIONS) {
    const listKey = LIST_KEY[s];
    const section = base.sections[s];
    const given = frag.root[s];
    if (given != null && (typeof given !== "object" || Array.isArray(given) !== Boolean(listKey)))
      throw new ModelEditError(`\`${s}\` must be a ${listKey ? "list" : "mapping of names"}.`);
    const fresh = frag.sections[s]?.items ?? [];
    if (listKey && Array.isArray(given) && given.length !== fresh.length) throw new ModelEditError(`Every entry of \`${s}\` needs a ${listKey}.`);

    const added: string[] = [];
    let values = expected[s] as Record<string, unknown> | unknown[] | null | undefined;
    if (values == null || typeof values !== "object") values = listKey ? [] : {};
    const seen = new Set<string>();
    for (const item of fresh) {
      if (seen.has(item.name)) throw new ModelEditError(`"${item.name}" is given twice under \`${s}\`.`);
      seen.add(item.name);
      const old = section?.items.find((i) => i.name === item.name);
      if (old && removed.has(old)) throw new ModelEditError(`"${item.name}" is both changed and removed.`);
      const value = listKey ? (given as unknown[])[item.index] : (given as Record<string, unknown>)[item.name];
      const after = itemText(frag, item);
      if (old) {
        const before = itemText(base, old);
        const was = listKey ? (values as unknown[])[old.index] : (values as Record<string, unknown>)[item.name];
        if (canonical(was) === canonical(value)) continue;
        edits.push({ at: old.from - 1, count: old.to - old.from + 1, lines: shift(after, old.indent) });
        changes.push({ section: s, name: item.name, kind: "changed", before, after });
        if (listKey) (values as unknown[])[old.index] = value;
      } else {
        added.push(after);
        changes.push({ section: s, name: item.name, kind: "added", before: "", after });
        if (listKey) (values as unknown[]).push(value);
        else (values as Record<string, unknown>)[item.name] = value;
      }
      if (!listKey) (values as Record<string, unknown>)[item.name] = value;
    }
    const gone = (section?.items ?? []).filter((i) => removed.has(i));
    for (const old of gone) {
      edits.push({ at: old.from - 1, count: old.to - old.from + 1, lines: [] });
      changes.push({ section: s, name: old.name, kind: "removed", before: itemText(base, old), after: "" });
      if (!listKey) delete (values as Record<string, unknown>)[old.name];
    }
    if (listKey && gone.length) values = (values as unknown[]).filter((_, i) => !gone.some((g) => g.index === i));
    if (fresh.length || gone.length) expected[s] = values;

    if (added.length) {
      const last = section?.items.at(-1);
      if (last) edits.push({ at: last.to, count: 0, lines: added.flatMap((t) => shift(t, last.indent)) });
      else {
        const body = [`${s}:`, ...added.flatMap((t) => shift(t, 2))];
        if (section) edits.push({ at: section.from - 1, count: section.to - section.from + 1, lines: body });
        else edits.push({ at: lines.length, count: 0, lines: [...(lines.length ? [""] : []), ...body] });
      }
    }
  }
  if (!changes.length) return { yaml, changes };

  // From the bottom up, so earlier positions stay right. Edits at the same line keep their order.
  const ordered = edits.map((e, i) => ({ ...e, i })).sort((x, y) => y.at - x.at || y.i - x.i);
  for (const e of ordered) lines.splice(e.at, e.count, ...e.lines);
  const text = `${lines.join("\n")}\n`;

  // Trust the line edits only when they mean exactly what was asked; otherwise write the document anew.
  try {
    if (canonical(parse(text, "The model").root) === canonical(expected)) return { yaml: text, changes };
  } catch {
    /* fall through */
  }
  return { yaml: rewrite(base.doc, frag, expected), changes };
}

/** The slow, safe way for unusual layouts: set the changed sections on the document and print it. */
function rewrite(doc: Document, frag: Parsed, expected: Record<string, unknown>): string {
  for (const key of [...HEADER_KEYS, ...SECTIONS]) {
    if (canonical({ [key]: expected[key] }) !== canonical({ [key]: (doc.toJS() as Record<string, unknown> | null)?.[key] })) doc.set(key, doc.createNode(expected[key]));
  }
  if (!doc.contents) return stringify(frag.root, { lineWidth: 0 });
  return doc.toString({ lineWidth: 0, flowCollectionPadding: true });
}

/** JSON with sorted keys, where an empty section equals a missing one. */
function canonical(value: unknown): string {
  const sort = (v: unknown, top: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => sort(x, false));
    if (v && typeof v === "object") {
      const entries = Object.entries(v).filter(([, x]) => !top || !(x == null || (typeof x === "object" && !Object.keys(x).length)));
      return Object.fromEntries(entries.sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, sort(x, false)]));
    }
    return v;
  };
  return JSON.stringify(sort(value, true)) ?? "";
}

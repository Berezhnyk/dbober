import { modelOutline, type ModelItem, type ModelSection } from "../../../server/src/model-parts.ts";
import type { ModelProblem } from "./api.ts";

export { modelOutline, type ModelItem, type ModelSection };

export interface OutlineRow extends ModelItem {
  errors: number;
  warnings: number;
}

/** Outline items with the problems on their lines, filtered by name or by text inside them (a column, a description). */
export function outlineRows(items: ModelItem[], text: string, problems: ModelProblem[], query = ""): OutlineRow[] {
  const q = query.trim().toLowerCase();
  const lines = q ? text.toLowerCase().split("\n") : [];
  const named = (i: ModelItem) => i.name.toLowerCase().includes(q);
  return items
    .filter((i) => !q || named(i) || lines.slice(i.from - 1, i.to).some((l) => l.includes(q)))
    // Names that match come before items that only mention the text, such as joins.
    .sort((a, b) => (q ? Number(named(b)) - Number(named(a)) : 0))
    .map((i) => {
      const mine = problems.filter((p) => p.line && p.line >= i.from && p.line <= i.to);
      return { ...i, errors: mine.filter((p) => p.severity === "error").length, warnings: mine.filter((p) => p.severity === "warning").length };
    });
}

/** One item opened on its own: the text before and after it stays fixed while it is edited. */
export interface Focus {
  section: ModelSection;
  name: string;
  before: string;
  after: string;
  /** The line of the whole text its first line is on. */
  firstLine: number;
}

export function focusOn(text: string, item: ModelItem): Focus {
  const lines = text.split("\n");
  const head = lines.slice(0, item.from - 1).join("\n");
  const tail = lines.slice(item.to).join("\n");
  return {
    section: item.section,
    name: item.name,
    before: item.from > 1 ? `${head}\n` : "",
    after: item.to < lines.length ? `\n${tail}` : "",
    firstLine: item.from,
  };
}

/** The focused part of the text, or null when the text around it changed. */
export function focusedText(text: string, f: Focus): string | null {
  if (text.length < f.before.length + f.after.length || !text.startsWith(f.before) || !text.endsWith(f.after)) return null;
  return text.slice(f.before.length, text.length - f.after.length);
}

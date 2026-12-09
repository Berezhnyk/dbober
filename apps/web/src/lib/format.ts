import type { ValueFormatName } from "./api.ts";

/** Formats a query value for reports: numbers in tabular style, dates as dates. */
export function formatValue(value: unknown, format: ValueFormatName = "number", currency = "USD", compact = false): string {
  if (value == null || value === "") return "—";
  if (format === "text") return String(value);
  if (format === "date") return formatDate(value);
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  const options: Intl.NumberFormatOptions = compact ? { notation: "compact", maximumFractionDigits: 1 } : {};
  if (format === "integer") return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0, ...options }).format(n);
  if (format === "percent") return new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1, ...options }).format(n);
  if (format === "currency") {
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: Math.abs(n) >= 1000 || compact ? 0 : 2, ...options }).format(n);
    } catch {
      return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2, ...options }).format(n)} ${currency}`;
    }
  }
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.abs(n) >= 100 ? 0 : 2, ...options }).format(n);
}

export function formatDate(value: unknown): string {
  const s = String(value);
  // MySQL dates arrive as "2026-03-01" or "2026-03-01 10:22:00"; keep the date when the time is midnight.
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?)?/.exec(s);
  if (!m) return s;
  return m[2] && m[2] !== "00:00" ? `${m[1]} ${m[2]}` : m[1]!;
}

/** Fills {{column}} placeholders from a row. Unknown names stay as written. */
export function fillTemplate(text: string, row: Record<string, unknown> | undefined, params: Record<string, string> = {}): string {
  return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (whole, name: string) => {
    if (row && Object.hasOwn(row, name)) return formatValue(row[name], typeof row[name] === "number" || /^-?\d+(\.\d+)?$/.test(String(row[name])) ? "number" : "text");
    if (Object.hasOwn(params, name)) return params[name]!;
    return whole;
  });
}

/** A tiny, safe Markdown subset for text widgets: headings, bold, italics, code, lists, links, paragraphs. */
export function renderMarkdown(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const inline = (s: string) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out: string[] = [];
  let list: string[] | null = null;
  const flush = () => {
    if (list) out.push(`<ul>${list.map((li) => `<li>${li}</li>`).join("")}</ul>`);
    list = null;
  };
  for (const block of text.split(/\n/)) {
    const line = block.trimEnd();
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (li) {
      (list ??= []).push(inline(li[1]!));
      continue;
    }
    flush();
    if (h) out.push(`<h${h[1]!.length + 2}>${inline(h[2]!)}</h${h[1]!.length + 2}>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join("");
}

export function rowObjects(fields: { name: string }[], rows: unknown[][]): Record<string, unknown>[] {
  return rows.map((r) => Object.fromEntries(fields.map((f, i) => [f.name, r[i]])));
}

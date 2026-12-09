import type { ResultField } from "./api.ts";

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(fields: ResultField[], rows: unknown[][]): string {
  return [fields.map((f) => csvCell(f.name)).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n");
}

export function toJson(fields: ResultField[], rows: unknown[][]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(fields.map((f, i) => [f.name, r[i] ?? null]))),
    null,
    2,
  );
}

export function download(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

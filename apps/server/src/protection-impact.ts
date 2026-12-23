import { odataNames, protectedTables, readsAll, sameName, targetText } from "./protection.ts";
import { mentionsName, protectedUse, targetName, type TaintedObject } from "./sql-guard.ts";
import { dialectOf } from "./sql.ts";
import type { Store } from "./store.ts";
import type { BlockedReport, Connection, Project, ProtectionImpact, ProtectionRule, ReportQuery, WidgetEffect } from "./types.ts";

/** What rules do to saved reports and queries, read from their text. Nothing is run. */

export interface Effect {
  effect: WidgetEffect;
  fields: string[];
}

/** Errs on the side of naming one too many: a field counts as used when its name appears next to its table. */
export function effectOn(q: ReportQuery, conn: Connection, database: string | null, rules: ProtectionRule[], tainted: TaintedObject[] = []): Effect | undefined {
  if (!rules.length) return undefined;
  if (rules.some((r) => r.scope === "connection")) return { effect: "blocked", fields: [conn.name] };
  const blocked = new Set<string>();
  const partial = new Set<string>();

  if (conn.kind === "azure-storage") {
    const filter = odataNames(q.filter ?? "");
    const named = [...(q.groupBy ?? []).map((g) => g.split(":")[0]!.trim()), ...(q.measures ?? []).map((m) => m.property ?? ""), ...(q.measures?.length ? [] : (q.select ?? []))];
    const all = !q.measures?.length && !q.select?.length;
    for (const r of rules) {
      if ((r.scope !== "table" && r.scope !== "field") || !sameName(r.item, q.table ?? "")) continue;
      if (r.scope === "table" || filter.some((n) => sameName(n, r.field)) || (r.level === "hidden" && named.some((n) => sameName(n, r.field)))) blocked.add(targetText(r));
      else if (all || named.some((n) => sameName(n, r.field))) partial.add(targetText(r));
    }
  } else {
    const dialect = dialectOf(conn.kind);
    const sql = q.sql ?? "";
    const current = dialect === "tsql" ? "dbo" : (q.database ?? database ?? conn.database ?? (dialect === "duckdb" ? "main" : undefined));
    const { used, refused } = protectedUse(sql, { dialect, current, catalog: conn.fabric?.database, tables: protectedTables(rules), tainted });
    if (refused) for (const t of refused.targets) blocked.add(t);
    for (const t of used) {
      if (t.hidden) blocked.add(targetName(t));
      else
        for (const f of t.fields.values()) {
          const named = mentionsName(sql, dialect, f.name);
          if (named && f.level === "hidden") blocked.add(targetName(t, f.name));
          else if (named || readsAll(sql, dialect)) partial.add(targetName(t, f.name));
        }
    }
  }
  if (blocked.size) return { effect: "blocked", fields: [...blocked] };
  return partial.size ? { effect: "partial", fields: [...partial] } : undefined;
}

/** What changes for saved work when the rules of a connection go from `before` to `after`. */
export function impactOf(store: Store, conn: Connection, before: ProtectionRule[], after: ProtectionRule[], tainted: TaintedObject[] = []): Omit<ProtectionImpact, "conversations"> {
  const out: Omit<ProtectionImpact, "conversations"> = { reports: [], queries: [], mentions: [] };
  const added = after.filter((r) => !before.some((b) => b.level === r.level && targetText(b) === targetText(r) && b.scope === r.scope));
  if (!added.length) return out;
  /** Only what is new: a widget that was blocked before is no news. */
  const change = (q: ReportQuery, database: string | null) => {
    const now = effectOn(q, conn, database, after, tainted);
    const then = effectOn(q, conn, database, before);
    return now && JSON.stringify(now) !== JSON.stringify(then) ? now : undefined;
  };
  // A name such as "email" alone is in too many texts to be worth a look; its table has to be there too.
  const named = (text: string) =>
    added.some((r) => {
      const has = (name: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "iu").test(text);
      return r.scope === "field" ? has(r.field) && has(r.item) : r.scope === "connection" ? false : has(r.item);
    });

  for (const project of store.listProjects()) {
    const links = project.connections.filter((c) => c.connectionId === conn.id);
    if (!links.length) continue;
    const link = (q: ReportQuery) => links.find((c) => c.alias === q.connection || c.connectionId === q.connection);
    const base = { projectId: project.id, project: project.name };
    for (const report of store.listReports(project.id)) {
      const widgets = report.spec.widgets.flatMap((w) => {
        const pc = w.query && link(w.query);
        const effect = pc && change(w.query!, pc.database);
        return effect ? [{ id: w.id, title: w.title || w.id, ...effect }] : [];
      });
      if (widgets.length) out.reports.push({ id: report.id, title: report.spec.title, ...base, widgets });
    }
    for (const item of store.listKnowledge(project.id, {})) {
      const pc = item.query && link(item.query);
      const effect = pc && change(item.query!, pc.database);
      if (effect) out.queries.push({ id: item.id, title: item.title, ...base, ...effect });
      else if (named(`${item.title}\n${item.body}`)) out.mentions.push({ kind: "knowledge", id: item.id, title: item.title, projectId: project.id });
    }
    const model = store.getModelVersion(project.id);
    if (model && named(model.yaml)) out.mentions.push({ kind: "semantic model", id: project.id, title: project.name, projectId: project.id });
  }
  for (const q of store.listSavedQueries()) if (q.connectionId === conn.id && named(q.sql)) out.mentions.push({ kind: "saved query", id: q.id, title: q.name, projectId: null });
  return out;
}

/** The project's reports with widgets that the rules stop. */
export function blockedReports(store: Store, project: Project): BlockedReport[] {
  const rules = new Map(project.connections.map((c) => [c.connectionId, store.listProtection(c.connectionId).filter((r) => r.status === "active")]));
  if (![...rules.values()].some((r) => r.length)) return [];
  return store.listReports(project.id).flatMap((report) => {
    const widgets = report.spec.widgets.flatMap((w) => {
      const pc = project.connections.find((c) => c.alias === w.query?.connection) ?? project.connections.find((c) => c.connectionId === w.query?.connection);
      const conn = pc && store.getConnection(pc.connectionId);
      const effect = conn && effectOn(w.query!, conn, pc.database, rules.get(conn.id) ?? []);
      return effect?.effect === "blocked" ? [{ id: w.id, title: w.title || w.id, fields: effect.fields }] : [];
    });
    return widgets.length ? [{ reportId: report.id, widgets }] : [];
  });
}

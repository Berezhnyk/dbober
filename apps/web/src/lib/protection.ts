import type { AgentStore } from "@klymbak/vue";
import { watch } from "vue";
import { api, type BlockedReport, type ProtectionChange, type ProtectionImpact, type ProtectionLevel, type ProtectionNote, type ProtectionRule, type ProtectionState, type ProtectionTarget } from "./api.ts";
import { loadConnections, state } from "./state.ts";

/** Protected data in the web app: the words for it, which rule covers what, and opening its dialogs. */

export const LEVELS: { level: ProtectionLevel; label: string; hint: string }[] = [
  { level: "hidden", label: "Hidden", hint: "Never returned. Reports that use it stop loading." },
  { level: "partial", label: "Partly masked", hint: "a***@example.com, or only the last 4 characters." },
  { level: "year", label: "Year only", hint: "A date of birth becomes 1984." },
  { level: "code", label: "Code", hint: "The same code for the same value, so it can still be counted and joined." },
];

export const levelLabel = (level: ProtectionLevel) => LEVELS.find((l) => l.level === level)!.label;

/** What a mark on a protected thing says. */
export function levelHint(level: ProtectionLevel): string {
  if (level === "hidden") return "Hidden from agents and reports";
  if (level === "partial") return "Agents and reports see it partly masked";
  if (level === "year") return "Agents and reports see only the year";
  return "Agents and reports see a code instead of the value";
}

/** "shop.customers.email", or "container invoices". */
export function targetText(t: ProtectionTarget): string {
  if (t.scope === "connection") return "the whole connection";
  const path = [t.database, t.item, t.field].filter(Boolean).join(".");
  return t.scope === "container" || t.scope === "queue" ? `${t.scope} ${path}` : path;
}

export const targetKey = (t: ProtectionTarget) => JSON.stringify([t.scope, t.database, t.item, t.field]);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The target of a rule for exactly this thing. */
export function target(scope: ProtectionTarget["scope"], database = "", item = "", field = ""): ProtectionTarget {
  return { scope, database, item, field };
}

export function activeRules(connectionId: string): ProtectionRule[] {
  return (state.protection[connectionId]?.rules ?? []).filter((r) => r.status === "active");
}

export function ruleFor(connectionId: string, t: ProtectionTarget): ProtectionRule | undefined {
  return activeRules(connectionId).find((r) => r.scope === t.scope && same(r.database, t.database) && same(r.item, t.item) && same(r.field, t.field));
}

/** How a thing is protected, by its own rule or by one on what it is in. */
export function levelOf(connectionId: string, t: ProtectionTarget): ProtectionLevel | undefined {
  const own = ruleFor(connectionId, t);
  if (own) return own.level;
  const above = activeRules(connectionId).some((r) => r.scope === "connection" || (t.scope === "field" && r.scope === "table" && same(r.database, t.database) && same(r.item, t.item)));
  return above ? "hidden" : undefined;
}

/** How many fields of a table have a rule of their own. */
export function protectedFields(connectionId: string, database: string, item: string): number {
  return activeRules(connectionId).filter((r) => r.scope === "field" && same(r.database, database) && same(r.item, item)).length;
}

/** The level offered first for a field, by its name and type. */
export function guessLevel(field: string, type = ""): ProtectionLevel {
  if (/birth|dob/i.test(field) && !/^(tiny|small|big)?int|char|text/i.test(type)) return "year";
  if (/e_?mail|phone|mobile|iban|card/i.test(field)) return "partial";
  return "hidden";
}

/** Opens the dialog that adds or changes the rule of one thing. */
export function protect(connectionId: string, t: ProtectionTarget, type = "") {
  const level = t.scope === "field" ? (ruleFor(connectionId, t)?.level ?? guessLevel(t.field, type)) : "hidden";
  state.protectDialog = { connectionId, changes: [{ ...t, level }] };
}

/** Opens a connection's rules, after fetching what an agent or another window may have changed. */
export function openProtection(connectionId: string, focus?: string[]) {
  state.protectionDialog = { connectionId, focus };
  void loadConnections().catch(() => undefined);
}

/** Takes over the rules a change answered with, and has the marks, counts and open reports follow. */
export async function rulesChanged(connectionId: string, rules: ProtectionState) {
  state.protection[connectionId] = rules;
  state.protectionVersion++;
  await loadConnections();
}

export async function changeRules(connectionId: string, changes: ProtectionChange[]) {
  await rulesChanged(connectionId, await api.protection.change(connectionId, changes));
}

/** When the assistant added rules in a chat, the app shows them without a reload. */
export function refreshAfterRun(store: AgentStore) {
  watch(
    () => store.state.messages.flatMap((m) => m.parts).filter((p) => p.type === "tool" && p.name === "suggest_protection" && p.status !== "running").length,
    (n, before) => {
      if (n <= before) return;
      state.protectionVersion++;
      void loadConnections().catch(() => undefined);
    },
  );
}

/** "3 widgets in 2 reports" of the widgets a change blocks. */
export function impactSummary(impact: ProtectionImpact): { blocked: number; reports: number; changed: number } {
  const blocked = impact.reports.filter((r) => r.widgets.some((w) => w.effect === "blocked"));
  const count = (effect: "blocked" | "partial") => impact.reports.reduce((n, r) => n + r.widgets.filter((w) => w.effect === effect).length, 0);
  return { blocked: count("blocked"), reports: blocked.length, changed: count("partial") };
}

/** "customers.email" of "shop.customers.email": the database is clear from the widget. */
export function shortTarget(name: string): string {
  const parts = name.split(".");
  return parts.length > 2 ? parts.slice(-2).join(".") : name;
}

/** What to tell a reader about a widget that loaded without some fields, or with masked values. */
export function noteFor(note: ProtectionNote | undefined): string {
  if (!note) return "";
  const parts: string[] = [];
  if (note.hidden.length) parts.push(`Left out because ${note.hidden.length > 1 ? "they are" : "it is"} protected: ${note.hidden.map(shortTarget).join(", ")}.`);
  if (note.masked.length) parts.push(`Not the real values: ${note.masked.map((m) => `${shortTarget(m.field)} (${levelLabel(m.level).toLowerCase()})`).join(", ")}.`);
  return parts.join(" ");
}

/** The reports of a project with blocked widgets, by report id. */
export async function blockedById(projectId: string): Promise<Record<string, BlockedReport>> {
  // Only a mark in a list: the report itself says what is wrong too.
  const list = await api.projects.blockedReports(projectId).catch(() => []);
  return Object.fromEntries(list.map((r) => [r.reportId, r]));
}

export function blockedText(r: BlockedReport): string {
  const fields = [...new Set(r.widgets.flatMap((w) => w.fields.map(shortTarget)))];
  const n = r.widgets.length;
  return `${n} ${n === 1 ? "widget" : "widgets"} blocked: ${n === 1 ? "uses" : "use"} protected ${fields.slice(0, 3).join(", ")}${fields.length > 3 ? ` and ${fields.length - 3} more` : ""}`;
}

/** The marks for a grid's columns: how each one is protected, by name. */
export function columnLevels(connectionId: string, database: string, item: string, names: string[]): Record<string, ProtectionLevel> {
  if (!activeRules(connectionId).length) return {};
  return Object.fromEntries(names.flatMap((name) => {
    const level = levelOf(connectionId, target("field", database, item, name));
    return level ? [[name, level]] : [];
  }));
}

/** Protects a field, or changes its rule. When what it is in is hidden, shows that rule instead. */
export function protectField(connectionId: string, t: ProtectionTarget, type = "") {
  if (levelOf(connectionId, t) && !ruleFor(connectionId, t)) openProtection(connectionId, [[t.database, t.item].filter(Boolean).join(".")]);
  else protect(connectionId, t, type);
}

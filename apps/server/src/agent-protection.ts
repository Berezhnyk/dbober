import { defineTool, StringEnum, Type, ui, type ToolContext, type TSchema } from "@klymbak/server";
import type { GuardedAzure, GuardedSql } from "./guarded.ts";
import { log } from "./log.ts";
import { DbError, toDbError } from "./mysql.ts";
import { covers, LEVEL_TEXT, LEVELS, parseChange, Protection, sameName, targetText } from "./protection.ts";
import { impactOf } from "./protection-impact.ts";
import { findSensitive, type SchemaSource } from "./sensitive-fields.ts";
import type { Store } from "./store.ts";
import type { Connection, ProtectionChange } from "./types.ts";

/** The most fields one suggestion can name, so that a person can read them all before approving. */
const MAX_ITEMS = 60;

export function schemaSource(db: Pick<GuardedSql, "databases" | "relations">, azure: Pick<GuardedAzure, "listTables" | "sample">): SchemaSource {
  return {
    databases: (id) => db.databases(id),
    relations: (id, database) => db.relations(id, database),
    azureTables: (id) => azure.listTables(id),
    azureColumns: async (id, table) => (await azure.sample(id, table, undefined, 50)).columns,
  };
}

/**
 * Tools to look at the protection rules and to ask for more. There is no tool that loosens or
 * removes one, on purpose: only the person can, in the web app.
 *
 * `project`: for a project's assistant, which names connections by alias.
 */
export function createProtectionTools(deps: { store: Store; db: GuardedSql; azure: GuardedAzure; project?: (ref: string, ctx: Pick<ToolContext, "user">) => string }) {
  const { store, db, azure } = deps;
  const rules = Protection.of(store);
  const source = schemaSource(db, azure);
  const connectionArgs: Record<string, TSchema> = deps.project
    ? { connection: Type.String({ description: "Connection alias from the project." }) }
    : { connection_id: Type.String({ description: "Id of a saved connection, from list_connections or the screen context." }) };
  const connectionOf = (args: Record<string, unknown>, ctx: Pick<ToolContext, "user">): Connection => {
    const id = deps.project ? deps.project(String(args.connection), ctx) : String(args.connection_id);
    const conn = store.getConnection(id);
    if (!conn) throw new DbError("Connection not found.", { status: 404 });
    return conn;
  };
  const fail = (error: unknown) => {
    log.failed(error);
    return { text: toDbError(error).message, isError: true };
  };

  const list = defineTool({
    name: "list_protected_data",
    label: "List protected data",
    description:
      "What the person keeps from agents and reports on a connection (hidden or masked fields, hidden tables, containers and queues), suggestions that wait for them, and unprotected fields whose names look personal or secret. Reads names only, no data.",
    readOnly: true,
    parameters: Type.Object({ ...connectionArgs, database: Type.Optional(Type.String({ description: "Look for sensitive names only in this database or schema." })) }),
    execute: async (args: Record<string, unknown>, ctx) => {
      try {
        const conn = connectionOf(args, ctx);
        rules.checkConnection(conn.id);
        const all = store.listProtection(conn.id);
        const line = (r: { level: ProtectionChange["level"] } & Parameters<typeof targetText>[0]) => `- ${r.scope} ${targetText(r)}: ${LEVEL_TEXT[r.level!]}`;
        const active = all.filter((r) => r.status === "active");
        const waiting = all.filter((r) => r.status === "suggested");
        const { fields, notSearched } = await findSensitive(source, conn.id, conn.kind, typeof args.database === "string" && args.database ? args.database : undefined);
        const open = fields.filter((f) => !all.some((r) => covers(r, f)));
        return [
          `Protected on "${conn.name}":`,
          ...(active.length ? active.map(line) : ["- nothing"]),
          ...(waiting.length ? ["Suggested, waiting for the person in DBober:", ...waiting.map(line)] : []),
          ...(open.length ? ["Not protected, but the name looks sensitive (level to suggest in brackets):", ...open.slice(0, 200).map((f) => `- ${targetText(f)} [${f.level}] ${f.reason}`)] : ["No other field names look sensitive."]),
          ...(open.length > 200 ? [`… and ${open.length - 200} more.`] : []),
          ...(notSearched ? [`${notSearched} more databases or tables were not searched. Name one in database.`] : []),
        ].join("\n");
      } catch (error) {
        return fail(error);
      }
    },
  });

  /** Checks the items and drops what is protected already. */
  const read = (conn: Connection, items: unknown): ProtectionChange[] => {
    const raw = Array.isArray(items) ? items : [];
    if (!raw.length) throw new DbError("Name at least one thing to protect.");
    if (raw.length > MAX_ITEMS) throw new DbError(`Suggest at most ${MAX_ITEMS} at a time.`);
    return raw.map((i) => parseChange({ level: "hidden", ...(i as object) }, conn.kind));
  };

  /** A rule for a field that is not there would close its table, so names are checked first. */
  async function checkExists(conn: Connection, items: ProtectionChange[]) {
    const missing: string[] = [];
    const schemas = new Map<string, Promise<{ name: string; columns: { name: string }[] }[]>>();
    for (const i of items) {
      if (i.scope !== "field" && i.scope !== "table") continue;
      if (conn.kind === "azure-storage") {
        if (!schemas.has("")) schemas.set("", azure.listTables(conn.id).then((names) => names.map((name) => ({ name, columns: [] }))));
        // Every entity can have other properties, so a field that was not seen may still exist.
        if (!(await schemas.get("")!).some((t) => sameName(t.name, i.item))) missing.push(targetText(i));
        continue;
      }
      if (!schemas.has(i.database)) schemas.set(i.database, db.relations(conn.id, i.database).then((r) => r.tables));
      const table = (await schemas.get(i.database)!).find((t) => sameName(t.name, i.item));
      if (!table || (i.scope === "field" && !table.columns.some((c) => c.name.toLowerCase() === i.field.toLowerCase()))) missing.push(targetText(i));
    }
    if (missing.length) throw new DbError(`Not found on "${conn.name}": ${missing.join(", ")}. Check the names with describe_table.`);
  }

  const suggest = defineTool({
    name: "suggest_protection",
    label: "Protect data",
    description:
      'Suggest that the person protects fields (or whole tables, containers, queues) from agents and reports. The person reviews the list first. It can only add protection, never loosen it. Levels for fields: "hidden" (not in results at all), "partial" (a***@example.com, or the last 4 characters), "year" (only the year of a date), "code" (the same code for the same value, so it can still be counted, grouped and joined). Everything else can only be hidden. Reports that use a hidden field stop loading.',
    sequential: true,
    parameters: Type.Object({
      ...connectionArgs,
      items: Type.Array(
        Type.Object({
          scope: StringEnum(["field", "table", "container", "queue"]),
          database: Type.Optional(Type.String({ description: "Database or schema of the table. Leave out on Azure Storage." })),
          item: Type.String({ description: "The table, container or queue." }),
          field: Type.Optional(Type.String({ description: "For scope field." })),
          level: Type.Optional(StringEnum(LEVELS)),
        }),
        { maxItems: MAX_ITEMS },
      ),
      reason: Type.String({ description: "Why, in one sentence for the person." }),
    }),
    approval: (args: Record<string, unknown>, ctx) => {
      let lines = "";
      try {
        const conn = connectionOf(args, ctx);
        const items = read(conn, args.items);
        const impact = impactOf(store, conn, rules.active(conn.id), rules.withChanges(conn.id, items));
        const widgets = impact.reports.flatMap((r) => r.widgets.filter((w) => w.effect === "blocked").map((w) => `"${w.title}" in "${r.title}"`));
        lines = [
          "",
          `On ${conn.name}, agents and reports would no longer see:`,
          ...items.map((i) => `- ${targetText(i)}${i.level === "hidden" ? "" : ` (${LEVEL_TEXT[i.level!]})`}`),
          ...(widgets.length ? [`These report widgets stop loading: ${widgets.slice(0, 10).join(", ")}${widgets.length > 10 ? ` and ${widgets.length - 10} more` : ""}.`] : []),
        ].join("\n");
      } catch {
        /* the tool itself says what is wrong */
      }
      return { title: "Protect this data from agents and reports", description: `${String(args.reason ?? "")}${lines}`, risk: "low" as const };
    },
    execute: async (args: Record<string, unknown>, ctx) => {
      try {
        const conn = connectionOf(args, ctx);
        rules.checkConnection(conn.id);
        const items = read(conn, args.items);
        await checkExists(conn, items);
        // In a chat the person has just approved the list. An MCP client shows no card of DBober's, so there it waits.
        const mcp = (ctx as { agent?: string }).agent === "mcp";
        const { added, skipped } = rules.propose(conn.id, items.map((i) => ({ ...i, reason: String(args.reason ?? "") })), mcp ? "mcp" : "assistant", mcp ? "suggested" : "active");
        const names = added.map(targetText).join(", ");
        const already = skipped.length ? ` Protected already: ${skipped.map(targetText).join(", ")}.` : "";
        if (!added.length) return { text: `Nothing to add.${already}` };
        if (mcp) return { text: `Suggested: ${names}. Nothing changes until the person accepts it in DBober, in Protected data in the menu of "${conn.name}".${already}` };
        return {
          text: `Protected now: ${names}.${already} Earlier messages in this chat may still show values.`,
          ui: [
            ui.alert("success", `${added.length} ${added.length === 1 ? "rule" : "rules"} added on ${conn.name}`),
            ui.actions([{ label: "Open protected data", kind: "event", event: "open-protection", payload: { connectionId: conn.id } }]),
          ],
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  return [list, suggest];
}

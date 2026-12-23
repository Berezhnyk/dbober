import type { AgentUser } from "@klymbak/server";
import type { AzureStorageService } from "./azure.ts";
import type { SqlEngines } from "./engines.ts";
import { GuardedSql } from "./guarded.ts";
import { log } from "./log.ts";
import { DbError, toDbError } from "./mysql.ts";
import { covers, protectedTables, Protection } from "./protection.ts";
import { impactOf } from "./protection-impact.ts";
import { findSensitive } from "./sensitive-fields.ts";
import { normalizeName, targetName, type TaintedObject } from "./sql-guard.ts";
import { quoteId } from "./sql.ts";
import type { Store } from "./store.ts";
import type { Connection, ProtectedChat, ProtectionChange, ProtectionImpact, ProtectionState, ProtectionTarget, SensitiveField, SignInTest } from "./types.ts";

/** The part of a klymbak runtime that holds saved chats. */
export interface ChatRuntime {
  listSessions(user: AgentUser): Promise<{ id: string; title: string }[]>;
  getSession(user: AgentUser, id: string): Promise<unknown>;
  deleteSession(user: AgentUser, id: string): Promise<void>;
}

/** What the person does with the rules: change them, see what a change does, and give agents a MySQL sign-in of their own. */
export class ProtectionAdmin {
  private readonly store: Store;
  private readonly db: SqlEngines;
  private readonly azure: AzureStorageService;
  private readonly rules: Protection;
  private readonly guarded: GuardedSql;
  private readonly chats: { main?: ChatRuntime; projects?: ChatRuntime };

  constructor(deps: { store: Store; db: SqlEngines; azure: AzureStorageService; chats?: { main?: ChatRuntime; projects?: ChatRuntime } }) {
    this.store = deps.store;
    this.db = deps.db;
    this.azure = deps.azure;
    this.chats = deps.chats ?? {};
    this.rules = Protection.of(deps.store);
    this.guarded = new GuardedSql(deps.store, deps.db);
  }

  connection(id: string): Connection {
    const conn = this.store.getConnection(id);
    if (!conn) throw new DbError("Connection not found", { status: 404 });
    return conn;
  }

  state(id: string): ProtectionState {
    const conn = this.connection(id);
    const signIn = this.store.getAgentSignIn(id);
    const provenAt = signIn ? this.rules.provenAt(id) : null;
    return {
      rules: this.store.listProtection(id),
      enforcement: provenAt ? "database" : "dbober",
      signIn: conn.kind === "mysql" ? { user: signIn?.user ?? null, hasPassword: Boolean(signIn?.password), provenAt } : null,
    };
  }

  change(id: string, changes: ProtectionChange[], reason?: string): ProtectionState {
    this.connection(id);
    if (!changes.length) throw new DbError("Nothing to change.");
    this.rules.change(id, changes, reason);
    return this.state(id);
  }

  decline(id: string, targets: ProtectionTarget[]): ProtectionState {
    this.connection(id);
    this.rules.decline(id, targets);
    return this.state(id);
  }

  /** Fields that look sensitive by their name and have no rule or suggestion yet. */
  async candidates(id: string, database?: string): Promise<{ fields: SensitiveField[]; notSearched: number }> {
    const conn = this.connection(id);
    const found = await findSensitive(
      {
        databases: (c) => this.db.databases(c),
        relations: (c, d) => this.db.relations(c, d),
        azureTables: (c) => this.azure.listTables(c),
        azureColumns: async (c, t) => (await this.azure.queryEntities(c, t, { top: 50 })).columns,
      },
      id,
      conn.kind,
      database,
    );
    const rules = this.store.listProtection(id);
    return { ...found, fields: found.fields.filter((f) => !rules.some((r) => covers(r, f))) };
  }

  /** What saved work a change affects, before it is made. */
  async impact(id: string, changes: ProtectionChange[]): Promise<ProtectionImpact> {
    const conn = this.connection(id);
    const after = this.rules.withChanges(id, changes);
    const tables = protectedTables(after);
    // Reports may read a protected table through a view. If the server can't be asked now, the rest still counts.
    const tainted: TaintedObject[] = conn.kind === "azure-storage" ? [] : await this.guarded.tainted(id, tables).catch((error: unknown) => (log.silent("look for views on protected tables", error), []));
    const impact = impactOf(this.store, conn, this.rules.active(id), after, tainted);
    return { ...impact, conversations: await this.affectedChats(conn, changes.filter((c) => c.level)) };
  }

  // Chats -------------------------------------------------------------------------------

  /** Chats that worked with something a rule is about: they were saved with the values they saw. */
  async affectedChats(conn: Connection, changes: ProtectionChange[]): Promise<ProtectedChat[]> {
    if (!changes.length) return [];
    const names = changes.some((c) => c.scope === "connection") ? null : [...new Set(changes.map((c) => c.item.toLowerCase()))];
    const look = async (runtime: ChatRuntime, user: AgentUser, projectId: string | null, used: string[]) => {
      const out: ProtectedChat[] = [];
      for (const s of await runtime.listSessions(user)) {
        const text = JSON.stringify(await runtime.getSession(user, s.id)).toLowerCase();
        if (used.some((u) => text.includes(u.toLowerCase())) && (!names || names.some((n) => text.includes(n)))) out.push({ id: s.id, title: s.title, projectId });
      }
      return out;
    };
    try {
      const main = this.chats.main ? await look(this.chats.main, MAIN_USER, null, [conn.id]) : [];
      const rest: ProtectedChat[] = [];
      for (const p of this.chats.projects ? this.store.listProjects() : []) {
        const aliases = p.connections.filter((c) => c.connectionId === conn.id).map((c) => c.alias);
        if (aliases.length) rest.push(...(await look(this.chats.projects!, projectUser(p.id), p.id, aliases)));
      }
      return [...main, ...rest];
    } catch (error) {
      log.silent("look through saved chats", error);
      return [];
    }
  }

  async deleteChats(chats: { id: string; projectId: string | null }[]): Promise<number> {
    let deleted = 0;
    for (const c of chats) {
      const runtime = c.projectId ? this.chats.projects : this.chats.main;
      if (!runtime) continue;
      await runtime.deleteSession(c.projectId ? projectUser(c.projectId) : MAIN_USER, c.id);
      deleted++;
    }
    return deleted;
  }

  // The agents' own MySQL sign-in ---------------------------------------------------------

  private mysql(id: string): Connection {
    const conn = this.connection(id);
    if (conn.kind !== "mysql") throw new DbError("Only MySQL connections can have a sign-in of their own for agents.");
    return conn;
  }

  async setSignIn(id: string, signIn: { user: string; password?: string } | null): Promise<ProtectionState> {
    const conn = this.mysql(id);
    if (signIn && !signIn.user.trim()) throw new DbError("Enter the user name.");
    if (signIn && signIn.user.trim() === conn.user) throw new DbError("That is the connection's own user, which can read everything. Use another one.");
    this.store.setAgentSignIn(id, signIn && { ...signIn, user: signIn.user.trim() });
    this.rules.saveProof(id, false);
    await this.db.forget(id);
    return this.state(id);
  }

  /** Statements that make a MySQL user which can read everything but the hidden fields. */
  async grants(id: string, user: string): Promise<{ sql: string; note: string }> {
    this.mysql(id);
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(user)) throw new DbError("Use 1 to 32 letters, digits, dots, dashes or underscores for the user name.");
    const who = `'${user}'@'%'`;
    const tables = protectedTables(this.rules.active(id));
    const tainted = await this.guarded.tainted(id, tables);
    const find = <T extends { schema: string; name: string }>(list: T[], schema: string, name: string) => list.find((t) => normalizeName(t.schema) === normalizeName(schema) && normalizeName(t.name) === normalizeName(name));
    const out = [
      `CREATE USER IF NOT EXISTS ${who} IDENTIFIED BY 'choose-a-password';`,
      `REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${who};`,
    ];
    const split: string[] = [];
    for (const schema of await this.db.databases(id)) {
      const mine = [...tables, ...tainted].some((t) => normalizeName(t.schema) === normalizeName(schema));
      if (!mine) {
        // In a GRANT on a database, _ and % stand for any characters.
        out.push(`GRANT SELECT ON ${quoteId(schema.replace(/([_%\\])/g, "\\$1"))}.* TO ${who};`);
        continue;
      }
      split.push(schema);
      for (const t of (await this.db.relations(id, schema)).tables) {
        const at = `${quoteId(schema)}.${quoteId(t.name)}`;
        const rule = find(tables, schema, t.name);
        if (rule?.hidden || find(tainted.filter((o) => o.kind === "view"), schema, t.name)) continue;
        const open = t.columns.filter((c) => rule?.fields.get(c.name.toLowerCase())?.level !== "hidden");
        if (open.length === t.columns.length) out.push(`GRANT SELECT ON ${at} TO ${who};`);
        else if (open.length) out.push(`GRANT SELECT (${open.map((c) => quoteId(c.name)).join(", ")}) ON ${at} TO ${who};`);
      }
    }
    return {
      sql: out.join("\n"),
      note: split.length ? `In ${split.join(", ")} the tables are listed one by one, so agents can't read a table you add there later until you run the new statements.` : "",
    };
  }

  /** Tries every hidden field with the agents' sign-in. MySQL has to refuse each of them. */
  async testSignIn(id: string): Promise<SignInTest> {
    const conn = this.mysql(id);
    const signIn = this.store.getAgentSignIn(id);
    if (!signIn) throw new DbError("Save the sign-in first.");
    const tables = protectedTables(this.rules.active(id));
    const run = (sql: string) => this.db.run(id, sql, { maxRows: 1, readOnly: true, timeoutMs: 20_000, guard: { agentSignIn: true } });
    await run("SELECT 1");
    const checks: { name: string; sql: string }[] = [];
    for (const t of tables) {
      const at = `${quoteId(t.schema)}.${quoteId(t.name)}`;
      if (t.hidden) checks.push({ name: targetName(t), sql: `SELECT COUNT(*) FROM ${at} WHERE FALSE` });
      for (const f of t.fields.values()) if (f.level === "hidden") checks.push({ name: targetName(t, f.name), sql: `SELECT ${quoteId(f.name)} FROM ${at} WHERE FALSE` });
    }
    if (checks.length) for (const o of await this.guarded.tainted(id, tables)) if (o.kind === "view") checks.push({ name: `${targetName(o)} (a view on ${o.via})`, sql: `SELECT * FROM ${quoteId(o.schema)}.${quoteId(o.name)} WHERE FALSE` });
    const readable: string[] = [];
    const missing: string[] = [];
    for (const c of checks) {
      try {
        await run(c.sql);
        readable.push(c.name);
      } catch (error) {
        const code = toDbError(error).code ?? "";
        if (/^ER_(COLUMN|TABLE|DB|SPECIFIC|VIEW)?_?\w*ACCESS_DENIED/.test(code)) continue;
        if (code === "ER_NO_SUCH_TABLE" || code === "ER_BAD_FIELD_ERROR" || code === "ER_BAD_DB_ERROR") missing.push(c.name);
        else throw error;
      }
    }
    const ok = !readable.length && !missing.length && checks.length > 0;
    this.rules.saveProof(id, ok);
    const message = ok
      ? `MySQL refused all ${checks.length} protected ${checks.length === 1 ? "thing" : "things"} for "${signIn.user}".`
      : readable.length
        ? `"${signIn.user}" can still read ${readable.join(", ")}. Run the GRANT statements again.`
        : missing.length
          ? `There are rules for things that no longer exist: ${missing.join(", ")}.`
          : `"${signIn.user}" can sign in to "${conn.name}". Hide a field to have MySQL enforce it.`;
    return { ok, readable, missing, message };
  }
}

const MAIN_USER: AgentUser = { id: "local", name: "You", roles: ["admin"] };
const projectUser = (projectId: string): AgentUser => ({ id: `project:${projectId}`, name: "You", roles: ["member"], projectId });


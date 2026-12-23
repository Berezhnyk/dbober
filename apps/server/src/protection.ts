import { createHash, randomBytes } from "node:crypto";
import { DbError } from "./mysql.ts";
import { GuardRefusal, namesAny, normalizeName, targetName, type ProtectedTable, type TaintedObject } from "./sql-guard.ts";
import type { SqlDialect } from "./sql.ts";
import type { Store } from "./store.ts";
import type { AzureEntity, EdmType, ProtectionChange, ProtectionLevel, ProtectionRule, ProtectionScope, ProtectionTarget } from "./types.ts";

export const LEVELS: ProtectionLevel[] = ["hidden", "partial", "year", "code"];
export const LEVEL_TEXT: Record<ProtectionLevel, string> = { hidden: "hidden", partial: "partly masked", year: "year only", code: "shown as a code" };
const SCOPES: ProtectionScope[] = ["connection", "table", "field", "container", "queue"];
const CODE_KEY = "protection-code-key";
const PROOF = "protection-proof:";

/** One per store, so every caller sees the same rules and a change counts at once. */
const instances = new WeakMap<Store, Protection>();

/** The rules a person set for what agents and reports may not see. Enforced in guarded.ts. */
export class Protection {
  private readonly store: Store;
  private key?: string;
  /** Goes up with every change, to drop what was worked out from the rules. */
  private readonly versions = new Map<string, number>();

  private constructor(store: Store) {
    this.store = store;
  }

  static of(store: Store): Protection {
    let p = instances.get(store);
    if (!p) instances.set(store, (p = new Protection(store)));
    return p;
  }

  active(connectionId: string): ProtectionRule[] {
    return this.store.listProtection(connectionId).filter((r) => r.status === "active");
  }

  version(connectionId: string): number {
    return this.versions.get(connectionId) ?? 0;
  }

  /** The rules as they would be with some changes. */
  withChanges(connectionId: string, changes: ProtectionChange[]): ProtectionRule[] {
    const same = (a: ProtectionTarget, b: ProtectionTarget) => a.scope === b.scope && a.database === b.database && a.item === b.item && a.field === b.field;
    const kept = this.active(connectionId).filter((r) => !changes.some((c) => same(c, r)));
    const added = changes.filter((c) => c.level).map((c): ProtectionRule => ({ ...c, level: c.level!, id: "", connectionId, status: "active", reason: "", author: "person", createdAt: "" }));
    return [...kept, ...added];
  }

  /** What a person decided: applies at once. */
  change(connectionId: string, changes: ProtectionChange[], reason = "") {
    const suggested = this.store.listProtection(connectionId).filter((r) => r.status === "suggested");
    this.write(() => {
      for (const c of changes) {
        // An accepted suggestion keeps its reason.
        const why = reason || (suggested.find((r) => r.scope === c.scope && r.database === c.database && r.item === c.item && r.field === c.field)?.reason ?? "");
        if (c.level) this.store.addProtection(connectionId, c, { level: c.level, status: "active", author: "person", reason: why });
        else this.store.removeProtection(connectionId, c, "active");
      }
    });
    this.versions.set(connectionId, this.version(connectionId) + 1);
  }

  /** Drops suggestions, and leaves the rules as they are. */
  decline(connectionId: string, targets: ProtectionTarget[]) {
    this.write(() => {
      for (const t of targets) this.store.removeProtection(connectionId, t, "suggested");
    });
  }

  /**
   * What an agent proposes. It can only ask for more protection than there is: anything a rule
   * covers already is left alone, except that a masked field may become hidden.
   */
  propose(connectionId: string, items: (ProtectionChange & { reason?: string })[], author: "assistant" | "mcp", status: ProtectionRule["status"]): { added: ProtectionTarget[]; skipped: ProtectionTarget[] } {
    const rules = this.active(connectionId);
    const added: ProtectionTarget[] = [];
    const skipped: ProtectionTarget[] = [];
    this.write(() => {
      for (const item of items) {
        const covered = rules.some((r) => covers(r, item) && (r.scope !== "field" || r.level === "hidden" || item.level !== "hidden"));
        if (!item.level || covered) {
          skipped.push(item);
          continue;
        }
        this.store.addProtection(connectionId, item, { level: item.level, status, author, reason: item.reason });
        added.push(item);
      }
    });
    if (added.length && status === "active") this.versions.set(connectionId, this.version(connectionId) + 1);
    return { added, skipped };
  }

  private write(fn: () => void) {
    this.store.db.exec("BEGIN");
    try {
      fn();
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** The secret in every code, so that codes can't be matched against hashes of known emails. */
  codeKey(): string {
    if (this.key) return this.key;
    const saved = this.store.getSetting(CODE_KEY);
    if (saved) return (this.key = this.store.openSecret(saved));
    this.key = randomBytes(24).toString("hex");
    this.store.setSetting(CODE_KEY, this.store.sealSecret(this.key));
    return this.key;
  }

  /** Refuses when the whole connection is closed to agents and reports. */
  checkConnection(connectionId: string) {
    if (this.active(connectionId).some((r) => r.scope === "connection")) {
      const name = this.store.getConnection(connectionId)?.name ?? "This connection";
      throw protectedError(`"${name}" is protected: agents and reports can't use it. The person can change that in Protected data.`, [name]);
    }
  }

  isClosed(connectionId: string, scope: "table" | "container" | "queue", database: string, item: string): boolean {
    return this.active(connectionId).some((r) => r.scope === "connection" || (r.scope === scope && sameName(r.database, database) && sameName(r.item, item)));
  }

  /** The fields of one table with rules, by lower-case name. */
  fields(connectionId: string, database: string, table: string): Map<string, { name: string; level: ProtectionLevel }> {
    return new Map(
      this.active(connectionId)
        .filter((r) => r.scope === "field" && sameName(r.database, database) && sameName(r.item, table))
        .map((r) => [r.field.toLowerCase(), { name: r.field, level: r.level }]),
    );
  }

  // Proof that MySQL refuses hidden fields ---------------------------------------------

  private proofPrint(connectionId: string): string {
    const conn = this.store.getConnection(connectionId);
    const signIn = this.store.getAgentSignIn(connectionId);
    const hidden = this.active(connectionId)
      .filter((r) => r.level === "hidden")
      .map((r) => targetText(r))
      .sort();
    return createHash("sha256")
      .update(JSON.stringify([conn?.host, conn?.port, signIn?.user, signIn?.password, hidden]))
      .digest("hex");
  }

  saveProof(connectionId: string, ok: boolean) {
    this.store.setSetting(PROOF + connectionId, ok ? JSON.stringify({ at: new Date().toISOString(), print: this.proofPrint(connectionId) }) : null);
  }

  /** When the sign-in was last proven, if nothing it depends on changed since. */
  provenAt(connectionId: string): string | null {
    try {
      const saved = JSON.parse(this.store.getSetting(PROOF + connectionId) ?? "null") as { at: string; print: string } | null;
      return saved && saved.print === this.proofPrint(connectionId) ? saved.at : null;
    } catch {
      return null;
    }
  }
}

/** Whether a rule already takes in a target: itself, its table or its connection. */
export function covers(rule: ProtectionTarget, t: ProtectionTarget): boolean {
  if (rule.scope === "connection") return true;
  if (!sameName(rule.database, t.database) || !sameName(rule.item, t.item)) return false;
  if (rule.scope === "field") return t.scope === "field" && sameName(rule.field, t.field);
  return rule.scope === t.scope || (rule.scope === "table" && t.scope === "field");
}

export const sameName = (a: string, b: string) => normalizeName(a) === normalizeName(b);

export function targetText(t: ProtectionTarget): string {
  return t.scope === "connection" ? "the whole connection" : [t.database, t.item, t.field].filter(Boolean).join(".");
}

export function protectedError(message: string, targets: string[], cause?: unknown): DbError {
  return new DbError(message, { code: "protected", status: 403, protectedTargets: targets, cause });
}

export function fromRefusal(error: unknown): unknown {
  return error instanceof GuardRefusal ? protectedError(error.message, error.targets, error) : error;
}

/** Tables with rules, grouped for the query guard. */
export function protectedTables(rules: ProtectionRule[]): ProtectedTable[] {
  const out = new Map<string, ProtectedTable>();
  for (const r of rules) {
    if (r.scope !== "table" && r.scope !== "field") continue;
    const key = `${normalizeName(r.database)}\u0000${normalizeName(r.item)}`;
    let t = out.get(key);
    if (!t) out.set(key, (t = { schema: r.database, name: r.item, hidden: false, fields: new Map() }));
    if (r.scope === "table") t.hidden = true;
    else t.fields.set(r.field.toLowerCase(), { name: r.field, level: r.level });
  }
  return [...out.values()];
}

/** The views and functions that read protected tables, straight or through each other. */
export function findTainted(objects: { schema: string; name: string; kind: "view" | "function"; definition: string | null }[], tables: ProtectedTable[], dialect: "mysql" | "tsql"): TaintedObject[] {
  const via = new Map(tables.map((t) => [normalizeName(t.name), targetName(t)]));
  const out: TaintedObject[] = [];
  let rest = objects;
  for (let grew = true; grew; ) {
    grew = false;
    const names = new Set(via.keys());
    const next: typeof rest = [];
    for (const o of rest) {
      const hit = o.definition ? namesAny(o.definition, dialect, names) : "";
      if (hit === undefined) {
        next.push(o);
        continue;
      }
      const source = via.get(hit) ?? "something this sign-in can't see";
      out.push({ schema: o.schema, name: o.name, kind: o.kind, via: source });
      if (!via.has(normalizeName(o.name))) {
        via.set(normalizeName(o.name), source);
        grew = true;
      }
    }
    rest = next;
  }
  return out;
}

/** Whether a query takes every column of a table, as in SELECT *. */
export function readsAll(sql: string, dialect: SqlDialect): boolean {
  return /(\bselect|\bdistinct|\ball|\btop\s*\(?\s*\d+\s*\)?|,|\.)\s*\*/i.test(sql) || (dialect === "duckdb" && /(^|\()\s*(from|summarize|describe|desc|table)\b/i.test(sql));
}

/** Checks a target and level from the API or an agent against the kind of connection. */
export function parseChange(raw: unknown, kind: string): ProtectionChange {
  const v = (raw ?? {}) as Record<string, unknown>;
  const scope = v.scope as ProtectionScope;
  if (!SCOPES.includes(scope)) throw new DbError(`scope must be one of ${SCOPES.join(", ")}.`);
  const text = (x: unknown) => (typeof x === "string" ? x.trim() : "");
  const azure = kind === "azure-storage";
  if ((scope === "container" || scope === "queue") && !azure) throw new DbError("Containers and queues are only on Azure Storage connections.");
  const target: ProtectionTarget = {
    scope,
    database: scope === "connection" || azure ? "" : text(v.database),
    item: scope === "connection" ? "" : text(v.item),
    field: scope === "field" ? text(v.field) : "",
  };
  if (scope !== "connection" && !target.item) throw new DbError(`Name the ${scope === "field" ? "table" : scope}.`);
  if ((scope === "table" || scope === "field") && !azure && !target.database) throw new DbError("Name the database (or schema) of the table.");
  if (scope === "field" && !target.field) throw new DbError("Name the field.");
  const level = v.level === null ? null : (v.level as ProtectionLevel);
  if (level !== null && !LEVELS.includes(level)) throw new DbError(`level must be one of ${LEVELS.join(", ")}.`);
  if (scope !== "field" && level !== null && level !== "hidden") throw new DbError("Only fields can be masked. A table, container, queue or connection is hidden as a whole.");
  return { ...target, level };
}

// Azure Tables ------------------------------------------------------------------------------

/** The property names in an OData filter. */
export function odataNames(filter: string): string[] {
  return filter.replace(/'(?:[^']|'')*'/g, " ").match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? [];
}

/** What a level lets through of a value. The SQL in sql-guard.ts does the same. */
export function maskValue(value: string, level: ProtectionLevel, codeKey: string): { type: EdmType; value: string } | undefined {
  if (level === "partial") {
    const at = /^([^@ ])[^@ ]*@([^@ ]+)$/u.exec(value);
    const chars = [...value];
    return { type: "String", value: at ? `${at[1]}***@${at[2]}` : chars.length >= 8 ? `***${chars.slice(-4).join("")}` : "***" };
  }
  if (level === "year") {
    const year = /^(\d{4})-\d{2}-\d{2}/.exec(value)?.[1];
    return year ? { type: "Int32", value: String(Number(year)) } : undefined;
  }
  if (level === "code") return { type: "String", value: createHash("sha256").update(codeKey + value).digest("hex").slice(0, 16) };
  return undefined;
}

/** An entity without its hidden properties and with the others masked. */
export function safeEntity(e: AzureEntity, fields: Map<string, { level: ProtectionLevel }>, codeKey: string): AzureEntity {
  const key = (name: string, value: string) => {
    const level = fields.get(name.toLowerCase())?.level;
    return !level ? value : (maskValue(value, level, codeKey)?.value ?? "");
  };
  const properties: AzureEntity["properties"] = {};
  for (const [name, p] of Object.entries(e.properties)) {
    const level = fields.get(name.toLowerCase())?.level;
    const safe = level ? maskValue(p.value, level, codeKey) : p;
    if (safe) properties[name] = safe;
  }
  const timestamp = e.timestamp === undefined ? undefined : key("Timestamp", e.timestamp) || undefined;
  return { partitionKey: key("PartitionKey", e.partitionKey), rowKey: key("RowKey", e.rowKey), ...(timestamp ? { timestamp } : {}), properties };
}

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { Hono } from "hono";
import type { KnowledgeService } from "./knowledge.ts";
import type { Store } from "./store.ts";

/**
 * Backups: connections, saved queries and projects (members, model versions, reports, knowledge)
 * as one JSON file. Query history and assistant chats stay behind.
 *
 * Passwords and keys are only included with a passphrase. They are then sealed with AES-256-GCM
 * under a key derived from it with scrypt, so the file can move between DBober installs that have
 * different encryption keys. Restoring adds what is missing and leaves what is already there.
 */
export const BACKUP_FORMAT = "dbober-backup";
export const BACKUP_VERSION = 1;

/** In dependency order: parents first. */
export const BACKUP_TABLES = [
  "connections",
  "protection_rules",
  "saved_queries",
  "projects",
  "project_connections",
  "model_versions",
  "reports",
  "report_versions",
  "knowledge",
  "knowledge_revisions",
] as const;

type Row = Record<string, unknown>;

export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: number;
  app: string;
  createdAt: string;
  /** Set when passwords are included: how the passphrase key was derived. */
  secrets?: { kdf: "scrypt"; salt: string; N: number; r: number; p: number; check: string };
  tables: Partial<Record<(typeof BACKUP_TABLES)[number], Row[]>>;
}

export interface RestoreResult {
  added: Record<string, number>;
  skipped: number;
  /** Connections restored without their password (no passphrase given, or the backup has none). */
  withoutSecrets: number;
  /** Connections that were already here without a password and got it from this backup. */
  secretsFilled: number;
}

export class BackupError extends Error {
  readonly code?: "passphrase_required";
  constructor(message: string, code?: "passphrase_required") {
    super(message);
    this.code = code;
  }
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1 };
const CHECK = "dbober";

function deriveKey(passphrase: string, salt: Buffer, params = SCRYPT): Buffer {
  return scryptSync(passphrase, salt, 32, { N: params.N, r: params.r, p: params.p, maxmem: 128 * params.N * params.r * 2 });
}

function seal(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

function open(key: Buffer, sealed: string): string {
  const [iv, tag, data] = sealed.split(":");
  if (!iv || !tag || data === undefined) throw new BackupError("A password in this backup is damaged.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export function createBackup(store: Store, options: { passphrase?: string; app: string }): Backup {
  const passphrase = options.passphrase ?? "";
  if (passphrase && passphrase.length < 8) throw new BackupError("Use a passphrase of at least 8 characters.");
  let key: Buffer | undefined;
  let secrets: Backup["secrets"];
  if (passphrase) {
    const salt = randomBytes(16);
    key = deriveKey(passphrase, salt);
    secrets = { kdf: "scrypt", salt: salt.toString("base64"), ...SCRYPT, check: seal(key, CHECK) };
  }
  const tables: Backup["tables"] = {};
  for (const table of BACKUP_TABLES) {
    const rows = store.db.prepare(`SELECT * FROM ${table}`).all() as Row[];
    tables[table] =
      table === "connections"
        ? rows.map((r) => {
            const has = typeof r.password === "string" && r.password.length > 0;
            const agent = typeof r.agent_password === "string" && r.agent_password.length > 0;
            return {
              ...r,
              password: key && has ? seal(key, store.openSecret(r.password as string)) : null,
              has_secret: has,
              agent_password: key && agent ? seal(key, store.openSecret(r.agent_password as string)) : null,
            };
          })
        : rows;
  }
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, app: options.app, createdAt: new Date().toISOString(), ...(secrets ? { secrets } : {}), tables };
}

export function restoreBackup(store: Store, backup: unknown, passphrase = "", options: { withoutSecrets?: boolean; filled?: string[] } = {}): RestoreResult {
  const b = backup as Partial<Backup> | null;
  if (!b || typeof b !== "object" || b.format !== BACKUP_FORMAT) throw new BackupError("This is not a DBober backup file.");
  if (typeof b.version !== "number" || b.version > BACKUP_VERSION) throw new BackupError("This backup comes from a newer DBober. Update DBober, then restore it.");
  if (!b.tables || typeof b.tables !== "object") throw new BackupError("This backup has no data.");

  if (b.secrets && !passphrase && !options.withoutSecrets) {
    throw new BackupError("This backup includes passwords. Enter its passphrase to restore them.", "passphrase_required");
  }

  let key: Buffer | undefined;
  if (b.secrets && passphrase) {
    const s = b.secrets;
    key = deriveKey(passphrase, Buffer.from(s.salt, "base64"), { N: s.N, r: s.r, p: s.p });
    try {
      if (open(key, s.check) !== CHECK) throw new Error();
    } catch {
      throw new BackupError("That passphrase does not match this backup.");
    }
  }

  const result: RestoreResult = { added: {}, skipped: 0, withoutSecrets: 0, secretsFilled: 0 };
  store.db.exec("BEGIN");
  try {
    for (const table of BACKUP_TABLES) {
      const rows = b.tables[table];
      if (!Array.isArray(rows)) continue;
      const columns = new Set((store.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name)));
      let added = 0;
      for (const raw of rows) {
        if (!raw || typeof raw !== "object") continue;
        const row: Row = { ...raw };
        let missingSecret = false;
        if (table === "connections") {
          const sealed = row.password;
          row.password = null;
          if (typeof sealed === "string" && sealed && key) row.password = store.sealSecret(open(key, sealed));
          const agent = row.agent_password;
          row.agent_password = typeof agent === "string" && agent && key ? store.sealSecret(open(key, agent)) : null;
          // A connection that had a secret at export time but arrives without one.
          missingSecret = !row.password && Boolean(raw.has_secret ?? sealed);
        }
        const names = Object.keys(row).filter((k) => columns.has(k));
        if (!names.length) continue;
        const values = names.map((k) => toSqlValue(row[k]));
        const sql = `INSERT OR IGNORE INTO ${table} (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
        const changes = Number(store.db.prepare(sql).run(...values).changes);
        if (changes > 0) {
          added++;
          if (missingSecret) result.withoutSecrets++;
        } else {
          result.skipped++;
          // Already here, perhaps from an earlier restore without the passphrase: add the password it lacks.
          if (table === "connections" && row.password && typeof row.id === "string") {
            const filled = store.db
              .prepare("UPDATE connections SET password = ? WHERE id = ? AND (password IS NULL OR password = '')")
              .run(row.password as string, row.id);
            if (Number(filled.changes) > 0) {
              result.secretsFilled++;
              options.filled?.push(row.id);
            }
          }
        }
      }
      result.added[table] = added;
    }
    store.db.exec("COMMIT");
  } catch (error) {
    store.db.exec("ROLLBACK");
    if (error instanceof BackupError) throw error;
    throw new BackupError(`The backup could not be restored: ${(error as Error).message}`);
  }
  return result;
}

function toSqlValue(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" || typeof v === "string") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return Number(v);
  return JSON.stringify(v);
}

export function createBackupApi({
  store,
  knowledge,
  version,
  forget,
}: {
  store: Store;
  knowledge: KnowledgeService;
  version: string;
  /** Drops cached clients for a connection whose password changed. */
  forget?: (id: string) => Promise<void> | void;
}) {
  const api = new Hono();

  api.post("/backup/export", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { passphrase?: unknown };
    try {
      const backup = createBackup(store, { passphrase: typeof body.passphrase === "string" ? body.passphrase : "", app: version });
      const date = backup.createdAt.slice(0, 10);
      c.header("content-disposition", `attachment; filename="dbober-backup-${date}.json"`);
      return c.json(backup);
    } catch (error) {
      if (error instanceof BackupError) return c.json({ error: error.message }, 400);
      throw error;
    }
  });

  api.post("/backup/import", async (c) => {
    const body = (await c.req.json().catch(() => undefined)) as { backup?: unknown; passphrase?: unknown; withoutSecrets?: unknown } | undefined;
    if (!body) return c.json({ error: "Send the backup file's contents." }, 400);
    try {
      const filled: string[] = [];
      const result = restoreBackup(store, body.backup, typeof body.passphrase === "string" ? body.passphrase : "", {
        withoutSecrets: body.withoutSecrets === true,
        filled,
      });
      for (const id of filled) await forget?.(id);
      for (const p of store.listProjects()) knowledge.reindex(p);
      return c.json(result);
    } catch (error) {
      if (error instanceof BackupError) return c.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, 400);
      throw error;
    }
  });

  return api;
}

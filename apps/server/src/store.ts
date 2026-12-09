import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SecretBox } from "./crypto.ts";
import type { AzureStorageOptions, Connection, ConnectionInput, HistoryEntry, SavedQuery, SslOptions } from "./types.ts";

type Row = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  user TEXT NOT NULL,
  password TEXT,
  database TEXT,
  color TEXT NOT NULL DEFAULT 'none',
  read_only INTEGER NOT NULL DEFAULT 0,
  ssl TEXT NOT NULL DEFAULT '{"enabled":false}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id TEXT NOT NULL,
  database TEXT,
  sql TEXT NOT NULL,
  duration_ms INTEGER,
  rows INTEGER,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS history_by_connection ON history (connection_id, id DESC);
CREATE TABLE IF NOT EXISTS saved_queries (
  id TEXT PRIMARY KEY,
  connection_id TEXT,
  name TEXT NOT NULL,
  sql TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const HISTORY_LIMIT = 1000;

/** DBober's own data: saved connections (passwords encrypted), query history and saved queries. */
export class Store {
  readonly db: DatabaseSync;
  private readonly box: SecretBox;

  constructor(dataDir: string, box: SecretBox, file = "dbober.sqlite") {
    this.box = box;
    this.db = new DatabaseSync(file === ":memory:" ? file : join(dataDir, file));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after v1. */
  private migrate() {
    const columns = new Set((this.db.prepare("PRAGMA table_info(connections)").all() as Row[]).map((r) => String(r.name)));
    if (!columns.has("kind")) this.db.exec("ALTER TABLE connections ADD COLUMN kind TEXT NOT NULL DEFAULT 'mysql'");
    if (!columns.has("azure")) this.db.exec("ALTER TABLE connections ADD COLUMN azure TEXT");
  }

  close() {
    this.db.close();
  }

  // Connections -------------------------------------------------------------

  listConnections(): Connection[] {
    return (this.db.prepare("SELECT * FROM connections ORDER BY name COLLATE NOCASE").all() as Row[]).map(toConnection);
  }

  getConnection(id: string): Connection | undefined {
    const row = this.db.prepare("SELECT * FROM connections WHERE id = ?").get(id) as Row | undefined;
    return row ? toConnection(row) : undefined;
  }

  /** The decrypted password, for opening a connection. Never sent to the browser or the agent. */
  getPassword(id: string): string | undefined {
    const row = this.db.prepare("SELECT password FROM connections WHERE id = ?").get(id) as Row | undefined;
    const sealed = row?.password;
    return typeof sealed === "string" && sealed ? this.box.decrypt(sealed) : undefined;
  }

  createConnection(input: ConnectionInput): Connection {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO connections (id, kind, name, host, port, user, password, database, color, read_only, ssl, azure, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind ?? "mysql",
        input.name,
        input.host,
        input.port,
        input.user,
        input.password ? this.box.encrypt(input.password) : null,
        input.database || null,
        input.color,
        input.readOnly ? 1 : 0,
        JSON.stringify(input.ssl ?? { enabled: false }),
        input.azure ? JSON.stringify(input.azure) : null,
        now,
        now,
      );
    return this.getConnection(id)!;
  }

  updateConnection(id: string, input: ConnectionInput): Connection | undefined {
    if (!this.getConnection(id)) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE connections SET name = ?, host = ?, port = ?, user = ?, database = ?, color = ?, read_only = ?, ssl = ?, azure = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.name,
        input.host,
        input.port,
        input.user,
        input.database || null,
        input.color,
        input.readOnly ? 1 : 0,
        JSON.stringify(input.ssl ?? { enabled: false }),
        input.azure ? JSON.stringify(input.azure) : null,
        now,
        id,
      );
    if (input.password !== undefined) {
      this.db.prepare("UPDATE connections SET password = ? WHERE id = ?").run(input.password ? this.box.encrypt(input.password) : null, id);
    }
    return this.getConnection(id);
  }

  deleteConnection(id: string): boolean {
    this.db.prepare("DELETE FROM history WHERE connection_id = ?").run(id);
    this.db.prepare("UPDATE saved_queries SET connection_id = NULL WHERE connection_id = ?").run(id);
    return Number(this.db.prepare("DELETE FROM connections WHERE id = ?").run(id).changes) > 0;
  }

  // History -----------------------------------------------------------------

  addHistory(entry: Omit<HistoryEntry, "id" | "createdAt">) {
    this.db
      .prepare("INSERT INTO history (connection_id, database, sql, duration_ms, rows, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(entry.connectionId, entry.database, entry.sql, entry.durationMs, entry.rows, entry.error, new Date().toISOString());
    this.db
      .prepare("DELETE FROM history WHERE connection_id = ? AND id NOT IN (SELECT id FROM history WHERE connection_id = ? ORDER BY id DESC LIMIT ?)")
      .run(entry.connectionId, entry.connectionId, HISTORY_LIMIT);
  }

  listHistory(connectionId: string, search = "", limit = 200): HistoryEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM history WHERE connection_id = ? AND sql LIKE ? ORDER BY id DESC LIMIT ?")
      .all(connectionId, `%${search}%`, limit) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      connectionId: String(r.connection_id),
      database: (r.database as string | null) ?? null,
      sql: String(r.sql),
      durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
      rows: r.rows == null ? null : Number(r.rows),
      error: (r.error as string | null) ?? null,
      createdAt: String(r.created_at),
    }));
  }

  clearHistory(connectionId: string) {
    this.db.prepare("DELETE FROM history WHERE connection_id = ?").run(connectionId);
  }

  // Saved queries -----------------------------------------------------------

  listSavedQueries(): SavedQuery[] {
    return (this.db.prepare("SELECT * FROM saved_queries ORDER BY name COLLATE NOCASE").all() as Row[]).map(toSaved);
  }

  saveQuery(input: { id?: string; connectionId: string | null; name: string; sql: string }): SavedQuery {
    const now = new Date().toISOString();
    if (input.id && this.db.prepare("SELECT 1 FROM saved_queries WHERE id = ?").get(input.id)) {
      this.db
        .prepare("UPDATE saved_queries SET connection_id = ?, name = ?, sql = ?, updated_at = ? WHERE id = ?")
        .run(input.connectionId, input.name, input.sql, now, input.id);
      return toSaved(this.db.prepare("SELECT * FROM saved_queries WHERE id = ?").get(input.id) as Row);
    }
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO saved_queries (id, connection_id, name, sql, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, input.connectionId, input.name, input.sql, now, now);
    return toSaved(this.db.prepare("SELECT * FROM saved_queries WHERE id = ?").get(id) as Row);
  }

  deleteSavedQuery(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM saved_queries WHERE id = ?").run(id).changes) > 0;
  }
}

function toConnection(r: Row): Connection {
  return {
    id: String(r.id),
    kind: r.kind === "azure-storage" ? "azure-storage" : "mysql",
    name: String(r.name),
    host: String(r.host),
    port: Number(r.port),
    user: String(r.user),
    hasPassword: typeof r.password === "string" && r.password.length > 0,
    database: (r.database as string | null) ?? undefined,
    color: (r.color as Connection["color"]) ?? "none",
    readOnly: Number(r.read_only) === 1,
    ssl: JSON.parse(String(r.ssl ?? '{"enabled":false}')) as SslOptions,
    ...(r.azure ? { azure: JSON.parse(String(r.azure)) as AzureStorageOptions } : {}),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toSaved(r: Row): SavedQuery {
  return {
    id: String(r.id),
    connectionId: (r.connection_id as string | null) ?? null,
    name: String(r.name),
    sql: String(r.sql),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

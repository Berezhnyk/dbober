import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SecretBox } from "./crypto.ts";
import type {
  AzureStorageOptions,
  DeltaLakeOptions,
  FabricOptions,
  Connection,
  ConnectionInput,
  ConversationMeta,
  FilterHistoryEntry,
  HistoryEntry,
  KnowledgeHit,
  KnowledgeInput,
  KnowledgeItem,
  KnowledgeRevision,
  ModelProblem,
  ModelVersion,
  ModelVersionSummary,
  Project,
  ProjectConnection,
  ProjectInput,
  ProtectionLevel,
  ProtectionRule,
  ProtectionTarget,
  Report,
  ReportSpec,
  ReportVersionSummary,
  SavedQuery,
  SslOptions,
} from "./types.ts";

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
CREATE TABLE IF NOT EXISTS filter_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  connection_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  filter TEXT NOT NULL,
  used_at TEXT NOT NULL,
  UNIQUE (connection_id, table_name, filter)
);
CREATE TABLE IF NOT EXISTS saved_queries (
  id TEXT PRIMARY KEY,
  connection_id TEXT,
  name TEXT NOT NULL,
  sql TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_connections (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  alias TEXT NOT NULL,
  database TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, connection_id),
  UNIQUE (project_id, alias)
);
CREATE TABLE IF NOT EXISTS model_versions (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  yaml TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  valid INTEGER NOT NULL,
  problems TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, version)
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  spec TEXT NOT NULL,
  session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS report_versions (
  report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  spec TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (report_id, version)
);
CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  concepts TEXT NOT NULL DEFAULT '[]',
  entities TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  pinned INTEGER NOT NULL DEFAULT 0,
  query TEXT,
  params TEXT,
  enforce TEXT,
  author TEXT NOT NULL DEFAULT 'person',
  session_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_by_project ON knowledge (project_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS knowledge_revisions (
  item_id TEXT NOT NULL REFERENCES knowledge(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  snapshot TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  PRIMARY KEY (item_id, revision)
);
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
  title, body, tags, terms, item_id UNINDEXED, project_id UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS protection_rules (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  database TEXT NOT NULL DEFAULT '',
  item TEXT NOT NULL DEFAULT '',
  field TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  reason TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT 'person',
  created_at TEXT NOT NULL,
  UNIQUE (connection_id, scope, database, item, field, status)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  model_version INTEGER,
  created_at TEXT NOT NULL
);
`;

/** Connections with how many protection rules they have. */
const CONNECTIONS = `SELECT c.*,
  (SELECT COUNT(*) FROM protection_rules r WHERE r.connection_id = c.id AND r.status = 'active') AS protected_count,
  (SELECT COUNT(*) FROM protection_rules r WHERE r.connection_id = c.id AND r.status = 'suggested') AS suggested_count
  FROM connections c`;

const HISTORY_LIMIT = 1000;
/** Filters kept for each Azure table. */
const FILTER_LIMIT = 50;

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
    if (!columns.has("delta")) this.db.exec("ALTER TABLE connections ADD COLUMN delta TEXT");
    if (!columns.has("fabric")) this.db.exec("ALTER TABLE connections ADD COLUMN fabric TEXT");
    if (!columns.has("assistant")) this.db.exec("ALTER TABLE connections ADD COLUMN assistant INTEGER NOT NULL DEFAULT 1");
    if (!columns.has("tags")) this.db.exec("ALTER TABLE connections ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has("agent_user")) this.db.exec("ALTER TABLE connections ADD COLUMN agent_user TEXT");
    if (!columns.has("agent_password")) this.db.exec("ALTER TABLE connections ADD COLUMN agent_password TEXT");
  }

  close() {
    this.db.close();
  }

  // Settings ----------------------------------------------------------------

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Row | undefined;
    return typeof row?.value === "string" ? row.value : undefined;
  }

  /** Null removes the setting. */
  setSetting(key: string, value: string | null) {
    if (value === null) this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // Connections -------------------------------------------------------------

  listConnections(): Connection[] {
    return (this.db.prepare(`${CONNECTIONS} ORDER BY c.name COLLATE NOCASE`).all() as Row[]).map(toConnection);
  }

  getConnection(id: string): Connection | undefined {
    const row = this.db.prepare(`${CONNECTIONS} WHERE c.id = ?`).get(id) as Row | undefined;
    return row ? toConnection(row) : undefined;
  }

  /** For backups: a secret sealed with this instance's key, opened, and the reverse. */
  openSecret(sealed: string): string {
    return this.box.decrypt(sealed);
  }

  sealSecret(plain: string): string {
    return this.box.encrypt(plain);
  }

  /** The decrypted password, for opening a connection. Never sent to the browser or the agent. */
  getPassword(id: string): string | undefined {
    const row = this.db.prepare("SELECT password FROM connections WHERE id = ?").get(id) as Row | undefined;
    const sealed = row?.password;
    return typeof sealed === "string" && sealed ? this.box.decrypt(sealed) : undefined;
  }

  /** The sign-in agents and reports read with, decrypted. MySQL only; undefined when there is none. */
  getAgentSignIn(id: string): { user: string; password: string | undefined } | undefined {
    const row = this.db.prepare("SELECT agent_user, agent_password FROM connections WHERE id = ?").get(id) as Row | undefined;
    if (typeof row?.agent_user !== "string" || !row.agent_user) return undefined;
    return { user: row.agent_user, password: typeof row.agent_password === "string" && row.agent_password ? this.box.decrypt(row.agent_password) : undefined };
  }

  /** Null removes it. An undefined password keeps the saved one. */
  setAgentSignIn(id: string, signIn: { user: string; password?: string } | null) {
    if (!signIn) this.db.prepare("UPDATE connections SET agent_user = NULL, agent_password = NULL WHERE id = ?").run(id);
    else {
      this.db.prepare("UPDATE connections SET agent_user = ? WHERE id = ?").run(signIn.user, id);
      if (signIn.password !== undefined) this.db.prepare("UPDATE connections SET agent_password = ? WHERE id = ?").run(signIn.password ? this.box.encrypt(signIn.password) : null, id);
    }
  }

  createConnection(input: ConnectionInput): Connection {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO connections (id, kind, name, host, port, user, password, database, color, read_only, assistant, ssl, azure, delta, fabric, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        input.assistant === false ? 0 : 1,
        JSON.stringify(input.ssl ?? { enabled: false }),
        input.azure ? JSON.stringify(input.azure) : null,
        input.delta ? JSON.stringify(input.delta) : null,
        input.fabric ? JSON.stringify(input.fabric) : null,
        JSON.stringify(input.tags ?? []),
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
        `UPDATE connections SET name = ?, host = ?, port = ?, user = ?, database = ?, color = ?, read_only = ?, assistant = ?, ssl = ?, azure = ?, delta = ?, fabric = ?, tags = ?, updated_at = ?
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
        input.assistant === false ? 0 : 1,
        JSON.stringify(input.ssl ?? { enabled: false }),
        input.azure ? JSON.stringify(input.azure) : null,
        input.delta ? JSON.stringify(input.delta) : null,
        input.fabric ? JSON.stringify(input.fabric) : null,
        JSON.stringify(input.tags ?? []),
        now,
        id,
      );
    if (input.password !== undefined) {
      this.db.prepare("UPDATE connections SET password = ? WHERE id = ?").run(input.password ? this.box.encrypt(input.password) : null, id);
    }
    return this.getConnection(id);
  }

  /** Copies a connection with all its settings and its encrypted secret. History and saved queries stay with the original. */
  duplicateConnection(id: string, name?: string): Connection | undefined {
    const source = this.getConnection(id);
    if (!source) return undefined;
    const copyId = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO connections (id, kind, name, host, port, user, password, database, color, read_only, assistant, ssl, azure, delta, fabric, tags, agent_user, agent_password, created_at, updated_at)
         SELECT ?, kind, ?, host, port, user, password, database, color, read_only, assistant, ssl, azure, delta, fabric, tags, agent_user, agent_password, ?, ? FROM connections WHERE id = ?`,
      )
      .run(copyId, name?.trim() || this.copyName("connections", source.name), now, now, id);
    // The copy reads the same data, so it gets the same protection.
    for (const r of this.listProtection(id)) this.addProtection(copyId, r, r);
    return this.getConnection(copyId);
  }

  /** "Name (copy)", or "Name (copy 2)" and so on when that is taken. */
  private copyName(table: "connections" | "projects", name: string): string {
    const base = name.replace(/ \(copy(?: \d+)?\)$/, "");
    const taken = new Set((this.db.prepare(`SELECT name FROM ${table}`).all() as Row[]).map((r) => String(r.name)));
    let candidate = `${base} (copy)`;
    for (let n = 2; taken.has(candidate); n++) candidate = `${base} (copy ${n})`;
    return candidate;
  }

  deleteConnection(id: string): boolean {
    this.db.prepare("DELETE FROM history WHERE connection_id = ?").run(id);
    this.db.prepare("DELETE FROM filter_history WHERE connection_id = ?").run(id);
    this.db.prepare("UPDATE saved_queries SET connection_id = NULL WHERE connection_id = ?").run(id);
    return Number(this.db.prepare("DELETE FROM connections WHERE id = ?").run(id).changes) > 0;
  }

  // Protected data ------------------------------------------------------------

  listProtection(connectionId: string): ProtectionRule[] {
    return (this.db.prepare("SELECT * FROM protection_rules WHERE connection_id = ? ORDER BY scope <> 'connection', database, item, field, status").all(connectionId) as Row[]).map(toRule);
  }

  /** Adds a rule, or changes the level of the one that is there. An active rule replaces a suggestion for the same thing. */
  addProtection(connectionId: string, target: ProtectionTarget, rule: { level: ProtectionLevel; status: ProtectionRule["status"]; reason?: string; author: ProtectionRule["author"] }) {
    this.db
      .prepare(
        `INSERT INTO protection_rules (id, connection_id, scope, database, item, field, level, status, reason, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (connection_id, scope, database, item, field, status) DO UPDATE SET level = excluded.level, reason = CASE WHEN excluded.reason = '' THEN reason ELSE excluded.reason END`,
      )
      .run(randomUUID(), connectionId, target.scope, target.database, target.item, target.field, rule.level, rule.status, rule.reason ?? "", rule.author, new Date().toISOString());
    if (rule.status === "active") this.removeProtection(connectionId, target, "suggested");
  }

  removeProtection(connectionId: string, target: ProtectionTarget, status: ProtectionRule["status"]) {
    this.db
      .prepare("DELETE FROM protection_rules WHERE connection_id = ? AND scope = ? AND database = ? AND item = ? AND field = ? AND status = ?")
      .run(connectionId, target.scope, target.database, target.item, target.field, status);
  }

  /** Whether anything is kept from agents: a rule, or a connection with assistant access off. */
  keepsDataFromAgents(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM protection_rules WHERE status = 'active' UNION ALL SELECT 1 FROM connections WHERE assistant = 0 LIMIT 1").get());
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

  /** Remembers a filter used on an Azure table; one used before moves to the top. */
  addFilter(connectionId: string, table: string, filter: string) {
    this.db.prepare("DELETE FROM filter_history WHERE connection_id = ? AND table_name = ? AND filter = ?").run(connectionId, table, filter);
    this.db.prepare("INSERT INTO filter_history (connection_id, table_name, filter, used_at) VALUES (?, ?, ?, ?)").run(connectionId, table, filter, new Date().toISOString());
    this.db
      .prepare(
        "DELETE FROM filter_history WHERE connection_id = ? AND table_name = ? AND id NOT IN (SELECT id FROM filter_history WHERE connection_id = ? AND table_name = ? ORDER BY id DESC LIMIT ?)",
      )
      .run(connectionId, table, connectionId, table, FILTER_LIMIT);
  }

  listFilters(connectionId: string, table: string): FilterHistoryEntry[] {
    const rows = this.db.prepare("SELECT filter, used_at FROM filter_history WHERE connection_id = ? AND table_name = ? ORDER BY id DESC").all(connectionId, table) as Row[];
    return rows.map((r) => ({ filter: String(r.filter), usedAt: String(r.used_at) }));
  }

  /** Forgets one filter of a table, or all of them. */
  removeFilters(connectionId: string, table: string, filter?: string) {
    if (filter == null) this.db.prepare("DELETE FROM filter_history WHERE connection_id = ? AND table_name = ?").run(connectionId, table);
    else this.db.prepare("DELETE FROM filter_history WHERE connection_id = ? AND table_name = ? AND filter = ?").run(connectionId, table, filter);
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

  // Projects ----------------------------------------------------------------

  listProjects(): Project[] {
    return (this.db.prepare("SELECT * FROM projects ORDER BY name COLLATE NOCASE").all() as Row[]).map((r) => this.toProject(r));
  }

  getProject(id: string): Project | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
    return row ? this.toProject(row) : undefined;
  }

  createProject(input: ProjectInput): Project {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare("INSERT INTO projects (id, name, description, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, input.name, input.description ?? "", input.color ?? "none", now, now);
    if (input.connections) this.setProjectConnections(id, input.connections);
    return this.getProject(id)!;
  }

  updateProject(id: string, input: ProjectInput): Project | undefined {
    if (!this.getProject(id)) return undefined;
    this.db
      .prepare("UPDATE projects SET name = ?, description = ?, color = ?, updated_at = ? WHERE id = ?")
      .run(input.name, input.description ?? "", input.color ?? "none", new Date().toISOString(), id);
    if (input.connections) this.setProjectConnections(id, input.connections);
    return this.getProject(id);
  }

  setProjectConnections(id: string, connections: ProjectConnection[]) {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM project_connections WHERE project_id = ?").run(id);
      const insert = this.db.prepare("INSERT INTO project_connections (project_id, connection_id, alias, database, position) VALUES (?, ?, ?, ?, ?)");
      connections.forEach((c, i) => insert.run(id, c.connectionId, c.alias, c.database || null, i));
      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Copies a project: settings, connection links, every semantic model version, knowledge items with
   * their revisions, and reports with their versions. Ids inside report specs and knowledge snapshots
   * are pointed at the copies. Conversations are not copied.
   */
  duplicateProject(id: string, name?: string): Project | undefined {
    const source = this.getProject(id);
    if (!source) return undefined;
    const copyId = randomUUID();
    const now = new Date().toISOString();
    const ids = new Map<string, string>([[id, copyId]]);
    const remap = (json: string) => {
      let out = json;
      for (const [from, to] of ids) out = out.split(from).join(to);
      return out;
    };
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("INSERT INTO projects (id, name, description, color, created_at, updated_at) SELECT ?, ?, description, color, ?, ? FROM projects WHERE id = ?")
        .run(copyId, name?.trim() || this.copyName("projects", source.name), now, now, id);
      this.db
        .prepare("INSERT INTO project_connections (project_id, connection_id, alias, database, position) SELECT ?, connection_id, alias, database, position FROM project_connections WHERE project_id = ?")
        .run(copyId, id);
      this.db
        .prepare(
          "INSERT INTO model_versions (project_id, version, yaml, message, valid, problems, created_at) SELECT ?, version, yaml, message, valid, problems, created_at FROM model_versions WHERE project_id = ?",
        )
        .run(copyId, id);

      const items = this.db.prepare("SELECT id FROM knowledge WHERE project_id = ?").all(id) as Row[];
      for (const r of items) ids.set(String(r.id), randomUUID());
      const reports = this.db.prepare("SELECT id FROM reports WHERE project_id = ?").all(id) as Row[];
      for (const r of reports) ids.set(String(r.id), randomUUID());

      const copyItem = this.db.prepare(
        `INSERT INTO knowledge (id, project_id, kind, title, body, tags, concepts, entities, status, pinned, query, params, enforce, author, session_id, revision, created_at, updated_at)
         SELECT ?, ?, kind, title, body, tags, concepts, entities, status, pinned, query, params, enforce, author, NULL, revision, created_at, updated_at FROM knowledge WHERE id = ?`,
      );
      const revisions = this.db.prepare("SELECT * FROM knowledge_revisions WHERE item_id = ?");
      const addRevision = this.db.prepare("INSERT INTO knowledge_revisions (item_id, revision, note, snapshot, changed_at) VALUES (?, ?, ?, ?, ?)");
      const copyFts = this.db.prepare(
        "INSERT INTO knowledge_fts (title, body, tags, terms, item_id, project_id) SELECT title, body, tags, terms, ?, ? FROM knowledge_fts WHERE item_id = ?",
      );
      for (const r of items) {
        const from = String(r.id);
        const to = ids.get(from)!;
        copyItem.run(to, copyId, from);
        for (const rev of revisions.all(from) as Row[]) {
          const snapshot = JSON.parse(remap(String(rev.snapshot))) as KnowledgeItem;
          snapshot.sessionId = null;
          addRevision.run(to, rev.revision as number, rev.note as string, JSON.stringify(snapshot), rev.changed_at as string);
        }
        copyFts.run(to, copyId, from);
      }

      const reportRow = this.db.prepare("SELECT * FROM reports WHERE id = ?");
      const addReport = this.db.prepare("INSERT INTO reports (id, project_id, version, spec, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)");
      const reportVersions = this.db.prepare("SELECT * FROM report_versions WHERE report_id = ?");
      const addReportVersion = this.db.prepare("INSERT INTO report_versions (report_id, version, spec, message, created_at) VALUES (?, ?, ?, ?, ?)");
      for (const r of reports) {
        const from = String(r.id);
        const to = ids.get(from)!;
        const row = reportRow.get(from) as Row;
        addReport.run(to, copyId, row.version as number, remap(String(row.spec)), row.created_at as string, row.updated_at as string);
        for (const v of reportVersions.all(from) as Row[]) addReportVersion.run(to, v.version as number, remap(String(v.spec)), v.message as string, v.created_at as string);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.getProject(copyId);
  }

  deleteProject(id: string): boolean {
    this.db.prepare("DELETE FROM knowledge_fts WHERE project_id = ?").run(id);
    return Number(this.db.prepare("DELETE FROM projects WHERE id = ?").run(id).changes) > 0;
  }

  private toProject(r: Row): Project {
    const id = String(r.id);
    const connections = (this.db.prepare("SELECT * FROM project_connections WHERE project_id = ? ORDER BY position, alias").all(id) as Row[]).map((c) => ({
      connectionId: String(c.connection_id),
      alias: String(c.alias),
      database: (c.database as string | null) ?? null,
    }));
    const version = this.db.prepare("SELECT MAX(version) AS v FROM model_versions WHERE project_id = ?").get(id) as Row;
    const reports = this.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE project_id = ?").get(id) as Row;
    const knowledge = this.db
      .prepare("SELECT SUM(status = 'approved') AS approved, SUM(status = 'draft') AS drafts FROM knowledge WHERE project_id = ?")
      .get(id) as Row;
    return {
      id,
      name: String(r.name),
      description: String(r.description ?? ""),
      color: (r.color as Project["color"]) ?? "none",
      connections,
      modelVersion: Number(version.v ?? 0),
      reportCount: Number(reports.n ?? 0),
      knowledgeCount: Number(knowledge.approved ?? 0),
      knowledgeDrafts: Number(knowledge.drafts ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // Semantic model versions -------------------------------------------------

  /** Saves a new version; versions are never overwritten. */
  addModelVersion(projectId: string, yaml: string, message: string, problems: ModelProblem[]): ModelVersion {
    const valid = !problems.some((p) => p.severity === "error");
    const next = Number((this.db.prepare("SELECT MAX(version) AS v FROM model_versions WHERE project_id = ?").get(projectId) as Row).v ?? 0) + 1;
    this.db
      .prepare("INSERT INTO model_versions (project_id, version, yaml, message, valid, problems, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(projectId, next, yaml, message, valid ? 1 : 0, JSON.stringify(problems), new Date().toISOString());
    this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), projectId);
    return this.getModelVersion(projectId, next)!;
  }

  listModelVersions(projectId: string): ModelVersionSummary[] {
    return (this.db.prepare("SELECT version, message, valid, problems, created_at FROM model_versions WHERE project_id = ? ORDER BY version DESC").all(projectId) as Row[]).map(
      (r) => ({
        version: Number(r.version),
        message: String(r.message),
        valid: Number(r.valid) === 1,
        errorCount: (JSON.parse(String(r.problems)) as ModelProblem[]).filter((p) => p.severity === "error").length,
        createdAt: String(r.created_at),
      }),
    );
  }

  /** A version, or the latest one when version is omitted. `validOnly` picks the latest valid one. */
  getModelVersion(projectId: string, version?: number, validOnly = false): ModelVersion | undefined {
    const row = (
      version != null
        ? this.db.prepare("SELECT * FROM model_versions WHERE project_id = ? AND version = ?").get(projectId, version)
        : this.db.prepare(`SELECT * FROM model_versions WHERE project_id = ? ${validOnly ? "AND valid = 1" : ""} ORDER BY version DESC LIMIT 1`).get(projectId)
    ) as Row | undefined;
    if (!row) return undefined;
    const problems = JSON.parse(String(row.problems)) as ModelProblem[];
    return {
      projectId,
      version: Number(row.version),
      yaml: String(row.yaml),
      message: String(row.message),
      valid: Number(row.valid) === 1,
      errorCount: problems.filter((p) => p.severity === "error").length,
      problems,
      createdAt: String(row.created_at),
    };
  }

  // Reports -----------------------------------------------------------------

  listReports(projectId: string): Report[] {
    return (this.db.prepare("SELECT * FROM reports WHERE project_id = ? ORDER BY updated_at DESC").all(projectId) as Row[]).map(toReport);
  }

  getReport(id: string): Report | undefined {
    const row = this.db.prepare("SELECT * FROM reports WHERE id = ?").get(id) as Row | undefined;
    return row ? toReport(row) : undefined;
  }

  createReport(projectId: string, spec: ReportSpec, sessionId: string | null, message = "Created"): Report {
    const id = randomUUID();
    const now = new Date().toISOString();
    const json = JSON.stringify(spec);
    this.db.prepare("INSERT INTO reports (id, project_id, version, spec, session_id, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?)").run(id, projectId, json, sessionId, now, now);
    this.db.prepare("INSERT INTO report_versions (report_id, version, spec, message, created_at) VALUES (?, 1, ?, ?, ?)").run(id, json, message, now);
    return this.getReport(id)!;
  }

  /** Saves a new version of a report. */
  updateReport(id: string, spec: ReportSpec, message = ""): Report | undefined {
    const current = this.getReport(id);
    if (!current) return undefined;
    const now = new Date().toISOString();
    const json = JSON.stringify(spec);
    const version = current.version + 1;
    this.db.prepare("UPDATE reports SET version = ?, spec = ?, updated_at = ? WHERE id = ?").run(version, json, now, id);
    this.db.prepare("INSERT INTO report_versions (report_id, version, spec, message, created_at) VALUES (?, ?, ?, ?, ?)").run(id, version, json, message, now);
    return this.getReport(id);
  }

  listReportVersions(id: string): ReportVersionSummary[] {
    return (this.db.prepare("SELECT version, message, created_at FROM report_versions WHERE report_id = ? ORDER BY version DESC").all(id) as Row[]).map((r) => ({
      version: Number(r.version),
      message: String(r.message),
      createdAt: String(r.created_at),
    }));
  }

  getReportVersion(id: string, version: number): ReportSpec | undefined {
    const row = this.db.prepare("SELECT spec FROM report_versions WHERE report_id = ? AND version = ?").get(id, version) as Row | undefined;
    return row ? (JSON.parse(String(row.spec)) as ReportSpec) : undefined;
  }

  deleteReport(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM reports WHERE id = ?").run(id).changes) > 0;
  }

  // Knowledge ---------------------------------------------------------------

  listKnowledge(projectId: string, filter: { status?: string; kind?: string } = {}): KnowledgeItem[] {
    const where = ["project_id = ?"];
    const args: string[] = [projectId];
    if (filter.status) (where.push("status = ?"), args.push(filter.status));
    if (filter.kind) (where.push("kind = ?"), args.push(filter.kind));
    return (this.db.prepare(`SELECT * FROM knowledge WHERE ${where.join(" AND ")} ORDER BY pinned DESC, updated_at DESC`).all(...args) as Row[]).map(toKnowledge);
  }

  getKnowledge(id: string): KnowledgeItem | undefined {
    const row = this.db.prepare("SELECT * FROM knowledge WHERE id = ?").get(id) as Row | undefined;
    return row ? toKnowledge(row) : undefined;
  }

  /** `terms` are extra words the search should match: linked concepts and their synonyms. */
  createKnowledge(projectId: string, input: KnowledgeInput, meta: { author: "person" | "assistant"; sessionId?: string | null; note?: string; terms?: string }): KnowledgeItem {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO knowledge (id, project_id, kind, title, body, tags, concepts, entities, status, pinned, query, params, enforce, author, session_id, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, projectId, ...knowledgeColumns(input), meta.author, meta.sessionId ?? null, now, now);
    const item = this.getKnowledge(id)!;
    this.recordRevision(item, meta.note ?? "Created");
    this.indexKnowledge(item, meta.terms ?? "");
    return item;
  }

  updateKnowledge(id: string, input: KnowledgeInput, note = "", terms = ""): KnowledgeItem | undefined {
    const current = this.getKnowledge(id);
    if (!current) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE knowledge SET kind = ?, title = ?, body = ?, tags = ?, concepts = ?, entities = ?, status = ?, pinned = ?, query = ?, params = ?, enforce = ?,
         revision = revision + 1, updated_at = ? WHERE id = ?`,
      )
      .run(...knowledgeColumns(input), now, id);
    const item = this.getKnowledge(id)!;
    this.recordRevision(item, note);
    this.indexKnowledge(item, terms);
    return item;
  }

  deleteKnowledge(id: string): boolean {
    this.db.prepare("DELETE FROM knowledge_fts WHERE item_id = ?").run(id);
    return Number(this.db.prepare("DELETE FROM knowledge WHERE id = ?").run(id).changes) > 0;
  }

  knowledgeRevisions(id: string): KnowledgeRevision[] {
    return (this.db.prepare("SELECT * FROM knowledge_revisions WHERE item_id = ? ORDER BY revision DESC").all(id) as Row[]).map((r) => ({
      revision: Number(r.revision),
      note: String(r.note),
      item: JSON.parse(String(r.snapshot)) as KnowledgeItem,
      changedAt: String(r.changed_at),
    }));
  }

  private recordRevision(item: KnowledgeItem, note: string) {
    this.db
      .prepare("INSERT INTO knowledge_revisions (item_id, revision, note, snapshot, changed_at) VALUES (?, ?, ?, ?, ?)")
      .run(item.id, item.revision, note, JSON.stringify(item), item.updatedAt);
  }

  indexKnowledge(item: KnowledgeItem, terms: string) {
    this.db.prepare("DELETE FROM knowledge_fts WHERE item_id = ?").run(item.id);
    this.db
      .prepare("INSERT INTO knowledge_fts (title, body, tags, terms, item_id, project_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(item.title, item.body, item.tags.join(" "), [item.kind, ...item.concepts, ...item.entities, terms].join(" "), item.id, item.projectId);
  }

  /** Full-text search over a project's knowledge, best match first. `match` is an FTS5 query. */
  searchKnowledge(projectId: string, match: string, options: { limit?: number; status?: string } = {}): KnowledgeHit[] {
    if (!match.trim()) return [];
    const rows = this.db
      .prepare(
        `SELECT k.*, snippet(knowledge_fts, 1, char(1), char(2), '…', 16) AS snip
         FROM knowledge_fts JOIN knowledge k ON k.id = knowledge_fts.item_id
         WHERE knowledge_fts MATCH ? AND knowledge_fts.project_id = ? ${options.status ? "AND k.status = ?" : ""}
         ORDER BY bm25(knowledge_fts, 4.0, 1.0, 2.0, 2.0) LIMIT ?`,
      )
      .all(...[match, projectId, ...(options.status ? [options.status] : []), options.limit ?? 8]) as Row[];
    return rows.map((r) => ({ item: toKnowledge(r), snippet: String(r.snip ?? "") }));
  }

  // Conversations -----------------------------------------------------------

  /** Records which project and model version a conversation started with. Keeps the first record. */
  recordConversation(sessionId: string, projectId: string, modelVersion: number | null) {
    this.db
      .prepare("INSERT OR IGNORE INTO conversations (session_id, project_id, model_version, created_at) VALUES (?, ?, ?, ?)")
      .run(sessionId, projectId, modelVersion, new Date().toISOString());
  }

  listConversations(projectId: string): ConversationMeta[] {
    return (this.db.prepare("SELECT * FROM conversations WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[]).map((r) => ({
      sessionId: String(r.session_id),
      projectId: String(r.project_id),
      modelVersion: r.model_version == null ? null : Number(r.model_version),
      createdAt: String(r.created_at),
    }));
  }
}

function toConnection(r: Row): Connection {
  return {
    id: String(r.id),
    kind: r.kind === "azure-storage" || r.kind === "delta" || r.kind === "fabric" ? r.kind : "mysql",
    name: String(r.name),
    host: String(r.host),
    port: Number(r.port),
    user: String(r.user),
    hasPassword: typeof r.password === "string" && r.password.length > 0,
    database: (r.database as string | null) ?? undefined,
    color: (r.color as Connection["color"]) ?? "none",
    tags: readTags(r.tags),
    readOnly: Number(r.read_only) === 1,
    assistant: r.assistant === undefined || r.assistant === null || Number(r.assistant) === 1,
    ssl: JSON.parse(String(r.ssl ?? '{"enabled":false}')) as SslOptions,
    ...(r.azure ? { azure: JSON.parse(String(r.azure)) as AzureStorageOptions } : {}),
    ...(r.delta ? { delta: JSON.parse(String(r.delta)) as DeltaLakeOptions } : {}),
    ...(r.fabric ? { fabric: JSON.parse(String(r.fabric)) as FabricOptions } : {}),
    protectedCount: Number(r.protected_count ?? 0),
    suggestedCount: Number(r.suggested_count ?? 0),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toRule(r: Row): ProtectionRule {
  return {
    id: String(r.id),
    connectionId: String(r.connection_id),
    scope: r.scope as ProtectionRule["scope"],
    database: String(r.database),
    item: String(r.item),
    field: String(r.field),
    level: r.level as ProtectionLevel,
    status: r.status === "suggested" ? "suggested" : "active",
    reason: String(r.reason),
    author: r.author as ProtectionRule["author"],
    createdAt: String(r.created_at),
  };
}

function readTags(value: unknown): string[] {
  try {
    const tags = JSON.parse(String(value ?? "[]")) as unknown;
    return Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string" && t.length > 0) : [];
  } catch {
    return [];
  }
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

function toReport(r: Row): Report {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    version: Number(r.version),
    spec: JSON.parse(String(r.spec)) as ReportSpec,
    sessionId: (r.session_id as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function knowledgeColumns(i: KnowledgeInput) {
  return [
    i.kind,
    i.title,
    i.body,
    JSON.stringify(i.tags ?? []),
    JSON.stringify(i.concepts ?? []),
    JSON.stringify(i.entities ?? []),
    i.status ?? "draft",
    i.pinned ? 1 : 0,
    i.query ? JSON.stringify(i.query) : null,
    i.params?.length ? JSON.stringify(i.params) : null,
    i.enforce ? JSON.stringify(i.enforce) : null,
  ] as const;
}

function toKnowledge(r: Row): KnowledgeItem {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    kind: String(r.kind) as KnowledgeItem["kind"],
    title: String(r.title),
    body: String(r.body),
    tags: JSON.parse(String(r.tags)) as string[],
    concepts: JSON.parse(String(r.concepts)) as string[],
    entities: JSON.parse(String(r.entities)) as string[],
    status: String(r.status) as KnowledgeItem["status"],
    pinned: Number(r.pinned) === 1,
    ...(r.query ? { query: JSON.parse(String(r.query)) } : {}),
    ...(r.params ? { params: JSON.parse(String(r.params)) } : {}),
    ...(r.enforce ? { enforce: JSON.parse(String(r.enforce)) } : {}),
    author: r.author === "assistant" ? "assistant" : "person",
    sessionId: (r.session_id as string | null) ?? null,
    revision: Number(r.revision),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

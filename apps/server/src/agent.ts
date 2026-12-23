import { join } from "node:path";
import {
  createAgentServer,
  defineTool,
  fileStorage,
  lmStudio,
  ollama,
  Type,
  ui,
  type AgentUser,
  type Hook,
  type OpenAICompatibleProviderConfig,
  type TableColumn,
} from "@klymbak/server";
import { createAzureTools } from "./agent-azure.ts";
import { connectionAccessHook } from "./assistant-access.ts";
import type { PasswordAuth } from "./auth.ts";
import type { AzureStorageService } from "./azure.ts";
import { CONNECTION_KINDS, typeOf } from "./connections/index.ts";
import type { SqlEngines } from "./engines.ts";
import { agentQueries, STOPPED_TEXT } from "./agent-queries.ts";
import { log } from "./log.ts";
import { GuardedAzure, GuardedSql, noteText, warningText } from "./guarded.ts";
import { DbError, toDbError } from "./mysql.ts";
import { LEVEL_TEXT, Protection } from "./protection.ts";
import { createProtectionTools } from "./agent-protection.ts";
import { dialectOf, firstKeyword, mayRead, splitStatements, statementKind, stripComments } from "./sql.ts";
import type { Store } from "./store.ts";
import type { ProtectionLevel, ResultSet } from "./types.ts";

export interface AgentDeps {
  store: Store;
  db: SqlEngines;
  azure: AzureStorageService;
  auth: PasswordAuth;
  dataDir: string;
  agentMaxRows: number;
  queryTimeoutMs: number;
  lmStudioUrl?: string;
  ollamaUrl?: string;
  defaultModel?: string;
}

const USER: AgentUser = { id: "local", name: "You", roles: ["admin"] };

const SYSTEM_PROMPT = `You are DBober's database assistant. DBober is a web client for MySQL databases, Delta Lake tables, Microsoft Fabric lakehouses and Azure Storage accounts. The person you talk to is a developer or DBA working with their own data.

How to work:
- Saved connections are identified by id. Start with list_connections when you do not know which one is meant; the screen context usually tells you the connection and database the person has open.
- Look before you write SQL: use list_tables, describe_table and get_relations to learn the schema instead of guessing column names.
- Use run_query for anything that reads (SELECT, SHOW, EXPLAIN, DESCRIBE). Add a LIMIT to exploratory queries. The person sees the full result as a table under your tool call, so do not repeat rows back; summarise what matters.
- Use execute_statement for anything that changes data or schema, one statement per call. The person approves the exact SQL before it runs and may edit it. State what the statement will do in one sentence before calling it. For UPDATE or DELETE, first check how many rows match with a SELECT COUNT(*).
- When the person wants a query to keep or tweak, call open_in_editor so it lands in a new editor tab.
- Explaining slow queries: run EXPLAIN (or EXPLAIN ANALYZE for a SELECT), look at the indexes with describe_table, and suggest concrete index or query changes.
- Never ask for or reveal passwords. Write MySQL 8 SQL and quote identifiers with backticks when needed.

Protected data:
- The person can protect fields, tables, containers, queues and whole connections from you and from reports. DBober leaves hidden fields out of every result and masks others; a query that names a hidden field is refused. The person still sees everything in their own table view and SQL editor.
- When something is protected, say so in one sentence, name it, and go on without it. Never look for another way to the values, such as guessing with filters, and never ask the person to paste them.
- Masked values are not real: do not count, compare or join on partly masked ones as if they were. A field shown as a code has the same code for the same value, so it can be counted, grouped and joined within one connection.
- When you see fields that look personal or secret (emails, phone numbers, names, addresses, birth dates, bank details, passwords, tokens) and are not protected, or the person asks what should be, use list_protected_data and offer suggest_protection. You can only add protection. Only the person can loosen or remove it, in Protected data in the connection's menu.

Delta Lake connections (type "delta" in list_connections) are read-only lakes queried with DuckDB SQL:
- Each Delta table is a view named schema.table; the schema is "main" for tables right under the lake's location, otherwise its top folder. list_databases lists the schemas, list_tables the tables.
- Write DuckDB SQL, not MySQL: double quotes for identifiers, date_trunc / strftime for dates, ILIKE, GROUP BY ALL, SUMMARIZE table for a quick profile. Only SELECT, DESCRIBE, SHOW and EXPLAIN run; execute_statement is refused.
- describe_table shows the Delta version, partition columns and the table path. delta_history lists the commits (version, time, operation, metrics). To read an older state, query FROM delta_scan('<path>', version => N) or delta_scan('<path>', timestamp => TIMESTAMPTZ '2026-01-01 00:00:00+00').
- Filter on partition columns when you can: Delta skips whole files for them. When a tool warns that a table's partition columns are misread, do not filter, group or join on them there, and say so.

Fabric SQL connections (type "fabric" in list_connections) are read-only lakehouses or warehouses in Microsoft Fabric, queried with T-SQL:
- list_databases lists the schemas of the one lakehouse the connection names. Write tables as schema.table; only dbo may be left out.
- Write T-SQL, not MySQL: [brackets] for identifiers, SELECT TOP (100) instead of LIMIT, OFFSET ... FETCH NEXT with an ORDER BY for pages, DATEADD / DATEDIFF / DATETRUNC and CAST(x AS date) for dates, STRING_AGG. No recursive CTEs, FOR XML, or EXPLAIN.
- Only SELECT, WITH and DECLARE run; execute_statement is refused. Tables can be huge: select the columns you need and filter, on the date column when there is one.

Azure Storage connections (type "azure-storage" in list_connections) have no SQL:
- Start with list_storage to see the account's tables, blob containers and queues.
- Tables: query_entities with an OData filter (PartitionKey eq 'x' and Age gt 30); filtering on PartitionKey (and RowKey) is fast, other properties scan the table. Look at a few entities before writing, since every entity can have different properties. Change data with save_entity (prefer mode "merge" for edits, so properties you do not send keep their values and types) and delete_entity.
- Blobs: list_blobs browses folder by folder; read_blob reads text files. write_blob and delete_blob change them.
- Queues: peek_messages looks without changing anything. send_message adds one, remove_messages dequeues or clears.
- Every write waits for the person's approval, and read-only connections refuse them. Use manage_storage to create or delete tables, containers and queues.`;

/** DBober's database tools and the hook that keeps read-only connections read-only. */
export function createDbTools({ store, agentMaxRows, queryTimeoutMs, ...services }: Pick<AgentDeps, "store" | "db" | "azure" | "agentMaxRows" | "queryTimeoutMs">) {
  // From here on, only what the protection rules let through.
  const db = new GuardedSql(store, services.db);
  const azure = new GuardedAzure(store, services.azure);
  const protection = Protection.of(store);
  const closed = (id: string) => protection.active(id).some((r) => r.scope === "connection");
  const connectionName = (id: string) => db.connection(id).name;
  const isDelta = (id: string) => db.isDelta(id);
  /** Unknown connections count as MySQL: the engine reports them. */
  const dialect = (id: string) => dialectOf(isDelta(id) ? "delta" : store.getConnection(id)?.kind);
  const errorText = (id: string, error: unknown) => {
    log.failed(error);
    const e = toDbError(error);
    let engine = "MySQL";
    try {
      engine = { mysql: "MySQL", duckdb: "DuckDB (Delta Lake)", tsql: "Fabric SQL" }[dialect(id)];
    } catch {
      /* unknown connection */
    }
    if (e.code === "protected") return `Protected data: ${e.message}`;
    return `${engine} error${e.code ? ` ${e.code}` : ""}: ${e.message}`;
  };

  const connectionArgs = {
    connection_id: Type.String({ description: "Id of a saved connection, from list_connections or the screen context." }),
  };

  const listConnections = defineTool({
    name: "list_connections",
    label: "List connections",
    description: `List the saved connections: id, type (${CONNECTION_KINDS.join(", ")}), name, host, lake location or storage account, default database and whether the connection is read-only. Passwords and keys are never included.`,
    readOnly: true,
    parameters: Type.Object({}),
    execute: () => {
      const all = store.listConnections();
      const shown = all.filter((c) => c.assistant && !closed(c.id));
      const hidden = all.length - shown.length;
      const rows = shown.map((c) => ({
        id: c.id,
        type: c.kind,
        name: c.name,
        host: c.kind === "fabric" ? `${c.host}:${c.port}` : typeOf(c.kind).address(c),
        user: c.kind === "mysql" ? c.user : "",
        database: c.database ?? c.fabric?.database ?? "",
        read_only: c.readOnly ? "yes" : "no",
        tags: c.tags.join(", "),
        ...(c.protectedCount ? { protected_data: "yes, see list_protected_data" } : {}),
      }));
      return {
        text:
          (rows.length ? JSON.stringify(rows) : hidden ? "No connections are shared with you." : "No saved connections yet. Ask the person to add one with the + button in the sidebar.") +
          (hidden ? ` ${hidden} more connection${hidden === 1 ? " is" : "s are"} hidden from you: the person turned off assistant access for them, or protected them.` : ""),
        ui: rows.length
          ? ui.table({
              title: "Connections",
              columns: [
                { key: "name", label: "Name" },
                { key: "type", label: "Type", format: "badge", tones: { mysql: "neutral", "azure-storage": "info", delta: "success", fabric: "success" } },
                { key: "host", label: "Host / account" },
                { key: "user", label: "User" },
                { key: "database", label: "Database" },
                { key: "read_only", label: "Read-only", format: "badge", tones: { yes: "warning", no: "neutral" } },
              ],
              rows,
            })
          : undefined,
      };
    },
  });

  const listDatabases = defineTool({
    name: "list_databases",
    label: "List databases",
    description: "List the databases (schemas) on a connection, without MySQL's system schemas.",
    readOnly: true,
    parameters: Type.Object(connectionArgs),
    execute: async ({ connection_id }) => {
      const names = await db.databases(connection_id);
      return { text: names.join(", ") || "No databases.", data: names };
    },
  });

  const listTables = defineTool({
    name: "list_tables",
    label: "List tables",
    description: "List tables and views in a database (a schema on Delta Lake and Fabric) with engine, estimated row count and comment.",
    readOnly: true,
    parameters: Type.Object({ ...connectionArgs, database: Type.String() }),
    execute: async ({ connection_id, database }) => {
      const tables = await db.tables(connection_id, database);
      const text = tables.map((t) => `${t.name}${t.type === "view" ? " (view)" : ""} ~${t.rows ?? "?"} rows${t.protected ? " [protected: you can't use it]" : ""}${t.comment ? ` — ${t.comment}` : ""}`).join("\n");
      return {
        text: text || "The database has no tables.",
        ui: ui.table({
          title: `Tables in ${database}`,
          columns: [
            { key: "name", label: "Table" },
            { key: "type", label: "Type", format: "badge" },
            { key: "rows", label: "Rows (est.)", format: "integer", align: "right" },
            { key: "engine", label: "Engine" },
            { key: "comment", label: "Comment" },
          ],
          rows: tables as unknown as Record<string, unknown>[],
        }),
      };
    },
  });

  const describeTable = defineTool({
    name: "describe_table",
    label: "Describe table",
    description: "Columns (type, nullability, default, key), indexes, foreign keys and the tables that reference this one.",
    readOnly: true,
    parameters: Type.Object({ ...connectionArgs, database: Type.String(), table: Type.String() }),
    execute: async ({ connection_id, database, table }) => {
      const t = await db.table(connection_id, database, table);
      const lines = [
        `${t.type} ${database}.${t.name}, engine ${t.engine ?? "-"}, ~${t.rows ?? "?"} rows`,
        "Columns:",
        ...t.columns.map(
          (c) =>
            `- ${c.name} ${c.type}${c.nullable ? "" : " NOT NULL"}${c.default != null ? ` DEFAULT ${c.default}` : ""}${c.key ? ` [${c.key}]` : ""}${c.extra ? ` ${c.extra}` : ""}${protectedMark(c.protected)}${c.comment ? ` — ${c.comment}` : ""}`,
        ),
        "Indexes:",
        ...t.indexes.map((i) => `- ${i.name}${i.unique ? " UNIQUE" : ""} (${i.columns.join(", ")})`),
        "Foreign keys:",
        ...(t.foreignKeys.length ? t.foreignKeys.map((f) => `- ${f.name}: (${f.columns.join(", ")}) -> ${f.refTable}(${f.refColumns.join(", ")}) on delete ${f.onDelete}`) : ["- none"]),
        "Referenced by:",
        ...(t.referencedBy.length ? t.referencedBy.map((f) => `- ${f.table}(${f.columns.join(", ")}) via ${f.name}`) : ["- none"]),
        ...(t.delta
          ? [
              "Delta table:",
              `- path ${t.delta.path}`,
              `- version ${t.delta.version ?? "?"}, ${t.delta.files ?? "?"} files, last commit ${t.delta.lastCommitAt ?? "?"}`,
              `- partitioned by ${t.delta.partitionColumns.join(", ") || "nothing"}`,
              `- protocol reader ${t.delta.minReaderVersion ?? "?"} / writer ${t.delta.minWriterVersion ?? "?"}${t.delta.readerFeatures.length ? `, features ${[...new Set([...t.delta.readerFeatures, ...t.delta.writerFeatures])].join(", ")}` : ""}`,
              ...Object.entries(t.delta.properties).map(([k, v]) => `- ${k} = ${v}`),
            ]
          : []),
      ];
      return {
        text: lines.join("\n") + warningText(t.warnings),
        ui: ui.table({
          title: `${database}.${t.name}`,
          columns: [
            { key: "name", label: "Column" },
            { key: "type", label: "Type", format: "code" },
            { key: "nullable", label: "Null" },
            { key: "key", label: "Key", format: "badge", tones: { PRI: "accent", UNI: "info", MUL: "neutral" } },
            { key: "default", label: "Default" },
            { key: "extra", label: "Extra" },
          ],
          rows: t.columns.map((c) => ({ ...c, nullable: c.nullable ? "yes" : "no" })),
        }),
      };
    },
  });

  const getRelations = defineTool({
    name: "get_relations",
    label: "Read relations",
    description: "The foreign-key graph of a database: which table columns reference which.",
    readOnly: true,
    parameters: Type.Object({ ...connectionArgs, database: Type.String() }),
    execute: async ({ connection_id, database }) => {
      const r = await db.relations(connection_id, database);
      const edges = r.foreignKeys.map((f) => `${f.table}(${f.columns.join(", ")}) -> ${f.refTable}(${f.refColumns.join(", ")})`);
      return {
        text: `${r.tables.length} tables. Foreign keys:\n${edges.join("\n") || "none"}`,
        ui: ui.actions([{ label: "Open the relations diagram", kind: "event", event: "open-relations", payload: { connectionId: connection_id, database } }]),
      };
    },
  });

  const runQuery = defineTool({
    name: "run_query",
    label: "Run query",
    description: `Run one read-only statement (SELECT, SHOW, EXPLAIN, DESCRIBE, WITH ... SELECT) and get the rows. At most ${agentMaxRows} rows are returned. Writes are refused here: use execute_statement.`,
    readOnly: true,
    parameters: Type.Object({
      ...connectionArgs,
      database: Type.Optional(Type.String({ description: "Database to USE first." })),
      sql: Type.String({ description: "A single read-only statement." }),
    }),
    execute: async ({ connection_id, database, sql }, ctx) => {
      const statements = splitStatements(sql, dialect(connection_id));
      if (statements.length !== 1) return { text: "Send exactly one statement per call.", isError: true };
      // Delta Lake connections check statements themselves (DuckDB SQL), and only ever read.
      if (!mayRead(sql, dialect(connection_id))) return { text: "That statement changes data or schema. Use execute_statement for it.", isError: true };
      ctx.progress("Running…");
      const query = agentQueries.start(ctx.toolCallId, ctx.signal);
      try {
        const result = await db.run(connection_id, sql, { database, maxRows: agentMaxRows, readOnly: true, timeoutMs: queryTimeoutMs, signal: query.signal });
        store.addHistory({ connectionId: connection_id, database: database ?? null, sql, durationMs: result.durationMs, rows: result.results[0]?.rows?.length ?? 0, error: null });
        const set = result.results[0] ?? {};
        return { text: summarize(set, result.durationMs) + noteText(result.protection) + warningText(result.warnings), ui: resultTable(set, sql) };
      } catch (error) {
        if (query.signal.aborted && !ctx.signal.aborted) return { text: STOPPED_TEXT, isError: true };
        return { text: errorText(connection_id, error), isError: true };
      } finally {
        query.done();
      }
    },
  });

  const executeStatement = defineTool({
    name: "execute_statement",
    label: "Execute statement",
    description:
      "Run one statement that changes data or schema (INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, ...). The person approves the exact SQL first and may edit it. Refused on read-only connections.",
    sequential: true,
    parameters: Type.Object({
      ...connectionArgs,
      database: Type.Optional(Type.String({ description: "Database to USE first." })),
      sql: Type.String({ description: "A single statement." }),
      summary: Type.String({ description: "One sentence for the approval card: what this changes and why." }),
    }),
    approval: ({ connection_id, database, sql, summary }) => {
      let name = connection_id;
      try {
        name = connectionName(connection_id);
      } catch {
        /* unknown connection: the tool reports it */
      }
      return {
        title: `Run on ${name}${database ? ` / ${database}` : ""}`,
        description: summary,
        risk: riskOf(sql),
        edit: [{ name: "sql", label: "SQL" }],
      };
    },
    execute: async ({ connection_id, database, sql }) => {
      if (splitStatements(sql).length !== 1) return { text: "Send exactly one statement per call.", isError: true };
      try {
        const result = await db.run(connection_id, sql, { database, maxRows: agentMaxRows, timeoutMs: queryTimeoutMs });
        const set = result.results[0] ?? {};
        store.addHistory({ connectionId: connection_id, database: database ?? null, sql, durationMs: result.durationMs, rows: set.affectedRows ?? set.rows?.length ?? 0, error: null });
        const text = set.fields
          ? summarize(set, result.durationMs) + noteText(result.protection)
          : `Done in ${result.durationMs} ms. ${set.affectedRows ?? 0} row(s) affected${set.insertId ? `, insert id ${set.insertId}` : ""}.${set.info ? ` ${set.info}` : ""}`;
        return {
          text,
          ui: set.fields ? resultTable(set, sql) : [ui.alert("success", text), ui.actions([{ label: "Refresh the schema", kind: "event", event: "refresh-schema", payload: { connectionId: connection_id, database } }])],
        };
      } catch (error) {
        return { text: errorText(connection_id, error), isError: true };
      }
    },
  });

  const deltaHistory = defineTool({
    name: "delta_history",
    label: "Read Delta history",
    description: "The commits of a Delta Lake table, newest first: version, time, operation (WRITE, MERGE, DELETE, OPTIMIZE, ...), its parameters and metrics such as rows written or removed.",
    readOnly: true,
    parameters: Type.Object({
      ...connectionArgs,
      database: Type.String({ description: 'The schema, "main" for tables right under the lake.' }),
      table: Type.String(),
      limit: Type.Optional(Type.Number({ description: "Commits to read, default 20." })),
    }),
    execute: async ({ connection_id, database, table, limit }) => {
      if (!isDelta(connection_id)) return { text: "delta_history only works on Delta Lake connections.", isError: true };
      const h = await db.history(connection_id, database, table, { limit: limit ?? 20 });
      const rows = h.commits.map((c) => ({
        version: c.version,
        timestamp: c.timestamp ?? "",
        operation: c.operation ?? "",
        metrics: Object.entries(c.metrics)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(", "),
        parameters: JSON.stringify(c.parameters),
      }));
      return {
        text: rows.map((r) => `v${r.version} ${r.timestamp} ${r.operation} ${r.parameters} ${r.metrics}`).join("\n") + (h.more ? "\nOlder commits exist." : ""),
        ui: ui.table({
          title: `History of ${database}.${table}`,
          columns: [
            { key: "version", label: "Version", format: "integer", align: "right" },
            { key: "timestamp", label: "Time" },
            { key: "operation", label: "Operation", format: "badge" },
            { key: "metrics", label: "Metrics" },
          ],
          rows,
        }),
      };
    },
  });

  const openInEditor = defineTool({
    name: "open_in_editor",
    label: "Open in editor",
    description: "Offer a query to the person in a new editor tab, where they can edit and run it themselves.",
    readOnly: true,
    parameters: Type.Object({
      ...connectionArgs,
      database: Type.Optional(Type.String()),
      sql: Type.String(),
      title: Type.Optional(Type.String({ description: "Short tab title." })),
    }),
    execute: ({ connection_id, database, sql, title }) => ({
      text: "The person can open it in the editor with the button shown.",
      ui: [
        ui.markdown("```sql\n" + sql + "\n```"),
        ui.actions([{ label: "Open in editor", kind: "event", event: "open-in-editor", payload: { connectionId: connection_id, database, sql, title }, tone: "accent" }]),
      ],
    }),
  });

  /** Read-only connections refuse every write, whatever was approved. */
  const readOnlyGuard: Hook = {
    name: "read-only-connections",
    tools: ["execute_statement"],
    preToolUse: ({ args }) => {
      try {
        const conn = db.connection(String(args.connection_id));
        if (conn.readOnly) return { decision: "deny", reason: `"${conn.name}" is marked read-only in DBober, so it cannot be changed. The person can turn that off in the connection settings.` };
      } catch (error) {
        if (error instanceof DbError) return { decision: "deny", reason: error.message };
        throw error;
      }
      return undefined;
    },
  };

  const azureTools = createAzureTools({ azure, agentMaxRows });
  const protectionTools = createProtectionTools({ store, db, azure });
  return {
    tools: [listConnections, listDatabases, listTables, describeTable, getRelations, runQuery, executeStatement, deltaHistory, openInEditor, ...protectionTools, ...azureTools.tools],
    hooks: [connectionAccessHook(store), readOnlyGuard, ...azureTools.hooks],
  };
}

/** The klymbak agent with DBober's database tools, mounted at /api/agent. */
export function createAgent(deps: AgentDeps) {
  const { auth, dataDir, lmStudioUrl, ollamaUrl, defaultModel } = deps;
  const { tools, hooks } = createDbTools(deps);
  const custom: OpenAICompatibleProviderConfig[] = [];
  if (lmStudioUrl) custom.push(lmStudio({ baseUrl: lmStudioUrl }));
  if (ollamaUrl) custom.push(ollama({ baseUrl: ollamaUrl }));

  return createAgentServer({
    app: {
      name: "DBober assistant",
      description: "Ask about your schema or storage account, write and explain queries, or change data. Every change waits for your approval.",
      suggestions: ["What tables are in this database and how are they related?", "Show the 10 most recent rows of the open table", "Why is my query slow?", "What is waiting in my storage queues?"],
    },
    systemPrompt: SYSTEM_PROMPT,
    models: {
      custom,
      default: defaultModel
        ? [defaultModel]
        : ["anthropic/claude-sonnet-5-5", "openai/gpt-5.5", "google/gemini-3.8-flash", "openrouter/anthropic/claude-sonnet-5.5"],
    },
    tools,
    hooks,
    schedules: false,
    storage: fileStorage(join(dataDir, "agent")),
    auth: (request) => (auth.isAuthenticated(request) ? USER : null),
  });
}

/** How a field is protected, after its name in a description. */
export function protectedMark(level: ProtectionLevel | undefined): string {
  if (!level) return "";
  return level === "hidden" ? " [protected: you can't use it]" : ` [protected: ${LEVEL_TEXT[level]}]`;
}

function riskOf(sql: string): "low" | "medium" | "high" {
  const kind = statementKind(sql);
  const keyword = firstKeyword(sql);
  const flat = stripComments(sql).toUpperCase();
  if (kind === "ddl" && ["DROP", "TRUNCATE"].includes(keyword)) return "high";
  if ((keyword === "DELETE" || keyword === "UPDATE") && !/\bWHERE\b/.test(flat)) return "high";
  if (kind === "ddl" || keyword === "DELETE") return "medium";
  return "low";
}

function summarize(set: ResultSet, durationMs: number): string {
  if (!set.fields) return `Done in ${durationMs} ms.`;
  const rows = set.rows ?? [];
  const header = set.fields.map((f) => f.name).join("\t");
  const lines: string[] = [];
  let size = 0;
  for (const row of rows) {
    const line = row.map((v) => (v == null ? "NULL" : String(v).replace(/\s+/g, " ").slice(0, 200))).join("\t");
    size += line.length;
    if (size > 12_000) {
      lines.push(`… ${rows.length - lines.length} more rows not shown to you (the person sees them).`);
      break;
    }
    lines.push(line);
  }
  return `${rows.length} row(s)${set.truncated ? " (cut off at the row limit)" : ""} in ${durationMs} ms.\n${header}\n${lines.join("\n")}`;
}

function resultTable(set: ResultSet, sql: string) {
  if (!set.fields) return undefined;
  const keys = set.fields.map((f, i) => `c${i}`);
  const columns: TableColumn[] = set.fields.map((f, i) => ({
    key: keys[i]!,
    label: f.name,
    align: /int|decimal|float|double|long|short|tiny|newdecimal/.test(f.type) ? "right" : undefined,
  }));
  const rows = (set.rows ?? []).map((r) => Object.fromEntries(r.map((v, i) => [keys[i]!, v])));
  return ui.table({ title: sql.length > 80 ? `${sql.slice(0, 77).replace(/\s+/g, " ")}…` : sql.replace(/\s+/g, " "), columns, rows });
}

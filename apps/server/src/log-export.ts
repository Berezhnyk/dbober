import { existsSync } from "node:fs";
import { Hono } from "hono";
import { maskMessage } from "./log-mask.ts";
import { tail, type EventLog } from "./log.ts";
import { dialectOf } from "./sql.ts";
import type { Store } from "./store.ts";
import type { Connection, LogEntry, LogsPage } from "./types.ts";
import type { LogContext } from "./log.ts";

const SHOWN = 500;
const SHELL_LOG_BYTES = 100_000;

export interface LogsApiDeps {
  log: EventLog;
  store: Store;
  version: string;
  desktop: boolean;
  inDocker: boolean;
  /** The desktop shell's server.log, which also has what a crash of the runtime itself printed. */
  shellLog?: string;
}

/** The event log for the Logs dialog, and the export as one text file. Mounted under /api, behind sign-in. */
export function createLogsApi(deps: LogsApiDeps) {
  const { log } = deps;
  const api = new Hono();

  api.get("/logs", (c) => {
    const all = log.entries();
    const page: LogsPage = { entries: all.slice(-SHOWN).reverse(), total: all.length, slowMs: log.slowMs };
    return c.json(page);
  });

  api.get("/logs/export", (c) => {
    const now = new Date();
    return c.json({ name: `dbober-logs-${now.toISOString().slice(0, 16).replace(/[T:]/g, "-")}.txt`, content: exportText(deps, now) });
  });

  /** Errors in the page. At most 60 a minute, so a loop in the UI can't push everything else out. */
  let windowStart = 0;
  let count = 0;
  api.post("/logs/ui", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.message !== "string" || !body.message) return c.json({ error: "Send the error's message." }, 400);
    if (Date.now() - windowStart > 60_000) {
      windowStart = Date.now();
      count = 0;
    }
    const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
    if (++count <= 60) log.ui({ message: body.message.slice(0, 2_000), name: text(body.name, 100), stack: text(body.stack, 20_000), where: text(body.where, 200) });
    return c.body(null, 204);
  });

  return api;
}

export function exportText({ log, store, version, desktop, inDocker, shellLog }: LogsApiDeps, now = new Date()): string {
  const entries = log.entries();
  const count = (kind: LogEntry["kind"]) => entries.filter((e) => e.kind === kind).length;
  const kinds = new Map<string, number>();
  for (const c of store.listConnections()) kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + 1);
  const out = [
    `DBober logs, exported ${now.toISOString()} (times are UTC)`,
    "",
    `DBober ${version} (${desktop ? "desktop app" : inDocker ? "Docker" : "server"}), ${process.platform} ${process.arch}, Node.js ${process.versions.node}, up ${duration(process.uptime() * 1000)}`,
    `Connections: ${[...kinds].map(([kind, n]) => `${n} ${kind}`).join(", ") || "none"}`,
    `Events: ${entries.length}${entries[0] ? ` since ${entries[0].at}` : ""}: ${count("slow")} slow, ${count("failed")} failed, ${count("stopped")} stopped, ${count("exception")} exceptions, ${count("silent")} handled silently, ${count("ui")} in the page`,
    `Slow means ${log.slowMs} ms or more (DBOBER_SLOW_QUERY_MS).`,
    "Values in queries and errors are replaced by ?, and passwords, keys and tokens are left out. Server, connection, database, table and column names are in here.",
  ];

  const slowest = slowestQueries(entries);
  if (slowest.length) {
    out.push("", "== Slowest queries ==");
    for (const q of slowest) out.push("", `${q.count} x, slowest ${duration(q.max)}, average ${duration(q.total / q.count)}${q.connection ? `, on ${q.connection}` : ""}`, `  ${q.what}`);
  }

  out.push("", "== Events, oldest first ==", "");
  out.push(...(entries.length ? entries.map(formatEntry) : ["Nothing logged yet."]));

  if (shellLog && existsSync(shellLog)) {
    out.push("", "== End of the desktop app's server.log ==", "");
    try {
      out.push(...tail(shellLog, SHELL_LOG_BYTES).split(/\r?\n/).filter((l) => !/^\s*(sql|sqlMessage):/.test(l)).map(maskMessage));
    } catch (error) {
      out.push(`It could not be read: ${(error as Error).message}`);
    }
  }
  return `${hideKnownSecrets(out.join("\n"), store)}\n`;
}

/** The last net: the saved passwords and keys themselves, wherever they might have ended up. */
function hideKnownSecrets(text: string, store: Store): string {
  const secrets = new Set<string>();
  const add = (value: string | undefined) => {
    // Shorter ones would blank out ordinary words.
    if (value && value.length >= 6) secrets.add(value);
  };
  for (const c of store.listConnections()) {
    let secret: string | undefined;
    try {
      secret = store.getPassword(c.id);
    } catch {
      continue; // Sealed with another key: DBober can't have printed it.
    }
    add(secret);
    // A connection string holds its key as one of its parts.
    for (const part of secret?.split(";") ?? []) if (/^(AccountKey|SharedAccessSignature)=/i.test(part)) add(part.slice(part.indexOf("=") + 1));
  }
  for (const [name, value] of Object.entries(process.env)) if (/(_API_KEY|_SECRET|_PASSWORD|_TOKEN|_ACCESS_KEY)$/.test(name)) add(value);
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.replaceAll(s, "[hidden]");
  return out;
}

function slowestQueries(entries: LogEntry[]) {
  const groups = new Map<string, { what: string; connection?: string; count: number; total: number; max: number }>();
  for (const e of entries) {
    if (e.kind !== "slow" || e.durationMs === undefined) continue;
    const what = e.sql ?? e.action ?? e.source ?? e.message;
    const key = `${e.connection ?? ""}\n${what}`;
    const g = groups.get(key) ?? { what, connection: e.connection, count: 0, total: 0, max: 0 };
    g.count++;
    g.total += e.durationMs;
    g.max = Math.max(g.max, e.durationMs);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.max - a.max).slice(0, 10);
}

function formatEntry(e: LogEntry): string {
  const facts = [
    e.durationMs === undefined ? "" : duration(e.durationMs),
    e.rows === undefined ? "" : `${e.rows} row${e.rows === 1 ? "" : "s"}`,
    e.connection ? `on ${e.connection}` : "",
    e.action ?? "",
    e.source ? `from ${e.source}` : "",
  ].filter(Boolean);
  const lines = [`${e.at} ${e.level.toUpperCase()} [${e.kind}] ${e.code ? `${e.code}: ` : ""}${e.message}`];
  if (facts.length) lines.push(facts.join(", "));
  if (e.sql) lines.push(`SQL: ${e.sql}`);
  if (e.stack) lines.push(e.stack);
  return lines.join("\n").replaceAll("\n", "\n    ");
}

function duration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 120_000) return `${(ms / 1_000).toFixed(1)} s`;
  const minutes = Math.round(ms / 60_000);
  return minutes < 120 ? `${minutes} min` : `${Math.round(minutes / 60)} h`;
}

/** Methods whose second and third arguments are a database and a table. */
const TABLE_METHODS = new Set(["tables", "table", "columns", "relations", "rows", "countRows", "rowChangesSql", "applyRowChanges", "applyStructure"]);
/** Bookkeeping, not work anyone waits for. */
const QUIET = new Set(["forget", "closeAll"]);

/** Describes a call to the SQL engines for the log. Arguments can hold passwords and rows, so only known ones are used. */
export function describeSqlCall(connection: (id: string) => Connection | undefined) {
  return (method: string, args: unknown[]): LogContext | null => {
    if (QUIET.has(method)) return null;
    if (method === "test" || method === "cancel") return { action: `${method} ${method === "test" ? "connection" : "query"}` };
    const conn = connection(String(args[0]));
    const dialect = dialectOf(conn?.kind);
    const options = (method === "run" ? args[2] : method === "countRows" ? args[4] : undefined) as { timeoutMs?: number } | undefined;
    const context: LogContext = { connection: conn?.name, dialect, action: method, timeoutMs: options?.timeoutMs };
    if (method === "run") return { ...context, sql: String(args[1] ?? ""), action: undefined };
    if (method === "executeInTransaction" && Array.isArray(args[2])) return { ...context, sql: args[2].slice(0, 20).join(";\n") };
    if (TABLE_METHODS.has(method)) {
      const names = [args[1], args[2]].filter((a) => typeof a === "string");
      return { ...context, action: `${method} ${names.join(".")}`.trim() };
    }
    return context;
  };
}

/** The same for Azure Storage, where the second argument is a table, container or queue. */
export function describeAzureCall(connection: (id: string) => Connection | undefined) {
  return (method: string, args: unknown[]): LogContext | null => {
    if (QUIET.has(method)) return null;
    if (method === "test") return { action: "test connection" };
    const name = typeof args[1] === "string" ? ` ${args[1]}` : "";
    return { connection: connection(String(args[0]))?.name, action: `${method}${name}` };
  };
}

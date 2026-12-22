import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { maskMessage, maskSql, redactSecrets, stackFrames, type SqlDialect } from "./log-mask.ts";
import type { LogEntry, LogKind, LogLevel } from "./types.ts";

const FILE = "events.jsonl";
const OLD_FILE = "events.old.jsonl";
const MAX_FILE_BYTES = 3_000_000;
const MAX_MESSAGE = 2_000;

/** What an event was about: which connection, which call, which query. */
export interface LogContext {
  connection?: string;
  /** What DBober was doing, such as "rows shop.orders". */
  action?: string;
  sql?: string;
  dialect?: SqlDialect;
  durationMs?: number;
  rows?: number;
  /** The time limit it ran under. The engines say "interrupted" both for that and for a person stopping it. */
  timeoutMs?: number;
}

interface Source {
  name: string;
  /** Something about this request is in the log already. */
  noted: boolean;
}

/** Bugs rather than something a database answered. */
const isBug = (e: unknown): boolean => e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError;

/** Codes of a query a person stopped. */
const STOPPED = new Set(["stopped", "interrupted", "ER_QUERY_INTERRUPTED"]);

/**
 * DBober's event log: slow queries, failed ones, exceptions, and errors DBober handles without
 * showing them. Each event is one JSON line in the data folder; two files of 3 MB at most.
 * Values and credentials are masked before a line is written (see log-mask.ts), and a log that
 * can't be written never gets in the way of the work.
 */
export class EventLog {
  /** Calls that take at least this long are logged as slow. */
  slowMs = 1_000;
  private dir?: string;
  private size = 0;
  /** Errors on their way up pass several places that log; the first one wins. */
  private readonly seen = new WeakSet<object>();
  private readonly sources = new AsyncLocalStorage<Source>();
  private readonly console = { log: console.log, info: console.info, warn: console.warn, error: console.error };

  open(dir: string, options: { slowMs?: number } = {}) {
    if (options.slowMs !== undefined && Number.isFinite(options.slowMs) && options.slowMs >= 0) this.slowMs = options.slowMs;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.dir = dir;
      this.size = existsSync(join(dir, FILE)) ? statSync(join(dir, FILE)).size : 0;
    } catch (error) {
      this.console.warn(`DBober can't keep an event log in ${dir}: ${(error as Error).message}`);
    }
  }

  // Recording -----------------------------------------------------------------------

  /** Everything logged while `fn` runs says where it came from. */
  withSource<T>(name: string, fn: () => T): T {
    return this.sources.run({ name, noted: false }, fn);
  }

  /** Whether this request already put something in the log. */
  get noted(): boolean {
    return this.sources.getStore()?.noted ?? false;
  }

  /** A query or call that took `slowMs` or longer. */
  slow(message: string, context: LogContext & { durationMs: number }) {
    if (context.durationMs >= this.slowMs) this.write("slow", "warn", message, context);
  }

  /** A query or request that failed. The person or the assistant saw the message. Bugs become exceptions. */
  failed(error: unknown, context: LogContext = {}): unknown {
    if (this.wasSeen(error)) return;
    const cause = (error as { cause?: unknown })?.cause;
    if (isBug(error) || isBug(cause)) return this.record("exception", "error", isBug(error) ? error : cause, context);
    const code = String((error as { code?: unknown })?.code);
    const { timeoutMs, durationMs = 0 } = context;
    if (!STOPPED.has(code)) return this.record("failed", "error", error, context);
    if (code !== "stopped" && timeoutMs && durationMs >= timeoutMs) return this.write("failed", "error", `Stopped at the ${timeoutMs / 1_000} s time limit`, { ...context, code: "timeout" });
    this.record("stopped", "info", error, context);
  }

  /** An error nobody planned for. Also goes to the server's output. */
  exception(error: unknown, context: LogContext = {}) {
    if (this.wasSeen(error)) return;
    const entry = this.record("exception", "error", error, context);
    this.console.error(`${entry.message}${entry.stack ? `\n${entry.stack}` : ""}`);
  }

  /** An error DBober works around without telling anyone. */
  silent(action: string, error: unknown, context: LogContext = {}) {
    if (!this.wasSeen(error)) this.record("silent", "warn", error, { ...context, action });
  }

  /** An error in the page, sent by the browser. */
  ui(report: { name?: string; message: string; stack?: string; where?: string }) {
    const bug = /^(Type|Reference|Range)Error$/.test(report.name ?? "");
    const message = bug ? redactSecrets(report.message) : maskMessage(report.message);
    // Not from the request that carries it here.
    this.sources.exit(() => this.write("ui", "error", `${report.name && report.name !== "Error" ? `${report.name}: ` : ""}${message}`, {
      action: report.where && redactSecrets(report.where).slice(0, 200),
      stack: stackFrames(report.stack),
    }));
  }

  server(message: string, level: LogLevel = "info") {
    this.write("server", level, message, {});
  }

  private wasSeen(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const cause = (error as { cause?: unknown }).cause;
    const known = this.seen.has(error) || (typeof cause === "object" && cause !== null && this.seen.has(cause));
    this.seen.add(error);
    if (typeof cause === "object" && cause !== null) this.seen.add(cause);
    return known;
  }

  private record(kind: LogKind, level: LogLevel, error: unknown, context: LogContext): LogEntry {
    const code = (error as { code?: unknown })?.code;
    return this.write(kind, level, errorMessage(error), {
      ...context,
      code: typeof code === "string" || typeof code === "number" ? String(code) : undefined,
      // A failed query's stack only shows DBober's own plumbing.
      stack: kind === "failed" || kind === "stopped" ? undefined : stackFrames((error as Error)?.stack),
    });
  }

  private write(kind: LogKind, level: LogLevel, message: string, { dialect, sql, timeoutMs: _, ...context }: LogContext & { code?: string; stack?: string }): LogEntry {
    const source = this.sources.getStore();
    if (source) source.noted = true;
    const entry: LogEntry = {
      at: new Date().toISOString(),
      level,
      kind,
      message: message.slice(0, MAX_MESSAGE),
      source: source?.name,
      ...context,
      durationMs: context.durationMs === undefined ? undefined : Math.round(context.durationMs),
      sql: sql === undefined ? undefined : maskSql(sql, dialect),
    };
    if (!this.dir) return entry;
    try {
      const line = `${JSON.stringify(entry)}\n`;
      const file = join(this.dir, FILE);
      if (this.size > MAX_FILE_BYTES) {
        renameSync(file, join(this.dir, OLD_FILE));
        this.size = 0;
      }
      // Synchronous, so the last event before a crash is on disk.
      appendFileSync(file, line, { mode: 0o600 });
      this.size += Buffer.byteLength(line);
    } catch {
      // A full disk must not fail the query that is being logged.
    }
    return entry;
  }

  // Watching ------------------------------------------------------------------------

  /**
   * The service with every asynchronous call timed: slow and failed ones are logged. Calls the
   * service makes to itself are not watched, so one request is one event.
   */
  watch<T extends object>(service: T, describe: (method: string, args: unknown[]) => LogContext | null): T {
    return new Proxy(service, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function" || typeof property !== "string") return value;
        return (...args: unknown[]) => {
          const started = performance.now();
          const result = value.apply(target, args) as unknown;
          if (!(result instanceof Promise)) return result;
          const context = () => {
            try {
              return describe(property, args);
            } catch {
              return { action: property };
            }
          };
          return result.then(
            (r: unknown) => {
              const durationMs = performance.now() - started;
              if (durationMs >= this.slowMs) {
                const c = context();
                if (c) this.slow(c.sql === undefined ? "Slow call" : "Slow query", { ...c, durationMs, rows: rowCount(r) });
              }
              return r;
            },
            (error: unknown) => {
              this.failed(error, { ...context(), durationMs: performance.now() - started });
              throw error;
            },
          );
        };
      },
    });
  }

  /** What the server and its libraries print, too. */
  captureConsole() {
    const levels = { log: "info", info: "info", warn: "warn", error: "error" } as const;
    for (const [method, level] of Object.entries(levels) as [keyof typeof levels, LogLevel][]) {
      console[method] = (...args: unknown[]) => {
        this.console[method](...args);
        const errors = args.filter((a) => a instanceof Error);
        const text = args.map((a) => (typeof a === "string" ? maskMessage(a) : a instanceof Error ? errorMessage(a) : maskMessage(inspect(a, { depth: 1, breakLength: Infinity })))).join(" ");
        if (text.trim()) this.write("server", level, text, { stack: stackFrames(errors[0]?.stack) });
      };
    }
  }

  /** Records what is about to end the process. The process still ends, as it would without this. */
  captureCrashes() {
    process.on("uncaughtExceptionMonitor", (error, origin) => {
      this.record("exception", "error", error, { action: origin === "unhandledRejection" ? "unhandled rejection, DBober stopped" : "uncaught exception, DBober stopped" });
    });
  }

  // Reading -------------------------------------------------------------------------

  /** Every event on disk, oldest first. */
  entries(): LogEntry[] {
    if (!this.dir) return [];
    const out: LogEntry[] = [];
    for (const name of [OLD_FILE, FILE]) {
      const file = join(this.dir, name);
      if (!existsSync(file)) continue;
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        try {
          out.push(JSON.parse(line) as LogEntry);
        } catch {
          // A line cut short by a crash.
        }
      }
    }
    return out;
  }
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return maskMessage(typeof error === "string" ? error : inspect(error, { depth: 1 }));
  const name = error.name && !["Error", "DbError"].includes(error.name) ? `${error.name}: ` : "";
  // The names in "Cannot read properties of undefined (reading 'x')" are code, not data.
  return `${name}${isBug(error) ? redactSecrets(error.message) : maskMessage(error.message)}`;
}

function rowCount(result: unknown): number | undefined {
  const r = result as { results?: { rows?: unknown[]; affectedRows?: number }[]; rows?: unknown[] } | undefined;
  if (Array.isArray(r?.results)) return r.results.reduce((n, x) => n + (x.rows?.length ?? x.affectedRows ?? 0), 0);
  return Array.isArray(r?.rows) ? r.rows.length : undefined;
}

/** The end of a text file, from the first whole line. */
export function tail(file: string, bytes: number): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(bytes, size));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const text = buffer.toString("utf8");
    return size > bytes ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** The one log the server's modules share. Until `open` it keeps nothing. */
export const log = new EventLog();

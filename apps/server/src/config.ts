import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

const env = process.env;

/** Started by the desktop app's shell: localhost only, a per-launch token, and exit when the shell exits. */
const desktop = env.DBOBER_DESKTOP === "1";

export const config = {
  port: Number(env.PORT ?? 8080),
  host: env.HOST ?? (desktop ? "127.0.0.1" : "0.0.0.0"),
  desktop,
  /** Where DBober keeps its own SQLite database, the encryption key and agent sessions. */
  dataDir: resolve(env.DBOBER_DATA_DIR ?? "./data"),
  /** Encrypts saved connection passwords. When unset, a random key is generated once and kept in the data dir. */
  secret: env.DBOBER_SECRET || undefined,
  /** The desktop shell sends the encryption key (base64, from the OS keychain) as the first line on stdin. */
  keyFromStdin: env.DBOBER_KEY_FROM_STDIN === "1",
  /** When set, the UI and API ask for this password. */
  password: env.DBOBER_PASSWORD || undefined,
  /** An access token chosen by whoever starts DBober (the desktop shell), used instead of the generated one. */
  accessToken: env.DBOBER_ACCESS_TOKEN || undefined,
  /** "off" turns sign-in off. Otherwise DBober asks for DBOBER_PASSWORD, or for a generated access token. */
  authSetting: env.DBOBER_AUTH || undefined,
  /** Host names DBober answers to besides localhost, IP addresses and single-label names. */
  allowedHosts: (env.DBOBER_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  /** Behind a reverse proxy: trust X-Forwarded-For/-Proto/-Host. */
  trustProxy: ["1", "true", "yes"].includes((env.DBOBER_TRUST_PROXY ?? "").toLowerCase()),
  /** The address people open, for the sign-in link in the log. */
  publicUrl: (env.DBOBER_PUBLIC_URL || "").replace(/\/+$/, "") || undefined,
  /** Running in a container, where "localhost" is the container itself. */
  inDocker: env.DBOBER_IN_DOCKER === "1" || existsSync("/.dockerenv"),
  /** Rows a query returns to the UI before it is cut off. */
  maxRows: Number(env.DBOBER_MAX_ROWS ?? 5000),
  /** Rows the agent may fetch in one query. */
  agentMaxRows: Number(env.DBOBER_AGENT_MAX_ROWS ?? 200),
  /** Query timeout in milliseconds. */
  queryTimeoutMs: Number(env.DBOBER_QUERY_TIMEOUT_MS ?? 60_000),
  /** Queries and calls that take at least this long (ms) go in the event log as slow. */
  slowQueryMs: Number(env.DBOBER_SLOW_QUERY_MS || 1_000),
  /** The desktop shell's server.log, for the log export. */
  shellLog: env.DBOBER_SHELL_LOG || undefined,
  /** Azure Table entities one report widget or insights query may scan before it stops and marks the result partial. */
  azureScanLimit: Number(env.DBOBER_AZURE_SCAN_LIMIT ?? 50_000),
  /** DuckDB extensions for Delta Lake (v<version>/<platform>/*.duckdb_extension). */
  // The desktop app keeps them in its data folder (downloaded on first use), outside its signed bundle.
  duckdbExtensions: resolve(
    env.DBOBER_DUCKDB_EXTENSIONS ?? (desktop ? join(resolve(env.DBOBER_DATA_DIR ?? "./data"), "duckdb-extensions") : fileURLToPath(new URL("../duckdb-extensions", import.meta.url))),
  ),
  /** Download missing DuckDB extensions from pypi.org on first use. Default: on in the desktop app. */
  /** CHAIN for Azure "default credential chain" lakes; the desktop app uses the Azure CLI sign-in first. */
  azureCredentialChain: env.DBOBER_AZURE_CREDENTIAL_CHAIN || (desktop ? "cli;env" : undefined),
  duckdbDownload: env.DBOBER_DUCKDB_DOWNLOAD ? env.DBOBER_DUCKDB_DOWNLOAD === "1" : desktop,
  /**
   * Folders local Delta lakes may be in, comma-separated; "off" refuses local lakes. Unset: anywhere
   * but DBober's data folder (in Docker: only under /lake).
   */
  deltaLocalRoots: parseRoots(env.DBOBER_DELTA_LOCAL_ROOTS, env.DBOBER_IN_DOCKER === "1" || existsSync("/.dockerenv") ? ["/lake"] : []),
  /** Memory one Delta Lake's DuckDB may use, e.g. "1GB". */
  duckdbMemoryLimit: env.DBOBER_DUCKDB_MEMORY_LIMIT || "1GB",
  duckdbThreads: Number(env.DBOBER_DUCKDB_THREADS ?? 4),
  /** Built web UI. */
  webDist: resolve(env.DBOBER_WEB_DIST ?? new URL("../../web/dist", import.meta.url).pathname),
  lmStudioUrl: env.LMSTUDIO_URL || undefined,
  ollamaUrl: env.OLLAMA_URL || undefined,
  defaultModel: env.DBOBER_MODEL || undefined,
};

function parseRoots(value: string | undefined, fallback: string[]): string[] | "off" {
  if (value === undefined) return fallback;
  if (value.trim().toLowerCase() === "off") return "off";
  return value.split(",").map((r) => r.trim()).filter(Boolean);
}

mkdirSync(config.dataDir, { recursive: true });

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 8080),
  host: env.HOST ?? "0.0.0.0",
  /** Where DBober keeps its own SQLite database, the encryption key and agent sessions. */
  dataDir: resolve(env.DBOBER_DATA_DIR ?? "./data"),
  /** Encrypts saved connection passwords. When unset, a random key is generated once and kept in the data dir. */
  secret: env.DBOBER_SECRET || undefined,
  /** When set, the UI and API ask for this password. */
  password: env.DBOBER_PASSWORD || undefined,
  /** Rows a query returns to the UI before it is cut off. */
  maxRows: Number(env.DBOBER_MAX_ROWS ?? 5000),
  /** Rows the agent may fetch in one query. */
  agentMaxRows: Number(env.DBOBER_AGENT_MAX_ROWS ?? 200),
  /** Query timeout in milliseconds. */
  queryTimeoutMs: Number(env.DBOBER_QUERY_TIMEOUT_MS ?? 60_000),
  /** Azure Table entities one report widget or insights query may scan before it stops and marks the result partial. */
  azureScanLimit: Number(env.DBOBER_AZURE_SCAN_LIMIT ?? 50_000),
  /** Built web UI. */
  webDist: resolve(env.DBOBER_WEB_DIST ?? new URL("../../web/dist", import.meta.url).pathname),
  lmStudioUrl: env.LMSTUDIO_URL || undefined,
  ollamaUrl: env.OLLAMA_URL || undefined,
  defaultModel: env.DBOBER_MODEL || undefined,
};

mkdirSync(config.dataDir, { recursive: true });

import type {
  AppInfo,
  Connection,
  ConnectionInput,
  HistoryEntry,
  QueryResult,
  Relations,
  ResultSet,
  RowChange,
  RowsPage,
  RowsQuery,
  SavedQuery,
  StructureChange,
  TableDetails,
  TableSummary,
} from "../../../server/src/types.ts";

export type * from "../../../server/src/types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly position?: number;
  readonly partial?: ResultSet[];
  constructor(message: string, status: number, body: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = body.code as string | undefined;
    this.position = body.position as number | undefined;
    this.partial = body.partial as ResultSet[] | undefined;
  }
}

/** Called when any request comes back 401, so the app can show the sign-in screen. */
export let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("/auth")) onUnauthorized();
    throw new ApiError((data?.error as string) ?? `Request failed (${response.status})`, response.status, data ?? {});
  }
  return data as T;
}

const enc = encodeURIComponent;
const base = (id: string, db?: string) => `/connections/${enc(id)}${db === undefined ? "" : `/databases/${enc(db)}`}`;

export const api = {
  info: () => request<AppInfo>("GET", "/info"),
  login: (password: string) => request<{ ok: true }>("POST", "/auth/login", { password }),
  logout: () => request<{ ok: true }>("POST", "/auth/logout"),

  connections: () => request<Connection[]>("GET", "/connections"),
  createConnection: (input: ConnectionInput) => request<Connection>("POST", "/connections", input),
  updateConnection: (id: string, input: ConnectionInput) => request<Connection>("PUT", `/connections/${enc(id)}`, input),
  deleteConnection: (id: string) => request<void>("DELETE", `/connections/${enc(id)}`),
  testConnection: (connection: ConnectionInput, savedId?: string) =>
    request<{ version: string; latencyMs: number }>("POST", "/connections/test", { connection, savedId }),

  databases: (id: string) => request<string[]>("GET", `${base(id)}/databases`),
  tables: (id: string, db: string) => request<TableSummary[]>("GET", `${base(id, db)}/tables`),
  table: (id: string, db: string, table: string) => request<TableDetails>("GET", `${base(id, db)}/tables/${enc(table)}`),
  relations: (id: string, db: string) => request<Relations>("GET", `${base(id, db)}/relations`),

  query: (id: string, sql: string, database: string | null, runId?: string) =>
    request<QueryResult>("POST", `${base(id)}/query`, { sql, database, runId }),
  cancel: (id: string, runId: string) => request<{ cancelled: boolean }>("POST", `${base(id)}/cancel`, { runId }),
  history: (id: string, search = "") => request<HistoryEntry[]>("GET", `${base(id)}/history?search=${enc(search)}`),
  clearHistory: (id: string) => request<void>("DELETE", `${base(id)}/history`),

  rows: (id: string, db: string, table: string, q: RowsQuery) => request<RowsPage>("POST", `${base(id, db)}/tables/${enc(table)}/rows`, q),
  previewChanges: (id: string, db: string, table: string, changes: RowChange[]) =>
    request<{ statements: string[] }>("POST", `${base(id, db)}/tables/${enc(table)}/changes/preview`, { changes }),
  applyChanges: (id: string, db: string, table: string, changes: RowChange[]) =>
    request<{ statements: string[]; affectedRows: number }>("POST", `${base(id, db)}/tables/${enc(table)}/changes`, { changes }),

  previewStructure: (id: string, db: string, change: StructureChange) => request<{ sql: string }>("POST", `${base(id, db)}/structure/preview`, { change }),
  applyStructure: (id: string, db: string, change: StructureChange) => request<{ sql: string }>("POST", `${base(id, db)}/structure`, { change }),

  savedQueries: () => request<SavedQuery[]>("GET", "/saved-queries"),
  saveQuery: (q: { id?: string; connectionId: string | null; name: string; sql: string }) => request<SavedQuery>("POST", "/saved-queries", q),
  deleteSavedQuery: (id: string) => request<void>("DELETE", `/saved-queries/${enc(id)}`),
};

import type {
  AiKeyStatus,
  McpStatus,
  AppInfo,
  AzureResources,
  BlockedReport,
  BlobDetails,
  BlobInfo,
  BlobList,
  BlobText,
  Connection,
  ConnectionInput,
  ConnectionTestResult,
  ConversationMeta,
  DeltaHistory,
  DraftSource,
  DraftTable,
  ModelProblem,
  ModelVersion,
  ModelVersionSummary,
  Project,
  ProjectInput,
  ProtectedChat,
  ProtectionChange,
  ProtectionImpact,
  ProtectionState,
  ProtectionTarget,
  Report,
  ReportParam,
  ReportQuery,
  ReportSpec,
  ReportVersionSummary,
  WidgetData,
  EntitiesPage,
  EntityChange,
  EntityQuery,
  QueueInfo,
  QueueMessage,
  FilterHistoryEntry,
  HistoryEntry,
  KnowledgeInput,
  KnowledgeItem,
  KnowledgeRevision,
  LogsPage,
  QueryResult,
  Relations,
  ResultSet,
  RowChange,
  RowsPage,
  RowsQuery,
  SavedQuery,
  SensitiveField,
  SignInTest,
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
  /** With code "protected": what the query may not use, e.g. "shop.customers.email". */
  readonly protectedTargets?: string[];
  constructor(message: string, status: number, body: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = body.code as string | undefined;
    this.position = body.position as number | undefined;
    this.partial = body.partial as ResultSet[] | undefined;
    this.protectedTargets = body.protectedTargets as string[] | undefined;
  }
}

/** Called when any request comes back 401, so the app can show the sign-in screen. */
export let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

async function request<T>(method: string, path: string, body?: unknown, raw?: Blob, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: raw ? { "content-type": "application/octet-stream" } : body === undefined ? undefined : { "content-type": "application/json" },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    credentials: "same-origin",
    signal,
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

export type AzureKind = "table" | "container" | "queue";
const AZ_PATH: Record<AzureKind, string> = { table: "tables", container: "containers", queue: "queues" };
const az = (id: string) => `/connections/${enc(id)}/azure`;

export const api = {
  info: () => request<AppInfo>("GET", "/info"),
  aiKeys: () => request<AiKeyStatus[]>("GET", "/settings/ai-keys"),
  setAiKey: (id: string, key: string) => request<AiKeyStatus[]>("PUT", `/settings/ai-keys/${enc(id)}`, { key }),
  removeAiKey: (id: string) => request<AiKeyStatus[]>("DELETE", `/settings/ai-keys/${enc(id)}`),
  mcp: {
    status: () => request<McpStatus>("GET", "/settings/mcp"),
    update: (patch: Partial<Pick<McpStatus, "enabled" | "manage" | "writeData">> & { port?: number }) => request<McpStatus>("PUT", "/settings/mcp", patch),
    /** Replaces the token. The answer is the only place it can be read. */
    newToken: () => request<{ token: string; status: McpStatus }>("POST", "/settings/mcp/token", {}),
    /** Goes up when an MCP client changes something DBober stores. */
    changes: () => request<{ changes: number }>("GET", "/settings/mcp/changes"),
  },
  /** Desktop app only: saves a file in the Downloads folder and returns its path. */
  saveDownload: (name: string, content: string) => request<{ path: string }>("POST", "/desktop/save", { name, content }),
  logs: () => request<LogsPage>("GET", "/logs"),
  exportLogs: () => request<{ name: string; content: string }>("GET", "/logs/export"),
  reportUiError: (error: { message: string; name?: string; stack?: string; where?: string }) => request<void>("POST", "/logs/ui", error),
  login: (password: string) => request<{ ok: true }>("POST", "/auth/login", { password }),
  logout: () => request<{ ok: true }>("POST", "/auth/logout"),

  exportBackup: (passphrase: string) => request<Record<string, unknown>>("POST", "/backup/export", { passphrase }),
  importBackup: (backup: unknown, passphrase: string, withoutSecrets = false) =>
    request<{ added: Record<string, number>; skipped: number; withoutSecrets: number; secretsFilled: number }>("POST", "/backup/import", {
      backup,
      passphrase,
      withoutSecrets,
    }),

  connections: () => request<Connection[]>("GET", "/connections"),
  createConnection: (input: ConnectionInput) => request<Connection>("POST", "/connections", input),
  updateConnection: (id: string, input: ConnectionInput) => request<Connection>("PUT", `/connections/${enc(id)}`, input),
  duplicateConnection: (id: string, name?: string) => request<Connection>("POST", `/connections/${enc(id)}/duplicate`, { name }),
  deleteConnection: (id: string) => request<void>("DELETE", `/connections/${enc(id)}`),
  testConnection: (connection: ConnectionInput, savedId?: string) =>
    request<ConnectionTestResult>("POST", "/connections/test", { connection, savedId }),

  /** Rules that keep data from agents and reports. */
  protection: {
    get: (id: string) => request<ProtectionState>("GET", `${base(id)}/protection`),
    change: (id: string, changes: ProtectionChange[]) => request<ProtectionState>("POST", `${base(id)}/protection`, { changes }),
    /** Drops suggestions. */
    decline: (id: string, targets: ProtectionTarget[]) =>
      request<ProtectionState>("POST", `${base(id)}/protection/decline`, { changes: targets.map((t) => ({ ...t, level: null })) }),
    /** What a change does to reports and saved work, before it is made. */
    impact: (id: string, changes: ProtectionChange[]) => request<ProtectionImpact>("POST", `${base(id)}/protection/impact`, { changes }),
    candidates: (id: string, db?: string) =>
      request<{ fields: SensitiveField[]; notSearched: number }>("GET", `${base(id)}/protection/candidates${db ? `?database=${enc(db)}` : ""}`),
    deleteChats: (id: string, chats: Pick<ProtectedChat, "id" | "projectId">[]) => request<{ deleted: number }>("POST", `${base(id)}/protection/delete-chats`, { chats }),
    setSignIn: (id: string, user: string, password?: string) => request<ProtectionState>("PUT", `${base(id)}/protection/sign-in`, { user, password }),
    removeSignIn: (id: string) => request<ProtectionState>("DELETE", `${base(id)}/protection/sign-in`),
    testSignIn: (id: string) => request<SignInTest>("POST", `${base(id)}/protection/sign-in/test`, {}),
    grants: (id: string, user: string) => request<{ sql: string; note: string }>("GET", `${base(id)}/protection/grants?user=${enc(user)}`),
  },

  databases: (id: string) => request<string[]>("GET", `${base(id)}/databases`),
  tables: (id: string, db: string) => request<TableSummary[]>("GET", `${base(id, db)}/tables`),
  table: (id: string, db: string, table: string) => request<TableDetails>("GET", `${base(id, db)}/tables/${enc(table)}`),
  relations: (id: string, db: string) => request<Relations>("GET", `${base(id, db)}/relations`),

  query: (id: string, sql: string, database: string | null, runId?: string) =>
    request<QueryResult>("POST", `${base(id)}/query`, { sql, database, runId }),
  cancel: (id: string, runId: string) => request<{ cancelled: boolean }>("POST", `${base(id)}/cancel`, { runId }),
  /** Stops one query the assistant is running; the assistant carries on. */
  stopAgentQuery: (toolCallId: string) => request<{ stopped: boolean }>("POST", `/agent-queries/${enc(toolCallId)}/stop`, {}),
  history: (id: string, search = "") => request<HistoryEntry[]>("GET", `${base(id)}/history?search=${enc(search)}`),
  clearHistory: (id: string) => request<void>("DELETE", `${base(id)}/history`),

  deltaHistory: (id: string, db: string, table: string, before?: number) =>
    request<DeltaHistory>("GET", `${base(id, db)}/tables/${enc(table)}/delta-history?limit=50${before != null ? `&before=${before}` : ""}`),
  deltaWarnings: (id: string, db: string, table: string) => request<{ warnings: string[] }>("GET", `${base(id, db)}/tables/${enc(table)}/delta-warnings`),
  rows: (id: string, db: string, table: string, q: RowsQuery) => request<RowsPage>("POST", `${base(id, db)}/tables/${enc(table)}/rows`, q),
  countRows: (id: string, db: string, table: string, q: RowsQuery, signal: AbortSignal) =>
    request<{ total: number | null }>("POST", `${base(id, db)}/tables/${enc(table)}/rows/count`, q, undefined, signal),
  previewChanges: (id: string, db: string, table: string, changes: RowChange[]) =>
    request<{ statements: string[] }>("POST", `${base(id, db)}/tables/${enc(table)}/changes/preview`, { changes }),
  applyChanges: (id: string, db: string, table: string, changes: RowChange[]) =>
    request<{ statements: string[]; affectedRows: number }>("POST", `${base(id, db)}/tables/${enc(table)}/changes`, { changes }),

  previewStructure: (id: string, db: string, change: StructureChange) => request<{ sql: string }>("POST", `${base(id, db)}/structure/preview`, { change }),
  applyStructure: (id: string, db: string, change: StructureChange) => request<{ sql: string }>("POST", `${base(id, db)}/structure`, { change }),

  azure: {
    resources: (id: string) => request<AzureResources>("GET", `${az(id)}/resources`),
    create: (id: string, kind: AzureKind, name: string) => request<void>("POST", `${az(id)}/${AZ_PATH[kind]}`, { name }),
    remove: (id: string, kind: AzureKind, name: string) => request<void>("DELETE", `${az(id)}/${AZ_PATH[kind]}/${enc(name)}`),

    entities: (id: string, table: string, q: EntityQuery) => request<EntitiesPage>("POST", `${az(id)}/tables/${enc(table)}/query`, q),
    filters: (id: string, table: string) => request<FilterHistoryEntry[]>("GET", `${az(id)}/tables/${enc(table)}/filters`),
    removeFilters: (id: string, table: string, filter?: string) =>
      request<void>("DELETE", `${az(id)}/tables/${enc(table)}/filters${filter == null ? "" : `?filter=${enc(filter)}`}`),
    applyEntities: (id: string, table: string, changes: EntityChange[]) =>
      request<{ applied: number }>("POST", `${az(id)}/tables/${enc(table)}/changes`, { changes }),

    blobs: (id: string, container: string, q: { prefix?: string; token?: string; pageSize?: number; flat?: boolean }) =>
      request<BlobList>(
        "GET",
        `${az(id)}/containers/${enc(container)}/blobs?${new URLSearchParams({
          ...(q.prefix ? { prefix: q.prefix } : {}),
          ...(q.token ? { token: q.token } : {}),
          ...(q.pageSize ? { pageSize: String(q.pageSize) } : {}),
          ...(q.flat ? { flat: "1" } : {}),
        })}`,
      ),
    blob: (id: string, container: string, name: string) => request<BlobDetails>("GET", `${az(id)}/containers/${enc(container)}/blob?name=${enc(name)}`),
    blobText: (id: string, container: string, name: string, max = 262_144) =>
      request<BlobText>("GET", `${az(id)}/containers/${enc(container)}/blob/text?name=${enc(name)}&max=${max}`),
    /** A URL for downloading (or, with inline, showing an image of) a blob. */
    blobUrl: (id: string, container: string, name: string, inline = false) =>
      `/api${az(id)}/containers/${enc(container)}/blob/content?name=${enc(name)}${inline ? "&inline=1" : ""}`,
    upload: (id: string, container: string, name: string, file: Blob, contentType?: string) =>
      request<BlobInfo>("PUT", `${az(id)}/containers/${enc(container)}/blob?name=${enc(name)}${contentType ? `&contentType=${enc(contentType)}` : ""}`, undefined, file),
    deleteBlob: (id: string, container: string, name: string) => request<void>("DELETE", `${az(id)}/containers/${enc(container)}/blob?name=${enc(name)}`),

    queue: (id: string, queue: string) => request<QueueInfo>("GET", `${az(id)}/queues/${enc(queue)}`),
    peek: (id: string, queue: string, count = 32) => request<QueueMessage[]>("GET", `${az(id)}/queues/${enc(queue)}/messages?count=${count}`),
    send: (id: string, queue: string, m: { text: string; base64?: boolean; ttlSeconds?: number; visibilityDelaySeconds?: number }) =>
      request<QueueMessage>("POST", `${az(id)}/queues/${enc(queue)}/messages`, m),
    dequeue: (id: string, queue: string, count = 1) => request<QueueMessage[]>("POST", `${az(id)}/queues/${enc(queue)}/dequeue`, { count }),
    clear: (id: string, queue: string) => request<void>("DELETE", `${az(id)}/queues/${enc(queue)}/messages`),
  },

  projects: {
    list: () => request<Project[]>("GET", "/projects"),
    get: (id: string) => request<Project>("GET", `/projects/${enc(id)}`),
    create: (input: ProjectInput) => request<Project>("POST", "/projects", input),
    update: (id: string, input: ProjectInput) => request<Project>("PUT", `/projects/${enc(id)}`, input),
    duplicate: (id: string, name?: string) => request<Project>("POST", `/projects/${enc(id)}/duplicate`, { name }),
    remove: (id: string) => request<void>("DELETE", `/projects/${enc(id)}`),

    model: (id: string, version?: number) => request<ModelVersion | null>("GET", `/projects/${enc(id)}/model${version ? `?version=${version}` : ""}`),
    modelVersions: (id: string) => request<ModelVersionSummary[]>("GET", `/projects/${enc(id)}/model/versions`),
    saveModel: (id: string, yaml: string, message: string) => request<ModelVersion>("POST", `/projects/${enc(id)}/model`, { yaml, message }),
    validateModel: (id: string, yaml: string, live = true) => request<{ problems: ModelProblem[] }>("POST", `/projects/${enc(id)}/model/validate`, { yaml, live }),
    draftTables: (id: string, yaml: string) => request<DraftSource[]>("POST", `/projects/${enc(id)}/model/draft-tables`, { yaml }),
    draftModel: (id: string, options: { tables?: DraftTable[]; yaml?: string }) => request<{ yaml: string }>("POST", `/projects/${enc(id)}/model/draft`, options),
    draftConcepts: (id: string, yaml: string) => request<{ yaml: string }>("POST", `/projects/${enc(id)}/model/draft-concepts`, { yaml }),
    conversations: (id: string) => request<ConversationMeta[]>("GET", `/projects/${enc(id)}/conversations`),
    /** Runs a widget query (SQL or an Azure table query); {{params}} are filled with their defaults on the server. */
    query: (id: string, q: ReportQuery, params: ReportParam[] = []) => request<WidgetData>("POST", `/projects/${enc(id)}/query`, { ...q, params }),

    reports: (id: string) => request<Report[]>("GET", `/projects/${enc(id)}/reports`),
    /** Reports with widgets that can't load because they use protected data. */
    blockedReports: (id: string) => request<BlockedReport[]>("GET", `/projects/${enc(id)}/blocked-reports`),
    createReport: (id: string, spec: ReportSpec) => request<Report>("POST", `/projects/${enc(id)}/reports`, { spec }),
  },

  knowledge: {
    list: (projectId: string, filter: { status?: string; kind?: string; q?: string } = {}) => {
      const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v) as [string, string][]).toString();
      return request<(KnowledgeItem & { snippet?: string })[]>("GET", `/projects/${enc(projectId)}/knowledge${qs ? `?${qs}` : ""}`);
    },
    get: (projectId: string, id: string) =>
      request<{ item: KnowledgeItem; revisions: KnowledgeRevision[]; citedBy: { id: string; title: string }[] }>("GET", `/projects/${enc(projectId)}/knowledge/${enc(id)}`),
    create: (projectId: string, input: KnowledgeInput) => request<KnowledgeItem>("POST", `/projects/${enc(projectId)}/knowledge`, input),
    update: (projectId: string, id: string, input: Partial<KnowledgeInput> & { note?: string }) => request<KnowledgeItem>("PUT", `/projects/${enc(projectId)}/knowledge/${enc(id)}`, input),
    remove: (projectId: string, id: string) => request<void>("DELETE", `/projects/${enc(projectId)}/knowledge/${enc(id)}`),
  },

  reports: {
    knowledge: (id: string) => request<{ items: KnowledgeItem[]; verified: Record<string, boolean>; stale: string[] }>("GET", `/reports/${enc(id)}/knowledge`),
    get: (id: string) => request<{ report: Report; project: Project }>("GET", `/reports/${enc(id)}`),
    update: (id: string, spec: ReportSpec, message: string) => request<Report>("PUT", `/reports/${enc(id)}`, { spec, message }),
    remove: (id: string) => request<void>("DELETE", `/reports/${enc(id)}`),
    versions: (id: string) => request<ReportVersionSummary[]>("GET", `/reports/${enc(id)}/versions`),
    version: (id: string, version: number) => request<ReportSpec>("GET", `/reports/${enc(id)}/versions/${version}`),
    data: (id: string, widgetId: string, params: Record<string, string>, spec?: ReportSpec) =>
      request<WidgetData>("POST", `/reports/${enc(id)}/data`, { widgetId, params, spec }),
  },

  savedQueries: () => request<SavedQuery[]>("GET", "/saved-queries"),
  saveQuery: (q: { id?: string; connectionId: string | null; name: string; sql: string }) => request<SavedQuery>("POST", "/saved-queries", q),
  deleteSavedQuery: (id: string) => request<void>("DELETE", `/saved-queries/${enc(id)}`),
};

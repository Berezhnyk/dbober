import { computed, reactive, watch } from "vue";
import { download } from "./export.ts";
import { api, type AppInfo, type AzureKind, type AzureResources, type Connection, type KnowledgeInput, type Project, type ProtectionChange, type ProtectionState, type Relations, type TableSummary } from "./api.ts";

export type TabKind = "query" | "table" | "relations" | "azure-table" | "azure-container" | "azure-queue" | "project" | "report";

export type ProjectSection = "overview" | "model" | "conversations" | "reports" | "knowledge";

export interface Tab {
  id: string;
  kind: TabKind;
  title: string;
  connectionId: string;
  database: string | null;
  /** Table tabs: the table. Azure tabs: the table, container or queue name. */
  table?: string;
  /** Azure container tabs: the folder (blob name prefix) being browsed. */
  prefix?: string;
  /** Query tabs: the editor text, kept across reloads. */
  sql?: string;
  /** Table tabs: which view is open ("history" for Delta tables). */
  view?: "data" | "structure" | "ddl" | "history";
  /** Delta table tabs: show the data as of this version or time instead of the latest. */
  asOf?: { version?: number; timestamp?: string };
  savedQueryId?: string;
  /** Project and report tabs have no connection ("" in connectionId). */
  projectId?: string;
  reportId?: string;
  /** Report tabs: goes up each time the report is opened again, so the tab shows its latest version. */
  reportReload?: number;
  section?: ProjectSection;
  /** Project tabs: the open conversation. */
  sessionId?: string;
  /** Project tabs: a model version to show next to the editor. */
  focusVersion?: number;
  /** Project tabs: the model as YAML or as the concept graph. */
  modelMode?: "yaml" | "concepts";
  /** Project tabs: the knowledge item open in the side panel ("new" for a new one). */
  knowledgeId?: string;
  /** Project tabs: fields for a new knowledge item (e.g. a query from a conversation). */
  knowledgePrefill?: Partial<KnowledgeInput>;
}

export interface Toast {
  id: number;
  tone: "info" | "success" | "danger";
  text: string;
}

type Theme = "system" | "light" | "dark";

const STORAGE_KEY = "dbober.ui.v1";

interface Persisted {
  tabs: Tab[];
  activeTabId: string | null;
  theme: Theme;
  aiOpen: boolean;
  aiWidth: number;
  sidebarWidth: number;
  expanded: string[];
  sidebarMode: "connections" | "projects";
}

function load(): Partial<Persisted> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<Persisted>;
  } catch {
    return {};
  }
}

const saved = load();

export const state = reactive({
  info: null as AppInfo | null,
  connections: [] as Connection[],
  connectionsLoaded: false,
  tabs: (saved.tabs ?? []) as Tab[],
  activeTabId: (saved.activeTabId ?? null) as string | null,
  theme: (saved.theme ?? "system") as Theme,
  aiOpen: saved.aiOpen ?? true,
  aiWidth: saved.aiWidth ?? 400,
  sidebarWidth: saved.sidebarWidth ?? 260,
  sidebarMode: (saved.sidebarMode ?? "connections") as "connections" | "projects",
  projects: [] as Project[],
  projectsLoaded: false,
  projectDialog: null as null | { mode: "create" } | { mode: "edit"; project: Project },
  /** Tree nodes that are open: "c:<id>" and "d:<id>:<db>". */
  expanded: new Set(saved.expanded ?? []),
  databases: {} as Record<string, string[] | { error: string }>,
  tables: {} as Record<string, TableSummary[] | { error: string }>,
  /** Azure Storage connections: their tables, containers and queues. */
  azure: {} as Record<string, AzureResources | { error: string }>,
  /** Columns per database for autocomplete, from the relations endpoint. */
  schemas: {} as Record<string, Relations>,
  toasts: [] as Toast[],
  paletteOpen: false,
  connectionDialog: null as null | { mode: "create"; tags?: string[] } | { mode: "edit"; connection: Connection },
  backupDialog: null as null | "export" | "import",
  aiKeysDialog: false,
  mcpDialog: false,
  logsDialog: false,
  /** The rules of each connection that has any, or waiting suggestions. */
  protection: {} as Record<string, ProtectionState>,
  /** Goes up with every rule change, so open reports run again. */
  protectionVersion: 0,
  /** Protected data of a connection; `focus` names a rule to point out ("shop.customers.email"). */
  protectionDialog: null as null | { connectionId: string; focus?: string[] },
  /** Rules about to be added or changed: shows what they do to reports first. */
  protectDialog: null as null | { connectionId: string; changes: ProtectionChange[] },
  createTableDialog: null as null | { connectionId: string; database: string },
  createAzureDialog: null as null | { connectionId: string; kind: AzureKind },
  /** A message for the assistant, sent by a button somewhere in the app ("Explain", "Fix with AI"). */
  aiRequest: null as null | { prompt: string; id: number },
});

let aiRequestId = 0;
/** Opens the assistant panel and sends it a message. */
export function askAi(prompt: string) {
  state.aiOpen = true;
  state.aiRequest = { prompt, id: ++aiRequestId };
}

watch(
  () => ({
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    theme: state.theme,
    aiOpen: state.aiOpen,
    aiWidth: state.aiWidth,
    sidebarWidth: state.sidebarWidth,
    expanded: [...state.expanded],
    sidebarMode: state.sidebarMode,
  }),
  (value) => localStorage.setItem(STORAGE_KEY, JSON.stringify(value)),
  { deep: true },
);

export function applyTheme() {
  const dark = state.theme === "dark" || (state.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  return dark;
}
watch(() => state.theme, applyTheme);
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

export const isDark = computed(() => {
  void state.theme;
  return document.documentElement.dataset.theme === "dark";
});

export const activeTab = computed(() => state.tabs.find((t) => t.id === state.activeTabId) ?? null);

export function connectionById(id: string | null | undefined) {
  return state.connections.find((c) => c.id === id);
}

/** The connection the person is working in: the active tab's, or the only/first one. */
export const currentConnection = computed(() => connectionById(activeTab.value?.connectionId) ?? null);

let toastId = 0;
export function toast(text: string, tone: Toast["tone"] = "info", ms = 4000) {
  const id = ++toastId;
  state.toasts.push({ id, tone, text });
  setTimeout(() => dismissToast(id), tone === "danger" ? ms * 2 : ms);
}
export function dismissToast(id: number) {
  const i = state.toasts.findIndex((t) => t.id === id);
  if (i >= 0) state.toasts.splice(i, 1);
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// Data loading -------------------------------------------------------------------

export async function loadConnections() {
  state.connections = await api.connections();
  state.connectionsLoaded = true;
  void loadProtection();
  // Tabs of connections that are gone are closed.
  state.tabs = state.tabs.filter((t) => isProjectTab(t) || state.connections.some((c) => c.id === t.connectionId));
  if (state.activeTabId && !state.tabs.some((t) => t.id === state.activeTabId)) state.activeTabId = state.tabs[0]?.id ?? null;
}

/** Loads the rules of every connection that has some, for the marks in the tree and the tables. */
export async function loadProtection() {
  const wanted = state.connections.filter((c) => c.protectedCount || c.suggestedCount);
  for (const id of Object.keys(state.protection)) if (!wanted.some((c) => c.id === id)) delete state.protection[id];
  await Promise.all(
    wanted.map(async (c) => {
      // Without the marks the app still works; the rules count on the server either way.
      const rules = await api.protection.get(c.id).catch(() => null);
      if (rules) state.protection[c.id] = rules;
    }),
  );
}

export function isProjectTab(tab: Tab) {
  return tab.kind === "project" || tab.kind === "report";
}

export async function loadProjects() {
  state.projects = await api.projects.list();
  state.projectsLoaded = true;
  state.tabs = state.tabs.filter((t) => !t.projectId || state.projects.some((p) => p.id === t.projectId));
  if (state.activeTabId && !state.tabs.some((t) => t.id === state.activeTabId)) state.activeTabId = state.tabs[0]?.id ?? null;
}

/** Copies a saved connection (secret included) and opens the copy for editing. */
export async function duplicateConnection(c: Connection) {
  try {
    const copy = await api.duplicateConnection(c.id);
    await loadConnections();
    state.connectionDialog = { mode: "edit", connection: copy };
    toast(`Duplicated "${c.name}" as "${copy.name}".`, "success");
  } catch (error) {
    toast(errorText(error), "danger");
  }
}

/** Copies a project with its model history, knowledge and reports, and opens the copy. */
export async function duplicateProject(p: Project) {
  try {
    const copy = await api.projects.duplicate(p.id);
    await loadProjects();
    openProjectTab(copy.id);
    toast(`Duplicated "${p.name}" as "${copy.name}". Conversations were not copied.`, "success");
  } catch (error) {
    toast(errorText(error), "danger");
  }
}

let seenMcpChanges = 0;
/** Loads connections and projects again when an MCP client changed something since the last look. */
export async function reloadAfterMcpChanges() {
  const { changes } = await api.mcp.changes();
  if (changes === seenMcpChanges) return;
  seenMcpChanges = changes;
  await Promise.all([loadConnections(), loadProjects()]);
}

export function projectById(id: string | null | undefined) {
  return state.projects.find((p) => p.id === id);
}

export async function loadAzure(connectionId: string, force = false) {
  const current = state.azure[connectionId];
  if (!force && current && !("error" in current)) return;
  // Retrying after an error shows "Connecting…" again, so the retry is visible.
  if (current && "error" in current) delete state.azure[connectionId];
  try {
    state.azure[connectionId] = await api.azure.resources(connectionId);
  } catch (error) {
    state.azure[connectionId] = { error: errorText(error) };
  }
}

export function isAzure(connectionId: string | null | undefined) {
  return connectionById(connectionId)?.kind === "azure-storage";
}

export async function loadDatabases(connectionId: string, force = false) {
  if (!force && Array.isArray(state.databases[connectionId])) return;
  // Retrying after an error shows "Connecting…" again, so the retry is visible.
  if (state.databases[connectionId] && !Array.isArray(state.databases[connectionId])) delete state.databases[connectionId];
  try {
    state.databases[connectionId] = await api.databases(connectionId);
  } catch (error) {
    state.databases[connectionId] = { error: errorText(error) };
  }
}

export async function loadTables(connectionId: string, database: string, force = false) {
  const key = `${connectionId}:${database}`;
  if (!force && Array.isArray(state.tables[key])) return;
  if (state.tables[key] && !Array.isArray(state.tables[key])) delete state.tables[key];
  try {
    state.tables[key] = await api.tables(connectionId, database);
  } catch (error) {
    state.tables[key] = { error: errorText(error) };
  }
}

export async function loadSchema(connectionId: string, database: string, force = false) {
  const key = `${connectionId}:${database}`;
  if (!force && state.schemas[key]) return state.schemas[key];
  const schema = await api.relations(connectionId, database);
  state.schemas[key] = schema;
  return schema;
}

/** Drops cached schema so the tree, autocomplete and open tabs reload it. */
export async function refreshSchema(connectionId: string, database?: string | null) {
  if (isAzure(connectionId)) {
    await loadAzure(connectionId, true);
    schemaVersion.value++;
    return;
  }
  if (database) {
    delete state.schemas[`${connectionId}:${database}`];
    await loadTables(connectionId, database, true);
  } else {
    for (const key of Object.keys(state.tables)) if (key.startsWith(`${connectionId}:`)) delete state.tables[key];
    for (const key of Object.keys(state.schemas)) if (key.startsWith(`${connectionId}:`)) delete state.schemas[key];
    await loadDatabases(connectionId, true);
    for (const node of state.expanded) {
      const [kind, id, ...rest] = node.split(":");
      if (kind === "d" && id === connectionId) await loadTables(connectionId, rest.join(":"), true);
    }
  }
  schemaVersion.value++;
}

export const schemaVersion = reactive({ value: 0 });

// Tabs -------------------------------------------------------------------------------

function newId() {
  return Math.random().toString(36).slice(2, 10);
}

export function openTab(tab: Omit<Tab, "id">, options: { reuse?: boolean } = {}) {
  if (options.reuse !== false && tab.kind !== "query") {
    const existing = state.tabs.find(
      (t) => t.kind === tab.kind && t.connectionId === tab.connectionId && t.database === tab.database && t.table === tab.table,
    );
    if (existing) {
      if (tab.view) existing.view = tab.view;
      state.activeTabId = existing.id;
      return existing;
    }
  }
  const created = { ...tab, id: newId() };
  const index = state.tabs.findIndex((t) => t.id === state.activeTabId);
  state.tabs.splice(index + 1, 0, created);
  state.activeTabId = created.id;
  return created;
}

export function openProjectTab(projectId: string, section: ProjectSection = "overview", extra: Partial<Tab> = {}) {
  const project = projectById(projectId);
  const existing = state.tabs.find((t) => t.kind === "project" && t.projectId === projectId);
  if (existing) {
    existing.section = section;
    Object.assign(existing, extra);
    state.activeTabId = existing.id;
    return existing;
  }
  return openTab({ kind: "project", title: project?.name ?? "Project", connectionId: "", database: null, projectId, section, ...extra }, { reuse: false });
}

export function openReportTab(reportId: string, projectId: string, title: string) {
  const existing = state.tabs.find((t) => t.kind === "report" && t.reportId === reportId);
  if (existing) {
    // Opening it again, e.g. after a conversation changed it, shows the latest version.
    existing.reportReload = (existing.reportReload ?? 0) + 1;
    state.activeTabId = existing.id;
    return existing;
  }
  return openTab({ kind: "report", title, connectionId: "", database: null, projectId, reportId }, { reuse: false });
}

export function openQueryTab(connectionId: string, database: string | null, sql = "", title?: string) {
  const n = state.tabs.filter((t) => t.kind === "query").length + 1;
  return openTab({ kind: "query", title: title ?? `Query ${n}`, connectionId, database, sql });
}

export function openTableTab(connectionId: string, database: string, table: string, view: Tab["view"] = "data") {
  return openTab({ kind: "table", title: table, connectionId, database, table, view });
}

export function openRelationsTab(connectionId: string, database: string) {
  return openTab({ kind: "relations", title: `${database} relations`, connectionId, database });
}

export const AZURE_TAB: Record<AzureKind, TabKind> = { table: "azure-table", container: "azure-container", queue: "azure-queue" };

export function openAzureTab(connectionId: string, kind: AzureKind, name: string) {
  return openTab({ kind: AZURE_TAB[kind], title: name, connectionId, database: null, table: name });
}

/** Closes the tabs of an Azure table, container or queue that is gone. */
export function closeAzureTabs(connectionId: string, kind: AzureKind, name: string) {
  for (const t of state.tabs.filter((t) => t.connectionId === connectionId && t.kind === AZURE_TAB[kind] && t.table === name)) closeTab(t.id);
}

export function closeTab(id: string) {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index < 0) return;
  state.tabs.splice(index, 1);
  if (state.activeTabId === id) state.activeTabId = (state.tabs[index] ?? state.tabs[index - 1])?.id ?? null;
}

/**
 * Hands a file to the person: a browser download, or in the desktop app, where webviews treat
 * downloads differently on each platform, a file saved in the Downloads folder.
 */
export async function saveFile(filename: string, text: string, type: string) {
  if (!state.info?.desktop) return download(filename, text, type);
  try {
    const { path } = await api.saveDownload(filename, text);
    toast(`Saved to ${path}`, "success", 6000);
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

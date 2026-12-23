<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref } from "vue";
import AiPanel from "./components/AiPanel.vue";
import AzureContainerTab from "./components/AzureContainerTab.vue";
import AzureQueueTab from "./components/AzureQueueTab.vue";
import AzureTableTab from "./components/AzureTableTab.vue";
import AiKeysDialog from "./components/AiKeysDialog.vue";
import BackupDialog from "./components/BackupDialog.vue";
import CreateAzureDialog from "./components/CreateAzureDialog.vue";
import CommandPalette from "./components/CommandPalette.vue";
import ConnectionDialog from "./components/ConnectionDialog.vue";
import CreateTableDialog from "./components/CreateTableDialog.vue";
import Icon from "./components/Icon.vue";
import LogsDialog from "./components/LogsDialog.vue";
import McpDialog from "./components/McpDialog.vue";
import QueryTab from "./components/QueryTab.vue";
import RelationsTab from "./components/RelationsTab.vue";
import ProtectDialog from "./components/ProtectDialog.vue";
import ProtectionDialog from "./components/ProtectionDialog.vue";
import ProjectDialog from "./components/ProjectDialog.vue";
import ProjectList from "./components/ProjectList.vue";
import SchemaTree from "./components/SchemaTree.vue";
import TableTab from "./components/TableTab.vue";
import { api, setUnauthorizedHandler } from "./lib/api.ts";
import type { IconName } from "./lib/icons.ts";
import {
  activeTab,
  applyTheme,
  closeTab,
  connectionById,
  currentConnection,
  dismissToast,
  errorText,
  loadConnections,
  loadProjects,
  projectById,
  reloadAfterMcpChanges,
  openQueryTab,
  state,
  type Tab,
} from "./lib/state.ts";

// Projects and reports (with ECharts) load on first use, keeping the first paint light.
const ProjectTab = defineAsyncComponent(() => import("./components/ProjectTab.vue"));
const ReportView = defineAsyncComponent(() => import("./components/ReportView.vue"));

const booting = ref(true);
const needsLogin = ref(false);
const password = ref("");
const loginError = ref<string | null>(null);
const bootError = ref<string | null>(null);

setUnauthorizedHandler(() => (needsLogin.value = true));

/** The sign-in link from the log: /#token=… signs in once, then the token leaves the address bar. */
function takeLinkToken(): string | null {
  const match = /^#token=([A-Za-z0-9_-]+)$/.exec(window.location.hash);
  if (!match) return null;
  history.replaceState(null, "", window.location.pathname + window.location.search);
  return match[1]!;
}

async function boot() {
  bootError.value = null;
  try {
    const linkToken = takeLinkToken();
    if (linkToken) await api.login(linkToken).catch((e) => (loginError.value = errorText(e)));
    state.info = await api.info();
    needsLogin.value = state.info.authRequired && !state.info.authenticated;
    if (!needsLogin.value) await Promise.all([loadConnections(), loadProjects()]);
  } catch (e) {
    bootError.value = errorText(e);
  } finally {
    booting.value = false;
  }
}

async function login() {
  loginError.value = null;
  try {
    await api.login(password.value);
    password.value = "";
    needsLogin.value = false;
    await boot();
  } catch (e) {
    loginError.value = errorText(e);
  }
}

async function logout() {
  await api.logout();
  needsLogin.value = true;
}

function newQuery() {
  const conn = [currentConnection.value, ...state.connections].find((c) => c && c.kind !== "azure-storage");
  if (!conn) {
    state.connectionDialog = { mode: "create" };
    return;
  }
  openQueryTab(conn.id, activeTab.value?.database ?? conn.database ?? null);
}

const TAB_ICONS: Record<Tab["kind"], IconName> = {
  query: "code",
  table: "table",
  relations: "graph",
  "azure-table": "table",
  "azure-container": "box",
  "azure-queue": "queue",
  project: "project",
  report: "chart",
};

function tabColor(tab: Tab) {
  return (tab.projectId ? projectById(tab.projectId)?.color : connectionById(tab.connectionId)?.color) ?? "none";
}

function tabHint(tab: Tab) {
  if (tab.projectId) return `Project ${projectById(tab.projectId)?.name ?? ""}`;
  return `${connectionById(tab.connectionId)?.name ?? ""}${tab.database ? " / " + tab.database : ""}`;
}

function onKey(event: KeyboardEvent) {
  const mod = event.metaKey || event.ctrlKey;
  if (mod && event.key.toLowerCase() === "k") {
    event.preventDefault();
    state.paletteOpen = !state.paletteOpen;
  } else if (mod && event.altKey && event.key.toLowerCase() === "n") {
    event.preventDefault();
    newQuery();
  } else if (mod && event.key === "i") {
    event.preventDefault();
    state.aiOpen = !state.aiOpen;
  }
}

function startResize(event: PointerEvent, which: "sidebar" | "ai") {
  event.preventDefault();
  const startX = event.clientX;
  const start = which === "sidebar" ? state.sidebarWidth : state.aiWidth;
  const move = (e: PointerEvent) => {
    const delta = e.clientX - startX;
    if (which === "sidebar") state.sidebarWidth = Math.min(480, Math.max(180, start + delta));
    else state.aiWidth = Math.min(760, Math.max(300, start - delta));
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

const themeIcon = computed<IconName>(() => (state.theme === "dark" ? "moon" : state.theme === "light" ? "sun" : "monitor"));
function cycleTheme() {
  state.theme = state.theme === "system" ? "light" : state.theme === "light" ? "dark" : "system";
}

const activeConnection = computed(() => connectionById(activeTab.value?.connectionId));
const activeProject = computed(() => projectById(activeTab.value?.projectId));

// MCP clients work while the person is in another window.
function onFocus() {
  if (!booting.value && !needsLogin.value && !bootError.value) void reloadAfterMcpChanges().catch(() => {});
}

onMounted(() => {
  applyTheme();
  window.addEventListener("focus", onFocus);
  window.addEventListener("keydown", onKey);
  void boot();
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  window.removeEventListener("focus", onFocus);
});
</script>

<template>
  <div v-if="booting" class="splash"><span class="spinner" /></div>

  <main v-else-if="needsLogin" class="login">
    <form class="login__card" @submit.prevent="login">
      <img src="/favicon.svg" alt="" width="40" height="40" />
      <h1>DBober</h1>
      <p v-if="state.info?.authMode === 'token'" class="muted">
        Open the sign-in link from DBober's log, or paste its access token. Run <code>docker compose logs dbober</code> to see it.
      </p>
      <p v-else class="muted">Enter the password set in DBOBER_PASSWORD.</p>
      <label class="field">
        <span class="sr-only">{{ state.info?.authMode === "token" ? "Access token" : "Password" }}</span>
        <input
          v-model="password"
          class="input"
          type="password"
          :autocomplete="state.info?.authMode === 'token' ? 'off' : 'current-password'"
          :placeholder="state.info?.authMode === 'token' ? 'Access token' : 'Password'"
          autofocus
          :aria-invalid="Boolean(loginError)"
        />
      </label>
      <p v-if="loginError" class="login__error" role="alert">{{ loginError }}</p>
      <button class="btn btn--primary" type="submit">Sign in</button>
    </form>
  </main>

  <div v-else-if="bootError" class="empty">
    <h2>DBober's server is not answering</h2>
    <p>{{ bootError }}</p>
    <button class="btn" type="button" @click="boot">Try again</button>
  </div>

  <div v-else class="app" :style="{ '--sidebar': `${state.sidebarWidth}px`, '--ai': state.aiOpen ? `${state.aiWidth}px` : '0px' }">
    <header class="topbar" :data-color="activeConnection?.color ?? activeProject?.color ?? 'none'">
      <div class="brand">
        <img src="/favicon.svg" alt="" width="22" height="22" />
        <span>DBober</span>
      </div>
      <div v-if="activeConnection" class="topbar__conn">
        <span class="tag-dot" />
        <strong>{{ activeConnection.name }}</strong>
        <span v-if="activeConnection.kind === 'azure-storage'" class="faint mono">
          <Icon name="cloud" :size="12" class="inline-icon" /> {{ activeConnection.azure?.accountName ?? "Azure Storage" }}
        </span>
        <span v-else-if="activeConnection.kind === 'delta'" class="faint mono topbar__lake" :title="activeConnection.delta?.location">
          <Icon name="layers" :size="12" class="inline-icon" /> {{ activeConnection.delta?.location ?? "Delta Lake" }}
        </span>
        <span v-else-if="activeConnection.kind === 'fabric'" class="faint mono topbar__lake" :title="activeConnection.host">
          <Icon name="warehouse" :size="12" class="inline-icon" /> {{ activeConnection.fabric?.database ?? "Fabric SQL" }}
        </span>
        <span v-else class="faint mono">{{ activeConnection.user }}@{{ activeConnection.host }}:{{ activeConnection.port }}</span>
        <span v-if="activeConnection.readOnly" class="badge badge--warning"><Icon name="lock" :size="11" />&nbsp;read-only</span>
        <span v-if="activeConnection.color === 'red'" class="badge badge--danger">production</span>
      </div>
      <div v-else-if="activeProject" class="topbar__conn">
        <span class="tag-dot" />
        <strong>{{ activeProject.name }}</strong>
        <span class="faint">project · {{ activeProject.connections.map((c) => c.alias).join(", ") || "no connections" }}</span>
      </div>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--sm palette-btn" type="button" @click="state.paletteOpen = true">
        <Icon name="search" :size="14" /> Jump to… <kbd class="key">⌘K</kbd>
      </button>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" :title="`Theme: ${state.theme}`" aria-label="Change theme" @click="cycleTheme"><Icon :name="themeIcon" /></button>
      <button class="btn btn--sm" :class="state.aiOpen ? 'btn--primary' : ''" type="button" :aria-pressed="state.aiOpen" title="Assistant (Cmd/Ctrl+I)" @click="state.aiOpen = !state.aiOpen">
        <Icon name="sparkles" :size="14" /> Assistant
      </button>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="AI models" title="AI models" @click="state.aiKeysDialog = true"><Icon name="key" /></button>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="MCP server" title="MCP server" @click="state.mcpDialog = true"><Icon name="plug" /></button>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Back up and restore" title="Back up and restore" @click="state.backupDialog = 'export'">
        <Icon name="save" />
      </button>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Logs" title="Logs: slow queries and errors" @click="state.logsDialog = true"><Icon name="logs" /></button>
      <button v-if="state.info?.authRequired && !state.info.desktop" class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Sign out" title="Sign out" @click="logout"><Icon name="logout" /></button>
    </header>

    <aside class="sidebar">
      <div class="sidebar__switch">
        <div class="segmented" role="tablist" aria-label="Sidebar">
          <button class="segmented__item" type="button" role="tab" :aria-selected="state.sidebarMode === 'connections'" @click="state.sidebarMode = 'connections'">
            <Icon name="database" :size="13" /> Connections
          </button>
          <button class="segmented__item" type="button" role="tab" :aria-selected="state.sidebarMode === 'projects'" @click="state.sidebarMode = 'projects'">
            <Icon name="project" :size="13" /> Projects
          </button>
        </div>
      </div>
      <div class="sidebar__body">
        <SchemaTree v-if="state.sidebarMode === 'connections'" />
        <ProjectList v-else />
      </div>
    </aside>
    <div class="resizer resizer--sidebar" role="separator" aria-orientation="vertical" aria-label="Resize the sidebar" @pointerdown="startResize($event, 'sidebar')" />

    <section class="work">
      <div class="tabs" role="tablist" aria-label="Open tabs">
        <div
          v-for="tab in state.tabs"
          :key="tab.id"
          class="tab"
          :class="{ 'tab--active': tab.id === state.activeTabId }"
          :data-color="tabColor(tab)"
          role="tab"
          :aria-selected="tab.id === state.activeTabId"
          @mousedown.middle.prevent="closeTab(tab.id)"
        >
          <button class="tab__main" type="button" :title="tabHint(tab)" @click="state.activeTabId = tab.id">
            <span class="tab__stripe" />
            <Icon :name="TAB_ICONS[tab.kind]" :size="14" />
            <span class="tab__title">{{ tab.title }}</span>
          </button>
          <button class="tab__close" type="button" :aria-label="`Close ${tab.title}`" @click="closeTab(tab.id)"><Icon name="x" :size="12" /></button>
        </div>
        <button class="btn btn--ghost btn--icon btn--sm tabs__new" type="button" title="New query (Cmd/Ctrl+Alt+N)" aria-label="New query" @click="newQuery"><Icon name="plus" /></button>
      </div>

      <div class="work__body">
        <template v-for="tab in state.tabs" :key="tab.id">
          <div v-show="tab.id === state.activeTabId" class="work__pane" role="tabpanel">
            <QueryTab v-if="tab.kind === 'query'" :tab="tab" />
            <TableTab v-else-if="tab.kind === 'table'" :tab="tab" />
            <RelationsTab v-else-if="tab.kind === 'relations'" :tab="tab" />
            <AzureTableTab v-else-if="tab.kind === 'azure-table'" :tab="tab" />
            <AzureContainerTab v-else-if="tab.kind === 'azure-container'" :tab="tab" />
            <AzureQueueTab v-else-if="tab.kind === 'azure-queue'" :tab="tab" />
            <ProjectTab v-else-if="tab.kind === 'project'" :tab="tab" />
            <ReportView v-else-if="tab.kind === 'report' && tab.reportId" :report-id="tab.reportId" :tab-id="tab.id" />
          </div>
        </template>
        <div v-if="state.tabs.length === 0" class="empty welcome">
          <img src="/favicon.svg" alt="" width="48" height="48" />
          <h2>{{ state.connections.length ? "Pick a table, or start a query" : "Connect to a database or storage account" }}</h2>
          <p v-if="state.connections.length">
            Open a table from the sidebar, press <kbd class="key">⌘K</kbd> to jump to one, or ask the assistant about your data.
          </p>
          <p v-else>
            Add a MySQL server to browse tables, run queries and see how they relate, or an Azure Storage account to work with its tables, blobs and
            queues. Passwords and keys are stored encrypted {{ state.info?.desktop ? "on this computer" : "on the server" }}.
          </p>
          <div class="welcome__actions">
            <button v-if="state.connections.some((c) => c.kind !== 'azure-storage')" class="btn btn--primary" type="button" @click="newQuery">
              <Icon name="code" :size="14" /> New query
            </button>
            <button class="btn" :class="{ 'btn--primary': !state.connections.length }" type="button" @click="state.connectionDialog = { mode: 'create' }">
              <Icon name="plus" :size="14" /> Add a connection
            </button>
            <button v-if="!state.connections.length" class="btn" type="button" @click="state.backupDialog = 'import'">
              <Icon name="upload" :size="14" /> Restore a backup
            </button>
          </div>
          <ul v-if="!state.connections.length" class="welcome__tips">
            <li v-if="state.info?.inDocker">
              <Icon name="server" :size="14" />
              <span>A MySQL on this computer is <code>host.docker.internal</code> from DBober's container, not <code>localhost</code>.</span>
            </li>
            <li v-if="!state.info?.desktop">
              <Icon name="database" :size="14" />
              <span>Want sample data first? Run <code>docker compose --profile demo up -d</code> for a demo MySQL, Azurite and two sample projects.</span>
            </li>
            <li v-if="state.info && !state.info.aiConfigured">
              <Icon name="sparkles" :size="14" />
              <span>For the assistant, <button class="link-btn" type="button" @click="state.aiKeysDialog = true">add a model key</button>.</span>
            </li>
          </ul>
        </div>
      </div>
    </section>

    <template v-if="state.aiOpen">
      <div class="resizer resizer--ai" role="separator" aria-orientation="vertical" aria-label="Resize the assistant" @pointerdown="startResize($event, 'ai')" />
      <AiPanel class="assistant" />
    </template>

    <AiKeysDialog v-if="state.aiKeysDialog" @close="state.aiKeysDialog = false" />
    <McpDialog v-if="state.mcpDialog" @close="state.mcpDialog = false" />
    <BackupDialog v-if="state.backupDialog" :mode="state.backupDialog" @close="state.backupDialog = null" />
    <LogsDialog v-if="state.logsDialog" @close="state.logsDialog = false" />
    <ConnectionDialog
      v-if="state.connectionDialog"
      :connection="state.connectionDialog.mode === 'edit' ? state.connectionDialog.connection : undefined"
      :tags="state.connectionDialog.mode === 'create' ? state.connectionDialog.tags : undefined"
      @close="state.connectionDialog = null"
    />
    <CreateTableDialog v-if="state.createTableDialog" v-bind="state.createTableDialog" @close="state.createTableDialog = null" />
    <CreateAzureDialog v-if="state.createAzureDialog" v-bind="state.createAzureDialog" @close="state.createAzureDialog = null" />
    <ProtectionDialog v-if="state.protectionDialog" v-bind="state.protectionDialog" :key="state.protectionDialog.connectionId" @close="state.protectionDialog = null" />
    <ProtectDialog v-if="state.protectDialog" v-bind="state.protectDialog" @close="state.protectDialog = null" />
    <ProjectDialog
      v-if="state.projectDialog"
      :project="state.projectDialog.mode === 'edit' ? state.projectDialog.project : undefined"
      @close="state.projectDialog = null"
    />
    <CommandPalette v-if="state.paletteOpen" @close="state.paletteOpen = false" />

    <div class="toasts" aria-live="polite">
      <div v-for="t in state.toasts" :key="t.id" class="toast" :class="`toast--${t.tone}`" role="status">
        <Icon :name="t.tone === 'danger' ? 'alert' : t.tone === 'success' ? 'check' : 'sparkles'" :size="14" />
        <span>{{ t.text }}</span>
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Dismiss" @click="dismissToast(t.id)"><Icon name="x" :size="12" /></button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.splash {
  display: grid;
  place-items: center;
  height: 100%;
  color: var(--color-text-muted);
}
.app {
  display: grid;
  grid-template-columns: var(--sidebar) 4px minmax(0, 1fr) auto var(--ai);
  grid-template-rows: var(--topbar-height) minmax(0, 1fr);
  height: 100%;
}
.topbar {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 0 var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
  box-shadow: inset 0 3px 0 var(--tag);
}
.topbar[data-color="none"] {
  box-shadow: none;
}
.brand {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: calc(var(--sidebar) - var(--space-3));
  font-size: var(--text-lg);
  font-weight: var(--weight-strong);
  letter-spacing: -0.01em;
}
.topbar__conn {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  font-size: var(--text-sm);
  white-space: nowrap;
}
.topbar__lake {
  max-width: 40ch;
  overflow: hidden;
  text-overflow: ellipsis;
}
.inline-icon {
  display: inline-block;
  vertical-align: -2px;
}
.palette-btn {
  color: var(--color-text-muted);
}
.sidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: var(--border-width) solid var(--color-border);
  overflow: hidden;
  background: var(--color-surface-muted);
}
.sidebar__switch {
  padding: var(--space-2) var(--space-2) 0;
}
.sidebar__switch .segmented {
  display: flex;
}
.sidebar__switch .segmented__item {
  flex: 1;
  justify-content: center;
}
.sidebar__body {
  flex: 1;
  min-height: 0;
}
.resizer {
  cursor: col-resize;
  background: transparent;
  transition: background var(--duration-fast);
}
.resizer:hover {
  background: var(--color-accent-soft);
}
.resizer--sidebar {
  margin-left: -2px;
  margin-right: -2px;
  z-index: 3;
}
.resizer--ai {
  width: 4px;
  margin-right: -4px;
  z-index: 3;
}
.work {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--color-surface);
}
.tabs {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: var(--tabbar-height);
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
  overflow-x: auto;
  scrollbar-width: none;
}
.tab {
  position: relative;
  display: flex;
  align-items: center;
  flex: none;
  max-width: 220px;
  height: 30px;
  border: var(--border-width) solid transparent;
  border-bottom: 0;
  border-radius: var(--radius-md) var(--radius-md) 0 0;
  color: var(--color-text-muted);
}
.tab:hover {
  background: var(--color-surface-hover);
}
.tab--active {
  margin-bottom: -1px;
  height: 31px;
  border-color: var(--color-border);
  background: var(--color-surface);
  color: var(--color-text);
}
.tab__main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  height: 100%;
  padding: 0 4px 0 var(--space-3);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.tab__stripe {
  position: absolute;
  top: -1px;
  left: 6px;
  right: 6px;
  height: 2px;
  border-radius: 0 0 2px 2px;
  background: var(--tag);
}
.tab__title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tab__close {
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  margin-right: 4px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text-faint);
  cursor: pointer;
}
.tab__close:hover {
  background: var(--color-surface-sunken);
  color: var(--color-text);
}
.tabs__new {
  align-self: center;
  flex: none;
}
.work__body {
  position: relative;
  flex: 1;
  min-height: 0;
}
.work__pane {
  position: absolute;
  inset: 0;
}
.welcome__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.welcome__tips {
  display: grid;
  gap: var(--space-2);
  max-width: 520px;
  margin: var(--space-4) 0 0;
  padding: var(--space-3) var(--space-4);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  list-style: none;
  text-align: left;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.welcome__tips li {
  display: flex;
  gap: var(--space-2);
  align-items: flex-start;
}
.welcome__tips li :deep(svg) {
  flex: none;
  margin-top: 2px;
}
.assistant {
  min-width: 0;
}
.login {
  display: grid;
  place-items: center;
  height: 100%;
}
.login__card {
  display: grid;
  justify-items: center;
  gap: var(--space-3);
  width: 320px;
  padding: var(--space-6) var(--space-5);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: var(--shadow-md);
  text-align: center;
}
.login__card .field,
.login__card .btn {
  width: 100%;
}
.login__card p {
  margin: 0;
}
.login__error {
  color: var(--color-danger);
  font-size: var(--text-sm);
}
.toasts {
  position: fixed;
  bottom: var(--space-4);
  left: 50%;
  z-index: 70;
  display: grid;
  gap: var(--space-2);
  transform: translateX(-50%);
}
.toast {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 260px;
  max-width: 520px;
  padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  box-shadow: var(--shadow-md);
}
.toast span {
  flex: 1;
}
.toast--success {
  border-left: 3px solid var(--color-success);
}
.toast--danger {
  border-left: 3px solid var(--color-danger);
}
.toast--info {
  border-left: 3px solid var(--color-accent);
}
@media (max-width: 900px) {
  .topbar__conn .mono,
  .inline-icon {
  display: inline-block;
  vertical-align: -2px;
}
.palette-btn {
    display: none;
  }
}
</style>

<script setup lang="ts">
import { computed, ref } from "vue";
import { api, type Connection, type TableSummary } from "../lib/api.ts";
import {
  activeTab,
  errorText,
  loadConnections,
  loadDatabases,
  loadTables,
  openQueryTab,
  openRelationsTab,
  openTableTab,
  refreshSchema,
  state,
  toast,
} from "../lib/state.ts";
import Icon from "./Icon.vue";

const filter = ref("");
const menu = ref<{ x: number; y: number; items: { label: string; icon?: string; danger?: boolean; run: () => void }[] } | null>(null);

const f = computed(() => filter.value.trim().toLowerCase());

function isOpen(key: string) {
  return state.expanded.has(key);
}

async function toggleConnection(c: Connection) {
  const key = `c:${c.id}`;
  if (state.expanded.has(key)) state.expanded.delete(key);
  else {
    state.expanded.add(key);
    await loadDatabases(c.id);
  }
}

async function toggleDatabase(c: Connection, db: string) {
  const key = `d:${c.id}:${db}`;
  if (state.expanded.has(key)) state.expanded.delete(key);
  else {
    state.expanded.add(key);
    await loadTables(c.id, db);
  }
}

// Open nodes load their children on start.
for (const key of state.expanded) {
  const [kind, id, ...rest] = key.split(":");
  if (kind === "c" && id) void loadDatabases(id);
  if (kind === "d" && id) void loadTables(id, rest.join(":"));
}

function databasesOf(c: Connection): string[] | { error: string } | undefined {
  return state.databases[c.id];
}

function tablesOf(c: Connection, db: string): TableSummary[] | { error: string } | undefined {
  const list = state.tables[`${c.id}:${db}`];
  if (!list || !Array.isArray(list) || !f.value) return list;
  return list.filter((t) => t.name.toLowerCase().includes(f.value));
}

function isActive(c: Connection, db?: string, table?: string) {
  const t = activeTab.value;
  return t?.connectionId === c.id && (db === undefined || t.database === db) && (table === undefined || t.table === table);
}

function openMenu(event: MouseEvent, items: NonNullable<typeof menu.value>["items"]) {
  event.preventDefault();
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  menu.value = { x: event.type === "contextmenu" ? event.clientX : rect.right - 4, y: event.type === "contextmenu" ? event.clientY : rect.bottom, items };
}

function connectionMenu(event: MouseEvent, c: Connection) {
  openMenu(event, [
    { label: "New query", icon: "code", run: () => openQueryTab(c.id, c.database ?? null) },
    { label: "Edit connection", icon: "pencil", run: () => (state.connectionDialog = { mode: "edit", connection: c }) },
    { label: "Refresh", icon: "refresh", run: () => refreshSchema(c.id) },
    { label: "Delete connection", icon: "trash", danger: true, run: () => removeConnection(c) },
  ]);
}

function databaseMenu(event: MouseEvent, c: Connection, db: string) {
  openMenu(event, [
    { label: "New query", icon: "code", run: () => openQueryTab(c.id, db) },
    { label: "Relations diagram", icon: "graph", run: () => openRelationsTab(c.id, db) },
    ...(c.readOnly ? [] : [{ label: "New table", icon: "plus", run: () => (state.createTableDialog = { connectionId: c.id, database: db }) }]),
    { label: "Refresh", icon: "refresh", run: () => refreshSchema(c.id, db) },
  ]);
}

function tableMenu(event: MouseEvent, c: Connection, db: string, t: TableSummary) {
  openMenu(event, [
    { label: "Open data", icon: "table", run: () => openTableTab(c.id, db, t.name, "data") },
    { label: "Structure", icon: "columns", run: () => openTableTab(c.id, db, t.name, "structure") },
    { label: "Show DDL", icon: "code", run: () => openTableTab(c.id, db, t.name, "ddl") },
    { label: "Query this table", icon: "play", run: () => openQueryTab(c.id, db, `SELECT *\nFROM \`${t.name}\`\nLIMIT 100;`, t.name) },
  ]);
}

async function removeConnection(c: Connection) {
  if (!confirm(`Delete the connection "${c.name}"? Its query history goes too. The database itself is not touched.`)) return;
  try {
    await api.deleteConnection(c.id);
    await loadConnections();
    toast(`Deleted "${c.name}".`);
  } catch (error) {
    toast(errorText(error), "danger");
  }
}

function formatRows(n: number | null) {
  // MySQL's estimate; 0 often only means statistics have not been gathered yet.
  if (!n) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}
</script>

<template>
  <nav class="tree" aria-label="Connections">
    <div class="tree__head">
      <span class="tree__title">Connections</span>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" title="New connection" aria-label="New connection" @click="state.connectionDialog = { mode: 'create' }">
        <Icon name="plus" />
      </button>
    </div>
    <div class="tree__filter">
      <Icon name="search" :size="14" class="faint" />
      <input v-model="filter" class="tree__filter-input" placeholder="Filter tables" aria-label="Filter tables" />
    </div>

    <div class="tree__body scroll" role="tree">
      <p v-if="state.connectionsLoaded && state.connections.length === 0" class="tree__empty">
        No connections yet.
        <button class="btn btn--primary btn--sm" type="button" @click="state.connectionDialog = { mode: 'create' }">
          <Icon name="plus" :size="14" /> Add a connection
        </button>
      </p>

      <ul class="tree__list" role="group">
        <li v-for="c in state.connections" :key="c.id" role="treeitem" :aria-expanded="isOpen(`c:${c.id}`)">
          <div class="node node--connection" :data-color="c.color" @contextmenu="connectionMenu($event, c)">
            <button class="node__main" type="button" @click="toggleConnection(c)">
              <Icon :name="isOpen(`c:${c.id}`) ? 'chevronDown' : 'chevronRight'" :size="12" class="node__chevron" />
              <span class="tag-dot" />
              <span class="node__name">{{ c.name }}</span>
              <Icon v-if="c.readOnly" name="lock" :size="12" class="faint" label="Read-only" />
            </button>
            <button class="node__more btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Actions for ${c.name}`" @click="connectionMenu($event, c)">
              <Icon name="more" />
            </button>
          </div>

          <ul v-if="isOpen(`c:${c.id}`)" role="group" class="tree__list">
            <li v-if="!databasesOf(c)" class="node node--status"><span class="spinner" /> Connecting…</li>
            <li v-else-if="'error' in databasesOf(c)!" class="node node--error">
              <Icon name="alert" :size="14" />
              <span>{{ (databasesOf(c) as { error: string }).error }}</span>
              <button class="btn btn--sm" type="button" @click="loadDatabases(c.id, true)">Retry</button>
            </li>
            <template v-else>
              <li v-for="db in databasesOf(c) as string[]" :key="db" role="treeitem" :aria-expanded="isOpen(`d:${c.id}:${db}`)">
                <div class="node node--db" :class="{ 'node--active': isActive(c, db) && !activeTab?.table }" @contextmenu="databaseMenu($event, c, db)">
                  <button class="node__main" type="button" @click="toggleDatabase(c, db)">
                    <Icon :name="isOpen(`d:${c.id}:${db}`) ? 'chevronDown' : 'chevronRight'" :size="12" class="node__chevron" />
                    <Icon name="database" :size="14" class="node__icon" />
                    <span class="node__name">{{ db }}</span>
                  </button>
                  <button class="node__more btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Actions for ${db}`" @click="databaseMenu($event, c, db)">
                    <Icon name="more" />
                  </button>
                </div>
                <ul v-if="isOpen(`d:${c.id}:${db}`)" role="group" class="tree__list">
                  <li v-if="!tablesOf(c, db)" class="node node--status node--deep"><span class="spinner" /> Loading…</li>
                  <li v-else-if="'error' in tablesOf(c, db)!" class="node node--error node--deep">{{ (tablesOf(c, db) as { error: string }).error }}</li>
                  <template v-else>
                    <li v-if="(tablesOf(c, db) as TableSummary[]).length === 0" class="node node--status node--deep faint">
                      {{ filter ? "No matching tables" : "No tables" }}
                    </li>
                    <li v-for="t in tablesOf(c, db) as TableSummary[]" :key="t.name" role="treeitem">
                      <div class="node node--table node--deep" :class="{ 'node--active': isActive(c, db, t.name) }" @contextmenu="tableMenu($event, c, db, t)">
                        <button class="node__main" type="button" :title="t.comment || t.name" @click="openTableTab(c.id, db, t.name)">
                          <Icon :name="t.type === 'view' ? 'view' : 'table'" :size="14" class="node__icon" />
                          <span class="node__name">{{ t.name }}</span>
                          <span class="node__meta num" :title="t.rows ? `About ${t.rows.toLocaleString()} rows (MySQL's estimate)` : undefined">{{ formatRows(t.rows) }}</span>
                        </button>
                        <button class="node__more btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Actions for ${t.name}`" @click="tableMenu($event, c, db, t)">
                          <Icon name="more" />
                        </button>
                      </div>
                    </li>
                  </template>
                </ul>
              </li>
            </template>
          </ul>
        </li>
      </ul>
    </div>

    <Teleport to="body">
      <div v-if="menu" class="menu-backdrop" @mousedown="menu = null" @contextmenu.prevent="menu = null">
        <div class="menu" role="menu" :style="{ left: `${menu.x}px`, top: `${menu.y}px` }" @mousedown.stop>
          <button
            v-for="item in menu.items"
            :key="item.label"
            class="menu__item"
            :class="{ 'menu__item--danger': item.danger }"
            role="menuitem"
            type="button"
            @click="
              item.run();
              menu = null;
            "
          >
            <Icon v-if="item.icon" :name="item.icon as any" :size="14" />
            {{ item.label }}
          </button>
        </div>
      </div>
    </Teleport>
  </nav>
</template>

<style scoped>
.tree {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--color-surface-muted);
}
.tree__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2) var(--space-2) var(--space-1) var(--space-3);
}
.tree__title {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.tree__filter {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: 0 var(--space-2) var(--space-2);
  padding: 0 var(--space-2);
  height: var(--control-height-sm);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}
.tree__filter:focus-within {
  border-color: var(--color-accent);
}
.tree__filter-input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  font-size: var(--text-sm);
  outline: none;
}
.tree__body {
  flex: 1;
  min-height: 0;
  padding-bottom: var(--space-3);
}
.tree__empty {
  display: grid;
  gap: var(--space-2);
  justify-items: start;
  margin: var(--space-2) var(--space-3);
  color: var(--color-text-muted);
}
.tree__list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.node {
  display: flex;
  align-items: center;
  height: var(--row-height);
  padding-right: var(--space-1);
  border-radius: var(--radius-sm);
  margin: 0 var(--space-1);
}
.node:hover {
  background: var(--color-surface-hover);
}
.node--active {
  background: var(--color-surface-selected);
}
.node__main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 var(--space-1) 0 var(--space-2);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.node--db .node__main {
  padding-left: 22px;
}
.node--deep .node__main {
  padding-left: 46px;
}
.node__chevron {
  color: var(--color-text-faint);
}
.node__icon {
  color: var(--color-text-muted);
}
.node--table .node__icon {
  color: var(--color-accent);
}
.node__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.node--connection .node__name {
  font-weight: var(--weight-strong);
}
.node__meta {
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}
.node__more {
  opacity: 0;
}
.node:hover .node__more,
.node__more:focus-visible {
  opacity: 1;
}
.node--status,
.node--error {
  gap: var(--space-2);
  padding-left: 30px;
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}
.node--status.node--deep,
.node--error.node--deep {
  padding-left: 52px;
}
.node--error {
  height: auto;
  min-height: var(--row-height);
  padding-top: var(--space-1);
  padding-bottom: var(--space-1);
  color: var(--color-danger);
}
.node--error span {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}
.menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
}
.menu {
  position: fixed;
  min-width: 180px;
  padding: var(--space-1);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  box-shadow: var(--shadow-md);
}
.menu__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  height: var(--row-height);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.menu__item:hover,
.menu__item:focus-visible {
  background: var(--color-surface-hover);
}
.menu__item--danger {
  color: var(--color-danger);
}
</style>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type AzureKind, type Connection, type TableSummary } from "../lib/api.ts";
import { defaultSchema, firstRows } from "../lib/dialect.ts";
import type { IconName } from "../lib/icons.ts";
import {
  activeTab,
  askAi,
  AZURE_TAB,
  closeAzureTabs,
  duplicateConnection,
  errorText,
  loadAzure,
  loadConnections,
  loadDatabases,
  loadTables,
  openAzureTab,
  openQueryTab,
  openRelationsTab,
  openTableTab,
  refreshSchema,
  state,
  toast,
} from "../lib/state.ts";
import { levelOf, openProtection, protect, protectedFields, target } from "../lib/protection.ts";
import Icon from "./Icon.vue";

const filter = ref("");
const menu = ref<{ x: number; y: number; items: { label: string; icon?: string; danger?: boolean; run: () => void }[] } | null>(null);

const f = computed(() => filter.value.trim().toLowerCase());

function isOpen(key: string) {
  return state.expanded.has(key);
}

function toggleConnection(c: Connection) {
  const key = `c:${c.id}`;
  if (state.expanded.has(key)) state.expanded.delete(key);
  else state.expanded.add(key);
}

function toggleDatabase(c: Connection, db: string) {
  const key = `d:${c.id}:${db}`;
  if (state.expanded.has(key)) state.expanded.delete(key);
  else state.expanded.add(key);
}

// Tag groups ------------------------------------------------------------------------

interface TagGroup {
  key: string;
  /** Null for the "Untagged" group. */
  tag: string | null;
  /** Empty when no connection has tags: then the list shows without group headers. */
  label: string;
  connections: Connection[];
}

/** Connections grouped by tag, A to Z, untagged last. A connection with several tags shows under each. */
const groups = computed<TagGroup[]>(() => {
  const byTag = new Map<string, { tag: string; connections: Connection[] }>();
  const untagged: Connection[] = [];
  for (const c of state.connections) {
    const tags = c.tags ?? [];
    if (!tags.length) untagged.push(c);
    for (const tag of tags) {
      const key = tag.toLowerCase();
      if (!byTag.has(key)) byTag.set(key, { tag, connections: [] });
      byTag.get(key)!.connections.push(c);
    }
  }
  if (!byTag.size) return [{ key: "all", tag: null, label: "", connections: state.connections }];
  const tagged = [...byTag.values()]
    .sort((a, b) => a.tag.localeCompare(b.tag, undefined, { sensitivity: "base", numeric: true }))
    .map((g) => ({ key: `t:${g.tag.toLowerCase()}`, tag: g.tag, label: g.tag, connections: g.connections }));
  return untagged.length ? [...tagged, { key: "untagged", tag: null, label: "Untagged", connections: untagged }] : tagged;
});

/** Groups are open unless closed; the closed ones are kept with the other tree state. */
function collapseKey(g: TagGroup) {
  return `x:${g.key}`;
}

function isCollapsed(g: TagGroup) {
  return Boolean(g.label) && state.expanded.has(collapseKey(g));
}

function toggleTagGroup(g: TagGroup) {
  const key = collapseKey(g);
  if (state.expanded.has(key)) state.expanded.delete(key);
  else state.expanded.add(key);
}

function tagMenu(event: MouseEvent, g: TagGroup) {
  if (!g.label) return;
  const others = groups.value.filter((o) => o.label && o.key !== g.key);
  openMenu(event, [
      ...(g.tag ? [{ label: `New connection tagged ${g.tag}`, icon: "plus", run: () => (state.connectionDialog = { mode: "create", tags: [g.tag!] }) }] : []),
      { label: isCollapsed(g) ? "Expand group" : "Collapse group", icon: isCollapsed(g) ? "chevronDown" : "chevronRight", run: () => toggleTagGroup(g) },
      ...(others.length
        ? [
            {
              label: "Collapse other groups",
              icon: "chevronRight",
              run: () => {
                state.expanded.delete(collapseKey(g));
                for (const o of others) state.expanded.add(collapseKey(o));
              },
            },
          ]
        : []),
  ]);
}

// Every open node loads its children as soon as it opens, whoever opened it: a click, the last session, or a
// connection that was just added or restored.
const openNodes = computed(() => {
  const byId = new Map(state.connections.map((c) => [c.id, c]));
  return [...state.expanded].flatMap((key) => {
    const [kind, id = "", ...rest] = key.split(":");
    const connection = byId.get(id);
    return connection && (kind === "c" || kind === "d") ? [{ key, kind, connection, database: rest.join(":") }] : [];
  });
});

let loadedNodes = new Set<string>();
watch(
  openNodes,
  (nodes) => {
    const before = loadedNodes;
    loadedNodes = new Set(nodes.map((n) => n.key));
    for (const { key, kind, connection, database } of nodes) {
      if (before.has(key)) continue;
      if (kind === "d") void loadTables(connection.id, database);
      else if (connection.kind === "azure-storage") void loadAzure(connection.id);
      else void loadDatabases(connection.id);
    }
  },
  { immediate: true },
);

// Azure Storage ---------------------------------------------------------------------

const GROUPS: { kind: AzureKind; label: string; icon: IconName; key: "tables" | "containers" | "queues"; noun: string }[] = [
  { kind: "table", label: "Tables", icon: "table", key: "tables", noun: "table" },
  { kind: "container", label: "Blob containers", icon: "box", key: "containers", noun: "container" },
  { kind: "queue", label: "Queues", icon: "queue", key: "queues", noun: "queue" },
];

function azureOf(c: Connection) {
  return state.azure[c.id];
}

function groupItems(c: Connection, g: (typeof GROUPS)[number]): string[] | { error: string } | undefined {
  const r = state.azure[c.id];
  if (!r || "error" in r) return undefined;
  const list = r[g.key];
  if (!Array.isArray(list) || !f.value) return list;
  return list.filter((n) => n.toLowerCase().includes(f.value));
}

function toggleGroup(c: Connection, g: AzureKind) {
  const key = `g:${c.id}:${g}`;
  if (state.expanded.has(key)) state.expanded.delete(key);
  else state.expanded.add(key);
}

function isAzureActive(c: Connection, kind: AzureKind, name: string) {
  const t = activeTab.value;
  return t?.connectionId === c.id && t.kind === AZURE_TAB[kind] && t.table === name;
}

function groupMenu(event: MouseEvent, c: Connection, g: (typeof GROUPS)[number]) {
  openMenu(event, [
    ...(c.readOnly ? [] : [{ label: `New ${g.noun}`, icon: "plus", run: () => (state.createAzureDialog = { connectionId: c.id, kind: g.kind }) }]),
    { label: "Refresh", icon: "refresh", run: () => refreshSchema(c.id) },
  ]);
}

function azureItemMenu(event: MouseEvent, c: Connection, g: (typeof GROUPS)[number], name: string) {
  const ask: Record<AzureKind, string> = {
    table: `Look at the Azure table "${name}": what kind of entities it holds, how they are partitioned, and the properties they have.`,
    container: `Summarise what is in the blob container "${name}": its folders, file types and sizes.`,
    queue: `What is waiting in the queue "${name}"? Summarise the messages and anything that looks stuck (high dequeue counts).`,
  };
  openMenu(event, [
    { label: "Open", icon: g.icon, run: () => openAzureTab(c.id, g.kind, name) },
    { label: levelOf(c.id, target(g.kind, "", name)) ? "Change protection" : "Protect from agents", icon: "shield", run: () => protectItem(c, target(g.kind, "", name)) },
    { label: "Ask AI", icon: "sparkles", run: () => askAi(ask[g.kind]) },
    ...(c.readOnly ? [] : [{ label: `Delete ${g.noun}`, icon: "trash", danger: true, run: () => removeAzure(c, g, name) }]),
  ]);
}

async function removeAzure(c: Connection, g: (typeof GROUPS)[number], name: string) {
  const what = g.kind === "table" ? "every entity in it" : g.kind === "container" ? "every blob in it" : "every message in it";
  if (!confirm(`Delete the ${g.noun} "${name}" from ${c.name}? This deletes ${what} and can't be undone.`)) return;
  try {
    await api.azure.remove(c.id, g.kind, name);
    closeAzureTabs(c.id, g.kind, name);
    await loadAzure(c.id, true);
    toast(`Deleted the ${g.noun} "${name}".`);
  } catch (error) {
    toast(errorText(error), "danger");
  }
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
    ...(c.kind === "azure-storage" ? [] : [{ label: "New query", icon: "code", run: () => openQueryTab(c.id, c.database ?? null) }]),
    { label: "Edit connection", icon: "pencil", run: () => (state.connectionDialog = { mode: "edit", connection: c }) },
    { label: "Protected data", icon: "shield", run: () => openProtection(c.id) },
    { label: "Duplicate connection", icon: "copy", run: () => duplicateConnection(c) },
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
  const delta = c.kind === "delta";
  openMenu(event, [
    { label: "Open data", icon: "table", run: () => openTableTab(c.id, db, t.name, "data") },
    { label: "Structure", icon: "columns", run: () => openTableTab(c.id, db, t.name, "structure") },
    ...(delta ? [{ label: "History", icon: "history", run: () => openTableTab(c.id, db, t.name, "history") }] : []),
    { label: "Show DDL", icon: "code", run: () => openTableTab(c.id, db, t.name, "ddl") },
    { label: levelOf(c.id, target("table", db, t.name)) ? "Change protection" : "Protect from agents", icon: "shield", run: () => protectItem(c, target("table", db, t.name)) },
    { label: "Query this table", icon: "play", run: () => openQueryTab(c.id, db, firstRows(c.kind, db, t.name), t.name) },
  ]);
}

/** A new rule for a table, container or queue; when something covers it already, the list of rules. */
function protectItem(c: Connection, t: ReturnType<typeof target>) {
  if (levelOf(c.id, t)) openProtection(c.id, [t.scope === "table" ? [t.database, t.item].filter(Boolean).join(".") : `${t.scope} ${t.item}`]);
  else protect(c.id, t);
}

function protectionHint(c: Connection, t: ReturnType<typeof target>): string {
  if (levelOf(c.id, t)) return "Hidden from agents and reports";
  const n = t.scope === "table" ? protectedFields(c.id, t.database, t.item) : 0;
  return n ? `${n} protected ${n === 1 ? "field" : "fields"}` : "";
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
      <input v-model="filter" class="tree__filter-input" placeholder="Filter" aria-label="Filter tables, containers and queues" />
    </div>

    <div class="tree__body scroll" role="tree">
      <p v-if="state.connectionsLoaded && state.connections.length === 0" class="tree__empty">
        No connections yet.
        <button class="btn btn--primary btn--sm" type="button" @click="state.connectionDialog = { mode: 'create' }">
          <Icon name="plus" :size="14" /> Add a connection
        </button>
      </p>

      <template v-for="g in groups" :key="g.key">
        <div v-if="g.label" class="node node--group" @contextmenu="tagMenu($event, g)">
          <button class="node__main" type="button" :aria-expanded="!isCollapsed(g)" @click="toggleTagGroup(g)">
            <Icon :name="isCollapsed(g) ? 'chevronRight' : 'chevronDown'" :size="12" class="node__chevron" />
            <Icon name="tag" :size="13" class="node__icon" />
            <span class="node__name">{{ g.label }}</span>
            <span class="node__meta">{{ g.connections.length }}</span>
          </button>
          <button
            v-if="g.tag"
            class="node__more btn btn--ghost btn--icon btn--sm"
            type="button"
            :title="`New connection tagged ${g.tag}`"
            :aria-label="`New connection tagged ${g.tag}`"
            @click="state.connectionDialog = { mode: 'create', tags: [g.tag] }"
          >
            <Icon name="plus" />
          </button>
          <span v-else class="node__spacer" aria-hidden="true" />
        </div>
      <ul v-if="!isCollapsed(g)" class="tree__list" :class="{ 'tree__list--grouped': g.label }" role="group" :aria-label="g.label || undefined">
        <li v-for="c in g.connections" :key="c.id" role="treeitem" :aria-expanded="isOpen(`c:${c.id}`)">
          <div class="node node--connection" :data-color="c.color" @contextmenu="connectionMenu($event, c)">
            <button class="node__main" type="button" @click="toggleConnection(c)">
              <Icon :name="isOpen(`c:${c.id}`) ? 'chevronDown' : 'chevronRight'" :size="12" class="node__chevron" />
              <span class="tag-dot" />
              <span class="node__name">{{ c.name }}</span>
              <Icon v-if="c.kind === 'azure-storage'" name="cloud" :size="13" class="faint" label="Azure Storage" />
              <Icon v-else-if="c.kind === 'delta'" name="layers" :size="13" class="faint" label="Delta Lake" />
              <Icon v-else-if="c.kind === 'fabric'" name="warehouse" :size="13" class="faint" label="Fabric SQL" />
              <Icon v-if="levelOf(c.id, target('connection'))" name="shield" :size="12" class="node__shield" label="Hidden from agents and reports" />
              <Icon v-if="c.readOnly && c.kind !== 'delta' && c.kind !== 'fabric'" name="lock" :size="12" class="faint" label="Read-only" />
            </button>
            <button v-if="c.suggestedCount" class="node__suggested badge badge--warning" type="button" :title="`${c.suggestedCount} suggested protection ${c.suggestedCount === 1 ? 'rule' : 'rules'} to review`" @click="openProtection(c.id)">
              <Icon name="shield" :size="11" /> {{ c.suggestedCount }}
            </button>
            <button class="node__more btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Actions for ${c.name}`" @click="connectionMenu($event, c)">
              <Icon name="more" />
            </button>
          </div>

          <ul v-if="isOpen(`c:${c.id}`) && c.kind === 'azure-storage'" role="group" class="tree__list">
            <li v-if="!azureOf(c)" class="node node--status"><span class="spinner" /> Connecting…</li>
            <li v-else-if="'error' in azureOf(c)!" class="node node--error">
              <Icon name="alert" :size="14" />
              <span>{{ (azureOf(c) as { error: string }).error }}</span>
              <button class="btn btn--sm" type="button" @click="loadAzure(c.id, true)">Retry</button>
            </li>
            <template v-else>
              <li v-for="g in GROUPS" :key="g.kind" role="treeitem" :aria-expanded="isOpen(`g:${c.id}:${g.kind}`)">
                <div class="node node--db" @contextmenu="groupMenu($event, c, g)">
                  <button class="node__main" type="button" @click="toggleGroup(c, g.kind)">
                    <Icon :name="isOpen(`g:${c.id}:${g.kind}`) ? 'chevronDown' : 'chevronRight'" :size="12" class="node__chevron" />
                    <Icon :name="g.icon" :size="14" class="node__icon" />
                    <span class="node__name">{{ g.label }}</span>
                    <span v-if="Array.isArray(groupItems(c, g))" class="node__meta num">{{ (groupItems(c, g) as string[]).length }}</span>
                  </button>
                  <button class="node__more btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Actions for ${g.label}`" @click="groupMenu($event, c, g)">
                    <Icon name="more" />
                  </button>
                </div>
                <ul v-if="isOpen(`g:${c.id}:${g.kind}`)" role="group" class="tree__list">
                  <li v-if="groupItems(c, g) && 'error' in groupItems(c, g)!" class="node node--error node--deep">{{ (groupItems(c, g) as { error: string }).error }}</li>
                  <template v-else>
                    <li v-if="(groupItems(c, g) as string[]).length === 0" class="node node--status node--deep faint">
                      {{ filter ? `No matching ${g.noun}s` : `No ${g.noun}s` }}
                      <button v-if="!filter && !c.readOnly" class="btn btn--ghost btn--sm" type="button" @click="state.createAzureDialog = { connectionId: c.id, kind: g.kind }">
                        <Icon name="plus" :size="12" /> New
                      </button>
                    </li>
                    <li v-for="name in groupItems(c, g) as string[]" :key="name" role="treeitem">
                      <div class="node node--table node--deep" :class="{ 'node--active': isAzureActive(c, g.kind, name) }" @contextmenu="azureItemMenu($event, c, g, name)">
                        <button class="node__main" type="button" :title="name" @click="openAzureTab(c.id, g.kind, name)">
                          <Icon :name="g.icon" :size="14" class="node__icon" />
                          <span class="node__name">{{ name }}</span>
                          <Icon v-if="protectionHint(c, target(g.kind, '', name))" name="shield" :size="12" class="node__shield" :label="protectionHint(c, target(g.kind, '', name))" />
                        </button>
                        <button class="node__more btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Actions for ${name}`" @click="azureItemMenu($event, c, g, name)">
                          <Icon name="more" />
                        </button>
                      </div>
                    </li>
                  </template>
                </ul>
              </li>
            </template>
          </ul>

          <ul v-else-if="isOpen(`c:${c.id}`)" role="group" class="tree__list">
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
                    <Icon :name="defaultSchema(c.kind) ? 'folder' : 'database'" :size="14" class="node__icon" />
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
                          <Icon v-if="protectionHint(c, target('table', db, t.name))" name="shield" :size="12" class="node__shield" :label="protectionHint(c, target('table', db, t.name))" />
                          <span v-if="defaultSchema(c.kind)" class="node__meta" />
                          <span v-else class="node__meta num" :title="t.rows ? `About ${t.rows.toLocaleString()} rows (MySQL's estimate)` : undefined">{{ formatRows(t.rows) }}</span>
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
      </template>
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
.node--group .node__name {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.node--group .node__icon {
  color: var(--color-text-faint);
}
.node__spacer {
  flex: none;
  width: var(--control-height-sm);
}
.tree__list--grouped {
  margin-left: var(--space-2);
}
.node--db .node__main {
  padding-left: 22px;
}
.node--deep .node__main {
  padding-left: 46px;
}
.node__shield {
  flex: none;
  color: var(--color-accent);
}
.node__suggested {
  gap: 3px;
  border: 0;
  cursor: pointer;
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

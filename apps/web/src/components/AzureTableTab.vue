<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { api, type AzureEntity, type EdmType, type EntitiesPage, type EntityChange, type ResultField } from "../lib/api.ts";
import { toCsv } from "../lib/export.ts";
import { learnProperties, parseFilter, type FilterProblem, type FilterProperty } from "../lib/odata.ts";
import { askAi, connectionById, errorText, schemaVersion, saveFile, toast, type Tab } from "../lib/state.ts";
import { columnLevels, protectField, target } from "../lib/protection.ts";
import AzurePane from "./AzurePane.vue";
import DataGrid from "./DataGrid.vue";
import AzureFilterHistory from "./AzureFilterHistory.vue";
import AzureFilterRows from "./AzureFilterRows.vue";
import EntityPanel from "./EntityPanel.vue";
import Icon from "./Icon.vue";
import ODataInput from "./ODataInput.vue";
import SqlPreviewDialog from "./SqlPreviewDialog.vue";

/**
 * Entities of one Azure table: an OData filter (typed, or built in rows), a grid of every property seen, and a side panel
 * that edits the entity under the cursor with its property types.
 */
const props = defineProps<{ tab: Tab }>();
const table = computed(() => props.tab.table!);
const conn = computed(() => connectionById(props.tab.connectionId));
const readOnly = computed(() => Boolean(conn.value?.readOnly));

const PAGE_SIZES = [50, 100, 500, 1000];
const filter = ref("");
const appliedFilter = ref("");
const rowsOpen = ref(false);
/** Everything seen in the entities loaded since the tab opened, so a narrow result keeps the suggestions. */
const known = shallowRef<FilterProperty[]>(learnProperties([], []));
const top = ref(100);
const entities = shallowRef<AzureEntity[]>([]);
const columns = ref<{ name: string; type: EdmType }[]>([]);
const token = ref<string | undefined>();
const loading = ref(false);
const error = ref<string | null>(null);
const selected = ref<number[]>([]);
const cursor = ref<number | null>(null);
const creating = ref(false);
const sort = ref<{ column: string; dir: "asc" | "desc" } | null>(null);
const preview = ref<{ title: string; lines: string[]; changes: EntityChange[]; danger: boolean; label: string } | null>(null);

function merge(page: EntitiesPage, append: boolean) {
  entities.value = append ? [...entities.value, ...page.entities] : page.entities;
  const seen = new Map(append ? columns.value.map((c) => [c.name, c.type]) : []);
  for (const c of page.columns) if (!seen.has(c.name)) seen.set(c.name, c.type);
  columns.value = [...seen].map(([name, type]) => ({ name, type }));
  token.value = page.continuationToken;
  known.value = learnProperties(known.value, page.entities);
}

async function load(append = false) {
  loading.value = true;
  error.value = null;
  try {
    const page = await api.azure.entities(props.tab.connectionId, table.value, {
      filter: appliedFilter.value || undefined,
      top: top.value,
      continuationToken: append ? token.value : undefined,
    });
    merge(page, append);
    if (!append) {
      selected.value = [];
      if (cursor.value != null && cursor.value >= entities.value.length) cursor.value = null;
    }
  } catch (e) {
    error.value = errorText(e);
    if (!append) merge({ entities: [], columns: [] }, false);
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.tab.connectionId, props.tab.table, schemaVersion.value],
  (now, before) => {
    if (before && (now[0] !== before[0] || now[1] !== before[1])) known.value = learnProperties([], []);
    void load();
  },
  { immediate: true },
);

const pending = computed(() => filter.value.trim() !== appliedFilter.value);
/** What is wrong with the filter, a moment after typing stops. */
const problems = ref<FilterProblem[]>([]);
let checking: ReturnType<typeof setTimeout> | undefined;
function checkFilter() {
  clearTimeout(checking);
  const text = filter.value;
  // The last word may still be on its way, so it is only judged once the filter has run.
  problems.value = parseFilter(text, known.value).problems.filter((p) => !pending.value || !(p.unfinished || (p.severity !== "warning" && p.to === text.length && !p.fix)));
}
watch([filter, known], ([text], [before]) => {
  if (text !== before) problems.value = [];
  clearTimeout(checking);
  checking = setTimeout(checkFilter, 500);
});
onBeforeUnmount(() => clearTimeout(checking));

const filterInput = ref<InstanceType<typeof ODataInput>>();
function applyFix(p: FilterProblem) {
  const text = filter.value;
  filter.value = text.slice(0, p.fix!.from) + p.fix!.insert + text.slice(p.fix!.to);
  checkFilter();
  filterInput.value?.focus();
}

function run() {
  appliedFilter.value = filter.value.trim();
  cursor.value = null;
  creating.value = false;
  checkFilter();
  void load();
}

function useFilter(text: string) {
  filter.value = text;
  run();
}

function clearFilter() {
  filter.value = "";
  run();
}

const NUMERIC: Partial<Record<EdmType, string>> = { Int32: "long", Int64: "longlong", Double: "double" };

const fields = computed<ResultField[]>(() => [
  { name: "PartitionKey", type: "String" },
  { name: "RowKey", type: "String" },
  { name: "Timestamp", type: "DateTime" },
  ...columns.value.map((c) => ({ name: c.name, type: NUMERIC[c.type] ?? c.type })),
]);

/** Indexes into entities, in the grid's order (sorting is client-side, over the loaded pages). */
const order = computed(() => {
  const idx = entities.value.map((_, i) => i);
  const s = sort.value;
  if (!s) return idx;
  const get = (e: AzureEntity) => (s.column === "PartitionKey" ? e.partitionKey : s.column === "RowKey" ? e.rowKey : s.column === "Timestamp" ? e.timestamp : e.properties[s.column]?.value);
  const type = columns.value.find((c) => c.name === s.column)?.type;
  const numeric = type === "Int32" || type === "Int64" || type === "Double";
  return idx.sort((a, b) => {
    const x = get(entities.value[a]!);
    const y = get(entities.value[b]!);
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
    const r = numeric ? Number(x) - Number(y) : String(x).localeCompare(String(y), undefined, { numeric: true });
    return s.dir === "asc" ? r : -r;
  });
});

const rows = computed(() =>
  order.value.map((i) => {
    const e = entities.value[i]!;
    return [e.partitionKey, e.rowKey, e.timestamp ?? null, ...columns.value.map((c) => e.properties[c.name]?.value ?? null)];
  }),
);

function onSort(column: string) {
  sort.value = sort.value?.column === column ? (sort.value.dir === "asc" ? { column, dir: "desc" } : null) : { column, dir: "asc" };
}

const current = computed(() => (creating.value ? null : cursor.value == null ? null : (entities.value[order.value[cursor.value]!] ?? null)));
const panelOpen = computed(() => creating.value || current.value != null);

function startNew() {
  creating.value = true;
  cursor.value = null;
}

function closePanel() {
  creating.value = false;
  cursor.value = null;
}

// Writes ------------------------------------------------------------------------------

function describe(change: EntityChange): string {
  const key = (pk: string, rk: string) => `(PartitionKey '${pk}', RowKey '${rk}')`;
  if (change.kind === "delete") return `DELETE entity ${key(change.partitionKey, change.rowKey)}`;
  const e = change.entity;
  const verb = change.kind === "insert" ? "INSERT" : change.mode === "merge" ? "MERGE INTO" : "REPLACE";
  const lines = Object.entries(e.properties).map(([k, p]) => `  ${k}: ${p.type} = ${p.type === "String" ? JSON.stringify(p.value) : p.value}`);
  return [`${verb} entity ${key(e.partitionKey, e.rowKey)}`, ...(lines.length ? lines : ["  (no properties)"])].join("\n");
}

function review(changes: EntityChange[], title: string, label: string) {
  preview.value = { title, lines: changes.map(describe), changes, danger: changes.some((c) => c.kind === "delete" || (c.kind === "update" && c.mode === "replace")), label };
}

function onSave(change: EntityChange) {
  review([change], change.kind === "insert" ? "Add entity" : "Save entity", change.kind === "insert" ? "Add entity" : "Save");
}

function onDelete(e: AzureEntity) {
  review([{ kind: "delete", partitionKey: e.partitionKey, rowKey: e.rowKey, etag: e.etag }], "Delete entity", "Delete");
}

function deleteSelected() {
  const list = selected.value.map((i) => entities.value[order.value[i]!]!).filter(Boolean);
  if (!list.length) return;
  review(
    list.map((e) => ({ kind: "delete", partitionKey: e.partitionKey, rowKey: e.rowKey, etag: e.etag })),
    `Delete ${list.length} entit${list.length === 1 ? "y" : "ies"}`,
    "Delete",
  );
}

async function apply() {
  const p = preview.value!;
  const r = await api.azure.applyEntities(props.tab.connectionId, table.value, p.changes);
  toast(`Saved. ${r.applied} change${r.applied === 1 ? "" : "s"} applied.`, "success");
  const inserted = p.changes[0]?.kind === "insert" ? p.changes[0].entity : null;
  creating.value = false;
  await load();
  if (inserted) {
    const at = order.value.findIndex((i) => entities.value[i]!.partitionKey === inserted.partitionKey && entities.value[i]!.rowKey === inserted.rowKey);
    cursor.value = at >= 0 ? at : null;
  }
}

function exportCsv() {
  void saveFile(`${table.value}.csv`, toCsv(fields.value, rows.value), "text/csv");
}

function ask() {
  askAi(
    `Look at the Azure table "${table.value}"${appliedFilter.value ? ` (filter: ${appliedFilter.value})` : ""}: what the entities hold, how they are partitioned, and anything that looks inconsistent between them.`,
  );
}
</script>

<template>
  <AzurePane :connection-id="tab.connectionId" icon="table" kind="Azure table" :name="table">
    <template #actions>
      <button class="btn btn--ghost btn--sm" type="button" @click="ask"><Icon name="sparkles" :size="14" /> Ask AI</button>
    </template>

    <div class="toolbar query">
      <form class="query__filter" @submit.prevent="run">
        <button class="btn btn--ghost btn--sm" type="button" :aria-expanded="rowsOpen" :aria-pressed="rowsOpen" title="Build the filter from a property, an operator and a value" @click="rowsOpen = !rowsOpen">
          <Icon name="filter" :size="14" /> Filter
        </button>
        <ODataInput ref="filterInput" v-model="filter" class="query__field" label="OData filter" placeholder="Type for suggestions, e.g. PartitionKey eq 'eu'" :known="known" :problems="problems" @run="run" />
        <AzureFilterHistory :connection-id="tab.connectionId" :table="table" @pick="useFilter" />
        <button class="btn btn--sm" :class="{ 'btn--primary': pending }" type="submit"><Icon name="play" :size="14" /> Run</button>
        <button v-if="appliedFilter" class="btn btn--ghost btn--sm" type="button" @click="clearFilter">Clear</button>
      </form>
      <div class="query__actions">
        <span class="toolbar__sep" />
        <button class="btn btn--ghost btn--sm" type="button" title="Reload" @click="load()"><Icon name="refresh" :size="14" /> Refresh</button>
        <template v-if="!readOnly">
          <button class="btn btn--ghost btn--sm" type="button" @click="startNew"><Icon name="plus" :size="14" /> Entity</button>
          <button class="btn btn--ghost btn--sm" type="button" :disabled="selected.length === 0" @click="deleteSelected">
            <Icon name="trash" :size="14" /> Delete{{ selected.length ? ` (${selected.length})` : "" }}
          </button>
        </template>
        <span class="toolbar__spacer" />
        <button class="btn btn--ghost btn--sm" type="button" :disabled="!entities.length" @click="exportCsv"><Icon name="download" :size="14" /> CSV</button>
      </div>
    </div>

    <div v-if="problems[0]" class="problem" :class="`problem--${problems[0].severity}`" role="status">
      <Icon name="alert" :size="14" />
      <span>{{ problems[0].message }}</span>
      <button v-if="problems[0].fix" class="btn btn--sm" type="button" @click="applyFix(problems[0])">Fix it</button>
    </div>

    <AzureFilterRows v-if="rowsOpen" v-model="filter" :known="known" @run="run" />

    <div v-if="error" class="notice notice--danger body-notice" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>

    <div class="split" :class="{ 'split--panel': panelOpen }">
      <div class="split__grid">
        <DataGrid
          v-if="entities.length"
          :fields="fields"
          :rows="rows"
          :selected="selected"
          :key-columns="['PartitionKey', 'RowKey']"
          :sort="sort"
          sortable
          :protection="columnLevels(tab.connectionId, '', table, fields.map((f) => f.name))"
          protectable
          @protect="protectField(tab.connectionId, target('field', '', table, $event.name), $event.type)"
          @sort="onSort"
          @select="selected = $event"
          @cursor="
            cursor = $event;
            creating = false;
          "
        />
        <div v-else-if="!loading && !error" class="empty">
          <h2>{{ appliedFilter ? "No entities match" : "This table is empty" }}</h2>
          <p v-if="appliedFilter">Nothing matches <code>{{ appliedFilter }}</code>. Text must match exactly, including upper and lower case.</p>
          <p v-else>Entities you add show up here.</p>
          <button v-if="!readOnly && !appliedFilter" class="btn btn--primary" type="button" @click="startNew"><Icon name="plus" :size="14" /> Add an entity</button>
        </div>
        <div v-else-if="loading" class="empty"><span class="spinner" /></div>
      </div>
      <EntityPanel
        v-if="panelOpen"
        :key="creating ? 'new' : `${current?.partitionKey}\u0000${current?.rowKey}\u0000${current?.etag}`"
        :entity="current"
        :columns="columns"
        :read-only="readOnly"
        :default-partition="appliedFilter.match(/PartitionKey eq '([^']*)'/)?.[1]"
        @save="onSave"
        @delete="onDelete"
        @close="closePanel"
      />
    </div>

    <footer class="pager">
      <span class="muted small">Click a row to see and edit the entity. Shift-click row numbers to select several.</span>
      <span class="toolbar__spacer" />
      <span v-if="loading" class="spinner" />
      <span class="num muted small">{{ entities.length.toLocaleString() }} loaded{{ token ? ", more available" : "" }}</span>
      <button class="btn btn--sm" type="button" :disabled="!token || loading" @click="load(true)">Load more</button>
      <label class="small muted">
        <span class="sr-only">Entities per page</span>
        <select v-model.number="top" class="select select--sm" @change="load()">
          <option v-for="n in PAGE_SIZES" :key="n" :value="n">{{ n }} / page</option>
        </select>
      </label>
    </footer>

    <SqlPreviewDialog
      v-if="preview"
      :title="preview.title"
      :statements="preview.lines"
      :lead="preview.lines.length === 1 ? `This change will be sent to ${table}:` : `These ${preview.lines.length} changes will be sent to ${table}, one by one:`"
      :confirm-label="preview.label"
      :danger="preview.danger"
      :apply="apply"
      @close="preview = null"
    />
  </AzurePane>
</template>

<style scoped>
/* The filter keeps a readable width; the actions move below it when the pane is narrow. */
.query {
  flex-wrap: wrap;
}
.query__filter,
.query__actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.query__filter {
  flex: 1 1 520px;
  min-width: 0;
}
.query__filter [aria-expanded="true"] {
  background: var(--color-surface-selected);
}
.query__actions {
  flex: 1 1 auto;
}
.query__field {
  flex: 1;
  min-width: 0;
  max-width: 900px;
}
.problem {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 32px;
  padding: var(--space-1) var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-info-soft);
  font-size: var(--text-sm);
}
.problem--error {
  background: var(--color-danger-soft);
}
.problem--warning {
  background: var(--color-warning-soft);
}
.body-notice {
  margin: var(--space-2);
}
.split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
}
.split--panel {
  grid-template-columns: minmax(0, 1fr) minmax(300px, 380px);
}
.split__grid {
  position: relative;
  min-height: 0;
  min-width: 0;
}
.pager {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 34px;
  padding: 0 var(--space-2);
  border-top: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.pager .select {
  width: auto;
}
.small {
  font-size: var(--text-sm);
}
</style>

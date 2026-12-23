<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from "vue";
import { api, type FilterOp, type RowChange, type RowsPage, type RowsQuery } from "../lib/api.ts";
import { toCsv } from "../lib/export.ts";
import { connectionById, errorText, openQueryTab, saveFile, toast, type Tab } from "../lib/state.ts";
import { columnLevels, protectField, target } from "../lib/protection.ts";
import DataGrid from "./DataGrid.vue";
import Icon from "./Icon.vue";
import SqlPreviewDialog from "./SqlPreviewDialog.vue";

const props = defineProps<{ tab: Tab }>();

const PAGE_SIZES = [50, 100, 250, 500, 1000];
const OPS: FilterOp[] = ["=", "!=", "<", ">", "<=", ">=", "like", "not like", "is null", "is not null"];

const page = shallowRef<RowsPage | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const offset = ref(0);
const limit = ref(100);
const sort = ref<{ column: string; dir: "asc" | "desc" } | null>(null);
const filters = ref<{ column: string; op: FilterOp; value: string }[]>([]);
const appliedFilters = ref<typeof filters.value>([]);

// Unsaved changes.
const edits = reactive<Record<string, unknown>>({});
const newRows = ref<unknown[][]>([]);
const deleted = reactive(new Set<number>());
const selected = ref<number[]>([]);
const preview = ref<{ statements: string[]; changes: RowChange[] } | null>(null);

const connection = computed(() => connectionById(props.tab.connectionId));
const readOnly = computed(() => Boolean(connection.value?.readOnly));
const isDelta = computed(() => connection.value?.kind === "delta");
/** Delta time travel: the version or time typed in the toolbar. */
const asOfInput = ref(props.tab.asOf?.version != null ? String(props.tab.asOf.version) : (props.tab.asOf?.timestamp ?? ""));
const asOfLabel = computed(() => {
  const a = props.tab.asOf;
  if (!a) return "";
  return a.version != null ? `version ${a.version}` : new Date(a.timestamp!).toLocaleString();
});

function travel() {
  const v = asOfInput.value.trim();
  if (!v) {
    props.tab.asOf = undefined;
  } else if (/^\d+$/.test(v)) {
    props.tab.asOf = { version: Number(v) };
  } else {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return toast("Enter a version number, or a date and time such as 2026-03-01 12:00.", "danger");
    props.tab.asOf = { timestamp: d.toISOString() };
  }
}

function backToLatest() {
  asOfInput.value = "";
  props.tab.asOf = undefined;
}
const rows = computed(() => [...(page.value?.rows ?? []), ...newRows.value]);
const loadedCount = computed(() => page.value?.rows.length ?? 0);
const dirty = computed(() => Object.keys(edits).length > 0 || newRows.value.length > 0 || deleted.size > 0);
const changeCount = computed(() => new Set(Object.keys(edits).map((k) => k.split(":")[0])).size + newRows.value.length + deleted.size);

/** The total when a page came without one: counted after its rows show, and kept while paging and sorting. */
const counted = ref<{ key: string; total: number | null } | null>(null);
const counting = ref(false);
let count: AbortController | undefined;

async function countRows(q: RowsQuery, key: string) {
  const mine = (count = new AbortController());
  counting.value = true;
  try {
    const { total } = await api.countRows(props.tab.connectionId, props.tab.database!, props.tab.table!, q, mine.signal);
    if (count === mine) counted.value = { key, total };
  } catch {
    // Stopped, or too much to count in time: the rows show without a total.
    if (count === mine) counted.value = { key, total: null };
  } finally {
    if (count === mine) counting.value = false;
  }
}

function stopCounting() {
  count?.abort();
  count = undefined;
  counting.value = false;
}
onBeforeUnmount(stopCounting);

/** What not to trust in a Delta table's rows. It reads the table's log, so the rows don't wait for it. */
const warnings = shallowRef<string[]>([]);
async function loadWarnings() {
  warnings.value = [];
  if (!isDelta.value) return;
  const { connectionId, database, table } = props.tab;
  const found = await api.deltaWarnings(connectionId, database!, table!).catch(() => null);
  if (found && connectionId === props.tab.connectionId && database === props.tab.database && table === props.tab.table) warnings.value = found.warnings;
}

let loads = 0;
async function load(options: { keepTotal?: boolean } = {}) {
  const mine = ++loads;
  loading.value = true;
  error.value = null;
  const query: RowsQuery = {
    offset: offset.value,
    limit: limit.value,
    orderBy: sort.value?.column,
    orderDir: sort.value?.dir,
    filters: appliedFilters.value.filter((f) => f.column),
    asOf: props.tab.asOf,
  };
  const key = JSON.stringify([props.tab.connectionId, props.tab.database, props.tab.table, query.filters, query.asOf]);
  // Paging and sorting keep the total, and a count still under way; anything else counts again.
  if (!options.keepTotal) {
    stopCounting();
    counted.value = null;
  }
  try {
    const result = await api.rows(props.tab.connectionId, props.tab.database!, props.tab.table!, query);
    if (mine !== loads) return;
    page.value = result;
    discard();
    if (result.countLater && counted.value?.key !== key && !counting.value) void countRows({ filters: query.filters, asOf: query.asOf }, key);
  } catch (e) {
    if (mine === loads) error.value = errorText(e);
  } finally {
    if (mine === loads) loading.value = false;
  }
}
watch(() => [props.tab.connectionId, props.tab.database, props.tab.table], () => (void loadWarnings(), load()), { immediate: true });
watch(
  () => JSON.stringify(props.tab.asOf ?? null),
  () => {
    offset.value = 0;
    asOfInput.value = props.tab.asOf?.version != null ? String(props.tab.asOf.version) : (props.tab.asOf?.timestamp ?? "");
    void load();
  },
);

function guard(): boolean {
  return !dirty.value || confirm("Discard your unsaved changes?");
}

function onSort(column: string) {
  if (!guard()) return;
  sort.value = sort.value?.column !== column ? { column, dir: "asc" } : sort.value.dir === "asc" ? { column, dir: "desc" } : null;
  offset.value = 0;
  void load({ keepTotal: true });
}

function go(to: number) {
  if (!guard()) return;
  offset.value = Math.max(0, to);
  void load({ keepTotal: true });
}

function applyFilters() {
  if (!guard()) return;
  appliedFilters.value = filters.value.map((f) => ({ ...f }));
  offset.value = 0;
  void load();
}

function addFilter() {
  filters.value.push({ column: page.value?.fields[0]?.name ?? "", op: "=", value: "" });
}

function removeFilter(i: number) {
  filters.value.splice(i, 1);
  applyFilters();
}

function discard() {
  for (const k of Object.keys(edits)) delete edits[k];
  newRows.value = [];
  deleted.clear();
  selected.value = [];
}

function onEdit(row: number, col: number, value: unknown) {
  if (readOnly.value) return toast("This connection is read-only.", "danger");
  if (row >= loadedCount.value) {
    newRows.value[row - loadedCount.value]![col] = value;
    newRows.value = [...newRows.value];
    return;
  }
  const original = page.value?.rows[row]?.[col];
  const key = `${row}:${col}`;
  if (value === original || (value == null && original == null)) delete edits[key];
  else edits[key] = value;
}

function addRow() {
  if (readOnly.value) return toast("This connection is read-only.", "danger");
  newRows.value = [...newRows.value, (page.value?.fields ?? []).map(() => null)];
}

function deleteSelected() {
  if (readOnly.value) return toast("This connection is read-only.", "danger");
  const newOnes = selected.value.filter((i) => i >= loadedCount.value).map((i) => i - loadedCount.value);
  newRows.value = newRows.value.filter((_, i) => !newOnes.includes(i));
  for (const i of selected.value) if (i < loadedCount.value) deleted.add(i);
  selected.value = [];
}

function rowState(i: number) {
  if (i >= loadedCount.value) return "new" as const;
  return deleted.has(i) ? ("deleted" as const) : undefined;
}

function keyOf(row: number): Record<string, unknown> {
  const p = page.value!;
  const cols = p.primaryKey.length ? p.primaryKey : p.fields.map((f) => f.name);
  return Object.fromEntries(cols.map((name) => [name, p.rows[row]?.[p.fields.findIndex((f) => f.name === name)] ?? null]));
}

function changes(): RowChange[] {
  const p = page.value!;
  const out: RowChange[] = [];
  const byRow = new Map<number, Record<string, unknown>>();
  for (const [key, value] of Object.entries(edits)) {
    const [r, c] = key.split(":").map(Number) as [number, number];
    if (deleted.has(r)) continue;
    const values = byRow.get(r) ?? {};
    values[p.fields[c]!.name] = value;
    byRow.set(r, values);
  }
  for (const [r, values] of byRow) out.push({ kind: "update", key: keyOf(r), values });
  for (const r of deleted) out.push({ kind: "delete", key: keyOf(r) });
  for (const row of newRows.value) {
    // Columns left empty in a new row take their defaults.
    const values = Object.fromEntries(p.fields.map((f, i) => [f.name, row[i]]).filter(([, v]) => v !== null && v !== undefined));
    out.push({ kind: "insert", values });
  }
  return out;
}

async function reviewChanges() {
  try {
    const list = changes();
    const { statements } = await api.previewChanges(props.tab.connectionId, props.tab.database!, props.tab.table!, list);
    preview.value = { statements, changes: list };
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

async function applyChanges() {
  const result = await api.applyChanges(props.tab.connectionId, props.tab.database!, props.tab.table!, preview.value!.changes);
  toast(`Saved. ${result.affectedRows} row${result.affectedRows === 1 ? "" : "s"} changed.`, "success");
  await load();
}

function openAsQuery() {
  if (page.value) openQueryTab(props.tab.connectionId, props.tab.database, `${page.value.sql};`, props.tab.table);
}

function exportCsv() {
  if (page.value) void saveFile(`${props.tab.table}.csv`, toCsv(page.value.fields, page.value.rows), "text/csv");
}

const total = computed(() => page.value?.total ?? (page.value?.countLater ? (counted.value?.total ?? null) : null));
const lastPage = computed(() => (total.value != null ? pageEnd.value >= total.value : page.value != null && loadedCount.value < limit.value));
const pageEnd = computed(() => offset.value + loadedCount.value);
</script>

<template>
  <div class="data">
    <div class="toolbar">
      <button class="btn btn--ghost btn--sm" type="button" title="Reload" @click="guard() && load()"><Icon name="refresh" :size="14" /> Refresh</button>
      <button class="btn btn--ghost btn--sm" type="button" :aria-pressed="filters.length > 0" @click="filters.length ? applyFilters() : addFilter()">
        <Icon name="filter" :size="14" /> Filter
      </button>
      <span class="toolbar__sep" />
      <template v-if="!readOnly">
        <button class="btn btn--ghost btn--sm" type="button" @click="addRow"><Icon name="plus" :size="14" /> Row</button>
        <button class="btn btn--ghost btn--sm" type="button" :disabled="selected.length === 0" @click="deleteSelected">
          <Icon name="trash" :size="14" /> Delete{{ selected.length ? ` (${selected.length})` : "" }}
        </button>
      </template>
      <template v-else-if="isDelta">
        <form class="asof" @submit.prevent="travel">
          <label for="asof-input" class="small muted">As of</label>
          <input
            id="asof-input"
            v-model="asOfInput"
            class="input input--sm mono"
            placeholder="latest"
            title="A version number, or a date and time (2026-03-01 12:00)"
            spellcheck="false"
          />
          <button class="btn btn--sm" type="submit">Go</button>
        </form>
        <span v-if="tab.asOf" class="badge badge--accent">
          <Icon name="history" :size="12" />&nbsp;Showing {{ asOfLabel }}
        </span>
        <button v-if="tab.asOf" class="btn btn--ghost btn--sm" type="button" @click="backToLatest">Back to latest</button>
      </template>
      <span v-else class="badge badge--warning"><Icon name="lock" :size="12" />&nbsp;Read-only</span>
      <template v-if="dirty">
        <span class="toolbar__sep" />
        <span class="pending">{{ changeCount }} unsaved change{{ changeCount === 1 ? "" : "s" }}</span>
        <button class="btn btn--sm" type="button" @click="discard">Discard</button>
        <button class="btn btn--primary btn--sm" type="button" @click="reviewChanges">Review and save</button>
      </template>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--sm" type="button" title="Open this view's SELECT in a query tab" @click="openAsQuery"><Icon name="code" :size="14" /> SQL</button>
      <button class="btn btn--ghost btn--sm" type="button" @click="exportCsv"><Icon name="download" :size="14" /> CSV</button>
    </div>

    <form v-if="filters.length" class="filters" @submit.prevent="applyFilters">
      <div v-for="(f, i) in filters" :key="i" class="filter">
        <select v-model="f.column" class="select select--sm" aria-label="Column">
          <option v-for="field in page?.fields" :key="field.name" :value="field.name">{{ field.name }}</option>
        </select>
        <select v-model="f.op" class="select select--sm op" aria-label="Operator">
          <option v-for="op in OPS" :key="op" :value="op">{{ op }}</option>
        </select>
        <input v-if="!f.op.startsWith('is')" v-model="f.value" class="input input--sm" :placeholder="f.op.includes('like') ? '%text%' : 'value'" aria-label="Value" />
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove filter" @click="removeFilter(i)"><Icon name="x" :size="14" /></button>
      </div>
      <button class="btn btn--ghost btn--sm" type="button" @click="addFilter"><Icon name="plus" :size="14" /> Add</button>
      <button class="btn btn--sm" type="submit">Apply</button>
    </form>

    <div v-if="error" class="notice notice--danger data__error" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>

    <div v-for="w in warnings" :key="w" class="notice notice--warning data__error" role="status"><Icon name="alert" /><span>{{ w }}</span></div>

    <div class="data__grid">
      <DataGrid
        v-if="page"
        :fields="page.fields"
        :rows="rows"
        :editable="!readOnly"
        :edits="edits"
        :row-state="rowState"
        :sort="sort"
        sortable
        :selected="selected"
        :key-columns="page.primaryKey"
        :row-offset="offset"
        :protection="columnLevels(tab.connectionId, tab.database!, tab.table!, page.fields.map((f) => f.name))"
        protectable
        @protect="protectField(tab.connectionId, target('field', tab.database!, tab.table!, $event.name), $event.type)"
        @edit="onEdit"
        @sort="onSort"
        @select="selected = $event"
      />
      <div v-else-if="loading" class="empty"><span class="spinner" /></div>
    </div>

    <footer class="pager">
      <span v-if="page && !page.primaryKey.length && !readOnly" class="faint small" title="Rows are matched on every column when saving, one row at a time.">
        <Icon name="alert" :size="12" /> No primary key: edits match the whole row.
      </span>
      <span class="toolbar__spacer" />
      <span v-if="loading" class="spinner" />
      <span class="num muted small">
        <template v-if="loadedCount">{{ (offset + 1).toLocaleString() }}–{{ pageEnd.toLocaleString() }}</template><template v-else>0</template>
        <template v-if="total != null"> of {{ total.toLocaleString() }}</template>
        <span v-else-if="counting" class="faint" title="Counting reads more of the table, so it runs after the rows show."> · counting…</span>
      </span>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Previous page" :disabled="offset === 0" @click="go(offset - limit)">
        <Icon name="chevronRight" :size="14" style="transform: rotate(180deg)" />
      </button>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Next page" :disabled="lastPage" @click="go(offset + limit)">
        <Icon name="chevronRight" :size="14" />
      </button>
      <label class="small muted">
        <span class="sr-only">Rows per page</span>
        <select v-model.number="limit" class="select select--sm" @change="go(0)">
          <option v-for="n in PAGE_SIZES" :key="n" :value="n">{{ n }} / page</option>
        </select>
      </label>
    </footer>

    <SqlPreviewDialog
      v-if="preview"
      title="Save changes"
      :statements="preview.statements"
      confirm-label="Save changes"
      :danger="preview.changes.some((c) => c.kind === 'delete')"
      :apply="applyChanges"
      @close="preview = null"
    />
  </div>
</template>

<style scoped>
.data {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.asof {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.asof .input {
  width: 150px;
}
.pending {
  color: var(--color-warning);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  white-space: nowrap;
}
.filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.filter {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.filter .select {
  width: auto;
}
.filter .input {
  width: 160px;
}
.data__error {
  margin: var(--space-2);
}
.data__grid {
  position: relative;
  flex: 1;
  min-height: 0;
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

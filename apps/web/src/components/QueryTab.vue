<script setup lang="ts">
import type { SQLNamespace } from "@codemirror/lang-sql";
import { computed, onMounted, ref, shallowRef, watch } from "vue";
import { ApiError, api, type HistoryEntry, type ResultSet, type SavedQuery } from "../lib/api.ts";
import { defaultSchema } from "../lib/dialect.ts";
import { toCsv, toJson } from "../lib/export.ts";
import { typeOf } from "../lib/connections.ts";
import { askAi, connectionById, errorText, loadDatabases, loadSchema, refreshSchema, saveFile, schemaVersion, state, toast, type Tab } from "../lib/state.ts";
import DataGrid from "./DataGrid.vue";
import Icon from "./Icon.vue";
import { dialectOf } from "../../../server/src/sql.ts";
import SqlEditor from "./SqlEditor.vue";

const props = defineProps<{ tab: Tab }>();

const editor = ref<InstanceType<typeof SqlEditor>>();
const running = ref<string | null>(null);
const results = shallowRef<ResultSet[]>([]);
/** Why values in the results may be wrong. */
const warnings = shallowRef<string[]>([]);
const resultIndex = ref(0);
const duration = ref<number | null>(null);
const error = ref<{ message: string; sql: string } | null>(null);
const lastSql = ref("");
const side = ref<"history" | "saved" | null>(null);
const history = ref<HistoryEntry[]>([]);
const historySearch = ref("");
const saved = ref<SavedQuery[]>([]);
const split = ref(45);
const schema = shallowRef<SQLNamespace>();

const connection = computed(() => connectionById(props.tab.connectionId));
const databases = computed(() => {
  const list = state.databases[props.tab.connectionId];
  return Array.isArray(list) ? list : [];
});
const current = computed(() => results.value[resultIndex.value]);

onMounted(() => {
  void loadDatabases(props.tab.connectionId);
  if (!props.tab.database && connection.value?.database) props.tab.database = connection.value.database;
  props.tab.database ||= defaultSchema(connection.value?.kind);
});

watch(
  () => [props.tab.connectionId, props.tab.database, schemaVersion.value] as const,
  async ([id, db]) => {
    if (!db) return (schema.value = undefined);
    try {
      const r = await loadSchema(id, db);
      schema.value = Object.fromEntries(r.tables.map((t) => [t.name, t.columns.map((c) => ({ label: c.name, detail: c.type, type: "property" }))]));
    } catch {
      schema.value = undefined;
    }
  },
  { immediate: true },
);

async function run(sql: string) {
  if (!sql.trim() || running.value) return;
  const runId = Math.random().toString(36).slice(2);
  running.value = runId;
  error.value = null;
  warnings.value = [];
  lastSql.value = sql;
  try {
    const r = await api.query(props.tab.connectionId, sql, props.tab.database, runId);
    results.value = r.results;
    warnings.value = r.warnings ?? [];
    resultIndex.value = Math.max(0, r.results.findLastIndex((x) => x.fields));
    duration.value = r.durationMs;
    if (/\b(create|alter|drop|rename|truncate)\b/i.test(sql)) void refreshSchema(props.tab.connectionId, props.tab.database);
    if (/^\s*use\s+/i.test(sql)) {
      const db = /^\s*use\s+`?([^`;\s]+)`?/i.exec(sql)?.[1];
      if (db) props.tab.database = db;
    }
  } catch (e) {
    results.value = e instanceof ApiError && e.partial ? e.partial : [];
    resultIndex.value = 0;
    duration.value = null;
    error.value = { message: errorText(e), sql };
  } finally {
    running.value = null;
    if (side.value === "history") void loadHistory();
  }
}

async function cancel() {
  if (!running.value) return;
  try {
    await api.cancel(props.tab.connectionId, running.value);
    toast(connection.value?.kind === "mysql" ? "Asked MySQL to stop the query." : "Stopping the query.");
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

function runCurrent() {
  void run(editor.value?.currentText() ?? "");
}
function runAll() {
  void run(props.tab.sql ?? "");
}

async function loadHistory() {
  history.value = await api.history(props.tab.connectionId, historySearch.value).catch(() => []);
}
async function loadSaved() {
  saved.value = await api.savedQueries().catch(() => []);
}
watch(side, (s) => {
  if (s === "history") void loadHistory();
  if (s === "saved") void loadSaved();
});
watch(historySearch, () => void loadHistory());

async function save() {
  const name = prompt("Name this query", props.tab.savedQueryId ? props.tab.title : "");
  if (!name) return;
  try {
    const q = await api.saveQuery({ id: props.tab.savedQueryId, connectionId: props.tab.connectionId, name, sql: props.tab.sql ?? "" });
    props.tab.savedQueryId = q.id;
    props.tab.title = q.name;
    toast(`Saved "${q.name}".`, "success");
    if (side.value === "saved") void loadSaved();
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

async function removeSaved(q: SavedQuery) {
  await api.deleteSavedQuery(q.id);
  void loadSaved();
}

function useSql(sql: string, replace = false) {
  if (replace || !props.tab.sql?.trim()) props.tab.sql = sql;
  else editor.value?.insert(`\n${sql}`);
}

function exportResult(kind: "csv" | "json") {
  const r = current.value;
  if (!r?.fields || !r.rows) return;
  const name = `${props.tab.title.replace(/[^\w-]+/g, "_")}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}`;
  if (kind === "csv") void saveFile(`${name}.csv`, toCsv(r.fields, r.rows), "text/csv");
  else void saveFile(`${name}.json`, toJson(r.fields, r.rows), "application/json");
}

function fixWithAi() {
  if (!error.value) return;
  askAi(`This query failed on ${connection.value?.name ?? "the connection"}${props.tab.database ? `, database ${props.tab.database}` : ""}:\n\n\`\`\`sql\n${error.value.sql}\n\`\`\`\n\n${connection.value?.kind === "delta" ? "DuckDB (Delta Lake)" : typeOf(connection.value?.kind).label} said: ${error.value.message}\n\nWhy, and what is the corrected query?`);
}

function explainWithAi() {
  const sql = editor.value?.currentText() || props.tab.sql || "";
  if (!sql.trim()) return;
  askAi(`Explain this query${props.tab.database ? ` (database ${props.tab.database})` : ""} and check it for performance problems. Run EXPLAIN if it helps.\n\n\`\`\`sql\n${sql}\n\`\`\``);
}

function startSplit(event: PointerEvent) {
  const box = (event.currentTarget as HTMLElement).parentElement!.getBoundingClientRect();
  const move = (e: PointerEvent) => (split.value = Math.min(85, Math.max(15, ((e.clientY - box.top) / box.height) * 100)));
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function when(iso: string) {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

defineExpose({ runCurrent, runAll });
</script>

<template>
  <div class="query">
    <div class="toolbar">
      <button class="btn btn--primary btn--sm" type="button" :disabled="Boolean(running)" title="Run the statement under the cursor (Cmd/Ctrl+Enter)" @click="runCurrent">
        <Icon name="play" :size="14" /> Run <kbd>⌘↵</kbd>
      </button>
      <button class="btn btn--sm" type="button" :disabled="Boolean(running)" title="Run everything (Shift+Cmd/Ctrl+Enter)" @click="runAll">Run all</button>
      <button v-if="running" class="btn btn--sm btn--danger" type="button" @click="cancel"><Icon name="stop" :size="14" /> Stop</button>
      <span class="toolbar__sep" />
      <label class="db-select">
        <Icon name="database" :size="14" class="faint" />
        <span class="sr-only">Database</span>
        <select v-model="tab.database" class="select select--sm">
          <option :value="null">No database</option>
          <option v-for="db in databases" :key="db" :value="db">{{ db }}</option>
          <option v-if="tab.database && !databases.includes(tab.database)" :value="tab.database">{{ tab.database }}</option>
        </select>
      </label>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--sm" type="button" title="Ask the assistant to explain this query" @click="explainWithAi"><Icon name="sparkles" :size="14" /> Explain</button>
      <button class="btn btn--ghost btn--sm" type="button" @click="save"><Icon name="save" :size="14" /> Save</button>
      <button class="btn btn--ghost btn--sm" type="button" :aria-pressed="side === 'saved'" @click="side = side === 'saved' ? null : 'saved'">Saved</button>
      <button class="btn btn--ghost btn--sm" type="button" :aria-pressed="side === 'history'" @click="side = side === 'history' ? null : 'history'">
        <Icon name="history" :size="14" /> History
      </button>
    </div>

    <div class="query__main">
      <div class="query__panes">
        <div class="query__editor" :style="{ height: `${split}%` }">
          <SqlEditor ref="editor" v-model="tab.sql!" :schema="schema" :dialect="dialectOf(connection?.kind)" @run="(sql, mode) => run(mode === 'all' ? tab.sql ?? '' : sql)" />
        </div>
        <div class="query__divider" role="separator" aria-orientation="horizontal" @pointerdown="startSplit" />
        <div class="query__results">
          <div class="results-bar">
            <template v-if="results.length > 1">
              <button
                v-for="(r, i) in results"
                :key="i"
                class="results-bar__tab"
                type="button"
                :aria-pressed="i === resultIndex"
                @click="resultIndex = i"
              >
                {{ r.fields ? `Result ${i + 1}` : `Statement ${i + 1}` }}
              </button>
              <span class="toolbar__sep" />
            </template>
            <span v-if="running" class="status"><span class="spinner" /> Running…</span>
            <span v-else-if="current?.fields" class="status num">
              {{ current.rows?.length.toLocaleString() }} row{{ current.rows?.length === 1 ? "" : "s" }}<template v-if="current.truncated">, cut off at the limit</template>
              <template v-if="duration != null"> · {{ duration }} ms</template>
            </span>
            <span v-else-if="current" class="status num">
              {{ current.affectedRows ?? 0 }} row{{ current.affectedRows === 1 ? "" : "s" }} affected<template v-if="current.insertId">, insert id {{ current.insertId }}</template>
              <template v-if="duration != null"> · {{ duration }} ms</template>
            </span>
            <span class="toolbar__spacer" />
            <template v-if="current?.fields">
              <button class="btn btn--ghost btn--sm" type="button" @click="exportResult('csv')"><Icon name="download" :size="14" /> CSV</button>
              <button class="btn btn--ghost btn--sm" type="button" @click="exportResult('json')">JSON</button>
            </template>
          </div>
          <div v-if="error" class="notice notice--danger query__error" role="alert">
            <Icon name="alert" />
            <pre>{{ error.message }}</pre>
            <button class="btn btn--sm" type="button" @click="fixWithAi"><Icon name="sparkles" :size="14" /> Fix with AI</button>
          </div>
          <div v-for="w in warnings" :key="w" class="notice notice--warning query__error" role="status"><Icon name="alert" /><span>{{ w }}</span></div>
          <div class="query__grid">
            <DataGrid v-if="current?.fields" :fields="current.fields" :rows="current.rows ?? []" />
            <div v-else-if="!error && !current && !running" class="empty">
              <p>Write a query and press <kbd class="key">⌘</kbd> <kbd class="key">Enter</kbd> to run the statement under the cursor.</p>
            </div>
          </div>
        </div>
      </div>

      <aside v-if="side" class="query__side" :aria-label="side === 'history' ? 'Query history' : 'Saved queries'">
        <div class="side__head">
          <strong>{{ side === "history" ? "History" : "Saved queries" }}</strong>
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close" @click="side = null"><Icon name="x" /></button>
        </div>
        <template v-if="side === 'history'">
          <input v-model="historySearch" class="input input--sm side__search" placeholder="Search history" aria-label="Search history" />
          <ul class="side__list scroll">
            <li v-for="h in history" :key="h.id">
              <button class="side__item" type="button" :title="h.sql" @click="useSql(h.sql)">
                <code class="side__sql">{{ h.sql }}</code>
                <span class="side__meta">
                  <span v-if="h.error" class="badge badge--danger">error</span>
                  <span v-else-if="h.rows != null" class="num">{{ h.rows }} rows</span>
                  <span v-if="h.durationMs != null" class="num">{{ h.durationMs }} ms</span>
                  <span>{{ when(h.createdAt) }}</span>
                </span>
              </button>
            </li>
            <li v-if="history.length === 0" class="faint side__none">Queries you run on this connection show up here.</li>
          </ul>
        </template>
        <template v-else>
          <ul class="side__list scroll">
            <li v-for="q in saved" :key="q.id" class="side__saved">
              <button class="side__item" type="button" :title="q.sql" @click="useSql(q.sql, true)">
                <strong>{{ q.name }}</strong>
                <code class="side__sql">{{ q.sql }}</code>
              </button>
              <button class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Delete ${q.name}`" @click="removeSaved(q)"><Icon name="trash" :size="14" /></button>
            </li>
            <li v-if="saved.length === 0" class="faint side__none">Save a query with the Save button to keep it here.</li>
          </ul>
        </template>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.query {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.db-select {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}
.db-select .select {
  width: auto;
  max-width: 220px;
}
.query__main {
  display: flex;
  flex: 1;
  min-height: 0;
}
.query__panes {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}
.query__editor {
  min-height: 60px;
}
.query__divider {
  height: 5px;
  flex: none;
  background: var(--color-surface-muted);
  border-top: var(--border-width) solid var(--color-border);
  border-bottom: var(--border-width) solid var(--color-border);
  cursor: row-resize;
}
.query__divider:hover {
  background: var(--color-accent-soft);
}
.query__results {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.results-bar {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  min-height: 32px;
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.results-bar__tab {
  height: 24px;
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text-muted);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.results-bar__tab[aria-pressed="true"] {
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: var(--weight-strong);
}
.status {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}
.query__error {
  margin: var(--space-2);
  align-items: center;
}
.query__error pre {
  flex: 1;
}
.query__grid {
  flex: 1;
  min-height: 0;
  position: relative;
}
.query__side {
  display: flex;
  flex-direction: column;
  width: 300px;
  flex: none;
  border-left: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.side__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3);
}
.side__search {
  margin: 0 var(--space-2) var(--space-2);
  width: auto;
}
.side__list {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 0 var(--space-2) var(--space-2);
  list-style: none;
}
.side__saved {
  display: flex;
  align-items: flex-start;
}
.side__item {
  display: grid;
  gap: 2px;
  width: 100%;
  min-width: 0;
  padding: var(--space-2);
  border: 0;
  border-radius: var(--radius-md);
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.side__item:hover {
  background: var(--color-surface-hover);
}
.side__sql {
  display: -webkit-box;
  overflow: hidden;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--color-text);
}
.side__meta {
  display: flex;
  gap: var(--space-2);
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}
.side__none {
  padding: var(--space-3) var(--space-2);
  font-size: var(--text-sm);
}
</style>

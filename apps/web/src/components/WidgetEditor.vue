<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type Project, type ReportParam, type ReportQuery, type ReportWidget, type WidgetData } from "../lib/api.ts";
import { connectionById, errorText } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import SqlEditor from "./SqlEditor.vue";

/** Edits one report widget by hand. "Run" checks the query and offers its columns for the chart and KPI fields. */
const props = defineProps<{ widget: ReportWidget; project: Project; params: ReportParam[]; isNew?: boolean }>();
const emit = defineEmits<{ close: []; save: [widget: ReportWidget] }>();

const w = ref<Record<string, any>>(JSON.parse(JSON.stringify({ ...props.widget, query: props.widget.query ?? { connection: props.project.connections[0]?.alias ?? "", sql: "" } })));
const yText = ref(Array.isArray(w.value.y) ? w.value.y.join(", ") : "");
const preview = ref<WidgetData | null>(null);
const previewError = ref<string | null>(null);
const running = ref(false);
const error = ref<string | null>(null);

const TYPES = [
  { value: "kpi", label: "KPI label", icon: "key" },
  { value: "chart", label: "Chart", icon: "chart" },
  { value: "table", label: "Table", icon: "table" },
  { value: "text", label: "Text", icon: "file" },
] as const;
const KINDS = ["line", "bar", "area", "pie", "donut"];
const FORMATS = ["number", "integer", "currency", "percent", "text", "date"];
const WIDTHS = [
  { value: 3, label: "Quarter" },
  { value: 4, label: "Third" },
  { value: 6, label: "Half" },
  { value: 8, label: "Two thirds" },
  { value: 12, label: "Full width" },
];

const paramList = computed(() => props.params.map((p) => "{" + "{" + p.name + "}" + "}").join(", "));
const columns = computed(() => preview.value?.fields.map((f) => f.name) ?? []);
const needsQuery = computed(() => w.value.type !== "text");

/** Azure Storage connections take a table query (table, filter, group by, measures) instead of SQL. */
const isAzure = computed(() => {
  const pc = props.project.connections.find((c) => c.alias === w.value.query?.connection);
  return connectionById(pc?.connectionId)?.kind === "azure-storage";
});
const AGGS = ["count", "count_distinct", "sum", "avg", "min", "max"];
const BUCKETS = ["hour", "day", "week", "month", "year"];
const groupText = ref(Array.isArray(w.value.query?.groupBy) ? w.value.query.groupBy.join(", ") : "");
const selectText = ref(Array.isArray(w.value.query?.select) ? w.value.query.select.join(", ") : "");
const measures = ref<{ name: string; agg: string; property: string }[]>(
  (w.value.query?.measures ?? []).map((m: { name: string; agg: string; property?: string }) => ({ name: m.name, agg: m.agg, property: m.property ?? "" })),
);
const azureTables = ref<string[]>([]);
const list = (text: string) => text.split(",").map((s) => s.trim()).filter(Boolean);
const queryReady = computed(() => (isAzure.value ? Boolean(w.value.query?.table?.trim()) : Boolean(w.value.query?.sql?.trim())));
const hasQuery = computed(() => needsQuery.value || queryReady.value);

async function loadAzureTables() {
  const pc = props.project.connections.find((c) => c.alias === w.value.query?.connection);
  if (!pc || !isAzure.value) return;
  try {
    const res = await api.azure.resources(pc.connectionId);
    azureTables.value = Array.isArray(res.tables) ? res.tables : [];
  } catch {
    azureTables.value = [];
  }
}
watch(isAzure, (azure) => azure && void loadAzureTables(), { immediate: true });

function addMeasure() {
  measures.value.push({ name: measures.value.length ? `value_${measures.value.length + 1}` : "count", agg: "count", property: "" });
}

/** The query as it is saved: only the fields of its connection's kind. */
function builtQuery(): Record<string, any> {
  const q = w.value.query ?? {};
  if (!isAzure.value) return { connection: q.connection, ...(q.database ? { database: q.database } : {}), sql: q.sql ?? "" };
  const ms = measures.value.filter((m) => m.name.trim()).map((m) => ({ name: m.name.trim(), agg: m.agg, ...(m.property.trim() ? { property: m.property.trim() } : {}) }));
  const out: Record<string, any> = { connection: q.connection, table: q.table?.trim() ?? "" };
  if (q.filter?.trim()) out.filter = q.filter.trim();
  if (list(groupText.value).length) out.groupBy = list(groupText.value);
  if (ms.length) out.measures = ms;
  if (!ms.length && list(selectText.value).length) out.select = list(selectText.value);
  if (q.orderBy?.trim()) out.orderBy = q.orderBy.trim();
  if (q.limit != null && q.limit !== "") out.limit = Number(q.limit);
  return out;
}

async function run() {
  if (!queryReady.value) return;
  running.value = true;
  previewError.value = null;
  try {
    preview.value = await api.projects.query(props.project.id, builtQuery() as ReportQuery, props.params);
  } catch (e) {
    previewError.value = errorText(e);
    preview.value = null;
  } finally {
    running.value = false;
  }
}

function save() {
  const out: Record<string, any> = { ...w.value };
  if (out.type === "chart") out.y = yText.value.split(",").map((s) => s.trim()).filter(Boolean);
  if (!hasQuery.value) delete out.query;
  else out.query = builtQuery();
  for (const k of Object.keys(out)) if (out[k] === "" || out[k] == null) delete out[k];
  if (needsQuery.value && !queryReady.value) {
    error.value = isAzure.value ? "Pick the table this widget reads." : "Write the query this widget shows.";
    return;
  }
  if (isAzure.value && out.query?.groupBy?.length && !out.query.measures?.length) {
    error.value = "Grouping needs at least one measure, such as count.";
    return;
  }
  if (out.type === "chart" && (!out.x || !out.y.length)) {
    error.value = "Pick the x column and at least one y column.";
    return;
  }
  if (out.type === "text" && !out.markdown?.trim()) {
    error.value = "Write the text.";
    return;
  }
  emit("save", out as ReportWidget);
}

if (queryReady.value) void run();
</script>

<template>
  <Modal :title="isNew ? 'Add a widget' : 'Edit widget'" width="760px" @close="emit('close')">
    <form id="widget-form" class="form" @submit.prevent="save">
      <div class="segmented types" role="tablist" aria-label="Widget type">
        <button v-for="t in TYPES" :key="t.value" class="segmented__item" type="button" role="tab" :aria-selected="w.type === t.value" @click="w.type = t.value">
          <Icon :name="t.icon" :size="13" /> {{ t.label }}
        </button>
      </div>

      <div class="row">
        <label class="field grow">
          <span>Title</span>
          <input v-model="w.title" class="input" placeholder="Revenue this month" />
        </label>
        <label class="field">
          <span>Width</span>
          <select v-model.number="w.width" class="select">
            <option :value="undefined">Full width</option>
            <option v-for="o in WIDTHS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </label>
      </div>

      <label v-if="w.type === 'text'" class="field">
        <span>Text <span class="faint">(Markdown; <code v-pre>{{column}}</code> shows a value from the first row of the optional query)</span></span>
        <textarea v-model="w.markdown" class="textarea" rows="5" />
      </label>

      <fieldset v-if="hasQuery || w.type === 'text'" class="query">
        <legend>Query{{ needsQuery ? "" : " (optional)" }}</legend>
        <div class="row">
          <label class="field">
            <span>Connection</span>
            <select v-model="w.query.connection" class="select select--sm">
              <option v-for="c in project.connections" :key="c.alias" :value="c.alias">{{ c.alias }}</option>
            </select>
          </label>
          <label v-if="isAzure" class="field grow">
            <span>Table</span>
            <input v-model="w.query.table" class="input input--sm mono" list="widget-azure-tables" placeholder="Devices" />
          </label>
          <label v-else class="field">
            <span>Database <span class="faint">(optional)</span></span>
            <input v-model="w.query.database" class="input input--sm mono" :placeholder="project.connections.find((c) => c.alias === w.query.connection)?.database ?? ''" />
          </label>
          <span class="toolbar__spacer" />
          <button class="btn btn--sm run" type="button" :disabled="running || !queryReady" @click="run">
            <span v-if="running" class="spinner" /><Icon v-else name="play" :size="12" /> Run
          </button>
        </div>
        <div v-if="!isAzure" class="sql">
          <SqlEditor v-model="w.query.sql" minimal @run="run" />
        </div>
        <template v-else>
          <label class="field">
            <span>Filter <span class="faint">(OData, optional; narrow by PartitionKey or Timestamp so less is read)</span></span>
            <input v-model="w.query.filter" class="input input--sm mono" placeholder="PartitionKey eq 'eu' and Timestamp ge {{start}}" />
          </label>
          <div class="row wrap">
            <label class="field grow">
              <span>Group by <span class="faint">(e.g. Model, Timestamp:day)</span></span>
              <input v-model="groupText" class="input input--sm mono" placeholder="Timestamp:day, Model" :title="`Comma separated. Add :${BUCKETS.join(', :')} to a time property to group by time.`" />
            </label>
            <label class="field narrow">
              <span>Order by</span>
              <input v-model="w.query.orderBy" class="input input--sm mono" placeholder="count desc" list="widget-columns" />
            </label>
            <label class="field tiny">
              <span>Limit</span>
              <input v-model.number="w.query.limit" class="input input--sm" type="number" min="1" />
            </label>
          </div>
          <div class="measures">
            <span class="measures__label">Measures <span class="faint">(none lists the entities themselves)</span></span>
            <div v-for="(m, i) in measures" :key="i" class="row measure">
              <input v-model="m.name" class="input input--sm mono" aria-label="Output column" placeholder="name" />
              <select v-model="m.agg" class="select select--sm" aria-label="Aggregation">
                <option v-for="a in AGGS" :key="a" :value="a">{{ a }}</option>
              </select>
              <input v-model="m.property" class="input input--sm mono grow" aria-label="Property" :placeholder="m.agg === 'count' ? 'every entity' : 'Property'" />
              <button class="btn btn--sm btn--ghost btn--icon" type="button" aria-label="Remove measure" @click="measures.splice(i, 1)"><Icon name="x" :size="12" /></button>
            </div>
            <button class="btn btn--sm btn--ghost add" type="button" @click="addMeasure"><Icon name="plus" :size="12" /> Add measure</button>
          </div>
          <label v-if="!measures.length" class="field">
            <span>Columns <span class="faint">(comma separated, optional)</span></span>
            <input v-model="selectText" class="input input--sm mono" placeholder="PartitionKey, RowKey, Temperature" />
          </label>
        </template>
        <small v-if="params.length" class="faint">Parameters: <span class="mono">{{ paramList }}</span>. The preview uses their defaults.</small>
        <div v-if="previewError" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ previewError }}</pre></div>
        <p v-else-if="preview" class="faint small">
          {{ preview.rows.length }} row(s) in {{ preview.durationMs }} ms<template v-if="preview.scanned != null">, {{ preview.scanned.toLocaleString() }} entities read</template><template v-if="preview.partial">, <strong>stopped at the scan limit</strong> (narrow the filter)</template>. Columns: <span class="mono">{{ columns.join(", ") || "none" }}</span>
        </p>
      </fieldset>

      <div v-if="w.type === 'kpi'" class="row wrap">
        <label class="field">
          <span>Value column</span>
          <input v-model="w.value" class="input input--sm mono" :placeholder="columns[0] ?? 'first column'" list="widget-columns" />
        </label>
        <label class="field">
          <span>Compare with <span class="faint">(optional)</span></span>
          <input v-model="w.compare" class="input input--sm mono" list="widget-columns" />
        </label>
        <label class="field">
          <span>Compare label</span>
          <input v-model="w.compareLabel" class="input input--sm" placeholder="vs last month" />
        </label>
        <label class="check">
          <input v-model="w.invert" type="checkbox" />
          <span>Lower is better</span>
        </label>
      </div>

      <div v-if="w.type === 'chart'" class="row wrap">
        <label class="field">
          <span>Kind</span>
          <select v-model="w.kind" class="select select--sm">
            <option v-for="k in KINDS" :key="k" :value="k">{{ k }}</option>
          </select>
        </label>
        <label class="field">
          <span>{{ w.kind === "pie" || w.kind === "donut" ? "Slice label column" : "X column" }}</span>
          <input v-model="w.x" class="input input--sm mono" list="widget-columns" />
        </label>
        <label class="field">
          <span>{{ w.kind === "pie" || w.kind === "donut" ? "Value column" : "Y columns (comma separated)" }}</span>
          <input v-model="yText" class="input input--sm mono" />
        </label>
        <label v-if="w.kind !== 'pie' && w.kind !== 'donut'" class="field">
          <span>Split by column <span class="faint">(optional)</span></span>
          <input v-model="w.series" class="input input--sm mono" list="widget-columns" />
        </label>
        <label v-if="w.kind !== 'pie' && w.kind !== 'donut'" class="check">
          <input v-model="w.stacked" type="checkbox" />
          <span>Stacked</span>
        </label>
        <label v-if="w.kind === 'bar'" class="check">
          <input v-model="w.horizontal" type="checkbox" />
          <span>Horizontal</span>
        </label>
      </div>

      <div v-if="w.type === 'kpi' || w.type === 'chart'" class="row">
        <label class="field">
          <span>Number format</span>
          <select v-model="w.format" class="select select--sm">
            <option v-for="f in FORMATS" :key="f" :value="f">{{ f }}</option>
          </select>
        </label>
        <label v-if="w.format === 'currency'" class="field">
          <span>Currency</span>
          <input v-model="w.currency" class="input input--sm mono" placeholder="USD" maxlength="3" />
        </label>
      </div>

      <label v-if="w.type === 'table'" class="field narrow">
        <span>Rows per page</span>
        <input v-model.number="w.pageSize" class="input input--sm" type="number" min="5" max="500" placeholder="25" />
      </label>

      <datalist id="widget-azure-tables">
        <option v-for="t in azureTables" :key="t" :value="t" />
      </datalist>
      <datalist id="widget-columns">
        <option v-for="c in columns" :key="c" :value="c" />
      </datalist>

      <div v-if="error" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>
    </form>
    <template #footer>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="widget-form">{{ isNew ? "Add widget" : "Apply" }}</button>
    </template>
  </Modal>
</template>

<style scoped>
.form {
  display: grid;
  gap: var(--space-3);
}
.types {
  justify-self: start;
}
.row {
  display: flex;
  gap: var(--space-3);
  align-items: flex-end;
}
.wrap {
  flex-wrap: wrap;
}
.grow {
  flex: 1;
}
.narrow {
  max-width: 160px;
}
.tiny {
  max-width: 90px;
}
.measures {
  display: grid;
  gap: var(--space-1);
}
.measures__label {
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.measure > * {
  flex: none;
}
.measure input:first-child {
  width: 160px;
}
.measure select {
  width: 150px;
}
.measure .grow {
  flex: 1;
}
.add {
  justify-self: start;
}
.small {
  font-size: var(--text-sm);
  margin: 0;
}
.query {
  display: grid;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
}
.query legend {
  padding: 0 var(--space-1);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.sql {
  height: 160px;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}
.check {
  height: var(--control-height-sm);
}
</style>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type Project, type ReportParam, type ReportQuery, type WidgetData } from "../lib/api.ts";
import { connectionById, errorText } from "../lib/state.ts";
import Icon from "./Icon.vue";
import { dialectOf } from "../../../server/src/sql.ts";
import SqlEditor from "./SqlEditor.vue";

/**
 * One query on a project connection: SQL for MySQL, or a table query (filter, group by, measures)
 * for Azure Storage. "Run" previews it with the parameters' defaults. Used by report widgets and
 * verified queries.
 */
const props = defineProps<{ project: Project; params: ReportParam[]; initial?: ReportQuery | null }>();
const emit = defineEmits<{ preview: [data: WidgetData | null] }>();

const uid = `qf-${Math.random().toString(36).slice(2, 8)}`;
const q = ref<Record<string, any>>(JSON.parse(JSON.stringify(props.initial ?? { connection: props.project.connections[0]?.alias ?? "", sql: "" })));
const preview = ref<WidgetData | null>(null);
const previewError = ref<string | null>(null);
const running = ref(false);

const paramList = computed(() => props.params.map((p) => "{" + "{" + p.name + "}" + "}").join(", "));
const columns = computed(() => preview.value?.fields.map((f) => f.name) ?? []);

/** Azure Storage connections take a table query (table, filter, group by, measures) instead of SQL. */
const isAzure = computed(() => {
  const pc = props.project.connections.find((c) => c.alias === q.value.connection);
  return connectionById(pc?.connectionId)?.kind === "azure-storage";
});
const dialect = computed(() => dialectOf(connectionById(props.project.connections.find((c) => c.alias === q.value.connection)?.connectionId)?.kind));
const AGGS = ["count", "count_distinct", "sum", "avg", "min", "max"];
const BUCKETS = ["hour", "day", "week", "month", "year"];
const groupText = ref(Array.isArray(q.value.groupBy) ? q.value.groupBy.join(", ") : "");
const selectText = ref(Array.isArray(q.value.select) ? q.value.select.join(", ") : "");
const measures = ref<{ name: string; agg: string; property: string }[]>(
  (q.value.measures ?? []).map((m: { name: string; agg: string; property?: string }) => ({ name: m.name, agg: m.agg, property: m.property ?? "" })),
);
const azureTables = ref<string[]>([]);
const list = (text: string) => text.split(",").map((s) => s.trim()).filter(Boolean);
const ready = computed(() => (isAzure.value ? Boolean(q.value.table?.trim()) : Boolean(q.value.sql?.trim())));

async function loadAzureTables() {
  const pc = props.project.connections.find((c) => c.alias === q.value.connection);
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
function build(): ReportQuery {
  const x = q.value;
  if (!isAzure.value) return { connection: x.connection, ...(x.database ? { database: x.database } : {}), sql: x.sql ?? "" };
  const ms = measures.value.filter((m) => m.name.trim()).map((m) => ({ name: m.name.trim(), agg: m.agg, ...(m.property.trim() ? { property: m.property.trim() } : {}) }));
  const out: Record<string, any> = { connection: x.connection, table: x.table?.trim() ?? "" };
  if (x.filter?.trim()) out.filter = x.filter.trim();
  if (list(groupText.value).length) out.groupBy = list(groupText.value);
  if (ms.length) out.measures = ms;
  if (!ms.length && list(selectText.value).length) out.select = list(selectText.value);
  if (x.orderBy?.trim()) out.orderBy = x.orderBy.trim();
  if (x.limit != null && x.limit !== "") out.limit = Number(x.limit);
  return out as ReportQuery;
}

/** A problem that keeps the query from being saved, or null. */
function problem(): string | null {
  if (!ready.value) return isAzure.value ? "Pick the table this query reads." : "Write the query.";
  const b = build();
  if (isAzure.value && b.groupBy?.length && !b.measures?.length) return "Grouping needs at least one measure, such as count.";
  return null;
}

/** Replaces the whole query, e.g. with a verified query. */
function load(next: ReportQuery) {
  q.value = JSON.parse(JSON.stringify(next));
  groupText.value = next.groupBy?.join(", ") ?? "";
  selectText.value = next.select?.join(", ") ?? "";
  measures.value = (next.measures ?? []).map((m) => ({ name: m.name, agg: m.agg, property: m.property ?? "" }));
  void run();
}

async function run() {
  if (!ready.value) return;
  running.value = true;
  previewError.value = null;
  try {
    preview.value = await api.projects.query(props.project.id, build(), props.params);
  } catch (e) {
    previewError.value = errorText(e);
    preview.value = null;
  } finally {
    running.value = false;
    emit("preview", preview.value);
  }
}

defineExpose({ build, problem, ready, load, run, columns });
if (ready.value) void run();
</script>

<template>
  <div class="qf">
    <div class="row">
      <label class="field">
        <span>Connection</span>
        <select v-model="q.connection" class="select select--sm">
          <option v-for="c in project.connections" :key="c.alias" :value="c.alias">{{ c.alias }}</option>
        </select>
      </label>
      <label v-if="isAzure" class="field grow">
        <span>Table</span>
        <input v-model="q.table" class="input input--sm mono" :list="`${uid}-tables`" placeholder="Devices" />
      </label>
      <label v-else class="field">
        <span>Database <span class="faint">(optional)</span></span>
        <input v-model="q.database" class="input input--sm mono" :placeholder="project.connections.find((c) => c.alias === q.connection)?.database ?? ''" />
      </label>
      <span class="toolbar__spacer" />
      <button class="btn btn--sm run" type="button" :disabled="running || !ready" @click="run">
        <span v-if="running" class="spinner" /><Icon v-else name="play" :size="12" /> Run
      </button>
    </div>
    <div v-if="!isAzure" class="sql">
      <SqlEditor v-model="q.sql" minimal :dialect="dialect" @run="run" />
    </div>
    <template v-else>
      <label class="field">
        <span>Filter <span class="faint">(OData, optional; narrow by PartitionKey or Timestamp so less is read)</span></span>
        <input v-model="q.filter" class="input input--sm mono" placeholder="PartitionKey eq 'eu' and Timestamp ge {{start}}" />
      </label>
      <div class="row wrap">
        <label class="field grow">
          <span>Group by <span class="faint">(e.g. Model, Timestamp:day)</span></span>
          <input v-model="groupText" class="input input--sm mono" placeholder="Timestamp:day, Model" :title="`Comma separated. Add :${BUCKETS.join(', :')} to a time property to group by time.`" />
        </label>
        <label class="field narrow">
          <span>Order by</span>
          <input v-model="q.orderBy" class="input input--sm mono" placeholder="count desc" :list="`${uid}-columns`" />
        </label>
        <label class="field tiny">
          <span>Limit</span>
          <input v-model.number="q.limit" class="input input--sm" type="number" min="1" />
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
      <datalist :id="`${uid}-tables`">
      <option v-for="t in azureTables" :key="t" :value="t" />
    </datalist>
    <datalist :id="`${uid}-columns`">
      <option v-for="c in columns" :key="c" :value="c" />
    </datalist>
  </div>
</template>

<style scoped>
.qf {
  display: grid;
  gap: var(--space-2);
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
.measure {
  gap: var(--space-1);
  align-items: center;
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
.sql {
  height: 160px;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}
</style>

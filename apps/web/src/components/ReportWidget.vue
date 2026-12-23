<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, ApiError, type KnowledgeItem, type ReportSpec, type ReportWidget, type WidgetData } from "../lib/api.ts";
import { fillTemplate, formatValue, renderMarkdown, rowObjects } from "../lib/format.ts";
import { levelHint, noteFor, shortTarget } from "../lib/protection.ts";
import { errorText } from "../lib/state.ts";
import Icon from "./Icon.vue";
import ReportChart from "./ReportChart.vue";

/** One widget of a report. It runs its own query, so a slow widget never holds up the rest. */
const props = defineProps<{
  widget: ReportWidget;
  reportId: string;
  params: Record<string, string>;
  /** Unsaved edits: sent along so the server runs the edited query. */
  draft?: ReportSpec;
  refreshKey: number;
  /** Knowledge this widget relies on; verified is true when it uses its verified query as is. */
  knowledge?: { verified: boolean; items: KnowledgeItem[] };
  editing?: boolean;
  first?: boolean;
  last?: boolean;
  /** Offers to edit a blocked widget and to open the rule that blocks it. */
  canFix?: boolean;
}>();
const emit = defineEmits<{
  edit: [];
  remove: [];
  move: [delta: number];
  /** What this widget may not use, or null once it loads. */
  blocked: [targets: string[] | null];
  rule: [targets: string[]];
}>();

const data = ref<WidgetData | null>(null);
const error = ref<string | null>(null);
/** Set when a rule keeps this widget from loading: what it uses that is protected. */
const blocked = ref<{ targets: string[]; reason: string } | null>(null);
const loading = ref(false);
const showTable = ref(false);
const showSql = ref(false);
const page = ref(0);
let seq = 0;

function setBlocked(value: typeof blocked.value) {
  if (!value && !blocked.value) return;
  blocked.value = value;
  emit("blocked", value && value.targets);
}

async function load() {
  if (!props.widget.query) {
    data.value = null;
    error.value = null;
    setBlocked(null);
    return;
  }
  const mine = ++seq;
  loading.value = true;
  error.value = null;
  try {
    const result = await api.reports.data(props.reportId, props.widget.id, props.params, props.draft);
    if (mine !== seq) return;
    data.value = result;
    setBlocked(null);
  } catch (e) {
    if (mine !== seq) return;
    const refused = e instanceof ApiError && e.code === "protected";
    setBlocked(refused ? { targets: e.protectedTargets ?? [], reason: e.message } : null);
    if (!refused) error.value = errorText(e);
    else data.value = null;
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(
  () => [props.refreshKey, JSON.stringify(props.params), JSON.stringify(props.widget.query), props.draft ? JSON.stringify(props.draft.params) : ""],
  () => void load(),
  { immediate: true },
);

const rows = computed(() => (data.value ? rowObjects(data.value.fields, data.value.rows) : []));
const firstRow = computed(() => rows.value[0]);

const kpi = computed(() => {
  const w = props.widget;
  if (w.type !== "kpi" || !data.value) return null;
  const valueKey = w.value ?? data.value.fields[0]?.name;
  const value = valueKey ? firstRow.value?.[valueKey] : undefined;
  const compare = w.compare ? firstRow.value?.[w.compare] : undefined;
  const v = Number(value);
  const c = Number(compare);
  let delta: number | null = null;
  if (w.compare && Number.isFinite(v) && Number.isFinite(c) && c !== 0) delta = (v - c) / Math.abs(c);
  const good = delta == null || delta === 0 ? null : (delta > 0) !== Boolean(w.invert);
  return {
    value: formatValue(value, w.format ?? "number", w.currency),
    compare: w.compare ? formatValue(compare, w.format ?? "number", w.currency) : null,
    delta,
    good,
  };
});

const text = computed(() => (props.widget.type === "text" ? renderMarkdown(fillTemplate(props.widget.markdown, firstRow.value, props.params)) : ""));

const pageSize = computed(() => (props.widget.type === "table" ? (props.widget.pageSize ?? 25) : 25));
const pageCount = computed(() => Math.max(1, Math.ceil((data.value?.rows.length ?? 0) / pageSize.value)));
const pageRows = computed(() => data.value?.rows.slice(page.value * pageSize.value, (page.value + 1) * pageSize.value) ?? []);
const numeric = (type: string) => /int|decimal|float|double|long|short|tiny|newdecimal/i.test(type);

function cell(v: unknown, type: string) {
  if (v == null) return "NULL";
  if (numeric(type)) return formatValue(v, "number");
  // Azure DateTime values come as ISO strings in UTC.
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/.test(v)) return `${v.slice(0, 10)} ${v.slice(11, 16)} UTC`;
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

const verifiedTitle = computed(() => props.knowledge?.items.find((k) => k.id === props.widget.verifiedQuery)?.title ?? "");
/** Rules, definitions and caveats under the widget; caveats first. */
const notes = computed(() =>
  (props.knowledge?.items ?? [])
    .filter((k) => k.kind !== "query" && k.status === "approved")
    .sort((a, b) => Number(b.kind === "caveat") - Number(a.kind === "caveat")),
);

const protectionNote = computed(() => noteFor(data.value?.protection));

const isTable = computed(() => props.widget.type === "table" || (props.widget.type === "chart" && showTable.value));
</script>

<template>
  <section class="widget" :class="[`widget--${widget.type}`, { 'widget--editing': editing }]" :style="{ '--span': widget.width ?? 12 }" :aria-label="widget.title || widget.type">
    <header v-if="widget.title || editing || widget.query" class="widget__head">
      <h3 class="widget__title">{{ widget.title }}</h3>
      <span v-if="knowledge?.verified" class="widget__verified" :title="`Uses the verified query “${verifiedTitle}” as is`"><Icon name="verified" :size="12" /> Verified</span>
      <span v-if="loading" class="spinner spinner--sm" aria-label="Loading" />
      <span class="toolbar__spacer" />
      <div class="widget__tools">
        <button
          v-if="widget.type === 'chart'"
          class="btn btn--ghost btn--icon btn--sm"
          type="button"
          :aria-pressed="showTable"
          :title="showTable ? 'Show the chart' : 'Show the data as a table'"
          :aria-label="showTable ? 'Show the chart' : 'Show the data as a table'"
          @click="showTable = !showTable"
        >
          <Icon :name="showTable ? 'chart' : 'table'" :size="14" />
        </button>
        <button v-if="widget.query" class="btn btn--ghost btn--icon btn--sm" type="button" :aria-pressed="showSql" title="Show the query" aria-label="Show the query" @click="showSql = !showSql">
          <Icon name="code" :size="14" />
        </button>
        <template v-if="editing">
          <button class="btn btn--ghost btn--icon btn--sm" type="button" title="Move earlier" aria-label="Move earlier" :disabled="first" @click="emit('move', -1)"><Icon name="arrowUp" :size="14" /></button>
          <button class="btn btn--ghost btn--icon btn--sm" type="button" title="Move later" aria-label="Move later" :disabled="last" @click="emit('move', 1)"><Icon name="arrowDown" :size="14" /></button>
          <button class="btn btn--ghost btn--icon btn--sm" type="button" title="Edit widget" aria-label="Edit widget" @click="emit('edit')"><Icon name="pencil" :size="14" /></button>
          <button class="btn btn--ghost btn--icon btn--sm btn--danger" type="button" title="Remove widget" aria-label="Remove widget" @click="emit('remove')"><Icon name="trash" :size="14" /></button>
        </template>
      </div>
    </header>

    <pre v-if="showSql && widget.query" class="widget__sql mono"><span class="faint">-- {{ widget.query.connection }}{{ widget.query.database ? ` / ${widget.query.database}` : "" }}</span>
{{ widget.query.sql ?? data?.sql ?? `TABLE ${widget.query.table}` }}</pre>

    <p v-if="data?.partial" class="widget__partial" role="note">
      <Icon name="alert" :size="12" /> Partial: stopped after {{ data.scanned?.toLocaleString() }} entities. Narrow the filter for a complete number.
    </p>

    <div v-if="error" class="notice notice--danger widget__error" role="alert">
      <Icon name="alert" />
      <span>{{ error }}</span>
    </div>

    <div v-else-if="blocked" class="widget__blocked" role="note">
      <Icon name="lock" :size="20" />
      <p>
        <template v-if="blocked.targets.length">
          This widget uses
          <template v-for="(t, n) in blocked.targets" :key="t">{{ n ? (n === blocked.targets.length - 1 ? " and " : ", ") : "" }}<code :title="t">{{ shortTarget(t) }}</code></template
          >, which {{ blocked.targets.length > 1 ? "are" : "is" }} protected from reports.
        </template>
        <template v-else>{{ blocked.reason }}</template>
      </p>
      <div v-if="canFix" class="widget__fix no-print">
        <button class="btn btn--sm" type="button" @click="emit('edit')"><Icon name="pencil" :size="13" /> Edit widget</button>
        <button class="btn btn--sm" type="button" @click="emit('rule', blocked.targets)"><Icon name="shield" :size="13" /> See the rule</button>
      </div>
    </div>

    <template v-else-if="widget.type === 'text'">
      <!-- eslint-disable-next-line vue/no-v-html -- renderMarkdown escapes everything it does not produce itself -->
      <div class="widget__text" v-html="text" />
    </template>

    <template v-else-if="!data">
      <div class="widget__skeleton" :class="`widget__skeleton--${widget.type}`" />
    </template>

    <div v-else-if="widget.type === 'kpi' && kpi" class="kpi">
      <div class="kpi__value num">{{ kpi.value }}</div>
      <div v-if="kpi.compare != null" class="kpi__compare">
        <span v-if="kpi.delta != null" class="kpi__delta" :class="kpi.good == null ? '' : kpi.good ? 'kpi__delta--good' : 'kpi__delta--bad'">
          <Icon v-if="kpi.delta !== 0" :name="kpi.delta > 0 ? 'arrowUp' : 'arrowDown'" :size="12" />
          {{ formatValue(Math.abs(kpi.delta), "percent") }}
        </span>
        <span class="faint">{{ widget.type === "kpi" ? (widget.compareLabel ?? "vs") : "" }} {{ kpi.compare }}</span>
      </div>
    </div>

    <div v-else-if="widget.type === 'chart' && !showTable" class="widget__chart">
      <p v-if="!data.rows.length" class="muted empty-note">No rows for these filters.</p>
      <ReportChart v-else :widget="widget" :data="data" />
    </div>

    <div v-else-if="isTable" class="widget__table scroll">
      <table class="rtable">
        <thead>
          <tr>
            <th v-for="f in data.fields" :key="f.name" :class="{ num: numeric(f.type) }" scope="col">{{ f.name }}<Icon v-if="f.masked" name="mask" :size="12" class="rtable__mask" :label="levelHint(f.masked)" /></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(r, i) in widget.type === 'table' ? pageRows : data.rows" :key="i">
            <td v-for="(f, j) in data.fields" :key="f.name" :class="{ num: numeric(f.type), null: r[j] == null }">{{ cell(r[j], f.type) }}</td>
          </tr>
          <tr v-if="!data.rows.length">
            <td :colspan="data.fields.length || 1" class="muted">No rows.</td>
          </tr>
        </tbody>
      </table>
    </div>

    <p v-for="w in data?.warnings" :key="w" class="widget__notes widget__caveat"><Icon name="alert" :size="11" /> {{ w }}</p>
    <p v-if="protectionNote" class="widget__notes widget__protected"><Icon name="shield" :size="11" /> {{ protectionNote }}</p>

    <p v-if="notes.length" class="widget__notes">
      <template v-for="(k, n) in notes" :key="k.id"
        ><span v-if="n" aria-hidden="true"> · </span><span :class="{ 'widget__caveat': k.kind === 'caveat' }"
          ><Icon v-if="k.kind === 'caveat'" name="alert" :size="11" /> {{ k.title }}</span
        ></template
      >
    </p>

    <footer v-if="data && widget.type === 'table' && pageCount > 1" class="widget__foot">
      <span class="faint">{{ data.rows.length }}{{ data.truncated ? "+" : "" }} rows</span>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--sm" type="button" :disabled="page === 0" @click="page--">Previous</button>
      <span class="faint">{{ page + 1 }} / {{ pageCount }}</span>
      <button class="btn btn--ghost btn--sm" type="button" :disabled="page >= pageCount - 1" @click="page++">Next</button>
    </footer>
  </section>
</template>

<style scoped>
.widget {
  grid-column: span var(--span);
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: var(--space-3) var(--space-4) var(--space-4);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}
.widget__partial {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: 0 0 var(--space-2);
  font-size: var(--text-xs);
  color: var(--color-warning);
}
.widget--editing {
  border-style: dashed;
  border-color: var(--color-border-strong);
}
.widget__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--control-height-sm);
  margin-bottom: var(--space-2);
}
/* The title keeps its width; in a narrow widget the tools move below it instead of squeezing it. */
.widget__title {
  flex: 0 1 auto;
  min-width: min(100%, 160px);
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.widget__verified {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--color-success-soft);
  color: var(--color-success);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
}
.widget__notes {
  margin: var(--space-2) 0 0;
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}
.widget__caveat {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  color: var(--color-warning);
}
.widget__caveat :deep(svg) {
  align-self: center;
}
.widget__tools {
  display: flex;
  gap: 2px;
  opacity: 0;
  transition: opacity var(--duration-fast) var(--ease);
}
.widget:hover .widget__tools,
.widget:focus-within .widget__tools,
.widget--editing .widget__tools {
  opacity: 1;
}
.widget__sql {
  margin: 0 0 var(--space-2);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  font-size: var(--text-xs);
  white-space: pre-wrap;
  word-break: break-word;
}
.widget__error {
  font-size: var(--text-sm);
}
.widget__protected :deep(svg) {
  display: inline;
  vertical-align: -1px;
}
.widget__blocked {
  display: grid;
  flex: 1;
  align-content: center;
  justify-items: center;
  gap: var(--space-2);
  min-height: 84px;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  color: var(--color-text-muted);
  text-align: center;
}
.widget__blocked p {
  max-width: 52ch;
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.widget__fix {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
}
.rtable__mask {
  display: inline;
  margin-left: 4px;
  color: var(--color-text-faint);
  vertical-align: -2px;
}
.widget__skeleton {
  flex: 1;
  min-height: 40px;
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}
.widget__skeleton--chart {
  min-height: 240px;
}
.widget__skeleton--table {
  min-height: 160px;
}
.kpi__value {
  font-size: 28px;
  font-weight: var(--weight-strong);
  line-height: 1.15;
  letter-spacing: -0.01em;
}
.kpi__compare {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-1);
  font-size: var(--text-sm);
}
.kpi__delta {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  background: var(--color-surface-sunken);
  font-weight: var(--weight-medium);
  font-variant-numeric: tabular-nums;
}
.kpi__delta--good {
  background: var(--color-success-soft);
  color: var(--color-success);
}
.kpi__delta--bad {
  background: var(--color-danger-soft);
  color: var(--color-danger);
}
.widget__chart {
  flex: 1;
  height: 280px;
}
.widget--chart[style*="--span: 12"] .widget__chart {
  height: 320px;
}
.empty-note {
  margin: var(--space-5) 0;
  text-align: center;
}
.widget__text {
  line-height: 1.55;
}
.widget__text :deep(p) {
  margin: 0 0 var(--space-2);
}
.widget__text :deep(p:last-child) {
  margin-bottom: 0;
}
.widget__text :deep(h3),
.widget__text :deep(h4),
.widget__text :deep(h5) {
  margin: 0 0 var(--space-2);
}
.widget__text :deep(ul) {
  margin: 0 0 var(--space-2);
  padding-left: var(--space-4);
}
.widget__text :deep(code) {
  font-family: var(--font-mono);
  font-size: 0.92em;
}
.widget__table {
  max-height: 420px;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
}
.rtable {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.rtable th,
.rtable td {
  padding: 0 var(--space-2);
  height: var(--row-height);
  border-bottom: var(--border-width) solid var(--color-border);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 320px;
}
.rtable th {
  position: sticky;
  top: 0;
  background: var(--color-surface-muted);
  color: var(--color-text-muted);
  font-weight: var(--weight-medium);
}
.rtable .num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.rtable td.null {
  color: var(--color-null);
  font-style: italic;
}
.rtable tbody tr:last-child td {
  border-bottom: 0;
}
.widget__foot {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-2);
  font-size: var(--text-sm);
}
.spinner--sm {
  width: 12px;
  height: 12px;
}
</style>

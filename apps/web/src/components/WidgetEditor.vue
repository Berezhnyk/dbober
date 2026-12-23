<script setup lang="ts">
import { computed, ref } from "vue";
import { api, type KnowledgeItem, type Project, type ReportParam, type ReportWidget, type WidgetData } from "../lib/api.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import QueryForm from "./QueryForm.vue";

/** Edits one report widget by hand. "Run" checks the query and offers its columns for the chart and KPI fields. */
const props = defineProps<{ widget: ReportWidget; project: Project; params: ReportParam[]; isNew?: boolean }>();
const emit = defineEmits<{ close: []; save: [widget: ReportWidget] }>();

const w = ref<Record<string, any>>(JSON.parse(JSON.stringify({ ...props.widget, query: props.widget.query ?? { connection: props.project.connections[0]?.alias ?? "", sql: "" } })));
const yText = ref(Array.isArray(w.value.y) ? w.value.y.join(", ") : "");
const preview = ref<WidgetData | null>(null);
const form = ref<InstanceType<typeof QueryForm>>();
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

const columns = computed(() => preview.value?.fields.map((f) => f.name) ?? []);
const needsQuery = computed(() => w.value.type !== "text");

const queryReady = computed(() => Boolean(form.value?.ready));
const hasQuery = computed(() => needsQuery.value || queryReady.value || Boolean(w.value.query?.sql || w.value.query?.table));

// Verified queries and guidance from the project's knowledge.
const knowledge = ref<KnowledgeItem[]>([]);
void api.knowledge
  .list(props.project.id, { status: "approved" })
  .then((items) => (knowledge.value = items))
  .catch(() => undefined);
const verifiedQueries = computed(() => knowledge.value.filter((k) => k.kind === "query" && k.query));
const guidance = computed(() => knowledge.value.filter((k) => k.kind === "rule" || k.kind === "definition" || k.kind === "caveat"));
const basedOn = ref<string[]>([...(props.widget.basedOn ?? [])]);

function useVerified() {
  const item = verifiedQueries.value.find((k) => k.id === w.value.verifiedQuery);
  if (item?.query) form.value?.load(item.query);
}

function save() {
  const out: Record<string, any> = { ...w.value };
  if (out.type === "chart") out.y = yText.value.split(",").map((s) => s.trim()).filter(Boolean);
  const built = form.value?.build();
  const queryProblem = form.value?.problem() ?? null;
  if (!form.value || (!needsQuery.value && queryProblem)) delete out.query;
  else out.query = built;
  out.basedOn = basedOn.value.filter((id) => guidance.value.some((k) => k.id === id));
  if (!out.basedOn.length) delete out.basedOn;
  if (!out.query) delete out.verifiedQuery;
  for (const k of Object.keys(out)) if (out[k] === "" || out[k] == null) delete out[k];
  if (needsQuery.value && queryProblem) {
    error.value = queryProblem;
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
        <div v-if="verifiedQueries.length" class="row knowledge-row">
          <label class="field grow">
            <span class="with-icon"><Icon name="verified" :size="12" /> Verified query <span class="faint">(checked by the team; used as is it shows a badge)</span></span>
            <select v-model="w.verifiedQuery" class="select select--sm" @change="useVerified">
              <option :value="undefined">None, write my own</option>
              <option v-for="k in verifiedQueries" :key="k.id" :value="k.id">{{ k.title }}</option>
            </select>
          </label>
        </div>
        <QueryForm ref="form" :project="project" :params="params" :initial="w.query" @preview="(d) => (preview = d)" />
      </fieldset>

      <div v-if="guidance.length" class="field" role="group" aria-labelledby="widget-based-on">
        <span id="widget-based-on">Based on <span class="faint">(rules, definitions and caveats this widget follows; readers see them under the report)</span></span>
        <div class="based">
          <label v-for="k in guidance" :key="k.id" class="check based__item">
            <input v-model="basedOn" type="checkbox" :value="k.id" />
            <span>{{ k.title }} <span class="faint">· {{ k.kind }}</span></span>
          </label>
        </div>
      </div>

      <div v-if="w.type === 'kpi' || w.type === 'chart'" class="options">
        <template v-if="w.type === 'kpi'">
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
        </template>
        <template v-else>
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
        </template>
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
        <label v-if="w.type === 'kpi'" class="check">
          <input v-model="w.invert" type="checkbox" />
          <span>Lower is better</span>
        </label>
        <template v-else>
          <label v-if="w.kind !== 'pie' && w.kind !== 'donut'" class="check">
            <input v-model="w.stacked" type="checkbox" />
            <span>Stacked</span>
          </label>
          <label v-if="w.kind === 'bar'" class="check">
            <input v-model="w.horizontal" type="checkbox" />
            <span>Horizontal</span>
          </label>
        </template>
      </div>

      <label v-if="w.type === 'table'" class="field narrow">
        <span>Rows per page</span>
        <input v-model.number="w.pageSize" class="input input--sm" type="number" min="5" max="500" placeholder="25" />
      </label>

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
.options {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: var(--space-3);
  align-items: end;
}
.with-icon .icon {
  display: inline-block;
  vertical-align: -2px;
}
.check {
  height: var(--control-height-sm);
}
.based {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  /* Rows as tall as their text: "auto" rows shrink to the items' min-height once max-height is reached. */
  grid-auto-rows: max-content;
  gap: var(--space-2) var(--space-4);
  max-height: 168px;
  padding: var(--space-2) var(--space-3);
  overflow-y: auto;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
}
.based__item {
  height: auto;
  align-items: flex-start;
  font-size: var(--text-sm);
  line-height: 18px;
}
.based__item input {
  flex: none;
  margin-top: 2px;
}
.based__item span {
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>

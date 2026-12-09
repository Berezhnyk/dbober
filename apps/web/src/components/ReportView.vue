<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type Project, type Report, type ReportParam, type ReportSpec, type ReportVersionSummary, type ReportWidget } from "../lib/api.ts";
import { closeTab, errorText, loadProjects, openProjectTab, state, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import ReportWidgetView from "./ReportWidget.vue";
import WidgetEditor from "./WidgetEditor.vue";

/**
 * A report: a page of widgets whose queries run when it opens. Shown in a tab and, with
 * `standalone`, as its own page at /r/:id. Edits are saved as a new version.
 */
const props = defineProps<{ reportId: string; standalone?: boolean; tabId?: string }>();

const report = ref<Report | null>(null);
const project = ref<Project | null>(null);
const loadError = ref<string | null>(null);
const values = ref<Record<string, string>>({});
const refreshKey = ref(0);
const editing = ref(false);
const draft = ref<ReportSpec | null>(null);
const saveMessage = ref("");
const saving = ref(false);
const versions = ref<ReportVersionSummary[]>([]);
const viewing = ref<{ version: number; spec: ReportSpec } | null>(null);
const widgetDialog = ref<{ widget: ReportWidget; index: number | null } | null>(null);
const updatedAt = ref<Date>(new Date());

const spec = computed<ReportSpec | null>(() => (editing.value ? draft.value : (viewing.value?.spec ?? report.value?.spec ?? null)));
const params = computed<ReportParam[]>(() => spec.value?.params ?? []);

async function load() {
  loadError.value = null;
  try {
    const res = await api.reports.get(props.reportId);
    report.value = res.report;
    project.value = res.project;
    for (const p of res.report.spec.params ?? []) if (!(p.name in values.value)) values.value[p.name] = p.default ?? "";
    if (props.standalone) document.title = `${res.report.spec.title} · DBober`;
    versions.value = await api.reports.versions(props.reportId);
    updatedAt.value = new Date();
  } catch (e) {
    loadError.value = errorText(e);
  }
}
void load();

function refresh() {
  refreshKey.value++;
  updatedAt.value = new Date();
}

function startEdit() {
  if (!report.value) return;
  viewing.value = null;
  draft.value = JSON.parse(JSON.stringify(report.value.spec)) as ReportSpec;
  saveMessage.value = "";
  editing.value = true;
}

function cancelEdit() {
  editing.value = false;
  draft.value = null;
}

async function save() {
  if (!draft.value || !report.value) return;
  saving.value = true;
  try {
    report.value = await api.reports.update(report.value.id, draft.value, saveMessage.value.trim() || "Edited");
    versions.value = await api.reports.versions(report.value.id);
    editing.value = false;
    draft.value = null;
    void loadProjects();
    toast(`Saved version ${report.value.version}.`, "success");
    if (props.tabId) {
      const tab = state.tabs.find((t) => t.id === props.tabId);
      if (tab) tab.title = report.value.spec.title;
    }
  } catch (e) {
    toast(errorText(e), "danger");
  } finally {
    saving.value = false;
  }
}

async function showVersion(version: number) {
  if (!report.value) return;
  if (version === report.value.version) {
    viewing.value = null;
    return;
  }
  try {
    viewing.value = { version, spec: await api.reports.version(report.value.id, version) };
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

async function restore() {
  if (!viewing.value || !report.value) return;
  try {
    report.value = await api.reports.update(report.value.id, viewing.value.spec, `Restored version ${viewing.value.version}`);
    versions.value = await api.reports.versions(report.value.id);
    toast(`Restored version ${viewing.value.version} as version ${report.value.version}.`, "success");
    viewing.value = null;
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

async function remove() {
  if (!report.value) return;
  if (!confirm(`Delete the report "${report.value.spec.title}" and all its versions?`)) return;
  try {
    await api.reports.remove(report.value.id);
    await loadProjects();
    toast("Report deleted.", "success");
    if (props.tabId) closeTab(props.tabId);
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

function newId() {
  return Math.random().toString(36).slice(2, 8);
}

function addWidget() {
  widgetDialog.value = { widget: { id: newId(), type: "kpi", width: 3, query: { connection: project.value?.connections[0]?.alias ?? "", sql: "" } } as ReportWidget, index: null };
}

function applyWidget(widget: ReportWidget) {
  if (!draft.value || !widgetDialog.value) return;
  if (widgetDialog.value.index == null) draft.value.widgets.push(widget);
  else draft.value.widgets.splice(widgetDialog.value.index, 1, widget);
  widgetDialog.value = null;
}

function move(i: number, delta: number) {
  const list = draft.value?.widgets;
  if (!list) return;
  const [w] = list.splice(i, 1);
  list.splice(i + delta, 0, w!);
}

function addParam() {
  draft.value!.params ??= [];
  draft.value!.params.push({ name: `param${draft.value!.params.length + 1}`, type: "date", label: "", default: "" });
}

// Parameter values follow edits to parameters (new defaults, renamed ones).
watch(
  () => params.value.map((p) => `${p.name}=${p.default ?? ""}`).join(),
  () => {
    for (const p of params.value) if (!(p.name in values.value)) values.value[p.name] = p.default ?? "";
  },
);

function printPage() {
  window.print();
}

const updatedLabel = computed(() => updatedAt.value.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
const standaloneUrl = computed(() => `/r/${props.reportId}`);
</script>

<template>
  <div class="report" :class="{ 'report--standalone': standalone }">
    <div v-if="loadError" class="empty">
      <h2>Can't open this report</h2>
      <p>{{ loadError }}</p>
      <button class="btn" type="button" @click="load">Try again</button>
    </div>
    <div v-else-if="!report || !spec || !project" class="empty"><span class="spinner" /></div>

    <template v-else>
      <header class="report__head">
        <div class="report__titles">
          <p class="report__crumb faint">
            <a v-if="!standalone" href="#" @click.prevent="openProjectTab(project.id, 'reports')">{{ project.name }}</a>
            <span v-else>{{ project.name }}</span>
            · version {{ viewing?.version ?? report.version }}
          </p>
          <template v-if="editing && draft">
            <input v-model="draft.title" class="input report__title-input" aria-label="Report title" />
            <textarea v-model="draft.description" class="textarea" rows="2" placeholder="What this report shows (optional)" aria-label="Report description" />
          </template>
          <template v-else>
            <h1 class="report__title">{{ spec.title }}</h1>
            <p v-if="spec.description" class="report__desc muted">{{ spec.description }}</p>
          </template>
        </div>
        <div class="report__actions">
          <template v-if="editing">
            <input v-model="saveMessage" class="input input--sm" placeholder="What changed (optional)" aria-label="Version note" @keydown.enter="save" />
            <button class="btn btn--ghost btn--sm" type="button" @click="cancelEdit">Cancel</button>
            <button class="btn btn--primary btn--sm" type="button" :disabled="saving" @click="save"><span v-if="saving" class="spinner" /> Save version</button>
          </template>
          <template v-else>
            <span class="faint small">Updated {{ updatedLabel }}</span>
            <button class="btn btn--ghost btn--sm" type="button" title="Run every widget again" @click="refresh"><Icon name="refresh" :size="14" /> Refresh</button>
            <label class="sr-only" :for="`versions-${reportId}`">Version</label>
            <select :id="`versions-${reportId}`" class="select select--sm" :value="viewing?.version ?? report.version" @change="showVersion(Number(($event.target as HTMLSelectElement).value))">
              <option v-for="v in versions" :key="v.version" :value="v.version">v{{ v.version }}{{ v.version === report.version ? " (current)" : "" }} · {{ v.message || "—" }}</option>
            </select>
            <button v-if="!standalone && !viewing" class="btn btn--sm" type="button" @click="startEdit"><Icon name="pencil" :size="14" /> Edit</button>
            <a v-if="!standalone" class="btn btn--ghost btn--icon btn--sm" :href="standaloneUrl" target="_blank" rel="noopener" title="Open as a standalone page" aria-label="Open as a standalone page"><Icon name="external" :size="14" /></a>
            <button v-if="standalone" class="btn btn--ghost btn--sm no-print" type="button" @click="printPage"><Icon name="download" :size="14" /> Print / PDF</button>
            <button v-if="!standalone" class="btn btn--ghost btn--icon btn--sm" type="button" title="Delete report" aria-label="Delete report" @click="remove"><Icon name="trash" :size="14" /></button>
          </template>
        </div>
      </header>

      <div v-if="viewing" class="notice notice--warning report__notice">
        <Icon name="history" />
        <span>You are looking at version {{ viewing.version }}. The report's current version is {{ report.version }}.</span>
        <span class="toolbar__spacer" />
        <button class="btn btn--sm" type="button" @click="viewing = null">Back to current</button>
        <button v-if="!standalone" class="btn btn--primary btn--sm" type="button" @click="restore">Restore this version</button>
      </div>

      <section v-if="editing && draft" class="params-editor" aria-label="Report parameters">
        <div class="params-editor__head">
          <strong>Parameters</strong>
          <span class="faint small">Use them in widget queries as <code v-pre>{{name}}</code>. Viewers can change them; values are escaped.</span>
          <span class="toolbar__spacer" />
          <button class="btn btn--ghost btn--sm" type="button" @click="addParam"><Icon name="plus" :size="13" /> Add parameter</button>
        </div>
        <div v-for="(p, i) in draft.params ?? []" :key="i" class="params-editor__row">
          <input v-model="p.name" class="input input--sm mono" placeholder="name" aria-label="Parameter name" />
          <input v-model="p.label" class="input input--sm" placeholder="Label" aria-label="Parameter label" />
          <select v-model="p.type" class="select select--sm" aria-label="Parameter type">
            <option value="date">date</option>
            <option value="text">text</option>
            <option value="number">number</option>
            <option value="select">select</option>
          </select>
          <input v-model="p.default" class="input input--sm mono" placeholder="default" aria-label="Default value" />
          <input
            v-if="p.type === 'select'"
            class="input input--sm"
            :value="(p.options ?? []).join(', ')"
            placeholder="option1, option2"
            aria-label="Options"
            @change="p.options = ($event.target as HTMLInputElement).value.split(',').map((s) => s.trim()).filter(Boolean)"
          />
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove parameter" @click="draft.params!.splice(i, 1)"><Icon name="x" /></button>
        </div>
      </section>

      <form v-if="params.length" class="filters" @submit.prevent="refresh">
        <label v-for="p in params" :key="p.name" class="field filters__field">
          <span>{{ p.label || p.name }}</span>
          <select v-if="p.type === 'select'" v-model="values[p.name]" class="select select--sm" @change="refresh">
            <option v-for="o in p.options ?? []" :key="o" :value="o">{{ o }}</option>
          </select>
          <input v-else v-model="values[p.name]" class="input input--sm" :type="p.type === 'date' ? 'date' : p.type === 'number' ? 'number' : 'text'" @change="refresh" />
        </label>
      </form>

      <div class="grid">
        <ReportWidgetView
          v-for="(w, i) in spec.widgets"
          :key="`${w.id}-${viewing?.version ?? report.version}`"
          :widget="w"
          :report-id="report.id"
          :params="values"
          :draft="editing ? (draft ?? undefined) : viewing?.spec"
          :refresh-key="refreshKey"
          :editing="editing"
          :first="i === 0"
          :last="i === spec.widgets.length - 1"
          @edit="widgetDialog = { widget: w, index: i }"
          @remove="draft?.widgets.splice(i, 1)"
          @move="move(i, $event)"
        />
        <button v-if="editing" class="add-widget" type="button" @click="addWidget"><Icon name="plus" /> Add a widget</button>
        <div v-if="!spec.widgets.length && !editing" class="empty grid__empty">
          <p>This report has no widgets yet.</p>
          <button v-if="!standalone" class="btn" type="button" @click="startEdit">Add widgets</button>
        </div>
      </div>
    </template>

    <WidgetEditor
      v-if="widgetDialog && project"
      :widget="widgetDialog.widget"
      :project="project"
      :params="draft?.params ?? []"
      :is-new="widgetDialog.index == null"
      @close="widgetDialog = null"
      @save="applyWidget"
    />
  </div>
</template>

<style scoped>
.report {
  height: 100%;
  overflow: auto;
  padding: var(--space-5) var(--space-5) var(--space-6);
  background: var(--color-canvas);
}
.report--standalone {
  min-height: 100vh;
  height: auto;
  overflow: visible;
  max-width: 1280px;
  margin: 0 auto;
}
.report__head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
  margin-bottom: var(--space-4);
}
.report__titles {
  display: grid;
  gap: var(--space-1);
  flex: 1;
  min-width: 0;
}
.report__crumb {
  margin: 0;
  font-size: var(--text-sm);
}
.report__crumb a {
  color: inherit;
}
.report__title {
  margin: 0;
  font-size: 22px;
  font-weight: var(--weight-strong);
  letter-spacing: -0.01em;
}
.report__title-input {
  font-size: var(--text-xl);
  font-weight: var(--weight-strong);
  height: 36px;
}
.report__desc {
  margin: 0;
  max-width: 72ch;
}
.report__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  justify-content: flex-end;
}
.report__actions .select {
  max-width: 220px;
}
.report__notice {
  margin-bottom: var(--space-3);
  align-items: center;
}
.small {
  font-size: var(--text-sm);
}
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}
.filters__field {
  min-width: 160px;
}
.params-editor {
  display: grid;
  gap: var(--space-2);
  margin-bottom: var(--space-4);
  padding: var(--space-3);
  border: var(--border-width) dashed var(--color-border-strong);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}
.params-editor__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.params-editor__row {
  display: grid;
  grid-template-columns: 140px 1fr 110px 140px 1fr auto;
  gap: var(--space-2);
}
.grid {
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  gap: var(--space-3);
}
.grid__empty {
  grid-column: span 12;
}
.add-widget {
  grid-column: span 12;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  height: 64px;
  border: var(--border-width) dashed var(--color-border-strong);
  border-radius: var(--radius-lg);
  background: none;
  color: var(--color-text-muted);
  font: inherit;
  cursor: pointer;
}
.add-widget:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}
@media (max-width: 900px) {
  .grid > :deep(.widget) {
    grid-column: span 12;
  }
  .report__head {
    flex-direction: column;
  }
}
@media print {
  .report {
    padding: 0;
    background: none;
  }
  .report__actions,
  .no-print {
    display: none;
  }
}
</style>

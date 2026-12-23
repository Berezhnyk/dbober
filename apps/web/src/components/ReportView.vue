<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { api, type KnowledgeItem, type KnowledgeKind, type Project, type Report, type ReportParam, type ReportSpec, type ReportVersionSummary, type ReportWidget } from "../lib/api.ts";
import { closeTab, errorText, loadProjects, openProjectTab, state, toast } from "../lib/state.ts";
import { openProtection } from "../lib/protection.ts";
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
const knowledge = ref<{ items: KnowledgeItem[]; verified: Record<string, boolean>; stale: string[] } | null>(null);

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
    void loadKnowledge();
  } catch (e) {
    loadError.value = errorText(e);
  }
}

async function loadKnowledge() {
  try {
    knowledge.value = await api.reports.knowledge(props.reportId);
  } catch {
    knowledge.value = null;
  }
}

// What each widget relies on: its verified query (shown as a badge when used as is) and the rules,
// definitions and caveats it is based on. Only for the saved current version.
function widgetKnowledge(w: ReportWidget) {
  if (!knowledge.value || editing.value || viewing.value) return undefined;
  const ids = new Set([...(w.basedOn ?? []), ...(w.verifiedQuery ? [w.verifiedQuery] : [])]);
  return { verified: knowledge.value.verified[w.id] ?? false, items: knowledge.value.items.filter((i) => ids.has(i.id)) };
}
const KIND_ORDER: KnowledgeKind[] = ["caveat", "rule", "definition", "query", "note"];
const KIND_LABEL: Record<KnowledgeKind, string> = { rule: "Rule", definition: "Definition", caveat: "Caveat", query: "Verified query", note: "Note" };
const cited = computed(() =>
  [...(knowledge.value?.items ?? [])].filter((i) => i.status !== "archived").sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)),
);
const stale = computed(() => (knowledge.value?.items ?? []).filter((i) => knowledge.value!.stale.includes(i.id)));
function openItem(id: string) {
  if (props.standalone || !project.value) return;
  openProjectTab(project.value.id, "knowledge", { knowledgeId: id, knowledgePrefill: undefined });
}
function excerpt(text: string) {
  const t = text.replace(/[*`]|^#+\s*|^>\s*/gm, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  return t.length > 220 ? `${t.slice(0, 220)}…` : t;
}
void load();

function refresh() {
  refreshKey.value++;
  updatedAt.value = new Date();
}

// Widgets that a protection rule keeps from loading. Each widget tells when it runs.
const blocked = ref<Record<string, string[]>>({});
function setBlocked(id: string, targets: string[] | null) {
  if (targets) blocked.value[id] = targets;
  else delete blocked.value[id];
}
const blockedWidgets = computed(() => (spec.value?.widgets ?? []).filter((w) => w.id in blocked.value));

function showWidget(id: string) {
  root.value?.querySelector(`[data-widget="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/** Opens the rules of the connection a widget reads from. */
function seeRule(w: ReportWidget, targets: string[]) {
  const id = project.value?.connections.find((c) => c.alias === w.query?.connection)?.connectionId;
  if (id) openProtection(id, targets);
}

/** From a blocked widget: edits the report and opens that widget. */
function fixWidget(id: string) {
  if (!editing.value) startEdit();
  const index = draft.value?.widgets.findIndex((w) => w.id === id) ?? -1;
  if (index >= 0) widgetDialog.value = { widget: draft.value!.widgets[index]!, index };
}

// A rule was added, changed or removed: the widgets run again.
watch(() => state.protectionVersion, refresh);

/**
 * Fetches the report again and runs its widgets, so a version saved elsewhere (a conversation,
 * another window) shows. While it is being edited, the draft is kept and nothing changes.
 * With `onlyIfChanged`, nothing runs unless there is a new version.
 */
const reloading = ref(false);
async function reload(onlyIfChanged = false) {
  if (editing.value || reloading.value) {
    if (editing.value && !onlyIfChanged) toast("Save or cancel your edits to see the latest version.");
    return;
  }
  reloading.value = true;
  try {
    if (onlyIfChanged) {
      const { report: latest } = await api.reports.get(props.reportId);
      if (latest.version === report.value?.version || editing.value) return;
    }
    const before = report.value?.version;
    await load();
    if (report.value && report.value.version !== before) viewing.value = null;
    refresh();
  } catch {
    // A failed check leaves the page as it is; the next one tries again.
  } finally {
    reloading.value = false;
  }
}

// In a tab: opening the report again shows its latest version.
watch(
  () => state.tabs.find((t) => t.id === props.tabId)?.reportReload,
  (n, old) => {
    if (n && n !== old) void reload();
  },
);

// On its own page (a browser tab or a desktop window): coming back to it shows a newer version.
if (props.standalone) {
  const onVisible = () => {
    if (document.visibilityState === "visible") void reload(true);
  };
  const onFocus = () => void reload(true);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onFocus);
  onBeforeUnmount(() => {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onFocus);
  });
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
    void loadKnowledge();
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

const root = ref<HTMLElement>();
const exporting = ref(false);
async function exportPdf() {
  if (!root.value || !spec.value || exporting.value) return;
  exporting.value = true;
  try {
    const { exportReportPdf } = await import("../lib/pdf.ts");
    const version = viewing.value?.version ?? report.value?.version;
    await exportReportPdf(root.value, spec.value.title, `${project.value?.name ?? ""} · version ${version}`);
  } catch (e) {
    toast(`Couldn't export the PDF: ${errorText(e)}`, "danger");
  } finally {
    exporting.value = false;
  }
}

const updatedLabel = computed(() => updatedAt.value.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
const standaloneUrl = computed(() => `/r/${props.reportId}`);
</script>

<template>
  <div ref="root" class="report" :class="{ 'report--standalone': standalone }">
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
            <button class="btn btn--ghost btn--sm" type="button" title="Load the latest version and run every widget again" :disabled="reloading" @click="reload()"><Icon name="refresh" :size="14" /> Refresh</button>
            <label class="sr-only" :for="`versions-${reportId}`">Version</label>
            <select :id="`versions-${reportId}`" class="select select--sm" :value="viewing?.version ?? report.version" @change="showVersion(Number(($event.target as HTMLSelectElement).value))">
              <option v-for="v in versions" :key="v.version" :value="v.version">v{{ v.version }}{{ v.version === report.version ? " (current)" : "" }} · {{ v.message || "—" }}</option>
            </select>
            <button v-if="!standalone && !viewing" class="btn btn--sm" type="button" @click="startEdit"><Icon name="pencil" :size="14" /> Edit</button>
            <a v-if="!standalone" class="btn btn--ghost btn--icon btn--sm" :href="standaloneUrl" target="_blank" rel="noopener" title="Open as a standalone page" aria-label="Open as a standalone page"><Icon name="external" :size="14" /></a>
            <button class="btn btn--ghost btn--sm no-print" type="button" :disabled="exporting" title="Download this report as a PDF file" @click="exportPdf">
              <span v-if="exporting" class="spinner" /><Icon v-else name="download" :size="14" /> {{ exporting ? "Exporting…" : "Export PDF" }}
            </button>
            <button v-if="standalone" class="btn btn--ghost btn--sm no-print" type="button" @click="printPage">Print</button>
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

      <div v-if="blockedWidgets.length" class="notice notice--warning report__notice" role="status">
        <Icon name="lock" />
        <span>
          {{ blockedWidgets.length }} of {{ spec.widgets.length }} widgets {{ blockedWidgets.length === 1 ? "is" : "are" }} blocked because {{ blockedWidgets.length === 1 ? "it uses" : "they use" }} protected fields:
          <template v-for="(w, n) in blockedWidgets" :key="w.id">{{ n ? ", " : "" }}<a href="#" @click.prevent="showWidget(w.id)">{{ w.title || w.type }}</a></template>.
        </span>
      </div>

      <div v-if="stale.length && !editing && !viewing" class="notice notice--warning report__notice" role="note">
        <Icon name="book" />
        <span>
          Knowledge this report relies on changed after it was saved:
          <template v-for="(i, n) in stale" :key="i.id"
            >{{ n ? ", " : "" }}<a v-if="!standalone" href="#" @click.prevent="openItem(i.id)">{{ i.title }}</a><strong v-else>{{ i.title }}</strong>{{ i.status === "archived" ? " (archived)" : "" }}</template
          >. Check that the widgets still match.
        </span>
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
          :knowledge="widgetKnowledge(w)"
          :editing="editing"
          :first="i === 0"
          :last="i === spec.widgets.length - 1"
          :data-widget="w.id"
          :can-fix="!standalone && !viewing"
          @edit="fixWidget(w.id)"
          @blocked="setBlocked(w.id, $event)"
          @rule="seeRule(w, $event)"
          @remove="draft?.widgets.splice(i, 1)"
          @move="move(i, $event)"
        />
        <button v-if="editing" class="add-widget" type="button" @click="addWidget"><Icon name="plus" /> Add a widget</button>
        <div v-if="!spec.widgets.length && !editing" class="empty grid__empty">
          <p>This report has no widgets yet.</p>
          <button v-if="!standalone" class="btn" type="button" @click="startEdit">Add widgets</button>
        </div>
      </div>

      <section v-if="cited.length && !editing && !viewing" class="report__knowledge" aria-labelledby="report-knowledge-title">
        <h2 id="report-knowledge-title"><Icon name="book" :size="14" /> How to read this report</h2>
        <ul>
          <li v-for="i in cited" :key="i.id" :data-kind="i.kind">
            <span class="report__kind">
              <Icon :name="i.kind === 'caveat' ? 'alert' : i.kind === 'query' ? 'verified' : i.kind === 'rule' ? 'check' : 'key'" :size="12" />
              {{ KIND_LABEL[i.kind] }}
            </span>
            <div>
              <a v-if="!standalone" href="#" class="report__ktitle" @click.prevent="openItem(i.id)">{{ i.title }}</a>
              <strong v-else class="report__ktitle">{{ i.title }}</strong>
              <p v-if="i.body.trim() && i.kind !== 'query'" class="muted">{{ excerpt(i.body) }}</p>
            </div>
          </li>
        </ul>
      </section>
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
.report__knowledge {
  margin-top: var(--space-4);
  padding: var(--space-3) var(--space-4);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  break-inside: avoid;
}
.report__knowledge h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0 0 var(--space-2);
  font-size: var(--text-md);
}
.report__knowledge ul {
  display: grid;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.report__knowledge li {
  display: grid;
  grid-template-columns: 130px 1fr;
  gap: var(--space-3);
  font-size: var(--text-sm);
}
.report__knowledge p {
  margin: 2px 0 0;
}
.report__kind {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
li[data-kind="caveat"] .report__kind {
  color: var(--color-warning);
}
.report__ktitle {
  color: var(--color-text);
  font-weight: var(--weight-strong);
  text-decoration: none;
}
a.report__ktitle:hover {
  color: var(--color-accent);
  text-decoration: underline;
}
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
/* While a PDF is drawn (lib/pdf.ts): paper width, full height, no scrolling. */
.report--pdf {
  width: 980px;
  max-width: none;
  height: auto;
  min-height: 0;
  overflow: visible;
  margin: 0;
}
.report__head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: var(--space-3) var(--space-4);
  margin-bottom: var(--space-4);
}
/* The title keeps a readable width; when the actions don't fit beside it, they move to their own row. */
.report__titles {
  display: grid;
  gap: var(--space-1);
  flex: 1 1 380px;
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
  flex: 0 1 auto;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  justify-content: flex-end;
  margin-left: auto;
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

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { api, type ModelProblem, type ModelVersion, type ModelVersionSummary, type Project } from "../lib/api.ts";
import { diffLines, withContext } from "../lib/diff.ts";
import { errorText, loadProjects, toast } from "../lib/state.ts";
import { focusedText, focusOn, modelOutline, type Focus, type ModelItem } from "../lib/outline.ts";
import ConceptsEditor from "./ConceptsEditor.vue";
import DraftDialog from "./DraftDialog.vue";
import Icon from "./Icon.vue";
import ModelOutline from "./ModelOutline.vue";
import YamlEditor from "./YamlEditor.vue";

/**
 * The project's semantic model. Every save is a new version; older versions can be viewed,
 * compared with the editor and restored. Conversations use the latest valid version.
 */
const props = defineProps<{ project: Project; focusVersion?: number }>();
/** YAML text, or the visual editor for concepts. Both edit the same text. */
const mode = defineModel<"yaml" | "concepts">("mode", { default: "yaml" });

const text = ref("");
const current = ref<ModelVersion | null>(null);
const versions = ref<ModelVersionSummary[]>([]);
const problems = ref<ModelProblem[]>([]);
const checking = ref(false);
const liveChecked = ref(false);
const saving = ref(false);
const draftOpen = ref(false);
const note = ref("");
const loaded = ref(false);
const viewing = ref<ModelVersion | null>(null);
const compare = ref(false);
const editor = ref<InstanceType<typeof YamlEditor>>();
const partEditor = ref<InstanceType<typeof YamlEditor>>();

const dirty = computed(() => text.value !== (current.value?.yaml ?? ""));
const errors = computed(() => problems.value.filter((p) => p.severity === "error"));
const warnings = computed(() => problems.value.filter((p) => p.severity === "warning"));
const latestValid = computed(() => versions.value.find((v) => v.valid)?.version ?? null);

async function load() {
  const [model, list] = await Promise.all([api.projects.model(props.project.id), api.projects.modelVersions(props.project.id)]);
  current.value = model;
  versions.value = list;
  if (!loaded.value || !dirty.value) text.value = model?.yaml ?? "";
  problems.value = model?.problems ?? [];
  loaded.value = true;
  if (props.focusVersion && props.focusVersion !== model?.version) void view(props.focusVersion);
}
void load().catch((e) => toast(errorText(e), "danger"));
watch(
  () => props.project.modelVersion,
  () => void load(),
);
watch(
  () => props.focusVersion,
  (v) => v && void view(v),
);

let timer: ReturnType<typeof setTimeout> | undefined;
let seq = 0;
async function check(live: boolean) {
  // This check covers the one typing has scheduled, which would replace a live result with a lesser one.
  clearTimeout(timer);
  const mine = ++seq;
  if (!text.value.trim()) {
    problems.value = [];
    return;
  }
  checking.value = true;
  try {
    const result = await api.projects.validateModel(props.project.id, text.value, live);
    if (mine === seq) {
      problems.value = result.problems;
      liveChecked.value = live;
    }
  } catch (e) {
    if (mine === seq) toast(errorText(e), "danger");
  } finally {
    if (mine === seq) checking.value = false;
  }
}
watch(text, () => {
  if (!loaded.value) return;
  liveChecked.value = false;
  clearTimeout(timer);
  timer = setTimeout(() => void check(false), 400);
});
onBeforeUnmount(() => clearTimeout(timer));

async function save() {
  if (!dirty.value || saving.value) return;
  saving.value = true;
  try {
    const saved = await api.projects.saveModel(props.project.id, text.value, note.value);
    note.value = "";
    current.value = saved;
    problems.value = saved.problems;
    liveChecked.value = true;
    versions.value = await api.projects.modelVersions(props.project.id);
    void loadProjects();
    toast(saved.valid ? `Saved version ${saved.version}.` : `Saved version ${saved.version}. It has errors, so conversations keep using version ${latestValid.value ?? "none"}.`, saved.valid ? "success" : "info", 6000);
  } catch (e) {
    toast(errorText(e), "danger");
  } finally {
    saving.value = false;
  }
}

function onDrafted(yaml: string, tables: number, replaced: boolean) {
  draftOpen.value = false;
  if (replaced) focus.value = null;
  text.value = yaml;
  void nextTick(() => check(true));
  toast(`${replaced ? "Drafted" : "Added"} ${tables} ${tables === 1 ? "entity" : "entities"}. Review the TODOs, then save a version.`, "success", 5000);
}

// Outline -------------------------------------------------------------------------

const OUTLINE_KEY = "dbober.model.outline";
const showOutline = ref(localStorage.getItem(OUTLINE_KEY) !== "off");
watch(showOutline, (on) => localStorage.setItem(OUTLINE_KEY, on ? "on" : "off"));

/** The last outline that could be read, and whether the text moved on to something unreadable. */
const items = ref<ModelItem[]>([]);
const stale = ref(false);
let outlineTimer: ReturnType<typeof setTimeout> | undefined;
function readOutline() {
  clearTimeout(outlineTimer);
  const next = text.value.trim() ? modelOutline(text.value) : [];
  stale.value = !next;
  if (next) items.value = next;
}

/** The one entity, metric, term or concept being edited on its own, or null for the whole model. */
const focus = ref<Focus | null>(null);
const focusKey = ref(0);
const part = computed({
  get: () => (focus.value ? (focusedText(text.value, focus.value) ?? "") : ""),
  set: (value) => {
    if (focus.value) text.value = focus.value.before + value + focus.value.after;
  },
});
const partProblems = computed(() => {
  const first = focus.value?.firstLine ?? 1;
  const last = first + part.value.split("\n").length - 1;
  return problems.value.filter((p) => p.line && p.line >= first && p.line <= last).map((p) => ({ ...p, line: p.line! - first + 1 }));
});

function open(item: ModelItem) {
  // The outline follows typing with a delay: look the item up in the text as it is now.
  readOutline();
  const now = items.value.find((i) => i.section === item.section && i.name === item.name);
  if (stale.value || !now) {
    showAll();
    toast(stale.value ? "Fix the YAML's syntax error first." : `"${item.name}" is no longer in the model.`);
    return;
  }
  if (mode.value !== "yaml") mode.value = "yaml";
  focus.value = focusOn(text.value, now);
  focusKey.value++;
}

function showAll(line?: number) {
  const at = line ?? focus.value?.firstLine;
  focus.value = null;
  if (at) void nextTick(() => editor.value?.goto(at));
}

watch(text, () => {
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(readOutline, 200);
  // Something else changed the text around the open part (a restored version, a new draft).
  if (focus.value && focusedText(text.value, focus.value) === null) {
    readOutline();
    const { section, name } = focus.value;
    const again = stale.value ? undefined : items.value.find((i) => i.section === section && i.name === name);
    focus.value = again ? focusOn(text.value, again) : null;
    focusKey.value++;
  }
});
onBeforeUnmount(() => clearTimeout(outlineTimer));

async function view(version: number) {
  if (version === current.value?.version && !dirty.value) {
    viewing.value = null;
    return;
  }
  try {
    viewing.value = await api.projects.model(props.project.id, version);
    compare.value = true;
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

function restore() {
  if (!viewing.value) return;
  text.value = viewing.value.yaml;
  note.value = `Restore version ${viewing.value.version}`;
  viewing.value = null;
  toast("Loaded into the editor. Save a version to restore it.");
}

const diff = computed(() => (viewing.value ? withContext(diffLines(viewing.value.yaml, text.value)) : []));
const diffStats = computed(() => {
  const all = viewing.value ? diffLines(viewing.value.yaml, text.value) : [];
  return { add: all.filter((l) => l.kind === "add").length, del: all.filter((l) => l.kind === "del").length };
});

function goto(p: ModelProblem) {
  if (!p.line) return;
  if (mode.value !== "yaml") mode.value = "yaml";
  const f = focus.value;
  const inside = f && p.line >= f.firstLine && p.line < f.firstLine + part.value.split("\n").length;
  if (f && !inside) showAll(p.line);
  else void nextTick(() => (f ? partEditor.value?.goto(p.line! - f.firstLine + 1) : editor.value?.goto(p.line!)));
}

function when(iso: string) {
  const d = new Date(iso);
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
</script>

<template>
  <div class="model">
    <div class="model__main">
      <div class="toolbar model__bar">
        <div class="segmented" role="tablist" aria-label="Model view">
          <button class="segmented__item" type="button" role="tab" :aria-selected="mode === 'yaml'" @click="mode = 'yaml'"><Icon name="code" :size="13" /> YAML</button>
          <button class="segmented__item" type="button" role="tab" :aria-selected="mode === 'concepts'" @click="mode = 'concepts'"><Icon name="graph" :size="13" /> Concepts</button>
        </div>
        <button v-if="mode === 'yaml'" class="btn btn--ghost btn--sm" type="button" :aria-pressed="showOutline" title="Show or hide the outline" @click="showOutline = !showOutline"><Icon name="sidebar" :size="14" /> Outline</button>
        <button v-if="mode === 'yaml'" class="btn btn--ghost btn--sm" type="button" :disabled="!text.trim()" title="Find in the YAML (Cmd/Ctrl+F)" @click="(focus ? partEditor : editor)?.find()"><Icon name="search" :size="14" /> Find</button>
        <span v-if="current" class="badge">v{{ current.version }}</span>
        <span v-if="dirty" class="badge badge--warning">unsaved changes</span>
        <span v-else-if="current && !current.valid" class="badge badge--danger">has errors</span>
        <span class="faint small" :title="'Conversations use the latest valid version'">Conversations use {{ latestValid ? `v${latestValid}` : "no model yet" }}</span>
        <span class="toolbar__spacer" />
        <button class="btn btn--ghost btn--sm" type="button" :disabled="!project.connections.length" title="Describe tables of this project's connections: a first model, or more entities" @click="draftOpen = true">
          <Icon name="sparkles" :size="14" /> Draft from schema
        </button>
        <button class="btn btn--ghost btn--sm" type="button" :disabled="checking || !text.trim()" title="Check tables and columns against the databases (Azure tables against a sample of entities)" @click="check(true)">
          <span v-if="checking" class="spinner" /><Icon v-else name="check" :size="14" /> Check against data
        </button>
        <input v-model="note" class="input input--sm model__note" placeholder="What changed (optional)" aria-label="Version note" :disabled="!dirty" @keydown.enter="save" />
        <button class="btn btn--primary btn--sm" type="button" :disabled="!dirty || saving" title="Save a new version (Cmd/Ctrl+S)" @click="save">
          <span v-if="saving" class="spinner" /><Icon v-else name="save" :size="14" /> Save version
        </button>
      </div>

      <div v-if="loaded && !text.trim() && !current" class="model__intro notice">
        <Icon name="layers" />
        <div>
          <strong>Describe what the data means.</strong>
          The semantic model names your entities (tables), their dimensions and measures, how they join, shared metrics and business terms. The assistant
          uses it to answer questions the way your team defines them.
          <span v-if="project.connections.length">Start with <button class="linklike" type="button" @click="draftOpen = true">a draft from the schema</button>.</span>
          <span v-else>Add a connection to the project first.</span>
        </div>
      </div>

      <ConceptsEditor v-if="mode === 'concepts'" v-model="text" :project="project" :problems="problems" @yaml="mode = 'yaml'" />
      <div v-else class="model__editor" :class="{ 'model__editor--split': viewing }">
        <div class="model__yaml">
          <ModelOutline v-if="showOutline && (items.length || stale)" :items="items" :text="text" :problems="problems" :active="focus" :stale="stale" @pick="open" />
          <div class="model__text">
            <div v-if="focus" class="toolbar part">
              <button class="btn btn--ghost btn--sm" type="button" @click="showAll()"><Icon name="chevronRight" :size="14" class="part__back" /> Whole model</button>
              <span class="faint">{{ focus.section }}</span>
              <strong class="mono">{{ focus.name }}</strong>
            </div>
            <YamlEditor v-if="focus" :key="focusKey" ref="partEditor" v-model="part" class="model__fill" :problems="partProblems" :first-line="focus.firstLine" @save="save" />
            <!-- Kept while a part is open, so its undo history and scroll position stay. -->
            <YamlEditor v-show="!focus" ref="editor" v-model="text" class="model__fill" :problems="problems" @save="save" />
          </div>
        </div>
        <section v-if="viewing" class="model__side" :aria-label="`Version ${viewing.version}`">
          <div class="toolbar model__side-bar">
            <strong>Version {{ viewing.version }}</strong>
            <span class="faint small">{{ viewing.message || "no note" }}</span>
            <span class="toolbar__spacer" />
            <div class="segmented" role="tablist">
              <button class="segmented__item" type="button" role="tab" :aria-selected="compare" @click="compare = true"><Icon name="diff" :size="13" /> Changes</button>
              <button class="segmented__item" type="button" role="tab" :aria-selected="!compare" @click="compare = false">YAML</button>
            </div>
            <button class="btn btn--sm" type="button" @click="restore">Restore</button>
            <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close version" @click="viewing = null"><Icon name="x" /></button>
          </div>
          <div v-if="compare" class="diff scroll" aria-label="Differences between this version and the editor">
            <p class="diff__legend faint small">
              From v{{ viewing.version }} to the editor: <span class="diff__count diff__count--add">+{{ diffStats.add }}</span>
              <span class="diff__count diff__count--del">−{{ diffStats.del }}</span>
            </p>
            <p v-if="!diffStats.add && !diffStats.del" class="muted small diff__same">No differences.</p>
            <template v-for="(l, i) in diff" :key="i">
              <div v-if="l.kind === 'gap'" class="diff__gap">⋯ {{ l.count }} unchanged line{{ l.count === 1 ? "" : "s" }}</div>
              <div v-else class="diff__line" :class="`diff__line--${l.kind}`">
                <span class="diff__num">{{ l.a ?? "" }}</span><span class="diff__num">{{ l.b ?? "" }}</span><span class="diff__sign">{{ l.kind === "add" ? "+" : l.kind === "del" ? "−" : " " }}</span><span class="diff__text">{{ l.text }}</span>
              </div>
            </template>
          </div>
          <YamlEditor v-else :model-value="viewing.yaml" :problems="viewing.problems" readonly />
        </section>
      </div>

      <div class="problems" :class="{ 'problems--ok': !problems.length }" aria-live="polite">
        <div class="problems__head">
          <template v-if="!text.trim()"><span class="faint">Empty</span></template>
          <template v-else-if="!problems.length">
            <Icon name="check" :size="14" class="ok" /> No problems{{ liveChecked ? ", tables and columns checked against the data" : " in the structure" }}
          </template>
          <template v-else>
            <span v-if="errors.length" class="count count--error"><Icon name="alert" :size="13" /> {{ errors.length }} error{{ errors.length === 1 ? "" : "s" }}</span>
            <span v-if="warnings.length" class="count count--warning">{{ warnings.length }} warning{{ warnings.length === 1 ? "" : "s" }}</span>
            <span v-if="!liveChecked" class="faint small">Structure only; check against the data to verify tables and columns.</span>
          </template>
        </div>
        <ul v-if="problems.length" class="problems__list scroll">
          <li v-for="(p, i) in problems" :key="i">
            <button class="problem" type="button" @click="goto(p)">
              <span class="problem__sev" :class="`problem__sev--${p.severity}`">{{ p.severity }}</span>
              <span class="problem__line mono faint">{{ p.line ? `line ${p.line}` : "" }}</span>
              <span class="problem__msg">{{ p.message }}</span>
            </button>
          </li>
        </ul>
      </div>
    </div>

    <DraftDialog v-if="draftOpen" :project="project" :yaml="text" @close="draftOpen = false" @drafted="onDrafted" />

    <aside class="versions" aria-label="Versions">
      <div class="versions__head">
        <Icon name="history" :size="14" />
        <strong>Versions</strong>
      </div>
      <p v-if="!versions.length" class="faint small versions__empty">No versions yet. Save the model to create version 1.</p>
      <ul class="versions__list scroll">
        <li v-for="v in versions" :key="v.version">
          <button class="version" :class="{ 'version--active': viewing?.version === v.version }" type="button" @click="view(v.version)">
            <span class="version__top">
              <strong>v{{ v.version }}</strong>
              <span v-if="v.version === current?.version" class="badge badge--accent">latest</span>
              <span v-if="v.version === latestValid" class="badge badge--success">in use</span>
              <span v-if="!v.valid" class="badge badge--danger">{{ v.errorCount }} error{{ v.errorCount === 1 ? "" : "s" }}</span>
            </span>
            <span class="version__note">{{ v.message || "No note" }}</span>
            <span class="version__when faint">{{ when(v.createdAt) }}</span>
          </button>
        </li>
      </ul>
    </aside>
  </div>
</template>

<style scoped>
.model {
  display: flex;
  height: 100%;
  min-height: 0;
}
.model__main {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}
.model__bar {
  flex-wrap: wrap;
}
.model__note {
  width: 200px;
}
.small {
  font-size: var(--text-sm);
}
.model__intro {
  margin: var(--space-3);
  align-items: flex-start;
  line-height: 1.5;
}
.linklike {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-accent);
  font: inherit;
  text-decoration: underline;
  cursor: pointer;
}
.model__editor {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
}
.model__yaml {
  display: flex;
  min-width: 0;
  min-height: 0;
}
.model__text {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.model__fill {
  flex: 1;
  min-height: 0;
}
.part {
  border-bottom: var(--border-width) solid var(--color-border);
  font-size: var(--text-sm);
}
.part__back {
  transform: rotate(180deg);
}
.model__editor--split {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}
.model__side {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: var(--border-width) solid var(--color-border);
}
.model__side-bar {
  flex-wrap: wrap;
}
.diff {
  flex: 1;
  min-height: 0;
  padding: var(--space-2) 0;
  background: var(--color-surface);
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
}
.diff__legend,
.diff__same {
  margin: 0 var(--space-3) var(--space-2);
  font-family: var(--font-ui);
}
.diff__count {
  font-weight: var(--weight-strong);
}
.diff__count--add {
  color: var(--color-success);
}
.diff__count--del {
  color: var(--color-danger);
}
.diff__line {
  display: grid;
  grid-template-columns: 36px 36px 16px minmax(0, 1fr);
  white-space: pre-wrap;
  word-break: break-word;
}
.diff__line--add {
  background: var(--color-success-soft);
}
.diff__line--del {
  background: var(--color-danger-soft);
}
.diff__num {
  padding-right: var(--space-1);
  color: var(--color-text-faint);
  text-align: right;
  user-select: none;
}
.diff__sign {
  text-align: center;
  user-select: none;
}
.diff__line--add .diff__sign {
  color: var(--color-success);
}
.diff__line--del .diff__sign {
  color: var(--color-danger);
}
.diff__gap {
  padding: 2px var(--space-3);
  background: var(--color-surface-sunken);
  color: var(--color-text-faint);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
}
.problems {
  max-height: 180px;
  display: flex;
  flex-direction: column;
  border-top: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.problems__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-3);
  min-height: var(--row-height);
  font-size: var(--text-sm);
}
.ok {
  color: var(--color-success);
}
.count {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-weight: var(--weight-medium);
}
.count--error {
  color: var(--color-danger);
}
.count--warning {
  color: var(--color-warning);
}
.problems__list {
  margin: 0;
  padding: 0 0 var(--space-1);
  list-style: none;
}
.problem {
  display: grid;
  grid-template-columns: 64px 64px minmax(0, 1fr);
  gap: var(--space-2);
  width: 100%;
  padding: 2px var(--space-3);
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
}
.problem:hover {
  background: var(--color-surface-hover);
}
.problem__sev {
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.problem__sev--error {
  color: var(--color-danger);
}
.problem__sev--warning {
  color: var(--color-warning);
}
.versions {
  display: flex;
  flex-direction: column;
  width: 240px;
  flex-shrink: 0;
  border-left: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.versions__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 40px;
  padding: 0 var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
}
.versions__empty {
  margin: var(--space-3);
}
.versions__list {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: var(--space-1);
  list-style: none;
}
.version {
  display: grid;
  gap: 2px;
  width: 100%;
  padding: var(--space-2);
  border: 0;
  border-radius: var(--radius-md);
  background: none;
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.version:hover {
  background: var(--color-surface-hover);
}
.version--active {
  background: var(--color-surface-selected);
}
.version__top {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.version__note {
  font-size: var(--text-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.version__when {
  font-size: var(--text-xs);
}
</style>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type BlockedReport, type ModelVersionSummary, type Report } from "../lib/api.ts";
import type { IconName } from "../lib/icons.ts";
import { insightsStore } from "../lib/insights.ts";
import { connectionById, duplicateProject, errorText, loadProjects, openProjectTab, openReportTab, projectById, state, toast, type ProjectSection, type Tab } from "../lib/state.ts";
import { blockedById, blockedText } from "../lib/protection.ts";
import Icon from "./Icon.vue";
import KnowledgeView from "./KnowledgeView.vue";
import ModelEditor from "./ModelEditor.vue";
import ProjectChat from "./ProjectChat.vue";

/** A project: overview, semantic model, conversations and reports, one section at a time. */
const props = defineProps<{ tab: Tab }>();

const project = computed(() => projectById(props.tab.projectId));
const section = computed<ProjectSection>(() => props.tab.section ?? "overview");
const reports = ref<Report[]>([]);
const versions = ref<ModelVersionSummary[]>([]);
/** Reports with widgets that protected data keeps from loading, by report id. */
const blocked = ref<Record<string, BlockedReport>>({});

const SECTIONS: { value: ProjectSection; label: string; icon: IconName }[] = [
  { value: "overview", label: "Overview", icon: "project" },
  { value: "model", label: "Semantic model", icon: "layers" },
  { value: "knowledge", label: "Knowledge", icon: "book" },
  { value: "conversations", label: "Conversations", icon: "chat" },
  { value: "reports", label: "Reports", icon: "report" },
];

async function loadExtra() {
  if (!project.value) return;
  try {
    [reports.value, versions.value] = await Promise.all([api.projects.reports(project.value.id), api.projects.modelVersions(project.value.id)]);
    blocked.value = await blockedById(project.value.id);
  } catch (e) {
    toast(errorText(e), "danger");
  }
}
watch(
  () => [project.value?.id, project.value?.updatedAt, project.value?.reportCount, section.value, state.protectionVersion],
  () => void loadExtra(),
  { immediate: true },
);
watch(
  () => project.value?.name,
  (name) => {
    if (name) props.tab.title = name;
  },
);

const latestValid = computed(() => versions.value.find((v) => v.valid)?.version ?? null);
const conversations = computed(() => (project.value ? insightsStore(project.value.id).state.sessions.length : 0));

async function newReport() {
  if (!project.value) return;
  try {
    const r = await api.projects.createReport(project.value.id, { title: "Untitled report", widgets: [] });
    await loadProjects();
    openReportTab(r.id, r.projectId, r.spec.title);
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

function widgetSummary(r: Report) {
  const counts = new Map<string, number>();
  for (const w of r.spec.widgets) counts.set(w.type, (counts.get(w.type) ?? 0) + 1);
  const names: Record<string, string> = { kpi: "KPI", chart: "chart", table: "table", text: "text" };
  return [...counts.entries()].map(([k, n]) => `${n} ${names[k]}${n > 1 ? "s" : ""}`).join(" · ") || "No widgets";
}

function when(iso: string) {
  return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function openKnowledge() {
  props.tab.knowledgeId = undefined;
  props.tab.section = "knowledge";
}

function ask(question: string) {
  if (!project.value) return;
  const store = insightsStore(project.value.id);
  store.newSession();
  openProjectTab(project.value.id, "conversations", { sessionId: undefined });
  void store.send(question);
}
</script>

<template>
  <div v-if="!project" class="empty">
    <h2>This project is gone</h2>
  </div>
  <div v-else class="project" :data-color="project.color">
    <header class="project__head">
      <span class="tag-dot project__dot" />
      <div class="project__titles">
        <h1>{{ project.name }}</h1>
        <p v-if="project.description" class="muted">{{ project.description }}</p>
      </div>
      <div class="segmented" role="tablist" aria-label="Project sections">
        <button v-for="s in SECTIONS" :key="s.value" class="segmented__item" type="button" role="tab" :aria-selected="section === s.value" @click="tab.section = s.value">
          <Icon :name="s.icon" :size="13" /> {{ s.label }}
        </button>
      </div>
      <button class="btn btn--ghost btn--sm" type="button" @click="state.projectDialog = { mode: 'edit', project }"><Icon name="pencil" :size="14" /> Edit</button>
      <button class="btn btn--ghost btn--sm" type="button" title="Copy this project with its model, knowledge and reports" @click="duplicateProject(project)"><Icon name="copy" :size="14" /> Duplicate</button>
    </header>

    <div class="project__body">
      <ModelEditor v-if="section === 'model'" v-model:mode="tab.modelMode" :project="project" :focus-version="tab.focusVersion" />
      <KnowledgeView v-else-if="section === 'knowledge'" :project="project" :tab="tab" />
      <ProjectChat v-else-if="section === 'conversations'" :project="project" :tab="tab" />

      <div v-else class="overview scroll">
        <div v-if="section === 'overview'" class="cards">
          <section class="card">
            <header class="card__head">
              <Icon name="plug" :size="14" />
              <h2>Connections</h2>
              <span class="toolbar__spacer" />
              <button class="btn btn--ghost btn--sm" type="button" @click="state.projectDialog = { mode: 'edit', project }">Manage</button>
            </header>
            <p v-if="!project.connections.length" class="muted">No connections yet. Add the databases this project reads from.</p>
            <ul v-else class="conn-list">
              <li v-for="c in project.connections" :key="c.connectionId" :data-color="connectionById(c.connectionId)?.color ?? 'none'">
                <span class="tag-dot" />
                <code class="mono">{{ c.alias }}</code>
                <span class="muted">{{ connectionById(c.connectionId)?.name ?? "missing" }}{{ c.database ? ` / ${c.database}` : "" }}</span>
                <Icon v-if="connectionById(c.connectionId)?.kind === 'azure-storage'" name="cloud" :size="13" class="faint" />
              </li>
            </ul>
          </section>

          <section class="card">
            <header class="card__head">
              <Icon name="layers" :size="14" />
              <h2>Semantic model</h2>
              <span class="toolbar__spacer" />
              <button class="btn btn--ghost btn--sm" type="button" @click="tab.section = 'model'">Open</button>
            </header>
            <p v-if="!versions.length" class="muted">Not defined yet. Describe your entities, measures and metrics so answers follow your definitions.</p>
            <template v-else>
              <p class="stat"><strong class="num">v{{ versions[0]!.version }}</strong> <span class="muted">latest · {{ versions.length }} version{{ versions.length === 1 ? "" : "s" }}</span></p>
              <p v-if="latestValid !== versions[0]!.version" class="small">
                <span class="badge badge--danger">has errors</span> Conversations use {{ latestValid ? `v${latestValid}` : "no model" }}.
              </p>
              <p class="faint small">{{ versions[0]!.message || "No note" }}</p>
            </template>
          </section>

          <section class="card">
            <header class="card__head">
              <Icon name="book" :size="14" />
              <h2>Knowledge</h2>
              <span class="toolbar__spacer" />
              <button class="btn btn--ghost btn--sm" type="button" @click="openKnowledge()">Open</button>
            </header>
            <p v-if="!project.knowledgeCount && !project.knowledgeDrafts" class="muted">
              Nothing yet. Write down the rules, definitions and caveats a new analyst would get wrong, so answers follow them.
            </p>
            <template v-else>
              <p class="stat"><strong class="num">{{ project.knowledgeCount }}</strong> <span class="muted">approved item{{ project.knowledgeCount === 1 ? "" : "s" }}</span></p>
              <p v-if="project.knowledgeDrafts" class="small">
                <span class="badge badge--warning">{{ project.knowledgeDrafts }} to review</span>
                <button class="btn btn--ghost btn--sm" type="button" @click="openKnowledge()">Review</button>
              </p>
            </template>
          </section>

          <section class="card">
            <header class="card__head">
              <Icon name="chat" :size="14" />
              <h2>Ask about the data</h2>
              <span class="toolbar__spacer" />
              <button class="btn btn--ghost btn--sm" type="button" @click="tab.section = 'conversations'">{{ conversations ? `${conversations} conversation${conversations === 1 ? "" : "s"}` : "Open" }}</button>
            </header>
            <div class="asks">
              <button class="ask" type="button" @click="ask('What are the key numbers right now, compared with the previous period?')">What are the key numbers right now?</button>
              <button class="ask" type="button" @click="ask('What changed the most over the last three months, and why?')">What changed the most lately?</button>
              <button class="ask" type="button" @click="ask('Build an overview report with the most important KPIs, a trend chart and a breakdown.')">Build an overview report</button>
            </div>
          </section>
        </div>

        <section class="reports">
          <header class="reports__head">
            <h2>Reports</h2>
            <span class="faint small">Standalone pages whose widgets re-run their queries when opened.</span>
            <span class="toolbar__spacer" />
            <button class="btn btn--sm" type="button" @click="newReport"><Icon name="plus" :size="14" /> New report</button>
          </header>
          <p v-if="!reports.length" class="muted">No reports yet. Ask for one in a conversation (“build me a sales overview”), or start an empty one.</p>
          <div class="report-grid">
            <button v-for="r in reports" :key="r.id" class="report-card" type="button" @click="openReportTab(r.id, r.projectId, r.spec.title)">
              <span class="report-card__icon"><Icon name="chart" :size="16" /></span>
              <strong class="report-card__title">{{ r.spec.title }}</strong>
              <span v-if="blocked[r.id]" class="report-card__blocked"><Icon name="lock" :size="12" /> {{ blockedText(blocked[r.id]!) }}</span>
              <span v-if="r.spec.description" class="report-card__desc muted">{{ r.spec.description }}</span>
              <span class="report-card__meta faint">{{ widgetSummary(r) }}</span>
              <span class="report-card__meta faint">v{{ r.version }} · {{ when(r.updatedAt) }}{{ r.sessionId ? " · from a conversation" : "" }}</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.project {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.project__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
  flex-wrap: wrap;
}
.project__dot {
  width: 10px;
  height: 10px;
}
.project__titles {
  flex: 1;
  min-width: 160px;
}
.project__titles h1 {
  margin: 0;
  font-size: var(--text-lg);
  font-weight: var(--weight-strong);
}
.project__titles p {
  margin: 2px 0 0;
  font-size: var(--text-sm);
}
.project__body {
  flex: 1;
  min-height: 0;
}
.overview {
  height: 100%;
  padding: var(--space-4);
  background: var(--color-canvas);
}
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: var(--space-3);
  margin-bottom: var(--space-5);
}
.card {
  padding: var(--space-3) var(--space-4) var(--space-4);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}
.card__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  color: var(--color-text-muted);
}
.card__head h2 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-md);
  font-weight: var(--weight-strong);
}
.card p {
  margin: 0 0 var(--space-1);
}
.small {
  font-size: var(--text-sm);
}
.stat strong {
  font-size: var(--text-xl);
}
.conn-list {
  display: grid;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
}
.conn-list li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.conn-list .muted {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.asks {
  display: grid;
  gap: var(--space-1);
}
.ask {
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-muted);
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.ask:hover {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}
.report-card__blocked {
  display: flex;
  align-items: baseline;
  gap: 4px;
  color: var(--color-warning);
  font-size: var(--text-sm);
}
.report-card__blocked :deep(svg) {
  flex: none;
  align-self: center;
}
.reports__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}
.reports__head h2 {
  margin: 0;
  font-size: var(--text-lg);
}
.report-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: var(--space-3);
}
.report-card {
  display: grid;
  gap: var(--space-1);
  align-content: start;
  padding: var(--space-4);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--duration-fast) var(--ease), box-shadow var(--duration-fast) var(--ease);
}
.report-card:hover {
  border-color: var(--color-accent);
  box-shadow: var(--shadow-sm);
}
.report-card__icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  margin-bottom: var(--space-1);
  border-radius: var(--radius-md);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}
.report-card__title {
  font-size: var(--text-md);
}
.report-card__desc {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: var(--text-sm);
}
.report-card__meta {
  font-size: var(--text-xs);
}
</style>

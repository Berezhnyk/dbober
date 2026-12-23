<script setup lang="ts">
import { AgentChat, type UiAction } from "@klymbak/vue";
import AgentQueries from "./AgentQueries.vue";
import AiDataNotice from "./AiDataNotice.vue";
import "@klymbak/vue/style.css";
import { computed, ref, watch } from "vue";
import { api, type ConversationMeta, type Project, type ReportQuery } from "../lib/api.ts";
import { insightsStore } from "../lib/insights.ts";
import { isDark, loadProjects, openProjectTab, openReportTab, state, type Tab } from "../lib/state.ts";
import { openProtection, refreshAfterRun } from "../lib/protection.ts";
import Icon from "./Icon.vue";

/** Conversations about a project's data, with the insights assistant. Each project keeps its own list. */
const props = defineProps<{ project: Project; tab: Tab }>();

const store = insightsStore(props.project.id);
const meta = ref<ConversationMeta[]>([]);
const latestValid = ref<number | null>(null);

async function loadMeta() {
  try {
    const [conversations, versions] = await Promise.all([api.projects.conversations(props.project.id), api.projects.modelVersions(props.project.id)]);
    meta.value = conversations;
    latestValid.value = versions.find((v) => v.valid)?.version ?? null;
  } catch {
    /* the list still works without version badges */
  }
}
void loadMeta();
watch(
  () => [store.state.sessions.length, props.project.modelVersion],
  () => void loadMeta(),
);

const sessions = computed(() => store.state.sessions);
const versionOf = (id: string) => meta.value.find((m) => m.sessionId === id)?.modelVersion ?? null;
const openVersion = computed(() => (store.state.sessionId ? versionOf(store.state.sessionId) : null));

// The tab remembers which conversation is open.
watch(
  () => store.state.sessionId,
  (id) => {
    props.tab.sessionId = id ?? undefined;
  },
);
if (props.tab.sessionId && props.tab.sessionId !== store.state.sessionId) void store.openSession(props.tab.sessionId).catch(() => store.newSession());
else if (!props.tab.sessionId && store.state.sessionId) store.newSession();

const context = computed(() =>
  [
    `Project: ${props.project.name} (connections: ${props.project.connections.map((c) => c.alias).join(", ") || "none"}).`,
    props.project.knowledgeCount
      ? `Knowledge: ${props.project.knowledgeCount} approved item(s). Relevant ones are added to each question; call search_knowledge for more.`
      : "Knowledge: none yet.",
    latestValid.value ? `Semantic model: version ${latestValid.value} is current. Call get_semantic_model if you do not have it.` : "The project has no valid semantic model yet.",
  ].join("\n"),
);

refreshAfterRun(store);

function onAction(action: UiAction) {
  const p = (action.payload ?? {}) as { reportId?: string; projectId?: string; version?: number; connectionId?: string; itemId?: string; query?: ReportQuery };
  if (action.event === "open-protection" && p.connectionId) openProtection(p.connectionId);
  else if (action.event === "open-report" && p.reportId) {
    void loadProjects();
    void api.reports
      .get(p.reportId)
      .then(({ report }) => openReportTab(report.id, report.projectId, report.spec.title))
      .catch(() => undefined);
  } else if (action.event === "open-model") {
    void loadProjects();
    openProjectTab(props.project.id, "model", { focusVersion: p.version });
  } else if (action.event === "open-knowledge" && p.itemId) {
    void loadProjects();
    openKnowledge(p.itemId);
  } else if (action.event === "save-verified-query" && p.query) {
    // Opens a draft verified query with this query; the person names it and saves it.
    const question = [...store.state.messages].reverse().find((m) => m.role === "user" && (!m.origin || m.origin === "user"));
    openProjectTab(props.project.id, "knowledge", {
      knowledgeId: "new",
      knowledgePrefill: { kind: "query", title: textOf(question).slice(0, 200), body: "", query: p.query, status: "approved" },
    });
  }
}

function openKnowledge(id: string) {
  openProjectTab(props.project.id, "knowledge", { knowledgeId: id, knowledgePrefill: undefined });
}

function textOf(message: { parts: unknown[] } | undefined): string {
  if (!message) return "";
  return message.parts
    .map((p) => (p && typeof p === "object" && (p as { type?: string }).type === "text" ? String((p as { text?: string }).text ?? "") : ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Answers cite knowledge as [title](#knowledge/<id>); those links open the item instead of navigating. */
function onClick(event: MouseEvent) {
  const a = (event.target as HTMLElement | null)?.closest?.("a[href^='#knowledge/']") as HTMLAnchorElement | null;
  if (!a) return;
  event.preventDefault();
  const id = decodeURIComponent(a.getAttribute("href")!.slice("#knowledge/".length));
  if (id) openKnowledge(id);
}

// A conversation that saved a report or model version updates the sidebar counts.
watch(
  () => store.state.sessions.find((s) => s.id === store.state.sessionId)?.running,
  (running, was) => {
    if (was && !running) void loadProjects();
  },
);

function when(ms: number) {
  const d = new Date(ms);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

async function remove(id: string) {
  if (!confirm("Delete this conversation? Reports it created are kept.")) return;
  await store.deleteSession(id);
}
</script>

<template>
  <div class="chat">
    <aside class="chat__list" aria-label="Conversations">
      <div class="chat__list-head">
        <button class="btn btn--primary btn--sm chat__new" type="button" @click="store.newSession()"><Icon name="plus" :size="14" /> New conversation</button>
      </div>
      <p v-if="!sessions.length" class="faint small chat__empty">No conversations yet. Ask a question to start one.</p>
      <ul class="chat__sessions scroll">
        <li v-for="s in sessions" :key="s.id">
          <div class="session" :class="{ 'session--active': s.id === store.state.sessionId }">
            <button class="session__main" type="button" @click="store.openSession(s.id)">
              <span class="session__title">{{ s.title || "Untitled conversation" }}</span>
              <span class="session__meta faint">
                <span v-if="s.running" class="spinner spinner--xs" aria-label="Running" />
                {{ when(s.updatedAt) }}
                <span v-if="versionOf(s.id)" class="session__model" :title="`Started with semantic model version ${versionOf(s.id)}`">model v{{ versionOf(s.id) }}</span>
              </span>
            </button>
            <button class="btn btn--ghost btn--icon btn--sm session__del" type="button" :aria-label="`Delete ${s.title || 'conversation'}`" @click="remove(s.id)"><Icon name="trash" :size="13" /></button>
          </div>
        </li>
      </ul>
    </aside>

    <section class="chat__main kl-themed" @click="onClick">
      <div v-if="state.info && !state.info.aiConfigured" class="empty">
        <h2>Connect a model</h2>
        <p>
          Conversations need a model. Add an API key for Anthropic, OpenAI or another provider, or start DBober with
          <code>LMSTUDIO_URL</code> or <code>OLLAMA_URL</code> pointing at a local model.
        </p>
        <button class="btn btn--primary btn--sm" type="button" @click="state.aiKeysDialog = true"><Icon name="key" :size="13" /> Add a model key</button>
      </div>
      <template v-else>
        <div v-if="!latestValid" class="notice notice--warning chat__notice">
          <Icon name="layers" />
          <span>This project has no valid semantic model yet, so answers come from the raw schema.</span>
          <button class="btn btn--sm" type="button" @click="openProjectTab(project.id, 'model')">Define the model</button>
        </div>
        <div v-else-if="openVersion && openVersion !== latestValid" class="notice chat__notice">
          <Icon name="history" />
          <span>This conversation started with model v{{ openVersion }}; the current one is v{{ latestValid }}. Start a new conversation to use it.</span>
        </div>
        <AiDataNotice :model="store.currentModel.value" />
        <AgentChat :store="store" :context="context" :theme="isDark ? 'dark' : 'light'" placeholder="Ask about your data, or ask for a report…" @action="onAction" />
        <AgentQueries :store="store" />
      </template>
    </section>
  </div>
</template>

<style scoped>
.chat {
  display: flex;
  height: 100%;
  min-height: 0;
}
.chat__list {
  display: flex;
  flex-direction: column;
  width: 260px;
  flex-shrink: 0;
  border-right: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.chat__list-head {
  padding: var(--space-3);
}
.chat__new {
  width: 100%;
  justify-content: center;
}
.chat__empty {
  margin: 0 var(--space-3);
}
.small {
  font-size: var(--text-sm);
}
.chat__sessions {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 0 var(--space-1) var(--space-3);
  list-style: none;
}
.session {
  display: flex;
  align-items: center;
  border-radius: var(--radius-md);
}
.session:hover {
  background: var(--color-surface-hover);
}
.session--active {
  background: var(--color-surface-selected);
}
.session__main {
  display: grid;
  gap: 2px;
  flex: 1;
  min-width: 0;
  padding: var(--space-2);
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.session__title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session__meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xs);
}
.session__model {
  padding: 0 4px;
  border-radius: var(--radius-sm);
  background: var(--color-surface-sunken);
}
.session__del {
  opacity: 0;
  margin-right: var(--space-1);
}
.session:hover .session__del,
.session__del:focus-visible {
  opacity: 1;
}
.chat__main {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  background: var(--color-surface);
}
.chat__main :deep(.kl-chat) {
  --kl-content-width: 820px;
}
/* Approval cards show the changed lines of a model edit, so keep their indentation. */
.chat__main :deep(.kl-approval__desc) {
  max-height: 320px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.chat__notice {
  margin: var(--space-3) var(--space-3) 0;
  align-items: center;
}
.spinner--xs {
  width: 10px;
  height: 10px;
}
</style>

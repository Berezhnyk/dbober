<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type BlockedReport, type Project, type Report } from "../lib/api.ts";
import { activeTab, duplicateProject, errorText, loadProjects, openProjectTab, openReportTab, state, toast, type ProjectSection } from "../lib/state.ts";
import type { IconName } from "../lib/icons.ts";
import { blockedById, blockedText } from "../lib/protection.ts";
import Icon from "./Icon.vue";

/** The Projects side of the sidebar: each project with its model, conversations and reports. */
const filter = ref("");
const reports = ref<Record<string, Report[]>>({});
const blocked = ref<Record<string, BlockedReport>>({});
const menu = ref<{ x: number; y: number; items: { label: string; icon: IconName; danger?: boolean; run: () => void }[] } | null>(null);

const shown = computed(() => {
  const f = filter.value.trim().toLowerCase();
  return f ? state.projects.filter((p) => p.name.toLowerCase().includes(f) || (reports.value[p.id] ?? []).some((r) => r.spec.title.toLowerCase().includes(f))) : state.projects;
});

const SECTIONS: { section: ProjectSection; label: string; icon: IconName }[] = [
  { section: "model", label: "Semantic model", icon: "layers" },
  { section: "knowledge", label: "Knowledge", icon: "book" },
  { section: "conversations", label: "Conversations", icon: "chat" },
];

const isOpen = (p: Project) => state.expanded.has(`p:${p.id}`);

async function loadReports(id: string) {
  try {
    reports.value[id] = await api.projects.reports(id);
    Object.assign(blocked.value, Object.fromEntries(reports.value[id].map((r) => [r.id, undefined])), await blockedById(id));
  } catch {
    reports.value[id] = [];
  }
}

function toggle(p: Project) {
  const key = `p:${p.id}`;
  if (state.expanded.has(key)) state.expanded.delete(key);
  else {
    state.expanded.add(key);
    void loadReports(p.id);
  }
}

// Keep report lists fresh when projects change (a conversation saved a report, etc.).
watch(
  () => state.projects.map((p) => `${p.id}:${p.reportCount}:${p.updatedAt}`).join() + state.protectionVersion,
  () => {
    for (const p of state.projects) if (isOpen(p)) void loadReports(p.id);
  },
  { immediate: true },
);

function isActive(p: Project, section?: ProjectSection, reportId?: string) {
  const t = activeTab.value;
  if (!t || t.projectId !== p.id) return false;
  if (reportId) return t.kind === "report" && t.reportId === reportId;
  return t.kind === "project" && (section ? t.section === section : true);
}

function openMenu(event: MouseEvent, items: NonNullable<typeof menu.value>["items"]) {
  event.preventDefault();
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  menu.value = { x: event.type === "contextmenu" ? event.clientX : rect.right - 180, y: event.type === "contextmenu" ? event.clientY : rect.bottom + 2, items };
}

function projectMenu(event: MouseEvent, p: Project) {
  openMenu(event, [
    { label: "Open", icon: "project", run: () => openProjectTab(p.id) },
    { label: "Edit project", icon: "pencil", run: () => (state.projectDialog = { mode: "edit", project: p }) },
    { label: "New conversation", icon: "chat", run: () => openProjectTab(p.id, "conversations", { sessionId: undefined }) },
    { label: "Duplicate project", icon: "copy", run: () => duplicateProject(p) },
    { label: "Delete project", icon: "trash", danger: true, run: () => remove(p) },
  ]);
}

async function remove(p: Project) {
  if (!confirm(`Delete the project "${p.name}" with its semantic model versions and ${p.reportCount} report(s)? Its connections are kept.`)) return;
  try {
    await api.projects.remove(p.id);
    await loadProjects();
    toast(`Deleted the project "${p.name}".`, "success");
  } catch (e) {
    toast(errorText(e), "danger");
  }
}
</script>

<template>
  <nav class="tree" aria-label="Projects">
    <div class="tree__head">
      <span class="tree__title">Projects</span>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" title="New project" aria-label="New project" @click="state.projectDialog = { mode: 'create' }">
        <Icon name="plus" />
      </button>
    </div>
    <div class="tree__filter">
      <Icon name="search" :size="14" class="faint" />
      <input v-model="filter" class="tree__filter-input" placeholder="Filter" aria-label="Filter projects and reports" />
    </div>

    <div class="tree__body scroll" role="tree">
      <div v-if="state.projectsLoaded && state.projects.length === 0" class="tree__empty">
        <p>A project groups connections, describes what the data means in a semantic model, and turns questions into reports.</p>
        <button class="btn btn--primary btn--sm" type="button" @click="state.projectDialog = { mode: 'create' }"><Icon name="plus" :size="14" /> New project</button>
      </div>

      <ul class="tree__list" role="group">
        <li v-for="p in shown" :key="p.id" role="treeitem" :aria-expanded="isOpen(p)">
          <div class="node node--project" :class="{ 'node--active': isActive(p, 'overview') }" :data-color="p.color" @contextmenu="projectMenu($event, p)">
            <button class="node__chevron-btn" type="button" :aria-label="isOpen(p) ? 'Collapse' : 'Expand'" @click="toggle(p)">
              <Icon :name="isOpen(p) ? 'chevronDown' : 'chevronRight'" :size="12" />
            </button>
            <button class="node__main" type="button" @click="openProjectTab(p.id)" @dblclick="toggle(p)">
              <span class="tag-dot" />
              <span class="node__name">{{ p.name }}</span>
              <span class="node__meta">{{ p.connections.length }} conn</span>
            </button>
            <button class="node__more btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Actions for ${p.name}`" @click="projectMenu($event, p)">
              <Icon name="more" />
            </button>
          </div>
          <ul v-if="isOpen(p)" class="tree__list" role="group">
            <li v-for="s in SECTIONS" :key="s.section" role="treeitem">
              <div class="node node--child" :class="{ 'node--active': isActive(p, s.section) }">
                <button class="node__main" type="button" @click="openProjectTab(p.id, s.section)">
                  <Icon :name="s.icon" :size="14" class="node__icon" />
                  <span class="node__name">{{ s.label }}</span>
                  <span v-if="s.section === 'model'" class="node__meta">{{ p.modelVersion ? `v${p.modelVersion}` : "none" }}</span>
                  <span v-if="s.section === 'knowledge'" class="node__meta">
                    <span v-if="p.knowledgeDrafts" class="badge badge--warning" :title="`${p.knowledgeDrafts} draft(s) to review`">{{ p.knowledgeDrafts }}</span>
                    {{ p.knowledgeCount }}
                  </span>
                </button>
              </div>
            </li>
            <li role="treeitem" :aria-expanded="true">
              <div class="node node--child" :class="{ 'node--active': isActive(p, 'reports') }">
                <button class="node__main" type="button" @click="openProjectTab(p.id, 'reports')">
                  <Icon name="report" :size="14" class="node__icon" />
                  <span class="node__name">Reports</span>
                  <span class="node__meta">{{ p.reportCount }}</span>
                </button>
              </div>
              <ul class="tree__list" role="group">
                <li v-for="r in reports[p.id] ?? []" :key="r.id" role="treeitem">
                  <div class="node node--deep" :class="{ 'node--active': isActive(p, undefined, r.id) }">
                    <button class="node__main" type="button" :title="r.spec.description || r.spec.title" @click="openReportTab(r.id, p.id, r.spec.title)">
                      <Icon name="chart" :size="13" class="node__icon node__icon--report" />
                      <span class="node__name">{{ r.spec.title }}</span>
                      <Icon v-if="blocked[r.id]" name="lock" :size="12" class="node__blocked" :label="blockedText(blocked[r.id]!)" />
                    </button>
                  </div>
                </li>
              </ul>
            </li>
          </ul>
        </li>
      </ul>
    </div>

    <Teleport to="body">
      <div v-if="menu" class="ctx-backdrop" @mousedown="menu = null" @contextmenu.prevent="menu = null">
        <div class="ctx-menu" role="menu" :style="{ left: `${menu.x}px`, top: `${menu.y}px` }" @mousedown.stop>
          <button
            v-for="item in menu.items"
            :key="item.label"
            class="ctx-menu__item"
            :class="{ 'ctx-menu__item--danger': item.danger }"
            role="menuitem"
            type="button"
            @click="
              item.run();
              menu = null;
            "
          >
            <Icon :name="item.icon" :size="14" /> {{ item.label }}
          </button>
        </div>
      </div>
    </Teleport>
  </nav>
</template>

<style scoped>
.tree {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.tree__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2) var(--space-2) var(--space-1) var(--space-3);
}
.tree__title {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.tree__filter {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: 0 var(--space-2) var(--space-2);
  padding: 0 var(--space-2);
  height: var(--control-height-sm);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}
.tree__filter:focus-within {
  border-color: var(--color-accent);
}
.tree__filter-input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  font-size: var(--text-sm);
  outline: none;
}
.tree__body {
  flex: 1;
  min-height: 0;
  padding-bottom: var(--space-3);
}
.tree__empty {
  display: grid;
  gap: var(--space-2);
  justify-items: start;
  margin: var(--space-2) var(--space-3);
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}
.tree__empty p {
  margin: 0;
}
.tree__list {
  margin: 0;
  padding: 0;
  list-style: none;
}
.node {
  display: flex;
  align-items: center;
  height: var(--row-height);
  padding-right: var(--space-1);
  border-radius: var(--radius-sm);
  margin: 0 var(--space-1);
}
.node:hover {
  background: var(--color-surface-hover);
}
.node--active {
  background: var(--color-surface-selected);
}
.node__chevron-btn {
  display: grid;
  place-items: center;
  width: 20px;
  height: 100%;
  margin-left: var(--space-1);
  border: 0;
  background: none;
  color: var(--color-text-faint);
  cursor: pointer;
}
.node__main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 var(--space-1) 0 var(--space-1);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.node--child .node__main {
  padding-left: 28px;
}
.node--deep .node__main {
  padding-left: 48px;
}
.node__icon {
  color: var(--color-text-muted);
}
.node__icon--report {
  color: var(--color-accent);
}
.node__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.node--project .node__name {
  font-weight: var(--weight-strong);
}
.node__blocked {
  flex: none;
  color: var(--color-warning);
}
.node__meta {
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}
.node__more {
  opacity: 0;
}
.node:hover .node__more,
.node__more:focus-visible {
  opacity: 1;
}
</style>

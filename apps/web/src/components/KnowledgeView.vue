<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type KnowledgeItem, type KnowledgeKind, type Project } from "../lib/api.ts";
import { readModel, type EntityInfo } from "../lib/concepts.ts";
import type { IconName } from "../lib/icons.ts";
import { connectionById, errorText, loadProjects, toast, type Tab } from "../lib/state.ts";
import Icon from "./Icon.vue";
import KnowledgeItemPanel from "./KnowledgeItemPanel.vue";

/**
 * The project's knowledge: rules, definitions, caveats, verified queries and notes that conversations
 * and reports rely on. Drafts (mostly proposed by the assistant) wait in a review inbox at the top.
 */
const props = defineProps<{ project: Project; tab: Tab }>();

type Row = KnowledgeItem & { snippet?: string };
const items = ref<Row[]>([]);
const drafts = ref<Row[]>([]);
const loading = ref(false);
const q = ref("");
const kind = ref<KnowledgeKind | "">("");
const status = ref<"approved" | "archived">("approved");
const tag = ref("");
const concept = ref("");
const concepts = ref<{ name: string; label: string }[]>([]);
const entities = ref<EntityInfo[]>([]);

const KINDS: { value: KnowledgeKind | ""; label: string; icon: IconName }[] = [
  { value: "", label: "All", icon: "book" },
  { value: "rule", label: "Rules", icon: "check" },
  { value: "definition", label: "Definitions", icon: "key" },
  { value: "caveat", label: "Caveats", icon: "alert" },
  { value: "query", label: "Verified queries", icon: "verified" },
  { value: "note", label: "Notes", icon: "file" },
];
const KIND_LABEL: Record<KnowledgeKind, string> = { rule: "Rule", definition: "Definition", caveat: "Caveat", query: "Verified query", note: "Note" };
const KIND_ICON: Record<KnowledgeKind, IconName> = { rule: "check", definition: "key", caveat: "alert", query: "verified", note: "file" };

async function loadModel() {
  try {
    const versions = await api.projects.modelVersions(props.project.id);
    const valid = versions.find((v) => v.valid);
    if (!valid) return;
    const model = await api.projects.model(props.project.id, valid.version);
    const azure = props.project.connections.filter((c) => connectionById(c.connectionId)?.kind === "azure-storage").map((c) => c.alias);
    const read = readModel(model?.yaml ?? "", azure);
    concepts.value = read.concepts.map((c) => ({ name: c.name, label: c.label || c.name }));
    entities.value = read.entities;
  } catch {
    /* pickers stay empty */
  }
}

let seq = 0;
async function load() {
  const mine = ++seq;
  loading.value = true;
  try {
    const [list, inbox] = await Promise.all([
      api.knowledge.list(props.project.id, { q: q.value.trim(), kind: kind.value, status: q.value.trim() ? "" : status.value }),
      api.knowledge.list(props.project.id, { status: "draft" }),
    ]);
    if (mine !== seq) return;
    items.value = q.value.trim() ? list.filter((i) => i.status === status.value && (!kind.value || i.kind === kind.value)) : list;
    drafts.value = inbox;
  } catch (e) {
    toast(errorText(e), "danger");
  } finally {
    if (mine === seq) loading.value = false;
  }
}
let timer: ReturnType<typeof setTimeout> | undefined;
watch(q, () => {
  clearTimeout(timer);
  timer = setTimeout(() => void load(), 200);
});
watch([kind, status], () => void load());
watch(
  () => props.project.modelVersion,
  () => void loadModel(),
);
// Items added or approved elsewhere, such as in a conversation or by an MCP client.
watch(
  () => [props.project.knowledgeCount, props.project.knowledgeDrafts],
  () => void load(),
);
void load();
void loadModel();

const allTags = computed(() => [...new Set(items.value.flatMap((i) => i.tags))].sort());
const usedConcepts = computed(() => concepts.value.filter((c) => items.value.some((i) => i.concepts.includes(c.name))));
const shown = computed(() => items.value.filter((i) => (!tag.value || i.tags.includes(tag.value)) && (!concept.value || i.concepts.includes(concept.value))));
const conceptLabel = (name: string) => concepts.value.find((c) => c.name === name)?.label ?? name;

const open = computed(() => props.tab.knowledgeId ?? null);
function select(id: string | null) {
  props.tab.knowledgeId = id ?? undefined;
  if (id !== "new") props.tab.knowledgePrefill = undefined;
}
function startNew() {
  props.tab.knowledgePrefill = { kind: kind.value || "rule" };
  props.tab.knowledgeId = "new";
}

async function onSaved(item: KnowledgeItem) {
  if (open.value === "new") select(item.id);
  await load();
  void loadProjects();
}
async function onRemoved() {
  select(null);
  await load();
  void loadProjects();
}

function excerpt(row: Row) {
  if (row.snippet) return row.snippet;
  const text = row.body
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*`]|^#+\s*|^>\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** Search snippets mark matches with \u0001…\u0002; show them as <mark> without trusting anything else. */
function highlighted(text: string) {
  const esc = text.replace(/[*`]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return esc.replace(/\u0001([^\u0002]*)\u0002/g, "<mark>$1</mark>");
}
</script>

<template>
  <div class="kv" :class="{ 'kv--open': open }">
    <section class="kv__list">
      <header class="kv__toolbar">
        <label class="search">
          <Icon name="search" :size="13" />
          <input v-model="q" class="input input--sm" type="search" placeholder="Search knowledge" aria-label="Search knowledge" />
        </label>
        <select v-model="status" class="select select--sm" aria-label="Status">
          <option value="approved">Approved</option>
          <option value="archived">Archived</option>
        </select>
        <button class="btn btn--primary btn--sm" type="button" @click="startNew"><Icon name="plus" :size="13" /> New</button>
      </header>
      <div class="kv__kinds segmented" role="tablist" aria-label="Kind">
        <button v-for="k in KINDS" :key="k.value" class="segmented__item" type="button" role="tab" :aria-selected="kind === k.value" @click="kind = k.value">
          <Icon :name="k.icon" :size="12" /> {{ k.label }}
        </button>
      </div>
      <div v-if="allTags.length || usedConcepts.length" class="kv__filters">
        <select v-if="usedConcepts.length" v-model="concept" class="select select--sm" aria-label="Concept">
          <option value="">Any concept</option>
          <option v-for="c in usedConcepts" :key="c.name" :value="c.name">{{ c.label }}</option>
        </select>
        <select v-if="allTags.length" v-model="tag" class="select select--sm" aria-label="Tag">
          <option value="">Any tag</option>
          <option v-for="t in allTags" :key="t" :value="t">#{{ t }}</option>
        </select>
      </div>

      <div class="kv__scroll scroll">
        <section v-if="drafts.length" class="inbox" aria-label="Waiting for review">
          <h3><Icon name="sparkles" :size="13" /> Waiting for review <span class="badge badge--warning">{{ drafts.length }}</span></h3>
          <p class="faint small">Drafts don't reach conversations or reports until someone approves them.</p>
          <ul class="rows">
            <li v-for="d in drafts" :key="d.id">
              <button class="row" :class="{ 'row--on': open === d.id }" type="button" @click="select(d.id)">
                <span class="row__kind"><Icon :name="KIND_ICON[d.kind]" :size="12" /> {{ KIND_LABEL[d.kind] }}</span>
                <strong class="row__title">{{ d.title }}</strong>
                <span class="row__meta faint">{{ d.author === "assistant" ? "From a conversation" : "Draft" }}</span>
              </button>
            </li>
          </ul>
        </section>

        <p v-if="loading && !items.length" class="faint small pad"><span class="spinner" /> Loading…</p>
        <div v-else-if="!shown.length" class="empty-list">
          <template v-if="q || kind || tag || concept || status === 'archived'">
            <p class="muted">Nothing matches.</p>
          </template>
          <template v-else>
            <h3>Teach DBober how your team reads the data</h3>
            <p class="muted">Conversations and reports follow what you write here. Start with what a new analyst would get wrong:</p>
            <ul class="muted">
              <li><strong>Rules</strong> that always apply, like "revenue excludes cancelled orders".</li>
              <li><strong>Definitions</strong> of terms, like "an active customer ordered in the last 90 days".</li>
              <li><strong>Caveats</strong> about gaps, like "orders before March 2024 have no region".</li>
              <li><strong>Verified queries</strong> for questions that come up often.</li>
            </ul>
            <button class="btn btn--sm" type="button" @click="startNew"><Icon name="plus" :size="13" /> Add the first item</button>
          </template>
        </div>
        <ul v-else class="rows">
          <li v-for="i in shown" :key="i.id">
            <button class="row" :class="{ 'row--on': open === i.id }" type="button" @click="select(i.id)">
              <span class="row__kind" :data-kind="i.kind">
                <Icon :name="KIND_ICON[i.kind]" :size="12" /> {{ KIND_LABEL[i.kind] }}
                <Icon v-if="i.pinned" name="pin" :size="12" class="row__pin" aria-label="Pinned" />
              </span>
              <strong class="row__title">{{ i.title }}</strong>
              <!-- eslint-disable-next-line vue/no-v-html -- highlighted() escapes the text and only adds <mark> -->
              <span v-if="excerpt(i)" class="row__body muted" v-html="highlighted(excerpt(i))" />
              <span v-if="i.concepts.length || i.tags.length || i.author === 'assistant'" class="row__chips">
                <span v-for="c in i.concepts" :key="c" class="mini">{{ conceptLabel(c) }}</span>
                <span v-for="t in i.tags" :key="t" class="mini mini--tag">#{{ t }}</span>
                <span v-if="i.author === 'assistant'" class="mini mini--ai" title="Proposed by the assistant"><Icon name="sparkles" :size="10" /> assistant</span>
              </span>
            </button>
          </li>
        </ul>
      </div>
    </section>

    <KnowledgeItemPanel
      v-if="open"
      class="kv__panel"
      :project="project"
      :item-id="open"
      :prefill="open === 'new' ? tab.knowledgePrefill : null"
      :concepts="concepts"
      :entities="entities"
      @close="select(null)"
      @saved="onSaved"
      @removed="onRemoved"
    />
    <div v-else class="kv__placeholder">
      <Icon name="book" :size="28" class="faint" />
      <p class="muted">Pick an item to read or edit it.</p>
      <p class="faint small">Approved items reach conversations through search, or every time when pinned. Reports show the rules and caveats they rely on.</p>
    </div>
  </div>
</template>

<style scoped>
.kv {
  display: grid;
  grid-template-columns: minmax(320px, 440px) 1fr;
  height: 100%;
  min-height: 0;
}
.kv__list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.kv__toolbar {
  display: flex;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-3) var(--space-2);
}
.search {
  position: relative;
  flex: 1;
  min-width: 0;
}
.kv__toolbar .select {
  width: auto;
  flex: none;
}
.search :deep(svg) {
  position: absolute;
  top: 50%;
  left: 8px;
  color: var(--color-text-faint);
  transform: translateY(-50%);
}
.search input {
  width: 100%;
  padding-left: 26px;
}
.kv__kinds {
  flex-wrap: wrap;
  margin: 0 var(--space-3) var(--space-2);
}
.kv__filters {
  display: flex;
  gap: var(--space-2);
  padding: 0 var(--space-3) var(--space-2);
}
.kv__scroll {
  flex: 1;
  min-height: 0;
  padding: 0 var(--space-2) var(--space-3);
}
.inbox {
  margin: 0 var(--space-1) var(--space-3);
  padding: var(--space-2) var(--space-2) var(--space-1);
  border: var(--border-width) solid var(--color-border);
  border-left: 3px solid var(--color-warning);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}
.inbox h3 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0 var(--space-1);
  font-size: var(--text-sm);
}
.inbox p {
  margin: 2px var(--space-1) var(--space-2);
}
.rows {
  display: grid;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.row {
  display: grid;
  gap: 2px;
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid transparent;
  border-radius: var(--radius-md);
  background: none;
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.row:hover {
  background: var(--color-surface-hover);
}
.row--on {
  border-color: var(--color-border);
  background: var(--color-surface);
  box-shadow: var(--shadow-sm);
}
.row__kind {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.row__pin {
  margin-left: auto;
  color: var(--color-accent);
}
.row__title {
  font-size: var(--text-md);
}
.row__body {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  font-size: var(--text-sm);
}
.row__body :deep(mark) {
  border-radius: 2px;
  background: var(--color-accent-soft);
  color: inherit;
}
.row__meta {
  font-size: var(--text-xs);
}
.row__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}
.mini {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  background: var(--color-surface-sunken);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}
.mini--tag {
  background: none;
  padding: 0 2px;
}
.mini--ai {
  background: var(--color-accent-soft);
}
.empty-list {
  padding: var(--space-3);
}
.empty-list h3 {
  margin: 0 0 var(--space-2);
  font-size: var(--text-md);
}
.empty-list ul {
  margin: 0 0 var(--space-3);
  padding-left: 1.2em;
  font-size: var(--text-sm);
}
.empty-list li {
  margin-bottom: 4px;
}
.kv__panel {
  min-width: 0;
}
.kv__placeholder {
  display: grid;
  place-content: center;
  justify-items: center;
  gap: var(--space-1);
  padding: var(--space-5);
  text-align: center;
}
.kv__placeholder p {
  max-width: 380px;
  margin: 0;
}
.small {
  font-size: var(--text-sm);
}
.pad {
  padding: var(--space-3);
}
@media (max-width: 900px) {
  .kv {
    grid-template-columns: 1fr;
  }
  .kv--open .kv__list,
  .kv__placeholder {
    display: none;
  }
}
</style>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type KnowledgeInput, type KnowledgeItem, type KnowledgeKind, type KnowledgeRevision, type Project } from "../lib/api.ts";
import type { EntityInfo } from "../lib/concepts.ts";
import { renderMarkdown } from "../lib/format.ts";
import { errorText, openReportTab, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import QueryForm from "./QueryForm.vue";

/**
 * One knowledge item: what it says, what it is about (concepts, entities, tags), how it is used
 * (pinned, a rule's check, a verified query), and its history. New items start from `prefill`.
 */
const props = defineProps<{
  project: Project;
  itemId: string;
  prefill?: Partial<KnowledgeInput> | null;
  concepts: { name: string; label: string }[];
  entities: EntityInfo[];
}>();
const emit = defineEmits<{ close: []; saved: [item: KnowledgeItem]; removed: [id: string] }>();

interface KindInfo {
  value: KnowledgeKind;
  label: string;
  help: string;
}
const KINDS: KindInfo[] = [
  { value: "rule", label: "Rule", help: "Something every answer must follow, like a filter that is always applied." },
  { value: "definition", label: "Definition", help: "What a business term means in this data." },
  { value: "caveat", label: "Caveat", help: "A known gap or quirk in the data that answers should mention." },
  { value: "query", label: "Verified query", help: "A query the team checked, for a question that comes up often." },
  { value: "note", label: "Note", help: "Background that helps, found by search when it is relevant." },
];

const isNew = computed(() => props.itemId === "new");
const item = ref<KnowledgeItem | null>(null);
const revisions = ref<KnowledgeRevision[]>([]);
const citedBy = ref<{ id: string; title: string }[]>([]);
const loading = ref(false);
const saving = ref(false);
const error = ref<string | null>(null);
const preview = ref(false);
const note = ref("");
const form = ref<InstanceType<typeof QueryForm>>();

interface Draft {
  kind: KnowledgeKind;
  title: string;
  body: string;
  tags: string;
  concepts: string[];
  entities: string[];
  pinned: boolean;
  enforceOn: string[];
  enforceContains: string;
  enforceWhen: string;
  query: KnowledgeInput["query"] | null;
  params: NonNullable<KnowledgeInput["params"]>;
}
const draft = ref<Draft>(blank());
const formKey = ref(0);

function blank(from: Partial<KnowledgeInput> = {}): Draft {
  return {
    kind: from.kind ?? "rule",
    title: from.title ?? "",
    body: from.body ?? "",
    tags: (from.tags ?? []).join(", "),
    concepts: [...(from.concepts ?? [])],
    entities: [...(from.entities ?? [])],
    pinned: from.pinned ?? false,
    enforceOn: [...(from.enforce?.entities ?? [])],
    enforceContains: from.enforce?.contains ?? "",
    enforceWhen: from.enforce?.when ?? "",
    query: from.query ?? null,
    params: [...(from.params ?? [])],
  };
}

async function load() {
  error.value = null;
  note.value = "";
  preview.value = false;
  if (isNew.value) {
    item.value = null;
    revisions.value = [];
    citedBy.value = [];
    draft.value = blank(props.prefill ?? {});
    formKey.value++;
    return;
  }
  loading.value = true;
  try {
    const res = await api.knowledge.get(props.project.id, props.itemId);
    item.value = res.item;
    revisions.value = res.revisions;
    citedBy.value = res.citedBy;
    draft.value = blank(res.item);
    preview.value = Boolean(res.item.body);
    formKey.value++;
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}
watch(() => [props.itemId, props.prefill], () => void load(), { immediate: true });

const kindInfo = computed(() => KINDS.find((k) => k.value === draft.value.kind)!);
const canPin = computed(() => draft.value.kind !== "query");
const rendered = computed(() => renderMarkdown(draft.value.body || "_Nothing written yet._"));
const sqlEntities = computed(() => props.entities);

function toggle(list: string[], value: string) {
  const i = list.indexOf(value);
  if (i >= 0) list.splice(i, 1);
  else list.push(value);
}

function input(status?: KnowledgeInput["status"]): KnowledgeInput | null {
  const d = draft.value;
  const out: KnowledgeInput = {
    kind: d.kind,
    title: d.title.trim(),
    body: d.body,
    tags: d.tags.split(",").map((t) => t.trim()).filter(Boolean),
    concepts: d.concepts,
    entities: d.entities,
    pinned: canPin.value && d.pinned,
    ...(status ? { status } : {}),
  };
  if (d.kind === "rule" && (d.enforceContains.trim() || d.enforceOn.length)) out.enforce = { entities: d.enforceOn, contains: d.enforceContains.trim(), ...(d.enforceWhen.trim() ? { when: d.enforceWhen.trim() } : {}) };
  if (d.kind === "query") {
    const problem = form.value?.problem();
    if (!form.value || problem) {
      error.value = problem ?? "Write the query.";
      return null;
    }
    out.query = form.value.build();
    if (d.params.length) out.params = d.params;
  }
  return out;
}

async function save(status?: KnowledgeInput["status"]) {
  error.value = null;
  if (!draft.value.title.trim()) {
    error.value = "Give it a title, such as the question it answers or the rule in a few words.";
    return;
  }
  const body = input(status);
  if (!body) return;
  saving.value = true;
  try {
    const saved = isNew.value
      ? await api.knowledge.create(props.project.id, { ...body, status: status ?? props.prefill?.status ?? "approved" })
      : await api.knowledge.update(props.project.id, props.itemId, { ...body, note: note.value.trim() || undefined });
    toast(isNew.value ? `Added "${saved.title}"` : status === "approved" ? `Approved "${saved.title}"` : status === "archived" ? `Archived "${saved.title}"` : "Saved", "success");
    emit("saved", saved);
    if (!isNew.value) await load();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    saving.value = false;
  }
}

async function remove() {
  if (!item.value || !confirm(`Delete "${item.value.title}"? Its history goes too. Archive it instead to keep the history.`)) return;
  try {
    await api.knowledge.remove(props.project.id, item.value.id);
    emit("removed", item.value.id);
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

function when(iso: string) {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
</script>

<template>
  <aside class="kip" :aria-label="isNew ? 'New knowledge item' : 'Knowledge item'">
    <header class="kip__head">
      <h2>{{ isNew ? "New knowledge" : item?.title ?? "Knowledge" }}</h2>
      <span v-if="item?.status === 'draft'" class="badge badge--warning">Draft</span>
      <span v-else-if="item?.status === 'archived'" class="badge">Archived</span>
      <span v-if="item?.author === 'assistant'" class="badge badge--accent" title="Proposed by the assistant in a conversation"><Icon name="sparkles" :size="11" /> Assistant</span>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close" @click="emit('close')"><Icon name="x" :size="14" /></button>
    </header>

    <div v-if="loading" class="kip__body"><span class="spinner" /></div>
    <form v-else class="kip__body scroll" @submit.prevent="save()">
      <div v-if="item?.status === 'draft'" class="notice notice--warning">
        <Icon name="alert" />
        <span>Drafts don't reach conversations or reports. Check it, then approve it.</span>
      </div>

      <fieldset class="field">
        <legend>Kind</legend>
        <div class="kinds" role="radiogroup" aria-label="Kind">
          <label v-for="k in KINDS" :key="k.value" class="kind" :class="{ 'kind--on': draft.kind === k.value }">
            <input v-model="draft.kind" type="radio" name="kind" :value="k.value" class="sr-only" />
            {{ k.label }}
          </label>
        </div>
        <small class="faint">{{ kindInfo.help }}</small>
      </fieldset>

      <label class="field">
        <span>{{ draft.kind === "query" ? "Question it answers" : "Title" }}</span>
        <input v-model="draft.title" class="input" maxlength="200" :placeholder="draft.kind === 'query' ? 'Monthly revenue' : draft.kind === 'rule' ? 'Revenue excludes cancelled orders' : 'Active customer'" required />
      </label>

      <div class="field">
        <div class="field__row">
          <span>{{ draft.kind === "query" ? "When to use it" : "Details" }} <span class="faint">(Markdown)</span></span>
          <span class="toolbar__spacer" />
          <div class="segmented" role="tablist" aria-label="Details view">
            <button class="segmented__item" type="button" role="tab" :aria-selected="!preview" @click="preview = false">Write</button>
            <button class="segmented__item" type="button" role="tab" :aria-selected="preview" @click="preview = true">Preview</button>
          </div>
        </div>
        <!-- eslint-disable-next-line vue/no-v-html -- renderMarkdown escapes everything it does not produce itself -->
        <div v-if="preview" class="md" @dblclick="preview = false" v-html="rendered" />
        <textarea v-else v-model="draft.body" class="textarea" rows="6" placeholder="Explain it the way you would to a new analyst. Mention the columns and values involved." />
      </div>

      <fieldset v-if="draft.kind === 'query'" class="field group">
        <legend>Query</legend>
        <QueryForm :key="formKey" ref="form" :project="project" :params="draft.params" :initial="draft.query" />
      </fieldset>

      <fieldset v-if="draft.kind === 'rule'" class="field group">
        <legend>Check queries <span class="faint">(optional)</span></legend>
        <small class="faint">When a query reads these entities but doesn't contain the text, the assistant gets a warning and fixes the query.</small>
        <div class="chips">
          <button v-for="e in sqlEntities" :key="e.name" type="button" class="chip" :aria-pressed="draft.enforceOn.includes(e.name)" @click="toggle(draft.enforceOn, e.name)">
            <Icon :name="e.source === 'azure' ? 'cloud' : 'table'" :size="11" /> {{ e.name }}
          </button>
          <span v-if="!sqlEntities.length" class="faint small">Define entities in the semantic model first.</span>
        </div>
        <label class="field">
          <span>Only when the query uses <span class="faint">(optional)</span></span>
          <input v-model="draft.enforceWhen" class="input input--sm mono" placeholder="total" />
        </label>
        <label class="field">
          <span>Query must contain</span>
          <input v-model="draft.enforceContains" class="input input--sm mono" placeholder="status not in ('cancelled', 'refunded')" />
        </label>
      </fieldset>

      <div class="field">
        <span>Concepts</span>
        <div class="chips">
          <button v-for="c in concepts" :key="c.name" type="button" class="chip" :aria-pressed="draft.concepts.includes(c.name)" @click="toggle(draft.concepts, c.name)">{{ c.label }}</button>
          <span v-if="!concepts.length" class="faint small">No concepts in the model yet. Add them under Semantic model, Concepts.</span>
        </div>
      </div>
      <div class="field">
        <span>Entities</span>
        <div class="chips">
          <button v-for="e in entities" :key="e.name" type="button" class="chip" :aria-pressed="draft.entities.includes(e.name)" @click="toggle(draft.entities, e.name)">
            <Icon :name="e.source === 'azure' ? 'cloud' : 'table'" :size="11" /> {{ e.name }}
          </button>
        </div>
      </div>
      <label class="field">
        <span>Tags <span class="faint">(comma separated)</span></span>
        <input v-model="draft.tags" class="input input--sm" placeholder="finance, orders" />
      </label>
      <label v-if="canPin" class="check">
        <input v-model="draft.pinned" type="checkbox" />
        <span><Icon name="pin" :size="12" /> Pin: include in every conversation, not only when search finds it</span>
      </label>

      <label v-if="!isNew" class="field">
        <span>What changed <span class="faint">(optional, kept in the history)</span></span>
        <input v-model="note" class="input input--sm" placeholder="Also exclude test orders" />
      </label>

      <div v-if="error" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>

      <div class="kip__actions">
        <button v-if="item?.status === 'draft'" class="btn btn--primary btn--sm" type="button" :disabled="saving" @click="save('approved')"><Icon name="check" :size="13" /> Approve</button>
        <button class="btn btn--sm" :class="{ 'btn--primary': item?.status !== 'draft' }" type="submit" :disabled="saving">
          <span v-if="saving" class="spinner" /> {{ isNew ? (prefill?.status === "draft" ? "Save draft" : "Add") : "Save" }}
        </button>
        <span class="toolbar__spacer" />
        <button v-if="item && item.status !== 'archived'" class="btn btn--ghost btn--sm" type="button" :disabled="saving" @click="save('archived')">Archive</button>
        <button v-if="item?.status === 'archived'" class="btn btn--ghost btn--sm" type="button" :disabled="saving" @click="save('approved')">Restore</button>
        <button v-if="item" class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Delete" @click="remove"><Icon name="trash" :size="13" /></button>
      </div>

      <section v-if="citedBy.length" class="kip__section">
        <h3>Used by</h3>
        <ul class="plain">
          <li v-for="r in citedBy" :key="r.id">
            <button class="link" type="button" @click="openReportTab(r.id, project.id, r.title)"><Icon name="report" :size="12" /> {{ r.title }}</button>
          </li>
        </ul>
      </section>

      <section v-if="revisions.length" class="kip__section">
        <h3>History</h3>
        <ol class="plain history">
          <li v-for="r in revisions" :key="r.revision">
            <span class="mono faint">r{{ r.revision }}</span>
            <span>{{ r.note || (r.revision === 1 ? "Created" : "Edited") }}</span>
            <span class="faint">{{ when(r.changedAt) }}</span>
          </li>
        </ol>
      </section>
    </form>
  </aside>
</template>

<style scoped>
.kip {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--color-surface);
}
.kip__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-bottom: var(--border-width) solid var(--color-border);
}
.kip__head h2 {
  margin: 0;
  overflow: hidden;
  font-size: var(--text-md);
  font-weight: var(--weight-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kip__body {
  display: grid;
  align-content: start;
  gap: var(--space-3);
  flex: 1;
  min-height: 0;
  padding: var(--space-4);
}
.field {
  display: grid;
  gap: var(--space-1);
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
  font-size: var(--text-sm);
  color: var(--color-text-muted);
}
.field legend {
  margin-bottom: var(--space-1);
  padding: 0;
}
.field__row {
  display: flex;
  align-items: center;
}
.group {
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-muted);
}
.group legend {
  padding: 0 var(--space-1);
}
.kinds {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}
.kind {
  padding: 3px 10px;
  border: var(--border-width) solid var(--color-border);
  border-radius: 999px;
  color: var(--color-text);
  cursor: pointer;
}
.kind:focus-within {
  outline: 2px solid var(--color-focus);
  outline-offset: 1px;
}
.kind--on {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-text);
  font-weight: var(--weight-strong);
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  font-size: var(--text-sm);
  cursor: pointer;
}
.chip[aria-pressed="true"] {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}
.check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
}
.check span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.md {
  min-height: 60px;
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  color: var(--color-text);
  font-size: var(--text-md);
}
.md :deep(p) {
  margin: 0 0 var(--space-2);
}
.md :deep(ul) {
  margin: 0 0 var(--space-2);
  padding-left: 1.2em;
}
.kip__actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.kip__section h3 {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-strong);
}
.plain {
  display: grid;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--text-sm);
}
.history li {
  display: flex;
  gap: var(--space-2);
}
.history li span:nth-child(2) {
  flex: 1;
}
.link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-accent);
  font: inherit;
  cursor: pointer;
}
.small {
  font-size: var(--text-sm);
}
pre {
  margin: 0;
  white-space: pre-wrap;
  font: inherit;
}
</style>

<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import { api, type DraftSource, type DraftTable, type Project } from "../lib/api.ts";
import { errorText } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** Picks the tables a draft describes, and whether they join the current model or replace it. */
const props = defineProps<{ project: Project; yaml: string }>();
const emit = defineEmits<{ close: []; drafted: [yaml: string, added: number, replaced: boolean] }>();

/** Up to this many tables start ticked in an empty model; with more, picking is the point. */
const PRESELECT = 30;

const hasModel = props.yaml.trim() !== "";
const mode = ref<"add" | "replace">(hasModel ? "add" : "replace");
const sources = ref<DraftSource[] | null>(null);
const picked = reactive(new Set<string>());
const query = ref("");
const busy = ref(false);
const error = ref("");

type Row = DraftSource["tables"][number] & { key: string };
const keyOf = (connection: string, t: { name: string; database: string | null }) => JSON.stringify([connection, t.database, t.name]);
const taken = (t: { entity: string | null }) => mode.value === "add" && t.entity !== null;

void api.projects
  .draftTables(props.project.id, props.yaml)
  .then((list) => {
    sources.value = list;
    const all = list.flatMap((s) => s.tables.map((t) => keyOf(s.connection, t)));
    if (!hasModel && all.length <= PRESELECT) all.forEach((k) => picked.add(k));
  })
  .catch((e) => (error.value = errorText(e)));

const shown = computed(() => {
  const q = query.value.trim().toLowerCase();
  return (sources.value ?? []).map((s) => {
    const databases = new Set(s.tables.map((t) => t.database));
    const rows: Row[] = s.tables.filter((t) => !q || `${t.database ?? ""}.${t.name}`.toLowerCase().includes(q)).map((t) => ({ ...t, key: keyOf(s.connection, t) }));
    return { ...s, rows, multi: databases.size > 1, free: rows.filter((r) => !taken(r)) };
  });
});
const chosen = computed<DraftTable[]>(() =>
  (sources.value ?? []).flatMap((s) => s.tables.filter((t) => picked.has(keyOf(s.connection, t)) && !taken(t)).map((t) => ({ connection: s.connection, database: t.database, table: t.name }))),
);
const allPicked = (rows: Row[]) => rows.length > 0 && rows.every((r) => picked.has(r.key));
function toggleAll(rows: Row[]) {
  const on = !allPicked(rows);
  for (const r of rows) if (on) picked.add(r.key);
  else picked.delete(r.key);
}
const toggle = (key: string) => (picked.has(key) ? picked.delete(key) : picked.add(key));

async function draft() {
  if (busy.value || !chosen.value.length) return;
  busy.value = true;
  error.value = "";
  try {
    const add = mode.value === "add";
    const { yaml } = await api.projects.draftModel(props.project.id, { tables: chosen.value, ...(add ? { yaml: props.yaml } : {}) });
    emit("drafted", yaml, chosen.value.length, !add);
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal title="Draft from schema" width="560px" description="Pick the tables people ask about. The assistant can still look up the others when it needs them." @close="emit('close')">
    <form id="draft-form" class="draft" @submit.prevent="draft">
      <div v-if="hasModel" class="segmented" role="group" aria-label="What to do with the draft">
        <button class="segmented__item" type="button" :aria-pressed="mode === 'add'" @click="mode = 'add'">Add to the model</button>
        <button class="segmented__item" type="button" :aria-pressed="mode === 'replace'" @click="mode = 'replace'">Replace the editor's text</button>
      </div>
      <input v-model="query" type="search" class="input" placeholder="Filter tables" aria-label="Filter tables" spellcheck="false" autofocus />
      <p v-if="!sources && !error" class="muted loading"><span class="spinner" /> Reading the tables…</p>
      <div v-else class="draft__list scroll">
        <section v-for="s in shown" :key="s.connection">
          <label class="source">
            <input type="checkbox" :checked="allPicked(s.free)" :indeterminate="!allPicked(s.free) && s.free.some((r) => picked.has(r.key))" :disabled="!s.free.length" @change="toggleAll(s.free)" />
            <Icon :name="s.kind === 'azure-storage' ? 'cloud' : s.kind === 'delta' ? 'layers' : s.kind === 'fabric' ? 'warehouse' : 'database'" :size="13" />
            <strong>{{ s.connection }}</strong>
            <span class="faint small">{{ query ? `${s.rows.length} of ${s.tables.length}` : s.tables.length }} table{{ s.tables.length === 1 ? "" : "s" }}</span>
          </label>
          <p v-if="s.error" class="small warn">{{ s.error }}</p>
          <label v-for="r in s.rows" :key="r.key" class="table" :class="{ 'table--taken': taken(r) }">
            <input type="checkbox" :checked="taken(r) || picked.has(r.key)" :disabled="taken(r)" @change="toggle(r.key)" />
            <span class="table__name mono"><span v-if="s.multi" class="faint">{{ r.database }}.</span>{{ r.name }}</span>
            <span v-if="taken(r)" class="faint small">in the model{{ r.entity !== r.name ? ` as ${r.entity}` : "" }}</span>
            <span v-else-if="r.rows != null" class="faint small num">~{{ r.rows.toLocaleString() }} rows</span>
          </label>
        </section>
      </div>
      <div v-if="error" class="notice notice--danger" role="alert">
        <Icon name="alert" />
        <pre>{{ error }}</pre>
      </div>
    </form>
    <template #footer>
      <span class="faint small">Nothing is saved until you save a version.</span>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="draft-form" :disabled="busy || !chosen.length">
        <span v-if="busy" class="spinner" /> Draft {{ chosen.length || "" }} {{ chosen.length === 1 ? "entity" : "entities" }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.draft {
  display: grid;
  gap: var(--space-3);
}
.draft .segmented {
  justify-self: start;
}
.draft__list {
  max-height: 46vh;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
}
.loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
}
.source,
.table {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 4px var(--space-3);
  cursor: pointer;
}
.source {
  position: sticky;
  top: 0;
  z-index: 1;
  padding-block: var(--space-2);
  background: var(--color-surface-muted);
}
.table {
  padding-left: calc(var(--space-3) * 2);
}
.table:hover {
  background: var(--color-surface-hover);
}
.table--taken {
  color: var(--color-text-muted);
  cursor: default;
}
.table__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.small {
  font-size: var(--text-sm);
}
.warn {
  margin: 0;
  padding: var(--space-1) var(--space-3);
  color: var(--color-warning);
}
</style>

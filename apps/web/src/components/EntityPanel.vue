<script setup lang="ts">
import { computed, reactive } from "vue";
import type { AzureEntity, EdmType, EntityChange, EntityProperty } from "../lib/api.ts";
import { toast } from "../lib/state.ts";
import Icon from "./Icon.vue";

/**
 * Shows and edits one Azure table entity, property by property with its Edm type. Edits are sent
 * as a merge (only what changed), so untouched properties keep their exact stored types; removing
 * or renaming a property needs a replace of the whole entity, which the panel says.
 */
const props = defineProps<{
  /** null: a new entity. */
  entity: AzureEntity | null;
  /** Properties seen in the table, offered for a new entity. */
  columns: { name: string; type: EdmType }[];
  readOnly: boolean;
  defaultPartition?: string;
}>();
const emit = defineEmits<{ save: [change: EntityChange]; delete: [entity: AzureEntity]; close: [] }>();

const TYPES: EdmType[] = ["String", "Int32", "Int64", "Double", "Boolean", "DateTime", "Guid", "Binary"];
const isNew = computed(() => props.entity === null);

interface Row {
  id: number;
  name: string;
  type: EdmType;
  value: string;
  orig?: EntityProperty & { name: string };
}

let nextId = 0;
const blank = (type: EdmType) => (type === "Boolean" ? "false" : type === "DateTime" ? new Date().toISOString() : type === "Guid" ? crypto.randomUUID() : "");
const draft = reactive({
  partitionKey: props.entity?.partitionKey ?? props.defaultPartition ?? "",
  rowKey: props.entity?.rowKey ?? "",
  rows: (props.entity
    ? Object.entries(props.entity.properties).map(([name, p]) => ({ id: nextId++, name, type: p.type, value: p.value, orig: { name, ...p } }))
    : props.columns.slice(0, 30).map((c) => ({ id: nextId++, name: c.name, type: c.type, value: c.type === "Boolean" ? "false" : "" }))) as Row[],
  removed: [] as string[],
});

function addProperty() {
  draft.rows.push({ id: nextId++, name: "", type: "String", value: "" });
}

function removeRow(row: Row) {
  draft.rows = draft.rows.filter((r) => r.id !== row.id);
  if (row.orig) draft.removed.push(row.orig.name);
}

function setType(row: Row, type: EdmType) {
  row.type = type;
  if (type === "Boolean" && !["true", "false"].includes(row.value)) row.value = "false";
  if ((type === "DateTime" || type === "Guid") && !row.value) row.value = blank(type);
}

const changed = computed(() => draft.rows.filter((r) => !r.orig || r.orig.name !== r.name || r.orig.type !== r.type || r.orig.value !== r.value));
/** Original names that are gone: removed, or renamed. */
const dropped = computed(() => [...draft.removed, ...draft.rows.filter((r) => r.orig && r.orig.name !== r.name).map((r) => r.orig!.name)]);
const dirty = computed(() => isNew.value || changed.value.length > 0 || dropped.value.length > 0);

const duplicate = computed(() => {
  const seen = new Set<string>();
  for (const r of draft.rows) {
    const n = r.name.trim();
    if (!n) continue;
    if (seen.has(n)) return n;
    seen.add(n);
  }
  return null;
});

function properties(rows: Row[]): Record<string, EntityProperty> {
  return Object.fromEntries(rows.filter((r) => r.name.trim()).map((r) => [r.name.trim(), { type: r.type, value: r.value }]));
}

function save() {
  if (duplicate.value) return toast(`"${duplicate.value}" appears twice.`, "danger");
  if (isNew.value) {
    if (!draft.rowKey) return toast("Give the entity a RowKey.", "danger");
    // The template offers the table's properties; the ones left empty are not added.
    emit("save", { kind: "insert", entity: { partitionKey: draft.partitionKey, rowKey: draft.rowKey, properties: properties(draft.rows.filter((r) => r.value !== "")) } });
    return;
  }
  const e = props.entity!;
  if (dropped.value.length) {
    emit("save", { kind: "update", mode: "replace", entity: { partitionKey: e.partitionKey, rowKey: e.rowKey, etag: e.etag, properties: properties(draft.rows) } });
  } else if (changed.value.length) {
    emit("save", { kind: "update", mode: "merge", entity: { partitionKey: e.partitionKey, rowKey: e.rowKey, etag: e.etag, properties: properties(changed.value) } });
  }
}

function multiline(r: Row) {
  return (r.type === "String" || r.type === "Binary") && (r.value.length > 60 || r.value.includes("\n"));
}

function pretty(r: Row) {
  try {
    r.value = JSON.stringify(JSON.parse(r.value), null, 2);
  } catch {
    toast("That value is not JSON.", "danger");
  }
}

const looksJson = (r: Row) => r.type === "String" && /^\s*[[{]/.test(r.value);
</script>

<template>
  <aside class="panel" :aria-label="isNew ? 'New entity' : 'Entity'">
    <header class="panel__head">
      <strong>{{ isNew ? "New entity" : "Entity" }}</strong>
      <span v-if="!isNew && entity?.timestamp" class="faint small mono" :title="`Timestamp ${entity.timestamp}`">{{ entity.timestamp.slice(0, 19).replace("T", " ") }}</span>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close the entity panel" @click="emit('close')"><Icon name="x" /></button>
    </header>

    <form class="panel__body scroll" @submit.prevent="save">
      <div class="keys">
        <label class="field">
          <span><Icon name="key" :size="11" class="key-icon" /> PartitionKey</span>
          <input v-model="draft.partitionKey" class="input input--sm mono" :readonly="!isNew" spellcheck="false" />
        </label>
        <label class="field">
          <span><Icon name="key" :size="11" class="key-icon" /> RowKey</span>
          <input v-model="draft.rowKey" class="input input--sm mono" :readonly="!isNew" spellcheck="false" :required="isNew" />
        </label>
      </div>
      <p v-if="!isNew" class="faint small hint">Keys can't change. To move an entity, add a copy with new keys and delete this one.</p>
      <p v-else-if="draft.rows.length" class="faint small hint">These are the properties other entities in the table have. Empty ones are left out.</p>

      <div class="props">
        <div v-for="r in draft.rows" :key="r.id" class="prop" :class="{ 'prop--changed': !isNew && (!r.orig || r.orig.value !== r.value || r.orig.type !== r.type || r.orig.name !== r.name) }">
          <div class="prop__head">
            <input v-model="r.name" class="input input--sm mono prop__name" placeholder="Name" aria-label="Property name" spellcheck="false" :readonly="readOnly" />
            <select :value="r.type" class="select select--sm prop__type" aria-label="Type" :disabled="readOnly" @change="setType(r, ($event.target as HTMLSelectElement).value as EdmType)">
              <option v-for="t in TYPES" :key="t" :value="t">{{ t }}</option>
            </select>
            <button v-if="looksJson(r) && !readOnly" class="btn btn--ghost btn--icon btn--sm" type="button" title="Format JSON" aria-label="Format JSON" @click="pretty(r)">
              <Icon name="code" :size="13" />
            </button>
            <button v-if="!readOnly" class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Remove ${r.name || 'property'}`" @click="removeRow(r)">
              <Icon name="x" :size="13" />
            </button>
          </div>
          <select v-if="r.type === 'Boolean'" v-model="r.value" class="select select--sm" :aria-label="`${r.name} value`" :disabled="readOnly">
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
          <textarea
            v-else-if="multiline(r)"
            v-model="r.value"
            class="textarea mono"
            rows="5"
            spellcheck="false"
            :aria-label="`${r.name} value`"
            :readonly="readOnly"
          />
          <input
            v-else
            v-model="r.value"
            class="input input--sm mono"
            :class="{ num: ['Int32', 'Int64', 'Double'].includes(r.type) }"
            :inputmode="['Int32', 'Int64', 'Double'].includes(r.type) ? 'decimal' : undefined"
            :placeholder="r.type === 'DateTime' ? '2026-12-09T16:30:00Z' : r.type === 'Binary' ? 'base64' : ''"
            spellcheck="false"
            :aria-label="`${r.name} value`"
            :readonly="readOnly"
          />
        </div>
        <p v-if="draft.rows.length === 0" class="faint small">No properties besides the keys.</p>
      </div>

      <button v-if="!readOnly" class="btn btn--ghost btn--sm add" type="button" @click="addProperty"><Icon name="plus" :size="14" /> Property</button>

      <div v-if="!isNew && dropped.length" class="notice notice--warning" role="status">
        <Icon name="alert" />
        <span>Removing or renaming a property replaces the whole entity. Numbers stored as whole-valued Doubles come back as Int32, so check their types before saving.</span>
      </div>
    </form>

    <footer v-if="!readOnly" class="panel__foot">
      <button v-if="!isNew" class="btn btn--danger btn--sm" type="button" @click="emit('delete', entity!)"><Icon name="trash" :size="14" /> Delete</button>
      <span class="toolbar__spacer" />
      <button class="btn btn--primary btn--sm" type="button" :disabled="!dirty" @click="save">{{ isNew ? "Review and add" : "Review and save" }}</button>
    </footer>
  </aside>
</template>

<style scoped>
.panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.panel__head,
.panel__foot {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 38px;
  padding: 0 var(--space-2) 0 var(--space-3);
}
.panel__head {
  border-bottom: var(--border-width) solid var(--color-border);
}
.panel__foot {
  border-top: var(--border-width) solid var(--color-border);
  padding-right: var(--space-3);
}
.panel__body {
  display: grid;
  align-content: start;
  gap: var(--space-3);
  flex: 1;
  min-height: 0;
  padding: var(--space-3);
}
.keys {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}
.key-icon {
  display: inline-block;
  color: var(--color-key);
  vertical-align: -1px;
}
.hint {
  margin: calc(var(--space-2) * -1) 0 0;
}
.props {
  display: grid;
  gap: var(--space-2);
}
.prop {
  display: grid;
  gap: var(--space-1);
  padding: var(--space-2);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-muted);
}
.prop--changed {
  border-color: var(--color-edited);
}
.prop__head {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.prop__name {
  flex: 1;
  min-width: 0;
  font-weight: var(--weight-medium);
}
.prop__type {
  width: 96px;
}
.add {
  justify-self: start;
}
.small {
  font-size: var(--text-sm);
}
.textarea {
  font-size: var(--text-sm);
  resize: vertical;
}
</style>

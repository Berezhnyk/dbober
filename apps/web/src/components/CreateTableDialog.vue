<script setup lang="ts">
import { ref } from "vue";
import { api, type ColumnDraft, type StructureChange } from "../lib/api.ts";
import { COMMON_TYPES } from "../lib/columnTypes.ts";
import { errorText, openTableTab, refreshSchema } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import SqlPreviewDialog from "./SqlPreviewDialog.vue";

const props = defineProps<{ connectionId: string; database: string }>();
const emit = defineEmits<{ close: [] }>();

const name = ref("");
const columns = ref<(ColumnDraft & { pk: boolean })[]>([
  { name: "id", type: "BIGINT UNSIGNED", nullable: false, autoIncrement: true, pk: true, default: null },
  { name: "created_at", type: "DATETIME", nullable: false, default: "CURRENT_TIMESTAMP", pk: false },
]);
const error = ref<string | null>(null);
const preview = ref<{ sql: string; change: StructureChange } | null>(null);

function add() {
  columns.value.push({ name: "", type: "VARCHAR(255)", nullable: true, pk: false, default: null });
}

function change(): StructureChange {
  return {
    kind: "createTable",
    table: name.value.trim(),
    columns: columns.value.map(({ pk: _pk, ...c }) => ({ ...c, default: c.default === "" ? null : c.default })),
    primaryKey: columns.value.filter((c) => c.pk).map((c) => c.name),
  };
}

async function review() {
  error.value = null;
  try {
    const c = change();
    preview.value = { sql: (await api.previewStructure(props.connectionId, props.database, c)).sql, change: c };
  } catch (e) {
    error.value = errorText(e);
  }
}

async function apply() {
  await api.applyStructure(props.connectionId, props.database, preview.value!.change);
  await refreshSchema(props.connectionId, props.database);
  openTableTab(props.connectionId, props.database, name.value.trim(), "structure");
  emit("close");
}
</script>

<template>
  <Modal :title="`New table in ${props.database}`" width="760px" @close="emit('close')">
    <form id="create-table" class="form" @submit.prevent="review">
      <label class="field">
        <span>Table name</span>
        <input v-model="name" class="input" required spellcheck="false" autofocus />
      </label>
      <table class="cols">
        <thead>
          <tr>
            <th>Column</th>
            <th>Type</th>
            <th>Default</th>
            <th title="Allows NULL">Null</th>
            <th title="Auto increment">AI</th>
            <th title="Primary key">PK</th>
            <th><span class="sr-only">Remove</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(c, i) in columns" :key="i">
            <td><input v-model="c.name" class="input input--sm" required spellcheck="false" :aria-label="`Column ${i + 1} name`" /></td>
            <td><input v-model="c.type" class="input input--sm mono" list="create-types" required :aria-label="`Column ${i + 1} type`" /></td>
            <td><input v-model="c.default" class="input input--sm mono" :aria-label="`Column ${i + 1} default`" /></td>
            <td><input v-model="c.nullable" type="checkbox" :aria-label="`Column ${i + 1} allows NULL`" /></td>
            <td><input v-model="c.autoIncrement" type="checkbox" :aria-label="`Column ${i + 1} auto increment`" /></td>
            <td><input v-model="c.pk" type="checkbox" :aria-label="`Column ${i + 1} in primary key`" /></td>
            <td>
              <button class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Remove column ${i + 1}`" @click="columns.splice(i, 1)"><Icon name="trash" :size="14" /></button>
            </td>
          </tr>
        </tbody>
      </table>
      <datalist id="create-types"><option v-for="t in COMMON_TYPES" :key="t" :value="t" /></datalist>
      <button class="btn btn--sm add" type="button" @click="add"><Icon name="plus" :size="14" /> Column</button>
      <div v-if="error" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>
    </form>
    <template #footer>
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="create-table">Review SQL</button>
    </template>
    <SqlPreviewDialog v-if="preview" title="Create table" :statements="[preview.sql]" confirm-label="Create table" :apply="apply" @close="preview = null" />
  </Modal>
</template>

<style scoped>
.form {
  display: grid;
  gap: var(--space-3);
}
.cols {
  width: 100%;
  border-collapse: collapse;
}
.cols th {
  padding: var(--space-1);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  text-align: left;
  text-transform: uppercase;
}
.cols td {
  padding: 2px var(--space-1);
}
.cols input[type="checkbox"] {
  accent-color: var(--color-accent);
}
.add {
  justify-self: start;
}
</style>

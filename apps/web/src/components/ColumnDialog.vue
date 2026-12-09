<script setup lang="ts">
import { reactive } from "vue";
import type { ColumnDraft, ColumnInfo } from "../lib/api.ts";
import { COMMON_TYPES } from "../lib/columnTypes.ts";
import Modal from "./Modal.vue";

/** Add or change one column. Emits a draft; the parent previews the DDL. */
const props = defineProps<{ column?: ColumnInfo; columns: string[] }>();
const emit = defineEmits<{ close: []; submit: [draft: ColumnDraft, after: string | null | undefined] }>();



const c = props.column;
const form = reactive({
  name: c?.name ?? "",
  type: c?.type ?? "VARCHAR(255)",
  nullable: c?.nullable ?? true,
  default: c?.default ?? "",
  autoIncrement: c?.extra.includes("auto_increment") ?? false,
  comment: c?.comment ?? "",
  after: "" as string,
});

function submit() {
  const draft: ColumnDraft = {
    name: form.name.trim(),
    type: form.type.trim(),
    nullable: form.nullable,
    default: form.default === "" ? null : form.default,
    autoIncrement: form.autoIncrement,
    comment: form.comment || undefined,
  };
  emit("submit", draft, c ? undefined : form.after === "" ? undefined : form.after === "__first" ? null : form.after);
}
</script>

<template>
  <Modal :title="c ? `Change column ${c.name}` : 'Add column'" width="480px" @close="emit('close')">
    <form id="column-form" class="form" @submit.prevent="submit">
      <label class="field">
        <span>Name</span>
        <input v-model="form.name" class="input" required spellcheck="false" autofocus />
      </label>
      <label class="field">
        <span>Type</span>
        <input v-model="form.type" class="input mono" list="column-types" required spellcheck="false" />
        <datalist id="column-types">
          <option v-for="t in COMMON_TYPES" :key="t" :value="t" />
        </datalist>
      </label>
      <label class="field">
        <span>Default <span class="faint">(empty for none; CURRENT_TIMESTAMP and NULL work as written)</span></span>
        <input v-model="form.default" class="input mono" spellcheck="false" />
      </label>
      <div class="checks">
        <label class="check"><input v-model="form.nullable" type="checkbox" /> Allows NULL</label>
        <label class="check"><input v-model="form.autoIncrement" type="checkbox" /> Auto increment</label>
      </div>
      <label class="field">
        <span>Comment</span>
        <input v-model="form.comment" class="input" />
      </label>
      <label v-if="!c" class="field">
        <span>Position</span>
        <select v-model="form.after" class="select">
          <option value="">At the end</option>
          <option value="__first">First</option>
          <option v-for="name in props.columns" :key="name" :value="name">After {{ name }}</option>
        </select>
      </label>
    </form>
    <template #footer>
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="column-form">Review SQL</button>
    </template>
  </Modal>
</template>

<style scoped>
.form {
  display: grid;
  gap: var(--space-3);
}
.checks {
  display: flex;
  gap: var(--space-4);
}
</style>

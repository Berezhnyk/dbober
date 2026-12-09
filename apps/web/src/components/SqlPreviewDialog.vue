<script setup lang="ts">
import { ref } from "vue";
import { errorText } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** Shows the exact SQL a change will run and runs it only after the person confirms. */
const props = withDefaults(
  defineProps<{
    title: string;
    statements: string[];
    confirmLabel?: string;
    danger?: boolean;
    description?: string;
    apply: () => Promise<unknown>;
    /** For non-SQL operations (Azure Storage): the sentence above the list, which is then shown as is. */
    lead?: string;
  }>(),
  { confirmLabel: "Run", danger: false },
);
const emit = defineEmits<{ close: []; done: [] }>();
const busy = ref(false);
const error = ref<string | null>(null);

async function confirm() {
  busy.value = true;
  error.value = null;
  try {
    await props.apply();
    emit("done");
    emit("close");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal :title="props.title" :description="props.description" width="640px" @close="emit('close')">
    <p class="muted lead">
      <template v-if="props.lead">{{ props.lead }}</template>
      <template v-else>{{ props.statements.length === 1 ? "This statement will run" : `These ${props.statements.length} statements will run in one transaction` }}:</template>
    </p>
    <pre class="sql scroll">{{ props.lead ? props.statements.join("\n\n") : `${props.statements.join(";\n\n")};` }}</pre>
    <div v-if="error" class="notice notice--danger" role="alert">
      <Icon name="alert" />
      <pre>{{ error }}</pre>
    </div>
    <template #footer>
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn" :class="props.danger ? 'btn--danger-solid' : 'btn--primary'" type="button" :disabled="busy" autofocus @click="confirm">
        <span v-if="busy" class="spinner" /> {{ props.confirmLabel }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.lead {
  margin: 0 0 var(--space-2);
}
.sql {
  max-height: 320px;
  margin: 0 0 var(--space-3);
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  font-size: var(--text-sm);
  white-space: pre-wrap;
  word-break: break-word;
}
</style>

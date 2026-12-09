<script setup lang="ts">
import { computed, ref } from "vue";
import { api, type AzureKind } from "../lib/api.ts";
import { connectionById, errorText, loadAzure, openAzureTab, state, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** Names and creates an Azure table, blob container or queue. */
const props = defineProps<{ connectionId: string; kind: AzureKind }>();
const emit = defineEmits<{ close: [] }>();

const RULES: Record<AzureKind, { noun: string; pattern: RegExp; hint: string; placeholder: string }> = {
  table: { noun: "table", pattern: /^[A-Za-z][A-Za-z0-9]{2,62}$/, hint: "3 to 63 letters and digits, starting with a letter.", placeholder: "Customers" },
  container: {
    noun: "container",
    pattern: /^(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/,
    hint: "3 to 63 lowercase letters, digits and single hyphens.",
    placeholder: "uploads",
  },
  queue: { noun: "queue", pattern: /^(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, hint: "3 to 63 lowercase letters, digits and single hyphens.", placeholder: "orders-to-ship" },
};

const rule = computed(() => RULES[props.kind]);
const name = ref("");
const busy = ref(false);
const error = ref<string | null>(null);
const invalid = computed(() => name.value.length > 0 && !rule.value.pattern.test(name.value));
const conn = computed(() => connectionById(props.connectionId));

async function create() {
  if (!rule.value.pattern.test(name.value)) {
    error.value = `That name doesn't fit: ${rule.value.hint}`;
    return;
  }
  busy.value = true;
  error.value = null;
  try {
    await api.azure.create(props.connectionId, props.kind, name.value);
    await loadAzure(props.connectionId, true);
    state.expanded.add(`g:${props.connectionId}:${props.kind}`);
    openAzureTab(props.connectionId, props.kind, name.value);
    toast(`Created the ${rule.value.noun} "${name.value}".`, "success");
    emit("close");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal :title="`New ${rule.noun}`" :description="conn?.name" width="440px" @close="emit('close')">
    <form id="create-azure" class="form" @submit.prevent="create">
      <label class="field">
        <span>Name</span>
        <input v-model.trim="name" class="input mono" :placeholder="rule.placeholder" spellcheck="false" autocomplete="off" autofocus :aria-invalid="invalid" />
        <small>{{ rule.hint }}</small>
      </label>
      <div v-if="error" class="notice notice--danger" role="alert">
        <Icon name="alert" />
        <pre>{{ error }}</pre>
      </div>
    </form>
    <template #footer>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="create-azure" :disabled="busy || !name">
        <span v-if="busy" class="spinner" /> Create {{ rule.noun }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.form {
  display: grid;
  gap: var(--space-3);
}
</style>

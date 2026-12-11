<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import { api, type AiKeyStatus } from "../lib/api.ts";
import { errorText, state, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/**
 * API keys for the assistant and conversations. They are saved encrypted on the server and work at
 * once, without a restart. Keys set in DBober's environment are shown but changed there.
 */
const emit = defineEmits<{ close: [] }>();

const keys = ref<AiKeyStatus[]>([]);
const editing = ref<string | null>(null);
const draft = ref("");
const busy = ref(false);
const error = ref<string | null>(null);

onMounted(async () => {
  try {
    keys.value = await api.aiKeys();
  } catch (e) {
    error.value = errorText(e);
  }
});

async function edit(id: string) {
  editing.value = id;
  draft.value = "";
  error.value = null;
  await nextTick();
  document.getElementById(`key-${id}`)?.focus();
}

async function refreshInfo() {
  state.info = await api.info();
}

async function save(k: AiKeyStatus) {
  if (!draft.value.trim()) return (error.value = "Paste the key first.");
  busy.value = true;
  error.value = null;
  try {
    keys.value = await api.setAiKey(k.id, draft.value.trim());
    editing.value = null;
    draft.value = "";
    await refreshInfo();
    toast(`${k.name} key saved.`, "success");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

async function remove(k: AiKeyStatus) {
  busy.value = true;
  error.value = null;
  try {
    keys.value = await api.removeAiKey(k.id);
    await refreshInfo();
    toast(`${k.name} key removed.`, "success");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal
    title="AI models"
    description="Add a key for at least one provider to use the assistant and conversations. Keys are stored encrypted with your connections."
    width="520px"
    @close="emit('close')"
  >
    <ul class="keys" aria-label="Model providers">
      <li v-for="k in keys" :key="k.id" class="keys__row">
        <div class="keys__main">
          <div class="keys__name">
            <strong>{{ k.name }}</strong>
            <span v-if="k.source === 'saved'" class="badge badge--success"><Icon name="check" :size="12" /> {{ k.hint }}</span>
            <span v-else-if="k.source === 'environment'" class="badge" :title="`Set as ${k.env} where DBober was started`">From {{ k.env }}</span>
            <a v-else-if="editing !== k.id" class="keys__link small muted" :href="k.url" target="_blank" rel="noreferrer">Get a key <Icon name="external" :size="12" /></a>
          </div>
          <form v-if="editing === k.id" class="keys__form" @submit.prevent="save(k)">
            <label class="sr-only" :for="`key-${k.id}`">{{ k.name }} API key</label>
            <input
              :id="`key-${k.id}`"
              v-model="draft"
              class="input"
              type="password"
              autocomplete="off"
              spellcheck="false"
              placeholder="Paste the API key"
            />
            <button class="btn btn--primary btn--sm" type="submit" :disabled="busy">Save</button>
            <button class="btn btn--ghost btn--sm" type="button" @click="editing = null">Cancel</button>
          </form>
        </div>
        <div v-if="editing !== k.id && k.source !== 'environment'" class="keys__actions">
          <button class="btn btn--sm" type="button" :disabled="busy" @click="edit(k.id)">
            <Icon name="key" :size="13" /> {{ k.source ? "Replace" : "Add key" }}
          </button>
          <button v-if="k.source === 'saved'" class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Remove the ${k.name} key`" :disabled="busy" @click="remove(k)">
            <Icon name="trash" :size="13" />
          </button>
        </div>
      </li>
    </ul>
    <p v-if="error" class="notice notice--danger" role="alert">{{ error }}</p>
    <p class="small muted keys__note">
      A local model works too: start DBober with <code>LMSTUDIO_URL</code> or <code>OLLAMA_URL</code> set. What you ask, and the rows the assistant reads, go to the
      provider you choose.
    </p>
    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Done</button>
    </template>
  </Modal>
</template>

<style scoped>
.keys {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.keys__row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid var(--color-border);
}
.keys__row:last-child {
  border-bottom: none;
}
.keys__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.keys__name {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
}
.keys__link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.keys__form {
  display: flex;
  gap: 6px;
}
.keys__form .input {
  flex: 1;
  min-width: 0;
}
.keys__actions {
  display: flex;
  gap: 4px;
  align-items: center;
  min-height: 28px;
}
.keys__note {
  margin-top: 12px;
}
</style>

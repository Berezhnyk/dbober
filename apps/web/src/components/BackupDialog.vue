<script setup lang="ts">
import { ref } from "vue";
import { api, ApiError } from "../lib/api.ts";
import { errorText, loadConnections, loadProjects, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/**
 * Back up connections, saved queries and projects to a JSON file, or restore one. Passwords and keys
 * go in only with a passphrase, which seals them; restoring adds what is missing and keeps the rest.
 */
const props = defineProps<{ mode?: "export" | "import" }>();
const emit = defineEmits<{ close: [] }>();

const mode = ref<"export" | "import">(props.mode ?? "export");
const includeSecrets = ref(true);
const passphrase = ref("");
const passphrase2 = ref("");
const file = ref<File | null>(null);
/** Read from the chosen file: whether it holds sealed passwords. Null until a file is read. */
const fileHasSecrets = ref<boolean | null>(null);
/** The server asked for the passphrase; offer to restore without the passwords instead. */
const offerWithoutSecrets = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
const result = ref<string | null>(null);

async function exportBackup() {
  error.value = null;
  if (includeSecrets.value) {
    if (passphrase.value.length < 8) return (error.value = "Use a passphrase of at least 8 characters.");
    if (passphrase.value !== passphrase2.value) return (error.value = "The two passphrases are not the same.");
  }
  busy.value = true;
  try {
    const backup = await api.exportBackup(includeSecrets.value ? passphrase.value : "");
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `dbober-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    toast("Backup downloaded.", "success");
    emit("close");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

async function importBackup(withoutSecrets = false) {
  error.value = null;
  result.value = null;
  if (!file.value) return (error.value = "Choose a backup file.");
  if (fileHasSecrets.value && !passphrase.value && !withoutSecrets) {
    offerWithoutSecrets.value = true;
    return (error.value = "This backup includes passwords. Enter its passphrase to restore them.");
  }
  busy.value = true;
  try {
    let backup: unknown;
    try {
      backup = JSON.parse(await file.value.text());
    } catch {
      throw new Error("That file is not a DBober backup (it is not JSON).");
    }
    const r = await api.importBackup(backup, withoutSecrets ? "" : passphrase.value, withoutSecrets);
    offerWithoutSecrets.value = false;
    const added = (k: string) => r.added[k] ?? 0;
    const parts = [
      `${added("connections")} connection${added("connections") === 1 ? "" : "s"}`,
      `${added("projects")} project${added("projects") === 1 ? "" : "s"}`,
      `${added("saved_queries")} saved quer${added("saved_queries") === 1 ? "y" : "ies"}`,
    ];
    result.value =
      `Restored ${parts.join(", ")}.` +
      (r.skipped ? ` ${r.skipped} item${r.skipped === 1 ? " was" : "s were"} already here and kept as they are.` : "") +
      (r.secretsFilled ? ` Added the missing password or key to ${r.secretsFilled} connection${r.secretsFilled === 1 ? "" : "s"}.` : "") +
      (r.withoutSecrets
        ? ` ${r.withoutSecrets} connection${r.withoutSecrets === 1 ? " needs its" : "s need their"} password or key entered again: edit ${r.withoutSecrets === 1 ? "it" : "them"} to add ${r.withoutSecrets === 1 ? "it" : "them"}.`
        : "");
    await Promise.all([loadConnections(), loadProjects()]);
  } catch (e) {
    if (e instanceof ApiError && e.code === "passphrase_required") offerWithoutSecrets.value = true;
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

async function onFile(event: Event) {
  file.value = (event.target as HTMLInputElement).files?.[0] ?? null;
  result.value = null;
  error.value = null;
  offerWithoutSecrets.value = false;
  fileHasSecrets.value = null;
  if (!file.value) return;
  try {
    const parsed = JSON.parse(await file.value.text()) as { secrets?: unknown } | null;
    fileHasSecrets.value = Boolean(parsed && typeof parsed === "object" && parsed.secrets);
  } catch {
    fileHasSecrets.value = null;
  }
}
</script>

<template>
  <Modal title="Back up and restore" description="Connections, saved queries and projects, with their models, reports and knowledge." width="480px" @close="emit('close')">
    <div class="segmented backup__mode" role="tablist" aria-label="Back up or restore">
      <button class="segmented__item" type="button" role="tab" :aria-selected="mode === 'export'" @click="(mode = 'export'), (error = null)">
        <Icon name="download" :size="13" /> Back up
      </button>
      <button class="segmented__item" type="button" role="tab" :aria-selected="mode === 'import'" @click="(mode = 'import'), (error = null)">
        <Icon name="upload" :size="13" /> Restore
      </button>
    </div>

    <form v-if="mode === 'export'" id="backup-form" class="stack" @submit.prevent="exportBackup">
      <label class="check backup__secrets">
        <input v-model="includeSecrets" type="checkbox" />
        <span>
          Include passwords and keys
          <small class="faint">Sealed with a passphrase you choose. You'll need it to restore them.</small>
        </span>
      </label>
      <template v-if="includeSecrets">
        <label class="field">
          <span>Passphrase</span>
          <input v-model="passphrase" class="input" type="password" autocomplete="new-password" minlength="8" />
        </label>
        <label class="field">
          <span>Passphrase again</span>
          <input v-model="passphrase2" class="input" type="password" autocomplete="new-password" />
        </label>
      </template>
      <p class="small muted">Query history and assistant chats are not included. Keep the file private: it names your servers and holds your queries.</p>
    </form>

    <form v-else id="backup-form" class="stack" @submit.prevent="importBackup()">
      <label class="field">
        <span>Backup file</span>
        <input class="input" type="file" accept="application/json,.json" @change="onFile" />
      </label>
      <label v-if="fileHasSecrets !== false" class="field">
        <span>
          Passphrase
          <span class="faint">{{ fileHasSecrets ? "(this backup includes passwords and keys)" : "(if the backup has passwords)" }}</span>
        </span>
        <input v-model="passphrase" class="input" type="password" autocomplete="off" @input="offerWithoutSecrets = false" />
      </label>
      <p v-else class="small muted">This backup has no passwords or keys. After restoring, edit each connection that needs one to add it.</p>
      <p class="small muted">Restoring adds what is missing. Connections and projects that are already here stay as they are.</p>
      <p v-if="result" class="backup__result" role="status"><Icon name="check" :size="14" /> {{ result }}</p>
    </form>

    <p v-if="error" class="backup__error" role="alert">{{ error }}</p>

    <template #footer>
      <button class="btn" type="button" @click="emit('close')">{{ result ? "Done" : "Cancel" }}</button>
      <button v-if="!result && mode === 'import' && offerWithoutSecrets" class="btn" type="button" :disabled="busy" @click="importBackup(true)">
        Restore without passwords
      </button>
      <button v-if="!result" class="btn btn--primary" type="submit" form="backup-form" :disabled="busy">
        <span v-if="busy" class="spinner" />
        {{ mode === "export" ? "Download backup" : "Restore" }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.backup__secrets {
  align-items: flex-start;
}
.backup__secrets input {
  margin-top: 2px;
}
.backup__secrets span {
  display: grid;
}
.backup__mode {
  margin-bottom: var(--space-4);
}
.stack {
  display: grid;
  gap: var(--space-3);
}
.small {
  font-size: var(--text-sm);
  margin: 0;
}
.backup__error {
  margin: var(--space-3) 0 0;
  color: var(--color-danger);
}
.backup__result {
  display: flex;
  gap: var(--space-2);
  align-items: flex-start;
  margin: 0;
  color: var(--color-success);
}
</style>

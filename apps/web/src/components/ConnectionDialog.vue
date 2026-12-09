<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import { api, type Connection, type ConnectionColor, type ConnectionInput } from "../lib/api.ts";
import { errorText, loadConnections, refreshSchema, state, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

const props = defineProps<{ connection?: Connection }>();
const emit = defineEmits<{ close: [] }>();

const editing = computed(() => Boolean(props.connection));
const c = props.connection;
const form = reactive({
  name: c?.name ?? "",
  host: c?.host ?? "localhost",
  port: c?.port ?? 3306,
  user: c?.user ?? "root",
  password: "",
  keepPassword: Boolean(c?.hasPassword),
  database: c?.database ?? "",
  color: (c?.color ?? "none") as ConnectionColor,
  readOnly: c?.readOnly ?? false,
  sslEnabled: c?.ssl.enabled ?? false,
  sslVerify: c?.ssl.rejectUnauthorized ?? true,
  sslCa: c?.ssl.ca ?? "",
  publicKey: c ? Boolean(c.ssl.allowPublicKeyRetrieval) : true,
});

const COLORS: { value: ConnectionColor; label: string }[] = [
  { value: "none", label: "No colour" },
  { value: "green", label: "Green (local)" },
  { value: "blue", label: "Blue" },
  { value: "violet", label: "Violet" },
  { value: "amber", label: "Amber (staging)" },
  { value: "red", label: "Red (production)" },
];

const busy = ref<"test" | "save" | null>(null);
const testResult = ref<{ ok: true; text: string } | { ok: false; text: string } | null>(null);
const showAdvanced = ref(Boolean(c?.ssl.enabled));

function input(): ConnectionInput {
  return {
    name: form.name.trim() || `${form.user}@${form.host}`,
    host: form.host.trim(),
    port: Number(form.port),
    user: form.user.trim(),
    // Undefined keeps the saved password when editing.
    password: editing.value && form.keepPassword && !form.password ? undefined : form.password,
    database: form.database.trim() || undefined,
    color: form.color,
    readOnly: form.readOnly,
    ssl: { enabled: form.sslEnabled, rejectUnauthorized: form.sslVerify, ca: form.sslCa || undefined, allowPublicKeyRetrieval: form.publicKey },
  };
}

async function test() {
  busy.value = "test";
  testResult.value = null;
  try {
    const r = await api.testConnection(input(), props.connection?.id);
    testResult.value = { ok: true, text: `Connected to MySQL ${r.version} in ${r.latencyMs} ms.` };
  } catch (error) {
    testResult.value = { ok: false, text: errorText(error) };
  } finally {
    busy.value = null;
  }
}

async function save() {
  busy.value = "save";
  try {
    if (props.connection) {
      await api.updateConnection(props.connection.id, input());
      await loadConnections();
      await refreshSchema(props.connection.id);
      toast(`Saved "${form.name}".`, "success");
    } else {
      const created = await api.createConnection(input());
      await loadConnections();
      state.expanded.add(`c:${created.id}`);
      toast(`Added "${created.name}".`, "success");
    }
    emit("close");
  } catch (error) {
    testResult.value = { ok: false, text: errorText(error) };
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <Modal :title="editing ? 'Edit connection' : 'New MySQL connection'" width="560px" @close="emit('close')">
    <form id="connection-form" class="form" @submit.prevent="save">
      <label class="field">
        <span>Name</span>
        <input v-model="form.name" class="input" :placeholder="`${form.user}@${form.host}`" autofocus />
      </label>
      <div class="row">
        <label class="field grow">
          <span>Host</span>
          <input v-model="form.host" class="input" required spellcheck="false" />
          <small>From Docker, use host.docker.internal for a MySQL on your own machine.</small>
        </label>
        <label class="field port">
          <span>Port</span>
          <input v-model.number="form.port" class="input num" type="number" min="1" max="65535" required />
        </label>
      </div>
      <div class="row">
        <label class="field grow">
          <span>User</span>
          <input v-model="form.user" class="input" required spellcheck="false" autocomplete="off" />
        </label>
        <label class="field grow">
          <span>Password</span>
          <input
            v-model="form.password"
            class="input"
            type="password"
            autocomplete="new-password"
            :placeholder="editing && form.keepPassword ? 'Saved (leave empty to keep)' : ''"
            @input="form.keepPassword = form.keepPassword && !form.password"
          />
        </label>
      </div>
      <label v-if="editing && props.connection?.hasPassword" class="check small">
        <input v-model="form.keepPassword" type="checkbox" :disabled="Boolean(form.password)" />
        Keep the saved password
      </label>
      <label class="field">
        <span>Default database <span class="faint">(optional)</span></span>
        <input v-model="form.database" class="input" spellcheck="false" />
      </label>
      <div class="row">
        <label class="field grow">
          <span>Colour tag</span>
          <select v-model="form.color" class="select">
            <option v-for="o in COLORS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </label>
        <label class="check grow ro" :data-color="form.color">
          <input v-model="form.readOnly" type="checkbox" />
          <span>
            Read-only
            <small class="faint">Blocks every write, from you and the assistant.</small>
          </span>
        </label>
      </div>

      <button type="button" class="disclosure" :aria-expanded="showAdvanced" @click="showAdvanced = !showAdvanced">
        <Icon :name="showAdvanced ? 'chevronDown' : 'chevronRight'" :size="14" /> Security and TLS
      </button>
      <div v-if="showAdvanced" class="advanced">
        <label class="check">
          <input v-model="form.sslEnabled" type="checkbox" />
          Connect with TLS
        </label>
        <template v-if="form.sslEnabled">
          <label class="check">
            <input v-model="form.sslVerify" type="checkbox" />
            Verify the server certificate
          </label>
          <label class="field">
            <span>CA certificate (PEM) <span class="faint">(optional)</span></span>
            <textarea v-model="form.sslCa" class="textarea" rows="3" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----" />
          </label>
        </template>
        <label class="check">
          <input v-model="form.publicKey" type="checkbox" />
          <span>
            Allow public key retrieval
            <small class="faint">Needed for MySQL 8 logins without TLS. Only use it on a network you trust.</small>
          </span>
        </label>
      </div>

      <p class="faint small">Passwords are encrypted on the server and never sent back to the browser or the assistant.</p>

      <div v-if="testResult" class="notice" :class="testResult.ok ? 'notice--success' : 'notice--danger'" role="status">
        <Icon :name="testResult.ok ? 'check' : 'alert'" />
        <pre>{{ testResult.text }}</pre>
      </div>
    </form>
    <template #footer>
      <button class="btn" type="button" :disabled="busy !== null" @click="test">
        <span v-if="busy === 'test'" class="spinner" /> Test connection
      </button>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="connection-form" :disabled="busy !== null">
        <span v-if="busy === 'save'" class="spinner" /> {{ editing ? "Save" : "Add connection" }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.form {
  display: grid;
  gap: var(--space-3);
}
.row {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
}
.grow {
  flex: 1;
  min-width: 0;
}
.port {
  width: 100px;
}
.small {
  font-size: var(--text-sm);
  margin: 0;
}
.ro {
  align-self: end;
  min-height: var(--control-height);
}
.ro span,
.advanced span {
  display: grid;
}
.disclosure {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  width: fit-content;
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-text-muted);
  font: inherit;
  font-weight: var(--weight-medium);
  cursor: pointer;
}
.advanced {
  display: grid;
  gap: var(--space-2);
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-muted);
}
.check small {
  font-size: var(--text-xs);
}
</style>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { api, type McpStatus } from "../lib/api.ts";
import { clientSetup, type McpClient } from "../lib/mcp.ts";
import { errorText, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/**
 * Turns DBober's MCP server on and off, decides what its clients may do, and shows how to connect
 * one. The token is shown only right after it is made: the server keeps just a hash of it.
 */
const emit = defineEmits<{ close: [] }>();

const status = ref<McpStatus | null>(null);
const token = ref<string | null>(null);
const client = ref<McpClient>("claude-code");
const port = ref("");
const busy = ref(false);
const error = ref<string | null>(null);

const CLIENTS: { value: McpClient; label: string; hint: string }[] = [
  { value: "claude-code", label: "Claude Code", hint: "Run this once in a terminal." },
  { value: "claude-desktop", label: "Claude Desktop", hint: "Add this to claude_desktop_config.json (Settings, Developer, Edit config), then restart Claude. It needs Node.js." },
  { value: "other", label: "Other clients", hint: "Most clients take a JSON config like this one. Transport: Streamable HTTP." },
];

const url = computed(() => status.value?.url ?? `${window.location.origin}/mcp`);
const setup = computed(() => clientSetup(client.value, url.value, token.value));

async function run(work: () => Promise<void>) {
  busy.value = true;
  error.value = null;
  try {
    await work();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

function show(next: McpStatus) {
  status.value = next;
  port.value = String(next.port ?? "");
}

onMounted(() => run(async () => show(await api.mcp.status())));

async function makeToken() {
  const made = await api.mcp.newToken();
  token.value = made.token;
  show(made.status);
}

const set = (patch: Partial<Pick<McpStatus, "enabled" | "manage" | "writeData">> & { port?: number }) =>
  run(async () => {
    try {
      show(await api.mcp.update(patch));
    } catch (e) {
      // The checkboxes go back to what is saved.
      show(await api.mcp.status());
      throw e;
    }
    if (patch.enabled && !status.value!.hasToken) await makeToken();
  });

const checked = (event: Event) => (event.target as HTMLInputElement).checked;

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied.`, "success");
  } catch {
    error.value = "Could not copy. Select the text and copy it yourself.";
  }
}
</script>

<template>
  <Modal
    title="MCP server"
    description="Lets AI tools such as Claude Code use DBober: its connections, projects, semantic models, knowledge and reports."
    width="620px"
    @close="emit('close')"
  >
    <div v-if="status" class="mcp">
      <label class="check mcp__check">
        <input type="checkbox" :checked="status.enabled" :disabled="busy" @change="set({ enabled: checked($event) })" />
        <span>
          <strong>Turn on the MCP server</strong>
          <small class="faint">Clients need its token.{{ status.port ? " It answers on this computer only, while DBober is open." : "" }}</small>
        </span>
      </label>

      <template v-if="status.enabled">
        <p v-if="status.error" class="notice notice--danger" role="alert">{{ status.error }}</p>

        <fieldset class="mcp__group">
          <legend>What clients may do</legend>
          <label class="check mcp__check">
            <input type="checkbox" checked disabled />
            <span>
              Read
              <small class="faint">Schemas, rows (read-only queries), projects, models, knowledge and reports, on connections with assistant access.</small>
            </span>
          </label>
          <label class="check mcp__check">
            <input type="checkbox" :checked="status.manage" :disabled="busy" @change="set({ manage: checked($event) })" />
            <span>
              Change what DBober stores
              <small class="faint">Add, edit and delete connections, projects, semantic models, knowledge and reports. Saved passwords are never shown.</small>
            </span>
          </label>
          <label class="check mcp__check">
            <input type="checkbox" :checked="status.writeData" :disabled="busy" @change="set({ writeData: checked($event) })" />
            <span>
              Change data in databases and storage
              <small class="faint">INSERT, UPDATE, DELETE, DDL, blobs, queues. Read-only connections still refuse.</small>
            </span>
          </label>
          <p v-if="status.writeData" class="notice notice--warning">
            DBober does not ask before these run, unlike with its own assistant. Only your MCP client's own prompts do. Mark production connections as read-only.
          </p>
        </fieldset>

        <section class="mcp__group" aria-label="Connect a client">
          <h3>Connect a client</h3>
          <form v-if="status.port" class="mcp__row" @submit.prevent="set({ port: Number(port) })">
            <label for="mcp-port" class="small muted">Port</label>
            <input id="mcp-port" v-model="port" class="input input--sm mono mcp__port" inputmode="numeric" />
            <button v-if="port !== String(status.port)" class="btn btn--sm" type="submit" :disabled="busy">Change</button>
            <span v-if="port !== String(status.port)" class="small faint">Clients then need the new address.</span>
          </form>

          <p v-if="token" class="notice notice--success" role="status">
            <span>This is the only time the token is shown. Copy the setup below, or <button class="link-btn" type="button" @click="copy(token, 'Token')">copy just the token</button>.</span>
          </p>
          <div v-else class="mcp__row">
            <span class="small muted">The token was shown when it was made. If you don't have it, make a new one; the old one stops working.</span>
            <button class="btn btn--sm" type="button" :disabled="busy" @click="run(makeToken)"><Icon name="key" :size="13" /> New token</button>
          </div>

          <div class="segmented" role="tablist" aria-label="Client">
            <button v-for="c in CLIENTS" :key="c.value" class="segmented__item" type="button" role="tab" :aria-selected="client === c.value" @click="client = c.value">{{ c.label }}</button>
          </div>
          <p class="small muted">{{ CLIENTS.find((c) => c.value === client)!.hint }}</p>
          <div class="mcp__code">
            <pre class="mono" tabindex="0">{{ setup }}</pre>
            <button class="btn btn--sm" type="button" @click="copy(setup, 'Setup')"><Icon name="copy" :size="13" /> Copy</button>
          </div>
          <p class="small faint" role="status">
            {{ status.lastUsedAt ? `Last used ${new Date(status.lastUsedAt).toLocaleString()}${status.lastClient ? ` by ${status.lastClient}` : ""}.` : "No client has connected since DBober started." }}
          </p>
        </section>

        <p class="small muted">What a client reads goes to the AI model it uses. Keep a connection out by turning off its assistant access in the connection dialog.</p>
      </template>
    </div>
    <span v-else-if="!error" class="spinner" />
    <p v-if="error" class="notice notice--danger" role="alert">{{ error }}</p>
    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Done</button>
    </template>
  </Modal>
</template>

<style scoped>
.mcp,
.mcp__group {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-3);
}
.mcp__group {
  margin: 0;
  padding: var(--space-3) 0 0;
  border: 0;
  border-top: var(--border-width) solid var(--color-border);
}
.mcp__group legend {
  float: left;
  padding: 0;
}
.mcp__group legend,
.mcp__group h3 {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-strong);
}
.mcp p {
  margin: 0;
}
.mcp__check {
  align-items: flex-start;
}
.mcp__check input {
  flex: none;
  margin-top: 2px;
}
.mcp__check small {
  display: block;
  font-size: var(--text-xs);
}
.mcp__row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.mcp__row > span {
  flex: 1;
}
.mcp__row .btn {
  flex: none;
}
.mcp__port {
  width: 9ch;
}
.mcp .segmented {
  justify-self: start;
}
.mcp__code {
  position: relative;
}
.mcp__code pre {
  max-height: 260px;
  margin: 0;
  padding: var(--space-3);
  padding-right: 88px;
  overflow: auto;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  font-size: var(--text-sm);
  white-space: pre-wrap;
  word-break: break-all;
}
.mcp__code .btn {
  position: absolute;
  top: var(--space-2);
  right: var(--space-2);
}
</style>

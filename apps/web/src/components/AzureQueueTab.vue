<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { api, type QueueInfo, type QueueMessage } from "../lib/api.ts";
import { askAi, connectionById, errorText, schemaVersion, toast, type Tab } from "../lib/state.ts";
import AzurePane from "./AzurePane.vue";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** The front of a queue (peeked, so nothing changes), plus send, dequeue and clear. */
const props = defineProps<{ tab: Tab }>();
const queue = computed(() => props.tab.table!);
const conn = computed(() => connectionById(props.tab.connectionId));
const readOnly = computed(() => Boolean(conn.value?.readOnly));

const info = ref<QueueInfo | null>(null);
const messages = ref<QueueMessage[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const selectedId = ref<string | null>(null);
const showDecoded = ref(true);
const busy = ref(false);

async function load() {
  loading.value = true;
  error.value = null;
  try {
    const [i, m] = await Promise.all([api.azure.queue(props.tab.connectionId, queue.value), api.azure.peek(props.tab.connectionId, queue.value, 32)]);
    info.value = i;
    messages.value = m;
    if (selectedId.value && !m.some((x) => x.messageId === selectedId.value)) selectedId.value = null;
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}

watch(() => [props.tab.connectionId, queue.value, schemaVersion.value], () => void load(), { immediate: true });

const selected = computed(() => messages.value.find((m) => m.messageId === selectedId.value) ?? null);
const body = (m: QueueMessage) => (showDecoded.value && m.decoded !== undefined ? m.decoded : m.messageText);
const preview = (m: QueueMessage) => {
  const s = body(m).replace(/\s+/g, " ");
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
};
const fullBody = computed(() => {
  if (!selected.value) return "";
  const text = body(selected.value);
  try {
    return /^\s*[[{]/.test(text) ? JSON.stringify(JSON.parse(text), null, 2) : text;
  } catch {
    return text;
  }
});
const formatDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "");
const hasEncoded = computed(() => messages.value.some((m) => m.decoded !== undefined));

// Writes ------------------------------------------------------------------------------

const TTLS = [
  { label: "7 days (the default)", value: 0 },
  { label: "1 hour", value: 3600 },
  { label: "1 day", value: 86_400 },
  { label: "30 days", value: 2_592_000 },
  { label: "Never expires", value: -1 },
];
const composer = ref<null | { text: string; base64: boolean; ttl: number; delay: number; error: string | null }>(null);

function openComposer() {
  composer.value = { text: "", base64: hasEncoded.value, ttl: 0, delay: 0, error: null };
}

async function send() {
  const c = composer.value!;
  busy.value = true;
  c.error = null;
  try {
    await api.azure.send(props.tab.connectionId, queue.value, { text: c.text, base64: c.base64, ttlSeconds: c.ttl || undefined, visibilityDelaySeconds: c.delay || undefined });
    composer.value = null;
    toast(c.delay ? `Sent. It becomes visible in ${c.delay} s.` : "Sent.", "success");
    await load();
  } catch (e) {
    c.error = errorText(e);
  } finally {
    busy.value = false;
  }
}

function formatJson() {
  const c = composer.value!;
  try {
    c.text = JSON.stringify(JSON.parse(c.text), null, 2);
  } catch {
    toast("That is not JSON.", "danger");
  }
}

async function dequeue() {
  if (!confirm(`Take the next message off ${queue.value} and delete it? A consumer will never see it.`)) return;
  busy.value = true;
  try {
    const removed = await api.azure.dequeue(props.tab.connectionId, queue.value, 1);
    toast(removed.length ? "Removed the next message." : "The queue had no visible message.", removed.length ? "success" : "info");
    await load();
  } catch (e) {
    toast(errorText(e), "danger");
  } finally {
    busy.value = false;
  }
}

async function clear() {
  if (!confirm(`Delete every message in ${queue.value}${info.value?.approximateMessagesCount ? ` (about ${info.value.approximateMessagesCount})` : ""}? This can't be undone.`)) return;
  busy.value = true;
  try {
    await api.azure.clear(props.tab.connectionId, queue.value);
    toast(`Cleared ${queue.value}.`, "success");
    await load();
  } catch (e) {
    toast(errorText(e), "danger");
  } finally {
    busy.value = false;
  }
}

async function copyBody() {
  await navigator.clipboard?.writeText(fullBody.value);
  toast("Copied the message.", "info", 1500);
}

function ask() {
  askAi(`What is waiting in the queue "${queue.value}"? Summarise the messages, and point out anything that looks stuck or poisoned (high dequeue counts, old messages).`);
}
</script>

<template>
  <AzurePane :connection-id="tab.connectionId" icon="queue" kind="Queue" :name="queue">
    <template #actions>
      <button class="btn btn--ghost btn--sm" type="button" @click="ask"><Icon name="sparkles" :size="14" /> Ask AI</button>
    </template>

    <div class="toolbar">
      <span class="stat">
        <strong class="num">{{ info?.approximateMessagesCount?.toLocaleString() ?? "–" }}</strong>
        <span class="muted">message{{ info?.approximateMessagesCount === 1 ? "" : "s" }} (approximate)</span>
      </span>
      <span class="toolbar__sep" />
      <button class="btn btn--ghost btn--sm" type="button" title="Peek again" @click="load"><Icon name="refresh" :size="14" /> Refresh</button>
      <label v-if="hasEncoded" class="check small">
        <input v-model="showDecoded" type="checkbox" />
        Decode base64
      </label>
      <span class="toolbar__spacer" />
      <template v-if="!readOnly">
        <button class="btn btn--sm" type="button" :disabled="busy" @click="openComposer"><Icon name="send" :size="14" /> Send message</button>
        <button class="btn btn--ghost btn--sm" type="button" :disabled="busy || !messages.length" @click="dequeue">Dequeue next</button>
        <button class="btn btn--danger btn--sm" type="button" :disabled="busy || !messages.length" @click="clear"><Icon name="trash" :size="14" /> Clear</button>
      </template>
    </div>

    <div v-if="error" class="notice notice--danger body-notice" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>

    <div class="split" :class="{ 'split--panel': selected }">
      <div class="list scroll">
        <table v-if="messages.length" class="msgs">
          <thead>
            <tr>
              <th scope="col" class="r">#</th>
              <th scope="col">Inserted</th>
              <th scope="col">Expires</th>
              <th scope="col" class="r" title="How many times consumers have received it">Dequeues</th>
              <th scope="col">Body</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(m, i) in messages"
              :key="m.messageId"
              class="row"
              :class="{ 'row--on': selectedId === m.messageId }"
              :aria-selected="selectedId === m.messageId"
              tabindex="0"
              @click="selectedId = m.messageId"
              @keydown.enter="selectedId = m.messageId"
            >
              <td class="r num faint">{{ i + 1 }}</td>
              <td class="nowrap">{{ formatDate(m.insertedOn) }}</td>
              <td class="nowrap muted">{{ formatDate(m.expiresOn) }}</td>
              <td class="r num">
                <span :class="{ 'badge badge--warning': m.dequeueCount >= 5 }" :title="m.dequeueCount >= 5 ? 'Received many times: it may be failing in its consumer' : undefined">{{ m.dequeueCount }}</span>
              </td>
              <td class="body mono">{{ preview(m) }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else-if="!loading && !error" class="empty">
          <h2>No visible messages</h2>
          <p>
            {{ info?.approximateMessagesCount ? "Messages a consumer is working on stay hidden until their visibility timeout ends." : "The queue is empty." }}
          </p>
          <button v-if="!readOnly" class="btn btn--primary" type="button" @click="openComposer"><Icon name="send" :size="14" /> Send a message</button>
        </div>
        <div v-else-if="loading" class="empty"><span class="spinner" /></div>
        <p v-if="messages.length" class="faint small foot">Peeking shows up to the first 32 visible messages and leaves them where they are.</p>
      </div>

      <aside v-if="selected" class="panel" aria-label="Message">
        <header class="panel__head">
          <strong>Message</strong>
          <span class="faint small mono">{{ selected.messageId }}</span>
          <span class="toolbar__spacer" />
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Copy the message" title="Copy" @click="copyBody"><Icon name="copy" :size="14" /></button>
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close the message" @click="selectedId = null"><Icon name="x" /></button>
        </header>
        <div class="panel__body scroll">
          <p v-if="selected.decoded !== undefined" class="small muted">
            Stored as base64{{ showDecoded ? ", shown decoded" : "" }}.
            <button class="link" type="button" @click="showDecoded = !showDecoded">{{ showDecoded ? "Show as stored" : "Decode" }}</button>
          </p>
          <pre class="msg">{{ fullBody }}</pre>
          <dl class="props">
            <dt>Inserted</dt>
            <dd>{{ formatDate(selected.insertedOn) }}</dd>
            <dt>Expires</dt>
            <dd>{{ formatDate(selected.expiresOn) }}</dd>
            <dt>Dequeue count</dt>
            <dd class="num">{{ selected.dequeueCount }}</dd>
            <dt>Size</dt>
            <dd class="num">{{ selected.messageText.length.toLocaleString() }} characters</dd>
          </dl>
        </div>
      </aside>
    </div>

    <Modal v-if="composer" :title="`Send to ${queue}`" width="560px" @close="composer = null">
      <form id="send-message" class="form" @submit.prevent="send">
        <label class="field">
          <span>Message</span>
          <textarea v-model="composer.text" class="textarea mono" rows="8" spellcheck="false" placeholder='{"orderId": 42}' autofocus />
          <small>Up to 64 KB once stored.</small>
        </label>
        <div class="frow">
          <label class="check">
            <input v-model="composer.base64" type="checkbox" />
            <span>Base64-encode it <small class="faint">(Azure Functions queue triggers expect this)</small></span>
          </label>
          <span class="toolbar__spacer" />
          <button v-if="/^\s*[[{]/.test(composer.text)" class="btn btn--ghost btn--sm" type="button" @click="formatJson"><Icon name="code" :size="14" /> Format JSON</button>
        </div>
        <div class="frow">
          <label class="field grow">
            <span>Time to live</span>
            <select v-model.number="composer.ttl" class="select">
              <option v-for="t in TTLS" :key="t.value" :value="t.value">{{ t.label }}</option>
            </select>
          </label>
          <label class="field grow">
            <span>Hidden for (seconds)</span>
            <input v-model.number="composer.delay" class="input num" type="number" min="0" max="604800" />
          </label>
        </div>
        <div v-if="composer.error" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ composer.error }}</pre></div>
      </form>
      <template #footer>
        <span class="toolbar__spacer" />
        <button class="btn btn--ghost" type="button" @click="composer = null">Cancel</button>
        <button class="btn btn--primary" type="submit" form="send-message" :disabled="busy || !composer.text">
          <span v-if="busy" class="spinner" /> Send message
        </button>
      </template>
    </Modal>
  </AzurePane>
</template>

<style scoped>
.stat {
  display: inline-flex;
  align-items: baseline;
  gap: var(--space-1);
  font-size: var(--text-sm);
}
.stat strong {
  font-size: var(--text-lg);
}
.body-notice {
  margin: var(--space-2);
}
.split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
}
.split--panel {
  grid-template-columns: minmax(0, 1fr) minmax(320px, 440px);
}
.list {
  position: relative;
  min-height: 0;
  background: var(--color-surface);
}
.msgs {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
  table-layout: auto;
}
.msgs th {
  position: sticky;
  top: 0;
  height: var(--row-height);
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
  color: var(--color-text-muted);
  font-weight: var(--weight-medium);
  text-align: left;
  white-space: nowrap;
}
.msgs td {
  height: var(--row-height);
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
}
.row {
  cursor: pointer;
}
.row:hover td {
  background: var(--color-surface-hover);
}
.row:focus-visible {
  outline: 2px solid var(--color-focus);
  outline-offset: -2px;
}
.row--on td {
  background: var(--color-surface-selected);
}
.body {
  max-width: 0;
  width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.r {
  text-align: right;
}
.nowrap {
  white-space: nowrap;
}
.foot {
  margin: var(--space-2) var(--space-3);
}
.panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.panel__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 38px;
  padding: 0 var(--space-2) 0 var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
}
.panel__head .mono {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.panel__body {
  display: grid;
  align-content: start;
  gap: var(--space-3);
  flex: 1;
  min-height: 0;
  padding: var(--space-3);
}
.msg {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  font-size: var(--text-sm);
  white-space: pre-wrap;
  word-break: break-word;
}
.props {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: var(--space-1) var(--space-3);
  margin: 0;
  font-size: var(--text-sm);
}
.props dt {
  color: var(--color-text-muted);
}
.props dd {
  margin: 0;
}
.link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-accent);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
}
.form {
  display: grid;
  gap: var(--space-3);
}
.frow {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.grow {
  flex: 1;
}
.small {
  font-size: var(--text-sm);
}
.check small {
  font-size: var(--text-xs);
}
</style>

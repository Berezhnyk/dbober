<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { api, type LogEntry, type LogKind, type LogsPage } from "../lib/api.ts";
import { exportLogs, LOG_KINDS } from "../lib/logs.ts";
import { errorText } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** DBober's own log: slow queries, failures, exceptions and errors it worked around. Exports as a text file. */
const emit = defineEmits<{ close: [] }>();

const page = ref<LogsPage | null>(null);
const kind = ref<LogKind | "all">("all");
const loading = ref(false);
const exporting = ref(false);
const error = ref<string | null>(null);

const shown = computed(() => (page.value?.entries ?? []).filter((e) => kind.value === "all" || e.kind === kind.value));
const counts = computed(() => {
  const out: Partial<Record<LogKind, number>> = {};
  for (const e of page.value?.entries ?? []) out[e.kind] = (out[e.kind] ?? 0) + 1;
  return out;
});

async function load() {
  loading.value = true;
  error.value = null;
  try {
    page.value = await api.logs();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}

async function onExport() {
  exporting.value = true;
  error.value = null;
  try {
    await exportLogs();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    exporting.value = false;
  }
}

function time(at: string) {
  const d = new Date(at);
  const clock = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? clock : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${clock}`;
}

const seconds = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

function tone(e: LogEntry) {
  return e.level === "error" ? "badge--danger" : e.level === "warn" ? "badge--warning" : "";
}

const summary = (e: LogEntry) => (e.kind === "slow" ? (e.sql ?? e.action ?? e.source ?? e.message) : e.message);

onMounted(load);
</script>

<template>
  <Modal title="Logs" :description="`Slow queries (${seconds(page?.slowMs ?? 1000)} or more), failed ones, exceptions, and errors DBober worked around.`" width="820px" @close="emit('close')">
    <div class="logs__bar">
      <label>
        <span class="sr-only">Show</span>
        <select v-model="kind" class="select select--sm">
          <option value="all">All events</option>
          <option v-for="(label, k) in LOG_KINDS" :key="k" :value="k">{{ label }} ({{ counts[k] ?? 0 }})</option>
        </select>
      </label>
      <span v-if="page && page.total > page.entries.length" class="faint small">Latest {{ page.entries.length }} of {{ page.total }}. The export has all of them.</span>
      <span class="logs__spacer" />
      <button class="btn btn--ghost btn--sm" type="button" :disabled="loading" @click="load"><Icon name="refresh" :size="13" /> Refresh</button>
    </div>

    <p v-if="error" class="logs__error" role="alert">{{ error }}</p>
    <div class="logs__list scroll">
      <details v-for="(e, i) in shown" :key="`${e.at}-${i}`" class="logs__item">
        <summary>
          <Icon name="chevronRight" :size="12" class="logs__chevron" />
          <time class="faint num" :datetime="e.at">{{ time(e.at) }}</time>
          <span class="badge logs__kind" :class="tone(e)">{{ LOG_KINDS[e.kind] }}</span>
          <span class="logs__text" :class="{ mono: e.kind === 'slow' }">{{ summary(e) }}</span>
          <span v-if="e.durationMs !== undefined" class="num muted">{{ seconds(e.durationMs) }}</span>
        </summary>
        <dl>
          <template v-if="e.kind !== 'slow'"><dt>Message</dt><dd>{{ e.message }}</dd></template>
          <template v-if="e.code"><dt>Code</dt><dd class="mono">{{ e.code }}</dd></template>
          <template v-if="e.connection"><dt>Connection</dt><dd>{{ e.connection }}</dd></template>
          <template v-if="e.action"><dt>Doing</dt><dd>{{ e.action }}</dd></template>
          <template v-if="e.rows !== undefined"><dt>Rows</dt><dd class="num">{{ e.rows }}</dd></template>
          <template v-if="e.sql"><dt>SQL</dt><dd class="mono logs__pre">{{ e.sql }}</dd></template>
          <template v-if="e.stack"><dt>Stack</dt><dd class="mono logs__pre">{{ e.stack }}</dd></template>
          <template v-if="e.source"><dt>From</dt><dd class="mono logs__pre">{{ e.source }}</dd></template>
        </dl>
      </details>
      <p v-if="page && !shown.length" class="logs__none faint">{{ kind === "all" ? "Nothing logged yet." : "No events of this kind." }}</p>
      <p v-else-if="!page && loading" class="logs__none"><span class="spinner" /></p>
    </div>
    <p class="small muted">Values in queries and errors are replaced by <code>?</code>, and passwords, keys and tokens are left out. The names of your servers, connections, databases, tables and columns are in the file, so check it before you share it.</p>

    <template #footer>
      <button class="btn" type="button" @click="emit('close')">Close</button>
      <button class="btn btn--primary" type="button" :disabled="exporting" @click="onExport">
        <span v-if="exporting" class="spinner" />
        <Icon v-else name="download" :size="14" /> Export logs
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.logs__bar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}
.logs__spacer {
  flex: 1;
}
.logs__list {
  height: 46vh;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
}
.logs__item + .logs__item {
  border-top: var(--border-width) solid var(--color-border);
}
.logs__item summary {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--row-height);
  padding: 0 var(--space-2);
  font-size: var(--text-sm);
  list-style: none;
  cursor: pointer;
}
.logs__item summary::-webkit-details-marker {
  display: none;
}
.logs__item summary:hover {
  background: var(--color-surface-hover);
}
.logs__item[open] .logs__chevron {
  transform: rotate(90deg);
}
.logs__item time,
.logs__chevron,
.logs__kind {
  flex: none;
}
.logs__text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.logs__item dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: var(--space-1) var(--space-3);
  margin: 0;
  padding: var(--space-2) var(--space-3) var(--space-3) var(--space-5);
  background: var(--color-surface-muted);
  font-size: var(--text-sm);
}
.logs__item dt {
  color: var(--color-text-muted);
}
.logs__item dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.logs__pre {
  white-space: pre-wrap;
}
.logs__none {
  padding: var(--space-4);
  text-align: center;
}
.logs__error {
  margin: 0 0 var(--space-2);
  color: var(--color-danger);
}
.small {
  margin: var(--space-2) 0 0;
  font-size: var(--text-sm);
}
.logs__bar .small {
  margin: 0;
}
</style>

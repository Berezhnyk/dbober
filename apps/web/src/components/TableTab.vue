<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { api, type TableDetails } from "../lib/api.ts";
import { askAi, connectionById, errorText, openQueryTab, schemaVersion, toast, type Tab } from "../lib/state.ts";
import DeltaHistoryView from "./DeltaHistory.vue";
import Icon from "./Icon.vue";
import TableData from "./TableData.vue";
import TableStructure from "./TableStructure.vue";

const props = defineProps<{ tab: Tab }>();

const details = shallowRef<TableDetails | null>(null);
const error = ref<string | null>(null);

const isDelta = computed(() => connectionById(props.tab.connectionId)?.kind === "delta");

/** What `details` were loaded for. */
let loadedFor = "";
async function load() {
  const key = loadKey.value;
  loadedFor = key;
  error.value = null;
  try {
    const result = await api.table(props.tab.connectionId, props.tab.database!, props.tab.table!);
    if (loadedFor === key) details.value = result;
  } catch (e) {
    if (loadedFor !== key) return;
    error.value = errorText(e);
    loadedFor = "";
  }
}
const loadKey = computed(() => JSON.stringify([props.tab.connectionId, props.tab.database, props.tab.table, schemaVersion.value]));
/**
 * A Delta table's details read its whole transaction log, competing with the rows for the
 * connection, so they load once a view that shows them opens. The Data view needs none.
 */
const wanted = computed(() => !isDelta.value || (props.tab.view ?? "data") !== "data");
watch(
  [loadKey, wanted],
  () => {
    if (loadedFor === loadKey.value) return;
    if (!wanted.value) details.value = null;
    else void load();
  },
  { immediate: true },
);

const VIEWS = computed(() => [
  { id: "data", label: "Data", icon: "table" } as const,
  { id: "structure", label: "Structure", icon: "columns" } as const,
  ...(isDelta.value ? [{ id: "history", label: "History", icon: "history" } as const] : []),
  { id: "ddl", label: "DDL", icon: "code" } as const,
]);

/** The table as it is written in a new query: DuckDB SQL for Delta Lake, MySQL otherwise. */
const tableRef = computed(() => {
  const q = (n: string) => `"${n.replaceAll('"', '""')}"`;
  if (!isDelta.value) return `\`${props.tab.table}\``;
  return props.tab.database === "main" ? q(props.tab.table!) : `${q(props.tab.database!)}.${q(props.tab.table!)}`;
});

async function copyDdl() {
  await navigator.clipboard?.writeText(details.value?.ddl ?? "");
  toast("Copied the DDL.");
}

function ask() {
  if (isDelta.value) {
    askAi(`Tell me about the Delta table ${props.tab.database}.${props.tab.table}: what it holds, how it is partitioned, and what its recent history shows.`);
    return;
  }
  askAi(`Tell me about the table \`${props.tab.database}\`.\`${props.tab.table}\`: what it holds, how it relates to other tables, and anything that looks off in its structure or indexes.`);
}
</script>

<template>
  <div class="table-tab">
    <div class="views" role="tablist" aria-label="Table views">
      <button
        v-for="v in VIEWS"
        :key="v.id"
        class="views__tab"
        role="tab"
        type="button"
        :aria-selected="(tab.view ?? 'data') === v.id"
        @click="tab.view = v.id"
      >
        <Icon :name="v.icon" :size="14" /> {{ v.label }}
      </button>
      <span class="views__path faint mono">{{ tab.database }}.{{ tab.table }}</span>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--sm" type="button" @click="openQueryTab(tab.connectionId, tab.database, `SELECT *\nFROM ${tableRef}\nLIMIT 100;`, tab.table)">
        <Icon name="code" :size="14" /> New query
      </button>
      <button class="btn btn--ghost btn--sm" type="button" @click="ask"><Icon name="sparkles" :size="14" /> Ask AI</button>
    </div>
    <div class="table-tab__body">
      <TableData v-if="(tab.view ?? 'data') === 'data'" :tab="tab" />
      <TableStructure v-else-if="tab.view === 'structure'" :tab="tab" :details="details" :error="error" @reload="load" />
      <DeltaHistoryView v-else-if="tab.view === 'history'" :tab="tab" :details="details" />
      <div v-else class="ddl">
        <div class="toolbar">
          <span class="toolbar__spacer" />
          <button class="btn btn--ghost btn--sm" type="button" @click="copyDdl"><Icon name="copy" :size="14" /> Copy</button>
        </div>
        <pre class="ddl__code scroll">{{ details?.ddl ?? error ?? "Loading…" }}</pre>
      </div>
    </div>
  </div>
</template>

<style scoped>
.table-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.views {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  min-height: 38px;
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.views__tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 var(--space-3);
  border: 0;
  border-radius: var(--radius-md);
  background: none;
  color: var(--color-text-muted);
  font: inherit;
  font-weight: var(--weight-medium);
  cursor: pointer;
}
.views__tab:hover {
  background: var(--color-surface-hover);
}
.views__tab[aria-selected="true"] {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}
.views__path {
  margin-left: var(--space-2);
  font-size: var(--text-sm);
}
.table-tab__body {
  flex: 1;
  min-height: 0;
}
.ddl {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.ddl__code {
  flex: 1;
  margin: 0;
  padding: var(--space-4);
  background: var(--color-surface);
  font-size: var(--text-md);
  line-height: 1.6;
}
</style>

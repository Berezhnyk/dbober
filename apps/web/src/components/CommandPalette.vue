<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import type { IconName } from "../lib/icons.ts";
import { activeTab, currentConnection, openAzureTab, openQueryTab, openRelationsTab, openTableTab, state } from "../lib/state.ts";
import Icon from "./Icon.vue";

/** Cmd/Ctrl+K: jump to any loaded table, or run a command. */
const emit = defineEmits<{ close: [] }>();
const query = ref("");
const index = ref(0);
const input = ref<HTMLInputElement>();

interface Item {
  label: string;
  detail?: string;
  icon: IconName;
  run: () => void;
}

const items = computed<Item[]>(() => {
  const out: Item[] = [];
  const conn = [currentConnection.value, ...state.connections].find((c) => c && c.kind !== "azure-storage");
  const db = activeTab.value?.database ?? conn?.database ?? null;
  if (conn) out.push({ label: "New query", detail: `${conn.name}${db ? ` / ${db}` : ""}`, icon: "code", run: () => openQueryTab(conn.id, db) });
  if (conn && db) out.push({ label: "Relations diagram", detail: db, icon: "graph", run: () => openRelationsTab(conn.id, db) });
  out.push({ label: "New connection", icon: "plus", run: () => (state.connectionDialog = { mode: "create" }) });
  out.push({ label: state.aiOpen ? "Hide the assistant" : "Show the assistant", icon: "sparkles", run: () => (state.aiOpen = !state.aiOpen) });
  out.push({ label: "Logs", detail: "slow queries and errors", icon: "logs", run: () => (state.logsDialog = true) });
  out.push({ label: "Theme: light", icon: "sun", run: () => (state.theme = "light") });
  out.push({ label: "Theme: dark", icon: "moon", run: () => (state.theme = "dark") });
  out.push({ label: "Theme: follow the system", icon: "monitor", run: () => (state.theme = "system") });
  for (const [key, tables] of Object.entries(state.tables)) {
    if (!Array.isArray(tables)) continue;
    const [connectionId, ...rest] = key.split(":");
    const database = rest.join(":");
    const c = state.connections.find((x) => x.id === connectionId);
    if (!c) continue;
    for (const t of tables) out.push({ label: t.name, detail: `${c.name} / ${database}`, icon: t.type === "view" ? "view" : "table", run: () => openTableTab(c.id, database, t.name) });
  }
  for (const [connectionId, r] of Object.entries(state.azure)) {
    const c = state.connections.find((x) => x.id === connectionId);
    if (!c || "error" in r) continue;
    const groups = [
      { list: r.tables, kind: "table", icon: "table", what: "table" },
      { list: r.containers, kind: "container", icon: "box", what: "container" },
      { list: r.queues, kind: "queue", icon: "queue", what: "queue" },
    ] as const;
    for (const g of groups) {
      if (!Array.isArray(g.list)) continue;
      for (const name of g.list) out.push({ label: name, detail: `${c.name} / ${g.what}`, icon: g.icon, run: () => openAzureTab(c.id, g.kind, name) });
    }
  }
  return out;
});

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return items.value.slice(0, 50);
  return items.value
    .map((item) => ({ item, score: score(item.label.toLowerCase(), q) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 50)
    .map((x) => x.item);
});

function score(text: string, q: string): number {
  if (text === q) return 100;
  if (text.startsWith(q)) return 50;
  if (text.includes(q)) return 25;
  let i = 0;
  for (const ch of text) if (ch === q[i]) i++;
  return i === q.length ? 5 : 0;
}

function choose(item: Item | undefined) {
  if (!item) return;
  item.run();
  emit("close");
}

function onKey(event: KeyboardEvent) {
  if (event.key === "ArrowDown") {
    event.preventDefault();
    index.value = Math.min(index.value + 1, filtered.value.length - 1);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    index.value = Math.max(index.value - 1, 0);
  } else if (event.key === "Enter") {
    event.preventDefault();
    choose(filtered.value[index.value]);
  } else if (event.key === "Escape") emit("close");
}

onMounted(() => nextTick(() => input.value?.focus()));
</script>

<template>
  <div class="palette-backdrop" @mousedown.self="emit('close')">
    <div class="palette" role="dialog" aria-label="Command palette">
      <div class="palette__search">
        <Icon name="search" class="faint" />
        <input
          ref="input"
          v-model="query"
          class="palette__input"
          placeholder="Jump to a table or run a command"
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          :aria-activedescendant="`palette-${index}`"
          @input="index = 0"
          @keydown="onKey"
        />
        <kbd class="key">esc</kbd>
      </div>
      <ul id="palette-list" class="palette__list scroll" role="listbox">
        <li
          v-for="(item, i) in filtered"
          :id="`palette-${i}`"
          :key="`${item.label}-${item.detail}-${i}`"
          class="palette__item"
          role="option"
          :aria-selected="i === index"
          @mousemove="index = i"
          @click="choose(item)"
        >
          <Icon :name="item.icon" :size="14" />
          <span class="palette__label">{{ item.label }}</span>
          <span v-if="item.detail" class="palette__detail faint">{{ item.detail }}</span>
        </li>
        <li v-if="filtered.length === 0" class="palette__none faint">Nothing matches. Open a database in the sidebar to search its tables.</li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 12vh;
  background: rgb(10 14 22 / 0.35);
}
.palette {
  width: min(600px, calc(100vw - 32px));
  overflow: hidden;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: var(--shadow-lg);
}
.palette__search {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
}
.palette__input {
  flex: 1;
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  font-size: var(--text-lg);
  outline: none;
}
.palette__list {
  max-height: 360px;
  margin: 0;
  padding: var(--space-1);
  list-style: none;
}
.palette__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 32px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.palette__item[aria-selected="true"] {
  background: var(--color-accent-soft);
}
.palette__label {
  font-weight: var(--weight-medium);
}
.palette__detail {
  margin-left: auto;
  font-size: var(--text-sm);
}
.palette__none {
  padding: var(--space-3);
}
</style>

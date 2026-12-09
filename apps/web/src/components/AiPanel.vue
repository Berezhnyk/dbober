<script setup lang="ts">
import { AgentChat, createAgentClient, createAgentStore, type UiAction } from "@klymbak/vue";
import "@klymbak/vue/style.css";
import { computed, watch } from "vue";
import type { AzureKind } from "../lib/api.ts";
import { activeTab, connectionById, isDark, openAzureTab, openQueryTab, openRelationsTab, refreshSchema, state } from "../lib/state.ts";
import Icon from "./Icon.vue";

/**
 * The klymbak assistant, docked on the right. It is told what is on screen (connection,
 * database, open table or the editor's SQL) with every message, so "this table" just works.
 */
const store = createAgentStore({ client: createAgentClient({ baseUrl: "/api/agent", credentials: "same-origin" }) });

const context = computed(() => {
  const tab = activeTab.value;
  if (!tab) {
    const names = state.connections.map((c) => `${c.name} (${c.kind}, id ${c.id})`).join(", ");
    return names ? `No tab is open. Saved connections: ${names}.` : "No connections are saved yet.";
  }
  const conn = connectionById(tab.connectionId);
  if (conn?.kind === "azure-storage") {
    const lines = [
      `Azure Storage connection: ${conn.name} (connection_id ${tab.connectionId}, account ${conn.azure?.accountName ?? "from its connection string"}${conn.readOnly ? ", read-only" : ""})`,
    ];
    if (tab.kind === "azure-table") lines.push(`Open: the Azure table "${tab.table}"`);
    if (tab.kind === "azure-container") lines.push(`Open: the blob container "${tab.table}"${tab.prefix ? `, in the folder "${tab.prefix}"` : ""}`);
    if (tab.kind === "azure-queue") lines.push(`Open: the queue "${tab.table}"`);
    return lines.join("\n");
  }
  const lines = [
    `Connection: ${conn?.name ?? "unknown"} (connection_id ${tab.connectionId}, ${conn?.host}:${conn?.port}${conn?.readOnly ? ", read-only" : ""})`,
    tab.database ? `Database: ${tab.database}` : "No database selected",
  ];
  if (tab.kind === "table") lines.push(`Open table: ${tab.table} (${tab.view ?? "data"} view)`);
  if (tab.kind === "relations") lines.push("Open: the relations diagram of this database");
  if (tab.kind === "query" && tab.sql?.trim()) lines.push(`SQL in the editor:\n${tab.sql.slice(0, 4000)}`);
  return lines.join("\n");
});

watch(
  () => state.aiRequest,
  (request) => {
    if (!request) return;
    void store.send(request.prompt);
    state.aiRequest = null;
  },
);

function onAction(action: UiAction) {
  const p = (action.payload ?? {}) as { connectionId?: string; database?: string | null; sql?: string; title?: string; kind?: AzureKind; name?: string };
  if (!p.connectionId || !connectionById(p.connectionId)) return;
  if (action.event === "open-in-editor") openQueryTab(p.connectionId, p.database ?? null, p.sql ?? "", p.title);
  else if (action.event === "open-relations" && p.database) openRelationsTab(p.connectionId, p.database);
  else if (action.event === "refresh-schema") void refreshSchema(p.connectionId, p.database);
  else if (action.event === "open-azure" && p.kind && p.name) {
    openAzureTab(p.connectionId, p.kind, p.name);
    void refreshSchema(p.connectionId);
  }
}

const sessions = computed(() => store.state.sessions.slice(0, 20));
</script>

<template>
  <aside class="ai" aria-label="AI assistant">
    <div v-if="state.info && !state.info.aiConfigured" class="ai__setup">
      <div class="ai__head">
        <Icon name="sparkles" />
        <strong>Assistant</strong>
        <span class="toolbar__spacer" />
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close the assistant" @click="state.aiOpen = false"><Icon name="x" /></button>
      </div>
      <div class="empty">
        <h2>Connect a model</h2>
        <p>
          The assistant needs a model. Set an API key such as <code>ANTHROPIC_API_KEY</code> or <code>OPENAI_API_KEY</code> in
          <code>.env</code>, or point <code>LMSTUDIO_URL</code> or <code>OLLAMA_URL</code> at a local model, then restart DBober.
        </p>
      </div>
    </div>
    <AgentChat v-else :store="store" :context="context" :theme="isDark ? 'dark' : 'light'" placeholder="Ask about your data, or ask for a change…" @action="onAction">
      <template #header-end>
        <label v-if="sessions.length" class="ai__sessions">
          <span class="sr-only">Earlier chats</span>
          <select class="select select--sm" :value="store.state.sessionId ?? ''" @change="store.openSession(($event.target as HTMLSelectElement).value)">
            <option value="" disabled>Earlier chats</option>
            <option v-for="s in sessions" :key="s.id" :value="s.id">{{ s.title || "Untitled chat" }}</option>
          </select>
        </label>
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close the assistant" @click="state.aiOpen = false"><Icon name="x" /></button>
      </template>
    </AgentChat>
  </aside>
</template>

<style scoped>
.ai {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--color-surface);
  border-left: var(--border-width) solid var(--color-border);
}
.ai :deep(.kl-chat) {
  flex: 1;
  min-height: 0;
  --kl-font: var(--font-ui);
  --kl-font-mono: var(--font-mono);
  --kl-text-size: 13px;
  --kl-radius: var(--radius-lg);
  --kl-radius-sm: var(--radius-md);
  --kl-content-width: 100%;
  --kl-bg: var(--color-surface);
  --kl-canvas: var(--color-canvas);
  --kl-surface: var(--color-surface);
  --kl-surface-muted: var(--color-surface-muted);
  --kl-surface-hover: var(--color-surface-hover);
  --kl-border: var(--color-border);
  --kl-border-strong: var(--color-border-strong);
  --kl-text: var(--color-text);
  --kl-text-muted: var(--color-text-muted);
  --kl-text-faint: var(--color-text-faint);
  --kl-accent: var(--color-accent);
  --kl-accent-hover: var(--color-accent-hover);
  --kl-accent-soft: var(--color-accent-soft);
  --kl-accent-text: var(--color-on-accent);
  --kl-focus: var(--color-focus);
  --kl-success: var(--color-success);
  --kl-success-soft: var(--color-success-soft);
  --kl-warning: var(--color-warning);
  --kl-warning-soft: var(--color-warning-soft);
  --kl-danger: var(--color-danger);
  --kl-danger-soft: var(--color-danger-soft);
  --kl-info: var(--color-info);
  --kl-info-soft: var(--color-info-soft);
}
.ai__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
}
.ai__setup {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.ai__sessions .select {
  width: 140px;
}
</style>

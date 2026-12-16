<script setup lang="ts">
import type { AgentStore } from "@klymbak/vue";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { api } from "../lib/api.ts";
import { connectionById } from "../lib/state.ts";
import Icon from "./Icon.vue";

/**
 * The queries the assistant is running, each with its own Stop, so a slow query can be stopped
 * while the assistant carries on (it is told the person stopped it). The chat's Stop button still
 * stops the whole run. Sits right above the chat's composer.
 */
const props = defineProps<{ store: AgentStore }>();

interface Running {
  id: string;
  connection: string;
  sql: string;
  startedAt?: number;
}

const QUERY_TOOLS = new Set(["run_query"]);

const running = computed<Running[]>(() => {
  const out: Running[] = [];
  for (const message of props.store.state.messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || part.status !== "running" || !QUERY_TOOLS.has(part.name)) continue;
      const args = (part.args ?? {}) as Record<string, unknown>;
      const ref = String(args.connection_id ?? args.connection ?? "");
      const sql = typeof args.sql === "string" ? args.sql : typeof args.table === "string" ? `table ${args.table}${args.filter ? ` where ${args.filter}` : ""}` : "";
      out.push({ id: part.toolCallId, connection: connectionById(ref)?.name ?? ref, sql: sql.replace(/\s+/g, " ").trim(), startedAt: part.startedAt });
    }
  }
  return out;
});

const stopping = ref(new Set<string>());
const failed = ref<string | null>(null);

async function stop(q: Running) {
  stopping.value = new Set(stopping.value).add(q.id);
  failed.value = null;
  try {
    const { stopped } = await api.stopAgentQuery(q.id);
    if (!stopped) failed.value = "That query had already finished.";
  } catch (error) {
    failed.value = (error as Error).message;
  }
}

// Elapsed time, ticking only while something runs.
const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | undefined;
watch(
  () => running.value.length > 0,
  (any) => {
    if (any && !ticker) ticker = setInterval(() => (now.value = Date.now()), 1000);
    if (!any && ticker) {
      clearInterval(ticker);
      ticker = undefined;
      stopping.value = new Set();
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => ticker && clearInterval(ticker));

function elapsed(q: Running) {
  if (!q.startedAt) return "";
  const s = Math.max(0, Math.floor((now.value - q.startedAt) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// The chat's footer, above the composer. klymbak has no slot there, so the list is moved in.
const anchor = ref<HTMLElement | null>(null);
const target = ref<HTMLElement | null>(null);
watch(
  () => running.value.length,
  async () => {
    await nextTick();
    const footer = anchor.value?.parentElement?.querySelector<HTMLElement>(".kl-chat__footer") ?? null;
    if (footer !== target.value) target.value = footer?.isConnected ? footer : null;
  },
  { immediate: true },
);
</script>

<template>
  <span ref="anchor" hidden />
  <Teleport :to="target ?? 'body'" :disabled="!target">
    <div v-if="running.length" class="agent-queries" role="status" aria-live="polite">
      <div v-for="q in running" :key="q.id" class="agent-queries__row">
        <span class="agent-queries__spinner" aria-hidden="true" />
        <span class="agent-queries__text">
          <strong>Query running</strong>
          <span v-if="q.connection" class="agent-queries__muted"> on {{ q.connection }}</span>
          <span v-if="q.startedAt" class="agent-queries__muted agent-queries__time"> · {{ elapsed(q) }}</span>
          <code v-if="q.sql" class="agent-queries__sql" :title="q.sql">{{ q.sql }}</code>
        </span>
        <button
          class="btn btn--sm agent-queries__stop"
          type="button"
          :disabled="stopping.has(q.id)"
          title="Stop this query. The assistant keeps going and is told you stopped it."
          @click="stop(q)"
        >
          <Icon name="stop" :size="12" /> {{ stopping.has(q.id) ? "Stopping…" : "Stop query" }}
        </button>
      </div>
      <p v-if="failed" class="agent-queries__error">{{ failed }}</p>
    </div>
  </Teleport>
</template>

<style scoped>
.agent-queries {
  order: -1;
  display: grid;
  gap: var(--space-1, 4px);
  padding: var(--space-2, 8px) var(--space-3, 12px);
  border: var(--border-width, 1px) solid var(--kl-border, var(--color-border));
  border-radius: var(--kl-radius-sm, 7px);
  background: var(--kl-info-soft, var(--color-surface));
  font-size: 12.5px;
}
.agent-queries__row {
  display: flex;
  align-items: center;
  gap: var(--space-2, 8px);
  min-width: 0;
}
.agent-queries__spinner {
  flex: none;
  width: 11px;
  height: 11px;
  border: 2px solid var(--kl-info, currentColor);
  border-right-color: transparent;
  border-radius: 50%;
  animation: agent-queries-spin 0.7s linear infinite;
}
@keyframes agent-queries-spin {
  to {
    transform: rotate(360deg);
  }
}
.agent-queries__text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--kl-text, inherit);
}
.agent-queries__muted {
  color: var(--kl-text-muted, inherit);
}
.agent-queries__time {
  font-variant-numeric: tabular-nums;
}
.agent-queries__sql {
  margin-left: var(--space-2, 8px);
  color: var(--kl-text-faint, inherit);
  font-family: var(--kl-font-mono, monospace);
  font-size: 11.5px;
}
.agent-queries__stop {
  flex: none;
}
.agent-queries__error {
  margin: 0;
  color: var(--kl-text-muted, inherit);
  font-size: 12px;
}
@media (prefers-reduced-motion: reduce) {
  .agent-queries__spinner {
    animation-duration: 2s;
  }
}
</style>

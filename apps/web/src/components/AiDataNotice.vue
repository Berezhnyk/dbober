<script setup lang="ts">
import { computed } from "vue";
import Icon from "./Icon.vue";

/**
 * Says where the assistant's messages go: the chat, schemas and query results it reads are sent to
 * the model's provider, unless the model runs locally.
 */
const props = defineProps<{ model?: { providerName?: string; provider?: string; local?: boolean; name?: string } }>();

const text = computed(() => {
  const m = props.model;
  if (!m) return "Your messages, and the schemas and rows the assistant reads, go to the AI model's provider.";
  if (m.local) return `${m.name ?? "This model"} runs locally (${m.providerName ?? m.provider}): nothing leaves your network.`;
  return `Your messages, and the schemas and rows the assistant reads, are sent to ${m.providerName ?? m.provider}.`;
});
</script>

<template>
  <p class="ai-notice" :data-local="Boolean(props.model?.local)">
    <Icon :name="props.model?.local ? 'lock' : 'cloud'" :size="12" />
    <span>{{ text }} Connections can be kept out in their settings.</span>
  </p>
</template>

<style scoped>
.ai-notice {
  display: flex;
  gap: var(--space-2);
  align-items: flex-start;
  margin: 0;
  padding: var(--space-1) var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface-sunken, var(--color-surface));
  color: var(--color-text-muted);
  font-size: var(--text-xs, 11px);
  line-height: 1.4;
}
.ai-notice :deep(svg) {
  flex: none;
  margin-top: 2px;
}
</style>

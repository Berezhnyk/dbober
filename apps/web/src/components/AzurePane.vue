<script setup lang="ts">
import { computed } from "vue";
import type { IconName } from "../lib/icons.ts";
import { connectionById } from "../lib/state.ts";
import Icon from "./Icon.vue";

/** The frame of an Azure table, container or queue tab: a header with the path and actions. */
const props = defineProps<{ connectionId: string; icon: IconName; kind: string; name: string }>();
const conn = computed(() => connectionById(props.connectionId));
</script>

<template>
  <div class="pane">
    <header class="pane__head">
      <Icon :name="props.icon" :size="16" class="pane__icon" />
      <h2 class="pane__title">{{ props.name }}</h2>
      <span class="badge">{{ props.kind }}</span>
      <span class="pane__path faint mono">{{ conn?.azure?.accountName ?? conn?.name }}</span>
      <span v-if="conn?.readOnly" class="badge badge--warning"><Icon name="lock" :size="11" />&nbsp;Read-only</span>
      <span class="toolbar__spacer" />
      <slot name="actions" />
    </header>
    <div class="pane__body">
      <slot />
    </div>
  </div>
</template>

<style scoped>
.pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.pane__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 38px;
  padding: 0 var(--space-2) 0 var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.pane__icon {
  color: var(--color-accent);
}
.pane__title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-strong);
  white-space: nowrap;
}
.pane__path {
  font-size: var(--text-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pane__body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
</style>

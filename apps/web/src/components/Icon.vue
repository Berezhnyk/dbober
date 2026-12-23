<script setup lang="ts">
import { PATHS, type IconName } from "../lib/icons.ts";
/** Line icons on a 16px grid, stroked with currentColor. Decorative unless a label is given. */
const props = withDefaults(defineProps<{ name: IconName; size?: number; label?: string }>(), { size: 16 });



</script>

<template>
  <svg
    :width="props.size"
    :height="props.size"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
    :role="props.label ? 'img' : undefined"
    :aria-label="props.label"
    :aria-hidden="props.label ? undefined : 'true'"
    class="icon"
  >
    <title v-if="props.label">{{ props.label }}</title>
    <path :d="PATHS[props.name]" />
  </svg>
</template>

<style scoped>
.icon {
  flex: none;
  display: block;
}
</style>

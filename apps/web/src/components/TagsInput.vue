<script setup lang="ts">
import { computed, ref } from "vue";
import { state } from "../lib/state.ts";
import Icon from "./Icon.vue";

/** Free-form connection tags as chips. What is still being typed becomes a tag when the field loses focus. */
defineProps<{ id: string }>();
const tags = defineModel<string[]>({ required: true });
const draft = ref("");
const input = ref<HTMLInputElement>();

/** Tags on other connections, offered as suggestions. */
const knownTags = computed(() => {
  const byKey = new Map<string, string>();
  for (const other of state.connections) for (const t of other.tags ?? []) if (!byKey.has(t.toLowerCase())) byKey.set(t.toLowerCase(), t);
  const chosen = new Set(tags.value.map((t) => t.toLowerCase()));
  return [...byKey.values()].filter((t) => !chosen.has(t.toLowerCase())).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
});

/** Adds the typed tag(s); a comma separates several. An existing tag's spelling wins. */
function addTags(text: string) {
  for (const raw of text.split(",")) {
    const typed = raw.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!typed) continue;
    const tag = knownTags.value.find((t) => t.toLowerCase() === typed.toLowerCase()) ?? typed;
    if (!tags.value.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.value.push(tag);
  }
  draft.value = "";
}

function onTagKey(event: KeyboardEvent) {
  if ((event.key === "Enter" || event.key === ",") && draft.value.trim()) {
    event.preventDefault();
    addTags(draft.value);
  } else if (event.key === "Backspace" && !draft.value && tags.value.length) {
    tags.value.pop();
  }
}

function onTagInput() {
  if (draft.value.includes(",")) addTags(draft.value);
  // Picking a suggestion from the list fills the whole value.
  else if (knownTags.value.some((t) => t === draft.value)) addTags(draft.value);
}
</script>

<template>
  <div class="tags input" @click="input?.focus()">
    <span v-for="(t, i) in tags" :key="t" class="tag-chip">
      <Icon name="tag" :size="11" />
      {{ t }}
      <button type="button" class="tag-chip__remove" :aria-label="`Remove tag ${t}`" @click.stop="tags.splice(i, 1)">
        <Icon name="x" :size="11" />
      </button>
    </span>
    <input
      :id="id"
      ref="input"
      v-model="draft"
      class="tags__input"
      :list="`${id}-options`"
      spellcheck="false"
      autocomplete="off"
      :placeholder="tags.length ? '' : 'production, client A, …'"
      @keydown="onTagKey"
      @input="onTagInput"
      @blur="addTags(draft)"
    />
    <datalist :id="`${id}-options`">
      <option v-for="t in knownTags" :key="t" :value="t" />
    </datalist>
  </div>
</template>

<style scoped>
.tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  height: auto;
  min-height: var(--control-height);
  padding: 3px var(--space-1);
  cursor: text;
}
.tags:focus-within {
  border-color: var(--color-accent);
}
.tags__input {
  flex: 1;
  min-width: 120px;
  height: 24px;
  padding: 0 var(--space-1);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  outline: none;
}
.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 2px 0 var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--color-surface-hover);
  color: var(--color-text);
  font-size: var(--text-sm);
}
.tag-chip__remove {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text-muted);
  cursor: pointer;
}
.tag-chip__remove:hover {
  background: var(--color-surface-selected);
  color: var(--color-text);
}
</style>

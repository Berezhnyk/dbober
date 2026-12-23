<script setup lang="ts">
import { computed, ref } from "vue";
import type { ConnectionKind } from "../lib/api.ts";
import { detectConnection, looksLikeAddress, searchTypes, typeOf, type FormValues } from "../lib/connections.ts";
import Icon from "./Icon.vue";

/** The first step of a new connection: choose a type, or paste an address that says which one it is. */
const emit = defineEmits<{ pick: [kind: ConnectionKind, values?: FormValues] }>();

const query = ref("");
const found = computed(() => detectConnection(query.value));
const unknown = computed(() => !found.value && looksLikeAddress(query.value));
const groups = computed(() => searchTypes(found.value || unknown.value ? "" : query.value));

function onEnter() {
  if (found.value) emit("pick", found.value.kind, found.value.values);
  else if (query.value.trim() && !unknown.value && groups.value[0]) emit("pick", groups.value[0].types[0]!.kind);
}
</script>

<template>
  <div class="picker">
    <div class="search">
      <Icon name="search" class="search__icon" />
      <input
        v-model="query"
        class="input search__input"
        aria-label="Search types, or paste a connection string or address"
        placeholder="Search types, or paste a connection string or address"
        spellcheck="false"
        autocomplete="off"
        autofocus
        @keydown.enter.prevent="onEnter"
      />
    </div>
    <div role="status" class="status">
      <button v-if="found" type="button" class="found" @click="onEnter">
        <Icon :name="typeOf(found.kind).icon" :size="18" class="found__icon" />
        <span class="found__text">
          <strong>This looks like {{ typeOf(found.kind).label }}</strong>
          <small>{{ found.summary }}</small>
        </span>
        <span class="found__go">Continue</span>
      </button>
      <p v-else-if="unknown" class="muted note">DBober doesn't recognise this address. Choose a type below and fill it in by hand.</p>
      <p v-else-if="!groups.length" class="muted note">No type matches "{{ query.trim() }}".</p>
    </div>
    <section v-for="g in groups" :key="g.name" class="group">
      <h3>{{ g.name }}</h3>
      <div class="types">
        <button v-for="t in g.types" :key="t.kind" type="button" class="type" @click="emit('pick', t.kind)">
          <Icon :name="t.icon" :size="20" class="type__icon" />
          <span class="type__text">
            <strong>{{ t.label }}</strong>
            <small>{{ t.hint }}</small>
          </span>
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.picker {
  display: grid;
  gap: var(--space-4);
}
/* Takes no room while it says nothing. */
.status:empty {
  margin-top: calc(-1 * var(--space-4));
}
.search {
  position: relative;
}
.search__icon {
  position: absolute;
  top: 11px;
  left: 11px;
  color: var(--color-text-faint);
  pointer-events: none;
}
.search__input {
  height: 38px;
  padding-left: 36px;
}
.found {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-accent);
  border-radius: var(--radius-md);
  background: var(--color-accent-soft);
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.found__icon,
.found__go {
  flex: none;
  color: var(--color-accent);
}
.found__go {
  font-weight: var(--weight-medium);
}
.found__text {
  display: grid;
  flex: 1;
  min-width: 0;
}
.found__text small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.note {
  margin: 0;
}
.group {
  display: grid;
  gap: var(--space-2);
}
.group h3 {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}
.types {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: var(--space-2);
}
.type {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 60px;
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.type:hover {
  border-color: var(--color-accent);
  background: var(--color-surface-hover);
}
.type__icon {
  color: var(--color-accent);
}
.type__text {
  display: grid;
  min-width: 0;
}
.type__text small,
.found__text small {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}
</style>

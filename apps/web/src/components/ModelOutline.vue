<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import type { ModelProblem } from "../lib/api.ts";
import { outlineRows, type ModelItem, type ModelSection, type OutlineRow } from "../lib/outline.ts";
import Icon from "./Icon.vue";

/** The model's entities, metrics, terms and concepts. Picking one opens just its YAML. */
const props = defineProps<{ items: ModelItem[]; text: string; problems: ModelProblem[]; active: { section: ModelSection; name: string } | null; stale: boolean }>();
const emit = defineEmits<{ pick: [item: ModelItem] }>();

const query = ref("");
const closed = reactive(new Set<ModelSection>());
const LABELS: Record<ModelSection, string> = { entities: "Entities", metrics: "Metrics", glossary: "Glossary", concepts: "Concepts" };

const rows = computed(() => outlineRows(props.items, props.text, props.problems, query.value));
const groups = computed(() =>
  (Object.keys(LABELS) as ModelSection[])
    .map((section) => {
      const mine = rows.value.filter((r) => r.section === section);
      return { section, label: LABELS[section], rows: mine, errors: mine.reduce((n, r) => n + r.errors, 0), warnings: mine.reduce((n, r) => n + r.warnings, 0) };
    })
    .filter((g) => g.rows.length),
);
const isActive = (r: OutlineRow) => props.active?.section === r.section && props.active.name === r.name;
const toggle = (s: ModelSection) => (closed.has(s) ? closed.delete(s) : closed.add(s));
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
</script>

<template>
  <nav class="outline" aria-label="Model outline">
    <div class="outline__head">
      <input v-model="query" type="search" class="input input--sm" placeholder="Filter by name or column" aria-label="Filter the outline" spellcheck="false" />
    </div>
    <p v-if="stale" class="faint small outline__note">The YAML has a syntax error, so this may be out of date.</p>
    <p v-if="!groups.length" class="faint small outline__note">{{ query ? "Nothing matches." : "Nothing in the model yet." }}</p>
    <div class="outline__body scroll">
      <section v-for="g in groups" :key="g.section">
        <button class="group" type="button" :aria-expanded="!closed.has(g.section) || !!query" @click="toggle(g.section)">
          <Icon :name="closed.has(g.section) && !query ? 'chevronRight' : 'chevronDown'" :size="12" />
          <span>{{ g.label }}</span>
          <span class="faint num">{{ g.rows.length }}</span>
          <span v-if="g.errors" class="badge badge--danger" :title="plural(g.errors, 'error')">{{ g.errors }}</span>
          <span v-if="g.warnings" class="badge badge--warning" :title="plural(g.warnings, 'warning')">{{ g.warnings }}</span>
        </button>
        <ul v-if="!closed.has(g.section) || query">
          <li v-for="r in g.rows" :key="`${r.name}:${r.from}`">
            <button class="item" type="button" :class="{ 'item--active': isActive(r) }" :aria-current="isActive(r) || undefined" :title="r.name" @click="emit('pick', r)">
              <span class="item__name mono">{{ r.name }}</span>
              <span v-if="r.errors" class="badge badge--danger" :title="plural(r.errors, 'error')">{{ r.errors }}</span>
              <span v-if="r.warnings" class="badge badge--warning" :title="plural(r.warnings, 'warning')">{{ r.warnings }}</span>
            </button>
          </li>
        </ul>
      </section>
    </div>
  </nav>
</template>

<style scoped>
.outline {
  display: flex;
  flex-direction: column;
  width: 196px;
  flex-shrink: 0;
  min-height: 0;
  border-right: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.outline__head {
  padding: var(--space-2);
}
.outline__head .input {
  width: 100%;
}
.outline__note {
  margin: 0 var(--space-3) var(--space-2);
}
.small {
  font-size: var(--text-sm);
}
.outline__body {
  flex: 1;
  min-height: 0;
  padding: 0 var(--space-1) var(--space-3);
}
.outline ul {
  margin: 0 0 var(--space-1);
  padding: 0;
  list-style: none;
}
.group,
.item {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  width: 100%;
  padding: 3px var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text);
  font: inherit;
  font-size: var(--text-sm);
  text-align: left;
  cursor: pointer;
}
.group {
  position: sticky;
  top: 0;
  z-index: 1;
  border-radius: 0;
  background: var(--color-surface-muted);
  font-weight: var(--weight-strong);
}
.item {
  padding-left: var(--space-5);
}
.group:hover,
.item:hover {
  background: var(--color-surface-hover);
}
.item--active,
.item--active:hover {
  background: var(--color-surface-selected);
}
.item__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

<script setup lang="ts">
import { nextTick, ref } from "vue";
import { api, type FilterHistoryEntry } from "../lib/api.ts";
import { errorText, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";

/** A button that lists the filters used on an Azure table, to run one again. */
const props = defineProps<{ connectionId: string; table: string }>();
const emit = defineEmits<{ pick: [filter: string] }>();

const button = ref<HTMLButtonElement>();
const menu = ref<HTMLElement>();
const at = ref<{ top: string; right: string } | null>(null);
const list = ref<FilterHistoryEntry[]>([]);

async function open() {
  try {
    list.value = await api.azure.filters(props.connectionId, props.table);
  } catch (e) {
    return toast(errorText(e), "danger");
  }
  const box = button.value!.getBoundingClientRect();
  at.value = { top: `${box.bottom + 4}px`, right: `${window.innerWidth - box.right}px` };
  await focusItem(0);
}

function close() {
  at.value = null;
  button.value?.focus();
}

async function focusItem(i: number) {
  await nextTick();
  const items = menu.value?.querySelectorAll<HTMLElement>(".past__filter");
  (items?.[Math.min(Math.max(i, 0), items.length - 1)] ?? menu.value)?.focus();
}

function move(by: number) {
  const items = [...(menu.value?.querySelectorAll<HTMLElement>(".past__filter") ?? [])];
  void focusItem(items.findIndex((el) => el.parentElement!.contains(document.activeElement)) + by);
}

function pick(filter: string) {
  at.value = null;
  emit("pick", filter);
}

async function remove(filter?: string) {
  const i = list.value.findIndex((f) => f.filter === filter);
  try {
    await api.azure.removeFilters(props.connectionId, props.table, filter);
  } catch (e) {
    return toast(errorText(e), "danger");
  }
  list.value = filter == null ? [] : list.value.filter((f) => f.filter !== filter);
  await focusItem(i);
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
</script>

<template>
  <button ref="button" class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Filter history" title="Filters used on this table" aria-haspopup="dialog" :aria-expanded="at != null" @click="open">
    <Icon name="history" :size="14" />
  </button>
  <Teleport to="body">
    <div v-if="at" class="ctx-backdrop" @click.self="close" @keydown.esc.stop="close" @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)">
      <div ref="menu" class="ctx-menu past" role="dialog" aria-label="Filter history" tabindex="-1" :style="at">
        <p v-if="!list.length" class="past__none muted">Filters you run on {{ table }} show up here.</p>
        <template v-else>
          <ul class="past__list scroll">
            <li v-for="f in list" :key="f.filter" class="past__item">
              <button class="ctx-menu__item past__filter" type="button" :title="f.filter" @click="pick(f.filter)">
                <code>{{ f.filter }}</code>
                <span class="faint num">{{ when(f.usedAt) }}</span>
              </button>
              <button class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Remove ${f.filter}`" @click="remove(f.filter)"><Icon name="x" :size="14" /></button>
            </li>
          </ul>
          <button class="ctx-menu__item past__clear" type="button" @click="remove()"><Icon name="trash" :size="14" /> Clear history</button>
        </template>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.past {
  width: min(560px, calc(100vw - 2 * var(--space-4)));
  outline: none;
}
.past__list {
  max-height: 320px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.past__item {
  display: flex;
  align-items: center;
}
.past__filter {
  flex: 1;
  min-width: 0;
}
.past__filter code {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.past__filter span {
  flex: none;
  font-size: var(--text-xs);
}
.past__clear {
  margin-top: var(--space-1);
  color: var(--color-text-muted);
}
.past__none {
  margin: 0;
  padding: var(--space-2);
  font-size: var(--text-sm);
}
</style>

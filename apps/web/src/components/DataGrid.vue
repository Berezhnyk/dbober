<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ProtectionLevel, ResultField } from "../lib/api.ts";
import { levelHint } from "../lib/protection.ts";
import { toast } from "../lib/state.ts";
import Icon from "./Icon.vue";

/**
 * A windowed grid for query results and table data. Only the rows in view are rendered, so
 * thousands of rows stay smooth. With `editable`, double-click or Enter edits a cell; edits are
 * reported to the parent, which keeps them until they are saved. A cell in a column that accepts
 * NULL (fields[].nullable is not false) can be set to NULL from the editor, the cell menu, or
 * with Delete.
 */
const props = withDefaults(
  defineProps<{
    fields: ResultField[];
    rows: unknown[][];
    editable?: boolean;
    /** Cell values changed but not saved yet: "row:col" -> value. */
    edits?: Record<string, unknown>;
    rowState?: (index: number) => "new" | "deleted" | undefined;
    sort?: { column: string; dir: "asc" | "desc" } | null;
    sortable?: boolean;
    selected?: number[];
    /** Columns that form the primary key, marked in the header. */
    keyColumns?: string[];
    rowOffset?: number;
    /** Columns agents and reports don't get as they are, by name. */
    protection?: Record<string, ProtectionLevel>;
    /** Offers "Protect from agents" on a right-click of a column header. */
    protectable?: boolean;
  }>(),
  { editable: false, edits: () => ({}), sortable: false, selected: () => [], keyColumns: () => [], rowOffset: 0, protection: () => ({}), protectable: false },
);

const emit = defineEmits<{
  edit: [row: number, col: number, value: unknown];
  sort: [column: string];
  select: [rows: number[]];
  /** The active cell moved to this row (click or keyboard). */
  cursor: [row: number];
  /** Protect this column, or change how it is protected. */
  protect: [field: ResultField];
}>();

const ROW = 26;
const viewport = ref<HTMLDivElement>();
const scrollTop = ref(0);
const height = ref(400);
const active = ref<{ row: number; col: number } | null>(null);
const editing = ref<{ row: number; col: number; value: string; isNull: boolean } | null>(null);
const widths = ref<number[]>([]);
const menu = ref<{ row: number; col: number; x: number; y: number } | null>(null);

function nullable(col: number): boolean {
  return props.fields[col]?.nullable !== false;
}

function canEdit(row: number): boolean {
  return props.editable && props.rowState?.(row) !== "deleted";
}

/** Sets a cell to NULL, or explains why it can't be. */
function setNull(row: number, col: number) {
  if (!canEdit(row)) return;
  if (!nullable(col)) {
    toast(`${props.fields[col]?.name} is NOT NULL, so it can't be set to NULL.`, "danger");
    return;
  }
  if (value(row, col) != null) emit("edit", row, col, null);
}

const total = computed(() => props.rows.length);
const first = computed(() => Math.max(0, Math.floor(scrollTop.value / ROW) - 10));
const last = computed(() => Math.min(total.value, Math.ceil((scrollTop.value + height.value) / ROW) + 10));
const visible = computed(() => {
  const out: { index: number; cells: unknown[] }[] = [];
  for (let i = first.value; i < last.value; i++) out.push({ index: i, cells: props.rows[i] ?? [] });
  return out;
});

function measure() {
  if (viewport.value) height.value = viewport.value.clientHeight;
}
let observer: ResizeObserver | undefined;
onMounted(() => {
  measure();
  observer = new ResizeObserver(measure);
  if (viewport.value) observer.observe(viewport.value);
});
onBeforeUnmount(() => observer?.disconnect());

// Column widths from the header and the first rows' content.
watch(
  () => [props.fields, props.rows.length > 0] as const,
  () => {
    widths.value = props.fields.map((f, c) => {
      let chars = f.name.length + (props.protection[f.name] ? 6 : 3);
      for (let r = 0; r < Math.min(props.rows.length, 60); r++) chars = Math.max(chars, display(props.rows[r]?.[c]).length);
      return Math.min(Math.max(chars * 7.4 + 24, 64), 360);
    });
  },
  { immediate: true },
);

const NUMERIC = /^(tiny|short|long|longlong|int24|decimal|newdecimal|float|double|year)$/;
const isNumeric = (c: number) => NUMERIC.test(props.fields[c]?.type ?? "");

function value(row: number, col: number): unknown {
  const key = `${row}:${col}`;
  return key in props.edits ? props.edits[key] : props.rows[row]?.[col];
}

function display(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  const s = typeof v === "string" ? v : String(v);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s.replace(/\n/g, "↵");
}

function scroll(event: Event) {
  scrollTop.value = (event.target as HTMLElement).scrollTop;
}

function focusCell(row: number, col: number) {
  if (active.value?.row !== row) emit("cursor", row);
  active.value = { row, col };
  const vp = viewport.value;
  if (!vp) return;
  const top = row * ROW;
  if (top < vp.scrollTop) vp.scrollTop = top;
  else if (top + ROW > vp.scrollTop + vp.clientHeight - ROW) vp.scrollTop = top - vp.clientHeight + ROW * 2;
}

function startEdit(row: number, col: number) {
  if (!props.editable || props.rowState?.(row) === "deleted") return;
  const v = value(row, col);
  editing.value = { row, col, value: v == null ? "" : String(v), isNull: v == null };
  void nextTick(() => {
    const el = viewport.value?.querySelector<HTMLInputElement | HTMLTextAreaElement>(".grid__editor");
    el?.focus();
    el?.select();
  });
}

function editToNull() {
  const e = editing.value;
  if (!e) return;
  if (!nullable(e.col)) {
    toast(`${props.fields[e.col]?.name} is NOT NULL, so it can't be set to NULL.`, "danger");
    return;
  }
  e.isNull = true;
  e.value = "";
  commitEdit();
}

function commitEdit() {
  const e = editing.value;
  if (!e) return;
  editing.value = null;
  const next = e.isNull ? null : e.value;
  const before = value(e.row, e.col);
  if (next !== before && !(next === null && before == null)) emit("edit", e.row, e.col, next);
  viewport.value?.focus();
}

function cancelEdit() {
  editing.value = null;
  viewport.value?.focus();
}

function onKey(event: KeyboardEvent) {
  if (editing.value) return;
  const a = active.value;
  const cols = props.fields.length;
  if (!a) {
    if (total.value && ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter"].includes(event.key)) focusCell(0, 0);
    return;
  }
  const move = (r: number, c: number) => {
    event.preventDefault();
    focusCell(Math.min(Math.max(r, 0), total.value - 1), Math.min(Math.max(c, 0), cols - 1));
  };
  switch (event.key) {
    case "ArrowDown":
      return move(a.row + 1, a.col);
    case "ArrowUp":
      return move(a.row - 1, a.col);
    case "ArrowLeft":
      return move(a.row, a.col - 1);
    case "ArrowRight":
    case "Tab":
      return move(a.row, a.col + (event.shiftKey ? -1 : 1));
    case "PageDown":
      return move(a.row + Math.floor(height.value / ROW), a.col);
    case "PageUp":
      return move(a.row - Math.floor(height.value / ROW), a.col);
    case "Home":
      return move(event.ctrlKey || event.metaKey ? 0 : a.row, 0);
    case "End":
      return move(event.ctrlKey || event.metaKey ? total.value - 1 : a.row, cols - 1);
    case "Enter":
    case "F2":
      event.preventDefault();
      return startEdit(a.row, a.col);
    case "Delete":
    case "Backspace":
      if (canEdit(a.row)) {
        event.preventDefault();
        setNull(a.row, a.col);
      }
      return;
    case "Escape":
      menu.value = null;
      return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key === "c") {
    event.preventDefault();
    void copy(a.row, a.col);
  }
}

function openMenu(event: MouseEvent, row: number, col: number) {
  event.preventDefault();
  focusCell(row, col);
  menu.value = { row, col, x: Math.min(event.clientX, window.innerWidth - 200), y: Math.min(event.clientY, window.innerHeight - 110) };
}

const headerMenu = ref<{ field: ResultField; x: number; y: number } | null>(null);
function openHeaderMenu(event: MouseEvent, field: ResultField) {
  if (!props.protectable) return;
  event.preventDefault();
  headerMenu.value = { field, x: Math.min(event.clientX, window.innerWidth - 220), y: event.clientY };
}

function protectColumn() {
  const field = headerMenu.value?.field;
  headerMenu.value = null;
  if (field) emit("protect", field);
}

function menuAction(action: "edit" | "null" | "copy") {
  const m = menu.value;
  menu.value = null;
  if (!m) return;
  if (action === "edit") startEdit(m.row, m.col);
  else if (action === "null") setNull(m.row, m.col);
  else void copy(m.row, m.col);
  if (action !== "edit") viewport.value?.focus();
}

async function copy(row: number, col: number) {
  const v = value(row, col);
  await navigator.clipboard?.writeText(v == null ? "" : String(v));
  toast("Copied the cell.", "info", 1500);
}

function toggleRow(index: number, event: MouseEvent) {
  const set = new Set(props.selected);
  if (event.shiftKey && props.selected.length) {
    const from = props.selected[props.selected.length - 1]!;
    for (let i = Math.min(from, index); i <= Math.max(from, index); i++) set.add(i);
  } else if (set.has(index)) set.delete(index);
  else set.add(index);
  emit("select", [...set]);
}

function startResize(event: PointerEvent, col: number) {
  event.preventDefault();
  const startX = event.clientX;
  const start = widths.value[col] ?? 100;
  const move = (e: PointerEvent) => {
    widths.value[col] = Math.max(48, start + e.clientX - startX);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

const template = computed(() => `44px ${widths.value.map((w) => `${w}px`).join(" ")}`);
const contentWidth = computed(() => 44 + widths.value.reduce((a, b) => a + b, 0));
</script>

<template>
  <div class="grid">
    <div
      ref="viewport"
      class="grid__viewport scroll"
      tabindex="0"
      role="grid"
      :aria-rowcount="total + 1"
      :aria-colcount="fields.length"
      @scroll="scroll"
      @keydown="onKey"
    >
      <div class="grid__header" role="row" :style="{ gridTemplateColumns: template, width: `${contentWidth}px` }">
        <div class="grid__corner" role="columnheader"><span class="sr-only">Row</span></div>
        <div v-for="(f, c) in fields" :key="c" class="grid__th" role="columnheader" :aria-sort="sort?.column === f.name ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined" @contextmenu="openHeaderMenu($event, f)">
          <button v-if="sortable" class="grid__sort" type="button" :title="`${f.name} (${f.type}${f.nullable === false ? ', NOT NULL' : ''})`" @click="emit('sort', f.name)">
            <Icon v-if="keyColumns.includes(f.name)" name="key" :size="12" class="grid__key" label="Primary key" />
            <span class="grid__th-name">{{ f.name }}</span>
            <Icon v-if="protection[f.name]" name="shield" :size="12" class="grid__shield" :label="levelHint(protection[f.name]!)" />
            <Icon v-if="sort?.column === f.name" :name="sort.dir === 'asc' ? 'chevronDown' : 'chevronRight'" :size="12" :class="{ 'grid__sort-up': sort.dir === 'asc' }" />
          </button>
          <span v-else class="grid__sort" :title="`${f.name} (${f.type}${f.nullable === false ? ', NOT NULL' : ''})`">
            <span class="grid__th-name">{{ f.name }}</span>
          </span>
          <span class="grid__resize" @pointerdown="startResize($event, c)" />
        </div>
      </div>

      <div class="grid__body" :style="{ height: `${total * ROW}px`, width: `${contentWidth}px` }">
        <div
          v-for="r in visible"
          :key="r.index"
          class="grid__row"
          role="row"
          :aria-rowindex="r.index + 2"
          :class="{
            'grid__row--new': rowState?.(r.index) === 'new',
            'grid__row--deleted': rowState?.(r.index) === 'deleted',
            'grid__row--selected': selected.includes(r.index),
          }"
          :style="{ transform: `translateY(${r.index * ROW}px)`, gridTemplateColumns: template }"
        >
          <div class="grid__rownum num" role="rowheader" @mousedown.prevent="toggleRow(r.index, $event)">{{ r.index + 1 + rowOffset }}</div>
          <div
            v-for="(_, c) in fields"
            :key="c"
            class="grid__cell"
            role="gridcell"
            :class="{
              'grid__cell--num': isNumeric(c),
              'grid__cell--null': value(r.index, c) == null,
              'grid__cell--edited': `${r.index}:${c}` in edits,
              'grid__cell--active': active?.row === r.index && active?.col === c,
            }"
            @mousedown.left="focusCell(r.index, c)"
            @dblclick="startEdit(r.index, c)"
            @contextmenu="openMenu($event, r.index, c)"
          >
            <template v-if="editing && editing.row === r.index && editing.col === c">
              <div class="grid__editbox">
                <input
                  v-model="editing.value"
                  class="grid__editor"
                  :placeholder="editing.isNull ? 'NULL' : ''"
                  :aria-label="`Edit ${fields[c]?.name}`"
                  @input="editing.isNull = false"
                  @keydown.enter.prevent="commitEdit"
                  @keydown.esc.prevent="cancelEdit"
                  @keydown.tab.prevent="commitEdit"
                  @keydown.ctrl.delete.prevent="editToNull"
                  @keydown.meta.backspace.prevent="editToNull"
                  @keydown.ctrl.backspace.prevent="editToNull"
                  @blur="commitEdit"
                />
                <button
                  v-if="nullable(c)"
                  type="button"
                  class="grid__nullbtn"
                  title="Set to NULL (Ctrl+Backspace)"
                  @mousedown.prevent="editToNull"
                >NULL</button>
              </div>
            </template>
            <template v-else>{{ display(value(r.index, c)) }}</template>
          </div>
        </div>
      </div>
      <div v-if="total === 0" class="grid__empty faint">No rows</div>
    </div>
    <Teleport to="body">
      <div v-if="headerMenu" class="grid__menu-backdrop" @mousedown="headerMenu = null" @contextmenu.prevent="headerMenu = null" />
      <div v-if="headerMenu" class="grid__menu" role="menu" :style="{ left: `${headerMenu.x}px`, top: `${headerMenu.y}px` }">
        <button type="button" role="menuitem" @click="protectColumn">{{ protection[headerMenu.field.name] ? "Change protection" : "Protect from agents and reports" }}</button>
      </div>
      <div v-if="menu" class="grid__menu-backdrop" @mousedown="menu = null" @contextmenu.prevent="menu = null" />
      <div v-if="menu" class="grid__menu" role="menu" :style="{ left: `${menu.x}px`, top: `${menu.y}px` }">
        <button v-if="canEdit(menu.row)" type="button" role="menuitem" @click="menuAction('edit')">Edit<kbd>Enter</kbd></button>
        <button
          v-if="canEdit(menu.row)"
          type="button"
          role="menuitem"
          :disabled="!nullable(menu.col) || value(menu.row, menu.col) == null"
          :title="nullable(menu.col) ? '' : `${fields[menu.col]?.name} is NOT NULL`"
          @click="menuAction('null')"
        >Set to NULL<kbd>Del</kbd></button>
        <button type="button" role="menuitem" @click="menuAction('copy')">Copy value<kbd>Ctrl+C</kbd></button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.grid {
  position: relative;
  height: 100%;
  min-height: 0;
  background: var(--color-surface);
}
.grid__viewport {
  position: absolute;
  inset: 0;
  outline: none;
  font-size: var(--text-sm);
}
.grid__viewport:focus-visible {
  box-shadow: inset 0 0 0 2px var(--color-focus);
}
.grid__header {
  position: sticky;
  top: 0;
  z-index: 2;
  display: grid;
  height: 28px;
  background: var(--color-surface-muted);
  border-bottom: var(--border-width) solid var(--color-border-strong);
}
.grid__corner,
.grid__rownum {
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--color-surface-muted);
  border-right: var(--border-width) solid var(--color-border);
}
.grid__th {
  position: relative;
  border-right: var(--border-width) solid var(--color-border);
  min-width: 0;
}
.grid__sort {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  height: 100%;
  padding: 0 var(--space-2);
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  font-weight: var(--weight-strong);
  text-align: left;
  cursor: default;
}
button.grid__sort {
  cursor: pointer;
}
button.grid__sort:hover {
  background: var(--color-surface-hover);
}
.grid__sort-up {
  transform: rotate(180deg);
}
.grid__th-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grid__key {
  color: var(--color-key);
}
.grid__shield {
  flex: none;
  color: var(--color-accent);
}
.grid__resize {
  position: absolute;
  top: 0;
  right: -3px;
  width: 6px;
  height: 100%;
  cursor: col-resize;
  z-index: 1;
}
.grid__body {
  position: relative;
}
.grid__row {
  position: absolute;
  top: 0;
  left: 0;
  display: grid;
  width: 100%;
  height: 26px;
}
.grid__row:hover .grid__cell {
  background: var(--color-surface-muted);
}
.grid__row--selected .grid__cell,
.grid__row--selected .grid__rownum {
  background: var(--color-surface-selected);
}
.grid__row--new .grid__cell {
  background: var(--color-new-row);
}
.grid__row--deleted .grid__cell {
  background: var(--color-deleted-row);
  text-decoration: line-through;
  color: var(--color-text-muted);
}
.grid__rownum {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 6px;
  color: var(--color-text-faint);
  font-size: var(--text-xs);
  border-bottom: var(--border-width) solid var(--color-border);
  cursor: pointer;
  user-select: none;
}
.grid__cell {
  min-width: 0;
  padding: 0 var(--space-2);
  line-height: 25px;
  border-right: var(--border-width) solid var(--color-border);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 12px;
  font-variant-ligatures: none;
  cursor: cell;
}
.grid__cell--num {
  text-align: right;
  color: var(--color-number);
  font-variant-numeric: tabular-nums;
}
.grid__cell--null {
  color: var(--color-null);
  font-style: italic;
}
.grid__cell--edited {
  background: var(--color-edited) !important;
}
.grid__cell--active {
  box-shadow: inset 0 0 0 2px var(--color-accent);
}
.grid__editor {
  width: 100%;
  height: 22px;
  margin-top: 1px;
  padding: 0 4px;
  border: 1px solid var(--color-accent);
  border-radius: 2px;
  background: var(--color-surface);
  color: var(--color-text);
  font: inherit;
  outline: none;
}
.grid__editbox {
  display: flex;
  align-items: center;
  gap: 2px;
}
.grid__editbox .grid__editor {
  flex: 1;
  min-width: 0;
}
.grid__nullbtn {
  flex: none;
  height: 20px;
  margin-top: 1px;
  padding: 0 4px;
  border: 1px solid var(--color-border-strong);
  border-radius: 2px;
  background: var(--color-surface-muted);
  color: var(--color-null);
  font: italic 600 10px/1 var(--font-mono);
  cursor: pointer;
}
.grid__nullbtn:hover {
  border-color: var(--color-accent);
  color: var(--color-text);
}
.grid__menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
}
.grid__menu {
  position: fixed;
  z-index: 51;
  display: flex;
  flex-direction: column;
  min-width: 180px;
  padding: 4px;
  border: var(--border-width) solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  box-shadow: var(--shadow-md);
  font-size: var(--text-sm);
}
.grid__menu button {
  display: flex;
  justify-content: space-between;
  gap: var(--space-4);
  padding: 4px 8px;
  border: 0;
  border-radius: 3px;
  background: none;
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.grid__menu button:hover:not(:disabled) {
  background: var(--color-surface-muted);
}
.grid__menu button:disabled {
  color: var(--color-text-faint);
  cursor: default;
}
.grid__menu kbd {
  color: var(--color-text-faint);
  font: inherit;
  font-size: 11px;
}
.grid__empty {
  padding: var(--space-4);
}
</style>

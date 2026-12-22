<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { conditionsToText, conditionToText, mainType, needsValue, operatorsFor, parseFilter, toConditions, toLiteral, isNumeric, type Condition, type ConditionOp, type FilterProperty } from "../lib/odata.ts";
import Icon from "./Icon.vue";

/**
 * An OData filter as rows of property, operator in plain words and value. The rows and the text are
 * two views of one filter: each change here rewrites the text, and text typed elsewhere shows here
 * unless it is too nested for rows.
 */
const props = defineProps<{ modelValue: string; known: FilterProperty[] }>();
const emit = defineEmits<{ "update:modelValue": [value: string]; run: [] }>();

const rows = ref<Condition[]>([]);
const join = ref<"and" | "or">("and");
const blocked = ref<"" | "nested" | "invalid">("");
const root = ref<HTMLElement>();
/** The text these rows produced; anything else came from the filter line. */
let written: string | null = null;

const known = computed(() => props.known.filter((p) => mainType(p) !== "Binary"));
const find = (name: string) => props.known.find((p) => p.name === name);

function blank(): Condition {
  const type = mainType(find("PartitionKey"));
  return { property: "PartitionKey", type, op: operatorsFor(type)[0]![0], value: "" };
}

watch(
  () => props.modelValue,
  (text) => {
    if (text === written) return;
    const { node, problems } = parseFilter(text);
    const read = problems.some((p) => p.severity === "error") ? undefined : toConditions(node, props.known);
    blocked.value = read === undefined ? "invalid" : read === null ? "nested" : "";
    if (!read) return;
    rows.value = read.conditions.length ? read.conditions : [blank()];
    if (read.conditions.length > 1) join.value = read.join;
    written = text;
  },
  { immediate: true },
);

function write(): boolean {
  const text = conditionsToText(rows.value, join.value);
  if (text === props.modelValue) return false;
  written = text;
  emit("update:modelValue", text);
  return true;
}

function setProperty(c: Condition, name: string) {
  const type = mainType(find(name));
  const same = type === c.type || (isNumeric(type) && isNumeric(c.type));
  c.property = name;
  c.type = type;
  if (!same) {
    c.value = type === "Boolean" ? "true" : "";
    c.op = operatorsFor(type)[0]![0];
  }
  write();
}

function setOp(c: Condition, op: ConditionOp) {
  c.op = op;
  write();
}

function setValue(c: Condition, value: string) {
  c.value = value;
  write();
}

async function add() {
  rows.value.push(blank());
  await nextTick();
  const selects = root.value?.querySelectorAll<HTMLSelectElement>(".row__property");
  selects?.[selects.length - 1]?.focus();
}

function remove(i: number) {
  rows.value.splice(i, 1);
  if (!rows.value.length) rows.value.push(blank());
  if (write()) emit("run");
}

function startOver() {
  written = "";
  blocked.value = "";
  rows.value = [blank()];
  emit("update:modelValue", "");
}

/**
 * Dates are kept as UTC; the picker wants them without a zone or fractions. It leaves out zero
 * seconds itself, and being given a different spelling of its own value would interrupt typing.
 */
function pickerValue(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 19).replace(/(T\d\d:\d\d):00$/, "$1");
}

const invalid = (c: Condition) => needsValue(c.op) && c.value !== "" && toLiteral(c.type, c.value) == null;
const HINTS: Partial<Record<Condition["type"], string>> = { Int32: "Enter a number, such as 30 or 9.5", Int64: "Enter a number, such as 30", Double: "Enter a number, such as 30 or 9.5", Guid: "Enter a whole GUID" };
</script>

<template>
  <form ref="root" class="rows" aria-label="Filter conditions" @submit.prevent="emit('run')">
    <p v-if="blocked" class="rows__blocked">
      <span v-if="blocked === 'nested'">This filter combines conditions in a way rows can't show. Edit it as text above, or start over here.</span>
      <span v-else>The text above isn't a complete filter yet. Finish it there, or start over here.</span>
      <button class="btn btn--sm" type="button" @click="startOver">Start over</button>
    </p>
    <template v-else>
      <div v-for="(c, i) in rows" :key="i" class="row">
        <span v-if="i === 0" class="row__join muted">Where</span>
        <select v-else-if="i === 1" v-model="join" class="select select--sm row__join" aria-label="Combine conditions with" title="and: every condition must match. or: any of them can." @change="write">
          <option value="and">and</option>
          <option value="or">or</option>
        </select>
        <span v-else class="row__join muted">{{ join }}</span>

        <select :value="c.property" class="select select--sm row__property" aria-label="Property" @change="setProperty(c, ($event.target as HTMLSelectElement).value)">
          <option v-for="p in known" :key="p.name" :value="p.name">{{ p.name }}</option>
          <option v-if="!known.some((p) => p.name === c.property)" :value="c.property">{{ c.property }}</option>
        </select>
        <select :value="c.op" class="select select--sm row__op" aria-label="Operator" @change="setOp(c, ($event.target as HTMLSelectElement).value as ConditionOp)">
          <option v-for="[op, label] in operatorsFor(c.type)" :key="op" :value="op">{{ label }}</option>
        </select>

        <template v-if="needsValue(c.op)">
          <select v-if="c.type === 'Boolean'" :value="c.value" class="select select--sm row__value" aria-label="Value" @change="setValue(c, ($event.target as HTMLSelectElement).value)">
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
          <template v-else-if="c.type === 'DateTime'">
            <input
              :value="pickerValue(c.value)"
              class="input input--sm row__value"
              type="datetime-local"
              step="1"
              aria-label="Value, in UTC"
              @input="setValue(c, ($event.target as HTMLInputElement).value && `${($event.target as HTMLInputElement).value}Z`)"
            />
            <span class="muted small">UTC</span>
          </template>
          <template v-else>
            <input
              :value="c.value"
              class="input input--sm row__value"
              :list="`filter-values-${i}`"
              :inputmode="isNumeric(c.type) ? 'decimal' : undefined"
              :aria-invalid="invalid(c)"
              :placeholder="c.op === 'startsWith' ? 'first letters' : 'value'"
              aria-label="Value"
              spellcheck="false"
              autocomplete="off"
              @input="setValue(c, ($event.target as HTMLInputElement).value)"
            />
            <datalist :id="`filter-values-${i}`">
              <option v-for="v in find(c.property)?.values" :key="v" :value="v" />
            </datalist>
          </template>
        </template>
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove condition" @click="remove(i)"><Icon name="x" :size="14" /></button>
        <span v-if="invalid(c)" class="row__hint small">{{ HINTS[c.type] }}</span>
        <span v-else-if="conditionToText(c) == null && rows.length > 1" class="faint small">Not used until it has a value</span>
      </div>
      <div class="rows__foot">
        <button class="btn btn--ghost btn--sm" type="button" @click="add"><Icon name="plus" :size="14" /> Condition</button>
        <span class="faint small">Text matches exactly, including upper and lower case. Properties come from the entities loaded so far.</span>
        <button class="sr-only" type="submit" tabindex="-1">Run</button>
      </div>
    </template>
  </form>
</template>

<style scoped>
.rows {
  display: grid;
  gap: var(--space-1);
  padding: var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
}
.rows__blocked,
.rows__foot,
.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
}
.rows__blocked {
  font-size: var(--text-sm);
}
.row {
  flex-wrap: nowrap;
}
.row__join {
  width: 60px;
  flex: none;
  font-size: var(--text-sm);
}
span.row__join {
  padding-left: var(--space-2);
}
.row__property {
  flex: 0 1 180px;
  min-width: 80px;
}
.row__op {
  flex: 0 1 160px;
  min-width: 80px;
}
.row__value {
  flex: 0 1 220px;
  min-width: 80px;
}
.row__hint {
  color: var(--color-danger);
}
.small {
  font-size: var(--text-sm);
}
</style>

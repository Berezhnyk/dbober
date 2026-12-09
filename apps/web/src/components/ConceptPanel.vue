<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { ModelProblem } from "../lib/api.ts";
import { CARDINALITIES, type ConceptDraft, type EntityInfo } from "../lib/concepts.ts";
import Icon from "./Icon.vue";

/**
 * Edits one concept of the ontology. Changes are sent up as a whole concept a moment after typing
 * stops; the name is committed on blur, because renaming rewrites relations elsewhere.
 */
const props = defineProps<{ concept: ConceptDraft; entities: EntityInfo[]; conceptNames: string[]; problems: ModelProblem[]; focusRelation?: number | null }>();
const emit = defineEmits<{ change: [concept: ConceptDraft, previousName: string]; remove: [name: string]; close: [] }>();

const draft = ref<ConceptDraft>(clone(props.concept));
const nameText = ref(props.concept.name);
const synonymText = ref(props.concept.synonyms.join(", "));
const root = ref<HTMLElement>();

// A different concept was selected: start over from it.
let resetting = false;
watch(
  () => props.concept.name,
  () => {
    resetting = true;
    void nextTick(() => (resetting = false));
    clearTimeout(timer);
    draft.value = clone(props.concept);
    nameText.value = props.concept.name;
    synonymText.value = props.concept.synonyms.join(", ");
  },
);

watch(
  () => props.focusRelation,
  (i) => {
    if (i == null) return;
    void nextTick(() => root.value?.querySelector<HTMLInputElement>(`[data-relation="${i}"] input`)?.focus());
  },
  { immediate: true },
);

let timer: ReturnType<typeof setTimeout> | undefined;
function changed() {
  if (resetting) return;
  clearTimeout(timer);
  timer = setTimeout(flush, 350);
}
function flush() {
  clearTimeout(timer);
  draft.value.synonyms = synonymText.value.split(",").map((s) => s.trim()).filter(Boolean);
  emit("change", clone(draft.value), props.concept.name);
}
watch(draft, changed, { deep: true });
watch(synonymText, changed);

const nameError = computed(() => {
  const n = nameText.value.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) return "Use letters, digits and _ (no spaces).";
  if (n !== props.concept.name && props.conceptNames.includes(n)) return "Another concept has this name.";
  return "";
});
function commitName() {
  const n = nameText.value.trim();
  if (nameError.value || n === props.concept.name) {
    nameText.value = props.concept.name;
    return;
  }
  draft.value.name = n;
  flush();
}

const entityOf = (name: string) => props.entities.find((e) => e.name === name);
const repEntities = computed(() => draft.value.represented_by.map((r) => r.entity).filter(Boolean));
const fields = computed(() => {
  const out = new Set<string>(draft.value.attributes.map((a) => a.name).filter(Boolean));
  for (const e of repEntities.value) for (const f of [...(entityOf(e)?.dimensions ?? []), ...(entityOf(e)?.measures ?? [])]) out.add(f);
  return [...out];
});
const others = computed(() => props.conceptNames.filter((n) => n !== props.concept.name));
const sectionProblems = (part: string) => props.problems.filter((p) => p.path.split(".")[2] === part);
const ownProblems = computed(() => props.problems.filter((p) => !p.path.split(".")[2]));

function addRep() {
  const used = new Set(repEntities.value);
  const e = props.entities.find((x) => !used.has(x.name));
  draft.value.represented_by.push({ entity: e?.name ?? "", key: e ? (e.source === "azure" ? "RowKey" : e.primaryKey) : "" });
}
function addAttribute() {
  const e = repEntities.value[0] ?? "";
  draft.value.attributes.push({ name: "", entity: e, dimension: "" });
}
function addRelation() {
  draft.value.relations.push({ name: "", concept: others.value[0] ?? "", cardinality: "many_to_one", via: "", description: "" });
}
function addValues() {
  draft.value.values.push({ field: fields.value.find((f) => !draft.value.values.some((v) => v.field === f)) ?? "", entries: [{ value: "", meaning: "" }] });
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}
</script>

<template>
  <section ref="root" class="panel scroll" :aria-label="`Concept ${concept.name}`" @focusout="flush">
    <header class="panel__head">
      <Icon name="layers" :size="14" />
      <strong class="panel__title">{{ draft.label || concept.name }}</strong>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--icon btn--sm btn--danger" type="button" :aria-label="`Remove concept ${concept.name}`" title="Remove concept" @click="emit('remove', concept.name)">
        <Icon name="trash" :size="14" />
      </button>
      <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close" @click="emit('close')"><Icon name="x" :size="14" /></button>
    </header>

    <ul v-if="ownProblems.length" class="probs">
      <li v-for="(p, i) in ownProblems" :key="i" :class="`probs__${p.severity}`"><Icon name="alert" :size="12" /> {{ p.message }}</li>
    </ul>

    <div class="grid2">
      <label class="field">
        <span>Name <span class="faint">(in YAML)</span></span>
        <input v-model="nameText" class="input input--sm mono" spellcheck="false" :aria-invalid="Boolean(nameError)" @blur="commitName" @keydown.enter.prevent="commitName" />
        <small v-if="nameError" class="err">{{ nameError }}</small>
      </label>
      <label class="field">
        <span>Label</span>
        <input v-model="draft.label" class="input input--sm" placeholder="Customer" />
      </label>
    </div>
    <label class="field">
      <span>Description</span>
      <textarea v-model="draft.description" class="textarea" rows="2" placeholder="What one of these is, in the team's words" />
    </label>
    <label class="field">
      <span>Synonyms <span class="faint">(comma separated: words people use for it)</span></span>
      <input v-model="synonymText" class="input input--sm" placeholder="client, buyer, account" />
    </label>

    <fieldset class="group">
      <legend>Represented by <span class="faint">(entity and the key that identifies one)</span></legend>
      <div v-for="(r, i) in draft.represented_by" :key="i" class="row">
        <select v-model="r.entity" class="select select--sm grow" aria-label="Entity">
          <option value="" disabled>Entity…</option>
          <option v-for="e in entities" :key="e.name" :value="e.name">{{ e.name }}{{ e.source === "azure" ? " (Azure)" : "" }}</option>
        </select>
        <input v-model="r.key" class="input input--sm mono key" aria-label="Key" placeholder="key" :list="`keys-${i}`" />
        <datalist :id="`keys-${i}`">
          <option v-for="k in [entityOf(r.entity)?.primaryKey, ...(entityOf(r.entity)?.dimensions ?? []), entityOf(r.entity)?.source === 'azure' ? 'RowKey' : ''].filter(Boolean)" :key="k" :value="k" />
        </datalist>
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove entity" @click="draft.represented_by.splice(i, 1)"><Icon name="x" :size="12" /></button>
      </div>
      <p v-if="draft.represented_by.length > 1" class="hint faint">One concept in two entities: the assistant queries each and combines them by these keys.</p>
      <button class="btn btn--ghost btn--sm add" type="button" :disabled="!entities.length" @click="addRep"><Icon name="plus" :size="12" /> Add entity</button>
      <p v-for="(p, i) in sectionProblems('represented_by')" :key="i" class="prob" :class="`prob--${p.severity}`">{{ p.message }}</p>
    </fieldset>

    <fieldset class="group">
      <legend>Relations</legend>
      <div v-for="(r, i) in draft.relations" :key="i" class="rel" :data-relation="i">
        <div class="row">
          <input v-model="r.name" class="input input--sm mono grow" aria-label="Relation name" :placeholder="r.concept ? `has_${r.concept}` : 'name'" />
          <Icon name="chevronRight" :size="12" class="faint" />
          <select v-model="r.concept" class="select select--sm grow" aria-label="Related concept">
            <option value="" disabled>Concept…</option>
            <option v-for="n in others" :key="n" :value="n">{{ n }}</option>
          </select>
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove relation" @click="draft.relations.splice(i, 1)"><Icon name="x" :size="12" /></button>
        </div>
        <div class="row">
          <select v-model="r.cardinality" class="select select--sm card" aria-label="Cardinality">
            <option value="">cardinality…</option>
            <option v-for="c in CARDINALITIES" :key="c" :value="c">{{ c.replace(/_/g, " ") }}</option>
          </select>
          <input v-model="r.via" class="input input--sm mono grow" aria-label="Via" placeholder="via: orders.customer_id = customers.id" />
        </div>
      </div>
      <button class="btn btn--ghost btn--sm add" type="button" :disabled="!others.length" @click="addRelation"><Icon name="plus" :size="12" /> Add relation</button>
      <p v-if="!others.length" class="hint faint">Add another concept to relate this one to. You can also drag from a concept's bottom edge to another.</p>
      <p v-for="(p, i) in sectionProblems('relations')" :key="i" class="prob" :class="`prob--${p.severity}`">{{ p.message }}</p>
    </fieldset>

    <fieldset class="group">
      <legend>Attributes <span class="faint">(named dimensions)</span></legend>
      <div v-for="(a, i) in draft.attributes" :key="i" class="row">
        <input v-model="a.name" class="input input--sm mono grow" aria-label="Attribute name" placeholder="country" />
        <select v-model="a.entity" class="select select--sm" aria-label="Entity">
          <option v-for="e in repEntities" :key="e" :value="e">{{ e }}</option>
        </select>
        <select v-model="a.dimension" class="select select--sm" aria-label="Dimension">
          <option value="" disabled>dimension…</option>
          <option v-for="d in entityOf(a.entity)?.dimensions ?? []" :key="d" :value="d">{{ d }}</option>
        </select>
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove attribute" @click="draft.attributes.splice(i, 1)"><Icon name="x" :size="12" /></button>
      </div>
      <button class="btn btn--ghost btn--sm add" type="button" :disabled="!repEntities.length" @click="addAttribute"><Icon name="plus" :size="12" /> Add attribute</button>
      <p v-for="(p, i) in sectionProblems('attributes')" :key="i" class="prob" :class="`prob--${p.severity}`">{{ p.message }}</p>
    </fieldset>

    <fieldset class="group">
      <legend>Hierarchies <span class="faint">(drill paths, finest first)</span></legend>
      <div v-for="(h, i) in draft.hierarchies" :key="i" class="row">
        <input v-model="h.name" class="input input--sm mono" aria-label="Hierarchy name" placeholder="geography" />
        <input
          :value="h.levels.join(', ')"
          class="input input--sm mono grow"
          aria-label="Levels"
          placeholder="city, country, region"
          @change="h.levels = ($event.target as HTMLInputElement).value.split(',').map((s) => s.trim()).filter(Boolean)"
        />
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove hierarchy" @click="draft.hierarchies.splice(i, 1)"><Icon name="x" :size="12" /></button>
      </div>
      <button class="btn btn--ghost btn--sm add" type="button" :disabled="draft.attributes.length < 2" @click="draft.hierarchies.push({ name: '', levels: [] })">
        <Icon name="plus" :size="12" /> Add hierarchy
      </button>
      <p v-for="(p, i) in sectionProblems('hierarchies')" :key="i" class="prob" :class="`prob--${p.severity}`">{{ p.message }}</p>
    </fieldset>

    <fieldset class="group">
      <legend>Value meanings <span class="faint">(what coded values stand for)</span></legend>
      <div v-for="(v, i) in draft.values" :key="i" class="values">
        <div class="row">
          <select v-model="v.field" class="select select--sm grow" aria-label="Field">
            <option value="" disabled>field…</option>
            <option v-for="f in fields" :key="f" :value="f">{{ f }}</option>
          </select>
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove value meanings" @click="draft.values.splice(i, 1)"><Icon name="x" :size="12" /></button>
        </div>
        <div v-for="(e, j) in v.entries" :key="j" class="row indent">
          <input v-model="e.value" class="input input--sm mono val" aria-label="Value" placeholder="cancelled" />
          <input v-model="e.meaning" class="input input--sm grow" aria-label="Meaning" placeholder="Cancelled before shipping" />
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove value" @click="v.entries.splice(j, 1)"><Icon name="x" :size="12" /></button>
        </div>
        <button class="btn btn--ghost btn--sm add indent" type="button" @click="v.entries.push({ value: '', meaning: '' })"><Icon name="plus" :size="12" /> Value</button>
      </div>
      <button class="btn btn--ghost btn--sm add" type="button" :disabled="!fields.length" @click="addValues"><Icon name="plus" :size="12" /> Add field</button>
    </fieldset>

    <fieldset class="group">
      <legend>Units</legend>
      <div v-for="(u, i) in draft.units" :key="i" class="row">
        <select v-model="u.field" class="select select--sm grow" aria-label="Field">
          <option value="" disabled>field…</option>
          <option v-for="f in fields" :key="f" :value="f">{{ f }}</option>
        </select>
        <input v-model="u.unit" class="input input--sm mono key" aria-label="Unit" placeholder="USD" />
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Remove unit" @click="draft.units.splice(i, 1)"><Icon name="x" :size="12" /></button>
      </div>
      <button class="btn btn--ghost btn--sm add" type="button" :disabled="!fields.length" @click="draft.units.push({ field: fields[0] ?? '', unit: '' })"><Icon name="plus" :size="12" /> Add unit</button>
    </fieldset>
  </section>
</template>

<style scoped>
.panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  overflow-y: auto;
}
.panel__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.panel__title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grid2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}
.group {
  display: grid;
  gap: var(--space-1);
  margin: 0;
  padding: var(--space-2) var(--space-2) var(--space-2);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
}
.group legend {
  padding: 0 var(--space-1);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.row {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.row > * {
  flex: none;
  min-width: 0;
}
.row .grow {
  flex: 1 1 0;
}
/* Inputs and selects are full width by default; in a row they share it. */
.row > .select:not(.grow),
.row > .input:not(.grow):not(.key):not(.val) {
  flex: 1 1 0;
  width: auto;
}
.row > .card {
  flex: 0 0 128px;
}
.panel .textarea {
  font-family: inherit;
}
.key {
  width: 96px;
}
.val {
  width: 110px;
}
.rel {
  display: grid;
  gap: var(--space-1);
  padding-bottom: var(--space-1);
  border-bottom: var(--border-width) dashed var(--color-border);
}
.values {
  display: grid;
  gap: var(--space-1);
}
.indent {
  margin-left: var(--space-3);
}
.add {
  justify-self: start;
}
.hint,
.err,
.prob {
  margin: 0;
  font-size: var(--text-xs);
}
.err,
.prob--error {
  color: var(--color-danger);
}
.prob--warning {
  color: var(--color-warning);
}
.probs {
  display: grid;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--text-xs);
}
.probs__error {
  color: var(--color-danger);
}
.probs__warning {
  color: var(--color-warning);
}
</style>

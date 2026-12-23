<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { api, type ProtectionChange, type ProtectionImpact, type ProtectionLevel } from "../lib/api.ts";
import { changeRules, impactSummary, LEVELS, ruleFor, targetKey, targetText } from "../lib/protection.ts";
import { connectionById, errorText, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** Adds or changes rules. Shows which reports stop loading and which chats saw the data before anything is saved. */
const props = defineProps<{ connectionId: string; changes: ProtectionChange[] }>();
const emit = defineEmits<{ close: [] }>();

const items = ref<ProtectionChange[]>(props.changes.map((c) => ({ ...c })));
const conn = computed(() => connectionById(props.connectionId));
const single = computed(() => (items.value.length === 1 ? items.value[0]! : null));
const existing = computed(() => (single.value ? ruleFor(props.connectionId, single.value) : undefined));

const impact = ref<ProtectionImpact | null>(null);
const impactError = ref<string | null>(null);
const checking = ref(false);
const saving = ref(false);
const error = ref<string | null>(null);
const deleteChats = ref(false);
let seq = 0;

async function check() {
  const mine = ++seq;
  checking.value = true;
  impactError.value = null;
  try {
    const result = await api.protection.impact(props.connectionId, items.value);
    if (mine === seq) impact.value = result;
  } catch (e) {
    if (mine === seq) impactError.value = errorText(e);
  } finally {
    if (mine === seq) checking.value = false;
  }
}
onMounted(check);
watch(items, check, { deep: true });

const summary = computed(() => (impact.value ? impactSummary(impact.value) : null));
const reports = computed(() => impact.value?.reports ?? []);
const queries = computed(() => impact.value?.queries ?? []);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const title = computed(() => (single.value ? `Protect ${targetText(single.value)}` : `Protect ${items.value.length} ${items.value.every((c) => c.scope === "field") ? "fields" : "items"}`));

async function save(remove = false) {
  saving.value = true;
  error.value = null;
  try {
    const changes = remove ? items.value.map((c) => ({ ...c, level: null })) : items.value;
    const chats = !remove && deleteChats.value ? (impact.value?.conversations ?? []) : [];
    await changeRules(props.connectionId, changes);
    // The rule counts from here on, also when a chat can't be deleted.
    if (chats.length) {
      try {
        const { deleted } = await api.protection.deleteChats(props.connectionId, chats);
        toast(`Protected. Deleted ${plural(deleted, "chat")}.`, "success");
      } catch (e) {
        toast(`Protected, but the chats could not be deleted: ${errorText(e)}`, "danger");
      }
    } else toast(remove ? "Agents and reports can read it again." : "Protected from agents and reports.", "success");
    emit("close");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    saving.value = false;
  }
}

function setLevel(i: number, level: string) {
  items.value[i]!.level = level as ProtectionLevel;
}
</script>

<template>
  <Modal :title="title" :description="`Agents and reports on ${conn?.name ?? 'this connection'} won't get the real values. You still see everything in your own tables and queries.`" width="600px" @close="emit('close')">
    <fieldset v-if="single?.scope === 'field'" class="levels">
      <legend class="sr-only">What agents and reports get</legend>
      <label v-for="l in LEVELS" :key="l.level" class="level" :class="{ 'level--on': single.level === l.level }">
        <input type="radio" name="level" :value="l.level" :checked="single.level === l.level" @change="setLevel(0, l.level)" />
        <span><strong>{{ l.label }}</strong><small>{{ l.hint }}</small></span>
      </label>
    </fieldset>
    <p v-else-if="single" class="plain">
      It is hidden as a whole: agents and reports can't read anything in it.
    </p>
    <ul v-else class="many">
      <li v-for="(c, i) in items" :key="targetKey(c)">
        <span class="mono many__name">{{ targetText(c) }}</span>
        <select v-if="c.scope === 'field'" class="select select--sm" :value="c.level" :aria-label="`Level for ${targetText(c)}`" @change="setLevel(i, ($event.target as HTMLSelectElement).value)">
          <option v-for="l in LEVELS" :key="l.level" :value="l.level">{{ l.label }}</option>
        </select>
        <span v-else class="faint">Hidden</span>
      </li>
    </ul>

    <section class="impact" aria-live="polite">
      <h3>What changes</h3>
      <p v-if="!impact && checking" class="muted"><span class="spinner" /> Checking reports…</p>
      <p v-else-if="impactError" class="impact__error"><Icon name="alert" :size="13" /> Couldn't check the reports: {{ impactError }}</p>
      <template v-else-if="impact && summary">
        <p v-if="!reports.length && !queries.length" class="muted">No report or verified query uses this.</p>
        <template v-if="reports.length">
          <p v-if="summary.blocked" class="impact__line impact__line--blocked">
            <Icon name="lock" :size="13" /> {{ plural(summary.blocked, "widget") }} in {{ plural(summary.reports, "report") }} will stop loading and say why.
          </p>
          <p v-if="summary.changed" class="impact__line"><Icon name="mask" :size="13" /> {{ plural(summary.changed, "widget") }} will load with masked values or without the field.</p>
          <ul class="impact__list">
            <li v-for="r in reports" :key="r.id">
              <strong>{{ r.title }}</strong> <span class="faint">{{ r.project }}</span>
              <ul>
                <li v-for="w in r.widgets" :key="w.id">{{ w.title }} <span class="faint">· {{ w.effect === "blocked" ? "blocked" : "loads without the real values" }}</span></li>
              </ul>
            </li>
          </ul>
        </template>
        <p v-if="queries.length" class="impact__line"><Icon name="verified" :size="13" /> Verified {{ queries.length === 1 ? "query" : "queries" }}: {{ queries.map((q) => `${q.title}${q.effect === "blocked" ? " (blocked)" : ""}`).join(", ") }}</p>
        <p v-if="impact.mentions.length" class="impact__line">
          <Icon name="book" :size="13" /> <span>Named in {{ impact.mentions.map((m) => `${m.kind} “${m.title}”`).join(", ") }}. Agents can read that text, so check that it holds no values.</span>
        </p>
        <label v-if="impact.conversations.length" class="check impact__chats">
          <input v-model="deleteChats" type="checkbox" />
          <span>
            Delete {{ plural(impact.conversations.length, "saved chat") }} that worked with this data
            <small class="faint">They may hold values from before: {{ impact.conversations.slice(0, 5).map((c) => c.title || "Untitled chat").join(", ") }}{{ impact.conversations.length > 5 ? ` and ${impact.conversations.length - 5} more` : "" }}</small>
          </span>
        </label>
      </template>
    </section>
    <p v-if="error" class="impact__error" role="alert">{{ error }}</p>

    <template #footer>
      <button v-if="existing" class="btn btn--ghost btn--danger remove" type="button" :disabled="saving" @click="save(true)">Remove protection</button>
      <button class="btn" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="button" :disabled="saving || (existing && existing.level === single?.level && !deleteChats)" @click="save()">
        <span v-if="saving" class="spinner" /><Icon v-else name="shield" :size="14" /> {{ existing ? "Save" : "Protect" }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.levels {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: 0;
}
.level {
  display: flex;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  cursor: pointer;
}
.level--on {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}
.level small,
.impact__chats small {
  display: block;
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}
.level input {
  margin-top: 3px;
}
.plain {
  margin: 0;
}
.many {
  max-height: 220px;
  margin: 0;
  padding: 0;
  overflow: auto;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  list-style: none;
}
.many li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-2);
}
.many li + li {
  border-top: var(--border-width) solid var(--color-border);
}
.many__name {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.many .select {
  flex: none;
  width: 140px;
}
.impact {
  margin-top: var(--space-4);
}
.impact h3 {
  margin: 0 0 var(--space-2);
  font-size: var(--text-md);
}
.impact p {
  margin: 0 0 var(--space-2);
}
.impact__line {
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.impact__line :deep(svg) {
  flex: none;
  align-self: center;
}
.impact__line--blocked {
  color: var(--color-warning);
  font-weight: var(--weight-medium);
}
.impact__list {
  margin: 0 0 var(--space-2);
  padding-left: var(--space-4);
}
.impact__list ul {
  padding-left: var(--space-4);
}
.impact__chats {
  align-items: flex-start;
  margin-top: var(--space-3);
}
.impact__error {
  color: var(--color-danger);
}
.remove {
  margin-right: auto;
}
</style>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from "vue";
import { api, type Connection, type ConnectionColor, type ConnectionInput, type ConnectionKind } from "../lib/api.ts";
import { SECRET, secretField, typeOf, type FormContext, type FormValues } from "../lib/connections.ts";
import { errorText, loadConnections, refreshSchema, state, toast } from "../lib/state.ts";
import ConnectionFields from "./ConnectionFields.vue";
import ConnectionTypePicker from "./ConnectionTypePicker.vue";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import TagsInput from "./TagsInput.vue";

/**
 * Adds or edits a connection: pick a type, then the same three sections for every type. What a type
 * asks for comes from its definition in apps/server/src/connections.
 * tags: starting tags for a new connection, such as the group it was added from.
 */
const props = defineProps<{ connection?: Connection; tags?: string[] }>();
const emit = defineEmits<{ close: [] }>();

const c = props.connection;
const editing = Boolean(c);
const context = computed<FormContext>(() => ({ inDocker: Boolean(state.info?.inDocker) }));

/** Null while the person picks a type. */
const kind = ref<ConnectionKind | null>(c?.kind ?? null);
/** What was filled in per type, so that looking at another type loses nothing. */
const forms = reactive<Partial<Record<ConnectionKind, FormValues>>>(c ? { [c.kind]: { [SECRET]: "", ...typeOf(c.kind).form.read(c) } } : {});
const type = computed(() => typeOf(kind.value ?? undefined));
const values = computed<FormValues>(() => (kind.value && forms[kind.value]) || {});

const common = reactive({
  name: c?.name ?? "",
  color: (c?.color ?? "none") as ConnectionColor,
  tags: [...(c?.tags ?? props.tags ?? [])],
  readOnly: c?.readOnly ?? false,
  assistant: c?.assistant ?? true,
});

const form = ref<HTMLFormElement>();
async function focusFirst() {
  await nextTick();
  const fields = [...(form.value?.querySelectorAll<HTMLInputElement>("input, select, textarea") ?? [])];
  // After a paste, what is still missing.
  (fields.find((f) => f.required && !f.value) ?? fields[0])?.focus();
}
onMounted(() => editing && focusFirst());

function pick(next: ConnectionKind, pasted?: FormValues) {
  const defaults = { [SECRET]: "", ...typeOf(next).form.defaults(context.value) };
  forms[next] = pasted ? { ...defaults, ...pasted } : (forms[next] ?? defaults);
  kind.value = next;
  void focusFirst();
}

function useSample() {
  const sample = type.value.form.sample!;
  Object.assign(values.value, sample.values(context.value));
  if (!common.name.trim()) common.name = sample.name;
  if (common.color === "none") common.color = "green";
}

/** The type that suits this address better, such as Fabric SQL for a lakehouse in Fabric. */
const better = computed(() => (kind.value && type.value.form.better?.(values.value)) || null);

// Sign in ------------------------------------------------------------------------

const methods = computed(() => (kind.value ? type.value.form.signIn(values.value) : []));
const method = computed(() => methods.value.find((m) => m.value === values.value.auth) ?? methods.value[0]);
/** A secret typed for one way of signing in is not another's: each keeps its own. */
const typedSecrets = new Map<string, string>();
function signInWith(auth: string) {
  const v = values.value;
  if (v.auth === auth) return;
  if (v.auth !== undefined) {
    typedSecrets.set(`${kind.value} ${v.auth}`, String(v[SECRET] ?? ""));
    v[SECRET] = typedSecrets.get(`${kind.value} ${auth}`) ?? "";
  }
  v.auth = auth;
}
// The methods can depend on the rest of the form: one that no longer fits gives way to the first.
watch(
  method,
  (m) => {
    if (m) signInWith(m.value);
  },
  { immediate: true, flush: "sync" },
);
const savedAuth = values.value.auth;
/** The saved secret belongs to the way of signing in it was saved with. */
const secretSaved = computed(() => Boolean(c?.hasPassword) && values.value.auth === savedAuth);
const removeSecret = ref(false);

function secret(): string | undefined {
  const field = method.value && secretField(method.value.items, values.value);
  // Nothing to sign in with: clears an old one.
  if (!field) return "";
  const typed = String(values.value[SECRET] ?? "");
  if (typed) return field.verbatim ? typed : typed.trim();
  // Undefined keeps the saved one.
  return secretSaved.value && !removeSecret.value ? undefined : "";
}

// In DBober ------------------------------------------------------------------------

// A new connection coloured as production starts with the assistant off, until the person chooses.
const assistantTouched = ref(editing);
watch(
  () => common.color,
  (color) => {
    if (!assistantTouched.value) common.assistant = color !== "red";
  },
);

const COLORS: { value: ConnectionColor; label: string }[] = [
  { value: "none", label: "No colour" },
  { value: "green", label: "Green (local)" },
  { value: "blue", label: "Blue" },
  { value: "violet", label: "Violet" },
  { value: "amber", label: "Amber (staging)" },
  { value: "red", label: "Red (production)" },
];

const suggestedName = computed(() => type.value.form.suggestName(values.value));

// Test and save ----------------------------------------------------------------------

function input(): ConnectionInput {
  return {
    ...type.value.form.write(values.value),
    kind: type.value.kind,
    name: common.name.trim() || suggestedName.value,
    password: secret(),
    color: common.color,
    tags: common.tags,
    readOnly: type.value.readOnly || common.readOnly,
    assistant: common.assistant,
  };
}

const busy = ref<"test" | "save" | null>(null);
const result = ref<{ ok: boolean; text: string } | null>(null);
// A result says nothing about other settings.
let edits = 0;
watch(
  [values, removeSecret],
  () => {
    edits++;
    result.value = null;
  },
  { deep: true },
);

async function test() {
  busy.value = "test";
  result.value = null;
  const tested = edits;
  const show = (r: { ok: boolean; text: string }) => {
    if (tested === edits) result.value = r;
  };
  try {
    const r = await api.testConnection(input(), c?.id);
    show({ ok: true, text: [r.summary, ...(r.warnings ?? [])].join("\n") });
  } catch (error) {
    show({ ok: false, text: errorText(error) });
  } finally {
    busy.value = null;
  }
}

async function save() {
  if (busy.value) return;
  busy.value = "save";
  try {
    const sent = input();
    if (c) {
      await api.updateConnection(c.id, sent);
      await loadConnections();
      await refreshSchema(c.id);
      toast(`Saved "${sent.name}".`, "success");
    } else {
      const created = await api.createConnection(sent);
      await loadConnections();
      state.expanded.add(`c:${created.id}`);
      toast(`Added "${created.name}".`, "success");
    }
    emit("close");
  } catch (error) {
    result.value = { ok: false, text: errorText(error) };
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <Modal :title="!kind ? 'New connection' : editing ? `Edit ${c!.name}` : `New ${type.label} connection`" width="780px" height="680px" @close="emit('close')">
    <template v-if="kind" #title>
      <div class="title">
        <span class="title__icon"><Icon :name="type.icon" /></span>
        <h2>{{ editing ? `Edit ${c!.name}` : `New ${type.label} connection` }}</h2>
        <span v-if="editing" class="muted">{{ type.label }}</span>
        <button v-else type="button" class="link" @click="kind = null">Change type</button>
      </div>
    </template>

    <ConnectionTypePicker v-if="!kind" @pick="pick" />

    <form v-else id="connection-form" ref="form" class="form" @submit.prevent="save">
      <section class="section">
        <header>
          <h3>Where it is</h3>
          <p>{{ type.hint }}</p>
        </header>
        <div class="section__body">
          <ConnectionFields :key="kind" :items="type.form.where" :values="values" :context="context" />
          <div role="status" class="better-status">
            <div v-if="better" class="notice better">
              <Icon :name="typeOf(better.kind).icon" :size="16" />
              <div>
                <strong>{{ better.title }}</strong>
                <p>{{ better.why }}</p>
                <button v-if="!editing" class="btn btn--sm" type="button" @click="pick(better.kind, better.values)">Use {{ typeOf(better.kind).label }}</button>
                <p v-else>To switch, add a new {{ typeOf(better.kind).label }} connection.</p>
              </div>
            </div>
          </div>
          <div v-if="!editing && type.form.sample?.show(context)" class="sample">
            <span class="muted">Trying it out?</span>
            <button class="btn btn--sm" type="button" @click="useSample"><Icon name="box" :size="14" /> {{ type.form.sample.label }}</button>
          </div>
        </div>
      </section>

      <section class="section">
        <header>
          <h3>Sign in</h3>
          <p>Secrets are encrypted on the server and never sent back.</p>
        </header>
        <div class="section__body">
          <div v-if="methods.length > 1" class="segmented methods" role="group" aria-label="Sign in with">
            <button v-for="m in methods" :key="m.value" type="button" class="segmented__item" :aria-pressed="m === method" @click="signInWith(m.value)">{{ m.label }}</button>
          </div>
          <ConnectionFields v-if="method" :key="`${kind}-${method.value}`" v-model:remove-secret="removeSecret" :items="method.items" :values="values" :context="context" :secret-saved="secretSaved" />
        </div>
      </section>

      <section class="section">
        <header>
          <h3>In DBober</h3>
          <p>The same for every type.</p>
        </header>
        <div class="section__body">
          <div class="row">
            <div class="field grow">
              <label for="connection-name">Name</label>
              <input id="connection-name" v-model="common.name" class="input" :placeholder="suggestedName" :required="!suggestedName" autocomplete="off" />
            </div>
            <fieldset class="colours">
              <legend>Colour <span v-if="common.color !== 'none'" class="faint">{{ COLORS.find((o) => o.value === common.color)?.label }}</span></legend>
              <label v-for="o in COLORS" :key="o.value" class="colour" :title="o.label" :data-color="o.value">
                <input v-model="common.color" type="radio" name="connection-colour" class="sr-only" :value="o.value" :aria-label="o.label" />
                <span class="tag-dot" />
              </label>
            </fieldset>
          </div>
          <div class="field">
            <label for="connection-tags">Tags <span class="faint">(optional, group connections in the sidebar)</span></label>
            <TagsInput id="connection-tags" v-model="common.tags" />
          </div>
          <label class="check option">
            <input v-if="type.readOnly" type="checkbox" checked disabled />
            <input v-else v-model="common.readOnly" type="checkbox" />
            <span>
              Read-only
              <small>{{ type.readOnly ? `DBober only reads from ${type.label}.` : "Blocks every write, from you and the assistant." }}</small>
            </span>
          </label>
          <label class="check option">
            <input v-model="common.assistant" type="checkbox" @change="assistantTouched = true" />
            <span>
              Let the assistant and MCP clients use this connection
              <small>They send the schemas and rows they read to an AI model's provider. Off: they can't see or change anything here.</small>
            </span>
          </label>
        </div>
      </section>
    </form>

    <template v-if="kind" #footer>
      <button class="btn" type="button" :disabled="busy !== null" @click="test"><span v-if="busy === 'test'" class="spinner" /> Test connection</button>
      <div class="result" role="status">
        <div v-if="result" class="notice" :class="result.ok ? 'notice--success' : 'notice--danger'">
          <Icon :name="result.ok ? 'check' : 'alert'" :size="14" />
          <pre class="scroll" tabindex="0">{{ result.text }}</pre>
        </div>
      </div>
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="connection-form" :disabled="busy !== null">
        <span v-if="busy === 'save'" class="spinner" /> {{ editing ? "Save" : "Add connection" }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-3);
}
.title h2 {
  font-size: var(--text-lg);
}
.title__icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}
.link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-accent);
  font: inherit;
  font-weight: var(--weight-medium);
  cursor: pointer;
}
.link:hover {
  text-decoration: underline;
}
.section {
  display: grid;
  grid-template-columns: 150px minmax(0, 1fr);
  gap: var(--space-3) var(--space-5);
  padding: var(--space-4) 0;
}
.section + .section {
  border-top: var(--border-width) solid var(--color-border);
}
.section:first-child {
  padding-top: var(--space-2);
}
.section h3 {
  font-size: var(--text-md);
}
.section header p {
  margin: 2px 0 0;
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}
.section__body {
  display: grid;
  gap: var(--space-3);
  align-content: start;
}
.methods {
  display: flex;
  flex-wrap: wrap;
}
.methods .segmented__item {
  flex: 1 1 auto;
  justify-content: center;
}
.better-status:empty {
  display: none;
}
.better strong {
  font-weight: var(--weight-medium);
}
.better p {
  margin: 2px 0 0;
}
.better .btn {
  margin-top: var(--space-2);
}
.sample {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
.grow {
  flex: 1 1 240px;
  min-width: 0;
}
.field > label,
.colours legend {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.colours {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  border: 0;
}
.colours legend {
  margin-bottom: var(--space-1);
  padding: 0;
}
.colour {
  position: relative;
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  margin: 2px 0;
  border: 2px solid transparent;
  border-radius: 50%;
  cursor: pointer;
}
.colour .tag-dot {
  width: 14px;
  height: 14px;
}
.colour:hover {
  background: var(--color-surface-hover);
}
.colour:has(input:checked) {
  border-color: var(--color-text);
}
.colour:has(input:focus-visible) {
  outline: 2px solid var(--color-focus);
  outline-offset: 1px;
}
.option {
  align-items: flex-start;
}
.option input {
  margin-top: 2px;
}
.option span {
  display: grid;
}
.option small {
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}
.result {
  flex: 1;
  min-width: 0;
}
.result .notice {
  padding: var(--space-1) var(--space-2);
}
.result pre {
  max-height: 96px;
  font-family: inherit;
}
@media (max-width: 640px) {
  .section {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>

<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from "vue";
import { api, type ProtectionLevel, type ProtectionRule, type ProtectionScope, type ProtectionState, type SensitiveField, type SignInTest } from "../lib/api.ts";
import { changeRules, levelLabel, LEVELS, rulesChanged, target, targetKey, targetText } from "../lib/protection.ts";
import { connectionById, errorText, state, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** The rules of one connection: what agents and reports don't get, what was suggested, and MySQL's own check. */
const props = defineProps<{ connectionId: string; focus?: string[] }>();
const emit = defineEmits<{ close: [] }>();

const conn = computed(() => connectionById(props.connectionId));
const kind = computed(() => conn.value?.kind);
const azure = computed(() => kind.value === "azure-storage");
const loaded = ref<ProtectionState | null>(null);
const rules = computed(() => state.protection[props.connectionId] ?? loaded.value);
const active = computed(() => (rules.value?.rules ?? []).filter((r) => r.status === "active").sort((a, b) => targetText(a).localeCompare(targetText(b))));
const suggested = computed(() => (rules.value?.rules ?? []).filter((r) => r.status === "suggested"));
const error = ref<string | null>(null);
const busy = ref(false);

async function load() {
  try {
    loaded.value = await api.protection.get(props.connectionId);
    if (state.protection[props.connectionId] || loaded.value.rules.length) state.protection[props.connectionId] = loaded.value;
    user.value = loaded.value.signIn?.user ?? "";
  } catch (e) {
    error.value = errorText(e);
  }
}
onMounted(load);

/** Runs a change, showing what went wrong here. */
async function act(run: () => Promise<unknown>) {
  busy.value = true;
  error.value = null;
  try {
    await run();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

const focused = (r: ProtectionRule) => (props.focus ?? []).some((f) => f.toLowerCase() === targetText(r).toLowerCase() || (r.scope === "connection" && f === conn.value?.name));
const AUTHOR = { person: "", assistant: "Added by the assistant", mcp: "Suggested by an MCP client" } as const;

function edit(r: ProtectionRule) {
  state.protectDialog = { connectionId: props.connectionId, changes: [{ ...target(r.scope, r.database, r.item, r.field), level: r.level }] };
}

function remove(r: ProtectionRule) {
  if (!confirm(`Let agents and reports read ${targetText(r)} again?`)) return;
  void act(() => changeRules(props.connectionId, [{ ...target(r.scope, r.database, r.item, r.field), level: null }]));
}

function accept(list: ProtectionRule[]) {
  state.protectDialog = { connectionId: props.connectionId, changes: list.map((r) => ({ ...target(r.scope, r.database, r.item, r.field), level: r.level })) };
}

function decline(list: ProtectionRule[]) {
  void act(async () => rulesChanged(props.connectionId, await api.protection.decline(props.connectionId, list.map((r) => target(r.scope, r.database, r.item, r.field)))));
}

// Fields whose names look sensitive ------------------------------------------------------

const candidates = ref<(SensitiveField & { on: boolean })[] | null>(null);
const notSearched = ref(0);
const looking = ref(false);
const chosen = computed(() => (candidates.value ?? []).filter((c) => c.on));

async function look() {
  looking.value = true;
  await act(async () => {
    const found = await api.protection.candidates(props.connectionId);
    candidates.value = found.fields.map((f) => ({ ...f, on: true }));
    notSearched.value = found.notSearched;
  });
  looking.value = false;
}

function protectChosen() {
  state.protectDialog = { connectionId: props.connectionId, changes: chosen.value.map((c) => ({ ...target(c.scope, c.database, c.item, c.field), level: c.level })) };
}
// What got a rule meanwhile is no longer a candidate.
watch(active, (now) => {
  const keys = new Set(now.map(targetKey));
  if (candidates.value) candidates.value = candidates.value.filter((c) => !keys.has(targetKey(target(c.scope, c.database, c.item, c.field))));
});

// By hand --------------------------------------------------------------------------------

const adding = ref(false);
const add = ref({ scope: "field" as ProtectionScope, database: "", item: "", field: "" });
const databases = shallowRef<string[]>([]);
const tables = shallowRef<{ name: string; columns: { name: string }[] }[]>([]);
const resources = shallowRef<Record<"table" | "container" | "queue", string[]>>({ table: [], container: [], queue: [] });
const SCOPES = computed<{ scope: ProtectionScope; label: string }[]>(() => [
  { scope: "field", label: azure.value ? "A property of an Azure table" : "A field" },
  { scope: "table", label: "A whole table" },
  ...(azure.value ? ([{ scope: "container", label: "A blob container" }, { scope: "queue", label: "A queue" }] as const) : []),
  { scope: "connection", label: "The whole connection" },
]);

async function startAdding() {
  adding.value = true;
  await act(async () => {
    if (azure.value) {
      const r = await api.azure.resources(props.connectionId);
      const names = (list: string[] | { error: string }) => (Array.isArray(list) ? list : []);
      resources.value = { table: names(r.tables), container: names(r.containers), queue: names(r.queues) };
    } else {
      databases.value = await api.databases(props.connectionId);
      add.value.database ||= conn.value?.database || databases.value[0] || "";
    }
  });
}
watch(
  () => add.value.database,
  (db) => {
    tables.value = [];
    if (db) void act(async () => (tables.value = (await api.relations(props.connectionId, db)).tables));
  },
);
const itemNames = computed(() => {
  const s = add.value.scope;
  if (azure.value) return resources.value[s === "container" || s === "queue" ? s : "table"];
  return tables.value.map((t) => t.name);
});
const fieldNames = computed(() => tables.value.find((t) => t.name === add.value.item)?.columns.map((c) => c.name) ?? []);
const addReady = computed(() => {
  const a = add.value;
  return a.scope === "connection" || (Boolean(a.item.trim()) && (azure.value || Boolean(a.database)) && (a.scope !== "field" || Boolean(a.field.trim())));
});

function submitAdd() {
  const a = add.value;
  const t = a.scope === "connection" ? target("connection") : target(a.scope, azure.value ? "" : a.database, a.item.trim(), a.scope === "field" ? a.field.trim() : "");
  state.protectDialog = { connectionId: props.connectionId, changes: [{ ...t, level: "hidden" }] };
}

// MySQL's own check ----------------------------------------------------------------------

const DEFAULT_USER = "dbober_agents";
const user = ref("");
const password = ref("");
const grants = ref<{ sql: string; note: string } | null>(null);
const test = ref<SignInTest | null>(null);
const signIn = computed(() => rules.value?.signIn ?? null);

const showGrants = () => act(async () => (grants.value = await api.protection.grants(props.connectionId, user.value.trim() || DEFAULT_USER)));
async function copyGrants() {
  await navigator.clipboard?.writeText(grants.value?.sql ?? "");
  toast("Copied the statements.");
}

function saveSignIn() {
  void act(async () => {
    const saved = await api.protection.setSignIn(props.connectionId, user.value.trim() || DEFAULT_USER, password.value || undefined);
    password.value = "";
    user.value = saved.signIn?.user ?? "";
    try {
      test.value = await api.protection.testSignIn(props.connectionId);
    } catch (e) {
      test.value = { ok: false, readable: [], missing: [], message: errorText(e) };
    }
    await rulesChanged(props.connectionId, await api.protection.get(props.connectionId));
  });
}

function removeSignIn() {
  void act(async () => {
    const after = await api.protection.removeSignIn(props.connectionId);
    test.value = null;
    user.value = "";
    loaded.value = after;
    await rulesChanged(props.connectionId, after);
  });
}
const level = (l: ProtectionLevel) => levelLabel(l);
</script>

<template>
  <Modal title="Protected data" :description="`What agents and reports don't get from ${conn?.name ?? 'this connection'}. You still see everything in your own tables and queries.`" width="760px" @close="emit('close')">
    <p v-if="error" class="notice notice--danger" role="alert"><Icon name="alert" /><span>{{ error }}</span></p>
    <p v-if="!rules" class="muted"><span class="spinner" /> Loading…</p>
    <template v-else>
      <section v-if="suggested.length" class="part part--suggested">
        <header class="part__head">
          <h3>Suggested <span class="faint num">{{ suggested.length }}</span></h3>
          <span class="faint small">Nothing changes until you accept.</span>
          <span class="toolbar__spacer" />
          <button class="btn btn--sm" type="button" :disabled="busy" @click="decline(suggested)">Decline all</button>
          <button class="btn btn--primary btn--sm" type="button" :disabled="busy" @click="accept(suggested)">Review and accept</button>
        </header>
        <ul class="rules">
          <li v-for="r in suggested" :key="r.id" class="rule">
            <div class="rule__text">
              <span class="mono">{{ targetText(r) }}</span>
              <small class="muted">{{ [AUTHOR[r.author], r.reason].filter(Boolean).join(": ") }}</small>
            </div>
            <span class="badge">{{ level(r.level) }}</span>
            <button class="btn btn--ghost btn--sm" type="button" :disabled="busy" @click="decline([r])">Decline</button>
            <button class="btn btn--sm" type="button" :disabled="busy" @click="accept([r])">Accept</button>
          </li>
        </ul>
      </section>

      <section class="part">
        <header class="part__head">
          <h3>Rules <span class="faint num">{{ active.length }}</span></h3>
          <span class="badge" :class="rules.enforcement === 'database' ? 'badge--success' : ''" :title="rules.enforcement === 'database' ? 'MySQL itself refuses hidden fields to the sign-in agents and reports use.' : 'DBober checks every query of agents and reports before it runs.'">
            {{ rules.enforcement === "database" ? "Enforced by the database" : "Checked by DBober" }}
          </span>
          <span class="toolbar__spacer" />
          <button class="btn btn--sm" type="button" :disabled="looking" @click="look"><span v-if="looking" class="spinner" /><Icon v-else name="search" :size="13" /> Find sensitive fields</button>
          <button class="btn btn--sm" type="button" @click="startAdding"><Icon name="plus" :size="13" /> Add rule</button>
        </header>

        <form v-if="adding" class="add" @submit.prevent="submitAdd">
          <label class="field"><span>Protect</span>
            <select v-model="add.scope" class="select select--sm"><option v-for="s in SCOPES" :key="s.scope" :value="s.scope">{{ s.label }}</option></select>
          </label>
          <template v-if="add.scope !== 'connection'">
            <label v-if="!azure" class="field"><span>{{ kind === "mysql" ? "Database" : "Schema" }}</span>
              <select v-model="add.database" class="select select--sm"><option v-for="d in databases" :key="d" :value="d">{{ d }}</option></select>
            </label>
            <label class="field"><span>{{ add.scope === "field" ? "Table" : "Name" }}</span>
              <select v-model="add.item" class="select select--sm"><option v-for="n in itemNames" :key="n" :value="n">{{ n }}</option></select>
            </label>
            <label v-if="add.scope === 'field'" class="field"><span>{{ azure ? "Property" : "Field" }}</span>
              <input v-if="azure" v-model="add.field" class="input input--sm mono" placeholder="Email" />
              <select v-else v-model="add.field" class="select select--sm"><option v-for="n in fieldNames" :key="n" :value="n">{{ n }}</option></select>
            </label>
          </template>
          <button class="btn btn--primary btn--sm" type="submit" :disabled="!addReady">Next</button>
          <button class="btn btn--ghost btn--sm" type="button" @click="adding = false">Cancel</button>
        </form>

        <p v-if="!active.length" class="muted empty-line">No rules yet: agents and reports can read everything on this connection. You can also right-click a table, or a column in its data or structure.</p>
        <ul v-else class="rules">
          <li v-for="r in active" :key="r.id" class="rule" :class="{ 'rule--focus': focused(r) }">
            <Icon :name="r.level === 'hidden' ? 'lock' : 'mask'" :size="14" class="muted" />
            <div class="rule__text">
              <span class="mono">{{ targetText(r) }}</span>
              <small v-if="AUTHOR[r.author] || r.reason" class="muted">{{ [r.author === "assistant" ? AUTHOR.assistant : "", r.reason].filter(Boolean).join(": ") }}</small>
            </div>
            <span class="badge" :class="{ 'badge--accent': r.level !== 'hidden' }">{{ level(r.level) }}</span>
            <button v-if="r.scope === 'field'" class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Change the rule for ${targetText(r)}`" title="Change" @click="edit(r)"><Icon name="pencil" :size="14" /></button>
            <button class="btn btn--ghost btn--icon btn--sm btn--danger" type="button" :disabled="busy" :aria-label="`Remove the rule for ${targetText(r)}`" title="Remove" @click="remove(r)"><Icon name="trash" :size="14" /></button>
          </li>
        </ul>
      </section>

      <section v-if="candidates" class="part">
        <header class="part__head">
          <h3>Look sensitive by name <span class="faint num">{{ candidates.length }}</span></h3>
          <span class="toolbar__spacer" />
          <button v-if="candidates.length" class="btn btn--primary btn--sm" type="button" :disabled="!chosen.length" @click="protectChosen">Protect {{ chosen.length }} selected</button>
        </header>
        <p v-if="!candidates.length" class="muted empty-line">No other field names look sensitive.</p>
        <ul v-else class="rules rules--scroll scroll">
          <li v-for="c in candidates" :key="targetKey(c)" class="rule">
            <label class="check rule__text">
              <input v-model="c.on" type="checkbox" />
              <span><span class="mono">{{ targetText(c) }}</span> <small class="muted">{{ c.reason }}</small></span>
            </label>
            <select v-model="c.level" class="select select--sm rule__level" :aria-label="`Level for ${targetText(c)}`"><option v-for="l in LEVELS" :key="l.level" :value="l.level">{{ l.label }}</option></select>
          </li>
        </ul>
        <p v-if="notSearched" class="faint small">{{ notSearched }} more {{ azure ? "tables" : "databases" }} were not searched.</p>
      </section>

      <details v-if="signIn" class="part mysql" :open="Boolean(signIn.user)">
        <summary><strong>Let MySQL enforce it too</strong> <span class="faint">optional</span></summary>
        <p class="muted small">
          DBober already checks every query of agents and reports. With a second MySQL user that has no right to the hidden fields, MySQL refuses them as well, whatever the query looks like. Masked fields are always masked by DBober.
        </p>
        <ol class="steps">
          <li>
            <div class="steps__row">
              <label class="field"><span>User for agents and reports</span><input v-model="user" class="input input--sm mono" :placeholder="DEFAULT_USER" autocomplete="off" /></label>
              <button class="btn btn--sm" type="button" :disabled="busy" @click="showGrants">Show the statements</button>
            </div>
            <template v-if="grants">
              <p class="small muted">Run these as a MySQL administrator, with a password of your own.</p>
              <div class="sql"><pre class="mono scroll">{{ grants.sql }}</pre><button class="btn btn--sm" type="button" @click="copyGrants"><Icon name="copy" :size="13" /> Copy</button></div>
              <p v-if="grants.note" class="small muted">{{ grants.note }}</p>
            </template>
          </li>
          <li>
            <div class="steps__row">
              <label class="field"><span>Its password</span><input v-model="password" class="input input--sm" type="password" autocomplete="new-password" :placeholder="signIn.hasPassword ? 'Saved' : ''" /></label>
              <button class="btn btn--primary btn--sm" type="button" :disabled="busy || (!password && !signIn.hasPassword)" @click="saveSignIn">Save and test</button>
              <button v-if="signIn.user" class="btn btn--ghost btn--sm" type="button" :disabled="busy" @click="removeSignIn">Stop using it</button>
            </div>
          </li>
        </ol>
        <p v-if="test" class="notice" :class="test.ok ? 'notice--success' : 'notice--warning'" role="status"><Icon :name="test.ok ? 'check' : 'alert'" /><span>{{ test.message }}</span></p>
        <p v-else-if="signIn.user && !signIn.provenAt" class="notice notice--warning"><Icon name="alert" /><span>The rules or the sign-in changed since the last test. Run the statements again, then “Save and test”.</span></p>
      </details>
    </template>
    <template #footer><button class="btn" type="button" @click="emit('close')">Close</button></template>
  </Modal>
</template>

<style scoped>
.part + .part {
  margin-top: var(--space-4);
}
.part--suggested {
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-warning-soft);
}
.part__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}
.part__head h3 {
  margin: 0;
  font-size: var(--text-md);
}
.rules {
  margin: 0;
  padding: 0;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  list-style: none;
}
.rules--scroll {
  max-height: 260px;
}
.rule {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 34px;
  padding: var(--space-1) var(--space-2);
}
.rule + .rule {
  border-top: var(--border-width) solid var(--color-border);
}
.rule--focus {
  background: var(--color-surface-selected);
}
.rule__text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.rule__text small {
  font-size: var(--text-sm);
}
.rule__text > small {
  display: block;
}
.rule__level {
  width: 130px;
}
.empty-line {
  margin: 0;
}
.add {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background: var(--color-surface-muted);
}
.add .field {
  min-width: 130px;
}
.mysql summary {
  cursor: pointer;
}
.steps {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-3);
  margin: var(--space-2) 0;
  padding-left: var(--space-4);
}
.steps__row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-2);
}
.steps__row .field {
  width: 220px;
}
.sql {
  position: relative;
}
.sql pre {
  max-height: 180px;
  margin: 0;
  padding: var(--space-2);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  font-size: var(--text-sm);
}
.sql .btn {
  position: absolute;
  top: var(--space-2);
  right: var(--space-2);
}
.small {
  font-size: var(--text-sm);
}
</style>

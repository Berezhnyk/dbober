<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import { api, type ConnectionColor, type Project } from "../lib/api.ts";
import { defaultSchema } from "../lib/dialect.ts";
import { errorText, loadDatabases, loadProjects, openProjectTab, state, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** Creates or edits a project: its name, colour and the saved connections it uses. */
const props = defineProps<{ project?: Project }>();
const emit = defineEmits<{ close: [] }>();

const COLORS: { value: ConnectionColor; label: string }[] = [
  { value: "none", label: "No colour" },
  { value: "green", label: "Green" },
  { value: "blue", label: "Blue" },
  { value: "violet", label: "Violet" },
  { value: "amber", label: "Amber" },
  { value: "red", label: "Red" },
];

const form = reactive({
  name: props.project?.name ?? "",
  description: props.project?.description ?? "",
  color: (props.project?.color ?? "none") as ConnectionColor,
});

interface Row {
  connectionId: string;
  alias: string;
  database: string;
}
const rows = ref<Row[]>((props.project?.connections ?? []).map((c) => ({ connectionId: c.connectionId, alias: c.alias, database: c.database ?? "" })));
const busy = ref(false);
const error = ref<string | null>(null);

const available = computed(() => state.connections.filter((c) => !rows.value.some((r) => r.connectionId === c.id)));
const nameOf = (id: string) => state.connections.find((c) => c.id === id);

function slug(text: string) {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "db";
}

function add(id: string) {
  const conn = nameOf(id);
  if (!conn) return;
  let alias = slug(conn.name);
  while (rows.value.some((r) => r.alias === alias)) alias += "_2";
  rows.value.push({ connectionId: id, alias, database: conn.database ?? defaultSchema(conn.kind) ?? "" });
  if (conn.kind !== "azure-storage") void loadDatabases(id);
}
for (const r of rows.value) if (nameOf(r.connectionId)?.kind !== "azure-storage") void loadDatabases(r.connectionId);

function databasesOf(id: string): string[] {
  const d = state.databases[id];
  return Array.isArray(d) ? d : [];
}

const duplicateAlias = computed(() => {
  const seen = new Set<string>();
  for (const r of rows.value) {
    if (seen.has(r.alias)) return r.alias;
    seen.add(r.alias);
  }
  return null;
});

async function save() {
  if (!form.name.trim()) {
    error.value = "Give the project a name.";
    return;
  }
  if (duplicateAlias.value) {
    error.value = `The alias "${duplicateAlias.value}" is used twice.`;
    return;
  }
  busy.value = true;
  error.value = null;
  const input = { ...form, connections: rows.value.map((r) => ({ connectionId: r.connectionId, alias: slug(r.alias), database: r.database || null })) };
  try {
    const saved = props.project ? await api.projects.update(props.project.id, input) : await api.projects.create(input);
    await loadProjects();
    state.sidebarMode = "projects";
    state.expanded.add(`p:${saved.id}`);
    openProjectTab(saved.id, props.project ? undefined : "overview");
    toast(props.project ? `Saved "${saved.name}".` : `Created the project "${saved.name}".`, "success");
    emit("close");
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal
    :title="props.project ? 'Edit project' : 'New project'"
    description="A project groups saved connections. Its semantic model and conversations refer to each connection by its alias."
    width="600px"
    @close="emit('close')"
  >
    <form id="project-form" class="form" @submit.prevent="save">
      <div class="row">
        <label class="field grow">
          <span>Name</span>
          <input v-model="form.name" class="input" placeholder="Sales analytics" autofocus />
        </label>
        <label class="field">
          <span>Colour</span>
          <select v-model="form.color" class="select">
            <option v-for="o in COLORS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </label>
      </div>
      <label class="field">
        <span>Description <span class="faint">(optional, shared with the assistant)</span></span>
        <textarea v-model="form.description" class="textarea" rows="2" placeholder="What questions this project answers, who uses it" />
      </label>

      <fieldset class="conns">
        <legend>Connections</legend>
        <p v-if="!rows.length" class="muted small">No connections yet. Add the databases this project reads from.</p>
        <div v-else class="conns__grid">
          <span class="conns__label">Connection</span>
          <span class="conns__label">Alias</span>
          <span class="conns__label">Default database</span>
          <span />
          <template v-for="(r, i) in rows" :key="r.connectionId">
            <span class="conns__name" :data-color="nameOf(r.connectionId)?.color ?? 'none'">
              <span class="tag-dot" />
              <Icon v-if="nameOf(r.connectionId)?.kind === 'azure-storage'" name="cloud" :size="13" class="faint" />
              <Icon v-else-if="nameOf(r.connectionId)?.kind === 'delta'" name="layers" :size="13" class="faint" />
              <Icon v-else-if="nameOf(r.connectionId)?.kind === 'fabric'" name="warehouse" :size="13" class="faint" />
              {{ nameOf(r.connectionId)?.name ?? "Missing connection" }}
            </span>
            <input v-model="r.alias" class="input input--sm mono" :aria-label="`Alias for ${nameOf(r.connectionId)?.name}`" spellcheck="false" :aria-invalid="duplicateAlias === r.alias" />
            <template v-if="nameOf(r.connectionId)?.kind === 'azure-storage'">
              <span class="faint small">Tables, no database</span>
            </template>
            <select v-else v-model="r.database" class="select select--sm" :aria-label="`Default database for ${nameOf(r.connectionId)?.name}`">
              <option v-if="!defaultSchema(nameOf(r.connectionId)?.kind)" value="">None</option>
              <option v-if="r.database && !databasesOf(r.connectionId).includes(r.database)" :value="r.database">{{ r.database }}</option>
              <option v-for="d in databasesOf(r.connectionId)" :key="d" :value="d">{{ d }}</option>
            </select>
            <button class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Remove ${nameOf(r.connectionId)?.name}`" @click="rows.splice(i, 1)">
              <Icon name="x" />
            </button>
          </template>
        </div>
        <label v-if="available.length" class="field add">
          <span class="sr-only">Add a connection</span>
          <select class="select select--sm" value="" @change="add(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''">
            <option value="" disabled>+ Add a saved connection…</option>
            <option v-for="c in available" :key="c.id" :value="c.id">{{ c.name }}{{ c.kind === "azure-storage" ? " (Azure Storage)" : c.kind === "delta" ? " (Delta Lake)" : c.kind === "fabric" ? " (Fabric SQL)" : "" }}</option>
          </select>
        </label>
        <p v-else-if="!state.connections.length" class="muted small">Save a connection first, from the Connections side of the sidebar.</p>
      </fieldset>

      <div v-if="error" class="notice notice--danger" role="alert">
        <Icon name="alert" />
        <pre>{{ error }}</pre>
      </div>
    </form>
    <template #footer>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="project-form" :disabled="busy">
        <span v-if="busy" class="spinner" /> {{ props.project ? "Save" : "Create project" }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.form {
  display: grid;
  gap: var(--space-3);
}
.row {
  display: flex;
  gap: var(--space-3);
}
.grow {
  flex: 1;
}
.small {
  font-size: var(--text-sm);
}
.conns {
  display: grid;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
}
.conns legend {
  padding: 0 var(--space-1);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.conns p {
  margin: 0;
}
.conns__grid {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 1.2fr) auto;
  gap: var(--space-2);
  align-items: center;
}
.conns__label {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
}
.conns__name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.add {
  max-width: 280px;
}
</style>

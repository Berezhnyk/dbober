<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { api, type ColumnDraft, type ColumnInfo, type StructureChange, type TableDetails } from "../lib/api.ts";
import { closeTab, connectionById, errorText, openTableTab, refreshSchema, toast, type Tab } from "../lib/state.ts";
import { levelHint, levelLabel, levelOf, protectField, target } from "../lib/protection.ts";
import ColumnDialog from "./ColumnDialog.vue";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import SqlPreviewDialog from "./SqlPreviewDialog.vue";

const props = defineProps<{ tab: Tab; details: TableDetails | null; error: string | null }>();
const emit = defineEmits<{ reload: [] }>();

const connection = computed(() => connectionById(props.tab.connectionId));
const readOnly = computed(() => Boolean(connection.value?.readOnly));
const t = computed(() => props.details);

const columnDialog = ref<{ column?: ColumnInfo } | null>(null);
const indexDialog = ref(false);
const fkDialog = ref(false);
const preview = shallowRef<{ title: string; sql: string; change: StructureChange; danger: boolean; after?: () => void } | null>(null);

const indexForm = ref({ name: "", columns: [] as string[], unique: false });
const fkForm = ref({ name: "", column: "", refTable: "", refColumn: "", onDelete: "RESTRICT", onUpdate: "RESTRICT" });
const refTables = shallowRef<string[]>([]);
const refColumns = shallowRef<string[]>([]);

async function review(title: string, change: StructureChange, danger = false, after?: () => void) {
  try {
    const { sql } = await api.previewStructure(props.tab.connectionId, props.tab.database!, change);
    preview.value = { title, sql, change, danger, after };
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

async function apply() {
  const p = preview.value!;
  await api.applyStructure(props.tab.connectionId, props.tab.database!, p.change);
  toast("Done.", "success");
  void refreshSchema(props.tab.connectionId, props.tab.database);
  if (p.after) p.after();
  else emit("reload");
}

function onColumn(draft: ColumnDraft, after: string | null | undefined) {
  const existing = columnDialog.value?.column;
  columnDialog.value = null;
  const table = props.tab.table!;
  if (existing) void review(`Change column ${existing.name}`, { kind: "modifyColumn", table, column: existing.name, to: draft });
  else void review("Add column", { kind: "addColumn", table, column: draft, after });
}

const columnTarget = (c: ColumnInfo) => target("field", props.tab.database ?? "", props.tab.table!, c.name);
const columnLevel = (c: ColumnInfo) => levelOf(props.tab.connectionId, columnTarget(c));
function dropColumn(c: ColumnInfo) {
  void review(`Drop column ${c.name}`, { kind: "dropColumn", table: props.tab.table!, column: c.name }, true);
}

function openIndexDialog() {
  indexForm.value = { name: `${props.tab.table}_idx_${(t.value?.indexes.length ?? 0) + 1}`, columns: [], unique: false };
  indexDialog.value = true;
}

function submitIndex() {
  indexDialog.value = false;
  const f = indexForm.value;
  void review("Add index", { kind: "addIndex", table: props.tab.table!, name: f.name, columns: f.columns, unique: f.unique });
}

async function openFkDialog() {
  fkForm.value = { name: `${props.tab.table}_fk_${(t.value?.foreignKeys.length ?? 0) + 1}`, column: t.value?.columns[0]?.name ?? "", refTable: "", refColumn: "", onDelete: "RESTRICT", onUpdate: "RESTRICT" };
  fkDialog.value = true;
  refTables.value = (await api.tables(props.tab.connectionId, props.tab.database!)).filter((x) => x.type === "table").map((x) => x.name);
}

watch(
  () => fkForm.value.refTable,
  async (table) => {
    refColumns.value = table ? (await api.table(props.tab.connectionId, props.tab.database!, table)).columns.map((c) => c.name) : [];
    fkForm.value.refColumn = refColumns.value[0] ?? "";
  },
);

function submitFk() {
  fkDialog.value = false;
  const f = fkForm.value;
  void review("Add foreign key", {
    kind: "addForeignKey",
    table: props.tab.table!,
    name: f.name,
    columns: [f.column],
    refTable: f.refTable,
    refColumns: [f.refColumn],
    onDelete: f.onDelete,
    onUpdate: f.onUpdate,
  });
}

function renameTable() {
  const to = prompt(`Rename ${props.tab.table} to`, props.tab.table);
  if (!to || to === props.tab.table) return;
  const tab = props.tab;
  void review(`Rename ${tab.table}`, { kind: "renameTable", table: tab.table!, to }, false, () => {
    closeTab(tab.id);
    openTableTab(tab.connectionId, tab.database!, to, "structure");
  });
}

function truncateTable() {
  void review(`Empty ${props.tab.table}`, { kind: "truncateTable", table: props.tab.table! }, true);
}

function dropTable() {
  const tab = props.tab;
  void review(`Drop ${tab.table}`, { kind: "dropTable", table: tab.table! }, true, () => closeTab(tab.id));
}

const ACTIONS = ["RESTRICT", "CASCADE", "SET NULL", "NO ACTION"];
</script>

<template>
  <div class="structure scroll">
    <div v-if="props.error" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ props.error }}</pre></div>
    <div v-else-if="!t" class="empty"><span class="spinner" /></div>
    <template v-else>
      <header class="summary">
        <div>
          <h2>{{ t.name }} <span class="badge">{{ t.type }}</span></h2>
          <p class="muted">
            {{ t.engine ?? "" }}<template v-if="t.rows != null"> · {{ t.delta ? "" : "about " }}{{ t.rows.toLocaleString() }} rows</template>
            <template v-if="t.comment"> · {{ t.comment }}</template>
          </p>
        </div>
        <div v-if="!readOnly && t.type === 'table'" class="summary__actions">
          <button class="btn btn--sm" type="button" @click="renameTable"><Icon name="pencil" :size="14" /> Rename</button>
          <button class="btn btn--sm btn--danger" type="button" @click="truncateTable">Empty</button>
          <button class="btn btn--sm btn--danger" type="button" @click="dropTable"><Icon name="trash" :size="14" /> Drop</button>
        </div>
      </header>

      <section v-if="t.delta" class="delta">
        <div class="section__head"><h3>Delta table</h3></div>
        <div v-for="w in t.warnings" :key="w" class="notice notice--warning" role="note"><Icon name="alert" /><span>{{ w }}</span></div>
        <dl class="facts">
          <div><dt>Location</dt><dd class="mono path">{{ t.delta.path }}</dd></div>
          <div><dt>Version</dt><dd class="num">{{ t.delta.version ?? "?" }}<button class="link" type="button" @click="tab.view = 'history'">history</button></dd></div>
          <div v-if="t.delta.files != null"><dt>Data files</dt><dd class="num">{{ t.delta.files.toLocaleString() }}</dd></div>
          <div><dt>Partitioned by</dt><dd class="mono">{{ t.delta.partitionColumns.join(", ") || "nothing" }}</dd></div>
          <div v-if="t.delta.lastCommitAt"><dt>Last commit</dt><dd>{{ new Date(t.delta.lastCommitAt).toLocaleString() }}</dd></div>
          <div v-if="t.delta.createdAt"><dt>Created</dt><dd>{{ new Date(t.delta.createdAt).toLocaleString() }}</dd></div>
          <div>
            <dt>Protocol</dt>
            <dd>reader {{ t.delta.minReaderVersion ?? "?" }}, writer {{ t.delta.minWriterVersion ?? "?" }}</dd>
          </div>
          <div v-if="t.delta.readerFeatures.length || t.delta.writerFeatures.length">
            <dt>Features</dt>
            <dd class="features">
              <span v-for="f in [...new Set([...t.delta.readerFeatures, ...t.delta.writerFeatures])]" :key="f" class="badge">{{ f }}</span>
            </dd>
          </div>
        </dl>
        <template v-if="Object.keys(t.delta.properties).length">
          <h4>Table properties</h4>
          <table class="spec">
            <tbody>
              <tr v-for="(v, k) in t.delta.properties" :key="k">
                <td class="mono">{{ k }}</td>
                <td class="mono">{{ v }}</td>
              </tr>
            </tbody>
          </table>
        </template>
      </section>

      <section>
        <div class="section__head">
          <h3>Columns <span class="faint num">{{ t.columns.length }}</span></h3>
          <button v-if="!readOnly && t.type === 'table'" class="btn btn--sm" type="button" @click="columnDialog = {}"><Icon name="plus" :size="14" /> Column</button>
        </div>
        <table class="spec">
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th>Null</th>
              <th>Default</th>
              <th>Extra</th>
              <th>Comment</th>
              <th class="actions"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in t.columns" :key="c.name">
              <td class="name">
                <Icon v-if="c.key === 'PRI'" name="key" :size="12" class="pk" label="Primary key" />
                <span>{{ c.name }}</span>
                <span v-if="columnLevel(c)" class="badge badge--accent protected" :title="levelHint(columnLevel(c)!)"><Icon name="shield" :size="11" />&nbsp;{{ levelLabel(columnLevel(c)!) }}</span>
              </td>
              <td class="mono">{{ c.type }}</td>
              <td>{{ c.nullable ? "yes" : "" }}</td>
              <td class="mono" :class="{ faint: c.default == null }">{{ c.default ?? (c.nullable ? "NULL" : "") }}</td>
              <td class="faint">{{ c.extra }}</td>
              <td class="muted">{{ c.comment }}</td>
              <td class="actions">
                <button class="btn btn--ghost btn--icon btn--sm" type="button" :title="columnLevel(c) ? 'Change protection' : 'Protect from agents and reports'" :aria-label="`Protect ${c.name} from agents and reports`" @click="protectField(tab.connectionId, columnTarget(c), c.type)"><Icon name="shield" :size="14" /></button>
                <template v-if="!readOnly && t.type === 'table'">
                  <button class="btn btn--ghost btn--icon btn--sm" type="button" :aria-label="`Change ${c.name}`" @click="columnDialog = { column: c }"><Icon name="pencil" :size="14" /></button>
                  <button class="btn btn--ghost btn--icon btn--sm btn--danger" type="button" :aria-label="`Drop ${c.name}`" @click="dropColumn(c)"><Icon name="trash" :size="14" /></button>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="t.type === 'table' && !t.delta">
        <div class="section__head">
          <h3>Indexes <span class="faint num">{{ t.indexes.length }}</span></h3>
          <button v-if="!readOnly" class="btn btn--sm" type="button" @click="openIndexDialog"><Icon name="plus" :size="14" /> Index</button>
        </div>
        <table class="spec">
          <thead>
            <tr><th>Name</th><th>Columns</th><th>Unique</th><th>Type</th><th class="actions"><span class="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            <tr v-for="i in t.indexes" :key="i.name">
              <td class="name">{{ i.name }}</td>
              <td class="mono">{{ i.columns.join(", ") }}</td>
              <td>{{ i.unique ? "yes" : "" }}</td>
              <td class="faint">{{ i.type }}</td>
              <td class="actions">
                <button
                  v-if="!readOnly"
                  class="btn btn--ghost btn--icon btn--sm btn--danger"
                  type="button"
                  :aria-label="`Drop ${i.name}`"
                  @click="review(`Drop index ${i.name}`, { kind: 'dropIndex', table: tab.table!, name: i.name }, true)"
                >
                  <Icon name="trash" :size="14" />
                </button>
              </td>
            </tr>
            <tr v-if="t.indexes.length === 0"><td colspan="5" class="faint">No indexes</td></tr>
          </tbody>
        </table>
      </section>

      <section v-if="t.type === 'table' && !t.delta">
        <div class="section__head">
          <h3>Foreign keys <span class="faint num">{{ t.foreignKeys.length }}</span></h3>
          <button v-if="!readOnly" class="btn btn--sm" type="button" @click="openFkDialog"><Icon name="plus" :size="14" /> Foreign key</button>
        </div>
        <table class="spec">
          <thead>
            <tr><th>Name</th><th>Columns</th><th>References</th><th>On delete</th><th>On update</th><th class="actions"><span class="sr-only">Actions</span></th></tr>
          </thead>
          <tbody>
            <tr v-for="fk in t.foreignKeys" :key="fk.name">
              <td class="name">{{ fk.name }}</td>
              <td class="mono">{{ fk.columns.join(", ") }}</td>
              <td>
                <button class="link" type="button" @click="openTableTab(tab.connectionId, fk.refSchema, fk.refTable, 'structure')">{{ fk.refTable }}</button>
                <span class="mono faint"> ({{ fk.refColumns.join(", ") }})</span>
              </td>
              <td class="faint">{{ fk.onDelete }}</td>
              <td class="faint">{{ fk.onUpdate }}</td>
              <td class="actions">
                <button
                  v-if="!readOnly"
                  class="btn btn--ghost btn--icon btn--sm btn--danger"
                  type="button"
                  :aria-label="`Drop ${fk.name}`"
                  @click="review(`Drop foreign key ${fk.name}`, { kind: 'dropForeignKey', table: tab.table!, name: fk.name }, true)"
                >
                  <Icon name="trash" :size="14" />
                </button>
              </td>
            </tr>
            <tr v-if="t.foreignKeys.length === 0"><td colspan="6" class="faint">No foreign keys</td></tr>
          </tbody>
        </table>
      </section>

      <section v-if="t.referencedBy.length">
        <div class="section__head"><h3>Referenced by <span class="faint num">{{ t.referencedBy.length }}</span></h3></div>
        <ul class="refs">
          <li v-for="fk in t.referencedBy" :key="`${fk.table}.${fk.name}`">
            <button class="link" type="button" @click="openTableTab(tab.connectionId, tab.database!, fk.table, 'structure')">{{ fk.table }}</button>
            <span class="mono faint">({{ fk.columns.join(", ") }}) → ({{ fk.refColumns.join(", ") }})</span>
            <span class="faint">on delete {{ fk.onDelete.toLowerCase() }}</span>
          </li>
        </ul>
      </section>
    </template>

    <ColumnDialog v-if="columnDialog && t" :column="columnDialog.column" :columns="t.columns.map((c) => c.name)" @close="columnDialog = null" @submit="onColumn" />

    <Modal v-if="indexDialog && t" title="Add index" width="440px" @close="indexDialog = false">
      <form id="index-form" class="form" @submit.prevent="submitIndex">
        <label class="field"><span>Name</span><input v-model="indexForm.name" class="input" required /></label>
        <fieldset class="field cols">
          <legend>Columns, in order</legend>
          <label v-for="c in t.columns" :key="c.name" class="check">
            <input v-model="indexForm.columns" type="checkbox" :value="c.name" /> {{ c.name }}
            <span v-if="indexForm.columns.includes(c.name)" class="badge">{{ indexForm.columns.indexOf(c.name) + 1 }}</span>
          </label>
        </fieldset>
        <label class="check"><input v-model="indexForm.unique" type="checkbox" /> Unique</label>
      </form>
      <template #footer>
        <button class="btn btn--ghost" type="button" @click="indexDialog = false">Cancel</button>
        <button class="btn btn--primary" type="submit" form="index-form" :disabled="indexForm.columns.length === 0">Review SQL</button>
      </template>
    </Modal>

    <Modal v-if="fkDialog && t" title="Add foreign key" width="480px" @close="fkDialog = false">
      <form id="fk-form" class="form" @submit.prevent="submitFk">
        <label class="field"><span>Name</span><input v-model="fkForm.name" class="input" required /></label>
        <label class="field">
          <span>Column</span>
          <select v-model="fkForm.column" class="select"><option v-for="c in t.columns" :key="c.name" :value="c.name">{{ c.name }}</option></select>
        </label>
        <div class="pair">
          <label class="field">
            <span>References table</span>
            <select v-model="fkForm.refTable" class="select" required><option v-for="name in refTables" :key="name" :value="name">{{ name }}</option></select>
          </label>
          <label class="field">
            <span>Column</span>
            <select v-model="fkForm.refColumn" class="select" required><option v-for="name in refColumns" :key="name" :value="name">{{ name }}</option></select>
          </label>
        </div>
        <div class="pair">
          <label class="field"><span>On delete</span><select v-model="fkForm.onDelete" class="select"><option v-for="a in ACTIONS" :key="a">{{ a }}</option></select></label>
          <label class="field"><span>On update</span><select v-model="fkForm.onUpdate" class="select"><option v-for="a in ACTIONS" :key="a">{{ a }}</option></select></label>
        </div>
      </form>
      <template #footer>
        <button class="btn btn--ghost" type="button" @click="fkDialog = false">Cancel</button>
        <button class="btn btn--primary" type="submit" form="fk-form" :disabled="!fkForm.refTable || !fkForm.refColumn">Review SQL</button>
      </template>
    </Modal>

    <SqlPreviewDialog
      v-if="preview"
      :title="preview.title"
      :statements="[preview.sql]"
      :danger="preview.danger"
      :confirm-label="preview.danger ? 'Run it' : 'Run'"
      :apply="apply"
      @close="preview = null"
    />
  </div>
</template>

<style scoped>
.facts {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--space-2) var(--space-4);
  margin: 0 0 var(--space-3);
}
.facts dt {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.facts dd {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2);
  margin: 2px 0 0;
}
.facts .path {
  word-break: break-all;
}
.facts div:first-child {
  grid-column: 1 / -1;
}
.features {
  gap: var(--space-1);
}
.delta h4 {
  margin: var(--space-3) 0 var(--space-2);
  font-size: var(--text-sm);
}
.structure {
  height: 100%;
  padding: var(--space-4) var(--space-5) var(--space-6);
  background: var(--color-surface);
}
.summary {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  margin-bottom: var(--space-4);
}
.summary h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xl);
}
.summary p {
  margin: var(--space-1) 0 0;
}
.summary__actions {
  display: flex;
  gap: var(--space-2);
}
section {
  margin-bottom: var(--space-5);
}
.section__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-2);
}
.section__head h3 {
  font-size: var(--text-md);
}
.spec {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.spec th {
  padding: var(--space-1) var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border-strong);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-strong);
  letter-spacing: 0.04em;
  text-align: left;
  text-transform: uppercase;
}
.spec td {
  height: var(--row-height);
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
}
.spec tr:hover td {
  background: var(--color-surface-muted);
}
.spec .protected {
  margin-left: var(--space-2);
}
.name {
  font-weight: var(--weight-medium);
}
.spec .name > * {
  vertical-align: middle;
}
.pk {
  display: inline-block;
  margin-right: 4px;
  color: var(--color-key);
}
.actions {
  width: 72px;
  text-align: right;
  white-space: nowrap;
}
.actions .btn {
  display: inline-flex;
}
.link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-accent);
  font: inherit;
  cursor: pointer;
}
.link:hover {
  text-decoration: underline;
}
.refs {
  display: grid;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--text-sm);
}
.refs li {
  display: flex;
  gap: var(--space-2);
}
.form {
  display: grid;
  gap: var(--space-3);
}
.cols {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  max-height: 240px;
  overflow: auto;
}
.cols legend {
  padding: 0 var(--space-1);
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}
.pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-3);
}
</style>

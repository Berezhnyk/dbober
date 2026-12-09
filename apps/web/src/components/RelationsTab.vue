<script setup lang="ts">
import dagre from "@dagrejs/dagre";
import { Background } from "@vue-flow/background";
import { Controls } from "@vue-flow/controls";
import { Handle, MarkerType, Position, VueFlow, useVueFlow, type Edge, type Node } from "@vue-flow/core";
import { MiniMap } from "@vue-flow/minimap";
import "@vue-flow/core/dist/style.css";
import "@vue-flow/core/dist/theme-default.css";
import "@vue-flow/controls/dist/style.css";
import "@vue-flow/minimap/dist/style.css";
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import type { Relations } from "../lib/api.ts";
import { askAi, errorText, loadSchema, openTableTab, schemaVersion, type Tab } from "../lib/state.ts";
import Icon from "./Icon.vue";

/** The ER diagram of one database, from its foreign keys, laid out left to right with dagre. */
const props = defineProps<{ tab: Tab }>();

const relations = shallowRef<Relations | null>(null);
const error = ref<string | null>(null);
const focus = ref<string>("");
const showColumns = ref<"all" | "keys">("all");
const hideIsolated = ref(false);
const flowId = `relations-${props.tab.id}`;
const { fitView } = useVueFlow(flowId);

async function load(force = false) {
  error.value = null;
  try {
    relations.value = await loadSchema(props.tab.connectionId, props.tab.database!, force);
  } catch (e) {
    error.value = errorText(e);
  }
}
watch(() => [props.tab.connectionId, props.tab.database, schemaVersion.value], () => load(), { immediate: true });

const NODE_WIDTH = 240;
const HEADER = 34;
const ROW = 22;

const visibleTables = computed(() => {
  const r = relations.value;
  if (!r) return new Set<string>();
  const linked = new Set<string>();
  for (const fk of r.foreignKeys) {
    if (fk.refSchema !== r.schema) continue;
    linked.add(fk.table);
    linked.add(fk.refTable);
  }
  if (focus.value) {
    const near = new Set([focus.value]);
    for (const fk of r.foreignKeys) {
      if (fk.table === focus.value) near.add(fk.refTable);
      if (fk.refTable === focus.value) near.add(fk.table);
    }
    return near;
  }
  return new Set(r.tables.map((t) => t.name).filter((name) => !hideIsolated.value || linked.has(name)));
});

const fkColumns = computed(() => {
  const set = new Set<string>();
  for (const fk of relations.value?.foreignKeys ?? []) for (const c of fk.columns) set.add(`${fk.table}.${c}`);
  return set;
});

const graph = computed(() => {
  const r = relations.value;
  if (!r) return { nodes: [] as Node[], edges: [] as Edge[] };
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 36, ranksep: 90, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  const tables = r.tables.filter((t) => visibleTables.value.has(t.name));
  const columnsOf = (t: Relations["tables"][number]) =>
    showColumns.value === "all" ? t.columns : t.columns.filter((c) => c.key === "PRI" || fkColumns.value.has(`${t.name}.${c.name}`));
  for (const t of tables) g.setNode(t.name, { width: NODE_WIDTH, height: HEADER + columnsOf(t).length * ROW + 8 });
  const fks = r.foreignKeys.filter((fk) => fk.refSchema === r.schema && visibleTables.value.has(fk.table) && visibleTables.value.has(fk.refTable));
  for (const fk of fks) if (fk.table !== fk.refTable) g.setEdge(fk.table, fk.refTable);
  dagre.layout(g);
  const nodes: Node[] = tables.map((t) => {
    const n = g.node(t.name);
    return {
      id: t.name,
      type: "table",
      position: { x: n.x - n.width / 2, y: n.y - n.height / 2 },
      data: { table: t, columns: columnsOf(t), focused: focus.value === t.name },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
    };
  });
  const edges: Edge[] = fks.filter((fk) => fk.table !== fk.refTable).map((fk) => ({
    id: `${fk.table}.${fk.name}`,
    source: fk.table,
    target: fk.refTable,
    type: "smoothstep",
    label: fk.columns.join(", "),
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    data: fk,
    class: fk.table === focus.value || fk.refTable === focus.value ? "edge--focus" : "",
  }));
  return { nodes, edges };
});

watch(graph, () => nextTick(() => setTimeout(() => fitView({ padding: 0.15, duration: 200 }), 30)));

const tableNames = computed(() => relations.value?.tables.map((t) => t.name) ?? []);

function ask() {
  askAi(`Look at the relations in the database \`${props.tab.database}\` (use get_relations) and explain the data model: the main entities, how they connect, and any missing or suspicious foreign keys.`);
}
</script>

<template>
  <div class="relations">
    <div class="toolbar">
      <label class="ctl">
        <span class="muted">Focus</span>
        <select v-model="focus" class="select select--sm">
          <option value="">All tables</option>
          <option v-for="name in tableNames" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <label class="ctl">
        <span class="muted">Columns</span>
        <select v-model="showColumns" class="select select--sm">
          <option value="all">All</option>
          <option value="keys">Keys only</option>
        </select>
      </label>
      <label class="check small"><input v-model="hideIsolated" type="checkbox" :disabled="Boolean(focus)" /> Hide tables without relations</label>
      <span class="toolbar__spacer" />
      <span v-if="relations" class="faint small num">{{ graph.nodes.length }} tables · {{ graph.edges.length }} relations</span>
      <button class="btn btn--ghost btn--sm" type="button" @click="load(true)"><Icon name="refresh" :size="14" /> Refresh</button>
      <button class="btn btn--ghost btn--sm" type="button" @click="ask"><Icon name="sparkles" :size="14" /> Explain</button>
    </div>
    <div v-if="error" class="notice notice--danger msg" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>
    <div v-else-if="relations && relations.tables.length === 0" class="empty"><h2>No tables</h2><p>This database is empty.</p></div>
    <div v-else class="canvas">
      <VueFlow
        :id="flowId"
        :nodes="graph.nodes"
        :edges="graph.edges"
        :min-zoom="0.1"
        :max-zoom="2"
        :nodes-connectable="false"
        :elements-selectable="true"
        fit-view-on-init
        @node-double-click="({ node }) => openTableTab(tab.connectionId, tab.database!, node.id, 'structure')"
        @node-click="({ node }) => (focus = focus === node.id ? '' : node.id)"
      >
        <template #node-table="{ data }">
          <div class="entity" :class="{ 'entity--focused': data.focused, 'entity--view': data.table.type === 'view' }" :style="{ width: `${NODE_WIDTH}px` }">
            <Handle type="target" :position="Position.Left" />
            <Handle type="source" :position="Position.Right" />
            <div class="entity__head" :title="'Double-click to open ' + data.table.name">
              <Icon :name="data.table.type === 'view' ? 'view' : 'table'" :size="14" />
              <span class="entity__name">{{ data.table.name }}</span>
            </div>
            <ul class="entity__cols">
              <li v-for="c in data.columns" :key="c.name" class="entity__col">
                <span class="entity__mark">
                  <Icon v-if="c.key === 'PRI'" name="key" :size="11" class="pk" label="Primary key" />
                  <Icon v-else-if="fkColumns.has(`${data.table.name}.${c.name}`)" name="link" :size="11" class="fk" label="Foreign key" />
                </span>
                <span class="entity__col-name">{{ c.name }}</span>
                <span class="entity__type">{{ c.type }}</span>
              </li>
            </ul>
          </div>
        </template>
        <Background :gap="18" />
        <Controls :show-interactive="false" />
        <MiniMap pannable zoomable />
      </VueFlow>
    </div>
  </div>
</template>

<style scoped>
.relations {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.ctl,
.check {
  white-space: nowrap;
}
.ctl {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  margin-right: var(--space-2);
  font-size: var(--text-sm);
}
.ctl .select {
  width: auto;
}
.small {
  font-size: var(--text-sm);
}
.msg {
  margin: var(--space-3);
}
.canvas {
  flex: 1;
  min-height: 0;
  background: var(--color-canvas);
}
.entity {
  overflow: hidden;
  border: var(--border-width) solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  box-shadow: var(--shadow-sm);
  font-size: 12px;
  color: var(--color-text);
}
.entity--focused {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}
.entity__head {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 var(--space-2);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  border-bottom: var(--border-width) solid var(--color-border);
}
.entity--view .entity__head {
  background: var(--color-surface-sunken);
  color: var(--color-text-muted);
}
.entity__name {
  overflow: hidden;
  font-weight: var(--weight-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text);
}
.entity__cols {
  margin: 0;
  padding: 4px 0;
  list-style: none;
}
.entity__col {
  display: grid;
  grid-template-columns: 16px 1fr auto;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 var(--space-2);
}
.entity__col-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.entity__type {
  max-width: 100px;
  overflow: hidden;
  color: var(--color-text-faint);
  font-family: var(--font-mono);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.pk {
  color: var(--color-key);
}
.fk {
  color: var(--color-accent);
}
:deep(.vue-flow__edge-path) {
  stroke: var(--color-border-strong);
  stroke-width: 1.5;
}
:deep(.edge--focus .vue-flow__edge-path) {
  stroke: var(--color-accent);
  stroke-width: 2;
}
:deep(.vue-flow__edge-textbg) {
  fill: var(--color-surface);
}
:deep(.vue-flow__edge-text) {
  fill: var(--color-text-muted);
  font-size: 11px;
  font-family: var(--font-mono);
}
:deep(.vue-flow__node-table) {
  padding: 0;
  border: 0;
  background: none;
}
:deep(.vue-flow__handle) {
  opacity: 0;
}
:deep(.vue-flow__controls) {
  box-shadow: var(--shadow-sm);
}
:deep(.vue-flow__controls-button) {
  background: var(--color-surface);
  border-bottom-color: var(--color-border);
  fill: var(--color-text);
}
:deep(.vue-flow__minimap) {
  background: var(--color-surface);
  border: var(--border-width) solid var(--color-border);
}
:deep(.vue-flow__background) {
  color: var(--color-border);
}
</style>

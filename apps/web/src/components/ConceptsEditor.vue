<script setup lang="ts">
import dagre from "@dagrejs/dagre";
import { Background } from "@vue-flow/background";
import { Controls } from "@vue-flow/controls";
import { Handle, MarkerType, Position, VueFlow, useVueFlow, type Connection, type Edge, type Node, type NodeDragEvent } from "@vue-flow/core";
import "@vue-flow/core/dist/style.css";
import "@vue-flow/core/dist/theme-default.css";
import "@vue-flow/controls/dist/style.css";
import { computed, nextTick, ref, watch } from "vue";
import { api, type ModelProblem, type Project } from "../lib/api.ts";
import { emptyConcept, freeName, readModel, singular, toYamlValue, writeConcept, type ConceptDraft } from "../lib/concepts.ts";
import { connectionById, errorText, toast } from "../lib/state.ts";
import ConceptPanel from "./ConceptPanel.vue";
import Icon from "./Icon.vue";

/**
 * The visual editor for the ontology: concepts as boxes, relations as arrows. It edits the model's
 * YAML (`concepts:`) directly, so saving a version, checks and history work as for the YAML view.
 */
const props = defineProps<{ project: Project; problems: ModelProblem[] }>();
const text = defineModel<string>({ required: true });
const emit = defineEmits<{ yaml: [] }>();

const azureAliases = computed(() => props.project.connections.filter((c) => connectionById(c.connectionId)?.kind === "azure-storage").map((c) => c.alias));
const model = computed(() => readModel(text.value, azureAliases.value));
const names = computed(() => model.value.concepts.map((c) => c.name));
const selected = ref<string | null>(null);
const focusRelation = ref<number | null>(null);
const drafting = ref(false);
const flowId = `concepts-${props.project.id}`;
const { fitView } = useVueFlow(flowId);

const selectedConcept = computed(() => model.value.concepts.find((c) => c.name === selected.value) ?? null);
const problemsOf = (name: string) => props.problems.filter((p) => p.path === `concepts.${name}` || p.path.startsWith(`concepts.${name}.`));

// Positions people dragged concepts to, kept in this browser. Layout is not part of the model.
const layoutKey = `dbober.concepts.${props.project.id}`;
const saved = ref<Record<string, { x: number; y: number }>>(JSON.parse(localStorage.getItem(layoutKey) ?? "{}"));
function persist() {
  localStorage.setItem(layoutKey, JSON.stringify(saved.value));
}

const NODE_W = 220;
const graph = computed(() => {
  const concepts = model.value.concepts;
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: 60, ranksep: 90, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const c of concepts) g.setNode(c.name, { width: NODE_W, height: 70 + Math.min(c.represented_by.length, 3) * 20 });
  for (const c of concepts) for (const r of c.relations) if (names.value.includes(r.concept) && r.concept !== c.name) g.setEdge(c.name, r.concept);
  dagre.layout(g);
  const nodes: Node[] = concepts.map((c) => {
    const n = g.node(c.name);
    const probs = problemsOf(c.name);
    return {
      id: c.name,
      type: "concept",
      position: saved.value[c.name] ?? { x: n.x - n.width / 2, y: n.y - n.height / 2 },
      data: { concept: c, errors: probs.filter((p) => p.severity === "error").length, warnings: probs.filter((p) => p.severity === "warning").length },
      selected: c.name === selected.value,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
    };
  });
  const edges: Edge[] = concepts.flatMap((c) =>
    c.relations
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => names.value.includes(r.concept))
      .map(({ r, i }) => ({
        id: `${c.name}:${i}`,
        source: c.name,
        target: r.concept,
        type: r.concept === c.name ? "default" : "smoothstep",
        label: `${r.name || `has_${r.concept}`}${r.cardinality ? ` · ${r.cardinality.replace(/_/g, " ")}` : ""}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        data: { concept: c.name, index: i },
        class: c.name === selected.value ? "edge--focus" : "",
      })),
  );
  return { nodes, edges };
});

// Fit once the nodes have their sizes, and again when concepts are added or removed.
const fit = () => fitView({ padding: 0.2, maxZoom: 1.1, duration: 200 });
watch(
  () => graph.value.nodes.length,
  (n, was) => {
    if (n && was && n !== was) void nextTick(() => setTimeout(fit, 80));
  },
);

function write(name: string, concept: ConceptDraft | null) {
  const before = model.value.concepts.find((c) => c.name === name);
  if (concept && before && concept.name === name && JSON.stringify(toYamlValue(concept)) === JSON.stringify(toYamlValue(before))) return;
  try {
    text.value = writeConcept(text.value, name, concept);
    if (concept && concept.name !== name) {
      if (saved.value[name]) {
        saved.value[concept.name] = saved.value[name]!;
        delete saved.value[name];
        persist();
      }
      selected.value = concept.name;
    }
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

function addConcept() {
  const covered = new Set(model.value.concepts.flatMap((c) => c.represented_by.map((r) => r.entity)));
  const entity = model.value.entities.find((e) => !covered.has(e.name));
  const name = freeName(entity ? singular(entity.name) : "concept", names.value);
  write(name, emptyConcept(name, entity));
  selected.value = name;
}

function remove(name: string) {
  const incoming = model.value.concepts.filter((c) => c.name !== name && c.relations.some((r) => r.concept === name)).length;
  if (!confirm(`Remove the concept "${name}"?${incoming ? ` ${incoming} relation${incoming === 1 ? "" : "s"} pointing to it will be removed too.` : ""} Nothing is saved until you save a version.`)) return;
  write(name, null);
  selected.value = null;
}

function onConnect(c: Connection) {
  const source = model.value.concepts.find((x) => x.name === c.source);
  if (!source || !c.target) return;
  const target = model.value.concepts.find((x) => x.name === c.target);
  // Suggest how the relation is made from a join between their entities.
  const entitiesOf = (x?: ConceptDraft) => new Set(x?.represented_by.map((r) => r.entity) ?? []);
  const via = guessVia(entitiesOf(source), entitiesOf(target));
  const next = JSON.parse(JSON.stringify(source)) as ConceptDraft;
  next.relations.push({ name: `has_${c.target}`, concept: c.target, cardinality: "many_to_one", via, description: "" });
  write(source.name, next);
  selected.value = source.name;
  focusRelation.value = next.relations.length - 1;
}

function guessVia(from: Set<string>, to: Set<string>): string {
  const doc = text.value;
  for (const a of from)
    for (const b of to) {
      const m = new RegExp(`entity:\\s*${b}\\s*,\\s*on:\\s*([^,}\\n]+)`).exec(sectionOf(doc, a));
      if (m) return m[1]!.trim();
    }
  return "";
}
function sectionOf(doc: string, entity: string) {
  const i = doc.search(new RegExp(`^\\s{2}${entity}:\\s*$`, "m"));
  if (i < 0) return "";
  const rest = doc.slice(i + 1);
  const end = rest.search(/^\s{0,2}[A-Za-z_][\w]*:\s*$/m);
  return end < 0 ? rest : rest.slice(0, end);
}

function onDragStop(e: NodeDragEvent) {
  for (const n of e.nodes) saved.value[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
  persist();
}

function autoLayout() {
  saved.value = {};
  persist();
  void nextTick(() => setTimeout(fit, 80));
}

function onEdgeClick(edge: Edge) {
  const d = edge.data as { concept: string; index: number };
  selected.value = d.concept;
  focusRelation.value = d.index;
}

async function draftConcepts() {
  drafting.value = true;
  try {
    const before = names.value.length;
    text.value = (await api.projects.draftConcepts(props.project.id, text.value)).yaml;
    const added = model.value.concepts.length - before;
    toast(added ? `Added ${added} concept${added === 1 ? "" : "s"}. Review the TODOs, then save a version.` : "Every entity already has a concept.", added ? "success" : "info", 5000);
  } catch (e) {
    toast(errorText(e), "danger");
  } finally {
    drafting.value = false;
  }
}

function onKey(e: KeyboardEvent) {
  if ((e.key === "Delete" || e.key === "Backspace") && selected.value && (e.target as HTMLElement).closest(".vue-flow")) {
    e.preventDefault();
    remove(selected.value);
  }
}
</script>

<template>
  <div class="concepts" @keydown="onKey">
    <div v-if="!model.ok" class="notice notice--warning msg" role="alert">
      <Icon name="alert" />
      <div>
        The YAML can't be read ({{ model.error }}), so the concepts can't be shown. <button class="linklike" type="button" @click="emit('yaml')">Fix it in the YAML view</button>.
      </div>
    </div>
    <template v-else>
      <div class="toolbar concepts__bar">
        <button class="btn btn--sm" type="button" :disabled="!model.entities.length" title="Add a concept for an entity" @click="addConcept"><Icon name="plus" :size="14" /> Add concept</button>
        <button class="btn btn--ghost btn--sm" type="button" :disabled="drafting || !model.entities.length" title="Add a concept for every entity no concept covers, with relations from joins" @click="draftConcepts">
          <span v-if="drafting" class="spinner" /><Icon v-else name="sparkles" :size="14" /> Draft concepts
        </button>
        <button class="btn btn--ghost btn--sm" type="button" :disabled="!model.concepts.length" @click="autoLayout"><Icon name="graph" :size="14" /> Tidy layout</button>
        <span class="toolbar__spacer" />
        <span class="faint small">Drag from a concept's bottom edge to another to relate them.</span>
      </div>
      <div class="concepts__body">
        <div class="canvas" :class="{ 'canvas--empty': !model.concepts.length }">
          <div v-if="!model.concepts.length" class="empty">
            <Icon name="layers" :size="20" />
            <h2>No concepts yet</h2>
            <p class="muted">
              Concepts name the business things people ask about (customers, orders, sensors), the entities that hold them, how they relate and the words people use for them.
            </p>
            <p v-if="!model.entities.length" class="muted">Add entities to the model first.</p>
            <div v-else class="empty__actions">
              <button class="btn btn--primary btn--sm" type="button" :disabled="drafting" @click="draftConcepts"><Icon name="sparkles" :size="14" /> Draft from the entities</button>
              <button class="btn btn--sm" type="button" @click="addConcept"><Icon name="plus" :size="14" /> Add one</button>
            </div>
          </div>
          <VueFlow
            v-else
            :id="flowId"
            :nodes="graph.nodes"
            :edges="graph.edges"
            :min-zoom="0.2"
            :max-zoom="2"
            :nodes-connectable="true"
            :elements-selectable="true"
            :delete-key-code="null"
            @connect="onConnect"
            @node-click="({ node }) => ((selected = node.id), (focusRelation = null))"
            @edge-click="({ edge }) => onEdgeClick(edge)"
            @pane-click="selected = null"
            @nodes-initialized="fit"
            @node-drag-stop="onDragStop"
          >
            <template #node-concept="{ data }">
              <div class="concept" :class="{ 'concept--selected': data.concept.name === selected }" :style="{ width: `${NODE_W}px` }">
                <Handle type="target" :position="Position.Top" />
                <Handle type="source" :position="Position.Bottom" class="concept__handle" title="Drag to another concept to relate them" />
                <div class="concept__head">
                  <span class="concept__label">{{ data.concept.label || data.concept.name }}</span>
                  <span v-if="data.errors" class="badge badge--danger" :title="`${data.errors} error(s)`">{{ data.errors }}</span>
                  <span v-else-if="data.warnings" class="badge badge--warning" :title="`${data.warnings} warning(s)`">{{ data.warnings }}</span>
                </div>
                <div class="concept__body">
                  <span class="concept__name mono faint">{{ data.concept.name }}</span>
                  <ul class="concept__entities">
                    <li v-for="r in data.concept.represented_by.slice(0, 3)" :key="r.entity">
                      <Icon :name="model.entities.find((e) => e.name === r.entity)?.source === 'azure' ? 'cloud' : 'table'" :size="11" />
                      <span class="mono">{{ r.entity }}</span><span v-if="r.key" class="faint mono"> · {{ r.key }}</span>
                    </li>
                    <li v-if="!data.concept.represented_by.length" class="warn">No entity</li>
                  </ul>
                  <span v-if="data.concept.synonyms.length" class="concept__syn faint" :title="data.concept.synonyms.join(', ')">also {{ data.concept.synonyms.join(", ") }}</span>
                </div>
              </div>
            </template>
            <Background :gap="18" />
            <Controls :show-interactive="false" />
          </VueFlow>
        </div>

        <aside class="side" aria-label="Concept details">
          <ConceptPanel
            v-if="selectedConcept"
            :concept="selectedConcept"
            :entities="model.entities"
            :concept-names="names"
            :problems="problemsOf(selectedConcept.name)"
            :focus-relation="focusRelation"
            @change="(c, prev) => write(prev, c)"
            @remove="remove"
            @close="selected = null"
          />
          <div v-else class="side__list">
            <p class="faint small">Select a concept on the canvas or here to edit it.</p>
            <ul>
              <li v-for="c in model.concepts" :key="c.name">
                <button class="pick" type="button" @click="selected = c.name">
                  <span>{{ c.label || c.name }}</span>
                  <span class="faint mono small">{{ c.represented_by.map((r) => r.entity).join(", ") }}</span>
                  <span v-if="problemsOf(c.name).length" class="badge" :class="problemsOf(c.name).some((p) => p.severity === 'error') ? 'badge--danger' : 'badge--warning'">{{
                    problemsOf(c.name).length
                  }}</span>
                </button>
              </li>
            </ul>
          </div>
        </aside>
      </div>
    </template>
  </div>
</template>

<style scoped>
.concepts {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.concepts__bar {
  border-bottom: var(--border-width) solid var(--color-border);
}
.concepts__body {
  display: grid;
  grid-template-columns: 1fr 360px;
  flex: 1;
  min-height: 0;
}
.canvas {
  position: relative;
  min-height: 0;
  background: var(--color-canvas);
}
.canvas--empty {
  display: grid;
  place-items: center;
}
.empty {
  display: grid;
  justify-items: center;
  gap: var(--space-2);
  max-width: 440px;
  padding: var(--space-5);
  text-align: center;
}
.empty h2 {
  margin: 0;
  font-size: var(--text-lg);
}
.empty p {
  margin: 0;
}
.empty__actions {
  display: flex;
  gap: var(--space-2);
}
.side {
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-left: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.side__list {
  padding: var(--space-3);
}
.side__list ul {
  display: grid;
  gap: 2px;
  margin: var(--space-2) 0 0;
  padding: 0;
  list-style: none;
}
.pick {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-1) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text);
  text-align: left;
  cursor: pointer;
}
.pick:hover {
  background: var(--color-surface-hover);
}
.pick .faint {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.msg {
  margin: var(--space-3);
}
.small {
  font-size: var(--text-sm);
}
.concept {
  overflow: hidden;
  border: var(--border-width) solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  box-shadow: var(--shadow-sm);
  font-size: 12px;
  color: var(--color-text);
}
.concept--selected {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}
.concept__head {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 var(--space-2);
  background: var(--color-accent-soft);
  border-bottom: var(--border-width) solid var(--color-border);
}
.concept__label {
  flex: 1;
  overflow: hidden;
  font-weight: var(--weight-strong);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.concept__body {
  display: grid;
  gap: 2px;
  padding: 6px var(--space-2) 8px;
}
.concept__name {
  font-size: 11px;
}
.concept__entities {
  display: grid;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.concept__entities li {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow: hidden;
  white-space: nowrap;
}
.concept__entities .warn {
  color: var(--color-warning);
}
.concept__syn {
  overflow: hidden;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:deep(.concept__handle) {
  width: 10px;
  height: 10px;
  background: var(--color-accent);
  border: 2px solid var(--color-surface);
}
:deep(.edge--focus path) {
  stroke: var(--color-accent);
  stroke-width: 2;
}
</style>

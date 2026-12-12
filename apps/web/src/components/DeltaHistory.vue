<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { api, type DeltaCommit, type TableDetails } from "../lib/api.ts";
import { errorText, openQueryTab, type Tab } from "../lib/state.ts";
import Icon from "./Icon.vue";

const props = defineProps<{ tab: Tab; details: TableDetails | null }>();

const commits = shallowRef<DeltaCommit[]>([]);
const more = ref(false);
const oldest = ref<number | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);

async function load(append = false) {
  loading.value = true;
  error.value = null;
  try {
    const before = append ? commits.value.at(-1)?.version : undefined;
    const h = await api.deltaHistory(props.tab.connectionId, props.tab.database!, props.tab.table!, before);
    commits.value = append ? [...commits.value, ...h.commits] : h.commits;
    more.value = h.more;
    oldest.value = h.oldestAvailable;
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}
watch(() => [props.tab.connectionId, props.tab.database, props.tab.table], () => load(), { immediate: true });

const latest = computed(() => props.details?.delta?.version ?? commits.value[0]?.version ?? null);

/** Operation colours: data in, data out, data rewritten, housekeeping. */
function tone(op: string | null): string {
  const o = (op ?? "").toUpperCase();
  if (/DELETE|TRUNCATE|DROP/.test(o)) return "badge--danger";
  if (/UPDATE|MERGE|REPLACE|RESTORE/.test(o)) return "badge--warning";
  if (/WRITE|INSERT|CREATE|STREAMING|APPEND|CONVERT/.test(o)) return "badge--success";
  return "";
}

/** The parameters worth reading: predicates, modes, partitioning, schema changes. */
function details(c: DeltaCommit): string {
  const p = c.parameters;
  const out: string[] = [];
  for (const k of ["mode", "predicate", "matchedPredicates", "notMatchedPredicates", "partitionBy", "zOrderBy", "retentionCheckEnabled", "version", "timestamp", "description"]) {
    const v = p[k];
    if (v == null || v === "" || (Array.isArray(v) && !v.length) || v === "[]") continue;
    out.push(`${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  return out.join(" · ");
}

const METRIC_LABELS: Record<string, string> = {
  numOutputRows: "rows written",
  num_added_rows: "rows written",
  numTargetRowsInserted: "rows inserted",
  numTargetRowsUpdated: "rows updated",
  num_updated_rows: "rows updated",
  numUpdatedRows: "rows updated",
  numTargetRowsDeleted: "rows deleted",
  numDeletedRows: "rows deleted",
  num_deleted_rows: "rows deleted",
  numCopiedRows: "rows copied",
  num_copied_rows: "rows copied",
  numFiles: "files",
  numAddedFiles: "files added",
  num_added_files: "files added",
  numRemovedFiles: "files removed",
  num_removed_files: "files removed",
  numOutputBytes: "bytes written",
};

function metrics(c: DeltaCommit): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [k, v] of Object.entries(c.metrics)) {
    const label = METRIC_LABELS[k];
    if (!label || seen.has(label) || v == null || v === "") continue;
    seen.add(label);
    const n = Number(v);
    out.push(`${Number.isFinite(n) ? (label === "bytes written" ? bytes(n) : n.toLocaleString()) : String(v)} ${label === "bytes written" ? "written" : label}`);
  }
  return out.join(", ");
}

function bytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} kB`;
  return `${n} B`;
}

function when(ts: string | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86_400) return `${Math.round(diff / 3600)} h ago`;
  if (diff < 86_400 * 30) return `${Math.round(diff / 86_400)} days ago`;
  return d.toLocaleDateString();
}

function viewData(version: number) {
  props.tab.asOf = version === latest.value ? undefined : { version };
  props.tab.view = "data";
}

function query(version: number) {
  const path = props.details?.delta?.path;
  if (!path) return;
  const sql = `SELECT *\nFROM delta_scan('${path.replaceAll("'", "''")}', version => ${version})\nLIMIT 100;`;
  openQueryTab(props.tab.connectionId, props.tab.database, sql, `${props.tab.table} v${version}`);
}

function compare(version: number) {
  const path = props.details?.delta?.path;
  if (!path || version === 0) return;
  const p = `'${path.replaceAll("'", "''")}'`;
  const sql = [
    `-- Rows that version ${version} added or changed, compared with version ${version - 1}`,
    `SELECT * FROM delta_scan(${p}, version => ${version})`,
    "EXCEPT",
    `SELECT * FROM delta_scan(${p}, version => ${version - 1})`,
    "LIMIT 500;",
    "",
    `-- Rows that version ${version} removed or changed`,
    `SELECT * FROM delta_scan(${p}, version => ${version - 1})`,
    "EXCEPT",
    `SELECT * FROM delta_scan(${p}, version => ${version})`,
    "LIMIT 500;",
  ].join("\n");
  openQueryTab(props.tab.connectionId, props.tab.database, sql, `${props.tab.table} v${version - 1}→v${version}`);
}
</script>

<template>
  <div class="history scroll">
    <div v-if="error" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>
    <template v-else>
      <header class="history__head">
        <div>
          <h2>History</h2>
          <p class="muted small">
            <template v-if="latest != null">Latest version {{ latest }}.</template>
            <template v-if="oldest != null && oldest > 0">
              Commits before version {{ oldest }} were cleaned out of the log after a checkpoint, so they are not listed and may not be readable.</template
            >
          </p>
        </div>
        <button class="btn btn--ghost btn--sm" type="button" :disabled="loading" @click="load()"><Icon name="refresh" :size="14" /> Refresh</button>
      </header>

      <div v-if="loading && !commits.length" class="empty"><span class="spinner" /></div>
      <table v-else class="spec">
        <thead>
          <tr>
            <th class="num">Version</th>
            <th>When</th>
            <th>Operation</th>
            <th>Details</th>
            <th>Changes</th>
            <th class="actions"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in commits" :key="c.version" :class="{ current: tab.asOf?.version === c.version || (!tab.asOf && c.version === latest) }">
            <td class="num mono">{{ c.version }}</td>
            <td :title="c.timestamp ?? undefined" class="nowrap">{{ when(c.timestamp) }}</td>
            <td>
              <span class="badge" :class="tone(c.operation)">{{ c.operation ?? "?" }}</span>
            </td>
            <td class="mono small details" :title="JSON.stringify(c.parameters, null, 2)">{{ details(c) }}</td>
            <td class="small">
              {{ metrics(c) }}
              <div v-if="c.engine || c.user" class="faint">{{ [c.user, c.engine].filter(Boolean).join(" · ") }}</div>
            </td>
            <td class="actions nowrap">
              <button class="btn btn--ghost btn--sm" type="button" :title="`Show the data as of version ${c.version}`" @click="viewData(c.version)">
                <Icon name="table" :size="14" /> Data
              </button>
              <button class="btn btn--ghost btn--sm" type="button" :title="`Query the table as of version ${c.version}`" @click="query(c.version)">
                <Icon name="code" :size="14" /> Query
              </button>
              <button
                v-if="c.version > 0"
                class="btn btn--ghost btn--icon btn--sm"
                type="button"
                :title="`Compare with version ${c.version - 1}`"
                :aria-label="`Compare version ${c.version} with version ${c.version - 1}`"
                @click="compare(c.version)"
              >
                <Icon name="diff" :size="14" />
              </button>
              <span v-else class="btn--icon btn--sm spacer" aria-hidden="true" />
            </td>
          </tr>
          <tr v-if="!commits.length"><td colspan="6" class="faint">No commits in the log.</td></tr>
        </tbody>
      </table>
      <div v-if="more" class="history__more">
        <button class="btn btn--sm" type="button" :disabled="loading" @click="load(true)"><span v-if="loading" class="spinner" /> Older commits</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.history {
  height: 100%;
  padding: var(--space-4);
}
.history__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}
.history__head h2 {
  margin: 0 0 var(--space-1);
  font-size: var(--text-lg);
}
.history__head p {
  margin: 0;
  max-width: 70ch;
}
.small {
  font-size: var(--text-sm);
}
.spec {
  width: 100%;
  border-collapse: collapse;
}
.spec th {
  padding: var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  text-align: left;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.spec td {
  padding: var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  vertical-align: top;
}
.spec tr:hover td {
  background: var(--color-surface-hover);
}
.spec tr.current td {
  background: var(--color-accent-soft);
}
.num {
  text-align: right;
}
.nowrap {
  white-space: nowrap;
}
.details {
  max-width: 420px;
  overflow: hidden;
  text-overflow: ellipsis;
  word-break: break-word;
}
.actions {
  text-align: right;
}
.spacer {
  display: inline-block;
}
.history__more {
  display: flex;
  justify-content: center;
  padding: var(--space-3);
}
.empty {
  display: grid;
  place-items: center;
  padding: var(--space-6);
}
</style>

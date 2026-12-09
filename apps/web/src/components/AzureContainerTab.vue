<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { api, type BlobDetails, type BlobInfo, type BlobText } from "../lib/api.ts";
import { askAi, connectionById, errorText, schemaVersion, toast, type Tab } from "../lib/state.ts";
import AzurePane from "./AzurePane.vue";
import Icon from "./Icon.vue";

/** Browses a blob container folder by folder ("/" in names), with preview, upload and download. */
const props = defineProps<{ tab: Tab }>();
const container = computed(() => props.tab.table!);
const conn = computed(() => connectionById(props.tab.connectionId));
const readOnly = computed(() => Boolean(conn.value?.readOnly));

const prefix = computed({
  get: () => props.tab.prefix ?? "",
  set: (v: string) => (props.tab.prefix = v || undefined),
});
const search = ref("");
const folders = ref<string[]>([]);
const blobs = shallowRef<BlobInfo[]>([]);
const token = ref<string | undefined>();
const loading = ref(false);
const error = ref<string | null>(null);
const selectedName = ref<string | null>(null);
const details = ref<BlobDetails | null>(null);
const preview = ref<{ kind: "text"; data: BlobText } | { kind: "image"; url: string } | { kind: "none"; reason: string } | null>(null);
const detailsError = ref<string | null>(null);
const uploading = ref<{ done: number; total: number } | null>(null);
const dragging = ref(false);
const fileInput = ref<HTMLInputElement>();

async function load(append = false) {
  loading.value = true;
  error.value = null;
  try {
    const r = await api.azure.blobs(props.tab.connectionId, container.value, {
      prefix: prefix.value + search.value,
      token: append ? token.value : undefined,
      pageSize: 500,
    });
    folders.value = append ? [...folders.value, ...r.prefixes] : r.prefixes;
    blobs.value = append ? [...blobs.value, ...r.blobs] : r.blobs;
    token.value = r.continuationToken;
  } catch (e) {
    error.value = errorText(e);
    folders.value = [];
    blobs.value = [];
  } finally {
    loading.value = false;
  }
}

watch(() => [props.tab.connectionId, container.value, prefix.value, schemaVersion.value], () => void load(), { immediate: true });

let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void load(), 250);
});

const crumbs = computed(() => {
  const parts = prefix.value.split("/").filter(Boolean);
  return parts.map((p, i) => ({ label: p, prefix: `${parts.slice(0, i + 1).join("/")}/` }));
});

function go(to: string) {
  search.value = "";
  selectedName.value = null;
  prefix.value = to;
}

function up() {
  const parts = prefix.value.split("/").filter(Boolean);
  go(parts.length > 1 ? `${parts.slice(0, -1).join("/")}/` : "");
}

const short = (name: string) => name.slice(prefix.value.length).replace(/\/$/, "");

function formatBytes(n: number | null) {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

const formatDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "");

const TEXT = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|x-ndjson|csv|sql|toml|x-sh))|\+json|\+xml/;
const TEXT_EXT = /\.(txt|log|json|ndjson|jsonl|csv|tsv|md|xml|ya?ml|ini|toml|conf|env|sql|sh|js|ts|py|html|css)$/i;
const IMAGE = /^image\/(png|jpeg|gif|webp|avif)$/;

async function select(b: BlobInfo) {
  selectedName.value = b.name;
  details.value = null;
  preview.value = null;
  detailsError.value = null;
  try {
    const d = await api.azure.blob(props.tab.connectionId, container.value, b.name);
    if (selectedName.value !== b.name) return;
    details.value = d;
    const type = d.contentType ?? "";
    if (IMAGE.test(type) && (d.size ?? 0) <= 20 * 1024 * 1024) preview.value = { kind: "image", url: api.azure.blobUrl(props.tab.connectionId, container.value, b.name, true) };
    else if (TEXT.test(type) || TEXT_EXT.test(b.name)) {
      const t = await api.azure.blobText(props.tab.connectionId, container.value, b.name, 256 * 1024);
      if (selectedName.value === b.name) preview.value = { kind: "text", data: t };
    } else preview.value = { kind: "none", reason: `No preview for ${type || "this type"}.` };
  } catch (e) {
    detailsError.value = errorText(e);
  }
}

const previewText = computed(() => {
  const p = preview.value;
  if (p?.kind !== "text") return "";
  if (/json/.test(p.data.contentType ?? "") || /\.json$/i.test(selectedName.value ?? "")) {
    try {
      if (!p.data.truncated) return JSON.stringify(JSON.parse(p.data.text), null, 2);
    } catch {
      /* not valid JSON: show as is */
    }
  }
  return p.data.text;
});

function downloadUrl(name: string) {
  return api.azure.blobUrl(props.tab.connectionId, container.value, name);
}

async function remove(name: string) {
  if (!confirm(`Delete "${name}" from ${container.value}? Its snapshots go too, and this can't be undone.`)) return;
  try {
    await api.azure.deleteBlob(props.tab.connectionId, container.value, name);
    toast(`Deleted ${short(name)}.`);
    if (selectedName.value === name) selectedName.value = null;
    await load();
  } catch (e) {
    toast(errorText(e), "danger");
  }
}

async function upload(files: FileList | File[] | null) {
  const list = [...(files ?? [])];
  if (!list.length || readOnly.value) return;
  const existing = new Set(blobs.value.map((b) => b.name));
  const clashes = list.filter((f) => existing.has(prefix.value + f.name));
  if (clashes.length && !confirm(`Overwrite ${clashes.length === 1 ? `"${clashes[0]!.name}"` : `${clashes.length} existing blobs`} in ${container.value}/${prefix.value}?`)) return;
  uploading.value = { done: 0, total: list.length };
  try {
    for (const f of list) {
      await api.azure.upload(props.tab.connectionId, container.value, prefix.value + f.name, f, f.type || undefined);
      uploading.value.done++;
    }
    toast(`Uploaded ${list.length} file${list.length === 1 ? "" : "s"}.`, "success");
  } catch (e) {
    toast(errorText(e), "danger");
  } finally {
    uploading.value = null;
    if (fileInput.value) fileInput.value.value = "";
    await load();
  }
}

function onDrop(event: DragEvent) {
  dragging.value = false;
  void upload(event.dataTransfer?.files ?? null);
}

async function copyUrl() {
  if (!details.value) return;
  await navigator.clipboard?.writeText(details.value.url);
  toast("Copied the blob URL.", "info", 1500);
}

function ask() {
  askAi(`Summarise what is in the blob container "${container.value}"${prefix.value ? ` under "${prefix.value}"` : ""}: its folders, file types and sizes, and anything unusual.`);
}

function askBlob() {
  if (selectedName.value) askAi(`Read the blob "${selectedName.value}" in the container "${container.value}" and tell me what it contains.`);
}
</script>

<template>
  <AzurePane :connection-id="tab.connectionId" icon="box" kind="Blob container" :name="container">
    <template #actions>
      <button class="btn btn--ghost btn--sm" type="button" @click="ask"><Icon name="sparkles" :size="14" /> Ask AI</button>
    </template>

    <div class="toolbar">
      <nav class="crumbs" aria-label="Folder">
        <button class="crumb" type="button" :aria-current="!prefix ? 'page' : undefined" @click="go('')"><Icon name="box" :size="13" /> {{ container }}</button>
        <template v-for="c in crumbs" :key="c.prefix">
          <span class="faint">/</span>
          <button class="crumb" type="button" :aria-current="c.prefix === prefix ? 'page' : undefined" @click="go(c.prefix)">{{ c.label }}</button>
        </template>
      </nav>
      <label class="search">
        <Icon name="search" :size="13" class="faint" />
        <span class="sr-only">Names starting with</span>
        <input v-model="search" class="search__input mono" placeholder="Name starts with…" spellcheck="false" />
      </label>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost btn--sm" type="button" title="Reload" @click="load()"><Icon name="refresh" :size="14" /> Refresh</button>
      <template v-if="!readOnly">
        <input ref="fileInput" type="file" multiple class="sr-only" tabindex="-1" @change="upload(($event.target as HTMLInputElement).files)" />
        <button class="btn btn--sm" type="button" :disabled="uploading !== null" @click="fileInput?.click()">
          <span v-if="uploading" class="spinner" /><Icon v-else name="upload" :size="14" />
          {{ uploading ? `Uploading ${uploading.done + 1} of ${uploading.total}` : "Upload" }}
        </button>
      </template>
    </div>

    <div v-if="error" class="notice notice--danger body-notice" role="alert"><Icon name="alert" /><pre>{{ error }}</pre></div>

    <div class="split" :class="{ 'split--panel': selectedName }">
      <div
        class="list scroll"
        :class="{ 'list--drop': dragging }"
        @dragover.prevent="dragging = !readOnly"
        @dragleave.self="dragging = false"
        @drop.prevent="onDrop"
      >
        <table class="blobs">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col" class="r">Size</th>
              <th scope="col">Content type</th>
              <th scope="col">Modified</th>
              <th scope="col">Tier</th>
              <th scope="col"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="prefix" class="row" @click="up">
              <td colspan="6">
                <button class="name" type="button" @click.stop="up"><Icon name="arrowUp" :size="14" class="faint" /> ..</button>
              </td>
            </tr>
            <tr v-for="f in folders" :key="f" class="row" @click="go(f)">
              <td colspan="6">
                <button class="name" type="button" @click.stop="go(f)"><Icon name="folder" :size="14" class="folder" /> {{ short(f) }}/</button>
              </td>
            </tr>
            <tr v-for="b in blobs" :key="b.name" class="row" :class="{ 'row--on': selectedName === b.name }" :aria-selected="selectedName === b.name" @click="select(b)">
              <td>
                <button class="name" type="button" :title="b.name" @click.stop="select(b)"><Icon name="file" :size="14" class="faint" /> {{ short(b.name) }}</button>
              </td>
              <td class="r num">{{ formatBytes(b.size) }}</td>
              <td class="muted">{{ b.contentType }}</td>
              <td class="muted nowrap">{{ formatDate(b.lastModified) }}</td>
              <td class="muted">{{ b.accessTier }}</td>
              <td class="actions">
                <a class="btn btn--ghost btn--icon btn--sm" :href="downloadUrl(b.name)" :aria-label="`Download ${short(b.name)}`" title="Download" @click.stop><Icon name="download" :size="13" /></a>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!loading && !error && !folders.length && !blobs.length" class="empty">
          <h2>{{ search ? "Nothing starts with that" : prefix ? "This folder is empty" : "This container is empty" }}</h2>
          <p v-if="!readOnly && !search">Drop files here, or upload them. They go into {{ prefix ? `${prefix}` : "the top level" }}.</p>
          <button v-if="!readOnly && !search" class="btn btn--primary" type="button" @click="fileInput?.click()"><Icon name="upload" :size="14" /> Upload files</button>
        </div>
        <div v-if="loading && !blobs.length && !folders.length" class="empty"><span class="spinner" /></div>
        <div v-if="token" class="more">
          <button class="btn btn--sm" type="button" :disabled="loading" @click="load(true)">Load more</button>
        </div>
      </div>

      <aside v-if="selectedName" class="panel" aria-label="Blob details">
        <header class="panel__head">
          <Icon name="file" :size="14" class="faint" />
          <strong class="panel__title" :title="selectedName">{{ short(selectedName) }}</strong>
          <span class="toolbar__spacer" />
          <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close the details" @click="selectedName = null"><Icon name="x" /></button>
        </header>
        <div class="panel__body scroll">
          <div v-if="detailsError" class="notice notice--danger" role="alert"><Icon name="alert" /><pre>{{ detailsError }}</pre></div>
          <div v-else-if="!details" class="empty"><span class="spinner" /></div>
          <template v-else>
            <div class="panel__actions">
              <a class="btn btn--sm" :href="downloadUrl(details.name)"><Icon name="download" :size="14" /> Download</a>
              <button class="btn btn--ghost btn--sm" type="button" @click="copyUrl"><Icon name="link" :size="14" /> Copy URL</button>
              <button class="btn btn--ghost btn--sm" type="button" @click="askBlob"><Icon name="sparkles" :size="14" /> Ask AI</button>
              <span class="toolbar__spacer" />
              <button v-if="!readOnly" class="btn btn--danger btn--sm" type="button" @click="remove(details.name)"><Icon name="trash" :size="14" /> Delete</button>
            </div>

            <section class="preview" aria-label="Preview">
              <img v-if="preview?.kind === 'image'" :src="preview.url" :alt="`Preview of ${short(details.name)}`" class="preview__img" />
              <template v-else-if="preview?.kind === 'text'">
                <pre class="preview__text scroll">{{ previewText }}</pre>
                <p v-if="preview.data.truncated" class="faint small">Showing the first 256 KB of {{ formatBytes(preview.data.size) }}. Download it for the rest.</p>
              </template>
              <p v-else-if="preview?.kind === 'none'" class="faint small">{{ preview.reason }}</p>
              <div v-else class="spinner" />
            </section>

            <dl class="props">
              <dt>Size</dt>
              <dd class="num">{{ formatBytes(details.size) }}<span v-if="details.size != null" class="faint"> ({{ details.size.toLocaleString() }} bytes)</span></dd>
              <dt>Content type</dt>
              <dd class="mono">{{ details.contentType ?? "—" }}</dd>
              <template v-if="details.contentEncoding">
                <dt>Encoding</dt>
                <dd class="mono">{{ details.contentEncoding }}</dd>
              </template>
              <dt>Modified</dt>
              <dd>{{ formatDate(details.lastModified) }}</dd>
              <dt>Created</dt>
              <dd>{{ formatDate(details.createdOn) }}</dd>
              <dt>Type / tier</dt>
              <dd>{{ details.blobType ?? "—" }} · {{ details.accessTier ?? "—" }}</dd>
              <dt>ETag</dt>
              <dd class="mono small">{{ details.etag }}</dd>
              <template v-if="details.contentMd5">
                <dt>MD5</dt>
                <dd class="mono small">{{ details.contentMd5 }}</dd>
              </template>
              <dt>URL</dt>
              <dd class="mono small break">{{ details.url }}</dd>
            </dl>

            <section v-if="Object.keys(details.metadata).length" aria-label="Metadata">
              <h3 class="sub">Metadata</h3>
              <dl class="props">
                <template v-for="(v, k) in details.metadata" :key="k">
                  <dt class="mono">{{ k }}</dt>
                  <dd class="mono break">{{ v }}</dd>
                </template>
              </dl>
            </section>
          </template>
        </div>
      </aside>
    </div>
  </AzurePane>
</template>

<style scoped>
.crumbs {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  overflow: hidden;
}
.crumb {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  height: var(--control-height-sm);
  padding: 0 var(--space-1);
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text-muted);
  font: inherit;
  font-size: var(--text-sm);
  white-space: nowrap;
  cursor: pointer;
}
.crumb:hover {
  background: var(--color-surface-hover);
}
.crumb[aria-current="page"] {
  color: var(--color-text);
  font-weight: var(--weight-medium);
}
.search {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  height: var(--control-height-sm);
  padding: 0 var(--space-2);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}
.search:focus-within {
  border-color: var(--color-accent);
}
.search__input {
  width: 160px;
  border: 0;
  background: none;
  color: var(--color-text);
  font-size: var(--text-sm);
  outline: none;
}
.body-notice {
  margin: var(--space-2);
}
.split {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
}
.split--panel {
  grid-template-columns: minmax(0, 1fr) minmax(320px, 420px);
}
.list {
  position: relative;
  min-height: 0;
  background: var(--color-surface);
}
.list--drop {
  outline: 2px dashed var(--color-accent);
  outline-offset: -6px;
  background: var(--color-accent-soft);
}
.blobs {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}
.blobs th {
  position: sticky;
  top: 0;
  z-index: 1;
  height: var(--row-height);
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
  color: var(--color-text-muted);
  font-weight: var(--weight-medium);
  text-align: left;
  white-space: nowrap;
}
.blobs td {
  height: var(--row-height);
  padding: 0 var(--space-2);
  border-bottom: var(--border-width) solid var(--color-border);
  white-space: nowrap;
}
.row {
  cursor: pointer;
}
.row:hover td {
  background: var(--color-surface-hover);
}
.row--on td {
  background: var(--color-surface-selected);
}
.name {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  max-width: 48ch;
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-text);
  font: inherit;
  font-family: var(--font-mono);
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.folder {
  color: var(--color-warning);
}
.r {
  text-align: right;
}
.nowrap {
  white-space: nowrap;
}
.actions {
  width: 1%;
}
.actions .btn {
  opacity: 0;
}
.row:hover .actions .btn,
.actions .btn:focus-visible {
  opacity: 1;
}
.more {
  display: flex;
  justify-content: center;
  padding: var(--space-3);
}
.panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-left: var(--border-width) solid var(--color-border);
  background: var(--color-surface);
}
.panel__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 38px;
  padding: 0 var(--space-2) 0 var(--space-3);
  border-bottom: var(--border-width) solid var(--color-border);
}
.panel__title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
}
.panel__body {
  display: grid;
  align-content: start;
  gap: var(--space-3);
  flex: 1;
  min-height: 0;
  padding: var(--space-3);
}
.panel__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
}
.preview {
  display: grid;
  gap: var(--space-1);
}
.preview__img {
  max-width: 100%;
  max-height: 320px;
  justify-self: start;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
}
.preview__text {
  max-height: 360px;
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-sunken);
  font-size: var(--text-sm);
  white-space: pre-wrap;
  word-break: break-word;
}
.props {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: var(--space-1) var(--space-3);
  margin: 0;
  font-size: var(--text-sm);
}
.props dt {
  color: var(--color-text-muted);
}
.props dd {
  margin: 0;
}
.break {
  word-break: break-all;
}
.sub {
  margin: 0 0 var(--space-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-strong);
}
.small {
  font-size: var(--text-xs);
}
</style>

<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import {
  api,
  type AzureAuth,
  type Connection,
  type ConnectionColor,
  type ConnectionInput,
  type ConnectionKind,
  type DeltaAuth,
  type DeltaStorage,
  type DeltaTableRef,
  type EntraMethod,
  type FabricOptions,
} from "../lib/api.ts";
import { errorText, loadConnections, refreshSchema, state, toast } from "../lib/state.ts";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

/** tags: starting tags for a new connection, such as the group it was added from. */
const props = defineProps<{ connection?: Connection; tags?: string[] }>();
const emit = defineEmits<{ close: [] }>();

const editing = computed(() => Boolean(props.connection));
const c = props.connection;
const form = reactive({
  kind: (c?.kind ?? "mysql") as ConnectionKind,
  name: c?.name ?? "",
  // In Docker, "localhost" is DBober's own container: a MySQL on this machine is host.docker.internal.
  host: c?.host ?? (state.info?.inDocker ? "host.docker.internal" : "localhost"),
  port: c?.port ?? 3306,
  user: c?.user ?? "root",
  password: "",
  keepPassword: Boolean(c?.hasPassword),
  database: c?.database ?? "",
  color: (c?.color ?? "none") as ConnectionColor,
  tags: [...(c?.tags ?? props.tags ?? [])],
  tagDraft: "",
  readOnly: c?.readOnly ?? false,
  assistant: c?.assistant ?? true,
  sslEnabled: c?.ssl.enabled ?? false,
  sslVerify: c?.ssl.rejectUnauthorized ?? true,
  sslCa: c?.ssl.ca ?? "",
  publicKey: c ? Boolean(c.ssl.allowPublicKeyRetrieval) : true,
  // Azure Storage
  auth: (c?.azure?.auth ?? "connectionString") as AzureAuth,
  accountName: c?.azure?.accountName ?? "",
  endpointSuffix: c?.azure?.endpointSuffix ?? "",
  entraMethod: (c?.azure?.entraMethod ?? "default") as EntraMethod,
  tenantId: c?.azure?.tenantId ?? "",
  clientId: c?.azure?.clientId ?? c?.delta?.clientId ?? c?.fabric?.clientId ?? "",
  // Delta Lake
  storage: (c?.delta?.storage ?? "local") as DeltaStorage,
  location: c?.delta?.location ?? "",
  discover: c?.delta?.discover ?? true,
  depth: c?.delta?.depth ?? 2,
  tables: tablesText(c?.delta?.tables ?? []),
  deltaAuth: (c?.delta?.auth ?? "none") as DeltaAuth,
  region: c?.delta?.region ?? "",
  endpoint: c?.delta?.endpoint ?? "",
  pathStyle: c?.delta?.urlStyle === "path",
  useSsl: c?.delta?.useSsl ?? true,
  keyId: c?.delta?.keyId ?? "",
  lakeAccount: c?.delta?.accountName ?? "",
  lakeTenant: c?.delta?.tenantId ?? "",
  // Fabric SQL
  server: c?.kind === "fabric" ? (c.port === 1433 ? c.host : `${c.host},${c.port}`) : "",
  lakehouse: c?.fabric?.database ?? "",
  fabricAuth: (c?.fabric?.auth ?? "credentialChain") as FabricOptions["auth"],
  fabricTenant: c?.fabric?.tenantId ?? "",
});

/** Hand-listed Delta tables as text: one "name = path" (or "schema.name = path") per line. */
function tablesText(tables: DeltaTableRef[]): string {
  return tables.map((t) => `${t.schema && t.schema !== "main" ? `${t.schema}.` : ""}${t.name} = ${t.path}`).join("\n");
}

function parseTables(text: string): DeltaTableRef[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const eq = line.indexOf("=");
      const left = (eq < 0 ? line.split("/").filter(Boolean).at(-1) ?? line : line.slice(0, eq)).trim();
      const path = (eq < 0 ? line : line.slice(eq + 1)).trim();
      const dot = left.indexOf(".");
      return dot > 0 ? { schema: left.slice(0, dot), name: left.slice(dot + 1), path } : { name: left, path };
    });
}

// Tags ---------------------------------------------------------------------------

/** Tags on other connections, offered as suggestions. */
const knownTags = computed(() => {
  const byKey = new Map<string, string>();
  for (const other of state.connections) for (const t of other.tags ?? []) if (!byKey.has(t.toLowerCase())) byKey.set(t.toLowerCase(), t);
  const chosen = new Set(form.tags.map((t) => t.toLowerCase()));
  return [...byKey.values()].filter((t) => !chosen.has(t.toLowerCase())).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
});

/** Adds the typed tag(s); a comma separates several. An existing tag's spelling wins. */
function addTags(text: string) {
  for (const raw of text.split(",")) {
    const typed = raw.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!typed) continue;
    const tag = knownTags.value.find((t) => t.toLowerCase() === typed.toLowerCase()) ?? typed;
    if (!form.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) form.tags.push(tag);
  }
  form.tagDraft = "";
}

function onTagKey(event: KeyboardEvent) {
  if ((event.key === "Enter" || event.key === ",") && form.tagDraft.trim()) {
    event.preventDefault();
    addTags(form.tagDraft);
  } else if (event.key === "Backspace" && !form.tagDraft && form.tags.length) {
    form.tags.pop();
  }
}

function onTagInput() {
  if (form.tagDraft.includes(",")) addTags(form.tagDraft);
  // Picking a suggestion from the list fills the whole value.
  else if (knownTags.value.some((t) => t === form.tagDraft)) addTags(form.tagDraft);
}

function allTags() {
  return form.tagDraft.trim() ? [...form.tags, ...form.tagDraft.split(",").map((t) => t.trim()).filter(Boolean)] : form.tags;
}

// A new connection tagged as production starts with the assistant off, until the person chooses.
const assistantTouched = ref(editing.value);
watch(
  () => form.color,
  (color) => {
    if (!assistantTouched.value) form.assistant = color !== "red";
  },
);

const KINDS: { value: ConnectionKind; label: string; hint: string }[] = [
  { value: "mysql", label: "MySQL", hint: "MySQL or MariaDB server" },
  { value: "delta", label: "Delta Lake", hint: "Delta tables on disk, S3, Azure or GCS" },
  { value: "fabric", label: "Fabric SQL", hint: "A lakehouse's SQL endpoint or a warehouse" },
  { value: "azure-storage", label: "Azure Storage", hint: "Tables, Blobs and Queues" },
];

const STORAGES: { value: DeltaStorage; label: string; placeholder: string; hint: string }[] = [
  { value: "local", label: "Folder", placeholder: "/lake", hint: "" },
  { value: "s3", label: "Amazon S3 or compatible", placeholder: "s3://bucket/path/to/lake", hint: "Also MinIO, Cloudflare R2 and other S3-compatible stores." },
  {
    value: "azure",
    label: "Azure Data Lake / Blob Storage",
    placeholder: "abfss://container@account.dfs.core.windows.net/lake",
    hint: "abfss:// for Data Lake Storage Gen2 and Microsoft Fabric OneLake (the ABFS path from a lakehouse's Properties), az://container/path for Blob Storage.",
  },
  { value: "gcs", label: "Google Cloud Storage", placeholder: "gs://bucket/path/to/lake", hint: "" },
];

const DELTA_AUTH: Record<DeltaStorage, { value: DeltaAuth; label: string }[]> = {
  local: [{ value: "none", label: "No sign-in" }],
  s3: [
    { value: "keys", label: "Access key" },
    { value: "anonymous", label: "Public bucket (no sign-in)" },
  ],
  azure: [
    { value: "connectionString", label: "Connection string" },
    { value: "accountKey", label: "Account name and key" },
    { value: "servicePrincipal", label: "Service principal (client secret)" },
    { value: "credentialChain", label: "Default credential chain" },
    { value: "anonymous", label: "Public container (no sign-in)" },
  ],
  gcs: [{ value: "hmac", label: "HMAC key" }],
};

watch(
  () => form.storage,
  (storage) => {
    if (!DELTA_AUTH[storage].some((a) => a.value === form.deltaAuth)) form.deltaAuth = DELTA_AUTH[storage][0]!.value;
  },
  { immediate: true },
);

const isDelta = computed(() => form.kind === "delta");
const isFabric = computed(() => form.kind === "fabric");
/** The account in an abfss:// location (`onelake` for Microsoft Fabric), so the field can stay empty. */
const lakeAccountFromLocation = computed(() => /^abfss:\/\/[^@/]+@([a-z0-9]+)\.(dfs|blob)\./i.exec(form.location.trim())?.[1]?.toLowerCase() ?? "");
const storageInfo = computed(() => STORAGES.find((s) => s.value === form.storage)!);

/** The secret field for the chosen Delta sign-in, if it has one. */
const lakeSecretLabel = computed(() => {
  switch (form.deltaAuth) {
    case "keys":
      return "Secret access key";
    case "hmac":
      return "HMAC secret";
    case "connectionString":
      return "Connection string";
    case "accountKey":
      return "Account key";
    case "servicePrincipal":
      return "Client secret";
    default:
      return null;
  }
});

function useDemoLake() {
  form.storage = "local";
  form.location = state.info?.inDocker ? "/app/demo/delta/shop" : "";
  if (!form.name.trim()) form.name = "Shop lake (demo)";
  if (form.color === "none") form.color = "green";
}

const AUTH: { value: AzureAuth; label: string }[] = [
  { value: "connectionString", label: "Connection string" },
  { value: "accountKey", label: "Account name and key" },
  { value: "sas", label: "SAS token" },
  { value: "entra", label: "Microsoft Entra ID" },
];

const ENTRA: { value: EntraMethod; label: string; hint: string }[] = [
  {
    value: "default",
    label: "Default credential chain",
    hint: "Tries AZURE_* environment variables, workload identity, managed identity, then Azure CLI and Azure Developer CLI sign-ins on the machine running DBober.",
  },
  { value: "clientSecret", label: "Service principal (client secret)", hint: "An app registration with a Storage Data role on the account." },
  { value: "managedIdentity", label: "Managed identity", hint: "When DBober runs in Azure. Leave the client id empty for the system-assigned identity." },
];

const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";
const azuriteHost = ref("azurite");
function useAzurite() {
  const h = azuriteHost.value.trim() || "127.0.0.1";
  form.auth = "connectionString";
  form.password = [
    "DefaultEndpointsProtocol=http",
    "AccountName=devstoreaccount1",
    `AccountKey=${AZURITE_KEY}`,
    `BlobEndpoint=http://${h}:10000/devstoreaccount1`,
    `QueueEndpoint=http://${h}:10001/devstoreaccount1`,
    `TableEndpoint=http://${h}:10002/devstoreaccount1`,
  ].join(";");
  form.keepPassword = false;
  showSecret.value = true;
  if (!form.name.trim()) form.name = "Azurite (local)";
  if (form.color === "none") form.color = "green";
}

const isAzure = computed(() => form.kind === "azure-storage");
const showSecret = ref(false);

/** The secret field for the chosen Azure sign-in, if it has one. */
const secretLabel = computed(() => {
  if (form.auth === "connectionString") return "Connection string";
  if (form.auth === "accountKey") return "Account key";
  if (form.auth === "sas") return "SAS token";
  if (form.auth === "entra" && form.entraMethod === "clientSecret") return "Client secret";
  return null;
});

const COLORS: { value: ConnectionColor; label: string }[] = [
  { value: "none", label: "No colour" },
  { value: "green", label: "Green (local)" },
  { value: "blue", label: "Blue" },
  { value: "violet", label: "Violet" },
  { value: "amber", label: "Amber (staging)" },
  { value: "red", label: "Red (production)" },
];

const busy = ref<"test" | "save" | null>(null);
const testResult = ref<{ ok: boolean; text: string } | null>(null);
const showAdvanced = ref(Boolean(c?.ssl.enabled || c?.azure?.endpointSuffix));

function input(): ConnectionInput {
  if (isDelta.value) {
    const keep = editing.value && form.keepPassword && !form.password;
    const tables = parseTables(form.tables);
    return {
      kind: "delta",
      name: form.name.trim() || form.location.trim().replace(/\/+$/, "").split(/[\\/]/).at(-1) || "Delta Lake",
      host: "",
      port: 0,
      user: "",
      password: lakeSecretLabel.value ? (keep ? undefined : form.password.trim()) : "",
      color: form.color,
      tags: allTags(),
      readOnly: true,
      assistant: form.assistant,
      ssl: { enabled: false },
      delta: {
        storage: form.storage,
        location: form.location.trim(),
        discover: form.discover,
        depth: Number(form.depth),
        tables: tables.length ? tables : undefined,
        auth: form.deltaAuth,
        region: form.storage === "s3" ? form.region.trim() || undefined : undefined,
        endpoint: form.storage === "s3" ? form.endpoint.trim() || undefined : undefined,
        urlStyle: form.storage === "s3" && form.pathStyle ? "path" : undefined,
        useSsl: form.storage === "s3" && !form.useSsl ? false : undefined,
        keyId: form.deltaAuth === "keys" || form.deltaAuth === "hmac" ? form.keyId.trim() || undefined : undefined,
        accountName: form.storage === "azure" && form.deltaAuth !== "connectionString" ? form.lakeAccount.trim() || undefined : undefined,
        tenantId: form.deltaAuth === "servicePrincipal" ? form.lakeTenant.trim() || undefined : undefined,
        clientId: form.deltaAuth === "servicePrincipal" ? form.clientId.trim() || undefined : undefined,
      },
    };
  }
  if (isFabric.value) {
    const keep = editing.value && form.keepPassword && !form.password;
    const principal = form.fabricAuth === "servicePrincipal";
    return {
      kind: "fabric",
      name: form.name.trim() || form.lakehouse.trim(),
      host: form.server.trim(),
      port: 1433,
      user: "",
      password: principal ? (keep ? undefined : form.password.trim()) : "",
      color: form.color,
      tags: allTags(),
      readOnly: true,
      assistant: form.assistant,
      ssl: { enabled: true },
      fabric: {
        database: form.lakehouse.trim(),
        auth: form.fabricAuth,
        tenantId: form.fabricTenant.trim() || undefined,
        clientId: principal ? form.clientId.trim() || undefined : undefined,
      },
    };
  }
  if (isAzure.value) {
    const keep = editing.value && form.keepPassword && !form.password;
    return {
      kind: "azure-storage",
      name: form.name.trim() || form.accountName.trim() || "Azure Storage",
      host: "",
      port: 0,
      user: "",
      // No secret field (Entra default chain, managed identity): clear any old secret.
      password: secretLabel.value ? (keep ? undefined : form.password.trim()) : "",
      color: form.color,
      tags: allTags(),
      readOnly: form.readOnly,
      assistant: form.assistant,
      ssl: { enabled: false },
      azure: {
        auth: form.auth,
        accountName: form.auth === "connectionString" ? undefined : form.accountName.trim() || undefined,
        endpointSuffix: form.endpointSuffix.trim() || undefined,
        entraMethod: form.auth === "entra" ? form.entraMethod : undefined,
        tenantId: form.auth === "entra" ? form.tenantId.trim() || undefined : undefined,
        clientId: form.auth === "entra" ? form.clientId.trim() || undefined : undefined,
      },
    };
  }
  return {
    kind: "mysql",
    name: form.name.trim() || `${form.user}@${form.host}`,
    host: form.host.trim(),
    port: Number(form.port),
    user: form.user.trim(),
    // Undefined keeps the saved password when editing.
    password: editing.value && form.keepPassword && !form.password ? undefined : form.password,
    database: form.database.trim() || undefined,
    color: form.color,
    tags: allTags(),
    readOnly: form.readOnly,
    assistant: form.assistant,
    ssl: { enabled: form.sslEnabled, rejectUnauthorized: form.sslVerify, ca: form.sslCa || undefined, allowPublicKeyRetrieval: form.publicKey },
  };
}

async function test() {
  busy.value = "test";
  testResult.value = null;
  try {
    const r = await api.testConnection(input(), props.connection?.id);
    testResult.value = { ok: true, text: [r.summary, ...(r.warnings ?? [])].join("\n") };
  } catch (error) {
    testResult.value = { ok: false, text: errorText(error) };
  } finally {
    busy.value = null;
  }
}

async function save() {
  busy.value = "save";
  try {
    if (props.connection) {
      await api.updateConnection(props.connection.id, input());
      await loadConnections();
      await refreshSchema(props.connection.id);
      toast(`Saved "${form.name}".`, "success");
    } else {
      const created = await api.createConnection(input());
      await loadConnections();
      state.expanded.add(`c:${created.id}`);
      toast(`Added "${created.name}".`, "success");
    }
    emit("close");
  } catch (error) {
    testResult.value = { ok: false, text: errorText(error) };
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <Modal :title="editing ? 'Edit connection' : 'New connection'" width="620px" @close="emit('close')">
    <form id="connection-form" class="form" @submit.prevent="save">
      <fieldset v-if="!editing" class="kinds">
        <legend class="sr-only">Connection type</legend>
        <label v-for="k in KINDS" :key="k.value" class="kind" :class="{ 'kind--on': form.kind === k.value }">
          <input v-model="form.kind" type="radio" name="kind" :value="k.value" class="sr-only" @change="testResult = null" />
          <Icon :name="k.value === 'mysql' ? 'database' : k.value === 'delta' ? 'layers' : k.value === 'fabric' ? 'warehouse' : 'cloud'" :size="18" />
          <span class="kind__text">
            <strong>{{ k.label }}</strong>
            <small>{{ k.hint }}</small>
          </span>
        </label>
      </fieldset>
      <label class="field">
        <span>Name</span>
        <input
          v-model="form.name"
          class="input"
          :placeholder="isDelta ? 'My lake' : isFabric ? form.lakehouse || 'My lakehouse' : isAzure ? form.accountName || 'My storage account' : `${form.user}@${form.host}`"
          autofocus
        />
      </label>

      <template v-if="isDelta">
        <label class="field">
          <span>Stored in</span>
          <select v-model="form.storage" class="select">
            <option v-for="o in STORAGES" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </label>
        <div v-if="!editing && state.info?.inDocker" class="azurite">
          <span class="muted">Trying it out?</span>
          <button class="btn btn--sm" type="button" @click="useDemoLake"><Icon name="layers" :size="14" /> Use the demo lake</button>
        </div>
        <label class="field">
          <span>{{ form.storage === "local" ? "Folder" : "Location" }}</span>
          <input v-model="form.location" class="input mono" required spellcheck="false" autocomplete="off" :placeholder="storageInfo.placeholder" />
          <small v-if="form.storage === 'local' && state.info?.inDocker">
            A folder inside DBober's container: mount your lake under /lake (see docker-compose.yml).
          </small>
          <small v-else-if="form.storage === 'local'">A folder on the machine running DBober, holding Delta tables or being one.</small>
          <small v-else-if="storageInfo.hint">{{ storageInfo.hint }}</small>
        </label>
        <div class="row">
          <label class="check grow">
            <input v-model="form.discover" type="checkbox" />
            <span>
              Find tables automatically
              <small class="faint">Every folder with a _delta_log becomes a table.</small>
            </span>
          </label>
          <label v-if="form.discover" class="field port">
            <span>Depth</span>
            <select v-model.number="form.depth" class="select" aria-label="Folder levels to search">
              <option :value="0">0</option>
              <option :value="1">1</option>
              <option :value="2">2</option>
              <option :value="3">3</option>
            </select>
          </label>
        </div>
        <label class="field">
          <span>Tables to add by hand <span class="faint">(optional)</span></span>
          <textarea v-model="form.tables" class="textarea mono" rows="2" spellcheck="false" placeholder="orders = sales/orders_v2&#10;finance.ledger = s3://other-bucket/ledger" />
          <small>One per line: name = path. A path may be relative to the location. Prefix the name with a schema, like finance.ledger.</small>
        </label>
        <label v-if="DELTA_AUTH[form.storage].length > 1 || form.storage !== 'local'" class="field">
          <span>Sign in with</span>
          <select v-model="form.deltaAuth" class="select">
            <option v-for="a in DELTA_AUTH[form.storage]" :key="a.value" :value="a.value">{{ a.label }}</option>
          </select>
          <small v-if="form.deltaAuth === 'credentialChain'">Azure CLI sign-in, managed identity or AZURE_* environment variables on the machine running DBober.</small>
        </label>
        <div v-if="form.storage === 's3'" class="row">
          <label class="field grow">
            <span>Region</span>
            <input v-model="form.region" class="input mono" spellcheck="false" placeholder="us-east-1" />
          </label>
          <label class="field grow">
            <span>Endpoint <span class="faint">(S3-compatible)</span></span>
            <input v-model="form.endpoint" class="input mono" spellcheck="false" placeholder="minio:9000" />
          </label>
        </div>
        <div v-if="form.storage === 's3' && form.endpoint" class="row">
          <label class="check grow"><input v-model="form.pathStyle" type="checkbox" /> Path-style URLs <small class="faint">(MinIO)</small></label>
          <label class="check grow"><input v-model="form.useSsl" type="checkbox" /> HTTPS</label>
        </div>
        <label v-if="form.deltaAuth === 'keys' || form.deltaAuth === 'hmac'" class="field">
          <span>{{ form.deltaAuth === "hmac" ? "HMAC key id" : "Access key id" }}</span>
          <input v-model="form.keyId" class="input mono" required spellcheck="false" autocomplete="off" />
        </label>
        <label v-if="form.storage === 'azure' && form.deltaAuth !== 'connectionString'" class="field">
          <span>Storage account name</span>
          <input
            v-model="form.lakeAccount"
            class="input mono"
            :required="!lakeAccountFromLocation"
            spellcheck="false"
            autocomplete="off"
            :placeholder="lakeAccountFromLocation || 'mystorageaccount'"
          />
          <small v-if="lakeAccountFromLocation">Taken from the location when left empty.</small>
          <small v-else-if="form.deltaAuth === 'credentialChain'">Uses <code>az login</code> on this computer, or AZURE_* environment variables.</small>
        </label>
        <div v-if="form.deltaAuth === 'servicePrincipal'" class="row">
          <label class="field grow">
            <span>Tenant id</span>
            <input v-model="form.lakeTenant" class="input mono" required spellcheck="false" autocomplete="off" />
          </label>
          <label class="field grow">
            <span>Client id</span>
            <input v-model="form.clientId" class="input mono" required spellcheck="false" autocomplete="off" />
          </label>
        </div>
        <div v-if="lakeSecretLabel" class="field">
          <span><label for="lake-secret">{{ lakeSecretLabel }}</label></span>
          <div class="secret">
            <input
              id="lake-secret"
              v-model="form.password"
              class="input mono"
              :type="showSecret ? 'text' : 'password'"
              autocomplete="new-password"
              spellcheck="false"
              :required="!(editing && form.keepPassword)"
              :placeholder="editing && form.keepPassword ? 'Saved (leave empty to keep)' : ''"
              @input="form.keepPassword = form.keepPassword && !form.password"
            />
            <button class="btn btn--ghost btn--icon" type="button" :aria-label="showSecret ? 'Hide' : 'Show'" :aria-pressed="showSecret" @click="showSecret = !showSecret">
              <Icon :name="showSecret ? 'lock' : 'eye'" :size="14" />
            </button>
          </div>
        </div>
        <label v-if="editing && props.connection?.hasPassword && lakeSecretLabel" class="check small">
          <input v-model="form.keepPassword" type="checkbox" :disabled="Boolean(form.password)" />
          Keep the saved {{ lakeSecretLabel.toLowerCase() }}
        </label>
      </template>

      <template v-else-if="isFabric">
        <label class="field">
          <span>Server</span>
          <input v-model="form.server" class="input mono" required spellcheck="false" autocomplete="off" placeholder="….datawarehouse.fabric.microsoft.com" />
          <small>In Fabric, open the SQL analytics endpoint or warehouse, then Settings › SQL connection string.</small>
        </label>
        <label class="field">
          <span>Database</span>
          <input v-model="form.lakehouse" class="input mono" required spellcheck="false" autocomplete="off" placeholder="my_lakehouse" />
          <small>The name of the lakehouse or warehouse.</small>
        </label>
        <label class="field">
          <span>Sign in with</span>
          <select v-model="form.fabricAuth" class="select">
            <option value="credentialChain">Azure CLI or environment</option>
            <option value="servicePrincipal">Service principal (client secret)</option>
          </select>
          <small v-if="form.fabricAuth === 'credentialChain'">
            Uses <code>az login</code> on the machine running DBober, or AZURE_* environment variables.
          </small>
          <small v-else>Your Fabric admin has to allow service principals, and it needs access to the workspace.</small>
        </label>
        <div class="row">
          <label class="field grow">
            <span>Tenant id <span v-if="form.fabricAuth === 'credentialChain'" class="faint">(optional)</span></span>
            <input v-model="form.fabricTenant" class="input mono" spellcheck="false" autocomplete="off" :required="form.fabricAuth === 'servicePrincipal'" />
          </label>
          <label v-if="form.fabricAuth === 'servicePrincipal'" class="field grow">
            <span>Client id</span>
            <input v-model="form.clientId" class="input mono" required spellcheck="false" autocomplete="off" />
          </label>
        </div>
        <template v-if="form.fabricAuth === 'servicePrincipal'">
          <label class="field">
            <span>Client secret</span>
            <input
              v-model="form.password"
              class="input mono"
              type="password"
              autocomplete="new-password"
              :required="!(editing && form.keepPassword)"
              :placeholder="editing && form.keepPassword ? 'Saved (leave empty to keep)' : ''"
              @input="form.keepPassword = form.keepPassword && !form.password"
            />
          </label>
          <label v-if="editing && props.connection?.hasPassword" class="check small">
            <input v-model="form.keepPassword" type="checkbox" :disabled="Boolean(form.password)" />
            Keep the saved client secret
          </label>
        </template>
      </template>

      <template v-else-if="isAzure">
        <label class="field">
          <span>Sign in with</span>
          <select v-model="form.auth" class="select">
            <option v-for="a in AUTH" :key="a.value" :value="a.value">{{ a.label }}</option>
          </select>
        </label>
        <div v-if="form.auth === 'connectionString' && !editing" class="azurite">
          <span class="muted">Trying it locally?</span>
          <button class="btn btn--sm" type="button" @click="useAzurite"><Icon name="box" :size="14" /> Fill in Azurite</button>
          <label class="azurite__host">
            <span class="faint">host</span>
            <input v-model="azuriteHost" class="input input--sm mono" spellcheck="false" aria-label="Azurite host" />
          </label>
        </div>
        <template v-if="form.auth === 'entra'">
          <label class="field">
            <span>Credential</span>
            <select v-model="form.entraMethod" class="select">
              <option v-for="m in ENTRA" :key="m.value" :value="m.value">{{ m.label }}</option>
            </select>
            <small>{{ ENTRA.find((m) => m.value === form.entraMethod)?.hint }}</small>
          </label>
        </template>
        <label v-if="form.auth !== 'connectionString'" class="field">
          <span>Storage account name</span>
          <input v-model="form.accountName" class="input mono" required spellcheck="false" autocomplete="off" placeholder="mystorageaccount" />
        </label>
        <div v-if="form.auth === 'entra' && form.entraMethod !== 'managedIdentity'" class="row">
          <label class="field grow">
            <span>Tenant id <span v-if="form.entraMethod === 'default'" class="faint">(optional)</span></span>
            <input v-model="form.tenantId" class="input mono" spellcheck="false" autocomplete="off" :required="form.entraMethod === 'clientSecret'" />
          </label>
          <label v-if="form.entraMethod === 'clientSecret'" class="field grow">
            <span>Client id</span>
            <input v-model="form.clientId" class="input mono" spellcheck="false" autocomplete="off" required />
          </label>
        </div>
        <label v-if="form.auth === 'entra' && form.entraMethod !== 'clientSecret'" class="field">
          <span>Managed identity client id <span class="faint">(optional)</span></span>
          <input v-model="form.clientId" class="input mono" spellcheck="false" autocomplete="off" />
        </label>
        <div v-if="secretLabel" class="field">
          <span><label for="azure-secret">{{ secretLabel }}</label></span>
          <div class="secret">
            <input
              id="azure-secret"
              v-model="form.password"
              class="input mono"
              :type="showSecret ? 'text' : 'password'"
              autocomplete="new-password"
              spellcheck="false"
              :required="!(editing && form.keepPassword)"
              :placeholder="
                editing && form.keepPassword
                  ? 'Saved (leave empty to keep)'
                  : form.auth === 'connectionString'
                    ? 'DefaultEndpointsProtocol=https;AccountName=…;AccountKey=…'
                    : form.auth === 'sas'
                      ? 'sv=…&ss=bqt&srt=sco&sp=…&sig=…'
                      : ''
              "
              @input="form.keepPassword = form.keepPassword && !form.password"
            />
            <button class="btn btn--ghost btn--icon" type="button" :aria-label="showSecret ? 'Hide' : 'Show'" :aria-pressed="showSecret" @click="showSecret = !showSecret">
              <Icon :name="showSecret ? 'lock' : 'eye'" :size="14" />
            </button>
          </div>
          <small v-if="form.auth === 'sas'">An account SAS with the Table, Blob and Queue services, or a narrower one for what you need.</small>
        </div>
        <label v-if="editing && props.connection?.hasPassword && secretLabel" class="check small">
          <input v-model="form.keepPassword" type="checkbox" :disabled="Boolean(form.password)" />
          Keep the saved {{ secretLabel.toLowerCase() }}
        </label>
      </template>

      <template v-else>
      <div class="row">
        <label class="field grow">
          <span>Host</span>
          <input v-model="form.host" class="input" required spellcheck="false" />
          <small v-if="state.info?.inDocker">DBober runs in Docker: a MySQL on this machine is host.docker.internal, not localhost.</small>
          <small v-else>For a MySQL on this machine, use localhost.</small>
        </label>
        <label class="field port">
          <span>Port</span>
          <input v-model.number="form.port" class="input num" type="number" min="1" max="65535" required />
        </label>
      </div>
      <div class="row">
        <label class="field grow">
          <span>User</span>
          <input v-model="form.user" class="input" required spellcheck="false" autocomplete="off" />
        </label>
        <label class="field grow">
          <span>Password</span>
          <input
            v-model="form.password"
            class="input"
            type="password"
            autocomplete="new-password"
            :placeholder="editing && form.keepPassword ? 'Saved (leave empty to keep)' : ''"
            @input="form.keepPassword = form.keepPassword && !form.password"
          />
        </label>
      </div>
      <label v-if="editing && props.connection?.hasPassword" class="check small">
        <input v-model="form.keepPassword" type="checkbox" :disabled="Boolean(form.password)" />
        Keep the saved password
      </label>
      <label class="field">
        <span>Default database <span class="faint">(optional)</span></span>
        <input v-model="form.database" class="input" spellcheck="false" />
      </label>
      </template>
      <div class="row">
        <label class="field grow">
          <span>Colour</span>
          <select v-model="form.color" class="select">
            <option v-for="o in COLORS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </label>
        <label v-if="isDelta || isFabric" class="check grow ro" :data-color="form.color">
          <input type="checkbox" checked disabled />
          <span>
            Read-only
            <small class="faint">DBober only reads {{ isDelta ? "Delta tables" : "from Fabric" }}.</small>
          </span>
        </label>
        <label v-else class="check grow ro" :data-color="form.color">
          <input v-model="form.readOnly" type="checkbox" />
          <span>
            Read-only
            <small class="faint">Blocks every write, from you and the assistant.</small>
          </span>
        </label>
      </div>
      <div class="field">
        <label for="connection-tags" class="field__label">Tags <span class="faint">(optional, groups connections in the sidebar)</span></label>
        <div class="tags input" @click="($refs.tagInput as HTMLInputElement | undefined)?.focus()">
          <span v-for="(t, i) in form.tags" :key="t" class="tag-chip">
            <Icon name="tag" :size="11" />
            {{ t }}
            <button type="button" class="tag-chip__remove" :aria-label="`Remove tag ${t}`" @click.stop="form.tags.splice(i, 1)">
              <Icon name="x" :size="11" />
            </button>
          </span>
          <input
            id="connection-tags"
            ref="tagInput"
            v-model="form.tagDraft"
            class="tags__input"
            list="connection-tag-options"
            spellcheck="false"
            autocomplete="off"
            :placeholder="form.tags.length ? '' : 'production, client A, …'"
            @keydown="onTagKey"
            @input="onTagInput"
            @blur="addTags(form.tagDraft)"
          />
          <datalist id="connection-tag-options">
            <option v-for="t in knownTags" :key="t" :value="t" />
          </datalist>
        </div>
      </div>
      <label class="check ai-access">
        <input v-model="form.assistant" type="checkbox" @change="assistantTouched = true" />
        <span>
          Let the assistant and MCP clients use this connection
          <small class="faint">They send the schemas and rows they read to an AI model's provider. Off: they can't see or change anything here.</small>
        </span>
      </label>

      <button v-if="!isDelta && !isFabric" type="button" class="disclosure" :aria-expanded="showAdvanced" @click="showAdvanced = !showAdvanced">
        <Icon :name="showAdvanced ? 'chevronDown' : 'chevronRight'" :size="14" /> {{ isAzure ? "Advanced" : "Security and TLS" }}
      </button>
      <div v-if="showAdvanced && isAzure" class="advanced">
        <label class="field">
          <span>Endpoint suffix <span class="faint">(optional)</span></span>
          <input v-model="form.endpointSuffix" class="input mono" spellcheck="false" placeholder="core.windows.net" :disabled="form.auth === 'connectionString'" />
          <small>For sovereign clouds, such as core.chinacloudapi.cn. A connection string carries its own endpoints.</small>
        </label>
      </div>
      <div v-else-if="showAdvanced && !isDelta && !isFabric" class="advanced">
        <label class="check">
          <input v-model="form.sslEnabled" type="checkbox" />
          Connect with TLS
        </label>
        <template v-if="form.sslEnabled">
          <label class="check">
            <input v-model="form.sslVerify" type="checkbox" />
            Verify the server certificate
          </label>
          <label class="field">
            <span>CA certificate (PEM) <span class="faint">(optional)</span></span>
            <textarea v-model="form.sslCa" class="textarea" rows="3" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----" />
          </label>
        </template>
        <label class="check">
          <input v-model="form.publicKey" type="checkbox" />
          <span>
            Allow public key retrieval
            <small class="faint">Needed for MySQL 8 logins without TLS. Only use it on a network you trust.</small>
          </span>
        </label>
      </div>

      <p class="faint small">
        {{ isAzure || isDelta || isFabric ? "Keys, SAS tokens, connection strings and client secrets" : "Passwords" }} are encrypted on the server and never sent back to the browser or the assistant.
      </p>

      <div v-if="testResult" class="notice" :class="testResult.ok ? 'notice--success' : 'notice--danger'" role="status">
        <Icon :name="testResult.ok ? 'check' : 'alert'" />
        <pre>{{ testResult.text }}</pre>
      </div>
    </form>
    <template #footer>
      <button class="btn" type="button" :disabled="busy !== null" @click="test">
        <span v-if="busy === 'test'" class="spinner" /> Test connection
      </button>
      <span class="toolbar__spacer" />
      <button class="btn btn--ghost" type="button" @click="emit('close')">Cancel</button>
      <button class="btn btn--primary" type="submit" form="connection-form" :disabled="busy !== null">
        <span v-if="busy === 'save'" class="spinner" /> {{ editing ? "Save" : "Add connection" }}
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
  align-items: flex-start;
}
.grow {
  flex: 1;
  min-width: 0;
}
.port {
  width: 100px;
}
.small {
  font-size: var(--text-sm);
  margin: 0;
}
.ro {
  align-self: end;
  min-height: var(--control-height);
}
.ai-access {
  align-items: flex-start;
}
.field__label {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  height: auto;
  min-height: var(--control-height);
  padding: 3px var(--space-1);
  cursor: text;
}
.tags:focus-within {
  border-color: var(--color-accent);
}
.tags__input {
  flex: 1;
  min-width: 120px;
  height: 24px;
  padding: 0 var(--space-1);
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  outline: none;
}
.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 2px 0 var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--color-surface-hover);
  color: var(--color-text);
  font-size: var(--text-sm);
}
.tag-chip__remove {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text-muted);
  cursor: pointer;
}
.tag-chip__remove:hover {
  background: var(--color-surface-selected);
  color: var(--color-text);
}
.ai-access input {
  margin-top: 2px;
}
.ro span,
.ai-access span,
.advanced span {
  display: grid;
}
.disclosure {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  width: fit-content;
  padding: 0;
  border: 0;
  background: none;
  color: var(--color-text-muted);
  font: inherit;
  font-weight: var(--weight-medium);
  cursor: pointer;
}
.advanced {
  display: grid;
  gap: var(--space-2);
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-muted);
}
.check small {
  font-size: var(--text-xs);
}
.kinds {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: 0;
}
.kind {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  color: var(--color-text-muted);
  cursor: pointer;
}
.kind:hover {
  background: var(--color-surface-hover);
}
.kind:focus-within {
  outline: 2px solid var(--color-focus);
  outline-offset: 1px;
}
.kind--on {
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
  color: var(--color-accent);
}
.kind__text {
  display: grid;
}
.kind__text strong {
  color: var(--color-text);
}
.kind__text small {
  font-size: var(--text-xs);
}
.azurite {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
}
.azurite__host {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.azurite__host .input {
  width: 110px;
}
.secret {
  display: flex;
  gap: var(--space-1);
}
.secret .input {
  flex: 1;
  min-width: 0;
}
</style>

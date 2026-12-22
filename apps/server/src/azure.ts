import { Readable } from "node:stream";
import { AzureNamedKeyCredential, AzureSASCredential, TableClient, TableServiceClient, type TableEntity, type TableServiceClientOptions } from "@azure/data-tables";
import { ClientSecretCredential, DefaultAzureCredential, ManagedIdentityCredential, type TokenCredential } from "@azure/identity";
import { AnonymousCredential, BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { QueueServiceClient, StorageSharedKeyCredential as QueueKeyCredential, AnonymousCredential as QueueAnonymousCredential } from "@azure/storage-queue";
import { log } from "./log.ts";
import { DbError } from "./mysql.ts";
import type { Store } from "./store.ts";
import type {
  AzureEntity,
  AzureResources,
  AzureStorageOptions,
  BlobDetails,
  BlobInfo,
  BlobList,
  BlobText,
  Connection,
  ConnectionInput,
  ConnectionTestResult,
  EdmType,
  EntitiesPage,
  EntityChange,
  EntityProperty,
  EntityQuery,
  QueueInfo,
  QueueMessage,
} from "./types.ts";

export const EDM_TYPES: EdmType[] = ["String", "Int32", "Int64", "Double", "Boolean", "DateTime", "Guid", "Binary"];

/** The Azurite emulator's well-known development account. */
export const AZURITE_ACCOUNT = "devstoreaccount1";
export const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

export function azuriteConnectionString(host = "127.0.0.1") {
  return [
    "DefaultEndpointsProtocol=http",
    `AccountName=${AZURITE_ACCOUNT}`,
    `AccountKey=${AZURITE_KEY}`,
    `BlobEndpoint=http://${host}:10000/${AZURITE_ACCOUNT}`,
    `QueueEndpoint=http://${host}:10001/${AZURITE_ACCOUNT}`,
    `TableEndpoint=http://${host}:10002/${AZURITE_ACCOUNT}`,
  ].join(";");
}

interface Clients {
  account: string;
  tables: TableServiceClient;
  table: (name: string) => TableClient;
  blobs: BlobServiceClient;
  queues: QueueServiceClient;
}

/** Keys the service uses for itself; never shown as properties. */
const SYSTEM_KEYS = new Set(["partitionKey", "rowKey", "timestamp", "etag", "odata.etag", "odata.metadata"]);

const TABLE_OPTIONS: TableServiceClientOptions = { allowInsecureConnection: true, retryOptions: { maxRetries: 2 } };
const STORAGE_OPTIONS = { retryOptions: { maxTries: 3, tryTimeoutInMs: 30_000 } } as const;

/** Talks to Azure Storage accounts (Tables, Blobs, Queues) for saved connections. */
export class AzureStorageService {
  private readonly clients = new Map<string, Clients>();
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  connection(id: string): Connection {
    const conn = this.store.getConnection(id);
    if (!conn) throw new DbError("Connection not found", { status: 404, code: "not_found" });
    if (conn.kind !== "azure-storage") throw new DbError(`"${conn.name}" is a MySQL connection, not Azure Storage.`, { code: "wrong_kind" });
    return conn;
  }

  private writable(id: string): Connection {
    const conn = this.connection(id);
    if (conn.readOnly) throw new DbError(`"${conn.name}" is a read-only connection.`, { code: "read_only", status: 403 });
    return conn;
  }

  private get(id: string): Clients {
    let c = this.clients.get(id);
    if (!c) {
      const conn = this.connection(id);
      c = createClients(conn.azure ?? { auth: "connectionString" }, this.store.getPassword(id));
      this.clients.set(id, c);
    }
    return c;
  }

  forget(id: string) {
    this.clients.delete(id);
  }

  /** Tries the settings against all three services without saving them. */
  async test(input: ConnectionInput, savedId?: string): Promise<ConnectionTestResult> {
    const secret = input.password ?? (savedId ? this.store.getPassword(savedId) : undefined);
    const started = performance.now();
    const c = wrap(() => createClients(input.azure ?? { auth: "connectionString" }, secret));
    const signal = AbortSignal.timeout(20_000);
    const probes = await Promise.allSettled([
      c.tables.listTables().byPage({ maxPageSize: 1 }).next(),
      c.blobs.listContainers({ abortSignal: signal }).byPage({ maxPageSize: 1 }).next(),
      c.queues.listQueues({ abortSignal: signal }).byPage({ maxPageSize: 1 }).next(),
    ]);
    const latencyMs = Math.round(performance.now() - started);
    const names = ["Tables", "Blobs", "Queues"];
    const failed = probes.flatMap((p, i) => (p.status === "rejected" ? [`${names[i]}: ${toAzureError(p.reason).message}`] : []));
    if (failed.length === probes.length) throw new DbError(failed[0]!.replace(/^Tables: /, ""), { code: "connect_failed" });
    const ok = names.filter((_, i) => probes[i]!.status === "fulfilled");
    return {
      version: c.account,
      latencyMs,
      summary: `Connected to storage account ${c.account} in ${latencyMs} ms. ${ok.join(", ")} answered.`,
      warnings: failed.length ? failed : undefined,
    };
  }

  /** Everything in the account, each service on its own so one failing does not hide the rest. */
  async resources(id: string): Promise<AzureResources> {
    const c = this.get(id);
    const [tables, containers, queues] = await Promise.all([this.listTables(id), this.listContainers(id), this.listQueues(id)].map((p) =>
        p.catch((e: unknown) => {
          const error = toAzureError(e);
          log.failed(error, { connection: this.connection(id).name, action: "list the account" });
          return { error: error.message };
        }),
      ),
    );
    return { account: c.account, tables: tables!, containers: containers!, queues: queues! };
  }

  // Tables --------------------------------------------------------------------------

  async listTables(id: string): Promise<string[]> {
    return run(async () => {
      const names: string[] = [];
      for await (const t of this.get(id).tables.listTables()) if (t.name) names.push(t.name);
      return names.sort((a, b) => a.localeCompare(b));
    });
  }

  async createTable(id: string, name: string) {
    this.writable(id);
    if (!/^[A-Za-z][A-Za-z0-9]{2,62}$/.test(name)) throw new DbError("A table name is 3 to 63 letters and digits, starting with a letter.");
    await run(() => this.get(id).tables.createTable(name));
  }

  async deleteTable(id: string, name: string) {
    this.writable(id);
    await run(() => this.get(id).tables.deleteTable(name));
  }

  async queryEntities(id: string, table: string, q: EntityQuery = {}): Promise<EntitiesPage> {
    const top = Math.min(Math.max(Math.trunc(q.top ?? 100), 1), 1000);
    return run(async () => {
      const pages = this.get(id)
        .table(table)
        .listEntities({ queryOptions: { filter: q.filter?.trim() || undefined, select: q.select?.length ? q.select : undefined }, disableTypeConversion: true } as never)
        .byPage({ maxPageSize: top, continuationToken: q.continuationToken || undefined });
      const page = await pages.next();
      const items = (page.done ? [] : [...page.value]) as Record<string, unknown>[];
      const entities = items.map(fromSdkEntity);
      const columns = new Map<string, EdmType>();
      for (const e of entities) for (const [name, p] of Object.entries(e.properties)) if (!columns.has(name)) columns.set(name, p.type);
      const token = page.done ? undefined : (page.value as { continuationToken?: string }).continuationToken;
      return { entities, columns: [...columns].map(([name, type]) => ({ name, type })), continuationToken: token || undefined };
    });
  }

  /**
   * Reads every entity that matches, page by page, up to `limit`. For aggregations in DBober
   * (Azure Tables can filter on the server, but not group or sum).
   */
  async scanEntities(id: string, table: string, options: { filter?: string; select?: string[]; limit: number; signal?: AbortSignal }): Promise<{ entities: AzureEntity[]; truncated: boolean }> {
    return run(async () => {
      if (options.signal?.aborted) throw new DbError("You stopped this query.", { code: "stopped" });
      const entities: AzureEntity[] = [];
      const pages = this.get(id)
        .table(table)
        .listEntities({
          queryOptions: { filter: options.filter?.trim() || undefined, select: options.select?.length ? options.select : undefined },
          disableTypeConversion: true,
          abortSignal: options.signal,
        } as never)
        .byPage({ maxPageSize: 1000 });
      for await (const page of pages) {
        if (options.signal?.aborted) throw new DbError("You stopped this query.", { code: "stopped" });
        for (const raw of page as unknown as Record<string, unknown>[]) {
          if (entities.length >= options.limit) return { entities, truncated: true };
          entities.push(fromSdkEntity(raw));
        }
      }
      return { entities, truncated: false };
    });
  }

  async getEntity(id: string, table: string, partitionKey: string, rowKey: string): Promise<AzureEntity> {
    return run(async () => fromSdkEntity((await this.get(id).table(table).getEntity(partitionKey, rowKey, { disableTypeConversion: true } as never)) as Record<string, unknown>));
  }

  /** Applies changes one by one; stops at the first failure and reports how many went through. */
  async applyEntityChanges(id: string, table: string, changes: EntityChange[]): Promise<{ applied: number }> {
    this.writable(id);
    if (!Array.isArray(changes) || changes.length === 0) throw new DbError("No changes to apply.");
    const client = this.get(id).table(table);
    let applied = 0;
    for (const change of changes) {
      try {
        if (change.kind === "delete") {
          await client.deleteEntity(change.partitionKey, change.rowKey, { etag: change.etag || "*" });
        } else {
          const entity = toSdkEntity(change.entity);
          if (change.kind === "insert") await client.createEntity(entity);
          else if (change.kind === "update") await client.updateEntity(entity, change.mode === "merge" ? "Merge" : "Replace", { etag: change.entity.etag || "*" });
          else await client.upsertEntity(entity, change.mode === "merge" ? "Merge" : "Replace");
        }
        applied++;
      } catch (error) {
        const e = toAzureError(error);
        const prefix = changes.length > 1 ? `${applied} of ${changes.length} changes were saved, then: ` : "";
        throw new DbError(prefix + e.message, { code: e.code, status: e.status });
      }
    }
    return { applied };
  }

  // Blobs ---------------------------------------------------------------------------

  async listContainers(id: string): Promise<string[]> {
    return run(async () => {
      const names: string[] = [];
      for await (const c of this.get(id).blobs.listContainers()) names.push(c.name);
      return names;
    });
  }

  async createContainer(id: string, name: string) {
    this.writable(id);
    if (!/^(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) throw new DbError("A container name is 3 to 63 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.");
    await run(() => this.get(id).blobs.createContainer(name));
  }

  async deleteContainer(id: string, name: string) {
    this.writable(id);
    await run(() => this.get(id).blobs.deleteContainer(name));
  }

  async listBlobs(id: string, container: string, options: { prefix?: string; continuationToken?: string; pageSize?: number; flat?: boolean } = {}): Promise<BlobList> {
    const pageSize = Math.min(Math.max(Math.trunc(options.pageSize ?? 200), 1), 5000);
    return run(async () => {
      const client = this.get(id).blobs.getContainerClient(container);
      const iterator = options.flat
        ? client.listBlobsFlat({ prefix: options.prefix || undefined }).byPage({ maxPageSize: pageSize, continuationToken: options.continuationToken || undefined })
        : client.listBlobsByHierarchy("/", { prefix: options.prefix || undefined }).byPage({ maxPageSize: pageSize, continuationToken: options.continuationToken || undefined });
      const page = await iterator.next();
      if (page.done) return { prefixes: [], blobs: [] };
      const segment = page.value.segment as { blobItems: Parameters<typeof blobInfo>[0][]; blobPrefixes?: { name: string }[] };
      return {
        prefixes: (segment.blobPrefixes ?? []).map((p) => p.name),
        blobs: segment.blobItems.map(blobInfo),
        continuationToken: page.value.continuationToken || undefined,
      };
    });
  }

  async blob(id: string, container: string, name: string): Promise<BlobDetails> {
    return run(async () => {
      const client = this.get(id).blobs.getContainerClient(container).getBlobClient(name);
      const p = await client.getProperties();
      return {
        name,
        size: p.contentLength ?? null,
        contentType: p.contentType ?? null,
        lastModified: p.lastModified?.toISOString() ?? null,
        accessTier: p.accessTier ?? null,
        blobType: p.blobType ?? null,
        etag: p.etag ?? null,
        contentMd5: p.contentMD5 ? Buffer.from(p.contentMD5).toString("base64") : null,
        contentEncoding: p.contentEncoding ?? null,
        createdOn: p.createdOn?.toISOString() ?? null,
        metadata: p.metadata ?? {},
        url: client.url.split("?")[0]!,
      };
    });
  }

  /** The start of a blob as UTF-8 text, for previews and the assistant. */
  async readBlobText(id: string, container: string, name: string, maxBytes = 256 * 1024): Promise<BlobText> {
    return run(async () => {
      const client = this.get(id).blobs.getContainerClient(container).getBlobClient(name);
      const p = await client.getProperties();
      const size = p.contentLength ?? 0;
      const length = Math.min(size, maxBytes);
      const buffer = length > 0 ? await client.downloadToBuffer(0, length) : Buffer.alloc(0);
      return { text: buffer.toString("utf8"), truncated: size > length, size: p.contentLength ?? null, contentType: p.contentType ?? null };
    });
  }

  /** A blob's content as a stream, for downloads and image previews. */
  async downloadBlob(id: string, container: string, name: string): Promise<{ stream: ReadableStream; contentType: string; size: number | null }> {
    return run(async () => {
      const r = await this.get(id).blobs.getContainerClient(container).getBlobClient(name).download();
      const body = r.readableStreamBody;
      if (!body) throw new DbError("The blob has no content to download.");
      return { stream: Readable.toWeb(body as Readable) as ReadableStream, contentType: r.contentType ?? "application/octet-stream", size: r.contentLength ?? null };
    });
  }

  async uploadBlob(id: string, container: string, name: string, body: Readable | Buffer | string, contentType?: string): Promise<BlobInfo> {
    this.writable(id);
    if (!name || name.endsWith("/")) throw new DbError("Give the blob a name that does not end with /.");
    return run(async () => {
      const client = this.get(id).blobs.getContainerClient(container).getBlockBlobClient(name);
      const headers = { blobHTTPHeaders: { blobContentType: contentType || guessContentType(name) } };
      if (body instanceof Readable) await client.uploadStream(body, 4 * 1024 * 1024, 4, headers);
      else await client.uploadData(typeof body === "string" ? Buffer.from(body, "utf8") : body, headers);
      const p = await client.getProperties();
      return { name, size: p.contentLength ?? null, contentType: p.contentType ?? null, lastModified: p.lastModified?.toISOString() ?? null, accessTier: p.accessTier ?? null, blobType: p.blobType ?? null };
    });
  }

  async deleteBlob(id: string, container: string, name: string) {
    this.writable(id);
    await run(() => this.get(id).blobs.getContainerClient(container).deleteBlob(name, { deleteSnapshots: "include" }));
  }

  // Queues --------------------------------------------------------------------------

  async listQueues(id: string): Promise<string[]> {
    return run(async () => {
      const names: string[] = [];
      for await (const q of this.get(id).queues.listQueues()) names.push(q.name);
      return names;
    });
  }

  async createQueue(id: string, name: string) {
    this.writable(id);
    if (!/^(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) throw new DbError("A queue name is 3 to 63 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.");
    await run(() => this.get(id).queues.createQueue(name));
  }

  async deleteQueue(id: string, name: string) {
    this.writable(id);
    await run(() => this.get(id).queues.deleteQueue(name));
  }

  async queue(id: string, name: string): Promise<QueueInfo> {
    return run(async () => {
      const p = await this.get(id).queues.getQueueClient(name).getProperties();
      return { name, approximateMessagesCount: p.approximateMessagesCount ?? null, metadata: p.metadata ?? {} };
    });
  }

  /** Looks at the front of the queue without changing it (at most 32 messages). */
  async peekMessages(id: string, name: string, count = 32): Promise<QueueMessage[]> {
    const n = Math.min(Math.max(Math.trunc(count), 1), 32);
    return run(async () => {
      const r = await this.get(id).queues.getQueueClient(name).peekMessages({ numberOfMessages: n });
      return r.peekedMessageItems.map((m) => toMessage(m));
    });
  }

  async sendMessage(id: string, name: string, text: string, options: { base64?: boolean; ttlSeconds?: number; visibilityDelaySeconds?: number } = {}): Promise<QueueMessage> {
    this.writable(id);
    const body = options.base64 ? Buffer.from(text, "utf8").toString("base64") : text;
    return run(async () => {
      const r = await this.get(id).queues.getQueueClient(name).sendMessage(body, {
        messageTimeToLive: options.ttlSeconds || undefined,
        visibilityTimeout: options.visibilityDelaySeconds || undefined,
      });
      return { messageId: r.messageId, insertedOn: r.insertedOn?.toISOString() ?? null, expiresOn: r.expiresOn?.toISOString() ?? null, dequeueCount: 0, messageText: body, decoded: options.base64 ? text : decode(body) };
    });
  }

  /** Receives and deletes messages from the front of the queue: what a consumer would do. */
  async dequeueMessages(id: string, name: string, count = 1): Promise<QueueMessage[]> {
    this.writable(id);
    const n = Math.min(Math.max(Math.trunc(count), 1), 32);
    return run(async () => {
      const client = this.get(id).queues.getQueueClient(name);
      const r = await client.receiveMessages({ numberOfMessages: n, visibilityTimeout: 60 });
      for (const m of r.receivedMessageItems) await client.deleteMessage(m.messageId, m.popReceipt);
      return r.receivedMessageItems.map((m) => toMessage(m));
    });
  }

  async clearQueue(id: string, name: string) {
    this.writable(id);
    await run(() => this.get(id).queues.getQueueClient(name).clearMessages());
  }
}

// Clients --------------------------------------------------------------------------------

function createClients(options: AzureStorageOptions, secret: string | undefined): Clients {
  const suffix = (options.endpointSuffix || "core.windows.net").trim().replace(/^\.+/, "");
  const account = options.accountName?.trim() ?? "";
  const url = (service: "blob" | "queue" | "table") => `https://${account}.${service}.${suffix}`;
  const needAccount = () => {
    if (!account) throw new DbError("Enter the storage account name.");
  };
  const needSecret = (what: string) => {
    if (!secret) throw new DbError(`Enter the ${what}.`);
    return secret.trim();
  };

  switch (options.auth) {
    case "connectionString": {
      const cs = needSecret("connection string");
      if (/^UseDevelopmentStorage=true;?$/i.test(cs)) return fromConnectionString(azuriteConnectionString());
      return fromConnectionString(cs);
    }
    case "accountKey": {
      needAccount();
      const key = needSecret("account key");
      return {
        account,
        tables: new TableServiceClient(url("table"), new AzureNamedKeyCredential(account, key), TABLE_OPTIONS),
        table: (name) => new TableClient(url("table"), name, new AzureNamedKeyCredential(account, key), TABLE_OPTIONS),
        blobs: new BlobServiceClient(url("blob"), new StorageSharedKeyCredential(account, key), STORAGE_OPTIONS),
        queues: new QueueServiceClient(url("queue"), new QueueKeyCredential(account, key), STORAGE_OPTIONS),
      };
    }
    case "sas": {
      needAccount();
      const sas = needSecret("SAS token").replace(/^\?/, "");
      return {
        account,
        tables: new TableServiceClient(url("table"), new AzureSASCredential(sas), TABLE_OPTIONS),
        table: (name) => new TableClient(url("table"), name, new AzureSASCredential(sas), TABLE_OPTIONS),
        blobs: new BlobServiceClient(`${url("blob")}?${sas}`, new AnonymousCredential(), STORAGE_OPTIONS),
        queues: new QueueServiceClient(`${url("queue")}?${sas}`, new QueueAnonymousCredential(), STORAGE_OPTIONS),
      };
    }
    case "entra": {
      needAccount();
      const credential = entraCredential(options, secret);
      return {
        account,
        tables: new TableServiceClient(url("table"), credential, TABLE_OPTIONS),
        table: (name) => new TableClient(url("table"), name, credential, TABLE_OPTIONS),
        blobs: new BlobServiceClient(url("blob"), credential, STORAGE_OPTIONS),
        queues: new QueueServiceClient(url("queue"), credential, STORAGE_OPTIONS),
      };
    }
    default:
      throw new DbError("Choose how to sign in to the storage account.");
  }
}

function fromConnectionString(cs: string): Clients {
  const parts = Object.fromEntries(
    cs
      .split(";")
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf("=");
        return [p.slice(0, i).toLowerCase(), p.slice(i + 1)];
      }),
  ) as Record<string, string>;
  const account = parts.accountname || /^https?:\/\/([^./]+)/.exec(parts.blobendpoint ?? parts.tableendpoint ?? "")?.[1] || "storage account";
  try {
    const tables = TableServiceClient.fromConnectionString(cs, TABLE_OPTIONS);
    return {
      account,
      tables,
      table: (name) => TableClient.fromConnectionString(cs, name, TABLE_OPTIONS),
      blobs: BlobServiceClient.fromConnectionString(cs, STORAGE_OPTIONS),
      queues: QueueServiceClient.fromConnectionString(cs, STORAGE_OPTIONS),
    };
  } catch (error) {
    throw new DbError(`That connection string can't be used: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function entraCredential(options: AzureStorageOptions, secret: string | undefined): TokenCredential {
  const clientId = options.clientId?.trim() || undefined;
  switch (options.entraMethod ?? "default") {
    case "clientSecret":
      if (!options.tenantId?.trim() || !clientId) throw new DbError("A service principal needs a tenant id and a client id.");
      if (!secret) throw new DbError("Enter the client secret.");
      return new ClientSecretCredential(options.tenantId.trim(), clientId, secret.trim());
    case "managedIdentity":
      return clientId ? new ManagedIdentityCredential({ clientId }) : new ManagedIdentityCredential();
    default:
      return new DefaultAzureCredential({ tenantId: options.tenantId?.trim() || undefined, managedIdentityClientId: clientId });
  }
}

// Entities -------------------------------------------------------------------------------

function fromSdkEntity(raw: Record<string, unknown>): AzureEntity {
  const properties: Record<string, EntityProperty> = {};
  for (const [name, v] of Object.entries(raw)) {
    if (SYSTEM_KEYS.has(name) || name.endsWith("@odata.type")) continue;
    if (v && typeof v === "object" && "type" in v && "value" in v) {
      const t = String((v as { type: unknown }).type).replace(/^Edm\./, "") as EdmType;
      properties[name] = { type: EDM_TYPES.includes(t) ? t : "String", value: String((v as { value: unknown }).value) };
    } else if (typeof v === "boolean") properties[name] = { type: "Boolean", value: String(v) };
    else if (typeof v === "number") properties[name] = { type: Number.isInteger(v) ? "Int32" : "Double", value: String(v) };
    else if (v instanceof Date) properties[name] = { type: "DateTime", value: v.toISOString() };
    else properties[name] = { type: "String", value: v == null ? "" : String(v) };
  }
  return {
    partitionKey: String(raw.partitionKey ?? ""),
    rowKey: String(raw.rowKey ?? ""),
    timestamp: raw.timestamp == null ? undefined : String(raw.timestamp instanceof Date ? raw.timestamp.toISOString() : raw.timestamp),
    etag: raw.etag == null ? undefined : String(raw.etag),
    properties,
  };
}

/** Checks each typed value and turns it into the SDK's form, so types survive the round trip. */
export function toSdkEntity(entity: Pick<AzureEntity, "partitionKey" | "rowKey" | "properties">): TableEntity<Record<string, unknown>> {
  if (typeof entity.partitionKey !== "string" || typeof entity.rowKey !== "string") throw new DbError("An entity needs a PartitionKey and a RowKey.");
  if (/[/\\#?\u0000-\u001f\u007f-\u009f]/.test(entity.partitionKey + entity.rowKey)) throw new DbError("PartitionKey and RowKey can't contain / \\ # ? or control characters.");
  const out: TableEntity<Record<string, unknown>> = { partitionKey: entity.partitionKey, rowKey: entity.rowKey };
  for (const [name, p] of Object.entries(entity.properties ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,254}$/.test(name)) throw new DbError(`"${name}" is not a valid property name (letters, digits and _; starting with a letter or _).`);
    if (SYSTEM_KEYS.has(name) || ["PartitionKey", "RowKey", "Timestamp"].includes(name)) throw new DbError(`"${name}" is a system property.`);
    out[name] = toSdkValue(name, p);
  }
  return out;
}

function toSdkValue(name: string, p: EntityProperty): unknown {
  const v = String(p.value ?? "");
  const bad = (what: string) => new DbError(`${name}: "${v}" is not ${what}.`);
  switch (p.type) {
    case "String":
      return v;
    case "Int32": {
      if (!/^-?\d+$/.test(v.trim())) throw bad("a whole number");
      const n = Number(v);
      if (n < -2147483648 || n > 2147483647) throw bad("in the Int32 range; use Int64");
      return { value: String(n), type: "Int32" };
    }
    case "Int64": {
      if (!/^-?\d+$/.test(v.trim())) throw bad("a whole number");
      const n = BigInt(v.trim());
      if (n < -(2n ** 63n) || n > 2n ** 63n - 1n) throw bad("in the Int64 range");
      return { value: n.toString(), type: "Int64" };
    }
    case "Double": {
      const t = v.trim();
      if (!/^(-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?|NaN|-?Infinity)$/.test(t)) throw bad("a number");
      return { value: t, type: "Double" };
    }
    case "Boolean": {
      const t = v.trim().toLowerCase();
      if (t !== "true" && t !== "false") throw bad("true or false");
      return t === "true";
    }
    case "DateTime": {
      const d = new Date(v.trim());
      if (!v.trim() || Number.isNaN(d.getTime())) throw bad("a date and time (ISO 8601, e.g. 2026-12-09T16:30:00Z)");
      return { value: d.toISOString(), type: "DateTime" };
    }
    case "Guid": {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())) throw bad("a GUID");
      return { value: v.trim().toLowerCase(), type: "Guid" };
    }
    case "Binary": {
      const t = v.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t) || t.length % 4 !== 0) throw bad("base64");
      return { value: t, type: "Binary" };
    }
    default:
      throw new DbError(`${name}: unknown type "${String(p.type)}".`);
  }
}

// Helpers --------------------------------------------------------------------------------

function blobInfo(b: { name: string; properties: { contentLength?: number; contentType?: string; lastModified?: Date; accessTier?: string; blobType?: string } }): BlobInfo {
  return {
    name: b.name,
    size: b.properties.contentLength ?? null,
    contentType: b.properties.contentType ?? null,
    lastModified: b.properties.lastModified?.toISOString() ?? null,
    accessTier: b.properties.accessTier ?? null,
    blobType: b.properties.blobType ?? null,
  };
}

function toMessage(m: { messageId: string; insertedOn?: Date; expiresOn?: Date; dequeueCount: number; messageText: string }): QueueMessage {
  return {
    messageId: m.messageId,
    insertedOn: m.insertedOn?.toISOString() ?? null,
    expiresOn: m.expiresOn?.toISOString() ?? null,
    dequeueCount: m.dequeueCount,
    messageText: m.messageText,
    decoded: decode(m.messageText),
  };
}

/** Many queue producers (Azure Functions among them) base64-encode messages; show the text if so. */
export function decode(text: string): string | undefined {
  const t = text.trim();
  if (t.length < 4 || t.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return undefined;
  const bytes = Buffer.from(t, "base64");
  const s = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  if (s.includes("�") || /[\u0000-\u0008\u000e-\u001f]/.test(s)) return undefined;
  return s;
}

const TYPES: Record<string, string> = {
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv",
  log: "text/plain; charset=utf-8",
  md: "text/markdown",
  html: "text/html",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  parquet: "application/vnd.apache.parquet",
};

export function guessContentType(name: string) {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  return TYPES[ext] ?? "application/octet-stream";
}

/** Azure SDK errors carry a status, a code and a message with request ids appended. */
export function toAzureError(error: unknown): DbError {
  if (error instanceof DbError) return error;
  const e = error as { statusCode?: number; code?: string; message?: string; name?: string; details?: { errorCode?: string; message?: string } };
  const code = e.details?.errorCode ?? e.code;
  let raw = String(e.details?.message ?? e.message ?? error);
  // Table errors arrive as the service's OData JSON.
  const odata = /"value":"((?:[^"\\]|\\.)*)/.exec(raw);
  if (raw.startsWith("{") && odata) raw = JSON.parse(`"${odata[1]}"`) as string;
  let message = raw.split(/\r?\n|RequestId:/)[0]!.trim();
  if (e.name === "AggregateAuthenticationError" || e.name === "CredentialUnavailableError") {
    message = `Microsoft Entra sign-in failed: ${String(e.message ?? "").split("\n").find((l) => l.trim()) ?? "no credential was available"}`;
  }
  if (e.name === "AbortError") message = "Azure Storage did not answer in time.";
  if (e.statusCode === 403 && !/sign|auth/i.test(message)) message = `Access denied (${code ?? 403}): ${message}`;
  if (message.length > 600) message = `${message.slice(0, 600)}…`;
  const status = e.statusCode === 404 ? 404 : e.statusCode === 409 || e.statusCode === 412 ? 409 : 400;
  return new DbError(message || "Azure Storage request failed", { code, status, cause: error });
}

function wrap<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw toAzureError(error);
  }
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toAzureError(error);
  }
}
